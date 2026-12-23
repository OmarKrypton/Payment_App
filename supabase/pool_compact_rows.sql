-- Compact pool rows: allow the shared pool to exchange extracted document
-- fields without transferring/storing full raw_xml for every invoice.
-- Run this once in the Supabase SQL Editor (additive migration).
--
-- The app probes these columns and gracefully falls back to the legacy
-- raw_xml upload/pull until this migration has been applied.

alter table public.pool_invoices
  add column if not exists exchange_rate double precision not null default 0;

alter table public.pool_invoices
  add column if not exists doc_kind text not null default '';

alter table public.pool_invoices
  add column if not exists references_json text not null default '';

-- The pool modal/delta sync lists by created_at desc in pages.
create index if not exists idx_pool_invoices_created_at
  on public.pool_invoices (created_at desc);

-- Older rows keep their raw_xml; new compact uploads leave raw_xml empty and
-- populate the columns above. No existing columns or RLS policies are changed.
