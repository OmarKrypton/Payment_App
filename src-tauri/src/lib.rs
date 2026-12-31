mod bank_payments;
mod calc;
mod config;
mod entries;
mod eta_xml;
mod excel;
mod history;
mod importer;
mod models;
mod native_update;
mod pool_import;

use models::{CalcResult, FormData, HistoryEntry};
use excel::HistoryExportRow;
use rusqlite::Connection;
use std::io::Write;
use std::sync::Mutex;
use tauri::{Emitter, Listener, Manager};
use serde::{Deserialize, Serialize};

struct DbState(Mutex<Option<Connection>>);

/// Lightweight startup trace written to the OS temp directory. Release builds
/// have no console on Windows, so this is the only way to diagnose a slow or
/// failed launch after the fact.
fn startup_log(message: &str) {
    let path = std::env::temp_dir().join("vouchify-startup.log");
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(
            file,
            "{} {}",
            chrono::Local::now().format("%Y-%m-%d %H:%M:%S"),
            message
        );
    }
}

#[tauri::command]
fn frontend_ready() {
    startup_log("frontend ready");
}

#[tauri::command]
fn frontend_log(message: String) {
    startup_log(&format!("frontend: {}", message));
}

#[tauri::command]
fn db_ready(state: tauri::State<'_, DbState>) -> bool {
    state
        .0
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(false)
}

#[tauri::command]
fn ping() -> bool { true }

#[tauri::command]
fn recalculate(data: FormData) -> CalcResult {
    calc::recalculate(&data)
}

#[tauri::command]
fn load_config() -> FormData {
    config::load_config()
}

#[tauri::command]
fn save_config(data: FormData) -> Result<(), String> {
    config::save_config(&data)
}

#[tauri::command]
fn load_session() -> serde_json::Value {
    config::load_session()
}

#[tauri::command]
fn save_session(session: serde_json::Value) -> Result<(), String> {
    config::save_session(session)
}

#[tauri::command]
fn compute_retention(val_1b: String, ret_rate: String) -> f64 {
    let base: f64 = val_1b.parse().unwrap_or(0.0);
    let rate: f64 = ret_rate.trim_end_matches('%').parse().unwrap_or(0.0);
    (base * rate / 100.0 * 100.0).round() / 100.0
}

#[tauri::command(async)]
fn list_history(state: tauri::State<'_, DbState>, search: String) -> Result<Vec<HistoryEntry>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_snapshots(conn, &search)
}

#[tauri::command(async)]
fn list_history_summaries(state: tauri::State<'_, DbState>, search: String) -> Result<Vec<HistoryEntry>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_snapshot_summaries(conn, &search)
}

#[tauri::command]
fn save_history(
    state: tauri::State<'_, DbState>,
    label: String,
    notes: String,
    data_json: String,
) -> Result<i64, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::save_snapshot(conn, &label, &notes, &data_json)
}

#[tauri::command]
fn update_history(
    state: tauri::State<'_, DbState>,
    id: i64,
    label: String,
    notes: String,
    data_json: String,
) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::update_snapshot(conn, id, &label, &notes, &data_json)
}

/// Metadata-only snapshot update (Paid/Unpaid toggle). Keeps created_at intact
/// so the document does not jump to the top of the History Browser.
#[tauri::command]
fn update_history_data(state: tauri::State<'_, DbState>, id: i64, data_json: String) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::update_snapshot_data(conn, id, &data_json)
}

#[tauri::command]
fn load_history(state: tauri::State<'_, DbState>, id: i64) -> Result<String, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::load_snapshot(conn, id)
}

#[tauri::command]
fn check_serial_exists(state: tauri::State<'_, DbState>, serial: String) -> Result<bool, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::check_serial_exists(conn, &serial)
}

#[tauri::command(async)]
fn list_trash_history(state: tauri::State<'_, DbState>, search: String) -> Result<Vec<HistoryEntry>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_trash_snapshots(conn, &search)
}

#[tauri::command]
fn trash_history(state: tauri::State<'_, DbState>, id: i64, deleted_by: String) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::trash_snapshot(conn, id, &deleted_by)
}

