use rusqlite::Connection;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

static IMPORT_RUNNING: AtomicBool = AtomicBool::new(false);
static IMPORT_CANCEL: AtomicBool = AtomicBool::new(false);

const BATCH_SIZE: usize = 250;
const PARSE_THREADS: usize = 4;

#[derive(Serialize, Clone)]
pub struct PoolImportFailure {
    pub file: String,
    pub error: String,
}

#[derive(Serialize, Clone)]
struct ImportProgress {
    processed: usize,
    total: usize,
    file: String,
    imported: usize,
    failed: usize,
    #[serde(rename = "phase")]
    phase: String,
}

#[derive(Serialize, Clone)]
struct ImportComplete {
    imported: usize,
    inserted: usize,
    updated: usize,
    #[serde(rename = "creditNotes")]
    credit_notes: usize,
    #[serde(rename = "failedCount")]
    failed_count: usize,
    failed: Vec<PoolImportFailure>,
    cancelled: bool,
    #[serde(rename = "elapsedMs")]
    elapsed_ms: u64,
}

#[derive(Serialize, Clone)]
struct ImportError {
    error: String,
}

enum WorkItem {
    File(PathBuf),
    ZipEntry { archive: PathBuf, index: usize, name: String },
}

struct LoadedItem {
    file_name: String,
    xml: Result<String, String>,
}

struct ParsedItem {
    file_name: String,
    result: Result<(crate::eta_xml::EtaInvoice, String, String), String>,
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string())
}

fn is_xml_name(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".xml")
}

fn collect_dir(dir: &Path, out: &mut Vec<WorkItem>) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    let mut children: Vec<PathBuf> = read.filter_map(|e| e.ok().map(|x| x.path())).collect();
    children.sort();
    for child in children {
        if child.is_dir() {
            collect_dir(&child, out);
        } else if is_xml_name(&name_of(&child)) {
            out.push(WorkItem::File(child));
        }
    }
}

fn expand_paths(paths: &[String]) -> Result<(Vec<WorkItem>, Vec<PoolImportFailure>), String> {
    let mut items = Vec::new();
    let mut failures = Vec::new();
    for raw in paths {
        let p = PathBuf::from(raw);
        if p.is_dir() {
            collect_dir(&p, &mut items);
        } else if p.is_file() {
            let name = name_of(&p);
            if name.to_ascii_lowercase().ends_with(".zip") {
                match std::fs::File::open(&p).map(zip::ZipArchive::new) {
                    Ok(Ok(mut archive)) => {
                        for i in 0..archive.len() {
                            match archive.by_index_raw(i) {
                                Ok(entry) => {
                                    if !entry.is_dir() && is_xml_name(entry.name()) {
                                        items.push(WorkItem::ZipEntry {
                                            archive: p.clone(),
                                            index: i,
                                            name: entry.name().to_string(),
                                        });
                                    }
                                }
                                Err(e) => failures.push(PoolImportFailure {
                                    file: name.clone(),
                                    error: format!("zip entry {}: {}", i, e),
                                }),
                            }
                        }
                    }
                    Ok(Err(e)) => failures.push(PoolImportFailure { file: name, error: e.to_string() }),
                    Err(e) => failures.push(PoolImportFailure { file: name, error: e.to_string() }),
                }
            } else if is_xml_name(&name) {
                items.push(WorkItem::File(p));
            } else {
                failures.push(PoolImportFailure { file: name, error: "not an XML file".to_string() });
            }
        } else {
            failures.push(PoolImportFailure { file: raw.clone(), error: "path not found".to_string() });
        }
    }
    Ok((items, failures))
}

fn base_file_name(name: &str) -> String {
    Path::new(name)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| name.to_string())
}

fn uuid_from_file_name(name: &str) -> Option<String> {
    let base = base_file_name(name);
    let stem = Path::new(&base).file_stem()?.to_string_lossy().to_string();
    stem.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| t.len() >= 20)
        .max_by_key(|t| t.len())
        .map(|t| t.to_string())
}

