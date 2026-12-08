//! Read bank statement XLSX files and match debit rows to saved bank documents.
//!
//! The statements contain one sheet per bank account/package. Serial numbers in
//! the "Customer reference" column omit `_` and `-`, and encode the document
//! type as a single letter (I, F, MEP -> M). Matching must also check the debit
//! amount and the account/package so D01 and D01M never cross-match.

use chrono::Datelike;
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Read, Seek};
use zip::ZipArchive;

/// A saved document offered to the matcher by the frontend (local or cloud).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BankPayDoc {
    pub id: String,
    pub label: String,
    pub serial: String,
    pub amount: f64,
    #[serde(default)]
    pub doc_type: String,
    /// Currency the saved document's amounts are expressed in (EGP/USD).
    #[serde(default)]
    pub doc_currency: String,
    /// EGP per USD rate recorded on the document (0 = not recorded).
    #[serde(default)]
    pub fx_rate: f64,
    #[serde(default)]
    pub remote: bool,
}

/// EGP/USD rates seen in the bank statements are around 50–55. A serial match
/// whose amounts differ by a ratio in this band is treated as a foreign-currency
/// document settled in EGP, not as a wrong amount.
const FX_MIN_RATE: f64 = 45.0;
const FX_MAX_RATE: f64 = 60.0;

fn implied_fx_rate(doc_amount: f64, bank_amount: f64) -> Option<f64> {
    if doc_amount <= 0.005 {
        return None;
    }
    let rate = bank_amount / doc_amount;
    if (FX_MIN_RATE..=FX_MAX_RATE).contains(&rate) {
        Some(rate)
    } else {
        None
    }
}

/// Tolerance for an explicitly recorded rate. A user may enter 50.65 while the
/// bank applied 50.6486; 0.5% covers that rounding without accepting a 10x error.
const FX_RATE_TOLERANCE: f64 = 0.005;

