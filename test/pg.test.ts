// The same break-it checks against a real Postgres, where the row lock does the work.
// Skipped unless DATABASE_URL points at a database whose name ends in _test.
// The run drops and recreates that database's public schema.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { DEFAULT_CONFIG } from '../src/engine.ts';
import { AuctionService } from '../src/service.ts';
import { PgStore } from '../src/store-pg.ts';
import type { ReplayEvent } from '../sim/simulate.ts';
import { replay, runSimulation } from '../sim/simulate.ts';

const url = process.env.DATABASE_URL ?? '';
const usable = /_test(\?|$)/.test(url);
const opts = { skip: usable ? false : 'set DATABASE_URL to a database whose name ends in _test' };
const SHOP = 'pg-store.myshopify.com';

let pool: pg.Pool;

before(async () => {
  if (!usable) return;
  pool = new pg.Pool({ connectionString: url, max: 20 });
  await pool.query('drop schema if exists public cascade; create schema public;');
  await pool.query(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
});

after(async () => {
  if (pool) await pool.end();
});

const service = (fault?: (stage: string) => void) => {
  const store = new PgStore(pool);
  const cfg = { ...DEFAULT_CONFIG, rateBurst: 10_000 };
  return { store, cfg, svc: new AuctionService({ store, key: randomBytes(32), cfg, fault }) };
};

const newLot = (svc: AuctionService, id: string, minutes = 30) =>
  svc.createLot({ id, shop: SHOP, title: 'Postgres lot', startCents: 60_00, opensAt: Date.now() - 1_000, endsAt: Date.now() + minutes * 60_000 });

test('postgres: 300 concurrent bids on one lot over 20 connections', opts, async () => {
  const { store, cfg, svc } = service();
  await newLot(svc, 'race');
  const amounts = Array.from({ length: 300 }, (_, i) => 60 + ((i * 37) % 290));
  const results = await Promise.all(
    amounts.map((dollars, i) =>
      svc.placeBid({ shop: SHOP, lotId: 'race', bidderId: `c${i}`, isStaff: false, amountCents: dollars * 100, requestId: `race-${i}-abcdef` }),
    ),
  );
  const events: (ReplayEvent & { seq: number })[] = [];
  results.forEach((r, i) => {
    if (r.ok) events.push({ seq: r.receipt.seq, bidderId: `c${i}`, max: amounts[i] * 100, kind: 'bid' });
  });
  events.sort((a, b) => a.seq - b.seq);
  assert.ok(events.length > 0);
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));

  const lot = await store.readLot('race');
  assert.ok(lot);
  const ref = replay(60_00, events, cfg);
  assert.deepEqual([lot.leaderId, lot.priceCents, lot.bidCount], [ref.leaderId, ref.price, events.length]);
  const ledger = await store.readLedger('race');
  assert.equal(ledger.length, events.length);
  for (let i = 1; i < ledger.length; i++) assert.ok(ledger[i].at >= ledger[i - 1].at, 'ledger order must match server time');
  assert.deepEqual(await svc.verifyLedger('race'), { ok: true });
});

test('postgres: the same request racing itself bids once', opts, async () => {
  const { store, svc } = service();
  await newLot(svc, 'dupe');
  const same = { shop: SHOP, lotId: 'dupe', bidderId: 'c1', isStaff: false, amountCents: 100_00, requestId: 'tap-0003-cccc' };
  const results = await Promise.all(Array.from({ length: 10 }, () => svc.placeBid(same)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => !r.ok && r.code === 'duplicate_request').length, 9);
  assert.equal((await store.readLedger('dupe')).length, 1);
});

