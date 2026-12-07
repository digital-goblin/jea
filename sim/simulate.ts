// Simulated bidders. Scripted accounts run a compressed auction event against the
// real service and try to break it, while an independent reference checks every result.
// Seeded, so a failing run can be replayed exactly.

import { randomBytes } from 'node:crypto';
import type { AuctionConfig, LotState } from '../src/engine.ts';
import { DEFAULT_CONFIG, incrementFor, minNextBid } from '../src/engine.ts';
import { verifyChain } from '../src/crypto.ts';
import type { BidRequest } from '../src/service.ts';
import { AuctionService } from '../src/service.ts';
import type { Store } from '../src/store.ts';

export interface SimOptions {
  seed: number;
  bidders: number;
  lots: number;
  makeStore: (clock: () => number) => Store | Promise<Store>;
  cfg?: Partial<AuctionConfig>;
  maxSteps?: number;
}

export interface SimResult {
  seed: number;
  steps: number;
  virtualMinutes: number;
  requests: number;
  accepted: number;
  rejected: Record<string, number>;
  lots: number;
  lotsSold: number;
  extensions: number;
  grossCents: number;
  violations: string[];
}

export interface ReplayEvent {
  bidderId: string;
  max: number;
  kind: 'bid' | 'raise';
}

/**
 * Reference implementation, written a different way from the engine on purpose:
 * it keeps the whole book sorted and reads the top two, where the engine only
 * ever looks at the leader.
 */
