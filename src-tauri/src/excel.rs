use crate::models::{CalcResult, FormData, ImportEntry};
use rust_xlsxwriter::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use regex::Regex;
use std::sync::OnceLock;

/// Document currency of a bank voucher. Older snapshots may not carry the
/// field at all, so treat a blank value as EGP.
fn doc_currency(data: &FormData) -> String {
    let currency = data.doc_currency.trim().to_uppercase();
    if currency.is_empty() { "EGP".into() } else { currency }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryExportRow {
    pub serial: String,
    pub doc_type: String,
    pub seller_tax_id: String,
    pub company: String,
    pub invoices: String,
    pub net_payable: f64,
    pub current_paid: f64,
    pub final_decision: String,
    pub paid: bool,
    #[serde(default)]
    pub bank_ref: String,
}

pub fn export_excel(data: &FormData, computed: &CalcResult, path: &str) -> Result<(), String> {
    let mut workbook = Workbook::new();
    let is_import = data.doc_type == "import";

    // ── Shared formats ──
    let title_fmt = Format::new()
        .set_font_color(Color::White)
        .set_background_color(Color::RGB(0x00529B))
        .set_bold()
        .set_font_size(14);
    let label_fmt = Format::new()
        .set_font_size(10)
        .set_border(FormatBorder::Thin);
    let val_fmt = Format::new()
        .set_font_size(10)
        .set_num_format("#,##0.00")
        .set_border(FormatBorder::Thin);
    let section_fmt = Format::new()
        .set_bold()
        .set_font_size(10)
        .set_border(FormatBorder::Thin)
        .set_background_color(Color::RGB(0xD9E2F3));
    let calc_fmt = Format::new()
        .set_font_size(10)
        .set_num_format("#,##0.00")
        .set_background_color(Color::RGB(0xE2EFDA))
        .set_bold()
        .set_border(FormatBorder::Thin);
    let usd_fmt = Format::new()
        .set_font_size(10)
        .set_num_format("\"$\"#,##0.00")
        .set_background_color(Color::RGB(0xE2EFDA))
        .set_bold()
        .set_border(FormatBorder::Thin);
    let info_fmt = Format::new().set_font_size(10).set_italic();
    let section2_fmt = Format::new()
        .set_bold()
        .set_font_size(11)
        .set_font_color(Color::White)
        .set_background_color(Color::RGB(0x00529B))
        .set_border(FormatBorder::Thin);
    let bold_fmt = Format::new()
        .set_bold()
        .set_font_size(10)
        .set_border(FormatBorder::Thin);
    let normal_fmt = Format::new()
        .set_font_size(10)
        .set_border(FormatBorder::Thin);
    let pass_fmt = Format::new()
        .set_font_size(10)
        .set_font_color(Color::RGB(0x00B050))
        .set_bold()
        .set_border(FormatBorder::Thin);
    let pending_fmt = Format::new()
        .set_font_size(10)
        .set_font_color(Color::RGB(0xED7D31))
        .set_bold()
        .set_border(FormatBorder::Thin);

    // ── Sheet: Settlement Report (bank type only) ──
    if !is_import {
        let sheet1 = workbook.add_worksheet();
        sheet1.set_name("Settlement Report").map_err(|e| e.to_string())?;
        sheet1.set_column_width(0, 8).map_err(|e| e.to_string())?;
        sheet1.set_column_width(1, 55).map_err(|e| e.to_string())?;
        sheet1.set_column_width(2, 25).map_err(|e| e.to_string())?;

        sheet1.merge_range(0, 0, 0, 2, "Vouchify - Payment Voucher Settlement", &title_fmt)
            .map_err(|e| e.to_string())?;
        let fx_info = match data.payment_exchange_rate.trim() {
            "" => String::new(),
            rate => format!("  |  FX: {rate} EGP/USD"),
        };
        sheet1.write_with_format(1, 1, format!("Doc: {}  |  Currency: {}  |  Buyer TAX ID: {}  |  Seller TAX IDs: {}{}", data.doc_serial, doc_currency(data), data.buyer_tax_id, data.seller_tax_ids.join(", "), fx_info), &info_fmt)
            .map_err(|e| e.to_string())?;

        let sections: Vec<(String, String, &str)> = vec![
            ("1".into(), "Initial accumulative supplier settlement amount".into(), "1A"),
            ("".into(), "Current period supplier settlement without VAT".into(), "1B"),
            ("".into(), "Current period other-payables under contract".into(), "1C"),
            ("".into(), "Current period other-deductions under contract".into(), "1D"),
            ("".into(), "Current period VAT of supplier settlement amount".into(), "1E"),
            ("".into(), "Current period settlement incl. VAT".into(), "1G"),
            ("".into(), "Ending accumulative supplier settlement amount".into(), "1F"),
            ("2".into(), "Advance payment under contract".into(), "2A"),
            ("".into(), "Initial deduction from advance payment".into(), "2B"),
            ("".into(), "Current period deduction from advance payment".into(), "2C"),
            ("".into(), "Ending deduction from advance payment".into(), "2D"),
            ("".into(), "Ending balance of advance payment".into(), "2E"),
            ("3".into(), "Ending accumulative amount payable".into(), "3A"),
            ("4".into(), "Initial balance of retention amount".into(), "4A"),
            ("".into(), "Current period retention money to be deducted".into(), "4B"),
            ("".into(), "Current period return of retention money".into(), "4C"),
            ("".into(), "Ending balance of retention money".into(), "4D"),
            ("5".into(), "Initial balance of temporary labour social insurance".into(), "5A"),
            ("".into(), "Current temporary labour to deduct".into(), "5B"),
            ("".into(), "Current return of temporary labour social insurance".into(), "5C"),
            ("".into(), "Ending balance of temporary labour social insurance".into(), "5D"),
            ("6".into(), "Initial accumulative WHT".into(), "6A"),
            ("".into(), "Current period WHT".into(), "6B"),
            ("".into(), "Ending accumulative WHT".into(), "6C"),
            ("".into(), "Settlement incl. VAT minus WHT".into(), "6D"),
            ("8".into(), "Initial other-deductions".into(), "8A"),
            ("".into(), "Current other-deductions".into(), "8B"),
            ("".into(), "Ending accumulative other-deductions".into(), "8C"),
            ("12".into(), "Initial accumulative contract social insurance".into(), "12A"),
            ("".into(), "Current period contract social insurance".into(), "12B"),
            ("".into(), "Ending accumulative contract social insurance".into(), "12C"),
            ("7".into(), "Initial accumulative reality amount paid".into(), "7A"),
            ("".into(), "Initial total accumulative paid amount".into(), "7B"),
            ("9".into(), "Net amount payable".into(), "9A"),
            ("10".into(), "Current period reality amount paid".into(), "10A"),
            ("11".into(), "Ending accumulative reality amount paid".into(), "11A"),
            ("".into(), "Ending total accumulative amount paid".into(), "11B"),
        ];

        let highlighted: BTreeSet<&str> = [
            "1F", "1G", "2D", "2E", "3A", "4D", "5D", "6C", "6D", "8C", "12C", "9A", "11A", "11B",
        ]
        .into_iter()
        .collect();

        let get_val = |key: &str| -> f64 {
            match key {
                "1A" => computed.c_1A,
                "1B" => computed.c_1B,
                "1C" => computed.c_1C,
                "1D" => computed.c_1D,
                "1E" => computed.c_1E,
                "1F" => computed.c_1F,
                "1G" => computed.c_1G,
                "2A" => computed.c_2A,
                "2B" => computed.c_2B,
                "2C" => computed.c_2C,
                "2D" => computed.c_2D,
                "2E" => computed.c_2E,
                "3A" => computed.c_3A,
                "4A" => computed.c_4A,
                "4B" => computed.c_4B,
                "4C" => computed.c_4C,
                "4D" => computed.c_4D,
                "5A" => computed.c_5A,
                "5B" => computed.c_5B,
                "5C" => computed.c_5C,
                "5D" => computed.c_5D,
                "6A" => computed.c_6A,
                "6B" => computed.c_6B,
                "6C" => computed.c_6C,
                "6D" => computed.c_6D,
                "8A" => computed.c_8A,
                "8B" => computed.c_8B,
                "8C" => computed.c_8C,
                "12A" => computed.c_12A,
                "12B" => computed.c_12B,
                "12C" => computed.c_12C,
                "7A" => computed.c_7A,
                "7B" => computed.c_7B,
                "9A" => computed.c_9A,
                "10A" => computed.c_10A,
                "11A" => computed.c_11A,
                "11B" => computed.c_11B,
                _ => 0.0,
            }
        };

        for (i, (sec, desc, key)) in sections.iter().enumerate() {
            let row = (i + 3) as u32;
            if !sec.is_empty() {
                sheet1
                    .write_with_format(row, 0, sec.parse::<i32>().unwrap_or(0), &section_fmt)
                    .map_err(|e| e.to_string())?;
            } else {
                sheet1.write_with_format(row, 0, "", &label_fmt).map_err(|e| e.to_string())?;
            }
            sheet1
                .write_with_format(row, 1, desc.as_str(), &label_fmt)
                .map_err(|e| e.to_string())?;
            let v = get_val(key);
            if highlighted.contains(key) {
                sheet1.write_with_format(row, 2, v, &calc_fmt).map_err(|e| e.to_string())?;
            } else {
                sheet1.write_with_format(row, 2, v, &val_fmt).map_err(|e| e.to_string())?;
            }
        }
    }

    // ── Sheet: Audit Checklist ──
    let sheet2 = workbook.add_worksheet();
    sheet2.set_name("Audit Checklist").map_err(|e| e.to_string())?;
    sheet2.set_column_width(0, 35).map_err(|e| e.to_string())?;
    sheet2.set_column_width(1, 55).map_err(|e| e.to_string())?;
    sheet2.set_column_width(2, 45).map_err(|e| e.to_string())?;

    let mut r = 0u32;

    // Section 1: Document Info
    sheet2
        .write_with_format(r, 0, "Document Information", &section2_fmt)
        .map_err(|e| e.to_string())?;
    r += 1;
    let today_str = chrono::Local::now().format("%Y-%m-%d").to_string();
    let mut doc_items: Vec<(&str, String)> = vec![
        ("Document Serial Number", data.doc_serial.clone()),
        ("Date", today_str),
        ("Doc Type", if is_import { "Import".into() } else { "Bank".into() }),
        ("Document Currency", doc_currency(data)),
        ("Buyer TAX ID", data.buyer_tax_id.clone()),
    ];
    if !data.payment_exchange_rate.trim().is_empty() {
        doc_items.push((
            "Payment Exchange Rate (EGP/USD)",
            data.payment_exchange_rate.trim().to_string(),
        ));
    }
    for (label, val) in &doc_items {
        sheet2
            .write_with_format(r, 0, *label, &bold_fmt)
            .map_err(|e| e.to_string())?;
        sheet2
            .write_with_format(r, 1, val.as_str(), &normal_fmt)
            .map_err(|e| e.to_string())?;
        r += 1;
    }
    // Seller TAX IDs
    sheet2
        .write_with_format(r, 0, "Seller TAX ID(s)", &bold_fmt)
        .map_err(|e| e.to_string())?;
    let mut tax_ids: BTreeSet<&str> = BTreeSet::new();
    for tid in &data.seller_tax_ids {
        if !tid.is_empty() {
            tax_ids.insert(tid.as_str());
        }
    }
    for inv in &data.invoices {
        if !inv.seller_tax_id.is_empty() {
            tax_ids.insert(&inv.seller_tax_id);
        }
    }
    for entry in &data.import_entries {
        if !entry.seller_tax_id.is_empty() {
            tax_ids.insert(&entry.seller_tax_id);
        }
    }
    let tax_str = tax_ids.into_iter().collect::<Vec<_>>().join(", ");
    sheet2
        .write_with_format(r, 1, &tax_str, &normal_fmt)
        .map_err(|e| e.to_string())?;
    r += 2;

    // Section 2: Computed Values (bank type only)
    if !is_import {
        sheet2
            .write_with_format(r, 0, "Computed Values", &section2_fmt)
            .map_err(|e| e.to_string())?;
        r += 1;
        let computed_items: Vec<(&str, f64)> = vec![
            ("Net Amount Payable (9A)", computed.c_9A),
            ("Current Period Paid (10A)", computed.c_10A),
            ("Ending Accumulative Paid (11A)", computed.c_11A),
            ("Ending Total Paid (11B)", computed.c_11B),
        ];
        for (label, val) in &computed_items {
            sheet2
                .write_with_format(r, 0, *label, &bold_fmt)
                .map_err(|e| e.to_string())?;
            sheet2
                .write_with_format(r, 1, *val, &normal_fmt)
                .map_err(|e| e.to_string())?;
            r += 1;
        }
        r += 1;

        // Section 3: Invoice Details (bank type only)
        sheet2
            .write_with_format(r, 0, "Invoice Details", &section2_fmt)
            .map_err(|e| e.to_string())?;
        r += 1;
        sheet2
            .write_with_format(r, 0, "Invoice No", &bold_fmt)
            .map_err(|e| e.to_string())?;
        sheet2
            .write_with_format(r, 1, "Seller TAX ID", &bold_fmt)
            .map_err(|e| e.to_string())?;
        sheet2
            .write_with_format(r, 2, "Amount", &bold_fmt)
            .map_err(|e| e.to_string())?;
        r += 1;
        for inv in &data.invoices {
            sheet2
                .write_with_format(r, 0, &inv.invoice_no, &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet2
                .write_with_format(r, 1, &inv.seller_tax_id, &normal_fmt)
                .map_err(|e| e.to_string())?;
            let amt: f64 = parse_amt(&inv.amount);
            sheet2
                .write_with_format(r, 2, amt, &normal_fmt)
                .map_err(|e| e.to_string())?;
            r += 1;
        }
        r += 1;
    }

    // Section: Verification Checklist
    sheet2
        .write_with_format(r, 0, "Verification Checklist", &section2_fmt)
        .map_err(|e| e.to_string())?;
    r += 1;
    sheet2
        .write_with_format(r, 0, "Check", &bold_fmt)
        .map_err(|e| e.to_string())?;
    sheet2
        .write_with_format(r, 1, "Status", &bold_fmt)
        .map_err(|e| e.to_string())?;
    sheet2
        .write_with_format(r, 2, "Notes", &bold_fmt)
        .map_err(|e| e.to_string())?;
    r += 1;

    // (key, label) pairs that mirror the in-app Verification Checklist.
    let check_items: Vec<(&str, &str)> = if is_import {
        vec![
            ("check_sad", "SAD Customs Declaration"),
            ("check_import_invoice", "Commercial Invoice"),
            ("check_bill_lading", "Bill of Lading"),
            ("check_packing_list", "Packing List"),
            ("check_cert_origin", "Certificate of Origin"),
            ("check_nafeza", "Nafeza Paper"),
            ("check_form_4_6", "Form 4 or 6"),
        ]
    } else {
        let mut v = vec![
            ("check_cover", "Cover & Settlement Check"),
            ("check_invoices", "Invoices Match Amount"),
            ("check_company_name", "Company Name on Cover Matches Invoices"),
            ("check_wht_cert", "WHT-Free Company Provided WHT Certificate"),
        ];
        if !data.remainder_of.trim().is_empty() {
            v.push(("rem_parent", "Parent document exists in history"));
            v.push(("rem_reconcile", "Remainder amount reconciles with parent"));
        }
        v
    };

    let fail_fmt = Format::new()
        .set_font_size(10)
        .set_font_color(Color::RGB(0xDC2626))
        .set_bold()
        .set_border(FormatBorder::Thin);
    let na_fmt = Format::new()
        .set_font_size(10)
        .set_font_color(Color::RGB(0x808080))
        .set_bold()
        .set_border(FormatBorder::Thin);
    let note_fmt = Format::new()
        .set_font_size(9)
        .set_border(FormatBorder::Thin)
        .set_text_wrap();

    for (key, label) in &check_items {
        sheet2
            .write_with_format(r, 0, *label, &normal_fmt)
            .map_err(|e| e.to_string())?;

        let entry = data.checklist.get(*key);
        let state = entry.map(|e| e.s.as_str()).unwrap_or("");
        let legacy = match *key {
            "check_cover" => data.check_cover,
            "check_invoices" => data.check_invoices,
            "check_company_name" => data.check_company_name,
            "check_wht_cert" => data.check_wht_cert,
            "check_sad" => data.check_sad,
            "check_import_invoice" => data.check_import_invoice,
            "check_bill_lading" => data.check_bill_lading,
            "check_packing_list" => data.check_packing_list,
            "check_cert_origin" => data.check_cert_origin,
            "check_nafeza" => data.check_nafeza,
            "check_form_4_6" => data.check_form_4_6,
            _ => false,
        };
        let (status, fmt): (&str, &Format) = match state {
            "pass" => ("✓ Passed", &pass_fmt),
            "fail" => ("✗ Failed", &fail_fmt),
            "na" => ("— N/A", &na_fmt),
            _ => {
                if legacy {
                    ("✓ Passed", &pass_fmt)
                } else {
                    ("⏳ Pending", &pending_fmt)
                }
            }
        };
        sheet2
            .write_with_format(r, 1, status, fmt)
            .map_err(|e| e.to_string())?;

        let note = entry.map(|e| e.n.as_str()).unwrap_or("");
        sheet2
            .write_with_format(r, 2, note, &note_fmt)
            .map_err(|e| e.to_string())?;
        r += 1;
    }
    r += 1;

    // Section: Audit Notes
    sheet2
        .write_with_format(r, 0, "Audit Notes", &section2_fmt)
        .map_err(|e| e.to_string())?;
    r += 1;
    let notes_wrap_fmt = Format::new()
        .set_font_size(10)
        .set_border(FormatBorder::Thin)
        .set_text_wrap();
    sheet2.merge_range(r, 0, r, 1, &data.audit_notes, &notes_wrap_fmt)
        .map_err(|e| e.to_string())?;
    sheet2.set_row_height(r, 80).map_err(|e| e.to_string())?;
    r += 2;

    // Section: Final Decision
    sheet2
        .write_with_format(r, 0, "Final Decision", &section2_fmt)
        .map_err(|e| e.to_string())?;
    r += 1;
    let decision_label = match data.final_decision.as_str() {
        "approve" => "Approved",
        "conditional" => "Conditionally Approved",
        "reject" => "Rejected",
        _ => "Pending",
    };
    let reject_status_fmt = Format::new()
        .set_font_size(10)
        .set_font_color(Color::RGB(0xDC2626))
        .set_bold()
        .set_border(FormatBorder::Thin);
    let decision_fmt: &Format = match data.final_decision.as_str() {
        "approve" => &pass_fmt,
        "conditional" => &pending_fmt,
        "reject" => &reject_status_fmt,
        _ => &normal_fmt,
    };
    sheet2
        .write_with_format(r, 0, "Decision", &bold_fmt)
        .map_err(|e| e.to_string())?;
    sheet2
        .write_with_format(r, 1, decision_label, decision_fmt)
        .map_err(|e| e.to_string())?;
    r += 1;
    if data.final_decision == "conditional" && !data.conditional_reason.is_empty() {
        sheet2
            .write_with_format(r, 0, "Reason for Conditional Approval", &bold_fmt)
            .map_err(|e| e.to_string())?;
        sheet2
            .write_with_format(r, 1, data.conditional_reason.as_str(), &notes_wrap_fmt)
            .map_err(|e| e.to_string())?;
        sheet2.set_row_height(r, 50).map_err(|e| e.to_string())?;
        r += 1;
    }
    if data.final_decision == "reject" && !data.reject_reason.is_empty() {
        sheet2
            .write_with_format(r, 0, "Reason for Rejection", &bold_fmt)
            .map_err(|e| e.to_string())?;
        sheet2
            .write_with_format(r, 1, data.reject_reason.as_str(), &notes_wrap_fmt)
            .map_err(|e| e.to_string())?;
        sheet2.set_row_height(r, 50).map_err(|e| e.to_string())?;
    }

    // ── Sheet: Import Calculation (import type only) ──
    if is_import {
        let sheet3 = workbook.add_worksheet();
        sheet3.set_name("Import Calculation").map_err(|e| e.to_string())?;
        sheet3.set_column_width(0, 30).map_err(|e| e.to_string())?;
        sheet3.set_column_width(1, 18).map_err(|e| e.to_string())?;
        sheet3.set_column_width(2, 12).map_err(|e| e.to_string())?;
        sheet3.set_column_width(3, 14).map_err(|e| e.to_string())?;
        sheet3.set_column_width(4, 14).map_err(|e| e.to_string())?;
        sheet3.set_column_width(5, 14).map_err(|e| e.to_string())?;
        sheet3.set_column_width(6, 16).map_err(|e| e.to_string())?;
        sheet3.set_column_width(7, 16).map_err(|e| e.to_string())?;
        sheet3.set_column_width(8, 16).map_err(|e| e.to_string())?;
        sheet3.set_column_width(9, 16).map_err(|e| e.to_string())?;
        sheet3.set_column_width(10, 14).map_err(|e| e.to_string())?;

        let mut r3 = 0u32;

        // Title
        sheet3.merge_range(r3, 0, r3, 10, "Vouchify - Import Calculation", &title_fmt)
            .map_err(|e| e.to_string())?;
        r3 += 1;

        // Document info
        sheet3.write_with_format(r3, 0, format!("Doc: {}  |  Type: Import", data.doc_serial), &info_fmt)
            .map_err(|e| e.to_string())?;
        r3 += 2;

        // Section 1: Cost Breakdown
        sheet3.write_with_format(r3, 0, "Cost Breakdown", &section_fmt)
            .map_err(|e| e.to_string())?;
        r3 += 1;
        let commercial_amount = parse_amt(&data.import_commercial_amount);
        let commercial_rate = parse_exchange_rate(&data.import_commercial_rate);
        let commercial_egp = (commercial_amount * commercial_rate * 100.0).round() / 100.0;
        sheet3.write_with_format(r3, 0, "Commercial Invoice Amount", &normal_fmt)
            .map_err(|e| e.to_string())?;
        sheet3.write_with_format(r3, 1, commercial_amount, &val_fmt)
            .map_err(|e| e.to_string())?;
        r3 += 1;
        if !data.import_commercial_rate.is_empty() {
            sheet3.write_with_format(r3, 0, "Commercial Invoice Rate", &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 1, data.import_commercial_rate.as_str(), &normal_fmt)
                .map_err(|e| e.to_string())?;
            r3 += 1;
        }
        sheet3.write_with_format(r3, 0, "Commercial Invoice Amount (after rate)", &normal_fmt)
            .map_err(|e| e.to_string())?;
        sheet3.write_with_format(r3, 1, commercial_egp, &val_fmt)
            .map_err(|e| e.to_string())?;
        r3 += 1;
        for c in &data.import_costs {
            sheet3.write_with_format(r3, 0, if c.name.is_empty() { "Cost".to_string() } else { c.name.clone() }.as_str(), &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 1, parse_amt(&c.amount), &val_fmt)
                .map_err(|e| e.to_string())?;
            r3 += 1;
        }
        sheet3.write_with_format(r3, 0, "Total Costs", &bold_fmt)
            .map_err(|e| e.to_string())?;
        sheet3.write_with_format(r3, 1, computed.import_total_costs, &calc_fmt)
            .map_err(|e| e.to_string())?;
        r3 += 1;
        r3 += 1;

        // Section 2: Service Providers
        sheet3.write_with_format(r3, 0, "Service Providers", &section_fmt)
            .map_err(|e| e.to_string())?;
        r3 += 1;
        let headers_import = ["Service", "Amount", "Rate", "Free WHT", "VAT Rate", "WHT Rate", "Temp Lab",
                              "VAT", "WHT", "Net (+VAT-WHT)", "Total (+VAT)"];
        for (ci, h) in headers_import.iter().enumerate() {
            sheet3.write_with_format(r3, ci as u16, *h, &bold_fmt)
                .map_err(|e| e.to_string())?;
        }
        r3 += 1;

        // EGP/USD split: only lines that count as service providers.
        let mut egp_incl_vat = 0.0f64;
        let mut usd_incl_vat = 0.0f64;
        let mut usd_egp_incl_vat = 0.0f64;
        for entry in &data.import_entries {
            let amt: f64 = parse_amt(&entry.amount);
            let rate_raw: f64 = parse_amt(&entry.rate);
            let rate: f64 = if rate_raw == 0.0 { 1.0 } else { rate_raw };
            let egp_amt = amt * rate;
            let vat_rate: f64 = parse_rate(&entry.vat_rate);
            let vat = (egp_amt * vat_rate / 100.0 * 100.0).round() / 100.0;
            let wht_rate: f64 = parse_rate(&entry.wht_rate);
            let wht = if entry.free_wht { 0.0 } else { (egp_amt * wht_rate / 100.0 * 100.0).round() / 100.0 };
            let net = ((egp_amt + vat - wht) * 100.0).round() / 100.0;
            let total = egp_amt + vat;
            let in_split = import_split_included(entry);
            if in_split {
                if rate_raw != 0.0 {
                    let vat_usd = amt * vat_rate / 100.0;
                    usd_incl_vat += amt + vat_usd;
                    usd_egp_incl_vat += egp_amt + vat;
                } else {
                    egp_incl_vat += amt + vat;
                }
            }
            let code = entry.provider_code.trim();
            let service = entry.service_name.trim();
            let service_label = match (code.is_empty(), service.is_empty()) {
                (true, _) => entry.service_name.clone(),
                (false, true) => code.to_string(),
                (false, false) => format!("{} - {}", code, service),
            };
            sheet3.write_with_format(r3, 0, service_label.as_str(), &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 1, amt, &val_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 2, if rate == 1.0 && entry.rate.is_empty() { "" } else { &entry.rate }, &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 3, if entry.free_wht { "Yes" } else { "No" }, &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 4, entry.vat_rate.as_str(), &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 5, entry.wht_rate.as_str(), &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 6, if entry.temp_labour { "Yes" } else { "" }, &normal_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 7, vat, &val_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 8, wht, &val_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 9, net, &calc_fmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 10, total, &calc_fmt)
                .map_err(|e| e.to_string())?;
            r3 += 1;
        }
        r3 += 1;

        // Section 3: Summary
        sheet3.write_with_format(r3, 0, "Summary", &section_fmt)
            .map_err(|e| e.to_string())?;
        r3 += 1;
        let r2 = |n: f64| (n * 100.0).round() / 100.0;
        let summary_items: Vec<(&str, f64, bool)> = vec![
            ("Total VAT", computed.import_total_vat, false),
            ("Total WHT", computed.import_total_wht, false),
            ("Grand Total (Amount+VAT)", computed.import_grand_total, true),
            ("Grand Total (Amount+VAT) - Temp Labour", computed.import_grand_total - computed.import_temp_labour, true),
            ("Grand Net (Total-WHT)", computed.import_grand_net, true),
            ("Temp Labour (Services × 0.45%)", computed.import_temp_labour, false),
        ];
        // Remember where the "Grand Total - Temp Labour" row is so the EGP/USD
        // panel can line up with it.
        let mut split_row: Option<u32> = None;
        for (label, val, is_bold) in &summary_items {
            if *label == "Grand Total (Amount+VAT) - Temp Labour" {
                split_row = Some(r3);
            }
            let lfmt: &Format = if *is_bold { &bold_fmt } else { &normal_fmt };
            let vfmt: &Format = if *is_bold { &calc_fmt } else { &val_fmt };
            sheet3.write_with_format(r3, 0, *label, lfmt)
                .map_err(|e| e.to_string())?;
            sheet3.write_with_format(r3, 1, *val, vfmt)
                .map_err(|e| e.to_string())?;
            r3 += 1;
        }

        // EGP/USD split panel in columns I:J, starting on the "Grand Total -
        // Temp Labour" row. The label is merged across I:J for readability (only
        // these three rows are merged, so the table's WHT (I) / Net (J) columns
        // are untouched) and the value sits in column K.
        if let Some(top) = split_row {
            let split: [(&str, f64, bool); 3] = [
                ("EGP Amount (Services + VAT)", r2(egp_incl_vat), false),
                ("USD Amount (Services + VAT)", r2(usd_incl_vat), true),
                ("USD Amount in EGP (Services + VAT)", r2(usd_egp_incl_vat), false),
            ];
            for (i, (label, val, is_usd)) in split.iter().enumerate() {
                let row = top + i as u32;
                sheet3.merge_range(row, 8, row, 9, *label, &bold_fmt)
                    .map_err(|e| e.to_string())?;
                let vfmt: &Format = if *is_usd { &usd_fmt } else { &val_fmt };
                sheet3.write_with_format(row, 10, *val, vfmt)
                    .map_err(|e| e.to_string())?;
            }
        }
    }

    workbook.save(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn parse_amt(s: &str) -> f64 {
    s.replace(',', "").parse().unwrap_or(0.0)
}

fn parse_rate(s: &str) -> f64 {
    s.replace('%', "").parse().unwrap_or(0.0)
}

fn parse_exchange_rate(s: &str) -> f64 {
    let v = s.parse::<f64>().unwrap_or(0.0);
    if v == 0.0 { 1.0 } else { v }
}

// ── Import EGP/USD split helpers (mirror the app) ──────────────────────────
// True when the value contains exactly nine digits and nothing but digits,
// whitespace or separators (matches the app's tax-id validation).
fn has_nine_digit_run(s: &str) -> bool {
    let raw = s.trim();
    !raw.is_empty()
        && raw.chars().all(|c| c.is_ascii_digit() || c.is_whitespace() || c == '-')
        && raw.chars().filter(|c| c.is_ascii_digit()).count() == 9
}

// "TAX ID: 123456789" — nine digits somewhere after the words "tax id".
fn has_nine_digit_after_tax_id(name: &str) -> bool {
    let bytes = name.to_lowercase().into_bytes();
    let mut i = 0usize;
    while i + 3 <= bytes.len() {
        if &bytes[i..i + 3] == b"tax" {
            let mut j = i + 3;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() { j += 1; }
            if j + 2 <= bytes.len() && &bytes[j..j + 2] == b"id" {
                let mut k = j + 2;
                let mut count = 0;
                while k < bytes.len() {
                    if bytes[k].is_ascii_digit() {
                        count += 1;
                        if count == 9 && (k + 1 >= bytes.len() || !bytes[k + 1].is_ascii_alphanumeric()) {
                            return true;
                        }
                    } else {
                        count = 0;
                    }
                    k += 1;
                }
                return false;
            }
        }
        i += 1;
    }
    false
}

// Explicit provider code, e.g. "A1", "A 1", "A-1", "A10" -> 'A'.
// Only a letter followed by a 1–2 digit number starting at 1–9 is a code;
// invoice numbers / document references like "S250048" or "A0998463" are not.
fn provider_code_letter(raw: &str) -> Option<char> {
    let compact: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '_' && *c != '.')
        .collect::<String>()
        .to_ascii_uppercase();
    let bytes = compact.as_bytes();
    if bytes.len() < 2 || bytes.len() > 3 {
        return None;
    }
    let letter = bytes[0] as char;
    if !letter.is_ascii_alphabetic() {
        return None;
    }
    if !(b'1'..=b'9').contains(&bytes[1]) {
        return None;
    }
    if bytes.len() == 3 && !bytes[2].is_ascii_digit() {
        return None;
    }
    Some(letter)
}

fn re_provider_code_lead() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"^\s*([A-Za-z])\s*[-_.]?\s*([1-9]\d?)(?:[\s\-–—:.,)]|$)").unwrap())
}

