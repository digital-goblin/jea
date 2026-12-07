// Auction rules as pure functions: no I/O, no clock, no crypto.
// Everything a rule needs arrives as an argument, so each rule is tested directly.

export type Cents = number;

export interface IncrementTier {
  /** The tier applies while the reference price is below this. null means no upper bound. */
  below: Cents | null;
  step: Cents;
}

export interface AuctionConfig {
  incrementTiers: IncrementTier[];
  /** Bids must be a multiple of this. 100 = whole dollars. */
  amountStepCents: Cents;
  maxBidCents: Cents;
  /** A bid inside this window before the end moves the end to now + window. */
  popcornWindowMs: number;
  paymentDeadlineMs: number;
  reminderBeforeDeadlineMs: number[];
  strikeLimit: number;
  strikeWindowMs: number;
  hotBidCount: number;
  hotWindowMs: number;
  recentBidMs: number;
  endingSoonMs: number;
  /** Token bucket per bidder: burst size, and the time to earn one token back. */
  rateBurst: number;
  rateRefillMs: number;
  proxyMaxSkewSec: number;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Every value here is a placeholder from spec v0.1 or the bid box mock-up, not a confirmed decision. */
export const DEFAULT_CONFIG: AuctionConfig = {
  incrementTiers: [
    { below: 100_00, step: 5_00 },
    { below: 500_00, step: 10_00 },
    { below: null, step: 25_00 },
  ],
  amountStepCents: 100,
  maxBidCents: 100_000_00,
  popcornWindowMs: 5 * MIN,
  paymentDeadlineMs: 48 * HOUR,
  reminderBeforeDeadlineMs: [24 * HOUR, 2 * HOUR],
  strikeLimit: 2,
  strikeWindowMs: 90 * DAY,
  hotBidCount: 5,
  hotWindowMs: 10 * MIN,
  recentBidMs: MIN,
  endingSoonMs: HOUR,
  rateBurst: 6,
  rateRefillMs: 2_000,
  proxyMaxSkewSec: 90,
};

export interface LotState {
  id: string;
  shop: string;
  title: string;
  startCents: Cents;
  opensAt: number;
  endsAt: number;
  originalEndsAt: number;
  status: 'open' | 'closed';
  priceCents: Cents;
  leaderId: string | null;
  /** Public bids only. A leader raising their own max is not counted. */
  bidCount: number;
  extensions: number;
  /** Sequence number of the last ledger entry for this lot. */
  seq: number;
  headHash: string;
  closedAt: number | null;
}

/** A max in the clear. Exists only inside one bid transaction, never at rest and never in a response to anyone else. */
export interface MaxRecord {
  bidderId: string;
  maxCents: Cents;
  placedSeq: number;
  placedAt: number;
}

export type RejectCode = 'not_open_yet' | 'closed' | 'invalid_amount' | 'below_minimum' | 'not_higher_than_own_max';

export type BidOutcome =
  | { ok: false; code: RejectCode; minNextCents?: Cents }
  | { ok: true; kind: 'bid' | 'raise'; lot: LotState; max: MaxRecord; tookLead: boolean; extended: boolean };

export function incrementFor(price: Cents, cfg: AuctionConfig): Cents {
  for (const tier of cfg.incrementTiers) {
    if (tier.below === null || price < tier.below) return tier.step;
  }
  return cfg.incrementTiers[cfg.incrementTiers.length - 1].step;
}

export function minNextBid(lot: LotState, cfg: AuctionConfig): Cents {
  return lot.bidCount === 0 ? lot.startCents : lot.priceCents + incrementFor(lot.priceCents, cfg);
}

export function isValidAmount(x: unknown, cfg: AuctionConfig): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x > 0 && x <= cfg.maxBidCents && x % cfg.amountStepCents === 0;
}

/**
 * One bid against one lot.
 *
 * The price is the second-highest max plus one step, capped at the leader's max.
 * On equal maxes the earlier bid keeps the lead. A leader raising their own max
 * changes nothing anyone else can see: no price move, no bid count, no extension.
 *
 * `leaderMax` must be the current leader's max when the lot has a leader.
 */
export function applyBid(
  lot: LotState,
  leaderMax: MaxRecord | null,
  bid: { bidderId: string; maxCents: unknown },
  now: number,
  cfg: AuctionConfig,
): BidOutcome {
  if (now < lot.opensAt) return { ok: false, code: 'not_open_yet' };
  if (lot.status !== 'open' || now >= lot.endsAt) return { ok: false, code: 'closed' };
  if (!isValidAmount(bid.maxCents, cfg)) return { ok: false, code: 'invalid_amount' };
  if (lot.leaderId !== null && (leaderMax === null || leaderMax.bidderId !== lot.leaderId)) {
    throw new Error(`integrity: leader max missing for lot ${lot.id}`);
  }

  const maxCents = bid.maxCents;
  const seq = lot.seq + 1;
  const max: MaxRecord = { bidderId: bid.bidderId, maxCents, placedSeq: seq, placedAt: now };

  if (leaderMax !== null && lot.leaderId === bid.bidderId) {
    if (maxCents <= leaderMax.maxCents) return { ok: false, code: 'not_higher_than_own_max' };
    return { ok: true, kind: 'raise', lot: { ...lot, seq }, max, tookLead: false, extended: false };
  }

  const minNext = minNextBid(lot, cfg);
  if (maxCents < minNext) return { ok: false, code: 'below_minimum', minNextCents: minNext };

  let price: Cents;
  let leaderId: string;
  let tookLead: boolean;
  if (leaderMax === null) {
    price = lot.startCents;
    leaderId = bid.bidderId;
    tookLead = true;
  } else if (maxCents > leaderMax.maxCents) {
    price = Math.min(maxCents, leaderMax.maxCents + incrementFor(leaderMax.maxCents, cfg));
    leaderId = bid.bidderId;
    tookLead = true;
  } else {
    price = Math.min(leaderMax.maxCents, maxCents + incrementFor(maxCents, cfg));
    leaderId = leaderMax.bidderId;
    tookLead = false;
  }
  price = Math.max(price, lot.priceCents);

  let endsAt = lot.endsAt;
  let extensions = lot.extensions;
  let extended = false;
  if (lot.endsAt - now <= cfg.popcornWindowMs) {
    endsAt = now + cfg.popcornWindowMs;
    extensions += 1;
    extended = true;
  }

  return {
    ok: true,
    kind: 'bid',
    lot: { ...lot, priceCents: price, leaderId, bidCount: lot.bidCount + 1, endsAt, extensions, seq },
    max,
    tookLead,
    extended,
  };
}

/** Returns the closed lot, or null when the lot is not due or is already closed. */
export function closeLot(lot: LotState, now: number): LotState | null {
  if (lot.status !== 'open' || now < lot.endsAt) return null;
  return { ...lot, status: 'closed', closedAt: now, seq: lot.seq + 1 };
}
