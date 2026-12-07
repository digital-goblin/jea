// Break-it areas: proxy logic, clock edges, input.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, incrementFor } from '../src/engine.ts';
import { MINUTE, SHOP, harness, no, ok } from './helpers.ts';

test('increment tiers switch exactly on the boundary', () => {
  assert.equal(incrementFor(99_00, DEFAULT_CONFIG), 5_00);
  assert.equal(incrementFor(100_00, DEFAULT_CONFIG), 10_00);
  assert.equal(incrementFor(499_00, DEFAULT_CONFIG), 10_00);
  assert.equal(incrementFor(500_00, DEFAULT_CONFIG), 25_00);
});

test('the first bid opens at the start price, whatever the max', async () => {
  const h = harness();
  await h.lot();
  const r = ok(await h.bid('lot-1', 'a', 400));
  assert.equal(r.status, 'leading');
  assert.equal(r.priceCents, 60_00);
  assert.equal(r.yourMaxCents, 400_00);
});

test('a lower bid moves the price to that bid plus one step, and the leader holds', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 200));
  const r = ok(await h.bid('lot-1', 'b', 90));
  assert.equal(r.status, 'outbid');
  assert.equal(r.priceCents, 95_00);
  assert.equal((await h.store.readLot('lot-1'))?.leaderId, 'a');
});

test('the price is capped at the leader max', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 100));
  assert.equal(ok(await h.bid('lot-1', 'b', 97)).priceCents, 100_00);
});

test('a higher bid takes the lead one step above the old max, capped at its own max', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 100));
  const big = ok(await h.bid('lot-1', 'b', 300));
  assert.equal(big.status, 'leading');
  assert.equal(big.priceCents, 110_00);

  await h.lot('lot-2');
  ok(await h.bid('lot-2', 'a', 100));
  assert.equal(ok(await h.bid('lot-2', 'b', 104)).priceCents, 104_00);
});

test('on equal maxes the earlier bid keeps the lead', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 150));
  const r = ok(await h.bid('lot-1', 'b', 150));
  assert.equal(r.status, 'outbid');
  assert.equal(r.priceCents, 150_00);
  assert.equal((await h.store.readLot('lot-1'))?.leaderId, 'a');
  const low = no(await h.bid('lot-1', 'c', 155));
  assert.equal(low.code, 'below_minimum');
  assert.equal(low.minNextCents, 160_00);
});

test('a leader raising their own max changes nothing anyone else can see', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 100));
  ok(await h.bid('lot-1', 'b', 80));
  const before = await h.svc.publicView(SHOP, 'lot-1');
  const raise = ok(await h.bid('lot-1', 'a', 300));
  assert.equal(raise.raised, true);
  assert.equal(raise.priceCents, 85_00);
  assert.deepEqual(await h.svc.publicView(SHOP, 'lot-1'), before);
  assert.equal(no(await h.bid('lot-1', 'a', 300)).code, 'not_higher_than_own_max');
  assert.equal(no(await h.bid('lot-1', 'a', 200)).code, 'not_higher_than_own_max');
  // The raised max is live: a challenger now has to beat 300.
  const r = ok(await h.bid('lot-1', 'b', 250));
  assert.equal(r.status, 'outbid');
  assert.equal(r.priceCents, 260_00);
});

test('a bid below the next minimum is refused and told the minimum', async () => {
  const h = harness();
  await h.lot();
  assert.equal(no(await h.bid('lot-1', 'a', 59)).minNextCents, 60_00);
  ok(await h.bid('lot-1', 'a', 100));
  const r = no(await h.bid('lot-1', 'b', 64));
  assert.equal(r.code, 'below_minimum');
  assert.equal(r.minNextCents, 65_00);
});

test('a bid one millisecond before the end lands and extends the lot', async () => {
  const h = harness();
  const lot = await h.lot();
  h.clock.now = lot.endsAt - 1;
  const r = ok(await h.bid('lot-1', 'a', 100));
  assert.equal(r.extended, true);
  assert.equal(r.endsAt, h.clock.now + 5 * MINUTE);
});

