// The auction service: identity checks, input checks, rate limits, then one
// locked transaction per bid. This is the layer the Shopify routes will call.

import type { AuctionConfig, Cents, LotState, MaxRecord, RejectCode } from './engine.ts';
import { DEFAULT_CONFIG, applyBid, closeLot, isValidAmount } from './engine.ts';
import type { ChainCheck, LedgerEntry, LedgerType } from './crypto.ts';
import { commitment, entryHash, genesisHash, newReceiptCode, openMax, sealMax, verifyChain } from './crypto.ts';
import type { PaidResult, Win } from './payment.ts';
import { expireWin, markPaid, openWin, runnerUpOffer } from './payment.ts';
import type { Store, Tx } from './store.ts';
import type { AdminLotView, PublicLotView, ViewerLotView } from './views.ts';
import { adminLotView, publicLotView, viewerLotView } from './views.ts';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

export interface BidRequest {
  /** From the verified app-proxy signature, never from the request body. */
  shop: string;
  lotId: string;
  /** From the verified app-proxy signature. null when nobody is signed in. */
  bidderId: string | null;
  isStaff: boolean;
  amountCents: unknown;
  /** Chosen by the client once per tap, so a retried or replayed request cannot bid twice. */
  requestId: unknown;
}

export type ServiceRejectCode =
  | RejectCode
  | 'sign_in_required'
  | 'staff_not_allowed'
  | 'invalid_request'
  | 'rate_limited'
  | 'not_found'
  | 'blocked_strikes'
  | 'duplicate_request';

export interface BidAccepted {
  ok: true;
  status: 'leading' | 'outbid';
  raised: boolean;
  priceCents: Cents;
  endsAt: number;
  extended: boolean;
  yourMaxCents: Cents;
  receipt: { code: string; entryHash: string; seq: number };
}
export interface BidRejected {
  ok: false;
  code: ServiceRejectCode;
  minNextCents?: Cents;
  retryAfterMs?: number;
}
export type BidResponse = BidAccepted | BidRejected;

export interface NewLot {
  id: string;
  shop: string;
  title: string;
  startCents: Cents;
  opensAt: number;
  endsAt: number;
}

export interface ServiceDeps {
  store: Store;
  key: Buffer;
  cfg?: AuctionConfig;
  clock?: () => number;
  /** Receives structured events. Bid amounts are never passed to it. */
  log?: (event: Record<string, unknown>) => void;
  /** Tests only: throw from here to simulate a crash at a named point. */
  fault?: (stage: string) => void;
}

/** Per-process token bucket. Production needs a shared one, see README. */
class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private burst: number;
  private refillMs: number;

  constructor(burst: number, refillMs: number) {
    this.burst = burst;
    this.refillMs = refillMs;
  }

  /** Returns 0 when the request may go ahead, otherwise how long to wait. */
  take(key: string, now: number): number {
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    b.tokens = Math.min(this.burst, b.tokens + (now - b.at) / this.refillMs);
    b.at = now;
    if (this.buckets.size > 50_000) this.buckets.clear();
    this.buckets.set(key, b);
    if (b.tokens < 1) return Math.ceil((1 - b.tokens) * this.refillMs);
    b.tokens -= 1;
    return 0;
  }
}

function ledgerEntry(
  after: LotState,
  type: LedgerType,
  at: number,
  bidderId: string | null,
  commit: string | null,
  requestId: string | null,
  prevHash: string,
): LedgerEntry {
  const body = {
    lotId: after.id,
    seq: after.seq,
    type,
    at,
    bidderId,
    priceCents: after.priceCents,
    leaderId: after.leaderId,
    endsAt: after.endsAt,
    commitment: commit,
    requestId,
    prevHash,
  };
  return { ...body, hash: entryHash(body) };
}

export class AuctionService {
  private store: Store;
  private key: Buffer;
  private cfg: AuctionConfig;
  private clock: () => number;
  private log: (event: Record<string, unknown>) => void;
  private fault: (stage: string) => void;
  private limiter: RateLimiter;

  constructor(deps: ServiceDeps) {
    this.store = deps.store;
    this.key = deps.key;
    this.cfg = deps.cfg ?? DEFAULT_CONFIG;
    this.clock = deps.clock ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.fault = deps.fault ?? (() => {});
    this.limiter = new RateLimiter(this.cfg.rateBurst, this.cfg.rateRefillMs);
  }

