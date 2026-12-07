// What happens after a lot closes: pay by the deadline, or the lot goes to the runner-up.
// Pure functions. Sending the invoice and cancelling it are the Shopify layer's job.

import type { AuctionConfig, Cents, LotState } from './engine.ts';
import { incrementFor } from './engine.ts';

export interface Win {
  lotId: string;
  shop: string;
  status: 'awaiting_payment' | 'paid' | 'unsold';
  buyerId: string;
  priceCents: Cents;
  deadline: number;
  offer: 'winner' | 'runner_up';
  /** Bidders who were offered this lot and did not pay. */
  defaulted: string[];
  orderRef: string | null;
  paidAt: number | null;
  remindersSent: number[];
}

export function openWin(lot: LotState, now: number, cfg: AuctionConfig): Win | null {
  if (lot.leaderId === null) return null;
  return {
    lotId: lot.id,
    shop: lot.shop,
    status: 'awaiting_payment',
    buyerId: lot.leaderId,
    priceCents: lot.priceCents,
    deadline: now + cfg.paymentDeadlineMs,
    offer: 'winner',
    defaulted: [],
    orderRef: null,
    paidAt: null,
    remindersSent: [],
  };
}

export type PaidResult = { ok: true; win: Win } | { ok: false; code: 'already_paid' | 'not_awaiting_payment' | 'deadline_passed' };

export function markPaid(win: Win, orderRef: string, now: number): PaidResult {
  if (win.status === 'paid') return { ok: false, code: 'already_paid' };
  if (win.status !== 'awaiting_payment') return { ok: false, code: 'not_awaiting_payment' };
  if (now > win.deadline) return { ok: false, code: 'deadline_passed' };
  return { ok: true, win: { ...win, status: 'paid', orderRef, paidAt: now } };
}

/**
 * The price the runner-up would have paid had the non-payer never bid:
 * the next max below theirs plus one step, capped at their own max.
 */
export function runnerUpOffer(
  maxes: { bidderId: string; maxCents: Cents; placedSeq: number }[],
  excluded: string[],
  startCents: Cents,
  cfg: AuctionConfig,
): { bidderId: string; priceCents: Cents } | null {
  const rest = maxes.filter((m) => !excluded.includes(m.bidderId)).sort((a, b) => b.maxCents - a.maxCents || a.placedSeq - b.placedSeq);
  if (rest.length === 0) return null;
  const [top, next] = rest;
  const price = next ? Math.min(top.maxCents, next.maxCents + incrementFor(next.maxCents, cfg)) : startCents;
  return { bidderId: top.bidderId, priceCents: Math.max(price, startCents) };
}

/**
 * Past the deadline. The original winner gets a strike and the lot is offered once
 * to the runner-up. A runner-up who passes gets no strike: they never agreed to that price.
 * Returns null when nothing is due.
 */
export function expireWin(
  win: Win,
  runnerUp: { bidderId: string; priceCents: Cents } | null,
  now: number,
  cfg: AuctionConfig,
): { win: Win; strike: string | null } | null {
  if (win.status !== 'awaiting_payment' || now <= win.deadline) return null;
  const defaulted = [...win.defaulted, win.buyerId];
  if (win.offer === 'winner' && runnerUp) {
    return {
      strike: win.buyerId,
      win: {
        ...win,
        buyerId: runnerUp.bidderId,
        priceCents: runnerUp.priceCents,
        deadline: now + cfg.paymentDeadlineMs,
        offer: 'runner_up',
        defaulted,
        remindersSent: [],
      },
    };
  }
  return { strike: win.offer === 'winner' ? win.buyerId : null, win: { ...win, status: 'unsold', defaulted } };
}

/** Reminder offsets (time before the deadline) that have come due and were not sent yet. */
export function remindersDue(win: Win, now: number, cfg: AuctionConfig): number[] {
  if (win.status !== 'awaiting_payment' || now > win.deadline) return [];
  return cfg.reminderBeforeDeadlineMs.filter((before) => now >= win.deadline - before && !win.remindersSent.includes(before));
}
