import { createClient, Session, User } from "@supabase/supabase-js";

const SUPABASE_URL = "https://ywvhaemmvqeqkridfptm.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inl3dmhhZW1tdnFlcWtyaWRmcHRtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ2Mjc4MjAsImV4cCI6MjEwMDIwMzgyMH0.xO7JUnAIigxxIOjlLvEOEJPzPNwKh6PPU7NtmKV9AuI";

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

export interface SnapshotRow {
  id: number;
  label: string;
  notes: string;
  /** Present on full/legacy rows; summary list queries omit it. */
  data_json?: string;
  /** Derived metadata added by supabase/snapshot_summaries.sql. */
  summary?: any;
  created_at: string;
  user_id: string;
  delete_requested_at: string | null;
  delete_requested_by: string | null;
}

/**
 * Snapshots moved to Trash are marked by this sentinel `delete_requested_at`,
 * NOT by a text value in `delete_requested_by`: that column is a UUID (it holds
 * real auth user ids), so comparing/writing a plain string there makes every
 * PostgREST request fail with 22P02 — which empties History and Suppliers.
 * A pending deletion request keeps a real timestamp and user id and stays in
 * normal history. The Trash view passes `includeTrash = true`.
 */
export const SNAPSHOT_TRASH_AT = "1970-01-01T00:00:00Z";

/** True when a remote snapshot row was moved to Trash (not a pending request). */
export const isTrashedSnapshot = (row: { delete_requested_at?: string | null }): boolean => {
  const value = row.delete_requested_at;
  if (!value) return false;
  // Supabase may return the sentinel with a timezone suffix or as a naive
  // timestamp; accept either form so Trash works in every timezone.
  if (value.startsWith("1970-01-01T00:00:00")) return true;
  const ts = new Date(value).getTime();
  return Number.isFinite(ts) && ts === 0;
};

export async function signUp(email: string, password: string): Promise<User | null> {
  const { data, error } = await supabase.auth.signUp({ email, password });
  if (error) throw error;
  return data.user;
}

export async function signIn(email: string, password: string): Promise<Session | null> {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data.session;
}

export async function signOut(): Promise<void> {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

export async function getSession(): Promise<Session | null> {
  const { data } = await supabase.auth.getSession();
  return data.session;
}

export async function saveSnapshotRemote(label: string, notes: string, dataJson: string): Promise<number> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("snapshots")
    .insert({ user_id: session.user.id, label, notes, data_json: dataJson })
    .select("id")
    .single();
  if (error) throw error;
  return data.id;
}

async function fetchAllPooled<T>(build: (from: number, to: number) => PromiseLike<T[]>, pageSize = 1000): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const page = await build(from, from + pageSize - 1);
    if (!page) break;
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}

/**
 * Snapshot rows for the app. Trashed rows are excluded by default so normal
 * history, the saved-documents index and duplicate-serial checks never see
 * them; the Trash view opts in with `includeTrash`.
 */
export async function listSnapshotsRemote(search?: string, includeTrash = false): Promise<SnapshotRow[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const build = (from: number, to: number) => {
    let query = supabase
      .from("snapshots")
      .select("id, label, notes, data_json, created_at, user_id, delete_requested_at, delete_requested_by")
      .order("created_at", { ascending: false })
      .range(from, to);
    if (!includeTrash) {
      // Only exclude the Trash sentinel: a pending deletion request (real
      // timestamp + user id) must stay visible until an admin acts on it.
      query = query.or(`delete_requested_at.is.null,delete_requested_at.neq.${SNAPSHOT_TRASH_AT}`);
    }
    if (search) {
      query = query.ilike("label", `%${search}%`);
    }
    return query.then(({ data, error }) => {
      if (error) throw error;
      return data;
    });
  };
  return fetchAllPooled(build);
}

// Summary columns are an additive migration; until `snapshot_summaries.sql` has
// been applied, fall back to the legacy full-payload query once and remember it.
let snapshotSummaryUnsupported = false;

function isMissingSummaryError(e: any): boolean {
  const code = String(e?.code || "");
  if (code === "42703" || code === "PGRST204" || code === "PGRST205") return true;
  const msg = String(e?.message || e || "");
  return /summary/i.test(msg) && /(column|schema cache|does not exist)/i.test(msg);
}

function summaryLooksValid(value: any): boolean {
  let obj = value;
  if (typeof obj === "string") {
    try { obj = JSON.parse(obj); } catch { return false; }
  }
  return !!obj && typeof obj === "object" && !Array.isArray(obj)
    && typeof obj.doc_type === "string"
    && Object.prototype.hasOwnProperty.call(obj, "paid")
    && Object.prototype.hasOwnProperty.call(obj, "final_decision");
}

/**
 * Snapshot rows carrying only lightweight summary metadata (no data_json).
 * Falls back to `listSnapshotsRemote` when the summary migration is missing.
 */
export async function listSnapshotSummariesRemote(search?: string, includeTrash = false): Promise<SnapshotRow[]> {
  if (snapshotSummaryUnsupported) return listSnapshotsRemote(search, includeTrash);
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const build = (from: number, to: number) => {
    let query = supabase
      .from("snapshots")
      .select("id, label, notes, created_at, user_id, delete_requested_at, delete_requested_by, summary")
      .order("created_at", { ascending: false })
      .range(from, to);
    if (!includeTrash) {
      query = query.or(`delete_requested_at.is.null,delete_requested_at.neq.${SNAPSHOT_TRASH_AT}`);
    }
    if (search) {
      query = query.ilike("label", `%${search}%`);
    }
    return query.then(({ data, error }) => {
      if (error) throw error;
      return data;
    });
  };
  try {
    const rows = await fetchAllPooled(build);
    // A trigger/backfill can fail on an unusual payload and leave `{v:1}` behind.
    // Detect that shape and fall back to full rows so the UI never loses import
    // type, paid flags or audit decisions.
    if (rows.length > 0 && rows.some((r) => !summaryLooksValid(r.summary))) {
      return listSnapshotsRemote(search, includeTrash);
    }
    return rows;
  } catch (e) {
    if (isMissingSummaryError(e)) {
      snapshotSummaryUnsupported = true;
      return listSnapshotsRemote(search, includeTrash);
    }
    throw e;
  }
}