  async createLot(input: NewLot): Promise<LotState> {
    if (!ID.test(input.id)) throw new Error('lot id must be 1 to 64 letters, digits, dashes or underscores');
    if (typeof input.title !== 'string' || input.title.trim() === '' || input.title.length > 255) throw new Error('lot title must be 1 to 255 characters');
    if (!isValidAmount(input.startCents, this.cfg)) throw new Error('start price is not a valid amount');
    if (!Number.isSafeInteger(input.opensAt) || !Number.isSafeInteger(input.endsAt) || input.endsAt <= input.opensAt) {
      throw new Error('lot must end after it opens');
    }
    const lot: LotState = {
      id: input.id,
      shop: input.shop,
      title: input.title,
      startCents: input.startCents,
      opensAt: input.opensAt,
      endsAt: input.endsAt,
      originalEndsAt: input.endsAt,
      status: 'open',
      priceCents: input.startCents,
      leaderId: null,
      bidCount: 0,
      extensions: 0,
      seq: 0,
      headHash: genesisHash(input.id),
      closedAt: null,
    };
    await this.store.createLot(lot);
    return lot;
  }

  async placeBid(req: BidRequest): Promise<BidResponse> {
    const lotIdOk = typeof req.lotId === 'string' && ID.test(req.lotId);
    const reject = (code: ServiceRejectCode, extra: Partial<BidRejected> = {}): BidRejected => {
      this.log({ evt: 'bid_rejected', shop: req.shop, lotId: lotIdOk ? req.lotId : '(invalid)', bidderId: req.bidderId, code });
      return { ok: false, code, ...extra };
    };

    if (req.bidderId === null || req.bidderId === '') return reject('sign_in_required');
    if (typeof req.bidderId !== 'string' || !ID.test(req.bidderId) || !lotIdOk) return reject('invalid_request');
    if (req.isStaff) return reject('staff_not_allowed');
    if (typeof req.requestId !== 'string' || !REQUEST_ID.test(req.requestId)) return reject('invalid_request');
    if (!isValidAmount(req.amountCents, this.cfg)) return reject('invalid_amount');

    const wait = this.limiter.take(`${req.shop}|${req.bidderId}`, this.clock());
    if (wait > 0) return reject('rate_limited', { retryAfterMs: wait });

    const bidderId = req.bidderId;
    const requestId = req.requestId;
    const amount = req.amountCents;

    const response = await this.store.tx<BidResponse>(req.lotId, async (tx) => {
      const lot = tx.lot;
      if (!lot || lot.shop !== req.shop) return { ok: false, code: 'not_found' };
      if (await tx.findRequest(requestId)) return { ok: false, code: 'duplicate_request' };
      if ((await tx.countStrikes(bidderId, tx.now - this.cfg.strikeWindowMs)) >= this.cfg.strikeLimit) return { ok: false, code: 'blocked_strikes' };

      const leaderMax = lot.leaderId ? await this.loadMax(tx, lot.id, lot.leaderId) : null;
      const out = applyBid(lot, leaderMax, { bidderId, maxCents: amount }, tx.now, this.cfg);
      if (!out.ok) return out.minNextCents ? { ok: false, code: out.code, minNextCents: out.minNextCents } : { ok: false, code: out.code };

      const code = newReceiptCode();
      const entry = ledgerEntry(out.lot, out.kind, tx.now, bidderId, commitment(lot.id, bidderId, amount, code), requestId, lot.headHash);
      await tx.putMax({ bidderId, sealed: sealMax(this.key, lot.id, bidderId, amount), placedSeq: out.max.placedSeq, placedAt: tx.now });
      await tx.appendLedger(entry);
      this.fault('bid:after-ledger');
      await tx.saveLot({ ...out.lot, headHash: entry.hash });
      return {
        ok: true,
        status: out.lot.leaderId === bidderId ? 'leading' : 'outbid',
        raised: out.kind === 'raise',
        priceCents: out.lot.priceCents,
        endsAt: out.lot.endsAt,
        extended: out.extended,
        yourMaxCents: amount,
        receipt: { code, entryHash: entry.hash, seq: entry.seq },
      };
    });

    if (!response.ok) return reject(response.code, response);
    this.log({ evt: 'bid_accepted', shop: req.shop, lotId: req.lotId, bidderId, kind: response.raised ? 'raise' : 'bid', seq: response.receipt.seq });
    return response;
  }

