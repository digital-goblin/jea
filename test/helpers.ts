import { randomBytes } from 'node:crypto';
import type { AuctionConfig } from '../src/engine.ts';
import { DEFAULT_CONFIG } from '../src/engine.ts';
import type { BidAccepted, BidRejected, BidRequest, BidResponse } from '../src/service.ts';
import { AuctionService } from '../src/service.ts';
import { MemoryStore } from '../src/store.ts';

export const SHOP = 'test-store.myshopify.com';
export const T0 = 1_800_000_000_000;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** A service on an in-memory store with a clock the test controls. Amounts are given in dollars. */
export function harness(overrides: Partial<AuctionConfig> = {}) {
  const clock = { now: T0 };
  const logs: Record<string, unknown>[] = [];
  const faults = { next: null as string | null };
  const store = new MemoryStore(() => clock.now);
  const key = randomBytes(32);
  const cfg: AuctionConfig = { ...DEFAULT_CONFIG, rateBurst: 10_000, ...overrides };
  const svc = new AuctionService({
    store,
    key,
    cfg,
    clock: () => clock.now,
    log: (e) => logs.push(e),
    fault: (stage) => {
      if (faults.next === stage) {
        faults.next = null;
        throw new Error(`injected fault at ${stage}`);
      }
    },
  });
  let serial = 0;
  const bid = (lotId: string, who: string | null, dollars: unknown, extra: Partial<BidRequest> = {}): Promise<BidResponse> =>
    svc.placeBid({
      shop: SHOP,
      lotId,
      bidderId: who,
      isStaff: false,
      amountCents: typeof dollars === 'number' ? dollars * 100 : dollars,
      requestId: `req-${++serial}-abcdef`,
      ...extra,
    });
  const lot = (id = 'lot-1', startDollars = 60, minutes = 30) =>
    svc.createLot({ id, shop: SHOP, title: 'Test Torch Coral', startCents: startDollars * 100, opensAt: clock.now, endsAt: clock.now + minutes * MINUTE });
  return { clock, logs, faults, store, key, cfg, svc, bid, lot };
}

export function ok(r: BidResponse): BidAccepted {
  if (!r.ok) throw new Error(`expected the bid to be accepted, got ${r.code}`);
  return r;
}

export function no(r: BidResponse): BidRejected {
  if (r.ok) throw new Error('expected the bid to be rejected, it was accepted');
  return r;
}

/**
 * Looks for a dollar amount anywhere in a value: as a number in dollars or cents,
 * or inside any text. Hashes and sealed blobs are skipped, since they are meant
 * to be public and cannot be read. Returns the path where it was found, or null.
 */
export function findSecret(value: unknown, dollars: number): string | null {
  const needle = String(dollars);
  const walk = (v: unknown, path: string): string | null => {
    if (typeof v === 'number') return v === dollars || v === dollars * 100 ? path : null;
    if (typeof v === 'string') {
      if (/^[0-9a-f]{64}$/.test(v) || v.startsWith('v1.')) return null;
      return v.includes(needle) ? path : null;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const hit = walk(v[i], `${path}[${i}]`);
        if (hit) return hit;
      }
      return null;
    }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        const hit = walk(x, `${path}.${k}`);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(value, '$');
}