fn explicit_fx_amount(doc_amount: f64, fx_rate: f64, bank_amount: f64) -> Option<f64> {
    if doc_amount <= 0.005 || fx_rate <= 0.0 {
        return None;
    }
    let expected = doc_amount * fx_rate;
    let tolerance = 1.0_f64.max(expected * FX_RATE_TOLERANCE);
    if (expected - bank_amount).abs() <= tolerance {
        Some(expected)
    } else {
        None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BankScanRow {
    pub sheet: String,
    pub row: usize,
    pub account: String,
    /// Column R — the bank's own reference, stored on the document when applied.
    pub bank_ref: String,
    /// Column T — the customer reference carrying the app serial.
    pub customer_ref: String,
    pub document_no: String,
    pub value_date: String,
    pub amount: f64,
    pub status: String,
    pub reason: String,
    pub doc_id: String,
    pub doc_remote: bool,
    pub doc_label: String,
    pub doc_serial: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BankScanResult {
    pub rows: Vec<BankScanRow>,
    pub matched: usize,
    pub skipped: usize,
}

fn norm(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .chars()
        .filter(|c| !matches!(c, '_' | '-' | ' '))
        .collect()
}

fn package_of(serial: &str) -> Option<String> {
    let upper = serial.trim().to_uppercase();
    let parts: Vec<&str> = upper
        .split(|c| c == '_' || c == '-' || c == ' ')
        .filter(|p| !p.is_empty())
        .collect();
    let start = if parts.first().copied() == Some("ADT") { 1 } else { 0 };
    parts.get(start).map(|p| p.to_lowercase())
}

/// Serial as it appears in the bank statement: package + type letter + digits.
/// `ADT_D01_MEP-202610-02-005` -> `d01m20261002005`,
/// `ADT_D01M_MEP-202610-02-009` -> `d01mm20261002009`.
fn bank_serial(serial: &str) -> Option<String> {
    let upper = serial.trim().to_uppercase();
    let parts: Vec<&str> = upper
        .split(|c| c == '_' || c == '-' || c == ' ')
        .filter(|p| !p.is_empty())
        .collect();
    let mut i = if parts.first().copied() == Some("ADT") { 1 } else { 0 };
    let package = parts.get(i)?.to_lowercase();
    i += 1;
    let mut out = package;
    if let Some(kind) = parts.get(i) {
        let letter = match *kind {
            "I" => "i",
            "F" => "f",
            "MEP" => "m",
            _ => "",
        };
        if !letter.is_empty() {
            out.push_str(letter);
            i += 1;
        }
    }
    for p in &parts[i..] {
        if p.chars().all(|c| c.is_ascii_digit()) {
            out.push_str(p);
        }
    }
    Some(out)
}

/// Whether a bank row points at a saved document.
///
/// The bank's "Document No." column is authoritative when present: a customer
/// reference alone can be ambiguous, because `D02M20261002010` is used both by
/// the D02/MEP package and by the D02M package. Only fall back to the customer
/// reference when the statement left Document No. empty.
fn serial_matches(cref: &str, dno: &str, serial: &str) -> bool {
    let Some(token) = bank_serial(serial) else { return false; };
    if !dno.is_empty() {
        let serial_norm = norm(serial);
        let dno_base = dno.strip_prefix("adt").unwrap_or(dno);
        let serial_base = serial_norm.strip_prefix("adt").unwrap_or(&serial_norm);
        return dno_base == serial_base;
    }
    cref == token || cref == format!("adt{token}")
}

fn account_package(account: &str) -> Option<String> {
    let upper = account.trim().to_uppercase();
    let parts: Vec<&str> = upper
        .split(|c| c == '_' || c == '-' || c == ' ')
        .filter(|p| !p.is_empty())
        .collect();
    let start = if parts.first().copied() == Some("ADT") { 1 } else { 0 };
    let pkg = parts.get(start).map(|p| p.to_lowercase())?;
    // The HSBC main sheet names its account "ADT MAIN ACCOUNT"; app documents
    // in that package are serialised as ADT00-..., so treat them as adt00.
    if pkg == "main" {
        return Some("adt00".to_string());
    }
    Some(pkg)
}

fn looks_like_doc_ref(customer_ref: &str, document_no: &str) -> bool {
    if !document_no.trim().is_empty() {
        return true;
    }
    let r = norm(customer_ref);
    ["t01", "d01m", "d01", "d02m", "d02", "adt00"].iter().any(|p| r.starts_with(p))
}

fn normalize_date(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if s.contains('/') {
        let bits: Vec<&str> = s.split('/').collect();
        if bits.len() == 3 {
            let d = bits[0].parse::<u32>().unwrap_or(0);
            let m = bits[1].parse::<u32>().unwrap_or(0);
            let y = bits[2].parse::<u32>().unwrap_or(0);
            if d > 0 && m > 0 && y > 1900 {
                return format!("{:04}-{:02}-{:02}", y, m, d);
            }
        }
    }
    if let Ok(serial) = s.parse::<i64>() {
        if (30000..80000).contains(&serial) {
            if let Some(date) = chrono::NaiveDate::from_num_days_from_ce_opt((serial + 693_594) as i32) {
                return format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day());
            }
        }
    }
    s.to_string()
}

fn shared_strings(archive: &mut ZipArchive<impl Read + Seek>) -> Result<Vec<String>, String> {
    let mut xml = archive
        .by_name("xl/sharedStrings.xml")
        .map_err(|e| format!("sharedStrings.xml missing: {e}"))?;
    let mut text = String::new();
    xml.read_to_string(&mut text).map_err(|e| e.to_string())?;
    let mut reader = Reader::from_str(&text);
    reader.config_mut().trim_text(true);
    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_t = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) if e.name().as_ref() == b"si" => current.clear(),
            Ok(Event::Start(e)) if e.name().as_ref() == b"t" => in_t = true,
            Ok(Event::Text(e)) if in_t => current.push_str(&e.unescape().unwrap_or_default()),
            Ok(Event::End(e)) if e.name().as_ref() == b"t" => in_t = false,
            Ok(Event::End(e)) if e.name().as_ref() == b"si" => out.push(current.clone()),
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("malformed sharedStrings.xml: {e}")),
            _ => {}
        }
    }
    Ok(out)
}

