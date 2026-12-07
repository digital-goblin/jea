// Postgres store. One transaction per bid, with the lot row locked (SELECT ... FOR UPDATE)
// for the whole transaction. Works with any pool shaped like node-postgres.

import type { LotState } from './engine.ts';
import type { LedgerEntry } from './crypto.ts';
import type { Win } from './payment.ts';
import type { Store, StoredMax, Tx } from './store.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: Row[] }>;
}
export interface PoolLike extends Queryable {
  connect(): Promise<Queryable & { release(): void }>;
}

const num = (v: unknown): number => Number(v);

const lotFrom = (r: Row): LotState => ({
  id: r.id,
  shop: r.shop,
  title: r.title,
  startCents: r.start_cents,
  opensAt: num(r.opens_at),
  endsAt: num(r.ends_at),
  originalEndsAt: num(r.original_ends_at),
  status: r.status,
  priceCents: r.price_cents,
  leaderId: r.leader_id,
  bidCount: r.bid_count,
  extensions: r.extensions,
  seq: r.seq,
  headHash: r.head_hash,
  closedAt: r.closed_at === null ? null : num(r.closed_at),
});

const maxFrom = (r: Row): StoredMax => ({ bidderId: r.bidder_id, sealed: r.sealed, placedSeq: r.placed_seq, placedAt: num(r.placed_at) });

const entryFrom = (r: Row): LedgerEntry => ({
  lotId: r.lot_id,
  seq: r.seq,
  type: r.type,
  at: num(r.at),
  bidderId: r.bidder_id,
  priceCents: r.price_cents,
  leaderId: r.leader_id,
  endsAt: num(r.ends_at),
  commitment: r.commitment,
  requestId: r.request_id,
  prevHash: r.prev_hash,
  hash: r.hash,
});

export class PgStore implements Store {
  private pool: PoolLike;
  private clock: (() => number) | null;

  /** Without a clock the database clock is used, which is the right choice in production. */
  constructor(pool: PoolLike, clock?: () => number) {
    this.pool = pool;
    this.clock = clock ?? null;
  }

  async createLot(lot: LotState): Promise<void> {
    await this.pool.query(
      `insert into lots (id, shop, title, start_cents, opens_at, ends_at, original_ends_at, status, price_cents,
                         leader_id, bid_count, extensions, seq, head_hash, closed_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [lot.id, lot.shop, lot.title, lot.startCents, lot.opensAt, lot.endsAt, lot.originalEndsAt, lot.status, lot.priceCents,
        lot.leaderId, lot.bidCount, lot.extensions, lot.seq, lot.headHash, lot.closedAt],
    );
  }

  async tx<T>(lotId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      const locked = await c.query('select * from lots where id = $1 for update', [lotId]);
      const lot = locked.rows[0] ? lotFrom(locked.rows[0]) : null;
      const now = this.clock
        ? this.clock()
        : num((await c.query('select (extract(epoch from clock_timestamp()) * 1000)::bigint as t')).rows[0].t);
      const shop = lot?.shop ?? '';
      const tx: Tx = {
        now,
        lot,
        getMax: async (bidderId) => {
          const r = await c.query('select * from max_bids where lot_id = $1 and bidder_id = $2', [lotId, bidderId]);
          return r.rows[0] ? maxFrom(r.rows[0]) : null;
        },
        listMaxes: async () => (await c.query('select * from max_bids where lot_id = $1', [lotId])).rows.map(maxFrom),
        putMax: async (m) => {
          await c.query(
            `insert into max_bids (lot_id, bidder_id, sealed, placed_seq, placed_at) values ($1,$2,$3,$4,$5)
             on conflict (lot_id, bidder_id) do update set sealed = excluded.sealed, placed_seq = excluded.placed_seq, placed_at = excluded.placed_at`,
            [lotId, m.bidderId, m.sealed, m.placedSeq, m.placedAt],
          );
        },
        saveLot: async (l) => {
          await c.query(
            `update lots set ends_at = $2, status = $3, price_cents = $4, leader_id = $5, bid_count = $6,
                             extensions = $7, seq = $8, head_hash = $9, closed_at = $10 where id = $1`,
            [l.id, l.endsAt, l.status, l.priceCents, l.leaderId, l.bidCount, l.extensions, l.seq, l.headHash, l.closedAt],
          );
        },
        appendLedger: async (e) => {
          await c.query(
            `insert into ledger (lot_id, seq, type, at, bidder_id, price_cents, leader_id, ends_at, commitment, request_id, prev_hash, hash)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [e.lotId, e.seq, e.type, e.at, e.bidderId, e.priceCents, e.leaderId, e.endsAt, e.commitment, e.requestId, e.prevHash, e.hash],
          );
        },
        findRequest: async (requestId) =>
          (await c.query('select 1 from ledger where lot_id = $1 and request_id = $2', [lotId, requestId])).rows.length > 0,
        countStrikes: async (bidderId, since) =>
          num((await c.query('select count(*) as n from strikes where shop = $1 and bidder_id = $2 and at >= $3', [shop, bidderId, since])).rows[0].n),
        addStrike: async (bidderId, reason) => {
          await c.query('insert into strikes (shop, bidder_id, lot_id, at, reason) values ($1,$2,$3,$4,$5)', [shop, bidderId, lotId, now, reason]);
        },
        getWin: async () => {
          const r = await c.query('select data from wins where lot_id = $1', [lotId]);
          return r.rows[0] ? (r.rows[0].data as Win) : null;
        },
        saveWin: async (w) => {
          await c.query(
            `insert into wins (lot_id, status, deadline, data) values ($1,$2,$3,$4)
             on conflict (lot_id) do update set status = excluded.status, deadline = excluded.deadline, data = excluded.data`,
            [lotId, w.status, w.deadline, JSON.stringify(w)],
          );
        },
      };
      const result = await fn(tx);
      await c.query('commit');
      return result;
    } catch (err) {
      await c.query('rollback').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  async dueLotIds(now: number): Promise<string[]> {
    const r = await this.pool.query(`select id from lots where status = 'open' and ends_at <= $1 order by ends_at`, [now]);
    return r.rows.map((x) => x.id);
  }

  async unsettledWinLotIds(now: number): Promise<string[]> {
    const r = await this.pool.query(`select lot_id from wins where status = 'awaiting_payment' and deadline < $1`, [now]);
    return r.rows.map((x) => x.lot_id);
  }

  async readLot(lotId: string): Promise<LotState | null> {
    const r = await this.pool.query('select * from lots where id = $1', [lotId]);
    return r.rows[0] ? lotFrom(r.rows[0]) : null;
  }

  async readLedger(lotId: string): Promise<LedgerEntry[]> {
    return (await this.pool.query('select * from ledger where lot_id = $1 order by seq', [lotId])).rows.map(entryFrom);
  }

  async readMax(lotId: string, bidderId: string): Promise<StoredMax | null> {
    const r = await this.pool.query('select * from max_bids where lot_id = $1 and bidder_id = $2', [lotId, bidderId]);
    return r.rows[0] ? maxFrom(r.rows[0]) : null;
  }

  async readWin(lotId: string): Promise<Win | null> {
    const r = await this.pool.query('select data from wins where lot_id = $1', [lotId]);
    return r.rows[0] ? (r.rows[0].data as Win) : null;
  }

  async dump(): Promise<string> {
    const out: Record<string, Row[]> = {};
    for (const table of ['lots', 'max_bids', 'ledger', 'wins', 'strikes']) {
      out[table] = (await this.pool.query(`select * from ${table}`)).rows;
    }
    return JSON.stringify(out);
  }
}