#[tauri::command]
fn restore_history(state: tauri::State<'_, DbState>, id: i64) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::restore_snapshot(conn, id)
}

#[tauri::command]
fn purge_history(state: tauri::State<'_, DbState>, id: i64) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::purge_snapshot(conn, id)
}

#[tauri::command]
fn export_excel(data: FormData, computed: CalcResult, file_path: String) -> Result<(), String> {
    excel::export_excel(&data, &computed, &file_path)
}

#[tauri::command]
fn export_validation_report(results: Vec<eta_xml::ValidationResult>, file_path: String) -> Result<(), String> {
    excel::export_validation_report(&results, &file_path)
}

#[tauri::command]
fn export_history_registry(rows: Vec<HistoryExportRow>, file_path: String, only_paid_layout: bool) -> Result<(), String> {
    excel::export_history_registry(&rows, &file_path, only_paid_layout)
}

#[tauri::command]
fn scan_bank_statement(path: String, docs: Vec<bank_payments::BankPayDoc>) -> Result<bank_payments::BankScanResult, String> {
    bank_payments::scan_bank_statement(&path, &docs)
}

#[tauri::command]
fn validate_eta_xml(file_paths: Vec<String>, form_json: String) -> Result<Vec<eta_xml::ValidationResult>, String> {
    let mut results = Vec::new();
    for path in &file_paths {
        let xml_content = std::fs::read_to_string(path)
            .map_err(|e| format!("Failed to read XML file {}: {}", path, e))?;
        let invoice = eta_xml::parse_eta_xml(&xml_content)?;
        let result = eta_xml::validate_eta_against_form(&invoice, &form_json)?;
        results.push(result);
    }
    Ok(results)
}

#[derive(Clone, serde::Serialize)]
struct PoolImportFailure {
    file: String,
    error: String,
}

#[derive(Clone, serde::Serialize)]
struct PoolImportResult {
    imported: Vec<eta_xml::EtaInvoice>,
    failed: Vec<PoolImportFailure>,
}

/// Best-effort recovery for exports that omit <uuid>/<internalId> in the XML
/// wrapper. Browser-extension bundles name each file with the ETA UUID as a
/// token (e.g. "<uuid>.xml" or "[Cancelled] - <uuid>.xml"), and re-downloading
/// adds a " (1)" copy suffix. Find the longest 20+ character alphanumeric token
/// so the real uuid is still recovered through status prefixes and copy
/// suffixes. (ETA uuids are 26 chars; invoice ids are shorter, so a 20-char
/// floor avoids mistaking one for the other.)
fn uuid_from_file_name(path: &str) -> Option<String> {
    let stem = std::path::Path::new(path).file_stem()?.to_string_lossy().to_string();
    stem.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| t.len() >= 20)
        .max_by_key(|t| t.len())
        .map(|t| t.to_string())
}

#[tauri::command]
fn import_to_pool(app: tauri::AppHandle, state: tauri::State<'_, DbState>, file_paths: Vec<String>) -> Result<PoolImportResult, String> {
    use tauri::Emitter;
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    let mut imported = Vec::new();
    let mut failed = Vec::new();
    let total = file_paths.len();
    for (idx, path) in file_paths.iter().enumerate() {
        let base_name = std::path::Path::new(path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path.clone());
        let _ = app.emit("pool-import-progress", serde_json::json!({
            "processed": idx,
            "total": total,
            "file": base_name,
            "imported": imported.len(),
            "failed": failed.len(),
        }));
        let xml_content = match std::fs::read_to_string(path) {
            Ok(c) => c,
            Err(e) => {
                failed.push(PoolImportFailure { file: base_name, error: format!("read failed: {}", e) });
                continue;
            }
        };
        let invoice = match eta_xml::parse_eta_xml(&xml_content) {
            Ok(mut inv) => {
                if inv.uuid.is_empty() || inv.invoice_id.is_empty() {
                    if let Some(token) = uuid_from_file_name(path) {
                        if inv.uuid.is_empty() { inv.uuid = token.clone(); }
                        if inv.invoice_id.is_empty() { inv.invoice_id = token; }
                    }
                }
                inv
            }
            Err(e) => {
                failed.push(PoolImportFailure { file: base_name, error: e });
                continue;
            }
        };
        match history::add_to_pool(conn, &invoice, &xml_content, &base_name) {
            Ok(outcome) => match outcome {
                history::PoolAddOutcome::Updated(_) | history::PoolAddOutcome::Inserted(_) => {
                    imported.push(invoice)
                }
            },
            Err(e) => failed.push(PoolImportFailure { file: base_name, error: e }),
        }
    }
    let _ = app.emit("pool-import-progress", serde_json::json!({
        "processed": total,
        "total": total,
        "file": "",
        "imported": imported.len(),
        "failed": failed.len(),
    }));
    Ok(PoolImportResult { imported, failed })
}