fn re_provider_code_trail() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?:^|[\s\-–—:.,(/])([A-Za-z])\s*[-_.]?\s*([1-9]\d?)\s*\)?\s*$").unwrap())
}

// Legacy provider code stored at the start or end of the service name,
// e.g. "A1 - Transport" / "Transport - A1" / "Transport (B2)".
fn import_code_letter(name: &str) -> Option<char> {
    if let Some(caps) = re_provider_code_lead().captures(name) {
        return caps.get(1).and_then(|m| m.as_str().chars().next()).map(|c| c.to_ascii_uppercase());
    }
    if let Some(caps) = re_provider_code_trail().captures(name) {
        return caps.get(1).and_then(|m| m.as_str().chars().next()).map(|c| c.to_ascii_uppercase());
    }
    None
}

fn import_provider_code_letter(e: &ImportEntry) -> Option<char> {
    provider_code_letter(&e.provider_code).or_else(|| import_code_letter(&e.service_name))
}

// Lines never part of the EGP/USD split, whatever their code or tax id
// (Nafeza, Form 4/6 and the commercial invoice).
fn import_split_excluded_name(name: &str) -> bool {
    let n = name.to_lowercase();
    if n.contains("nafeza") || n.contains("commercial") {
        return true;
    }
    let b = n.as_bytes();
    let mut i = 0usize;
    while i + 4 <= b.len() {
        if &b[i..i + 4] == b"form" {
            let mut j = i + 4;
            while j < b.len() && b[j].is_ascii_whitespace() { j += 1; }
            if j < b.len() && (b[j] == b'4' || b[j] == b'6') {
                return true;
            }
        }
        i += 1;
    }
    false
}

