-- Incremental (delta) pool sync. Additive and safe to run on a live project.
-- Run this once in the Supabase SQL Editor after `pool_invoices.sql` (and
-- ideally after `pool_compact_rows.sql`).
--
-- What it adds:
--   * `pool_invoices.sync_rev`: updated on every insert/update.
--   * `pool_sync_log`: one lightweight change event (uuid + upsert/delete) per
--     cloud mutation, consumed by devices with an increasing local cursor.
--
-- The app probes these objects. Until this migration is applied it keeps using
-- the existing full-metadata sync path; old app versions keep working too
-- because no existing columns or RLS policies are changed.

create sequence if not exists public.pool_sync_seq;

alter table public.pool_invoices
  add column if not exists sync_rev bigint not null default 0;

create index if not exists idx_pool_invoices_sync_rev
  on public.pool_invoices (sync_rev);

-- Event log for hard deletes as well as inserts/updates. Only uuid and the
-- operation are stored (the app fetches authoritative current rows), so the
-- log stays small even for large imports.
create table if not exists public.pool_sync_log (
  seq bigint generated always as identity primary key,
  uuid text not null default '',
  op text not null check (op in ('upsert', 'delete')),
  changed_at timestamptz not null default now()
);

create index if not exists idx_pool_sync_log_seq
  on public.pool_sync_log (seq);

alter table public.pool_sync_log enable row level security;

revoke insert, update, delete on public.pool_sync_log from anon, authenticated;
grant select on public.pool_sync_log to authenticated;

drop policy if exists "pool sync log read" on public.pool_sync_log;
create policy "pool sync log read" on public.pool_sync_log
  for select to authenticated using ((select auth.uid()) is not null);

-- Remove/recreate triggers so this file is safe to re-run.
drop trigger if exists trg_pool_invoices_delta on public.pool_invoices;
drop trigger if exists trg_pool_invoices_delta_rev on public.pool_invoices;
drop trigger if exists trg_pool_invoices_delta_log on public.pool_invoices;
drop function if exists public.pool_invoices_delta_touch();

-- Existing rows are assigned a revision, but are NOT written to the log:
-- devices with no cursor perform one full reconciliation and then start from
-- the server cursor captured before that reconciliation.
update public.pool_invoices
set sync_rev = nextval('public.pool_sync_seq')
where sync_rev = 0;

-- Write serialization: a transaction holding the advisory lock is the only one
-- allowed to assign a pool_sync_seq value / write log rows until it commits.
-- Without this, a concurrent transaction could allocate seq 10, another commit
-- seq 11, a device could advance its cursor to 11, and seq 10 committing later
-- would be permanently missed. Pool writes are short single-request
-- transactions, so serializing them is cheap and makes commit order match log
-- order. The lock is transaction-scoped (released automatically on commit or
-- rollback) and re-entrant within the same transaction (multi-row upserts).
create or replace function public.pool_invoices_delta_before()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(783419205731);
  if tg_op = 'DELETE' then
    return old;
  end if;
  new.sync_rev := nextval('public.pool_sync_seq');
  return new;
end;
$$;

-- AFTER triggers log exactly the row operation that happened (an upsert that
-- takes the ON CONFLICT UPDATE branch logs one update, not two). Because the
-- BEFORE trigger already acquired the transaction lock, log rows become
-- visible to devices in strictly increasing seq order.
create or replace function public.pool_invoices_delta_log()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    insert into public.pool_sync_log (uuid, op)
    values (coalesce(old.uuid, ''), 'delete');
    return old;
  end if;

  if tg_op = 'UPDATE'
     and coalesce(old.uuid, '') <> coalesce(new.uuid, '') then
    insert into public.pool_sync_log (uuid, op)
    values (coalesce(old.uuid, ''), 'delete');
  end if;

  insert into public.pool_sync_log (uuid, op)
  values (coalesce(new.uuid, ''), 'upsert');
  return new;
end;
$$;

create trigger trg_pool_invoices_delta_rev
  before insert or update or delete on public.pool_invoices
  for each row execute function public.pool_invoices_delta_before();

create trigger trg_pool_invoices_delta_log
  after insert or update or delete on public.pool_invoices
  for each row execute function public.pool_invoices_delta_log();

-- Optional maintenance note: devices that stay offline for a long time depend
-- on old log entries. Do not prune `pool_sync_log` unless all devices have
-- synced past the removed rows, or their next sync will fall back to a full
-- reconciliation once the app detects the cursor reset.