fn sheet_rows(
    archive: &mut ZipArchive<impl Read + Seek>,
    path: &str,
    strings: &[String],
) -> Result<Vec<BTreeMap<String, String>>, String> {
    let mut xml = archive.by_name(path).map_err(|e| e.to_string())?;
    let mut text = String::new();
    xml.read_to_string(&mut text).map_err(|e| e.to_string())?;
    let mut reader = Reader::from_str(&text);
    reader.config_mut().trim_text(true);
    let mut rows = Vec::new();
    let mut row: BTreeMap<String, String> = BTreeMap::new();
    let mut cell_ref = String::new();
    let mut cell_type = String::new();
    let mut cell_value = String::new();
    let mut in_v = false;
    let mut in_t = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) if e.name().as_ref() == b"row" => row.clear(),
            Ok(Event::Start(e)) if e.name().as_ref() == b"c" => {
                cell_ref = e.attributes().with_checks(false)
                    .filter_map(|a| a.ok())
                    .find(|a| a.key.as_ref() == b"r")
                    .map(|a| String::from_utf8_lossy(&a.value).into_owned())
                    .unwrap_or_default();
                cell_type = e.attributes().with_checks(false)
                    .filter_map(|a| a.ok())
                    .find(|a| a.key.as_ref() == b"t")
                    .map(|a| String::from_utf8_lossy(&a.value).into_owned())
                    .unwrap_or_default();
                cell_value.clear();
            }
            Ok(Event::Start(e)) if e.name().as_ref() == b"v" => in_v = true,
            Ok(Event::Text(e)) if in_v => cell_value.push_str(&e.unescape().unwrap_or_default()),
            Ok(Event::End(e)) if e.name().as_ref() == b"v" => in_v = false,
            Ok(Event::Start(e)) if e.name().as_ref() == b"t" && cell_type == "inlineStr" => in_t = true,
            Ok(Event::Text(e)) if in_t => cell_value.push_str(&e.unescape().unwrap_or_default()),
            Ok(Event::End(e)) if e.name().as_ref() == b"t" => in_t = false,
            Ok(Event::End(e)) if e.name().as_ref() == b"c" => {
                let col: String = cell_ref.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
                if !col.is_empty() {
                    let value = if cell_type == "s" {
                        cell_value.parse::<usize>().ok()
                            .and_then(|i| strings.get(i).cloned())
                            .unwrap_or_default()
                    } else {
                        cell_value.clone()
                    };
                    row.insert(col, value);
                }
            }
            Ok(Event::End(e)) if e.name().as_ref() == b"row" => rows.push(row.clone()),
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("malformed sheet {path}: {e}")),
            _ => {}
        }
    }
    Ok(rows)
}

fn sheet_names(archive: &mut ZipArchive<impl Read + Seek>) -> Result<Vec<String>, String> {
    let mut xml = archive.by_name("xl/workbook.xml").map_err(|e| e.to_string())?;
    let mut text = String::new();
    xml.read_to_string(&mut text).map_err(|e| e.to_string())?;
    let mut reader = Reader::from_str(&text);
    reader.config_mut().trim_text(true);
    let mut names = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Empty(e)) if e.name().as_ref() == b"sheet" => {
                let name = e.attributes().with_checks(false)
                    .filter_map(|a| a.ok())
                    .find(|a| a.key.as_ref() == b"name")
                    .map(|a| String::from_utf8_lossy(&a.value).into_owned())
                    .unwrap_or_default();
                if !name.is_empty() { names.push(name); }
            }
            Ok(Event::Start(e)) if e.name().as_ref() == b"sheet" => {
                let name = e.attributes().with_checks(false)
                    .filter_map(|a| a.ok())
                    .find(|a| a.key.as_ref() == b"name")
                    .map(|a| String::from_utf8_lossy(&a.value).into_owned())
                    .unwrap_or_default();
                if !name.is_empty() { names.push(name); }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("malformed workbook.xml: {e}")),
            _ => {}
        }
    }
    Ok(names)
}