export async function loadSnapshotRemote(id: number): Promise<string> {
  const { data, error } = await supabase
    .from("snapshots")
    .select("data_json")
    .eq("id", id)
    .single();
  if (error) throw error;
  return data.data_json;
}

export async function deleteSnapshotRemote(id: number): Promise<void> {
  const { count, error } = await supabase
    .from("snapshots")
    .delete({ count: "exact" })
    .eq("id", id);
  if (error) throw error;
  if (count === 0) throw new Error("Delete had no effect — row may not exist or RLS blocked it");
}

/**
 * Move a remote snapshot to Trash (non-destructive). The full payload stays in
 * the row; `restoreSnapshotRemote` can bring it back.
 */
export async function trashSnapshotRemote(id: number): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { count, error } = await supabase
    .from("snapshots")
    .update(
      { delete_requested_at: SNAPSHOT_TRASH_AT, delete_requested_by: session.user.id },
      { count: "exact" },
    )
    .eq("id", id);
  if (error) throw error;
  if (count === 0) throw new Error("Move to Trash had no effect — row may not exist or RLS blocked it");
}

export async function restoreSnapshotRemote(id: number): Promise<void> {
  const { count, error } = await supabase
    .from("snapshots")
    .update({ delete_requested_at: null, delete_requested_by: null }, { count: "exact" })
    .eq("id", id);
  if (error) throw error;
  if (count === 0) throw new Error("Restore had no effect — row may not exist or RLS blocked it");
}

/** Permanent delete. Only called from the Trash view after confirmation. */
export async function purgeSnapshotRemote(id: number): Promise<void> {
  await deleteSnapshotRemote(id);
}

export async function updateSnapshotRemote(id: number, label: string, notes: string, dataJson: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const payload: Record<string, any> = { label, data_json: dataJson };
  // Callers that do not have the existing notes pass an empty string while
  // performing ordinary document edits; never let that wipe stored notes.
  if (notes) payload.notes = notes;
  const { count, error } = await supabase
    .from("snapshots")
    .update(payload, { count: "exact" })
    .eq("id", id);
  if (error) throw error;
  if (count === 0) throw new Error("Update had no effect — row may not exist or RLS blocked it");
}

export async function changePassword(newPassword: string): Promise<void> {
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) throw error;
}

export async function isAdmin(): Promise<boolean> {
  const session = await getSession();
  if (!session) return false;
  const role = session.user.app_metadata?.role ?? "";
  return role === "admin";
}

export async function requestDeleteSnapshot(id: number): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("snapshots")
    .update({ delete_requested_at: new Date().toISOString(), delete_requested_by: session.user.id })
    .eq("id", id)
    .select("id");
  if (error) throw error;
  if (!data || data.length === 0) throw new Error("Delete request had no effect — row may not exist or RLS blocked it");
}

export async function approveDeleteSnapshot(id: number): Promise<void> {
  // Approval is non-destructive now: the row moves to Trash where it can still
  // be restored or permanently purged later.
  await trashSnapshotRemote(id);
}

export async function rejectDeleteSnapshot(id: number): Promise<void> {
  const { data, error } = await supabase
    .from("snapshots")
    .update({ delete_requested_at: null, delete_requested_by: null })
    .eq("id", id)
    .select("id");
  if (error) throw error;
  if (!data || data.length === 0) throw new Error("Reject had no effect — row may not exist or RLS blocked it");
}

export interface PoolInvoiceRow {
  id: number;
  invoice_id: string;
  uuid: string;
  seller_tax_id: string;
  seller_name: string;
  buyer_tax_id: string;
  buyer_name: string;
  issue_date: string;
  currency: string;
  net_amount: number;
  total_vat: number;
  total_wht: number;
  grand_total: number;
  lines_json: string;
  raw_xml: string;
  file_name: string;
  doc_status?: string;
  status: string;
  used_by_label: string;
  delete_requested_at: string | null;
  delete_requested_by: string | null;
  created_at: string;
  /** Manual credit-note target (added by supabase/credit_note_target.sql). */
  credit_target_uuid?: string | null;
  /** Compact local derived fields (added by supabase/pool_compact_rows.sql). */
  exchange_rate?: number;
  doc_kind?: string;
  references_json?: string;
}

// The doc_status column was added later than the base table; until the project
// has run the ALTER TABLE migration, queries naming it fail. Detect that once
// and fall back to queries/payloads without the column so sync keeps working.
let cloudHasDocStatus = true;

function isMissingDocStatusError(e: any): boolean {
  const msg = String((e && (e.message ?? e)) || "");
  return msg.includes("doc_status");
}

// Credit-note target is a later additive migration too. Probe once so older
// projects keep syncing with a local-only choice instead of every pool query
// failing on an unknown column.
let cloudHasCreditTarget = true;
let creditTargetChecked = false;

function isMissingCreditTargetError(e: any): boolean {
  const msg = String((e && (e.message ?? e)) || "");
  return msg.includes("credit_target_uuid");
}

async function ensureCreditTargetColumn(): Promise<boolean> {
  if (creditTargetChecked) return cloudHasCreditTarget;
  const { error } = await supabase.from("pool_invoices").select("credit_target_uuid").limit(1);
  if (error && isMissingCreditTargetError(error)) cloudHasCreditTarget = false;
  creditTargetChecked = true;
  return cloudHasCreditTarget;
}

// Compact pool columns let the cloud hold the extracted document fields
// without shipping raw_xml for every invoice. Additive migration: older
// projects keep the legacy full-XML path until pool_compact_rows.sql is run.
let cloudHasCompactPool = true;
let compactPoolChecked = false;

function isMissingCompactPoolError(e: any): boolean {
  const msg = String((e && (e.message ?? e)) || "");
  return /(exchange_rate|doc_kind|references_json)/i.test(msg);
}

export async function ensureCompactPoolColumns(): Promise<boolean> {
  if (compactPoolChecked) return cloudHasCompactPool;
  const { error } = await supabase
    .from("pool_invoices")
    .select("exchange_rate, doc_kind, references_json")
    .limit(1);
  if (error && isMissingCompactPoolError(error)) cloudHasCompactPool = false;
  compactPoolChecked = true;
  return cloudHasCompactPool;
}

