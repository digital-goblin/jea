// Break-it areas: bid races, payment, failure recovery, and the full simulated event.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remindersDue } from '../src/payment.ts';
import { MemoryStore } from '../src/store.ts';
import type { ReplayEvent } from '../sim/simulate.ts';
import { replay, runSimulation } from '../sim/simulate.ts';
import { DAY, HOUR, MINUTE, SHOP, harness, no, ok } from './helpers.ts';

test('300 bids on one lot in the same instant: one winner, nothing lost, nothing doubled', async () => {
  const h = harness();
  await h.lot();
  const amounts = Array.from({ length: 300 }, (_, i) => 60 + ((i * 37) % 290));
  const results = await Promise.all(amounts.map((dollars, i) => h.bid('lot-1', `c${i}`, dollars)));

  const events: (ReplayEvent & { seq: number })[] = [];
  results.forEach((r, i) => {
    if (r.ok) events.push({ seq: r.receipt.seq, bidderId: `c${i}`, max: amounts[i] * 100, kind: 'bid' });
  });
  events.sort((a, b) => a.seq - b.seq);
  assert.ok(events.length > 0 && events.length < 300);
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));

  const lot = await h.store.readLot('lot-1');
  assert.ok(lot);
  const ref = replay(60_00, events, h.cfg);
  assert.equal(lot.leaderId, ref.leaderId);
  assert.equal(lot.priceCents, ref.price);
  assert.equal(lot.bidCount, events.length);
  assert.equal((await h.store.readLedger('lot-1')).length, events.length);
  assert.deepEqual(await h.svc.verifyLedger('lot-1'), { ok: true });
});

test('the close job closes each lot once, however often it runs', async () => {
  const h = harness();
  await h.lot('sold');
  await h.lot('empty');
  ok(await h.bid('sold', 'a', 100));
  assert.deepEqual(await h.svc.closeDue(), { closed: [], failed: [] });
  h.clock.now += 31 * MINUTE;
  const [first, second] = await Promise.all([h.svc.closeDue(), h.svc.closeDue()]);
  assert.deepEqual([...first.closed, ...second.closed].sort(), ['empty', 'sold']);
  assert.deepEqual(await h.svc.closeDue(), { closed: [], failed: [] });
  assert.equal((await h.store.readLedger('sold')).filter((e) => e.type === 'close').length, 1);
  assert.equal((await h.svc.readWin(SHOP, 'sold'))?.buyerId, 'a');
  assert.equal(await h.svc.readWin(SHOP, 'empty'), null);
  assert.equal(no(await h.bid('sold', 'b', 500)).code, 'closed');
});

test('a crash halfway through a close leaves the lot open, and the retry finishes it', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 100));
  h.clock.now += 31 * MINUTE;
  h.faults.next = 'close:after-ledger';
  assert.deepEqual(await h.svc.closeDue(), { closed: [], failed: ['lot-1'] });
  assert.equal((await h.store.readLot('lot-1'))?.status, 'open');
  assert.equal((await h.store.readLedger('lot-1')).some((e) => e.type === 'close'), false);
  assert.equal(await h.svc.readWin(SHOP, 'lot-1'), null);
  assert.deepEqual(await h.svc.closeDue(), { closed: ['lot-1'], failed: [] });
  assert.deepEqual(await h.svc.verifyLedger('lot-1'), { ok: true });
});

test('a crash halfway through a bid leaves no trace, and the same request can be retried', async () => {
  const h = harness();
  await h.lot();
  h.faults.next = 'bid:after-ledger';
  await assert.rejects(h.bid('lot-1', 'a', 100, { requestId: 'tap-0002-bbbb' }), /injected fault/);
  assert.equal((await h.store.readLedger('lot-1')).length, 0);
  assert.equal(await h.store.readMax('lot-1', 'a'), null);
  assert.equal((await h.store.readLot('lot-1'))?.bidCount, 0);
  assert.equal(ok(await h.bid('lot-1', 'a', 100, { requestId: 'tap-0002-bbbb' })).status, 'leading');
});

/** c bids 120, b bids 200, a bids 300. a wins at 210. Without a, b would have paid 130. */
async function soldLot(h: ReturnType<typeof harness>, id = 'lot-1') {
  await h.lot(id);
  ok(await h.bid(id, 'c', 120));
  ok(await h.bid(id, 'b', 200));
  assert.equal(ok(await h.bid(id, 'a', 300)).priceCents, 210_00);
  h.clock.now += 31 * MINUTE;
  await h.svc.closeDue();
  const win = await h.svc.readWin(SHOP, id);
  assert.ok(win);
  return win;
}

test('a winner who pays in time is done, and a second payment is refused', async () => {
  const h = harness();
  const win = await soldLot(h);
  assert.deepEqual([win.status, win.buyerId, win.priceCents, win.deadline], ['awaiting_payment', 'a', 210_00, h.clock.now + 48 * HOUR]);
  h.clock.now += 47 * HOUR;
  assert.equal((await h.svc.markPaid('lot-1', 'order-1001')).ok, true);
  assert.deepEqual(await h.svc.markPaid('lot-1', 'order-1002'), { ok: false, code: 'already_paid' });
  assert.equal((await h.svc.readWin(SHOP, 'lot-1'))?.orderRef, 'order-1001');
  h.clock.now += 5 * HOUR;
  assert.deepEqual(await h.svc.settleDue(), { settled: [] });
});