#[tauri::command(async)]
fn list_invoice_pool(state: tauri::State<'_, DbState>) -> Result<Vec<history::PoolInvoice>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_pool(conn)
}

#[tauri::command(async)]
fn list_invoice_pool_summary(state: tauri::State<'_, DbState>) -> Result<Vec<history::PoolInvoiceSummary>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_pool_summary(conn)
}

#[tauri::command(async)]
fn list_invoice_pool_detail(state: tauri::State<'_, DbState>) -> Result<Vec<history::PoolInvoiceDetail>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_pool_detail(conn)
}

#[tauri::command(async)]
fn list_pool_supplier_rows(state: tauri::State<'_, DbState>) -> Result<Vec<history::PoolSupplierRow>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_pool_supplier_rows(conn)
}

#[tauri::command(async)]
fn get_pool_invoices_by_uuids(state: tauri::State<'_, DbState>, uuids: Vec<String>) -> Result<Vec<history::PoolInvoice>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_pool_by_uuids(conn, &uuids)
}

#[tauri::command(async)]
fn get_pool_vat_breakdown(state: tauri::State<'_, DbState>, uuids: Vec<String>) -> Result<Vec<history::PoolVatBreakdown>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::get_pool_vat_breakdown(conn, &uuids)
}

#[tauri::command]
fn mark_pool_invoice_used(state: tauri::State<'_, DbState>, id: i64, snapshot_id: i64, snapshot_label: String) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::mark_invoice_used(conn, id, snapshot_id, &snapshot_label)
}

#[tauri::command]
fn mark_pool_invoices_used(state: tauri::State<'_, DbState>, ids: Vec<i64>, snapshot_id: i64, snapshot_label: String) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::mark_invoices_used(conn, &ids, snapshot_id, &snapshot_label)
}

#[tauri::command]
fn mark_pool_invoice_available(state: tauri::State<'_, DbState>, id: i64) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::mark_invoice_available(conn, id)
}

#[tauri::command]
fn relabel_pool_claims(
    state: tauri::State<'_, DbState>,
    old_label: String,
    new_label: String,
    uuids: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::relabel_pool_claims(conn, &old_label, &new_label, uuids.as_deref())
}

#[tauri::command(async)]
fn pending_pool_relabels(state: tauri::State<'_, DbState>, limit: i64) -> Result<Vec<history::QueuedPoolRelabel>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::pending_pool_relabels(conn, limit)
}

#[tauri::command]
fn ack_pool_relabel(state: tauri::State<'_, DbState>, uuid: String, new_label: String) -> Result<usize, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::ack_pool_relabel(conn, &uuid, &new_label)
}

#[tauri::command]
fn clean_unlabelled_claims(state: tauri::State<'_, DbState>) -> Result<usize, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::clean_unlabelled_claims(conn)
}

#[tauri::command]
fn delete_pool_invoice(state: tauri::State<'_, DbState>, id: i64) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::delete_from_pool(conn, id)
}

#[tauri::command]
fn request_pool_delete(state: tauri::State<'_, DbState>, id: i64, requested_by: String) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::request_pool_delete(conn, id, &requested_by)
}

