use crate::models::HistoryEntry;
use crate::eta_xml::EtaInvoice;
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::OnceLock;

fn jstr(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn field_str(obj: &Value, key: &str) -> String {
    jstr(obj.get(key))
}

fn field_trimmed(obj: &Value, key: &str) -> String {
    field_str(obj, key).trim().to_string()
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn js_parse_float(raw: &str) -> Option<f64> {
    static NUM_RE: OnceLock<Regex> = OnceLock::new();
    let re = NUM_RE.get_or_init(|| {
        Regex::new(r"^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?").unwrap()
    });
    let trimmed = raw.trim_start();
    let found = re.find(trimmed)?.as_str();
    found.parse::<f64>().ok().filter(|n| n.is_finite())
}

fn positive_rate(raw: &str) -> f64 {
    let cleaned = raw.replace('%', "");
    js_parse_float(&cleaned).unwrap_or(0.0)
}

fn extract_tax_id_from_name(text: &str) -> Option<String> {
    static TAX_RE: OnceLock<Regex> = OnceLock::new();
    let re = TAX_RE.get_or_init(|| {
        Regex::new(r"(?i)tax\s*id\s*[:：]?\s*([0-9]{9})(?:[^0-9A-Za-z]|$)").unwrap()
    });
    re.captures(text).map(|c| c[1].to_string())
}

fn doc_applied_wht(p: &Value) -> bool {
    if positive_rate(&field_str(p, "wht_rate")) > 0.0 {
        return true;
    }
    if truthy(p.get("wht_manual")) {
        if let Some(rows) = p.get("wht_rows").and_then(|v| v.as_array()) {
            if rows.iter().any(|r| positive_rate(&field_str(r, "rate")) > 0.0) {
                return true;
            }
        }
    }
    if truthy(p.get("wht_manual_amount")) {
        let amount = field_str(p, "val_6B").replace(',', "");
        if js_parse_float(&amount).unwrap_or(0.0) != 0.0 {
            return true;
        }
    }
    false
}

fn import_entry_applied_wht(e: &Value) -> bool {
    !truthy(e.get("free_wht")) && positive_rate(&field_str(e, "wht_rate")) > 0.0
}

fn numeric_value(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => js_parse_float(s).unwrap_or(0.0),
        _ => 0.0,
    }
}

/// Derived, lightweight metadata for snapshot list views and quick search.
/// Keep this in sync with `buildSnapshotSummary` in `src/App.tsx` and
/// `build_snapshot_summary` in `supabase/snapshot_summaries.sql`.
pub fn snapshot_summary(data_json: &str) -> Value {
    let p: Value = serde_json::from_str(data_json).unwrap_or_else(|_| json!({}));
    let raw_doc_type = field_str(&p, "doc_type");
    let doc_type = if raw_doc_type.is_empty() { "bank".to_string() } else { raw_doc_type };
    let is_import = doc_type == "import";

    let mut tax_ids: Vec<String> = Vec::new();
    let mut sellers: Vec<String> = Vec::new();
    let mut invoices: Vec<Value> = Vec::new();
    let add_unique = |list: &mut Vec<String>, value: String| {
        if !value.is_empty() && !list.contains(&value) {
            list.push(value);
        }
    };

    if is_import {
        if let Some(entries) = p.get("import_entries").and_then(|v| v.as_array()) {
            for e in entries {
                if truthy(e.get("attached_invoice")) {
                    invoices.push(json!({
                        "no": field_str(e, "attached_invoice"),
                        "amount": field_str(e, "amount"),
                        "seller": field_trimmed(e, "seller_tax_id"),
                        "uuid": field_trimmed(e, "attached_uuid"),
                        "currency": field_trimmed(e, "currency"),
                        "exchange_rate": numeric_value(e.get("exchange_rate")),
                    }));
                }
                if truthy(e.get("company_name")) {
                    add_unique(&mut sellers, field_trimmed(e, "company_name"));
                }
                // For attached entries the claimed invoice's seller is
                // authoritative: a stray "TAX ID: …" typed inside the service
                // name must never re-attribute the line to another supplier.
                let attached = truthy(e.get("attached_invoice")) || truthy(e.get("attached_uuid"));
                let seller_field = field_trimmed(e, "seller_tax_id");
                let name_tax = extract_tax_id_from_name(&field_str(e, "service_name"));
                let sid = if attached {
                    if seller_field.is_empty() { name_tax } else { Some(seller_field) }
                } else {
                    // Free-text rows: only the tax id written in the service
                    // name is reliable; the hidden field was auto-guessed and
                    // stale values routinely point at unrelated suppliers.
                    name_tax
                };
                if let Some(sid) = sid {
                    add_unique(&mut tax_ids, sid);
                }
            }
        }
    } else {
        if let Some(ids) = p.get("seller_tax_ids").and_then(|v| v.as_array()) {
            for id in ids {
                if truthy(Some(id)) {
                    add_unique(&mut tax_ids, jstr(Some(id)).trim().to_string());
                }
            }
        }
        if truthy(p.get("seller_tax_id")) {
            add_unique(&mut tax_ids, field_trimmed(&p, "seller_tax_id"));
        }
        if let Some(invs) = p.get("invoices").and_then(|v| v.as_array()) {
            for inv in invs {
                if truthy(inv.get("invoice_no")) {
                    invoices.push(json!({
                        "no": field_str(inv, "invoice_no"),
                        "amount": field_str(inv, "amount"),
                        "seller": field_trimmed(inv, "seller_tax_id"),
                        "uuid": field_trimmed(inv, "attached_uuid"),
                        "currency": field_trimmed(inv, "currency"),
                        "exchange_rate": numeric_value(inv.get("exchange_rate")),
                    }));
                }
                if truthy(inv.get("company_name")) {
                    add_unique(&mut sellers, field_trimmed(inv, "company_name"));
                }
                if truthy(inv.get("seller_tax_id")) {
                    add_unique(&mut tax_ids, field_trimmed(inv, "seller_tax_id"));
                }
            }
        }
    }

    let cert_pass = p
        .get("checklist")
        .and_then(|c| c.get("check_wht_cert"))
        .and_then(|c| c.get("s"))
        .and_then(|s| s.as_str())
        == Some("pass");
    let wht_free = if is_import {
        let entries = p.get("import_entries").and_then(|v| v.as_array());
        let has_free = entries
            .map(|list| list.iter().any(|e| truthy(e.get("free_wht"))))
            .unwrap_or(false);
        let applied = entries
            .map(|list| list.iter().any(import_entry_applied_wht))
            .unwrap_or(false);
        (has_free || cert_pass) && !applied
    } else {
        let has_cert = cert_pass || truthy(p.get("check_wht_cert"));
        has_cert && !doc_applied_wht(&p)
    };

    let raw_currency = field_str(&p, "doc_currency");
    let currency = if !raw_currency.is_empty() {
        raw_currency.to_uppercase()
    } else {
        let candidates = p
            .get("invoices")
            .and_then(|v| v.as_array())
            .map(|list| {
                list.iter()
                    .map(|inv| field_str(inv, "currency").to_uppercase())
                    .filter(|c| !c.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        candidates
            .iter()
            .find(|c| c.as_str() != "EGP")
            .cloned()
            .unwrap_or_else(|| "EGP".to_string())
    };

    let draft_no = match p.get("draft_no") {
        Some(Value::Number(n)) => n
            .as_f64()
            .filter(|x| x.is_finite() && *x >= 1.0)
            .map(|x| {
                if x.fract() == 0.0 {
                    json!(x as i64)
                } else {
                    json!(x)
                }
            })
            .unwrap_or(Value::Null),
        _ => Value::Null,
    };

    json!({
        "v": 1,
        "doc_type": doc_type,
        "final_decision": field_str(&p, "final_decision"),
        "auditor": field_str(&p, "auditor"),
        "paid": matches!(p.get("paid"), Some(Value::Bool(true))),
        "paid_at": field_str(&p, "paid_at"),
        "paid_by": field_str(&p, "paid_by"),
        "draft_no": draft_no,
        "doc_serial": field_str(&p, "doc_serial"),
        "doc_currency": raw_currency,
        "currency": currency,
        "remainder_of": field_str(&p, "remainder_of"),
        "tax_ids": tax_ids,
        "sellers": sellers,
        "invoices": invoices,
        "wht_free": wht_free,
        "val_10A": field_str(&p, "val_10A"),
        "payment_exchange_rate": field_str(&p, "payment_exchange_rate"),
    })
}

pub fn init_db(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    // A previous instance may still be closing its connection. Wait briefly
    // instead of failing the whole startup with SQLITE_BUSY.
    conn.busy_timeout(std::time::Duration::from_secs(15))
        .map_err(|e| e.to_string())?;
    // WAL lets the background importer/sync worker read and write alongside the
    // UI connection instead of blocking the whole app on a single writer lock.
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    init_schema(&conn)?;
    Ok(conn)
}

/// Create/upgrade the schema on an open connection (also used by tests with
/// in-memory databases).
pub fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "CREATE TABLE IF NOT EXISTS snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            label TEXT NOT NULL,
            notes TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            data TEXT NOT NULL,
            deleted_at TEXT DEFAULT NULL,
            deleted_by TEXT DEFAULT ''
        )",
        [],
    )
    .map_err(|e| e.to_string())?;
    // Migration: snapshots written before Trash existed have no soft-delete
    // columns. Normal history only shows rows whose deleted_at is null.
    let snapshot_cols: Vec<String> = conn
        .prepare("PRAGMA table_info(snapshots)")
        .map_err(|e| e.to_string())?
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    if !snapshot_cols.iter().any(|c| c == "deleted_at") {
        conn.execute("ALTER TABLE snapshots ADD COLUMN deleted_at TEXT DEFAULT NULL", [])
            .map_err(|e| e.to_string())?;
    }
    if !snapshot_cols.iter().any(|c| c == "deleted_by") {
        conn.execute("ALTER TABLE snapshots ADD COLUMN deleted_by TEXT DEFAULT ''", [])
            .map_err(|e| e.to_string())?;
    }
    if !snapshot_cols.iter().any(|c| c == "summary") {
        conn.execute("ALTER TABLE snapshots ADD COLUMN summary TEXT DEFAULT ''", [])
            .map_err(|e| e.to_string())?;
    }
    if !snapshot_cols.iter().any(|c| c == "summary_version") {
        conn.execute("ALTER TABLE snapshots ADD COLUMN summary_version INTEGER DEFAULT 0", [])
            .map_err(|e| e.to_string())?;
    }
    conn.execute(
        "CREATE TABLE IF NOT EXISTS eta_invoices (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            invoice_id TEXT NOT NULL,
            uuid TEXT DEFAULT '',
            seller_tax_id TEXT DEFAULT '',
            seller_name TEXT DEFAULT '',
            buyer_tax_id TEXT DEFAULT '',
            buyer_name TEXT DEFAULT '',
            issue_date TEXT DEFAULT '',
            currency TEXT DEFAULT '',
            net_amount REAL DEFAULT 0,
            total_vat REAL DEFAULT 0,
            total_wht REAL DEFAULT 0,
            grand_total REAL DEFAULT 0,
            exchange_rate REAL DEFAULT 0,
            doc_kind TEXT DEFAULT '',
            references_json TEXT DEFAULT '[]',
            credit_target_uuid TEXT DEFAULT '',
            lines_json TEXT DEFAULT '[]',
            raw_xml TEXT DEFAULT '',
            file_name TEXT DEFAULT '',
            doc_status TEXT DEFAULT 'Valid',
            status TEXT DEFAULT 'available',
            used_by_snapshot_id INTEGER,
            used_by_label TEXT DEFAULT '',
            delete_requested_at TEXT DEFAULT NULL,
            delete_requested_by TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )",
        [],
    )
    .map_err(|e| e.to_string())?;
    // Identity of a pool invoice is the ETA document UUID.  The same invoice can
    // be resubmitted under different attempt UUIDs, so a rejected/cancelled
    // attempt never masks, overwrites, or collides with a valid one.  Drop any
    // legacy single-column or composite unique indexes and mirror that with a
    // unique index on uuid (skipping empty uuids, which are just unmatched).
    for idx in ["idx_eta_invoice_id", "idx_eta_invoice_seller"] {
        let exists: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_index_list('eta_invoices') WHERE name = ?1",
                params![idx],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if exists {
            conn.execute(&format!("DROP INDEX {}", idx), [])
                .map_err(|e| e.to_string())?;
        }
    }
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_eta_invoice_uuid ON eta_invoices(uuid) WHERE uuid <> ''",
        [],
    )
    .map_err(|e| e.to_string())?;
    // Migration: add raw_xml column to existing tables
    let cols: Vec<String> = conn
        .prepare("PRAGMA table_info(eta_invoices)")
        .map_err(|e| e.to_string())?
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    if !cols.iter().any(|c| c == "raw_xml") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN raw_xml TEXT DEFAULT ''", [])
            .map_err(|e| e.to_string())?;
    }
    if !cols.iter().any(|c| c == "file_name") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN file_name TEXT DEFAULT ''", [])
            .map_err(|e| e.to_string())?;
    }
    if !cols.iter().any(|c| c == "delete_requested_at") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN delete_requested_at TEXT DEFAULT NULL", [])
            .map_err(|e| e.to_string())?;
    }
    if !cols.iter().any(|c| c == "delete_requested_by") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN delete_requested_by TEXT DEFAULT ''", [])
            .map_err(|e| e.to_string())?;
    }
    if !cols.iter().any(|c| c == "doc_status") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN doc_status TEXT DEFAULT 'Valid'", [])
            .map_err(|e| e.to_string())?;
    }
    // ETA rate the invoice figures are expressed at (1.0 for EGP). Local,
    // derived: filled on import / pull / repair from the raw XML, so no shared
    // schema change is required.
    if !cols.iter().any(|c| c == "exchange_rate") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN exchange_rate REAL DEFAULT 0", [])
            .map_err(|e| e.to_string())?;
    }
    // Document kind (I invoice / C credit note / D debit note) and the ETA
    // `references` UUIDs a credit note points at. Both are derived locally from
    // `raw_xml` (like exchange_rate), so the shared Supabase schema is unchanged.
    if !cols.iter().any(|c| c == "doc_kind") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN doc_kind TEXT DEFAULT ''", [])
            .map_err(|e| e.to_string())?;
    }
    if !cols.iter().any(|c| c == "references_json") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN references_json TEXT DEFAULT '[]'", [])
            .map_err(|e| e.to_string())?;
    }
    // User-selected invoice for a credit note that carries no ETA `references`.
    // Unlike the fields derived from raw XML, this is a real shared column: an
    // admin/finance user's choice must reach every device via Supabase.
    if !cols.iter().any(|c| c == "credit_target_uuid") {
        conn.execute("ALTER TABLE eta_invoices ADD COLUMN credit_target_uuid TEXT DEFAULT ''", [])
            .map_err(|e| e.to_string())?;
    }
    // Persistent local -> cloud upload outbox. Importing/updating a pool row
    // only bumps a tiny queue row inside the same SQLite transaction; a worker
    // drains it in compact batches later, so a 20,000-file import never waits
    // on thousands of sequential Supabase requests (and survives restarts).
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS pool_upload_queue (
            uuid TEXT PRIMARY KEY,
            version INTEGER NOT NULL DEFAULT 1,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT NOT NULL DEFAULT '',
            enqueued_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pool_upload_queue_order
            ON pool_upload_queue(updated_at);
        CREATE TABLE IF NOT EXISTS pool_pending_claims (
            uuid TEXT PRIMARY KEY,
            version INTEGER NOT NULL DEFAULT 1,
            used_by_label TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pool_pending_claims_order
            ON pool_pending_claims(updated_at);
        CREATE TABLE IF NOT EXISTS pool_pending_relabels (
            uuid TEXT PRIMARY KEY,
            old_label TEXT NOT NULL,
            new_label TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pool_pending_relabels_order
            ON pool_pending_relabels(updated_at);
        CREATE TABLE IF NOT EXISTS pool_sync_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );",
    )
    .map_err(|e| e.to_string())?;
    // These repairs used to run one statement per row in autocommit mode. On
    // Windows (especially with antivirus scanning the database) that can take
    // long enough for the window to be marked "Not Responding". One transaction
    // commits all backfills together and is dramatically faster.
    conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;
    let repair = (|| -> Result<(), String> {
        // Guarantee no pool row is left with an empty / legacy uuid, and collapse
        // any rows that are the same document as another (they used to multiply
        // when a file without an embedded uuid was re-imported).
        normalize_synthetic_uuids(conn)?;
        // Backfill line items / VAT for pool rows an older build could not parse.
        repair_pool_lines(conn)?;
        // Backfill document kind + credit-note references for older rows.
        repair_pool_meta(conn)?;
        crate::entries::init_schema(conn)?;
        // Backfill derived summaries for snapshots saved before summary columns
        // existed (or written by an older build).
        let pending: Vec<(i64, String)> = {
            let mut stmt = conn
                .prepare("SELECT id, data FROM snapshots WHERE summary IS NULL OR summary = '' OR summary_version < 1")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| e.to_string())?);
            }
            out
        };
        for (id, data) in pending {
            let summary_json = snapshot_summary(&data).to_string();
            conn.execute(
                "UPDATE snapshots SET summary = ?1, summary_version = 1 WHERE id = ?2",
                params![summary_json, id],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    match repair {
        Ok(()) => conn.execute_batch("COMMIT").map_err(|e| e.to_string())?,
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(e);
        }
    }
    Ok(())
}

pub fn save_snapshot(conn: &Connection, label: &str, notes: &str, data_json: &str) -> Result<i64, String> {
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let summary = snapshot_summary(data_json).to_string();
    conn.execute(
        "INSERT INTO snapshots (label, notes, created_at, data, summary, summary_version) VALUES (?1, ?2, ?3, ?4, ?5, 1)",
        params![label, notes, now, data_json, summary],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

pub fn update_snapshot(conn: &Connection, id: i64, label: &str, notes: &str, data_json: &str) -> Result<(), String> {
    // created_at records when the snapshot was first saved. Full edits update
    // the payload and label only, matching the cloud update path; otherwise a
    // local edit jumps to the top of History while the same edit on another
    // device keeps its original date.
    let summary = snapshot_summary(data_json).to_string();
    let n = conn.execute(
        "UPDATE snapshots SET label = ?1, notes = CASE WHEN ?2 = '' THEN notes ELSE ?2 END, data = ?3, summary = ?4, summary_version = 1 WHERE id = ?5",
        params![label, notes, data_json, summary, id],
    )
    .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("Snapshot {} not found", id));
    }
    Ok(())
}

