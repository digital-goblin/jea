// Sealed max bids, bidder receipts and the hash-chained ledger.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { Cents } from './engine.ts';

export type LedgerType = 'bid' | 'raise' | 'close';

export interface LedgerEntry {
  lotId: string;
  seq: number;
  type: LedgerType;
  at: number;
  bidderId: string | null;
  /** Public state after this entry. A max is never written here. */
  priceCents: Cents;
  leaderId: string | null;
  endsAt: number;
  /** Hash of the bidder's max and their receipt code. Proves the max later without revealing it now. */
  commitment: string | null;
  requestId: string | null;
  prevHash: string;
  hash: string;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** The key lives in the host's secret store, never in the database. */
export function loadKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error('MAX_BID_KEY must be 32 bytes, base64 encoded');
  return key;
}

/**
 * AES-256-GCM. The lot and bidder are bound in as associated data, so a sealed
 * value copied onto another bidder or lot fails to open. The plaintext is a
 * fixed 8 bytes, so the stored length says nothing about the amount.
 */
export function sealMax(key: Buffer, lotId: string, bidderId: string, maxCents: Cents): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${lotId}|${bidderId}`));
  const plain = Buffer.alloc(8);
  plain.writeBigUInt64BE(BigInt(maxCents));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return ['v1', iv.toString('base64url'), body.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
}

export function openMax(key: Buffer, lotId: string, bidderId: string, sealed: string): Cents {
  const [version, iv, body, tag] = sealed.split('.');
  if (version !== 'v1' || !iv || !body || !tag) throw new Error('sealed max has an unknown format');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(`${lotId}|${bidderId}`));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]);
    return Number(plain.readBigUInt64BE());
  } catch {
    throw new Error('sealed max failed to open');
  }
}

/** Shown to the bidder once and stored nowhere. Without it the commitment cannot be brute-forced. */
export function newReceiptCode(): string {
  return randomBytes(16).toString('base64url');
}

export function commitment(lotId: string, bidderId: string, maxCents: Cents, receiptCode: string): string {
  return sha256(`max-v1|${lotId}|${bidderId}|${maxCents}|${receiptCode}`);
}

export function genesisHash(lotId: string): string {
  return sha256(`ledger-v1|${lotId}`);
}

export function entryHash(e: Omit<LedgerEntry, 'hash'>): string {
  return sha256(
    JSON.stringify([e.lotId, e.seq, e.type, e.at, e.bidderId, e.priceCents, e.leaderId, e.endsAt, e.commitment, e.requestId, e.prevHash]),
  );
}

export type ChainCheck = { ok: true } | { ok: false; atSeq: number; reason: string };

/**
 * Recomputes every hash. An edited row, a missing row or a reordered row breaks
 * the chain. `head` is the lot's own record of the last entry, which catches
 * rows removed from the end.
 */
export function verifyChain(lotId: string, entries: LedgerEntry[], head?: { seq: number; hash: string }): ChainCheck {
  const rows = [...entries].sort((a, b) => a.seq - b.seq);
  let prev = genesisHash(lotId);
  let seq = 0;
  for (const row of rows) {
    seq += 1;
    if (row.lotId !== lotId) return { ok: false, atSeq: row.seq, reason: 'entry belongs to another lot' };
    if (row.seq !== seq) return { ok: false, atSeq: seq, reason: 'missing or duplicated entry' };
    if (row.prevHash !== prev) return { ok: false, atSeq: seq, reason: 'link to previous entry is broken' };
    const { hash, ...body } = row;
    if (entryHash(body) !== hash) return { ok: false, atSeq: seq, reason: 'entry was changed after it was written' };
    prev = hash;
  }
  if (head && (head.seq !== seq || head.hash !== prev)) {
    return { ok: false, atSeq: seq, reason: 'ledger does not end where the lot says it should' };
  }
  return { ok: true };
}