test('a bid at the end time, or after it, is refused even before the close job has run', async () => {
  const h = harness();
  const lot = await h.lot();
  h.clock.now = lot.endsAt;
  assert.equal(no(await h.bid('lot-1', 'a', 100)).code, 'closed');
  h.clock.now = lot.endsAt + 1;
  assert.equal(no(await h.bid('lot-1', 'a', 100)).code, 'closed');
  assert.equal((await h.store.readLedger('lot-1')).length, 0);
});

test('the extension window boundary is exact', async () => {
  const h = harness();
  const lot = await h.lot();
  h.clock.now = lot.endsAt - 5 * MINUTE - 1;
  assert.equal(ok(await h.bid('lot-1', 'a', 100)).extended, false);
  h.clock.now = lot.endsAt - 5 * MINUTE;
  const r = ok(await h.bid('lot-1', 'b', 200));
  assert.equal(r.extended, true);
  assert.equal(r.endsAt, lot.endsAt);
});

test('each late bid extends once and the end never moves earlier', async () => {
  const h = harness();
  const lot = await h.lot();
  h.clock.now = lot.endsAt - 10_000;
  const first = ok(await h.bid('lot-1', 'a', 100));
  h.clock.now += 1_000;
  const second = ok(await h.bid('lot-1', 'b', 200));
  assert.equal(second.endsAt, first.endsAt + 1_000);
  assert.equal((await h.store.readLot('lot-1'))?.extensions, 2);
  // A raise in the window is private, so it does not extend.
  h.clock.now += 1_000;
  const raise = ok(await h.bid('lot-1', 'b', 400));
  assert.equal(raise.extended, false);
  assert.equal(raise.endsAt, second.endsAt);
});

test('a lot that has not opened refuses bids', async () => {
  const h = harness();
  await h.svc.createLot({ id: 'later', shop: SHOP, title: 'Later', startCents: 60_00, opensAt: h.clock.now + MINUTE, endsAt: h.clock.now + 10 * MINUTE });
  assert.equal(no(await h.bid('later', 'a', 100)).code, 'not_open_yet');
});

test('the request carries no client time, so a wrong device clock cannot matter', async () => {
  const h = harness();
  const lot = await h.lot();
  h.clock.now = lot.endsAt + 1;
  const r = no(await h.bid('lot-1', 'a', 100, { clientTime: lot.endsAt - 60_000 } as never));
  assert.equal(r.code, 'closed');
});

test('malformed amounts are refused and leave nothing behind', async () => {
  const h = harness();
  await h.lot();
  const bad: unknown[] = [-5, 0, 60.5, Number.NaN, Number.POSITIVE_INFINITY, 1e15, '100', '<script>alert(1)</script>', null, undefined, {}, [], true];
  for (const amount of bad) assert.equal(no(await h.bid('lot-1', 'a', amount)).code, 'invalid_amount', `amount ${String(amount)}`);
  assert.equal(no(await h.bid('lot-1', 'a', h.cfg.maxBidCents / 100 + 1)).code, 'invalid_amount');
  for (const requestId of ['', 'short', '<img src=x onerror=1>', 'a'.repeat(65), 42, null]) {
    assert.equal(no(await h.bid('lot-1', 'a', 100, { requestId })).code, 'invalid_request');
  }
  assert.equal(no(await h.bid('lot-1', '<b>x</b>', 100)).code, 'invalid_request');
  assert.equal(no(await h.bid('../lot-1', 'a', 100)).code, 'invalid_request');
  assert.equal((await h.store.readLedger('lot-1')).length, 0);
  assert.equal((await h.store.readLot('lot-1'))?.bidCount, 0);
});

test('a lot cannot be created with a bad price, bad times or an empty title', async () => {
  const h = harness();
  const base = { id: 'x', shop: SHOP, title: 'X', startCents: 60_00, opensAt: h.clock.now, endsAt: h.clock.now + MINUTE };
  await assert.rejects(h.svc.createLot({ ...base, startCents: 60_50 }));
  await assert.rejects(h.svc.createLot({ ...base, startCents: -1 }));
  await assert.rejects(h.svc.createLot({ ...base, endsAt: base.opensAt }));
  await assert.rejects(h.svc.createLot({ ...base, title: '  ' }));
  await assert.rejects(h.svc.createLot({ ...base, id: 'bad id' }));
});