fn load_chunk(items: &[WorkItem]) -> Vec<LoadedItem> {
    let mut loaded: Vec<LoadedItem> = Vec::with_capacity(items.len());
    let mut archive_groups: BTreeMap<String, Vec<(usize, usize, String)>> = BTreeMap::new();
    for (i, item) in items.iter().enumerate() {
        match item {
            WorkItem::File(path) => {
                let file_name = name_of(path);
                let xml = std::fs::read_to_string(path)
                    .map_err(|e| format!("read failed: {}", e));
                loaded.push(LoadedItem { file_name, xml });
            }
            WorkItem::ZipEntry { archive, index, name } => {
                loaded.push(LoadedItem { file_name: base_file_name(name), xml: Err(String::new()) });
                archive_groups
                    .entry(archive.to_string_lossy().to_string())
                    .or_default()
                    .push((i, *index, base_file_name(name)));
            }
        }
    }
    for (archive_path, entries) in archive_groups {
        let mut archive = match std::fs::File::open(&archive_path)
            .ok()
            .and_then(|f| zip::ZipArchive::new(f).ok())
        {
            Some(a) => a,
            None => {
                for (slot, _, name) in entries {
                    loaded[slot].xml = Err(format!("cannot open archive: {}", archive_path));
                    loaded[slot].file_name = name;
                }
                continue;
            }
        };
        for (slot, index, name) in entries {
            use std::io::Read;
            let result = match archive.by_index(index) {
                Ok(mut entry) => {
                    let mut buf = Vec::with_capacity(entry.size().min(4 * 1024 * 1024) as usize);
                    match entry.read_to_end(&mut buf) {
                        Ok(_) => String::from_utf8(buf).map_err(|_| "invalid UTF-8 in XML".to_string()),
                        Err(e) => Err(format!("zip read failed: {}", e)),
                    }
                }
                Err(e) => Err(format!("zip entry failed: {}", e)),
            };
            loaded[slot].xml = result;
            loaded[slot].file_name = base_file_name(&name);
        }
    }
    loaded
}