function poolSelect(colsBase: string): string {
  const withDoc = cloudHasDocStatus ? `${colsBase}, doc_status` : colsBase;
  const withCredit = cloudHasCreditTarget ? `${withDoc}, credit_target_uuid` : withDoc;
  return cloudHasCompactPool ? `${withCredit}, exchange_rate, doc_kind, references_json` : withCredit;
}

// Incremental sync objects (additive migration supabase/pool_delta_sync.sql).
// Until the migration is applied, every sync path falls back to the existing
// full reconciliation; old app versions ignore the added objects.
let cloudHasPoolDelta = true;
let poolDeltaChecked = false;

function isMissingPoolDeltaError(e: any): boolean {
  const code = String(e?.code || "");
  if (code === "42P01" || code === "42703" || code === "PGRST204" || code === "PGRST205") return true;
  const msg = String(e?.message || e || "");
  return /(pool_sync_log|sync_rev)/i.test(msg) &&
    /(does not exist|schema cache|column|relation)/i.test(msg);
}

export async function ensurePoolDeltaSchema(): Promise<boolean> {
  if (poolDeltaChecked) return cloudHasPoolDelta;
  const logProbe = await supabase.from("pool_sync_log").select("seq").limit(1);
  if (logProbe.error) {
    if (isMissingPoolDeltaError(logProbe.error)) {
      cloudHasPoolDelta = false;
      poolDeltaChecked = true;
      return false;
    }
    throw logProbe.error;
  }
  const revProbe = await supabase.from("pool_invoices").select("sync_rev").limit(1);
  if (revProbe.error) {
    if (isMissingPoolDeltaError(revProbe.error)) {
      cloudHasPoolDelta = false;
      poolDeltaChecked = true;
      return false;
    }
    throw revProbe.error;
  }
  poolDeltaChecked = true;
  return cloudHasPoolDelta;
}

export interface PoolSyncEventRow {
  seq: number;
  uuid: string;
  op: "upsert" | "delete";
}

/** Current server log position (0 when the log is empty or not migrated). */
export async function poolRemoteDeltaCursor(): Promise<number> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("pool_sync_log")
    .select("seq")
    .order("seq", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return Number(data?.seq || 0);
}

/**
 * Fetch change events strictly after `afterSeq`, oldest first. Each event only
 * names a uuid; the caller fetches current authoritative rows for upserts or
 * removes the local copy for deletes.
 */
export async function listPoolRemoteDelta(afterSeq: number, limit = 500): Promise<PoolSyncEventRow[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("pool_sync_log")
    .select("seq, uuid, op")
    .gt("seq", afterSeq)
    .order("seq", { ascending: true })
    .limit(Math.max(1, Math.min(2000, limit)));
  if (error) throw error;
  return (data || []).map((r: any) => ({
    seq: Number(r.seq),
    uuid: String(r.uuid || ""),
    op: r.op === "delete" ? "delete" : "upsert",
  }));
}

export async function countPoolRemote(): Promise<number> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { count, error } = await supabase
    .from("pool_invoices")
    .select("uuid", { count: "exact", head: true });
  if (error) throw error;
  return Number(count || 0);
}

export async function listPoolRemote(): Promise<PoolInvoiceRow[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  await ensureCreditTargetColumn();
  await ensureCompactPoolColumns();
  const COLS = "id, invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, status, used_by_label, delete_requested_at, delete_requested_by";
  const build = (from: number, to: number) =>
    supabase
      .from("pool_invoices")
      .select(poolSelect(`${COLS}, created_at`))
      .order("created_at", { ascending: false })
      .range(from, to)
      .then(({ data, error }) => {
        if (error) {
          if (cloudHasDocStatus && isMissingDocStatusError(error)) {
            cloudHasDocStatus = false;
            return supabase
              .from("pool_invoices")
              .select(poolSelect(`${COLS}, created_at`))
              .order("created_at", { ascending: false })
              .range(from, to)
              .then((r2: any) => {
                if (r2.error) throw r2.error;
                return r2.data;
              });
          }
          throw error;
        }
        return data;
      });
  // Rows carry full raw_xml (tens of KB each), so keep pages small to stay
  // under Supabase's response size limit; the pagination loop still returns
  // every invoice.
  return fetchAllPooled(build, 50);
}

