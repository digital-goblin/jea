# Auction app

A sealed-bid auction app for Shopify stores. This repository holds the part that
must be right before anything else is built on it: the bid rules, the sealed
storage for max bids, the tamper-evident bid ledger, the payment follow-up, and
a test suite that attacks all of it with simulated bidders.

## What works today

| Piece | File | What it does |
| --- | --- | --- |
| Bid rules | `src/engine.ts` | Proxy bidding, increments, ties, late-bid extension, closing. Pure functions, no I/O. |
| Sealed max bids | `src/crypto.ts` | Each max is encrypted with a key the database never holds. Bidder receipts. Hash-chained ledger. |
| Payment follow-up | `src/payment.ts` | Deadline, reminders, strikes, one offer to the runner-up. |
| Storage | `src/store.ts`, `src/store-pg.ts`, `db/schema.sql` | In-memory store for tests, Postgres store for real use. One lock per lot. |
| Service | `src/service.ts` | The only entry point for a bid. Validation, rate limit, idempotency, logging. |
| Views | `src/views.ts` | Public, bidder and store-owner views, and the CSV export. |
| Request check | `src/proxy-auth.ts` | Verifies Shopify's app-proxy signature. Identity comes from nowhere else. |
| Simulator | `sim/simulate.ts` | Scripted bidders run whole auctions and check every rule after every step. |

## What is not built yet

- The Shopify app shell (OAuth, session storage, admin pages). Generate it with
  `shopify app init` once a Partner organization and a development store exist.
- The app-proxy route, the theme block (the bid box), draft-order checkout and
  the paid-order webhook.
- Email and SMS events (outbid, won, payment reminder).
- Void and correction tools for the store owner.

## Run it

Needs Node 22.18 or newer.

```
npm install
npm test                 # rules, security and system tests, in memory
npm run typecheck
npm run sim -- --seed 7 --bidders 500 --lots 60
```

To include the Postgres tests, point `DATABASE_URL` at a throwaway database
whose name ends in `_test`. The tests drop and recreate its public schema, and
they refuse to run against any other name.

```
DATABASE_URL=postgres://user:pass@localhost:5432/auction_test npm test
```

A simulation prints its seed. The same seed replays the same auction, bid for bid.

## The rules, in short

- A bid is the most a bidder will pay. Nobody else ever sees it, the store owner included.
- The price is the second-highest max plus one increment, capped at the leader's max.
- On equal maxes the earlier bid leads.
- A leader raising their own max changes nothing anyone else can see: no price
  move, no bid count, no extension, no history row in any view.
- A bid inside the last five minutes moves the end to five minutes from that bid.
- Every signal a shopper sees (bid count, bidders, "hot", "extended") is a real
  count from the ledger. None is derived from a max.

## The ten break-it areas and where each is tested

| Area | Tests |
| --- | --- |
| Bid races | `system.test.ts` 300 bids in the same instant; `pg.test.ts` 300 bids over 20 connections |
| Clock edges | `rules.test.ts` last millisecond, exact end, window boundary, end never moves earlier |
| Proxy logic | `rules.test.ts`; every simulated auction is replayed by a second, independent implementation |
| Identity | `security.test.ts` Shopify's published signature vectors, forged and replayed requests, signed-out, staff, wrong store |
| Max-bid secrecy | `security.test.ts` canary max searched for in every view, response, log, export and database dump |
| Ledger integrity | `security.test.ts` edited, deleted and trimmed rows; `pg.test.ts` database triggers and a forced edit |
| Abuse and load | `security.test.ts` one account flooding; `sim/` chaos bidders |
| Input | `rules.test.ts` garbage amounts; `security.test.ts` spreadsheet-formula injection in the export |
| Payment | `system.test.ts` paid, unpaid, late, runner-up, strikes, reminders |
| Failure recovery | `system.test.ts`, `pg.test.ts` crash halfway through a bid and through a close |

## Defaults that are assumptions

All of these live in `DEFAULT_CONFIG` in `src/engine.ts` and none has been
signed off. Change the value and the tests that state it.

| Setting | Value |
| --- | --- |
| Increments | $5 under $100, $10 under $500, $25 above |
| Bid amounts | Whole dollars |
| Largest bid accepted | $100,000 |
| Late-bid extension | 5 minutes, no cap on the number of extensions |
| Payment deadline | 48 hours |
| Reminders | 24 hours and 2 hours before the deadline |
| Strikes | 2 unpaid wins in 90 days blocks bidding |
| Runner-up | Offered once, at the price they would have paid without the winner. No strike for passing. |
| "Hot" badge | 5 bids in 10 minutes |
| Rate limit | 6 bids at once, then one every 2 seconds, per bidder |

## Known limits

- The rate limiter is per process. With more than one server it needs a shared store.
- The ledger's last hash is stored in the same database as the ledger. Someone
  with full database access could rewrite both. Publishing the last hash
  somewhere else at close would shut that door.
- Whoever holds `MAX_BID_KEY` and the database together can read max bids. The
  key belongs in the host's secret store, away from anyone with store-owner access.
- Timing is the database server's clock in production. Tests inject their own.
