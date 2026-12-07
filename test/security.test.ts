// Break-it areas: identity, max-bid secrecy, ledger integrity, abuse and load.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitment, sealMax, verifyChain } from '../src/crypto.ts';
import { verifyAppProxy } from '../src/proxy-auth.ts';
import { exportCsv } from '../src/views.ts';
import { MINUTE, SHOP, findSecret, harness, no, ok } from './helpers.ts';

// The two worked examples from shopify.dev "Authenticate app proxies". Shared secret: hush.
const BASE = 'extra=1&extra=2&shop=shop-name.myshopify.com&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555';
const SIGNED_IN = `${BASE}&logged_in_customer_id=1&signature=4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb`;
const SIGNED_OUT = `${BASE}&logged_in_customer_id=&signature=e072b6d7e6622d85912a5214b860d3100dc1e73d9bc29f43796ac8c9ff8093cb`;
const THEN = 1317327555;

test('app-proxy signatures match the examples Shopify publishes', () => {
  assert.deepEqual(verifyAppProxy(SIGNED_IN, 'hush', THEN + 5), { ok: true, shop: 'shop-name.myshopify.com', customerId: '1', timestamp: THEN });
  assert.deepEqual(verifyAppProxy(SIGNED_OUT, 'hush', THEN + 5), { ok: true, shop: 'shop-name.myshopify.com', customerId: null, timestamp: THEN });
});

test('a forged, edited or replayed app-proxy request is refused', () => {
  const swapped = SIGNED_IN.replace('logged_in_customer_id=1', 'logged_in_customer_id=2');
  assert.deepEqual(verifyAppProxy(swapped, 'hush', THEN), { ok: false, code: 'bad_signature' });
  assert.deepEqual(verifyAppProxy(SIGNED_IN.replace('shop-name', 'evil-shop'), 'hush', THEN), { ok: false, code: 'bad_signature' });
  assert.deepEqual(verifyAppProxy(SIGNED_IN, 'wrong-secret', THEN), { ok: false, code: 'bad_signature' });
  assert.deepEqual(verifyAppProxy(BASE, 'hush', THEN), { ok: false, code: 'bad_signature' });
  assert.deepEqual(verifyAppProxy(`${SIGNED_IN}&amount=1`, 'hush', THEN), { ok: false, code: 'bad_signature' });
  // Captured and sent again later: the signature is still valid, the timestamp is not.
  assert.deepEqual(verifyAppProxy(SIGNED_IN, 'hush', THEN + 91), { ok: false, code: 'stale' });
});

test('signed-out, staff and wrong-store requests are refused and logged', async () => {
  const h = harness();
  await h.lot();
  assert.equal(no(await h.bid('lot-1', null, 100)).code, 'sign_in_required');
  assert.equal(no(await h.bid('lot-1', '', 100)).code, 'sign_in_required');
  assert.equal(no(await h.bid('lot-1', 'owner', 100, { isStaff: true })).code, 'staff_not_allowed');
  assert.equal(no(await h.bid('lot-1', 'a', 100, { shop: 'other-store.myshopify.com' })).code, 'not_found');
  assert.equal(no(await h.bid('no-such-lot', 'a', 100)).code, 'not_found');
  assert.equal((await h.store.readLedger('lot-1')).length, 0);
  assert.deepEqual(
    h.logs.map((l) => l.code),
    ['sign_in_required', 'sign_in_required', 'staff_not_allowed', 'not_found', 'not_found'],
  );
  assert.equal(await h.svc.publicView('other-store.myshopify.com', 'lot-1'), null);
});

test('the same request sent twice bids once', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 100, { requestId: 'tap-0001-aaaa' }));
  assert.equal(no(await h.bid('lot-1', 'a', 900, { requestId: 'tap-0001-aaaa' })).code, 'duplicate_request');
  assert.equal(no(await h.bid('lot-1', 'b', 900, { requestId: 'tap-0001-aaaa' })).code, 'duplicate_request');
  assert.equal((await h.store.readLedger('lot-1')).length, 1);
});

test('a sealed max copied onto another bidder does not open', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 100));
  // Someone with database access plants a huge max for b, encrypted for a different bidder.
  h.store.unsafePutMax('lot-1', { bidderId: 'a', sealed: sealMax(h.key, 'lot-1', 'b', 9_000_00), placedSeq: 1, placedAt: h.clock.now });
  await assert.rejects(h.bid('lot-1', 'c', 200), /failed to open/);
});