/// Update only the snapshot payload. Used by metadata-only changes such as the
/// Paid/Unpaid toggle: the document keeps its original position and date in the
/// History Browser instead of jumping to the top as a full edit would.
pub fn update_snapshot_data(conn: &Connection, id: i64, data_json: &str) -> Result<(), String> {
    let summary = snapshot_summary(data_json).to_string();
    let n = conn.execute(
        "UPDATE snapshots SET data = ?1, summary = ?2, summary_version = 1 WHERE id = ?3",
        params![data_json, summary, id],
    )
    .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("Snapshot {} not found", id));
    }
    Ok(())
}

/// Rows in normal History (everything that is not in Trash).
pub fn list_snapshots(conn: &Connection, search: &str) -> Result<Vec<HistoryEntry>, String> {
    list_snapshots_query(conn, search, false)
}

/// Rows in Trash / Recently deleted, newest deletion first.
pub fn list_trash_snapshots(conn: &Connection, search: &str) -> Result<Vec<HistoryEntry>, String> {
    list_snapshots_query(conn, search, true)
}

fn list_snapshots_query(conn: &Connection, search: &str, trashed: bool) -> Result<Vec<HistoryEntry>, String> {
    let mut result = Vec::new();
    let filter = if trashed { "deleted_at IS NOT NULL" } else { "deleted_at IS NULL" };
    let order = if trashed { "deleted_at DESC, created_at DESC" } else { "created_at DESC" };
    let search_clause = if search.is_empty() { "" } else { " AND (label LIKE ?1 OR notes LIKE ?1)" };
    let sql = format!(
        "SELECT id, label, notes, created_at, data, deleted_at, deleted_by FROM snapshots WHERE {}{} ORDER BY {}",
        filter, search_clause, order
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let params_vec: Vec<String> = if search.is_empty() {
        Vec::new()
    } else {
        vec![format!("%{}%", search)]
    };
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params_vec), |row| {
            Ok(HistoryEntry {
                id: row.get(0)?,
                label: row.get(1)?,
                notes: row.get(2)?,
                created_at: row.get(3)?,
                data_json: row.get(4)?,
                deleted_at: row.get(5)?,
                deleted_by: row.get(6)?,
                summary: None,
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        result.push(row.map_err(|e| e.to_string())?);
    }
    Ok(result)
}

/// Summary rows for list views: no full JSON payload is read from SQLite.
pub fn list_snapshot_summaries(conn: &Connection, search: &str) -> Result<Vec<HistoryEntry>, String> {
    list_snapshot_summary_query(conn, search, false)
}

fn list_snapshot_summary_query(conn: &Connection, search: &str, trashed: bool) -> Result<Vec<HistoryEntry>, String> {
    let mut result = Vec::new();
    let filter = if trashed { "deleted_at IS NOT NULL" } else { "deleted_at IS NULL" };
    let order = if trashed { "deleted_at DESC, created_at DESC" } else { "created_at DESC" };
    let search_clause = if search.is_empty() { "" } else { " AND (label LIKE ?1 OR notes LIKE ?1)" };
    let sql = format!(
        "SELECT id, label, notes, created_at, summary, deleted_at, deleted_by FROM snapshots WHERE {}{} ORDER BY {}",
        filter, search_clause, order
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let params_vec: Vec<String> = if search.is_empty() {
        Vec::new()
    } else {
        vec![format!("%{}%", search)]
    };
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params_vec), |row| {
            let summary_text: Option<String> = row.get(4)?;
            let summary = summary_text
                .filter(|s| !s.trim().is_empty())
                .and_then(|s| serde_json::from_str::<Value>(&s).ok());
            Ok(HistoryEntry {
                id: row.get(0)?,
                label: row.get(1)?,
                notes: row.get(2)?,
                created_at: row.get(3)?,
                data_json: String::new(),
                deleted_at: row.get(5)?,
                deleted_by: row.get(6)?,
                summary,
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        result.push(row.map_err(|e| e.to_string())?);
    }
    Ok(result)
}

pub fn load_snapshot(conn: &Connection, id: i64) -> Result<String, String> {
    conn.query_row(
        "SELECT data FROM snapshots WHERE id = ?1",
        params![id],
        |row| row.get::<_, String>(0),
    )
    .map_err(|e| e.to_string())
}

/// Move a snapshot to Trash. The payload is preserved, so it can be restored.
pub fn trash_snapshot(conn: &Connection, id: i64, deleted_by: &str) -> Result<(), String> {
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let n = conn
        .execute(
            "UPDATE snapshots SET deleted_at = ?1, deleted_by = ?2 WHERE id = ?3 AND deleted_at IS NULL",
            params![now, deleted_by, id],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("Snapshot {} not found or already in Trash", id));
    }
    Ok(())
}

pub fn restore_snapshot(conn: &Connection, id: i64) -> Result<(), String> {
    let n = conn
        .execute(
            "UPDATE snapshots SET deleted_at = NULL, deleted_by = '' WHERE id = ?1 AND deleted_at IS NOT NULL",
            params![id],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("Snapshot {} is not in Trash", id));
    }
    Ok(())
}

/// Permanent deletion is only allowed for a snapshot already in Trash.
pub fn purge_snapshot(conn: &Connection, id: i64) -> Result<(), String> {
    let n = conn
        .execute(
            "DELETE FROM snapshots WHERE id = ?1 AND deleted_at IS NOT NULL",
            params![id],
        )
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("Snapshot {} is not in Trash", id));
    }
    Ok(())
}

pub fn check_serial_exists(conn: &Connection, serial: &str) -> Result<bool, String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM snapshots WHERE label = ?1 AND deleted_at IS NULL",
            params![serial],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(count > 0)
}

// ── ETA Invoice Pool ──

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PoolInvoice {
    #[serde(default)]
    pub id: i64,
    pub invoice_id: String,
    pub uuid: String,
    pub seller_tax_id: String,
    pub seller_name: String,
    pub buyer_tax_id: String,
    pub buyer_name: String,
    pub issue_date: String,
    pub currency: String,
    pub net_amount: f64,
    pub total_vat: f64,
    pub total_wht: f64,
    pub grand_total: f64,
    /// ETA rate the figures are expressed at (1.0 for EGP). Local/derived — not
    /// part of the shared Supabase schema.
    #[serde(default)]
    pub exchange_rate: f64,
    /// I = invoice, C = credit note, D = debit note. Local/derived.
    #[serde(default)]
    pub doc_kind: String,
    /// JSON array of ETA UUIDs a credit note references (empty otherwise).
    #[serde(default)]
    pub references_json: String,
    /// User-selected invoice UUID for a credit note without ETA references.
    /// Option so a cloud row from an older schema (missing column) leaves the
    /// locally chosen target untouched during sync.
    #[serde(default)]
    pub credit_target_uuid: Option<String>,
    pub     lines_json: String,
    #[serde(default)]
    pub raw_xml: String,
    #[serde(default)]
    pub file_name: String,
    /// Document state from ETA: Valid / Rejected / Cancelled. Rejected or
    /// cancelled invoices stay visible but can never be claimed or validated.
    #[serde(default = "default_doc_status", deserialize_with = "deserialize_doc_status")]
    pub doc_status: String,
    pub status: String,
    pub used_by_snapshot_id: Option<i64>,
    pub used_by_label: String,
    #[serde(default)]
    pub delete_requested_at: Option<String>,
    #[serde(default)]
    pub delete_requested_by: String,
    pub created_at: String,
}

// Absent/empty doc_status must stay EMPTY here so sync_pool_from_remote can
// distinguish "remote has no opinion" (keep local value) from a real "Valid".
// list_pool normalizes empty to "Valid" on read.
fn default_doc_status() -> String { String::new() }

fn deserialize_doc_status<'de, D>(d: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt: Option<String> = serde::Deserialize::deserialize(d)?;
    Ok(opt.unwrap_or_default())
}
#[allow(dead_code)]
/// Outcome of adding an invoice to the pool.
pub enum PoolAddOutcome {
    /// New row inserted; payload is the rowid.
    Inserted(i64),
    /// Existing row refreshed (same uuid, newer data or genuine status change).
    Updated(i64),
}

/// A UUID is "synthetic" when it did not come from the ETA document itself:
/// empty, a legacy backfill (`legacy-<rowid>`), or a deterministic fallback we
/// generated (`GEN:…`). A real ETA UUID always wins over a synthetic one.
pub fn is_synthetic_pool_uuid(uuid: &str) -> bool {
    let u = uuid.trim();
    u.is_empty() || u.starts_with("legacy-") || u.starts_with("GEN:")
}

fn fnv1a_hex(s: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{:016x}", h)
}

/// Deterministic, never-empty UUID for an invoice whose ETA UUID is missing.
/// Built from stable identity fields so the same document derives the same
/// value on every device — and so it can be reproduced in SQL as
/// `'GEN:' || invoice_id || ':' || seller_tax_id`.
pub fn derived_pool_uuid(invoice_id: &str, seller_tax_id: &str, file_name: &str, raw_xml: &str) -> String {
    let iid = invoice_id.trim();
    if !iid.is_empty() {
        return format!("GEN:{}:{}", iid, seller_tax_id.trim());
    }
    let fname = file_name.trim();
    if !fname.is_empty() {
        return format!("GEN:file:{}", fname);
    }
    format!("GEN:raw:{}", fnv1a_hex(raw_xml))
}

/// Never returns an empty uuid: keeps a real ETA uuid, otherwise derives one.
pub fn resolve_pool_uuid(uuid: &str, invoice_id: &str, seller_tax_id: &str, file_name: &str, raw_xml: &str) -> String {
    let u = uuid.trim();
    if u.is_empty() || u.starts_with("legacy-") {
        derived_pool_uuid(invoice_id, seller_tax_id, file_name, raw_xml)
    } else {
        u.to_string()
    }
}

