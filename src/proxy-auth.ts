// Verifies that a storefront request really came through Shopify's app proxy.
// Algorithm from shopify.dev "Authenticate app proxies" (read 2026-12-07); the two
// worked examples on that page are test vectors in test/security.test.ts.

import { createHmac, timingSafeEqual } from 'node:crypto';

export type ProxyAuth =
  | { ok: true; shop: string; customerId: string | null; timestamp: number }
  | { ok: false; code: 'bad_signature' | 'stale' | 'bad_shop' | 'bad_customer' };

/**
 * The signature only proves Shopify built the query string. The bidder is whoever
 * `logged_in_customer_id` names, and nothing in the request body may override that.
 * `nowSec` is the server clock; a captured request stops working after `maxSkewSec`.
 */
export function verifyAppProxy(rawQuery: string, secret: string, nowSec: number, maxSkewSec = 90): ProxyAuth {
  const params = new URLSearchParams(rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery);
  const grouped = new Map<string, string[]>();
  let signature = '';
  for (const [key, value] of params) {
    if (key === 'signature') {
      signature = value;
      continue;
    }
    const list = grouped.get(key);
    if (list) list.push(value);
    else grouped.set(key, [value]);
  }
  const message = [...grouped].map(([key, values]) => `${key}=${values.join(',')}`).sort().join('');
  const expected = createHmac('sha256', secret).update(message).digest();
  const given = /^[0-9a-f]{64}$/.test(signature) ? Buffer.from(signature, 'hex') : Buffer.alloc(0);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, code: 'bad_signature' };

  const timestamp = Number(grouped.get('timestamp')?.[0]);
  if (!Number.isInteger(timestamp) || Math.abs(nowSec - timestamp) > maxSkewSec) return { ok: false, code: 'stale' };

  const shop = grouped.get('shop')?.[0] ?? '';
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) return { ok: false, code: 'bad_shop' };

  const customer = grouped.get('logged_in_customer_id')?.[0] ?? '';
  if (customer !== '' && !/^\d{1,20}$/.test(customer)) return { ok: false, code: 'bad_customer' };

  return { ok: true, shop, customerId: customer === '' ? null : customer, timestamp };
}