test('a sealed max never leaves the encrypted column', async () => {
  const h = harness();
  await h.lot();
  const WHALE = 7777;
  const seen: unknown[] = [];
  ok(await h.bid('lot-1', 'whale', WHALE));
  for (const [who, dollars] of [['b', 90], ['c', 150], ['d', 310], ['b', 500]] as const) {
    h.clock.now += 20_000;
    seen.push(ok(await h.bid('lot-1', who, dollars)));
  }
  seen.push(no(await h.bid('lot-1', 'e', 100)));
  seen.push(await h.svc.publicView(SHOP, 'lot-1'));
  seen.push(await h.svc.viewerView(SHOP, 'lot-1', 'b'));
  seen.push(await h.svc.viewerView(SHOP, 'lot-1', 'stranger'));
  seen.push(await h.svc.adminView(SHOP, 'lot-1'));

  h.clock.now += 31 * MINUTE;
  assert.deepEqual((await h.svc.closeDue()).closed, ['lot-1']);
  const admin = await h.svc.adminView(SHOP, 'lot-1');
  assert.ok(admin);
  assert.equal(admin.leaderId, 'whale');
  seen.push(admin, exportCsv([admin]), await h.svc.publicView(SHOP, 'lot-1'), await h.svc.viewerView(SHOP, 'lot-1', 'b'));
  seen.push(await h.svc.readWin(SHOP, 'lot-1'), await h.store.readLedger('lot-1'), h.logs);
  seen.push(JSON.parse(await h.store.dump()));

  seen.forEach((value, i) => assert.equal(findSecret(value, WHALE), null, `output ${i} exposes the max`));
  // Control: the detector does fire on the one view that is allowed to hold it.
  assert.notEqual(findSecret(await h.svc.viewerView(SHOP, 'lot-1', 'whale'), WHALE), null);
});

test('a receipt lets a bidder prove their max later, and nobody else can', async () => {
  const h = harness();
  await h.lot();
  const r = ok(await h.bid('lot-1', 'a', 240));
  const [row] = await h.store.readLedger('lot-1');
  assert.equal(row.hash, r.receipt.entryHash);
  assert.equal(row.commitment, commitment('lot-1', 'a', 240_00, r.receipt.code));
  assert.notEqual(row.commitment, commitment('lot-1', 'a', 250_00, r.receipt.code));
  assert.notEqual(row.commitment, commitment('lot-1', 'a', 240_00, 'guessed-code'));
});

test('an edited, deleted or trimmed ledger row fails verification', async () => {
  const h = harness();
  await h.lot();
  ok(await h.bid('lot-1', 'a', 100));
  ok(await h.bid('lot-1', 'b', 200));
  ok(await h.bid('lot-1', 'c', 300));
  assert.deepEqual(await h.svc.verifyLedger('lot-1'), { ok: true });

  const lot = await h.store.readLot('lot-1');
  assert.ok(lot);
  const head = { seq: lot.seq, hash: lot.headHash };
  const rows = await h.store.readLedger('lot-1');

  const edited = rows.map((r) => (r.seq === 2 ? { ...r, priceCents: r.priceCents - 50_00 } : r));
  assert.deepEqual(verifyChain('lot-1', edited, head), { ok: false, atSeq: 2, reason: 'entry was changed after it was written' });

  const swappedWinner = rows.map((r) => (r.seq === 3 ? { ...r, leaderId: 'friend', bidderId: 'friend' } : r));
  assert.equal(verifyChain('lot-1', swappedWinner, head).ok, false);

  assert.equal(verifyChain('lot-1', rows.filter((r) => r.seq !== 2), head).ok, false);
  assert.deepEqual(verifyChain('lot-1', rows.slice(0, 2), head), { ok: false, atSeq: 2, reason: 'ledger does not end where the lot says it should' });

  // Edit the stored row itself, the way someone with database access would.
  h.store.unsafeLedger('lot-1')[0].priceCents = 1_00;
  assert.equal((await h.svc.verifyLedger('lot-1')).ok, false);
});

test('one account flooding bids is throttled and everyone else still gets through', async () => {
  const h = harness({ rateBurst: 6, rateRefillMs: 2_000 });
  await h.lot();
  const flood = await Promise.all(Array.from({ length: 50 }, (_, i) => h.bid('lot-1', 'flood', 100 + i)));
  const limited = flood.filter((r) => !r.ok && r.code === 'rate_limited');
  assert.equal(limited.length, 44);
  assert.ok(limited.every((r) => !r.ok && (r.retryAfterMs ?? 0) > 0));
  assert.equal(ok(await h.bid('lot-1', 'genuine', 2000)).status, 'leading');
  // Two tokens come back after four seconds.
  h.clock.now += 4_000;
  const later = await Promise.all([h.bid('lot-1', 'flood', 3000), h.bid('lot-1', 'flood', 3100), h.bid('lot-1', 'flood', 3200)]);
  assert.equal(later.filter((r) => !r.ok && r.code === 'rate_limited').length, 1);
});

test('a hostile lot title cannot run as a spreadsheet formula in the export', async () => {
  const h = harness();
  await h.svc.createLot({ id: 'evil', shop: SHOP, title: '=HYPERLINK("http://x","click")', startCents: 60_00, opensAt: h.clock.now, endsAt: h.clock.now + MINUTE });
  const admin = await h.svc.adminView(SHOP, 'evil');
  assert.ok(admin);
  const line = exportCsv([admin]).split('\n')[1];
  assert.ok(line.includes(`"'=HYPERLINK(""http://x"",""click"")"`));
});
