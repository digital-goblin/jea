// What each audience is allowed to see. None of these functions is ever handed a max,
// except viewerLotView, which gets the viewer's own.

import type { AuctionConfig, Cents, LotState } from './engine.ts';
import { minNextBid } from './engine.ts';
import type { LedgerEntry } from './crypto.ts';

export type Badge =
  | { kind: 'live' }
  | { kind: 'closed' }
  | { kind: 'recent_bid'; secondsAgo: number }
  | { kind: 'hot'; bids: number; windowMinutes: number }
  | { kind: 'bidders'; count: number }
  | { kind: 'ending_soon' }
  | { kind: 'extended' };

export interface PublicHistoryRow {
  label: string;
  priceCents: Cents;
  at: number;
  tookLead: boolean;
}

export interface PublicLotView {
  lotId: string;
  title: string;
  status: 'open' | 'closed';
  priceCents: Cents;
  bidCount: number;
  bidderCount: number;
  endsAt: number;
  extended: boolean;
  nextMinCents: Cents | null;
  badges: Badge[];
  history: PublicHistoryRow[];
}

export interface ViewerLotView extends PublicLotView {
  you: { status: 'none' | 'leading' | 'outbid' | 'won' | 'lost'; maxCents: Cents | null };
}

export interface AdminLotView extends Omit<PublicLotView, 'history'> {
  leaderId: string | null;
  history: { bidderId: string; priceCents: Cents; at: number; tookLead: boolean }[];
}

/** Every badge is a count from the ledger. Nothing here is derived from a max. */
export function publicLotView(lot: LotState, ledger: LedgerEntry[], now: number, cfg: AuctionConfig): PublicLotView {
  const bids = ledger.filter((e) => e.type === 'bid' && e.bidderId !== null).sort((a, b) => a.seq - b.seq);
  const labels = new Map<string, string>();
  for (const e of bids) {
    if (!labels.has(e.bidderId as string)) labels.set(e.bidderId as string, `Bidder ${labels.size + 1}`);
  }
  const open = lot.status === 'open' && now >= lot.opensAt && now < lot.endsAt;
  const badges: Badge[] = [];
  if (!open) {
    badges.push({ kind: 'closed' });
  } else {
    badges.push({ kind: 'live' });
    const last = bids[bids.length - 1];
    if (last && now - last.at < cfg.recentBidMs) badges.push({ kind: 'recent_bid', secondsAgo: Math.max(0, Math.floor((now - last.at) / 1000)) });
    const recent = bids.filter((e) => now - e.at < cfg.hotWindowMs).length;
    if (recent >= cfg.hotBidCount) badges.push({ kind: 'hot', bids: recent, windowMinutes: cfg.hotWindowMs / 60_000 });
    if (labels.size >= 2) badges.push({ kind: 'bidders', count: labels.size });
    if (lot.extensions > 0) badges.push({ kind: 'extended' });
    else if (lot.endsAt - now <= cfg.endingSoonMs) badges.push({ kind: 'ending_soon' });
  }
  return {
    lotId: lot.id,
    title: lot.title,
    status: open ? 'open' : 'closed',
    priceCents: lot.priceCents,
    bidCount: lot.bidCount,
    bidderCount: labels.size,
    endsAt: lot.endsAt,
    extended: lot.extensions > 0,
    nextMinCents: open ? minNextBid(lot, cfg) : null,
    badges,
    history: bids.map((e) => ({
      label: labels.get(e.bidderId as string) as string,
      priceCents: e.priceCents,
      at: e.at,
      tookLead: e.leaderId === e.bidderId,
    })),
  };
}

export function viewerLotView(pub: PublicLotView, lot: LotState, bidderId: string, ownMaxCents: Cents | null): ViewerLotView {
  const leading = lot.leaderId === bidderId;
  let status: ViewerLotView['you']['status'];
  if (pub.status === 'closed') status = leading ? 'won' : ownMaxCents !== null ? 'lost' : 'none';
  else status = ownMaxCents === null ? 'none' : leading ? 'leading' : 'outbid';
  return { ...pub, you: { status, maxCents: ownMaxCents } };
}

/** The store owner sees who bid and when. No max, and no record of a leader raising theirs. */
export function adminLotView(lot: LotState, ledger: LedgerEntry[], now: number, cfg: AuctionConfig): AdminLotView {
  const { history: _history, ...pub } = publicLotView(lot, ledger, now, cfg);
  return {
    ...pub,
    leaderId: lot.leaderId,
    history: ledger
      .filter((e) => e.type === 'bid' && e.bidderId !== null)
      .sort((a, b) => a.seq - b.seq)
      .map((e) => ({ bidderId: e.bidderId as string, priceCents: e.priceCents, at: e.at, tookLead: e.leaderId === e.bidderId })),
  };
}

/** Quotes every field and defuses spreadsheet formulas, so a hostile title cannot run in Excel. */
const csvCell = (value: string | number | null): string => {
  let s = value === null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

export function exportCsv(lots: AdminLotView[]): string {
  const header = ['lot_id', 'title', 'status', 'price', 'bids', 'bidders', 'leader_or_winner', 'ends_at'];
  const rows = lots.map((l) =>
    [l.lotId, l.title, l.status, (l.priceCents / 100).toFixed(2), l.bidCount, l.bidderCount, l.leaderId, new Date(l.endsAt).toISOString()]
      .map(csvCell)
      .join(','),
  );
  return [header.map(csvCell).join(','), ...rows].join('\n');
}