#[tauri::command]
fn reject_pool_delete(state: tauri::State<'_, DbState>, id: i64) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::reject_pool_delete(conn, id)
}

#[tauri::command]
fn set_credit_note_target(state: tauri::State<'_, DbState>, credit_uuid: String, target_uuid: String) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::set_credit_note_target(conn, &credit_uuid, &target_uuid)
}

#[tauri::command]
fn sync_pool_from_remote(state: tauri::State<'_, DbState>, invoices: Vec<history::PoolInvoice>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    for inv in &invoices {
        history::sync_pool_from_remote(conn, inv)?;
    }
    Ok(())
}

#[tauri::command(async)]
fn sync_pool_from_remote_batch(state: tauri::State<'_, DbState>, invoices: Vec<history::PoolInvoice>) -> Result<usize, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::sync_pool_from_remote_batch(conn, &invoices)
}

#[tauri::command(async)]
fn list_pool_summary_page(state: tauri::State<'_, DbState>, query: history::PoolPageQuery) -> Result<history::PoolSummaryPage, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_pool_summary_page(conn, &query)
}

#[tauri::command(async)]
fn pending_pool_uploads(state: tauri::State<'_, DbState>, limit: i64, include_raw_xml: bool) -> Result<Vec<history::QueuedPoolUpload>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::pending_pool_uploads(conn, limit, include_raw_xml)
}

#[tauri::command(async)]
fn pending_pool_upload_count(state: tauri::State<'_, DbState>) -> Result<i64, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::pending_pool_upload_count(conn)
}

#[tauri::command(async)]
fn ack_pool_uploads(state: tauri::State<'_, DbState>, refs: Vec<history::PoolUploadRef>) -> Result<usize, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::ack_pool_uploads(conn, &refs)
}

#[tauri::command(async)]
fn fail_pool_uploads(state: tauri::State<'_, DbState>, failures: Vec<history::PoolUploadFailure>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::fail_pool_uploads(conn, &failures)
}

#[tauri::command(async)]
fn pending_pool_claims(state: tauri::State<'_, DbState>, limit: i64) -> Result<Vec<history::QueuedPoolClaim>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::pending_pool_claims(conn, limit)
}

#[tauri::command(async)]
fn ack_pool_claims(state: tauri::State<'_, DbState>, refs: Vec<history::PoolClaimRef>) -> Result<usize, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::ack_pool_claims(conn, &refs)
}

#[tauri::command(async)]
fn ack_pool_claim_label(state: tauri::State<'_, DbState>, uuid: String, used_by_label: String) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::ack_pool_claim_label(conn, &uuid, &used_by_label)
}

#[tauri::command(async)]
fn get_pool_sync_cursor(state: tauri::State<'_, DbState>) -> Result<Option<i64>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::get_pool_sync_cursor(conn)
}

#[tauri::command(async)]
fn set_pool_sync_cursor(state: tauri::State<'_, DbState>, cursor: Option<i64>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::set_pool_sync_cursor(conn, cursor)
}

#[tauri::command(async)]
fn delete_pool_invoice_by_uuid(state: tauri::State<'_, DbState>, uuid: String) -> Result<usize, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::delete_pool_invoice_by_uuid(conn, &uuid)
}

#[tauri::command(async)]
fn count_pool_invoices(state: tauri::State<'_, DbState>) -> Result<i64, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::count_pool_invoices(conn)
}

#[tauri::command(async)]
fn list_pool_delete_requests(state: tauri::State<'_, DbState>) -> Result<Vec<history::PoolDeleteRequestRow>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    history::list_pool_delete_requests(conn)
}