export async function listPoolRemoteByIds(uuids: string[]): Promise<PoolInvoiceRow[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  await ensureCreditTargetColumn();
  await ensureCompactPoolColumns();
  if (uuids.length === 0) return [];
  const PAGE = 150;
  const all: PoolInvoiceRow[] = [];
  const baseCols = "id, invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, file_name, status, used_by_label, delete_requested_at, delete_requested_by, created_at";
  // Compact rows carry the extracted fields and no raw_xml; legacy projects
  // still need raw_xml to derive currencies/doc kinds on other devices.
  const COLS = cloudHasCompactPool ? baseCols : `${baseCols}, raw_xml`;
  const clean = Array.from(new Set(uuids.map((u) => String(u || "").trim()).filter(Boolean)));
  const chunks: string[][] = [];
  for (let i = 0; i < clean.length; i += PAGE) chunks.push(clean.slice(i, i + PAGE));
  const results: PoolInvoiceRow[][] = chunks.map(() => []);

  const runChunk = async (chunk: string[]): Promise<PoolInvoiceRow[]> => {
    const run = (cols: string) =>
      supabase
        .from("pool_invoices")
        .select(cols)
        .in("uuid", chunk)
        .order("created_at", { ascending: false });
    let res: any = await run(poolSelect(COLS));
    if (res.error && cloudHasDocStatus && isMissingDocStatusError(res.error)) {
      cloudHasDocStatus = false;
      res = await run(poolSelect(COLS));
    }
    if (res.error) throw res.error;
    return (res.data || []) as PoolInvoiceRow[];
  };

  const CONCURRENCY = 4;
  let next = 0;
  let firstError: any = null;
  const worker = async () => {
    while (!firstError) {
      const i = next++;
      if (i >= chunks.length) return;
      try {
        results[i] = await runChunk(chunks[i]);
      } catch (e) {
        if (!firstError) firstError = e;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, () => worker()));
  if (firstError) throw firstError;
  for (const part of results) all.push(...part);
  return all;
}

export async function listPoolRemoteMeta(): Promise<{
  uuid: string;
  invoice_id: string;
  seller_tax_id: string;
  doc_status?: string;
  status: string;
  used_by_label: string;
  delete_requested_at: string | null;
  delete_requested_by: string | null;
  credit_target_uuid?: string | null;
}[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  await ensureCreditTargetColumn();
  await ensureCompactPoolColumns();
  const COLS = "uuid, invoice_id, seller_tax_id, status, used_by_label, delete_requested_at, delete_requested_by";
  const build = (from: number, to: number) =>
    supabase
      .from("pool_invoices")
      .select(poolSelect(COLS))
      .order("created_at", { ascending: false })
      .range(from, to)
      .then(({ data, error }) => {
        if (error) {
          if (cloudHasDocStatus && isMissingDocStatusError(error)) {
            cloudHasDocStatus = false;
            return supabase
              .from("pool_invoices")
              .select(poolSelect(COLS))
              .order("created_at", { ascending: false })
              .range(from, to)
              .then((r2: any) => {
                if (r2.error) throw r2.error;
                return r2.data;
              });
          }
          throw error;
        }
        return data;
      });
  return fetchAllPooled(build, 1000);
}

export async function upsertPoolInvoicesRemote(
  rows: PoolInvoiceRow[],
  opts?: { onProgress?: (done: number, total: number) => void },
): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  await ensureCreditTargetColumn();
  await ensureCompactPoolColumns();
  if (rows.length === 0) return;
  const compact = cloudHasCompactPool;
  const upserts = rows.map((r) => {
    const base: Record<string, any> = {
      invoice_id: r.invoice_id,
      uuid: r.uuid || "",
      seller_tax_id: r.seller_tax_id || "",
      seller_name: r.seller_name || "",
      buyer_tax_id: r.buyer_tax_id || "",
      buyer_name: r.buyer_name || "",
      issue_date: r.issue_date || "",
      currency: r.currency || "",
      net_amount: r.net_amount || 0,
      total_vat: r.total_vat || 0,
      total_wht: r.total_wht || 0,
      grand_total: r.grand_total || 0,
      lines_json: r.lines_json || "[]",
      file_name: r.file_name || "",
      // Claim/delete state is intentionally omitted: uploads must never
      // overwrite another device's claim or an admin tombstone. Claims are
      // pushed separately with conditional updates.
    };
    if (compact) {
      base.exchange_rate = r.exchange_rate || 0;
      base.doc_kind = r.doc_kind || "I";
      base.references_json = r.references_json || "[]";
    } else {
      base.raw_xml = r.raw_xml || "";
    }
    if (cloudHasDocStatus) base.doc_status = r.doc_status || "Valid";
    // Include empty strings from rows that actually carry the local column so
    // clearing a manual target propagates; omit only when the property is
    // absent (older schema / partial row).
    if (cloudHasCreditTarget && typeof r.credit_target_uuid === "string") {
      base.credit_target_uuid = r.credit_target_uuid;
    }
    return base;
  });

  // Group rows into byte-bounded batches. Compact rows are ~1-2 KB each, while
  // legacy raw_xml rows can be tens of KB, so a fixed row count would either
  // exceed the request body limit or make hundreds of tiny requests.
  const MAX_BATCH_BYTES = 550_000;
  const MAX_BATCH_ROWS = compact ? 250 : 40;
  const batches: Record<string, any>[][] = [];
  let current: Record<string, any>[] = [];
  let currentBytes = 2;
  for (const row of upserts) {
    const rowBytes = JSON.stringify(row).length + 1;
    if (current.length > 0 && (current.length >= MAX_BATCH_ROWS || currentBytes + rowBytes > MAX_BATCH_BYTES)) {
      batches.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(row);
    currentBytes += rowBytes;
  }
  if (current.length > 0) batches.push(current);

  const stripDocStatus = (chunk: Record<string, any>[]) =>
    chunk.map(({ doc_status: _drop, ...rest }) => rest);

  const uploadBatch = async (chunk: Record<string, any>[]): Promise<void> => {
    let lastError: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((res) => setTimeout(res, 300 * attempt));
      let payload = chunk;
      if (!cloudHasDocStatus) payload = stripDocStatus(chunk);
      let { error } = await supabase.from("pool_invoices").upsert(payload, { onConflict: "uuid" });
      if (error && cloudHasDocStatus && isMissingDocStatusError(error)) {
        cloudHasDocStatus = false;
        payload = stripDocStatus(chunk);
        const retry = await supabase.from("pool_invoices").upsert(payload, { onConflict: "uuid" });
        error = retry.error;
      }
      if (!error) {
        // Never clear a cloud delete tombstone here: this path is also used by
        // the queued outbox, and a stale local edit must not revive an invoice
        // an admin already deleted. Uploads omit the delete/claim columns, so
        // an existing tombstone remains intact.
        return;
      }
      lastError = error;
      // Schema errors won't succeed on retry; surface immediately.
      if (isMissingDocStatusError(error) || isMissingCompactPoolError(error)) break;
    }
    throw lastError;
  };

  // Limited concurrency keeps 20k uploads moving without overwhelming a mobile
  // connection or hitting Supabase's per-minute API rate limit.
  const CONCURRENCY = 4;
  let next = 0;
  let done = 0;
  let firstError: any = null;
  const worker = async () => {
    while (true) {
      if (firstError) return;
      const i = next++;
      if (i >= batches.length) return;
      try {
        await uploadBatch(batches[i]);
      } catch (e) {
        if (!firstError) firstError = e;
        return;
      }
      done++;
      try { opts?.onProgress?.(done, batches.length); } catch { /* ignore */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, () => worker()));
  if (firstError) throw firstError;
}

/**
 * Explicitly clear admin-deleted tombstones for many uuids in one request.
 * Only a deliberate revive/re-import action may call this; ordinary queued
 * uploads and sync must leave tombstones intact.
 */
export async function clearPoolDeletedByUuidsRemote(uuids: string[]): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const clean = Array.from(new Set(uuids.map((u) => String(u || "").trim()).filter(Boolean)));
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const { error } = await supabase
      .from("pool_invoices")
      .update({ delete_requested_at: null, delete_requested_by: null })
      .in("uuid", chunk)
      .eq("delete_requested_by", POOL_DELETED_MARKER);
    if (error) throw error;
  }
}

