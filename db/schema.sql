-- Auction app schema (Postgres). Times are epoch milliseconds. Money is integer cents.
-- No column anywhere holds a max bid in the clear: max_bids.sealed is AES-256-GCM
-- ciphertext, and the key lives in the host's secret store.

create table if not exists lots (
  id                text primary key,
  shop              text not null,
  title             text not null,
  start_cents       integer not null check (start_cents > 0),
  opens_at          bigint not null,
  ends_at           bigint not null,
  original_ends_at  bigint not null,
  status            text not null check (status in ('open', 'closed')),
  price_cents       integer not null check (price_cents > 0),
  leader_id         text,
  bid_count         integer not null default 0,
  extensions        integer not null default 0,
  seq               integer not null default 0,
  head_hash         text not null,
  closed_at         bigint
);
create index if not exists lots_due on lots (ends_at) where status = 'open';
create index if not exists lots_shop on lots (shop);

create table if not exists max_bids (
  lot_id      text not null references lots (id),
  bidder_id   text not null,
  sealed      text not null,
  placed_seq  integer not null,
  placed_at   bigint not null,
  primary key (lot_id, bidder_id)
);

create table if not exists ledger (
  lot_id       text not null references lots (id),
  seq          integer not null,
  type         text not null check (type in ('bid', 'raise', 'close')),
  at           bigint not null,
  bidder_id    text,
  price_cents  integer not null,
  leader_id    text,
  ends_at      bigint not null,
  commitment   text,
  request_id   text,
  prev_hash    text not null,
  hash         text not null,
  primary key (lot_id, seq)
);
create unique index if not exists ledger_request on ledger (lot_id, request_id) where request_id is not null;

-- The ledger is append-only. A database owner can still switch this trigger off,
-- which is why every row is also hash-chained: an edit made that way fails verification.
create or replace function ledger_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'ledger is append-only';
end $$;

drop trigger if exists ledger_no_change on ledger;
create trigger ledger_no_change before update or delete on ledger
  for each row execute function ledger_append_only();

drop trigger if exists ledger_no_truncate on ledger;
create trigger ledger_no_truncate before truncate on ledger
  for each statement execute function ledger_append_only();

create table if not exists wins (
  lot_id    text primary key references lots (id),
  status    text not null check (status in ('awaiting_payment', 'paid', 'unsold')),
  deadline  bigint not null,
  data      jsonb not null
);
create index if not exists wins_due on wins (deadline) where status = 'awaiting_payment';

create table if not exists strikes (
  id         bigserial primary key,
  shop       text not null,
  bidder_id  text not null,
  lot_id     text not null,
  at         bigint not null,
  reason     text not null
);
create index if not exists strikes_bidder on strikes (shop, bidder_id, at);
