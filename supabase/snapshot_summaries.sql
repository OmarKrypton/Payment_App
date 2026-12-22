-- Lightweight snapshot summaries for History / saved-doc index / quick search.
-- Keeps list queries from downloading and JSON-parsing every snapshot payload.
-- Apply in the Supabase SQL editor; the app falls back to full payloads until
-- this migration exists.

alter table public.snapshots add column if not exists summary jsonb;

create or replace function public.snapshot_text(v jsonb) returns text
language sql immutable as $$
  select case
    when v is null or jsonb_typeof(v) = 'null' then ''
    else v #>> '{}'
  end;
$$;

create or replace function public.snapshot_truthy(v jsonb) returns boolean
language sql immutable as $$
  select case
    when v is null or jsonb_typeof(v) = 'null' then false
    when jsonb_typeof(v) = 'boolean' then (v #>> '{}')::boolean
    when jsonb_typeof(v) = 'number' then (v #>> '{}')::numeric <> 0
    when jsonb_typeof(v) = 'string' then (v #>> '{}') <> ''
    else true
  end;
$$;

-- JS-like parseFloat: accepts commas/percents and leading numeric prefix.
create or replace function public.snapshot_num(p_text text) returns numeric
language plpgsql immutable as $$
declare
  t text;
  m text;
begin
  if p_text is null then return 0; end if;
  t := btrim(replace(replace(p_text, ',', ''), '%', ''));
  m := substring(t from '^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?');
  if m is null or m = '' then return 0; end if;
  return m::numeric;
exception when others then
  return 0;
end;
$$;

create or replace function public.snapshot_tax_id(p_text text) returns text
language sql immutable as $$
  select (regexp_match(
    coalesce(p_text, ''),
    'tax[[:space:]]*id[[:space:]]*[:：]?[[:space:]]*([0-9]{9})([^0-9A-Za-z]|$)',
    'i'
  ))[1];
$$;

create or replace function public.build_snapshot_summary(data jsonb) returns jsonb
language plpgsql immutable as $$
declare
  p jsonb := coalesce(data, '{}'::jsonb);
  doc_type text;
  is_import boolean;
  tax_ids jsonb := '[]'::jsonb;
  sellers jsonb := '[]'::jsonb;
  invoices jsonb := '[]'::jsonb;
  entries jsonb;
  invs jsonb;
  ids jsonb;
  e jsonb;
  inv jsonb;
  v jsonb;
  sid text;
  name text;
  cert_pass boolean;
  wht_applied boolean;
  has_free boolean;
  raw_currency text;
  currency text;
  cur text;
  draft_no jsonb;
begin
  -- `snapshots.data_json` may be a text column (JSON text) or a jsonb column
  -- written by an older client as a JSON *string* scalar. Unwrap string
  -- scalars until we reach the actual document object.
  begin
    while jsonb_typeof(p) = 'string' loop
      p := (p #>> '{}')::jsonb;
    end loop;
  exception when others then
    p := '{}'::jsonb;
  end;
  if jsonb_typeof(p) is distinct from 'object' then
    p := '{}'::jsonb;
  end if;
  doc_type := coalesce(nullif(public.snapshot_text(p->'doc_type'), ''), 'bank');
  is_import := doc_type = 'import';
  entries := case when jsonb_typeof(p->'import_entries') = 'array' then p->'import_entries' else '[]'::jsonb end;
  invs := case when jsonb_typeof(p->'invoices') = 'array' then p->'invoices' else '[]'::jsonb end;
  ids := case when jsonb_typeof(p->'seller_tax_ids') = 'array' then p->'seller_tax_ids' else '[]'::jsonb end;
  if is_import then
    for e in select value from jsonb_array_elements(entries) loop
      if public.snapshot_truthy(e->'attached_invoice') then
        invoices := invoices || jsonb_build_array(jsonb_build_object(
          'no', public.snapshot_text(e->'attached_invoice'),
          'amount', public.snapshot_text(e->'amount'),
          'seller', btrim(public.snapshot_text(e->'seller_tax_id')),
          'uuid', btrim(public.snapshot_text(e->'attached_uuid')),
          'currency', btrim(public.snapshot_text(e->'currency')),
          'exchange_rate', public.snapshot_num(public.snapshot_text(e->'exchange_rate'))
        ));
      end if;
      if public.snapshot_truthy(e->'company_name') then
        name := btrim(public.snapshot_text(e->'company_name'));
        if name <> '' and not (sellers ? name) then
          sellers := sellers || to_jsonb(name);
        end if;
      end if;
      -- For attached entries the claimed invoice's seller is authoritative: a
      -- stray "TAX ID: …" typed inside the service name must never
      -- re-attribute the line to another supplier.
      if public.snapshot_truthy(e->'attached_invoice') or public.snapshot_truthy(e->'attached_uuid') then
        sid := nullif(btrim(public.snapshot_text(e->'seller_tax_id')), '');
        if sid is null then
          sid := public.snapshot_tax_id(public.snapshot_text(e->'service_name'));
        end if;
      else
        sid := public.snapshot_tax_id(public.snapshot_text(e->'service_name'));
        if sid is null then
          sid := nullif(btrim(public.snapshot_text(e->'seller_tax_id')), '');
        end if;
      end if;
      if sid is not null and sid <> '' and not (tax_ids ? sid) then
        tax_ids := tax_ids || to_jsonb(sid);
      end if;
    end loop;
  else
    for v in select value from jsonb_array_elements(ids) loop
      if public.snapshot_truthy(v) then
        sid := btrim(public.snapshot_text(v));
        if sid <> '' and not (tax_ids ? sid) then
          tax_ids := tax_ids || to_jsonb(sid);
        end if;
      end if;
    end loop;
    if public.snapshot_truthy(p->'seller_tax_id') then
      sid := btrim(public.snapshot_text(p->'seller_tax_id'));
      if sid <> '' and not (tax_ids ? sid) then
        tax_ids := tax_ids || to_jsonb(sid);
      end if;
    end if;
    for inv in select value from jsonb_array_elements(invs) loop
      if public.snapshot_truthy(inv->'invoice_no') then
        invoices := invoices || jsonb_build_array(jsonb_build_object(
          'no', public.snapshot_text(inv->'invoice_no'),
          'amount', public.snapshot_text(inv->'amount'),
          'seller', btrim(public.snapshot_text(inv->'seller_tax_id')),
          'uuid', btrim(public.snapshot_text(inv->'attached_uuid')),
          'currency', btrim(public.snapshot_text(inv->'currency')),
          'exchange_rate', public.snapshot_num(public.snapshot_text(inv->'exchange_rate'))
        ));
      end if;
      if public.snapshot_truthy(inv->'company_name') then
        name := btrim(public.snapshot_text(inv->'company_name'));
        if name <> '' and not (sellers ? name) then
          sellers := sellers || to_jsonb(name);
        end if;
      end if;
      if public.snapshot_truthy(inv->'seller_tax_id') then
        sid := btrim(public.snapshot_text(inv->'seller_tax_id'));
        if sid <> '' and not (tax_ids ? sid) then
          tax_ids := tax_ids || to_jsonb(sid);
        end if;
      end if;
    end loop;
  end if;

  cert_pass := coalesce(p->'checklist'->'check_wht_cert'->>'s', '') = 'pass';
  if is_import then
    has_free := false;
    wht_applied := false;
    for e in select value from jsonb_array_elements(entries) loop
      if public.snapshot_truthy(e->'free_wht') then
        has_free := true;
      elsif public.snapshot_num(public.snapshot_text(e->'wht_rate')) > 0 then
        wht_applied := true;
      end if;
    end loop;
  else
    wht_applied := public.snapshot_num(public.snapshot_text(p->'wht_rate')) > 0;
    if not wht_applied and public.snapshot_truthy(p->'wht_manual')
       and jsonb_typeof(p->'wht_rows') = 'array' then
      if exists (
        select 1 from jsonb_array_elements(p->'wht_rows') r
        where public.snapshot_num(public.snapshot_text(r->'rate')) > 0
      ) then
        wht_applied := true;
      end if;
    end if;
    if not wht_applied and public.snapshot_truthy(p->'wht_manual_amount')
       and public.snapshot_num(public.snapshot_text(p->'val_6B')) <> 0 then
      wht_applied := true;
    end if;
  end if;

  raw_currency := public.snapshot_text(p->'doc_currency');
  if raw_currency <> '' then
    currency := upper(raw_currency);
  else
    currency := 'EGP';
    for inv in select value from jsonb_array_elements(invs) loop
      cur := upper(public.snapshot_text(inv->'currency'));
      if cur <> '' and cur <> 'EGP' then
        currency := cur;
        exit;
      end if;
    end loop;
  end if;

  if jsonb_typeof(p->'draft_no') = 'number' and (p->>'draft_no')::numeric >= 1 then
    draft_no := p->'draft_no';
  else
    draft_no := 'null'::jsonb;
  end if;

  return jsonb_build_object(
    'v', 1,
    'doc_type', doc_type,
    'final_decision', public.snapshot_text(p->'final_decision'),
    'auditor', public.snapshot_text(p->'auditor'),
    'paid', case when jsonb_typeof(p->'paid') = 'boolean' then (p->>'paid')::boolean else false end,
    'paid_at', public.snapshot_text(p->'paid_at'),
    'paid_by', public.snapshot_text(p->'paid_by'),
    'draft_no', draft_no,
    'doc_serial', public.snapshot_text(p->'doc_serial'),
    'doc_currency', raw_currency,
    'currency', currency,
    'remainder_of', public.snapshot_text(p->'remainder_of'),
    'tax_ids', tax_ids,
    'sellers', sellers,
    'invoices', invoices,
    'wht_free', case
      when is_import then (has_free or cert_pass) and not wht_applied
      else (cert_pass or public.snapshot_truthy(p->'check_wht_cert')) and not wht_applied
    end,
    'val_10A', public.snapshot_text(p->'val_10A'),
    'payment_exchange_rate', public.snapshot_text(p->'payment_exchange_rate')
  );
end;
$$;

create or replace function public.set_snapshot_summary() returns trigger
language plpgsql as $$
begin
  begin
    new.summary := public.build_snapshot_summary(coalesce(new.data_json::jsonb, '{}'::jsonb));
  exception when others then
    new.summary := jsonb_build_object('v', 1);
  end;
  return new;
end;
$$;

drop trigger if exists trg_snapshots_summary on public.snapshots;
create trigger trg_snapshots_summary
  before insert or update of data_json on public.snapshots
  for each row execute function public.set_snapshot_summary();

do $$
declare r record;
begin
  -- Recompute every existing row (not just NULL summaries): earlier versions of
  -- this migration could leave a valid-looking but empty summary behind.
  for r in select id, data_json from public.snapshots loop
    begin
      update public.snapshots
        set summary = public.build_snapshot_summary(r.data_json::jsonb)
        where id = r.id;
    exception when others then
      update public.snapshots set summary = jsonb_build_object('v', 1) where id = r.id;
    end;
  end loop;
end;
$$;