export async function setPoolCreditTargetRemote(uuid: string, targetUuid: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const hasColumn = await ensureCreditTargetColumn();
  if (!hasColumn) {
    throw new Error("Supabase pool_invoices has no credit_target_uuid column. Run supabase/credit_note_target.sql in the Supabase SQL Editor.");
  }
  const { error } = await supabase
    .from("pool_invoices")
    .update({ credit_target_uuid: targetUuid || "" })
    .eq("uuid", uuid);
  if (error) throw error;
}

export async function markPoolUsedRemote(uuid: string, usedByLabel: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase
    .from("pool_invoices")
    .update({ status: "used", used_by_label: usedByLabel })
    .eq("uuid", uuid);
  if (error) throw error;
}

export async function markPoolsUsedRemote(items: { uuid: string }[], usedByLabel: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (items.length === 0) return;
  // Update each independently: one bad row must not abort the rest, or the
  // remaining claims silently never reach the cloud (devices then disagree on
  // how many invoices are claimed).
  const errors: string[] = [];
  for (const item of items) {
    if (!item.uuid) continue;
    const { error } = await supabase
      .from("pool_invoices")
      .update({ status: "used", used_by_label: usedByLabel })
      .eq("uuid", item.uuid);
    if (error) errors.push(`${item.uuid}: ${error.message || error}`);
  }
  if (errors.length > 0) throw new Error(`${errors.length} claim update(s) failed: ${errors[0]}`);
}

export async function markPoolAvailableRemote(uuid: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase
    .from("pool_invoices")
    .update({ status: "available", used_by_label: "" })
    .eq("uuid", uuid);
  if (error) throw error;
}

export async function markPoolsAvailableRemote(items: { uuid: string }[]): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (items.length === 0) return;
  const errors: string[] = [];
  for (const item of items) {
    if (!item.uuid) continue;
    const { error } = await supabase
      .from("pool_invoices")
      .update({ status: "available", used_by_label: "" })
      .eq("uuid", item.uuid);
    if (error) errors.push(`${item.uuid}: ${error.message || error}`);
  }
  if (errors.length > 0) throw new Error(`${errors.length} unclaim update(s) failed: ${errors[0]}`);
}

/**
 * Release a claim only when the cloud row is still owned by the document that
 * is being released. A stale local "available" row must never clear a claim
 * another device has made since; in that case this returns false and leaves the
 * cloud claim untouched.
 */
export type PoolReleaseOutcome = "released" | "available" | "other_owner" | "missing";
export type PoolReleaseResult = {
  outcome: PoolReleaseOutcome;
  status?: string;
  owner?: string;
};

/**
 * Release a claim and explain why it did/did not change. `released` means this
 * caller owned the cloud claim and cleared it. `available` means the row is
 * already available. `other_owner` carries the current owner so the UI can
 * reconcile local state instead of pretending the unclaim succeeded.
 */
export async function releasePoolInvoiceRemote(uuid: string, usedByLabel: string): Promise<PoolReleaseResult> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (!uuid) return { outcome: "missing" };
  const expected = String(usedByLabel || "").trim();
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data, error } = await supabase
      .from("pool_invoices")
      .update({ status: "available", used_by_label: "" })
      .eq("uuid", uuid)
      .eq("status", "used")
      .eq("used_by_label", expected)
      .select("uuid");
    if (error) throw error;
    if ((data?.length ?? 0) > 0) {
      return { outcome: "released", status: "available", owner: "" };
    }
    const { data: row, error: readError } = await supabase
      .from("pool_invoices")
      .select("uuid, status, used_by_label")
      .eq("uuid", uuid)
      .maybeSingle();
    if (readError) throw readError;
    if (!row) return { outcome: "missing" };
    const status = String(row.status || "available");
    const owner = String(row.used_by_label || "").trim();
    if (status === "available") return { outcome: "available", status, owner };
    if (status === "used" && owner === expected) {
      // The guarded update raced with a claim read; retry once before giving up.
      continue;
    }
    return { outcome: "other_owner", status, owner };
  }
  return { outcome: "other_owner", status: "used", owner: "" };
}

export async function markPoolAvailableRemoteIfOwner(uuid: string, usedByLabel: string): Promise<boolean> {
  const result = await releasePoolInvoiceRemote(uuid, usedByLabel);
  return result.outcome === "released";
}

export type PoolClaimOutcome = "claimed" | "conflict" | "missing";
export type PoolClaimResult = {
  outcome: PoolClaimOutcome;
  status?: string;
  owner?: string;
};

/**
 * Claim an invoice only when it is still available (or already claimed by the
 * same document), distinguishing a missing cloud row from a conflicting owner.
 * Returns the current owner on conflict so the UI can explain who owns it.
 */
export async function claimPoolInvoiceRemoteDetailed(uuid: string, usedByLabel: string): Promise<PoolClaimResult> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (!uuid) return { outcome: "missing" };
  const wantedOwner = String(usedByLabel || "").trim();
  for (let attempt = 0; attempt < 2; attempt++) {
    const available = await supabase
      .from("pool_invoices")
      .update({ status: "used", used_by_label: usedByLabel })
      .eq("uuid", uuid)
      .eq("status", "available")
      .select("uuid");
    if (available.error) throw available.error;
    if ((available.data?.length ?? 0) > 0) {
      return { outcome: "claimed", status: "used", owner: wantedOwner };
    }
    // Read the current owner once instead of issuing one update per possible
    // state (not uploaded yet, already ours, orphaned claim with no serial, or
    // another document's claim).
    const { data: row, error } = await supabase
      .from("pool_invoices")
      .select("uuid, status, used_by_label")
      .eq("uuid", uuid)
      .maybeSingle();
    if (error) throw error;
    if (!row) return { outcome: "missing" };
    const currentStatus = String(row.status || "available");
    const currentOwner = String(row.used_by_label || "").trim();
    if (currentStatus === "used" && currentOwner === wantedOwner) {
      return { outcome: "claimed", status: currentStatus, owner: currentOwner };
    }
    // A "used" row with no label is not a real claim (the serial links the
    // invoice to a document); a valid local claim may take it over.
    if (currentStatus === "used" && currentOwner === "") {
      const orphan = await supabase
        .from("pool_invoices")
        .update({ status: "used", used_by_label: usedByLabel })
        .eq("uuid", uuid)
        .eq("status", "used")
        .eq("used_by_label", "")
        .select("uuid");
      if (orphan.error) throw orphan.error;
      if ((orphan.data?.length ?? 0) > 0) {
        return { outcome: "claimed", status: "used", owner: wantedOwner };
      }
      return { outcome: "conflict", status: "used", owner: "" };
    }
    if (currentStatus === "available") {
      // A concurrent release flipped the row back to available between our
      // guarded update and the read; retry once before reporting conflict.
      continue;
    }
    return { outcome: "conflict", status: currentStatus, owner: currentOwner };
  }
  return { outcome: "conflict", status: "used", owner: "" };
}