#[tauri::command(async)]
fn validate_from_pool(state: tauri::State<'_, DbState>, ids: Vec<i64>, form_json: String) -> Result<Vec<eta_xml::ValidationResult>, String> {
    // Load only the requested pool rows (plus cancellation metadata) while
    // holding the DB lock, then parse/validate after releasing it so a large
    // pool or heavy XML does not stall the UI or other DB commands.
    let (rows, cancellations) = {
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
        let rows = history::list_pool_by_ids(conn, &ids)?;
        let cancellations = history::credit_cancellations(conn)?;
        (rows, cancellations)
    };
    let form: serde_json::Value = serde_json::from_str(&form_json)
        .map_err(|e| format!("Invalid form JSON: {}", e))?;
    let mut pool_by_id = std::collections::HashMap::new();
    for row in rows {
        pool_by_id.insert(row.id, row);
    }
    let mut results = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();
    for pool_id in &ids {
        if !seen_ids.insert(*pool_id) {
            continue;
        }
        let pool_inv = pool_by_id.get(pool_id)
            .ok_or_else(|| format!("Pool row {} not found", pool_id))?;

        // Re-parse the original XML when available so results are always fresh,
        // regardless of when the invoice was imported.
        let invoice = if !pool_inv.raw_xml.is_empty() {
            eta_xml::parse_eta_xml(&pool_inv.raw_xml)?
        } else {
            let lines: Vec<eta_xml::EtaInvoiceLine> = serde_json::from_str(&pool_inv.lines_json)
                .unwrap_or_default();
            eta_xml::EtaInvoice {
                invoice_id: pool_inv.invoice_id.clone(),
                uuid: pool_inv.uuid.clone(),
                issue_date: pool_inv.issue_date.clone(),
                invoice_type_code: if pool_inv.doc_kind.is_empty() { "I".to_string() } else { pool_inv.doc_kind.clone() },
                seller_tax_id: pool_inv.seller_tax_id.clone(),
                seller_name: pool_inv.seller_name.clone(),
                buyer_tax_id: pool_inv.buyer_tax_id.clone(),
                buyer_name: pool_inv.buyer_name.clone(),
                doc_status: pool_inv.doc_status.clone(),
                currency: pool_inv.currency.clone(),
                net_amount: pool_inv.net_amount,
                total_vat: pool_inv.total_vat,
                total_wht: pool_inv.total_wht,
                grand_total: pool_inv.grand_total,
                exchange_rate: pool_inv.exchange_rate,
                lines,
                references: serde_json::from_str(&pool_inv.references_json).unwrap_or_default(),
            }
        };
        let mut result = eta_xml::validate_eta_against_form_value(&invoice, &form)?;
        // A credit note is not a payable invoice, and an invoice fully offset by
        // a credit note must not be paid either.
        if invoice.invoice_type_code.eq_ignore_ascii_case("C") {
            result.issues.push(eta_xml::ValidationIssue {
                field: "Document Type".into(),
                xml_value: "Credit note".into(),
                form_value: String::new(),
                severity: "error".into(),
                message: "This document is a credit note and cannot be paid".into(),
            });
            result.is_valid = false;
        }
        if let Some(cn) = cancellations.get(&pool_inv.uuid.trim().to_uppercase()) {
            let how = if cn.via == "amount" { "matched by amount" }
              else if cn.via == "manual" { "selected manually" }
              else { "ETA reference" };
            result.issues.push(eta_xml::ValidationIssue {
                field: "Document Status".into(),
                xml_value: format!("Cancelled by credit note {}", cn.credit_note_id),
                form_value: String::new(),
                severity: "error".into(),
                message: format!("Invoice cancelled by credit note {} ({})", cn.credit_note_id, how),
            });
            result.is_valid = false;
        }
        result.pool_id = Some(pool_inv.id);
        results.push(result);
    }
    Ok(results)
}

// ── Daily Entries ────────────────────────────────────────────────────────────

#[tauri::command(async)]
fn import_daily_entries(state: tauri::State<'_, DbState>, file_path: String) -> Result<entries::DailyEntriesImportResult, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::import_file(conn, &file_path)
}

#[tauri::command(async)]
fn list_daily_entries(
    state: tauri::State<'_, DbState>,
    filters: Vec<entries::DailyEntryFilter>,
    only_diff: bool,
    date_from: String,
    date_to: String,
    offset: usize,
    limit: usize,
) -> Result<entries::DailyEntriesList, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::list_filtered(conn, &filters, only_diff, &date_from, &date_to, offset, limit)
}