/// Scan a bank statement and return a review list. Documents are supplied by
/// the frontend so cloud-only snapshots are included too.
pub fn scan_bank_statement(path: &str, docs: &[BankPayDoc]) -> Result<BankScanResult, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("Could not open bank sheet: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("Not a valid .xlsx file: {e}"))?;
    let strings = shared_strings(&mut archive).unwrap_or_default();
    let names = sheet_names(&mut archive)?;
    let mut rows = Vec::new();
    for (idx, name) in names.iter().enumerate() {
        let sheet_path = format!("xl/worksheets/sheet{}.xml", idx + 1);
        if !archive.file_names().any(|n| n == sheet_path) {
            continue;
        }
        let sheet_rows = sheet_rows(&mut archive, &sheet_path, &strings)?;
        for (i, cells) in sheet_rows.iter().enumerate().skip(1) {
            let get = |col: &str| cells.get(col).cloned().unwrap_or_default();
            let account = get("A");
            let bank_ref = get("R");
            let customer_ref = get("T");
            let document_no = get("AB");
            let value_date = normalize_date(&get("V"));
            let amount = get("X").trim().parse::<f64>().unwrap_or(0.0).abs();
            if amount <= 0.005 || !looks_like_doc_ref(&customer_ref, &document_no) {
                continue;
            }
            let cref = norm(&customer_ref);
            let dno = norm(&document_no);
            let acct_pkg = account_package(&account);
            let mut exact: Option<&BankPayDoc> = None;
            let mut explicit: Option<(&BankPayDoc, f64, f64)> = None;
            let mut fx: Option<(&BankPayDoc, f64)> = None;
            for doc in docs {
                if doc.doc_type == "import" || doc.amount <= 0.005 { continue; }
                if !serial_matches(&cref, &dno, &doc.serial) { continue; }
                if let (Some(a), Some(p)) = (acct_pkg.as_ref(), package_of(&doc.serial)) {
                    if a != &p { continue; }
                }
                if (doc.amount - amount).abs() <= 0.02 {
                    exact = Some(doc);
                    break;
                }
                // A rate entered on the document is deterministic: when it is
                // present it must explain the debit, so do not fall back to the
                // loose 45–60 auto-detection band.
                if doc.doc_currency.trim().eq_ignore_ascii_case("USD") && doc.fx_rate > 0.0 {
                    if let Some(expected) = explicit_fx_amount(doc.amount, doc.fx_rate, amount) {
                        explicit = Some((doc, doc.fx_rate, expected));
                        break;
                    }
                    continue;
                }
                if fx.is_none() {
                    if let Some(rate) = implied_fx_rate(doc.amount, amount) {
                        fx = Some((doc, rate));
                    }
                }
            }
            let best = exact
                .map(|d| (d, "Serial and debit amount match".to_string()))
                .or_else(|| explicit.map(|(d, rate, expected)| {
                    let cur = if d.doc_currency.trim().is_empty() {
                        "doc".to_string()
                    } else {
                        d.doc_currency.trim().to_uppercase()
                    };
                    (
                        d,
                        format!(
                            "Serial matched; document exchange rate {:.4} EGP/USD ({} {:.2} = EGP {:.2})",
                            rate, cur, d.amount, expected
                        ),
                    )
                }))
                .or_else(|| fx.map(|(d, rate)| {
                    let cur = if d.doc_currency.trim().is_empty() {
                        "doc".to_string()
                    } else {
                        d.doc_currency.trim().to_uppercase()
                    };
                    (
                        d,
                        format!(
                            "Serial matched; EGP/USD FX match at implied rate {:.2} ({} {:.2})",
                            rate, cur, d.amount
                        ),
                    )
                }));
            let (doc_id, doc_remote, doc_label, doc_serial, status, reason) = match best {
                Some((d, why)) => (d.id.clone(), d.remote, d.label.clone(), d.serial.clone(), "matched".to_string(), why),
                None => {
                    let serial_only = docs.iter().any(|d| {
                        d.doc_type != "import" && serial_matches(&cref, &dno, &d.serial)
                    });
                    let why = if serial_only {
                        "Serial matched but debit amount did not".to_string()
                    } else {
                        "No saved document with this serial and debit amount".to_string()
                    };
                    (String::new(), false, String::new(), String::new(), "skipped".to_string(), why)
                }
            };
            rows.push(BankScanRow {
                sheet: name.clone(), row: i + 1, account, bank_ref, customer_ref,
                document_no, value_date, amount, status, reason, doc_id, doc_remote, doc_label, doc_serial,
            });
        }
    }
    let matched = rows.iter().filter(|r| r.status == "matched").count();
    let skipped = rows.len() - matched;
    Ok(BankScanResult { rows, matched, skipped })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serial_forms_match_the_bank_convention() {
        assert_eq!(bank_serial("ADT_T01-202611-02-023").as_deref(), Some("t0120261102023"));
        assert_eq!(bank_serial("ADT_T01_I-202610-02-013").as_deref(), Some("t01i20261002013"));
        assert_eq!(bank_serial("ADT_D01_MEP-202610-02-005").as_deref(), Some("d01m20261002005"));
        assert_eq!(bank_serial("ADT_D01M_MEP-202610-02-009").as_deref(), Some("d01mm20261002009"));
        assert_eq!(bank_serial("ADT_D02M_F-202610-02-008").as_deref(), Some("d02mf20261002008"));
        assert_eq!(package_of("ADT_D01M_MEP-202610-02-009").as_deref(), Some("d01m"));
        assert_eq!(account_package("ADT D01M").as_deref(), Some("d01m"));
        // The main HSBC sheet names its account "ADT MAIN ACCOUNT"; its docs
        // use the ADT00 package.
        assert_eq!(account_package("ADT MAIN ACCOUNT").as_deref(), Some("adt00"));
        assert_eq!(package_of("ADT00-202610-02-023").as_deref(), Some("adt00"));
        assert_eq!(bank_serial("ADT00-202609-02-112").as_deref(), Some("adt0020260902112"));
    }

    #[test]
    fn document_no_wins_over_an_ambiguous_customer_reference() {
        // The D02 sheet row for D02/MEP uses customer ref D02M20261002010,
        // while the D02M sheet uses the same customer ref for a different
        // document. Document No. must decide which doc the row belongs to.
        let cref = "d02m20261002010";
        assert!(serial_matches(cref, "adtd02mep20261002010", "ADT_D02_MEP-202610-02-010"));
        assert!(!serial_matches(cref, "adtd02mep20261002010", "ADT_D02M-202610-02-010"));
        // The reverse collision must not happen either.
        assert!(!serial_matches(cref, "adtd02m20261002010", "ADT_D02_MEP-202610-02-010"));
        // Without Document No. the customer reference still needs to work.
        assert!(serial_matches(cref, "", "ADT_D02M-202610-02-010"));
    }

    #[test]
    fn d02_sheet_row_with_d02mep_document_no_is_not_matched_to_d02m_doc() {
        let path = format!(
            "{}/Downloads/Bank Statement-Updated up to the 25th-NOV.xlsx",
            std::env::var("HOME").unwrap_or_default()
        );
        let docs = vec![BankPayDoc {
            id: "d02m".into(), label: "ADT_D02M-202610-02-010".into(),
            serial: "ADT_D02M-202610-02-010".into(), amount: 50_692.56,
            doc_type: "bank".into(), doc_currency: "EGP".into(), fx_rate: 0.0, remote: false,
        }];
        if let Ok(result) = scan_bank_statement(&path, &docs) {
            let row = result.rows.iter()
                .find(|r| r.sheet == "BANK D02-904" && r.row == 48)
                .expect("D02 row 48 should be scanned");
            assert_eq!(row.document_no, "ADT_D02_MEP-202610-02-010");
            assert_eq!(row.status, "skipped");
            assert_eq!(row.reason, "No saved document with this serial and debit amount");
        }
    }

    #[test]
    fn main_account_rows_match_adt00_documents() {
        let path = format!(
            "{}/Downloads/Bank Statement-Updated up to the 25th-NOV.xlsx",
            std::env::var("HOME").unwrap_or_default()
        );
        let docs = vec![BankPayDoc {
            id: "main".into(), label: "ADT00-202609-02-112".into(),
            serial: "ADT00-202609-02-112".into(), amount: 9_310_787.1,
            doc_type: "bank".into(), doc_currency: "EGP".into(), fx_rate: 0.0, remote: false,
        }];
        if let Ok(result) = scan_bank_statement(&path, &docs) {
            assert!(
                result.rows.iter().any(|r| r.doc_id == "main" && r.status == "matched"),
                "ADT MAIN ACCOUNT row should match ADT00 document: {:#?}",
                result.rows.iter().filter(|r| r.sheet == "Bank HSBC Egypt 900").take(30).collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn d01_and_d01m_do_not_cross_match() {
        let docs = vec![BankPayDoc {
            id: "1".into(), label: "ADT_D01_MEP-202610-02-005".into(),
            serial: "ADT_D01_MEP-202610-02-005".into(), amount: 2_700_200.0,
            doc_type: "bank".into(), doc_currency: "EGP".into(), fx_rate: 0.0, remote: false,
        }];
        let result = scan_bank_statement(
            "/home/omar/Downloads/Bank Statement-Updated up to the 25th-NOV.xlsx", &docs,
        ).unwrap();
        // The D01M sheet row with the same tail must not be matched to D01.
        assert!(result.rows.iter().all(|r| r.sheet != "BANK D01M-903" || r.status != "matched"));
    }

    #[test]
    fn implied_rate_detects_usd_settled_in_egp() {
        assert_eq!(
            implied_fx_rate(134_341.51, 6_804_209.40).map(|r| (r * 100.0).round() / 100.0),
            Some(50.65)
        );
        // A ten-times data-entry error must not be mistaken for FX.
        assert!(implied_fx_rate(111_076.14, 1_110_706.14).is_none());
        assert!(implied_fx_rate(0.0, 100.0).is_none());
    }

    #[test]
    fn usd_document_matches_at_implied_fx_rate() {
        let path = format!(
            "{}/Downloads/Bank Statement-Updated up to the 25th-NOV.xlsx",
            std::env::var("HOME").unwrap_or_default()
        );
        let docs = vec![BankPayDoc {
            id: "usd".into(), label: "ADT00-202611-02-043".into(),
            serial: "ADT00-202611-02-043".into(), amount: 134_341.51,
            doc_type: "bank".into(), doc_currency: "USD".into(), fx_rate: 0.0, remote: false,
        }];
        if let Ok(result) = scan_bank_statement(&path, &docs) {
            let row = result.rows.iter().find(|r| r.doc_id == "usd")
                .expect("USD document should match its EGP bank debit");
            assert_eq!(row.status, "matched");
            assert!(row.reason.contains("FX match"), "reason was {}", row.reason);
        }
    }

    #[test]
    fn matches_real_statement_rows_by_serial_and_amount() {
        let docs = vec![
            BankPayDoc {
                id: "1".into(), label: "ADT_D01_MEP-202610-02-005".into(),
                serial: "ADT_D01_MEP-202610-02-005".into(), amount: 2_700_200.0,
                doc_type: "bank".into(), doc_currency: "EGP".into(), fx_rate: 0.0, remote: false,
            },
            BankPayDoc {
                id: "2".into(), label: "ADT_D01M_MEP-202610-02-009".into(),
                serial: "ADT_D01M_MEP-202610-02-009".into(), amount: 4_460_089.86,
                doc_type: "bank".into(), doc_currency: "EGP".into(), fx_rate: 0.0, remote: false,
            },
        ];
        let path = format!(
            "{}/Downloads/Bank Statement-Updated up to the 25th-NOV.xlsx",
            std::env::var("HOME").unwrap_or_default()
        );
        let result = scan_bank_statement(&path, &docs);
        // The statement lives outside the repository on this machine; only
        // assert when it is present so the test stays portable.
        if let Ok(result) = result {
            let d1 = result.rows.iter().find(|r| r.doc_id == "1");
            let d2 = result.rows.iter().find(|r| r.doc_id == "2");
            assert!(d1.is_some(), "D01 row should match: {:#?}", result.rows);
            assert!(d2.is_some(), "D01M row should match: {:#?}", result.rows);
        }
    }

    #[test]
    fn explicit_rate_must_explain_the_bank_amount() {
        // 134,341.51 USD at 50.65 = 6,804,397.47; the bank applied its own
        // slightly more precise rate, so a small rounding difference is fine.
        assert!(explicit_fx_amount(134_341.51, 50.65, 6_804_209.40).is_some());
        // A rate that is off by an order of magnitude must not match.
        assert!(explicit_fx_amount(111_076.14, 50.65, 1_110_706.14).is_none());
        assert!(explicit_fx_amount(0.0, 50.65, 100.0).is_none());
        assert!(explicit_fx_amount(100.0, 0.0, 5_000.0).is_none());
    }

    #[test]
    fn usd_document_uses_recorded_exchange_rate() {
        let path = format!(
            "{}/Downloads/Bank Statement-Updated up to the 25th-NOV.xlsx",
            std::env::var("HOME").unwrap_or_default()
        );
        let docs = vec![BankPayDoc {
            id: "usd-rate".into(), label: "ADT00-202611-02-043".into(),
            serial: "ADT00-202611-02-043".into(), amount: 134_341.51,
            doc_type: "bank".into(), doc_currency: "USD".into(), fx_rate: 50.65, remote: false,
        }];
        if let Ok(result) = scan_bank_statement(&path, &docs) {
            let row = result.rows.iter().find(|r| r.doc_id == "usd-rate")
                .expect("recorded rate should match the EGP bank debit");
            assert_eq!(row.status, "matched");
            assert!(
                row.reason.contains("document exchange rate"),
                "reason was {}",
                row.reason
            );
        }
    }
}