/**
 * Claim an invoice only when it is still available (or already claimed by the
 * same document), distinguishing a missing cloud row from a conflicting owner.
 * The local pending-claim queue uses this distinction to retry after upload
 * instead of dropping a claim for an invoice that has not reached the cloud.
 */
export async function claimPoolInvoiceRemote(uuid: string, usedByLabel: string): Promise<PoolClaimOutcome> {
  return (await claimPoolInvoiceRemoteDetailed(uuid, usedByLabel)).outcome;
}

/**
 * Claim an invoice only when it is still available (or already claimed by the
 * same document). Returns false when another document owns the cloud row, so a
 * stale local pool can never steal a claim. Kept for existing callers; new
 * flows that need to distinguish an unuploaded row use `claimPoolInvoiceRemote`.
 */
export async function markPoolUsedRemoteIfFree(uuid: string, usedByLabel: string): Promise<boolean> {
  return (await claimPoolInvoiceRemote(uuid, usedByLabel)) !== "conflict";
}

export type PoolRelabelOutcome = "relabeled" | "already" | "missing" | "available" | "other_owner";

/**
 * Follow a saved-document rename on the cloud claim. Only the row still owned
 * by `oldLabel` is updated; another document's claim is never overwritten.
 */
export async function relabelPoolClaimRemote(
  uuid: string,
  oldLabel: string,
  newLabel: string,
): Promise<PoolRelabelOutcome> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const id = String(uuid || "").trim();
  const oldOwner = String(oldLabel || "").trim();
  const newOwner = String(newLabel || "").trim();
  if (!id || !newOwner) return "missing";
  if (!oldOwner || oldOwner === newOwner) return "already";
  const { data, error } = await supabase
    .from("pool_invoices")
    .update({ used_by_label: newOwner })
    .eq("uuid", id)
    .eq("status", "used")
    .eq("used_by_label", oldOwner)
    .select("uuid");
  if (error) throw error;
  if ((data?.length ?? 0) > 0) return "relabeled";
  const { data: row, error: readError } = await supabase
    .from("pool_invoices")
    .select("uuid, status, used_by_label")
    .eq("uuid", id)
    .maybeSingle();
  if (readError) throw readError;
  if (!row) return "missing";
  const status = String(row.status || "available");
  const owner = String(row.used_by_label || "").trim();
  if (status === "available") return "available";
  if (status === "used" && owner === newOwner) return "already";
  return "other_owner";
}

/** Clear meaningless "used with no serial" claims across the cloud in one pass. */
export async function cleanUnlabelledClaimsRemote(): Promise<number> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("pool_invoices")
    .update({ status: "available", used_by_label: "" })
    .eq("status", "used")
    .eq("used_by_label", "")
    .select("uuid");
  if (error) throw error;
  return data?.length ?? 0;
}

// Soft-delete marker kept in the existing delete-request columns. Other
// devices see the tombstone, remove their local copy, and never re-upload it.
export const POOL_DELETED_MARKER = "__vouchify_deleted__";

export async function markPoolInvoiceDeletedRemote(uuid: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (!uuid) throw new Error("Missing invoice uuid");
  const { data, error } = await supabase
    .from("pool_invoices")
    .update({
      delete_requested_at: new Date().toISOString(),
      delete_requested_by: POOL_DELETED_MARKER,
    })
    .eq("uuid", uuid)
    .select("uuid");
  if (error) throw error;
  if (!data || data.length === 0) {
    throw new Error("Invoice was not found in the shared pool");
  }
}

/**
 * Re-importing a document may derive a different (synthetic) uuid than the
 * tombstone the admin deleted. Clear the tombstone by document identity too so
 * the revived invoice is not deleted again on the next sync.
 */
export async function clearPoolDeletedForDocumentRemote(invoiceId: string, sellerTaxId: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (!invoiceId) return;
  const { error } = await supabase
    .from("pool_invoices")
    .update({ delete_requested_at: null, delete_requested_by: null })
    .eq("invoice_id", invoiceId)
    .eq("seller_tax_id", sellerTaxId || "")
    .eq("delete_requested_by", POOL_DELETED_MARKER);
  if (error) throw error;
}

export async function deletePoolInvoiceRemote(uuid: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase
    .from("pool_invoices")
    .delete()
    .eq("uuid", uuid);
  if (error) throw error;
}

export async function requestPoolDeleteRemote(uuid: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase
    .from("pool_invoices")
    .update({ delete_requested_at: new Date().toISOString(), delete_requested_by: session.user.id })
    .eq("uuid", uuid)
    // Never overwrite an existing request or an approved soft-delete tombstone.
    .is("delete_requested_at", null);
  if (error) throw error;
}

export async function rejectPoolDeleteRemote(uuid: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase
    .from("pool_invoices")
    .update({ delete_requested_at: null, delete_requested_by: null })
    .eq("uuid", uuid);
  if (error) throw error;
}

// ── WHT-free certificates (shared across auditors) ──────────────────────────
export interface WhtCertRow {
  tax_id: string;
  supplier_name: string;
  valid_until: string;
  updated_at: string;
  updated_by: string;
}

export async function listWhtCertsRemote(): Promise<WhtCertRow[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("wht_certificates")
    .select("tax_id, supplier_name, valid_until, updated_at, updated_by")
    .order("tax_id", { ascending: true });
  if (error) throw error;
  return (data || []) as WhtCertRow[];
}

export async function upsertWhtCertRemote(row: { tax_id: string; supplier_name: string; valid_until: string }): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase
    .from("wht_certificates")
    .upsert(
      {
        tax_id: row.tax_id,
        supplier_name: row.supplier_name || "",
        valid_until: row.valid_until || "",
        updated_at: new Date().toISOString(),
        updated_by: session.user.id,
      },
      { onConflict: "tax_id" }
    );
  if (error) throw error;
}