  /** Closes every lot whose end time has passed. Safe to run as often as you like, and from several workers at once. */
  async closeDue(): Promise<{ closed: string[]; failed: string[] }> {
    const closed: string[] = [];
    const failed: string[] = [];
    for (const lotId of await this.store.dueLotIds(this.clock())) {
      try {
        const done = await this.store.tx(lotId, async (tx) => {
          if (!tx.lot) return false;
          const after = closeLot(tx.lot, tx.now);
          if (!after) return false;
          const entry = ledgerEntry(after, 'close', tx.now, null, null, null, tx.lot.headHash);
          await tx.appendLedger(entry);
          this.fault('close:after-ledger');
          const final = { ...after, headHash: entry.hash };
          await tx.saveLot(final);
          const win = openWin(final, tx.now, this.cfg);
          if (win) await tx.saveWin(win);
          return true;
        });
        if (done) {
          closed.push(lotId);
          this.log({ evt: 'lot_closed', lotId });
        }
      } catch (err) {
        failed.push(lotId);
        this.log({ evt: 'close_failed', lotId, error: err instanceof Error ? err.message : 'unknown' });
      }
    }
    return { closed, failed };
  }

  /** Handles wins whose payment deadline has passed: strike, then one offer to the runner-up, then unsold. */
  async settleDue(): Promise<{ settled: string[] }> {
    const settled: string[] = [];
    for (const lotId of await this.store.unsettledWinLotIds(this.clock())) {
      const done = await this.store.tx(lotId, async (tx) => {
        const win = await tx.getWin();
        if (!tx.lot || !win) return false;
        let offer = null;
        if (win.offer === 'winner') {
          const maxes: MaxRecord[] = [];
          for (const s of await tx.listMaxes()) {
            maxes.push({ bidderId: s.bidderId, maxCents: openMax(this.key, lotId, s.bidderId, s.sealed), placedSeq: s.placedSeq, placedAt: s.placedAt });
          }
          offer = runnerUpOffer(maxes, [win.buyerId, ...win.defaulted], tx.lot.startCents, this.cfg);
        }
        const result = expireWin(win, offer, tx.now, this.cfg);
        if (!result) return false;
        if (result.strike) await tx.addStrike(result.strike, 'unpaid_win');
        await tx.saveWin(result.win);
        return true;
      });
      if (done) {
        settled.push(lotId);
        this.log({ evt: 'win_settled', lotId });
      }
    }
    return { settled };
  }

  async markPaid(lotId: string, orderRef: string): Promise<PaidResult | { ok: false; code: 'not_found' }> {
    return this.store.tx(lotId, async (tx) => {
      const win = await tx.getWin();
      if (!win) return { ok: false as const, code: 'not_found' as const };
      const result = markPaid(win, orderRef, tx.now);
      if (result.ok) await tx.saveWin(result.win);
      return result;
    });
  }

  async publicView(shop: string, lotId: string): Promise<PublicLotView | null> {
    const lot = await this.readLot(shop, lotId);
    return lot ? publicLotView(lot, await this.store.readLedger(lotId), this.clock(), this.cfg) : null;
  }

  /** The public view plus the viewer's own standing. This is the only path that returns a max, and only to its owner. */
  async viewerView(shop: string, lotId: string, bidderId: string): Promise<ViewerLotView | null> {
    const lot = await this.readLot(shop, lotId);
    if (!lot) return null;
    const pub = publicLotView(lot, await this.store.readLedger(lotId), this.clock(), this.cfg);
    const stored = await this.store.readMax(lotId, bidderId);
    return viewerLotView(pub, lot, bidderId, stored ? openMax(this.key, lotId, bidderId, stored.sealed) : null);
  }

  async adminView(shop: string, lotId: string): Promise<AdminLotView | null> {
    const lot = await this.readLot(shop, lotId);
    return lot ? adminLotView(lot, await this.store.readLedger(lotId), this.clock(), this.cfg) : null;
  }

  async readWin(shop: string, lotId: string): Promise<Win | null> {
    return (await this.readLot(shop, lotId)) ? this.store.readWin(lotId) : null;
  }

  async verifyLedger(lotId: string): Promise<ChainCheck> {
    const lot = await this.store.readLot(lotId);
    if (!lot) return { ok: false, atSeq: 0, reason: 'lot not found' };
    return verifyChain(lotId, await this.store.readLedger(lotId), { seq: lot.seq, hash: lot.headHash });
  }

  private async readLot(shop: string, lotId: string): Promise<LotState | null> {
    if (!ID.test(lotId)) return null;
    const lot = await this.store.readLot(lotId);
    return lot && lot.shop === shop ? lot : null;
  }

  private async loadMax(tx: Tx, lotId: string, bidderId: string): Promise<MaxRecord | null> {
    const s = await tx.getMax(bidderId);
    return s ? { bidderId, maxCents: openMax(this.key, lotId, bidderId, s.sealed), placedSeq: s.placedSeq, placedAt: s.placedAt } : null;
  }
}
