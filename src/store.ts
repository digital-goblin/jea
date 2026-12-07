// Storage contract, plus an in-memory store for tests and simulations.
// Every write to a lot goes through tx(), which holds that lot exclusively and
// commits everything or nothing.

import type { LotState } from './engine.ts';
import type { LedgerEntry } from './crypto.ts';
import type { Win } from './payment.ts';

export interface StoredMax {
  bidderId: string;
  /** Output of sealMax(). The store never sees the amount. */
  sealed: string;
  placedSeq: number;
  placedAt: number;
}

export interface Strike {
  shop: string;
  bidderId: string;
  lotId: string;
  at: number;
  reason: string;
}

export interface Tx {
  /** Server time, read after the lot lock is held, so ledger order and time order agree. */
  readonly now: number;
  readonly lot: LotState | null;
  getMax(bidderId: string): Promise<StoredMax | null>;
  listMaxes(): Promise<StoredMax[]>;
  putMax(max: StoredMax): Promise<void>;
  saveLot(lot: LotState): Promise<void>;
  appendLedger(entry: LedgerEntry): Promise<void>;
  findRequest(requestId: string): Promise<boolean>;
  countStrikes(bidderId: string, since: number): Promise<number>;
  addStrike(bidderId: string, reason: string): Promise<void>;
  getWin(): Promise<Win | null>;
  saveWin(win: Win): Promise<void>;
}

export interface Store {
  createLot(lot: LotState): Promise<void>;
  tx<T>(lotId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  dueLotIds(now: number): Promise<string[]>;
  unsettledWinLotIds(now: number): Promise<string[]>;
  readLot(lotId: string): Promise<LotState | null>;
  readLedger(lotId: string): Promise<LedgerEntry[]>;
  readMax(lotId: string, bidderId: string): Promise<StoredMax | null>;
  readWin(lotId: string): Promise<Win | null>;
  /** Everything at rest, as JSON text. Used by the secrecy tests. */
  dump(): Promise<string>;
}

export class MemoryStore implements Store {
  private clock: () => number;
  private lots = new Map<string, LotState>();
  private maxes = new Map<string, Map<string, StoredMax>>();
  private ledgers = new Map<string, LedgerEntry[]>();
  private wins = new Map<string, Win>();
  private strikes: Strike[] = [];
  private locks = new Map<string, Promise<void>>();

  constructor(clock: () => number) {
    this.clock = clock;
  }

  async createLot(lot: LotState): Promise<void> {
    if (this.lots.has(lot.id)) throw new Error(`lot ${lot.id} already exists`);
    this.lots.set(lot.id, { ...lot });
    this.maxes.set(lot.id, new Map());
    this.ledgers.set(lot.id, []);
  }

  async tx<T>(lotId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const previous = this.locks.get(lotId) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(lotId, previous.then(() => gate));
    await previous;
    try {
      const current = this.lots.get(lotId);
      const shop = current?.shop ?? '';
      const now = this.clock();
      const ledger = this.ledgers.get(lotId) ?? [];
      const stored = this.maxes.get(lotId) ?? new Map<string, StoredMax>();
      const pending = {
        lot: null as LotState | null,
        maxes: new Map<string, StoredMax>(),
        ledger: [] as LedgerEntry[],
        win: null as Win | null,
        strikes: [] as Strike[],
      };
      const tx: Tx = {
        now,
        lot: current ? { ...current } : null,
        getMax: async (bidderId) => pending.maxes.get(bidderId) ?? stored.get(bidderId) ?? null,
        listMaxes: async () => [...new Map([...stored, ...pending.maxes]).values()],
        putMax: async (max) => {
          pending.maxes.set(max.bidderId, { ...max });
        },
        saveLot: async (lot) => {
          pending.lot = { ...lot };
        },
        appendLedger: async (entry) => {
          const all = [...ledger, ...pending.ledger];
          if (all.some((e) => e.seq === entry.seq)) throw new Error('duplicate ledger sequence');
          if (entry.requestId !== null && all.some((e) => e.requestId === entry.requestId)) throw new Error('duplicate request id');
          pending.ledger.push({ ...entry });
        },
        findRequest: async (requestId) => ledger.some((e) => e.requestId === requestId),
        countStrikes: async (bidderId, since) =>
          this.strikes.filter((s) => s.shop === shop && s.bidderId === bidderId && s.at >= since).length,
        addStrike: async (bidderId, reason) => {
          pending.strikes.push({ shop, bidderId, lotId, at: now, reason });
        },
        getWin: async () => structuredClone(pending.win ?? this.wins.get(lotId) ?? null),
        saveWin: async (win) => {
          pending.win = structuredClone(win);
        },
      };
      const result = await fn(tx);
      // Commit. Nothing above touched stored state, so a throw before this line leaves no trace.
      if (pending.lot) this.lots.set(lotId, pending.lot);
      for (const [bidderId, max] of pending.maxes) stored.set(bidderId, max);
      ledger.push(...pending.ledger);
      if (pending.win) this.wins.set(lotId, pending.win);
      this.strikes.push(...pending.strikes);
      return result;
    } finally {
      release();
    }
  }

  async dueLotIds(now: number): Promise<string[]> {
    return [...this.lots.values()]
      .filter((l) => l.status === 'open' && l.endsAt <= now)
      .sort((a, b) => a.endsAt - b.endsAt)
      .map((l) => l.id);
  }

  async unsettledWinLotIds(now: number): Promise<string[]> {
    return [...this.wins.values()].filter((w) => w.status === 'awaiting_payment' && w.deadline < now).map((w) => w.lotId);
  }

  async readLot(lotId: string): Promise<LotState | null> {
    const lot = this.lots.get(lotId);
    return lot ? { ...lot } : null;
  }

  async readLedger(lotId: string): Promise<LedgerEntry[]> {
    return (this.ledgers.get(lotId) ?? []).map((e) => ({ ...e }));
  }

  async readMax(lotId: string, bidderId: string): Promise<StoredMax | null> {
    return this.maxes.get(lotId)?.get(bidderId) ?? null;
  }

  async readWin(lotId: string): Promise<Win | null> {
    return structuredClone(this.wins.get(lotId) ?? null);
  }

  async dump(): Promise<string> {
    return JSON.stringify({
      lots: [...this.lots.values()],
      maxBids: [...this.maxes].flatMap(([lotId, m]) => [...m.values()].map((x) => ({ lotId, ...x }))),
      ledger: [...this.ledgers.values()].flat(),
      wins: [...this.wins.values()],
      strikes: this.strikes,
    });
  }

  /** Tests only: the live ledger rows, to simulate someone editing the database directly. */
  unsafeLedger(lotId: string): LedgerEntry[] {
    return this.ledgers.get(lotId) ?? [];
  }

  /** Tests only: overwrite a stored max the way a direct database edit would. */
  unsafePutMax(lotId: string, max: StoredMax): void {
    this.maxes.get(lotId)?.set(max.bidderId, max);
  }
}