#[tauri::command]
fn daily_entries_for_sync(state: tauri::State<'_, DbState>) -> Result<Vec<entries::DailyEntrySyncRow>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::for_sync(conn)
}

#[tauri::command(async)]
fn daily_entries_local_meta(state: tauri::State<'_, DbState>) -> Result<Vec<entries::DailyEntryLocalMeta>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::local_meta(conn)
}

#[tauri::command(async)]
fn daily_entries_for_sync_keys(state: tauri::State<'_, DbState>, keys: Vec<String>) -> Result<Vec<entries::DailyEntrySyncRow>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::for_sync_keys(conn, &keys)
}

#[tauri::command(async)]
fn daily_entries_for_sync_file(state: tauri::State<'_, DbState>, source_file: String) -> Result<Vec<entries::DailyEntrySyncRow>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::for_sync_file(conn, &source_file)
}

#[tauri::command(async)]
fn list_daily_entry_files(state: tauri::State<'_, DbState>) -> Result<Vec<entries::DailyEntryFileInfo>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::list_files(conn)
}

#[tauri::command]
fn update_daily_entry_lines(state: tauri::State<'_, DbState>, entry_key: String, lines_json: String) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::update_lines(conn, &entry_key, &lines_json)
}

#[tauri::command]
fn sync_daily_entries_from_remote(state: tauri::State<'_, DbState>, rows: Vec<entries::DailyEntrySyncRow>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::sync_from_remote(conn, &rows)
}

#[tauri::command]
fn delete_daily_entry_file(state: tauri::State<'_, DbState>, source_file: String) -> Result<Vec<String>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::delete_source(conn, &source_file)
}

/// Entry keys deleted locally but not yet confirmed on the cloud (survives
/// restarts, so an offline deletion still propagates).
#[tauri::command(async)]
fn daily_pending_deletions(state: tauri::State<'_, DbState>) -> Result<Vec<(String, String)>, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::pending_deletions(conn)
}

#[tauri::command]
fn clear_daily_entry_deletions(state: tauri::State<'_, DbState>, keys: Vec<String>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::clear_deletions(conn, &keys)
}

/// Apply tombstones pulled from the cloud: drop the local copies.
#[tauri::command]
fn apply_daily_entry_deletions(state: tauri::State<'_, DbState>, keys: Vec<String>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::apply_deletions(conn, &keys)
}

#[tauri::command]
fn clear_daily_entries(state: tauri::State<'_, DbState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let conn = guard.as_ref().ok_or("DB not initialized".to_string())?;
    entries::clear_all(conn)
}

#[tauri::command]
fn get_pdf_tools() -> Vec<importer::ToolStatus> {
    importer::tool_status()
}

#[tauri::command]
fn set_pdf_tool_path(tool: String, path: String) -> Result<(), String> {
    importer::set_tool_override(&tool, &path)
}

#[derive(Clone, Serialize, Deserialize)]
struct StartImportPayload {
    #[serde(rename = "filePath")]
    file_path: String,
}

#[derive(Clone, Serialize)]
struct ImportProgress {
    status: String,
    message: String,
}