// The hidden stored tax id is only trusted when the entry is actually attached to
// a pool invoice; otherwise it may have been captured from the wrong match.
fn import_entry_has_tax_id(e: &ImportEntry) -> bool {
    if has_nine_digit_after_tax_id(&e.service_name) {
        return true;
    }
    let attached = !e.attached_invoice.is_empty() || !e.attached_uuid.is_empty();
    attached && has_nine_digit_run(&e.seller_tax_id)
}

// Mirror of the app rule: an explicit or legacy A–D provider code includes the
// line; E and above exclude it even with a tax id; Nafeza / Commercial / Form
// 4-6 are always excluded; lines with no code fall back to carrying a tax id.
fn import_split_included(e: &ImportEntry) -> bool {
    if e.exclude_split { return false; }
    if import_split_excluded_name(&e.service_name) {
        return false;
    }
    if let Some(code) = import_provider_code_letter(e) {
        return code <= 'D';
    }
    import_entry_has_tax_id(e)
}

pub fn export_validation_report(
    results: &[crate::eta_xml::ValidationResult],
    path: &str,
) -> Result<(), String> {
    let mut workbook = Workbook::new();

    let title_fmt = Format::new()
        .set_font_color(Color::White)
        .set_background_color(Color::RGB(0xB91C1C))
        .set_bold()
        .set_font_size(14);
    let section_fmt = Format::new()
        .set_bold()
        .set_font_size(11)
        .set_font_color(Color::White)
        .set_background_color(Color::RGB(0xB91C1C))
        .set_border(FormatBorder::Thin);
    let bold_fmt = Format::new()
        .set_bold()
        .set_font_size(10)
        .set_border(FormatBorder::Thin);
    let normal_fmt = Format::new()
        .set_font_size(10)
        .set_border(FormatBorder::Thin);
    let num_fmt = Format::new()
        .set_font_size(10)
        .set_num_format("#,##0.00")
        .set_border(FormatBorder::Thin);
    let ok_fmt = Format::new()
        .set_font_size(10)
        .set_border(FormatBorder::Thin)
        .set_background_color(Color::RGB(0xD1FAE5));
    let err_fmt = Format::new()
        .set_font_size(10)
        .set_border(FormatBorder::Thin)
        .set_background_color(Color::RGB(0xFEE2E2));

    // ── Sheet 1: Summary ──
    let summary = workbook.add_worksheet();
    summary.set_name("Summary").map_err(|e| e.to_string())?;
    for (ci, w) in [
        (0u16, 30u16), (1, 30), (2, 10), (3, 14), (4, 14), (5, 14), (6, 14),
        (7, 26), (8, 12), (9, 12), (10, 12), (11, 14), (12, 12), (13, 20),
    ] {
        summary.set_column_width(ci, w).map_err(|e| e.to_string())?;
    }
    summary.merge_range(0, 0, 0, 13, "ETA Validation Report", &title_fmt)
        .map_err(|e| e.to_string())?;

    let mut r = 2u32;
    let headers = [
        "Invoice ID", "Seller", "Currency", "Net", "VAT", "WHT", "Total",
        "Credit Notes", "Credit Net", "Credit VAT", "Credit WHT", "Effective Total",
        "Status", "Issues",
    ];
    for (ci, h) in headers.iter().enumerate() {
        summary.write_with_format(r, ci as u16, *h, &section_fmt)
            .map_err(|e| e.to_string())?;
    }
    r += 1;

    let mut total_net = 0.0;
    let mut total_vat = 0.0;
    let mut total_wht = 0.0;
    let mut total_grand = 0.0;
    let mut total_credit_net = 0.0;
    let mut total_credit_vat = 0.0;
    let mut total_credit_wht = 0.0;
    let mut total_effective = 0.0;
    for res in results {
        let inv = &res.invoice;
        let errs = res.issues.iter().filter(|i| i.severity == "error").count();
        let warns = res.issues.iter().filter(|i| i.severity == "warning").count();
        let status = if res.is_valid { "PASS" } else if errs == 0 { "WARN" } else { "FAIL" };
        let status_fmt = if res.is_valid { ok_fmt.clone() } else { err_fmt.clone() };
        let issue_summary = format!("{} errors, {} warnings", errs, warns);
        let credit_ids = res.credit_note_ids.join(", ");
        let effective_total = inv.grand_total - res.credit_net - res.credit_vat + res.credit_wht;

        summary.write_with_format(r, 0, &inv.invoice_id, &normal_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 1, &inv.seller_name, &normal_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 2, &inv.currency, &normal_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 3, inv.net_amount, &num_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 4, inv.total_vat, &num_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 5, inv.total_wht, &num_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 6, inv.grand_total, &num_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 7, &credit_ids, &normal_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 8, res.credit_net, &num_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 9, res.credit_vat, &num_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 10, res.credit_wht, &num_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 11, effective_total, &num_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 12, status, &status_fmt).map_err(|e| e.to_string())?;
        summary.write_with_format(r, 13, &issue_summary, &normal_fmt).map_err(|e| e.to_string())?;

        total_net += inv.net_amount;
        total_vat += inv.total_vat;
        total_wht += inv.total_wht;
        total_grand += inv.grand_total;
        total_credit_net += res.credit_net;
        total_credit_vat += res.credit_vat;
        total_credit_wht += res.credit_wht;
        total_effective += effective_total;
        r += 1;
    }
    r += 1;
    summary.write_with_format(r, 2, "TOTAL", &bold_fmt).map_err(|e| e.to_string())?;
    summary.write_with_format(r, 3, total_net, &num_fmt).map_err(|e| e.to_string())?;
    summary.write_with_format(r, 4, total_vat, &num_fmt).map_err(|e| e.to_string())?;
    summary.write_with_format(r, 5, total_wht, &num_fmt).map_err(|e| e.to_string())?;
    summary.write_with_format(r, 6, total_grand, &num_fmt).map_err(|e| e.to_string())?;
    summary.write_with_format(r, 8, total_credit_net, &num_fmt).map_err(|e| e.to_string())?;
    summary.write_with_format(r, 9, total_credit_vat, &num_fmt).map_err(|e| e.to_string())?;
    summary.write_with_format(r, 10, total_credit_wht, &num_fmt).map_err(|e| e.to_string())?;
    summary.write_with_format(r, 11, total_effective, &num_fmt).map_err(|e| e.to_string())?;

    // ── Sheet 2: Issues ──
    let issues = workbook.add_worksheet();
    issues.set_name("Issues").map_err(|e| e.to_string())?;
    for (ci, w) in [(0u16, 30u16), (1, 22), (2, 30), (3, 30), (4, 50), (5, 10)] {
        issues.set_column_width(ci, w).map_err(|e| e.to_string())?;
    }
    issues.merge_range(0, 0, 0, 5, "Validation Issues (details)", &title_fmt)
        .map_err(|e| e.to_string())?;

    let mut ri = 2u32;
    let iheaders = ["Invoice ID", "Field", "XML Value", "Form Value", "Message", "Severity"];
    for (ci, h) in iheaders.iter().enumerate() {
        issues.write_with_format(ri, ci as u16, *h, &section_fmt)
            .map_err(|e| e.to_string())?;
    }
    ri += 1;

    for res in results {
        for issue in &res.issues {
            let sev_fmt = if issue.severity == "error" { err_fmt.clone() } else { ok_fmt.clone() };
            issues.write_with_format(ri, 0, &res.invoice.invoice_id, &normal_fmt).map_err(|e| e.to_string())?;
            issues.write_with_format(ri, 1, &issue.field, &normal_fmt).map_err(|e| e.to_string())?;
            issues.write_with_format(ri, 2, &issue.xml_value, &normal_fmt).map_err(|e| e.to_string())?;
            issues.write_with_format(ri, 3, &issue.form_value, &normal_fmt).map_err(|e| e.to_string())?;
            issues.write_with_format(ri, 4, &issue.message, &normal_fmt).map_err(|e| e.to_string())?;
            issues.write_with_format(ri, 5, &issue.severity, &sev_fmt).map_err(|e| e.to_string())?;
            ri += 1;
        }
    }

    workbook.save(path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn export_history_registry(
    rows: &[HistoryExportRow],
    path: &str,
    only_paid_layout: bool,
) -> Result<(), String> {
    let mut workbook = Workbook::new();
    let mut sorted = rows.to_vec();
    sorted.sort_by(|a, b| a.serial.cmp(&b.serial));

    if only_paid_layout {
        // Compact register for paid documents. The layout is fixed:
        //   B2 = "Date",  C2:E2 merged = export date in DD/MM/YYYY
        //   B3 = "N", C3 = "S.N.", D3 = "Type", E3 = "Bank ref."
        // Row 4 onward carries the numbered documents. "Bank ref." comes from
        // the bank statement row that confirmed the payment.
        let sheet = workbook.add_worksheet();
        sheet.set_name("Paid Documents").map_err(|e| e.to_string())?;
        sheet.set_column_width(0, 3).map_err(|e| e.to_string())?;
        sheet.set_column_width(1, 9).map_err(|e| e.to_string())?;
        sheet.set_column_width(2, 28).map_err(|e| e.to_string())?;
        sheet.set_column_width(3, 12).map_err(|e| e.to_string())?;
        sheet.set_column_width(4, 22).map_err(|e| e.to_string())?;

        let label_fmt = Format::new()
            .set_bold()
            .set_font_size(10)
            .set_border(FormatBorder::Thin)
            .set_align(FormatAlign::Center);
        let header_fmt = Format::new()
            .set_bold()
            .set_font_size(10)
            .set_border(FormatBorder::Thin)
            .set_background_color(Color::RGB(0xD9E2F3))
            .set_align(FormatAlign::Center);
        let date_fmt = Format::new()
            .set_font_size(10)
            .set_border(FormatBorder::Thin)
            .set_align(FormatAlign::Center);
        let center_fmt = Format::new()
            .set_font_size(10)
            .set_border(FormatBorder::Thin)
            .set_align(FormatAlign::Center);
        let text_fmt = Format::new()
            .set_font_size(10)
            .set_border(FormatBorder::Thin);

        let export_date = chrono::Local::now().format("%d/%m/%Y").to_string();
        sheet.write_with_format(1, 1, "Date", &label_fmt).map_err(|e| e.to_string())?;
        sheet.merge_range(1, 2, 1, 4, export_date.as_str(), &date_fmt)
            .map_err(|e| e.to_string())?;
        sheet.write_with_format(2, 1, "N", &header_fmt).map_err(|e| e.to_string())?;
        sheet.write_with_format(2, 2, "S.N.", &header_fmt).map_err(|e| e.to_string())?;
        sheet.write_with_format(2, 3, "Type", &header_fmt).map_err(|e| e.to_string())?;
        sheet.write_with_format(2, 4, "Bank ref.", &header_fmt).map_err(|e| e.to_string())?;

        for (i, row) in sorted.iter().enumerate() {
            let r = 3 + i as u32;
            sheet.write_with_format(r, 1, (i + 1) as u32, &center_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 2, row.serial.as_str(), &text_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 3, if row.doc_type == "import" { "Import" } else { "Bank" }, &center_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 4, row.bank_ref.as_str(), &text_fmt).map_err(|e| e.to_string())?;
        }
    } else {
        let title_fmt = Format::new()
            .set_font_color(Color::White)
            .set_background_color(Color::RGB(0x00529B))
            .set_bold()
            .set_font_size(14);
        let section_fmt = Format::new()
            .set_bold()
            .set_font_size(11)
            .set_font_color(Color::White)
            .set_background_color(Color::RGB(0x00529B))
            .set_border(FormatBorder::Thin);
        let normal_fmt = Format::new()
            .set_font_size(10)
            .set_border(FormatBorder::Thin)
            .set_text_wrap();
        let money_fmt = Format::new()
            .set_font_size(10)
            .set_num_format("#,##0.00")
            .set_border(FormatBorder::Thin);

        let sheet = workbook.add_worksheet();
        sheet.set_name("History").map_err(|e| e.to_string())?;
        sheet.set_column_width(0, 30).map_err(|e| e.to_string())?;
        sheet.set_column_width(1, 10).map_err(|e| e.to_string())?;
        sheet.set_column_width(2, 22).map_err(|e| e.to_string())?;
        sheet.set_column_width(3, 30).map_err(|e| e.to_string())?;
        sheet.set_column_width(4, 40).map_err(|e| e.to_string())?;
        sheet.set_column_width(5, 18).map_err(|e| e.to_string())?;
        sheet.set_column_width(6, 18).map_err(|e| e.to_string())?;

        sheet.merge_range(0, 0, 0, 6, "Vouchify - History Registry", &title_fmt)
            .map_err(|e| e.to_string())?;

        let mut r = 2u32;
        let headers = ["Serial No", "Type", "Seller TAX ID", "Company", "Invoices", "Net Payable", "Current Paid"];
        for (ci, h) in headers.iter().enumerate() {
            sheet.write_with_format(r, ci as u16, *h, &section_fmt)
                .map_err(|e| e.to_string())?;
        }
        r += 1;

        for row in &sorted {
            sheet.write_with_format(r, 0, &row.serial, &normal_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 1, if row.doc_type == "import" { "Import" } else { "Bank" }, &normal_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 2, &row.seller_tax_id, &normal_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 3, &row.company, &normal_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 4, &row.invoices, &normal_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 5, row.net_payable, &money_fmt).map_err(|e| e.to_string())?;
            sheet.write_with_format(r, 6, row.current_paid, &money_fmt).map_err(|e| e.to_string())?;
            r += 1;
        }
    }

    workbook.save(path).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod import_split_tests {
    use super::{import_code_letter, import_split_included, provider_code_letter};
    use crate::models::ImportEntry;

    fn entry(name: &str, seller_tax_id: &str, attached_invoice: &str) -> ImportEntry {
        ImportEntry {
            provider_code: String::new(),
            service_name: name.into(),
            amount: "100".into(),
            rate: "".into(),
            free_wht: false,
            wht_rate: "0%".into(),
            vat_rate: "0%".into(),
            temp_labour: false,
            exclude_split: false,
            attached_invoice: attached_invoice.into(),
            seller_tax_id: seller_tax_id.into(),
            attached_uuid: "".into(),
            credit_note_ids: Vec::new(),
            credit_net: String::new(),
            credit_vat: String::new(),
            credit_wht: String::new(),
        }
    }

    #[test]
    fn commercial_nafeza_form_are_excluded_even_with_tax_id() {
        // The bug: a commercial-invoice line must never feed the USD total.
        assert!(!import_split_included(&entry("Commercial kpi inv:0241 ADT", "616256493", "25573853707")));
        assert!(!import_split_included(&entry("Nafeza Paper", "616256493", "")));
        assert!(!import_split_included(&entry("Form 4 or 6", "616256493", "25573853707")));
        // Exclusions win even when the line carries an A–D provider code.
        assert!(!import_split_included(&entry("A1 Commercial invoice", "", "")));
        assert!(!import_split_included(&entry("D1 Nafeza Paper", "", "")));
        assert!(!import_split_included(&entry("B2 Form 4", "", "")));
    }

    #[test]
    fn coded_lines_and_real_tax_ids_are_included() {
        assert!(import_split_included(&entry("A1 - Transport", "", "")));
        assert!(import_split_included(&entry("D2 services", "", "")));
        assert!(!import_split_included(&entry("E1 services", "", "")));
        // 9-digit tax id spelled out in the service name.
        assert!(import_split_included(&entry("FOLK MARITIME TAX ID: 200059238", "", "")));
        // A longer run is not a tax id.
        assert!(!import_split_included(&entry("FOLK TAX ID: 1234567890", "", "")));
        // Hidden seller_tax_id counts only when the entry is attached to a pool invoice.
        assert!(!import_split_included(&entry("Random service", "616256493", "")));
        assert!(import_split_included(&entry("Random service", "616256493", "25573853707")));
        assert!(!import_split_included(&entry("Random service", "1234567890", "25573853707")));
        assert!(!import_split_included(&entry("Random service", "123456789A", "25573853707")));
    }

    #[test]
    fn explicit_and_trailing_provider_codes_control_the_split() {
        let mut explicit = entry("Transport", "", "");
        explicit.provider_code = "B3".into();
        assert!(import_split_included(&explicit));

        let mut explicit_a10 = entry("Transport", "", "");
        explicit_a10.provider_code = "A10".into();
        assert!(import_split_included(&explicit_a10));

        let mut explicit_b11 = entry("Transport", "", "");
        explicit_b11.provider_code = "B11".into();
        assert!(import_split_included(&explicit_b11));

        let mut explicit_e = entry("Service Provider", "616256493", "25573853707");
        explicit_e.provider_code = "E1".into();
        assert!(!import_split_included(&explicit_e), "E code must exclude even with a tax id");

        // Explicit column value wins over any legacy code left in the name.
        let mut override_legacy = entry("E1 Transport", "", "");
        override_legacy.provider_code = "A2".into();
        assert!(import_split_included(&override_legacy));

        assert!(import_split_included(&entry("Transport - A1", "", "")));
        assert!(import_split_included(&entry("Transport (B2)", "", "")));
        assert!(!import_split_included(&entry("Service E1", "616256493", "25573853707")));
        assert!(!import_split_included(&entry("Service - D1 Nafeza", "", "")));
    }

    #[test]
    fn invoice_numbers_are_not_provider_codes() {
        // Invoice/document references with long digit runs must never become
        // provider codes or feed the split through a bogus A–D letter.
        assert_eq!(provider_code_letter("S250048"), None);
        assert_eq!(provider_code_letter("A0998463"), None);
        assert_eq!(provider_code_letter("A10"), Some('A'));
        assert_eq!(provider_code_letter("B11"), Some('B'));
        assert_eq!(import_code_letter("Commercial invoice S250048"), None);
        assert_eq!(import_code_letter("DHL GLOBAL FORWARDING A0998463"), None);
        assert_eq!(import_code_letter("DHL GLOBAL FORWARDING A0998463 A1"), Some('A'));
        assert!(!import_split_included(&entry("Commercial invoice S250048", "", "")));
        assert!(!import_split_included(&entry("DHL GLOBAL FORWARDING A0998463", "", "")));
        assert!(import_split_included(&entry("DHL GLOBAL FORWARDING A0998463 A1", "", "")));
    }
}
