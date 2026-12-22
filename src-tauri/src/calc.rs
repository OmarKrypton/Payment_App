#![allow(non_snake_case)]
use crate::models::{CalcResult, FormData, RateRow};

fn parse_amt(s: &str) -> f64 {
    s.replace(',', "").parse::<f64>().unwrap_or(0.0)
}

fn parse_rate(s: &str) -> f64 {
    s.trim_end_matches('%').replace(',', "").parse::<f64>().unwrap_or(0.0)
}

fn parse_exchange_rate(s: &str) -> f64 {
    let v = s.replace(',', "").parse::<f64>().unwrap_or(0.0);
    if v == 0.0 { 1.0 } else { v }
}

fn compute_rate_total(rows: &[RateRow]) -> f64 {
    let total: f64 = rows
        .iter()
        .map(|r| parse_amt(&r.amount) * parse_rate(&r.rate) / 100.0)
        .sum();
    (total * 100.0).round() / 100.0
}

pub fn recalculate(data: &FormData) -> CalcResult {
    let gv = |k: &str| -> f64 {
        match k {
            "val_1A" => parse_amt(&data.val_1A),
            "val_1B" => parse_amt(&data.val_1B),
            "val_1C" => parse_amt(&data.val_1C),
            "val_1D" => parse_amt(&data.val_1D),
            "vat_rate" => parse_rate(&data.vat_rate),
            "val_2A" => parse_amt(&data.val_2A),
            "val_2B" => parse_amt(&data.val_2B),
            "val_2C" => parse_amt(&data.val_2C),
            "ret_rate" => parse_rate(&data.ret_rate),
            "val_4A" => parse_amt(&data.val_4A),
            "val_4B" => parse_amt(&data.val_4B),
            "val_4C" => parse_amt(&data.val_4C),
            "temp_rate" => parse_rate(&data.temp_rate),
            "val_5A" => parse_amt(&data.val_5A),
            "val_5C" => parse_amt(&data.val_5C),
            "wht_rate" => parse_rate(&data.wht_rate),
            "val_6A" => parse_amt(&data.val_6A),
            "oth_rate" => parse_rate(&data.oth_rate),
            "val_8A" => parse_amt(&data.val_8A),
            "soc_rate" => parse_rate(&data.soc_rate),
            "val_12A" => parse_amt(&data.val_12A),
            "val_7A" => parse_amt(&data.val_7A),
            "val_10A" => parse_amt(&data.val_10A),
            _ => 0.0,
        }
    };

    let c_1A = gv("val_1A");
    let c_1B = gv("val_1B");
    let c_1C = gv("val_1C");
    let c_1D = gv("val_1D");

    let vat_base = c_1B - c_1D;
    let c_1E = if data.vat_manual {
        compute_rate_total(&data.vat_rows)
    } else {
        (vat_base * gv("vat_rate") / 100.0 * 100.0).round() / 100.0
    };
    let c_1G = vat_base + c_1E;
    let c_1F = c_1A + c_1B + c_1C - c_1D + c_1E;

    let c_2A = gv("val_2A");
    let c_2B = gv("val_2B");
    let c_2C = gv("val_2C");
    let c_2D = c_2B + c_2C;
    let c_2E = c_2A - c_2D;

    let c_3A = c_1F - c_2D;

    let c_4A = gv("val_4A");
    let c_4B = (c_1B * gv("ret_rate") / 100.0 * 100.0).round() / 100.0;
    let c_4C = gv("val_4C");
    let c_4D = c_4A + c_4B - c_4C;

    let temp_rate = gv("temp_rate");
    let c_5A = gv("val_5A");
    let c_5B = (c_1B * temp_rate / 100.0 * 100.0).round() / 100.0;
    let c_5C = gv("val_5C");
    let c_5D = c_5A + c_5B - c_5C;

    let c_6A = gv("val_6A");
    let c_6B = if data.wht_manual_amount {
        parse_amt(&data.val_6B)
    } else if data.wht_manual {
        compute_rate_total(&data.wht_rows)
    } else {
        (c_1B * gv("wht_rate") / 100.0 * 100.0).round() / 100.0
    };
    let c_6C = c_6A + c_6B;
    let c_6D = c_1G - c_6B;

    let c_8A = gv("val_8A");
    let c_8B = if data.oth_manual {
        compute_rate_total(&data.oth_rows)
    } else {
        (c_1B * gv("oth_rate") / 100.0 * 100.0).round() / 100.0
    };
    let c_8C = c_8A + c_8B;

    let c_12A = gv("val_12A");
    let c_12B = if data.soc_manual {
        compute_rate_total(&data.soc_rows)
    } else {
        (c_1B * gv("soc_rate") / 100.0 * 100.0).round() / 100.0
    };
    let c_12C = c_12A + c_12B;

    let total_deductions = c_4B + c_5B + c_6B + c_8B + c_12B;

    let c_7A = gv("val_7A");
    let c_7B = c_7A + c_6A;
    let c_9A = c_3A - c_4D - c_5D - c_6C - c_7A - c_8C - c_12C;
    let c_10A = gv("val_10A");
    let c_11A = c_7A + c_10A + c_2A;
    let c_11B = c_11A + c_6C;

    // ── Import section ──
    let import_commercial = parse_amt(&data.import_commercial_amount);
    let import_commercial_rate = parse_exchange_rate(&data.import_commercial_rate);
    let import_commercial_egp = import_commercial * import_commercial_rate;
    let import_cost_breakdown_sum = (data.import_costs.iter().map(|c| parse_amt(&c.amount)).sum::<f64>() * 100.0).round() / 100.0;
    // Total Costs = cost breakdown + commercial invoice total (EGP)
    let import_total_costs = ((import_cost_breakdown_sum + import_commercial_egp) * 100.0).round() / 100.0;

    let mut import_entry_sum = 0.0;
    let mut import_total_vat = 0.0;
    let mut import_total_wht = 0.0;
    let mut import_table_amount_plus_vat = 0.0;
    let mut import_temp_labour_sum = 0.0;
    for entry in &data.import_entries {
        let amt = parse_amt(&entry.amount) * parse_exchange_rate(&entry.rate);
        let vat = (amt * parse_rate(&entry.vat_rate) / 100.0 * 100.0).round() / 100.0;
        let wht = if entry.free_wht {
            0.0
        } else {
            (amt * parse_rate(&entry.wht_rate) / 100.0 * 100.0).round() / 100.0
        };
        import_entry_sum += amt;
        import_total_vat += vat;
        import_total_wht += wht;
        import_table_amount_plus_vat += amt + vat;
        if entry.temp_labour {
            import_temp_labour_sum += amt;
        }
    }
    // Total Costs already contains the commercial invoice converted to EGP.
    // Adding import_commercial here double-counted it (and mixed USD into an
    // EGP total).
    let import_gross_amount = ((import_total_costs + import_entry_sum) * 100.0).round() / 100.0;
    import_total_vat = (import_total_vat * 100.0).round() / 100.0;
    import_total_wht = (import_total_wht * 100.0).round() / 100.0;
    // Grand Total = sum of (amount + VAT) from the table's "+VAT" column
    let import_grand_total = (import_table_amount_plus_vat * 100.0).round() / 100.0;
    let import_grand_net = ((import_grand_total - import_total_wht) * 100.0).round() / 100.0;
    let import_temp_labour = (import_temp_labour_sum * 0.45 / 100.0 * 100.0).round() / 100.0;

    CalcResult {
        c_1A,
        c_1B,
        c_1C,
        c_1D,
        c_1E,
        c_1F,
        c_1G,
        c_2A,
        c_2B,
        c_2C,
        c_2D,
        c_2E,
        c_3A,
        c_4A,
        c_4B,
        c_4C,
        c_4D,
        c_5A,
        c_5B,
        c_5C,
        c_5D,
        c_6A,
        c_6B,
        c_6C,
        c_6D,
        c_8A,
        c_8B,
        c_8C,
        c_12A,
        c_12B,
        c_12C,
        total_deductions,
        c_7A,
        c_7B,
        c_9A,
        c_10A,
        c_11A,
        c_11B,
        import_total_costs,
        import_gross_amount,
        import_total_vat,
        import_total_wht,
        import_grand_total,
        import_grand_net,
        import_temp_labour,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ImportCostRow, ImportEntry};

    #[test]
    fn import_gross_does_not_double_count_commercial_invoice() {
        let mut data = FormData::default();
        data.import_commercial_amount = "100".into();
        data.import_commercial_rate = "50".into();
        data.import_costs = vec![ImportCostRow { name: "Freight".into(), amount: "500".into() }];
        data.import_entries = vec![ImportEntry {
            provider_code: "A1".into(),
            service_name: "Transport".into(),
            amount: "10".into(),
            rate: "5".into(),
            free_wht: false,
            wht_rate: "0%".into(),
            vat_rate: "0%".into(),
            temp_labour: false,
            exclude_split: false,
            attached_invoice: String::new(),
            seller_tax_id: String::new(),
            attached_uuid: String::new(),
            credit_note_ids: Vec::new(),
            credit_net: String::new(),
            credit_vat: String::new(),
            credit_wht: String::new(),
        }];
        let result = recalculate(&data);
        assert_eq!(result.import_total_costs, 5_500.0, "500 cost + 100 × 50 commercial");
        assert_eq!(result.import_gross_amount, 5_550.0, "total costs + 10 × 5 services");
    }
}