test('a winner who never pays gets a strike and the runner-up is offered a fair price', async () => {
  const h = harness();
  await soldLot(h);
  h.clock.now += 48 * HOUR + 1;
  // Paying after the deadline is refused even before the settle job has run.
  assert.deepEqual(await h.svc.markPaid('lot-1', 'late'), { ok: false, code: 'deadline_passed' });
  assert.deepEqual(await h.svc.settleDue(), { settled: ['lot-1'] });
  const offer = await h.svc.readWin(SHOP, 'lot-1');
  assert.ok(offer);
  assert.deepEqual([offer.status, offer.offer, offer.buyerId, offer.priceCents], ['awaiting_payment', 'runner_up', 'b', 130_00]);
  assert.equal(offer.deadline, h.clock.now + 48 * HOUR);
  assert.deepEqual(offer.defaulted, ['a']);
  assert.equal(JSON.parse(await h.store.dump()).strikes.length, 1);
  assert.equal((await h.svc.markPaid('lot-1', 'order-2001')).ok, true);
});

test('a runner-up who passes gets no strike and the lot ends unsold', async () => {
  const h = harness();
  await soldLot(h);
  h.clock.now += 48 * HOUR + 1;
  await h.svc.settleDue();
  h.clock.now += 48 * HOUR + 1;
  assert.deepEqual(await h.svc.settleDue(), { settled: ['lot-1'] });
  const end = await h.svc.readWin(SHOP, 'lot-1');
  assert.ok(end);
  assert.deepEqual([end.status, end.defaulted], ['unsold', ['a', 'b']]);
  const strikes = JSON.parse(await h.store.dump()).strikes as { bidderId: string }[];
  assert.deepEqual(strikes.map((s) => s.bidderId), ['a']);
  assert.deepEqual(await h.svc.markPaid('lot-1', 'too-late'), { ok: false, code: 'not_awaiting_payment' });
  assert.deepEqual(await h.svc.settleDue(), { settled: [] });
});

test('a lot with one bidder and no payment ends unsold', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 100));
  h.clock.now += 31 * MINUTE;
  await h.svc.closeDue();
  h.clock.now += 48 * HOUR + 1;
  await h.svc.settleDue();
  assert.equal((await h.svc.readWin(SHOP, 'lot-1'))?.status, 'unsold');
});

test('two unpaid wins block a bidder for 90 days', async () => {
  const h = harness();
  for (const id of ['one', 'two']) {
    await h.lot(id);
    ok(await h.bid(id, 'a', 100));
  }
  h.clock.now += 31 * MINUTE;
  await h.svc.closeDue();
  h.clock.now += 48 * HOUR + 1;
  await h.svc.settleDue();
  await h.lot('three', 60, 60 * 24 * 100);
  assert.equal(no(await h.bid('three', 'a', 100)).code, 'blocked_strikes');
  assert.equal(ok(await h.bid('three', 'b', 100)).status, 'leading');
  // The block runs for the full 90 days from the latest strike, to the millisecond.
  h.clock.now += 90 * DAY;
  assert.equal(no(await h.bid('three', 'a', 200)).code, 'blocked_strikes');
  h.clock.now += 1;
  assert.equal(ok(await h.bid('three', 'a', 200)).status, 'leading');
});

test('payment reminders come due 24 hours and 2 hours before the deadline', async () => {
  const h = harness();
  const win = await soldLot(h);
  assert.deepEqual(remindersDue(win, win.deadline - 25 * HOUR, h.cfg), []);
  assert.deepEqual(remindersDue(win, win.deadline - 23 * HOUR, h.cfg), [24 * HOUR]);
  assert.deepEqual(remindersDue({ ...win, remindersSent: [24 * HOUR] }, win.deadline - HOUR, h.cfg), [2 * HOUR]);
  assert.deepEqual(remindersDue(win, win.deadline + 1, h.cfg), []);
});

for (const seed of [1, 7, 20261207]) {
  test(`simulated event, seed ${seed}: 200 bidders, 30 lots, no rule broken`, async () => {
    const result = await runSimulation({ seed, bidders: 200, lots: 30, makeStore: (clock) => new MemoryStore(clock) });
    assert.deepEqual(result.violations, []);
    assert.ok(result.accepted > 300, `only ${result.accepted} bids were accepted`);
    assert.ok(result.lotsSold > 20);
    assert.ok(result.extensions > 0, 'no late bid ever extended a lot');
    for (const code of ['invalid_amount', 'duplicate_request', 'sign_in_required', 'staff_not_allowed', 'not_found', 'invalid_request', 'below_minimum']) {
      assert.ok((result.rejected[code] ?? 0) > 0, `the simulation never exercised ${code}`);
    }
  });
}