export interface WhtCertImageMeta {
  tax_id: string;
  mime_type: string;
  updated_at: string;
}

export async function listWhtCertImagesMetaRemote(): Promise<WhtCertImageMeta[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("wht_cert_images")
    .select("tax_id, mime_type, updated_at")
    .order("tax_id", { ascending: true });
  if (error) throw error;
  return (data || []) as WhtCertImageMeta[];
}

export async function getWhtCertImageRemote(taxId: string): Promise<{ mime_type: string; image_base64: string; updated_at: string } | null> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("wht_cert_images")
    .select("mime_type, image_base64, updated_at")
    .eq("tax_id", taxId)
    .maybeSingle();
  if (error) throw error;
  return (data as any) || null;
}

export async function upsertWhtCertImageRemote(row: { tax_id: string; mime_type: string; image_base64: string }): Promise<string> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const updated_at = new Date().toISOString();
  const { error } = await supabase
    .from("wht_cert_images")
    .upsert(
      {
        tax_id: row.tax_id,
        mime_type: row.mime_type || "image/jpeg",
        image_base64: row.image_base64,
        updated_at,
        updated_by: session.user.id,
      },
      { onConflict: "tax_id" }
    );
  if (error) throw error;
  return updated_at;
}

export async function deleteWhtCertImageRemote(taxId: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase.from("wht_cert_images").delete().eq("tax_id", taxId);
  if (error) throw error;
}

// ── Manually-added suppliers (shared across devices) ────────────────────────
export interface ManualSupplierRow {
  tax_id: string;
  name: string;
  updated_at: string;
  updated_by: string;
}

export async function listManualSuppliersRemote(): Promise<ManualSupplierRow[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { data, error } = await supabase
    .from("manual_suppliers")
    .select("tax_id, name, updated_at, updated_by")
    .order("tax_id", { ascending: true });
  if (error) throw error;
  return (data || []) as ManualSupplierRow[];
}

export async function upsertManualSupplierRemote(row: { tax_id: string; name: string }): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase
    .from("manual_suppliers")
    .upsert(
      {
        tax_id: row.tax_id,
        name: row.name || "",
        updated_at: new Date().toISOString(),
        updated_by: session.user.id,
      },
      { onConflict: "tax_id" }
    );
  if (error) throw error;
}

export async function deleteManualSupplierRemote(taxId: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase.from("manual_suppliers").delete().eq("tax_id", taxId);
  if (error) throw error;
}

// ── Daily Entries (journal documents extracted from Daily Entries PDFs) ─────
export interface DailyEntrySyncRow {
  entry_key: string;
  source_file: string;
  source_page: number;
  pages: number;
  doc_no: string;
  serial: string;
  doc_date: string;
  journal_no: string;
  journal: string;
  branch: string;
  doc_source: string;
  contain_currency: string;
  local_amt: string;
  total_value: string;
  invoice_refs: string;
  from_documents: string;
  lines_json: string;
  report_date: string;
  deleted_at?: string | null;
  updated_at: string;
}

/**
 * Supabase returns `null` for nullable columns (notably `deleted_at` and
 * `report_date` on rows created before those columns existed). Tauri's Rust
 * argument deserializer defaults *missing* fields but rejects explicit nulls,
 * so scrub every remote row before passing it to `sync_daily_entries_from_remote`.
 */
export function normalizeDailyEntrySyncRow(row: any): DailyEntrySyncRow {
  const text = (v: any) => (v == null ? "" : String(v));
  const int = (v: any, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  };
  return {
    entry_key: text(row?.entry_key),
    source_file: text(row?.source_file),
    source_page: int(row?.source_page, 0),
    pages: int(row?.pages, 1),
    doc_no: text(row?.doc_no),
    serial: text(row?.serial),
    doc_date: text(row?.doc_date),
    journal_no: text(row?.journal_no),
    journal: text(row?.journal),
    branch: text(row?.branch),
    doc_source: text(row?.doc_source),
    contain_currency: text(row?.contain_currency),
    local_amt: text(row?.local_amt),
    total_value: text(row?.total_value),
    invoice_refs: text(row?.invoice_refs),
    from_documents: text(row?.from_documents),
    lines_json: text(row?.lines_json),
    report_date: text(row?.report_date),
    deleted_at: row?.deleted_at ? String(row.deleted_at) : "",
    updated_at: text(row?.updated_at),
  };
}

function normalizeDailyEntryRemoteMeta(row: any): DailyEntryRemoteMeta {
  return {
    entry_key: row?.entry_key == null ? "" : String(row.entry_key),
    doc_no: row?.doc_no == null ? "" : String(row.doc_no),
    serial: row?.serial == null ? "" : String(row.serial),
    doc_date: row?.doc_date == null ? "" : String(row.doc_date),
    updated_at: row?.updated_at == null ? "" : String(row.updated_at),
    deleted_at: row?.deleted_at ? String(row.deleted_at) : "",
  };
}

// The `deleted_at` tombstone column was added later than the table; until the
// project runs the ALTER, queries naming it fail. Detect once and fall back so
// sync keeps working (deletions then simply can't propagate cross-device).
let cloudHasDailyDeletedAt = true;

function isMissingDeletedAtError(e: any): boolean {
  const msg = String((e && (e.message ?? e)) || "");
  return msg.includes("deleted_at");
}

/** Daily-entry columns that must exist on every row we read. */
function dailyEntryCols(): string {
  const base =
    "entry_key, source_file, source_page, pages, doc_no, serial, doc_date, journal_no, journal, branch, doc_source, contain_currency, local_amt, total_value, invoice_refs, from_documents, lines_json, report_date, updated_at";
  return cloudHasDailyDeletedAt ? `${base}, deleted_at` : base;
}