fn parse_chunk(loaded: Vec<LoadedItem>) -> Vec<ParsedItem> {
    if loaded.is_empty() { return Vec::new(); }
    let threads = PARSE_THREADS.min(loaded.len()).max(1);
    let chunk_len = (loaded.len() + threads - 1) / threads;
    std::thread::scope(|scope| {
        let handles: Vec<_> = loaded
            .chunks(chunk_len)
            .map(|slice| {
                scope.spawn(move || {
                    // `loaded` is owned by this closure; chunks borrow it. We
                    // move each item by cloning the XML would be wasteful, so
                    // parse directly from references below.
                    slice.iter().map(|it| {
                        let file_name = it.file_name.clone();
                        match &it.xml {
                            Err(e) => ParsedItem { file_name, result: Err(e.clone()) },
                            Ok(xml) => {
                                let parsed = crate::eta_xml::parse_eta_xml(xml).map(|mut inv| {
                                    if inv.uuid.is_empty() || inv.invoice_id.is_empty() {
                                        if let Some(token) = uuid_from_file_name(&file_name) {
                                            if inv.uuid.is_empty() { inv.uuid = token.clone(); }
                                            if inv.invoice_id.is_empty() { inv.invoice_id = token; }
                                        }
                                    }
                                    (inv, xml.clone(), file_name.clone())
                                });
                                ParsedItem { file_name, result: parsed }
                            }
                        }
                    }).collect::<Vec<_>>()
                })
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    })
}

fn open_worker_connection(db_path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    conn.busy_timeout(Duration::from_secs(30)).map_err(|e| e.to_string())?;
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    Ok(conn)
}

fn run_import(app: tauri::AppHandle, db_path: PathBuf, paths: Vec<String>) {
    let started = Instant::now();
    let total: usize;
    let mut processed = 0usize;
    let mut inserted = 0usize;
    let mut updated = 0usize;
    let mut credit_notes = 0usize;
    let mut failed_count = 0usize;
    let mut failures: Vec<PoolImportFailure> = Vec::new();
    let mut last_progress = Instant::now() - Duration::from_secs(1);
    let phase = "saving".to_string();
    let mut cancelled = false;

    let emit_progress = |processed: usize, total: usize, file: &str, imported: usize, failed: usize, phase: &str, force: bool| {
        let _ = force;
        let _ = app.emit("pool-import-progress", ImportProgress {
            processed,
            total,
            file: file.to_string(),
            imported,
            failed,
            phase: phase.to_string(),
        });
    };

    let (items, mut expand_failures) = match expand_paths(&paths) {
        Ok(x) => x,
        Err(e) => {
            let _ = app.emit("pool-import-error", ImportError { error: e });
            return;
        }
    };
    total = items.len();
    failed_count += expand_failures.len();
    failures.append(&mut expand_failures);
    emit_progress(0, total, "", 0, failed_count, "scanning", true);

    let conn = match open_worker_connection(&db_path) {
        Ok(c) => c,
        Err(e) => {
            let _ = app.emit("pool-import-error", ImportError { error: e });
            return;
        }
    };

    for chunk in items.chunks(BATCH_SIZE) {
        if IMPORT_CANCEL.load(Ordering::Relaxed) {
            cancelled = true;
            break;
        }
        let loaded = load_chunk(chunk);
        let parsed = parse_chunk(loaded);
        let begin = conn.execute_batch("BEGIN IMMEDIATE");
        if let Err(e) = begin {
            failed_count += parsed.len();
            for p in &parsed {
                if failures.len() < 200 {
                    failures.push(PoolImportFailure { file: p.file_name.clone(), error: format!("db begin: {}", e) });
                }
            }
            processed += parsed.len();
            emit_progress(processed, total, "", inserted + updated, failed_count, &phase, false);
            continue;
        }
        let mut batch_inserted = 0usize;
        let mut batch_updated = 0usize;
        let mut batch_credit = 0usize;
        for p in parsed {
            match p.result {
                Err(e) => {
                    failed_count += 1;
                    if failures.len() < 200 {
                        failures.push(PoolImportFailure { file: p.file_name, error: e });
                    }
                }
                Ok((inv, raw_xml, file_name)) => {
                    let is_credit = crate::eta_xml::normalize_doc_kind(&inv.invoice_type_code) == "C";
                    match crate::history::add_to_pool(&conn, &inv, &raw_xml, &file_name) {
                        Ok(crate::history::PoolAddOutcome::Inserted(_)) => {
                            batch_inserted += 1;
                            if is_credit { batch_credit += 1; }
                        }
                        Ok(crate::history::PoolAddOutcome::Updated(_)) => {
                            batch_updated += 1;
                            if is_credit { batch_credit += 1; }
                        }
                        Err(e) => {
                            failed_count += 1;
                            if failures.len() < 200 {
                                failures.push(PoolImportFailure { file: file_name, error: e });
                            }
                        }
                    }
                }
            }
            processed += 1;
            let now = Instant::now();
            if now.duration_since(last_progress) >= Duration::from_millis(120) {
                last_progress = now;
                emit_progress(processed, total, "", inserted + updated + batch_inserted + batch_updated, failed_count, &phase, false);
            }
            if IMPORT_CANCEL.load(Ordering::Relaxed) {
                cancelled = true;
                break;
            }
        }
        match conn.execute_batch("COMMIT") {
            Ok(_) => {
                inserted += batch_inserted;
                updated += batch_updated;
                credit_notes += batch_credit;
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                let lost = batch_inserted + batch_updated;
                failed_count += lost;
                if failures.len() < 200 {
                    failures.push(PoolImportFailure { file: "batch".to_string(), error: format!("db commit failed: {}", e) });
                }
            }
        }
        let file = chunk.first().map(|it| match it {
            WorkItem::File(p) => name_of(p),
            WorkItem::ZipEntry { name, .. } => base_file_name(name),
        }).unwrap_or_default();
        emit_progress(processed, total, &file, inserted + updated, failed_count, &phase, false);
        if cancelled { break; }
    }

    let _ = app.emit("pool-import-complete", ImportComplete {
        imported: inserted + updated,
        inserted,
        updated,
        credit_notes,
        failed_count,
        failed: failures,
        cancelled,
        elapsed_ms: started.elapsed().as_millis() as u64,
    });
}

#[tauri::command]
pub fn start_pool_import(app: tauri::AppHandle, paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() { return Err("No files to import".to_string()); }
    if IMPORT_RUNNING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return Err("An import is already running".to_string());
    }
    IMPORT_CANCEL.store(false, Ordering::SeqCst);
    let db_path = app.path().app_data_dir().map_err(|e| e.to_string())?.join("history.db");
    let app_clone = app.clone();
    std::thread::Builder::new()
        .name("pool-importer".to_string())
        .spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                run_import(app_clone.clone(), db_path, paths);
            }));
            if result.is_err() {
                let _ = app_clone.emit("pool-import-error", ImportError { error: "pool import worker panicked".to_string() });
            }
            IMPORT_RUNNING.store(false, Ordering::SeqCst);
        })
        .map_err(|e| {
            IMPORT_RUNNING.store(false, Ordering::SeqCst);
            e.to_string()
        })?;
    Ok(())
}

#[tauri::command]
pub fn cancel_pool_import() {
    IMPORT_CANCEL.store(true, Ordering::SeqCst);
}