/// Decide which existing row an incoming invoice should update, so re-imports
/// and cross-device syncs converge instead of duplicating:
///   * exact uuid match -> that row;
///   * incoming carries a real uuid while the same (invoice_id, seller_tax_id)
///     already has only a synthetic row -> upgrade that row (write the real id);
///   * incoming carries a synthetic uuid while the document already has a real
///     uuid -> update the real row and keep its uuid.
/// Genuine resubmissions (different real uuids) match nothing and get their own
/// row, as before. Returns (row id, uuid to write).
fn reconcile_pool_row(
    conn: &Connection,
    invoice_id: &str,
    seller_tax_id: &str,
    incoming_uuid: &str,
) -> Result<Option<(i64, String)>, String> {
    if let Ok(id) = conn.query_row(
        "SELECT id FROM eta_invoices WHERE uuid = ?1",
        params![incoming_uuid],
        |r| r.get::<_, i64>(0),
    ) {
        return Ok(Some((id, incoming_uuid.to_string())));
    }
    if invoice_id.trim().is_empty() {
        return Ok(None);
    }
    let mut stmt = conn
        .prepare("SELECT id, uuid FROM eta_invoices WHERE invoice_id = ?1 AND seller_tax_id = ?2")
        .map_err(|e| e.to_string())?;
    let candidates: Vec<(i64, String)> = stmt
        .query_map(params![invoice_id, seller_tax_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    if is_synthetic_pool_uuid(incoming_uuid) {
        if let Some((id, existing)) = candidates.iter().find(|(_, u)| !is_synthetic_pool_uuid(u)) {
            return Ok(Some((*id, existing.clone())));
        }
    } else if let Some((id, _)) = candidates.iter().find(|(_, u)| is_synthetic_pool_uuid(u)) {
        return Ok(Some((*id, incoming_uuid.to_string())));
    }
    Ok(None)
}

/// Carry a claim (used status / delete request) from a row about to be removed
/// onto the row that survives, so de-duplication never loses a claim.
fn merge_claim_into(conn: &Connection, from_id: i64, to_id: i64) -> Result<(), String> {
    let (status, snap, label, del_at, del_by): (String, Option<i64>, String, Option<String>, String) = conn
        .query_row(
            "SELECT status, used_by_snapshot_id, used_by_label, delete_requested_at, delete_requested_by FROM eta_invoices WHERE id = ?1",
            params![from_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .map_err(|e| e.to_string())?;
    if status == "used" {
        let to_used: bool = conn
            .query_row("SELECT status = 'used' FROM eta_invoices WHERE id = ?1", params![to_id], |r| r.get(0))
            .unwrap_or(false);
        if !to_used {
            conn.execute(
                "UPDATE eta_invoices SET status = 'used', used_by_snapshot_id = ?2, used_by_label = ?3 WHERE id = ?1",
                params![to_id, snap, label],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    if del_at.is_some() {
        conn.execute(
            "UPDATE eta_invoices SET delete_requested_at = ?2, delete_requested_by = ?3 WHERE id = ?1 AND delete_requested_at IS NULL",
            params![to_id, del_at, del_by],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// One-time repair for databases written before UUIDs were guaranteed non-empty:
/// give every synthetic row a deterministic uuid, drop rows that are the same
/// document as a real-uuid row (or as another synthetic row), and keep claims.
/// Returns how many rows were changed or removed.
pub fn normalize_synthetic_uuids(conn: &Connection) -> Result<usize, String> {
    let rows: Vec<(i64, String, String, String, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, invoice_id, seller_tax_id, file_name, raw_xml FROM eta_invoices WHERE uuid IS NULL OR uuid = '' OR uuid LIKE 'legacy-%'")
            .map_err(|e| e.to_string())?;
        let collected = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        collected
    };
    let mut changed = 0usize;
    for (id, invoice_id, seller_tax_id, file_name, raw_xml) in rows {
        if !invoice_id.trim().is_empty() {
            let real: Option<i64> = conn
                .query_row(
                    "SELECT id FROM eta_invoices WHERE id <> ?1 AND invoice_id = ?2 AND seller_tax_id = ?3 \
                     AND uuid <> '' AND uuid NOT LIKE 'legacy-%' AND uuid NOT LIKE 'GEN:%' \
                     ORDER BY (status = 'used') DESC, id ASC LIMIT 1",
                    params![id, invoice_id, seller_tax_id],
                    |r| r.get(0),
                )
                .ok();
            if let Some(keep) = real {
                merge_claim_into(conn, id, keep)?;
                conn.execute("DELETE FROM eta_invoices WHERE id = ?1", params![id])
                    .map_err(|e| e.to_string())?;
                changed += 1;
                continue;
            }
        }
        let derived = derived_pool_uuid(&invoice_id, &seller_tax_id, &file_name, &raw_xml);
        let clash: Option<i64> = conn
            .query_row(
                "SELECT id FROM eta_invoices WHERE id <> ?1 AND uuid = ?2",
                params![id, derived],
                |r| r.get(0),
            )
            .ok();
        if let Some(keep) = clash {
            merge_claim_into(conn, id, keep)?;
            conn.execute("DELETE FROM eta_invoices WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?;
        } else {
            conn.execute("UPDATE eta_invoices SET uuid = ?2 WHERE id = ?1", params![id, derived])
                .map_err(|e| e.to_string())?;
        }
        changed += 1;
    }
    Ok(changed)
}

fn queue_timestamp() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Mark a local pool row as needing an upload. Every re-import bumps `version`
/// so an upload that races with a newer import cannot acknowledge the new
/// version away.
pub fn enqueue_pool_upload(conn: &Connection, uuid: &str) -> Result<(), String> {
    let uuid = uuid.trim();
    if uuid.is_empty() {
        return Ok(());
    }
    let now = queue_timestamp();
    conn.execute(
        "INSERT INTO pool_upload_queue (uuid, version, attempts, last_error, enqueued_at, updated_at)
         VALUES (?1, 1, 0, '', ?2, ?2)
         ON CONFLICT(uuid) DO UPDATE SET
            version = version + 1,
            attempts = 0,
            last_error = '',
            updated_at = excluded.updated_at",
        params![uuid, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Remember a local claim until it has been conditionally accepted/rejected by
/// the cloud. This is deliberately separate from the upload outbox: claims use
/// guarded updates (`status=available` or same label) so a stale device can
/// never overwrite another document's claim, and a claim made while logged out
/// is retried after the next sign-in.
fn enqueue_pool_claim(conn: &Connection, uuid: &str, used_by_label: &str) -> Result<(), String> {
    let uuid = uuid.trim();
    if uuid.is_empty() {
        return Ok(());
    }
    let now = queue_timestamp();
    conn.execute(
        "INSERT INTO pool_pending_claims (uuid, version, used_by_label, updated_at)
         VALUES (?1, 1, ?2, ?3)
         ON CONFLICT(uuid) DO UPDATE SET
            version = version + 1,
            used_by_label = excluded.used_by_label,
            updated_at = excluded.updated_at",
        params![uuid, used_by_label.trim(), now],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct QueuedPoolClaim {
    pub uuid: String,
    pub version: i64,
    pub used_by_label: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct PoolClaimRef {
    pub uuid: String,
    pub version: i64,
}

pub fn pending_pool_claims(conn: &Connection, limit: i64) -> Result<Vec<QueuedPoolClaim>, String> {
    let limit = limit.max(1).min(2000);
    let mut stmt = conn
        .prepare(
            "SELECT c.uuid, c.version, c.used_by_label
             FROM pool_pending_claims c
             JOIN eta_invoices e ON e.uuid = c.uuid
             WHERE e.status = 'used' AND TRIM(COALESCE(e.used_by_label, '')) <> ''
               AND TRIM(c.used_by_label) <> ''
             ORDER BY c.updated_at ASC, c.uuid ASC LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![limit], |r| {
            Ok(QueuedPoolClaim {
                uuid: r.get(0)?,
                version: r.get(1)?,
                used_by_label: r.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

/// Version-guarded ack: a newer claim made while the request was in flight
/// keeps its queued entry and is never silently dropped.
pub fn ack_pool_claims(conn: &Connection, refs: &[PoolClaimRef]) -> Result<usize, String> {
    if refs.is_empty() {
        return Ok(0);
    }
    conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let result = (|| -> Result<usize, String> {
        let mut stmt = conn
            .prepare("DELETE FROM pool_pending_claims WHERE uuid = ?1 AND version = ?2")
            .map_err(|e| e.to_string())?;
        let mut n = 0usize;
        for r in refs {
            n += stmt
                .execute(params![r.uuid, r.version])
                .map_err(|e| e.to_string())?;
        }
        Ok(n)
    })();
    match result {
        Ok(n) => {
            conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
            Ok(n)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

/// Clear a pending claim after an immediate conditional cloud claim already
/// succeeded/conflicted with the same label. Matching by label preserves a
/// newer edit if the user changed the claim while the request was in flight.
pub fn ack_pool_claim_label(conn: &Connection, uuid: &str, used_by_label: &str) -> Result<(), String> {
    conn.execute(
        "DELETE FROM pool_pending_claims WHERE uuid = ?1 AND used_by_label = ?2",
        params![uuid.trim(), used_by_label.trim()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct QueuedPoolRelabel {
    pub uuid: String,
    pub old_label: String,
    pub new_label: String,
}

/// Follow a document rename on its pool claims. Updating the serial of a saved
/// document must not leave its invoices claimed under the old serial, or every
/// other view treats the old name as a second document and raises a false
/// duplicate-payment warning. The guard only touches claims still owned by
/// `old_label`; `uuids` optionally narrows the update to specific rows.
pub fn relabel_pool_claims(
    conn: &Connection,
    old_label: &str,
    new_label: &str,
    uuids: Option<&[String]>,
) -> Result<Vec<String>, String> {
    let old = old_label.trim();
    let new = new_label.trim();
    if old.is_empty() || new.is_empty() || old == new {
        return Ok(Vec::new());
    }
    let filter: Option<std::collections::HashSet<String>> = uuids
        .map(|list| {
            list.iter()
                .map(|u| u.trim().to_string())
                .filter(|u| !u.is_empty())
                .collect::<std::collections::HashSet<String>>()
        })
        .filter(|set| !set.is_empty());
    let candidates: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT uuid FROM eta_invoices WHERE status = 'used' AND TRIM(COALESCE(used_by_label, '')) = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![old], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        out
    };
    let matched: Vec<String> = candidates
        .into_iter()
        .filter(|u| filter.as_ref().map_or(true, |set| set.contains(u)))
        .collect();
    if matched.is_empty() {
        return Ok(Vec::new());
    }
    let now = queue_timestamp();
    conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let result = (|| -> Result<(), String> {
        for uuid in &matched {
            conn.execute(
                "UPDATE eta_invoices SET used_by_label = ?1 WHERE uuid = ?2 AND status = 'used' AND TRIM(COALESCE(used_by_label, '')) = ?3",
                params![new, uuid, old],
            )
            .map_err(|e| e.to_string())?;
            // Keep the original cloud-side label across repeated renames so a
            // later sync can follow A -> B -> C without losing the starting
            // label it has to match in Supabase.
            conn.execute(
                "INSERT INTO pool_pending_relabels (uuid, old_label, new_label, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(uuid) DO UPDATE SET
                    old_label = CASE WHEN pool_pending_relabels.new_label = excluded.old_label
                                     THEN pool_pending_relabels.old_label ELSE excluded.old_label END,
                    new_label = excluded.new_label,
                    updated_at = excluded.updated_at",
                params![uuid, old, new, now],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE pool_pending_claims
                 SET used_by_label = ?1, version = version + 1, updated_at = ?2
                 WHERE uuid = ?3 AND used_by_label = ?4",
                params![new, now, uuid, old],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
            Ok(matched)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

pub fn pending_pool_relabels(conn: &Connection, limit: i64) -> Result<Vec<QueuedPoolRelabel>, String> {
    let limit = limit.max(1).min(2000);
    let mut stmt = conn
        .prepare(
            "SELECT uuid, old_label, new_label FROM pool_pending_relabels
             ORDER BY updated_at ASC, uuid ASC LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![limit], |r| {
            Ok(QueuedPoolRelabel {
                uuid: r.get(0)?,
                old_label: r.get(1)?,
                new_label: r.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

/// Clear a completed relabel only when the queued target still matches; a
/// newer rename that arrived while the request was in flight stays queued.
pub fn ack_pool_relabel(conn: &Connection, uuid: &str, new_label: &str) -> Result<usize, String> {
    conn.execute(
        "DELETE FROM pool_pending_relabels WHERE uuid = ?1 AND new_label = ?2",
        params![uuid.trim(), new_label.trim()],
    )
    .map_err(|e| e.to_string())
}

pub fn get_pool_sync_cursor(conn: &Connection) -> Result<Option<i64>, String> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM pool_sync_state WHERE key = 'delta_cursor'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(value.and_then(|v| v.trim().parse::<i64>().ok()))
}

pub fn set_pool_sync_cursor(conn: &Connection, cursor: Option<i64>) -> Result<(), String> {
    match cursor {
        Some(cursor) => {
            conn.execute(
                "INSERT INTO pool_sync_state (key, value) VALUES ('delta_cursor', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![cursor.to_string()],
            )
            .map_err(|e| e.to_string())?;
        }
        None => {
            conn.execute("DELETE FROM pool_sync_state WHERE key = 'delta_cursor'", [])
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn add_to_pool(conn: &Connection, invoice: &EtaInvoice, raw_xml: &str, file_name: &str) -> Result<PoolAddOutcome, String> {
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let lines_json = serde_json::to_string(&invoice.lines).unwrap_or_else(|_| "[]".to_string());
    let incoming_status = if invoice.doc_status.is_empty() { "Valid".to_string() } else { invoice.doc_status.clone() };
    let doc_kind = crate::eta_xml::normalize_doc_kind(&invoice.invoice_type_code);
    let references_json = serde_json::to_string(&invoice.references).unwrap_or_else(|_| "[]".to_string());

    // Identity is the ETA document UUID, and it is NEVER empty: when the file
    // carries no uuid we derive a deterministic one (GEN:…) so a re-import
    // updates the same row instead of piling up duplicates.
    let resolved = resolve_pool_uuid(&invoice.uuid, &invoice.invoice_id, &invoice.seller_tax_id, file_name, raw_xml);

    // Reconcile so a real ETA uuid always wins over a synthetic one and a
    // synthetic uuid never adds a second row for a document that already has
    // its real uuid. Genuine resubmissions (different real uuids) still get
    // their own row.
    if let Some((id, final_uuid)) = reconcile_pool_row(conn, &invoice.invoice_id, &invoice.seller_tax_id, &resolved)? {
        conn.execute(
            "UPDATE eta_invoices SET invoice_id=?2, uuid=?3, seller_tax_id=?4, seller_name=?5, buyer_tax_id=?6, buyer_name=?7,
             issue_date=?8, currency=?9, net_amount=?10, total_vat=?11, total_wht=?12, grand_total=?13,
             lines_json=?14, raw_xml=?15, file_name=?16, doc_status=?17, exchange_rate=?18,
             doc_kind=?19, references_json=?20 WHERE id=?1",
            params![
                id, invoice.invoice_id, final_uuid, invoice.seller_tax_id, invoice.seller_name, invoice.buyer_tax_id,
                invoice.buyer_name, invoice.issue_date, invoice.currency, invoice.net_amount,
                invoice.total_vat, invoice.total_wht, invoice.grand_total, lines_json,
                raw_xml, file_name, incoming_status, invoice.exchange_rate, doc_kind, references_json
            ],
        ).map_err(|e| e.to_string())?;
        enqueue_pool_upload(conn, &final_uuid)?;
        return Ok(PoolAddOutcome::Updated(id));
    }

    conn.execute(
        "INSERT INTO eta_invoices (invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, created_at, exchange_rate, doc_kind, references_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 'available', ?17, ?18, ?19, ?20)",
        params![
            invoice.invoice_id, resolved, invoice.seller_tax_id, invoice.seller_name,
            invoice.buyer_tax_id, invoice.buyer_name, invoice.issue_date, invoice.currency,
            invoice.net_amount, invoice.total_vat, invoice.total_wht, invoice.grand_total,
            lines_json, raw_xml, file_name, incoming_status, now, invoice.exchange_rate,
            doc_kind, references_json
        ],
    ).map_err(|e| e.to_string())?;
    enqueue_pool_upload(conn, &resolved)?;
    Ok(PoolAddOutcome::Inserted(conn.last_insert_rowid()))
}

pub fn list_pool(conn: &Connection) -> Result<Vec<PoolInvoice>, String> {
    let mut result = Vec::new();
    let mut stmt = conn
        .prepare("SELECT id, invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, used_by_snapshot_id, used_by_label, delete_requested_at, delete_requested_by, created_at, exchange_rate, doc_kind, references_json, credit_target_uuid FROM eta_invoices ORDER BY created_at DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(PoolInvoice {
                id: row.get(0)?,
                invoice_id: row.get(1)?,
                uuid: row.get(2)?,
                seller_tax_id: row.get(3)?,
                seller_name: row.get(4)?,
                buyer_tax_id: row.get(5)?,
                buyer_name: row.get(6)?,
                issue_date: row.get(7)?,
                currency: row.get(8)?,
                net_amount: row.get(9)?,
                total_vat: row.get(10)?,
                total_wht: row.get(11)?,
                grand_total: row.get(12)?,
                lines_json: row.get(13)?,
                raw_xml: row.get(14)?,
                file_name: row.get(15)?,
                doc_status: {
                    let s: String = row.get(16)?;
                    if s.is_empty() { "Valid".to_string() } else { s }
                },
                status: row.get(17)?,
                used_by_snapshot_id: row.get(18)?,
                used_by_label: row.get(19)?,
                delete_requested_at: row.get(20)?,
                delete_requested_by: row.get(21)?,
                created_at: row.get(22)?,
                exchange_rate: row.get(23).unwrap_or(0.0),
                doc_kind: row.get(24).unwrap_or_default(),
                references_json: row.get(25).unwrap_or_else(|_| "[]".to_string()),
                credit_target_uuid: row.get(26).ok(),
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        result.push(row.map_err(|e| e.to_string())?);
    }
    Ok(result)
}

/// Fetch full pool rows only for the given local row ids. Validation needs
/// `raw_xml`/`lines_json` for the attached invoices only; loading every pool
/// row (including raw XML) made the validation window very slow on large pools.
pub fn list_pool_by_ids(conn: &Connection, ids: &[i64]) -> Result<Vec<PoolInvoice>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut result = Vec::new();
    for chunk in ids.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, used_by_snapshot_id, used_by_label, delete_requested_at, delete_requested_by, created_at, exchange_rate, doc_kind, references_json, credit_target_uuid FROM eta_invoices WHERE id IN ({})",
            placeholders
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                Ok(PoolInvoice {
                    id: row.get(0)?,
                    invoice_id: row.get(1)?,
                    uuid: row.get(2)?,
                    seller_tax_id: row.get(3)?,
                    seller_name: row.get(4)?,
                    buyer_tax_id: row.get(5)?,
                    buyer_name: row.get(6)?,
                    issue_date: row.get(7)?,
                    currency: row.get(8)?,
                    net_amount: row.get(9)?,
                    total_vat: row.get(10)?,
                    total_wht: row.get(11)?,
                    grand_total: row.get(12)?,
                    lines_json: row.get(13)?,
                    raw_xml: row.get(14)?,
                    file_name: row.get(15)?,
                    doc_status: {
                        let s: String = row.get(16)?;
                        if s.is_empty() { "Valid".to_string() } else { s }
                    },
                    status: row.get(17)?,
                    used_by_snapshot_id: row.get(18)?,
                    used_by_label: row.get(19)?,
                    delete_requested_at: row.get(20)?,
                    delete_requested_by: row.get(21)?,
                    created_at: row.get(22)?,
                    exchange_rate: row.get(23).unwrap_or(0.0),
                    doc_kind: row.get(24).unwrap_or_default(),
                    references_json: row.get(25).unwrap_or_else(|_| "[]".to_string()),
                    credit_target_uuid: row.get(26).ok(),
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            result.push(row.map_err(|e| e.to_string())?);
        }
    }
    Ok(result)
}

/// Fetch full pool rows only for the given ETA uuids. Used so the sync can pull
/// the (large) `raw_xml`/`lines_json` payload for just the rows it is about to
/// push, instead of shipping the whole pool into the UI.
pub fn list_pool_by_uuids(conn: &Connection, uuids: &[String]) -> Result<Vec<PoolInvoice>, String> {
    if uuids.is_empty() {
        return Ok(Vec::new());
    }
    let mut result = Vec::new();
    for chunk in uuids.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, used_by_snapshot_id, used_by_label, delete_requested_at, delete_requested_by, created_at, exchange_rate, doc_kind, references_json, credit_target_uuid FROM eta_invoices WHERE uuid IN ({})",
            placeholders
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                Ok(PoolInvoice {
                    id: row.get(0)?,
                    invoice_id: row.get(1)?,
                    uuid: row.get(2)?,
                    seller_tax_id: row.get(3)?,
                    seller_name: row.get(4)?,
                    buyer_tax_id: row.get(5)?,
                    buyer_name: row.get(6)?,
                    issue_date: row.get(7)?,
                    currency: row.get(8)?,
                    net_amount: row.get(9)?,
                    total_vat: row.get(10)?,
                    total_wht: row.get(11)?,
                    grand_total: row.get(12)?,
                    lines_json: row.get(13)?,
                    raw_xml: row.get(14)?,
                    file_name: row.get(15)?,
                    doc_status: {
                        let s: String = row.get(16)?;
                        if s.is_empty() { "Valid".to_string() } else { s }
                    },
                    status: row.get(17)?,
                    used_by_snapshot_id: row.get(18)?,
                    used_by_label: row.get(19)?,
                    delete_requested_at: row.get(20)?,
                    delete_requested_by: row.get(21)?,
                    created_at: row.get(22)?,
                    exchange_rate: row.get(23).unwrap_or(0.0),
                    doc_kind: row.get(24).unwrap_or_default(),
                    references_json: row.get(25).unwrap_or_else(|_| "[]".to_string()),
                    credit_target_uuid: row.get(26).ok(),
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            result.push(row.map_err(|e| e.to_string())?);
        }
    }
    Ok(result)
}

#[derive(serde::Serialize)]
pub struct PoolRatedLine {
    pub description: String,
    pub vat_rate: f64,
}

/// Compact pool row for the Suppliers tab: only what it needs to show a
/// supplier's invoices and derive per-item VAT rates — no `raw_xml`/`lines_json`
/// payload beyond the description + VAT rate of each rated line.
#[derive(serde::Serialize)]
pub struct PoolSupplierRow {
    pub invoice_id: String,
    pub seller_tax_id: String,
    pub seller_name: String,
    pub uuid: String,
    pub doc_status: String,
    pub net_amount: f64,
    pub total_vat: f64,
    pub rated_lines: Vec<PoolRatedLine>,
}

pub fn list_pool_supplier_rows(conn: &Connection) -> Result<Vec<PoolSupplierRow>, String> {
    let mut stmt = conn
        .prepare("SELECT invoice_id, seller_tax_id, seller_name, uuid, doc_status, net_amount, total_vat, lines_json, doc_kind FROM eta_invoices WHERE UPPER(COALESCE(doc_kind, '')) <> 'C'")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            let lines_json: String = r.get(7)?;
            let rated_lines: Vec<PoolRatedLine> = serde_json::from_str::<Vec<serde_json::Value>>(&lines_json)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|l| {
                    let vr = l.get("vat_rate").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let va = l.get("vat_amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let lt = l.get("line_total").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    // Prefer the declared rate. When a line carries a tax amount
                    // but no rate (some stamp/fee taxes omit it) derive the
                    // effective rate from that line's *own* figures. Never use
                    // the invoice total — it sums every added tax, so a rate
                    // derived from it is meaningless (e.g. 6.5M% on a 0.01
                    // "fees" line).
                    let mut rate = vr;
                    if rate <= 0.0 && va > 0.0 && lt > 0.0 {
                        let r = (va / lt * 100.0 * 100.0).round() / 100.0;
                        if r > 0.0 && r <= 100.0 {
                            rate = r;
                        }
                    }
                    if rate <= 0.0 {
                        return None;
                    }
                    Some(PoolRatedLine {
                        description: l.get("description").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        vat_rate: rate,
                    })
                })
                .collect();
            Ok(PoolSupplierRow {
                invoice_id: r.get(0)?,
                seller_tax_id: r.get(1)?,
                seller_name: r.get(2)?,
                uuid: r.get(3)?,
                doc_status: {
                    let s: String = r.get(4)?;
                    if s.is_empty() { "Valid".to_string() } else { s }
                },
                net_amount: r.get(5)?,
                total_vat: r.get(6)?,
                rated_lines,
            })
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PoolVatBucket {
    pub vat_rate: f64,
    pub net_amount: f64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PoolVatBreakdown {
    pub uuid: String,
    pub buckets: Vec<PoolVatBucket>,
}

/// Group an invoice's `lines_json` net amounts by VAT rate. Attaching a mixed
/// VAT invoice (e.g. 14% + 10% lines) must create one import service row per
/// VAT bucket rather than averaging all VAT into one made-up rate.
pub fn get_pool_vat_breakdown(
    conn: &Connection,
    uuids: &[String],
) -> Result<Vec<PoolVatBreakdown>, String> {
    use std::collections::{HashMap, HashSet};
    let mut keys: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for raw in uuids {
        let key = raw.trim().to_uppercase();
        if key.is_empty() {
            continue;
        }
        if seen.insert(key.clone()) {
            keys.push(key);
        }
    }
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let mut found: HashMap<String, Vec<PoolVatBucket>> = HashMap::new();
    for chunk in keys.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT UPPER(uuid), lines_json FROM eta_invoices WHERE UPPER(uuid) IN ({})",
            placeholders
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (uuid_key, lines_json) = row.map_err(|e| e.to_string())?;
            let lines = serde_json::from_str::<Vec<Value>>(&lines_json).unwrap_or_default();
            let mut raw_buckets: Vec<(i64, f64)> = Vec::new();
            for line in lines {
                let num = |key: &str| -> Option<f64> {
                    line.get(key).and_then(|v| {
                        v.as_f64().or_else(|| {
                            v.as_str().and_then(|s| {
                                s.trim().trim_end_matches('%').parse::<f64>().ok()
                            })
                        })
                    })
                };
                let line_total = num("line_total").unwrap_or_else(|| {
                    num("quantity").unwrap_or(1.0) * num("unit_price").unwrap_or(0.0)
                });
                if !line_total.is_finite() || line_total <= 0.0 {
                    continue;
                }
                let mut rate = num("vat_rate").unwrap_or(0.0);
                let vat_amount = num("vat_amount").unwrap_or(0.0);
                if rate <= 0.0 && vat_amount > 0.0 {
                    let derived = (vat_amount / line_total * 100.0 * 100.0).round() / 100.0;
                    if derived > 0.0 && derived <= 100.0 {
                        rate = derived;
                    }
                }
                if !rate.is_finite() || rate < 0.0 || rate > 100.0 {
                    continue;
                }
                let basis_points = (rate * 100.0).round() as i64;
                if let Some(bucket) = raw_buckets.iter_mut().find(|(bp, _)| *bp == basis_points) {
                    bucket.1 += line_total;
                } else {
                    raw_buckets.push((basis_points, line_total));
                }
            }
            let buckets = raw_buckets
                .into_iter()
                .map(|(bp, net)| PoolVatBucket {
                    vat_rate: (bp as f64) / 100.0,
                    net_amount: (net * 100.0).round() / 100.0,
                })
                .collect::<Vec<_>>();
            found.insert(uuid_key, buckets);
        }
    }
    Ok(keys
        .into_iter()
        .filter_map(|key| {
            found.remove(&key).map(|buckets| PoolVatBreakdown {
                uuid: key,
                buckets,
            })
        })
        .collect())
}

/// Re-parse pool rows whose line items were never captured. Older builds did not
/// understand the ETA portal's escaped-XML export, so those rows stored an empty
/// `lines_json` (and no VAT). Re-running the parser on the kept `raw_xml` fills
/// them in. Cheap and idempotent: only rows that still have no lines and whose
/// raw XML actually contains invoice lines are touched.
pub fn repair_pool_lines(conn: &Connection) -> Result<usize, String> {
    let raws: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, raw_xml FROM eta_invoices
                 WHERE raw_xml LIKE '%invoiceLine%'
                   AND (
                     lines_json IS NULL OR lines_json = '' OR lines_json = '[]'
                     OR (currency NOT IN ('EGP', 'egp', '')
                         AND (exchange_rate IS NULL OR exchange_rate = 0))
                   )",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        rows.filter_map(|r| r.ok()).collect()
    };
    let mut fixed = 0usize;
    for (id, raw) in raws {
        let Ok(inv) = crate::eta_xml::parse_eta_xml(&raw) else { continue };
        if inv.lines.is_empty() {
            continue;
        }
        let lines_json = serde_json::to_string(&inv.lines).unwrap_or_else(|_| "[]".into());
        // A foreign-currency export parses into the *sold* currency, so adopt its
        // converted amounts (an earlier build that could not derive the rate left
        // the EGP totals under a foreign-currency label); otherwise keep the
        // wrapper's EGP totals.
        let fx = inv.currency != "EGP" && !inv.currency.is_empty();
        conn.execute(
            "UPDATE eta_invoices SET lines_json=?2, total_vat=?3, total_wht=?4,
                 net_amount = CASE WHEN net_amount = 0 OR ?8 THEN ?5 ELSE net_amount END,
                 grand_total = CASE WHEN grand_total = 0 OR ?8 THEN ?6 ELSE grand_total END,
                 currency = CASE WHEN ?7 = '' OR ?7 IS NULL THEN currency ELSE ?7 END,
                 exchange_rate = ?9
             WHERE id=?1",
            params![id, lines_json, inv.total_vat, inv.total_wht, inv.net_amount, inv.grand_total, inv.currency, fx, inv.exchange_rate],
        )
        .map_err(|e| e.to_string())?;
        fixed += 1;
    }
    Ok(fixed)
}

/// Backfill the document kind (`I`/`C`/`D`) and credit-note references for rows
/// written before those columns existed. The raw XML is enough; no full parse of
/// the invoice lines is needed. Idempotent: only rows with an empty `doc_kind`
/// are touched, and a row that cannot be parsed defaults to an ordinary invoice
/// so it is not retried on every launch.
pub fn repair_pool_meta(conn: &Connection) -> Result<usize, String> {
    let raws: Vec<(i64, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, raw_xml FROM eta_invoices WHERE doc_kind IS NULL OR doc_kind = ''")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1).unwrap_or_default())))
            .map_err(|e| e.to_string())?;
        rows.filter_map(|r| r.ok()).collect()
    };
    let mut fixed = 0usize;
    for (id, raw) in raws {
        let (kind, refs) = if raw.trim().is_empty() {
            ("I".to_string(), Vec::new())
        } else {
            crate::eta_xml::parse_eta_meta(&raw)
        };
        let references_json = serde_json::to_string(&refs).unwrap_or_else(|_| "[]".into());
        conn.execute(
            "UPDATE eta_invoices SET doc_kind=?2, references_json=?3 WHERE id=?1",
            params![id, kind, references_json],
        )
        .map_err(|e| e.to_string())?;
        fixed += 1;
    }
    Ok(fixed)
}

/// Supplier-analysis pool row: full financials plus per-line JSON (used by the
/// Suppliers tab to derive per-item VAT rates from the real invoices), but no
/// raw_xml. The lightweight summary omits lines entirely.
#[derive(serde::Serialize)]
pub struct PoolInvoiceDetail {    pub id: i64,
    pub invoice_id: String,
    pub uuid: String,
    pub seller_tax_id: String,
    pub seller_name: String,
    pub buyer_tax_id: String,
    pub buyer_name: String,
    pub issue_date: String,
    pub currency: String,
    pub net_amount: f64,
    pub total_vat: f64,
    pub total_wht: f64,
    pub grand_total: f64,
    pub lines_json: String,
    pub file_name: String,
    pub doc_status: String,
    pub status: String,
    pub used_by_label: String,
    pub delete_requested_at: Option<String>,
    pub delete_requested_by: Option<String>,
    pub created_at: String,
}

pub fn list_pool_detail(conn: &Connection) -> Result<Vec<PoolInvoiceDetail>, String> {
    let mut result = Vec::new();
    let mut stmt = conn
        .prepare("SELECT id, invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, file_name, doc_status, status, used_by_label, delete_requested_at, delete_requested_by, created_at FROM eta_invoices ORDER BY created_at DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(PoolInvoiceDetail {
                id: row.get(0)?,
                invoice_id: row.get(1)?,
                uuid: row.get(2)?,
                seller_tax_id: row.get(3)?,
                seller_name: row.get(4)?,
                buyer_tax_id: row.get(5)?,
                buyer_name: row.get(6)?,
                issue_date: row.get(7)?,
                currency: row.get(8)?,
                net_amount: row.get(9)?,
                total_vat: row.get(10)?,
                total_wht: row.get(11)?,
                grand_total: row.get(12)?,
                lines_json: row.get(13)?,
                file_name: row.get(14)?,
                doc_status: {
                    let s: String = row.get(15)?;
                    if s.is_empty() { "Valid".to_string() } else { s }
                },
                status: row.get(16)?,
                used_by_label: row.get(17)?,
                delete_requested_at: row.get(18)?,
                delete_requested_by: row.get(19)?,
                created_at: row.get(20)?,
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        result.push(row.map_err(|e| e.to_string())?);
    }
    Ok(result)
}

/// Lightweight pool row for the list UI — excludes raw_xml and lines_json
/// which are large and not needed for display.
#[derive(Debug, Clone, serde::Serialize)]
pub struct PoolInvoiceSummary {
    pub id: i64,
    pub invoice_id: String,
    pub uuid: String,
    pub seller_tax_id: String,
    pub seller_name: String,
    pub buyer_tax_id: String,
    pub buyer_name: String,
    pub issue_date: String,
    pub currency: String,
    pub net_amount: f64,
    pub total_vat: f64,
    pub total_wht: f64,
    pub grand_total: f64,
    pub exchange_rate: f64,
    /// I = invoice, C = credit note, D = debit note.
    pub doc_kind: String,
    /// JSON array of ETA UUIDs a credit note references (empty otherwise).
    pub references_json: String,
    /// Manual target chosen by the user for a credit note without references.
    pub credit_target_uuid: String,
    /// True when a valid credit note references this invoice and fully offsets
    /// it. Such an invoice can no longer be claimed or attached.
    pub cancelled: bool,
    /// Invoice id of the credit note that cancelled this invoice, if any.
    pub cancelled_by: String,
    /// How the credit note was linked: "reference" (ETA `references`) or
    /// "amount" (unambiguous same seller + currency + total).
    pub cancelled_via: String,
    pub file_name: String,
    pub doc_status: String,
    pub status: String,
    pub used_by_label: String,
    pub delete_requested_at: Option<String>,
    pub delete_requested_by: Option<String>,
    pub created_at: String,
}

/// A credit note that fully offsets the invoice(s) it references.
#[derive(Debug, Clone)]
pub struct CreditCancellation {
    pub credit_note_id: String,
    /// "reference" or "amount".
    pub via: String,
}

#[derive(Clone)]
struct PoolMeta {
    uuid: String,
    invoice_id: String,
    seller_tax_id: String,
    grand_total: f64,
    currency: String,
    doc_kind: String,
    references_json: String,
    credit_target_uuid: String,
    doc_status: String,
    delete_requested_at: Option<String>,
    issue_date: String,
}

fn date_only(s: &str) -> &str {
    let t = s.trim();
    if t.len() >= 10 && t.as_bytes()[4] == b'-' && t.as_bytes()[7] == b'-' {
        t.get(..10).unwrap_or("")
    } else {
        ""
    }
}

fn currency_key(s: &str) -> String {
    let t = s.trim();
    if t.is_empty() { "EGP".to_string() } else { t.to_uppercase() }
}

fn same_currency(a: &str, b: &str) -> bool {
    currency_key(a) == currency_key(b)
}

/// Only ordinary invoices (or legacy rows whose kind is unknown) can be
/// cancelled by a credit note; another credit/debit note is never a target.
fn is_invoice_kind(kind: &str) -> bool {
    let t = kind.trim();
    t.is_empty() || t.eq_ignore_ascii_case("I")
}

/// Map invoice UUID -> credit note for invoices fully cancelled by a credit
/// note. ETA `references` are authoritative. A credit note that carries no
/// reference at all falls back to an unambiguous amount match, because suppliers
/// frequently bill the same amount more than once; a credit note whose reference
/// is present but not in the pool never falls back (its reference already tells
/// us it belongs to another invoice).
pub fn credit_cancellations(conn: &Connection) -> Result<std::collections::HashMap<String, CreditCancellation>, String> {
    let mut stmt = conn
        .prepare("SELECT uuid, invoice_id, seller_tax_id, grand_total, currency, doc_kind, references_json, credit_target_uuid, doc_status, delete_requested_at, issue_date FROM eta_invoices")
        .map_err(|e| e.to_string())?;
    let rows: Vec<PoolMeta> = stmt
        .query_map([], |r| {
            Ok(PoolMeta {
                uuid: r.get(0)?,
                invoice_id: r.get(1)?,
                seller_tax_id: r.get(2)?,
                grand_total: r.get(3)?,
                currency: r.get(4)?,
                doc_kind: r.get(5).unwrap_or_default(),
                references_json: r.get(6).unwrap_or_else(|_| "[]".to_string()),
                credit_target_uuid: r.get(7).unwrap_or_default(),
                doc_status: r.get(8).unwrap_or_default(),
                delete_requested_at: r.get(9)?,
                issue_date: r.get(10).unwrap_or_default(),
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();

    let by_uuid: std::collections::HashMap<String, usize> = rows
        .iter()
        .enumerate()
        .map(|(i, r)| (r.uuid.trim().to_uppercase(), i))
        .collect();

    let credit_ok = |cn: &PoolMeta| {
        cn.delete_requested_at.is_none()
            && (cn.doc_status.is_empty() || cn.doc_status.eq_ignore_ascii_case("Valid"))
    };
    let target_ok = |cn: &PoolMeta, inv: &PoolMeta| {
        cn.seller_tax_id.trim() != ""
            && cn.seller_tax_id.trim() == inv.seller_tax_id.trim()
            && same_currency(&cn.currency, &inv.currency)
    };

    let mut out = std::collections::HashMap::new();
    // Single-reference credit notes can also offset an invoice cumulatively
    // (two partial credits summing to the invoice total).
    let mut single_ref: std::collections::HashMap<String, Vec<usize>> = std::collections::HashMap::new();
    for (i, cn) in rows.iter().enumerate() {
        if !cn.doc_kind.eq_ignore_ascii_case("C") || !credit_ok(cn) {
            continue;
        }
        let refs: Vec<String> = serde_json::from_str(&cn.references_json).unwrap_or_default();
        let refs: Vec<String> = refs
            .into_iter()
            .map(|s| s.trim().to_uppercase())
            .filter(|s| !s.is_empty())
            .collect();
        if refs.len() == 1 {
            single_ref.entry(refs[0].clone()).or_default().push(i);
        } else if refs.len() > 1 {
            let targets: Vec<usize> = refs
                .iter()
                .filter_map(|u| by_uuid.get(u).copied())
                .filter(|&j| j != i && target_ok(cn, &rows[j]) && is_invoice_kind(&rows[j].doc_kind))
                .collect();
            if targets.is_empty() {
                continue;
            }
            let sum: f64 = targets.iter().map(|&j| rows[j].grand_total).sum();
            if cn.grand_total + 0.02 >= sum {
                for j in targets {
                    out.entry(rows[j].uuid.trim().to_uppercase())
                        .or_insert(CreditCancellation { credit_note_id: cn.invoice_id.clone(), via: "reference".to_string() });
                }
            }
        }
    }
    for (uuid, cns) in single_ref {
        let Some(&inv_i) = by_uuid.get(&uuid) else { continue };
        let inv = &rows[inv_i];
        if !is_invoice_kind(&inv.doc_kind) {
            continue;
        }
        let valid: Vec<&PoolMeta> = cns.iter().map(|&i| &rows[i]).filter(|cn| target_ok(cn, inv)).collect();
        if valid.is_empty() {
            continue;
        }
        let credited: f64 = valid.iter().map(|cn| cn.grand_total).sum();
        if credited + 0.02 >= inv.grand_total {
            out.entry(inv.uuid.trim().to_uppercase())
                .or_insert(CreditCancellation { credit_note_id: valid[0].invoice_id.clone(), via: "reference".to_string() });
        }
    }

    // Explicit user choice for credit notes that carry no ETA `references`.
    // This runs after the authoritative reference passes (so a referenced
    // invoice can never be stolen by a manual pick) and before the automatic
    // amount fallback (so the user's pick wins over an ambiguous guess).
    // A manual credit may be partial (smaller than the invoice): it is applied
    // as a deduction on attach and only cancels the invoice once the group of
    // manual credit notes assigned to it reaches the invoice total.
    let mut manual_handled: std::collections::HashSet<usize> = std::collections::HashSet::new();
    let mut manual_groups: std::collections::HashMap<String, Vec<usize>> = std::collections::HashMap::new();
    for (i, cn) in rows.iter().enumerate() {
        if !cn.doc_kind.eq_ignore_ascii_case("C") || !credit_ok(cn) { continue; }
        let refs: Vec<String> = serde_json::from_str(&cn.references_json).unwrap_or_default();
        if refs.iter().any(|r| !r.trim().is_empty()) { continue; }
        let target_key = cn.credit_target_uuid.trim().to_uppercase();
        if target_key.is_empty() { continue; }
        let Some(&j) = by_uuid.get(&target_key) else { continue };
        let inv = &rows[j];
        if j == i || !is_invoice_kind(&inv.doc_kind) || !target_ok(cn, inv) { continue; }
        if !inv.doc_status.is_empty() && !inv.doc_status.eq_ignore_ascii_case("Valid") { continue; }
        let cn_date = date_only(&cn.issue_date);
        let inv_date = date_only(&inv.issue_date);
        if cn_date.len() >= 10 && inv_date.len() >= 10 && inv_date > cn_date { continue; }
        manual_handled.insert(i);
        manual_groups.entry(inv.uuid.trim().to_uppercase()).or_default().push(i);
    }
    for (key, cns) in manual_groups {
        let Some(&inv_i) = by_uuid.get(&key) else { continue };
        let inv = &rows[inv_i];
        let credited: f64 = cns.iter().map(|&i| rows[i].grand_total).sum();
        if credited + 0.02 >= inv.grand_total && !out.contains_key(&key) {
            out.insert(key, CreditCancellation { credit_note_id: rows[cns[0]].invoice_id.clone(), via: "manual".to_string() });
        }
    }

    // Fallback for credit notes that carry no ETA `references` at all. Only an
    // unambiguous amount link is accepted: same seller, currency and total, an
    // invoice issued no later than the credit note (same-day allowed), exactly
    // one candidate invoice, and exactly one such credit note. A credit note
    // that *does* carry a reference is never amount-matched, because that
    // reference tells us it belongs to a different invoice even if that invoice
    // is no longer in the pool.
    let cn_key = |cn: &PoolMeta| {
        (
            cn.seller_tax_id.trim().to_uppercase(),
            currency_key(&cn.currency),
            (cn.grand_total * 100.0).round() as i64,
        )
    };
    let mut no_ref_counts: std::collections::HashMap<(String, String, i64), usize> =
        std::collections::HashMap::new();
    for cn in rows.iter() {
        if !cn.doc_kind.eq_ignore_ascii_case("C") || !credit_ok(cn) {
            continue;
        }
        let refs: Vec<String> = serde_json::from_str(&cn.references_json).unwrap_or_default();
        if refs.iter().any(|r| !r.trim().is_empty()) {
            continue;
        }
        *no_ref_counts.entry(cn_key(cn)).or_default() += 1;
    }
    for (i, cn) in rows.iter().enumerate() {
        if !cn.doc_kind.eq_ignore_ascii_case("C") || !credit_ok(cn) {
            continue;
        }
        if manual_handled.contains(&i) { continue; }
        let refs: Vec<String> = serde_json::from_str(&cn.references_json).unwrap_or_default();
        if refs.iter().any(|r| !r.trim().is_empty()) {
            continue;
        }
        if no_ref_counts.get(&cn_key(cn)).copied().unwrap_or(0) != 1 {
            continue;
        }
        let cn_date = date_only(&cn.issue_date);
        let candidates: Vec<usize> = rows
            .iter()
            .enumerate()
            .filter(|(j, inv)| {
                if *j == i || !is_invoice_kind(&inv.doc_kind) || !target_ok(cn, inv) {
                    return false;
                }
                if !inv.doc_status.is_empty() && !inv.doc_status.eq_ignore_ascii_case("Valid") {
                    return false;
                }
                if (inv.grand_total - cn.grand_total).abs() > 0.02 {
                    return false;
                }
                let inv_date = date_only(&inv.issue_date);
                if !cn_date.is_empty() && !inv_date.is_empty() && inv_date > cn_date {
                    return false;
                }
                true
            })
            .map(|(j, _)| j)
            .collect();
        if candidates.len() == 1 {
            let j = candidates[0];
            let key = rows[j].uuid.trim().to_uppercase();
            if !out.contains_key(&key) {
                out.insert(key, CreditCancellation { credit_note_id: cn.invoice_id.clone(), via: "amount".to_string() });
            }
        }
    }
    Ok(out)
}

/// Store (or clear, with an empty `target_uuid`) the user's choice of which
/// invoice a reference-less credit note offsets. The credit note may be
/// smaller than the invoice (a partial credit that reduces it); it may not be
/// larger, and must match the seller, currency and issue-date rules.
pub fn set_credit_note_target(conn: &Connection, credit_uuid: &str, target_uuid: &str) -> Result<(), String> {
    let credit_key = credit_uuid.trim().to_uppercase();
    if credit_key.is_empty() { return Err("Credit note uuid is required".to_string()); }
    let cn: (String, f64, String, String, String, String, Option<String>, String) = {
        let mut stmt = conn.prepare(
            "SELECT seller_tax_id, grand_total, currency, doc_kind, references_json, doc_status, delete_requested_at, issue_date FROM eta_invoices WHERE uuid=?1",
        ).map_err(|e| e.to_string())?;
        stmt.query_row(params![credit_key], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))
        }).optional().map_err(|e| e.to_string())?.ok_or_else(|| "Credit note not found in pool".to_string())?
    };
    let (cn_seller, cn_total, cn_currency, cn_kind, cn_refs, cn_status, cn_deleted, cn_date) = cn;
    if !cn_kind.eq_ignore_ascii_case("C") { return Err("Selected document is not a credit note".to_string()); }
    if cn_deleted.is_some() || (!cn_status.is_empty() && !cn_status.eq_ignore_ascii_case("Valid")) {
        return Err("This credit note is not valid".to_string());
    }
    let refs: Vec<String> = serde_json::from_str(&cn_refs).unwrap_or_default();
    if refs.iter().any(|r| !r.trim().is_empty()) {
        return Err("This credit note already references an invoice in its ETA XML; the reference cannot be overridden".to_string());
    }
    let target_key = target_uuid.trim().to_uppercase();
    if !target_key.is_empty() {
        let inv: (String, f64, String, String, String, Option<String>, String) = {
            let mut stmt = conn.prepare(
                "SELECT seller_tax_id, grand_total, currency, doc_kind, doc_status, delete_requested_at, issue_date FROM eta_invoices WHERE uuid=?1",
            ).map_err(|e| e.to_string())?;
            stmt.query_row(params![target_key], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
            }).optional().map_err(|e| e.to_string())?.ok_or_else(|| "Invoice not found in pool".to_string())?
        };
        let (inv_seller, inv_total, inv_currency, inv_kind, inv_status, inv_deleted, inv_date) = inv;
        if !is_invoice_kind(&inv_kind) { return Err("The chosen document is not an ordinary invoice".to_string()); }
        if cn_seller.trim().is_empty() || cn_seller.trim() != inv_seller.trim() {
            return Err("The chosen invoice belongs to a different seller".to_string());
        }
        if !same_currency(&cn_currency, &inv_currency) {
            return Err("The chosen invoice uses a different currency".to_string());
        }
        if cn_total > inv_total + 0.02 {
            return Err("The credit note is larger than the chosen invoice".to_string());
        }
        if inv_deleted.is_some() || (!inv_status.is_empty() && !inv_status.eq_ignore_ascii_case("Valid")) {
            return Err("The chosen invoice is not valid".to_string());
        }
        let cn_date = date_only(&cn_date);
        let inv_date = date_only(&inv_date);
        if cn_date.len() >= 10 && inv_date.len() >= 10 && inv_date > cn_date {
            return Err("The chosen invoice was issued after the credit note".to_string());
        }
    }
    conn.execute(
        "UPDATE eta_invoices SET credit_target_uuid=?2 WHERE uuid=?1",
        params![credit_key, target_key],
    ).map_err(|e| e.to_string())?;
    enqueue_pool_upload(conn, &credit_key)?;
    Ok(())
}

pub fn list_pool_summary(conn: &Connection) -> Result<Vec<PoolInvoiceSummary>, String> {
    let mut result = Vec::new();
    let mut stmt = conn
        .prepare("SELECT id, invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, file_name, doc_status, status, used_by_label, delete_requested_at, delete_requested_by, created_at, exchange_rate, doc_kind, references_json, credit_target_uuid FROM eta_invoices ORDER BY created_at DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(PoolInvoiceSummary {
                id: row.get(0)?,
                invoice_id: row.get(1)?,
                uuid: row.get(2)?,
                seller_tax_id: row.get(3)?,
                seller_name: row.get(4)?,
                buyer_tax_id: row.get(5)?,
                buyer_name: row.get(6)?,
                issue_date: row.get(7)?,
                currency: row.get(8)?,
                net_amount: row.get(9)?,
                total_vat: row.get(10)?,
                total_wht: row.get(11)?,
                grand_total: row.get(12)?,
                file_name: row.get(13)?,
                doc_status: {
                    let s: String = row.get(14)?;
                    if s.is_empty() { "Valid".to_string() } else { s }
                },
                status: row.get(15)?,
                used_by_label: row.get(16)?,
                delete_requested_at: row.get(17)?,
                delete_requested_by: row.get(18)?,
                created_at: row.get(19)?,
                exchange_rate: row.get(20).unwrap_or(0.0),
                doc_kind: row.get(21).unwrap_or_default(),
                references_json: row.get(22).unwrap_or_else(|_| "[]".to_string()),
                credit_target_uuid: row.get(23).unwrap_or_default(),
                cancelled: false,
                cancelled_by: String::new(),
                cancelled_via: String::new(),
            })
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        result.push(row.map_err(|e| e.to_string())?);
    }
    // Mark invoices fully offset by a credit note that references them.
    let cancellations = credit_cancellations(conn)?;
    for r in result.iter_mut() {
        if let Some(cn) = cancellations.get(&r.uuid.trim().to_uppercase()) {
            r.cancelled = true;
            r.cancelled_by = cn.credit_note_id.clone();
            r.cancelled_via = cn.via.clone();
        }
    }
    Ok(result)
}

pub fn mark_invoice_used(conn: &Connection, id: i64, snapshot_id: i64, snapshot_label: &str) -> Result<(), String> {
    let uuid: Option<String> = conn
        .query_row("SELECT uuid FROM eta_invoices WHERE id = ?1", params![id], |r| r.get(0))
        .ok();
    conn.execute(
        "UPDATE eta_invoices SET status = 'used', used_by_snapshot_id = ?1, used_by_label = ?2 WHERE id = ?3",
        params![snapshot_id, snapshot_label, id],
    ).map_err(|e| e.to_string())?;
    if let Some(uuid) = uuid {
        enqueue_pool_claim(conn, &uuid, snapshot_label)?;
    }
    Ok(())
}

pub fn mark_invoices_used(conn: &Connection, ids: &[i64], snapshot_id: i64, snapshot_label: &str) -> Result<(), String> {
    for id in ids {
        let uuid: Option<String> = conn
            .query_row("SELECT uuid FROM eta_invoices WHERE id = ?1", params![id], |r| r.get(0))
            .ok();
        conn.execute(
            "UPDATE eta_invoices SET status = 'used', used_by_snapshot_id = ?1, used_by_label = ?2 WHERE id = ?3",
            params![snapshot_id, snapshot_label, id],
        ).map_err(|e| e.to_string())?;
        if let Some(uuid) = uuid {
            enqueue_pool_claim(conn, &uuid, snapshot_label)?;
        }
    }
    Ok(())
}

pub fn mark_invoice_available(conn: &Connection, id: i64) -> Result<(), String> {
    let uuid: Option<String> = conn
        .query_row("SELECT uuid FROM eta_invoices WHERE id = ?1", params![id], |r| r.get(0))
        .ok();
    conn.execute(
        "UPDATE eta_invoices SET status = 'available', used_by_snapshot_id = NULL, used_by_label = '' WHERE id = ?1",
        params![id],
    ).map_err(|e| e.to_string())?;
    if let Some(uuid) = uuid {
        conn.execute("DELETE FROM pool_pending_claims WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM pool_pending_relabels WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Downgrades any claim that has no serial label back to available. A claim
/// without a serial is meaningless (the serial is what links the invoice to a
/// document), so such rows must not linger as "used".
pub fn clean_unlabelled_claims(conn: &Connection) -> Result<usize, String> {
    let changed = conn.execute(
        "UPDATE eta_invoices SET status = 'available', used_by_snapshot_id = NULL, used_by_label = ''
         WHERE status = 'used' AND (used_by_label IS NULL OR used_by_label = '')",
        [],
    ).map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM pool_pending_claims
         WHERE uuid IN (
             SELECT uuid FROM eta_invoices
             WHERE status <> 'used' OR TRIM(COALESCE(used_by_label, '')) = ''
         )",
        [],
    ).map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM pool_pending_relabels
         WHERE uuid IN (
             SELECT uuid FROM eta_invoices
             WHERE status <> 'used' OR TRIM(COALESCE(used_by_label, '')) = ''
         )",
        [],
    ).map_err(|e| e.to_string())?;
    Ok(changed)
}

pub fn delete_from_pool(conn: &Connection, id: i64) -> Result<(), String> {
    let uuid: Option<String> = conn
        .query_row("SELECT uuid FROM eta_invoices WHERE id = ?1", params![id], |r| r.get(0))
        .ok();
    conn.execute("DELETE FROM eta_invoices WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    if let Some(uuid) = uuid {
        conn.execute("DELETE FROM pool_upload_queue WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM pool_pending_claims WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM pool_pending_relabels WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Apply a cloud hard-delete event to the local copy. Everything queued for
/// that uuid is discarded in the same transaction so a deleted cloud invoice
/// cannot be silently re-uploaded or re-claimed by a later sync.
pub fn delete_pool_invoice_by_uuid(conn: &Connection, uuid: &str) -> Result<usize, String> {
    let uuid = uuid.trim();
    if uuid.is_empty() {
        return Ok(0);
    }
    conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let result = (|| -> Result<usize, String> {
        conn.execute("DELETE FROM eta_invoices WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
        let removed = conn.changes() as usize;
        conn.execute("DELETE FROM pool_upload_queue WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM pool_pending_claims WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM pool_pending_relabels WHERE uuid = ?1", params![uuid])
            .map_err(|e| e.to_string())?;
        Ok(removed)
    })();
    match result {
        Ok(n) => {
            conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
            Ok(n)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

pub fn request_pool_delete(conn: &Connection, id: i64, requested_by: &str) -> Result<(), String> {
    let now = chrono::Local::now().to_rfc3339();
    conn.execute(
        "UPDATE eta_invoices SET delete_requested_at = ?1, delete_requested_by = ?2 WHERE id = ?3 AND delete_requested_at IS NULL",
        params![now, requested_by, id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn reject_pool_delete(conn: &Connection, id: i64) -> Result<(), String> {
    conn.execute(
        "UPDATE eta_invoices SET delete_requested_at = NULL, delete_requested_by = '' WHERE id = ?1",
        params![id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

// Upsert an invoice pulled from the shared Supabase pool into local SQLite so
// that local validation/attach operations work even for invoices imported by
// other users. Keeps raw_xml so validate_from_pool can re-parse fresh.
// Identity is the ETA document uuid: a different-uuid resubmission inserts its
// own row (mirroring add_to_pool), while the same uuid refreshes that row.
pub fn sync_pool_from_remote(conn: &Connection, inv: &PoolInvoice) -> Result<(), String> {
    // Never store an empty uuid, and reconcile against local rows so a real ETA
    // uuid wins over a synthetic one and a synthetic remote row does not create
    // a second copy of a document we already hold under its real uuid.
    let resolved = resolve_pool_uuid(&inv.uuid, &inv.invoice_id, &inv.seller_tax_id, &inv.file_name, &inv.raw_xml);
    // Re-derive the amounts from the raw XML when present: the shared table has
    // no exchange-rate column, and an older importing device may have stored EGP
    // totals under a foreign-currency label. Parsing keeps every device
    // consistent with the current parser (only changed rows are pulled).
    let parsed = if inv.raw_xml.is_empty() { None } else { crate::eta_xml::parse_eta_xml(&inv.raw_xml).ok() };
    let (currency, net_amount, total_vat, total_wht, grand_total, exchange_rate, lines_json) = match &parsed {
        Some(p) if !p.lines.is_empty() => (
            p.currency.clone(),
            p.net_amount,
            p.total_vat,
            p.total_wht,
            p.grand_total,
            p.exchange_rate,
            serde_json::to_string(&p.lines).unwrap_or_else(|_| inv.lines_json.clone()),
        ),
        _ => (
            inv.currency.clone(),
            inv.net_amount,
            inv.total_vat,
            inv.total_wht,
            inv.grand_total,
            inv.exchange_rate,
            inv.lines_json.clone(),
        ),
    };
    // Document kind / credit-note references are not stored in the shared table;
    // derive them from the raw XML on every pull so each device reaches the same
    // view (and old imports are upgraded as soon as their row is refreshed).
    let (doc_kind, references_json) = if !inv.raw_xml.is_empty() {
        let (kind, refs) = crate::eta_xml::parse_eta_meta(&inv.raw_xml);
        (kind, serde_json::to_string(&refs).unwrap_or_else(|_| "[]".to_string()))
    } else if !inv.doc_kind.is_empty() {
        (inv.doc_kind.clone(), inv.references_json.clone())
    } else {
        (String::new(), String::new())
    };
    if let Some((id, final_uuid)) = reconcile_pool_row(conn, &inv.invoice_id, &inv.seller_tax_id, &resolved)? {
        conn.execute(
            "UPDATE eta_invoices SET invoice_id=?2, uuid=?3, seller_tax_id=?4, seller_name=?5, buyer_tax_id=?6, buyer_name=?7,
             issue_date=?8, currency=?9, net_amount=?10, total_vat=?11, total_wht=?12, grand_total=?13,
             lines_json = CASE WHEN ?14 = '' OR ?14 = '[]' THEN lines_json ELSE ?14 END,
             raw_xml = CASE WHEN ?15 = '' THEN raw_xml ELSE ?15 END, file_name=?16,
             doc_status = CASE WHEN ?17 IS NULL OR ?17 = '' THEN doc_status ELSE ?17 END,
             status=?18, used_by_label=?19, delete_requested_at=?20, delete_requested_by=?21,
             exchange_rate = CASE WHEN ?22 > 0 THEN ?22 ELSE exchange_rate END,
             doc_kind = CASE WHEN ?23 = '' THEN doc_kind ELSE ?23 END,
             references_json = CASE WHEN ?24 = '' THEN references_json ELSE ?24 END,
             credit_target_uuid = CASE WHEN ?25 IS NULL THEN credit_target_uuid ELSE ?25 END
             WHERE id=?1",
            params![
                id, inv.invoice_id, final_uuid, inv.seller_tax_id, inv.seller_name, inv.buyer_tax_id, inv.buyer_name,
                inv.issue_date, currency, net_amount, total_vat, total_wht, grand_total,
                lines_json, inv.raw_xml, inv.file_name, inv.doc_status, inv.status, inv.used_by_label,
                inv.delete_requested_at, inv.delete_requested_by, exchange_rate, doc_kind, references_json,
                inv.credit_target_uuid.clone()
            ],
        ).map_err(|e| e.to_string())?;
        return Ok(());
    }
    let insert_kind = if doc_kind.is_empty() { "I".to_string() } else { doc_kind };
    let insert_refs = if references_json.is_empty() { "[]".to_string() } else { references_json };
    conn.execute(
        "INSERT INTO eta_invoices (invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, used_by_label, delete_requested_at, delete_requested_by, created_at, exchange_rate, doc_kind, references_json, credit_target_uuid)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)",
        params![
            inv.invoice_id, resolved, inv.seller_tax_id, inv.seller_name,
            inv.buyer_tax_id, inv.buyer_name, inv.issue_date, currency,
            net_amount, total_vat, total_wht, grand_total,
            lines_json, inv.raw_xml, inv.file_name, inv.doc_status,
            inv.status, inv.used_by_label, inv.delete_requested_at, inv.delete_requested_by,
            inv.created_at, exchange_rate, insert_kind, insert_refs,
            inv.credit_target_uuid.clone().unwrap_or_default(),
        ],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// Apply a pulled batch of cloud pool rows inside one SQLite transaction. The
/// pool sync pulls many rows at once; committing per row made a large initial
/// pull feel frozen and amplified disk fsyncs.
pub fn sync_pool_from_remote_batch(conn: &Connection, invoices: &[PoolInvoice]) -> Result<usize, String> {
    if invoices.is_empty() { return Ok(0); }
    conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let result = (|| -> Result<usize, String> {
        for inv in invoices {
            sync_pool_from_remote(conn, inv)?;
        }
        Ok(invoices.len())
    })();
    match result {
        Ok(n) => {
            conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
            Ok(n)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct QueuedPoolUpload {
    pub version: i64,
    pub invoice: PoolInvoice,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct PoolUploadRef {
    pub uuid: String,
    pub version: i64,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct PoolUploadFailure {
    pub uuid: String,
    pub error: String,
}

/// Oldest queued uploads first, one row per invoice uuid. When the cloud has
/// compact columns the worker passes `include_raw_xml=false` so the XML never
/// needs to be read into memory or shipped over the network.
pub fn pending_pool_uploads(conn: &Connection, limit: i64, include_raw_xml: bool) -> Result<Vec<QueuedPoolUpload>, String> {
    let limit = limit.max(1).min(2000);
    let mut stmt = conn.prepare(
        "SELECT q.uuid, q.version FROM pool_upload_queue q
         JOIN eta_invoices e ON e.uuid = q.uuid
         ORDER BY q.updated_at ASC, q.uuid ASC LIMIT ?1"
    ).map_err(|e| e.to_string())?;
    let entries: Vec<(String, i64)> = stmt
        .query_map(params![limit], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    let mut out = Vec::with_capacity(entries.len());
    for (uuid, version) in entries {
        let raw_expr = if include_raw_xml { "raw_xml" } else { "''" };
        let sql = format!(
            "SELECT id, invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, {}, file_name, doc_status, status, used_by_snapshot_id, used_by_label, delete_requested_at, delete_requested_by, created_at, exchange_rate, doc_kind, references_json, credit_target_uuid FROM eta_invoices WHERE uuid = ?1",
            raw_expr
        );
        let inv = conn.query_row(&sql, params![uuid], |row| {
            Ok(PoolInvoice {
                id: row.get(0)?,
                invoice_id: row.get(1)?,
                uuid: row.get(2)?,
                seller_tax_id: row.get(3)?,
                seller_name: row.get(4)?,
                buyer_tax_id: row.get(5)?,
                buyer_name: row.get(6)?,
                issue_date: row.get(7)?,
                currency: row.get(8)?,
                net_amount: row.get(9)?,
                total_vat: row.get(10)?,
                total_wht: row.get(11)?,
                grand_total: row.get(12)?,
                lines_json: row.get(13)?,
                raw_xml: row.get(14)?,
                file_name: row.get(15)?,
                doc_status: row.get(16)?,
                status: row.get(17)?,
                used_by_snapshot_id: row.get(18)?,
                used_by_label: row.get(19)?,
                delete_requested_at: row.get(20)?,
                delete_requested_by: row.get(21)?,
                created_at: row.get(22)?,
                exchange_rate: row.get(23).unwrap_or(0.0),
                doc_kind: row.get(24).unwrap_or_default(),
                references_json: row.get(25).unwrap_or_else(|_| "[]".to_string()),
                credit_target_uuid: row.get(26).ok(),
            })
        }).map_err(|e| e.to_string())?;
        out.push(QueuedPoolUpload { version, invoice: inv });
    }
    Ok(out)
}

/// Acknowledge uploaded rows. The version guard means an edit made while the
/// upload was in flight stays queued for the next pass.
pub fn ack_pool_uploads(conn: &Connection, refs: &[PoolUploadRef]) -> Result<usize, String> {
    if refs.is_empty() { return Ok(0); }
    conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let result = (|| -> Result<usize, String> {
        let mut stmt = conn.prepare("DELETE FROM pool_upload_queue WHERE uuid = ?1 AND version = ?2").map_err(|e| e.to_string())?;
        let mut n = 0usize;
        for r in refs {
            n += stmt.execute(params![r.uuid, r.version]).map_err(|e| e.to_string())?;
        }
        Ok(n)
    })();
    match result {
        Ok(n) => { conn.execute_batch("COMMIT").map_err(|e| e.to_string())?; Ok(n) }
        Err(e) => { let _ = conn.execute_batch("ROLLBACK"); Err(e) }
    }
}

pub fn fail_pool_uploads(conn: &Connection, failures: &[PoolUploadFailure]) -> Result<(), String> {
    if failures.is_empty() { return Ok(()); }
    conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let result = (|| -> Result<(), String> {
        let mut stmt = conn.prepare(
            "UPDATE pool_upload_queue SET attempts = attempts + 1, last_error = ?3, updated_at = ?4 WHERE uuid = ?1 AND version = ?2"
        ).map_err(|e| e.to_string())?;
        let now = queue_timestamp();
        for f in failures {
            // fail_pool_uploads callers pass only uuid+error; bump for the
            // current queued version if one exists, without waking newer edits
            // out of order. Version is read from the queue itself.
            let version: Option<i64> = conn.query_row(
                "SELECT version FROM pool_upload_queue WHERE uuid = ?1", params![f.uuid], |r| r.get(0)
            ).optional().map_err(|e| e.to_string())?;
            if let Some(v) = version {
                stmt.execute(params![f.uuid, v, f.error, now]).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    })();
    match result {
        Ok(()) => { conn.execute_batch("COMMIT").map_err(|e| e.to_string())?; Ok(()) }
        Err(e) => { let _ = conn.execute_batch("ROLLBACK"); Err(e) }
    }
}

pub fn pending_pool_upload_count(conn: &Connection) -> Result<i64, String> {
    conn.query_row(
        "SELECT COUNT(*) FROM pool_upload_queue q JOIN eta_invoices e ON e.uuid = q.uuid",
        [],
        |r| r.get(0),
    ).map_err(|e| e.to_string())
}

pub fn count_pool_invoices(conn: &Connection) -> Result<i64, String> {
    conn.query_row("SELECT COUNT(*) FROM eta_invoices", [], |r| r.get(0))
        .map_err(|e| e.to_string())
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct PoolDeleteRequestRow {
    pub id: i64,
    pub uuid: String,
    pub delete_requested_at: String,
    pub delete_requested_by: String,
}

/// Pending local delete requests (including admin tombstones), without loading
/// the whole summary list just to retry their cloud write.
pub fn list_pool_delete_requests(conn: &Connection) -> Result<Vec<PoolDeleteRequestRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, uuid, delete_requested_at, COALESCE(delete_requested_by, '')
             FROM eta_invoices
             WHERE delete_requested_at IS NOT NULL AND delete_requested_at <> ''
             ORDER BY delete_requested_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(PoolDeleteRequestRow {
                id: r.get(0)?,
                uuid: r.get(1)?,
                delete_requested_at: r.get(2)?,
                delete_requested_by: r.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolPageQuery {
    #[serde(default)]
    pub search: String,
    #[serde(default = "default_all")]
    pub tab: String,
    #[serde(default = "default_all")]
    pub seller: String,
    #[serde(default = "default_all")]
    pub currency: String,
    #[serde(default)]
    pub date_from: String,
    #[serde(default)]
    pub date_to: String,
    #[serde(default = "default_all")]
    pub doc_filter: String,
    #[serde(default)]
    pub offset: i64,
    #[serde(default = "default_page_limit")]
    pub limit: i64,
}

fn default_all() -> String { "all".to_string() }
fn default_page_limit() -> i64 { 150 }

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct PoolPageStatusCounts {
    #[serde(rename = "Valid")]
    pub valid: i64,
    #[serde(rename = "Rejected")]
    pub rejected: i64,
    #[serde(rename = "Cancelled")]
    pub cancelled: i64,
    #[serde(rename = "Credit")]
    pub credit: i64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct PoolSummaryPage {
    pub rows: Vec<PoolInvoiceSummary>,
    pub total: i64,
    pub base_total: i64,
    pub offset: i64,
    pub limit: i64,
    pub has_more: bool,
    pub status_counts: PoolPageStatusCounts,
    pub unclaimed: i64,
    pub claimed: i64,
}

/// Server-side filtered/sorted page for the Invoice Pool modal. Filtering a
/// 20k-row pool in React on every keystroke was the main UI stall after an
/// import. The response only ships the visible page.
pub fn list_pool_summary_page(conn: &Connection, query: &PoolPageQuery) -> Result<PoolSummaryPage, String> {
    let all = list_pool_summary(conn)?;
    let q = query.search.trim().split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let tab = query.tab.trim().to_lowercase();
    let seller = query.seller.trim();
    let currency = query.currency.trim().to_uppercase();
    let doc_filter = query.doc_filter.trim().to_lowercase();
    let date_from = query.date_from.trim().to_string();
    let date_to = query.date_to.trim().to_string();

    let base: Vec<&PoolInvoiceSummary> = all.iter().filter(|p| {
        if !q.is_empty() {
            let hay = format!("{} {} {} {} {}", p.invoice_id, p.seller_tax_id, p.seller_name, p.file_name, p.used_by_label)
                .split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
            if !hay.contains(&q) { return false; }
        }
        if seller != "" && seller != "all" && p.seller_tax_id != seller { return false; }
        if currency != "" && currency != "ALL" && currency_key(&p.currency) != currency_key(&currency) { return false; }
        if !date_from.is_empty() && !p.issue_date.is_empty() && p.issue_date < date_from { return false; }
        if !date_to.is_empty() && !p.issue_date.is_empty() && p.issue_date > date_to { return false; }
        true
    }).collect();

    let base_total = base.len() as i64;
    let mut status_counts = PoolPageStatusCounts::default();
    let mut unclaimed = 0i64;
    let mut claimed = 0i64;
    let mut tab_base: Vec<&PoolInvoiceSummary> = Vec::new();
    for p in &base {
        let credit = pool_doc_kind_is_credit(&p.doc_kind);
        if !credit && p.status == "available" { unclaimed += 1; }
        if !credit && p.status == "used" { claimed += 1; }
        let in_tab = if tab == "unclaimed" {
            !credit && p.status == "available"
        } else if tab == "claimed" {
            !credit && p.status == "used"
        } else { true };
        if !in_tab { continue; }
        if credit { status_counts.credit += 1; }
        else if p.cancelled || p.doc_status.eq_ignore_ascii_case("Cancelled") { status_counts.cancelled += 1; }
        else if p.doc_status.eq_ignore_ascii_case("Rejected") { status_counts.rejected += 1; }
        else { status_counts.valid += 1; }
        tab_base.push(p);
    }

    let filtered: Vec<&PoolInvoiceSummary> = tab_base.into_iter().filter(|p| {
        let credit = pool_doc_kind_is_credit(&p.doc_kind);
        let status = if p.doc_status.is_empty() { "valid".to_string() } else { p.doc_status.to_lowercase() };
        match doc_filter.as_str() {
            "" | "all" => true,
            "credit" => credit,
            "cancelled" => !credit && (p.cancelled || status == "cancelled"),
            "valid" => !credit && !p.cancelled && status == "valid",
            "rejected" => !credit && status == "rejected",
            _ => true,
        }
    }).collect();

    let total = filtered.len() as i64;
    let offset = query.offset.max(0);
    let limit = query.limit.clamp(1, 5000);
    let start = offset.min(total) as usize;
    let end = (offset.saturating_add(limit)).min(total) as usize;
    let rows = filtered[start..end].iter().map(|p| (*p).clone()).collect();
    Ok(PoolSummaryPage {
        rows,
        total,
        base_total,
        offset,
        limit,
        has_more: offset.saturating_add(limit) < total,
        status_counts,
        unclaimed,
        claimed,
    })
}

fn pool_doc_kind_is_credit(doc_kind: &str) -> bool {
    doc_kind.trim().eq_ignore_ascii_case("C")
}


#[cfg(test)]
mod pool_supersede_tests {
    use super::*;
    use crate::eta_xml::EtaInvoice;

    fn sample(id: &str, uuid: &str, doc_status: &str) -> EtaInvoice {
        sample_seller(id, uuid, doc_status, "100000000")
    }

    fn sample_seller(id: &str, uuid: &str, doc_status: &str, seller: &str) -> EtaInvoice {
        EtaInvoice {
            invoice_id: id.into(),
            uuid: uuid.into(),
            issue_date: "2026-08-01T00:00:00Z".into(),
            invoice_type_code: "I".into(),
            seller_tax_id: seller.into(),
            seller_name: "Test Seller".into(),
            buyer_tax_id: "200000000".into(),
            buyer_name: "Test Buyer".into(),
            currency: "EGP".into(),
            net_amount: 100.0,
            total_vat: 14.0,
            total_wht: 0.0,
            grand_total: 114.0,
            exchange_rate: 1.0,
            lines: vec![],
            references: vec![],
            doc_status: doc_status.into(),
        }
    }

    fn row(conn: &Connection, uuid: &str) -> (String, String, String, String) {
        conn.query_row(
            "SELECT invoice_id, doc_status, status, used_by_label FROM eta_invoices WHERE uuid = ?1",
            params![uuid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).unwrap()
    }

    #[test]
    fn list_pool_by_ids_fetches_only_requested_rows() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let first = match add_to_pool(&conn, &sample("INV-ID1", "42345678-1234-1234-1234-123456789012", "Valid"), "<xml>one</xml>", "one.xml").unwrap() {
            PoolAddOutcome::Inserted(id) | PoolAddOutcome::Updated(id) => id,
        };
        let second = match add_to_pool(&conn, &sample("INV-ID2", "52345678-1234-1234-1234-123456789012", "Valid"), "<xml>two</xml>", "two.xml").unwrap() {
            PoolAddOutcome::Inserted(id) | PoolAddOutcome::Updated(id) => id,
        };
        let only = list_pool_by_ids(&conn, &[second]).unwrap();
        assert_eq!(only.len(), 1);
        assert_eq!(only[0].id, second);
        assert_eq!(only[0].raw_xml, "<xml>two</xml>");
        let both = list_pool_by_ids(&conn, &[first, second]).unwrap();
        assert_eq!(both.len(), 2);
        assert!(list_pool_by_ids(&conn, &[]).unwrap().is_empty());
    }

    #[test]
    fn outbox_enqueues_versions_and_acknowledges_only_current() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let mut inv = sample("INV-Q1", "12345678-1234-1234-1234-123456789012", "Valid");
        inv.invoice_type_code = "I".into();
        let u = inv.uuid.clone();
        add_to_pool(&conn, &inv, "<xml>one</xml>", "a.xml").unwrap();
        assert_eq!(pending_pool_upload_count(&conn).unwrap(), 1);
        let pend = pending_pool_uploads(&conn, 10, false).unwrap();
        assert_eq!(pend.len(), 1);
        assert_eq!(pend[0].invoice.raw_xml, "", "compact mode must not read raw_xml");
        assert_eq!(pend[0].version, 1);
        // Re-import bumps the version and resets attempts.
        add_to_pool(&conn, &inv, "<xml>two</xml>", "a.xml").unwrap();
        let pend = pending_pool_uploads(&conn, 10, true).unwrap();
        assert_eq!(pend[0].version, 2);
        assert_eq!(pend[0].invoice.raw_xml, "<xml>two</xml>");
        fail_pool_uploads(&conn, &[PoolUploadFailure { uuid: u.clone(), error: "offline".into() }]).unwrap();
        let attempts: i64 = conn.query_row("SELECT attempts FROM pool_upload_queue WHERE uuid=?1", params![u], |r| r.get(0)).unwrap();
        assert_eq!(attempts, 1);
        // Stale ack for version 1 must not clear version 2.
        let acked = ack_pool_uploads(&conn, &[PoolUploadRef { uuid: u.clone(), version: 1 }]).unwrap();
        assert_eq!(acked, 0);
        assert_eq!(pending_pool_upload_count(&conn).unwrap(), 1);
        let acked = ack_pool_uploads(&conn, &[PoolUploadRef { uuid: u.clone(), version: 2 }]).unwrap();
        assert_eq!(acked, 1);
        assert_eq!(pending_pool_upload_count(&conn).unwrap(), 0);
    }

    #[test]
    fn outbox_is_removed_when_pool_row_is_deleted() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let inv = sample("INV-Q2", "22345678-1234-1234-1234-123456789012", "Valid");
        let id = match add_to_pool(&conn, &inv, "<xml/>", "b.xml").unwrap() {
            PoolAddOutcome::Inserted(id) | PoolAddOutcome::Updated(id) => id,
        };
        assert_eq!(pending_pool_upload_count(&conn).unwrap(), 1);
        delete_from_pool(&conn, id).unwrap();
        assert_eq!(pending_pool_upload_count(&conn).unwrap(), 0);
    }

    #[test]
    fn pending_claims_track_versions_and_clear_on_unclaim_or_delete() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let inv = sample("INV-C1", "32345678-1234-1234-1234-123456789012", "Valid");
        let uuid = inv.uuid.clone();
        let mut id = match add_to_pool(&conn, &inv, "<xml/>", "c1.xml").unwrap() {
            PoolAddOutcome::Inserted(id) | PoolAddOutcome::Updated(id) => id,
        };
        mark_invoice_used(&conn, id, 0, "DOC-1").unwrap();
        let claims = pending_pool_claims(&conn, 10).unwrap();
        assert_eq!(claims.len(), 1);
        assert_eq!(claims[0].uuid, uuid);
        assert_eq!(claims[0].used_by_label, "DOC-1");
        assert_eq!(claims[0].version, 1);

        // A newer claim bumps the version; stale ack leaves it pending.
        mark_invoice_used(&conn, id, 0, "DOC-2").unwrap();
        let claims = pending_pool_claims(&conn, 10).unwrap();
        assert_eq!(claims[0].version, 2);
        assert_eq!(claims[0].used_by_label, "DOC-2");
        let acked = ack_pool_claims(&conn, &[PoolClaimRef { uuid: uuid.clone(), version: 1 }]).unwrap();
        assert_eq!(acked, 0);
        assert_eq!(pending_pool_claims(&conn, 10).unwrap().len(), 1);

        // Label-guarded ack only removes the matching label.
        ack_pool_claim_label(&conn, &uuid, "DOC-1").unwrap();
        assert_eq!(pending_pool_claims(&conn, 10).unwrap().len(), 1);
        ack_pool_claim_label(&conn, &uuid, "DOC-2").unwrap();
        assert_eq!(pending_pool_claims(&conn, 10).unwrap().len(), 0);

        // Unclaim clears any queued claim for that row.
        mark_invoice_used(&conn, id, 0, "DOC-1").unwrap();
        mark_invoice_available(&conn, id).unwrap();
        assert_eq!(pending_pool_claims(&conn, 10).unwrap().len(), 0);

        // A hard-delete event removes the row and all queued work for its uuid.
        id = match add_to_pool(&conn, &inv, "<xml>2</xml>", "c1.xml").unwrap() {
            PoolAddOutcome::Inserted(id) | PoolAddOutcome::Updated(id) => id,
        };
        mark_invoice_used(&conn, id, 0, "DOC-1").unwrap();
        assert_eq!(pending_pool_upload_count(&conn).unwrap(), 1);
        let removed = delete_pool_invoice_by_uuid(&conn, &uuid).unwrap();
        assert_eq!(removed, 1);
        assert_eq!(pending_pool_upload_count(&conn).unwrap(), 0);
        assert_eq!(pending_pool_claims(&conn, 10).unwrap().len(), 0);
        assert!(list_pool_summary(&conn).unwrap().is_empty());
    }

    #[test]
    fn relabel_pool_claims_follows_document_renames_and_queues_cloud_sync() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let inv_a = sample("INV-R1", "52345678-1234-1234-1234-123456789012", "Valid");
        let inv_b = sample("INV-R2", "62345678-1234-1234-1234-123456789012", "Valid");
        let id_a = match add_to_pool(&conn, &inv_a, "<xml/>", "r1.xml").unwrap() {
            PoolAddOutcome::Inserted(id) | PoolAddOutcome::Updated(id) => id,
        };
        let id_b = match add_to_pool(&conn, &inv_b, "<xml/>", "r2.xml").unwrap() {
            PoolAddOutcome::Inserted(id) | PoolAddOutcome::Updated(id) => id,
        };
        mark_invoices_used(&conn, &[id_a, id_b], 0, "OLD-SERIAL").unwrap();
        let claim = pending_pool_claims(&conn, 10).unwrap();
        let old_version = claim.iter().find(|c| c.uuid == inv_a.uuid).unwrap().version;

        // Narrow relabel updates only the requested uuid.
        let changed = relabel_pool_claims(&conn, "OLD-SERIAL", "NEW-SERIAL", Some(&[inv_a.uuid.clone()])).unwrap();
        assert_eq!(changed, vec![inv_a.uuid.clone()]);
        let rows = list_pool_summary(&conn).unwrap();
        assert_eq!(rows.iter().find(|r| r.uuid == inv_a.uuid).unwrap().used_by_label, "NEW-SERIAL");
        assert_eq!(rows.iter().find(|r| r.uuid == inv_b.uuid).unwrap().used_by_label, "OLD-SERIAL");
        let queued = pending_pool_relabels(&conn, 10).unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].old_label, "OLD-SERIAL");
        assert_eq!(queued[0].new_label, "NEW-SERIAL");
        let updated_claim = pending_pool_claims(&conn, 10).unwrap()
            .into_iter().find(|c| c.uuid == inv_a.uuid).unwrap();
        assert_eq!(updated_claim.used_by_label, "NEW-SERIAL");
        assert_eq!(updated_claim.version, old_version + 1);

        // A second rename keeps the original cloud-side label so sync can follow the chain.
        let changed = relabel_pool_claims(&conn, "NEW-SERIAL", "FINAL-SERIAL", None).unwrap();
        assert_eq!(changed, vec![inv_a.uuid.clone()]);
        let queued = pending_pool_relabels(&conn, 10).unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].old_label, "OLD-SERIAL");
        assert_eq!(queued[0].new_label, "FINAL-SERIAL");

        // Stale ack for an older target must not clear the newer queue entry.
        assert_eq!(ack_pool_relabel(&conn, &inv_a.uuid, "NEW-SERIAL").unwrap(), 0);
        assert_eq!(ack_pool_relabel(&conn, &inv_a.uuid, "FINAL-SERIAL").unwrap(), 1);
        assert!(pending_pool_relabels(&conn, 10).unwrap().is_empty());

        // Unclaiming clears any queued relabel for that row.
        relabel_pool_claims(&conn, "FINAL-SERIAL", "OTHER-SERIAL", None).unwrap();
        mark_invoice_available(&conn, id_a).unwrap();
        assert!(pending_pool_relabels(&conn, 10).unwrap().is_empty());
        assert_eq!(pending_pool_claims(&conn, 10).unwrap().len(), 1, "row B claim remains queued");
    }

    #[test]
    fn delta_cursor_round_trips_and_clears() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        assert_eq!(get_pool_sync_cursor(&conn).unwrap(), None);
        set_pool_sync_cursor(&conn, Some(42)).unwrap();
        assert_eq!(get_pool_sync_cursor(&conn).unwrap(), Some(42));
        set_pool_sync_cursor(&conn, Some(99)).unwrap();
        assert_eq!(get_pool_sync_cursor(&conn).unwrap(), Some(99));
        set_pool_sync_cursor(&conn, None).unwrap();
        assert_eq!(get_pool_sync_cursor(&conn).unwrap(), None);

        let inv = sample("INV-D1", "42345678-1234-1234-1234-123456789012", "Valid");
        let id = match add_to_pool(&conn, &inv, "<xml/>", "d1.xml").unwrap() {
            PoolAddOutcome::Inserted(id) | PoolAddOutcome::Updated(id) => id,
        };
        assert!(list_pool_delete_requests(&conn).unwrap().is_empty());
        request_pool_delete(&conn, id, "user-1").unwrap();
        let requests = list_pool_delete_requests(&conn).unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].uuid, inv.uuid);
        assert_eq!(requests[0].delete_requested_by, "user-1");
        reject_pool_delete(&conn, id).unwrap();
        assert!(list_pool_delete_requests(&conn).unwrap().is_empty());
    }

    #[test]
    fn pool_summary_page_server_paginates_filters_and_counts() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        for i in 0..5 {
            let mut inv = sample(&format!("INV-P{}", i), &format!("3234567{}-1234-1234-1234-123456789012", i), "Valid");
            inv.seller_tax_id = if i < 3 { "111".into() } else { "222".into() };
            inv.seller_name = if i < 3 { "Alpha".into() } else { "Beta".into() };
            add_to_pool(&conn, &inv, "<xml/>", &format!("p{}.xml", i)).unwrap();
        }
        let conn2 = &conn;
        let first_id: i64 = conn2.query_row("SELECT id FROM eta_invoices WHERE invoice_id='INV-P0'", [], |r| r.get(0)).unwrap();
        mark_invoice_used(conn2, first_id, 1, "DOC-1").unwrap();
        let page = list_pool_summary_page(conn2, &PoolPageQuery {
            search: "".into(), tab: "all".into(), seller: "all".into(), currency: "all".into(),
            date_from: "".into(), date_to: "".into(), doc_filter: "all".into(), offset: 0, limit: 2,
        }).unwrap();
        assert_eq!(page.base_total, 5);
        assert_eq!(page.total, 5);
        assert_eq!(page.rows.len(), 2);
        assert!(page.has_more);
        assert_eq!(page.unclaimed, 4);
        assert_eq!(page.claimed, 1);
        assert_eq!(page.status_counts.valid, 5);
        let page2 = list_pool_summary_page(conn2, &PoolPageQuery {
            search: "alpha".into(), tab: "all".into(), seller: "111".into(), currency: "EGP".into(),
            date_from: "".into(), date_to: "".into(), doc_filter: "all".into(), offset: 0, limit: 10,
        }).unwrap();
        assert_eq!(page2.total, 3);
        assert_eq!(page2.base_total, 3);
        let claimed = list_pool_summary_page(conn2, &PoolPageQuery {
            search: "".into(), tab: "claimed".into(), seller: "all".into(), currency: "all".into(),
            date_from: "".into(), date_to: "".into(), doc_filter: "Valid".into(), offset: 0, limit: 10,
        }).unwrap();
        assert_eq!(claimed.total, 1);
        assert_eq!(claimed.rows[0].invoice_id, "INV-P0");
    }

    #[test]
    fn batch_remote_sync_applies_compact_rows_transactionally() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let base = PoolInvoice {
            id: 0,
            invoice_id: "INV-R1".into(),
            uuid: "42345678-1234-1234-1234-123456789012".into(),
            seller_tax_id: "333".into(),
            seller_name: "Remote".into(),
            buyer_tax_id: "444".into(),
            buyer_name: "Buyer".into(),
            issue_date: "2026-08-02".into(),
            currency: "USD".into(),
            net_amount: 10.0,
            total_vat: 1.4,
            total_wht: 0.0,
            grand_total: 11.4,
            exchange_rate: 50.0,
            doc_kind: "I".into(),
            references_json: "[]".into(),
            credit_target_uuid: None,
            lines_json: "[]".into(),
            raw_xml: "".into(),
            file_name: "r1.xml".into(),
            doc_status: "Valid".into(),
            status: "available".into(),
            used_by_snapshot_id: None,
            used_by_label: "".into(),
            delete_requested_at: None,
            delete_requested_by: "".into(),
            created_at: "2026-08-02 10:00:00".into(),
        };
        let mut second = base.clone();
        second.invoice_id = "INV-R2".into();
        second.uuid = "52345678-1234-1234-1234-123456789012".into();
        let n = sync_pool_from_remote_batch(&conn, &[base, second]).unwrap();
        assert_eq!(n, 2);
        let (rate, kind): (f64, String) = conn.query_row(
            "SELECT exchange_rate, doc_kind FROM eta_invoices WHERE invoice_id='INV-R1'",
            [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(rate, 50.0);
        assert_eq!(kind, "I");
        assert_eq!(list_pool_summary(&conn).unwrap().len(), 2);
    }

    #[test]
    fn paid_metadata_update_keeps_created_at() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO snapshots (label, notes, created_at, data) VALUES ('DOC-1', '', '2026-01-02 03:04:05', '{\"paid\":false}')",
            [],
        ).unwrap();
        let id: i64 = conn.query_row("SELECT id FROM snapshots WHERE label='DOC-1'", [], |r| r.get(0)).unwrap();
        update_snapshot_data(&conn, id, "{\"paid\":true,\"paid_by\":\"omar\"}").unwrap();
        let (created, data): (String, String) = conn.query_row(
            "SELECT created_at, data FROM snapshots WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(created, "2026-01-02 03:04:05", "status toggle must not reorder history");
        assert!(data.contains("\"paid\":true"));
    }

    #[test]
    fn full_edit_keeps_created_at() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO snapshots (label, notes, created_at, data) VALUES ('DOC-1', 'keep me', '2026-01-02 03:04:05', '{\"v\":1}')",
            [],
        ).unwrap();
        let id: i64 = conn.query_row("SELECT id FROM snapshots WHERE label='DOC-1'", [], |r| r.get(0)).unwrap();
        update_snapshot(&conn, id, "DOC-1-EDIT", "", "{\"v\":2}").unwrap();
        let (label, notes, created, data): (String, String, String, String) = conn.query_row(
            "SELECT label, notes, created_at, data FROM snapshots WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).unwrap();
        assert_eq!(label, "DOC-1-EDIT");
        assert_eq!(notes, "keep me", "an ordinary save without notes must not wipe existing notes");
        assert_eq!(created, "2026-01-02 03:04:05", "a full edit must not change the creation date");
        assert!(data.contains("\"v\":2"));
    }

    #[test]
    fn repair_real_pool_db() {
        // Env-gated: point VOUCHIFY_POOL_DB at a copy of history.db to verify the
        // one-time line/VAT backfill over real ETA portal exports.
        let Ok(path) = std::env::var("VOUCHIFY_POOL_DB") else { return };
        let conn = Connection::open(&path).unwrap();
        init_schema(&conn).unwrap();
        let total: i64 = conn.query_row("SELECT COUNT(*) FROM eta_invoices", [], |r| r.get(0)).unwrap();
        let with_lines: i64 = conn.query_row(
            "SELECT COUNT(*) FROM eta_invoices WHERE lines_json IS NOT NULL AND lines_json <> '[]' AND lines_json <> ''",
            [], |r| r.get(0)).unwrap();
        let vat: f64 = conn.query_row("SELECT COALESCE(SUM(total_vat),0) FROM eta_invoices", [], |r| r.get(0)).unwrap();
        let still_empty: i64 = conn.query_row(
            "SELECT COUNT(*) FROM eta_invoices WHERE (lines_json IS NULL OR lines_json='[]' OR lines_json='') AND raw_xml LIKE '%invoiceLine%'",
            [], |r| r.get(0)).unwrap();
        let credit_notes: i64 = conn.query_row(
            "SELECT COUNT(*) FROM eta_invoices WHERE doc_kind='C'", [], |r| r.get(0)).unwrap();
        let cancellations = credit_cancellations(&conn).unwrap();
        eprintln!("repair: total={} with_lines={} still_empty_with_lines={} total_vat_sum={:.2} credit_notes={} cancellations={}",
            total, with_lines, still_empty, vat, credit_notes, cancellations.len());
        assert_eq!(still_empty, 0, "every parseable row must have line items after repair");
    }

    fn row_count_where(conn: &Connection, id: &str) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM eta_invoices WHERE invoice_id = ?1",
            params![id],
            |r| r.get(0),
        ).unwrap()
    }

    #[test]
    fn uuid_identity_resolution_rules() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        // 1. Valid version first
        let o = add_to_pool(&conn, &sample("X", "UUID-A", "Valid"), "<x/>", "a.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Inserted(_)));

        // 2. Same internalID+seller, DIFFERENT submission uuid, Rejected -> kept
        //    as its own row (never masked by / never masks the valid one)
        let o = add_to_pool(&conn, &sample("X", "UUID-B", "Rejected"), "<x/>", "b.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Inserted(_)));
        assert_eq!(row_count_where(&conn, "X"), 2);
        assert_eq!(row(&conn, "UUID-A").1, "Valid");
        assert_eq!(row(&conn, "UUID-B").1, "Rejected");

        // 3. Same submission (same uuid) later becomes Rejected (genuine state change)
        let o = add_to_pool(&conn, &sample("X", "UUID-A", "Rejected"), "<x/>", "a.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Updated(_)));
        assert_eq!(row(&conn, "UUID-A").1, "Rejected");

        // 4. Reversed too: the same document becoming Valid again refreshes it
        let o = add_to_pool(&conn, &sample("X", "UUID-A", "Valid"), "<x/>", "a.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Updated(_)));
        assert_eq!(row(&conn, "UUID-A").1, "Valid");

        // 5. A corrected resubmission (new uuid, Valid) adds its own row
        let o = add_to_pool(&conn, &sample("X", "UUID-C", "Valid"), "<x/>", "c.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Inserted(_)));
        assert_eq!(row_count_where(&conn, "X"), 3);

        // 6. Claim survives a refresh (status + serial untouched by add_to_pool)
        mark_invoice_used(&conn, 1, 1, "SER-1").unwrap();
        add_to_pool(&conn, &sample("X", "UUID-A", "Rejected"), "<x/>", "a.xml").unwrap();
        assert_eq!(row(&conn, "UUID-A").1, "Rejected");
        assert_eq!(row(&conn, "UUID-A").2, "used");
        assert_eq!(row(&conn, "UUID-A").3, "SER-1");

        // 7. The refresh must ALSO update the seller identity (a re-upload that
        //    now carries the seller tax id fixes a previously-empty value).
        let o = add_to_pool(&conn, &sample_seller("X", "UUID-A", "Valid", "645923168"), "<x/>", "a.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Updated(_)));
        let seller: String = conn.query_row(
            "SELECT seller_tax_id FROM eta_invoices WHERE uuid = ?1",
            params!["UUID-A"],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(seller, "645923168");
        assert_eq!(row(&conn, "UUID-A").2, "used", "claim survives the seller refresh too");
        assert_eq!(row(&conn, "UUID-A").3, "SER-1");
    }

    #[test]
    fn same_internalid_different_sellers_do_not_collide() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        // Seller A has invoice "1199" uuid UUID-A1
        let o = add_to_pool(&conn, &sample_seller("1199", "UUID-A1", "Valid", "645923168"), "<x/>", "a.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Inserted(_)));

        // Seller B has invoice "1199" uuid UUID-B1 — must NOT collide
        let o = add_to_pool(&conn, &sample_seller("1199", "UUID-B1", "Valid", "735503508"), "<x/>", "b.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Inserted(_)));
        assert_eq!(row_count_where(&conn, "1199"), 2);

        // Both rows coexist
        assert_eq!(row(&conn, "UUID-A1").0, "1199");
        assert_eq!(row(&conn, "UUID-B1").0, "1199");

        // Same seller, same invoice, NEW uuid -> its own row too
        let o = add_to_pool(&conn, &sample_seller("1199", "UUID-A2", "Valid", "645923168"), "<x/>", "a2.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Inserted(_)));
        assert_eq!(row_count_where(&conn, "1199"), 3);

        // A rejected revision of the SAME uuid UUID-A1 replaces only that row
        let o = add_to_pool(&conn, &sample_seller("1199", "UUID-A1", "Rejected", "645923168"), "<x/>", "a1.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Updated(_)));
        assert_eq!(row(&conn, "UUID-A1").1, "Rejected");

        // Seller B is unaffected
        assert_eq!(row(&conn, "UUID-B1").1, "Valid");
    }

    #[test]
    fn empty_uuid_is_derived_and_reimport_updates() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let o = add_to_pool(&conn, &sample("555", "", "Valid"), "<x/>", "555.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Inserted(_)));
        let uuid: String = conn
            .query_row("SELECT uuid FROM eta_invoices WHERE invoice_id='555'", [], |r| r.get(0))
            .unwrap();
        assert!(!uuid.is_empty(), "uuid must never be empty");

        // Re-import the same document, as if the browser named it "555 (1).xml".
        let o = add_to_pool(&conn, &sample("555", "", "Valid"), "<x/>", "555 (1).xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Updated(_)), "re-import must update, not duplicate");
        assert_eq!(row_count_where(&conn, "555"), 1);
    }

    #[test]
    fn real_uuid_upgrades_a_synthetic_row() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        add_to_pool(&conn, &sample("777", "", "Valid"), "<x/>", "777.xml").unwrap();
        // A later import of the same document carries the real ETA uuid: it must
        // upgrade the synthetic row in place, not add a second row.
        let o = add_to_pool(&conn, &sample("777", "REALUUID777AAAAAAAAAAAAAAAA", "Valid"), "<x/>", "777.xml").unwrap();
        assert!(matches!(o, PoolAddOutcome::Updated(_)));
        assert_eq!(row_count_where(&conn, "777"), 1);
        assert_eq!(row(&conn, "REALUUID777AAAAAAAAAAAAAAAA").0, "777");
    }

    #[test]
    fn credit_note_cancels_only_the_referenced_invoice() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let mut inv = sample_seller("INV-1", "UUID-INV-1", "Valid", "111");
        inv.grand_total = 1000.0;
        add_to_pool(&conn, &inv, "<x/>", "inv.xml").unwrap();

        // Same seller, same amount, different invoice: must NOT be cancelled by
        // amount matching alone.
        let mut other = sample_seller("INV-2", "UUID-INV-2", "Valid", "111");
        other.grand_total = 1000.0;
        add_to_pool(&conn, &other, "<x/>", "inv2.xml").unwrap();

        let mut cn = sample_seller("CN-1", "UUID-CN-1", "Valid", "111");
        cn.invoice_type_code = "C".to_string();
        cn.grand_total = 1000.0;
        cn.references = vec!["UUID-INV-1".to_string()];
        add_to_pool(&conn, &cn, "<x/>", "cn.xml").unwrap();

        let cancels = credit_cancellations(&conn).unwrap();
        assert!(cancels.contains_key("UUID-INV-1"));
        assert!(!cancels.contains_key("UUID-INV-2"));

        let summary = list_pool_summary(&conn).unwrap();
        let inv1 = summary.iter().find(|r| r.uuid == "UUID-INV-1").unwrap();
        assert!(inv1.cancelled);
        assert_eq!(inv1.cancelled_by, "CN-1");
        let inv2 = summary.iter().find(|r| r.uuid == "UUID-INV-2").unwrap();
        assert!(!inv2.cancelled);
        let cn_row = summary.iter().find(|r| r.uuid == "UUID-CN-1").unwrap();
        assert_eq!(cn_row.doc_kind, "C");

        // A referenced credit note cannot be manually redirected.
        assert!(set_credit_note_target(&conn, "UUID-CN-1", "UUID-INV-2").is_err());
        let cancels = credit_cancellations(&conn).unwrap();
        assert!(cancels.contains_key("UUID-INV-1"));
        assert!(!cancels.contains_key("UUID-INV-2"));
    }

    #[test]
    fn partial_credit_note_does_not_cancel() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let mut inv = sample_seller("INV-1", "UUID-INV-1", "Valid", "111");
        inv.grand_total = 1000.0;
        add_to_pool(&conn, &inv, "<x/>", "inv.xml").unwrap();

        let mut cn = sample_seller("CN-1", "UUID-CN-1", "Valid", "111");
        cn.invoice_type_code = "C".to_string();
        cn.grand_total = 400.0;
        cn.references = vec!["UUID-INV-1".to_string()];
        add_to_pool(&conn, &cn, "<x/>", "cn.xml").unwrap();

        assert!(credit_cancellations(&conn).unwrap().is_empty());
    }

    #[test]
    fn referenced_credit_note_from_a_different_seller_does_not_cancel() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let mut inv = sample_seller("INV-1", "UUID-INV-1", "Valid", "111");
        inv.grand_total = 1000.0;
        add_to_pool(&conn, &inv, "<x/>", "inv.xml").unwrap();

        // Same total, same reference, but issued by a different supplier:
        // it must not cancel (or reduce) the invoice.
        let mut cn = sample_seller("CN-1", "UUID-CN-1", "Valid", "222");
        cn.invoice_type_code = "C".to_string();
        cn.grand_total = 1000.0;
        cn.references = vec!["UUID-INV-1".to_string()];
        add_to_pool(&conn, &cn, "<x/>", "cn.xml").unwrap();

        assert!(!credit_cancellations(&conn).unwrap().contains_key("UUID-INV-1"));
        let summary = list_pool_summary(&conn).unwrap();
        let inv_row = summary.iter().find(|r| r.uuid == "UUID-INV-1").unwrap();
        assert!(!inv_row.cancelled);
    }

    #[test]
    fn no_reference_credit_note_matches_uniquely_by_amount() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let mut inv = sample_seller("INV-1", "UUID-INV-1", "Valid", "111");
        inv.grand_total = 1000.0;
        add_to_pool(&conn, &inv, "<x/>", "inv.xml").unwrap();

        let mut cn = sample_seller("CN-1", "UUID-CN-1", "Valid", "111");
        cn.invoice_type_code = "C".to_string();
        cn.grand_total = 1000.0;
        add_to_pool(&conn, &cn, "<x/>", "cn.xml").unwrap();

        let cancels = credit_cancellations(&conn).unwrap();
        let c = cancels.get("UUID-INV-1").expect("unambiguous amount match must cancel");
        assert_eq!(c.via, "amount");
        assert_eq!(c.credit_note_id, "CN-1");
    }

    #[test]
    fn no_reference_credit_note_skips_ambiguous_amounts() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        for id in ["INV-1", "INV-2"] {
            let mut inv = sample_seller(id, &format!("UUID-{id}"), "Valid", "111");
            inv.grand_total = 1000.0;
            add_to_pool(&conn, &inv, "<x/>", &format!("{id}.xml")).unwrap();
        }

        let mut cn = sample_seller("CN-1", "UUID-CN-1", "Valid", "111");
        cn.invoice_type_code = "C".to_string();
        cn.grand_total = 1000.0;
        add_to_pool(&conn, &cn, "<x/>", "cn.xml").unwrap();

        assert!(credit_cancellations(&conn).unwrap().is_empty());
    }

    #[test]
    fn manual_credit_target_resolves_ambiguous_amounts() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        for id in ["INV-1", "INV-2"] {
            let mut inv = sample_seller(id, &format!("UUID-{id}"), "Valid", "111");
            inv.grand_total = 1000.0;
            add_to_pool(&conn, &inv, "<x/>", &format!("{id}.xml")).unwrap();
        }
        let mut cn = sample_seller("CN-1", "UUID-CN-1", "Valid", "111");
        cn.invoice_type_code = "C".to_string();
        cn.grand_total = 1000.0;
        add_to_pool(&conn, &cn, "<x/>", "cn.xml").unwrap();

        // Still ambiguous until the user picks one.
        assert!(credit_cancellations(&conn).unwrap().is_empty());
        set_credit_note_target(&conn, "UUID-CN-1", "UUID-INV-2").unwrap();

        let cancels = credit_cancellations(&conn).unwrap();
        let picked = cancels.get("UUID-INV-2").expect("chosen invoice must be cancelled");
        assert_eq!(picked.via, "manual");
        assert_eq!(picked.credit_note_id, "CN-1");
        assert!(!cancels.contains_key("UUID-INV-1"));

        // Clearing the choice restores the ambiguous (no auto-cancel) state.
        set_credit_note_target(&conn, "UUID-CN-1", "").unwrap();
        assert!(credit_cancellations(&conn).unwrap().is_empty());
    }

    #[test]
    fn manual_partial_credit_target_reduces_then_cancels_when_summed() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let mut inv = sample_seller("INV-1", "UUID-INV-1", "Valid", "111");
        inv.grand_total = 1000.0;
        add_to_pool(&conn, &inv, "<x/>", "inv.xml").unwrap();
        let mut cn1 = sample_seller("CN-1", "UUID-CN-1", "Valid", "111");
        cn1.invoice_type_code = "C".to_string();
        cn1.grand_total = 400.0;
        add_to_pool(&conn, &cn1, "<x/>", "cn1.xml").unwrap();
        let mut cn2 = sample_seller("CN-2", "UUID-CN-2", "Valid", "111");
        cn2.invoice_type_code = "C".to_string();
        cn2.grand_total = 600.0;
        add_to_pool(&conn, &cn2, "<x/>", "cn2.xml").unwrap();

        // A smaller credit note may be assigned: it reduces the invoice on
        // attach, but does not cancel it.
        set_credit_note_target(&conn, "UUID-CN-1", "UUID-INV-1").unwrap();
        assert!(!credit_cancellations(&conn).unwrap().contains_key("UUID-INV-1"));

        // Once the assigned credits cover the invoice total, it is cancelled.
        set_credit_note_target(&conn, "UUID-CN-2", "UUID-INV-1").unwrap();
        let cancels = credit_cancellations(&conn).unwrap();
        let c = cancels.get("UUID-INV-1").expect("summed manual credits must cancel");
        assert_eq!(c.via, "manual");

        // A credit note larger than the invoice is rejected.
        let mut cn3 = sample_seller("CN-3", "UUID-CN-3", "Valid", "111");
        cn3.invoice_type_code = "C".to_string();
        cn3.grand_total = 1200.0;
        add_to_pool(&conn, &cn3, "<x/>", "cn3.xml").unwrap();
        assert!(set_credit_note_target(&conn, "UUID-CN-3", "UUID-INV-1").is_err());
    }

    #[test]
    fn manual_credit_target_rejects_a_different_seller() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let mut inv = sample_seller("INV-1", "UUID-INV-1", "Valid", "111");
        inv.grand_total = 1000.0;
        add_to_pool(&conn, &inv, "<x/>", "inv.xml").unwrap();
        let mut other = sample_seller("INV-2", "UUID-INV-2", "Valid", "222");
        other.grand_total = 1000.0;
        add_to_pool(&conn, &other, "<x/>", "inv2.xml").unwrap();
        let mut cn = sample_seller("CN-1", "UUID-CN-1", "Valid", "111");
        cn.invoice_type_code = "C".to_string();
        cn.grand_total = 1000.0;
        add_to_pool(&conn, &cn, "<x/>", "cn.xml").unwrap();

        assert!(set_credit_note_target(&conn, "UUID-CN-1", "UUID-INV-2").is_err());
        let summary = list_pool_summary(&conn).unwrap();
        let cn_row = summary.iter().find(|r| r.uuid == "UUID-CN-1").unwrap();
        assert_eq!(cn_row.credit_target_uuid, "");
    }

    #[test]
    fn mismatched_reference_never_falls_back_to_amount() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        let mut inv = sample_seller("INV-1", "UUID-INV-1", "Valid", "111");
        inv.grand_total = 1000.0;
        add_to_pool(&conn, &inv, "<x/>", "inv.xml").unwrap();

        let mut cn = sample_seller("CN-1", "UUID-CN-1", "Valid", "111");
        cn.invoice_type_code = "C".to_string();
        cn.grand_total = 1000.0;
        cn.references = vec!["SOMEOTHERINVOICEUUID0000000".to_string()];
        add_to_pool(&conn, &cn, "<x/>", "cn.xml").unwrap();

        // The reference points to an invoice that is not in the pool. Matching by
        // amount here could cancel an unrelated invoice of the same total.
        assert!(credit_cancellations(&conn).unwrap().is_empty());
    }

    #[test]
    fn normalize_backfills_and_collapses_synthetic_duplicates() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();

        // Simulate a pre-fix DB with two copies of the same document and no
        // uuid, one of them already claimed.
        conn.execute(
            "INSERT INTO eta_invoices (invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, created_at) \
             VALUES ('999','','111','S','2','B','d','EGP',1,0,0,1,'[]','','a.xml','Valid','used','t')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO eta_invoices (invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, created_at) \
             VALUES ('999','','111','S','2','B','d','EGP',1,0,0,1,'[]','','999 (1).xml','Valid','available','t')",
            [],
        ).unwrap();

        let changed = normalize_synthetic_uuids(&conn).unwrap();
        assert!(changed >= 1);
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM eta_invoices WHERE invoice_id='999'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "duplicates must collapse to one row");
        let (uuid, status): (String, String) = conn
            .query_row("SELECT uuid, status FROM eta_invoices WHERE invoice_id='999'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert!(!uuid.is_empty());
        assert_eq!(status, "used", "claim must survive the merge");
    }

    #[test]
    fn supplier_rows_keep_all_columns_after_adding_uuid() {
        // Regression: adding `uuid` shifted every following column; reading the
        // wrong index made rows fail and silently emptied the Suppliers pool.
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO eta_invoices (invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, created_at) \
             VALUES ('INV-7','UUID-7','123456789','ACME','2','B','d','EGP',100,14,0,114,'[{\"description\":\"Freight\",\"vat_rate\":14,\"line_total\":100}]','','7.xml','Valid','used','t')",
            [],
        ).unwrap();
        let rows = list_pool_supplier_rows(&conn).unwrap();
        assert_eq!(rows.len(), 1);
        let r = &rows[0];
        assert_eq!(r.invoice_id, "INV-7");
        assert_eq!(r.uuid, "UUID-7");
        assert_eq!(r.seller_name, "ACME");
        assert_eq!(r.doc_status, "Valid");
        assert_eq!(r.net_amount, 100.0);
        assert_eq!(r.total_vat, 14.0);
        assert_eq!(r.rated_lines.len(), 1);
        assert_eq!(r.rated_lines[0].description, "Freight");
        assert_eq!(r.rated_lines[0].vat_rate, 14.0);
    }

    #[test]
    fn pool_vat_breakdown_groups_mixed_rates() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let lines = r#"[{"description":"Delivery","vat_rate":14,"line_total":53762,"vat_amount":7526.68},{"description":"Storage","vat_rate":10,"line_total":26490},{"description":"Rounding","vat_rate":0,"line_total":5},{"description":"Derived","vat_amount":26,"line_total":260}]"#;
        conn.execute(
            "INSERT INTO eta_invoices (invoice_id, uuid, seller_tax_id, seller_name, buyer_tax_id, buyer_name, issue_date, currency, net_amount, total_vat, total_wht, grand_total, lines_json, raw_xml, file_name, doc_status, status, created_at) \
             VALUES ('A0910185','UUID-VAT','200201336','DHL GLOBAL FORWARDING','2','B','d','EGP',80517,10175.68,0,90692.68,?1,'','a.xml','Valid','available','t')",
            params![lines],
        )
        .unwrap();
        let rows = get_pool_vat_breakdown(&conn, &["uuid-vat".to_string(), "missing".to_string()]).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].uuid, "UUID-VAT");
        assert_eq!(rows[0].buckets.len(), 3);
        assert_eq!(rows[0].buckets[0].vat_rate, 14.0);
        assert_eq!(rows[0].buckets[0].net_amount, 53762.0);
        assert_eq!(rows[0].buckets[1].vat_rate, 10.0);
        assert_eq!(rows[0].buckets[1].net_amount, 26750.0);
        assert_eq!(rows[0].buckets[2].vat_rate, 0.0);
        assert_eq!(rows[0].buckets[2].net_amount, 5.0);
    }
}

#[cfg(test)]
mod snapshot_trash_tests {
    use super::*;

    fn insert(conn: &Connection, label: &str, data: &str) -> i64 {
        conn.execute(
            "INSERT INTO snapshots (label, notes, created_at, data) VALUES (?1, '', '2026-01-02 03:04:05', ?2)",
            params![label, data],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    #[test]
    fn trash_hides_restores_and_purges() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let a = insert(&conn, "DOC-A", "{\"v\":1}");
        let b = insert(&conn, "DOC-B", "{\"v\":2}");

        trash_snapshot(&conn, a, "omar").unwrap();
        let history = list_snapshots(&conn, "").unwrap();
        assert_eq!(history.len(), 1, "trashed snapshots leave normal history");
        assert_eq!(history[0].label, "DOC-B");
        let trash = list_trash_snapshots(&conn, "").unwrap();
        assert_eq!(trash.len(), 1);
        assert_eq!(trash[0].label, "DOC-A");
        assert!(trash[0].deleted_at.is_some());
        assert_eq!(trash[0].deleted_by.as_deref(), Some("omar"));
        assert_eq!(trash[0].data_json, "{\"v\":1}", "payload must be preserved");
        assert!(!check_serial_exists(&conn, "DOC-A").unwrap(), "trashed serials are reusable");
        assert!(check_serial_exists(&conn, "DOC-B").unwrap());

        // A snapshot that is not in Trash cannot be purged.
        assert!(purge_snapshot(&conn, b).is_err());

        restore_snapshot(&conn, a).unwrap();
        assert_eq!(list_snapshots(&conn, "").unwrap().len(), 2);
        assert!(list_trash_snapshots(&conn, "").unwrap().is_empty());
        assert!(check_serial_exists(&conn, "DOC-A").unwrap());

        trash_snapshot(&conn, a, "local").unwrap();
        purge_snapshot(&conn, a).unwrap();
        assert_eq!(list_snapshots(&conn, "").unwrap().len(), 1);
        assert!(list_trash_snapshots(&conn, "").unwrap().is_empty());
    }

    #[test]
    fn migration_adds_trash_columns_to_old_db() {
        let conn = Connection::open_in_memory().unwrap();
        // Pre-Trash schema.
        conn.execute(
            "CREATE TABLE snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                label TEXT NOT NULL,
                notes TEXT DEFAULT '',
                created_at TEXT NOT NULL,
                data TEXT NOT NULL
            )",
            [],
        )
        .unwrap();
        let id = insert(&conn, "OLD-DOC", "{\"v\":1}");
        init_schema(&conn).unwrap();
        let cols: Vec<String> = conn
            .prepare("PRAGMA table_info(snapshots)")
            .unwrap()
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(cols.iter().any(|c| c == "deleted_at"));
        assert!(cols.iter().any(|c| c == "deleted_by"));
        trash_snapshot(&conn, id, "local").unwrap();
        assert!(list_snapshots(&conn, "").unwrap().is_empty());
    }

    #[test]
    fn summary_rows_are_stored_listed_and_backfilled() {
        let conn = Connection::open_in_memory().unwrap();
        init_schema(&conn).unwrap();
        let data = r#"{
            "doc_type":"bank","paid":true,"paid_at":"2026-01-01","final_decision":"approve",
            "doc_serial":"SER-1","seller_tax_ids":["123456789","123456789"],
            "invoices":[{"invoice_no":"INV-1","amount":100,"seller_tax_id":"123456789","company_name":"ACME","currency":"USD","exchange_rate":"50.5"}],
            "checklist":{"check_wht_cert":{"s":"pass"}},"wht_rate":"0%"
        }"#;
        let id = save_snapshot(&conn, "SER-1", "note", data).unwrap();
        let rows = list_snapshot_summaries(&conn, "").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].data_json, "", "summary list must not carry the payload");
        let s = rows[0].summary.as_ref().expect("summary present");
        assert_eq!(s["paid"], json!(true));
        assert_eq!(s["doc_type"], json!("bank"));
        assert_eq!(s["tax_ids"], json!(["123456789"]));
        assert_eq!(s["sellers"], json!(["ACME"]));
        assert_eq!(s["currency"], json!("USD"));
        assert_eq!(s["wht_free"], json!(true));
        assert_eq!(s["invoices"][0]["no"], json!("INV-1"));
        assert_eq!(s["invoices"][0]["exchange_rate"], json!(50.5));

        // update_snapshot_data refreshes the derived summary too.
        update_snapshot_data(&conn, id, r#"{"doc_type":"bank","paid":false,"doc_currency":"EUR"}"#).unwrap();
        let rows = list_snapshot_summaries(&conn, "SER-1").unwrap();
        let s = rows[0].summary.as_ref().unwrap();
        assert_eq!(s["paid"], json!(false));
        assert_eq!(s["currency"], json!("EUR"));
        assert!(list_snapshot_summaries(&conn, "missing").unwrap().is_empty());
    }

    #[test]
    fn migration_backfills_summary_for_old_rows() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                label TEXT NOT NULL,
                notes TEXT DEFAULT '',
                created_at TEXT NOT NULL,
                data TEXT NOT NULL
            )",
            [],
        )
        .unwrap();
        insert(&conn, "OLD-DOC", r#"{"doc_type":"import","draft_no":4,"import_entries":[{"service_name":"Tax ID: 123456789","company_name":"Co","attached_invoice":"INV-9","amount":5}]}"#);
        init_schema(&conn).unwrap();
        let rows = list_snapshot_summaries(&conn, "").unwrap();
        assert_eq!(rows.len(), 1);
        let s = rows[0].summary.as_ref().expect("backfilled summary");
        assert_eq!(s["doc_type"], json!("import"));
        assert_eq!(s["draft_no"], json!(4));
        assert_eq!(s["invoices"][0]["no"], json!("INV-9"));
        assert_eq!(s["tax_ids"], json!(["123456789"]));
        assert_eq!(s["sellers"], json!(["Co"]));
    }

    #[test]
    fn attached_entry_seller_wins_over_name_tax_id() {
        // A claimed (attached) entry belongs to its invoice's seller even when
        // the typed service name carries a *different* supplier's tax id.
        let sum = snapshot_summary(
            r#"{"doc_type":"import","import_entries":[
                {"service_name":"B1 Freight TAX ID: 999999999 Inv: EGSX-1","attached_invoice":"EGSX-1","seller_tax_id":"111111111","amount":10},
                {"service_name":"A2 Customs TAX ID: 888888888","seller_tax_id":"","amount":4}
            ]}"#,
        );
        assert_eq!(sum["tax_ids"], json!(["111111111", "888888888"]));
        assert_eq!(sum["invoices"][0]["seller"], json!("111111111"));
    }

    #[test]
    fn unattached_entry_keeps_name_tax_id() {
        let sum = snapshot_summary(
            r#"{"doc_type":"import","import_entries":[
                {"service_name":"B1 Freight TAX ID: 999999999","seller_tax_id":"777777777","amount":10}
            ]}"#,
        );
        assert_eq!(sum["tax_ids"], json!(["999999999"]));
    }

    #[test]
    fn unattached_entry_ignores_stale_seller_field() {
        // Free-text rows carried an auto-guessed hidden seller that could point
        // at an unrelated supplier; without a tax id in the name it is ignored.
        let sum = snapshot_summary(
            r#"{"doc_type":"import","import_entries":[
                {"service_name":"A1 Transport fee Inv: 1","seller_tax_id":"562913122","amount":10}
            ]}"#,
        );
        assert_eq!(sum["tax_ids"], json!([]));
    }
}