export function replay(startCents: number, events: ReplayEvent[], cfg: AuctionConfig): { leaderId: string | null; price: number; bids: number } {
  const book: { bidderId: string; max: number; order: number }[] = [];
  let price = startCents;
  let bids = 0;
  events.forEach((e, order) => {
    const at = book.findIndex((b) => b.bidderId === e.bidderId);
    if (at >= 0) book.splice(at, 1);
    book.push({ bidderId: e.bidderId, max: e.max, order });
    book.sort((a, b) => b.max - a.max || a.order - b.order);
    if (e.kind === 'bid') {
      bids += 1;
      if (book.length >= 2) price = Math.max(price, Math.min(book[0].max, book[1].max + incrementFor(book[1].max, cfg)));
    }
  });
  return { leaderId: book[0]?.bidderId ?? null, price, bids };
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Kind = 'incremental' | 'max' | 'sniper' | 'chaos';
interface Bidder {
  id: string;
  kind: Kind;
  want: Map<string, number>;
}

export async function runSimulation(opts: SimOptions): Promise<SimResult> {
  const cfg: AuctionConfig = { ...DEFAULT_CONFIG, ...opts.cfg };
  const rnd = rng(opts.seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const clock = { now: 1_800_000_000_000 };
  const t0 = clock.now;
  const store = await opts.makeStore(() => clock.now);
  const svc = new AuctionService({ store, key: randomBytes(32), cfg, clock: () => clock.now });
  const shop = 'sim-store.myshopify.com';
  const violations: string[] = [];
  const flag = (message: string): void => {
    if (violations.length < 50) violations.push(message);
  };

  const lotIds: string[] = [];
  const startOf = new Map<string, number>();
  for (let i = 0; i < opts.lots; i++) {
    const id = `s${opts.seed}-lot-${i}`;
    const startCents = pick([20_00, 40_00, 60_00, 95_00, 150_00, 480_00]);
    await svc.createLot({ id, shop, title: `Sim lot ${i}`, startCents, opensAt: clock.now, endsAt: clock.now + 8 * 60_000 + i * 15_000 });
    lotIds.push(id);
    startOf.set(id, startCents);
  }

  const bidders: Bidder[] = [];
  const snipers = new Map<string, Bidder[]>();
  for (let i = 0; i < opts.bidders; i++) {
    const roll = rnd();
    const kind: Kind = roll < 0.45 ? 'incremental' : roll < 0.7 ? 'max' : roll < 0.9 ? 'sniper' : 'chaos';
    const want = new Map<string, number>();
    const interests = 2 + Math.floor(rnd() * 4);
    for (let k = 0; k < interests; k++) {
      const lotId = pick(lotIds);
      want.set(lotId, Math.round(((startOf.get(lotId) as number) * (1 + rnd() * 3)) / 100) * 100);
    }
    const bidder = { id: `c${1000 + i}`, kind, want };
    bidders.push(bidder);
    if (kind === 'sniper') for (const lotId of want.keys()) snipers.set(lotId, [...(snipers.get(lotId) ?? []), bidder]);
  }

  const known = new Map<string, Map<string, { max: number; seq: number }>>();
  const events = new Map<string, (ReplayEvent & { seq: number })[]>();
  const last = new Map<string, { price: number; endsAt: number }>();
  for (const id of lotIds) {
    known.set(id, new Map());
    events.set(id, []);
    last.set(id, { price: startOf.get(id) as number, endsAt: 0 });
  }
  const acceptedLog: { lotId: string; requestId: string; bidderId: string }[] = [];
  const rejected: Record<string, number> = {};
  let requests = 0;
  let accepted = 0;
  let serial = 0;

  const request = (lotId: string, bidderId: string | null, amountCents: unknown, extra: Partial<BidRequest> = {}): BidRequest => ({
    shop,
    lotId,
    bidderId,
    isStaff: false,
    amountCents,
    requestId: `sim-${opts.seed}-${String(++serial).padStart(8, "0")}`,
    ...extra,
  });

  /** `expect` is 'valid' for a well-formed bid (any outcome is legal) or the rejection codes an attack must get. */
  const send = async (req: BidRequest, expect: 'valid' | string[]): Promise<void> => {
    requests += 1;
    const res = await svc.placeBid(req);
    if (!res.ok) {
      rejected[res.code] = (rejected[res.code] ?? 0) + 1;
      if (expect !== 'valid' && res.code !== 'rate_limited' && !expect.includes(res.code)) {
        flag(`attack got ${res.code}, expected ${expect.join(' or ')}`);
      }
      if (res.code === 'below_minimum' && !((res.minNextCents ?? 0) > (req.amountCents as number))) flag('below_minimum without a higher minimum');
      return;
    }
    accepted += 1;
    if (expect !== 'valid') {
      flag(`request that had to fail (${expect.join(' or ')}) was accepted on ${req.lotId}`);
      return;
    }
    const amount = req.amountCents as number;
    const bidderId = req.bidderId as string;
    if (res.yourMaxCents !== amount) flag('response echoed a different max');
    known.get(req.lotId)?.set(bidderId, { max: amount, seq: res.receipt.seq });
    events.get(req.lotId)?.push({ seq: res.receipt.seq, bidderId, max: amount, kind: res.raised ? 'raise' : 'bid' });
    acceptedLog.push({ lotId: req.lotId, requestId: req.requestId as string, bidderId });
  };

  const decide = (b: Bidder, lot: LotState): number | null => {
    const want = b.want.get(lot.id) as number;
    const mine = known.get(lot.id)?.get(b.id);
    const next = minNextBid(lot, cfg);
    const leading = lot.leaderId === b.id;
    if (b.kind === 'max') {
      if (!mine) return want >= next ? want : null;
      if (leading && rnd() < 0.15) {
        b.want.set(lot.id, mine.max + 20_00);
        return mine.max + 20_00;
      }
      return null;
    }
    if (b.kind === 'sniper') return lot.endsAt - clock.now <= 8_000 && !leading && want >= next ? want : null;
    return !leading && next <= want ? next : null;
  };

  const garbage: unknown[] = [-500, 0, 0.5, 10_50, Number.NaN, Number.POSITIVE_INFINITY, 1e15, '5000', '<script>alert(1)</script>', null, undefined, {}, [], true, cfg.maxBidCents + 100];

  const chaos = async (b: Bidder, snap: Map<string, LotState>): Promise<void> => {
    const lotId = pick([...b.want.keys()]);
    const lot = snap.get(lotId) as LotState;
    const valid = minNextBid(lot, cfg) + 50_00;
    const move = Math.floor(rnd() * 9);
    if (move === 0) return send(request(lotId, b.id, pick(garbage)), ['invalid_amount']);
    if (move === 1 && acceptedLog.length > 0) {
      const old = pick(acceptedLog);
      return send(request(old.lotId, old.bidderId, 900_00, { requestId: old.requestId }), ['duplicate_request']);
    }
    if (move === 2) return send(request(lotId, null, valid), ['sign_in_required']);
    if (move === 3) return send(request(lotId, b.id, valid, { isStaff: true }), ['staff_not_allowed']);
    if (move === 4) return send(request('no-such-lot', b.id, valid), ['not_found']);
    if (move === 5) return send(request(lotId, b.id, valid, { shop: 'other-store.myshopify.com' }), ['not_found']);
    if (move === 6) return send(request(lotId, b.id, valid, { requestId: '<img src=x onerror=1>' }), ['invalid_request']);
    if (move === 7 && lot.status === 'closed') return send(request(lotId, b.id, valid), ['closed']);
    if (lot.status === 'open' && lot.leaderId !== b.id) return send(request(lotId, b.id, minNextBid(lot, cfg)), 'valid');
  };

  const act = async (b: Bidder, snap: Map<string, LotState>, forcedLot?: string): Promise<void> => {
    if (b.kind === 'chaos') return chaos(b, snap);
    const lotId = forcedLot ?? pick([...b.want.keys()]);
    const lot = snap.get(lotId) as LotState;
    if (lot.status !== 'open') return;
    const amount = decide(b, lot);
    if (amount !== null) await send(request(lotId, b.id, amount), 'valid');
  };

  const snapshot = async (): Promise<Map<string, LotState>> => {
    const m = new Map<string, LotState>();
    for (const id of lotIds) m.set(id, (await store.readLot(id)) as LotState);
    return m;
  };

  const checkLot = (lot: LotState): void => {
    const id = lot.id;
    const start = startOf.get(id) as number;
    const prev = last.get(id) as { price: number; endsAt: number };
    if (lot.priceCents < prev.price) flag(`price went down on ${id}`);
    if (lot.endsAt < prev.endsAt) flag(`end time moved earlier on ${id}`);
    last.set(id, { price: lot.priceCents, endsAt: lot.endsAt });
    const book = [...(known.get(id) as Map<string, { max: number; seq: number }>)]
      .map(([bidderId, v]) => ({ bidderId, ...v }))
      .sort((a, b) => b.max - a.max || a.seq - b.seq);
    if (book.length === 0) {
      if (lot.leaderId !== null || lot.priceCents !== start) flag(`${id} has a leader or a price move with no bids`);
      return;
    }
    if (lot.leaderId !== book[0].bidderId) flag(`leader on ${id} is not the highest max`);
    if (lot.priceCents > book[0].max) flag(`price on ${id} is above the leader's max`);
    if (book.length === 1) {
      if (lot.priceCents !== start) flag(`a lone bidder on ${id} is paying above the start price`);
      return;
    }
    const second = book[1].max;
    if (lot.priceCents < second) flag(`price on ${id} is below the second max`);
    if (lot.priceCents > Math.min(book[0].max, second + incrementFor(second, cfg))) flag(`price on ${id} is more than one step above the second max`);
  };

  const maxSteps = opts.maxSteps ?? 20_000;
  let steps = 0;
  for (;;) {
    const snap = await snapshot();
    const open = lotIds.filter((id) => (snap.get(id) as LotState).status === 'open');
    if (open.length === 0) break;
    if (steps >= maxSteps) {
      flag(`${open.length} lots still open after ${maxSteps} steps`);
      break;
    }
    steps += 1;
    clock.now += 200 + Math.floor(rnd() * 2800);
    const batch: Promise<void>[] = [];
    const moves = Math.floor(rnd() * 8);
    for (let i = 0; i < moves; i++) batch.push(act(pick(bidders), snap));
    for (const id of open) {
      const left = (snap.get(id) as LotState).endsAt - clock.now;
      if (left > 0 && left <= 8_000) for (const s of snipers.get(id) ?? []) if (rnd() < 0.5) batch.push(act(s, snap, id));
    }
    await Promise.all(batch);
    const closing = await svc.closeDue();
    if (closing.failed.length > 0) flag(`close failed for ${closing.failed.join(', ')}`);
    for (const id of open) checkLot((await store.readLot(id)) as LotState);
  }

  let lotsSold = 0;
  let extensions = 0;
  let grossCents = 0;
  for (const id of lotIds) {
    const lot = (await store.readLot(id)) as LotState;
    const ledger = await store.readLedger(id);
    const chain = verifyChain(id, ledger, { seq: lot.seq, hash: lot.headHash });
    if (!chain.ok) flag(`ledger broken on ${id}: ${chain.reason}`);
    if (lot.status !== 'closed') continue;
    const closes = ledger.filter((e) => e.type === 'close');
    if (closes.length !== 1 || ledger[ledger.length - 1].type !== 'close') flag(`${id} does not end in exactly one close entry`);
    for (let i = 1; i < ledger.length; i++) if (ledger[i].at < ledger[i - 1].at) flag(`ledger time runs backwards on ${id}`);
    const evs = (events.get(id) as (ReplayEvent & { seq: number })[]).sort((a, b) => a.seq - b.seq);
    if (evs.length !== ledger.length - closes.length) flag(`ledger rows on ${id} do not match the accepted bids`);
    const ref = replay(startOf.get(id) as number, evs, cfg);
    if (ref.leaderId !== lot.leaderId || ref.price !== lot.priceCents || ref.bids !== lot.bidCount) {
      flag(`reference disagrees on ${id}: engine ${lot.leaderId}@${lot.priceCents}, reference ${ref.leaderId}@${ref.price}`);
    }
    const win = await store.readWin(id);
    if ((win === null) !== (lot.leaderId === null)) flag(`${id} win record does not match the leader`);
    if (win && (win.buyerId !== lot.leaderId || win.priceCents !== lot.priceCents)) flag(`${id} win record has the wrong buyer or price`);
    extensions += lot.extensions;
    if (lot.leaderId) {
      lotsSold += 1;
      grossCents += lot.priceCents;
    }
  }

  return {
    seed: opts.seed,
    steps,
    virtualMinutes: Math.round((clock.now - t0) / 60_000),
    requests,
    accepted,
    rejected,
    lots: lotIds.length,
    lotsSold,
    extensions,
    grossCents,
    violations,
  };
}