export async function upsertDailyEntriesRemote(rows: DailyEntrySyncRow[]): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (rows.length === 0) return;
  const PAGE = 50;
  const map = (r: DailyEntrySyncRow) => ({
    ...r,
    // A direct push (import or an edit) resurrects the entry: clear any tombstone.
    deleted_at: cloudHasDailyDeletedAt ? null : undefined,
    user_id: session.user.id,
  });
  for (let i = 0; i < rows.length; i += PAGE) {
    const chunk = rows.slice(i, i + PAGE).map(map);
    let { error } = await supabase
      .from("daily_entries")
      .upsert(chunk, { onConflict: "entry_key" });
    if (error && cloudHasDailyDeletedAt && isMissingDeletedAtError(error)) {
      cloudHasDailyDeletedAt = false;
      const retry = chunk.map(({ deleted_at, ...rest }: any) => ({ ...rest, user_id: session.user.id }));
      ({ error } = await supabase.from("daily_entries").upsert(retry, { onConflict: "entry_key" }));
    }
    if (error) throw error;
  }
}

export async function listDailyEntriesRemote(): Promise<DailyEntrySyncRow[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const build = (from: number, to: number): PromiseLike<any[]> =>
    supabase
      .from("daily_entries")
      .select(dailyEntryCols())
      .order("doc_date", { ascending: true })
      .order("entry_key", { ascending: true })
      .range(from, to)
      .then(({ data, error }) => {
        if (error) throw error;
        return (data || []) as any[];
      });
  return fetchAllPooled<any>(build, 500).then((rows) => rows.map(normalizeDailyEntrySyncRow));
}

/** Keys + timestamps only (no lines_json) so the UI can decide what to pull. */
export interface DailyEntryRemoteMeta {
  entry_key: string;
  doc_no: string;
  serial: string;
  doc_date: string;
  updated_at: string;
  deleted_at?: string | null;
}

export async function listDailyEntriesRemoteMeta(): Promise<DailyEntryRemoteMeta[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  // `entry_key` is the stable tiebreaker: without it, pagination over rows that
  // share an updated_at timestamp can repeat or skip entries.
  const baseCols = "entry_key, doc_no, serial, doc_date, updated_at";
  const build = (from: number, to: number) => {
    const cols = cloudHasDailyDeletedAt ? `${baseCols}, deleted_at` : baseCols;
    return supabase
      .from("daily_entries")
      .select(cols)
      .order("updated_at", { ascending: true })
      .order("entry_key", { ascending: true })
      .range(from, to)
      .then(({ data, error }) => {
        if (error) {
          if (cloudHasDailyDeletedAt && isMissingDeletedAtError(error)) {
            cloudHasDailyDeletedAt = false;
            return supabase
              .from("daily_entries")
              .select(baseCols)
              .order("updated_at", { ascending: true })
              .order("entry_key", { ascending: true })
              .range(from, to)
              .then((r2: any) => {
                if (r2.error) throw r2.error;
                return r2.data;
              });
          }
          throw error;
        }
        return data;
      });
  };
  return fetchAllPooled(build, 1000).then((rows) =>
    (rows as any[]).map(normalizeDailyEntryRemoteMeta),
  );
}

/**
 * Cheap change token for the whole shared store: row count, newest `updated_at`
 * and the number of tombstones. If it is unchanged since the last sync there is
 * nothing to pull, so the (much larger) per-key metadata fetch can be skipped.
 */
export async function dailyEntriesSyncToken(): Promise<string> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { count, error } = await supabase
    .from("daily_entries")
    .select("entry_key", { count: "exact", head: true });
  if (error) throw error;
  const { data, error: e2 } = await supabase
    .from("daily_entries")
    .select("updated_at")
    .order("updated_at", { ascending: false })
    .limit(1);
  if (e2) throw e2;
  let deletedCount = 0;
  if (cloudHasDailyDeletedAt) {
    const r = await supabase
      .from("daily_entries")
      .select("entry_key", { count: "exact", head: true })
      .not("deleted_at", "is", null);
    if (r.error && isMissingDeletedAtError(r.error)) cloudHasDailyDeletedAt = false;
    else if (r.error) throw r.error;
    else deletedCount = r.count ?? 0;
  }
  return `${count ?? 0}|${data?.[0]?.updated_at ?? ""}|${deletedCount}`;
}

/** Full rows for just the given keys (chunked), used to pull only what's new. */
export async function listDailyEntriesRemoteByKeys(keys: string[]): Promise<DailyEntrySyncRow[]> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (keys.length === 0) return [];
  const all: DailyEntrySyncRow[] = [];
  const PAGE = 200;
  for (let i = 0; i < keys.length; i += PAGE) {
    const chunk = keys.slice(i, i + PAGE);
    let { data, error }: any = await supabase.from("daily_entries").select(dailyEntryCols()).in("entry_key", chunk);
    if (error && cloudHasDailyDeletedAt && isMissingDeletedAtError(error)) {
      cloudHasDailyDeletedAt = false;
      ({ data, error } = await supabase
        .from("daily_entries")
        .select(dailyEntryCols())
        .in("entry_key", chunk));
    }
    if (error) throw error;
    if (data) all.push(...(data as any[]).map(normalizeDailyEntrySyncRow));
  }
  return all;
}

/**
 * Tombstone the given entries in the cloud. Soft-delete (rather than a hard
 * delete) is what lets every other device learn the entry is gone and stops it
 * from being re-uploaded. Falls back to a hard delete if the column is absent.
 */
export async function softDeleteDailyEntriesRemoteByKeys(keys: string[]): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  if (keys.length === 0) return;
  const PAGE = 200;
  for (let i = 0; i < keys.length; i += PAGE) {
    const chunk = keys.slice(i, i + PAGE);
    if (!cloudHasDailyDeletedAt) {
      throw new Error("Daily Entries tombstone column is missing. Run supabase/daily_entries.sql in the Supabase SQL Editor.");
    }
    const { error } = await supabase
      .from("daily_entries")
      .update({ deleted_at: new Date().toISOString() })
      .in("entry_key", chunk);
    if (error && isMissingDeletedAtError(error)) {
      cloudHasDailyDeletedAt = false;
      throw new Error("Daily Entries tombstone column is missing. Run supabase/daily_entries.sql in the Supabase SQL Editor.");
    }
    if (error) throw error;
  }
}

export async function deleteDailyEntriesRemote(sourceFile: string): Promise<void> {
  const session = await getSession();
  if (!session) throw new Error("Not authenticated");
  const { error } = await supabase.from("daily_entries").delete().eq("source_file", sourceFile);
  if (error) throw error;
}