test('postgres: the ledger refuses edits, and an edit forced past the trigger fails verification', opts, async () => {
  const { svc } = service();
  await newLot(svc, 'tamper');
  for (const [who, cents] of [['a', 100_00], ['b', 200_00], ['c', 300_00]] as const) {
    await svc.placeBid({ shop: SHOP, lotId: 'tamper', bidderId: who, isStaff: false, amountCents: cents, requestId: `tamper-${who}-abcdef` });
  }
  await assert.rejects(pool.query(`update ledger set price_cents = 1 where lot_id = 'tamper' and seq = 2`), /append-only/);
  await assert.rejects(pool.query(`delete from ledger where lot_id = 'tamper' and seq = 2`), /append-only/);
  await assert.rejects(pool.query('truncate ledger'), /append-only/);
  assert.deepEqual(await svc.verifyLedger('tamper'), { ok: true });

  await pool.query('alter table ledger disable trigger ledger_no_change');
  await pool.query(`update ledger set price_cents = price_cents - 5000 where lot_id = 'tamper' and seq = 2`);
  await pool.query('alter table ledger enable trigger ledger_no_change');
  const check = await svc.verifyLedger('tamper');
  assert.deepEqual(check, { ok: false, atSeq: 2, reason: 'entry was changed after it was written' });
});

test('postgres: a crash mid-bid and mid-close rolls back completely', opts, async () => {
  const faults = { next: null as string | null };
  const { store, svc } = service((stage) => {
    if (faults.next === stage) {
      faults.next = null;
      throw new Error(`injected fault at ${stage}`);
    }
  });
  await svc.createLot({ id: 'crash', shop: SHOP, title: 'Crash lot', startCents: 60_00, opensAt: Date.now() - 1_000, endsAt: Date.now() + 1_500 });
  const bid = { shop: SHOP, lotId: 'crash', bidderId: 'a', isStaff: false, amountCents: 100_00, requestId: 'tap-0004-dddd' };

  faults.next = 'bid:after-ledger';
  await assert.rejects(svc.placeBid(bid), /injected fault/);
  assert.equal((await store.readLedger('crash')).length, 0);
  assert.equal(await store.readMax('crash', 'a'), null);
  const accepted = await svc.placeBid(bid);
  assert.equal(accepted.ok, true);

  // The late bid extended the lot by the 5 minute window, so move the end back to make it due.
  await pool.query(`update lots set ends_at = $1 where id = 'crash'`, [Date.now() - 1]);
  faults.next = 'close:after-ledger';
  assert.deepEqual(await svc.closeDue(), { closed: [], failed: ['crash'] });
  assert.equal((await store.readLot('crash'))?.status, 'open');
  assert.equal(await store.readWin('crash'), null);
  const [one, two] = await Promise.all([svc.closeDue(), svc.closeDue()]);
  assert.deepEqual([...one.closed, ...two.closed], ['crash']);
  assert.equal((await store.readLedger('crash')).filter((e) => e.type === 'close').length, 1);
  assert.equal((await store.readWin('crash'))?.buyerId, 'a');
});

test('postgres: nothing at rest holds a max in the clear', opts, async () => {
  const { store, svc } = service();
  await newLot(svc, 'secret');
  await svc.placeBid({ shop: SHOP, lotId: 'secret', bidderId: 'whale', isStaff: false, amountCents: 7777_00, requestId: 'secret-whale-abcdef' });
  await svc.placeBid({ shop: SHOP, lotId: 'secret', bidderId: 'b', isStaff: false, amountCents: 150_00, requestId: 'secret-b-abcdef' });
  const tables = JSON.parse(await store.dump()) as Record<string, Record<string, unknown>[]>;
  for (const row of [...tables.lots, ...tables.ledger, ...tables.max_bids].filter((r) => r.lot_id === 'secret' || r.id === 'secret')) {
    for (const [column, value] of Object.entries(row)) {
      if (column === 'sealed' || /hash|commitment/.test(column)) continue;
      assert.ok(!String(value).includes('7777'), `column ${column} exposes the max`);
    }
  }
  const columns = await pool.query(`select column_name from information_schema.columns where table_schema = 'public' and column_name ilike '%max%'`);
  assert.deepEqual(columns.rows, []);
});

test('postgres: simulated event, 60 bidders and 8 lots, no rule broken', opts, async () => {
  const result = await runSimulation({ seed: 11, bidders: 60, lots: 8, makeStore: (clock) => new PgStore(pool, clock) });
  assert.deepEqual(result.violations, []);
  assert.ok(result.accepted > 50);
});