fn start_import_in_background(app: tauri::AppHandle, file_path: String) {
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let app_clone = app.clone();
            let progress_cb: importer::ProgressFn = Box::new(move |stage, message| {
                let _ = app_clone.emit("import-progress", ImportProgress {
                    status: stage.to_string(),
                    message: message.to_string(),
                });
            });
            importer::import_pdf_with_progress(&file_path, &Some(progress_cb))
        }));
        match result {
            Ok(Ok(data)) => {
                let _ = app.emit("import-complete", data);
            }
            Ok(Err(e)) => {
                let _ = app.emit("import-error", ImportProgress {
                    status: "error".into(),
                    message: e,
                });
            }
            Err(panic_err) => {
                let msg = if let Some(s) = panic_err.downcast_ref::<&str>() {
                    s.to_string()
                } else if let Some(s) = panic_err.downcast_ref::<String>() {
                    s.clone()
                } else {
                    "unknown panic during import".into()
                };
                let _ = app.emit("import-error", ImportProgress {
                    status: "error".into(),
                    message: msg,
                });
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    startup_log(&format!(
        "app start v{} on {}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS
    ));

    #[cfg(target_os = "linux")]
    {
        std::env::set_var("GDK_BACKEND", "x11");
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(DbState(Mutex::new(None)))
        .setup(|app| {
            startup_log("setup start");
            // Size the window to fit the monitor's available work area so the
            // app is not clipped on smaller displays (e.g. 1366x768 laptops).
            if let Some(win) = app.get_webview_window("main") {
                if let Ok(Some(monitor)) = win.current_monitor() {
                    let scale = monitor.scale_factor();
                    let area = monitor.work_area();
                    let avail_w = area.size.width as f64 / scale;
                    let avail_h = area.size.height as f64 / scale;
                    let target_w = avail_w.min(1400.0).max(900.0);
                    let target_h = avail_h.min(900.0).max(640.0);
                    let _ = win.set_size(tauri::LogicalSize::new(target_w, target_h));
                    let _ = win.center();
                }
            }

            let app_dir = app.path().app_data_dir().expect("no app data dir");
            std::fs::create_dir_all(&app_dir).expect("failed to create app data dir");
            importer::set_tools_dir(app_dir.clone());
            if let Ok(res) = app.path().resource_dir() {
                importer::set_bundled_dir(res);
            }

            // Open and migrate the database on a worker thread. Schema repair
            // used to run synchronously here, before the WebView could paint,
            // which made Windows show a black "Not Responding" window for as
            // long as the repair took. The UI now loads immediately and polls
            // `db_ready`; DB-backed views wait for the worker to finish.
            let db_path = app_dir.join("history.db");
            let db_size = std::fs::metadata(&db_path)
                .map(|m| m.len() / 1024 / 1024)
                .unwrap_or(0);
            startup_log(&format!(
                "db init queued: {} ({} MB)",
                db_path.display(),
                db_size
            ));
            let db_handle = app.handle().clone();
            let spawn = std::thread::Builder::new()
                .name("vouchify-db-init".into())
                .spawn(move || {
                    startup_log("db init start");
                    match history::init_db(&db_path) {
                        Ok(conn) => {
                            let state = db_handle.state::<DbState>();
                            match state.0.lock() {
                                Ok(mut guard) => {
                                    *guard = Some(conn);
                                    startup_log("db init done");
                                }
                                Err(e) => startup_log(&format!("db state lock failed: {}", e)),
                            };
                        }
                        Err(e) => startup_log(&format!("db init failed: {}", e)),
                    }
                });
            if let Err(e) = spawn {
                startup_log(&format!("failed to spawn db init thread: {}", e));
            }

            // Listen for import requests from frontend
            let app_handle = app.handle().clone();
            app.listen("start-import", move |event| {
                let payload: StartImportPayload = match serde_json::from_str(event.payload()) {
                    Ok(p) => p,
                    Err(e) => {
                        eprintln!("start-import: invalid payload: {} (raw: {})", e, event.payload());
                        return;
                    }
                };
                start_import_in_background(app_handle.clone(), payload.file_path);
            });

            startup_log("setup done");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ping,
            frontend_ready,
            frontend_log,
            db_ready,
            recalculate,
            load_config,
            save_config,
            load_session,
            save_session,
            compute_retention,
            list_history,
            list_history_summaries,
            save_history,
            update_history,
            update_history_data,
            load_history,
            list_trash_history,
            trash_history,
            restore_history,
            purge_history,
            check_serial_exists,
            export_excel,
            export_validation_report,
            export_history_registry,
            scan_bank_statement,
            validate_eta_xml,
            import_to_pool,
            list_invoice_pool,
            list_invoice_pool_summary,
            list_invoice_pool_detail,
            list_pool_supplier_rows,
            get_pool_invoices_by_uuids,
            get_pool_vat_breakdown,
            mark_pool_invoice_used,
            mark_pool_invoices_used,
            mark_pool_invoice_available,
            relabel_pool_claims,
            pending_pool_relabels,
            ack_pool_relabel,
            clean_unlabelled_claims,
            delete_pool_invoice,
            request_pool_delete,
            reject_pool_delete,
            set_credit_note_target,
            sync_pool_from_remote,
            sync_pool_from_remote_batch,
            list_pool_summary_page,
            pending_pool_uploads,
            pending_pool_upload_count,
            ack_pool_uploads,
            fail_pool_uploads,
            pending_pool_claims,
            ack_pool_claims,
            ack_pool_claim_label,
            get_pool_sync_cursor,
            set_pool_sync_cursor,
            delete_pool_invoice_by_uuid,
            count_pool_invoices,
            list_pool_delete_requests,
            pool_import::start_pool_import,
            pool_import::cancel_pool_import,
            validate_from_pool,
            import_daily_entries,
            list_daily_entries,
            daily_entries_for_sync,
            daily_entries_local_meta,
            daily_entries_for_sync_keys,
            daily_entries_for_sync_file,
            list_daily_entry_files,
            update_daily_entry_lines,
            sync_daily_entries_from_remote,
            delete_daily_entry_file,
            daily_pending_deletions,
            clear_daily_entry_deletions,
            apply_daily_entry_deletions,
            clear_daily_entries,
            get_pdf_tools,
            set_pdf_tool_path,
            native_update::check_native_update,
            native_update::install_native_update,
            native_update::update_source,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod export_tests {
    use crate::{calc, excel, models::FormData};

    #[test]
    fn exports_rejected_and_conditional_documents() {
        for decision in ["reject", "conditional"] {
            let mut data = FormData::default();
            data.doc_type = "import".into();
            data.doc_serial = format!("TEST-{decision}");
            data.final_decision = decision.into();
            if decision == "reject" {
                data.reject_reason = "Commercial invoice mismatch".into();
            } else {
                data.conditional_reason = "Pending SAD document".into();
            }
            let computed = calc::recalculate(&data);
            let out = format!("/tmp/opencode/export_test_{decision}.xlsx");
            excel::export_excel(&data, &computed, &out)
                .unwrap_or_else(|e| panic!("export {decision} failed: {e}"));
        }
    }

    #[test]
    fn exports_history_registry_layouts() {
        let _ = std::fs::create_dir_all("/tmp/opencode");
        let history = vec![
            excel::HistoryExportRow {
                serial: "DOC-1".into(),
                doc_type: "bank".into(),
                seller_tax_id: "123456789".into(),
                company: "Bank Co".into(),
                invoices: "INV-1".into(),
                net_payable: 1_000.0,
                current_paid: 0.0,
                final_decision: "approve".into(),
                paid: true,
                bank_ref: "TT NSC60IQL8   N".into(),
            },
            excel::HistoryExportRow {
                serial: "DOC-2".into(),
                doc_type: "import".into(),
                seller_tax_id: "987654321".into(),
                company: "Import Co".into(),
                invoices: "A1 Transport".into(),
                net_payable: 50.0,
                current_paid: 0.0,
                final_decision: "conditional".into(),
                paid: false,
                bank_ref: String::new(),
            },
        ];
        excel::export_history_registry(&history, "/tmp/opencode/history_registry_test.xlsx", false)
            .expect("history registry export");
        excel::export_history_registry(&history, "/tmp/opencode/paid_documents_test.xlsx", true)
            .expect("paid documents export");
    }

    #[test]
    fn repro_export_from_real_snapshot() {
        let Ok(path) = std::env::var("VOUCHIFY_REPRO") else {
            eprintln!("skipped: VOUCHIFY_REPRO not set");
            return;
        };
        let raw = std::fs::read_to_string(&path).expect("read snapshot json");
        let data: FormData = serde_json::from_str(&raw).expect("deserialize snapshot");
        println!("deserialize OK, doc_type={:?} decision={:?}", data.doc_type, data.final_decision);
        let computed = calc::recalculate(&data);
        excel::export_excel(&data, &computed, "/tmp/opencode/repro_out.xlsx")
            .expect("export real snapshot");
    }
}

