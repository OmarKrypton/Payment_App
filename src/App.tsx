import { useState, useCallback, useEffect, useMemo, useRef, memo, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { emit, listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import "./App.css";
import { supabase, signIn, signOut, getSession, saveSnapshotRemote, listSnapshotsRemote, listSnapshotSummariesRemote, loadSnapshotRemote, updateSnapshotRemote, changePassword, requestDeleteSnapshot, approveDeleteSnapshot, rejectDeleteSnapshot, trashSnapshotRemote, restoreSnapshotRemote, purgeSnapshotRemote, isTrashedSnapshot, listPoolRemoteByIds, listPoolRemoteMeta, upsertPoolInvoicesRemote, ensureCompactPoolColumns, ensurePoolDeltaSchema, poolRemoteDeltaCursor, listPoolRemoteDelta, countPoolRemote, cleanUnlabelledClaimsRemote, claimPoolInvoiceRemote, claimPoolInvoiceRemoteDetailed, releasePoolInvoiceRemote, markPoolAvailableRemoteIfOwner, markPoolUsedRemoteIfFree, relabelPoolClaimRemote, markPoolInvoiceDeletedRemote, POOL_DELETED_MARKER, deletePoolInvoiceRemote, requestPoolDeleteRemote, setPoolCreditTargetRemote, listWhtCertsRemote, upsertWhtCertRemote, listWhtCertImagesMetaRemote, getWhtCertImageRemote, upsertWhtCertImageRemote, deleteWhtCertImageRemote, listManualSuppliersRemote, upsertManualSupplierRemote, deleteManualSupplierRemote, listDailyEntriesRemoteMeta, listDailyEntriesRemoteByKeys, normalizeDailyEntrySyncRow, upsertDailyEntriesRemote, softDeleteDailyEntriesRemoteByKeys, dailyEntriesSyncToken } from "./supabase";
import { IconSave, IconHistory, IconExport, IconReport, IconBank, IconTruck, IconUsers, IconLayers, IconUpload, IconExternal, IconChevronRight, IconSettings, IconLedger, IconSearch, IconPanelClose, IconPanelOpen, IconFileDoc, IconList, IconBuilding, IconGlobe, IconPlus, IconScan, IconDownload, IconChevronDown } from "./icons";
import { checkForUpdate, performUpdate } from "./update";

// CSCEC's buyer tax ID is fixed for every settlement document. Keep it in one
// place so the document warning and the import defaults cannot drift apart.
const BUYER_TAX_ID = "100489095";

interface OcrFieldInfo {
  field: string;
  value: string;
  source: string;
  confidence: number;
  cross_validated: boolean;
}

interface RateRow {
  amount: string;
  rate: string;
}

interface ImportEntry {
  provider_code?: string;
  service_name: string;
  amount: string;
  rate: string;
  free_wht: boolean;
  wht_rate: string;
  vat_rate: string;
  temp_labour: boolean;
  attached_invoice: string;
  seller_tax_id?: string;
  attached_uuid?: string;
  exclude_split?: boolean; // excluded from the EGP/USD summary amounts
  credit_note_ids?: string[];
  credit_net?: string;
  credit_vat?: string;
  credit_wht?: string;
}

interface InvoiceData {
  invoice_no: string;
  seller_tax_id: string;
  amount: string;
  vat?: string;
  wht?: string;
  company_name?: string;
  description?: string;
  attached_invoice?: string;
  attached_uuid?: string;
  currency?: string;        // invoice currency from the pool (EGP/USD/...)
  exchange_rate?: number;   // ETA rate of that invoice (1 for EGP)
  credit_note_ids?: string[]; // credit notes applied against this invoice
  credit_net?: string;      // total credited net amount
  credit_vat?: string;      // total credited VAT amount
  credit_wht?: string;      // total credited WHT amount
}

interface ImportCostRow {
  name: string;
  amount: string;
}

interface FormData {
  val_1A: string; val_1B: string; val_1C: string; val_1D: string;
  /** True when 1D is a discount/credit note that reduces the VAT base. */
  val_1D_reduces_vat: boolean;
  vat_rate: string; val_2A: string; val_2B: string; val_2C: string;
  ret_rate: string; val_4A: string; val_4B: string; val_4C: string;
  temp_rate: string; val_5A: string; val_5B: string; val_5C: string;
  wht_rate: string; val_6A: string; val_6B: string; val_6C: string;
  oth_rate: string; val_8A: string;
  soc_rate: string; val_12A: string;
  val_7A: string; val_10A: string; val_11A: string; val_11B: string;
  doc_serial: string; buyer_tax_id: string; seller_tax_id: string; seller_tax_ids: string[];
  doc_currency: string; // document currency the computed fields are expressed in (EGP/USD)
  /** EGP per USD rate used when a USD document is paid in EGP (blank = auto-detect). */
  payment_exchange_rate: string;
  remainder_of: string; // serial of the document that carries this invoice's deductions (split settlement)
  draft_no: number | null;
  check_cover: boolean; check_invoices: boolean; check_company_name: boolean; check_wht_cert: boolean; audit_notes: string;
  check_sad: boolean; check_import_invoice: boolean; check_bill_lading: boolean; check_packing_list: boolean; check_cert_origin: boolean; check_nafeza: boolean; check_form_4_6: boolean;
  checklist: Record<string, { s: "" | "pass" | "fail" | "na"; n?: string }>;
  final_decision: string; conditional_reason: string; reject_reason: string; auditor: string; audited_at: string;
  /** Saved-document payment status. Lives in the snapshot JSON (no DB column). */
  paid: boolean; paid_at: string; paid_by: string;
  /** Bank's own reference from the statement that confirmed the payment. */
  bank_ref: string;
  vat_manual: boolean; wht_manual: boolean; oth_manual: boolean; soc_manual: boolean;
  wht_manual_amount: boolean;
  invoices: InvoiceData[];
  vat_rows: RateRow[]; wht_rows: RateRow[]; oth_rows: RateRow[]; soc_rows: RateRow[];
  import_commercial_amount: string; import_cost_1: string; import_cost_2: string; import_cost_3: string;
  import_commercial_rate: string;
  import_entries: ImportEntry[];
  import_costs: ImportCostRow[];
  doc_type: string;
  ocr_meta: OcrFieldInfo[];
}

interface CalcResult {
  c_1A: number; c_1B: number; c_1C: number; c_1D: number;
  c_1E: number; c_1F: number; c_1G: number;
  c_2A: number; c_2B: number; c_2C: number; c_2D: number; c_2E: number;
  c_3A: number;
  c_4A: number; c_4B: number; c_4C: number; c_4D: number;
  c_5A: number; c_5B: number; c_5C: number; c_5D: number;
  c_6A: number; c_6B: number; c_6C: number; c_6D: number;
  c_8A: number; c_8B: number; c_8C: number;
  c_12A: number; c_12B: number; c_12C: number;
  total_deductions: number;
  c_7A: number; c_7B: number; c_9A: number;
  c_10A: number; c_11A: number; c_11B: number;
  import_total_costs: number; import_gross_amount: number;
  import_total_vat: number; import_total_wht: number;
  import_grand_total: number; import_grand_net: number;
  import_temp_labour: number;
}

const EMPTY_FORM: FormData = {
  val_1A: "0.00", val_1B: "0.00", val_1C: "0.00", val_1D: "0.00", val_1D_reduces_vat: true,
  vat_rate: "14%", val_2A: "0.00", val_2B: "0.00", val_2C: "0.00",
  ret_rate: "0%", val_4A: "0.00", val_4B: "0.00", val_4C: "0.00",
  temp_rate: "0%", val_5A: "0.00", val_5B: "0.00", val_5C: "0.00",
  wht_rate: "0%", val_6A: "0.00", val_6B: "0.00", val_6C: "0.00",
  oth_rate: "0%", val_8A: "0.00",
  soc_rate: "0%", val_12A: "0.00",
  val_7A: "0.00", val_10A: "0.00", val_11A: "0.00", val_11B: "0.00",
  doc_serial: "", buyer_tax_id: "", seller_tax_id: "", seller_tax_ids: [], remainder_of: "",
  doc_currency: "EGP", payment_exchange_rate: "",
  draft_no: null, check_cover: false, check_invoices: false, check_company_name: false, check_wht_cert: false, audit_notes: "",
  check_sad: false, check_import_invoice: false, check_bill_lading: false, check_packing_list: false, check_cert_origin: false, check_nafeza: false, check_form_4_6: false,
  checklist: {},
  final_decision: "", conditional_reason: "", reject_reason: "", auditor: "", audited_at: "",
  paid: false, paid_at: "", paid_by: "", bank_ref: "",
  vat_manual: false, wht_manual: false, oth_manual: false, soc_manual: false, wht_manual_amount: false,
  invoices: [],
  vat_rows: [{ amount: "0.00", rate: "0%" }],
  wht_rows: [{ amount: "0.00", rate: "0%" }],
  oth_rows: [{ amount: "0.00", rate: "0%" }],
  soc_rows: [{ amount: "0.00", rate: "0%" }],
  import_commercial_amount: "0.00", import_cost_1: "0.00", import_cost_2: "0.00", import_cost_3: "0.00",
  import_commercial_rate: "",
  import_entries: [],
  import_costs: [{ name: "Foreign Cost", amount: "0.00" }, { name: "Domestic Cost", amount: "0.00" }, { name: "Nafeza Paper", amount: "0.00" }],
  doc_type: "bank",
  ocr_meta: [],
};

const DEFAULT_FORM: FormData = {
  val_1A: "0.00", val_1B: "0.00", val_1C: "0.00", val_1D: "0.00", val_1D_reduces_vat: true,
  vat_rate: "14%", val_2A: "0.00", val_2B: "0.00", val_2C: "0.00",
  ret_rate: "0%", val_4A: "0.00", val_4B: "0.00", val_4C: "0.00",
  temp_rate: "0%", val_5A: "0.00", val_5B: "0.00", val_5C: "0.00",
  wht_rate: "0%", val_6A: "0.00", val_6B: "0.00", val_6C: "0.00",
  oth_rate: "0%", val_8A: "0.00",
  soc_rate: "0%", val_12A: "0.00",
  val_7A: "0.00", val_10A: "0.00", val_11A: "0.00", val_11B: "0.00",
  doc_serial: "", buyer_tax_id: "", seller_tax_id: "", seller_tax_ids: [], remainder_of: "",
  doc_currency: "EGP", payment_exchange_rate: "",
  draft_no: null, check_cover: false, check_invoices: false, check_company_name: false, check_wht_cert: false, audit_notes: "",
  check_sad: false, check_import_invoice: false, check_bill_lading: false, check_packing_list: false, check_cert_origin: false, check_nafeza: false, check_form_4_6: false,
  checklist: {},
  final_decision: "", conditional_reason: "", reject_reason: "", auditor: "", audited_at: "",
  paid: false, paid_at: "", paid_by: "", bank_ref: "",
  vat_manual: false, wht_manual: false, oth_manual: false, soc_manual: false, wht_manual_amount: false,
  invoices: [],
  vat_rows: [{ amount: "0.00", rate: "0%" }],
  wht_rows: [{ amount: "0.00", rate: "0%" }],
  oth_rows: [{ amount: "0.00", rate: "0%" }],
  soc_rows: [{ amount: "0.00", rate: "0%" }],
  import_commercial_amount: "0.00", import_cost_1: "0.00", import_cost_2: "0.00", import_cost_3: "0.00",
  import_commercial_rate: "",
  import_entries: [],
  import_costs: [{ name: "Foreign Cost", amount: "0.00" }, { name: "Domestic Cost", amount: "0.00" }, { name: "Nafeza Paper", amount: "0.00" }],
  doc_type: "bank",
  ocr_meta: [],
};

const EMPTY_CALC: CalcResult = {
  c_1A: 0, c_1B: 0, c_1C: 0, c_1D: 0, c_1E: 0, c_1F: 0, c_1G: 0,
  c_2A: 0, c_2B: 0, c_2C: 0, c_2D: 0, c_2E: 0, c_3A: 0,
  c_4A: 0, c_4B: 0, c_4C: 0, c_4D: 0,
  c_5A: 0, c_5B: 0, c_5C: 0, c_5D: 0,
  c_6A: 0, c_6B: 0, c_6C: 0, c_6D: 0,
  c_8A: 0, c_8B: 0, c_8C: 0,
  c_12A: 0, c_12B: 0, c_12C: 0, total_deductions: 0,
  c_7A: 0, c_7B: 0, c_9A: 0, c_10A: 0, c_11A: 0, c_11B: 0,
  import_total_costs: 0, import_gross_amount: 0,
  import_total_vat: 0, import_total_wht: 0,
  import_grand_total: 0, import_grand_net: 0,
  import_temp_labour: 0,
};

type DocStatus = "draft" | "saved";
type SnapshotTarget = { id: number; label: string; remote: boolean };
interface DocSession {
  target?: SnapshotTarget | null;
  docStatus?: DocStatus;
  savedForm?: FormData | null;
  draftNo?: number | null;
}
type SaveSnapshotOptions = { silent?: boolean; auto?: boolean };

// Recursive JSON equality (independent of object key order) used to restore the
// saved/draft state after a restart without falsely treating a saved document
// as dirty because serialization reordered fields.
const deepEqualJson = (a: any, b: any): boolean => {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqualJson(v, b[i]));
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqualJson(a[k], b[k]));
};

// Whether the form holds an actual document worth auto-saving. A brand-new
// session opens with default zero rows and must never create empty snapshots.
const hasDocumentContent = (doc: any): boolean => {
  if (!doc) return false;
  const txt = (v: any) => String(v ?? "").trim();
  const num = (v: any) => {
    const s = String(v ?? "").replace(/,/g, "").trim();
    if (!s) return false;
    const n = parseFloat(s);
    return Number.isFinite(n) ? n !== 0 : false;
  };
  if (txt(doc.doc_serial)) return true;
  if ((doc.seller_tax_ids || []).some((x: any) => txt(x))) return true;
  if (txt(doc.buyer_tax_id) || txt(doc.seller_tax_id)) return true;
  if ([doc.final_decision, doc.auditor, doc.audit_notes, doc.conditional_reason, doc.reject_reason,
       doc.remainder_of, doc.paid_at, doc.paid_by, doc.bank_ref, doc.payment_exchange_rate]
      .some(txt)) return true;
  if (doc.paid) return true;
  if (txt(doc.doc_currency) && txt(doc.doc_currency) !== "EGP") return true;
  if ([
    "val_1A","val_1B","val_1C","val_1D","val_2A","val_2B","val_2C",
    "val_4A","val_4B","val_4C","val_5A","val_5B","val_5C",
    "val_6A","val_6B","val_6C","val_8A","val_12A",
    "val_7A","val_10A","val_11A","val_11B",
    "import_commercial_amount","import_cost_1","import_cost_2","import_cost_3",
    "import_commercial_rate",
  ].some((k) => num(doc[k]))) return true;
  if ([
    "val_1D_reduces_vat","check_cover","check_invoices","check_company_name","check_wht_cert",
    "check_sad","check_import_invoice","check_bill_lading","check_packing_list","check_cert_origin",
    "check_nafeza","check_form_4_6","vat_manual","wht_manual","oth_manual","soc_manual","wht_manual_amount",
  ].some((k) => !!doc[k])) return true;
  if (doc.checklist && Object.values(doc.checklist).some((v: any) => txt(v?.s) || txt(v?.n))) return true;
  if ((doc.invoices || []).some((inv: any) => inv && (
    txt(inv.seller_tax_id) || num(inv.amount) || num(inv.vat) || num(inv.wht) ||
    txt(inv.company_name) || txt(inv.description) || txt(inv.attached_invoice) || txt(inv.attached_uuid) ||
    num(inv.exchange_rate) || (txt(inv.currency) && txt(inv.currency) !== "EGP") ||
    (txt(inv.invoice_no) && !/^Invoice-\d+$/.test(txt(inv.invoice_no)))
  ))) return true;
  if ((doc.import_entries || []).some((e: any) => e && (
    txt(e.provider_code) || txt(e.service_name) || num(e.amount) || num(e.rate) ||
    e.free_wht || e.temp_labour || txt(e.attached_invoice) || txt(e.attached_uuid) ||
    txt(e.seller_tax_id) || txt(e.company_name) || (txt(e.currency) && txt(e.currency) !== "EGP")
  ))) return true;
  if ((doc.import_costs || []).some((c: any) => c && (
    num(c.amount) || (txt(c.name) && !["Foreign Cost","Domestic Cost","Nafeza Paper"].includes(txt(c.name)))
  ))) return true;
  for (const key of ["vat_rows","wht_rows","oth_rows","soc_rows"]) {
    if ((doc[key] || []).some((r: any) => r && (num(r.amount) || (txt(r.rate) && parseFloat(txt(r.rate)) !== 0)))) return true;
  }
  return false;
};

const fmt = (v: number) => `EGP ${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtShort = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtUsd = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Formats a number string with thousand separators as the user types.
// Accepts plain "1000", comma-separated "1,000", and decimal "1,000.50".
// Returns the formatted display string.
function formatNumberInput(raw: string, maxDecimals = 2): string {
  const notDecimal = raw.replace(/,/g, "");
  const cleaned = notDecimal.replace(/[^\d.]/g, "");
  if (cleaned === ".") return "0.";
  const dotIdx = cleaned.indexOf(".");
  let intPart = dotIdx >= 0 ? cleaned.slice(0, dotIdx) : cleaned;
  const decPart = dotIdx >= 0 ? cleaned.slice(dotIdx + 1, dotIdx + 1 + maxDecimals) : "";
  intPart = intPart.replace(/^0+(?=\d)/, "");
  const intFmt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (dotIdx >= 0) return `${intFmt}.${decPart}`;
  return intFmt;
}

// Parse a value (which may contain thousand-separator commas) as a number.
const toNum = (s: string): number => parseFloat(String(s).replace(/,/g, "")) || 0;
// Values coming from saved documents are sometimes formatted with trailing
// junk (e.g. "516632.27     1"). Take the first numeric token only.
const toAbsAmount = (v: any): number => {
  const m = String(v ?? "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  return m ? Math.abs(Number(m[0])) : 0;
};

// Local calendar date for <input type="date"> defaults. Using toISOString()
// here can move the date one day back in non-UTC timezones.
const localDateInput = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// Egyptian tax IDs are exactly nine digits. Inputs are normalised to digits as
// the user types (so pasted "205-174-078" becomes "205174078"), and every save
// path rejects any non-empty ID whose digit count is not nine.
const taxIdDigits = (s: any): string => String(s ?? "").replace(/\D/g, "");
const normalizeTaxIdInput = (s: any): string => taxIdDigits(s);
const isNineDigitTaxId = (s: any): boolean => {
  const raw = String(s ?? "").trim();
  return /^[\d\s-]+$/.test(raw) && taxIdDigits(raw).length === 9;
};
const normalizeTaxIdKey = (s: any): string => taxIdDigits(s) || String(s ?? "").trim();
function normalizeTaxIdMap<T>(raw: Record<string, T> | null | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(raw || {})) out[normalizeTaxIdKey(key)] = value;
  return out;
}

type WhtCertImageMetaMap = Record<string, { mime_type: string; updated_at?: string; pending?: boolean }>;
type CertEditorState = {
  taxId: string; name: string; validUntil: string;
  imageBase64?: string; imageMime?: string; imageName?: string;
  imageRemoved?: boolean; imageBusy?: boolean; imageError?: string;
};
type CachedWhtCertImage = { taxId: string; mimeType: string; base64: string; updatedAt: string };

const WHT_IMAGE_DB = "vouchify-wht-cert-images";
let whtImageDbPromise: Promise<IDBDatabase> | null = null;
const openWhtImageDb = (): Promise<IDBDatabase> => {
  if (whtImageDbPromise) return whtImageDbPromise;
  whtImageDbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") { reject(new Error("IndexedDB unavailable")); return; }
    const req = indexedDB.open(WHT_IMAGE_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("images")) db.createObjectStore("images", { keyPath: "taxId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Could not open image cache"));
  });
  return whtImageDbPromise;
};
const getCachedWhtCertImage = async (taxId: string): Promise<CachedWhtCertImage | null> => {
  try {
    const db = await openWhtImageDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("images", "readonly");
      const req = tx.objectStore("images").get(normalizeTaxIdKey(taxId));
      req.onsuccess = () => resolve((req.result as CachedWhtCertImage) || null);
      req.onerror = () => reject(req.error);
    });
  } catch { return null; }
};
const putCachedWhtCertImage = async (entry: CachedWhtCertImage): Promise<void> => {
  const db = await openWhtImageDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("images", "readwrite");
    tx.objectStore("images").put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Image cache write aborted"));
  });
};
const deleteCachedWhtCertImage = async (taxId: string): Promise<void> => {
  try {
    const db = await openWhtImageDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction("images", "readwrite");
      tx.objectStore("images").delete(normalizeTaxIdKey(taxId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {}
};
const readImageBitmap = async (file: File): Promise<{ source: CanvasImageSource; width: number; height: number; cleanup: () => void }> => {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" } as any);
      return { source: bmp, width: bmp.width, height: bmp.height, cleanup: () => bmp.close() };
    } catch {}
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not read this image"));
      el.src = url;
    });
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, cleanup: () => URL.revokeObjectURL(url) };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
};
// The image is kept as a small JPEG in the database row (not Supabase Storage).
// Phone photos are usually several megabytes; resize + iterative quality reduction
// keeps each certificate comfortably under the 700,000-char SQL constraint.
const compressWhtCertImage = async (file: File): Promise<{ mime: string; base64: string }> => {
  if (!file.type.startsWith("image/")) throw new Error("Please choose an image file");
  if (file.size > 15 * 1024 * 1024) throw new Error("Image is too large (max 15 MB)");
  const bitmap = await readImageBitmap(file);
  try {
    const maxSideStart = 1600;
    let maxSide = maxSideStart;
    let best = "";
    for (let pass = 0; pass < 7; pass++) {
      const ratio = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * ratio));
      const h = Math.max(1, Math.round(bitmap.height * ratio));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not prepare the image");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap.source, 0, 0, w, h);
      const qualities = [0.82, 0.72, 0.6, 0.48];
      for (const q of qualities) {
        const dataUrl = canvas.toDataURL("image/jpeg", q);
        const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
        best = b64;
        if (b64.length <= 500000) return { mime: "image/jpeg", base64: b64 };
      }
      maxSide = Math.round(maxSide * 0.78);
    }
    if (best && best.length <= 690000) return { mime: "image/jpeg", base64: best };
    throw new Error("Compressed image is still too large; please crop or resize it first");
  } finally {
    bitmap.cleanup();
  }
};

// Import service names embed the seller tax id as "TAX ID: XXXXXXXXX". The tax
// id is always 9 digits; take exactly those nine and ignore any other numbers.
const extractTaxIdFromName = (name: string): string => {
  if (!name) return "";
  const m = /tax\s*id\s*[:：]?\s*(\d{9})(?![0-9A-Za-z])/i.exec(name);
  return m ? m[1] : "";
};

// Import service providers are coded A1, A2, B1, C1, … in a dedicated column.
// A–D lines count as service providers (and so feed the EGP/USD summary); E and
// above (e.g. Nafeza) do not, even when they carry a tax id. Legacy snapshots
// stored the code at the start or end of the service name; read it for
// backwards compatibility and move it into the column when a document loads.
const normalizeProviderCode = (raw: any): string => {
  const compact = String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s._-]+/g, "");
  return /^[A-Z][1-9]\d?$/.test(compact) ? compact : "";
};
const parseLegacyProviderCode = (name: string): { code: string; name: string } => {
  const raw = String(name || "");
  if (!raw.trim()) return { code: "", name: raw };
  const lead = /^\s*([A-Za-z])\s*[-_.]?\s*([1-9]\d?)(?=$|[\s\-–—:.,)])/.exec(raw);
  if (lead) {
    const rest = raw.slice(lead[0].length).replace(/^[\s\-–—:.,)]+/, "").trim();
    return { code: `${lead[1].toUpperCase()}${lead[2]}`, name: rest || raw.trim() };
  }
  const trail = /(?:^|[\s\-–—:.,(/])([A-Za-z])\s*[-_.]?\s*([1-9]\d?)\s*\)?\s*$/.exec(raw);
  if (trail) {
    const rest = raw.slice(0, trail.index).replace(/[\s\-–—:.,(/]+$/, "").trim();
    return { code: `${trail[1].toUpperCase()}${trail[2]}`, name: rest || raw.trim() };
  }
  return { code: "", name: raw };
};
const providerCodeCanonicalServiceName = (sellerName: any, sellerTaxId: any, fallback: any): string => {
  const seller = String(sellerName ?? "").trim();
  const taxId = taxIdDigits(sellerTaxId);
  if (seller && taxId.length === 9) return `${seller} TAX ID: ${taxId}`;
  if (seller) return seller;
  return String(fallback ?? "").trim();
};
const importEntryProviderCode = (e: any): string => {
  const explicit = normalizeProviderCode(e?.provider_code);
  if (explicit) return explicit;
  return parseLegacyProviderCode(String(e?.service_name || "")).code;
};
const normalizeImportEntry = (e: any): any => {
  if (!e || typeof e !== "object") return e;
  const rawProviderCode = String(e.provider_code ?? "").trim();
  let provider_code = normalizeProviderCode(rawProviderCode);
  let service_name = String(e.service_name ?? "");
  if (!provider_code) {
    const legacy = parseLegacyProviderCode(service_name);
    if (legacy.code) {
      provider_code = legacy.code;
      service_name = legacy.name;
    }
  }
  const attached = !!(String(e.attached_invoice || "").trim() || String(e.attached_uuid || "").trim());
  if (attached) {
    // Old auto-generated attached names were "<seller> <invoice>" or had the
    // invoice token stripped into provider_code by the old loose parser. Move
    // them to the same typed format as manually entered providers.
    const company = String(e.company_name || "").trim();
    const sellerTax = isNineDigitTaxId(e.seller_tax_id) ? taxIdDigits(e.seller_tax_id) : "";
    if (company && sellerTax) {
      const canonical = `${company} TAX ID: ${sellerTax}`;
      const trimmed = service_name.trim();
      const autoNames = new Set([
        company,
        `${company} ${String(e.attached_invoice || "").trim()}`.trim(),
        canonical,
      ]);
      if (autoNames.has(trimmed)) service_name = canonical;
    }
    // Every attached invoice needs an included A–D code so it feeds the
    // EGP/USD cards. Preserve an explicit valid code (including E+ exclusions).
    if (!provider_code) provider_code = "A1";
  } else if (!provider_code && rawProviderCode) {
    // Restore an invoice token that an older version stripped from an
    // unattached service name into the provider code column.
    const token = rawProviderCode.toUpperCase().replace(/[\s._-]+/g, "");
    if (/^[A-Z][1-9]\d*$/.test(token) && !service_name.toUpperCase().includes(token)) {
      service_name = `${service_name.trim()} ${token}`.trim();
    }
  }
  if (e.provider_code === provider_code && e.service_name === service_name) return e;
  return { ...e, provider_code, service_name };
};
const normalizeImportEntries = (entries: any): any[] =>
  Array.isArray(entries) ? entries.map(normalizeImportEntry) : [];
const withNormalizedImportEntries = (doc: any): any =>
  doc && Array.isArray(doc.import_entries)
    ? { ...doc, import_entries: normalizeImportEntries(doc.import_entries) }
    : doc;
// Lines that are never part of the EGP/USD service split, whatever their code or
// tax id (Nafeza, Form 4/6 and the commercial invoice).
const importSplitExcludedName = (name: string): boolean =>
  /nafeza|commercial|form\s*[46]/i.test(name || "");
const importEntryHasTaxId = (e: any): boolean => {
  if (extractTaxIdFromName(String(e?.service_name || ""))) return true;
  // Only trust the hidden stored field when the entry is actually attached to a
  // pool invoice; otherwise it may have been captured from the wrong pool match.
  const attached = !!(e?.attached_invoice || e?.attached_uuid);
  return attached && isNineDigitTaxId(e?.seller_tax_id);
};
const importSplitIncluded = (e: any): boolean => {
  if (e?.exclude_split) return false;
  const name = String(e?.service_name || "");
  // Exclusions win even when the line happens to carry an A–D code.
  if (importSplitExcludedName(name)) return false; // Nafeza / Commercial / Form 4/6
  const code = importEntryProviderCode(e);
  if (code) return code[0] <= "D";            // explicit or legacy provider code
  return importEntryHasTaxId(e);               // otherwise only if it carries a tax id
};

// Mirrors the Rust pool uuid rules (history.rs): a uuid is "synthetic" when it
// was not read from the ETA document itself — empty, a legacy backfill
// (`legacy-<id>`), or a deterministic fallback we generated (`GEN:…`).
const isSyntheticPoolUuid = (u: unknown): boolean => {
  const s = String(u ?? "").trim();
  return s === "" || s.startsWith("legacy-") || s.startsWith("GEN:");
};

// Bank-tab jump-nav: cards that sit side by side in one row share a highlight,
// so clicking either chip lights up the active row.
const BANK_ROW_OF: Record<string, string> = {
  "sec-payable": "sec-advance",
  "sec-temp": "sec-retention",
  "sec-others": "sec-wht",
  "sec-net": "sec-paid",
};
const bankRowId = (id: string): string => BANK_ROW_OF[id] || id;

// When the same seller tax id is captured in both a truncated and full form
// (e.g. "533446" and "533446333"), keep only the complete/longest id.
const dedupeTaxIds = (set: Set<string>): string[] => {
  const arr = Array.from(new Set(Array.from(set).map(taxIdDigits).filter(Boolean)));
  return arr.filter(a => !arr.some(b => b.length > a.length && (b.startsWith(a) || b.endsWith(a))));
};

// A document stores both tab shapes while editing, but only the active one is
// part of the document. Claim, release, validation and export paths must use
// this helper instead of reading `invoices` and `import_entries` together.
const isImportDocument = (doc: any): boolean => doc?.doc_type === "import";
const activeDocumentInvoices = (doc: any): any[] =>
  (isImportDocument(doc) ? (doc?.import_entries || []) : (doc?.invoices || []));

// ── Suppliers aggregation ──
// Builds a per-supplier profile from saved snapshots + the invoice pool.
// A WHT-free certificate is issued PER COMPANY: if any document for a supplier
// carries it (bank: check_wht_cert; import: entry.free_wht), the whole supplier
// is treated as WHT-free — and stays that way until the certificate expires
// (the registry `valid_until`) or is removed, even if an *earlier* document
// withheld WHT. When there is no certificate, WHT is still withheld
// in our documents at whatever rate we set, so that rate (not the invoice total)
// is what we report. VAT on ETA invoices is per-item: the same supplier can
// legitimately charge 10% on customs clearance and 14% on transportation.
// So VAT is summarised as "which item types at which rate", instead of a
// single rate or a "confidence".
interface SupplierVatRow {
  rate: string;          // e.g. "10%"
  kinds: string[];       // top item types (labels) shown inline, e.g. ["Customs clearance"]
  allKinds: { kind: string; count: number }[]; // full item list with line counts (popover)
  count: number;         // number of invoice lines / entries observed
}
interface SupplierDocRef {
  id: number;
  label: string;
  doc_type: string;
  created_at: string;
  final_decision: string;
  matchedVia?: string;
  vatRate?: string;
  whtRate?: string;
}
interface SupplierInfo {
  taxId: string;
  name: string;
  poolName: string;
  docCount: number;
  docs: SupplierDocRef[];
  vat: SupplierVatRow[];       // VAT rates with their item kinds, count desc
  whtCert: boolean;            // free-WHT certificate on file
  whtApplied: boolean;                   // WHT actively withheld in documents
  whtRate: string | null;      // rate actually withheld in documents when no cert
  whtDocs: number;             // documents where WHT was actively withheld
}

const cleanItem = (s: string): string => {
  const v = (s || "")
    .replace(/TAX\s*ID:?\s*[0-9]+/gi, "")
    .replace(/INV:?\s*[A-Z0-9\-\/]+/gi, "")
    .replace(/\bADT\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return v || "—";
};

const vatItemKind = (desc: string): string => {
  const c = cleanItem(desc);
  if (!c || c === "—") return "—";
  const lower = c.toLowerCase();
  if (/custom|customs|clearance|تعتيق|تخليص/i.test(lower)) return "Customs clearance";
  if (/transport|carriage|trucking|frieght|freight|delivery|نقل|شحن/i.test(lower)) return "Transportation";
  if (/storage|warehouse|warehousing|مستودع|تخزين/i.test(lower)) return "Storage";
  if (/guard|security|حراسة|امن/i.test(lower)) return "Security";
  if (/rent|lease|ايجار|تاجير/i.test(lower)) return "Rental";
  if (/container|حاوية/i.test(lower)) return "Container";
  if (/service|خدمة|خدمات/i.test(lower)) return "Services";
  return c.replace(/\s+[A-Z]*\d{6,}[A-Z0-9]*$/, "").trim() || c;
};
const vatKindLabel = (kind: string, tr: (zh: string, en: string) => string): string => {
  switch (kind) {
    case "Customs clearance": return tr("报关清关", "Customs clearance");
    case "Transportation": return tr("运输", "Transportation");
    case "Storage": return tr("仓储", "Storage");
    case "Security": return tr("安保服务", "Security");
    case "Rental": return tr("租赁", "Rental");
    case "Container": return tr("集装箱", "Container");
    case "Services": return tr("服务", "Services");
    default: return kind;
  }
};

// Did a bank document actually withhold WHT for its supplier? (single rate,
// multi-rate rows, or a manual amount.) Used so a stale "WHT-free" checklist
// tick can never mark a supplier free while WHT is being deducted.
const docAppliedWht = (p: any): boolean => {
  if (!p || typeof p !== "object") return false;
  const rate = parseFloat(String(p.wht_rate || "0").replace('%', '')) || 0;
  if (rate > 0) return true;
  if (p.wht_manual && Array.isArray(p.wht_rows) &&
      p.wht_rows.some((r: any) => (parseFloat(String(r.rate || "0").replace('%', '')) || 0) > 0)) return true;
  if (p.wht_manual_amount && (parseFloat(String(p.val_6B || "0").replace(/,/g, '')) || 0) !== 0) return true;
  return false;
};
const importEntryAppliedWht = (e: any): boolean =>
  !e?.free_wht && (parseFloat(String(e?.wht_rate || "0").replace('%', '')) || 0) > 0;

// Normalise a WHT rate for display: "1", "1%", " 1 % " -> "1%"; 0/blank -> "".
const positiveWhtRate = (rate: any): string => {
  const pct = parseFloat(String(rate ?? "").replace('%', '').trim()) || 0;
  return pct > 0 ? `${pct}%` : "";
};
// List every distinct withheld rate in ascending order ("1% / 3%"), so a
// supplier or document that withholds at both 1% and 3% shows both rates.
const summarizeWhtRates = (rates: string[]): string => {
  const byPct = new Map<number, string>();
  for (const rate of rates) {
    const clean = positiveWhtRate(rate);
    if (!clean) continue;
    const pct = parseFloat(clean.replace('%', ''));
    if (!byPct.has(pct)) byPct.set(pct, clean);
  }
  return [...byPct.entries()].sort((x, y) => x[0] - y[0]).map(([, label]) => label).join(" / ");
};
// Effective WHT rate(s) for a bank document: declared rate, manual rate rows,
// or (for older/manual invoices) the rate implied by the invoice WHT amounts.
const bankDocWhtRates = (p: any): string[] => {
  if (p?.wht_manual && Array.isArray(p.wht_rows)) {
    const rows = p.wht_rows.map((r: any) => positiveWhtRate(r?.rate)).filter(Boolean);
    if (rows.length) return Array.from(new Set(rows));
  }
  if (p?.wht_manual_amount) return [];
  const declared = positiveWhtRate(p?.wht_rate);
  if (declared) return [declared];
  let net = 0;
  let wht = 0;
  for (const inv of (p?.invoices || [])) {
    net += parseFloat(String(inv?.amount || "0").replace(/,/g, "")) || 0;
    wht += parseFloat(String(inv?.wht || "0").replace(/,/g, "")) || 0;
  }
  if (wht > 0.005 && net > 0) {
    const pct = Math.round((wht / net) * 10000) / 100;
    return [`${pct}%`];
  }
  return [];
};
const bankDocWhtRateLabel = (p: any): string => {
  if (p?.wht_manual) {
    const rows = bankDocWhtRates(p);
    return rows.length ? summarizeWhtRates(rows) : "0%";
  }
  if (p?.wht_manual_amount) return "Manual";
  const rates = bankDocWhtRates(p);
  if (rates.length) return summarizeWhtRates(rates);
  return p?.wht_rate ? String(p.wht_rate) : "—";
};

const buildSuppliers = (history: any[], pool: any[]): SupplierInfo[] => {
  type Acc = {
    name: string;
    poolName: string;
    docs: SupplierDocRef[];
    vat: Record<string, Map<string, number>>; // rate -> kind -> count
    whtCert: boolean;
    whtApplied: boolean;                      // WHT actually withheld in some document
    whtRates: Map<string, number>;            // withheld rate -> # entries
    whtDocs: number;
  };
  const acc = new Map<string, Acc>();
  const seenDocs = new Map<string, Set<number>>();
  const upsert = (taxId: string, docRef: SupplierDocRef, companyName: string, poolName: string, matchedVia?: string) => {
    if (!taxId) return;
    const digits = taxIdDigits(taxId);
    taxId = digits || taxId.trim();
    let a = acc.get(taxId);
    if (!a) {
      a = { name: companyName || poolName, poolName, docs: [], vat: {}, whtCert: false, whtApplied: false, whtRates: new Map(), whtDocs: 0 };
      acc.set(taxId, a);
    } else {
      if (companyName && !a.name) a.name = companyName;
      if (poolName && !a.poolName) a.poolName = poolName;
    }
    let seen = seenDocs.get(taxId);
    if (!seen) { seen = new Set(); seenDocs.set(taxId, seen); }
    if (!seen.has(docRef.id)) {
      seen.add(docRef.id);
      a.docs.push({ ...docRef, matchedVia });
    }
  };
  const bumpVat = (a: Acc, rate: string, kind: string) => {
    const r = (rate || "0%").trim();
    const pct = parseFloat(r.replace('%', '')) || 0;
    // Real ETA VAT rates are 0–100%. Nonsense values come from deriving a rate
    // off a meaningless base (e.g. a 0.01 "fees" invoice whose VAT is a fixed
    // amount → 6,500,000%); such values must never be shown as a rate.
    if (pct <= 0 || pct > 100) return;
    if (!a.vat[r]) a.vat[r] = new Map();
    a.vat[r].set(kind, (a.vat[r].get(kind) || 0) + 1);
  };
  const bumpWht = (a: Acc, rate: string) => {
    const clean = positiveWhtRate(rate);
    if (clean) {
      a.whtRates.set(clean, (a.whtRates.get(clean) || 0) + 1);
      a.whtDocs++;
    }
  };

  const poolByTax = new Map<string, { name: string; invoices: any[] }>();
  for (const p of pool) {
    const t = taxIdDigits(p.seller_tax_id);
    if (!t) continue;
    if (p.doc_status && p.doc_status !== "Valid") continue;
    let e = poolByTax.get(t);
    if (!e) { e = { name: p.seller_name || "", invoices: [] }; poolByTax.set(t, e); }
    e.invoices.push(p);
    if (!e.name && p.seller_name) e.name = p.seller_name;
  }
  const hasInvoices = (taxId: string) => {
    const e = poolEntryFor(taxId);
    return !!(e && e.invoices.length);
  };
  // Exact, digit-normalised match only. Prefix/suffix matching used to make a
  // truncated id inherit a different supplier's name and VAT lines, which is
  // exactly the cross-supplier contamination this directory must avoid.
  function poolEntryFor(taxId: string): { name: string; invoices: any[] } | undefined {
    const t = taxIdDigits(taxId);
    return t ? poolByTax.get(t) : undefined;
  }

  for (const h of history) {
    let p: any = null;
    try { p = JSON.parse(h.data_json || "{}"); } catch {}
    if (!p || typeof p !== "object") continue;
    const hasImportEntries = Array.isArray(p.import_entries) && p.import_entries.length > 0;
    // Older snapshots can have import entries while doc_type is missing/blank.
    // Treat those as import documents so their entries are never attributed
    // through stale bank-level seller_tax_ids.
    const isImport = p.doc_type === "import" || hasImportEntries;
    const docRef: SupplierDocRef = {
      id: h.id,
      label: h.label || "",
      doc_type: isImport ? "import" : "bank",
      created_at: h.created_at || "",
      final_decision: p.final_decision || "",
      vatRate: p.vat_manual ? "Multi" : (p.vat_rate || "—"),
      whtRate: isImport ? (p.wht_rate || "—") : bankDocWhtRateLabel(p),
    };
    if (isImport) {
      (p.import_entries || []).forEach((e: any) => {
        // The attached pool invoice's seller is authoritative. A stray
        // "TAX ID: …" typed inside the service name (left over from a copied
        // line, or from another supplier) must never re-attribute the entry —
        // and its WHT-free flag — to an unrelated supplier.
        const taxId = resolveImportEntrySeller(e, pool).trim();
        if (!taxId) return;
        const entryTax = (x: any) => taxIdDigits(resolveImportEntrySeller(x, pool));
        const docEntries = (p.import_entries || []).filter((x: any) => entryTax(x) === taxIdDigits(taxId));
        const entryRates = docEntries.filter((x: any) => !x.free_wht).map((x: any) => positiveWhtRate(x.wht_rate)).filter(Boolean);
        const importWhtRate = summarizeWhtRates(entryRates) || (docEntries.length > 0 ? "0%" : "—");
        upsert(taxId, { ...docRef, whtRate: importWhtRate }, "", poolEntryFor(taxId)?.name || "", e.service_name || "");
        const a = acc.get(taxId)!;
        if (e.free_wht) a.whtCert = true;
        if (importEntryAppliedWht(e)) a.whtApplied = true;
        if (hasInvoices(taxId)) {
          // VAT comes from the actual invoices below; WHT is still withheld by us.
          bumpWht(a, e.wht_rate || "0%");
        } else {
          bumpVat(a, e.vat_rate || "0%", vatItemKind(e.service_name));
          bumpWht(a, e.wht_rate || "0%");
        }
      });
    } else {
      // A bank document belongs to a supplier only when one of its invoices
      // names that supplier. `seller_tax_ids` is a document-level scratch list
      // and can retain an id whose invoice was later removed or replaced; never
      // let it attribute a document with no actual invoices.
      const rawInvoices: any[] = Array.isArray(p.invoices) ? p.invoices : [];
      if (rawInvoices.length === 0) continue;
      const invoiceIds = new Set<string>();
      (p.invoices || []).forEach((inv: any) => {
        const id = taxIdDigits(inv?.seller_tax_id);
        if (id) invoiceIds.add(id);
      });
      const ids = new Set<string>();
      if (invoiceIds.size > 0) {
        invoiceIds.forEach((id) => ids.add(id));
        // Keep a fuller/truncated spelling of an invoice id, but ignore any
        // document-level id that no invoice actually references.
        const docIds = new Set<string>();
        (p.seller_tax_ids || []).forEach((x: string) => x && docIds.add(x.trim()));
        if (p.seller_tax_id) docIds.add(p.seller_tax_id.trim());
        for (const raw of docIds) {
          const id = taxIdDigits(raw);
          if (!id) continue;
          if ([...invoiceIds].some((inv) => inv === id || inv.startsWith(id) || inv.endsWith(id) || id.startsWith(inv) || id.endsWith(inv))) {
            ids.add(id);
          }
        }
      } else {
        // Legacy/manual documents without per-invoice seller ids still rely on
        // the document-level list.
        (p.seller_tax_ids || []).forEach((x: string) => x && x.trim() && ids.add(x.trim()));
        if (p.seller_tax_id) ids.add(p.seller_tax_id.trim());
      }
      const companyByTax = new Map<string, string>();
      (p.invoices || []).forEach((inv: any) => {
        const id = taxIdDigits(inv?.seller_tax_id);
        if (id && inv.company_name && !companyByTax.has(id)) {
          companyByTax.set(id, inv.company_name);
        }
      });
      // One bank document may list the same seller in both truncated and full
      // form (e.g. "686478" and "686478444"); keep only the complete IDs so the
      // truncated one does not spawn a phantom supplier.
      for (const taxId of dedupeTaxIds(ids)) {
        upsert(taxId, docRef, companyByTax.get(taxId) || "", poolEntryFor(taxId)?.name || "", companyByTax.get(taxId) || "");
        const a = acc.get(taxId)!;
        // A certificate is company-wide and sticky until it expires, so an
        // older document that withheld 1% must not cancel it. Only a document
        // that records the certificate *while still withholding* is a conflict
        // (a stale tick), and that document must not mark the supplier free.
        const docCert = (p.checklist && p.checklist.check_wht_cert?.s === "pass") || p.check_wht_cert;
        const docWht = docAppliedWht(p);
        if (docCert && !docWht) a.whtCert = true;
        if (docWht) a.whtApplied = true;
        const bankRates = bankDocWhtRates(p);
        for (const rate of bankRates) bumpWht(a, rate);
        if (!hasInvoices(taxId)) {
          bumpVat(a, p.vat_rate || "0%", vatItemKind(p.invoices?.[0]?.company_name || ""));
        }
      }
    }
  }

  // VAT per item type straight from the supplier's invoices in the pool.
  for (const [taxId, a] of acc) {
    const pe = poolEntryFor(taxId);
    if (!pe || !pe.invoices.length) continue;
    if (!a.name && pe.name) a.name = pe.name;
    if (!a.poolName && pe.name) a.poolName = pe.name;
    for (const inv of pe.invoices) {
      // Rates come straight from each invoice line (declared, or derived by the
      // backend from the line's own tax amount). Never derive from the invoice
      // total: it sums every added tax and produced nonsense rates.
      for (const l of (inv.rated_lines || [])) {
        const rate = Number(l.vat_rate) || 0;
        if (rate > 0) bumpVat(a, `${rate}%`, vatItemKind(String(l.description || "")));
      }
    }
  }

  const result: SupplierInfo[] = [];
  // NOTE: no cross-document tax-id merging. A truncated id (e.g. "61776869")
  // can be a prefix/suffix of a *different* supplier's full id (e.g.
  // "761776869"), so merging by prefix/suffix wrongly pulled unrelated documents
  // into a supplier. Truncated ids are now kept as their own supplier. Same
  // document duplicates are still collapsed by dedupeTaxIds above.
  for (const [taxId, a] of acc) {
    // NOTE: a certificate is NOT cancelled by past withholding. It stays in
    // force until it expires (registry valid_until) or is removed, so a
    // supplier that withheld 1% in the past but has since provided the
    // certificate is reported WHT-free.
    const vat: SupplierVatRow[] = Object.entries(a.vat)
      .map(([rate, kinds]) => {
        const sorted = [...kinds.entries()].sort((x, y) => y[1] - x[1]);
        return {
          rate,
          kinds: sorted.slice(0, 3).map(([kind]) => kind),
          allKinds: sorted.map(([kind, count]) => ({ kind, count })),
          count: sorted.reduce((n, [, c]) => n + c, 0),
        };
      })
      .sort((x, y) => y.count - x.count);
    const whtRate = a.whtRates.size
      ? summarizeWhtRates([...a.whtRates.keys()])
      : null;
    result.push({
      taxId,
      name: a.name || a.poolName || "",
      poolName: a.poolName || "",
      docCount: a.docs.length,
      docs: a.docs,
      vat,
      whtCert: a.whtCert,
    whtApplied: a.whtApplied,
      whtRate,
      whtDocs: a.whtDocs,
    });
  }
  result.sort((x, y) => y.docCount - x.docCount || x.taxId.localeCompare(y.taxId));
  return result;
};

function focusNext(current: HTMLElement) {
  const fields = document.querySelectorAll<HTMLElement>('.field-input, .field-select, button, textarea');
  const idx = Array.from(fields).indexOf(current);
  if (idx >= 0 && idx < fields.length - 1) {
    fields[idx + 1].focus();
  }
}

// Count "significant" characters (digits and the decimal point) before a caret
// offset, so the caret can be restored after a value is re-formatted.
const significantBefore = (s: string, caret: number): number =>
  (s.slice(0, caret).match(/[\d.]/g) || []).length;
const caretAfterFormat = (formatted: string, sigBefore: number): number => {
  if (sigBefore <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < formatted.length; i++) {
    if (/[\d.]/.test(formatted[i])) {
      seen++;
      if (seen === sigBefore) return i + 1;
    }
  }
  return formatted.length;
};

// The form data lives in a ref (not React state), so an input must own its text
// while the user types or WebKit/React can drop fast keystrokes and jump the
// caret to the end. These inputs are therefore uncontrolled: the DOM is only
// overwritten when the incoming value truly differs (loading a document, OCR
// prefill, programmatic set), which never happens mid-keystroke.
function useSyncedValue<T extends HTMLInputElement | HTMLTextAreaElement>(
  ref: { current: T | null }, value: string
) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Do not overwrite the field while the user is typing; doing so moves the
    // caret to the end on every parent update.
    if (document.activeElement === el) return;
    if (el.value !== value) el.value = value;
  }, [value]);
}

function Input({ label, sub, value, onChange, width, confidence, numeric, maxDecimals }: {
  label: string; sub?: string; value: string; onChange: (v: string) => void; width?: number; confidence?: number;
  numeric?: boolean; maxDecimals?: number;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useSyncedValue(ref, value);
  const dot = confidence !== undefined ? (
    <span className={`conf-dot ${confidence >= 0.67 ? "conf-high" : confidence >= 0.33 ? "conf-med" : "conf-low"}`}
          title={`OCR confidence: ${(confidence * 100).toFixed(0)}%${confidence >= 0.67 ? " ✓" : confidence >= 0.33 ? " ~" : " ✗"}`}
    />
  ) : null;
  return (
    <div className="field" style={width ? { maxWidth: width } : {}}>
      <label className="field-label">{dot}{label}{sub ? <><br /><span className="field-sub">{sub}</span></> : null}</label>
      <input
        ref={ref}
        className={"field-input" + (confidence !== undefined && confidence < 0.33 ? " conf-low-input" : "")}
        type="text" inputMode={numeric ? "decimal" : "text"} defaultValue={value}
        onChange={e => {
          if (!numeric) { onChange(e.target.value); return; }
          const el = e.currentTarget;
          const raw = el.value;
          const caret = el.selectionStart ?? raw.length;
          const next = formatNumberInput(raw, maxDecimals);
          if (next !== raw) {
            const sig = significantBefore(raw, caret);
            el.value = next;
            const pos = caretAfterFormat(next, sig);
            el.setSelectionRange(pos, pos);
          }
          onChange(next);
        }}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); focusNext(e.currentTarget); }
          if (e.key === 'Escape') { e.currentTarget.blur(); }
        }}
      />
    </div>
  );
}

// Glass dropdown used by the Invoice Pool filters and the History sort: a frosted
// control with a chevron pinned to the right (it never shifts with the selected
// text) and a glass popover menu instead of the native select list. Optionally
// searchable (used for the long seller list).
function GlassSelect({ value, options, onChange, allLabel, searchable, searchPlaceholder, className, portal, disabled }: {
  value: string;
  options: { value: string; label: string }[];
  onChange: (v: string) => void;
  allLabel?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  className?: string;
  /** Render the menu on document.body so it is never clipped by a scroll container. */
  portal?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0, minWidth: 0 });
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const place = useCallback(() => {
    if (!ref.current) return;
    const r = ref.current.getBoundingClientRect();
    setMenuPos({ top: r.bottom + 6, left: r.left, minWidth: r.width });
  }, []);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [open]);
  useEffect(() => {
    if (!open || !portal) return;
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => { window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [open, portal, place]);
  useEffect(() => {
    if (open && searchable) {
      setQ("");
      const id = setTimeout(() => searchRef.current?.focus(), 0);
      return () => clearTimeout(id);
    }
  }, [open, searchable]);
  const current = (allLabel && value === "all") ? allLabel : (options.find(o => o.value === value)?.label ?? (allLabel || ""));
  const pick = (v: string) => { onChange(v); setOpen(false); };
  const ql = q.trim().toLowerCase();
  const opts = ql ? options.filter(o => o.label.toLowerCase().includes(ql) || o.value.toLowerCase().includes(ql)) : options;
  const showAll = !!allLabel && (!ql || allLabel.toLowerCase().includes(ql));
  const menu = (
    <div
      className={`fsel-menu${portal ? " fsel-menu-portal" : ""}`}
      ref={menuRef}
      style={portal ? { position: "fixed", top: menuPos.top, left: menuPos.left, minWidth: menuPos.minWidth } : undefined}
    >
      {searchable && (
        <input
          ref={searchRef}
          className="fsel-search"
          placeholder={searchPlaceholder || ""}
          value={q}
          onChange={e => setQ(e.target.value)}
        />
      )}
      {showAll && (
        <div className={`fsel-opt${value === "all" ? " sel" : ""}`} onClick={() => pick("all")}>
          <span className="lbl">{allLabel}</span>{value === "all" && <span className="check">✓</span>}
        </div>
      )}
      {opts.map(o => (
        <div key={o.value} className={`fsel-opt${value === o.value ? " sel" : ""}`} onClick={() => pick(o.value)}>
          <span className="lbl">{o.label}</span>{value === o.value && <span className="check">✓</span>}
        </div>
      ))}
      {opts.length === 0 && !showAll && <div className="fsel-empty">—</div>}
    </div>
  );
  return (
    <div className={`fsel${className ? " " + className : ""}`} ref={ref}>
      <button type="button" disabled={disabled} className={`fsel-btn${open ? " open" : ""}`} onClick={() => setOpen(o => !o)}>
        <span className="val">{current}</span>
        <svg className="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9" /></svg>
      </button>
      {open && (portal ? createPortal(menu, document.body) : menu)}
    </div>
  );
}

// Compact glass dropdown for percentage/rate fields. Uses a portalled menu so
// it is not clipped by the provider table's horizontal scroll container.
function RateSelect({ value, options, onChange, className, disabled }: {
  value: string;
  options: string[];
  onChange: (v: string) => void;
  className?: string;
  disabled?: boolean;
}) {
  const list = options.length ? options : ["0%"];
  const v = list.includes(value) ? value : list[0];
  return (
    <GlassSelect
      value={v}
      options={list.map(o => ({ value: o, label: o }))}
      onChange={onChange}
      className={`compact-select${className ? " " + className : ""}`}
      portal
      disabled={disabled}
    />
  );
}

// Glass date control: a styled field that toggles a glass calendar popover.
// (The native picker can't be closed programmatically, so we render our own.)
function GlassDate({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const pad = (n: number) => String(n).padStart(2, "0");
  const toIso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const selected = value ? new Date(value + "T00:00:00") : null;
  const today = new Date();
  const [view, setView] = useState(() => {
    const d = selected ?? today;
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const label = selected ? selected.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";

  const place = useCallback(() => {
    const b = btnRef.current;
    if (!b) return;
    const r = b.getBoundingClientRect();
    const width = 252;
    let left = r.left;
    if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
    if (left < 8) left = 8;
    setPos({ top: r.bottom + 6, left });
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place]);

  const toggle = () => {
    if (open) { setOpen(false); return; }
    const d = selected ?? new Date();
    setView({ y: d.getFullYear(), m: d.getMonth() });
    place();
    setOpen(true);
  };

  const firstDay = new Date(view.y, view.m, 1).getDay();
  const daysInMonth = new Date(view.y, view.m + 1, 0).getDate();
  const todayIso = toIso(today);
  const cells: (number | null)[] = [];
  for (let i = 0; i < firstDay; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  const monthName = new Date(view.y, view.m, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const prevMonth = () => setView(v => v.m === 0 ? { y: v.y - 1, m: 11 } : { y: v.y, m: v.m - 1 });
  const nextMonth = () => setView(v => v.m === 11 ? { y: v.y + 1, m: 0 } : { y: v.y, m: v.m + 1 });

  return (
    <span className="date-field-wrap">
      <button ref={btnRef} type="button" className={`date-field${open ? " open" : ""}`} onClick={toggle}>
        <svg className="cal" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
        <span>{label || placeholder}</span>
      </button>
      {open && createPortal(
        <div className="cal-pop" ref={popRef} style={{ position: "fixed", top: pos.top, left: pos.left }}>
          <div className="cal-head">
            <button type="button" className="cal-nav" onClick={prevMonth}>‹</button>
            <span className="cal-title">{monthName}</span>
            <button type="button" className="cal-nav" onClick={nextMonth}>›</button>
          </div>
          <div className="cal-grid">
            {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => <span key={i} className="cal-dow">{d}</span>)}
            {cells.map((d, i) => d === null ? <span key={"e" + i} /> : (() => {
              const iso = toIso(new Date(view.y, view.m, d));
              return (
                <button type="button" key={i} className={`cal-day${iso === value ? " sel" : ""}${iso === todayIso ? " today" : ""}`}
                  onClick={() => { onChange(iso); setOpen(false); }}>{d}</button>
              );
            })())}
          </div>
          <div className="cal-foot">
            <button type="button" className="cal-quick" onClick={() => { onChange(todayIso); setOpen(false); }}>Today</button>
            {value && <button type="button" className="cal-quick" onClick={() => { onChange(""); setOpen(false); }}>Clear</button>}
          </div>
        </div>,
        document.body
      )}
    </span>
  );
}

function Computed({ label, sub, value, highlight }: { label: string; sub?: string; value: number; highlight?: boolean }) {
  const negative = value < 0;
  const cls = `computed-value${highlight ? " highlight" : ""}${negative ? " negative" : ""}`;
  const color = negative ? "var(--red)" : "var(--green)";
  return (
    <div className="field">
      <label className="field-label">{label}{sub ? <><br /><span className="field-sub">{sub}</span></> : null}</label>
      <div className={cls} style={{ color, borderColor: color }}>{fmt(value)}</div>
    </div>
  );
}

function FastInput({ value, onChange, onBlur, className, type, rows, style, placeholder, maxLength }: {
  value: string; onChange: (v: string) => void; onBlur?: (v: string) => string | void; className?: string; type?: string; rows?: number; style?: React.CSSProperties; placeholder?: string; maxLength?: number;
}) {
  const ref = useRef<any>(null);
  useSyncedValue(ref, value);

  const autoHeight = useCallback(() => {
    const el = ref.current as HTMLTextAreaElement | null;
    if (rows && el) {
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 'px';
    }
  }, [rows]);
  useEffect(() => { autoHeight(); }, [value, autoHeight]);

  if (rows) {
    return <textarea
      ref={ref}
      className={className || "field-input"}
      defaultValue={value}
      placeholder={placeholder}
      rows={rows}
      maxLength={maxLength}
      style={{ resize: 'none', overflowY: 'hidden', minHeight: '32px', ...style }}
      onChange={e => { onChange(e.target.value); autoHeight(); }}
      onBlur={onBlur ? e => { const out = onBlur(e.currentTarget.value); if (typeof out === "string") e.currentTarget.value = out; } : undefined}
      onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.blur(); }}
    />;
  }
  return <input ref={ref} className={className || "field-input"} type={type || "text"} defaultValue={value}
    placeholder={placeholder}
    maxLength={maxLength}
    style={style}
    onChange={e => onChange(e.target.value)}
    onBlur={onBlur ? e => { const out = onBlur(e.currentTarget.value); if (typeof out === "string") e.currentTarget.value = out; } : undefined} />;
}

// Numeric input that live-formats amounts with thousand separators as the
// user types (e.g. 1000 -> 1,000). The raw comma-free value is passed to
// onChange so the underlying parse logic is unaffected. It is uncontrolled so
// fast typing never drops a digit, and the caret is kept in place while the
// text is re-formatted.
function NumericInput({ value, onChange, className, style, maxDecimals }: {
  value: string; onChange: (v: string) => void; className?: string; style?: React.CSSProperties; maxDecimals?: number;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useSyncedValue(ref, value);
  return <input ref={ref} className={className || "field-input"} type="text" inputMode="decimal" defaultValue={value}
    style={style}
    onChange={e => {
      const el = e.currentTarget;
      const raw = el.value;
      const caret = el.selectionStart ?? raw.length;
      const formatted = formatNumberInput(raw, maxDecimals);
      if (formatted !== raw) {
        const sig = significantBefore(raw, caret);
        el.value = formatted;
        const pos = caretAfterFormat(formatted, sig);
        el.setSelectionRange(pos, pos);
      }
      onChange(formatted);
    }} />;
}

// Collapsible wrapper for the Bank tab. The card content renders inside; its
// own <h3> is hidden so this toggle header is the single title (with a summary
// of the card's key result).
function CollapsibleSection({ id, title, summary, summaryClass, defaultOpen = true, children }: {
  id?: string; title: React.ReactNode; summary?: React.ReactNode; summaryClass?: string; defaultOpen?: boolean; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="card bank-anchor bank-collapsible" id={id}>
      <div
        className="card-toggle"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen(o => !o); } }}
      >
        <span className="card-title">{title}</span>
        {summary != null && summary !== "" && <span className={`card-summary${summaryClass ? ` ${summaryClass}` : ""}`}>{summary}</span>}
        <span className="card-chev" style={{ transform: open ? "rotate(90deg)" : "rotate(0deg)" }}><IconChevronRight size={14} /></span>
      </div>
      {open && <div className="card-collapse-body">{children}</div>}
    </section>
  );
}

interface SnapshotInvoiceSummary {
  no: string; amount: string; seller: string; uuid: string; currency: string; exchange_rate: number;
}
interface SnapshotSummary {
  v: number;
  doc_type: string;
  final_decision: string;
  auditor: string;
  paid: boolean;
  paid_at: string;
  paid_by: string;
  draft_no: number | null;
  doc_serial: string;
  doc_currency: string;
  currency: string;
  remainder_of: string;
  tax_ids: string[];
  sellers: string[];
  invoices: SnapshotInvoiceSummary[];
  wht_free: boolean;
  val_10A: string;
  payment_exchange_rate: string;
}

interface HistoryEntry {
  id: number; label: string; notes: string; created_at: string; owner?: string;
  delete_requested_at?: string | null; delete_requested_by?: string | null;
  /** Local soft-delete stamp + actor (Trash only). */
  deleted_at?: string | null; deleted_by?: string | null;
  data_json?: string; final_decision?: string; doc_type?: string; auditor?: string;
  paid?: boolean; paid_at?: string; paid_by?: string;
  /** Derived summary fields (populated from list_history_summaries). */
  summary?: SnapshotSummary | null;
  doc_serial?: string; doc_currency?: string; currency?: string; remainder_of?: string;
  draft_no?: number | null; taxIds?: string[]; sellers?: string[]; invoices?: SnapshotInvoiceSummary[];
  val_10A?: string; payment_exchange_rate?: string; whtFree?: boolean;
  /** True when the row came from Supabase (id is the remote id). */
  remote?: boolean;
  ts?: number;
}

// Build the lightweight snapshot metadata used by list views, the saved-docs
// index and quick search without loading the full document again. Keep this in
// sync with history.rs::snapshot_summary and supabase/snapshot_summaries.sql.
const buildSnapshotSummary = (input: any): SnapshotSummary => {
  const p = input && typeof input === "object" ? input : {};
  const rawDocType = String(p.doc_type || "");
  const docType = rawDocType || "bank";
  const isImport = docType === "import";
  const invoices: SnapshotInvoiceSummary[] = [];
  const sellers: string[] = [];
  const taxIds: string[] = [];
  const addUnique = (list: string[], value: string) => {
    if (value && !list.includes(value)) list.push(value);
  };
  const text = (v: any) => (v == null ? "" : String(v));
  if (isImport) {
    for (const e of (Array.isArray(p.import_entries) ? p.import_entries : [])) {
      if (!e || typeof e !== "object") continue;
      if (e.attached_invoice) invoices.push({
        no: text(e.attached_invoice),
        amount: text(e.amount),
        seller: String(e.seller_tax_id || "").trim(),
        uuid: String(e.attached_uuid || "").trim(),
        currency: String(e.currency || "").trim(),
        exchange_rate: Number(e.exchange_rate) || 0,
      });
      if (e.company_name) {
        const name = String(e.company_name).trim();
        if (name) addUnique(sellers, name);
      }
      // Attached entries belong to the claimed invoice's seller; a stray
      // "TAX ID: …" in the service name must not re-attribute the line.
      const sid = (e.attached_invoice || e.attached_uuid)
        ? (String(e.seller_tax_id || "").trim() || extractTaxIdFromName(String(e.service_name || "")))
        : extractTaxIdFromName(String(e.service_name || ""));
      if (sid) addUnique(taxIds, String(sid).trim());
    }
  } else {
    for (const id of (Array.isArray(p.seller_tax_ids) ? p.seller_tax_ids : [])) {
      if (id) addUnique(taxIds, String(id).trim());
    }
    if (p.seller_tax_id) addUnique(taxIds, String(p.seller_tax_id).trim());
    for (const inv of (Array.isArray(p.invoices) ? p.invoices : [])) {
      if (!inv || typeof inv !== "object") continue;
      if (inv.invoice_no) invoices.push({
        no: text(inv.invoice_no),
        amount: text(inv.amount),
        seller: String(inv.seller_tax_id || "").trim(),
        uuid: String(inv.attached_uuid || "").trim(),
        currency: String(inv.currency || "").trim(),
        exchange_rate: Number(inv.exchange_rate) || 0,
      });
      if (inv.company_name) {
        const name = String(inv.company_name).trim();
        if (name) addUnique(sellers, name);
      }
      if (inv.seller_tax_id) addUnique(taxIds, String(inv.seller_tax_id).trim());
    }
  }
  const entries = Array.isArray(p.import_entries) ? p.import_entries : [];
  const certPass = p.checklist?.check_wht_cert?.s === "pass";
  const bankWhtApplied = !isImport && docAppliedWht(p);
  const importWhtApplied = isImport && entries.some(importEntryAppliedWht);
  const whtFree = isImport
    ? ((entries.some((e: any) => !!e?.free_wht) || certPass) && !importWhtApplied)
    : ((certPass || !!p.check_wht_cert) && !bankWhtApplied);
  const rawCurrency = text(p.doc_currency);
  let currency = "EGP";
  if (rawCurrency) {
    currency = rawCurrency.toUpperCase();
  } else {
    const curs = (Array.isArray(p.invoices) ? p.invoices : [])
      .map((inv: any) => String(inv?.currency || "").toUpperCase())
      .filter(Boolean);
    currency = curs.find((c: string) => c !== "EGP") || "EGP";
  }
  const draftNo = (typeof p.draft_no === "number" && Number.isFinite(p.draft_no) && p.draft_no >= 1)
    ? p.draft_no
    : null;
  return {
    v: 1,
    doc_type: docType,
    final_decision: text(p.final_decision),
    auditor: text(p.auditor),
    paid: p.paid === true,
    paid_at: text(p.paid_at),
    paid_by: text(p.paid_by),
    draft_no: draftNo,
    doc_serial: text(p.doc_serial),
    doc_currency: rawCurrency,
    currency,
    remainder_of: text(p.remainder_of),
    tax_ids: taxIds,
    sellers,
    invoices,
    wht_free: whtFree,
    val_10A: text(p.val_10A),
    payment_exchange_rate: text(p.payment_exchange_rate),
  };
};

const normalizeSnapshotSummary = (raw: any): SnapshotSummary => {
  let obj: any = raw;
  if (typeof obj === "string") {
    try { obj = JSON.parse(obj); } catch { obj = null; }
  }
  if (!obj || typeof obj !== "object") return buildSnapshotSummary({});
  const text = (v: any) => (v == null ? "" : String(v));
  const invoices: SnapshotInvoiceSummary[] = Array.isArray(obj.invoices)
    ? obj.invoices.filter((x: any) => x && typeof x === "object").map((x: any) => ({
        no: text(x.no),
        amount: text(x.amount),
        seller: text(x.seller),
        uuid: text(x.uuid),
        currency: text(x.currency),
        exchange_rate: Number(x.exchange_rate) || 0,
      }))
    : [];
  const draftRaw = obj.draft_no;
  const draftNo = typeof draftRaw === "number" && Number.isFinite(draftRaw) && draftRaw >= 1
    ? draftRaw
    : null;
  return {
    v: Number(obj.v) || 1,
    doc_type: typeof obj.doc_type === "string" && obj.doc_type ? obj.doc_type : "bank",
    final_decision: text(obj.final_decision),
    auditor: text(obj.auditor),
    paid: obj.paid === true,
    paid_at: text(obj.paid_at),
    paid_by: text(obj.paid_by),
    draft_no: draftNo,
    doc_serial: text(obj.doc_serial),
    doc_currency: text(obj.doc_currency),
    currency: typeof obj.currency === "string" && obj.currency ? obj.currency : "EGP",
    remainder_of: text(obj.remainder_of),
    tax_ids: Array.isArray(obj.tax_ids) ? obj.tax_ids.map((x: any) => String(x)).filter(Boolean) : [],
    sellers: Array.isArray(obj.sellers) ? obj.sellers.map((x: any) => String(x)).filter(Boolean) : [],
    invoices,
    wht_free: obj.wht_free === true,
    val_10A: text(obj.val_10A),
    payment_exchange_rate: text(obj.payment_exchange_rate),
  };
};

const isUsableSnapshotSummary = (raw: any): boolean => {
  let obj = raw;
  if (typeof obj === "string") {
    try { obj = JSON.parse(obj); } catch { return false; }
  }
  return !!obj && typeof obj === "object" && !Array.isArray(obj)
    && typeof obj.doc_type === "string"
    && Object.prototype.hasOwnProperty.call(obj, "paid")
    && Object.prototype.hasOwnProperty.call(obj, "final_decision");
};

const resolveSnapshotSummary = (row: any): SnapshotSummary => {
  const raw = row?.summary;
  if (isUsableSnapshotSummary(raw)) return normalizeSnapshotSummary(raw);
  if (row?.data_json) {
    try { return buildSnapshotSummary(JSON.parse(row.data_json)); } catch {}
  }
  return buildSnapshotSummary({});
};

const summaryEntryFields = (s: SnapshotSummary) => ({
  final_decision: s.final_decision,
  doc_type: s.doc_type,
  auditor: s.auditor,
  paid: s.paid,
  paid_at: s.paid_at,
  paid_by: s.paid_by,
  doc_serial: s.doc_serial,
  doc_currency: s.doc_currency,
  currency: s.currency,
  remainder_of: s.remainder_of,
  draft_no: s.draft_no,
  taxIds: s.tax_ids,
  sellers: s.sellers,
  invoices: s.invoices,
  val_10A: s.val_10A,
  payment_exchange_rate: s.payment_exchange_rate,
  whtFree: s.wht_free,
  summary: s,
});

// Read local snapshot summaries (no full data payload); older desktop builds
// fall back to list_history when the summary command is not available.
async function listLocalSnapshotSummaries(search: string): Promise<HistoryEntry[]> {
  try {
    return await invoke<HistoryEntry[]>("list_history_summaries", { search });
  } catch {
    return await invoke<HistoryEntry[]>("list_history", { search });
  }
}

const normalizeId = (s: string) => (s || "").toUpperCase().replace(/\s+/g, "");

// Pick an alert tone from the message text, so the glass alert can show the
// right status icon/colour without every caller passing a severity.
function alertKind(msg: string): "ok" | "error" | "warn" | "info" {
  const m = (msg || "").toLowerCase();
  if (/(cannot|can't|already exists|failed|error|unable|invalid|无法|失败|已存在|错误|不能|请选择|请填写)/.test(m)) return "error";
  if (/(saved|synced|success|exported|deleted|uploaded|claimed|restored|已保存|已同步|成功|已导出|已删除|已上传|已认领|已恢复|已是最新)/.test(m)) return "ok";
  if (/(warning|注意)/.test(m)) return "warn";
  return "info";
}

// Reliable numeric timestamp for sorting snapshots. Remote rows are shown with a
// locale-formatted date (not sortable), so we keep the epoch separately.
function snapshotTs(s: string | undefined): number {
  if (!s) return 0;
  const direct = Date.parse(s);
  if (!Number.isNaN(direct)) return direct;
  const alt = Date.parse(String(s).replace(" ", "T"));
  return Number.isNaN(alt) ? 0 : alt;
}

// Mirrors service_matches_invoice in src-tauri/src/eta_xml.rs: returns true when an
// invoice id appears in a service name (as a whole "Inv:" suffix or any standalone token).
const serviceNameContainsInvoice = (serviceName: string, invoiceId: string): boolean => {
  const invNorm = normalizeId(invoiceId);
  if (!invNorm) return false;
  const upper = (serviceName || "").toUpperCase();
  const candidates: string[] = [normalizeId(upper)];
  const invIdx = upper.indexOf("INV:");
  if (invIdx >= 0) candidates.push(normalizeId(upper.slice(invIdx + 4)));
  // Match a standalone invoice id, but not a segment of a compound number.
  // For example, invoice 210 must not match "Commercial Invoice: 210-2026-173":
  // that string is a different supplier invoice number whose first segment
  // happens to be 210.
  const tokenRe = /[A-Z0-9]+/g;
  let token: RegExpExecArray | null;
  while ((token = tokenRe.exec(upper))) {
    const start = token.index;
    const end = start + token[0].length;
    const before = start > 0 ? upper[start - 1] : "";
    const after = end < upper.length ? upper[end] : "";
    if (before === "-" || before === "/" || after === "-" || after === "/") continue;
    if (normalizeId(token[0]) === invNorm) return true;
  }
  return candidates.some((c) => {
    if (!c) return false;
    return c === invNorm || (invNorm.length >= 4 && (c.endsWith(invNorm) || c.startsWith(invNorm)));
  });
};

// Resolve the seller of an import entry against the invoice pool. For entries
// attached to a pool invoice, that invoice's seller is authoritative — a stray
// "TAX ID: …" typed inside the service name must never re-attribute the line
// to another supplier. Priority: exact UUID → invoice id whose seller agrees
// with the stored field → unique invoice-id match → stored field → name tax id.
// Unattached free-text entries keep using the tax id parsed from the name.
const poolRowForImportEntry = (e: any, pool: any[]): any | null => {
  if (!e) return null;
  const eu = String(e.attached_uuid || "").trim();
  if (eu) {
    // A known UUID is exact identity. If the pool row is missing, never fall
    // back to the invoice number: numbers like "1" repeat across suppliers and
    // would attach this line to a completely different company.
    return pool.find(p => String(p?.uuid || "").trim() === eu) || null;
  }
  const inv = String(e.attached_invoice || "").trim();
  if (!inv) return null;
  const candidates = pool.filter(p => String(p?.invoice_id || "").trim() === inv);
  if (candidates.length === 0) return null;
  const sameSeller = (p: any, raw: string) => {
    const ps = taxIdDigits(p?.seller_tax_id);
    const rs = taxIdDigits(raw);
    return rs ? ps === rs : String(p?.seller_tax_id || "").trim() === String(raw || "").trim();
  };
  const nameTax = extractTaxIdFromName(e.service_name || "");
  // An invoice number like "14" or "28" can exist under several suppliers.
  // Only resolve a legacy (no-UUID) attachment when its visible tax id or the
  // stored seller explicitly agrees with a candidate; never let a single
  // same-numbered pool row hijack an entry to an unrelated supplier.
  if (nameTax) return candidates.find(p => sameSeller(p, nameTax)) || null;
  const es = String(e.seller_tax_id || "").trim();
  if (es) return candidates.find(p => sameSeller(p, es)) || null;
  return null;
};

const attachedImportEntryMatchesVisibleProvider = (e: any, row: any): boolean => {
  if (!e || !row) return false;
  const rawName = String(e.service_name || "").trim();
  if (!rawName) return false;
  const name = rawName.replace(/\s+/g, " ").toLowerCase();
  const canonical = providerCodeCanonicalServiceName(row.seller_name, row.seller_tax_id, "")
    .replace(/\s+/g, " ").toLowerCase();
  if (canonical && name === canonical) return true;
  const nameTax = taxIdDigits(extractTaxIdFromName(rawName));
  const rowTax = taxIdDigits(row.seller_tax_id);
  if (nameTax && rowTax) return nameTax === rowTax;
  const sellerName = String(row.seller_name || "").trim().replace(/\s+/g, " ").toLowerCase();
  if (sellerName.length >= 4 && name.includes(sellerName)) return true;
  const invoiceId = String(row.invoice_id || "").trim();
  if (invoiceId && serviceNameContainsInvoice(rawName, invoiceId)) return true;
  return false;
};

const resolveImportEntrySeller = (e: any, pool: any[]): string => {
  if (!e) return "";
  const attached = !!(e.attached_invoice || e.attached_uuid);
  const field = String(e.seller_tax_id || "").trim();
  const nameTax = extractTaxIdFromName(e.service_name || "");
  if (!attached) {
    // Free-text rows: only the tax id the user actually wrote is trustworthy.
    // The hidden field on old free-text rows was auto-guessed from invoice
    // number substrings (e.g. "1") and is routinely wrong.
    return nameTax;
  }
  const row = poolRowForImportEntry(e, pool);
  if (row) {
    const fromPool = String(row.seller_tax_id || "").trim();
    if (fromPool && attachedImportEntryMatchesVisibleProvider(e, row)) return fromPool;
    // A visible TAX ID is the identity shown to the user. Do not let a stale
    // hidden attachment (for example an old loose "14-548" ⇢ "14" match)
    // pull the document into an unrelated supplier's directory card.
    if (nameTax) return nameTax;
    return "";
  }
  if (nameTax) return nameTax;
  // Without a matching pool row, trust a legacy hidden field only when the
  // attached invoice number is visibly present in the service name.
  const attachedInvoice = String(e.attached_invoice || "").trim();
  if (attachedInvoice && serviceNameContainsInvoice(String(e.service_name || ""), attachedInvoice)
      && taxIdDigits(field).length === 9) return field;
  return "";
};

// The seller tax id an import entry belongs to (explicit, or embedded in the name).
const entrySellerOf = (e: any): string =>
  String(extractTaxIdFromName(e?.service_name || "") || e?.seller_tax_id || "").trim();

// Whether an import entry already represents a given pool invoice. Invoice ids
// like "61" repeat across suppliers, so when both sides identify a seller they
// must agree; UUIDs are compared exactly when present.
const entryMatchesPoolInvoice = (e: any, p: any): boolean => {
  if (!e || !p) return false;
  const eu = String(e.attached_uuid || "").trim();
  const pu = String(p.uuid || "").trim();
  if (eu && pu) return eu === pu;
  const sameId = e.attached_invoice === p.invoice_id || serviceNameContainsInvoice(e.service_name || "", p.invoice_id || "");
  if (!sameId) return false;
  const es = entrySellerOf(e);
  const ps = String(p.seller_tax_id || "").trim();
  return !es || !ps || es === ps;
};

// Bank-invoice equivalent: match a form invoice line to a pool row.
const invoiceMatchesPoolRow = (inv: any, p: any): boolean => {
  if (!inv || !p) return false;
  const iu = String(inv.attached_uuid || "").trim();
  const pu = String(p.uuid || "").trim();
  if (iu && pu) return iu === pu;
  if (String(inv.invoice_no || "") !== String(p.invoice_id || "")) return false;
  const is = String(inv.seller_tax_id || "").trim();
  const ps = String(p.seller_tax_id || "").trim();
  return !is || !ps || is === ps;
};

// Pool document kind: I = invoice, C = credit note, D = debit note. Credit
// notes cancel invoices; they are never payable themselves.
const poolDocKind = (p: any): string => {
  const k = String(p?.doc_kind || "").trim().toUpperCase();
  return k || "I";
};
const isCreditNote = (p: any): boolean => poolDocKind(p) === "C";
const isDebitNote = (p: any): boolean => poolDocKind(p) === "D";
const isCancelledByCredit = (p: any): boolean => !!p?.cancelled;
const isPoolDeletedRow = (p: any): boolean =>
  String(p?.delete_requested_by || "") === POOL_DELETED_MARKER;
// Only real, valid, unclaimed-or-claimed invoices can be attached. Credit
// notes, invoices cancelled by a credit note, rejected/cancelled ETA documents
// and rows pending deletion are all blocked.
const poolRowUsable = (p: any): boolean =>
  !!p &&
  !isCreditNote(p) &&
  !isCancelledByCredit(p) &&
  (!p.doc_status || p.doc_status === "Valid") &&
  p.delete_requested_at == null;

const dailySyncErrorText = (e: any, t: (zh: string, en: string) => string): string => {
  const msg = String(e?.message || e || "");
  if (/report_date|deleted_at|schema cache|column .* does not exist/i.test(msg)) {
    return t(
      "云端 Daily Entries 表缺少新字段。请在 Supabase SQL Editor 运行 supabase/daily_entries.sql。",
      "The cloud Daily Entries table is missing a column. Run supabase/daily_entries.sql in the Supabase SQL Editor."
    );
  }
  if (/relation .*daily_entries.* does not exist|daily_entries.*not found|Could not find the table/i.test(msg)) {
    return t(
      "尚未创建 Daily Entries 云表。请先运行 supabase/daily_entries.sql。",
      "The Daily Entries cloud table does not exist. Run supabase/daily_entries.sql first."
    );
  }
  if (/not authenticated|jwt|session/i.test(msg)) {
    return t("登录已过期，请重新登录。", "Your session expired. Please sign in again.");
  }
  return msg;
};

// File identity is `<name>|<report date>`; show the report date as a readable
// suffix without exposing the separator in the file list.
const deSourceLabel = (s: string): string => String(s || "").replace(/\|(?=\d{2}-\d{2}-\d{4}$)/, " · ");

// Settings toggles that hide individual action buttons. Stored locally so each
// user can keep their own layout when the app restarts.
type HiddenButtonKey = "markFreeZone" | "restoreDocClaims" | "restoreAllClaims";
type HiddenButtons = Record<HiddenButtonKey, boolean>;
const DEFAULT_HIDDEN_BUTTONS: HiddenButtons = { markFreeZone: false, restoreDocClaims: false, restoreAllClaims: false };
const HIDDEN_BUTTONS_STORAGE_KEY = "vouchify_hidden_buttons";
const readHiddenButtons = (): HiddenButtons => {
  try {
    const saved = JSON.parse(localStorage.getItem(HIDDEN_BUTTONS_STORAGE_KEY) || "{}");
    return { ...DEFAULT_HIDDEN_BUTTONS, ...saved };
  } catch { return { ...DEFAULT_HIDDEN_BUTTONS }; }
};

type QuickSearchItem = {
  type: "doc" | "supplier" | "pool" | "page";
  group: string;
  icon: any;
  tone: string;
  title: string;
  sub: string;
  badge: string;
  badgeTone: string;
  action: () => void;
  key: string;
  hay: string;
};

type QuickSearchFilter = "all" | "doc" | "supplier" | "pool" | "page";

// The palette owns its query/filter/selection state so typing never re-renders
// the rest of the app (which includes the large active tab).
const QuickSearchPalette = memo(function QuickSearchPalette({
  items, onClose, t, docCount, supplierCount, poolCount,
}: {
  items: QuickSearchItem[];
  onClose: () => void;
  t: (zh: string, en: string) => string;
  docCount: number;
  supplierCount: number;
  poolCount: number;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<QuickSearchFilter>("all");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    return items.filter((it) => {
      if (filter !== "all" && it.type !== filter) return false;
      if (!terms.length) return true;
      return terms.every((term) => it.hay.includes(term) || it.title.toLowerCase().includes(term) || it.sub.toLowerCase().includes(term));
    }).slice(0, 40);
  }, [items, query, filter]);

  useEffect(() => { inputRef.current?.focus(); }, []);

  useEffect(() => {
    if (index >= filtered.length) setIndex(Math.max(0, filtered.length - 1));
  }, [filtered.length, index]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setIndex((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if (e.key === "Enter") {
        const item = filtered[index];
        if (item) {
          e.preventDefault();
          item.action();
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filtered, index, onClose]);

  return (
    <div className="qs-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="qs-palette" role="dialog" aria-label={t("快速搜索", "Quick search")}>
        <div className="qs-input-row">
          <IconSearch size={18} />
          <input
            ref={inputRef}
            className="qs-input"
            type="text"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
            placeholder={t("搜索发票、供应商、文档…", "Search invoices, suppliers, documents…")}
            autoComplete="off"
            spellCheck={false}
          />
          <button className="qs-esc" type="button" onClick={onClose}><kbd>Esc</kbd></button>
        </div>
        <div className="qs-filters" role="tablist" aria-label={t("结果类型", "Result types")}>
          {([
            ["all", t("全部", "All")],
            ["doc", t("文档", "Documents")],
            ["supplier", t("供应商", "Suppliers")],
            ["pool", t("发票池", "Pool")],
            ["page", t("页面", "Pages")],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`qs-filter${filter === key ? " on" : ""}`}
              onClick={() => { setFilter(key); setIndex(0); }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="qs-results">
          {filtered.length === 0 ? (
            <div className="qs-empty">
              <div className="qs-empty-icon"><IconSearch size={18} /></div>
              <b>{query.trim() ? t(`未找到 “${query}”`, `No matches for "${query}"`) : t("输入以搜索", "Type to search")}</b>
              <span>{t("试试单据号、供应商名称或页面标题。", "Try a serial, supplier name, or page title.")}</span>
            </div>
          ) : (() => {
            const groups: Array<{ name: string; items: typeof filtered }> = [];
            for (const item of filtered) {
              const last = groups[groups.length - 1];
              if (!last || last.name !== item.group) groups.push({ name: item.group, items: [item] });
              else last.items.push(item);
            }
            let idx = -1;
            return groups.map((g) => (
              <div className="qs-group" key={g.name}>
                <div className="qs-group-head">{g.name}</div>
                {g.items.map((item) => {
                  idx += 1;
                  const itemIndex = idx;
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`qs-item${itemIndex === index ? " sel" : ""}`}
                      onMouseEnter={() => setIndex(itemIndex)}
                      onClick={() => { item.action(); onClose(); }}
                    >
                      <span className={`qs-item-icon ${item.tone}`}><Icon size={15} /></span>
                      <span className="qs-item-main">
                        <span className="qs-item-title">{item.title}</span>
                        <span className="qs-item-sub">{item.sub}</span>
                      </span>
                      <span className={`qs-item-badge ${item.badgeTone}`}>{item.badge}</span>
                      {itemIndex === index && <span className="qs-item-enter">↵</span>}
                    </button>
                  );
                })}
              </div>
            ));
          })()}
        </div>
        <div className="qs-foot">
          <div className="qs-keys"><kbd>↑</kbd><kbd>↓</kbd> {t("导航", "navigate")} <kbd>↵</kbd> {t("打开", "open")} <kbd>/</kbd> {t("搜索", "search")}</div>
          <div className="qs-status">{docCount} {t("份文档", "docs")} · {supplierCount} {t("家供应商", "suppliers")} · {poolCount} {t("条发票池", "pool items")}</div>
        </div>
      </div>
    </div>
  );
});

type SuppliersTabApi = {
  removeManualSupplier: (taxId: string) => void | Promise<void>;
  markSupplierFreeZone: (taxId: string, name: string) => void | Promise<void>;
  saveSupplierEditor: () => void | Promise<void>;
  saveCertEditor: () => void | Promise<void>;
  loadCertImage: (taxId: string) => Promise<{ mimeType: string; base64: string } | null>;
  showHistoryModal: () => void;
  openDocumentBySerial: (serial: string) => void | Promise<void>;
};

const SuppliersTab = memo(function SuppliersTab({
  t, supplierData, suppliersLoading, supplierSearch, setSupplierSearch, supplierFilter, setSupplierFilter,
  supplierVisible, setSupplierVisible, whtCerts, whtCertImages, hiddenButtons, vatPopover, setVatPopover,
  supplierEditor, setSupplierEditor, certEditor, setCertEditor, api,
}: {
  t: (zh: string, en: string) => string;
  supplierData: SupplierInfo[];
  suppliersLoading: boolean;
  supplierSearch: string;
  setSupplierSearch: (v: string) => void;
  supplierFilter: "all" | "wht-free" | "withholding" | "renew" | "free-zone";
  setSupplierFilter: (v: "all" | "wht-free" | "withholding" | "renew" | "free-zone") => void;
  supplierVisible: number;
  setSupplierVisible: Dispatch<SetStateAction<number>>;
  whtCerts: Record<string, { valid_until: string; supplier_name?: string }>;
  whtCertImages: WhtCertImageMetaMap;
  hiddenButtons: HiddenButtons;
  vatPopover: { taxId: string; rate: string; items: { kind: string; count: number }[] } | null;
  setVatPopover: Dispatch<SetStateAction<{ taxId: string; rate: string; items: { kind: string; count: number }[] } | null>>;
  supplierEditor: { taxId: string; name: string; lockTaxId?: boolean } | null;
  setSupplierEditor: Dispatch<SetStateAction<{ taxId: string; name: string; lockTaxId?: boolean } | null>>;
  certEditor: CertEditorState | null;
  setCertEditor: Dispatch<SetStateAction<CertEditorState | null>>;
  api: { current: SuppliersTabApi };
}) {
  const [certViewer, setCertViewer] = useState<{ taxId: string; name: string; src?: string; loading: boolean; error?: string } | null>(null);
  const certImageMetaFor = (taxId: string) => whtCertImages[normalizeTaxIdKey(taxId)] || whtCertImages[taxId];
  const viewCertImage = async (taxId: string, name: string) => {
    const key = normalizeTaxIdKey(taxId);
    setCertViewer({ taxId: key, name, loading: true });
    try {
      const img = await api.current.loadCertImage(key);
      setCertViewer(prev => {
        if (!prev || prev.taxId !== key) return prev;
        if (!img) return { ...prev, loading: false, error: t("未找到证明图片", "No certificate image found") };
        return { ...prev, loading: false, src: `data:${img.mimeType};base64,${img.base64}` };
      });
    } catch (e: any) {
      setCertViewer(prev => prev && prev.taxId === key
        ? { ...prev, loading: false, error: e?.message || t("加载证明图片失败", "Could not load certificate image") }
        : prev);
    }
  };
  const certStatus = (taxId: string): { level: "valid" | "soon" | "expired" | "missing"; validUntil: string } => {
    const c = whtCerts[taxId];
    if (!c || !c.valid_until) return { level: "missing", validUntil: "" };
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const exp = new Date(`${c.valid_until}T23:59:59`);
    const days = Math.ceil((exp.getTime() - today.getTime()) / 86400000);
    if (days < 0) return { level: "expired", validUntil: c.valid_until };
    if (days <= 30) return { level: "soon", validUntil: c.valid_until };
    return { level: "valid", validUntil: c.valid_until };
  };
  const FREE_ZONE_DATE = "9999-12-31";
  const isFreeZoneTaxId = (taxId: string): boolean =>
    String(whtCerts[(taxId || "").trim()]?.valid_until || "") === FREE_ZONE_DATE;
  const supplierIsWhtFree = (s: { taxId: string; whtCert: boolean }): boolean => {
    const cert = whtCerts[s.taxId];
    // An expired registry certificate must not be kept alive by an old document
    // that happened to record the certificate in the past.
    if (cert) return certStatus(s.taxId).level !== "expired";
    // No WHT being withheld is not proof of an exemption: a 0% rate, a missing
    // rate, or an invoice without WHT all look the same. Only a certificate
    // recorded in a saved document can stand in for the registry.
    return s.whtCert;
  };
  const openCertEditor = (taxId: string, name: string) => {
    const existing = whtCerts[taxId]?.valid_until;
    const defaultDate = `${new Date().getFullYear()}-12-31`;
    setCertEditor({ taxId, name, validUntil: existing || defaultDate });
  };
    const supplierView = useMemo(() => {
      const q = supplierSearch.trim().toLowerCase();
      const needsCertRenew = (s: SupplierInfo): boolean => {
        if (!s.whtCert && !whtCerts[s.taxId]) return false;
        const lvl = certStatus(s.taxId).level;
        return lvl === "expired" || lvl === "missing";
      };
      const certLevelPriority = (s: SupplierInfo): number => {
        if (!s.name && !s.poolName) return 3; // unnamed suppliers need attention first
        if (!s.whtCert && !whtCerts[s.taxId]) return 0;
        const lvl = certStatus(s.taxId).level;
        return lvl === "expired" || lvl === "missing" ? 2 : lvl === "soon" ? 1 : 0;
      };
      const filtered = supplierData
        .filter((s) => {
          if (supplierFilter === "wht-free" && !supplierIsWhtFree(s)) return false;
          if (supplierFilter === "withholding" && (supplierIsWhtFree(s) || (!s.whtRate && !s.whtApplied))) return false;
          if (supplierFilter === "renew" && !needsCertRenew(s)) return false;
          if (supplierFilter === "free-zone" && !isFreeZoneTaxId(s.taxId)) return false;
          if (!q) return true;
          if (s.taxId.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || s.poolName.toLowerCase().includes(q)) return true;
          // Also match by VAT item type (raw kind or its localized label).
          return s.vat.some(row => row.allKinds.some(({ kind }) =>
            kind.toLowerCase().includes(q) || vatKindLabel(kind, t).toLowerCase().includes(q)
          ));
        })
        .sort((a, b) => certLevelPriority(b) - certLevelPriority(a));
      const totalDocs = supplierData.reduce((n, s) => n + s.docCount, 0);
      const whtFreeCount = supplierData.filter((s) => supplierIsWhtFree(s)).length;
      const withholdingCount = supplierData.filter((s) => !supplierIsWhtFree(s) && (s.whtRate || s.whtApplied)).length;
      const certsToRenew = supplierData.filter(needsCertRenew).length;
      const freeZoneCount = supplierData.filter((s) => isFreeZoneTaxId(s.taxId)).length;
      const unknownCount = supplierData.filter(s => !s.name && !s.poolName).length;
      return { filtered, totalDocs, whtFreeCount, withholdingCount, certsToRenew, freeZoneCount, unknownCount };
    }, [supplierData, supplierSearch, supplierFilter, whtCerts, t]);
    const { filtered, totalDocs, whtFreeCount, withholdingCount, certsToRenew, freeZoneCount, unknownCount } = supplierView;

    const deco = (d: string) => d === "approve" ? "var(--green)" : d === "conditional" ? "var(--orange)" : d === "reject" ? "var(--red)" : "";
    const badgeColor = (s: SupplierInfo): { b: string; f: string } => {
      const tax = s.taxId;
      let h = 0;
      for (let i = 0; i < tax.length; i++) h = (h * 31 + tax.charCodeAt(i)) | 0;
      const hue = Math.abs(h) % 360;
      return { b: `hsl(${hue} 22% 96%)`, f: `hsl(${hue} 45% 42%)` };
    };


    return (
      <div className="suppliers-tab">
        <div className="card suppliers-header">
          <div className="suppliers-title-row">
            <div className="suppliers-glyph"><IconUsers size={20} /></div>
            <div className="suppliers-title-text">
              <h2>{t("供应商概览", "Suppliers Overview")}</h2>
              <p className="suppliers-tagline">{t("各供应商的税率情况与 WHT 状态，来自已保存文档和发票池", "VAT by item type and WHT status per supplier, derived from saved documents and the invoice pool")}</p>
            </div>
          </div>
          <div className="suppliers-stats">
            <button type="button" className={`supplier-stat${supplierFilter === "all" ? " active" : ""}`} onClick={() => setSupplierFilter("all")}>{supplierData.length} {t("供应商", "Suppliers")}</button>
            <button type="button" className="supplier-stat" onClick={api.current.showHistoryModal}>{totalDocs} {t("文档", "docs")}</button>
            {whtFreeCount > 0 && <button type="button" className={`supplier-stat ok${supplierFilter === "wht-free" ? " active" : ""}`} onClick={() => setSupplierFilter("wht-free")}>{whtFreeCount} {t("WHT 免税", "WHT-free")}</button>}
            {withholdingCount > 0 && <button type="button" className={`supplier-stat warn${supplierFilter === "withholding" ? " active" : ""}`} onClick={() => setSupplierFilter("withholding")}>{withholdingCount} {t("正在预扣", "withholding")}</button>}
            {certsToRenew > 0 && <button type="button" className={`supplier-stat bad${supplierFilter === "renew" ? " active" : ""}`} onClick={() => setSupplierFilter("renew")}>{certsToRenew} {t("免税证明待更新", "cert(s) to renew")}</button>}
            {freeZoneCount > 0 && <button type="button" className={`supplier-stat free${supplierFilter === "free-zone" ? " active" : ""}`} onClick={() => setSupplierFilter("free-zone")}>{freeZoneCount} {t("自由区", "Free zone")}</button>}
            {unknownCount > 0 && <span className="supplier-stat warn">{unknownCount} {t("未命名", "unnamed")}</span>}
          </div>
        </div>

        <div className="suppliers-toolbar">
          <div className="suppliers-search">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
            <input
              className="field-input"
              placeholder={t("搜索税号或公司名称...", "Search tax ID or company name...")}
              value={supplierSearch}
              onChange={e => setSupplierSearch(e.target.value)}
            />
          </div>
          <button className="hc-btn pri" onClick={() => setSupplierEditor({ taxId: "", name: "" })}>
            + {t("添加供应商", "Add Supplier")}
          </button>
          {suppliersLoading && supplierData.length > 0 && (
            <span style={{ fontSize: 11, opacity: 0.65, whiteSpace: "nowrap" }}>
              {t("正在刷新…", "Refreshing…")}
            </span>
          )}
        </div>

        {suppliersLoading && supplierData.length === 0 ? (
          <div className="history-empty">{t("加载中...", "Loading...")}</div>
        ) : filtered.length === 0 ? (
          <div className="history-empty">{t("没有供应商数据。请先保存文档并同步发票池。", "No supplier data. Save documents and sync the invoice pool first.")}</div>
        ) : (
          <div className="suppliers-list">
            {filtered.slice(0, supplierVisible).map((s) => (
              <div key={s.taxId} className="supplier-card">
                <div className="supplier-card-head">
                  <div className="supplier-glyph" style={{ background: badgeColor(s).b, color: badgeColor(s).f }}>
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3 21h18" />
                      <path d="M5 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16" />
                      <path d="M15 9h2a2 2 0 0 1 2 2v10" />
                      <path d="M9 7h2M9 11h2M9 15h2" />
                    </svg>
                  </div>
                  <div className="supplier-identity">
                    <strong>{s.name || s.poolName || t("未知供应商", "Unknown supplier")}</strong>
                    <span className="supplier-taxid">{s.taxId}</span>
                  </div>
                  {!s.name && !s.poolName && (
                    <button
                      className="hc-btn"
                      style={{ padding: '5px 12px', fontSize: 11, flexShrink: 0 }}
                      onClick={() => setSupplierEditor({ taxId: s.taxId, name: "", lockTaxId: true })}
                    >{t("命名", "Name")}</button>
                  )}
                  {s.docCount === 0 && (
                    <button
                      className="supplier-remove"
                      title={t("删除供应商", "Remove supplier")}
                      onClick={() => api.current.removeManualSupplier(s.taxId)}
                    >✕</button>
                  )}
                </div>

                <div className="supplier-body">
                  <div className="supplier-section">
                    <div className="supplier-section-title">{t("VAT 按项目类型", "VAT by item type")}</div>
                    {s.vat.length === 0 ? (
                      <div className="supplier-empty">{t("暂无 VAT 记录", "No VAT records")}</div>
                    ) : (
                      <div className="supplier-vat">
                        {s.vat.map((row) => (
                          <button
                            type="button"
                            className="supplier-vat-row"
                            key={row.rate}
                            onClick={() => setVatPopover(
                              vatPopover && vatPopover.taxId === s.taxId && vatPopover.rate === row.rate
                                ? null
                                : { taxId: s.taxId, rate: row.rate, items: row.allKinds }
                            )}
                            title={t("点击查看全部项目", "Click to view all items")}
                          >
                            <span className="supplier-rate">{row.rate}</span>
                            <span className="supplier-kinds">{row.kinds.map(k => vatKindLabel(k, t)).join(" · ")}</span>
                            <span className="supplier-count">{row.count} {t("项", "lines")}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="supplier-section">
                    <div className="supplier-section-title">{t("WHT 状态", "WHT status")}</div>
                    {supplierIsWhtFree(s) ? (
                      <div className="supplier-wht free">
                        <span className="supplier-wht-dot" />
                        <div>
                          <strong>{isFreeZoneTaxId(s.taxId) ? t("自由区 — 永久免 WHT", "Free zone — permanent WHT exemption") : whtCerts[s.taxId] || s.whtCert ? t("已获 WHT 免税证明", "WHT-free certificate") : t("WHT 免税（未提供证明）", "WHT-free — no certificate")}</strong>
                          <span className="supplier-wht-sub">
                            {isFreeZoneTaxId(s.taxId) ? t("无需提供 WHT 证书", "No WHT certificate required.") : whtCerts[s.taxId]?.valid_until
                              ? `${t("证明有效期至", "certificate valid until")} ${whtCerts[s.taxId].valid_until}`
                              : s.whtCert
                                ? t("证书来自已保存文档，请在下方登记有效期", "certificate recorded in a saved document — record its validity date below")
                                : t("已保存文档未扣缴 WHT，请登记免税证明", "No WHT applied on saved documents; register a certificate.")}
                          </span>
                        </div>
                      </div>
                    ) : s.whtRate ? (
                      <div className="supplier-wht warn">
                        <span className="supplier-wht-dot" />
                        <div>
                          <strong>{t("按", "Withholding at ")}{s.whtRate}{t(" 预扣，无免税证明", " — no free-WHT certificate")}</strong>
                          <span className="supplier-wht-sub">{s.whtDocs} {t("份文档实际扣缴了 WHT", " document(s) actually withheld WHT")}</span>
                        </div>
                      </div>
                    ) : s.whtApplied ? (
                      <div className="supplier-wht warn">
                        <span className="supplier-wht-dot" />
                        <div>
                          <strong>{t("已扣缴 WHT（手动金额）", "WHT withheld (manual amount)")}</strong>
                          <span className="supplier-wht-sub">{s.whtDocs} {t("份文档实际扣缴了 WHT", " document(s) actually withheld WHT")}</span>
                        </div>
                      </div>
                    ) : (
                      <div className="supplier-wht neutral">
                        <span className="supplier-wht-dot" />
                        <div>
                          <strong>{t("无 WHT 记录", "No WHT records")}</strong>
                          <span className="supplier-wht-sub">{t("未保存任何预扣信息", "nothing withheld recorded yet")}</span>
                        </div>
                      </div>
                    )}
                    <div className="supplier-wht-actions">
                    {!hiddenButtons.markFreeZone && !isFreeZoneTaxId(s.taxId) && (
                      <button className="hc-btn" onClick={() => void api.current.markSupplierFreeZone(s.taxId, s.name || s.poolName)}>
                        {t("标记自由区", "Mark free zone")}
                      </button>
                    )}
                    {!supplierIsWhtFree(s) && !s.whtCert && !whtCerts[s.taxId] && (
                      <button className="hc-btn" onClick={() => openCertEditor(s.taxId, s.name || s.poolName)}>
                        {t("WHT 证明", "WHT certificate")}
                      </button>
                    )}
                    {certImageMetaFor(s.taxId) && (
                      <button className="hc-btn" onClick={() => void viewCertImage(s.taxId, s.name || s.poolName)}>
                        {t("查看证明图片", "View certificate")}
                      </button>
                    )}
                  </div>
                  {!isFreeZoneTaxId(s.taxId) && (supplierIsWhtFree(s) || s.whtCert || whtCerts[s.taxId]) && (() => {
                      const st = certStatus(s.taxId);
                      const label = st.level === "valid" ? t("有效", "Valid")
                        : st.level === "soon" ? t("即将到期", "Expiring soon")
                        : st.level === "expired" ? t("已过期", "Expired")
                        : t("未登记", "Not recorded");
                      return (
                        <div className={`supplier-cert ${st.level}`}>
                          <div className="supplier-cert-main">
                            <strong>{t("免税证明有效期", "Certificate validity")}</strong>
                            <span className="supplier-cert-sub">
                              {st.validUntil ? `${t("有效期至", "valid until")} ${st.validUntil}` : t("未登记有效期", "no validity date recorded")}
                              {certImageMetaFor(s.taxId) ? ` · ${t("已附证明图片", "certificate image attached")}` : ` · ${t("未附证明图片", "no certificate image")}`}
                            </span>
                          </div>
                          <span className={`supplier-cert-badge ${st.level}`}>{label}</span>
                          <button className="hc-btn" onClick={() => openCertEditor(s.taxId, s.name || s.poolName)}>{t("更新", "Update")}</button>
                        </div>
                      );
                    })()}
                  </div>
                </div>
              {s.docs.length > 0 && (
                  <details className="supplier-docs">
                    <summary>{t("已保存文档", "Saved documents")} ({s.docs.length})</summary>
                    <div className="supplier-docs-list">
                      {s.docs.map((d, i) => (
                        <div key={`${d.id}-${i}`} className="supplier-doc-row">
                          <span className="decision-dot" style={{ background: deco(d.final_decision) || 'var(--border)', flexShrink: 0 }} title={d.final_decision} />
                          <span className="doc-type-chip">{d.doc_type === "import" ? t("进口", "Import") : t("银行", "Bank")}</span>
                          <span className="supplier-doc-label" title={d.matchedVia ? `${t("匹配来源", "Matched via")}: ${d.matchedVia}` : d.label}>{d.label}</span>
        <span className="supplier-doc-rates"><span className="supplier-doc-rate vat">VAT {d.vatRate || "—"}</span><span className="supplier-doc-rate wht">WHT {d.whtRate || "—"}</span></span>
                          <span className="supplier-doc-date">{d.created_at}</span>
                          <button className="hc-btn" onClick={() => api.current.openDocumentBySerial(d.label)}>{t("加载", "Load")}</button>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            ))}
            {filtered.length > supplierVisible && (
              <button className="hc-btn suppliers-more" onClick={() => setSupplierVisible(v => v + 80)}>
                {t("显示更多", "Show more")} ({supplierVisible}/{filtered.length})
              </button>
            )}
          </div>
        )}

        {supplierEditor && (
          <div className="modal-overlay" style={{position:'fixed'}} onClick={() => setSupplierEditor(null)}>
            <div className="modal" style={{width:420}} onClick={e => e.stopPropagation()}>
              <div className="modal-header">
                <h3>{supplierEditor.lockTaxId ? t("命名供应商", "Name Supplier") : t("添加供应商", "Add Supplier")}</h3>
                <button className="modal-close" onClick={() => setSupplierEditor(null)}>✕</button>
              </div>
              <div className="field">
                <label className="field-label">{t("税号", "TAX ID")}</label>
                <input
                  className="field-input"
                  value={supplierEditor.taxId}
                  disabled={supplierEditor.lockTaxId}
                  inputMode="numeric"
                  onChange={e => setSupplierEditor({ ...supplierEditor, taxId: normalizeTaxIdInput(e.target.value) })}
                />
              </div>
              <div className="field">
                <label className="field-label">{t("名称", "Name")}</label>
                <input
                  className="field-input"
                  value={supplierEditor.name}
                  onChange={e => setSupplierEditor({ ...supplierEditor, name: e.target.value })}
                />
              </div>
              <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:14}}>
                <button className="btn-load" onClick={() => setSupplierEditor(null)}>{t("取消", "Cancel")}</button>
                <button className="btn-add" onClick={() => api.current.saveSupplierEditor()}>{t("保存", "Save")}</button>
              </div>
            </div>
          </div>
        )}

        {certEditor && (
          <div className="modal-overlay" style={{position:'fixed'}} onClick={() => setCertEditor(null)}>
            <div className="modal" style={{width:440}} onClick={e => e.stopPropagation()}>
              <div className="modal-header">
                <h3>{t("WHT 免税证明", "WHT-Free Certificate")}</h3>
                <button className="modal-close" onClick={() => setCertEditor(null)}>✕</button>
              </div>
              <div className="field">
                <label className="field-label">{t("供应商", "Supplier")}</label>
                <div className="computed-value">{certEditor.name ? `${certEditor.name} · ` : ""}{certEditor.taxId}</div>
              </div>
              <div className="field">
                <label className="field-label">{t("有效期至", "Valid until")}</label>
                <input
                  className="field-input"
                  type="date"
                  value={certEditor.validUntil}
                  onChange={e => setCertEditor({ ...certEditor, validUntil: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="field-label">{t("免税证明图片", "Certificate image")}</label>
                {(() => {
                  const key = normalizeTaxIdKey(certEditor.taxId);
                  const hasExisting = !!whtCertImages[key];
                  const preview = certEditor.imageBase64
                    ? `data:${certEditor.imageMime || "image/jpeg"};base64,${certEditor.imageBase64}`
                    : "";
                  const onPickImage = async (file: File | undefined) => {
                    if (!file) return;
                    setCertEditor({ ...certEditor, imageBusy: true, imageError: "" });
                    try {
                      const out = await compressWhtCertImage(file);
                      setCertEditor(prev => prev ? {
                        ...prev, imageBusy: false, imageError: "",
                        imageBase64: out.base64, imageMime: out.mime, imageName: file.name, imageRemoved: false,
                      } : prev);
                    } catch (err: any) {
                      setCertEditor(prev => prev ? {
                        ...prev, imageBusy: false,
                        imageError: err?.message || t("无法处理图片", "Could not process this image"),
                      } : prev);
                    }
                  };
                  return (
                    <>
                      {preview ? (
                        <div style={{border:'1px solid var(--border)', borderRadius:8, padding:8, background:'var(--bg-subtle)', marginBottom:8}}>
                          <img src={preview} alt={certEditor.imageName || "WHT certificate"}
                            style={{display:'block', width:'100%', maxHeight:220, objectFit:'contain', borderRadius:4, background:'#fff'}} />
                          <div style={{fontSize:11, color:'var(--text-muted)', marginTop:6}}>
                            {certEditor.imageName || t("新证明图片", "New certificate image")}
                          </div>
                        </div>
                      ) : certEditor.imageRemoved ? (
                        <div style={{fontSize:12, color:'var(--text-muted)', marginBottom:8}}>
                          {t("保存后将删除当前证明图片。", "The current certificate image will be removed when you save.")}
                        </div>
                      ) : hasExisting ? (
                        <div style={{fontSize:12, color:'var(--text-muted)', marginBottom:8}}>
                          {t("已保存证明图片，选择新图片可替换。", "A certificate image is already saved; choose a new image to replace it.")}
                        </div>
                      ) : (
                        <div style={{fontSize:12, color:'var(--text-muted)', marginBottom:8}}>
                          {t("尚未附证明图片。", "No certificate image attached yet.")}
                        </div>
                      )}
                      <div style={{display:'flex', gap:8, flexWrap:'wrap', alignItems:'center'}}>
                        <label className="hc-btn" style={{cursor: certEditor.imageBusy ? 'wait' : 'pointer', margin:0, opacity: certEditor.imageBusy ? 0.6 : 1}}>
                          {certEditor.imageBusy
                            ? t("处理中…", "Processing…")
                            : preview || (hasExisting && !certEditor.imageRemoved)
                              ? t("更换图片", "Replace image")
                              : t("选择图片", "Choose image")}
                          <input
                            type="file"
                            accept="image/*"
                            disabled={!!certEditor.imageBusy}
                            style={{display:'none'}}
                            onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; void onPickImage(f); }}
                          />
                        </label>
                        {(preview || (hasExisting && !certEditor.imageRemoved)) && (
                          <button type="button" className="hc-btn"
                            disabled={!!certEditor.imageBusy}
                            onClick={() => setCertEditor({ ...certEditor, imageBase64: undefined, imageMime: undefined, imageName: undefined, imageRemoved: true, imageError: "" })}>
                            {t("移除图片", "Remove image")}
                          </button>
                        )}
                      </div>
                      {certEditor.imageError && (
                        <div style={{fontSize:11, color:'var(--red, #d33)', marginTop:6}}>{certEditor.imageError}</div>
                      )}
                    </>
                  );
                })()}
              </div>
              <div style={{fontSize:11,color:'var(--text-muted)',marginTop:2}}>
                {t("免税证明每年年底失效，供应商续期后在此登记新的有效期。图片会在本机压缩后保存。", "WHT-free certificates expire at year end; record the renewed validity date here. Images are compressed on this device.")}
              </div>
              <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:14}}>
                <button className="btn-load" disabled={!!certEditor.imageBusy} onClick={() => setCertEditor(null)}>{t("取消", "Cancel")}</button>
                <button className="btn-add" disabled={!!certEditor.imageBusy} onClick={() => api.current.saveCertEditor()}>{t("保存", "Save")}</button>
              </div>
            </div>
          </div>
        )}

        {certViewer && (
          <div className="modal-overlay" style={{position:'fixed', zIndex:12000}} onClick={() => setCertViewer(null)}>
            <div className="modal" style={{width:'min(920px, 92vw)', maxWidth:'92vw'}} onClick={e => e.stopPropagation()}>
              <div className="modal-header">
                <h3>{t("WHT 免税证明图片", "WHT Certificate Image")}{certViewer.name ? ` · ${certViewer.name}` : ""}</h3>
                <button className="modal-close" onClick={() => setCertViewer(null)}>✕</button>
              </div>
              <div style={{minHeight:180, display:'flex', alignItems:'center', justifyContent:'center', background:'var(--bg-subtle)', borderRadius:8, padding:12}}>
                {certViewer.loading ? (
                  <div style={{color:'var(--text-muted)'}}>{t("正在加载证明图片…", "Loading certificate image…")}</div>
                ) : certViewer.error ? (
                  <div style={{color:'var(--red, #d33)', textAlign:'center'}}>
                    {certViewer.error}
                    <div style={{marginTop:10}}>
                      <button className="hc-btn" onClick={() => void viewCertImage(certViewer.taxId, certViewer.name)}>{t("重试", "Retry")}</button>
                    </div>
                  </div>
                ) : certViewer.src ? (
                  <img src={certViewer.src} alt={t("WHT 免税证明", "WHT-free certificate")}
                    style={{display:'block', maxWidth:'100%', maxHeight:'72vh', objectFit:'contain', borderRadius:4, background:'#fff'}} />
                ) : null}
              </div>
              <div style={{display:'flex', justifyContent:'space-between', alignItems:'center', marginTop:12, gap:8}}>
                <span style={{fontSize:11, color:'var(--text-muted)'}}>{t("税号", "TAX ID")}: {certViewer.taxId}</span>
                <div style={{display:'flex', gap:8}}>
                  {certViewer.src && (
                    <a className="hc-btn" style={{textDecoration:'none'}} href={certViewer.src} download={`WHT-${certViewer.taxId}.jpg`}>
                      {t("下载图片", "Download")}
                    </a>
                  )}
                  <button className="hc-btn pri" onClick={() => setCertViewer(null)}>{t("关闭", "Close")}</button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    );
});

function App() {
  const [tab, setTab] = useState<"bank" | "import" | "suppliers" | "entries" | "settings">("bank");
  const [lang, setLang] = useState<"zh" | "en">("en");
  const [appVersion, setAppVersion] = useState("");
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const t = useCallback((zh: string, en: string) => lang === "zh" ? zh : en, [lang]);
  const formRef = useRef<FormData>(DEFAULT_FORM);
  const [draftNo, setDraftNoState] = useState<number | null>(null);
  const draftNoRef = useRef<number | null>(null);
  const setDraftNo = useCallback((n: number | null) => {
    draftNoRef.current = n;
    setDraftNoState(n);
  }, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem("sidebar_collapsed") === "1"; } catch { return false; }
  });
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed(v => {
      const next = !v;
      try { localStorage.setItem("sidebar_collapsed", next ? "1" : "0"); } catch {}
      return next;
    });
  }, []);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [sidebarSections, setSidebarSections] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem("sidebar_sections") || '{"document":true,"workspace":true,"integrations":true}'); } catch { return { document: true, workspace: true, integrations: true }; }
  });
  const toggleSidebarSection = useCallback((key: string) => {
    setSidebarSections(prev => {
      const next = { ...prev, [key]: !prev[key] };
      try { localStorage.setItem("sidebar_sections", JSON.stringify(next)); } catch {}
      return next;
    });
  }, []);
  const openQuickSearch = useCallback(() => {
    setQuickSearchOpen(true);
  }, []);
  const closeQuickSearch = useCallback(() => {
    setQuickSearchOpen(false);
  }, []);
  const [computed, setComputed] = useState<CalcResult>(EMPTY_CALC);
  const [ackedWarningSig, setAckedWarningSig] = useState("");
  const overlayRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  const [progressMsg, setProgressMsg] = useState("");
  const [modalMsg, setModalMsg] = useState<string | null>(null);
  const [showSplash, setShowSplash] = useState(true);
  // The local database is opened and migrated on a worker thread so a large
  // first-run repair can never freeze the window. DB-backed startup views wait
  // for this flag instead of racing the worker.
  const [dbReady, setDbReady] = useState(false);
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [showChangePw, setShowChangePw] = useState(false);
  const [isAdminUser, setIsAdminUser] = useState(false);
  const [hiddenButtons, setHiddenButtons] = useState<HiddenButtons>(readHiddenButtons);
  const setHiddenButton = useCallback((key: HiddenButtonKey, hidden: boolean) => {
    if (!isAdminUser) return;
    setHiddenButtons(prev => {
      const next = { ...prev, [key]: hidden };
      try { localStorage.setItem(HIDDEN_BUTTONS_STORAGE_KEY, JSON.stringify(next)); } catch {}
      return next;
    });
  }, [isAdminUser]);
  const [settingsSection, setSettingsSection] = useState<"account" | "general" | "about">("account");
  const [bankSection, setBankSection] = useState("sec-info");
  const [showHistoryExport, setShowHistoryExport] = useState(false);
  const [historyExportFrom, setHistoryExportFrom] = useState(localDateInput(new Date(new Date().getFullYear(), 0, 1))); // Jan 1 of current year
  const [historyExportTo, setHistoryExportTo] = useState(localDateInput(new Date())); // Today
  const [historyExportDecision, setHistoryExportDecision] = useState<"all" | "approve" | "conditional" | "reject">("all");
  const [historyExportDocType, setHistoryExportDocType] = useState<"all" | "bank" | "import">("all");
  const [historyExportPaid, setHistoryExportPaid] = useState<"all" | "paid" | "unpaid">("all");
  const [historyExportProgress, setHistoryExportProgress] = useState<number | null>(null);
  const [historyExportStatus, setHistoryExportStatus] = useState("");
  const [showBankPayments, setShowBankPayments] = useState(false);
  const [bankScanRows, setBankScanRows] = useState<any[]>([]);
  const [bankScanCounts, setBankScanCounts] = useState({ matched: 0, skipped: 0 });
  const [bankScanSelection, setBankScanSelection] = useState<string[]>([]);
  const [bankPaymentsBusy, setBankPaymentsBusy] = useState(false);
  const [authUser, setAuthUser] = useState<string | null>(null); // email of logged-in user
  const [authUserId, setAuthUserId] = useState<string | null>(null); // uuid for ownership checks
  const [synced, setSynced] = useState(false);
  const authUserRef = useRef<string | null>(null);
  authUserRef.current = authUser;
  const [authReady, setAuthReady] = useState(false);
  const [rateVisible, setRateVisible] = useState(true);
  const [historyFilter, setHistoryFilter] = useState<"all" | "bank" | "import">("all");
  const [historyStatusFilter, setHistoryStatusFilter] = useState<"all" | "approve" | "conditional" | "reject" | "pending">("all");
  const [historyPaidFilter, setHistoryPaidFilter] = useState<"all" | "paid" | "unpaid">("all");
  const [historySort, setHistorySort] = useState<"newest" | "oldest" | "label">("newest");
  const [historyVisible, setHistoryVisible] = useState(80);
  // Pending Paid/Unpaid change: opening the confirmation dialog never mutates
  // anything, so a cancelled toggle leaves the document untouched.
  const [paidDialog, setPaidDialog] = useState<{
    next: boolean;
    target: { kind: "current" } | { kind: "history"; entry: HistoryEntry };
    release: boolean;
    claimCount: number;
  } | null>(null);
  const [paidBusy, setPaidBusy] = useState(false);
  const [etaResult, setEtaResult] = useState<any[] | null>(null);
  const [showEtaResult, setShowEtaResult] = useState(false);
  const [etaValidating, setEtaValidating] = useState(false);
  const etaValidateSeqRef = useRef(0);
  const [invoiceQueueFilter, setInvoiceQueueFilter] = useState<"all" | "issues" | "passed" | "manual">("all");
  const [expandedQueueKey, setExpandedQueueKey] = useState<string | null>(null);
  // ── Daily Entries (journal documents from Daily Entries PDF reports) ──
  const [deEntries, setDeEntries] = useState<any[]>([]);
  const [deTotal, setDeTotal] = useState(0);
  const [deStats, setDeStats] = useState<any>({ total: 0, debit: 0, credit: 0, pages: 0, multipage: 0, paid_before: 0, files: 0, lines: 0, differences: 0 });
  const [deLoading, setDeLoading] = useState(false);
  const [deFilters, setDeFilters] = useState<{ field: string; value: string }[]>([]);
  const [deDraftField, setDeDraftField] = useState("all");
  const [deDraftValue, setDeDraftValue] = useState("");
  const [deOnlyDiff, setDeOnlyDiff] = useState(false);
  const [deDateFrom, setDeDateFrom] = useState("");
  const [deDateTo, setDeDateTo] = useState("");
  const [deExpanded, setDeExpanded] = useState<Record<string, boolean>>({});
  const [deImporting, setDeImporting] = useState(false);
  const [deImportInfo, setDeImportInfo] = useState<any>(null);
  const [deLimit, setDeLimit] = useState(150);
  const [deSyncing, setDeSyncing] = useState(false);
  const [deSyncError, setDeSyncError] = useState<string | null>(null);
  const [deSyncNonce, setDeSyncNonce] = useState(0);
  const [deFiles, setDeFiles] = useState<any[]>([]);
  const [deShowFiles, setDeShowFiles] = useState(false);
  const [deFilesPos, setDeFilesPos] = useState<{ top: number; right: number } | null>(null);
  const deFilesBtnRef = useRef<HTMLButtonElement>(null);
  const deFilesMenuRef = useRef<HTMLDivElement>(null);
  const [deRefresh, setDeRefresh] = useState(0);
  const [showPool, setShowPool] = useState(false);
  const [poolList, setPoolList] = useState<any[]>([]);
  const [poolLoading, setPoolLoading] = useState(false);
  const [poolSyncInfo, setPoolSyncInfo] = useState<{ ok: boolean; local: number; cloud: number; pushed: number; pulled: number; error?: string }>({ ok: true, local: 0, cloud: 0, pushed: 0, pulled: 0 });
  const [poolSearch, setPoolSearch] = useState("");
  const [poolTab, setPoolTab] = useState<"all" | "unclaimed" | "claimed">("all");
  const [poolSelected, setPoolSelected] = useState<Set<number>>(new Set());
  const [poolDateFrom, setPoolDateFrom] = useState("");
  const [poolDateTo, setPoolDateTo] = useState("");
  const [poolSeller, setPoolSeller] = useState("all");
  const [poolCurrency, setPoolCurrency] = useState("all");
  const [poolDocFilter, setPoolDocFilter] = useState<"all" | "Valid" | "Rejected" | "Cancelled" | "Credit">("all");
  const [poolVisible, setPoolVisible] = useState(150);
  const [poolImportProgress, setPoolImportProgress] = useState<{ processed: number; total: number; file: string; phase?: string; imported?: number; failed?: number } | null>(null);
  const [poolUploadProgress, setPoolUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [poolPage, setPoolPage] = useState<any | null>(null);
  const [poolPageNonce, setPoolPageNonce] = useState(0);
  const [suppliersCacheNonce, setSuppliersCacheNonce] = useState(0);
  const poolHeaderStats = useMemo(() => {
    let invoices = 0, creditNotes = 0, unclaimed = 0, claimed = 0;
    for (const p of poolList as any[]) {
      if (isCreditNote(p)) { creditNotes += 1; continue; }
      invoices += 1;
      if (p.status === "available" && poolRowUsable(p)) unclaimed += 1;
      if (p.status === "used") claimed += 1;
    }
    return { invoices, creditNotes, unclaimed, claimed };
  }, [poolList]);
  const poolFacetData = useMemo(() => {
    const sellerSet = new Set<string>();
    const currencySet = new Set<string>();
    const sellerNameByTax = new Map<string, string>();
    for (const p of poolList as any[]) {
      const seller = p.seller_tax_id;
      if (seller) {
        sellerSet.add(seller);
        if (!sellerNameByTax.has(seller)) sellerNameByTax.set(seller, p.seller_name || "");
      }
      currencySet.add(p.currency || "EGP");
    }
    return { sellers: Array.from(sellerSet), currencies: Array.from(currencySet), sellerNameByTax };
  }, [poolList]);
  const [resultSearch, setResultSearch] = useState("");
  const [resultLimit, setResultLimit] = useState(60);
  const shownEtaResults = useMemo(() => {
    const results = etaResult || [];
    const rq = resultSearch.trim().toLowerCase();
    if (!rq) return results;
    return results.filter((r: any) => {
      const creditIds = Array.isArray(r?.credit_note_ids) ? r.credit_note_ids : [];
      const hay = [
        r?.invoice?.invoice_id || "",
        r?.invoice?.seller_name || "",
        r?.invoice?.seller_tax_id || "",
        ...creditIds,
      ].join(" ").toLowerCase();
      return hay.includes(rq);
    });
  }, [etaResult, resultSearch]);
  const etaCreditNoteCount = useMemo(() => {
    const ids = new Set<string>();
    for (const r of etaResult || []) {
      if (!Array.isArray(r?.credit_note_ids)) continue;
      for (const id of r.credit_note_ids) {
        const key = String(id || "").trim();
        if (key) ids.add(key);
      }
    }
    return ids.size;
  }, [etaResult]);
  const [overwriteTarget, setOverwriteTargetState] = useState<SnapshotTarget | null>(null);
  const overwriteTargetRef = useRef<SnapshotTarget | null>(null);
  const setOverwriteTarget = useCallback((target: SnapshotTarget | null) => {
    overwriteTargetRef.current = target;
    setOverwriteTargetState(target);
  }, []);
  // "Saved" means persisted to history — not merely having a serial typed.
  // savedFormRef holds the form object as last saved/loaded/newed; every edit
  // replaces formRef.current with a new object, so reference equality is a
  // cheap dirty check (no JSON.stringify on every render).
  const savedFormRef = useRef<FormData | null>(null);
  const [docStatus, setDocStatusState] = useState<"draft" | "saved">("draft");
  const docStatusRef = useRef<DocStatus>("draft");
  const setDocStatus = useCallback((status: DocStatus) => {
    docStatusRef.current = status;
    setDocStatusState(status);
  }, []);
  const [savingOps, setSavingOps] = useState(0);
  const [saveRevision, setSaveRevision] = useState(0);
  const saveSnapshotRef = useRef<(opts?: SaveSnapshotOptions) => Promise<boolean>>(async () => false);
  const snapshotLoadSeqRef = useRef(0);
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const draftAssignQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastSaveErrorRef = useRef("");
  const closingRef = useRef(false);
  const destroyingRef = useRef(false);
  const handleCloseRequestRef = useRef<(event: any) => Promise<void>>(async () => {});
  const [pendingAction, setPendingAction] = useState<{ run: () => void } | null>(null);
  const [closeWarning, setCloseWarning] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{ id: number; remote: boolean; label: string; approve: boolean; request: boolean } | null>(null);
  const requestSnapshotDelete = (h: any) => setDeleteConfirm({
    id: h.id,
    remote: !!h.remote,
    label: String(h.label || ""),
    approve: false,
    request: !!h.remote && !!authUser && !isAdminUser,
  });
  const requestSnapshotApprove = (h: any) => setDeleteConfirm({
    id: h.id,
    remote: !!h.remote,
    label: String(h.label || ""),
    approve: true,
    request: false,
  });
  const isDocDirty = savedFormRef.current !== null && formRef.current !== savedFormRef.current;
  const docPill = savingOps > 0
    ? { cls: "saving", label: t("保存中…", "Saving…") }
    : isDocDirty
      ? { cls: "dirty", label: t("未保存", "Unsaved") }
      : docStatus === "saved"
        ? { cls: "saved", label: t("已保存", "Saved") }
        : { cls: "draft", label: t("草稿", "Draft") };
  const guardUnsaved = (run: () => void) => {
    const dirty = savedFormRef.current !== null && formRef.current !== savedFormRef.current;
    if (!dirty) { run(); return; }
    setPendingAction({ run });
  };
  const [supplierSearch, setSupplierSearch] = useState("");
  const [supplierVisible, setSupplierVisible] = useState(80);
  const [supplierFilter, setSupplierFilter] = useState<"all" | "wht-free" | "withholding" | "renew" | "free-zone">("all");
  const [supplierData, setSupplierData] = useState<SupplierInfo[]>([]);
  const [suppliersLoading, setSuppliersLoading] = useState(false);
  // Manually-added suppliers (TAX ID -> name) that have no documents or pool
  // rows of their own. Synced via Supabase when signed in; localStorage is the
  // offline cache. Existing suppliers are never renamed.
  const manualSuppliersRef = useRef<Record<string, string>>((() => {
    try { return normalizeTaxIdMap(JSON.parse(localStorage.getItem("supplier_meta") || "{}")); } catch { return {}; }
  })());
  const [supplierEditor, setSupplierEditor] = useState<{ taxId: string; name: string; lockTaxId?: boolean } | null>(null);
  // WHT-free certificate validity per supplier TAX ID. Synced via Supabase when
  // signed in; a local cache keeps the last known dates available offline.
  const [whtCerts, setWhtCerts] = useState<Record<string, { valid_until: string; supplier_name?: string }>>(() => {
    try { return normalizeTaxIdMap(JSON.parse(localStorage.getItem("wht_certs") || "{}")); } catch { return {}; }
  });
  const [whtCertImages, setWhtCertImages] = useState<WhtCertImageMetaMap>(() => {
    try { return normalizeTaxIdMap(JSON.parse(localStorage.getItem("wht_cert_images_meta") || "{}")); } catch { return {}; }
  });
  const [certEditor, setCertEditor] = useState<CertEditorState | null>(null);
  const [vatPopover, setVatPopover] = useState<{ taxId: string; rate: string; items: { kind: string; count: number }[] } | null>(null);
  const [showRemainderPicker, setShowRemainderPicker] = useState(false);
  const [remainderSearch, setRemainderSearch] = useState("");
  const [savedDocsIndex, setSavedDocsIndex] = useState<any[]>([]);

  // ── View cache ─────────────────────────────────────────────────────────────
  // Reopening a view used to re-query it (and, for the pool/history/suppliers,
  // re-hit the network) even when nothing had changed. Each view records the
  // query key and time of its last load; a reload is skipped while the key is
  // unchanged and the data is younger than the TTL. Local mutations call
  // loadPool(true) / invalidateView() so their view always reflects the change
  // immediately, and the short TTL keeps changes made on other devices visible.
  const VIEW_TTL_MS = 45_000;
  const SUPPLIERS_TTL_MS = 60_000;
  const ENTRIES_TTL_MS = 120_000;
  // Network gates for the invoice pool. Reopening the modal within
  // POOL_FRESH_MS is a no-op, and the cloud is contacted at most once per
  // POOL_SYNC_MIN_MS unless a local mutation forces an immediate push.
  const POOL_FRESH_MS = 30_000;
  const POOL_SYNC_MIN_MS = 120_000;
  const POOL_SYNC_PERIOD_MS = 180_000;
  const viewStamps = useRef<Record<string, { key: string; at: number }>>({});
  const suppliersLoadPromiseRef = useRef<Promise<void> | null>(null);
  const suppliersReloadQueuedRef = useRef(false);
  const suppliersSyncingInsideRef = useRef(false);
  const isViewFresh = useCallback((view: string, key: string, ttl = VIEW_TTL_MS) => {
    const s = viewStamps.current[view];
    return !!s && s.key === key && Date.now() - s.at < ttl;
  }, []);
  const markViewLoaded = useCallback((view: string, key: string) => {
    viewStamps.current[view] = { key, at: Date.now() };
  }, []);
  const invalidateView = useCallback((...views: string[]) => {
    let suppliersChanged = false;
    for (const v of views) {
      delete viewStamps.current[v];
      if (v === "suppliers") suppliersChanged = true;
    }
    // If the Suppliers tab is open (or opened later), an explicit invalidation
    // must re-run its load even when the TTL has not elapsed yet. Pool sync
    // triggered from inside the suppliers load itself is ignored: that load
    // already reads the fresh pool after the sync returns.
    if (suppliersChanged && !suppliersSyncingInsideRef.current) {
      setSuppliersCacheNonce((n) => n + 1);
    }
  }, []);

  const showAlert = useCallback((msg: string) => setModalMsg(msg), []);

  const recalc = useCallback(async (data: FormData) => {
    const result = await invoke<CalcResult>("recalculate", { data });
    setComputed(result);
  }, []);

  const saveConfig = useCallback(async () => {
    try { await invoke("save_config", { data: formRef.current }); } catch {}
  }, []);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queueFlush = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      debounceRef.current = null;
      const d = formRef.current;
      const result = await invoke<CalcResult>("recalculate", { data: d });
      setComputed(result);
      try { await invoke("save_config", { data: d }); } catch {}
    }, 300);
  }, []);

  const persistSession = useCallback(async () => {
    try {
      await invoke("save_session", {
        session: {
          target: overwriteTargetRef.current,
          docStatus: docStatusRef.current,
          savedForm: savedFormRef.current,
          draftNo: draftNoRef.current,
        },
      });
    } catch (e) {
      console.error("save_session failed", e);
    }
  }, []);

  const flushConfigNow = useCallback(async () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    const d = formRef.current;
    try {
      const result = await invoke<CalcResult>("recalculate", { data: d });
      setComputed(result);
    } catch {}
    try { await invoke("save_config", { data: d }); } catch {}
  }, []);

  // Switching the Bank/Import workspace must not dirty a saved document. Clean
  // drafts may change type without leaving the Draft state; dirty drafts keep
  // their Unsaved state while the type follows the workspace.
  const switchDocType = useCallback((next: "bank" | "import") => {
    setTab(next);
    const current = formRef.current;
    const dirty = savedFormRef.current !== null && current !== savedFormRef.current;
    if (!dirty && docStatusRef.current === "saved" && overwriteTargetRef.current) {
      return;
    }
    if ((current.doc_type || "bank") === next) return;
    formRef.current = { ...current, doc_type: next };
    if (docStatusRef.current === "draft" && !dirty) {
      savedFormRef.current = formRef.current;
    }
    queueFlush();
    if (docStatusRef.current === "draft") void persistSession();
  }, [queueFlush, persistSession]);

  const updateField = useCallback((key: keyof FormData, value: any) => {
    formRef.current = { ...formRef.current, [key]: value };
    queueFlush();
  }, [queueFlush]);

  const updateNested = useCallback((parent: string, index: number, key: string, value: any) => {
    const arr = [...(formRef.current as any)[parent]];
    arr[index] = { ...arr[index], [key]: value };
    formRef.current = { ...formRef.current, [parent]: arr };
    queueFlush();
  }, [queueFlush]);

  const addRow = useCallback((parent: string) => {
    const arr = [...(formRef.current as any)[parent], { amount: "0.00", rate: "0%" }];
    formRef.current = { ...formRef.current, [parent]: arr };
    queueFlush();
  }, [queueFlush]);

  const delRow = useCallback((parent: string, index: number) => {
    const arr = [...(formRef.current as any)[parent]];
    arr.splice(index, 1);
    formRef.current = { ...formRef.current, [parent]: arr };
    queueFlush();
  }, [queueFlush]);

  const toggleManual = useCallback((key: string) => {
    const current = !(formRef.current as any)[key];
    formRef.current = { ...formRef.current, [key]: current };
    queueFlush();
  }, [queueFlush]);

  // ── Overlay safety ──
  const importTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideOverlay = useCallback(() => {
    if (importTimerRef.current) { clearTimeout(importTimerRef.current); importTimerRef.current = null; }
    setProgressMsg("");
    if (overlayRef.current) overlayRef.current.style.display = 'none';
  }, []);

  // Splash screen: show the branded intro once on start, then fade into the app.
  useEffect(() => {
    const timer = setTimeout(() => setShowSplash(false), 800);
    return () => clearTimeout(timer);
  }, []);

  // The database worker starts as soon as the window opens. Poll until it is
  // ready; this keeps the first paint responsive while schema repair runs.
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        if (await invoke<boolean>("db_ready")) {
          if (!cancelled) setDbReady(true);
          return;
        }
      } catch {}
      if (!cancelled) setTimeout(check, 250);
    };
    check();
    return () => { cancelled = true; };
  }, []);

  // Init: restore the last open document (including its Saved/Draft state and
  // snapshot target), then restore the Supabase session. Autosave waits for
  // `authReady` so a cloud document is never written through a local id before
  // the session has been restored.
  useEffect(() => {
    (async () => {
      let cfg: FormData = withNormalizedImportEntries(DEFAULT_FORM);
      try {
        cfg = withNormalizedImportEntries(await invoke<FormData>("load_config"));
      } catch (e) {
        console.error("load_config failed", e);
      }
      formRef.current = cfg;
      let saved: DocSession | null = null;
      try {
        const raw = await invoke<any>("load_session");
        if (raw && typeof raw === "object" && !Array.isArray(raw)) saved = raw as DocSession;
      } catch (e) {
        console.error("load_session failed", e);
      }
      const savedBaseline = saved?.savedForm ? withNormalizedImportEntries(saved.savedForm) : null;
      const same = savedBaseline ? deepEqualJson(cfg, savedBaseline) : false;
      const validTarget = !!saved?.target && typeof saved.target.id === "number";
      if (saved?.docStatus === "saved" && validTarget && savedBaseline) {
        // Same content as the last save => clean Saved document; if the config
        // has unsaved edits, keep the saved baseline so it opens as Unsaved but
        // still targets the same snapshot (autosave/close update it in place).
        savedFormRef.current = same ? cfg : savedBaseline;
        setOverwriteTarget(saved.target!);
        setDocStatus("saved");
      } else {
        savedFormRef.current = same ? cfg : (savedBaseline ?? cfg);
        setOverwriteTarget(null);
        setDocStatus("draft");
      }
      setDraftNo(saved?.draftNo ?? cfg.draft_no ?? null);
      setTab(cfg.doc_type === "import" ? "import" : "bank");
      void recalc(cfg);
      // Restore Supabase session
      try {
        const session = await getSession();
        if (session?.user?.email) {
          setAuthUser(session.user.email);
          setAuthUserId(session.user.id);
          setIsAdminUser(session.user.app_metadata?.role === "admin");
          setSynced(true);
        }
      } catch {}
      setAuthReady(true);
    })();
  }, []);

  // Load app version for display in the sidebar
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
  }, []);

  const handleCheckUpdate = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const res = await checkForUpdate();
      if (res.available) {
        await performUpdate();
      } else {
        showAlert(t("已是最新版本", "You're up to date"));
      }
    } catch (e: any) {
      showAlert(`${t("检查更新失败", "Update check failed")}: ${e.message || e}`);
    } finally {
      setCheckingUpdate(false);
    }
  };

  // Listen for Supabase auth changes
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.user?.email) {
        setAuthUser(session.user.email);
        setAuthUserId(session.user.id);
        setIsAdminUser(session.user.app_metadata?.role === "admin");
        setSynced(true);
      } else {
        setAuthUser(null);
        setAuthUserId(null);
        setIsAdminUser(false);
        setSynced(false);
      }
    });
    return () => { subscription.unsubscribe(); };
  }, []);

  // Periodic noop to keep WebKit event loop alive on Linux
  useEffect(() => {
    const ping = () => { invoke("ping"); };
    ping();
    const id = setInterval(ping, 4000);
    return () => clearInterval(id);
  }, []);

  // Listen for import progress updates
  useEffect(() => {
    const unlisten = listen<{status: string, message: string}>("import-progress", (event) => {
      setProgressMsg(event.payload.message);
    });
    return () => { unlisten.then(f => f()); };
  }, []);

  // Listen for background import completion
  useEffect(() => {
    const unlisten = listen<FormData>("import-complete", (event) => {
      const parsed = withNormalizedImportEntries(event.payload);
      snapshotLoadSeqRef.current += 1;
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      formRef.current = parsed;
      setOverwriteTarget(null);
      // A fresh OCR import is a brand-new draft; baseline it against an empty
      // form so its content is treated as an unsaved edit ready for autosave.
      savedFormRef.current = { ...EMPTY_FORM };
      setDraftNo(parsed?.draft_no ?? null);
      setDocStatus("draft");
      void recalc(parsed);
      void saveConfig();
      void persistSession();
      hideOverlay();
      showAlert(t("PDF上传成功", "PDF uploaded successfully"));
    });
    return () => { unlisten.then(f => f()); };
  }, [recalc, t, saveConfig, hideOverlay, persistSession, setDraftNo, setOverwriteTarget, setDocStatus]);

  // Listen for background import error
  useEffect(() => {
    const unlisten = listen<{status: string, message: string}>("import-error", (event) => {
      hideOverlay();
      showAlert(`${t("上传失败", "Upload failed")}: ${event.payload.message}`);
    });
    return () => { unlisten.then(f => f()); };
  }, [t, hideOverlay]);

  const data = formRef.current;

  // Buyer TAX ID is the CSCEC registration number shown for the recipient on
  // every ETA invoice. Bank documents with invoices must always carry it; fill
  // it automatically for existing/saved documents as well as new attachments.
  useEffect(() => {
    if ((data.doc_type || "bank") === "import") return;
    if (!(data.invoices ?? []).length) return;
    if (String(formRef.current.buyer_tax_id || "").trim() === BUYER_TAX_ID) return;
    formRef.current = { ...formRef.current, buyer_tax_id: BUYER_TAX_ID };
    queueFlush();
  }, [data.doc_type, data.invoices?.length, queueFlush]);

  // Bank tab: highlight the section chip nearest the top of the scroll area.
  useEffect(() => {
    if (tab !== "bank" && tab !== "import") return;
    const root = contentRef.current;
    if (!root) return;
    const anchors = Array.from(root.querySelectorAll<HTMLElement>(".bank-anchor"));
    if (!anchors.length) return;
    const onScroll = () => {
      const rootTop = root.getBoundingClientRect().top;
      // Pick the section closest to (but above) the dock. On ties — two cards
      // share a row and have the same top — keep the first so the highlight
      // lands on the left card, which is the one that has a chip.
      let activeId = anchors[0].id;
      let bestRel = -Infinity;
      for (const a of anchors) {
        const rel = a.getBoundingClientRect().top - rootTop;
        if (rel <= 96 && rel > bestRel) { bestRel = rel; activeId = a.id; }
      }
      if (root.scrollTop + root.clientHeight >= root.scrollHeight - 4) {
        activeId = anchors[anchors.length - 1].id;
      }
      setBankSection(prev => (prev === activeId ? prev : activeId));
    };
    onScroll();
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, [tab, data.doc_type]);

  // Sidebar tooltips (styled) — works both collapsed and expanded. Delegated so
  // every control with a data-tip gets one, without per-element handlers.
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  useEffect(() => {
    const onOver = (e: MouseEvent) => {
      const el = (e.target as HTMLElement)?.closest?.("[data-tip]") as HTMLElement | null;
      if (el && el.closest(".sidebar")) {
        const r = el.getBoundingClientRect();
        setTip({ text: el.getAttribute("data-tip") || "", x: Math.round(r.right + 10), y: Math.round(r.top + r.height / 2) });
      } else {
        setTip(null);
      }
    };
    const clear = () => setTip(null);
    document.addEventListener("mouseover", onOver);
    document.addEventListener("mouseleave", clear);
    document.addEventListener("scroll", clear, true);
    return () => {
      document.removeEventListener("mouseover", onOver);
      document.removeEventListener("mouseleave", clear);
      document.removeEventListener("scroll", clear, true);
    };
  }, []);

  // Liquid-glass specular: track the pointer inside a dock chip so the highlight
  // follows the cursor (--mx/--my consumed by .bank-jump button::before).
  useEffect(() => {
    let frame = 0;
    let pending: { x: number; y: number; target: EventTarget | null } | null = null;
    const apply = () => {
      frame = 0;
      const p = pending;
      pending = null;
      if (!p) return;
      const el = (p.target as HTMLElement | null)?.closest?.(
        ".bank-jump button, .sidebar :is(.navitem, .sidebar-seg button, .eta-link, .acct-btn, .acct-gear, .acct-setrow, .action-btn, .action-primary, .sidebar-toggle, .sidebar-export-dropdown button), .hc-btn, .history-modal .history-filters button, .history-modal .pool-seg button, .history-modal .pool-chip, .history-modal .fsel-btn, .history-modal .date-field, .modal .btn-add, .modal .btn-load, .modal .btn-approve, .modal .btn-reject, .modal .btn-delete, .modal .btn-danger, .suppliers-tab .supplier-vat-row, .suppliers-tab .supplier-stat"
      ) as HTMLElement | null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty("--mx", ((p.x - r.left) / r.width * 100) + "%");
      el.style.setProperty("--my", ((p.y - r.top) / r.height * 100) + "%");
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      pending = { x: e.clientX, y: e.clientY, target: e.target };
      if (!frame) frame = requestAnimationFrame(apply);
    };
    document.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      document.removeEventListener("pointermove", onMove);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  // Naming the document: the serial becomes its identity/label. Typing one
  // clears any draft number so the doc is saved under the serial.
  const setDocSerial = (v: string) => {
    updateField("doc_serial", v);
    if (v && v.trim()) {
      formRef.current = { ...formRef.current, draft_no: null };
      setDraftNo(null);
      queueFlush();
    }
  };

  const renderRateRows = (rows: RateRow[], parent: string, rates: string[]) => (
    <div className="rate-rows">
      {rows.map((r, i) => (
        <div key={i} className="rate-row">
          <NumericInput className="field-input small" value={r.amount} onChange={v => updateNested(parent, i, "amount", v)} />
          <RateSelect value={r.rate} options={rates} onChange={v => updateNested(parent, i, "rate", v)} className="rate-row-select" />
          {rows.length > 1 && <button className="btn-danger" onClick={() => delRow(parent, i)}>✕</button>}
        </div>
      ))}
      <button className="hc-btn" onClick={() => addRow(parent)}>+ Add Row</button>
    </div>
  );

  // ── Invoice currency helpers ──
  // Shared by the Invoices card, the automatic "Invoices Match Amount" check
  // and the remainder hint so every comparison uses the same document-currency
  // totals. A foreign invoice is converted with its own ETA rate; an invoice
  // whose currency cannot be converted is excluded and reported.
  const docCurrency = (data.doc_currency || "EGP").trim().toUpperCase();
  const poolByUuid = useMemo(
    () => new Map<string, any>(((poolList as any[]) || []).map((p: any) => [String(p.uuid || ""), p])),
    [poolList],
  );
  const poolForInvoice = (inv: any) => {
    const key = String(inv?.attached_uuid || inv?.uuid || "");
    return key ? poolByUuid.get(key) : undefined;
  };
  const invoiceCurrency = (inv: any) => String(inv?.currency || poolForInvoice(inv)?.currency || "EGP").trim().toUpperCase();
  const invoiceExchangeRate = (inv: any) =>
    Number(inv?.exchange_rate) || Number(poolForInvoice(inv)?.exchange_rate) || 0;
  const invoiceToDocCurrency = (v: number, inv: any): { v: number; ok: boolean } => {
    const c = invoiceCurrency(inv);
    if (c === docCurrency) return { v, ok: true };
    const r = invoiceExchangeRate(inv);
    if (c !== "EGP" && docCurrency === "EGP") return r > 0 ? { v: v * r, ok: true } : { v, ok: false };
    return { v, ok: false };
  };
  const invoiceDocTotals = (invoices: any[]) => {
    const unconverted: string[] = [];
    const totals = invoices.reduce((acc, inv) => {
      const n = invoiceToDocCurrency(toNum(inv?.amount), inv);
      const vt = invoiceToDocCurrency(toNum(inv?.vat || "0"), inv);
      const wt = invoiceToDocCurrency(toNum(inv?.wht || "0"), inv);
      if (!n.ok || !vt.ok || !wt.ok) {
        const label = String(inv?.attached_invoice || inv?.invoice_no || inv?.no || "—");
        if (!unconverted.includes(label)) unconverted.push(label);
        return acc; // excluded from the totals — its currency cannot be converted
      }
      acc.net += n.v; acc.vat += vt.v; acc.wht += wt.v;
      return acc;
    }, { net: 0, vat: 0, wht: 0 });
    return { ...totals, unconverted };
  };

  const InvoicesCard = () => {
    const docCur = docCurrency;
    const poolFor = poolForInvoice;
    const rateOf = invoiceExchangeRate;
    const curOf = invoiceCurrency;
    const { net: totalNet, vat: totalVat, wht: totalWht, unconverted: unconvertedInvoices } =
      invoiceDocTotals(data.invoices ?? []);
    const totals = { net: totalNet, vat: totalVat, wht: totalWht };
    const foreignCount = (data.invoices ?? []).filter(inv => curOf(inv) !== docCur).length;
    const invVatRate = totals.net > 0 ? (totals.vat / totals.net) * 100 : 0;
    const invWhtRate = totals.net > 0 ? (totals.wht / totals.net) * 100 : 0;
    const docVatRate = parseFloat((data.vat_rate || "0").replace('%', '')) || 0;
    const docWhtRate = parseFloat((data.wht_rate || "0").replace('%', '')) || 0;
    const invoiceNetTarget = computed.c_1B;
    const matcher = (label: string, inv: number, doc: number, fmtV: (n: number) => string, active = true, warn = false) => ({
      label, active, inv, doc, ok: Math.abs(inv - doc) <= 0.5, warn, fmtV,
    });
    const comparisons = [
      matcher(t("净额 vs 结算", "Net vs Settlement"), totals.net, invoiceNetTarget, fmtShort),
      matcher(t("VAT vs 本期VAT", "VAT vs Current VAT Amount"), totals.vat, computed.c_1E, fmtShort),
      matcher(t("VAT率 vs 设定税率", "VAT Rate vs Set VAT Rate"), invVatRate, docVatRate, n => `${n.toFixed(1)}%`, docVatRate > 0),
      // A supplier may invoice without WHT while we still withhold on the
      // settlement, so invoice WHT of 0 vs a non-zero document WHT is a warning,
      // not an error.
      matcher(t("WHT vs 本期WHT", "WHT vs Current WHT Amount"), totals.wht, computed.c_6B, fmtShort, computed.c_6B > 0 || totals.wht > 0, totals.wht <= 0.005 && computed.c_6B > 0.005),
      matcher(t("WHT率 vs 设定税率", "WHT Rate vs Set WHT Rate"), invWhtRate, docWhtRate, n => `${n.toFixed(1)}%`, !isRemainder && !data.wht_manual && !data.wht_manual_amount && docWhtRate > 0, invWhtRate <= 0.0005 && !isRemainder && !data.wht_manual && !data.wht_manual_amount && docWhtRate > 0),
      {
        label: t("本期实付 vs 净应付(9A)", "Current Paid vs Net Payable (9A)"),
        active: computed.c_9A > 0 || computed.c_10A > 0,
        inv: computed.c_10A,
        doc: computed.c_9A,
        ok: computed.c_10A <= computed.c_9A + 0.5,
        warn: false,
        fmtV: fmtShort,
      },
    ];
    const shown = comparisons.filter(c => c.active);
    const hasInvoices = (data.invoices ?? []).length > 0;
    return (
    <div className="card">
      <h3>{t("发票", "Invoices")}{foreignCount > 0 && <span className="inv-cur-badge">{docCur}</span>}</h3>
      <div className="invoice-header">
        <span>{t("公司名", "Company Name")}</span>
        <span>{t("发票号", "Invoice No")}</span>
        <span>{t("销售方税号", "Seller TAX ID")}</span>
        <span>{t("净额", "Net")}</span>
        <span>VAT</span>
        <span>WHT</span>
        <span></span>
      </div>
      {data.invoices.map((inv, i) => {
        const c = curOf(inv);
        const showCur = c !== docCur;
        const isDuplicate = !!duplicateWarningForInvoice(inv);
        let etaPill: { label: string; cls: string; title: string } | null = null;
        if (inv.attached_invoice || inv.attached_uuid) {
          if (!etaResult || etaResult.length === 0) {
            etaPill = { label: t("ETA 未检查", "ETA not checked"), cls: "eta-na", title: t("尚未运行 ETA 验证", "ETA validation has not been run yet") };
          } else {
            const er = etaResult.find((r: any) => {
              const sameNo = r.invoice?.invoice_id === inv.invoice_no;
              const rSeller = String(r.invoice?.seller_tax_id || "").trim();
              const iSeller = String(inv.seller_tax_id || "").trim();
              return sameNo && (!rSeller || !iSeller || rSeller === iSeller);
            });
            if (!er) {
              etaPill = { label: t("ETA 未检查", "ETA not checked"), cls: "eta-na", title: t("该发票没有匹配的验证结果", "No validation result matched this invoice") };
            } else {
              const errors = (er.issues || []).filter((x: any) => x.severity === "error").length;
              const warnings = (er.issues || []).filter((x: any) => x.severity === "warning").length;
              etaPill = er.is_valid
                ? { label: t("ETA 有效", "ETA valid"), cls: "eta-ok", title: t("ETA XML 验证通过", "ETA XML validation passed") }
                : { label: `${errors > 0 ? `${errors} ${t("错误", "error")}` : ""}${errors > 0 && warnings > 0 ? " · " : ""}${warnings > 0 ? `${warnings} ${t("警告", "warning")}` : ""}`, cls: "eta-bad", title: t("ETA XML 验证发现问题", "ETA XML validation found issues") };
            }
          }
        }
        return (
        <div key={i} className={`invoice-row${inv.attached_invoice || inv.attached_uuid || showCur || isDuplicate || inv.credit_note_ids?.length ? ' has-pill' : ''}`}>
          <div className="invoice-company">
            {inv.attached_invoice && (
              <div className="attached-pill" title={`${t("已附加发票", "Attached invoice")}: ${inv.attached_invoice}`}>✓ {inv.attached_invoice}</div>
            )}
            {!inv.attached_invoice && !inv.attached_uuid && (
              <div className="attached-pill manual" title={t("手动录入的发票，没有 ETA XML 可供验证", "Manually entered invoice; no ETA XML to validate")}>
                {t("手动 · 无 XML", "Manual · no XML")}
              </div>
            )}
            {isDuplicate && (
              <div className="attached-pill dup" title={t("该发票已在其他文档中被引用", "This invoice is already referenced in another document")}>
                {t("重复", "Duplicate")}
              </div>
            )}
            {etaPill && (
              <div className={`attached-pill ${etaPill.cls}`} title={etaPill.title}>{etaPill.label}</div>
            )}
            {inv.credit_note_ids?.length ? (
              <div
                className="attached-pill credit"
                title={`${t("贷项通知单部分减抵", "Partially reduced by credit notes")}: ${inv.credit_note_ids.join(", ")}`}
              >
                {t("贷项减抵", "Credit")} −{fmtShort(Number(inv.credit_net || 0) + Number(inv.credit_vat || 0) - Number(inv.credit_wht || 0))}
              </div>
            ) : null}
            {isCreditNote(poolFor(inv)) && (
              <div className="attached-pill cn" title={t("该文档是贷项通知单，不能付款", "This document is a credit note and cannot be paid")}>
                {t("贷项通知单", "Credit Note")}
              </div>
            )}
            {isCancelledByCredit(poolFor(inv)) && (
              <div className="attached-pill cn-by" title={`${t("已被贷项通知单取消", "Cancelled by credit note")}: ${poolFor(inv)?.cancelled_by || ""}${poolFor(inv)?.cancelled_via === "amount" ? ` (${t("按金额匹配", "matched by amount")})` : ""}`}>
                ⚠ {t("已被取消", "Cancelled")}{poolFor(inv)?.cancelled_by ? ` · ${poolFor(inv)?.cancelled_by}` : ""}
              </div>
            )}
            {showCur && (
              <span className={`inv-cur${c === "EGP" ? " egp" : ""}`} title={rateOf(inv) > 0 ? `${c} @ ${rateOf(inv)}` : c}>
                {c}{rateOf(inv) > 0 ? ` @${rateOf(inv)}` : ""}
              </span>
            )}
            <FastInput value={inv.company_name || ""} onChange={v => updInv(i, "company_name", v)} />
          </div>
          <FastInput value={inv.invoice_no} onChange={v => updInv(i, "invoice_no", v)} />
          <FastInput value={inv.seller_tax_id || ""} onChange={v => updInv(i, "seller_tax_id", v)} />
          <NumericInput value={inv.amount} onChange={v => updInv(i, "amount", v)} />
          <NumericInput value={inv.vat || "0.00"} onChange={v => updInv(i, "vat", v)} />
          <NumericInput value={inv.wht || "0.00"} onChange={v => updInv(i, "wht", v)} />
          <button className="btn-danger" onClick={() => delInv(i)}>✕</button>
        </div>
        );
      })}
      <div className="invoice-row invoice-totals">
        <div className="invoice-company" style={{fontWeight:600}}>{t("合计", "Totals")}</div>
        <div />
        <div />
        <div className="computed-value" style={{fontWeight:700}}>{fmtShort(totals.net)}</div>
        <div className="computed-value" style={{fontWeight:700}}>{fmtShort(totals.vat)}</div>
        <div className="computed-value" style={{fontWeight:700}}>{fmtShort(totals.wht)}</div>
        <div />
      </div>
      {foreignCount > unconvertedInvoices.length && (
        <div className="inv-cur-note">
          <span>⇅</span>
          <div>{foreignCount - unconvertedInvoices.length} {t(`张发票按其自身 ETA 汇率换算为 ${docCur} 后计入合计。`, `invoice(s) converted to ${docCur} at their own ETA rate for the totals.`)}</div>
        </div>
      )}
      {unconvertedInvoices.length > 0 && (
        <div className="inv-cur-note warn">
          <span>⚠</span>
          <div>
            {t("以下发票币种与文档币种不同且无 ETA 汇率，无法换算，未计入对比：", "These invoices are not in the document currency and carry no ETA rate, so they cannot be converted and are excluded from the comparison:")}
            {" "}<b>{unconvertedInvoices.join(", ")}</b>
          </div>
        </div>
      )}
      {(data.invoices ?? []).some(inv => isCreditNote(poolFor(inv)) || isCancelledByCredit(poolFor(inv))) && (
        <div className="inv-cur-note warn">
          <span>⚠</span>
          <div>
            {t("本文档包含贷项通知单或已被贷项通知单取消的发票；请在付款前将其移除。", "This document contains a credit note, or an invoice cancelled by a credit note. Remove it before payment.")}
          </div>
        </div>
      )}
      <div style={{display:'flex',gap:8,marginTop:8}}>
        <button className="hc-btn" onClick={addInvoice}>+ {t("手动发票", "Manual Invoice")}</button>
        <button className="hc-btn pri" onClick={openPoolForSelect}>{t("从发票池添加", "Add from Pool")}</button>
        <button className="hc-btn" onClick={openValidationResults} disabled={!(data.invoices ?? []).some(inv => inv.attached_invoice) && !(etaResult && etaResult.length > 0)}>
          {t("验证结果", "Validation Results")}{etaResult && etaResult.length > 0 ? ` (${etaResult.length})` : ""}
        </button>
      </div>
      {hasInvoices && shown.length > 0 && (
        <div className="invoice-compare">
          <div style={{fontWeight:600,fontSize:11,marginBottom:6}}>{t("与文档字段对比", "Comparison vs Document Fields")}<span className="inv-cur-badge">{docCur}</span></div>
          {shown.map((c, i) => (
            <div key={i} className={`invoice-compare-row ${c.warn ? 'warn' : c.ok ? 'ok' : 'bad'}`}>
              <span>{c.label}</span>
              <span>{c.fmtV(c.inv)}</span>
              <span className="arrow">→</span>
              <span>{c.fmtV(c.doc)}</span>
              <span className="flag">{c.warn ? '⚠' : c.ok ? '✓' : '✗'}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
  }

  const addInvoice = () => {
    const arr = [...data.invoices, { invoice_no: `Invoice-${data.invoices.length + 1}`, seller_tax_id: "", amount: "0.00", vat: "0.00", wht: "0.00", company_name: "", description: "" }];
    formRef.current = { ...formRef.current, invoices: arr };
    recalc(formRef.current);
  };
  const updInv = (i: number, k: string, v: string) =>
    updateNested("invoices", i, k, k === "seller_tax_id" ? normalizeTaxIdInput(v) : v);
  const delInv = (i: number) => {
    const inv = (formRef.current.invoices ?? [])[i];
    delRow("invoices", i);
    if (inv && (inv.attached_invoice || inv.attached_uuid)) {
      // Release immediately through the shared path so the pool card flips to
      // Unclaimed without waiting for a restart (the old code updated SQLite but
      // never refreshed the rendered pool list).
      const label = (formRef.current.doc_serial || "").trim() || currentClaimLabel();
      void (async () => {
        try {
          const rows = await documentPoolRows({ invoices: [inv] }, label);
          const result = await releasePoolRows(rows);
          const released = rowsWithoutReleaseConflicts(rows, result.conflicts);
          if (released.length) await detachReleasedPoolRows(released);
        } catch (e) { console.error("release deleted invoice failed", e); }
      })();
    }
  };

  const sellerTaxForService = (serviceName: string): string => {
    const name = serviceName || "";
    // Invoice ids repeat across suppliers ("61"), so a substring guess is only
    // safe when exactly one pool invoice matches the name.
    const found = poolList.filter((p: any) =>
      p.invoice_id && name.toUpperCase().includes((p.invoice_id).toUpperCase())
    );
    if (found.length !== 1) return "";
    return found[0]?.seller_tax_id || "";
  };

  const addImportEntry = () => {
    const arr = [...(data.import_entries ?? []), { provider_code: "", service_name: "", amount: "0.00", rate: "", free_wht: false, wht_rate: "0%", vat_rate: "14%", temp_labour: false, attached_invoice: "", seller_tax_id: "" }];
    formRef.current = { ...formRef.current, import_entries: arr };
    recalc(formRef.current);
  };
  const updImportEntry = (i: number, k: string, v: any) => {
    // Provider codes are strict A1-style tokens, but keep partial input while
    // typing (e.g. "A" -> "A1") and only validate on blur.
    const value = k === "provider_code"
      ? String(v ?? "").trim().toUpperCase().replace(/[\s._-]+/g, "").slice(0, 3)
      : v;
    updateNested("import_entries", i, k, value);
    const entry = { ...(formRef.current.import_entries ?? [])[i], [k]: value };
    if (k === "service_name" && !entry.attached_invoice && !entry.attached_uuid) {
      // Derive the seller tax id from the typed service name (or a pool match),
      // but only for free-text entries. Attached entries belong to their claimed
      // invoice's seller and must never be re-attributed by editing the label.
      const fromName = extractTaxIdFromName(v);
      const fromPool = sellerTaxForService(v);
      const candidate = fromName || fromPool;
      if (candidate && candidate !== entry.seller_tax_id) {
        updateNested("import_entries", i, "seller_tax_id", candidate);
        entry.seller_tax_id = candidate;
      }
    }
  };
  const delImportEntry = (i: number) => {
    const inv = (formRef.current.import_entries ?? [])[i];
    const attached = inv?.attached_invoice || inv?.attached_uuid;
    delRow("import_entries", i);
    if (attached) {
      const label = (formRef.current.doc_serial || "").trim() || currentClaimLabel();
      void (async () => {
        try {
          const rows = await documentPoolRows({ import_entries: [inv] }, label);
          const result = await releasePoolRows(rows);
          const released = rowsWithoutReleaseConflicts(rows, result.conflicts);
          if (released.length) await detachReleasedPoolRows(released);
        } catch (e) { console.error("release deleted import entry failed", e); }
      })();
    }
  };
  const addCostRow = () => {
    const arr = [...(data.import_costs ?? []), { name: "", amount: "0.00" }];
    formRef.current = { ...formRef.current, import_costs: arr };
    recalc(formRef.current);
  };
  const updCostRow = (i: number, k: string, v: any) => updateNested("import_costs", i, k, v);
  const delCostRow = (i: number) => delRow("import_costs", i);

  const addSellerTaxId = () => {
    const arr = [...data.seller_tax_ids, ""];
    formRef.current = { ...formRef.current, seller_tax_ids: arr };
    recalc(formRef.current);
  };
  const updSellerTaxId = (i: number, v: string) => {
    const arr = [...data.seller_tax_ids];
    arr[i] = normalizeTaxIdInput(v);
    formRef.current = { ...formRef.current, seller_tax_ids: arr };
    recalc(formRef.current);
  };
  const delSellerTaxId = (i: number) => {
    const arr = data.seller_tax_ids.filter((_, idx) => idx !== i);
    formRef.current = { ...formRef.current, seller_tax_ids: arr };
    recalc(formRef.current);
  };

  const isImport = data.doc_type === "import";
  const isRemainder = !!data.remainder_of;
  const availablePoolCount = useMemo(
    () => poolList.filter((p: any) => p.status === "available" && poolRowUsable(p)).length,
    [poolList],
  );
  // EGP vs foreign-currency service split for the Import tab (shared by the
  // summary bar and the Import tab body). Explicit/legacy codes A–D count, E+
  // codes and Nafeza/Commercial/Form 4–6 are excluded; uncoded lines count only
  // when they carry a 9-digit tax id.
  const importSplit = (() => {
    let egpInclVat = 0, usdInclVat = 0, usdEgpInclVat = 0;
    for (const e of (data.import_entries ?? [])) {
      if (!importSplitIncluded(e)) continue;
      const amt = toNum(e.amount);
      const rate = toNum(e.rate);
      const vatRate = parseFloat((e.vat_rate || "0%").replace('%', '')) || 0;
      if (rate > 0) {
        const vatUsd = amt * vatRate / 100;
        const vatEgp = Math.round(amt * rate * vatRate / 100 * 100) / 100;
        usdInclVat += amt + vatUsd;
        usdEgpInclVat += amt * rate + vatEgp;
      } else {
        egpInclVat += amt + Math.round(amt * vatRate / 100 * 100) / 100;
      }
    }
    const r2 = (n: number) => Math.round(n * 100) / 100;
    return { egpInclVat: r2(egpInclVat), usdInclVat: r2(usdInclVat), usdEgpInclVat: r2(usdEgpInclVat) };
  })();
  const cl = data.checklist || {};
  const setCheck = (key: string, s: "pass" | "fail" | "na" | "") =>
    updateField("checklist", { ...cl, [key]: { ...(cl[key] || {}), s } });
  const setCheckNote = (key: string, n: string) =>
    updateField("checklist", { ...cl, [key]: { ...(cl[key] || {}), n } });

    const invs = data.invoices || [];

    // Invoices referenced by the document being edited that are ALSO referenced
    // by other saved documents and not reconciled through a remainder link.
    // Invoice ids like "61" repeat across suppliers, so match on the ETA uuid when
    // present, otherwise on (invoice id + seller tax id) — never the id alone.
    // Keep this before the checklist so the derived checks can use it.
    const currentSqlDefault = (formRef.current.doc_serial || "").trim();
    const currentSavedLabels = new Set<string>();
    if (currentSqlDefault) currentSavedLabels.add(currentSqlDefault);
    if (overwriteTarget?.label) currentSavedLabels.add(String(overwriteTarget.label).trim());
    const currentClaimLabels = new Set<string>(currentSavedLabels);
    const currentDraftNo = formRef.current?.draft_no ?? draftNo;
    if (!currentSqlDefault && currentDraftNo) currentClaimLabels.add(`Draft ${currentDraftNo}`);
    const currentSavedId = overwriteTarget?.id;
    const currentSavedRemote = overwriteTarget?.remote === true;
    const isCurrentSavedSnapshot = (d: any) =>
      currentSavedLabels.has(String(d?.label || "").trim()) ||
      (currentSavedId != null && d?.id != null &&
        Number(d.id) === Number(currentSavedId) &&
        (d.remote === true) === currentSavedRemote);
    const currentInvs: { no: string; seller: string; uuid: string; amount: number; attached: boolean }[] = [];
    if (isImportDocument(formRef.current)) {
      (formRef.current.import_entries || []).forEach((e: any) => {
        if (e.attached_invoice) currentInvs.push({ no: String(e.attached_invoice), seller: String(e.seller_tax_id || "").trim(), uuid: String(e.attached_uuid || "").trim(), amount: Number(String(e.amount ?? "").replace(/,/g, "")) || 0, attached: true });
      });
    } else {
      (formRef.current.invoices || []).forEach((inv: any) => {
        if (inv.invoice_no) currentInvs.push({
          no: String(inv.invoice_no),
          seller: String(inv.seller_tax_id || "").trim(),
          uuid: String(inv.attached_uuid || "").trim(),
          amount: Number(String(inv.amount ?? "").replace(/,/g, "")) || 0,
          attached: !!(inv.attached_invoice || inv.attached_uuid),
        });
      });
    }
    const sameInvoiceRef = (a: { no: string; seller: string; uuid: string; amount: number; attached?: boolean }, b: any): boolean => {
      const bu = String(b?.uuid || "").trim();
      const bs = String(b?.seller || "").trim();
      if (a.uuid && bu) return a.uuid === bu;
      if (a.no !== String(b?.no || "")) return false;
      const ba = Number(String(b?.amount ?? "").replace(/,/g, "")) || 0;
      if (a.amount > 0 && ba > 0 && Math.abs(a.amount - ba) > 0.01) return false;
      if (a.seller && bs) return a.seller === bs;
      // Only treat as the same when neither side identifies a seller; if one does,
      // a matching id alone is too weak to flag (different suppliers reuse ids).
      return !a.seller && !bs;
    };
    // A pool-attached invoice is owned by whoever the live pool row says. An
    // old saved snapshot that still mentions an unclaimed (or re-claimed)
    // invoice is stale metadata and must not block the new document.
    const livePoolRowForInvoice = (cur: { no: string; seller: string; uuid: string; attached?: boolean }) => {
      if (!cur.attached) return null;
      const cu = cur.uuid.trim().toUpperCase();
      if (cu) {
        const byUuid = poolList.find((p: any) => String(p.uuid || "").trim().toUpperCase() === cu);
        if (byUuid) return byUuid;
      }
      const no = cur.no.trim();
      if (!no) return null;
      const matches = poolList.filter((p: any) => String(p.invoice_id || "").trim() === no && (
        !cur.seller || !String(p.seller_tax_id || "").trim() ||
        normalizeTaxIdInput(p.seller_tax_id) === normalizeTaxIdInput(cur.seller)
      ));
      return matches.length === 1 ? matches[0] : null;
    };
    const doublePayWarnings: { invoice: string; serials: string[]; uuid: string; seller: string; amount: number }[] = [];
    if (!formRef.current.remainder_of) {
      for (const cur of currentInvs) {
        const livePoolRow = livePoolRowForInvoice(cur);
        if (livePoolRow) {
          const owner = String(livePoolRow.used_by_label || "").trim();
          if (livePoolRow.status !== "used") continue;
          if (owner && (currentClaimLabels.has(owner) || currentSavedLabels.has(owner))) continue;
          if (owner) {
            doublePayWarnings.push({
              invoice: cur.no, serials: [owner], uuid: cur.uuid, seller: cur.seller, amount: cur.amount,
            });
            continue;
          }
        }
        const others = savedDocsIndex.filter((d: any) => !isCurrentSavedSnapshot(d) && d.invoices.some((i: any) => sameInvoiceRef(cur, i)));
        if (others.length > 0) doublePayWarnings.push({ invoice: cur.no, serials: others.map(o => o.label), uuid: cur.uuid, seller: cur.seller, amount: cur.amount });
      }
    }

    const duplicateWarningForInvoice = (inv: any) => {
      const iu = String(inv?.attached_uuid || "").trim();
      const no = String(inv?.invoice_no || "");
      const seller = String(inv?.seller_tax_id || "").trim();
      const amt = Number(String(inv?.amount ?? "").replace(/,/g, "")) || 0;
      return doublePayWarnings.find((w: any) => {
        if (w.uuid && iu) return w.uuid === iu;
        if (w.invoice !== no) return false;
        if (w.seller && seller && w.seller !== seller) return false;
        return !(w.amount > 0 && amt > 0 && Math.abs(w.amount - amt) > 0.01);
      });
    };

    // "Invoices Match Amount" (auto): the invoice totals must line up with the
    // values entered on the settlement document:
    //   net          vs Current settlement less 1D when 1D reduces VAT
    //   VAT          vs Current VAT amount (1E)
    //   net + VAT    vs Settlement incl. VAT (1G)
    //   invoice VAT% vs the selected VAT rate (single-rate mode only)
    let check_invoices_auto: "pass" | "fail" | "" = "";
    if (invs.length) {
      const bankTotals = invoiceDocTotals(invs);
      const invNet = bankTotals.net;
      const invVat = bankTotals.vat;
            const invVatRate = invNet > 0 ? (invVat / invNet) * 100 : 0;
      const docVatRate = parseFloat((data.vat_rate || "0").replace('%', '')) || 0;
      const tol = 0.5;
      const invoiceNetTarget = computed.c_1B;
      const okNet = Math.abs(invNet - invoiceNetTarget) <= tol;
      // A remainder document carries no VAT of its own (it lives on the parent).
      const vatOnDeduction = !data.vat_manual ? computed.c_1D * docVatRate / 100 : 0;
      const okVat = isRemainder
        || Math.abs(invVat - computed.c_1E) <= tol
        || Math.abs(invVat - (computed.c_1E + vatOnDeduction)) <= tol;
            const okRate = isRemainder || data.vat_manual || invNet <= 0 || Math.abs(invVatRate - docVatRate) <= tol;
      // Currency conversion is a separate checklist item; this check only
      // covers the invoice amounts that could be converted.
      check_invoices_auto = (okNet && okVat && okRate) ? "pass" : "fail";
    }

    // "WHT-Free Company Provided WHT Certificate" (auto): use the Suppliers
    // tab status (including its certificate registry), not saved-document
    // inference. Free + valid cert => pass; free without cert => fail;
    // not free => n/a.
    const hasValidCert = (taxId: string): boolean => {
      const tx = (taxId || "").trim();
      if (!tx) return false;
      const c = whtCerts[tx];
      if (!c) return false;
      if (!c.valid_until) return true;
      const today = new Date(); today.setHours(0, 0, 0, 0);
      return new Date(`${c.valid_until}T23:59:59`).getTime() >= today.getTime();
    };
    const isWhtFreeTaxId = (taxId: string): boolean => {
      const tx = (taxId || "").trim();
      if (!tx) return false;
      const cert = whtCerts[tx];
      // If a registry entry exists, it is authoritative: an expired cert means
      // the supplier is not currently exempt, even if an old document says so.
      if (cert) return hasValidCert(tx);
      const s = supplierData.find((x: any) => x.taxId === tx);
      return !!s?.whtCert;
    };
    const docSellerTaxIds = new Set<string>();
    (data.seller_tax_ids || []).forEach((x: string) => { if (x && x.trim()) docSellerTaxIds.add(x.trim()); });
    if (data.seller_tax_id) docSellerTaxIds.add(String(data.seller_tax_id).trim());
    for (const inv of invs) { const t2 = String(inv.seller_tax_id || "").trim(); if (t2) docSellerTaxIds.add(t2); }

    // Attribute invoice WHT to the seller it belongs to. This prevents one
    // WHT-free supplier from hiding WHT withheld from a different supplier.
    const whtBySeller = new Map<string, number>();
    for (const inv of invs) {
      const seller = String(inv.seller_tax_id || "").trim();
      if (!seller) continue;
      const wt = invoiceToDocCurrency(toNum(inv.wht || "0"), inv);
      if (wt.ok && wt.v > 0.005) whtBySeller.set(seller, (whtBySeller.get(seller) || 0) + wt.v);
    }
    const invoiceWhtTotal = [...whtBySeller.values()].reduce((a, b) => a + b, 0);
    const docWhtRate = parseFloat((data.wht_rate || "0").replace('%', '')) || 0;
    const docWhtApplied = (computed.c_6B || 0) > 0.005 || docWhtRate > 0;
    const whtFreeSellers = [...docSellerTaxIds].filter(isWhtFreeTaxId);
    const freeWithoutCert = whtFreeSellers.filter((id) => !hasValidCert(id));
    const hasWhtFreeSeller = whtFreeSellers.length > 0;
    const whtFreeWithWht = whtFreeSellers.filter(s => (whtBySeller.get(s) || 0) > 0.005);
    // If the document withholds WHT but the invoices do not allocate it, we
    // cannot tell which seller it belongs to; be conservative and flag every
    // WHT-free seller on the document.
    const unattributedWht = docWhtApplied && invoiceWhtTotal <= 0.005;
    const whtConflictSellers = unattributedWht ? whtFreeSellers : whtFreeWithWht;
    const hasWhtConflict = hasWhtFreeSeller && whtConflictSellers.length > 0;
    let check_wht_cert_auto: "pass" | "fail" | "na" | "" = "";
    if (docSellerTaxIds.size === 0) check_wht_cert_auto = "na";
    else if (hasWhtConflict || freeWithoutCert.length) check_wht_cert_auto = "fail";
    else if (whtFreeSellers.length) check_wht_cert_auto = "pass";
    else check_wht_cert_auto = "na";
    const whtFreeConflict = !isImport && hasWhtConflict;

    // Derived checklist rows. These stay separate from check_invoices so each
    // failure has one clear owner and can be overridden independently.
    let check_duplicate_payment_auto: "pass" | "fail" | "na" | "" = "";
    if (invs.length && !isRemainder) {
      check_duplicate_payment_auto = doublePayWarnings.length === 0 ? "pass" : "fail";
    }
    let check_currency_auto: "pass" | "fail" | "na" | "" = "";
    if (invs.length) {
      check_currency_auto = invoiceDocTotals(invs).unconverted.length === 0 ? "pass" : "fail";
    }
    let check_buyer_tax_auto: "pass" | "fail" | "na" | "" = "";
    const buyerTaxId = String(data.buyer_tax_id || "").trim();
    if (buyerTaxId) check_buyer_tax_auto = buyerTaxId === BUYER_TAX_ID ? "pass" : "fail";

    const idxExists = (label: string) => (savedDocsIndex || []).some((d: any) => d.label === label);
    let rem_parent_auto: "pass" | "fail" | "" = "";
    if (isRemainder) rem_parent_auto = idxExists(data.remainder_of) ? "pass" : "fail";

    let remHint = "";
    if (isRemainder) {
      const parent = (savedDocsIndex || []).find((d: any) => d.label === data.remainder_of);
      const parentTotal = invoiceDocTotals(parent?.invoices || []).net;
      const curNetPayable = computed.c_9A;
      const remainingAmount = parentTotal - curNetPayable;
      remHint = `${t("父文档合计", "Parent total")} ${fmt(parentTotal)} · ${t("本期净应付", "This doc net payable")} ${fmt(curNetPayable)} · ${t("剩余", "Remaining")} ${fmt(remainingAmount)}`;
    }

    const ITEM_ZH: Record<string, string> = {
      check_cover: "封面及结算核对", check_invoices: "发票金额核对", check_company_name: "封面公司名与发票公司名一致", check_wht_cert: "免WHT公司提供WHT证明",
      check_duplicate_payment: "无重复付款", check_currency: "发票币种已换算", check_buyer_tax: "买方税号正确",
      check_sad: "SAD 报关单", check_import_invoice: "商业发票", check_bill_lading: "提单", check_packing_list: "装箱单",
      check_cert_origin: "原产地证明", check_nafeza: "Nafeza 文件", check_form_4_6: "Form 4 或 6",
      rem_parent: "父文档存在于历史记录", rem_reconcile: "剩余金额与父文档核对一致",
    };
    const ITEM_EN: Record<string, string> = {
      check_cover: "Cover & Settlement Check", check_invoices: "Invoices Match Amount", check_company_name: "Company Name on Cover Matches Invoices", check_wht_cert: "WHT-Free Company Provided WHT Certificate",
      check_duplicate_payment: "No duplicate payment", check_currency: "Invoice currencies converted", check_buyer_tax: "Buyer TAX ID correct",
      check_sad: "SAD Customs Declaration", check_import_invoice: "Commercial Invoice", check_bill_lading: "Bill of Lading", check_packing_list: "Packing List",
      check_cert_origin: "Certificate of Origin", check_nafeza: "Nafeza Paper", check_form_4_6: "Form 4 or 6",
      rem_parent: "Parent document exists in history", rem_reconcile: "Remainder amount reconciles with parent",
    };

    const items: any[] = [
      ...(isImport ? [
        { key: "check_sad" }, { key: "check_import_invoice" }, { key: "check_bill_lading" }, { key: "check_packing_list" },
        { key: "check_cert_origin" }, { key: "check_nafeza" }, { key: "check_form_4_6" },
      ] : [
        { key: "check_cover" },
        { key: "check_invoices", auto: check_invoices_auto },
        { key: "check_company_name" },
        { key: "check_wht_cert", auto: check_wht_cert_auto },
        { key: "check_duplicate_payment", auto: check_duplicate_payment_auto },
        { key: "check_currency", auto: check_currency_auto },
        { key: "check_buyer_tax", auto: check_buyer_tax_auto },
        ...(isRemainder ? [
          { key: "rem_parent", auto: rem_parent_auto },
          { key: "rem_reconcile", hint: remHint, remainder: true },
        ] : []),
      ]),
    ];
    const shownOf = (it: any) => it.auto ? (cl[it.key]?.s || it.auto) : (cl[it.key]?.s || "");
    const failedItems = items.filter((it: any) => shownOf(it) === "fail").map((it: any) => t(ITEM_ZH[it.key], ITEM_EN[it.key]));
    const passedCount = items.filter((it: any) => shownOf(it) === "pass").length;
  const checkSummary = items.length ? `${passedCount}/${items.length}` : "";

  const AuditInfoCard = () => (
    <div className="card">
      <h3>{t("文件信息", "Document Information")}</h3>
        <Input label={t("文档编号", "Doc Serial")} value={data.doc_serial} onChange={setDocSerial} />
        {isSerialDuplicate && (
          <div className="field-warning" style={{color: 'var(--red)'}}>
            {t("警告: 该文档编号已存在!", "Warning: This document serial already exists!")}
          </div>
        )}
        {doublePayWarnings.length > 0 && (
          <div className="field-warning" style={{color: 'var(--red)'}}>
            <div>{t("阻塞: 发票已在其他文档中被引用（重复支付）", "Blocker: invoice(s) already referenced in other documents (duplicate payment):")}</div>
            {doublePayWarnings.map(w => (
              <div key={w.invoice}>· {w.invoice} → {w.serials.join(", ")}</div>
            ))}
          </div>
        )}
        {!isImport && (
        <>
          <div className="field">
            <label className="field-label">{t("文档币种", "Document Currency")}</label>
            <div className="cur-toggle">
              {(["EGP", "USD"] as const).map(c => (
                <button
                  key={c}
                  type="button"
                  className={`${((data.doc_currency || "EGP").toUpperCase() === c) ? "active" : ""}${c === "USD" ? " usd" : ""}`}
                  onClick={() => updateField("doc_currency", c)}
                >{c}</button>
              ))}
            </div>
            <div className="field-sub">{t("所有计算字段以该币种表示；发票按其自身 ETA 汇率换算后对比。", "Computed fields are in this currency; invoices are converted at their own ETA rate for comparison.")}</div>
          </div>
          {String(data.doc_currency || "EGP").toUpperCase() === "USD" && (
            <div className="field">
              <label className="field-label">{t("付款汇率（EGP/USD）", "Payment Exchange Rate (EGP/USD)")}</label>
              <FastInput
                value={data.payment_exchange_rate || ""}
                onChange={v => updateField("payment_exchange_rate", v)}
                placeholder="e.g. 50.65"
              />
              <div className="field-sub">{t("用于将美元金额换算为银行实际支付的埃镑金额；留空则自动识别 45–60 的汇率。", "Used to convert the USD amount to the EGP actually paid by the bank; leave blank to auto-detect a rate between 45 and 60.")}</div>
            </div>
          )}
          <div className="field">
            <label className="field-label">{t("剩余部分", "Remainder")}</label>
            {isRemainder ? (
              <div className="remainder-badge">
                <span>⤷ {t("此文档为", "This document is the remaining part of")} <strong>{data.remainder_of}</strong></span>
                <button className="btn-danger" onClick={() => updateField("remainder_of", "")}>✕</button>
              </div>
            ) : (
              <button className="hc-btn" onClick={() => { loadSavedDocsIndex(); setRemainderSearch(""); setShowRemainderPicker(true); }}>
                ⤷ {t("标记为剩余部分…", "Link as remainder of…")}
              </button>
            )}
          </div>
          {isRemainder && (
            <div className="field-warning" style={{color: 'var(--green)'}}>
              {t("VAT/预提税/临时工社保/其他扣款已在", "VAT/WHT/Temp-labour/Other deductions are applied on")} <strong>{data.remainder_of}</strong>
              ；{t("本单据上述扣除强制为0%", "this document's deductions are forced to 0%")}
            </div>
          )}
        </>
      )}
        <div className="field"><label className="field-label">{t("日期", "Date")}</label><div className="computed-value">{new Date().toLocaleDateString()}</div></div>
        <Input label={t("买方税号", "Buyer TAX ID")} value={data.buyer_tax_id} onChange={v => updateField("buyer_tax_id", normalizeTaxIdInput(v))} />
        {data.buyer_tax_id && data.buyer_tax_id !== BUYER_TAX_ID && (
          <div className="field-warning">{t(`警告: 买方税号不是 ${BUYER_TAX_ID}!`, `Warning: Buyer TAX ID is not ${BUYER_TAX_ID}!`)}</div>
        )}
        <div className="field"><label className="field-label">{t("卖方税号", "Seller TAX IDs")}</label></div>
        {data.seller_tax_ids.map((tid, i) => (
          <div key={i} className="invoice-row" style={{marginTop: 4}}>
            <FastInput value={tid} onChange={v => updSellerTaxId(i, v)} />
            <button className="btn-danger" onClick={() => delSellerTaxId(i)}>✕</button>
          </div>
        ))}
        <button className="hc-btn" onClick={addSellerTaxId}>+ {t("添加卖方税号", "Add Seller TAX ID")}</button>
    </div>
  );

  const getBankAuditSignals = () => {
    const signals: { sev: "blocker" | "warning" | "info"; title: string; detail?: string }[] = [];
    if (isSerialDuplicate) {
      signals.push({ sev: "blocker", title: t("文档编号已存在", "Document serial already exists"), detail: data.doc_serial });
    }
    if (data.buyer_tax_id && data.buyer_tax_id !== BUYER_TAX_ID) {
      signals.push({ sev: "blocker", title: t("买方税号不正确", "Buyer TAX ID is incorrect"), detail: `${data.buyer_tax_id} ≠ ${BUYER_TAX_ID}` });
    }
    if (doublePayWarnings.length > 0) {
      signals.push({
        sev: "blocker",
        title: t("发票已在其他文档中被引用（重复付款）", "Invoice(s) already referenced in another document (duplicate payment)"),
        detail: doublePayWarnings.map(w => `${w.invoice} → ${w.serials.join(", ")}`).join(" · "),
      });
    }
    const creditInvoices = invs.filter(inv => isCreditNote(poolForInvoice(inv)) || isCancelledByCredit(poolForInvoice(inv)));
    if (creditInvoices.length > 0) {
      signals.push({
        sev: "blocker",
        title: t("包含贷项通知单或已取消发票", "Credit note or cancelled invoice included"),
        detail: creditInvoices.map(inv => inv.invoice_no).join(", "),
      });
    }
    const bankTotals = invoiceDocTotals(invs);
    if (bankTotals.unconverted.length > 0) {
      signals.push({
        sev: "blocker",
        title: t("发票币种无法换算", "Invoice currency cannot be converted"),
        detail: bankTotals.unconverted.join(", "),
      });
    }
    if (whtFreeConflict) {
      signals.push({
        sev: "warning",
        title: t("WHT 免税供应商仍被预扣 WHT", "WHT withheld from a WHT-free seller"),
        detail: whtConflictSellers.join(", "),
      });
    }
    if (!isRemainder && data.wht_manual_amount && computed.c_1B > 0 && computed.c_6B > 0) {
      const effWht = (computed.c_6B / computed.c_1B) * 100;
      if (![1, 3, 5].some(r => Math.abs(effWht - r) <= 0.05)) {
        signals.push({
          sev: "warning",
          title: t("手动 WHT 有效税率不在标准范围内", "Manual WHT effective rate is outside the standard range"),
          detail: `${effWht.toFixed(2)}% · ${t("标准为 1% / 3% / 5%", "standard is 1% / 3% / 5%")}`,
        });
      }
    }
    if (check_invoices_auto === "fail" && bankTotals.unconverted.length === 0) {
      signals.push({
        sev: "blocker",
        title: t("发票金额或税率与结算字段不一致", "Invoice amounts or rates do not match the settlement fields"),
      });
    }
    const manualInvoices = invs.filter(inv => !inv.attached_invoice && !inv.attached_uuid);
    if (manualInvoices.length > 0) {
      signals.push({
        sev: "info",
        title: t("手动发票无 ETA XML", "Manual invoice(s) have no ETA XML"),
        detail: manualInvoices.map(inv => inv.invoice_no).join(", "),
      });
    }
    return signals;
  };

  const BankAuditCenterCard = () => {
    const signals = getBankAuditSignals();
    const blockers = signals.filter(s => s.sev === "blocker").length;
    const warnings = signals.filter(s => s.sev === "warning").length;
    const infos = signals.filter(s => s.sev === "info").length;
    const totalChecks = items.length;
    const naCount = items.filter((it: any) => shownOf(it) === "na").length;
    const passed = passedCount + naCount;
    const pct = totalChecks > 0 ? Math.round((passed / totalChecks) * 100) : 0;
    const allClear = blockers === 0 && warnings === 0 && failedItems.length === 0;
    return (
      <div className="card audit-center">
        <div className="ac-top">
          <div>
            <h3>{t("审计中心", "Audit Center")}</h3>
            <div className="ac-sub">
              {blockers > 0 || warnings > 0
                ? `${blockers} ${t("个阻塞", "blocker(s)")} · ${warnings} ${t("个警告", "warning(s)")}${infos > 0 ? ` · ${infos} ${t("条提示", "info")}` : ""}`
                : t("没有阻塞项或警告", "No blockers or warnings")}
            </div>
          </div>
          <button
          type="button"
          className="ac-ring ac-ring-button"
          title={t("打开核对清单", "Open checklist")}
          aria-label={`${pct}% ${t("通过", "passed")}`}
          onClick={() => document.getElementById("sec-checklist")?.scrollIntoView({ behavior: "smooth", block: "start" })}
        >
          <svg className="ac-ring-svg" viewBox="0 0 72 72" aria-hidden="true">
            <defs>
              <linearGradient id="acRingGradient" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="var(--green)" />
                <stop offset="100%" stopColor="var(--accent)" />
              </linearGradient>
            </defs>
            <circle className="ac-ring-track" cx="36" cy="36" r="30" />
            <circle
              className="ac-ring-bar"
              cx="36"
              cy="36"
              r="30"
              pathLength={100}
              strokeDasharray={`${pct} 100`}
              transform="rotate(-90 36 36)"
            />
          </svg>
          <div className="ac-ring-in">
            <b>{pct}%</b>
            <span>{t("审计", "Audit")}</span>
          </div>
        </button>
        </div>
        <div className="ac-stats">
          <div className={`ac-stat${blockers > 0 ? " bad" : ""}`}><b>{blockers}</b><span>{t("阻塞", "Blockers")}</span></div>
          <div className={`ac-stat${warnings > 0 ? " warn" : ""}`}><b>{warnings}</b><span>{t("警告", "Warnings")}</span></div>
          <div className={`ac-stat${failedItems.length > 0 ? " bad" : ""}`}><b>{failedItems.length}</b><span>{t("清单失败", "Checklist fails")}</span></div>
          <div className="ac-stat"><b>{invs.length}</b><span>{t("发票", "Invoices")}</span></div>
        </div>
        {signals.length > 0 && (
          <div className="audit-signals ac-signals">
            <div className="as-head">{t("需要处理", "Needs attention")}</div>
            {signals.map((s, i) => (
              <div key={i} className={`as-item ${s.sev}`}>
                <span className="as-dot" />
                <div>
                  <b>{s.title}</b>
                  {s.detail && <span>{s.detail}</span>}
                </div>
              </div>
            ))}
          </div>
        )}
        {allClear && (
          <div className="ac-clear">
            ✓ {t("所有自动检查已通过。仍需人工核对清单和结算扣款。", "All automatic checks passed. Manual checklist and settlement reviews still apply.")}
          </div>
        )}
      </div>
    );
  };

  void InvoicesCard;

  const BankSettlementAuditCard = () => {
    const amountOf = (v: any) => parseFloat(String(v ?? "0").replace(/,/g, "")) || 0;
    const tol = 0.005;
    const fmtDoc = (v: number) => docCurrency === "USD" ? fmtUsd(v) : fmt(v);
    const hasCumulative = [
      computed.c_1A,
      computed.c_2B,
      computed.c_4A,
      computed.c_5A,
      computed.c_6A,
      computed.c_7A,
      computed.c_8A,
      computed.c_12A,
    ].some((v) => Math.abs(v) > tol);
    // Current-period net payable without any opening/cumulative balances.
    const currentOnlyNet =
      computed.c_1B +
      computed.c_1C -
      computed.c_1D +
      computed.c_1E -
      computed.c_2C -
      (computed.c_4B - amountOf(data.val_4C)) -
      (computed.c_5B - amountOf(data.val_5C)) -
      computed.c_6B -
      computed.c_8B -
      computed.c_12B;
    const vatRates = ["0%", "5%", "9%", "10%", "14%"];
    const whtRates = ["0%", "1%", "3%", "5%"];
    const retRates = ["0%", "0.5%", "3%", "5%", "10%", "15%"];
    const tempRates = ["0%", "0.45%"];
    const socRates = ["0%", "3.3%", "3.6%", "11.86%"];
    const othRates = ["0%", "0.15%", "0.3%", "0.45%", "0.6%"];

    const rateSelect = (key: any, value: string, rates: string[], disabled = false) => (
      <RateSelect
        value={value}
        options={rates}
        onChange={(v) => updateField(key, v)}
        className="sa-rate-select"
        disabled={disabled}
      />
    );

    const effectiveRate = (amount: number, tax: number) =>
      amount > 0 && tax > 0 ? Math.round((tax / amount) * 10000) / 100 : null;
    const invoiceVatRates = Array.from(new Set(
      (data.invoices ?? [])
        .map((inv: any) => effectiveRate(amountOf(inv.amount), amountOf(inv.vat)))
        .filter((r): r is number => r != null),
    )).sort((a, b) => a - b);
    const invoiceWhtRates = Array.from(new Set(
      (data.invoices ?? [])
        .map((inv: any) => effectiveRate(amountOf(inv.amount), amountOf(inv.wht)))
        .filter((r): r is number => r != null),
    )).sort((a, b) => a - b);
    const rateList = (rates: number[]) => rates.map((r) => `${r}%`).join(", ");

    const vatBase = computed.c_1B - amountOf(data.val_1D);
    const vatRateControl = data.vat_manual
        ? <span className="sa-rate-tag">{t("多税率", "Multi-rate")}</span>
        : rateSelect("vat_rate", data.vat_rate, vatRates);
    const whtRateControl = data.wht_manual_amount
        ? <span className="sa-rate-tag">{t("手动金额", "Manual amount")}</span>
        : data.wht_manual
          ? <span className="sa-rate-tag">{t("多税率", "Multi-rate")}</span>
          : rateSelect("wht_rate", data.wht_rate, whtRates);

    const tintFor = (key: string) => {
      let h = 0;
      for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
      return `hsla(${h % 360}, 30%, 94%, 0.62)`;
    };
    const rows: any[] = [];

    rows.push({
      key: "settlement",
      label: t("供应商结算", "Supplier settlement"),
      basis: computed.c_1A,
      rate: "—",
      opening: computed.c_1A,
      current: computed.c_1B,
      returned: "—",
      ending: computed.c_1F,
      status: computed.c_1F < -tol ? "warn" : "pass",
      note: `${t("含税结算", "Settlement incl. VAT")} ${fmtShort(computed.c_1G)}`,
    });

    rows.push({
      key: "vat",
      label: "VAT",
      basis: vatBase,
      rate: vatRateControl,
      opening: "—",
      current: computed.c_1E,
      returned: "—",
      ending: "—",
      status: computed.c_1E < -tol ? "warn" : "pass",
      note: invoiceVatRates.length > 1
        ? `${t("发票税率", "Invoice rates")}: ${rateList(invoiceVatRates)}`
        : undefined,
    });

    rows.push({
      key: "advance",
      label: t("预付款", "Advance"),
      basis: computed.c_2A,
      rate: "—",
      opening: computed.c_2B,
      current: computed.c_2C,
      returned: "—",
      ending: computed.c_2D,
      status: computed.c_2D > computed.c_2A + tol || computed.c_2E < -tol ? "warn" : "pass",
      note: `${t("余额", "Balance")} ${fmtShort(computed.c_2E)}`,
    });

    rows.push({
      key: "retention",
      label: t("保留金", "Retention"),
      basis: computed.c_1B,
      rate: rateSelect("ret_rate", data.ret_rate, retRates),
      opening: computed.c_4A,
      current: computed.c_4B,
      returned: amountOf(data.val_4C),
      ending: computed.c_4D,
      status: computed.c_4D < -tol ? "warn" : "pass",
      note: computed.c_4D < -tol ? t("期末为负，请检查返还金额", "Ending is negative; check the return amount") : undefined,
    });

    rows.push({
      key: "temp",
      label: t("临时工社保", "Temp. labour"),
      basis: computed.c_1B,
      rate: rateSelect("temp_rate", data.temp_rate, tempRates),
      opening: computed.c_5A,
      current: computed.c_5B,
      returned: amountOf(data.val_5C),
      ending: computed.c_5D,
      status: computed.c_5D < -tol ? "warn" : "pass",
      note: undefined,
    });

    rows.push({
      key: "social",
      label: t("社保", "Social insurance"),
      basis: computed.c_1B,
      rate: rateSelect("soc_rate", data.soc_rate, socRates),
      opening: computed.c_12A,
      current: computed.c_12B,
      returned: "—",
      ending: computed.c_12C,
      status: data.soc_manual || computed.c_12C < -tol ? "warn" : "pass",
      note: data.soc_manual ? t("手动行需要原因/审批", "Manual rows need a reason/approval") : undefined,
    });

    rows.push({
      key: "other",
      label: t("其他扣款", "Other deductions"),
      basis: computed.c_1B,
      rate: rateSelect("oth_rate", data.oth_rate, othRates),
      opening: computed.c_8A,
      current: computed.c_8B,
      returned: "—",
      ending: computed.c_8C,
      status: data.oth_manual || computed.c_8C < -tol ? "warn" : "pass",
      note: data.oth_manual
          ? t("手动行需要原因/审批", "Manual rows need a reason/approval")
          : undefined,
    });

    let whtStatus: "pass" | "warn" | "na" = "pass";
    let whtNote = "";
    if (whtFreeConflict) {
      whtStatus = "warn";
      whtNote = `${t("免税供应商", "WHT-free seller")}: ${whtConflictSellers.join(", ") || "—"}`;
    } else if (data.wht_manual_amount && computed.c_1B > 0 && computed.c_6B > 0) {
      const effWht = (computed.c_6B / computed.c_1B) * 100;
      if (![1, 3, 5].some(r => Math.abs(effWht - r) <= 0.05)) {
        whtStatus = "warn";
        whtNote = `${effWht.toFixed(2)}% ${t("不在 1% / 3% / 5% 范围内", "outside 1% / 3% / 5%")}`;
      }
    }
    if (computed.c_6C < -tol) {
      whtStatus = "warn";
      whtNote = t("期末为负，请检查期初或本期 WHT", "Ending is negative; check opening/current WHT");
    }
    if (invoiceWhtRates.length > 1) {
      whtNote = [whtNote, `${t("发票税率", "Invoice rates")}: ${rateList(invoiceWhtRates)}`].filter(Boolean).join(" · ");
    }
    rows.push({
      key: "wht",
      label: t("预提税", "WHT"),
      basis: computed.c_1B,
      rate: whtRateControl,
      opening: computed.c_6A,
      current: computed.c_6B,
      returned: "—",
      ending: computed.c_6C,
      status: whtStatus,
      note: whtNote || undefined,
    });

    rows.push({
      key: "net",
      label: t("净应付", "Net payable"),
      basis: computed.c_1B,
      rate: "—",
      opening: "—",
      current: computed.c_9A,
      returned: "—",
      ending: computed.c_9A,
      // The total net payable keeps its remaining balance even when there is no
      // current-period activity (e.g. only opening/initial balances). The
      // current-only row below stays hidden in that case.
      remaining:
        Math.abs(computed.c_9A) > tol || Math.abs(computed.c_10A) > tol
          ? computed.c_9A - computed.c_10A
          : undefined,
      status: computed.c_9A < -tol ? "warn" : "pass",
    });

    if (hasCumulative) {
      rows.push({
        key: "net-current",
        label: t("净应付（本期）", "Net payable (current only)"),
        basis: computed.c_1B,
        rate: "—",
        opening: "—",
        current: currentOnlyNet,
        returned: "—",
        ending: currentOnlyNet,
        remaining:
          computed.c_10A > tol && Math.abs(currentOnlyNet) > tol
            ? currentOnlyNet - computed.c_10A
            : undefined,
        status: currentOnlyNet < -tol ? "warn" : "pass",
        note: t("不含期初/累计余额", "Excludes opening/cumulative balances"),
      });
    }

    rows.push({
      key: "paid",
      label: t("已付款", "Amount paid"),
      basis: computed.c_1B,
      rate: "—",
      opening: computed.c_7A,
      current: computed.c_10A,
      returned: "—",
      ending: computed.c_11A,
      status: computed.c_11A < -tol ? "warn" : "pass",
      note: `${t("已付合计", "Paid totals")} ${fmtShort(computed.c_11B)}`,
    });

    const passCount = rows.filter(r => r.status === "pass").length;
    const reviewCount = rows.filter(r => r.status === "warn").length;
    return (
      <div className="card settlement-audit">
        <h3 style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span>{t("结算扣款审计", "Settlement Audit")}</span>
          <span className="sa-count">
            {passCount} {t("通过", "passed")}
            {reviewCount > 0 && <> · <b>{reviewCount} {t("复核", "review")}</b></>}
          </span>
        </h3>
        <div className="sa-intro">
          {t("累计在前、本期在后。费率可直接在表格中选择；多税率在下方配置。", "Cumulative comes before current. Pick single rates in the table; configure multi-rates below.")}
        </div>
        <div className="sa-kpis">
          <div><span>{t("本期结算", "Current settlement")}</span><b>{fmtDoc(computed.c_1B)}</b><small>{t("含税结算", "Settlement incl. VAT")}: {fmtDoc(computed.c_1G)}</small></div>
          <div><span>VAT</span><b>{fmtDoc(computed.c_1E)}</b></div>
          <div><span>WHT</span><b>{fmtDoc(computed.c_6B)}</b><small>{t("结算含税 − WHT", "Settlement incl. VAT − WHT")}: {fmtDoc(computed.c_6D)}</small></div>
          <div><span>{t("本期应付", "Current payable")}</span><b>{fmtDoc(computed.c_9A)}</b></div>
        </div>
        <div className="sa-table">
          <div className="sa-row sa-group-head">
            <div className="sa-group-blank" style={{ gridColumn: "1 / 4" }} />
            <div className="sa-group sa-group-start">{t("累计", "Cumulative")}</div>
            <div className="sa-group sa-group-start" style={{ gridColumn: "5 / 7" }}>{t("本期", "Current period")}</div>
            <div className="sa-group sa-group-start">{t("期末", "Balance")}</div>
            <div className="sa-group sa-group-start">{t("剩余", "Remaining")}</div>
            <div />
          </div>
          <div className="sa-row sa-head">
            <div>{t("项目", "Component")}</div>
            <div>{t("基数", "Basis")}</div>
            <div>{t("费率", "Rate")}</div>
            <div>{t("期初", "Opening")}</div>
            <div>{t("本期", "Current")}</div>
            <div>{t("返还/调整", "Return / adj.")}</div>
            <div>{t("期末", "Ending")}</div>
          <div>{t("剩余", "Remaining")}</div>
          <div>{t("状态", "Status")}</div>
          </div>
          {rows.map(r => (
            <div key={r.key} className={`sa-row sa-${r.status}`}>
              <div className="sa-name"><b>{r.label}</b>{r.note && <span>{r.note}</span>}</div>
              <div className="sa-num">{fmtShort(r.basis)}</div>
              <div className="sa-rate-cell">{r.rate}</div>
              <div className="sa-num">{fmtShort(r.opening)}</div>
              <div className="sa-num sa-current-cell" style={{ background: tintFor(String(r.key)) }}>{fmtShort(r.current)}</div>
              <div className="sa-num">{typeof r.returned === "number" ? fmtShort(r.returned) : r.returned}</div>
              <div className="sa-num">{fmtShort(r.ending)}</div>
              <div className="sa-num sa-remaining-cell">{typeof r.remaining === "number" ? fmtShort(r.remaining) : "—"}</div>
              <div className="sa-status"><span className={`sa-dot sa-dot-${r.status}`} title={r.status === "pass" ? t("通过", "Pass") : r.status === "warn" ? t("复核", "Review") : t("不适用", "N/A")} /></div>
            </div>
          ))}
        </div>
        <div className="sa-rate-options">
          <div className="sa-rate-panel">
            <div className="sa-rate-panel-head">
              <b>{t("VAT 税率", "VAT rates")}</b>
              <label className="sa-check">
                <input type="checkbox" checked={!!data.vat_manual} onChange={() => toggleManual("vat_manual")} />
                {t("多税率", "Multi-rate")}
              </label>
            </div>
            {data.vat_manual && !isRemainder && (
              <div className="sa-rate-editor">{renderRateRows(data.vat_rows, "vat_rows", vatRates)}</div>
            )}
            {!data.vat_manual && (
              <div className="sa-rate-hint">{t("单税率在表格中直接选择。", "Pick the single rate directly in the table.")}</div>
            )}
          </div>
          <div className="sa-rate-panel">
            <div className="sa-rate-panel-head">
              <b>{t("WHT 税率", "WHT rates")}</b>
              <label className="sa-check">
                <input type="checkbox" checked={!!data.wht_manual} onChange={() => toggleManual("wht_manual")} />
                {t("多税率", "Multi-rate")}
              </label>
              <label className="sa-check">
                <input type="checkbox" checked={!!data.wht_manual_amount} onChange={() => toggleManual("wht_manual_amount")} />
                {t("手动金额", "Manual amount")}
              </label>
            </div>
            {data.wht_manual_amount && (
              <Input label={t("WHT 金额", "WHT amount")} value={data.val_6B} onChange={(v) => updateField("val_6B", v)} numeric />
            )}
            {data.wht_manual && (
              <div className="sa-rate-editor">{renderRateRows(data.wht_rows, "wht_rows", whtRates)}</div>
            )}
            {!data.wht_manual && !data.wht_manual_amount && (
              <div className="sa-rate-hint">{t("单税率在表格中直接选择。", "Pick the single rate directly in the table.")}</div>
            )}
          </div>
        </div>
        <div className="sa-values" id="sa-values">
          <div className="sa-values-title">{t("调整金额与期初余额", "Adjust amounts & opening balances")}</div>
          <div className="sa-values-grid">
            <section>
              <h4>{t("供应商结算", "Supplier settlement")}</h4>
              <Input label={t("期初累计", "Opening accum.")} value={data.val_1A} onChange={(v) => updateField("val_1A", v)} numeric />
              <Input label={t("本期结算", "Current settlement")} value={data.val_1B} onChange={(v) => updateField("val_1B", v)} numeric />
              <Input label={t("其他增加", "Other additions")} value={data.val_1C} onChange={(v) => updateField("val_1C", v)} numeric />
              <Input label={t("本期扣减", "Current deductions")} value={data.val_1D} onChange={(v) => updateField("val_1D", v)} numeric />
            </section>
            <section>
              <h4>{t("预付款与保留金", "Advance & retention")}</h4>
              <Input label={t("预付款总额", "Total advance")} value={data.val_2A} onChange={(v) => updateField("val_2A", v)} numeric />
              <Input label={t("预付款期初", "Advance opening")} value={data.val_2B} onChange={(v) => updateField("val_2B", v)} numeric />
              <Input label={t("预付款本期", "Advance current")} value={data.val_2C} onChange={(v) => updateField("val_2C", v)} numeric />
              <Input label={t("保留金期初", "Retention opening")} value={data.val_4A} onChange={(v) => updateField("val_4A", v)} numeric />
              <Input label={t("保留金返还", "Retention return")} value={data.val_4C} onChange={(v) => updateField("val_4C", v)} numeric />
            </section>
            <section>
              <h4>{t("其他扣款", "Other deductions")}</h4>
              <Input label={t("临时工期初", "Temp. labour opening")} value={data.val_5A} onChange={(v) => updateField("val_5A", v)} numeric />
              <Input label={t("临时工返还", "Temp. labour return")} value={data.val_5C} onChange={(v) => updateField("val_5C", v)} numeric />
              <Input label={t("其他扣款期初", "Other opening")} value={data.val_8A} onChange={(v) => updateField("val_8A", v)} numeric />
              <Input label={t("社保期初", "Social opening")} value={data.val_12A} onChange={(v) => updateField("val_12A", v)} numeric />
              <Input label={t("WHT 期初", "WHT opening")} value={data.val_6A} onChange={(v) => updateField("val_6A", v)} numeric />
            </section>
            <section>
              <h4>{t("已付款", "Amount paid")}</h4>
              <Input label={t("期初累计实付", "Initial accum. paid")} value={data.val_7A} onChange={(v) => updateField("val_7A", v)} numeric />
              <Input label={t("本期实付", "Current paid")} value={data.val_10A} onChange={(v) => updateField("val_10A", v)} numeric />
            </section>
          </div>
        </div>
        <div className="sa-foot">
          <span>ⓘ {t("WHT 先对比发票 WHT；若发票无 WHT，再核对费率、手动金额、证书和期初余额。", "WHT first compares to invoice WHT; if invoices have no WHT, check rate, manual amount, certificate and opening balance.")}</span>
          
        </div>
      </div>
    );
  };

  const BankInvoiceQueueCard = () => {
    const amountOf = (v: any) => parseFloat(String(v ?? "0").replace(/,/g, "")) || 0;
    const { unconverted } = invoiceDocTotals(data.invoices ?? []);
    const rows = (data.invoices ?? []).map((inv, index) => {
      const attached = !!(inv.attached_invoice || inv.attached_uuid);
      const isManual = !attached;
      const er = (etaResult || []).find((r: any) => {
        const sameNo = r.invoice?.invoice_id === inv.invoice_no;
        const rSeller = String(r.invoice?.seller_tax_id || "").trim();
        const iSeller = String(inv.seller_tax_id || "").trim();
        return sameNo && (!rSeller || !iSeller || rSeller === iSeller);
      });
      const issues = er?.issues || [];
      const errors = issues.filter((x: any) => x.severity === "error").length;
      const warnings = issues.filter((x: any) => x.severity === "warning").length;
      const duplicate = duplicateWarningForInvoice(inv);
      const unconvertedRow = unconverted.includes(String(inv.attached_invoice || inv.invoice_no || "—"));
      const credit = isCreditNote(poolForInvoice(inv));
      const cancelled = isCancelledByCredit(poolForInvoice(inv));
      const notChecked = attached && !er;
      const hardIssue = errors > 0 || !!duplicate || unconvertedRow || credit || cancelled || notChecked;
      const hasWarning = warnings > 0;
      const passed = !isManual && !hardIssue && !hasWarning;
      const status: "manual" | "blocked" | "warning" | "passed" =
        isManual ? "manual" : hardIssue ? "blocked" : hasWarning ? "warning" : "passed";
      const issueCount = errors + warnings + (duplicate ? 1 : 0) + (unconvertedRow ? 1 : 0)
        + (credit ? 1 : 0) + (cancelled ? 1 : 0) + (notChecked ? 1 : 0);
      const invCur = invoiceCurrency(inv);
      const xmlCur = String(er?.invoice?.currency || "").trim().toUpperCase();
      const canUseXml = !!er && (!xmlCur || xmlCur === invCur);
      return {
        inv, index, er, issues, errors, warnings, duplicate, unconvertedRow, credit, cancelled, isManual,
        notChecked, hardIssue, hasWarning, passed, status, issueCount, invCur, canUseXml,
        key: `${index}:${inv.invoice_no}`,
      };
    });

    const counts = {
      all: rows.length,
      issues: rows.filter(r => r.hardIssue || r.hasWarning).length,
      passed: rows.filter(r => r.passed).length,
      manual: rows.filter(r => r.isManual).length,
    };
    const ordered = [...rows].sort((a, b) =>
      Number(b.hardIssue || b.hasWarning) - Number(a.hardIssue || a.hasWarning) || a.index - b.index
    );
    const visible = ordered.filter(r =>
      invoiceQueueFilter === "all" ? true :
      invoiceQueueFilter === "issues" ? (r.hardIssue || r.hasWarning) :
      invoiceQueueFilter === "passed" ? r.passed :
      r.isManual
    );

    // Prefer the description stored on the invoice; fall back to the ETA line
    // descriptions so attached invoices still show what they are for.
    const descOf = (r: any) => {
      const stored = String(r?.inv?.description || "").trim();
      if (stored) return stored;
      const lines = r?.er?.invoice?.lines || [];
      return Array.from(new Set(
        lines.map((l: any) => String(l?.description || "").trim()).filter(Boolean),
      )).join("; ");
    };

    const invoiceTotals = invoiceDocTotals(data.invoices ?? []);
    const invoiceHasWht = invoiceTotals.wht > 0.005;
    const totalInvoice = invoiceTotals.net + invoiceTotals.vat - invoiceTotals.wht;
    // The invoice total belongs to settlement + VAT, less WHT only when the
    // invoices themselves carry WHT. Other deductions (advance, retention, etc.)
    // must not be included in this comparison.
    const totalInvoiceTarget =
      computed.c_1B + computed.c_1E - (invoiceHasWht ? computed.c_6B : 0);
    const totalComparisons = [
      { key: "net", label: t("净额合计", "Total net"), inv: invoiceTotals.net, doc: computed.c_1B, optional: false },
      { key: "vat", label: t("VAT 合计", "Total VAT"), inv: invoiceTotals.vat, doc: computed.c_1E, optional: false },
      { key: "wht", label: t("WHT 合计", "Total WHT"), inv: invoiceTotals.wht, doc: computed.c_6B, optional: true },
      {
        key: "total",
        label: invoiceHasWht
          ? t("发票合计 (净额+VAT−WHT)", "Total invoices (Net + VAT − WHT)")
          : t("发票合计 (净额+VAT)", "Total invoices (Net + VAT)"),
        inv: totalInvoice,
        doc: totalInvoiceTarget,
        optional: false,
      },
    ].map(c => ({
      ...c,
      ok: Math.abs(c.inv - c.doc) <= 0.5,
      warn: c.optional && (c.inv <= 0.005) !== (c.doc <= 0.005),
    }));

    const statusText = (r: any) =>
      r.status === "manual" ? t("手动", "Manual") :
      r.status === "blocked" ? `${t("问题", "Issues")}${r.issueCount ? ` · ${r.issueCount}` : ""}` :
      r.status === "warning" ? `${r.warnings} ${t("警告", "warning")}` :
      t("通过", "Passed");

    const diffRow = (label: string, xml: number, form: number) => {
      const bad = Math.abs(xml - form) > 0.5;
      return (
        <div className={`iq-diff-row ${bad ? "bad" : "ok"}`}>
          <span>{label}</span>
          <span>{fmtShort(xml)}</span>
          <span>{fmtShort(form)}</span>
          <span>{bad ? "✗" : "✓"}</span>
        </div>
      );
    };

    return (
      <div className="card invoice-queue">
        <div className="iq-intro">
          <span>
            {t(
              "按问题优先排列。展开一行可对比 XML 与表单值，并直接采用 XML 金额。",
              "Issues first. Expand a row to compare XML with the form and apply an XML value.",
            )}
          </span>
          <span className="iq-count">
            {counts.passed}/{rows.length} {t("通过", "passed")}
            {counts.issues > 0 && (
              <>
                {" "}
                · <b>{counts.issues} {t("待处理", "to review")}</b>
              </>
            )}
          </span>
        </div>

        <div className="iq-tabs">
          {([
            ["all", t("全部", "All"), counts.all],
            ["issues", t("问题", "Issues"), counts.issues],
            ["passed", t("通过", "Passed"), counts.passed],
            ["manual", t("手动", "Manual"), counts.manual],
          ] as [typeof invoiceQueueFilter, string, number][]).map(([key, label, count]) => (
            <button
              key={key}
              className={invoiceQueueFilter === key ? "on" : ""}
              onClick={() => setInvoiceQueueFilter(key)}
            >
              {label} <span>{count}</span>
            </button>
          ))}
        </div>

        <div className="iq-table">
          <div className="iq-row iq-head">
            <div>{t("发票", "Invoice")}</div>
            <div>{t("描述", "Description")}</div>
            <div>{t("销售方", "Seller")}</div>
            <div className="iq-num">{t("净额", "Net")}</div>
            <div className="iq-num">VAT</div>
            <div className="iq-num">WHT</div>
            <div>{t("状态", "Status")}</div>
            <div />
          </div>
          {visible.length === 0 ? (
            <div className="iq-empty">
              {invoiceQueueFilter === "issues"
                ? t("没有待处理发票。", "No invoices need review.")
                : invoiceQueueFilter === "passed"
                  ? t("还没有通过审核的发票。", "No invoices have passed yet.")
                  : invoiceQueueFilter === "manual"
                    ? t("没有手动录入的发票。", "No manual invoices.")
                    : t("没有发票。", "No invoices.")}
            </div>
          ) : visible.map(r => {
            const open = expandedQueueKey === r.key;
            const xmlNet = r.er?.invoice?.net_amount ?? 0;
            const xmlVat = r.er?.invoice?.total_vat ?? 0;
            const xmlWht = r.er?.invoice?.total_wht ?? 0;
            const formNet = amountOf(r.inv.amount);
            const formVat = amountOf(r.inv.vat);
            const formWht = amountOf(r.inv.wht);
            const xmlSeller = String(r.er?.invoice?.seller_name || "").trim();
            const xmlTax = String(r.er?.invoice?.seller_tax_id || "").trim();
            const formSeller = String(r.inv.company_name || "").trim();
            const formTax = String(r.inv.seller_tax_id || "").trim();
            const sellerMismatch = !!xmlSeller && !!formSeller && xmlSeller.toLowerCase() !== formSeller.toLowerCase();
            const taxMismatch = !!xmlTax && !!formTax && xmlTax !== formTax;
            return (
              <div key={r.key} className={`iq-item iq-${r.status}`}>
                <div className="iq-row" onClick={() => setExpandedQueueKey(open ? null : r.key)}>
                  <div className="iq-inv">
                    <b>{r.inv.invoice_no || "—"}</b>
                    <span>{r.invCur}{r.isManual ? ` · ${t("手动", "manual")}` : ""}</span>
                  </div>
                  <div className="iq-desc">
                    <span>{descOf(r) || "—"}</span>
                  </div>
                  <div className="iq-seller">
                    <b>{r.inv.company_name || "—"}</b>
                    <span>{r.inv.seller_tax_id || "—"}</span>
                  </div>
                  <div className="iq-num">{fmtShort(formNet)}</div>
                  <div className="iq-num">{fmtShort(formVat)}</div>
                  <div className="iq-num">{fmtShort(formWht)}</div>
                  <div className={`iq-status ${r.status}`}>{statusText(r)}</div>
                  <div className="iq-chev">{open ? "▾" : "▸"}</div>
                </div>

                {open && (
                  <div className="iq-detail">
                    <div className="iq-edit">
                      <label>
                        <span>{t("描述", "Description")}</span>
                        <FastInput value={r.inv.description || ""} onChange={v => updInv(r.index, "description", v)} />
                      </label>
                      <label>
                        <span>{t("公司", "Company")}</span>
                        <FastInput value={r.inv.company_name || ""} onChange={v => updInv(r.index, "company_name", v)} />
                      </label>
                      <label>
                        <span>{t("发票号", "Invoice No")}</span>
                        <FastInput value={r.inv.invoice_no || ""} onChange={v => updInv(r.index, "invoice_no", v)} />
                      </label>
                      <label>
                        <span>{t("销售方税号", "Seller TAX ID")}</span>
                        <FastInput value={r.inv.seller_tax_id || ""} onChange={v => updInv(r.index, "seller_tax_id", v)} />
                      </label>
                      <label>
                        <span>{t("净额", "Net")}</span>
                        <NumericInput value={r.inv.amount || ""} onChange={v => updInv(r.index, "amount", v)} />
                      </label>
                      <label>
                        <span>VAT</span>
                        <NumericInput value={r.inv.vat || ""} onChange={v => updInv(r.index, "vat", v)} />
                      </label>
                      <label>
                        <span>WHT</span>
                        <NumericInput value={r.inv.wht || ""} onChange={v => updInv(r.index, "wht", v)} />
                      </label>
                    </div>
                    {r.duplicate && (
                      <div className="iq-note bad">
                        <b>{t("重复付款", "Duplicate payment")}:</b>{" "}
                        {t("该发票已被其他文档引用", "This invoice is already referenced in another document")}
                        {" — "}{r.duplicate.serials.join(", ")}
                      </div>
                    )}
                    {r.unconvertedRow && (
                      <div className="iq-note bad">
                        <b>{t("无法换算", "Cannot convert")}:</b>{" "}
                        {t("该发票没有可用的 ETA 汇率，未计入文档合计。", "This invoice has no usable ETA rate and is excluded from the document totals.")}
                      </div>
                    )}
                    {(r.credit || r.cancelled) && (
                      <div className="iq-note bad">
                        <b>{r.credit ? t("贷项通知单", "Credit note") : t("已被取消", "Cancelled")}:</b>{" "}
                        {t("付款前必须移除该发票。", "Remove this invoice before payment.")}
                      </div>
                    )}
                    {r.isManual && (
                      <div className="iq-note">
                        {t("手动发票没有 ETA XML，无法执行 XML 校验；请人工核对。", "Manual invoice has no ETA XML, so XML validation cannot run; review it manually.")}
                      </div>
                    )}
                    {r.notChecked && (
                      <div className="iq-note">
                        {t("已附加发票，但尚未运行 ETA 校验。", "Attached invoice, but ETA validation has not been run.")}
                      </div>
                    )}

                    {r.er && (
                      <>
                        {sellerMismatch || taxMismatch ? (
                          <div className="iq-note warn">
                            <b>{t("销售方不一致", "Seller mismatch")}:</b>{" "}
                            XML {xmlSeller || "—"} / {xmlTax || "—"}
                            {" · "}
                            {t("表单", "Form")} {formSeller || "—"} / {formTax || "—"}
                          </div>
                        ) : null}
                        <div className="iq-diff">
                          <div className="iq-diff-row iq-diff-head">
                            <span>{t("字段", "Field")}</span>
                            <span>XML</span>
                            <span>{t("表单", "Form")}</span>
                            <span />
                          </div>
                          {diffRow(t("净额", "Net"), xmlNet, formNet)}
                          {diffRow("VAT", xmlVat, formVat)}
                          {diffRow("WHT", xmlWht, formWht)}
                        </div>
                        {r.issues.length > 0 && (
                          <div className="iq-issues">
                            {r.issues.map((issue: any, idx: number) => (
                              <div key={idx} className={`iq-issue ${issue.severity}`}>
                                <span>{issue.severity === "error" ? "✗" : "⚠"}</span>
                                <div>
                                  <b>{issue.field}</b>
                                  <div>{issue.message}</div>
                                  <small>XML: {issue.xml_value} · {t("表单", "Form")}: {issue.form_value}</small>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                        {r.canUseXml && (
                          <div className="iq-actions">
                            {Math.abs(formNet - xmlNet) > 0.5 && (
                              <button className="hc-btn" onClick={() => updInv(r.index, "amount", xmlNet.toFixed(2))}>
                                {t("采用 XML 净额", "Use XML net")}
                              </button>
                            )}
                            {Math.abs(formVat - xmlVat) > 0.5 && (
                              <button className="hc-btn" onClick={() => updInv(r.index, "vat", xmlVat.toFixed(2))}>
                                {t("采用 XML VAT", "Use XML VAT")}
                              </button>
                            )}
                            {Math.abs(formWht - xmlWht) > 0.5 && (
                              <button className="hc-btn" onClick={() => updInv(r.index, "wht", xmlWht.toFixed(2))}>
                                {t("采用 XML WHT", "Use XML WHT")}
                              </button>
                            )}
                          </div>
                        )}
                        {!r.canUseXml && (
                          <div className="iq-note">
                            {t("XML 币种与表单币种不同，未提供一键采用。", "XML currency differs from the form currency; one-click apply is disabled.")}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="iq-totals">
          <div className="iq-total-head">
            <span>{t("发票合计对比", "Invoice totals vs document")}</span>
            <span>{t("发票", "Invoices")} → {t("文档", "Document")}</span>
          </div>
          {totalComparisons.map(c => (
            <div key={c.key} className={`iq-total ${c.warn ? "warn" : c.ok ? "pass" : "bad"}`}>
              <span>{c.label}</span>
              <b>{fmt(c.inv)}</b>
              <span className="iq-total-doc">→ {fmt(c.doc)}</span>
              <span className="iq-total-flag">{c.warn ? "⚠" : c.ok ? "✓" : "✗"}</span>
            </div>
          ))}
          {invoiceTotals.unconverted.length > 0 && (
            <div className="iq-total-note">
              {t("有发票缺少汇率，未计入合计。", "Some invoices have no exchange rate and are excluded from the totals.")}
            </div>
          )}
        </div>

        <div className="iq-foot">
          <span>ⓘ {t("ETA 校验只覆盖已附加 XML 的发票。", "ETA validation only covers invoices with attached XML.")}</span>
          <div className="iq-foot-actions">
            <button className="hc-btn pri" onClick={openPoolForSelect}>
              + {t("从发票池添加", "Add from Pool")}
            </button>
            <button className="hc-btn" onClick={addInvoice}>
              + {t("手动发票", "Manual Invoice")}
            </button>
            <button
              className="hc-btn"
              onClick={openValidationResults}
              disabled={!rows.some(r => !r.isManual)}
            >
              {t("重新审核全部", "Re-run audit on all")}
            </button>
          </div>
        </div>
      </div>
    );
  };

  const AuditChecklistCard = () => (
    <div className="card">
      <h3 style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span>{t("核对清单", "Verification Checklist")}</span>
          {checkSummary && (
            <span className={`checklist-summary ${passedCount === items.length ? "ok" : failedItems.length ? "bad" : ""}`}>
              {checkSummary} {t("通过", "passed")}
            </span>
          )}
        </h3>
        {whtFreeConflict && (
          <div className="field-warning" style={{ color: 'var(--orange)', marginBottom: 8 }}>
            {t("警告: 以下 WHT 免税供应商仍被预扣了 WHT，请核对: ", "Warning: WHT is still withheld from these WHT-free seller(s) — please review: ")}
            <b>{whtConflictSellers.join(", ") || "—"}</b>
            {unattributedWht && ` (${t("文档级 WHT，无法按发票归属", "document-level WHT; cannot attribute to an invoice")})`}
          </div>
        )}
        {items.map((it: any) => {
          const shown = shownOf(it);
          const isAuto = !!it.auto && !cl[it.key]?.s;
          const note = cl[it.key]?.n || "";
          return (
            <div key={it.key} className={`check-item ${shown ? `ci-${shown}` : ""}`}>
              <div className="check-item-top">
                <div className="check-item-label">
                  <span>{t(ITEM_ZH[it.key], ITEM_EN[it.key])}</span>
                  <span className="check-item-flags">
                    {isAuto && <span className="check-item-chip auto">{t("自动", "auto")}</span>}
                    {it.remainder && <span className="check-item-chip rem">{t("剩余", "rem.")}</span>}
                  </span>
                </div>
                <div className="check-item-c">
                  <button className={`ci-btn pass ${shown === "pass" ? "on" : ""}`} onClick={() => setCheck(it.key, shown === "pass" ? "na" : "pass")} title={t("通过", "Pass")}>✓</button>
                  <button className={`ci-btn fail ${shown === "fail" ? "on" : ""}`} onClick={() => setCheck(it.key, shown === "fail" ? "na" : "fail")} title={t("失败", "Fail")}>✕</button>
                  <button className={`ci-btn na ${shown === "na" ? "on" : ""}`} onClick={() => setCheck(it.key, shown === "na" ? "" : "na")} title={t("不适用", "N/A")}>—</button>
                </div>
              </div>
              {it.hint && <div className="check-item-hint">{it.hint}</div>}
              {(shown === "fail" || note) && (
                <FastInput className="check-item-note" rows={1} value={note} onChange={v => setCheckNote(it.key, v)} />
              )}
            </div>
          );
        })}
    </div>
  );

  const setDecision = (decision: string) => {
    if (decision === "approve") {
      const signals = getBankAuditSignals();
      const failures = items.filter((it: any) => shownOf(it) === "fail");
      const warnings = signals.filter(s => s.sev === "warning");
      const warningSig = warnings.map(s => s.title).join(" | ");
      if (signals.some(s => s.sev === "blocker") || failures.length > 0) return;
      if (warnings.length > 0 && ackedWarningSig !== warningSig) return;
    }
    updateField("final_decision", decision);
    updateField("audited_at", new Date().toISOString());
  };

  const AuditNotesDecisionCard = () => {
    const signals = getBankAuditSignals();
    const signalBlockers = signals.filter(s => s.sev === "blocker");
    const checklistFailures = items.filter((it: any) => shownOf(it) === "fail");
    const warnings = signals.filter(s => s.sev === "warning");
    const warningSig = warnings.map(s => s.title).join(" | ");
    const warningsAcked = warningSig !== "" && ackedWarningSig === warningSig;
    const approveLocked = signalBlockers.length > 0 || checklistFailures.length > 0;
    const approveBlocked = approveLocked || (warnings.length > 0 && !warningsAcked);
    return (
    <>
      <div className="card">
        <h3>{t("审计备注", "Audit Notes")}</h3>
        <FastInput className="audit-notes" value={data.audit_notes} onChange={v => updateField("audit_notes", v)} rows={5} />
      </div>
      <div className="card">
        <h3>{t("最终决定", "Final Decision")}</h3>
        {approveLocked && (
          <div className="decision-gate bad">
            <b>{t("批准已锁定", "Approve is locked")}</b>
            <span>
              {[
                signalBlockers.length > 0 ? `${signalBlockers.length} ${t("个阻塞项", "blocker(s)")}` : "",
                checklistFailures.length > 0 ? `${checklistFailures.length} ${t("个清单失败项", "failed checklist item(s)")}` : "",
              ].filter(Boolean).join(" · ")}
              {" — "}{t("请先解决上方问题。", "Resolve the issues above first.")}
            </span>
          </div>
        )}
        {warnings.length > 0 && (
          <label className="decision-ack">
            <input type="checkbox" checked={warningsAcked} onChange={e => setAckedWarningSig(e.target.checked ? warningSig : "")} />
            <span>{t("我已核对所有警告", "I have reviewed all warnings")} ({warnings.length})</span>
          </label>
        )}
        <div className="decision-options">
          <label className={`decision-option ${data.final_decision === "approve" ? "decision-selected approve" : ""}${approveBlocked ? " decision-disabled" : ""}`}>
            <input type="radio" name="final_decision" checked={data.final_decision === "approve"} disabled={approveBlocked} onChange={() => setDecision("approve")} />
            <span className="decision-label">{t("批准", "Approve")}</span>
          </label>
          <label className={`decision-option ${data.final_decision === "conditional" ? "decision-selected conditional" : ""}`}>
            <input type="radio" name="final_decision" checked={data.final_decision === "conditional"} onChange={() => setDecision("conditional")} />
            <span className="decision-label">{t("有条件批准", "Conditional Approve")}</span>
          </label>
          <label className={`decision-option ${data.final_decision === "reject" ? "decision-selected reject" : ""}`}>
            <input type="radio" name="final_decision" checked={data.final_decision === "reject"} onChange={() => {
              setDecision("reject");
              if (failedItems.length && !(data.reject_reason || "").trim()) {
                updateField("reject_reason", failedItems.map(l => `• ${l}`).join("\n"));
              }
            }} />
            <span className="decision-label">{t("拒绝", "Reject")}</span>
          </label>
        </div>
        {data.final_decision && data.audited_at && (
          <div className="field-sub" style={{ marginTop: 8 }}>
            {t("审计时间", "Audited at")}: {new Date(data.audited_at).toLocaleString()}
          </div>
        )}
        {data.final_decision === "conditional" && (
          <div className="field" style={{marginTop: 12}}>
            <label className="field-label">{t("有条件批准原因", "Reason for Conditional Approve")}</label>
            <FastInput className="audit-notes" value={data.conditional_reason} onChange={v => updateField("conditional_reason", v)} rows={3} />
          </div>
        )}
        {data.final_decision === "reject" && (
          <div className="field" style={{marginTop: 12}}>
            <label className="field-label" style={{display:'flex',alignItems:'center',justifyContent:'space-between'}}>
              <span>{t("拒绝原因", "Reason for Reject")}</span>
              {failedItems.length > 0 && (
                <button className="btn-load" style={{padding:'2px 8px',fontSize:11}} onClick={() => updateField("reject_reason", failedItems.map(l => `• ${l}`).join("\n"))}>
                  {t("从失败项生成", "Generate from failures")}
                </button>
              )}
            </label>
            <FastInput className="audit-notes" value={data.reject_reason} onChange={v => updateField("reject_reason", v)} rows={3} />
          </div>
        )}
    </div>
    </>
    );
  };

  const ImportTab = () => {
    return (
      <div className="import-tab">
        <div className="card bank-anchor" id="sec-imp-invoice">
          <h3>{t("进口文件信息", "Import Document Info")}</h3>

          {/* Commercial Invoice Row */}
          <div style={{display:'grid',gridTemplateColumns:'1fr 130px',gap:12,marginBottom:16}}>
            <div style={{display:'grid',gridTemplateColumns:'1fr 130px',gap:8,alignItems:'end'}}>
              <Input label={t("商业发票金额", "Commercial Invoice Amount")} value={data.import_commercial_amount} onChange={v => updateField("import_commercial_amount", v)} numeric />
              <Input label={t("汇率", "Rate")} value={data.import_commercial_rate} onChange={v => updateField("import_commercial_rate", v)} numeric maxDecimals={4} />
            </div>
            <div className="field" style={{alignSelf:'end'}}>
              <label className="field-label" style={{color:'var(--accent)',fontWeight:700}}>{t("总额 (EGP)", "Total (EGP)")}</label>
              <div className="computed-value highlight" style={{fontSize:14,fontWeight:700,padding:'9px 12px',wordBreak:'break-word',overflowWrap:'anywhere',whiteSpace:'normal',minWidth:0}}>{fmt(toNum(data.import_commercial_amount) * (toNum(data.import_commercial_rate) || 1))}</div>
            </div>
          </div>

          {toNum(data.import_commercial_rate) > 0 && (data.import_entries ?? []).some((e: any) =>
            toNum(e.rate) > 0 && Math.abs(toNum(e.rate) - toNum(data.import_commercial_rate)) > 0.00005
          ) && (
            <div className="field-warning" style={{color:'var(--red)',marginBottom:12}}>
              {t("警告: 汇率与其他发票不一致!", "Warning: Rate differs from other invoices!")}
            </div>
          )}
          {(() => {
            const missing = (data.import_entries ?? []).filter((e: any) => {
              if (!e.attached_invoice || toNum(e.rate) > 0) return false;
              const row = e.attached_uuid
                ? poolList.find((x: any) => x.uuid === e.attached_uuid)
                : poolList.find((x: any) => x.invoice_id === e.attached_invoice &&
                    (!e.seller_tax_id || !x.seller_tax_id || x.seller_tax_id === e.seller_tax_id));
              return row && String(row.currency || "EGP").toUpperCase() !== "EGP";
            });
            if (missing.length === 0) return null;
            return (
              <div className="field-warning" style={{color:'var(--orange)',marginBottom:12}}>
                {t(
                  "警告: 已附加外币发票但没有汇率，请手动填写汇率。",
                  "Warning: foreign-currency invoice(s) are attached without an exchange rate — enter the rate manually."
                )}{" "}
                <b>{missing.map((e: any) => e.attached_invoice).join(", ")}</b>
              </div>
            );
          })()}

          {/* Cost Breakdown */}
          <div style={{borderTop:'1px solid var(--border)',paddingTop:14,marginTop:4}}>
            <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:10}}>
              <h4 style={{fontSize:11,fontWeight:700,color:'var(--text-muted)',textTransform:'uppercase',letterSpacing:'0.06em',margin:0}}>{t("成本拆分", "Cost Breakdown")}</h4>
              <button className="hc-btn" style={{marginTop:0,padding:'4px 10px',fontSize:11}} onClick={addCostRow}>+ {t("添加费用", "Add Cost")}</button>
            </div>
            {(data.import_costs ?? [{name:"",amount:"0.00"}]).map((c: any, i: number) => (
              <div key={i} style={{display:'grid',gridTemplateColumns:'1fr 130px 30px',gap:8,alignItems:'center',marginBottom:6}}>
                <FastInput value={c.name} onChange={v => updCostRow(i, "name", v)} rows={1} />
                <NumericInput value={c.amount} onChange={v => updCostRow(i, "amount", v)} />
                {(data.import_costs ?? []).length > 1 ? (
                  <button className="btn-danger" style={{padding:'6px 8px',height:32}} onClick={() => delCostRow(i)}>✕</button>
                ) : <div />}
              </div>
            ))}
            <div style={{display:'flex',justifyContent:'flex-end',marginTop:10}}>
              <div style={{minWidth:280}}>
                <Computed label={t("成本合计", "Total Costs")} value={computed.import_total_costs} highlight />
              </div>
            </div>
          </div>
        </div>
          <div className="card bank-anchor" id="sec-imp-providers">
            <div className="phead">
              <h3>{t("服务商", "Service Providers")}</h3>
              <div className="seg-toggle">
                <button className={rateVisible ? "on" : ""} onClick={() => setRateVisible(true)} title={t("显示 EGP (应用汇率)", "Show EGP (rate applied)")}>{t("EGP", "EGP")}</button>
                <button className={!rateVisible ? "on" : ""} onClick={() => setRateVisible(false)} title={t("显示 USD (忽略汇率)", "Show USD (rate ignored)")}>{t("USD", "USD")}</button>
              </div>
            </div>
            <div className="prov-table">
              <div className="prov-row prov-head">
                <div className="prov-h" style={{textAlign:'center'}} title={t("A–D 计入 EGP/USD 金额，E 及以上不计入", "A–D count in EGP/USD; E and above excluded")}>{t("代码", "Code")}</div>
                <div className="prov-h">{t("服务名称", "Service")}</div>
                <div className="prov-h">{t("金额", "Amount")}</div>
                <div className="prov-h">{t("汇率", "Rate")}</div>
                <div className="prov-h" style={{textAlign:'center'}}>{t("免WHT", "Free")}</div>
                <div className="prov-h">{t("VAT率", "VAT")}</div>
                <div className="prov-h">{t("WHT率", "WHT")}</div>
                <div className="prov-h" style={{textAlign:'center'}}>{t("临时工", "Temp")}</div>
                <div className="prov-h">{t("VAT", "VAT")}</div>
                <div className="prov-h">{t("WHT", "WHT")}</div>
                <div className="prov-h">{t("净额", "Net")}</div>
                <div className="prov-h">{t("含税合计", "+VAT")}</div>
                <div className="prov-h"></div>
              </div>
              {(data.import_entries ?? []).map((e: any, i: number) => {
                const amt = toNum(e.amount);
                const rate = toNum(e.rate) || 1;
                const egpAmt = amt * rate;
                const displayAmt = rateVisible ? egpAmt : amt;
                const vatRate = parseFloat((e.vat_rate || "0%").replace('%', '')) || 0;
                const vat = Math.round(displayAmt * vatRate / 100 * 100) / 100;
                const whtRate = parseFloat((e.wht_rate || "0%").replace('%', '')) || 0;
                const wht = e.free_wht ? 0 : Math.round(displayAmt * whtRate / 100 * 100) / 100;
                return (
                  <div key={i} className="prov-row">
                    <FastInput className="prov-input prov-code" value={e.provider_code || ""} placeholder="A1" maxLength={3}
                      onChange={v => updImportEntry(i, "provider_code", v)}
                      onBlur={v => { const code = normalizeProviderCode(v); updImportEntry(i, "provider_code", code); return code; }} />
                    <div className="prov-svc">
                      {e.attached_invoice && (
                        <span className="attached-pill" title={`${t("已附加发票", "Attached invoice")}: ${e.attached_invoice}`}>✓ {e.attached_invoice}</span>
                      )}
                      {e.credit_note_ids?.length ? (
                        <span
                          className="attached-pill credit"
                          title={`${t("贷项通知单部分减抵", "Partially reduced by credit notes")}: ${e.credit_note_ids.join(", ")}`}
                        >
                          {t("贷项减抵", "Credit")} −{fmtShort(Number(e.credit_net || 0) + Number(e.credit_vat || 0) - Number(e.credit_wht || 0))}
                        </span>
                      ) : null}
                      <FastInput className="prov-input l" value={e.service_name} onChange={v => updImportEntry(i, "service_name", v)}
                        onBlur={v => {
                          // If the user still typed a legacy code at the start/end of
                          // the service name, move it into the code column.
                          const current = (formRef.current.import_entries ?? [])[i];
                          if (!normalizeProviderCode(current?.provider_code)) {
                            const legacy = parseLegacyProviderCode(v);
                            if (legacy.code) {
                              updImportEntry(i, "provider_code", legacy.code);
                              updImportEntry(i, "service_name", legacy.name);
                              return legacy.name;
                            }
                          }
                          return v;
                        }} />
                    </div>
                    <NumericInput className="prov-input" value={e.amount} onChange={v => updImportEntry(i, "amount", v)} />
                    <NumericInput className="prov-input" value={e.rate} onChange={v => updImportEntry(i, "rate", v)} maxDecimals={4} style={rateVisible ? {} : {opacity: 0.5, textDecoration: 'line-through'}} />
                    <div style={{textAlign:'center'}}>
                      <input type="checkbox" className="prov-chk" checked={e.free_wht} onChange={() => updImportEntry(i, "free_wht", !e.free_wht)} />
                    </div>
                    <RateSelect value={e.vat_rate} options={Array.from(new Set(["0%","5%","9%","10%","14%", ...(e.vat_rate ? [String(e.vat_rate)] : [])]))} onChange={v => updImportEntry(i, "vat_rate", v)} className="prov-sel" />
                    <RateSelect value={e.wht_rate} options={["0%","1%","3%","5%","10%"]} onChange={v => updImportEntry(i, "wht_rate", v)} className="prov-sel" />
                    <div style={{textAlign:'center'}}>
                      <input type="checkbox" className="prov-chk" checked={e.temp_labour} onChange={() => updImportEntry(i, "temp_labour", !e.temp_labour)} />
                    </div>
                    <div className="prov-out gray">{fmtShort(vat)}</div>
                    <div className="prov-out gray">{fmtShort(wht)}</div>
                    <div className="prov-out">{fmtShort(displayAmt + vat - wht)}</div>
                    <div className="prov-out">{fmtShort(displayAmt + vat)}</div>
                    <button className="prov-del" onClick={() => delImportEntry(i)} title={t("删除", "Delete")}>✕</button>
                  </div>
                );
              })}
            </div>
            <div style={{display:'flex',gap:8,marginTop:10}}>
              <button className="hc-btn hc-green" onClick={addImportEntry}>+ {t("添加服务商", "Add Provider")}</button>
              <button className="hc-btn pri" onClick={openPoolForSelect}>{t("从发票池添加", "Add from Pool")}</button>
              <button className="hc-btn" onClick={openValidationResults} disabled={!(data.import_entries ?? []).some(e => e.attached_invoice) && !(etaResult && etaResult.length > 0)}>
                {t("验证结果", "Validation Results")}{etaResult && etaResult.length > 0 ? ` (${etaResult.length})` : ""}
              </button>
            </div>
          </div>
        <div className="card bank-anchor import-summary-card" id="sec-imp-summary">
          <div className="import-summary-head">
            <div className="import-summary-heading">
              <h3>{t("进口汇总", "Import Summary")}</h3>
              <span>{t("服务商实时合计", "Live totals from service providers")}</span>
            </div>
            <span className="import-summary-badge"><i />{t("自动计算", "Auto")}</span>
          </div>
          <div className="import-summary-heroes">
            <div className="import-summary-hero is-blue">
              <span className="is-kicker">{t("EGP 金额", "EGP Amount")}</span>
              <strong>{fmtShort(importSplit.egpInclVat)}</strong>
              <span className="is-sub">{t("服务 + VAT", "Services + VAT")}</span>
              <span className="is-chip">EGP</span>
            </div>
            <div className="import-summary-hero is-green">
              <span className="is-kicker">{t("USD 金额", "USD Amount")}</span>
              <strong>{fmtUsd(importSplit.usdInclVat)}</strong>
              <span className="is-sub">≈ EGP {fmtShort(importSplit.usdEgpInclVat)}</span>
              <span className="is-chip">USD</span>
            </div>
            <div className="import-summary-hero is-dark">
              <span className="is-kicker">{t("总额 (金额+VAT)", "Grand Total")}</span>
              <strong>{fmtShort(computed.import_grand_total)}</strong>
              <span className="is-sub">{t("金额 + VAT", "Amount + VAT")}</span>
              <span className="is-chip">EGP</span>
            </div>
          </div>
          <div className="import-summary-strip">
            <div className="import-summary-stat is-net">
              <span className="is-kicker">{t("净额 (总额-WHT)", "Grand Net")}</span>
              <span className="is-sub">{t("总额 − WHT", "Grand Total − WHT")}</span>
              <strong className={computed.import_grand_net < 0 ? "is-negative" : ""}>{fmtShort(computed.import_grand_net)}</strong>
            </div>
            <div className="import-summary-stat is-vat">
              <span className="is-kicker">{t("VAT 合计", "Total VAT")}</span>
              <span className="is-sub">{t("已含在总额中", "Included in total")}</span>
              <strong>{fmtShort(computed.import_total_vat)}</strong>
            </div>
            <div className="import-summary-stat is-wht">
              <span className="is-kicker">{t("WHT 合计", "Total WHT")}</span>
              <span className="is-sub">{t("付款时扣除", "Deducted at payment")}</span>
              <strong>{computed.import_total_wht > 0 ? `−${fmtShort(computed.import_total_wht)}` : fmtShort(computed.import_total_wht)}</strong>
            </div>
            <div className="import-summary-stat is-temp">
              <span className="is-kicker">{t("临时工社保", "Temp Labour")}</span>
              <span className="is-sub">{t("服务金额 × 0.45%", "Services × 0.45%")}</span>
              <strong>{fmtShort(computed.import_temp_labour)}</strong>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const SettingsTab = () => {
    // Keep this as a section list so new settings can be added later without
    // changing the surrounding page layout.
    const sections: { key: "account" | "general" | "about"; label: string }[] = [
      { key: "account", label: t("账户", "Account") },
      { key: "general", label: t("常规", "General") },
      { key: "about", label: t("关于", "About") },
    ];
    const sectionIcon = (key: "account" | "general" | "about") =>
      key === "account" ? <IconUsers size={14} /> : key === "general" ? <IconSettings size={14} /> : <IconReport size={14} />;

    return (
      <div className="settings-tab">
        <div className="card settings-hero">
          <div className="settings-glyph"><IconSettings size={22} /></div>
          <div>
            <h2>{t("设置", "Settings")}</h2>
            <p>{t("管理账户、语言与应用更新，更多选项将陆续添加。", "Manage your account, language and app updates. More options will be added here.")}</p>
          </div>
        </div>
        <div className="settings-layout">
          <nav className="settings-nav">
            {sections.map(s => (
              <button key={s.key} className={settingsSection === s.key ? "active" : ""} onClick={() => setSettingsSection(s.key)}>
                {sectionIcon(s.key)}<span>{s.label}</span>
              </button>
            ))}
          </nav>
          <div className="card settings-panel">
            {settingsSection === "account" && (
              <>
                <h3>{t("账户", "Account")}</h3>
                {authUser ? (
                  <>
                    <div className="settings-account">
                      <div className="acct-avatar">{authUser.charAt(0).toUpperCase()}</div>
                      <div>
                        <div className="settings-account-name">{authUser}</div>
                        <div className="acct-status"><span className={`doc-dot${synced ? "" : " red"}`} />{synced ? t("已同步", "Synced") : t("未同步", "Not synced")}</div>
                      </div>
                    </div>
                    <div className="settings-row">
                      <div>
                        <div className="settings-row-label">{t("修改密码", "Change password")}</div>
                        <div className="settings-row-desc">{t("更新用于登录和同步的密码", "Update the password used to sign in and sync")}</div>
                      </div>
                      <button className="hc-btn" onClick={() => setShowChangePw(v => !v)}>{showChangePw ? t("收起", "Hide") : t("修改", "Change")}</button>
                    </div>
                    {showChangePw && (
                      <div className="settings-pw">
                        <input
                          className="field-input"
                          type="password"
                          placeholder={t("新密码", "New password")}
                          value={newPassword}
                          onChange={e => setNewPassword(e.target.value)} />
                        <div className="settings-pw-actions">
                          <button className="hc-btn pri" onClick={async () => {
                            try { await changePassword(newPassword); setNewPassword(""); setShowChangePw(false); showAlert(t("密码已修改", "Password changed")); }
                            catch (e: any) { showAlert(`${t("修改失败", "Change failed")}: ${e.message || e}`); }
                          }}>{t("确认", "Confirm")}</button>
                          <button className="hc-btn" onClick={() => { setShowChangePw(false); setNewPassword(""); }}>{t("取消", "Cancel")}</button>
                        </div>
                      </div>
                    )}
                    <div className="settings-row">
                      <div>
                        <div className="settings-row-label">{t("登出", "Logout")}</div>
                        <div className="settings-row-desc">{t("退出当前账户并返回本地模式", "Sign out and return to local mode")}</div>
                      </div>
                      <button className="hc-btn" onClick={async () => { await signOut(); setAuthUser(null); setAuthUserId(null); setSynced(false); setShowChangePw(false); setTab("bank"); }}>{t("登出", "Logout")}</button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="settings-row-label">{t("登录以同步", "Sign in to sync")}</div>
                    <div className="settings-row-desc">{t("登录后即可跨设备共享快照数据", "Sign in to share snapshot data across devices")}</div>
                    <div className="settings-signin">
                      <input className="field-input" placeholder={t("邮箱", "Email")} value={authEmail} onChange={e => setAuthEmail(e.target.value)} />
                      <input className="field-input" type="password" placeholder={t("密码", "Password")} value={authPassword} onChange={e => setAuthPassword(e.target.value)} />
                      <button className="hc-btn pri" onClick={async () => {
                        try { await signIn(authEmail, authPassword); setAuthPassword(""); }
                        catch (e: any) { showAlert(`${t("登录失败", "Login failed")}: ${e.message || e}`); }
                      }}>{t("登录", "Sign In")}</button>
                      <span className="settings-hint">{t("账号由管理员创建", "Accounts created by admin")}</span>
                    </div>
                  </>
                )}
              </>
            )}
            {settingsSection === "general" && (
              <>
                <h3>{t("常规", "General")}</h3>
                <div className="settings-row">
                  <div>
                    <div className="settings-row-label">{t("语言", "Language")}</div>
                    <div className="settings-row-desc">{t("切换界面语言", "Switch the interface language")}</div>
                  </div>
                  <button className="hc-btn" onClick={() => setLang(lang === "zh" ? "en" : "zh")}>{lang === "zh" ? "English" : "中文"}</button>
                </div>
                <div className={isAdminUser ? "settings-admin-only" : "settings-admin-only locked"}>
                  <div className="settings-subhead">{t("按钮显示", "Button visibility")}</div>
                  {!isAdminUser && <div className="settings-hint settings-admin-note">{t("仅管理员账户可修改按钮显示设置", "Only admin accounts can change button visibility")}</div>}
                  <div className="settings-row">
                    <div>
                      <div className="settings-row-label">{t("供应商：标记自由区", "Suppliers: Mark free zone")}</div>
                      <div className="settings-row-desc">{t("隐藏供应商卡片上的“标记自由区”按钮", "Hide the Mark free zone button on supplier cards")}</div>
                    </div>
                    <label className="toggle"><input type="checkbox" checked={hiddenButtons.markFreeZone} disabled={!isAdminUser} onChange={e => setHiddenButton("markFreeZone", e.target.checked)} />{t("隐藏", "Hide")}</label>
                  </div>
                  <div className="settings-row">
                    <div>
                      <div className="settings-row-label">{t("发票池：恢复本文档认领", "Invoice Pool: Restore Doc Claims")}</div>
                      <div className="settings-row-desc">{t("隐藏发票池工具栏中的“恢复本文档认领”按钮", "Hide the Restore Doc Claims button in the pool toolbar")}</div>
                    </div>
                    <label className="toggle"><input type="checkbox" checked={hiddenButtons.restoreDocClaims} disabled={!isAdminUser} onChange={e => setHiddenButton("restoreDocClaims", e.target.checked)} />{t("隐藏", "Hide")}</label>
                  </div>
                  <div className="settings-row">
                    <div>
                      <div className="settings-row-label">{t("发票池：恢复全部文档认领", "Invoice Pool: Restore All Claims")}</div>
                      <div className="settings-row-desc">{t("隐藏发票池工具栏中的“恢复全部文档认领”按钮", "Hide the Restore All Claims button in the pool toolbar")}</div>
                    </div>
                    <label className="toggle"><input type="checkbox" checked={hiddenButtons.restoreAllClaims} disabled={!isAdminUser} onChange={e => setHiddenButton("restoreAllClaims", e.target.checked)} />{t("隐藏", "Hide")}</label>
                  </div>
                </div>
              </>
            )}
            {settingsSection === "about" && (
              <>
                <h3>{t("关于", "About")}</h3>
                <div className="settings-row">
                  <div>
                    <div className="settings-row-label">Vouchify</div>
                    <div className="settings-row-desc">{t("付款文件审计与结算报告工具", "Payment document audit and settlement reporting tool")}</div>
                  </div>
                  <div className="settings-update">
                    {appVersion ? <span className="settings-version">v{appVersion}</span> : null}
                    <button className="hc-btn" disabled={checkingUpdate} onClick={handleCheckUpdate} title={t("检查是否有新版本可用", "Check whether a newer version is available")}>{checkingUpdate ? t("检查中…", "Checking…") : t("检查更新", "Check Update")}</button>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    );
  };

  // ── Daily Entries tab ──────────────────────────────────────────────────────
  const DailyEntriesTab = () => {
    const fmtMoney = (n: number) => (n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const draftTrimmed = deDraftValue.trim();
    const activeFilters = draftTrimmed
      ? [...deFilters, { field: deDraftField, value: draftTrimmed }]
      : deFilters;
    const terms = activeFilters.map(f => f.value.trim()).filter(Boolean);
    // Wrap every occurrence of every active search term so matched text is visible.
    const hl = (text: any) => {
      const s = String(text ?? "");
      if (!terms.length) return s;
      const esc = terms
        .slice()
        .sort((a, b) => b.length - a.length)
        .map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("|");
      const parts = s.split(new RegExp(`(${esc})`, "ig"));
      return parts.map((p, i) => (i % 2 === 1 ? <mark key={i} className="de-hl">{p}</mark> : p));
    };
    const deFieldOptions = [
      { value: "all", label: t("任意字段", "Any field") },
      { value: "doc", label: t("凭证号", "Doc. No") },
      { value: "account_no", label: t("科目号", "Account No") },
      { value: "account", label: t("科目名称", "Account name") },
      { value: "value", label: t("金额 (借/贷)", "Value (debit / credit)") },
      { value: "narration", label: t("摘要", "Narration") },
    ];
    const dePlaceholder = (field: string) => {
      switch (field) {
        case "doc": return t("凭证号…", "Doc. No…");
        case "account_no": return t("科目号…", "Account No…");
        case "account": return t("科目名称…", "Account name…");
        case "value": return t("金额，如 1234.56", "Amount, e.g. 1234.56");
        case "narration": return t("摘要…", "Narration…");
        default: return t("搜索任意字段…", "Search any field…");
      }
    };
    const deFieldLabel = (field: string) =>
      deFieldOptions.find(o => o.value === field)?.label || field;
    const commitDeDraft = () => {
      const value = deDraftValue.trim();
      if (!value) return;
      const field = deDraftField || "all";
      setDeFilters(prev => {
        const duplicate = prev.some(f =>
          f.field === field && f.value.trim().toLowerCase() === value.toLowerCase());
        return duplicate ? prev : [...prev, { field, value }];
      });
      setDeDraftValue("");
    };
    const removeDeFilter = (index: number) =>
      setDeFilters(prev => prev.filter((_, i) => i !== index));
    return (
      <div className="entries-tab">
        <div className="entries-header suppliers-header">
          <div className="entries-title-row">
            <div className="entries-glyph"><IconLedger size={20} /></div>
            <div className="entries-title-text">
              <h2>{t("日报分录", "Daily Entries")}</h2>
              <p>
                {deStats.total > 0
                  ? t(`${deStats.files} 个文件 · ${deStats.total} 份凭证 · ${deStats.lines} 行`, `${deStats.files} file(s) · ${deStats.total} documents · ${deStats.lines} lines`)
                  : t("上传日报 PDF 以提取分录", "Upload a Daily Entries PDF to extract documents")}
                {deSyncing ? t(" · 同步中…", " · syncing…") : ""}
              </p>
            </div>
            <div className="entries-head-actions">
              <div className="entries-files">
                <button ref={deFilesBtnRef} className="hc-btn" onClick={() => setDeShowFiles(v => !v)} disabled={deFiles.length === 0}>
                  {t("文件", "Files")} ({deFiles.length})
                </button>
              </div>
              <button className="hc-btn pri" onClick={importDailyEntries} disabled={deImporting}>
                {deImporting ? t("提取中…", "Extracting…") : `＋ ${t("上传 PDF", "Upload PDF")}`}
              </button>
            </div>
          </div>
          {deSyncError && (
            <div className="entries-sync-error" role="alert">
              <span>{t("同步失败", "Sync failed")}: {deSyncError}</span>
              <button className="hc-btn" onClick={() => setDeSyncNonce(v => v + 1)}>{t("重试", "Retry")}</button>
            </div>
          )}
          {!authUser && (
            <div className="entries-sync-hint">
              {t("登录后可在设备间同步日报分录。", "Sign in to sync Daily Entries across devices.")}
            </div>
          )}
          <div className="entries-stats">
            <span className="entries-stat">{t("凭证", "Documents")} <b>{deStats.total}</b></span>
            <span className="entries-stat ok">{t("借方", "Debit")} <b>{fmtMoney(deStats.debit)}</b></span>
            <span className="entries-stat warn">{t("贷方", "Credit")} <b>{fmtMoney(deStats.credit)}</b></span>
            <span className="entries-stat">{t("页数", "Pages")} <b>{deStats.pages}</b></span>
            <button
              type="button"
              className={`entries-stat entries-diff-stat${deOnlyDiff ? " active" : ""}${(deStats.differences || 0) > 0 ? " bad" : ""}`}
              aria-pressed={deOnlyDiff}
              title={t("仅显示借方与贷方存在差额的凭证", "Show only documents whose debit and credit differ")}
              onClick={() => setDeOnlyDiff(v => !v)}
            >
              {t("差额", "Differences")} <b>{deStats.differences || 0}</b>
            </button>
          </div>
        </div>

        <div className="entries-toolbar">
          <div className="entries-filters">
            <GlassSelect
              className="entries-filter-field"
              value={deDraftField}
              onChange={setDeDraftField}
              options={deFieldOptions}
              portal
            />
            <div className="entries-search entries-chip-search" title={t("按 Enter 添加条件；退格删除最后一个条件", "Press Enter to add a condition; Backspace removes the last one")}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.2-3.2" /></svg>
              <div className="entries-chip-area">
                {deFilters.map((f, i) => (
                  <span
                    className="entries-filter-chip"
                    key={`${f.field}:${f.value}:${i}`}
                    title={`${deFieldLabel(f.field)}: ${f.value}`}
                  >
                    <span className="entries-filter-chip-field">{deFieldLabel(f.field)}</span>
                    <span className="entries-filter-chip-value">{f.value}</span>
                    <button
                      type="button"
                      className="entries-filter-chip-x"
                      title={t("移除此条件", "Remove this condition")}
                      onClick={() => removeDeFilter(i)}
                    >✕</button>
                  </span>
                ))}
                <input
                  className="entries-chip-input"
                  placeholder={deFilters.length > 0
                    ? t("再添加一个条件，按 Enter…", "Add another condition, press Enter…")
                    : dePlaceholder(deDraftField)}
                  value={deDraftValue}
                  onChange={e => setDeDraftValue(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitDeDraft();
                    } else if (e.key === "Backspace" && !deDraftValue && deFilters.length > 0) {
                      e.preventDefault();
                      setDeFilters(prev => prev.slice(0, -1));
                    } else if (e.key === "Escape") {
                      if (deDraftValue) setDeDraftValue("");
                      else setDeFilters([]);
                    }
                  }}
                />
              </div>
            </div>
            <button
              type="button"
              className="entries-filter-add"
              onClick={commitDeDraft}
              disabled={!draftTrimmed}
              title={t("添加此条件", "Add this condition")}
            >＋</button>
            {terms.length > 0 && (
              <button
                type="button"
                className="entries-clear-filters"
                onClick={() => { setDeFilters([]); setDeDraftValue(""); }}
              >
                {t("清除搜索", "Clear search")}
              </button>
            )}
          </div>
          <div className="entries-dates">
            <GlassDate value={deDateFrom} onChange={setDeDateFrom} placeholder={t("起始日期", "From date")} />
            <span className="entries-dates-sep">–</span>
            <GlassDate value={deDateTo} onChange={setDeDateTo} placeholder={t("结束日期", "To date")} />
            {(deDateFrom || deDateTo) && (
              <button className="entries-dates-clear" title={t("清除日期", "Clear dates")} onClick={() => { setDeDateFrom(""); setDeDateTo(""); }}>✕</button>
            )}
          </div>
        </div>

        {deImportInfo && (
          <div className="entries-result">
            <span className="entries-result-ico">✓</span>
            <span>{t("已提取", "Extracted")} <b>{deImportInfo.entries}</b> {t("份凭证", "documents")} · <b>{deImportInfo.lines}</b> {t("行", "lines")} · <b>{deImportInfo.pages}</b> {t("页", "pages")}</span>
            {deImportInfo.multipage > 0 && <span className="entries-chip mp">{deImportInfo.multipage} {t("跨页合并", "multi-page merged")}</span>}
            {deImportInfo.skipped > 0 && <span className="entries-chip">{deImportInfo.skipped} {t("重复/旧文件已跳过", "duplicate/older skipped")}</span>}
            {deImportInfo.report_date && <span className="entries-chip">{t("报表日期", "Report date")} {deImportInfo.report_date}</span>}
            <button className="entries-result-x" onClick={() => setDeImportInfo(null)}>✕</button>
          </div>
        )}

        <div className="entries-list" style={deLoading ? { opacity: 0.55 } : {}}>
          {deImporting && (
            <div className="entries-empty">
              <div className="entries-spinner" />
              <div>{t("正在解析 PDF 并合并跨页凭证…", "Parsing the PDF and merging multi-page documents…")}</div>
              <div className="entries-empty-sub">{t("大型报表可能需要几十秒", "Large reports can take a while")}</div>
            </div>
          )}
          {!deImporting && deEntries.length === 0 && (
            <div className="entries-empty">
              <div className="entries-empty-ico"><IconLedger size={30} /></div>
              <div>{deStats.total === 0 ? t("暂无日报分录", "No daily entries yet") : t("未找到匹配结果", "No matching documents")}</div>
              <div className="entries-empty-sub">{deStats.total === 0 ? t("上传日报 PDF 开始", "Upload a Daily Entries PDF to begin") : t("试试其他搜索条件", "Try a different search")}</div>
            </div>
          )}
          {deEntries.map((e: any) => {
            const open = !!deExpanded[e.entry_key];
            const diff = Math.abs((e.debit_total || 0) - (e.credit_total || 0));
            const hasDiff = diff > 0.005;
            return (
              <div key={e.entry_key} className={`hc-item entries-item${hasDiff ? " has-diff" : ""}`}>
                <span className="hc-bar" />
                <div className="entries-row1" onClick={() => setDeExpanded(prev => ({ ...prev, [e.entry_key]: !prev[e.entry_key] }))}>
                  <span className={`entries-caret${open ? " open" : ""}`}><IconChevronRight size={15} /></span>
                  <span className="entries-doc">{t("凭证", "Doc")} <span>{t("号", "No.")}</span> {hl(e.doc_no)}{e.serial ? <>/{hl(e.serial)}</> : ""}</span>
                  {e.journal && <span className="entries-jrn">{(e.journal_no ? `${e.journal_no} · ` : "") + e.journal}</span>}
                  <span className="entries-date">{e.doc_date}</span>
                </div>
                <div className="entries-meta">
                  {e.branch && <span>{t("分支", "Branch")} <b>{e.branch}</b></span>}
                  {e.doc_source && <span>{t("来源", "Source")} <b>{e.doc_source}</b></span>}
                  {e.local_amt && <span>{t("本地金额", "Local Amt")} <b>{hl(e.local_amt)}</b></span>}
                  {e.source_file && <span className="entries-src">{hl(deSourceLabel(e.source_file))}{e.source_page ? ` · p${e.source_page}` : ""}</span>}
                  <span className="entries-sum">{t("合计", "Total")} <b>{hl(e.total_value || e.local_amt)}</b></span>
                </div>
                <div className="entries-totals">
                  <span className="entries-totals-item"><span className="k">{t("借方合计", "Debit total")}</span><b className="dr">{fmtMoney(e.debit_total)}</b></span>
                  <span className="entries-totals-item"><span className="k">{t("贷方合计", "Credit total")}</span><b className="cr">{fmtMoney(e.credit_total)}</b></span>
                  {hasDiff && (
                    <span className="entries-totals-item entries-diff-amount">
                      <span className="k">{t("差额", "Difference")}</span><b>{fmtMoney(diff)}</b>
                    </span>
                  )}
                  <span className={`entries-balance${!e.balanced ? " bad" : hasDiff ? " diff" : " ok"}`}>
                    {!e.balanced
                      ? `⚠ ${t("借贷不平衡", "Debits ≠ Credits")} · ${fmtMoney(diff)}`
                      : hasDiff ? `≈ ${t("存在差额", "Difference")} ${fmtMoney(diff)}`
                      : `✓ ${t("借贷平衡", "Debits = Credits")}`}
                  </span>
                </div>
                {open && (
                  <div className="entries-lines">
                    <table className="entries-table">
                      <thead><tr>
                        <th>{t("科目号", "Account No")}</th>
                        <th>{t("科目", "Account")}</th>
                        <th className="num">{t("汇率", "Rate")}</th>
                        <th>{t("摘要", "Narration")}</th>
                        <th className="num">{t("借方", "Debit")}</th>
                        <th className="num">{t("贷方", "Credit")}</th>
                      </tr></thead>
                      <tbody>
                        {(e.lines || []).map((l: any, i: number) => (
                          <tr key={i} className={String(l.account_no || "").trim() === "220504" ? "wht-row" : undefined}>
                            <td className="acc">{hl(l.account_no)}</td>
                            <td className="accname">{hl(l.account)}{l.currency && l.currency !== "Local Curr" ? ` · ${l.currency}` : ""}</td>
                            <td className="num rate">
                              <input className="cell-input rate" inputMode="decimal" value={l.local_value ?? ""}
                                onChange={ev => editEntryLine(e.entry_key, i, "local_value", ev.target.value)}
                                onBlur={() => saveEntryLines(e.entry_key, e.lines)} />
                            </td>
                            <td className="narr">{hl(l.narration)}</td>
                            <td className="num dr">
                              <input className="cell-input num dr" inputMode="decimal" value={l.debit ?? ""}
                                onChange={ev => editEntryLine(e.entry_key, i, "debit", ev.target.value)}
                                onBlur={() => saveEntryLines(e.entry_key, e.lines)} />
                            </td>
                            <td className="num cr">
                              <input className="cell-input num cr" inputMode="decimal" value={l.credit ?? ""}
                                onChange={ev => editEntryLine(e.entry_key, i, "credit", ev.target.value)}
                                onBlur={() => saveEntryLines(e.entry_key, e.lines)} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td className="tot-label" colSpan={4}>{t("本凭证合计", "Document totals")}</td>
                          <td className="num dr">{fmtMoney(e.debit_total || 0)}</td>
                          <td className="num cr">{fmtMoney(e.credit_total || 0)}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
          {!deImporting && deEntries.length > 0 && deEntries.length < deTotal && (
            <button className="hc-btn entries-more" onClick={() => setDeLimit(l => l + 150)}>
              {t("显示更多", "Show more")} ({deEntries.length}/{deTotal})
            </button>
          )}
        </div>
        {deShowFiles && deFiles.length > 0 && deFilesPos && createPortal(
          <div className="entries-files-menu" ref={deFilesMenuRef} style={{ top: deFilesPos.top, right: deFilesPos.right }}>
            {deFiles.map((f: any) => (
              <div key={f.source_file} className="entries-file-row">
                <div className="entries-file-main">
                  <span className="entries-file-name" title={f.source_file}>{deSourceLabel(f.source_file)}</span>
                  <span className="entries-file-meta">
                    {f.documents} {t("份凭证", "docs")} · {t("借", "Dr")} <b className="dr">{(f.debit || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b> · {t("贷", "Cr")} <b className="cr">{(f.credit || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b>
                    {f.balanced ? <span className="entries-file-ok"> ✓</span> : <span className="entries-file-warn"> ⚠</span>}
                  </span>
                </div>
                <button className="entries-file-del" title={t("删除该文件的分录", "Remove this file's entries")} onClick={() => removeDailyEntryFile(f.source_file)}>✕</button>
              </div>
            ))}
          </div>,
          document.body
        )}
      </div>
    );
  };

  const draftLabel = (n: number | null | undefined): string => n ? `Draft ${n}` : "Draft";
  const snapshotDraftNo = (parsed: any): number | null => {
    const n = parsed?.draft_no;
    return (typeof n === "number" && Number.isFinite(n) && n >= 1) ? n : null;
  };

  // Collect every draft number already in use across saved snapshots (local +
  // remote) plus the current session, so a new unsaved document gets a distinct
  // "Draft N" label.
  const usedDraftNos = useCallback(async (excludeId?: number): Promise<Set<number>> => {
    const used = new Set<number>();
    if (formRef.current?.draft_no != null) used.add(formRef.current.draft_no);
    try {
      const local = await listLocalSnapshotSummaries("");
      for (const h of local) {
        if (excludeId != null && h.id === excludeId) continue;
        const n = resolveSnapshotSummary(h).draft_no; if (n) used.add(n);
        const m = /^Draft (\d+)$/i.exec(h.label || ""); if (m) used.add(parseInt(m[1], 10));
      }
    } catch {}
    if (authUser) {
      try {
        const remote = await listSnapshotSummariesRemote("");
        for (const r of remote) {
          const n = resolveSnapshotSummary(r).draft_no; if (n) used.add(n);
          const m = /^Draft (\d+)$/i.exec(r.label || ""); if (m) used.add(parseInt(m[1], 10));
        }
      } catch {}
    }
    return used;
  }, [authUser]);

  // Assign the next free draft number for the current editing session.
  // Serialized: two claim/restore actions starting together must not both read
  // the same used-set and pick the same "Draft N".
  const assignDraftNo = useCallback(async (): Promise<number> => {
    const run = async (): Promise<number> => {
      const existing = formRef.current?.draft_no;
      if (existing != null && Number.isFinite(existing) && existing >= 1) {
        setDraftNo(existing);
        return existing;
      }
      const used = await usedDraftNos();
      let n = 1;
      while (used.has(n)) n += 1;
      setDraftNo(n);
      formRef.current = { ...formRef.current, draft_no: n };
      return n;
    };
    const task = draftAssignQueueRef.current.then(run, run);
    draftAssignQueueRef.current = task.then(() => undefined, () => undefined);
    return task;
  }, [usedDraftNos]);

  // The label used to claim pool invoices for the current document: the real
  // serial when one exists, otherwise this session's "Draft N".
  const currentClaimLabel = (): string => {
    const serial = (formRef.current.doc_serial || "").trim();
    if (serial) return serial;
    return draftLabel(formRef.current?.draft_no ?? draftNo);
  };

  // Make sure the current editing session (document without a serial) has a
  // distinct draft number assigned before invoices are claimed against it.
  const ensureDraftNo = useCallback(async (): Promise<number> => {
    const serial = (formRef.current.doc_serial || "").trim();
    if (serial) return -1;
    const existing = formRef.current?.draft_no ?? draftNo;
    if (existing != null && existing >= 1) return existing;
    return assignDraftNo();
  }, [draftNo, assignDraftNo]);

  const newSessionNow = useCallback(async () => {
    snapshotLoadSeqRef.current += 1;
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    formRef.current = { ...EMPTY_FORM };
    setComputed(EMPTY_CALC);
    setTab("bank");
    etaValidateSeqRef.current += 1;
    setEtaResult(null);
    setEtaValidating(false);
    setShowEtaResult(false);
    setResultSearch("");
    setOverwriteTarget(null);
    setDraftNo(null);
    await recalc(formRef.current);
    savedFormRef.current = formRef.current;
    setDocStatus("draft");
    await persistSession();
    try { await invoke("save_config", { data: formRef.current }); } catch {}
  }, [recalc, persistSession, setDraftNo, setOverwriteTarget, setDocStatus]);
  // Sidebar "New": warn if the current document has unsaved changes.
  const newSession = () => guardUnsaved(() => { void newSessionNow(); });

  const exportExcel = async () => {
    try {
      const path = await save({ defaultPath: `${data.doc_serial || "Vouchify_Settlement"}.xlsx`, filters: [{ name: "Excel", extensions: ["xlsx"] }] });
      if (path) {
        await invoke("export_excel", { data, computed, filePath: path });
        showAlert(t("导出成功", "Export successful"));
      }
    } catch (e) {
      console.error("export_excel failed", e);
      showAlert(`${t("导出失败", "Export failed")}: ${String(e)}`);
    }
  };

  const importPdf = async () => {
    const path = await open({ filters: [{ name: "PDF", extensions: ["pdf"] }], multiple: false });
    if (path) {
      const overlay = overlayRef.current;
      if (overlay) {
        overlay.style.display = 'flex';
        void overlay.offsetHeight;
      }
      setProgressMsg(t("正在准备上传...", "Preparing upload..."));
      importTimerRef.current = setTimeout(() => {
        hideOverlay();
        console.warn("import timed out, overlay auto-hidden");
      }, 60000);
      emit("start-import", { filePath: path });
    }
  };

  const [historyList, setHistoryList] = useState<HistoryEntry[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [historyLoading, setHistoryLoading] = useState(false);
  // "history" is normal history; "trash" is Recently deleted (soft-deleted
  // snapshots). Trashed rows are excluded from every normal query.
  const [historyTab, setHistoryTab] = useState<"history" | "trash">("history");
  const [trashList, setTrashList] = useState<HistoryEntry[]>([]);
  // Undo toast shown after moving a snapshot to Trash.
  const [trashToast, setTrashToast] = useState<{ id: number; remote: boolean; label: string } | null>(null);
  const [purgeConfirm, setPurgeConfirm] = useState<{ id: number; remote: boolean; label: string } | null>(null);
  useEffect(() => {
    if (!trashToast) return;
    const timer = setTimeout(() => setTrashToast(null), 10000);
    return () => clearTimeout(timer);
  }, [trashToast]);
  const [isSerialDuplicate, setIsSerialDuplicate] = useState(false);
  const historyOverlayRef = useRef<HTMLDivElement>(null);

  const showHistoryModal = () => {
    if (historyOverlayRef.current) {
      historyOverlayRef.current.style.visibility = 'visible';
      historyOverlayRef.current.style.opacity = '1';
      historyOverlayRef.current.style.pointerEvents = 'auto';
      historyOverlayRef.current.classList.add('is-open');
    }
    if (historyTab === "trash") {
      void loadTrashList(historySearch);
      return;
    }
    // Show the list immediately; sync local snapshots to the cloud in the
    // background and refresh only if anything was uploaded. Reopening the modal
    // shortly after the last load is a no-op (cached list), which keeps it snappy.
    const fresh = isViewFresh("history", "history|");
    loadHistoryList("", !fresh);
    if (fresh || !authUser) return;
    void (async () => {
      try {
        const localList = await listLocalSnapshotSummaries("");
        if (localList.length === 0) return;
        const remoteRows = await listSnapshotSummariesRemote("");
        const remoteLabels = new Set(remoteRows.map(r => r.label));
        let synced = 0;
        for (const entry of localList) {
          if (remoteLabels.has(entry.label)) continue; // skip duplicates
          try {
            const dataJson = await invoke<string>("load_history", { id: entry.id });
            await saveSnapshotRemote(entry.label, entry.notes || "", dataJson);
            synced++;
          } catch (e) {
            console.error("Failed to sync entry", entry.id, e);
          }
        }
        if (synced > 0) {
          console.log(`Auto-synced ${synced} local snapshots to cloud`);
          loadHistoryList("");
        }
      } catch (e) {
        console.error("Auto-sync failed", e);
      }
    })();
  };

  const hideHistoryModal = () => {
    if (historyOverlayRef.current) {
      historyOverlayRef.current.style.visibility = 'hidden';
      historyOverlayRef.current.style.opacity = '0';
      historyOverlayRef.current.style.pointerEvents = 'none';
      historyOverlayRef.current.classList.remove('is-open');
    }
  };

  const loadHistoryList = async (search = "", force = true) => {
    const cacheKey = `history|${search}`;
    if (!force && isViewFresh("history", cacheKey)) return;
    setHistoryLoading(true);
    const mapLocal = (h: HistoryEntry): any => {
      const summary = resolveSnapshotSummary(h);
      return { ...h, ...summaryEntryFields(summary), remote: false, ts: snapshotTs(h.created_at) };
    };
    const mapRemote = (r: any): any => {
      const summary = resolveSnapshotSummary(r);
      return {
        id: r.id,
        label: r.label,
        notes: r.notes,
        ...(r.data_json !== undefined ? { data_json: r.data_json } : {}),
        created_at: new Date(r.created_at).toLocaleString(),
        ts: new Date(r.created_at).getTime(),
        owner: r.user_id,
        delete_requested_at: r.delete_requested_at,
        delete_requested_by: r.delete_requested_by,
        ...summaryEntryFields(summary),
        remote: true,
      };
    };
    const mergeRows = (remoteRows: any[], localRows: HistoryEntry[]) => {
      const seen = new Set<string>();
      const merged: any[] = [];
      for (const r of remoteRows) {
        const label = String(r.label || "");
        if (seen.has(label)) continue;
        seen.add(label);
        merged.push(mapRemote(r));
      }
      for (const h of localRows) {
        const label = String(h.label || "");
        if (seen.has(label)) continue;
        seen.add(label);
        merged.push(mapLocal(h));
      }
      return merged;
    };
    if (authUser) {
      try {
        const remoteRows = await listSnapshotSummariesRemote(search);
        // Local-only snapshots (saved offline or not yet synced) must stay
        // searchable too, so the cloud list is merged with the local one.
        let localRows: HistoryEntry[] = [];
        try { localRows = await listLocalSnapshotSummaries(search); } catch {}
        setHistoryList(mergeRows(remoteRows, localRows));
      } catch (e) {
        console.error("listSnapshotSummariesRemote failed", e);
        try {
          const list = await listLocalSnapshotSummaries(search);
          setHistoryList(list.map(mapLocal));
        } catch (e2) {
          console.error("list_history fallback failed", e2);
          setHistoryList([]);
        }
      }
    } else {
      try {
        const list = await listLocalSnapshotSummaries(search);
        setHistoryList(list.map(mapLocal));
      } catch (e) {
        console.error("list_history failed", e);
        setHistoryList([]);
      }
    }
    setHistoryLoading(false);
    markViewLoaded("history", cacheKey);
  };

  // Trash / Recently deleted. Remote trashed rows carry the sentinel
  // delete_requested_at (SNAPSHOT_TRASH_AT); a pending deletion request keeps a
  // real timestamp and stays in normal history. `delete_requested_by` is a UUID
  // column, so it can never hold a text marker.
  const loadTrashList = async (search = "") => {
    setHistoryLoading(true);
    const mapRow = (h: any, remote: boolean): HistoryEntry => ({
      id: h.id,
      label: h.label || "",
      notes: h.notes || "",
      data_json: h.data_json || "{}",
      created_at: remote ? new Date(h.created_at).toLocaleString() : h.created_at,
      ts: remote ? new Date(h.created_at).getTime() : snapshotTs(h.created_at),
      owner: h.owner ?? h.user_id,
      delete_requested_at: h.delete_requested_at ?? null,
      delete_requested_by: h.delete_requested_by ?? null,
      deleted_at: h.deleted_at ?? null,
      deleted_by: h.deleted_by ?? null,
      remote,
    });
    // Local Trash is always consulted: a snapshot trashed while offline (or one
    // that never reached the cloud) must still be restorable from this device.
    let localTrash: HistoryEntry[] = [];
    try {
      localTrash = (await invoke<HistoryEntry[]>("list_trash_history", { search })).map(h => mapRow(h, false));
    } catch (e) {
      console.error("list_trash_history failed", e);
    }
    if (authUser) {
      try {
        const rows = await listSnapshotsRemote(search, true);
        const remoteTrash = rows
          .filter(isTrashedSnapshot)
          .map(r => mapRow(r, true));
        const remoteLabels = new Set(remoteTrash.map(r => r.label));
        setTrashList([...remoteTrash, ...localTrash.filter(h => !remoteLabels.has(h.label))]);
        setHistoryLoading(false);
        return;
      } catch (e) {
        console.error("listSnapshotsRemote(trash) failed", e);
      }
    }
    setTrashList(localTrash);
    setHistoryLoading(false);
  };

  const switchHistoryTab = (tab: "history" | "trash") => {
    setHistoryTab(tab);
    if (tab === "trash") void loadTrashList(historySearch);
    else void loadHistoryList(historySearch);
  };

  // Debounced duplicate serial check. Exclude the snapshot currently being
  // edited (its own label always matches its serial) and include cloud
  // snapshots so a remote-only document still warns before auto-save.
  const serialCheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const serial = (data.doc_serial || "").trim();
    if (!serial) { setIsSerialDuplicate(false); return; }
    let cancelled = false;
    if (serialCheckTimer.current) clearTimeout(serialCheckTimer.current);
    serialCheckTimer.current = setTimeout(async () => {
      const target = overwriteTargetRef.current;
      const isOther = (row: any, remote: boolean) =>
        String(row?.label || "") === serial &&
        !(target && target.remote === remote && Number(target.id) === Number(row?.id));
      let exists = false;
      try {
        const localRows = await listLocalSnapshotSummaries(serial);
        exists = localRows.some((h) => isOther(h, false));
      } catch {}
      if (!exists && authUserRef.current) {
        try {
          const remoteRows = await listSnapshotSummariesRemote(serial);
          exists = remoteRows.some((r) => isOther(r, true));
        } catch {}
      }
      if (!cancelled) setIsSerialDuplicate(exists);
    }, 500);
    return () => {
      cancelled = true;
      if (serialCheckTimer.current) clearTimeout(serialCheckTimer.current);
    };
  }, [data.doc_serial, overwriteTarget, authUser, saveRevision]);

  // Follow a saved-document rename on its local pool claims and push the same
  // guarded relabel to Supabase. A queued local relabel survives an offline or
  // failed cloud update and is retried by the pool sync worker.
  const relabelPoolClaimsForRename = async (
    oldLabel: string,
    newLabel: string,
    uuids?: string[],
  ): Promise<string[]> => {
    const oldOwner = String(oldLabel || "").trim();
    const newOwner = String(newLabel || "").trim();
    if (!oldOwner || !newOwner || oldOwner === newOwner) return [];
    let changed: string[] = [];
    try {
      changed = await invoke<string[]>("relabel_pool_claims", {
        oldLabel: oldOwner,
        newLabel: newOwner,
        uuids: uuids && uuids.length > 0 ? uuids : null,
      });
    } catch (e) {
      console.error("relabel_pool_claims failed", e);
      return [];
    }
    if (changed.length === 0) return changed;
    try {
      setPoolList(await invoke<any[]>("list_invoice_pool_summary"));
      setPoolPageNonce((n) => n + 1);
      markViewLoaded("pool", "pool");
    } catch {}
    if (authUserRef.current) {
      await Promise.all(changed.map(async (uuid) => {
        try {
          await relabelPoolClaimRemote(uuid, oldOwner, newOwner);
          // Any non-error outcome means the cloud row no longer needs this
          // exact relabel: updated, already on the new label, released, gone,
          // or owned by a different document that must not be overwritten.
          await invoke("ack_pool_relabel", { uuid, newLabel: newOwner });
        } catch (e) {
          console.warn("relabelPoolClaimRemote failed; queued for sync", uuid, e);
        }
      }));
    }
    return changed;
  };

  // A local shadow of a cloud document shares its serial. Renaming only the
  // active copy used to leave that shadow under the old serial, where it
  // resurfaced in History as a separate document with the same invoices.
  const relabelCompanionSnapshots = async (
    oldLabel: string,
    newLabel: string,
    dataJson: string,
    target: SnapshotTarget,
  ): Promise<void> => {
    const oldOwner = String(oldLabel || "").trim();
    const newOwner = String(newLabel || "").trim();
    if (!oldOwner || !newOwner || oldOwner === newOwner) return;
    try {
      const localRows = await listLocalSnapshotSummaries(oldOwner);
      for (const h of localRows) {
        if (String(h.label || "").trim() !== oldOwner) continue;
        if (!target.remote && Number(h.id) === Number(target.id)) continue;
        try {
          await invoke("update_history", { id: h.id, label: newOwner, notes: "", dataJson });
        } catch (e) { console.warn("relabel local companion snapshot failed", h.id, e); }
      }
    } catch {}
    if (authUserRef.current) {
      try {
        const remoteRows = await listSnapshotSummariesRemote(oldOwner);
        for (const r of remoteRows) {
          if (String(r.label || "").trim() !== oldOwner) continue;
          if (target.remote && Number(r.id) === Number(target.id)) continue;
          try {
            await updateSnapshotRemote(Number(r.id), newOwner, "", dataJson);
          } catch (e) { console.warn("relabel remote companion snapshot failed", r.id, e); }
        }
      } catch {}
    }
  };

  const saveSnapshotImpl = async (opts: SaveSnapshotOptions | undefined, sessionSeq: number): Promise<boolean> => {
    // A save belongs to the document session that requested it. Loading,
    // creating or importing another document advances snapshotLoadSeqRef, so
    // an in-flight save from the old document must not adopt its snapshot as
    // the new document's save target (or persist the old baseline into it).
    const isActiveSave = () => snapshotLoadSeqRef.current === sessionSeq;
    const silent = !!opts?.silent;
    const fail = (message: string): false => {
      lastSaveErrorRef.current = message;
      if (!silent) showAlert(message);
      return false;
    };
    // Latest form at the start of the save. Any edits typed while the network
    // request is in flight leave formRef.current pointing at a newer object,
    // so marking this captured baseline as saved keeps those edits Unsaved.
    let data = formRef.current;
    const auth = authUserRef.current;
    // Tax IDs are Egyptian nine-digit identifiers. Inputs normalise to digits,
    // but legacy/imported values can still be truncated or over-long; refuse to
    // persist them so they cannot create phantom suppliers or pool mismatches.
    const taxIdChecks: [string, string][] = [];
    if (data.buyer_tax_id) taxIdChecks.push([t("买方税号", "Buyer TAX ID"), data.buyer_tax_id]);
    if (data.seller_tax_id) taxIdChecks.push([t("卖方税号", "Seller TAX ID"), data.seller_tax_id]);
    (data.seller_tax_ids || []).forEach((x, i) => {
      if (x) taxIdChecks.push([`${t("卖方税号", "Seller TAX ID")} ${i + 1}`, x]);
    });
    if (isImportDocument(data)) {
      (data.import_entries || []).forEach((e, i) => {
        // The hidden seller id is only authoritative when the row is attached
        // to a pool invoice; a stale value on a free-text service must not
        // block a save the user cannot fix from this form.
        if (e.seller_tax_id && (e.attached_invoice || e.attached_uuid)) {
          taxIdChecks.push([`${t("服务商", "Provider")} ${i + 1}`, e.seller_tax_id]);
        }
      });
    } else {
      (data.invoices || []).forEach((inv, i) => {
        if (inv.seller_tax_id) taxIdChecks.push([`${t("发票", "Invoice")} ${i + 1}`, inv.seller_tax_id]);
      });
    }
    const badTaxId = taxIdChecks.find(([, value]) => !isNineDigitTaxId(value));
    if (badTaxId) {
      return fail(`${t("税号必须正好是 9 位数字", "TAX ID must be exactly 9 digits")}: ${badTaxId[0]} (${badTaxId[1]})`);
    }
    const target = overwriteTargetRef.current;
    if (target) {
      // Saving a loaded snapshot updates it in place (Load no longer needs a
      // separate "Overwrite" action). The label follows the serial when one is
      // set, but a serial already used by a *different* snapshot is rejected.
      if (target.remote && !auth) {
        return fail(t(
          "会话已失效，无法保存云端快照。请重新登录后再保存。",
          "Your session has expired, so the cloud snapshot cannot be saved. Please sign in again."
        ));
      }
      const newLabel = (data.doc_serial || "").trim() || target.label;
      const dupMsg = t("该文档编号已存在，无法重复保存", "This document serial already exists, cannot save duplicate");
      let localTwinRemote: any | null = null;
      if (newLabel) {
        if (!target.remote) {
          try {
            const local = await invoke<HistoryEntry[]>("list_history", { search: newLabel });
            if (local.some(h => h.label === newLabel && h.id !== target.id)) return fail(dupMsg);
          } catch {}
        }
        if (auth) {
          try {
            if (target.remote) {
              const remoteRows = await listSnapshotsRemote(newLabel);
              if (remoteRows.some(r => r.label === newLabel && r.id !== target.id)) return fail(dupMsg);
            } else {
              const rowsNew = await listSnapshotsRemote(newLabel);
              if (newLabel !== target.label && rowsNew.some(r => r.label === newLabel)) return fail(dupMsg);
              if (newLabel === target.label) {
                localTwinRemote = rowsNew.find(r => r.label === newLabel) || null;
              } else {
                const rowsOld = await listSnapshotsRemote(target.label);
                localTwinRemote = rowsOld.find(r => r.label === target.label) || null;
              }
            }
          } catch (e) { console.error("Supabase serial check failed", e); }
        }
      }
      if (!isActiveSave()) return false;
      // Preserve the decision chosen in the Final Decision card (e.g. an approved
      // doc stays approved; for a rejected doc the maker sets Approve before saving).
      const saveData = {
        ...data,
        final_decision: data.final_decision || "",
        conditional_reason: data.final_decision === "conditional" ? (data.conditional_reason || "") : "",
        reject_reason: data.final_decision === "reject" ? (data.reject_reason || "") : "",
        auditor: data.auditor || auth || "",
        audited_at: data.final_decision ? (data.audited_at || new Date().toISOString()) : "",
      };
      let savedBaseline: FormData = data;
      if (!data.audited_at && saveData.audited_at) {
        savedBaseline = { ...data, audited_at: saveData.audited_at };
        if (formRef.current === data) formRef.current = savedBaseline;
      }
      const dataJson = JSON.stringify(saveData);
      let nextTarget: SnapshotTarget = { ...target, label: newLabel };
      if (target.remote && auth) {
        try {
          await updateSnapshotRemote(target.id, newLabel, "", dataJson);
          if (newLabel !== target.label) {
            await relabelCompanionSnapshots(target.label, newLabel, dataJson, target);
            await relabelPoolClaimsForRename(target.label, newLabel);
          }
          if (!isActiveSave()) return false;
          setSynced(true);
          if (!silent) showAlert(`${t("已保存并同步", "Saved & synced")} (${newLabel})`);
        } catch (e: any) {
          if (!isActiveSave()) return false;
          return fail(`${t("保存失败", "Save failed")}: ${e.message || e}`);
        }
      } else {
        try {
          await invoke("update_history", { id: target.id, label: newLabel, notes: "", dataJson });
          if (newLabel !== target.label) {
            await relabelCompanionSnapshots(target.label, newLabel, dataJson, target);
            await relabelPoolClaimsForRename(target.label, newLabel);
          }
          if (!isActiveSave()) return false;
        } catch (e: any) {
          if (!isActiveSave()) return false;
          return fail(`${t("保存失败", "Save failed")}: ${e.message || e}`);
        }
        if (auth) {
          // A local-only snapshot (saved while signed out/offline) must not be
          // shadowed forever by an older cloud copy once the user signs in.
          // Push this edit to its cloud twin, or create one if none exists.
          try {
            let remoteId: number;
            if (localTwinRemote?.id != null) {
              remoteId = Number(localTwinRemote.id);
              await updateSnapshotRemote(remoteId, newLabel, "", dataJson);
            } else {
              remoteId = await saveSnapshotRemote(newLabel, "", dataJson);
            }
            if (!isActiveSave()) return false;
            nextTarget = { id: remoteId, label: newLabel, remote: true };
            setSynced(true);
            if (!silent) showAlert(`${t("已保存并同步", "Saved & synced")} (${newLabel})`);
          } catch (e) {
            if (!isActiveSave()) return false;
            console.error("promote local snapshot failed", e);
            if (!silent) showAlert(`${t("快照已保存(本地)", "Snapshot saved (local)")} (${newLabel})`);
          }
        } else if (!silent) {
          showAlert(`${t("已保存", "Saved")} (${newLabel})`);
        }
      }
      // Keep the snapshot as the save target, so further edits also save in place.
      // Refresh the label too: a serial edit must not be reverted by a later
      // metadata-only update (e.g. the Paid/Unpaid toggle).
      setOverwriteTarget(nextTarget);
      savedFormRef.current = savedBaseline;
      setDocStatus("saved");
      lastSaveErrorRef.current = "";
      invalidateView("suppliers");
      await persistSession();
      try { await invoke("save_config", { data: formRef.current }); } catch {}
      if (!opts?.auto) {
        try { await loadHistoryList(historySearch); await loadSavedDocsIndex(); } catch (e) { console.error("refresh history after save failed", e); }
      }
      return true;
    }
    let serial = data.doc_serial;
    if (!serial && !data.draft_no) {
      await assignDraftNo();
      data = formRef.current;
      serial = data.doc_serial;
    }
    let draftNumber = formRef.current?.draft_no ?? draftNoRef.current;
    if (serial) {
      // Check for duplicate serial number in Supabase
      if (auth) {
        try {
          const remoteRows = await listSnapshotsRemote(serial);
          if (remoteRows.some(r => r.label === serial)) return fail(t("该文档编号已存在，无法重复保存", "This document serial already exists, cannot save duplicate"));
        } catch (e) {
          console.error("Supabase serial check failed", e);
        }
      }
      // Also check local SQLite
      try {
        const localExists = await invoke<boolean>("check_serial_exists", { serial });
        if (localExists) return fail(t("该文档编号已存在，无法重复保存", "This document serial already exists, cannot save duplicate"));
      } catch {}
    }
    if (!isActiveSave()) return false;
    let label = serial || draftLabel(draftNumber);
    if (!serial) {
      // A draft label can be claimed concurrently (another device or a local
      // action that reserved it after our scan). Never create two snapshots
      // with the same label: allocate the next free draft number at save time.
      let labelTaken = false;
      try {
        const localRows = await listLocalSnapshotSummaries(label);
        labelTaken = localRows.some((h) => (h.label || "") === label);
      } catch {}
      if (!labelTaken && auth) {
        try {
          const remoteRows = await listSnapshotSummariesRemote(label);
          labelTaken = remoteRows.some((r) => (r.label || "") === label);
        } catch (e) { console.error("Supabase draft label check failed", e); }
      }
      if (labelTaken) {
        const used = await usedDraftNos();
        let n = (Number.isFinite(draftNumber) && (draftNumber as number) >= 1 ? (draftNumber as number) : 0) + 1;
        while (used.has(n)) n += 1;
        draftNumber = n;
        label = draftLabel(n);
        setDraftNo(n);
        formRef.current = { ...formRef.current, draft_no: n };
        data = formRef.current;
      }
    }
    if (!isActiveSave()) return false;
    const saveData = {
      ...data,
      draft_no: draftNumber,
      auditor: data.auditor || auth || "",
      audited_at: data.final_decision ? (data.audited_at || new Date().toISOString()) : "",
    };
    let savedBaseline: FormData = data;
    if (!data.audited_at && saveData.audited_at) {
      savedBaseline = { ...data, audited_at: saveData.audited_at };
      if (formRef.current === data) formRef.current = savedBaseline;
    }
    // Enforce settlement rules for remainder docs: the parent document carries
    // all VAT/WHT/temp-labour/other deductions for the whole settlement, so
    // this one must not apply them a second time.
    if (saveData.remainder_of === label) {
      if (!silent) showAlert(t("不能将文档链接为自身的剩余部分", "Cannot link a document as a remainder of itself"));
      saveData.remainder_of = "";
    }
    const dataJson = JSON.stringify(saveData);
    let saved = false;
    let savedId: number | null = null;
    let savedRemote = false;
    let saveError = "";
    if (auth) {
      try {
        savedId = await saveSnapshotRemote(label, "", dataJson);
        if (!isActiveSave()) return false;
        savedRemote = true;
        setSynced(true);
        if (!silent) showAlert(`${t("快照已保存并同步", "Snapshot saved & synced")} (${label})`);
        saved = true;
      } catch (e: any) {
        if (!isActiveSave()) return false;
        console.error("saveSnapshotRemote failed", e);
        saveError = e?.message || String(e);
        try {
          savedId = await invoke<number>("save_history", { label, notes: "", dataJson });
          if (!isActiveSave()) return false;
          setSynced(false);
          if (!silent) showAlert(`${t("快照已保存(本地)", "Snapshot saved (local)")} (${label})`);
          saved = true;
        } catch (e2: any) {
          console.error("save_history fallback failed", e2);
          saveError = e2?.message || saveError;
        }
      }
    } else {
      try {
        savedId = await invoke<number>("save_history", { label, notes: "", dataJson });
        if (!isActiveSave()) return false;
        if (!silent) showAlert(`${t("快照已保存", "Snapshot saved")} (${label})`);
        saved = true;
      } catch (e: any) {
        console.error("save_history failed", e);
        saveError = e?.message || String(e);
      }
    }
    if (saved) {
      if (!isActiveSave()) return false;
      // The first save must become the target for subsequent saves. Without
      // this, a serial document refuses to save again ("already exists") and a
      // draft creates a duplicate snapshot every time Save is pressed.
      if (savedId != null) {
        setOverwriteTarget({ id: savedId, label, remote: savedRemote });
      }
      savedFormRef.current = savedBaseline;
      setDocStatus("saved");
      lastSaveErrorRef.current = "";
      invalidateView("suppliers");
      await persistSession();
      try { await invoke("save_config", { data: formRef.current }); } catch {}
      if (!opts?.auto) {
        try { await loadHistoryList(historySearch); } catch (e) { console.error("refresh history after create failed", e); }
        try { await loadSavedDocsIndex(); } catch {}
      } else {
        void loadSavedDocsIndex();
      }
      return true;
    }
    if (!isActiveSave()) return false;
    return fail(`${t("保存失败", "Save failed")}${saveError ? `: ${saveError}` : ""}`);
  };

  // Serialize saves so rapid clicks, autosave and window-close can never race
  // into two concurrent new snapshots. Every caller gets the same queue order.
  const saveSnapshot = (opts?: SaveSnapshotOptions): Promise<boolean> => {
    const requestSeq = snapshotLoadSeqRef.current;
    const run = async (): Promise<boolean> => {
      // A save queued against an earlier document must not start after the
      // user has loaded/created another document.
      if (snapshotLoadSeqRef.current !== requestSeq) return false;
      setSavingOps(n => n + 1);
      try {
        const ok = await saveSnapshotImpl(opts, requestSeq);
        if (ok) setSaveRevision(r => r + 1);
        return ok;
      } finally {
        setSavingOps(n => Math.max(0, n - 1));
      }
    };
    const task = saveQueueRef.current.then(run, run);
    saveQueueRef.current = task.then(() => undefined, () => undefined);
    return task;
  };
  saveSnapshotRef.current = saveSnapshot;

  // Autosave: a short debounce after the last edit. Only real edits to a
  // meaningful document are saved; blank sessions stay blank Drafts. Remote
  // documents wait for the session and never fall back to a local id.
  const AUTOSAVE_DELAY_MS = 1500;
  useEffect(() => {
    if (!authReady) return;
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    if (pendingAction || closeWarning) return;
    const current = formRef.current;
    const target = overwriteTargetRef.current;
    const dirty = savedFormRef.current !== null && current !== savedFormRef.current;
    if (!dirty) return;
    if (!target && !hasDocumentContent(current)) return;
    if (target?.remote && !authUser) return;
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      const latest = formRef.current;
      const latestTarget = overwriteTargetRef.current;
      const stillDirty = savedFormRef.current !== null && latest !== savedFormRef.current;
      if (!stillDirty) return;
      if (!latestTarget && !hasDocumentContent(latest)) return;
      if (latestTarget?.remote && !authUserRef.current) return;
      void saveSnapshotRef.current({ silent: true, auto: true });
    }, AUTOSAVE_DELAY_MS);
    return () => {
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
    };
  }, [data, docStatus, overwriteTarget, authReady, authUser, saveRevision, pendingAction, closeWarning]);

  const handleCloseRequest = async (event: any): Promise<void> => {
    if (destroyingRef.current) return;
    if (closingRef.current) {
      event.preventDefault();
      return;
    }
    closingRef.current = true;
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    try {
      await flushConfigNow();
      const current = formRef.current;
      const target = overwriteTargetRef.current;
      const dirty = savedFormRef.current !== null && current !== savedFormRef.current;
      const needsSave = dirty && (!!target || hasDocumentContent(current));
      if (!needsSave) return;
      const ok = await saveSnapshotRef.current({ silent: true, auto: true });
      if (!ok) {
        event.preventDefault();
        setCloseWarning(lastSaveErrorRef.current || t(
          "文档未能自动保存，请检查后重试。",
          "The document could not be saved automatically. Please check and try again."
        ));
        return;
      }
      const latest = formRef.current;
      const stillDirty = savedFormRef.current !== null && latest !== savedFormRef.current;
      if (stillDirty && (overwriteTargetRef.current || hasDocumentContent(latest))) {
        const ok2 = await saveSnapshotRef.current({ silent: true, auto: true });
        if (!ok2) {
          event.preventDefault();
          setCloseWarning(lastSaveErrorRef.current || t(
            "文档未能自动保存，请检查后重试。",
            "The document could not be saved automatically. Please check and try again."
          ));
          return;
        }
      }
      await flushConfigNow();
    } catch (e: any) {
      event.preventDefault();
      setCloseWarning(e?.message || String(e));
    } finally {
      closingRef.current = false;
    }
  };
  handleCloseRequestRef.current = handleCloseRequest;

  const retryCloseSave = async () => {
    setCloseWarning(null);
    try {
      await flushConfigNow();
      const ok = await saveSnapshotRef.current({ silent: true, auto: true });
      if (!ok) {
        setCloseWarning(lastSaveErrorRef.current || t(
          "文档未能自动保存，请检查后重试。",
          "The document could not be saved automatically. Please check and try again."
        ));
        return;
      }
      await flushConfigNow();
      destroyingRef.current = true;
      await getCurrentWindow().destroy();
    } catch (e: any) {
      destroyingRef.current = false;
      setCloseWarning(e?.message || String(e));
    }
  };

  const discardAndClose = async () => {
    setCloseWarning(null);
    destroyingRef.current = true;
    try {
      await getCurrentWindow().destroy();
    } catch (e) {
      destroyingRef.current = false;
      console.error("destroy window failed", e);
    }
  };

  // Native close is held by the JS listener; only failed/blocked saves prevent
  // the default destroy, so a clean or successfully auto-saved window closes.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    try {
      void getCurrentWindow().onCloseRequested(async (event) => {
        await handleCloseRequestRef.current(event);
      }).then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      }).catch((e) => console.error("onCloseRequested failed", e));
    } catch (e) {
      console.error("close listener setup failed", e);
    }
    return () => {
      disposed = true;
      if (unlisten) unlisten();
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
    };
  }, []);

  const loadSnapshotNow = async (id: number, remote = false, label = "") => {
    // Each explicit load/new-session/import supersedes any older async load.
    // Without this token, a slower cloud/local load can finish last and
    // overwrite the document the user actually switched to.
    const loadSeq = ++snapshotLoadSeqRef.current;
    const isActiveLoad = () => loadSeq === snapshotLoadSeqRef.current;
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    // Close the History browser immediately when a document is chosen; the
    // background pool reconciliation and ETA validation can take a few seconds
    // and must not keep the browser visibly open over the loaded document.
    hideHistoryModal();
    try {
      let dataJson: string;
      if (remote) {
        // A remote id and a local id come from different sequences. Falling
        // back to a local row with the same number would load (and later save
        // over) an unrelated document, so a remote load either succeeds or is
        // reported as failed.
        if (!authUser) {
          if (!isActiveLoad()) return;
          showAlert(t("会话已失效，无法加载云端快照", "Your session has expired; the cloud snapshot could not be loaded"));
          hideHistoryModal();
          return;
        }
        try {
          dataJson = await loadSnapshotRemote(id);
        } catch (e: any) {
          if (!isActiveLoad()) return;
          console.error("loadSnapshotRemote failed", e);
          showAlert(`${t("加载失败", "Load failed")}: ${e?.message || e}`);
          hideHistoryModal();
          return;
        }
      } else {
        dataJson = await invoke<string>("load_history", { id });
      }
      if (!isActiveLoad()) return;
      const parsed = withNormalizedImportEntries(JSON.parse(dataJson));
      if (!parsed.import_costs && (parsed.import_cost_1 !== undefined)) {
        parsed.import_costs = [
          { name: parsed.import_cost_1_label || "Foreign Cost", amount: parsed.import_cost_1 || "0.00" },
          { name: parsed.import_cost_2_label || "Domestic Cost", amount: parsed.import_cost_2 || "0.00" },
          { name: parsed.import_cost_3_label || "Nafeza Paper", amount: parsed.import_cost_3 || "0.00" },
        ];
      }
      if (!parsed.import_costs) parsed.import_costs = [...DEFAULT_FORM.import_costs];
      if (!parsed.check_form_4_6) parsed.check_form_4_6 = false;
      if (!parsed.seller_tax_ids) parsed.seller_tax_ids = [];
      if (parsed.val_1D_reduces_vat === undefined) parsed.val_1D_reduces_vat = true;
      if (!parsed.final_decision) parsed.final_decision = "";
      if (!parsed.conditional_reason) parsed.conditional_reason = "";
      if (!parsed.reject_reason) parsed.reject_reason = "";
      if (!parsed.checklist) {
        parsed.checklist = {};
        for (const k of ["check_cover","check_invoices","check_company_name","check_wht_cert","check_sad","check_import_invoice","check_bill_lading","check_packing_list","check_cert_origin","check_nafeza","check_form_4_6"]) {
          if (parsed[k]) parsed.checklist[k] = { s: "pass" };
        }
      }
      if (!parsed.auditor) parsed.auditor = "";
      if (!parsed.audited_at) parsed.audited_at = "";
      if (parsed.paid !== true) parsed.paid = false;
      if (!parsed.paid_at) parsed.paid_at = "";
      if (!parsed.paid_by) parsed.paid_by = "";
      if (parsed.payment_exchange_rate === undefined) parsed.payment_exchange_rate = "";
      formRef.current = parsed;
      savedFormRef.current = parsed;
      setDocStatus("saved");
      // A loaded snapshot becomes the save target: pressing Save updates this
      // snapshot in place instead of creating a new one. Keep the source (local
      // vs cloud) with it — the two id sequences are independent.
      const targetLabel = label || historyList.find(h => h.id === id && h.remote === remote)?.label || parsed.doc_serial || "";
      setOverwriteTarget({ id, label: targetLabel, remote });
      setTab(parsed.doc_type === "import" ? "import" : "bank");
      etaValidateSeqRef.current += 1;
      setEtaResult(null);
      setEtaValidating(false);
      setShowEtaResult(false);
      setResultSearch("");
      setDraftNo((parsed.doc_serial ? null : snapshotDraftNo(parsed)));
      await recalc(parsed);
      if (!isActiveLoad()) return;
      await reconcilePillsFromPool(targetLabel, isActiveLoad);
      if (!isActiveLoad()) return;
      await restoreClaimsFromDocument(isActiveLoad);
      if (!isActiveLoad()) return;
      await autoValidateAttachedInvoices(isActiveLoad);
      if (!isActiveLoad()) return;
      // Whatever the load auto-reconciled (pool claims, draft numbering) is the
      // baseline, so a freshly loaded document is never considered "unsaved".
      savedFormRef.current = formRef.current;
      await persistSession();
      if (!isActiveLoad()) return;
      try { await invoke("save_config", { data: formRef.current }); } catch {}
    } catch (e) {
      console.error("loadSnapshot failed", e);
    }
    hideHistoryModal();
  };

  // Loading a different document replaces the current one: warn if it has
  // unsaved changes first. `remote` must travel with the id so a cloud row is
  // never mistaken for a local row with the same numeric id.
  const loadSnapshot = (id: number, remote = false, label = "") => {
    guardUnsaved(() => { void loadSnapshotNow(id, remote, label); });
  };

  const historySearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onHistorySearch = (v: string) => {
    setHistorySearch(v);
    if (historySearchTimer.current) clearTimeout(historySearchTimer.current);
    historySearchTimer.current = setTimeout(() => {
      if (historyTab === "trash") void loadTrashList(v);
      else void loadHistoryList(v);
    }, 300);
  };

  const requestSnapshotDeletion = async (id: number) => {
    try {
      await requestDeleteSnapshot(id);
      showAlert(t("删除请求已提交，等待管理员确认", "Delete request submitted, awaiting admin approval"));
    } catch (e: any) {
      showAlert(`${t("请求失败", "Request failed")}: ${e.message || e}`);
    }
    loadHistoryList(historySearch);
  };

  // If the open document's snapshot is moved to Trash or purged, it is no
  // longer a saved target. Detach it so later autosaves create a fresh
  // snapshot instead of silently editing a trashed/deleted row.
  const detachOpenSnapshotTarget = (id: number, remote: boolean) => {
    const currentTarget = overwriteTargetRef.current;
    if (!currentTarget) return;
    if (Number(currentTarget.id) !== Number(id) || (currentTarget.remote === true) !== remote) return;
    // Invalidate any queued/in-flight save targeting the trashed snapshot so it
    // cannot restore that target after detaching.
    snapshotLoadSeqRef.current += 1;
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    setOverwriteTarget(null);
    setDocStatus("draft");
    void persistSession();
  };

  // Non-destructive delete: the snapshot keeps its full payload in Trash.
  const moveSnapshotToTrash = async (id: number, remote: boolean, label: string) => {
    if (remote) {
      if (!authUser) {
        showAlert(t("会话已失效，无法移动云端快照", "Your session has expired; the cloud snapshot could not be moved to Trash"));
        return;
      }
      try {
        await trashSnapshotRemote(id);
      } catch (e: any) {
        console.error("trashSnapshotRemote failed", e);
        showAlert(`${t("移入回收站失败", "Move to Trash failed")}: ${e.message || e}`);
        return;
      }
    } else {
      try {
        await invoke("trash_history", { id, deletedBy: authUser || "local" });
      } catch (e: any) {
        showAlert(`${t("移入回收站失败", "Move to Trash failed")}: ${e.message || e}`);
        return;
      }
    }
    detachOpenSnapshotTarget(id, remote);
    setTrashToast({ id, remote, label });
    loadHistoryList(historySearch);
    if (historyTab === "trash") void loadTrashList(historySearch);
  };

  const approveDelete = async (id: number, label: string) => {
    try {
      await approveDeleteSnapshot(id);
      detachOpenSnapshotTarget(id, true);
      setTrashToast({ id, remote: true, label });
    } catch (e: any) {
      showAlert(`${t("批准失败", "Approval failed")}: ${e.message || e}`);
    }
    loadHistoryList(historySearch);
  };

  const restoreSnapshotEntry = async (id: number, remote: boolean, label: string) => {
    if (remote) {
      if (!authUser) {
        showAlert(t("会话已失效，无法恢复云端快照", "Your session has expired; the cloud snapshot could not be restored"));
        return;
      }
      try {
        await restoreSnapshotRemote(id);
      } catch (e: any) {
        showAlert(`${t("恢复失败", "Restore failed")}: ${e.message || e}`);
        return;
      }
    } else {
      try {
        await invoke("restore_history", { id });
      } catch (e: any) {
        showAlert(`${t("恢复失败", "Restore failed")}: ${e.message || e}`);
        return;
      }
    }
    showAlert(`${t("快照已恢复", "Snapshot restored")} (${label || `#${id}`})`);
    loadHistoryList(historySearch);
    void loadTrashList(historySearch);
  };

  const purgeSnapshotEntry = async (id: number, remote: boolean) => {
    if (remote) {
      if (!authUser) {
        showAlert(t("会话已失效，无法永久删除云端快照", "Your session has expired; the cloud snapshot could not be permanently deleted"));
        return;
      }
      try {
        await purgeSnapshotRemote(id);
      } catch (e: any) {
        showAlert(`${t("永久删除失败", "Permanent delete failed")}: ${e.message || e}`);
        return;
      }
    } else {
      try {
        await invoke("purge_history", { id });
      } catch (e: any) {
        showAlert(`${t("永久删除失败", "Permanent delete failed")}: ${e.message || e}`);
        return;
      }
    }
    detachOpenSnapshotTarget(id, remote);
    showAlert(t("快照已永久删除", "Snapshot permanently deleted"));
    void loadTrashList(historySearch);
    loadHistoryList(historySearch);
  };

  const undoTrashMove = () => {
    const toast = trashToast;
    if (!toast) return;
    setTrashToast(null);
    void restoreSnapshotEntry(toast.id, toast.remote, toast.label);
  };

  // Non-destructive: keep the form consistent with the pool by showing a pill on
  // any service whose name references an invoice already marked "used" in the pool
  // and owned by this document (or unowned). It never changes pool status, so
  // invoices stay used across documents. It also clears an old false pill when
  // the invoice is actually owned by another saved document.
  const reconcilePillsFromPool = async (snapshotLabel = "", isActive?: () => boolean) => {
    try {
      const doc = formRef.current;
      const entries = doc.import_entries ?? [];
      const list = await invoke<any[]>("list_invoice_pool_summary");
      if (isActive && !isActive()) return;
      const used = list.filter((p: any) => p.status === 'used');
      if (used.length === 0) return;
      // A saved document's serial is its identity in the pool. Older claims may
      // still carry the saved snapshot label or draft label instead, so accept
      // every label this document has legitimately used.
      const ownLabels = new Set<string>();
      for (const candidate of [doc.doc_serial, snapshotLabel]) {
        const s = String(candidate || "").trim();
        if (s) ownLabels.add(s);
      }
      if (doc.draft_no) ownLabels.add(draftLabel(doc.draft_no));
      if (ownLabels.size === 0) ownLabels.add(draftLabel(doc.draft_no));
      const sameSeller = (e: any, p: any) => {
        const es = String(e.seller_tax_id || "").trim();
        const ps = String(p.seller_tax_id || "").trim();
        return !es || !ps || es === ps;
      };
      const poolRowForEntry = (e: any) => {
        const uuid = String(e.attached_uuid || "").trim().toUpperCase();
        if (uuid) {
          const byUuid = used.find(p => String(p.uuid || "").trim().toUpperCase() === uuid);
          if (byUuid) return byUuid;
        }
        const invoiceNo = String(e.attached_invoice || "").trim();
        if (!invoiceNo) return undefined;
        return used.find((p: any) =>
          String(p.invoice_id || "").trim() === invoiceNo && sameSeller(e, p));
      };
      const ownedByThisDocument = (p: any) => {
        const owner = String(p.used_by_label || "").trim();
        return !owner || ownLabels.has(owner);
      };
      let changed = false;
      const updated = entries.map((e: any) => {
        if (!e) return e;
        const attached = !!(e.attached_invoice || e.attached_uuid);
        if (attached) {
          const row = poolRowForEntry(e);
          if (!row) return e;
          const owner = String(row.used_by_label || "").trim();
          // Newer attachments intentionally use the same canonical service name
          // as typed rows ("SELLER TAX ID: ...") and omit the invoice number.
          // That format is authoritative; never detach it just because the
          // claim carries an older document label or draft label.
          const canonicalName = providerCodeCanonicalServiceName(row.seller_name, row.seller_tax_id, "").trim();
          const normalizeServiceName = (s: string) => s.trim().replace(/\s+/g, " ").toUpperCase();
          const hasCanonicalName = !!canonicalName &&
            normalizeServiceName(String(e.service_name || "")) === normalizeServiceName(canonicalName);
          const exactUuidMatch = !!String(row.uuid || "").trim() &&
            String(e.attached_uuid || "").trim().toUpperCase() === String(row.uuid || "").trim().toUpperCase();
          // Existing false attachment: the pool row belongs to another saved
          // document and this is only a weak legacy service-name match with no
          // canonical-name or exact-UUID proof. Detach the pill but keep the
          // legitimate expense line intact.
          if (
            owner &&
            !ownLabels.has(owner) &&
            e.service_name &&
            !serviceNameContainsInvoice(e.service_name, row.invoice_id) &&
            !hasCanonicalName &&
            !(exactUuidMatch && !canonicalName)
          ) {
            changed = true;
            const cleared = { ...e };
            delete cleared.attached_invoice;
            delete cleared.attached_uuid;
            return cleared;
          }
          // Repair a stale hidden seller with the claimed invoice's real one.
          const poolSeller = String(row.seller_tax_id || "").trim();
          if (poolSeller && String(e.seller_tax_id || "").trim() !== poolSeller) {
            changed = true;
            return { ...e, seller_tax_id: poolSeller };
          }
          return e;
        }
        if (!e.service_name) return e;
        // Match by invoice id AND seller tax id (ids repeat across suppliers),
        // and record the pool row's uuid so the claim stays exact.
        const match = used.find((p: any) => {
          if (!ownedByThisDocument(p)) return false;
          if (!serviceNameContainsInvoice(e.service_name, p.invoice_id)) return false;
          return sameSeller(e, p);
        });
        if (match) {
          changed = true;
          // Attach and repair the hidden seller with the claimed invoice's
          // authoritative one, so suppliers overview never mis-attributes.
          return {
            ...e,
            attached_invoice: match.invoice_id,
            attached_uuid: match.uuid || "",
            seller_tax_id: match.seller_tax_id || e.seller_tax_id || "",
          };
        }
        return e;
      });
      if (changed && (!isActive || isActive())) {
        formRef.current = { ...formRef.current, import_entries: updated };
        await recalc(formRef.current);
      }
    } catch {}
  };

  // The document is the source of truth for claims. When a pool is wiped or a
  // sync is lost, the pool may show "available" invoices that this document
  // already references. This re-asserts those claims in the local pool and in
  // Supabase so they never have to be manually reclaimed after a restore.
  // Entries created after v0.3.30 carry attached_uuid and match exactly; legacy
  // entries match by (invoice_id, seller_tax_id). A restore must never take an
  // invoice claimed by a different document: those rows are skipped (the
  // document still references them, but the claim conflict is left for the user
  // to resolve rather than silently stolen).
  const canRestoreClaim = (row: any, serial: string): boolean => {
    if (!row || !poolRowUsable(row)) return false;
    if (row.status !== "used") return true;
    const owner = String(row.used_by_label || "").trim();
    return !owner || owner === serial;
  };

  const poolRowForRestore = (rows: any[] | undefined, serial: string): any | undefined => {
    if (!rows || rows.length === 0) return undefined;
    const claimable = rows.filter((r: any) => canRestoreClaim(r, serial));
    if (claimable.length === 0) return undefined;
    const bySerial = claimable.find((r: any) => r.status === "used" && String(r.used_by_label || "").trim() === serial);
    if (bySerial) return bySerial;
    const available = claimable.find((r: any) => r.status !== "used" || !String(r.used_by_label || "").trim());
    return available || claimable[0];
  };

  const buildRestoreKey = (invoiceNo: string | undefined, sellerTaxId: string | undefined, uuid: string | undefined): string | null => {
    if (uuid) return `u:${uuid}`;
    if (invoiceNo) return `c:${invoiceNo}||${sellerTaxId || ""}`;
    return null;
  };

  const restoreKeysForDocument = (doc: any): Set<string> => {
    const keys = new Set<string>();
    if (isImportDocument(doc)) {
      (doc?.import_entries || []).forEach((e: any) => {
        const k = buildRestoreKey(e?.attached_invoice, e?.seller_tax_id, e?.attached_uuid);
        if (k) keys.add(k);
      });
    } else {
      (doc?.invoices || []).forEach((inv: any) => {
        const k = buildRestoreKey(inv?.invoice_no, inv?.seller_tax_id, inv?.attached_uuid);
        if (k) keys.add(k);
      });
    }
    return keys;
  };

  const buildRestorePoolMaps = (list: any[]) => {
    const byUuid = new Map<string, any>();
    const byComposite = new Map<string, any[]>();
    for (const p of list as any[]) {
      if (p.uuid) byUuid.set(`u:${p.uuid}`, p);
      const k = `c:${p.invoice_id}||${p.seller_tax_id || ""}`;
      if (!byComposite.has(k)) byComposite.set(k, []);
      byComposite.get(k)!.push(p);
    }
    return { byUuid, byComposite };
  };

  const resolveRestoreRows = (keys: string[], list: any[], serial: string): any[] => {
    const { byUuid, byComposite } = buildRestorePoolMaps(list);
    const out: any[] = [];
    for (const k of keys) {
      if (k.startsWith("u:")) {
        const p = byUuid.get(k);
        if (p && canRestoreClaim(p, serial) && !out.some((o: any) => o.id === p.id)) out.push(p);
      } else {
        const rows = byComposite.get(k);
        const p = poolRowForRestore(rows, serial);
        if (p && !out.some((o: any) => o.id === p.id)) out.push(p);
      }
    }
    return out;
  };

  // Re-check a claim in the cloud before writing it locally. The local pool can
  // be stale; a conditional claim prevents a restore from overwriting another
  // document's claim. If the cloud cannot be reached, keep the local claim and
  // let the next sync reconcile it. `remoteConfirmed` lists rows the cloud
  // accepted so their just-enqueued pending claim can be acknowledged at once.
  const claimRestoreRows = async (
    rows: any[],
    serial: string,
  ): Promise<{ rows: any[]; remoteConfirmed: Set<string> }> => {
    if (!authUser || rows.length === 0) return { rows, remoteConfirmed: new Set() };
    const allowed: any[] = [];
    const remoteConfirmed = new Set<string>();
    for (const p of rows) {
      if (!p?.uuid) { allowed.push(p); continue; }
      // Already claimed by this document: nothing to re-check.
      if (p.status === "used" && String(p.used_by_label || "").trim() === serial) {
        allowed.push(p);
        continue;
      }
      try {
        const outcome = await claimPoolInvoiceRemote(p.uuid, serial);
        if (outcome === "conflict") {
          console.warn("restore claim skipped: cloud row is owned by another document", p.uuid, serial);
        } else {
          allowed.push(p);
          if (outcome === "claimed") remoteConfirmed.add(p.uuid);
        }
      } catch (e) {
        console.error("restore claim remote check failed", p.uuid, e);
        allowed.push(p);
      }
    }
    return { rows: allowed, remoteConfirmed };
  };

  const ackPendingPoolClaimLabel = async (uuid: string, label: string): Promise<void> => {
    try { await invoke("ack_pool_claim_label", { uuid, usedByLabel: label }); } catch {}
  };

  const restoreClaimsFromDocument = async (isActive?: () => boolean): Promise<number> => {
    await ensureDraftNo();
    if (isActive && !isActive()) return 0;
    // ensureDraftNo() may assign and store a fresh draft_no on a new form
    // object; read the form afterwards so the claim label matches it.
    const form = formRef.current;
    const serial = ((form.doc_serial) || draftLabel(form.draft_no ?? draftNo)).trim();
    const keys = restoreKeysForDocument(form);
    if (keys.size === 0) return 0;
    let list: any[] = [];
    try { list = await invoke<any[]>("list_invoice_pool_summary"); } catch { return 0; }
    if (isActive && !isActive()) return 0;
    const claim = await claimRestoreRows(resolveRestoreRows([...keys], list, serial), serial);
    if (isActive && !isActive()) return 0;
    const toClaim = claim.rows;
    if (toClaim.length === 0) return 0;
    try {
      await invoke("mark_pool_invoices_used", { ids: toClaim.map((p: any) => p.id), snapshotId: 0, snapshotLabel: serial });
    } catch {}
    for (const uuid of claim.remoteConfirmed) await ackPendingPoolClaimLabel(uuid, serial);
    try { await loadPool(); } catch {}
    return toClaim.length;
  };

  // Bulk re-assert claims across every saved document (local + remote) so that
  // claims and their serial indicators survive a pool wipe, a fresh install, or
  // a sync failure. Scans all snapshots, extracts invoice references + serial,
  // and marks those invoices used in the local pool and in Supabase.
  const restoreAllClaims = async (): Promise<number> => {
    let claimed = 0;
    let scanned = 0;
    let docs: { serial: string; keys: Set<string> }[] = [];
    // Local snapshots
    try {
      const local = await invoke<HistoryEntry[]>("list_history", { search: "" });
      for (const h of local) {
        try {
          const json = await invoke<string>("load_history", { id: h.id });
          const parsed = JSON.parse(json);
          const serial = ((parsed.doc_serial) || h.label || "draft").trim();
          const keys = restoreKeysForDocument(parsed);
          if (keys.size > 0) docs.push({ serial, keys });
        } catch (e) { console.error("parse local snapshot failed", h.id, e); }
      }
    } catch (e) { console.error("list_history failed in restoreAllClaims", e); }
    // Remote snapshots
    if (authUser) {
      try {
        const remote = await listSnapshotsRemote("");
        for (const r of remote) {
          try {
            const parsed = JSON.parse(r.data_json || "{}");
            const serial = ((parsed.doc_serial) || r.label || "draft").trim();
            const keys = restoreKeysForDocument(parsed);
            if (keys.size > 0) docs.push({ serial, keys });
          } catch (e) { console.error("parse remote snapshot failed", r.id, e); }
        }
      } catch (e) { console.error("listSnapshotsRemote failed in restoreAllClaims", e); }
    }
    if (docs.length === 0) return 0;
    // Make sure the local pool is up to date first so claims can target
    // invoices that exist in the cloud but not yet in local SQLite.
    try { await syncPoolRemote({ force: true }); } catch {}
    let list: any[] = [];
    try { list = await invoke<any[]>("list_invoice_pool_summary"); } catch { return 0; }
    for (const doc of docs) {
      const claim = await claimRestoreRows(resolveRestoreRows([...doc.keys], list, doc.serial), doc.serial);
      const toClaim = claim.rows;
      if (toClaim.length === 0) continue;
      scanned += toClaim.length;
      try {
        await invoke("mark_pool_invoices_used", { ids: toClaim.map((p: any) => p.id), snapshotId: 0, snapshotLabel: doc.serial });
        for (const uuid of claim.remoteConfirmed) await ackPendingPoolClaimLabel(uuid, doc.serial);
        // Keep the in-memory pool snapshot current so a later document in this
        // loop cannot claim the same invoice before the pull refresh.
        for (const p of toClaim) {
          p.status = "used";
          p.used_by_label = doc.serial;
        }
      } catch {}
      claimed += toClaim.length;
    }
    try { await loadPool(); } catch {}
    return claimed;
  };

  // Persistent local outbox drain. Imports commit to SQLite immediately and
  // queue each changed uuid in `pool_upload_queue`; this worker pushes those
  // rows to Supabase in compact, concurrency-limited batches without blocking
  // the UI. A failed pass stays queued and retries automatically with backoff.
  const poolUploadDrainPromiseRef = useRef<Promise<boolean> | null>(null);
  const poolUploadRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drainPoolUploadQueue = (): Promise<boolean> => {
    if (poolUploadDrainPromiseRef.current) return poolUploadDrainPromiseRef.current;
    if (!authUser || !dbReady) return Promise.resolve(false);
    const run = (async (): Promise<boolean> => {
      try {
        const compact = await ensureCompactPoolColumns();
        const total = await invoke<number>("pending_pool_upload_count");
        if (total <= 0) {
          setPoolUploadProgress(null);
          return true;
        }
        setPoolUploadProgress({ done: 0, total });
        let done = 0;
        while (true) {
          const pending = await invoke<{ version: number; invoice: any }[]>("pending_pool_uploads", {
            limit: compact ? 250 : 40,
            includeRawXml: !compact,
          });
          if (!pending || pending.length === 0) break;
          const rows = pending.map(({ invoice: r }) => ({
            ...r,
            lines_json: r.lines_json || "[]",
            raw_xml: r.raw_xml || "",
            exchange_rate: r.exchange_rate || 0,
            doc_kind: r.doc_kind || "I",
            references_json: r.references_json || "[]",
          }));
          try {
            await upsertPoolInvoicesRemote(rows as any, {
              onProgress: (batchDone, batchTotal) => {
                const approx = done + (batchTotal > 0 ? Math.round((batchDone / batchTotal) * rows.length) : 0);
                setPoolUploadProgress({ done: Math.min(total, approx), total });
              },
            });
            await invoke("ack_pool_uploads", {
              refs: pending.map((p) => ({ uuid: p.invoice.uuid, version: p.version })),
            });
            done += pending.length;
            setPoolUploadProgress({ done: Math.min(total, done), total });
          } catch (e: any) {
            await invoke("fail_pool_uploads", {
              failures: pending.map((p) => ({
                uuid: p.invoice.uuid,
                error: String(e?.message || e || "upload failed"),
              })),
            }).catch(() => {});
            throw e;
          }
        }
        setPoolUploadProgress(null);
        if (poolUploadRetryRef.current) {
          clearTimeout(poolUploadRetryRef.current);
          poolUploadRetryRef.current = null;
        }
        setPoolSyncInfo((prev) => ({ ...prev, ok: true, error: undefined }));
        if (showPoolRef.current) void refreshPoolList();
        return true;
      } catch (e: any) {
        console.error("pool outbox upload failed", e);
        setPoolUploadProgress(null);
        setPoolSyncInfo((prev) => ({ ...prev, ok: false, error: `upload: ${e?.message || e}` }));
        if (!poolUploadRetryRef.current) {
          poolUploadRetryRef.current = setTimeout(() => {
            poolUploadRetryRef.current = null;
            void drainPoolUploadQueue();
          }, 15000);
        }
        return false;
      }
    })();
    poolUploadDrainPromiseRef.current = run.finally(() => { poolUploadDrainPromiseRef.current = null; });
    return poolUploadDrainPromiseRef.current;
  };

  // Deliver local claims that were not confirmed by an immediate conditional
  // cloud update (offline/logged-out attach, upload race, transient error).
  // Claims stay guarded on the cloud side, so a stale device never steals a
  // document's claim. A missing cloud row remains queued until the upload
  // outbox creates it; a conflicting owner clears only the pending entry.
  const drainPendingPoolClaims = async (): Promise<{ ok: boolean; pushed: number; error?: string }> => {
    if (!authUser || !dbReady) return { ok: true, pushed: 0 };
    let pushed = 0;
    try {
      while (true) {
        const pending = await invoke<{ uuid: string; version: number; used_by_label: string }[]>(
          "pending_pool_claims",
          { limit: 500 },
        );
        if (!pending || pending.length === 0) break;
        const ackRefs: { uuid: string; version: number }[] = [];
        let missing = 0;
        for (const c of pending) {
          const label = String(c.used_by_label || "").trim();
          if (!label) {
            ackRefs.push({ uuid: c.uuid, version: c.version });
            continue;
          }
          const outcome = await claimPoolInvoiceRemote(c.uuid, label);
          if (outcome === "missing") {
            missing += 1;
            continue;
          }
          if (outcome === "claimed") pushed += 1;
          ackRefs.push({ uuid: c.uuid, version: c.version });
        }
        if (ackRefs.length > 0) {
          await invoke("ack_pool_claims", { refs: ackRefs });
        }
        // Resolved rows were removed above. Stop instead of spinning on rows
        // whose cloud copy has not arrived yet.
        if (ackRefs.length === 0 || missing > 0) break;
      }
      return { ok: true, pushed };
    } catch (e: any) {
      console.error("pending pool claim upload failed", e);
      return { ok: false, pushed, error: `claim: ${e?.message || e}` };
    }
  };

  // Push claim-label changes queued by a saved-document rename. Runs before
  // the pull so an offline rename does not get reverted to the old serial.
  const drainPendingPoolRelabels = async (): Promise<{ ok: boolean; pushed: number; error?: string }> => {
    if (!authUser || !dbReady) return { ok: true, pushed: 0 };
    let pushed = 0;
    try {
      while (true) {
        const pending = await invoke<{ uuid: string; old_label: string; new_label: string }[]>(
          "pending_pool_relabels",
          { limit: 500 },
        );
        if (!pending || pending.length === 0) break;
        const ackRefs: { uuid: string; newLabel: string }[] = [];
        for (const r of pending) {
          try {
            await relabelPoolClaimRemote(r.uuid, r.old_label, r.new_label);
            ackRefs.push({ uuid: r.uuid, newLabel: r.new_label });
            pushed += 1;
          } catch (e: any) {
            console.error("pending pool relabel failed", r.uuid, e);
            return { ok: false, pushed, error: `relabel: ${e?.message || e}` };
          }
        }
        for (const a of ackRefs) await invoke("ack_pool_relabel", a);
        if (ackRefs.length < pending.length) break;
      }
      return { ok: true, pushed };
    } catch (e: any) {
      console.error("pending pool relabel drain failed", e);
      return { ok: false, pushed, error: `relabel: ${e?.message || e}` };
    }
  };

  // Bidirectional pool sync: pull the cloud pool into local SQLite AND push any
  // local-only invoices up to Supabase. Runs on login/session-restore and when
  // the pool modal opens, so invoices imported on one device (even while logged
  // out) eventually reach every other device.
  // Bidirectional pool sync. Claim state is STICKY: a "used" claim (with
  // serial) is never downgraded by stale "available" local state from another
  // device. Local-only invoices are pushed up, and a local claim is pushed only
  // onto a cloud row that is still available. An explicit unclaim is retried
  // conditionally via `pendingPoolUnclaimsRef`. The pull then brings the
  // authoritative cloud state (including every claim) down to local SQLite,
  // converging every device to the full union without stealing claims.
  const syncPoolRemote = async (opts?: { force?: boolean }): Promise<void> => {
    if (poolSyncInFlight.current) return;
    const force = opts?.force === true;
    // The cloud is contacted at most once per POOL_SYNC_MIN_MS unless a caller
    // forces it (login, a local mutation, or the explicit "Sync Now" button).
    if (!force && Date.now() - poolLastSyncRef.current < POOL_SYNC_MIN_MS) return;
    poolSyncInFlight.current = true;
    let finishSync!: () => void;
    const syncDone = new Promise<void>((resolve) => { finishSync = resolve; });
    poolSyncPromiseRef.current = syncDone;
    poolLastSyncRef.current = Date.now();
    const info: { ok: boolean; local: number; cloud: number; pushed: number; pulled: number; error?: string } = { ok: true, local: 0, cloud: 0, pushed: 0, pulled: 0 };
    if (!authUser) {
      info.error = "not logged in (authUser null)";
      info.ok = false;
      setPoolSyncInfo(info);
      poolSyncInFlight.current = false;
      if (poolSyncPromiseRef.current === syncDone) poolSyncPromiseRef.current = null;
      finishSync();
      return;
    }
    try {
      // Push locally queued imports/edits first so the metadata pull below sees
      // them as cloud rows instead of treating them as local-only duplicates.
      await drainPoolUploadQueue();
      const relabelDrain = await drainPendingPoolRelabels();
      if (!relabelDrain.ok) {
        info.error = relabelDrain.error || "claim relabel failed";
        return;
      }
      const claimDrain = await drainPendingPoolClaims();
      if (!claimDrain.ok) {
        info.error = claimDrain.error || "claim upload failed";
        return;
      }
      info.pushed += claimDrain.pushed;
      // 0) Retry explicit local unclaims first. They are conditional on the
      //    label that owned the claim, so a newer claim from another device is
      //    never cleared. Rows whose retry still fails are excluded from the
      //    pull below, otherwise the pull would undo the local unclaim.
      const pendingUnclaims = { ...pendingPoolUnclaimsRef.current };
      const unclaimBlocked = new Set<string>();
      if (Object.keys(pendingUnclaims).length > 0) {
        for (const [uuid, expectedOwner] of Object.entries(pendingUnclaims)) {
          try {
            const result = await releasePoolInvoiceRemote(uuid, expectedOwner);
            if (result.outcome === "other_owner") {
              console.warn("pending pool unclaim superseded by another owner", uuid, result.owner);
              const owner = String(result.owner || "").trim();
              try {
                const rows = await invoke<any[]>("get_pool_invoices_by_uuids", { uuids: [uuid] });
                const localRow = (Array.isArray(rows) ? rows : []).find(
                  (x: any) => String(x?.uuid || "").trim().toUpperCase() === uuid.trim().toUpperCase(),
                );
                if (localRow?.id != null) {
                  await invoke("mark_pool_invoice_used", { id: localRow.id, snapshotId: 0, snapshotLabel: owner });
                  await invoke("ack_pool_claim_label", { uuid, usedByLabel: owner });
                }
              } catch (restoreErr) {
                console.error("restore pending-unclaim owner failed", uuid, restoreErr);
              }
            }
            clearPendingPoolUnclaim(uuid, expectedOwner);
          } catch (e) {
            console.error("pending pool unclaim failed", uuid, e);
            unclaimBlocked.add(uuid);
            info.error = `unclaim: ${(e as any)?.message || e}`;
          }
        }
      }
      // Incremental sync is additive: detect the delta schema once. Without
      // the migration (or before the first baseline cursor exists) the proven
      // full reconciliation below runs exactly as before.
      let deltaReady = false;
      let storedCursor: number | null = null;
      let baselineCursor: number | null = null;
      if (authUser && dbReady) {
        deltaReady = await ensurePoolDeltaSchema();
        if (deltaReady) {
          storedCursor = await invoke<number | null>("get_pool_sync_cursor");
          const serverCursor = await poolRemoteDeltaCursor();
          if (storedCursor !== null && storedCursor !== undefined && storedCursor <= serverCursor) {
            // Delta path: only fetch change events after the last applied
            // cursor, plus drain local outboxes above. No whole-pool metadata
            // scan is issued on every sync.
            let cursor = storedCursor;
            let pulledCount = 0;
            info.local = await invoke<number>("count_pool_invoices");
            // Retry local delete requests that never reached the cloud. Unlike
            // the legacy path this does not need the whole remote metadata map.
            const deleteRequests = await invoke<any[]>("list_pool_delete_requests");
            for (const d of deleteRequests) {
              if (!d?.uuid || isPoolDeletedRow(d) || !d.delete_requested_at) continue;
              try {
                await requestPoolDeleteRemote(d.uuid);
                info.pushed += 1;
              } catch (e: any) {
                console.error("retry pool delete request failed", d.uuid, e);
                unclaimBlocked.add(d.uuid);
                info.error = `delete request: ${e?.message || e}`;
              }
            }
            while (true) {
              const events = await listPoolRemoteDelta(cursor, 500);
              if (events.length === 0) break;
              // A UUID whose local unclaim/delete retry is still blocked must
              // not be overwritten by an older cloud event. Stop just before
              // the first blocked event so its seq is retried next sync.
              const firstBlocked = events.findIndex((ev) => unclaimBlocked.has(ev.uuid.trim()));
              if (firstBlocked === 0) break;
              const usable = firstBlocked > 0 ? events.slice(0, firstBlocked) : events;
              const lastSeq = usable[usable.length - 1].seq;
              const latest = new Map<string, { op: string; uuid: string }>();
              for (const ev of usable) {
                const u = ev.uuid.trim();
                if (!u) continue;
                latest.set(u, { op: ev.op, uuid: u });
              }
              // Always apply the events of one UUID in their final order:
              // hard-delete (or upsert) based on the latest operation in range.
              for (const item of latest.values()) {
                if (item.op !== "delete") continue;
                try {
                  await invoke("delete_pool_invoice_by_uuid", { uuid: item.uuid });
                  pulledCount += 1;
                } catch (e) {
                  console.error("apply pool delta delete failed", item.uuid, e);
                  throw e;
                }
              }
              const upsertUuids = [...latest.values()].filter((x) => x.op === "upsert").map((x) => x.uuid);
              let fetched: any[] = [];
              if (upsertUuids.length > 0) fetched = await listPoolRemoteByIds(upsertUuids);
              if (fetched.length > 0) {
                const tombstones = fetched.filter(isPoolDeletedRow);
                if (tombstones.length > 0) {
                  const localNow = await invoke<any[]>("list_invoice_pool_summary");
                  const localByUuid = new Map(localNow.map((l: any) => [l.uuid, l]));
                  for (const r of tombstones) {
                    const direct = r.uuid ? localByUuid.get(r.uuid) : undefined;
                    const locals = direct
                      ? [direct]
                      : localNow.filter((l: any) =>
                          (isSyntheticPoolUuid(l.uuid) || isSyntheticPoolUuid(r.uuid)) &&
                          l.invoice_id === r.invoice_id &&
                          (l.seller_tax_id || "") === (r.seller_tax_id || "")
                        );
                    for (const local of locals) {
                      try { await invoke("delete_pool_invoice", { id: local.id }); }
                      catch (e) { console.error("delete tombstoned pool invoice failed", r.uuid, e); throw e; }
                    }
                    pulledCount += 1;
                  }
                }
                const mapped = fetched.filter((r: any) => !isPoolDeletedRow(r)).map((r: any) => ({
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
                  raw_xml: r.raw_xml || "",
                  file_name: r.file_name || "",
                  ...(r.doc_status ? { doc_status: r.doc_status } : {}),
                  ...(r.credit_target_uuid !== undefined && r.credit_target_uuid !== null
                    ? { credit_target_uuid: String(r.credit_target_uuid) }
                    : {}),
                  exchange_rate: r.exchange_rate || 0,
                  doc_kind: r.doc_kind || "",
                  references_json: r.references_json || "",
                  status: r.status || "available",
                  used_by_snapshot_id: null,
                  used_by_label: r.used_by_label || "",
                  delete_requested_at: r.delete_requested_at || null,
                  delete_requested_by: r.delete_requested_by || "",
                  created_at: r.created_at || new Date().toISOString(),
                }));
                const PAGE = 100;
                for (let i = 0; i < mapped.length; i += PAGE) {
                  const chunk = mapped.slice(i, i + PAGE);
                  try {
                    await invoke("sync_pool_from_remote_batch", { invoices: chunk });
                    pulledCount += chunk.length;
                  } catch (e) {
                    console.error("pool delta apply failed", e);
                    throw e;
                  }
                }
              }
              cursor = lastSeq;
              await invoke("set_pool_sync_cursor", { cursor });
              if (firstBlocked > 0) break; // retry the blocked event next sync
            }
            info.pulled = pulledCount;
            const cleaned = await invoke<number>("clean_unlabelled_claims");
            if (cleaned > 0) {
              info.pulled += cleaned;
              console.log(`downgraded ${cleaned} unlabelled claims to available`);
            }
            try {
              const remoteCleaned = await cleanUnlabelledClaimsRemote();
              if (remoteCleaned > 0) info.pulled += remoteCleaned;
            } catch (e) { console.error("clean remote claims failed", e); }
            try { info.cloud = await countPoolRemote(); } catch { /* non-fatal display value */ }
            return;
          }
          if (storedCursor !== null && storedCursor !== undefined && storedCursor > serverCursor) {
            // The server log was reset/recreated; no cursor means "full
            // reconcile and re-establish a safe baseline" below.
            await invoke("set_pool_sync_cursor", { cursor: null });
          }
          // Capture the log position BEFORE the full reconciliation. Changes
          // made while the reconciliation runs have seq greater than this and
          // are replayed by the next delta sync, closing the race window.
          baselineCursor = serverCursor;
        }
      }
      // 1) Push local invoices up, but only when safe:
      //    - invoice not yet in the cloud (local-only import), or
      //    - local is a claim (used) and the cloud row is still available.
      // A local "available" row is never pushed over a cloud claim: it may be
      // stale, and the cloud claim is authoritative. A local "used" row is never
      // pushed over a different cloud label. This keeps one device from stealing
      // or clearing another device's claim.
      const localAll = await invoke<any[]>("list_invoice_pool_summary");
      info.local = localAll.length;
      const remoteMeta = await listPoolRemoteMeta();
      info.cloud = remoteMeta.length;
      // Identity is the ETA uuid: an invoice is one document.
      const remoteByUuid = new Map(remoteMeta.map((r) => [r.uuid, r]));
      // Real-uuid cloud rows keyed by document, so a local synthetic-uuid row is
      // not uploaded as a second copy of a document the cloud already holds
      // under its real uuid (the pull below then adopts the real uuid).
      const remoteRealByDoc = new Map<string, any>();
      const tombstonedSyntheticDocs = new Set<string>();
      const tombstonedRealDocs = new Set<string>();
      for (const r of remoteMeta) {
        if (isPoolDeletedRow(r)) {
          const key = `${r.invoice_id}|${r.seller_tax_id}`;
          if (isSyntheticPoolUuid(r.uuid)) tombstonedSyntheticDocs.add(key);
          else tombstonedRealDocs.add(key);
        } else if (!isSyntheticPoolUuid(r.uuid)) {
          remoteRealByDoc.set(`${r.invoice_id}|${r.seller_tax_id}`, r);
        }
      }
      const newRows: any[] = [];
      const claimRows: any[] = [];
      let conflicts = 0;
      for (const l of localAll) {
        if (unclaimBlocked.has(l.uuid) || l.delete_requested_at || isPoolDeletedRow(l)) continue;
        const r = l.uuid ? remoteByUuid.get(l.uuid) : undefined;
        if (!r) {
          const docKey = `${l.invoice_id}|${l.seller_tax_id}`;
          if (isSyntheticPoolUuid(l.uuid)) {
            if (tombstonedSyntheticDocs.has(docKey) || tombstonedRealDocs.has(docKey)) continue;
            if (remoteRealByDoc.has(docKey)) continue;
          } else if (tombstonedSyntheticDocs.has(docKey)) {
            continue;
          }
          newRows.push(l);
          continue;
        }
        // A cloud tombstone wins; the pull below removes the local copy. Never
        // re-upload it as a new invoice or re-claim it. A pending delete
        // request is also not claimable.
        if (isPoolDeletedRow(r) || r.delete_requested_at) continue;
        if (l.status === "used") {
          const remoteOwner = String(r.used_by_label || "").trim();
          if ((r.status || "available") !== "used" || !remoteOwner) {
            // Available, or a meaningless "used" row without a serial: the
            // local claim may safely take it.
            claimRows.push(l);
          } else if (remoteOwner !== String(l.used_by_label || "").trim()) {
            // Two documents/devices claim the same invoice. Leave the cloud
            // claim intact; the pull below adopts it locally.
            conflicts += 1;
          }
        }
        // local is "available": do not push. The pull adopts the cloud claim.
      }
      if (conflicts > 0) {
        console.warn(`pool sync: ${conflicts} claim conflict(s); keeping the cloud claim`);
      }
      let pushed = claimDrain.pushed;
      let pushFailed = false;
      // Re-send delete requests that were made locally but never reached the
      // cloud (e.g. an offline request). Without this, the pull would see the
      // cloud's empty request and silently clear the local one.
      for (const l of localAll) {
        if (!l.delete_requested_at || isPoolDeletedRow(l) || !l.uuid) continue;
        const r = remoteByUuid.get(l.uuid);
        if (!r || r.delete_requested_at || isPoolDeletedRow(r)) continue;
        try {
          await requestPoolDeleteRemote(l.uuid);
          const now = new Date().toISOString();
          r.delete_requested_at = now;
          r.delete_requested_by = authUserId || authUser || "";
          pushed += 1;
        } catch (e) {
          console.error("retry pool delete request failed", l.uuid, e);
          unclaimBlocked.add(l.uuid);
          info.error = `delete request: ${(e as any)?.message || e}`;
        }
      }
      if (newRows.length > 0) {
        const pushNew = async () => {
          // Fetch the full rows (with raw_xml/lines_json) only for what we push,
          // instead of shipping the whole pool into the UI.
          const uuids = newRows.map((l: any) => l.uuid).filter(Boolean);
          const full = await invoke<any[]>("get_pool_invoices_by_uuids", { uuids });
          await upsertPoolInvoicesRemote(full);
        };
        try {
          await pushNew();
          pushed += newRows.length;
        } catch (e) {
          console.error("upsert pool remote failed", e);
          try { await pushNew(); pushed += newRows.length; }
          catch (e2) {
            info.error = `upsert: ${(e2 as any)?.message || e2}`;
            pushFailed = true;
          }
        }
        // Uploads intentionally omit claim fields so they cannot overwrite a
        // cloud claim; push claims on freshly created rows conditionally now.
        if (!pushFailed) {
          for (const l of newRows) {
            if (l.status !== "used" || !l.uuid) continue;
            try {
              if (await markPoolUsedRemoteIfFree(l.uuid, String(l.used_by_label || "").trim())) {
                pushed += 1;
              }
            } catch (e) {
              console.error("conditional pool claim after new upload failed", l.uuid, e);
              info.error = `claim: ${(e as any)?.message || e}`;
              pushFailed = true;
              break;
            }
          }
        }
      }
      for (const l of claimRows) {
        if (!l.uuid) continue;
        try {
          if (await markPoolUsedRemoteIfFree(l.uuid, String(l.used_by_label || "").trim())) {
            pushed += 1;
          } else {
            conflicts += 1;
            console.warn("pool sync claim skipped: cloud row is owned by another document", l.uuid);
          }
        } catch (e) {
          console.error("conditional pool claim failed", l.uuid, e);
          info.error = `claim: ${(e as any)?.message || e}`;
          pushFailed = true;
          break;
        }
      }
      info.pushed = pushed;
      // If the push failed, abort before the pull. Pulling now would replace
      // local claims that never reached the cloud.
      if (pushFailed) return;
      // 1b) Drop cloud rows that still carry a synthetic uuid for a document we
      //     now hold locally under its real uuid, so they stop reappearing as
      //     duplicates. They are excluded from the pull below.
      const purgedSynthetic = new Set<string>();
      const staleCloudSynthetic = remoteMeta.filter((r) =>
        !isPoolDeletedRow(r) &&
        isSyntheticPoolUuid(r.uuid) &&
        localAll.some((l) => !isSyntheticPoolUuid(l.uuid) && l.invoice_id === r.invoice_id && l.seller_tax_id === r.seller_tax_id)
      );
      for (const r of staleCloudSynthetic) {
        try { await deletePoolInvoiceRemote(r.uuid); purgedSynthetic.add(r.uuid); }
        catch (e) { console.error("pool synthetic cleanup failed", e); }
      }
      // 2) Pull the remote rows that differ from local state (missing locally,
      //    or claim state changed), then run a second verification pass. Every
      //    fetch/apply is isolated so one failure can no longer strand the rest
      //    — which is what made devices disagree on the claimed-invoice count.
      const applied = new Set<string>();
      const applyPull = async (): Promise<void> => {
        const localNow = await invoke<any[]>("list_invoice_pool_summary");
        const localByUuid = new Map(localNow.map((l) => [l.uuid, l]));
        const changed = remoteMeta.filter((r) => {
          if (purgedSynthetic.has(r.uuid) || applied.has(r.uuid) || unclaimBlocked.has(r.uuid)) return false;
          const l = r.uuid ? localByUuid.get(r.uuid) : undefined;
          // A tombstone only matters on a device that still has the row.
          if (!l) {
            if (!isPoolDeletedRow(r)) return true;
            return localNow.some((x: any) =>
              (isSyntheticPoolUuid(x.uuid) || isSyntheticPoolUuid(r.uuid)) &&
              x.invoice_id === r.invoice_id &&
              (x.seller_tax_id || "") === (r.seller_tax_id || "")
            );
          }
          if (isPoolDeletedRow(r)) return true;
          return (l.status || "available") !== (r.status || "available") ||
                 (l.used_by_label || "") !== (r.used_by_label || "") ||
                 (l.doc_status || "Valid") !== (r.doc_status || "Valid") ||
                 (l.credit_target_uuid || "") !== (r.credit_target_uuid || "") ||
                 (l.delete_requested_at || "") !== (r.delete_requested_at || "") ||
                 (l.delete_requested_by || "") !== (r.delete_requested_by || "");
        });
        if (changed.length === 0) return;
        let fetched: any[] = [];
        try {
          fetched = await listPoolRemoteByIds(changed.map((r) => r.uuid));
        } catch (e) {
          console.error("pool pull fetch failed", e);
          info.error = `pull: ${(e as any)?.message || e}`;
          return;
        }
        // Cloud tombstones remove the local copy; they must not be inserted as
        // rows (and therefore must never be re-uploaded by this device).
        for (const r of fetched.filter(isPoolDeletedRow)) {
          const direct = r.uuid ? localByUuid.get(r.uuid) : undefined;
          const locals = direct
            ? [direct]
            : localNow.filter((l: any) =>
                (isSyntheticPoolUuid(l.uuid) || isSyntheticPoolUuid(r.uuid)) &&
                l.invoice_id === r.invoice_id &&
                (l.seller_tax_id || "") === (r.seller_tax_id || "")
              );
          let allDeleted = true;
          for (const local of locals) {
            try { await invoke("delete_pool_invoice", { id: local.id }); }
            catch (e) {
              allDeleted = false;
              console.error("delete tombstoned pool invoice failed", r.uuid, e);
            }
          }
          if (allDeleted) applied.add(r.uuid);
        }
        const mapped = fetched.filter((r: any) => !isPoolDeletedRow(r)).map((r: any) => ({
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
          raw_xml: r.raw_xml || "",
          file_name: r.file_name || "",
          ...(r.doc_status ? { doc_status: r.doc_status } : {}),
          ...(r.credit_target_uuid !== undefined && r.credit_target_uuid !== null
            ? { credit_target_uuid: String(r.credit_target_uuid) }
            : {}),
          exchange_rate: r.exchange_rate || 0,
          doc_kind: r.doc_kind || "",
          references_json: r.references_json || "",
          status: r.status || "available",
          used_by_snapshot_id: null,
          used_by_label: r.used_by_label || "",
          delete_requested_at: r.delete_requested_at || null,
          delete_requested_by: r.delete_requested_by || "",
          created_at: r.created_at || new Date().toISOString(),
        }));
        // Apply pulled rows in transactional batches; compact rows are small
        // enough to apply 100 per invoke without blowing up the IPC payload.
        const PAGE = 100;
        for (let i = 0; i < mapped.length; i += PAGE) {
          const chunk = mapped.slice(i, i + PAGE);
          try {
            await invoke("sync_pool_from_remote_batch", { invoices: chunk });
            for (const c of chunk) applied.add(c.uuid);
          } catch (e) {
            console.error("pool pull apply failed", e);
            info.error = `apply: ${(e as any)?.message || e}`;
          }
        }
      };
      await applyPull();
      // Second pass is a cheap no-op once converged; it retries anything a
      // transient failure left behind.
      await applyPull();
      info.cloud = remoteMeta.length;
      info.pulled = applied.size;
      // 3) Clean up claims that have no serial. A "used" row without a serial
      //    label is meaningless (the serial links the invoice to a document),
      //    so downgrade them to available locally AND in the cloud so stale
      //    "claimed, no serial" rows never linger across devices.
      const cleaned = await invoke<number>("clean_unlabelled_claims");
      if (cleaned > 0) console.log(`downgraded ${cleaned} unlabelled claims to available`);
      const claimedUuids = new Set(claimRows.map((l: any) => l.uuid));
      const unlabelledRemote = remoteMeta.filter((r) =>
        !isPoolDeletedRow(r) && !claimedUuids.has(r.uuid) && r.status === "used" && !(r.used_by_label || "")
      );
      for (const u of unlabelledRemote) {
        try { await markPoolAvailableRemoteIfOwner(u.uuid, ""); }
        catch (e) { console.error("clean remote claims failed", u.uuid, e); }
      }
      // Establish the delta cursor only after a clean full reconciliation.
      // The pre-reconciliation cursor intentionally replays anything that
      // changed concurrently (including this sync's own pushes) next time.
      if (deltaReady && baselineCursor !== null && baselineCursor !== undefined && !info.error) {
        await invoke("set_pool_sync_cursor", { cursor: baselineCursor });
      }
    } catch (e) {
      console.error("sync remote pool failed", e);
      info.error = `sync: ${(e as any)?.message || e}`;
    } finally {
      info.ok = !info.error;
      setPoolSyncInfo(info);
      poolSyncInFlight.current = false;
      if (poolSyncPromiseRef.current === syncDone) poolSyncPromiseRef.current = null;
      finishSync();
      // A push or pull means local state changed: invalidate the cached views
      // that read it, and repaint the pool immediately when its modal is open.
      if (info.pulled > 0 || info.pushed > 0) {
        invalidateView("pool", "suppliers");
        if (showPoolRef.current) await refreshPoolList();
      }
    }
  };

  // Re-read the local pool into the rendered list without touching the network.
  const refreshPoolList = async (): Promise<void> => {
    try {
      setPoolList(await invoke<any[]>("list_invoice_pool_summary"));
      setPoolPageNonce((n) => n + 1);
      markViewLoaded("pool", "pool");
    } catch (e) {
      console.error("refresh pool list failed", e);
    }
  };

  // Render the pool list in pages so a large pool (thousands of rows) stays
  // responsive: only the first `poolVisible` cards are mounted. Any change to
  // the filters/search/tab starts back at the first page.
  useEffect(() => { setPoolVisible(150); }, [poolSearch, poolSeller, poolCurrency, poolDateFrom, poolDateTo, poolTab, poolDocFilter, showPool]);

  const loadPool = async (force = true) => {
    // Opening the pool again within POOL_FRESH_MS is a no-op: the list and the
    // cloud state were just read. Local mutations pass force=true.
    if (!force && isViewFresh("pool", "pool", POOL_FRESH_MS)) return;
    setPoolLoading(true);
    try {
      // Paint local invoices immediately; cloud reconciliation can take a while
      // on a 20k pool and must never leave the modal blank.
      const local = await invoke<any[]>("list_invoice_pool_summary");
      setPoolList(local);
      markViewLoaded("pool", "pool");
      setPoolLoading(false);
      await syncPoolRemote({ force });
      const list = await invoke<any[]>("list_invoice_pool_summary");
      setPoolList(list);
      setPoolPageNonce((n) => n + 1);
    } catch (e) {
      console.error("list_invoice_pool_summary failed", e);
      if (poolList.length === 0) setPoolList([]);
    }
    setPoolLoading(false);
  };

  // Background pool importer events: progress is throttled by Rust, and the
  // completion payload contains only counts plus a capped failed-file list.
  useEffect(() => {
    const unProgress = listen<any>("pool-import-progress", (event) => {
      setPoolImportProgress(event.payload);
    });
    const unComplete = listen<any>("pool-import-complete", (event) => {
      const p = event.payload || {};
      setPoolImportProgress(null);
      let msg = `${t("已导入", "Imported")} ${Number(p.imported || 0)} ${t("份文档到池", "document(s) to the pool")}`;
      if (Number(p.inserted || 0) > 0) msg += ` (${t("新增", "new")} ${p.inserted})`;
      if (Number(p.updated || 0) > 0) msg += ` (${t("更新", "updated")} ${p.updated})`;
      if (Number(p.creditNotes || 0) > 0) {
        msg += `\n${p.creditNotes} ${t("份贷项通知单；其引用的发票会自动取消", "credit note(s); the invoices they reference are cancelled automatically")}`;
      }
      if (Number(p.failedCount || 0) > 0) {
        const names = (p.failed || []).slice(0, 3).map((f: any) => f.file).filter(Boolean).join(", ");
        msg += `\n${t("跳过", "Skipped")} ${p.failedCount}${names ? `: ${names}${p.failedCount > 3 ? "…" : ""}` : ""}`;
      }
      if (p.cancelled) msg += `\n${t("已取消剩余文件", "Cancelled remaining files")}`;
      showAlert(msg);
      void refreshPoolList();
      if (authUser) void drainPoolUploadQueue();
    });
    const unError = listen<any>("pool-import-error", (event) => {
      setPoolImportProgress(null);
      showAlert(`${t("上传失败", "Upload failed")}: ${event?.payload?.error || ""}`);
    });
    return () => {
      unProgress.then((f) => f());
      unComplete.then((f) => f());
      unError.then((f) => f());
    };
  }, [t, authUser, dbReady]);

  // Server-side filtered page for the pool modal. Only one page crosses IPC
  // and reaches React even when the pool holds 20k invoices.
  useEffect(() => {
    if (!showPool || !dbReady) return;
    let cancelled = false;
    const id = setTimeout(async () => {
      try {
        const res = await invoke<any>("list_pool_summary_page", {
          query: {
            search: poolSearch,
            tab: poolTab,
            seller: poolSeller,
            currency: poolCurrency,
            dateFrom: poolDateFrom,
            dateTo: poolDateTo,
            docFilter: poolDocFilter,
            offset: 0,
            limit: poolVisible,
          },
        });
        if (!cancelled) setPoolPage(res);
      } catch (e) {
        console.error("list_pool_summary_page failed", e);
      }
    }, poolSearch.trim() ? 200 : 0);
    return () => { cancelled = true; clearTimeout(id); };
  }, [showPool, dbReady, poolSearch, poolTab, poolSeller, poolCurrency, poolDateFrom, poolDateTo, poolDocFilter, poolVisible, poolPageNonce]);

  useEffect(() => () => {
    if (poolUploadRetryRef.current) {
      clearTimeout(poolUploadRetryRef.current);
      poolUploadRetryRef.current = null;
    }
  }, []);

  // Auto-sync the pool whenever a user logs in (or a saved session is restored)
  // so invoices imported on any device reach the cloud without needing to open
  // the pool modal first. Also refreshes periodically (and when the window
  // regains focus after being away) so a device that was offline — or opened
  // before the cloud was updated — still converges. The POOL_SYNC_MIN_MS gate in
  // syncPoolRemote keeps these from hammering the network.
  const didInitPoolSync = useRef<string | null>(null);
  const poolSyncInFlight = useRef(false);
  const poolSyncPromiseRef = useRef<Promise<void> | null>(null);
  const poolReleaseQueueRef = useRef<Promise<void>>(Promise.resolve());
  const poolLastSyncRef = useRef(0);
  const showPoolRef = useRef(false);
  // Explicit unclaims that could not reach Supabase yet. Each entry remembers
  // the label that owned the claim, so the retry can clear it conditionally and
  // never wipe a newer claim made by another document/device.
  const pendingPoolUnclaimsRef = useRef<Record<string, string>>((() => {
    try { return JSON.parse(localStorage.getItem("pool_pending_unclaims") || "{}"); } catch { return {}; }
  })());
  const persistPendingPoolUnclaims = (next: Record<string, string>) => {
    pendingPoolUnclaimsRef.current = next;
    try { localStorage.setItem("pool_pending_unclaims", JSON.stringify(next)); } catch {}
  };
  const setPendingPoolUnclaim = (uuid: string, expectedOwner: string) => {
    if (!uuid) return;
    if (pendingPoolUnclaimsRef.current[uuid] === expectedOwner) return;
    persistPendingPoolUnclaims({ ...pendingPoolUnclaimsRef.current, [uuid]: expectedOwner });
  };
  const clearPendingPoolUnclaim = (uuid: string, expectedOwner?: string) => {
    const current = pendingPoolUnclaimsRef.current;
    if (!(uuid in current)) return;
    if (expectedOwner !== undefined && current[uuid] !== expectedOwner) return;
    const next = { ...current };
    delete next[uuid];
    persistPendingPoolUnclaims(next);
  };
  useEffect(() => { showPoolRef.current = showPool; }, [showPool]);
  useEffect(() => {
    if (!authUser || !dbReady) { didInitPoolSync.current = null; return; }
    if (didInitPoolSync.current === authUser) return;
    didInitPoolSync.current = authUser;
    const run = async () => {
      try { await syncPoolRemote({ force: true }); } catch (e) { console.error("auto pool sync failed", e); }
    };
    run();
  }, [authUser, dbReady]);

  useEffect(() => {
    if (!authUser || !dbReady) return;
    const id = setInterval(() => {
      syncPoolRemote().catch((e) => console.error("periodic pool sync failed", e));
    }, POOL_SYNC_PERIOD_MS);
    const onFocus = () => { syncPoolRemote().catch(() => {}); };
    const onVisible = () => { if (document.visibilityState === "visible") syncPoolRemote().catch(() => {}); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [authUser, dbReady]);

  const openPool = () => {
    setShowPool(true);
    setPoolSearch("");
    setPoolTab("all");
    setPoolSelected(new Set());
    loadPool(false);
  };

  // ── Daily Entries: load / import / sync ────────────────────────────────────
  const loadDailyEntries = useCallback(async (filters: { field: string; value: string }[], onlyDiff: boolean, dateFrom: string, dateTo: string, limit: number) => {
    // The DB is opened on a worker thread after the window paints. Never issue
    // a DB command before it is ready; the tab effect below reruns when
    // `dbReady` flips and performs the real load.
    if (!dbReady) return;
    setDeLoading(true);
    try {
      const activeFilters = filters.filter(f => f.value.trim());
      const res: any = await invoke("list_daily_entries", { filters: activeFilters, onlyDiff, dateFrom, dateTo, offset: 0, limit });
      setDeEntries(res?.entries || []);
      setDeTotal(res?.total ?? 0);
      setDeStats(res?.stats || { total: 0, debit: 0, credit: 0, pages: 0, multipage: 0, paid_before: 0, files: 0, lines: 0, differences: 0 });
      // While searching, expand the results so the matched text is visible.
      if (activeFilters.length > 0) {
        setDeExpanded(prev => {
          const next = { ...prev };
          for (const e of (res?.entries || [])) next[e.entry_key] = true;
          return next;
        });
      }
    } catch (e: any) {
      showAlert(`${t("加载日报失败", "Failed to load daily entries")}: ${e?.message || e}`);
    } finally {
      setDeLoading(false);
    }
  }, [dbReady, showAlert, t]);

  // The distinct list of imported files (with per-file totals) — queried
  // directly so it includes every file, not just those on the first page.
  const loadDeFiles = useCallback(async () => {
    if (!dbReady) return;
    try {
      setDeFiles(await invoke<any[]>("list_daily_entry_files"));
    } catch (e) {
      console.error("list_daily_entry_files failed", e);
    }
  }, [dbReady]);

  // Reload (debounced) whenever the tab is opened or a query/filter changes.
  useEffect(() => {
    // Do not mark the view as loaded while the DB worker is still running;
    // otherwise the TTL would suppress the retry and leave the tab empty.
    if (tab !== "entries" || !dbReady) return;
    // Reopening the tab with an unchanged query is a no-op within the TTL; any
    // mutation bumps deRefresh, which changes the key and forces a reload.
    // The uncommitted draft is searched live, exactly like the chips.
    const draftValue = deDraftValue.trim();
    const activeFilters = draftValue
      ? [...deFilters, { field: deDraftField, value: draftValue }]
      : deFilters;
    const filtersKey = activeFilters.map(f => `${f.field}:${f.value}`).join("|");
    const key = `${filtersKey}|${deOnlyDiff ? "1" : "0"}|${deDateFrom}|${deDateTo}|${deLimit}|${deRefresh}`;
    if (isViewFresh("entries", key, ENTRIES_TTL_MS)) return;
    const id = setTimeout(() => {
      if (isViewFresh("entries", key, ENTRIES_TTL_MS)) return;
      markViewLoaded("entries", key);
      loadDailyEntries(activeFilters, deOnlyDiff, deDateFrom, deDateTo, deLimit);
      loadDeFiles();
    }, 200);
    return () => clearTimeout(id);
  }, [tab, dbReady, deFilters, deDraftField, deDraftValue, deOnlyDiff, deDateFrom, deDateTo, deLimit, deRefresh, loadDailyEntries, loadDeFiles]);

  // Two-way sync with the shared cloud store. Runs while the Daily Entries tab
  // is open (and periodically), so edits/deletions made on another device appear
  // without restarting. A cheap change token skips the larger per-key metadata
  // fetch when the cloud is unchanged, and pending deletions are flushed first.
  const deSyncRef = useRef<{ token: string; at: number } | null>(null);
  const deLocalDirtyRef = useRef(false);
  const deSyncingRef = useRef(false);
  // A different account (or a fresh sign-in) must not inherit the previous
  // session's cloud token; otherwise the unchanged-cloud fast path could skip
  // local entries imported while signed out.
  useEffect(() => {
    deSyncRef.current = null;
    setDeSyncError(null);
  }, [authUser]);
  useEffect(() => {
    // Run whenever signed in, not only while the Daily Entries tab is open, so
    // a device receives another device's changes in the background and local
    // imports are pushed as soon as a session exists.
    if (!authUser || !dbReady) return;
    const ts = (s: any) => {
      const t = Date.parse(String(s || "").replace(" ", "T"));
      return isFinite(t) ? t : 0;
    };
    // Remote rows written by older builds may use a source-file-based key.
    // Canonicalize on the document fields so tombstones and edits address the
    // same local entry the current build uses.
    const remoteKey = (r: any): string => {
      if (r.doc_no || r.serial || r.doc_date) return `${r.doc_no || ""}|${r.serial || ""}|${r.doc_date || ""}`;
      return String(r.entry_key || "");
    };
    const run = async () => {
      if (deSyncingRef.current) return;
      deSyncingRef.current = true;
      try {
        // 1) Propagate locally-made deletions to the cloud first. Keys still
        //    pending a confirmed delete are never pulled back, so a deletion
        //    can't be undone by the device that made it.
        const pending: [string, string][] = await invoke("daily_pending_deletions");
        const pendingKeys = new Set(pending.map((p) => p[0]));
        if (pending.length > 0) {
          try {
            await softDeleteDailyEntriesRemoteByKeys(pending.map((p) => p[0]));
            await invoke("clear_daily_entry_deletions", { keys: pending.map((p) => p[0]) });
          } catch (e) {
            console.error("flush daily deletions failed", e);
          }
        }
        const token = await dailyEntriesSyncToken();
        const last = deSyncRef.current;
        // Local edits/imports must force a comparison even when the cloud token
        // is unchanged; otherwise a failed push can stay local forever. Even an
        // unchanged token gets a full metadata comparison every five minutes so
        // a clock-skewed update cannot hide indefinitely.
        const forceCompare = !last || Date.now() - last.at > 5 * 60_000;
        if (!deLocalDirtyRef.current && !forceCompare && last && last.token === token) return;
        setDeSyncing(true);
        const [remoteMeta, localMeta] = await Promise.all([
          listDailyEntriesRemoteMeta(),
          invoke<any[]>("daily_entries_local_meta"),
        ]);
        const localUpdated = new Map<string, string>(localMeta.map((m: any) => [m.entry_key, m.updated_at]));
        // Tombstones from any device always win. Apply them through the Rust
        // sync command so an old remote key is matched by document identity
        // instead of silently leaving the local row behind.
        const deletedMeta = remoteMeta.filter((r: any) => !!r.deleted_at);
        const deletedKeys = deletedMeta.map(remoteKey);
        const skip = new Set<string>([...deletedKeys, ...pendingKeys]);
        for (const r of deletedMeta) skip.add(String(r.entry_key || ""));
        if (deletedMeta.length) {
          const deadRows = deletedMeta.map((r: any) =>
            normalizeDailyEntrySyncRow({
              entry_key: remoteKey(r),
              doc_no: r.doc_no || "",
              serial: r.serial || "",
              doc_date: r.doc_date || "",
              deleted_at: r.deleted_at,
              updated_at: r.updated_at,
            }),
          );
          await invoke("sync_daily_entries_from_remote", { rows: deadRows });
        }
        // Last-write-wins per entry. Timestamps are UTC, so a small tolerance
        // absorbs device clock skew and Postgres' timestamp formatting.
        const liveMeta = remoteMeta.filter((r: any) => !r.deleted_at && !skip.has(remoteKey(r)) && !skip.has(String(r.entry_key || "")));
        const remoteKeys = new Set(liveMeta.map(remoteKey));
        const toPull: string[] = [];
        const toPush: string[] = [];
        for (const r of liveMeta) {
          const key = remoteKey(r);
          const lu = localUpdated.get(key);
          if (lu == null) { toPull.push(String(r.entry_key)); continue; }
          const d = ts(r.updated_at) - ts(lu);
          if (d > 1500) toPull.push(String(r.entry_key));
          else if (d < -1500) toPush.push(key);
        }
        // Local rows the cloud has never seen (and isn't tombstoning).
        for (const m of localMeta) {
          if (m.entry_key && !remoteKeys.has(m.entry_key) && !skip.has(m.entry_key)) toPush.push(m.entry_key);
        }
        if (toPull.length > 0) {
          const rows = await listDailyEntriesRemoteByKeys([...new Set(toPull)]);
          if (rows.length) await invoke("sync_daily_entries_from_remote", { rows });
        }
        if (toPush.length > 0) {
          const rows: any[] = await invoke("daily_entries_for_sync_keys", { keys: [...new Set(toPush)] });
          if (rows.length) await upsertDailyEntriesRemote(rows);
        }
        deSyncRef.current = { token, at: Date.now() };
        deLocalDirtyRef.current = false;
        setDeSyncError(null);
        if (deletedKeys.length > 0 || toPull.length > 0 || toPush.length > 0) setDeRefresh(v => v + 1);
      } catch (e) {
        console.error("daily entries sync failed", e);
        setDeSyncError(dailySyncErrorText(e, t));
      } finally {
        deSyncingRef.current = false;
        // A retry can replace the effect while the previous run is finishing;
        // always clear the visible state so the header does not stay stuck on
        // "syncing…".
        setDeSyncing(false);
      }
    };
    run();
    const id = setInterval(run, 60_000);
    const onFocus = () => { run(); };
    const onVisible = () => { if (document.visibilityState === "visible") run(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [authUser, dbReady, deSyncNonce, t]);

  // Position the "Files" dropdown as a fixed portal and close it on outside
  // click / Escape, so it isn't hidden behind the sticky toolbar.
  useEffect(() => {
    if (!deShowFiles) return;
    const measure = () => {
      const b = deFilesBtnRef.current;
      if (!b) return;
      const r = b.getBoundingClientRect();
      setDeFilesPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
    };
    measure();
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (deFilesBtnRef.current?.contains(target) || deFilesMenuRef.current?.contains(target)) return;
      setDeShowFiles(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDeShowFiles(false); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [deShowFiles]);

  const importDailyEntries = async () => {
    const path = await open({ filters: [{ name: "PDF", extensions: ["pdf"] }], multiple: false });
    if (!path || Array.isArray(path)) return;
    setDeImporting(true);
    setDeImportInfo(null);
    try {
      const info: any = await invoke("import_daily_entries", { filePath: path });
      deLocalDirtyRef.current = true;
      setDeImportInfo(info);
      await loadDeFiles();
      if (authUser) {
        try {
          const rows: any[] = await invoke("daily_entries_for_sync_file", { sourceFile: info?.source_file });
          if (rows.length) await upsertDailyEntriesRemote(rows);
          // A corrected report may have dropped documents; the Rust importer
          // records their tombstones, so push them now instead of waiting for
          // the next periodic sync (which would otherwise re-pull the rows).
          const pending: [string, string][] = await invoke("daily_pending_deletions");
          if (pending.length > 0) {
            await softDeleteDailyEntriesRemoteByKeys(pending.map(p => p[0]));
            await invoke("clear_daily_entry_deletions", { keys: pending.map(p => p[0]) });
          }
        } catch (e) {
          console.error("daily entries push/delete failed", e);
          setDeSyncError(dailySyncErrorText(e, t));
        }
      }
      setDeRefresh(v => v + 1);
    } catch (e: any) {
      const msg = String(e?.message || e);
      if (/pdftotext|poppler/i.test(msg)) {
        showAlert(t(
          "未找到 PDF 解析工具 (pdftotext)。该工具随 Windows 版一起安装——请重新安装应用后重试。",
          "pdftotext was not found. It is installed with the Windows build — please reinstall the app and try again."
        ));
      } else {
        showAlert(`${t("导入失败", "Import failed")}: ${msg}`);
      }
    } finally {
      setDeImporting(false);
    }
  };

  const removeDailyEntryFile = async (file: string) => {
    try {
      // The command records a local tombstone and returns the removed entry
      // keys, so the deletion can be propagated (soft-deleted) to the cloud.
      const keys: string[] = await invoke("delete_daily_entry_file", { sourceFile: file });
      deLocalDirtyRef.current = true;
      if (authUser && keys.length > 0) {
        try {
          await softDeleteDailyEntriesRemoteByKeys(keys);
          await invoke("clear_daily_entry_deletions", { keys });
        } catch (e) {
          // Kept as a pending tombstone; flushed on the next sync.
          console.error("daily entries remote delete failed", e);
          setDeSyncError(dailySyncErrorText(e, t));
        }
      }
      await loadDeFiles();
      setDeRefresh(v => v + 1);
    } catch (e: any) {
      showAlert(`${t("删除失败", "Delete failed")}: ${e?.message || e}`);
    }
  };

  // ── Inline editing: only the Rate / Debit / Credit cells are editable ──────
  const numOf = (v: any) => parseFloat(String(v ?? "").replace(/,/g, "")) || 0;
  const lineLocal = (amount: any, rate: any) => {
    const a = numOf(amount);
    if (!a) return 0;
    let r = parseFloat(String(rate ?? "").trim());
    if (!isFinite(r) || r === 0) r = 1;
    return Math.round(a * r * 100) / 100;
  };
  const recomputeEntry = (entry: any) => {
    let d = 0, c = 0;
    for (const l of entry.lines || []) {
      d += lineLocal(l.debit, l.local_value);
      c += lineLocal(l.credit, l.local_value);
    }
    entry.debit_total = d;
    entry.credit_total = c;
    const tol = Math.max(1, Math.max(Math.abs(d), Math.abs(c)) * 2e-6);
    entry.balanced = Math.abs(d - c) <= tol;
    return entry;
  };
  const editEntryLine = (entryKey: string, idx: number, field: "debit" | "credit" | "local_value", val: string) => {
    setDeEntries(prev => prev.map((e: any) => {
      if (e.entry_key !== entryKey) return e;
      const lines = e.lines.map((l: any, i: number) => (i === idx ? { ...l, [field]: val } : l));
      return recomputeEntry({ ...e, lines });
    }));
  };
  const saveEntryLines = async (entryKey: string, lines: any[]) => {
    try {
      await invoke("update_daily_entry_lines", { entryKey, linesJson: JSON.stringify(lines) });
      deLocalDirtyRef.current = true;
      if (authUser) {
        try {
          const rows: any[] = await invoke("daily_entries_for_sync_keys", { keys: [entryKey] });
          if (rows.length) await upsertDailyEntriesRemote(rows);
        } catch (e) {
          setDeSyncError(dailySyncErrorText(e, t));
        }
      }
      setDeRefresh(v => v + 1);
    } catch (e: any) {
      showAlert(`${t("保存失败", "Save failed")}: ${e?.message || e}`);
    }
  };

  // Load suppliers data whenever the Suppliers tab is opened. Loads are
  // coalesced: repeated opens/invalidations reuse the in-flight load, and a
  // forced reload requested mid-flight runs once after it instead of stacking
  // duplicate full document/pool queries.
  const loadSuppliersData = async (force = true): Promise<void> => {
    if (!force && isViewFresh("suppliers", "suppliers", SUPPLIERS_TTL_MS)) return;
    if (suppliersLoadPromiseRef.current) {
      if (force) suppliersReloadQueuedRef.current = true;
      return suppliersLoadPromiseRef.current;
    }
    const run = (async () => {
      setSuppliersLoading(true);
      try {
        let rows: any[];
        let localRows: any[] = [];
        let remoteRows: any[] = [];
        try {
          localRows = await invoke<HistoryEntry[]>("list_history", { search: "" });
        } catch (e) {
          console.error("list_history failed in suppliers", e);
        }
        if (authUser) {
          try {
            remoteRows = await listSnapshotsRemote("");
          } catch (e) {
            console.error("listSnapshotsRemote failed in suppliers", e);
          }
        }
        // Merge remote + local on document label. A doc is identified by its
        // serial (uniqueness is enforced on save), so a doc saved locally but
        // not yet synced to the cloud still appears; a synced doc never doubles.
        // Remote rows win so cross-device edits are preferred.
        const seen = new Set<string>();
        rows = [];
        for (const r of [...remoteRows, ...localRows]) {
          if (seen.has(r.label)) continue;
          seen.add(r.label);
          rows.push(r);
        }
        let pool: any[] = [];
        try {
          if (authUser) {
            suppliersSyncingInsideRef.current = true;
            try {
              await syncPoolRemote();
            } finally {
              suppliersSyncingInsideRef.current = false;
            }
          }
          pool = await invoke<any[]>("list_pool_supplier_rows");
        } catch {}
        const base = buildSuppliers(rows, pool);
        // Manually-added suppliers (a saved name with no documents or pool rows
        // of its own) are appended; a saved name also fills in a supplier that is
        // otherwise unknown (has invoices by TAX ID but no name anywhere).
        const meta = manualSuppliersRef.current;
        const merged = base.map(s => (!s.name && !s.poolName && meta[s.taxId]) ? { ...s, name: meta[s.taxId] } : s);
        for (const [taxId, supplierName] of Object.entries(meta)) {
          if (!merged.some(s => s.taxId === taxId)) {
            merged.push({
              taxId,
              name: supplierName || "",
              poolName: "",
              docCount: 0,
              docs: [],
              vat: [],
              whtCert: false,
              whtRate: null,
              whtDocs: 0,
              whtApplied: false,
            });
          }
        }
        setSupplierData(merged);
      } catch (e) {
        console.error("suppliers load failed", e);
      } finally {
        setSuppliersLoading(false);
        markViewLoaded("suppliers", "suppliers");
      }
    })();
    suppliersLoadPromiseRef.current = run;
    try {
      await run;
    } finally {
      if (suppliersLoadPromiseRef.current === run) suppliersLoadPromiseRef.current = null;
      if (suppliersReloadQueuedRef.current) {
        suppliersReloadQueuedRef.current = false;
        await loadSuppliersData(true);
      }
    }
  };
  // Re-sync the supplier directory + cert dates from the cloud and rebuild the
  // list, but only when the tab is (re)opened after the TTL or the account
  // changed. Editing a supplier calls loadSuppliersData(true) directly.
  const suppliersAuthRef = useRef<string | null>(null);
  useEffect(() => {
    // Always refresh the Suppliers view when the tab is opened so a document
    // saved moments ago shows up for its supplier without an app restart.
    // Pull the synced supplier directory + certificate dates first so the list
    // includes entries added on other devices.
    if (tab !== "suppliers") return;
    const authChanged = suppliersAuthRef.current !== authUser;
    suppliersAuthRef.current = authUser;
    if (!authChanged && isViewFresh("suppliers", "suppliers", SUPPLIERS_TTL_MS)) return;
    (async () => {
      await Promise.all([loadManualSuppliers(), loadWhtCerts()]);
      loadSuppliersData(true);
    })();
  }, [tab, authUser, suppliersCacheNonce]);

  const loadManualSuppliers = async () => {
    if (!authUser) return; // keep the local cache when signed out
    try {
      const rows = await listManualSuppliersRemote();
      const map: Record<string, string> = {};
      for (const r of rows) map[normalizeTaxIdKey(r.tax_id)] = r.name;
      manualSuppliersRef.current = map;
      try { localStorage.setItem("supplier_meta", JSON.stringify(map)); } catch {}
    } catch (e) {
      console.error("loadManualSuppliers failed", e);
    }
  };

  const saveSupplierEditor = async () => {
    const ed = supplierEditor;
    if (!ed) return;
    const taxId = taxIdDigits(ed.taxId);
    const name = ed.name.trim();
    if (!taxId || !name) {
      showAlert(t("请填写税号和名称", "Please enter both TAX ID and name"));
      return;
    }
    if (!isNineDigitTaxId(taxId)) {
      showAlert(t("税号必须正好是 9 位数字", "The TAX ID must be exactly 9 digits"));
      return;
    }
    // Allow naming a supplier that is currently unknown (has invoices but no
    // name anywhere); only block when a named supplier already exists.
    const existing = supplierData.find(s => s.taxId === taxId);
    if (existing && (existing.name || existing.poolName)) {
      showAlert(t("该税号的供应商已存在", "A supplier with this TAX ID already exists"));
      return;
    }
    manualSuppliersRef.current = { ...manualSuppliersRef.current, [taxId]: name };
    try { localStorage.setItem("supplier_meta", JSON.stringify(manualSuppliersRef.current)); } catch {}
    setSupplierEditor(null);
    if (authUser) {
      try {
        await upsertManualSupplierRemote({ tax_id: taxId, name });
      } catch (e: any) {
        showAlert(`${t("同步失败（已保存在本机）", "Sync failed (saved locally)")}: ${e.message || e}`);
      }
    }
    loadSuppliersData();
  };

  const removeManualSupplier = async (taxId: string) => {
    if (!window.confirm(t("确定要删除该供应商吗？", "Delete this supplier?"))) return;
    const next = { ...manualSuppliersRef.current };
    delete next[taxId];
    manualSuppliersRef.current = next;
    try { localStorage.setItem("supplier_meta", JSON.stringify(next)); } catch {}
    if (authUser) {
      try { await deleteManualSupplierRemote(taxId); }
      catch (e: any) { showAlert(`${t("删除同步失败", "Delete sync failed")}: ${e.message || e}`); }
    }
    loadSuppliersData();
  };

  // ── WHT-free certificate validity ──
  const loadWhtCerts = async () => {
    let map: Record<string, { valid_until: string; supplier_name?: string }> = {};
    let imageMeta: WhtCertImageMetaMap = {};
    try { imageMeta = normalizeTaxIdMap(JSON.parse(localStorage.getItem("wht_cert_images_meta") || "{}")); } catch {}
    if (authUser) {
      try {
        const rows = await listWhtCertsRemote();
        for (const r of rows) map[normalizeTaxIdKey(r.tax_id)] = { valid_until: r.valid_until, supplier_name: r.supplier_name };
      } catch (e) {
        console.error("loadWhtCerts failed", e);
        try { map = normalizeTaxIdMap(JSON.parse(localStorage.getItem("wht_certs") || "{}")); } catch {}
      }
      try {
        const rows = await listWhtCertImagesMetaRemote();
        const remote: WhtCertImageMetaMap = {};
        for (const r of rows) remote[normalizeTaxIdKey(r.tax_id)] = { mime_type: r.mime_type || "image/jpeg", updated_at: r.updated_at };
        // Keep offline/pending entries visible until they can be uploaded.
        for (const [key, meta] of Object.entries(imageMeta)) {
          if (meta?.pending && !remote[key]) remote[key] = meta;
        }
        imageMeta = remote;
      } catch (e) {
        // Metadata is optional; an un-run migration must not break certificates.
        console.error("loadWhtCertImagesMeta failed", e);
      }
    } else {
      try { map = normalizeTaxIdMap(JSON.parse(localStorage.getItem("wht_certs") || "{}")); } catch {}
    }
    setWhtCerts(map);
    setWhtCertImages(imageMeta);
    try { localStorage.setItem("wht_certs", JSON.stringify(map)); } catch {}
    try { localStorage.setItem("wht_cert_images_meta", JSON.stringify(imageMeta)); } catch {}
  };

  const loadWhtCertImage = async (taxId: string): Promise<{ mimeType: string; base64: string } | null> => {
    const key = normalizeTaxIdKey(taxId);
    const meta = whtCertImages[key];
    const cached = await getCachedWhtCertImage(key);
    if (authUser && !meta?.pending) {
      try {
        const remote = await getWhtCertImageRemote(key);
        if (remote?.image_base64) {
          const updatedAt = remote.updated_at || new Date().toISOString();
          const mimeType = remote.mime_type || "image/jpeg";
          await putCachedWhtCertImage({ taxId: key, mimeType, base64: remote.image_base64, updatedAt }).catch(() => {});
          setWhtCertImages(prev => {
            const next = { ...prev, [key]: { mime_type: mimeType, updated_at: updatedAt } };
            try { localStorage.setItem("wht_cert_images_meta", JSON.stringify(next)); } catch {}
            return next;
          });
          return { mimeType, base64: remote.image_base64 };
        }
      } catch (e) {
        console.error("loadWhtCertImage failed", e);
        if (cached) return { mimeType: cached.mimeType, base64: cached.base64 };
        throw e;
      }
    }
    if (cached?.base64) return { mimeType: cached.mimeType, base64: cached.base64 };
    return null;
  };

  // Warm the datasets that power the sidebar badges and quick search so they
  // are populated without having to open each tab first.
  const warmDataSources = useCallback(() => {
    if (!dbReady) return;
    if (historyList.length === 0 && savedDocsIndex.length === 0) void loadHistoryList("", false);
    if (supplierData.length === 0) {
      void Promise.all([loadManualSuppliers(), loadWhtCerts()]).then(() => loadSuppliersData(false));
    }
    if (poolList.length === 0) void loadPool(false);
    if (deStats.total === 0) {
      void loadDailyEntries([], false, "", "", deLimit);
      void loadDeFiles();
    }
  }, [dbReady, historyList.length, savedDocsIndex.length, supplierData.length, poolList.length, deStats.total, deLimit]);

  // Background warm-up after first paint so startup stays responsive. Defer to
  // an idle slot: the first interaction should never compete with remote
  // queries and snapshot parsing.
  const warmedDataRef = useRef(false);
  useEffect(() => {
    if (!dbReady || warmedDataRef.current) return;
    warmedDataRef.current = true;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = () => { if (!cancelled) warmDataSources(); };
    const idle = (window as any).requestIdleCallback as undefined | ((cb: () => void, opts?: { timeout: number }) => number);
    let idleId: number | null = null;
    if (idle) idleId = idle(run, { timeout: 4000 });
    else timer = setTimeout(run, 2500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      const cancelIdle = (window as any).cancelIdleCallback as undefined | ((id: number) => void);
      if (idleId != null && cancelIdle) cancelIdle(idleId);
    };
  }, [dbReady, warmDataSources]);

  // Effective WHT-free status. A certificate recorded in the registry is
  // authoritative: if it is on file (and not expired) the supplier is WHT-free —
  // even if WHT was withheld in past documents. Only when there is no registry
  // entry do we fall back to the document-derived flag.
  const FREE_ZONE_DATE = "9999-12-31";
  const markSupplierFreeZone = async (taxId: string, name: string) => {
    const tx = (taxId || "").trim();
    if (!tx) return;
    const confirmed = window.confirm(t(
      `将供应商 ${name || tx}（税号 ${tx}）标记为自由区供应商？\n\n这会永久免除该供应商的 WHT，并影响审计结果。请仅在供应商确实位于自由区时确认。`,
      `Mark ${name || tx} (tax ID ${tx}) as a free-zone supplier?\n\nThis permanently exempts the supplier from WHT and affects audit results. Only confirm if the supplier is actually located in a free zone.`,
    ));
    if (!confirmed) return;
    const next = { ...whtCerts, [tx]: { valid_until: FREE_ZONE_DATE, supplier_name: name || "" } };
    setWhtCerts(next);
    try { localStorage.setItem("wht_certs", JSON.stringify(next)); } catch {}
    if (authUser) {
      try {
        await upsertWhtCertRemote({ tax_id: tx, supplier_name: name || "", valid_until: FREE_ZONE_DATE });
      } catch (e: any) {
        showAlert(`${t("保存自由区状态失败", "Failed to save free-zone status")}: ${e.message || e}`);
      }
    }
  };
  const saveCertEditor = async () => {
    const ed = certEditor;
    if (!ed) return;
    const taxId = normalizeTaxIdKey(ed.taxId.trim());
    const validUntil = ed.validUntil.trim();
    if (!taxId || !validUntil) {
      showAlert(t("请选择有效期", "Please choose a validity date"));
      return;
    }
    const next = { ...whtCerts, [taxId]: { valid_until: validUntil, supplier_name: ed.name || "" } };
    setWhtCerts(next);
    try { localStorage.setItem("wht_certs", JSON.stringify(next)); } catch {}

    const hasNewImage = !!ed.imageBase64;
    const shouldRemoveImage = !!ed.imageRemoved && !hasNewImage;
    let nextImageMeta = { ...whtCertImages };
    if (hasNewImage) {
      const mime = ed.imageMime || "image/jpeg";
      const updatedAt = new Date().toISOString();
      try {
        await putCachedWhtCertImage({ taxId, mimeType: mime, base64: ed.imageBase64 || "", updatedAt });
      } catch (e) { console.error("cache WHT cert image failed", e); }
      nextImageMeta[taxId] = { mime_type: mime, updated_at: updatedAt, pending: true };
    } else if (shouldRemoveImage) {
      await deleteCachedWhtCertImage(taxId);
      delete nextImageMeta[taxId];
    }
    if (hasNewImage || shouldRemoveImage) {
      setWhtCertImages(nextImageMeta);
      try { localStorage.setItem("wht_cert_images_meta", JSON.stringify(nextImageMeta)); } catch {}
    }
    setCertEditor(null);
    if (authUser) {
      try {
        await upsertWhtCertRemote({ tax_id: taxId, supplier_name: ed.name || "", valid_until: validUntil });
      } catch (e: any) {
        showAlert(`${t("同步失败", "Sync failed")}: ${e.message || e}`);
      }
      if (hasNewImage && ed.imageBase64) {
        try {
          const updatedAt = (await upsertWhtCertImageRemote({
            tax_id: taxId, mime_type: ed.imageMime || "image/jpeg", image_base64: ed.imageBase64,
          })) || nextImageMeta[taxId]?.updated_at || new Date().toISOString();
          await putCachedWhtCertImage({ taxId, mimeType: ed.imageMime || "image/jpeg", base64: ed.imageBase64, updatedAt }).catch(() => {});
          setWhtCertImages(prev => {
            const n = { ...prev, [taxId]: { mime_type: ed.imageMime || "image/jpeg", updated_at: updatedAt } };
            try { localStorage.setItem("wht_cert_images_meta", JSON.stringify(n)); } catch {}
            return n;
          });
        } catch (e: any) {
          console.error("upsertWhtCertImageRemote failed", e);
          showAlert(t(
            "证明日期已保存，但图片未能同步到云端。图片已保存在本机，请检查网络后重新保存。",
            "The validity date was saved, but the image could not be synced to the cloud. It is cached on this device; check the network and save again."
          ));
        }
      } else if (shouldRemoveImage) {
        try {
          await deleteWhtCertImageRemote(taxId);
        } catch (e: any) {
          console.error("deleteWhtCertImageRemote failed", e);
        }
      }
    }
  };

  // Heal claims left under a document's old serial after a rename (including
  // documents renamed before this repair shipped). A used invoice whose owner
  // label no longer matches any saved document is moved to the one live
  // document that references the same invoice uuid; ambiguous rows are skipped.
  const staleClaimRepairInFlightRef = useRef(false);
  const repairStalePoolClaimLabels = async (docs: any[]): Promise<void> => {
    if (staleClaimRepairInFlightRef.current || !docs.length) return;
    staleClaimRepairInFlightRef.current = true;
    try {
      let rows: any[] = [];
      try {
        rows = await invoke<any[]>("list_invoice_pool_summary");
      } catch {
        return;
      }
      const used = (rows || []).filter((p: any) =>
        p && p.status === "used" && String(p.used_by_label || "").trim());
      if (used.length === 0) return;
      const liveLabels = new Set<string>();
      const byUuid = new Map<string, string[]>();
      const byComposite = new Map<string, string[]>();
      const addLabel = (map: Map<string, string[]>, key: string, label: string) => {
        if (!key || !label) return;
        const list = map.get(key) || [];
        if (!list.includes(label)) list.push(label);
        map.set(key, list);
      };
      for (const d of docs) {
        const label = String(d?.label || "").trim();
        if (!label) continue;
        liveLabels.add(label);
        for (const inv of (Array.isArray(d?.invoices) ? d.invoices : [])) {
          const uuid = String(inv?.uuid || "").trim().toUpperCase();
          if (uuid) {
            addLabel(byUuid, `u:${uuid}`, label);
          } else {
            const no = String(inv?.no || "").trim();
            const seller = String(inv?.seller || "").trim();
            if (no) addLabel(byComposite, `c:${no}||${seller}`, label);
          }
        }
      }
      const currentSerial = String(formRef.current?.doc_serial || "").trim();
      if (currentSerial && overwriteTargetRef.current) liveLabels.add(currentSerial);
      const plans = new Map<string, Map<string, string[]>>();
      for (const p of used) {
        const owner = String(p.used_by_label || "").trim();
        if (!owner || liveLabels.has(owner)) continue;
        const uuid = String(p.uuid || "").trim();
        if (!uuid) continue;
        let labels = byUuid.get(`u:${uuid.toUpperCase()}`) || [];
        if (labels.length === 0) {
          const no = String(p.invoice_id || "").trim();
          const seller = String(p.seller_tax_id || "").trim();
          labels = byComposite.get(`c:${no}||${seller}`) || [];
        }
        const unique = Array.from(new Set(labels.map((l) => l.trim()).filter(Boolean)));
        if (unique.length !== 1) continue;
        const target = unique[0];
        if (!target || target === owner) continue;
        let byTarget = plans.get(owner);
        if (!byTarget) {
          byTarget = new Map<string, string[]>();
          plans.set(owner, byTarget);
        }
        const uuids = byTarget.get(target) || [];
        uuids.push(uuid);
        byTarget.set(target, uuids);
      }
      for (const [oldLabel, byTarget] of plans) {
        for (const [newLabel, uuids] of byTarget) {
          try {
            await relabelPoolClaimsForRename(oldLabel, newLabel, uuids);
          } catch (e) {
            console.error("stale pool claim repair failed", oldLabel, newLabel, e);
          }
        }
      }
    } finally {
      staleClaimRepairInFlightRef.current = false;
    }
  };

  // Index of every saved document (local + cloud, deduped on the serial) with
  // the invoices it references. Used for the remainder picker and for warning
  // when an invoice is attached to more than one document (double-pay risk).
  const loadSavedDocsIndex = useCallback(async () => {
    try {
      let local: any[] = [];
      let remote: any[] = [];
      try { local = await listLocalSnapshotSummaries(""); } catch {}
      if (authUser) {
        try { remote = await listSnapshotSummariesRemote(""); } catch {}
      }
      const seen = new Set<string>();
      const merged: any[] = [];
      const sources: Array<[any[], boolean]> = [[remote, true], [local, false]];
      for (const [rows, isRemote] of sources) for (const r of rows) {
        const label = r.label || "";
        if (!label || seen.has(label)) continue;
        seen.add(label);
        const s = resolveSnapshotSummary(r);
        merged.push({
          id: r.id,
          remote: isRemote,
          label,
          doc_type: s.doc_type,
          invoices: s.invoices,
          sellers: s.sellers,
          taxIds: s.tax_ids,
          remainder_of: s.remainder_of,
          final_decision: s.final_decision,
          paid: s.paid,
          created_at: r.created_at || "",
          whtFree: s.wht_free,
        });
      }
      setSavedDocsIndex(merged);
      void repairStalePoolClaimLabels(merged);
    } catch {}
  }, [authUser]);
  useEffect(() => {
    if (dbReady) loadSavedDocsIndex();
  }, [dbReady, loadSavedDocsIndex]);

  // Link the current document as the "remaining part" of a settlement. The
  // parent document already carries the VAT/WHT/temp-labour/other deductions
  // for the whole settlement, so this one must not add them again.
  const linkRemainderOf = (parentSerial: string) => {
    updateField("remainder_of", parentSerial);
    setShowRemainderPicker(false);
  };

  const openPoolForSelect = () => {
    setShowPool(true);
    setPoolSearch("");
    setPoolTab("all");
    setPoolSelected(new Set());
    loadPool(false);
  };

  // The Import tab treats `amount × rate` as EGP. A pool invoice's amount is in
  // its sold currency, so a foreign invoice must carry the document's
  // commercial rate (or its own ETA rate as a fallback) when attached. Leaving
  // the rate blank used to make a USD invoice behave as if it were EGP.
  const importRateForPoolInvoice = (p: any): string => {
    const currency = String(p?.currency || "EGP").trim().toUpperCase();
    if (currency === "EGP") return "";
    const docRate = toNum(formRef.current.import_commercial_rate);
    const invoiceRate = Number(p?.exchange_rate) || 0;
    const rate = docRate > 0 ? docRate : invoiceRate;
    if (!(rate > 0) || !Number.isFinite(rate)) return "";
    return String(Number(rate.toFixed(4)));
  };

  // Credit notes that partially reduce an invoice (referenced single-target
  // credit notes and manually assigned no-reference credit notes). Full
  // credits are already marked cancelled by the Rust pool logic and blocked
  // from attaching; this only carries the partial deduction onto the row.
  const creditOffsetForInvoice = (inv: any) => {
    const invUuid = String(inv?.uuid || inv?.attached_uuid || "").trim().toUpperCase();
    const invSeller = String(inv?.seller_tax_id || "").trim();
    const invCurrency = String(inv?.currency || "EGP").trim().toUpperCase();
    const invDate = String(inv?.issue_date || "").slice(0, 10);
    let net = 0, vat = 0, wht = 0, total = 0;
    const ids: string[] = [];
    if (!invUuid || !invSeller) return { ids, net, vat, wht, total };
    for (const cn of poolList as any[]) {
      if (!isCreditNote(cn)) continue;
      if (cn.delete_requested_at != null) continue;
      if (cn.doc_status && cn.doc_status !== "Valid") continue;
      if (String(cn.seller_tax_id || "").trim() !== invSeller) continue;
      if (String(cn.currency || "EGP").trim().toUpperCase() !== invCurrency) continue;
      let refs: string[] = [];
      try { refs = JSON.parse(cn.references_json || "[]"); } catch { refs = []; }
      const nonEmpty = refs.map((r: any) => String(r || "").trim()).filter(Boolean);
      let applies = false;
      if (nonEmpty.length === 1) {
        applies = nonEmpty[0].toUpperCase() === invUuid;
      } else if (nonEmpty.length === 0) {
        const target = String(cn.credit_target_uuid || "").trim().toUpperCase();
        if (target && target === invUuid) {
          const cnDate = String(cn.issue_date || "").slice(0, 10);
          applies = !(invDate.length >= 10 && cnDate.length >= 10 && invDate > cnDate);
        }
      }
      if (!applies) continue;
      ids.push(String(cn.invoice_id || cn.uuid || ""));
      net += Number(cn.net_amount || 0);
      vat += Number(cn.total_vat || 0);
      wht += Number(cn.total_wht || 0);
      total += Number(cn.grand_total || 0);
    }
    return { ids, net, vat, wht, total };
  };

  const creditMetaForPool = (p: any) => {
    const offset = creditOffsetForInvoice(p);
    if (offset.ids.length === 0) return {};
    return {
      credit_note_ids: offset.ids,
      credit_net: Math.min(offset.net, Number(p.net_amount ?? 0)).toFixed(2),
      credit_vat: Math.min(offset.vat, Number(p.total_vat ?? 0)).toFixed(2),
      credit_wht: Math.min(offset.wht, Number(p.total_wht ?? 0)).toFixed(2),
    };
  };

  // Where a credit note applies and whether the cumulative credit against that
  // invoice fully cancels it or partially reduces it.
  const creditNoteTargetInfo = (cn: any) => {
    if (!isCreditNote(cn)) return null;
    let refs: string[] = [];
    try { refs = JSON.parse(cn.references_json || "[]"); } catch { refs = []; }
    const nonEmpty = refs.map((r: any) => String(r || "").trim()).filter(Boolean);
    if (nonEmpty.length > 1) return null;
    const targetUuid = (nonEmpty.length === 1 ? nonEmpty[0] : String(cn.credit_target_uuid || "").trim()).toUpperCase();
    if (!targetUuid) return null;
    const target = (poolList as any[]).find((x: any) =>
      !isCreditNote(x) && String(x.uuid || "").trim().toUpperCase() === targetUuid);
    if (!target) return null;
    const offset = creditOffsetForInvoice(target);
    return { target, offset, full: offset.total + 0.02 >= Number(target.grand_total || 0) };
  };

  // Partial credit notes reduce the amount that gets attached. Confirm that
  // deduction explicitly so an invoice is never silently claimed at a lower
  // amount than its pool card shows.
  const confirmCreditReductions = (rows: any[]): boolean => {
    const affected: string[] = [];
    for (const p of rows) {
      if (!p) continue;
      const offset = creditOffsetForInvoice(p);
      if (offset.ids.length === 0) continue;
      const net = Number(p.net_amount ?? 0);
      const effNet = Math.max(0, Math.round((net - Math.min(offset.net, net)) * 100) / 100);
      if (effNet >= net - 0.004) continue;
      const currency = String(p.currency || "EGP").trim().toUpperCase();
      affected.push(
        `${p.invoice_id}: ${t("贷项通知单", "credit note")} ${offset.ids.join(", ")} — ${net.toFixed(2)} → ${effNet.toFixed(2)} ${currency}`
      );
    }
    if (affected.length === 0) return true;
    return window.confirm(
      `${t("以下发票将由贷项通知单减抵：", "These invoices will be reduced by credit notes:")}\n\n` +
      affected.join("\n") +
      `\n\n${t("是否继续附加？", "Continue attaching?")}`
    );
  };

  const fetchPoolVatBuckets = async (rows: any[]): Promise<Map<string, any[]>> => {
    const out = new Map<string, any[]>();
    const uuids = Array.from(new Set(rows
      .map((p: any) => String(p?.uuid || "").trim().toUpperCase())
      .filter(Boolean)));
    if (uuids.length === 0) return out;
    try {
      const result = await invoke<any[]>("get_pool_vat_breakdown", { uuids });
      for (const r of result || []) {
        const key = String(r?.uuid || "").trim().toUpperCase();
        if (!key) continue;
        out.set(key, Array.isArray(r.buckets) ? r.buckets : []);
      }
    } catch (e) {
      console.warn("VAT breakdown lookup failed; falling back to invoice average", e);
    }
    return out;
  };

  const poolToImportEntries = (p: any, vatBuckets?: any[]) => {
    const net = Number(p.net_amount ?? 0);
    const offset = creditOffsetForInvoice(p);
    const effNet = Math.max(0, Math.round((net - offset.net) * 100) / 100);
    const whtPct = net > 0 ? Math.round(((p.total_wht ?? 0) / net) * 100) : 0;
    const creditNet = Math.min(offset.net, net);
    const creditVat = Math.min(offset.vat, Number(p.total_vat ?? 0));
    const creditWht = Math.min(offset.wht, Number(p.total_wht ?? 0));
    const serviceName = providerCodeCanonicalServiceName(p.seller_name, p.seller_tax_id, p.invoice_id);
    const buckets = (Array.isArray(vatBuckets) ? vatBuckets : [])
      .map((b: any) => ({
        vat_rate: Number(b?.vat_rate) || 0,
        net_amount: Number(b?.net_amount) || 0,
      }))
      .filter((b: any) => b.net_amount > 0);
    const bucketTotal = buckets.reduce((sum: number, b: any) => sum + b.net_amount, 0);
    const allocations: { amount: number; vat_rate: number }[] = [];
    if (buckets.length > 0 && bucketTotal > 0) {
      let allocated = 0;
      buckets.forEach((b: any, i: number) => {
        const amount = i === buckets.length - 1
          ? Math.max(0, Math.round((effNet - allocated) * 100) / 100)
          : Math.max(0, Math.round((effNet * b.net_amount / bucketTotal) * 100) / 100);
        allocated += amount;
        allocations.push({ amount, vat_rate: b.vat_rate });
      });
    } else {
      const vatPct = net > 0 ? Math.round(((p.total_vat ?? 0) / net) * 100) : 14;
      allocations.push({ amount: effNet, vat_rate: vatPct });
    }
    return allocations.map((part, index) => ({
      provider_code: "A1",
      service_name: serviceName,
      amount: part.amount.toFixed(2),
      rate: importRateForPoolInvoice(p),
      free_wht: false,
      wht_rate: `${whtPct}%`,
      vat_rate: `${Math.round(part.vat_rate * 100) / 100}%`,
      temp_labour: false,
      attached_invoice: p.invoice_id,
      seller_tax_id: p.seller_tax_id || "",
      company_name: p.seller_name || "",
      attached_uuid: p.uuid || "",
      ...(index === 0 && offset.ids.length > 0 ? {
        credit_note_ids: offset.ids,
        credit_net: creditNet.toFixed(2),
        credit_vat: creditVat.toFixed(2),
        credit_wht: creditWht.toFixed(2),
      } : {}),
    }));
  };

  const poolToBankInvoice = (p: any) => {
    const offset = creditOffsetForInvoice(p);
    const net = Number(p.net_amount ?? 0);
    const vat = Number(p.total_vat ?? 0);
    const wht = Number(p.total_wht ?? 0);
    return {
      invoice_no: p.invoice_id,
      seller_tax_id: p.seller_tax_id || "",
      amount: Math.max(0, net - offset.net).toFixed(2),
      vat: Math.max(0, vat - offset.vat).toFixed(2),
      wht: Math.max(0, wht - offset.wht).toFixed(2),
      company_name: p.seller_name || "",
      attached_invoice: p.invoice_id,
      attached_uuid: p.uuid || "",
      currency: p.currency || "EGP",
      exchange_rate: p.exchange_rate || 0,
      ...creditMetaForPool(p),
    };
  };

  // Resolve the pool row ids behind a document's attached rows. Uses the
  // current pool snapshot so it can run before a background pool refresh.
  const attachedPoolRowIds = (entries: any[], isImport: boolean): number[] => {
    const poolIds = new Set(poolList.map((x: any) => x.invoice_id));
    return Array.from(new Set(entries
      .filter((e: any) => e.attached_invoice && poolIds.has(e.attached_invoice))
      .map((e: any) => {
        const pi = e.attached_uuid
          ? poolList.find((x: any) => x.uuid === e.attached_uuid)
          : poolList.find((x: any) => x.invoice_id === e.attached_invoice &&
              (isImport || !e.seller_tax_id || !x.seller_tax_id || x.seller_tax_id === e.seller_tax_id));
        return pi?.id;
      })
      .filter((x): x is number => x != null)));
  };

  // Run validation for the given pool rows. Non-silent runs open the result
  // modal right away with a loading state so the user gets immediate feedback
  // while Rust parses and checks the attached invoices. A sequence token keeps
  // an older slow response from replacing results the user just triggered.
  const runPoolValidation = async (
    ids: number[],
    formJson: string,
    opts: { silent?: boolean; isActive?: () => boolean } = {},
  ): Promise<any[]> => {
    const uniqueIds = Array.from(new Set(ids.filter((x): x is number => x != null)));
    if (uniqueIds.length === 0) return [];
    const seq = ++etaValidateSeqRef.current;
    const silent = !!opts.silent;
    if (!silent) {
      setEtaValidating(true);
      setEtaResult([]);
      setResultSearch("");
      setResultLimit(60);
      setShowEtaResult(true);
    }
    try {
      const results = await invoke<any[]>("validate_from_pool", { ids: uniqueIds, formJson });
      if (seq !== etaValidateSeqRef.current || (opts.isActive && !opts.isActive())) return [];
      if (results?.length) showEtaResults(results, silent);
      else if (!silent) setShowEtaResult(false);
      return results || [];
    } finally {
      if (seq === etaValidateSeqRef.current) setEtaValidating(false);
    }
  };

  // Validate every pool-attached entry currently in the document against the
  // document fields and open the validation result modal. Shared by the single
  // "Add" button and the "Attach Selected" batch button so both behave the same.
  const validateImportEntries = async (entries: any[]) => {
    const poolRowIds = attachedPoolRowIds(entries, true);
    if (poolRowIds.length === 0) return;
    try {
      await runPoolValidation(poolRowIds, JSON.stringify(formRef.current));
    } catch (e: any) {
      showAlert(`${t("验证失败", "Validation failed")}: ${e.message || e}`);
    }
  };

  // Validate every pool-attached invoice/entry currently in the document and
  // show the result modal. Works for the live document and for a loaded saved
  // document, because attached invoices stay claimed (and thus present) in the
  // invoice pool. Handles both bank (invoices) and import (import_entries).
  const validateAttachedInvoices = async () => {
    const cur: any = formRef.current;
    const isImp = cur.doc_type === "import";
    const entries = isImp ? (cur.import_entries ?? []) : (cur.invoices ?? []);
    const poolIds = new Set(poolList.map((x: any) => x.invoice_id));
    const attachedCount = entries.filter((e: any) => e.attached_invoice && poolIds.has(e.attached_invoice)).length;
    if (attachedCount === 0) {
      showAlert(t("本文档没有可验证的已附加发票", "This document has no attached invoices to validate"));
      return;
    }
    const poolRowIds = attachedPoolRowIds(entries, isImp);
    if (poolRowIds.length === 0) {
      showAlert(t("在发票池中找不到已附加的发票", "Attached invoices were not found in the pool"));
      return;
    }
    try {
      await runPoolValidation(poolRowIds, JSON.stringify(cur));
    } catch (e: any) {
      showAlert(`${t("验证失败", "Validation failed")}: ${e.message || e}`);
    }
  };

  // Re-validate the current document's attached invoices; fall back to showing
  // the last cached report when the document has no attached invoices.
  const openValidationResults = async () => {
    const cur: any = formRef.current;
    const arr = cur.doc_type === "import" ? (cur.import_entries ?? []) : (cur.invoices ?? []);
    if (arr.some((e: any) => e.attached_invoice)) {
      await validateAttachedInvoices();
      return;
    }
    if (etaResult && etaResult.length > 0) {
      setResultLimit(60);
      setShowEtaResult(true);
      return;
    }
    showAlert(t("本文档没有可验证的已附加发票", "This document has no attached invoices to validate"));
  };

  // Check/claim a pool invoice in the cloud BEFORE attaching it to the local
  // document. Previously attach mutated the form first and only logged a
  // conflict, leaving the document/validation looking successful while the
  // cloud row belonged to another document. A missing row or offline error
  // still attaches locally and leaves the pending claim queued for upload.
  const precheckPoolRowClaim = async (
    p: any,
    serial: string,
  ): Promise<{ ok: true; claimedRemote: boolean } | { ok: false; owner: string; status: string }> => {
    if (!authUser || !p?.uuid) return { ok: true, claimedRemote: false };
    try {
      const result = await claimPoolInvoiceRemoteDetailed(p.uuid, serial);
      if (result.outcome === "conflict") {
        console.warn("attach blocked: cloud row is owned by another document", p.uuid, result.owner, result.status);
        return { ok: false, owner: result.owner || "", status: result.status || "used" };
      }
      return { ok: true, claimedRemote: result.outcome === "claimed" };
    } catch (e) {
      console.error("attach claim remote check failed", p.uuid, e);
      return { ok: true, claimedRemote: false };
    }
  };

  const showPoolAttachConflict = (count: number, owners: string[]) => {
    const uniqueOwners = Array.from(new Set(owners.map((o) => String(o || "").trim()).filter(Boolean)));
    const ownerText = uniqueOwners.join(", ");
    showAlert(t(
      `${count} 张发票已被另一文档认领${ownerText ? `（${ownerText}）` : ""}，无法添加到当前文档。发票池已刷新。`,
      `${count} invoice(s) are already claimed by another document${ownerText ? ` (${ownerText})` : ""} and cannot be added to this document. The pool was refreshed.`,
    ));
  };

  const markPoolRowUsedAfterClaim = async (p: any, serial: string, claimedRemote: boolean) => {
    try {
      await invoke("mark_pool_invoice_used", { id: p.id, snapshotId: 0, snapshotLabel: serial });
    } catch (e) {
      console.error("mark_pool_invoice_used failed after attach", p?.id, e);
    }
    // mark_pool_invoice_used enqueues a pending claim; if the guarded remote
    // claim already succeeded, acknowledge that local queue entry right away.
    if (claimedRemote && p?.uuid) await ackPendingPoolClaimLabel(p.uuid, serial);
  };

  // ETA invoices carry the buyer's tax ID in receiverId. Use it to fill a blank
  // document automatically, but never overwrite a value the user already set.
  const withBuyerTaxFromPool = (form: any, rows: any[]) => {
    // Bank documents always use CSCEC's recipient registration number. ETA
    // invoices carry it as receiverId, but the value is fixed for this app.
    if (form?.doc_type !== "import" && rows.length > 0) {
      return { ...form, buyer_tax_id: BUYER_TAX_ID };
    }
    if (String(form?.buyer_tax_id || "").trim()) return form;
    const buyer = rows
      .map((p: any) => normalizeTaxIdInput(p?.buyer_tax_id))
      .find(Boolean);
    return buyer ? { ...form, buyer_tax_id: buyer } : form;
  };

  const attachImportEntryFromPool = async (id: number) => {
    const p = poolList.find((x: any) => x.id === id);
    if (!p) return;
    const blocked = poolBlockedReason(p);
    if (blocked) {
      showAlert(blocked);
      return;
    }
    await ensureDraftNo();
    const serial = currentClaimLabel();
    const current = [...(formRef.current.import_entries ?? [])];
    const entryImp = (e: any) => ({
      ...e,
      provider_code: normalizeProviderCode(e.provider_code) || "A1",
      attached_invoice: p.invoice_id,
      attached_uuid: p.uuid || "",
      // The claimed invoice's seller is authoritative — a stale hidden seller
      // captured earlier (from the name or another invoice) must not survive.
      seller_tax_id: p.seller_tax_id || e.seller_tax_id || "",
    });
    // Match an existing typed service entry (by attached invoice or invoice id in
    // the service name). If found, just attach the pill instead of adding a row.
    const idx = current.findIndex((e: any) => entryMatchesPoolInvoice(e, p));
    if (idx >= 0) {
      const same = current[idx];
      const alreadySame = (String(same.attached_uuid || "").trim() && String(p.uuid || "").trim())
        ? String(same.attached_uuid).trim() === String(p.uuid).trim()
        : same.attached_invoice === p.invoice_id;
      if (alreadySame) {
        showAlert(t("该发票已在此文档中", "This invoice is already in this document"));
        return;
      }
    }
    if (!confirmCreditReductions([p])) return;
    // Confirm ownership BEFORE changing the open document. If another document
    // already owns this cloud row, leave the form untouched, explain why, and
    // refresh the pool so the stale local "available" row disappears.
    const pre = await precheckPoolRowClaim(p, serial);
    if (!pre.ok) {
      showPoolAttachConflict(1, [pre.owner]);
      void loadPool(true);
      return;
    }
    let nextEntries: any[];
    if (idx >= 0) {
      const same = current[idx];
      current[idx] = { ...entryImp(same), ...creditMetaForPool(p) };
      nextEntries = current;
    } else {
      const breakdown = await fetchPoolVatBuckets([p]);
      const key = String(p.uuid || "").trim().toUpperCase();
      nextEntries = [...current, ...poolToImportEntries(p, breakdown.get(key) || [])];
    }
    const prevForm = formRef.current;
    const nextForm = withBuyerTaxFromPool(
      { ...formRef.current, import_entries: nextEntries },
      [p],
    );
    formRef.current = nextForm;
    try {
      await recalc(nextForm);
    } catch (e) {
      formRef.current = prevForm;
      try { await recalc(prevForm); } catch {}
      if (pre.claimedRemote && p.uuid) {
        try { await releasePoolInvoiceRemote(p.uuid, serial); } catch {}
      }
      showAlert(`${t("添加失败", "Could not attach invoice")}: ${(e as any)?.message || e}`);
      return;
    }
    await markPoolRowUsedAfterClaim(p, serial, pre.claimedRemote);
    // Start validation right away (the modal opens with a loading state) and
    // refresh/sync the pool in the background instead of delaying the results.
    const validation = validateImportEntries(nextEntries);
    void loadPool();
    await validation;
  };

  const attachBatchImportEntriesFromPool = async (rowIds: number[]) => {
    const uniqueIds = Array.from(new Set(rowIds));
    if (uniqueIds.length === 0) return;
    await ensureDraftNo();
    const serial = currentClaimLabel();
    const current = [...(formRef.current.import_entries ?? [])];
    const items = uniqueIds.map(id => poolList.find((x: any) => x.id === id)).filter(Boolean) as any[];
    const usable = items.filter(p => isInvoiceUsable(p.id));
    const blockedCount = items.length - usable.length;
    if (blockedCount > 0) {
      showAlert(`${t("部分文档是贷项通知单、已被取消或已拒绝，无法使用", "Some documents are credit notes or were cancelled/rejected and cannot be used")} (${blockedCount})`);
    }
    if (usable.length === 0) return;
    const candidateList: { p: any; idx: number }[] = [];
    const alreadyInDoc: any[] = [];
    for (const p of usable) {
      const idx = current.findIndex((e: any) => entryMatchesPoolInvoice(e, p));
      if (idx >= 0) {
        const same = current[idx];
        const alreadySame = (String(same.attached_uuid || "").trim() && String(p.uuid || "").trim())
          ? String(same.attached_uuid).trim() === String(p.uuid).trim()
          : same.attached_invoice === p.invoice_id;
        if (alreadySame) { alreadyInDoc.push(p); continue; }
        candidateList.push({ p, idx });
      } else {
        candidateList.push({ p, idx: -1 });
      }
    }
    if (candidateList.length === 0) {
      if (alreadyInDoc.length > 0) showAlert(t("选中的发票已在此文档中", "Selected invoices are already in this document"));
      return;
    }
    if (!confirmCreditReductions(candidateList.map(c => c.p))) return;
    const allowed: { p: any; idx: number; claimedRemote: boolean }[] = [];
    const conflictOwners: string[] = [];
    let conflictCount = 0;
    // Check ownership in parallel: attaching a batch used to wait for one
    // sequential network round-trip per invoice before showing validation.
    const checks = await Promise.all(candidateList.map(async c => ({
      c,
      pre: await precheckPoolRowClaim(c.p, serial),
    })));
    for (const { c, pre } of checks) {
      if (!pre.ok) {
        conflictCount += 1;
        conflictOwners.push(pre.owner);
      } else {
        allowed.push({ ...c, claimedRemote: pre.claimedRemote });
      }
    }
    if (conflictCount > 0) showPoolAttachConflict(conflictCount, conflictOwners);
    if (allowed.length === 0) {
      if (conflictCount > 0) void loadPool(true);
      return;
    }
    const newRows = allowed.filter(c => c.idx < 0).map(c => c.p);
    const breakdownMap = await fetchPoolVatBuckets(newRows);
    const entries = [...current];
    for (const c of allowed) {
      const { p } = c;
      if (c.idx >= 0) {
        const same = entries[c.idx];
        entries[c.idx] = {
          ...same,
          provider_code: normalizeProviderCode(same.provider_code) || "A1",
          attached_invoice: p.invoice_id,
          attached_uuid: p.uuid || "",
          // The claimed invoice's seller wins over any stale hidden seller.
          seller_tax_id: p.seller_tax_id || same.seller_tax_id || "",
          ...creditMetaForPool(p),
        };
      } else {
        const key = String(p.uuid || "").trim().toUpperCase();
        entries.push(...poolToImportEntries(p, breakdownMap.get(key) || []));
      }
    }
    const allowedRows = allowed.map(c => c.p);
    const prevForm = formRef.current;
    const nextForm = withBuyerTaxFromPool(
      { ...formRef.current, import_entries: entries },
      allowedRows,
    );
    formRef.current = nextForm;
    try {
      await recalc(nextForm);
    } catch (e) {
      formRef.current = prevForm;
      try { await recalc(prevForm); } catch {}
      for (const c of allowed) {
        if (c.claimedRemote && c.p.uuid) {
          try { await releasePoolInvoiceRemote(c.p.uuid, serial); } catch {}
        }
      }
      showAlert(`${t("添加失败", "Could not attach invoices")}: ${(e as any)?.message || e}`);
      return;
    }
    try {
      await invoke("mark_pool_invoices_used", { ids: allowedRows.map(p => p.id), snapshotId: 0, snapshotLabel: serial });
    } catch {}
    for (const c of allowed) {
      if (c.claimedRemote && c.p.uuid) await ackPendingPoolClaimLabel(c.p.uuid, serial);
    }
    const validation = validateImportEntries(entries);
    void loadPool();
    await validation;
  };

  const attachFromPool = async (id: number) => {
    if (data.doc_type === "import") return attachImportEntryFromPool(id);
    const p = poolList.find((x: any) => x.id === id);
    if (!p) return;
    const blocked = poolBlockedReason(p);
    if (blocked) {
      showAlert(blocked);
      return;
    }
    const currentInvoices = [...(formRef.current.invoices ?? [])];
    if (currentInvoices.some(inv => invoiceMatchesPoolRow(inv, p))) {
      showAlert(t("该发票已在此文档中", "This invoice is already in this document"));
      return;
    }
    if (!confirmCreditReductions([p])) return;
    await ensureDraftNo();
    const serial = currentClaimLabel();
    const pre = await precheckPoolRowClaim(p, serial);
    if (!pre.ok) {
      showPoolAttachConflict(1, [pre.owner]);
      void loadPool(true);
      return;
    }
    const arr = [...currentInvoices, poolToBankInvoice(p)];
    const prevForm = formRef.current;
    const nextForm = withBuyerTaxFromPool(
      { ...formRef.current, invoices: arr },
      [p],
    );
    formRef.current = nextForm;
    try {
      await recalc(nextForm);
    } catch (e) {
      formRef.current = prevForm;
      try { await recalc(prevForm); } catch {}
      if (pre.claimedRemote && p.uuid) {
        try { await releasePoolInvoiceRemote(p.uuid, serial); } catch {}
      }
      showAlert(`${t("添加失败", "Could not attach invoice")}: ${(e as any)?.message || e}`);
      return;
    }
    await markPoolRowUsedAfterClaim(p, serial, pre.claimedRemote);
    // Compare every pool-attached invoice still in this document against the
    // bank document fields, so adding multiple invoices one-by-one always shows
    // the full set of comparisons together. Validate immediately; the pool
    // refresh/sync continues in the background.
    const validation = (async () => {
      const poolRowIds = attachedPoolRowIds(arr, false);
      if (poolRowIds.length === 0) return;
      try {
        await runPoolValidation(poolRowIds, JSON.stringify(formRef.current));
      } catch (e: any) {
        showAlert(`${t("验证失败", "Validation failed")}: ${e.message || e}`);
      }
    })();
    void loadPool();
    await validation;
  };

  const attachBatchFromPool = async (rowIds: number[]) => {
    if (data.doc_type === "import") return attachBatchImportEntriesFromPool(rowIds);
    const uniqueIds = Array.from(new Set(rowIds));
    if (uniqueIds.length === 0) return;
    const currentInvoices = [...(formRef.current.invoices ?? [])];
    const items = uniqueIds.map(id => poolList.find((x: any) => x.id === id)).filter(Boolean);
    const samePoolItem = (a: any, b: any) =>
      (String(a.uuid || "").trim() && String(b.uuid || "").trim())
        ? String(a.uuid).trim() === String(b.uuid).trim()
        : (a.invoice_id === b.invoice_id && String(a.seller_tax_id || "").trim() === String(b.seller_tax_id || "").trim());
    const already = items.filter(p => currentInvoices.some(inv => invoiceMatchesPoolRow(inv, p!)));
    const fresh = items.filter(p => !already.some(a => samePoolItem(a!, p!)) && isInvoiceUsable(p!.id));
    const blockedCount = items.length - already.length - fresh.length;
    if (blockedCount > 0) {
      showAlert(`${t("部分文档是贷项通知单、已被取消或已拒绝，无法使用", "Some documents are credit notes or were cancelled/rejected and cannot be used")} (${blockedCount})`);
    }
    if (fresh.length === 0) {
      if (blockedCount === 0) {
        showAlert(t("选中的发票已在此文档中", "Selected invoices are already in this document"));
      }
      return;
    }
    if (!confirmCreditReductions(fresh)) return;
    await ensureDraftNo();
    const serial = currentClaimLabel();
    const allowed: { p: any; claimedRemote: boolean }[] = [];
    const conflictOwners: string[] = [];
    let conflictCount = 0;
    const checks = await Promise.all(fresh.map(async p => ({
      p,
      pre: await precheckPoolRowClaim(p!, serial),
    })));
    for (const { p, pre } of checks) {
      if (!pre.ok) {
        conflictCount += 1;
        conflictOwners.push(pre.owner);
      } else {
        allowed.push({ p, claimedRemote: pre.claimedRemote });
      }
    }
    if (conflictCount > 0) showPoolAttachConflict(conflictCount, conflictOwners);
    if (allowed.length === 0) {
      if (conflictCount > 0) void loadPool(true);
      return;
    }
    const allowedRows = allowed.map(a => a.p);
    const arr = [
      ...currentInvoices,
      ...allowedRows.map((p) => poolToBankInvoice(p)),
    ];
    const prevForm = formRef.current;
    const nextForm = withBuyerTaxFromPool(
      { ...formRef.current, invoices: arr },
      allowedRows,
    );
    formRef.current = nextForm;
    try {
      await recalc(nextForm);
    } catch (e) {
      formRef.current = prevForm;
      try { await recalc(prevForm); } catch {}
      for (const a of allowed) {
        if (a.claimedRemote && a.p.uuid) {
          try { await releasePoolInvoiceRemote(a.p.uuid, serial); } catch {}
        }
      }
      showAlert(`${t("添加失败", "Could not attach invoices")}: ${(e as any)?.message || e}`);
      return;
    }
    const allowedIds = allowedRows.map(p => p!.id);
    try {
      await invoke("mark_pool_invoices_used", { ids: allowedIds, snapshotId: 0, snapshotLabel: serial });
    } catch {}
    for (const a of allowed) {
      if (a.claimedRemote && a.p.uuid) await ackPendingPoolClaimLabel(a.p.uuid, serial);
    }
    const validation = (async () => {
      const poolRowIds = attachedPoolRowIds(arr, false);
      if (poolRowIds.length === 0) return;
      try {
        await runPoolValidation(poolRowIds, JSON.stringify(formRef.current));
      } catch (e: any) {
        showAlert(`${t("验证失败", "Validation failed")}: ${e.message || e}`);
      }
    })();
    void loadPool();
    await validation;
  };

  // ── Pool claim release ────────────────────────────────────────────────────
  // One path for every "put this invoice back in the pool" action: document
  // row delete, pool Unclaim, mark-unpaid, and moving invoices to a new
  // document. Local SQLite, Supabase and the rendered list are updated
  // together, so the pool never keeps showing a stale "Claimed" badge.
  type PoolReleaseSummary = { released: number; conflicts: { uuid: string; owner: string }[] };
  const releasePoolRows = (rows: any[]): Promise<PoolReleaseSummary> => {
    const run = async (): Promise<PoolReleaseSummary> => {
      const pendingSync = poolSyncPromiseRef.current;
      if (pendingSync) {
        try { await pendingSync; } catch {}
      }
    const eligible = rows.filter((r) => r && r.id != null && r.status === "used");
    const summary: PoolReleaseSummary = { released: 0, conflicts: [] };
    if (eligible.length === 0) return summary;
    // Keep a concurrent periodic sync from pulling the old "used" row back
    // while the release is still travelling to Supabase.
    poolSyncInFlight.current = true;
    try {
      const ids = new Set<number>(eligible.map((r) => r.id));
      // Optimistic repaint: the card flips to Unclaimed immediately, before the
      // SQLite/Supabase round-trip finishes.
      setPoolList((prev: any[]) => prev.map((p: any) =>
        ids.has(p.id) ? { ...p, status: "available", used_by_label: "" } : p
      ));
      invalidateView("pool", "suppliers");
      for (const r of eligible) {
        try { await invoke("mark_pool_invoice_available", { id: r.id }); }
        catch (e) { console.error("mark_pool_invoice_available failed", r.id, e); }
      }
      // Release the cloud claim conditionally. A stale local row must never
      // clear a claim another device made after this device last pulled. When
      // the cloud row now belongs to another document, restore that ownership
      // locally instead of pretending the unclaim succeeded.
      if (authUser) {
        for (const r of eligible) {
          const expected = String(r.used_by_label || "").trim();
          if (!r.uuid) { summary.released += 1; continue; }
          try {
            const result = await releasePoolInvoiceRemote(r.uuid, expected);
            if (result.outcome === "released" || result.outcome === "available" || result.outcome === "missing") {
              clearPendingPoolUnclaim(r.uuid, expected);
              summary.released += 1;
            } else {
              // other_owner: the cloud row is still claimed, by a newer document.
              const owner = String(result.owner || "").trim();
              clearPendingPoolUnclaim(r.uuid, expected);
              summary.conflicts.push({ uuid: r.uuid, owner });
              try {
                await invoke("mark_pool_invoice_used", { id: r.id, snapshotId: 0, snapshotLabel: owner });
                if (r.uuid) await invoke("ack_pool_claim_label", { uuid: r.uuid, usedByLabel: owner });
              } catch (restoreErr) {
                console.error("restore pool ownership after release conflict failed", r.uuid, restoreErr);
              }
            }
          } catch (e) {
            console.error("releasePoolInvoiceRemote failed", r.uuid, e);
            setPendingPoolUnclaim(r.uuid, expected);
            // The local intent is kept and retried after reconnecting.
            summary.released += 1;
          }
        }
      } else {
        // Remember the unclaim so it can be sent after the next sign-in.
        for (const r of eligible) {
          const expected = String(r.used_by_label || "").trim();
          if (r.uuid) setPendingPoolUnclaim(r.uuid, expected);
          summary.released += 1;
        }
      }
      // Re-read the authoritative local state (also refreshes any other row that
      // changed in the meantime) and mark the pool view fresh again.
      try {
        setPoolList(await invoke<any[]>("list_invoice_pool_summary"));
        setPoolPageNonce((n) => n + 1);
        markViewLoaded("pool", "pool");
      } catch (e) { console.error("refresh pool after release failed", e); }
      return summary;
    } finally {
      poolSyncInFlight.current = false;
    }
    };
    // Serialize releases: two rapid unclaims must not interleave their
    // optimistic updates and pending-unclaim bookkeeping.
    const task = poolReleaseQueueRef.current.then(run, run);
    poolReleaseQueueRef.current = task.then(() => undefined, () => undefined);
    return task;
  };

  // Resolve the pool rows a saved document references. Claims that now belong
  // to a different document are deliberately excluded: marking an old unpaid
  // document must never steal an invoice that was already moved elsewhere.
  const documentPoolRows = async (doc: any, label: string): Promise<any[]> => {
    let pool: any[] = poolList;
    try { pool = await invoke<any[]>("list_invoice_pool_summary"); } catch {}
    const wantedLabels = new Set<string>();
    if (label) wantedLabels.add(label);
    const draftNo = Number(doc?.draft_no);
    if (Number.isFinite(draftNo) && draftNo >= 1) wantedLabels.add(draftLabel(draftNo));
    const rows: any[] = [];
    const seen = new Set<number>();
    const add = (uuid: string, no: string, seller: string) => {
      const u = String(uuid || "").trim().toUpperCase();
      const n = String(no || "").trim();
      const s = String(seller || "").trim();
      if (!u && !n) return;
      const matches = u
        ? pool.filter((p: any) => String(p.uuid || "").trim().toUpperCase() === u)
        : pool.filter((p: any) => String(p.invoice_id || "").trim() === n &&
            (!s || !String(p.seller_tax_id || "").trim() || String(p.seller_tax_id || "").trim() === s));
      for (const m of matches) {
        if (m.status !== "used" || seen.has(m.id)) continue;
        const by = String(m.used_by_label || "").trim();
        if (by && wantedLabels.size > 0 && !wantedLabels.has(by)) continue;
        seen.add(m.id);
        rows.push(m);
      }
    };
    if (isImportDocument(doc)) {
      (doc?.import_entries || []).forEach((e: any) => add(e.attached_uuid, e.attached_invoice, e.seller_tax_id));
    } else {
      (doc?.invoices || []).forEach((inv: any) => add(inv.attached_uuid, inv.attached_invoice || inv.invoice_no, inv.seller_tax_id));
    }
    return rows;
  };

  const paidClaimCount = (doc: any): number =>
    activeDocumentInvoices(doc).filter((i: any) => i?.attached_invoice).length;

  const detachAttachedInvoices = (doc: any): any => {
    if (isImportDocument(doc)) {
      return { ...doc, import_entries: (doc?.import_entries || []).filter((e: any) => !e?.attached_invoice) };
    }
    return { ...doc, invoices: (doc?.invoices || []).filter((i: any) => !i?.attached_invoice) };
  };

  // Remove only the document rows that reference the pool rows being released
  // or deleted. A free-text row that merely contains a matching invoice number
  // is left alone: only actual claims (attached_invoice / attached_uuid) count.
  const documentWithoutPoolRows = (doc: any, rows: any[]): any => {
    if (!rows.length) return doc;
    const matches = (row: any, poolRow: any) => {
      if (!row?.attached_invoice && !row?.attached_uuid) return false;
      const rowUuid = String(row.attached_uuid || "").trim().toUpperCase();
      const poolUuid = String(poolRow?.uuid || "").trim().toUpperCase();
      if (rowUuid && poolUuid) return rowUuid === poolUuid;
      const rowNo = String(row.attached_invoice || row.invoice_no || "").trim();
      const poolNo = String(poolRow?.invoice_id || "").trim();
      if (!rowNo || !poolNo || rowNo !== poolNo) return false;
      const rowSeller = normalizeTaxIdInput(
        row.seller_tax_id || (isImportDocument(doc) ? entrySellerOf(row) : ""),
      );
      const poolSeller = normalizeTaxIdInput(poolRow?.seller_tax_id);
      return !rowSeller || !poolSeller || rowSeller === poolSeller;
    };
    if (isImportDocument(doc)) {
      const entries = doc?.import_entries || [];
      const next = entries.filter((e: any) => !rows.some((p: any) => matches(e, p)));
      return next.length === entries.length ? doc : { ...doc, import_entries: next };
    }
    const invoices = doc?.invoices || [];
    const next = invoices.filter((i: any) => !rows.some((p: any) => matches(i, p)));
    return next.length === invoices.length ? doc : { ...doc, invoices: next };
  };

  // Keep the open form and its saved snapshot in step when a pool invoice is
  // unclaimed or deleted. Patching the stored snapshot is important: otherwise
  // reopening the document would restore the old claim and bring the pill back.
  const removePoolRowsFromOpenDocument = async (rows: any[]) => {
    const targets = rows.filter(Boolean);
    if (!targets.length) return;
    const current = formRef.current;
    const wasClean = savedFormRef.current === current;
    const visible = documentWithoutPoolRows(current, targets);
    if (visible !== current) {
      formRef.current = visible;
      if (wasClean) savedFormRef.current = visible;
      await recalc(visible);
      queueFlush();
    }
    const target = overwriteTargetRef.current;
    if (!target) return;
    if (target.remote && !authUserRef.current) {
      showAlert(t(
        "会话已失效，无法更新云端快照。请重新登录后再试。",
        "Your session has expired, so the cloud snapshot cannot be updated. Please sign in again."
      ));
      return;
    }
    try {
      const raw = target.remote
        ? await loadSnapshotRemote(target.id)
        : await invoke<string>("load_history", { id: target.id });
      const base = raw ? JSON.parse(raw) : {};
      const patched = documentWithoutPoolRows(base, targets);
      if (patched === base) return;
      const dataJson = JSON.stringify(patched);
      if (target.remote) {
        await updateSnapshotRemote(target.id, target.label, "", dataJson);
      } else {
        await invoke("update_history_data", { id: target.id, dataJson });
      }
      setSynced(true);
      loadHistoryList(historySearch);
      loadSavedDocsIndex();
    } catch (e: any) {
      showAlert(`${t("更新已保存文档失败", "Could not update the saved document")}: ${e.message || e}`);
    }
  };

  // A pool row can be referenced by saved snapshots other than the one that is
  // currently open (for example an older document still carrying the invoice
  // after the pool row was unclaimed). Left behind, that stale reference keeps
  // the duplicate-payment blocker alive on the new/correct document, so remove
  // the released rows from every saved document that still mentions them.
  const summaryReferencesPoolRow = (summary: any, poolRow: any): boolean => {
    if (!summary || !poolRow) return false;
    const list = Array.isArray(summary.invoices) ? summary.invoices : [];
    const poolUuid = String(poolRow.uuid || "").trim().toUpperCase();
    const poolNo = String(poolRow.invoice_id || "").trim();
    const poolSeller = normalizeTaxIdInput(poolRow.seller_tax_id || "");
    return list.some((inv: any) => {
      if (!inv || typeof inv !== "object") return false;
      const invUuid = String(inv.uuid || "").trim().toUpperCase();
      if (poolUuid && invUuid) return poolUuid === invUuid;
      const invNo = String(inv.no || "").trim();
      if (!poolNo || invNo !== poolNo) return false;
      const invSeller = normalizeTaxIdInput(inv.seller || "");
      return !invSeller || !poolSeller || invSeller === poolSeller;
    });
  };

  const detachPoolRowsFromSavedDocuments = async (rows: any[]): Promise<number> => {
    const targets = rows.filter(Boolean);
    if (!targets.length) return 0;
    type Candidate = { id: number; remote: boolean; label: string };
    const candidates = new Map<string, Candidate>();
    const add = (id: any, remote: boolean, label: any, summary: any) => {
      if (id == null || !summary) return;
      if (!targets.some((p) => summaryReferencesPoolRow(summary, p))) return;
      const key = `${remote ? "r" : "l"}:${id}`;
      if (!candidates.has(key)) candidates.set(key, { id: Number(id), remote, label: String(label || "") });
    };
    for (const d of (savedDocsIndex || []) as any[]) {
      add(d.id, d.remote === true, d.label, d);
    }
    try {
      const local = await listLocalSnapshotSummaries("");
      for (const h of local) add(h.id, false, h.label, resolveSnapshotSummary(h));
    } catch (e) {
      console.warn("local summary scan for claim cleanup failed", e);
    }
    if (authUser) {
      try {
        const remote = await listSnapshotSummariesRemote("");
        for (const r of remote) add(r.id, true, r.label, resolveSnapshotSummary(r));
      } catch (e) {
        console.warn("remote summary scan for claim cleanup failed", e);
      }
    }
    const open = overwriteTargetRef.current;
    let patched = 0;
    for (const c of candidates.values()) {
      // The open document (and its save target) is patched directly by
      // removePoolRowsFromOpenDocument / applyPaidStatus.
      if (open && Number(open.id) === c.id && (open.remote === true) === c.remote) continue;
      if (c.remote && !authUser) continue;
      try {
        const raw = c.remote
          ? await loadSnapshotRemote(c.id)
          : await invoke<string>("load_history", { id: c.id });
        if (!raw) continue;
        const base = JSON.parse(raw);
        const next = documentWithoutPoolRows(base, targets);
        if (next === base) continue;
        const dataJson = JSON.stringify(next);
        if (c.remote) {
          await updateSnapshotRemote(c.id, c.label, "", dataJson);
        } else {
          await invoke("update_history_data", { id: c.id, dataJson });
        }
        const summary = buildSnapshotSummary(next);
        setHistoryList((prev) => prev.map((h: any) => (
          Number(h.id) === c.id && (h.remote === true) === c.remote
            ? { ...h, ...summaryEntryFields(summary), ...(h.data_json ? { data_json: dataJson } : {}) }
            : h
        )));
        patched += 1;
      } catch (e) {
        console.error("detach released pool row from saved document failed", c, e);
      }
    }
    if (patched > 0) {
      try { await loadSavedDocsIndex(); } catch {}
      invalidateView("history", "suppliers");
    }
    return patched;
  };

  const rowsWithoutReleaseConflicts = (rows: any[], conflicts: { uuid: string; owner: string }[]): any[] => {
    if (!conflicts.length) return rows.filter(Boolean);
    const blocked = new Set(conflicts.map((c) => String(c.uuid || "").trim().toUpperCase()).filter(Boolean));
    return rows.filter((r) => r && (!r.uuid || !blocked.has(String(r.uuid).trim().toUpperCase())));
  };

  const detachReleasedPoolRows = async (rows: any[]) => {
    const targets = rows.filter(Boolean);
    if (!targets.length) return;
    await removePoolRowsFromOpenDocument(targets);
    await detachPoolRowsFromSavedDocuments(targets);
  };

  const paidDateLabel = (at: string): string => {
    if (!at) return "";
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return at;
    return d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
  };

  // Summary list rows intentionally omit data_json; fetch the full document
  // only when a metadata-only action (like Paid/Unpaid) actually needs it.
  const loadEntryDocument = async (entry: HistoryEntry): Promise<any> => {
    if (entry.data_json && entry.data_json.trim()) {
      try { return JSON.parse(entry.data_json); } catch {}
    }
    const raw = entry.remote && authUser
      ? await loadSnapshotRemote(entry.id)
      : await invoke<string>("load_history", { id: entry.id });
    return JSON.parse(raw || "{}");
  };

  const requestPaidChange = async (next: boolean, target: { kind: "current" } | { kind: "history"; entry: HistoryEntry }) => {
    if (target.kind === "history" && target.entry.doc_type === "import") {
      showAlert(t("进口文件没有付款状态。", "Import documents do not have a paid status."));
      return;
    }
    let doc: any = {};
    let label = "";
    try {
      if (target.kind === "current") {
        doc = formRef.current;
        label = (doc.doc_serial || "").trim() || currentClaimLabel();
      } else {
        doc = await loadEntryDocument(target.entry);
        label = String(doc.doc_serial || target.entry.label || "").trim();
      }
    } catch {
      if (target.kind === "history") label = String(target.entry.label || "").trim();
    }
    if (doc.doc_type === "import") {
      showAlert(t("进口文件没有付款状态。", "Import documents do not have a paid status."));
      return;
    }
    // Count the invoices that are actually claimed to this document right now,
    // not just every attached row (a row may already have been released).
    let count = paidClaimCount(doc);
    try { count = (await documentPoolRows(doc, label)).length; } catch {}
    setPaidDialog({ next, target, release: !next && count > 0, claimCount: count });
  };

  // Persist the paid flag only. For an open document we patch the stored
  // snapshot instead of saving the whole form, so unrelated unsaved edits are
  // never written by a simple status toggle.
  const applyPaidStatus = async (next: boolean, target: { kind: "current" } | { kind: "history"; entry: HistoryEntry }, release: boolean) => {
    const targetIsImport = target.kind === "current"
      ? formRef.current.doc_type === "import"
      : target.entry.doc_type === "import";
    if (targetIsImport) return;
    const at = next ? new Date().toISOString() : "";
    const by = next ? (authUser || "local") : "";
    setPaidBusy(true);
    try {
      let released = 0;
      let releaseConflicts: { uuid: string; owner: string }[] = [];
      let docForRelease: any = null;
      let releaseLabel = "";
      let changedLabel = "";

      if (target.kind === "current") {
        if (overwriteTarget?.remote && !authUser) {
          showAlert(t(
            "会话已失效，无法更新云端快照。请重新登录后再试。",
            "Your session has expired, so the cloud snapshot cannot be updated. Please sign in again."
          ));
          return;
        }
        const current = formRef.current;
        const wasClean = savedFormRef.current === current;
        const label = (current.doc_serial || "").trim() || currentClaimLabel();
        changedLabel = label;
        let baseDoc: any = current;
        if (overwriteTarget) {
          try {
            const raw = overwriteTarget.remote && authUser
              ? await loadSnapshotRemote(overwriteTarget.id)
              : await invoke<string>("load_history", { id: overwriteTarget.id });
            baseDoc = JSON.parse(raw || "{}");
          } catch (e) { console.error("load snapshot for paid toggle failed", e); }
        }
        const patched: any = { ...baseDoc, paid: next, paid_at: at, paid_by: by };
        const finalDoc = release ? detachAttachedInvoices(patched) : patched;
        const dataJson = JSON.stringify(finalDoc);
        if (overwriteTarget) {
          try {
            if (overwriteTarget.remote && authUser) {
              await updateSnapshotRemote(overwriteTarget.id, overwriteTarget.label, "", dataJson);
            } else {
              await invoke("update_history_data", { id: overwriteTarget.id, dataJson });
            }
            setSynced(true);
          } catch (e: any) {
            showAlert(`${t("保存付款状态失败", "Could not save payment status")}: ${e.message || e}`);
            return;
          }
        }
        formRef.current = release
          ? { ...detachAttachedInvoices(current), paid: next, paid_at: at, paid_by: by }
          : { ...current, paid: next, paid_at: at, paid_by: by };
        if (wasClean && overwriteTarget) savedFormRef.current = formRef.current;
        queueFlush();
        docForRelease = current;
        releaseLabel = label;
      } else {
        const h = target.entry;
        if (h.remote && !authUser) {
          showAlert(t(
            "会话已失效，无法更新云端快照。请重新登录后再试。",
            "Your session has expired, so the cloud snapshot cannot be updated. Please sign in again."
          ));
          return;
        }
        let parsed: any;
        try {
          parsed = await loadEntryDocument(h);
        } catch (e: any) {
          showAlert(`${t("保存付款状态失败", "Could not save payment status")}: ${e?.message || e}`);
          return;
        }
        const label = String(parsed.doc_serial || h.label || "").trim();
        changedLabel = h.label;
        const patched: any = { ...parsed, paid: next, paid_at: at, paid_by: by };
        const finalDoc = release ? detachAttachedInvoices(patched) : patched;
        const dataJson = JSON.stringify(finalDoc);
        try {
          if (h.remote && authUser) {
            await updateSnapshotRemote(h.id, h.label, h.notes || "", dataJson);
          } else {
            await invoke("update_history_data", { id: h.id, dataJson });
          }
        } catch (e: any) {
          showAlert(`${t("保存付款状态失败", "Could not save payment status")}: ${e.message || e}`);
          return;
        }
        const updatedSummary = buildSnapshotSummary(finalDoc);
        setHistoryList((prev) => prev.map((x) => x.id === h.id && x.remote === h.remote
          ? {
              ...x,
              ...(x.data_json ? { data_json: dataJson } : {}),
              paid: next, paid_at: at, paid_by: by,
              summary: updatedSummary,
              draft_no: updatedSummary.draft_no,
              doc_serial: updatedSummary.doc_serial,
            }
          : x));
        // If the same document is open in the editor, mirror the change there.
        const openLabel = (formRef.current.doc_serial || "").trim() || overwriteTarget?.label || "";
        if (openLabel && openLabel === h.label) {
          const wasClean = savedFormRef.current === formRef.current;
          formRef.current = release
            ? { ...detachAttachedInvoices(formRef.current), paid: next, paid_at: at, paid_by: by }
            : { ...formRef.current, paid: next, paid_at: at, paid_by: by };
          if (wasClean && overwriteTarget && overwriteTarget.label === h.label) savedFormRef.current = formRef.current;
          queueFlush();
        }
        docForRelease = parsed;
        releaseLabel = label || h.label;
      }

      if (release && docForRelease) {
        const rows = await documentPoolRows(docForRelease, releaseLabel);
        const releaseResult = await releasePoolRows(rows);
        released = releaseResult.released;
        releaseConflicts = releaseResult.conflicts;
        const releasedRows = rowsWithoutReleaseConflicts(rows, releaseConflicts);
        if (releasedRows.length) {
          try { await detachPoolRowsFromSavedDocuments(releasedRows); } catch {}
        }
        invalidateView("history");
      }
      // Rebuild the supplier/double-pay index so the new status is reflected
      // immediately anywhere the document list is used.
      try { await loadSavedDocsIndex(); } catch {}
      const what = next ? t("已标记为已付款", "Marked as paid") : t("已标记为未付款", "Marked as unpaid");
      const conflictExtra = releaseConflicts.length > 0
        ? ` · ${releaseConflicts.length} ${t("张发票仍由其他文档认领", "invoice(s) still claimed by another document")}`
        : "";
      const extra = (released > 0
        ? ` · ${released} ${t("张发票已退回发票池", "invoice(s) released to the pool")}`
        : (!next && (paidDialog?.claimCount ?? 0) > 0 && !release
          ? ` · ${t("发票仍保持认领状态", "invoices remain claimed")}`
          : "")) + conflictExtra;
      showAlert(`${what} (${changedLabel})${extra}`);
    } finally {
      setPaidBusy(false);
    }
  };

  const confirmPaidChange = async () => {
    const dlg = paidDialog;
    if (!dlg || paidBusy) return;
    setPaidDialog(null);
    await applyPaidStatus(dlg.next, dlg.target, dlg.release);
  };

  const unclaimPoolInvoice = async (id: number) => {
    const p = poolList.find((x: any) => x.id === id);
    if (!p) return;
    try {
      const result = await releasePoolRows([p]);
      // Remove a false/stale local attachment from the open document either way;
      // if another document owns the cloud claim, this document never owned it.
      await removePoolRowsFromOpenDocument([p]);
      // Also scrub the released claim from any other saved document that still
      // references this invoice, so it cannot keep blocking a new document with
      // a stale duplicate-payment warning.
      const releasedRows = rowsWithoutReleaseConflicts([p], result.conflicts);
      if (releasedRows.length) await detachPoolRowsFromSavedDocuments(releasedRows);
      if (result.conflicts.length > 0) {
        const owner = result.conflicts[0].owner;
        showAlert(owner
          ? `${t("这张发票目前由其他文档认领", "This invoice is currently claimed by another document")}: ${owner}`
          : t("这张发票目前由其他文档认领", "This invoice is currently claimed by another document"));
      }
    } catch (e: any) {
      showAlert(`${t("解除认领失败", "Unclaim failed")}: ${e.message || e}`);
    }
  };

  const openDocumentBySerial = async (serial: string) => {
    try {
      // The claim may belong to the document currently being edited (e.g. an
      // unsaved "Draft N"). In that case there's nothing to load/open locally —
      // the user is already on it, so close the pool and indicate as much.
      const currentLabel = currentClaimLabel();
      if (currentLabel === serial) {
        setShowPool(false);
        showAlert(t("这是当前正在编辑的文档", "This is the document you are currently editing"));
        return;
      }
      const wantDraftNo = /^Draft (\d+)$/i.exec(serial);
      let match: any = null;
      let matchRemote = false;
      // When signed in, the cloud list is the authoritative set shown in the
      // History browser; check it first so a stale local row with the same
      // label cannot shadow the current document.
      if (authUser) {
        try {
          const remote = await listSnapshotSummariesRemote(serial);
          match = remote.find((r: any) => r.label === serial);
          if (!match && wantDraftNo) {
            for (const r of remote) {
              if (resolveSnapshotSummary(r).draft_no === parseInt(wantDraftNo[1], 10)) { match = r; break; }
            }
          }
          matchRemote = !!match;
        } catch {}
      }
      if (!match) {
        const entries = await listLocalSnapshotSummaries(serial);
        match = entries.find((e: any) => e.label === serial);
        if (!match && wantDraftNo) {
          for (const e of entries) {
            if (resolveSnapshotSummary(e).draft_no === parseInt(wantDraftNo[1], 10)) { match = e; break; }
          }
        }
        matchRemote = false;
      }
      if (match) {
        setShowPool(false);
        await loadSnapshot(match.id, matchRemote, match.label || "");
      } else {
        showAlert(t("未找到对应文档的序列号", "No saved document found with this serial number"));
      }
    } catch (e: any) {
      showAlert(`${t("查找文档失败", "Failed to find document")}: ${e.message || e}`);
    }
  };

  const importToPool = async (mode: "files" | "folder" | "zip" = "files") => {
    if (poolImportProgress) return;
    try {
      let selection: any;
      if (mode === "folder") {
        selection = await open({ directory: true, multiple: false });
      } else if (mode === "zip") {
        selection = await open({ multiple: false, filters: [{ name: "ZIP archive", extensions: ["zip"] }] });
      } else {
        selection = await open({ multiple: true, filters: [{ name: "XML", extensions: ["xml"] }] });
      }
      if (!selection) return;
      const paths: string[] = (Array.isArray(selection) ? selection : [selection])
        .map((f: any) => typeof f === "string" ? f : f.path)
        .filter(Boolean);
      if (paths.length === 0) return;
      setPoolImportProgress({ processed: 0, total: 0, file: "", phase: "scanning", imported: 0, failed: 0 });
      // The importer runs on a background Rust thread with its own connection,
      // batched transactions, throttled progress and a minimal completion event
      // (counts + capped failures) instead of returning every parsed invoice.
      await invoke("start_pool_import", { paths });
    } catch (e: any) {
      setPoolImportProgress(null);
      showAlert(`${t("上传失败", "Upload failed")}: ${e?.message || e}`);
    }
  };

  const isInvoiceUsable = (id: number) => {
    const p = poolList.find((x: any) => x.id === id);
    return !p || poolRowUsable(p);
  };

  // Explains why a pool row cannot be attached, so credit notes / cancelled
  // invoices do not look like a generic "rejected" document.
  const poolBlockedReason = (p: any): string | null => {
    if (!p) return null;
    if (isCreditNote(p)) {
      return t("该文档是贷项通知单（credit note），不能加入付款文档", "This document is a credit note and cannot be added to a payment document");
    }
    if (isCancelledByCredit(p)) {
      const how = p.cancelled_via === "amount" ? ` (${t("按金额匹配", "matched by amount")})`
        : p.cancelled_via === "manual" ? ` (${t("手动指定", "selected manually")})` : "";
      return `${t("该发票已被贷项通知单取消", "Invoice cancelled by credit note")}: ${p.cancelled_by || ""}${how}`;
    }
    const creditOffset = creditOffsetForInvoice(p);
    if (creditOffset.ids.length > 0 && creditOffset.total + 0.02 >= Number(p.grand_total || 0)) {
      return `${t("该发票已被贷项通知单全额抵销，无法使用", "This invoice is fully offset by credit notes and cannot be used")}: ${creditOffset.ids.join(", ")}`;
    }
    if (p.doc_status && p.doc_status !== "Valid") {
      return `${t("发票已被拒绝或取消，无法使用", "Rejected/cancelled invoices cannot be used")}: ${p.invoice_id}`;
    }
    if (p.delete_requested_at != null) {
      return t("该发票待删除，无法使用", "This invoice is pending deletion and cannot be used");
    }
    return null;
  };

  // Candidate invoices a reference-less credit note may apply to: same seller,
  // currency, valid, issued on/before the credit note, and large enough to
  // absorb the credit (equal total fully cancels; smaller credit reduces).
  // Mirrors the rules enforced by Rust set_credit_note_target.
  const creditNoteCandidates = (cn: any): any[] => {
    if (!isCreditNote(cn)) return [];
    let refs: string[] = [];
    try { refs = JSON.parse(cn.references_json || "[]"); } catch { refs = []; }
    if (refs.some((r) => String(r || "").trim())) return [];
    const cnDate = String(cn.issue_date || "").slice(0, 10);
    const cnSeller = String(cn.seller_tax_id || "").trim();
    const cnCurrency = String(cn.currency || "EGP").trim().toUpperCase();
    return poolList.filter((x: any) => {
      if (String(x.uuid || "") === String(cn.uuid || "")) return false;
      if (isCreditNote(x) || isDebitNote(x)) return false;
      if (!cnSeller || String(x.seller_tax_id || "").trim() !== cnSeller) return false;
      if (String(x.currency || "EGP").trim().toUpperCase() !== cnCurrency) return false;
      if (Number(cn.grand_total || 0) > Number(x.grand_total || 0) + 0.02) return false;
      if (x.doc_status && x.doc_status !== "Valid") return false;
      if (x.delete_requested_at != null) return false;
      const invDate = String(x.issue_date || "").slice(0, 10);
      if (cnDate.length >= 10 && invDate.length >= 10 && invDate > cnDate) return false;
      if (isCancelledByCredit(x) && String(x.cancelled_by || "") !== String(cn.invoice_id || "")) return false;
      return true;
    });
  };

  const chooseCreditNoteTarget = async (cn: any, targetUuid: string) => {
    try {
      await invoke("set_credit_note_target", { creditUuid: cn.uuid, targetUuid });
      try {
        await setPoolCreditTargetRemote(cn.uuid, targetUuid);
      } catch (e) {
        showAlert(`${t("选择已在本机保存，但未能同步到其他设备", "Choice saved locally but could not sync to other devices")}: ${(e as any)?.message || e}`);
      }
      await loadPool();
    } catch (e) {
      showAlert(`${t("无法设置贷项通知单取消的发票", "Could not set the credit note target")}: ${(e as any)?.message || e}`);
    }
  };

  const autoValidateAttachedInvoices = async (isActive?: () => boolean) => {
    const cur = formRef.current;
    const entries = cur.doc_type === "import" ? cur.import_entries ?? [] : cur.invoices ?? [];
    const attached = entries.filter((e: any) => e?.attached_invoice);
    if (!attached.length) return;
    let poolRows: any[] = [];
    try {
      poolRows = await invoke<any[]>("list_invoice_pool_summary");
      if (isActive && !isActive()) return;
    } catch (e) {
      console.warn("auto validation skipped: pool summary unavailable", e);
      return;
    }
    const ids = attached.map((e: any) => {
      const row = e.attached_uuid
        ? poolRows.find((x: any) => x.uuid === e.attached_uuid)
        : poolRows.find((x: any) => x.invoice_id === e.attached_invoice &&
            (!e.seller_tax_id || !x.seller_tax_id || x.seller_tax_id === e.seller_tax_id));
      return row?.id;
    }).filter((id: any): id is number => id != null);
    if (!ids.length) return;
    try {
      await runPoolValidation(Array.from(new Set(ids)), JSON.stringify(cur), {
        silent: true,
        isActive,
      });
    } catch (e) {
      console.warn("auto validation failed", e);
    }
  };

  const showEtaResults = (results: any[], silent = false) => {
    setEtaResult(results);
    setEtaValidating(false);
    setResultSearch("");
    setResultLimit(60);
    if (!silent) setShowEtaResult(true);
    // Persist the ETA line descriptions onto the invoice rows so the queue can
    // show them after the document is reopened (validation results are not
    // stored with the snapshot). Never overwrite a description the user edited.
    try {
      const current = formRef.current;
      let changed = false;
      const byNo = new Map<string, any[]>();
      for (const r of results || []) {
        const no = String(r?.invoice?.invoice_id || "");
        if (!no) continue;
        const list = byNo.get(no);
        if (list) list.push(r); else byNo.set(no, [r]);
      }
      const invoices = (current.invoices ?? []).map((inv: any) => {
        if (String(inv.description || "").trim()) return inv;
        const candidates = byNo.get(String(inv.invoice_no || "")) || [];
        const match = candidates.find((r: any) => {
          const rSeller = String(r?.invoice?.seller_tax_id || "").trim();
          const iSeller = String(inv.seller_tax_id || "").trim();
          return !rSeller || !iSeller || rSeller === iSeller;
        });
        const desc = Array.from(new Set(
          (match?.invoice?.lines || [])
            .map((l: any) => String(l?.description || "").trim())
            .filter(Boolean),
        )).join("; ");
        if (!desc) return inv;
        changed = true;
        return { ...inv, description: desc };
      });
      if (changed) {
        formRef.current = { ...current, invoices };
        recalc(formRef.current);
        queueFlush();
      }
    } catch (e) {
      console.error("capture invoice descriptions failed", e);
    }
  };

  const exportValidationReport = async () => {
    if (!etaResult || etaResult.length === 0) return;
    try {
      const path = await save({ defaultPath: "Validation_Report.xlsx", filters: [{ name: "Excel", extensions: ["xlsx"] }] });
      if (!path) return;
      await invoke("export_validation_report", { results: etaResult, filePath: path });
      showAlert(t("报告已导出", "Report exported"));
    } catch (e: any) {
      showAlert(`${t("导出失败", "Export failed")}: ${e.message || e}`);
    }
  };

  const exportHistoryRegistry = async () => {
    try {
      const startDate = new Date(historyExportFrom + "T00:00:00");
      const endDate = new Date(historyExportTo + "T23:59:59.999");
      const rows: {
        serial: string;
        doc_type: string;
        seller_tax_id: string;
        company: string;
        invoices: string;
        net_payable: number;
        current_paid: number;
        final_decision: string;
        paid: boolean;
        bank_ref: string;
      }[] = [];
      const seen = new Set<string>();
      const candidates: { label: string; dataJson: string; seriesNo: string; entries: any[]; finalDecision: string; isPaid: boolean; bankRef: string }[] = [];
      const addCandidate = (label: string, dataJson: string, createdAt?: string) => {
        if (createdAt) {
          const c = new Date(createdAt);
          if (Number.isNaN(c.getTime()) || c < startDate || c > endDate) return;
        }
        let parsed: any;
        try { parsed = JSON.parse(dataJson); } catch { return; }
        const serial = parsed.doc_serial || label || "";
        if (!serial) return;
        const isImport = parsed.doc_type === "import";
        const finalDecision = String(parsed.final_decision || "");
        const isPaid = parsed.paid === true;
        // Apply the registry filters before de-duplicating so a filtered-out
        // cloud copy cannot block a qualifying local copy of the same serial.
        if (historyExportDecision !== "all" && finalDecision !== historyExportDecision) return;
        if (historyExportDocType !== "all" && historyExportDocType !== (isImport ? "import" : "bank")) return;
        if (historyExportPaid === "paid" && !isPaid) return;
        if (historyExportPaid === "unpaid" && isPaid) return;
        if (seen.has(serial)) return;
        seen.add(serial);
        const taxSet = new Set<string>();
        const coSet = new Set<string>();
        const invSet = new Set<string>();
        if (isImport) {
          (parsed.import_entries || []).forEach((e: any) => {
            if (e.attached_invoice) invSet.add(e.attached_invoice);
            if (e.company_name) coSet.add(e.company_name);
            // Attached entries belong to the claimed invoice's seller; a stray
            // "TAX ID: …" in the service name must not re-attribute the line.
            const tax = (e.attached_invoice || e.attached_uuid)
              ? (String(e.seller_tax_id || "").trim() || extractTaxIdFromName(e.service_name))
              : extractTaxIdFromName(e.service_name);
            if (tax) taxSet.add(tax);
          });
        } else {
          (parsed.seller_tax_ids || []).forEach((x: string) => x && taxSet.add(x));
          if (parsed.seller_tax_id) taxSet.add(parsed.seller_tax_id);
          (parsed.invoices || []).forEach((inv: any) => {
            if (inv.invoice_no) invSet.add(inv.invoice_no);
            if (inv.company_name) coSet.add(inv.company_name);
            if (inv.seller_tax_id) taxSet.add(inv.seller_tax_id);
          });
        }
        candidates.push({
          label,
          dataJson,
          seriesNo: serial,
          finalDecision,
          isPaid,
          bankRef: String(parsed.bank_ref || ""),
          entries: [
            { label: t("卖方税号", "Seller TAX ID"), value: dedupeTaxIds(taxSet).join(", ") },
            { label: t("公司名称", "Company"), value: Array.from(coSet).join(", ") },
            { label: t("发票", "Invoices"), value: Array.from(invSet).join(", ") },
          ],
        });
      };

      // Cloud rows are the shared source of truth; only use a local copy when
      // the same serial is not available in the cloud.
      if (authUser) {
        try {
          const remote = await listSnapshotsRemote("");
          for (const r of remote) {
            addCandidate(r.label || "", r.data_json || "", r.created_at);
          }
        } catch {}
      }
      try {
        const local = await invoke<HistoryEntry[]>("list_history", { search: "" });
        for (const entry of local) {
          try {
            const dataJson = await invoke<string>("load_history", { id: entry.id });
            addCandidate(entry.label || "", dataJson, entry.created_at);
          } catch {}
        }
      } catch {}

      if (candidates.length === 0) {
        setHistoryExportProgress(null);
        setHistoryExportStatus("");
        showAlert(t("没有可导出的历史记录", "No history to export"));
        return;
      }

      setHistoryExportProgress(0);
      let done = 0;
      for (const cand of candidates) {
        let net = 0, paid = 0;
        let docType = "bank";
        try {
          const parsed = JSON.parse(cand.dataJson);
          docType = parsed.doc_type === "import" ? "import" : "bank";
          const calc = await invoke<CalcResult>("recalculate", { data: parsed });
          if (docType === "import") {
            net = calc.import_grand_net ?? 0;
            paid = 0; // no import "current paid" field
          } else {
            net = calc.c_9A ?? 0;
            paid = calc.c_10A ?? 0;
          }
        } catch {}
        const c = cand.entries as any[];
        const tax = (c.find((x: any) => x.label.includes("TAX ID") || x.label.includes("税号")) || {}).value || "";
        const co = (c.find((x: any) => x.label.includes("Company") || x.label.includes("公司")) || {}).value || "";
        const inv = (c.find((x: any) => x.label.includes("Invoices") || x.label.includes("发票")) || {}).value || "";
        rows.push({
          serial: cand.seriesNo,
          doc_type: docType,
          seller_tax_id: tax,
          company: co,
          invoices: inv,
          net_payable: net,
          current_paid: paid,
          final_decision: cand.finalDecision,
          paid: cand.isPaid,
          bank_ref: cand.bankRef,
        });
        done += 1;
        setHistoryExportProgress(Math.round((done / candidates.length) * 100));
        setHistoryExportStatus(t("正在处理", "Processing") + ` ${done}/${candidates.length}`);
      }
      setHistoryExportStatus(t("正在写入Excel", "Writing Excel file..."));

      const paidLayout = historyExportPaid === "paid";
      const filePath = await save({
        defaultPath: paidLayout
          ? `Paid_Documents_${historyExportFrom}_to_${historyExportTo}.xlsx`
          : `History_Registry_${historyExportFrom}_to_${historyExportTo}.xlsx`,
        filters: [{ name: "Excel", extensions: ["xlsx"] }],
      });
      if (filePath) {
        setHistoryExportStatus(t("正在写入Excel", "Writing Excel file..."));
        await invoke("export_history_registry", { rows, filePath, onlyPaidLayout: paidLayout });
        setHistoryExportProgress(null);
        setHistoryExportStatus("");
        setShowHistoryExport(false);
        showAlert(paidLayout
          ? t("已付款文件导出成功", "Paid documents exported successfully")
          : t("历史记录导出成功", "History registry exported successfully"));
      } else {
        setHistoryExportProgress(null);
        setHistoryExportStatus("");
      }
    } catch (e: any) {
      setHistoryExportProgress(null);
      setHistoryExportStatus("");
      showAlert(`${t("导出失败", "Export failed")}: ${e.message || e}`);
    }
  };

  const quickSearchItems = useMemo((): QuickSearchItem[] => {
    const items: QuickSearchItem[] = [];

    const docsByLabel = new Map<string, any>();
    for (const d of (historyList || []) as any[]) {
      const label = String(d.label || "").trim();
      if (label) docsByLabel.set(label, d);
    }
    for (const d of (savedDocsIndex || []) as any[]) {
      const label = String(d.label || "").trim();
      if (label && !docsByLabel.has(label)) docsByLabel.set(label, d);
    }
    const docsSource = Array.from(docsByLabel.values());
    for (const d of docsSource as any[]) {
      const label = String(d.label || d.doc_serial || "").trim();
      if (!label) continue;
      const isRemote = !!d.remote;
      const id = d.id;
      const docType = d.doc_type === "import" ? t("进口", "Import") : t("银行", "Bank");
      const paid = d.paid === true;
      const decision = String(d.final_decision || "");
      const subParts = [docType];
      if (d.created_at) subParts.push(String(d.created_at).slice(0, 16).replace("T", " "));
      if (d.owner) subParts.push(String(d.owner).split("@")[0]);
      const badge = paid ? t("已付款", "Paid") : decision === "approve" ? t("已批准", "Approved") : decision === "reject" ? t("已拒绝", "Rejected") : decision === "conditional" ? t("有条件", "Conditional") : t("文档", "Doc");
      const badgeTone = paid ? "teal" : decision === "approve" ? "green" : decision === "reject" ? "amber" : "blue";
      items.push({
        type: "doc",
        group: t("文档", "Documents"),
        icon: IconFileDoc,
        tone: "green",
        title: label,
        sub: subParts.join(" · "),
        badge,
        badgeTone,
        key: `doc-${isRemote ? "r" : "l"}-${id ?? label}`,
        hay: `${label} ${docType} ${decision} ${paid ? "paid" : "unpaid"} ${d.notes || ""}`.toLowerCase(),
        action: () => {
          if (id != null) {
            void loadSnapshotNow(Number(id), isRemote, label);
          } else {
            const hit = historyList.find((h) => h.label === label);
            if (hit) void loadSnapshotNow(hit.id, !!hit.remote, hit.label);
            else { showHistoryModal(); setHistorySearch(label); void loadHistoryList(label, true); }
          }
        },
      });
    }

    for (const s of (supplierData || []) as any[]) {
      const name = String(s.name || s.poolName || s.taxId || "").trim();
      const taxId = String(s.taxId || "").trim();
      if (!name && !taxId) continue;
      items.push({
        type: "supplier",
        group: t("供应商", "Suppliers"),
        icon: IconBuilding,
        tone: "blue",
        title: name || taxId,
        sub: [taxId ? `Tax ID ${taxId}` : "", `${s.docCount || 0} ${t("份文档", "docs")}`].filter(Boolean).join(" · "),
        badge: t("供应商", "Supplier"),
        badgeTone: "blue",
        key: `supplier-${taxId || name}`,
        hay: `${name} ${taxId} ${s.poolName || ""}`.toLowerCase(),
        action: () => { setTab("suppliers"); setSupplierSearch(String(name || taxId)); },
      });
    }

    for (const p of (poolList || []) as any[]) {
      const inv = String(p.invoice_id || p.id || "").trim();
      if (!inv) continue;
      const company = String(p.company_name || p.seller_name || "").trim();
      const seller = String(p.seller_tax_id || "").trim();
      const amt = p.amount != null ? String(p.amount) : "";
      const currency = String(p.currency || "").trim();
      const status = String(p.status || "");
      items.push({
        type: "pool",
        group: t("发票池", "Invoice Pool"),
        icon: IconLayers,
        tone: "violet",
        title: inv,
        sub: [company || seller, [amt, currency].filter(Boolean).join(" ")].filter(Boolean).join(" · "),
        badge: status === "used" ? t("已认领", "Claimed") : t("未认领", "Available"),
        badgeTone: status === "used" ? "amber" : "violet",
        key: `pool-${p.uuid || p.id || inv}`,
        hay: `${inv} ${company} ${seller} ${status} ${currency}`.toLowerCase(),
        action: () => { openPool(); setPoolSearch(inv); },
      });
    }

    const pages: Array<{ title: string; sub: string; icon: any; tone: string; action: () => void; key: string; hay: string }> = [
      { title: t("银行单据", "Bank Document"), sub: t("文档", "Document"), icon: IconBank, tone: "", action: () => switchDocType("bank"), key: "page-bank", hay: "bank document 银行" },
      { title: t("进口单据", "Import Document"), sub: t("文档", "Document"), icon: IconTruck, tone: "", action: () => switchDocType("import"), key: "page-import", hay: "import document 进口" },
      { title: t("日报分录", "Daily Entries"), sub: t("工作区", "Workspace"), icon: IconList, tone: "teal", action: () => setTab("entries"), key: "page-entries", hay: "daily entries journal 日报分录" },
      { title: t("供应商", "Suppliers"), sub: t("工作区", "Workspace"), icon: IconBuilding, tone: "blue", action: () => setTab("suppliers"), key: "page-suppliers", hay: "suppliers 供应商" },
      { title: t("发票池", "Invoice Pool"), sub: t("工作区", "Workspace"), icon: IconLayers, tone: "violet", action: () => openPool(), key: "page-pool", hay: "invoice pool 发票池" },
      { title: t("历史记录", "History Browser"), sub: t("文档", "Document"), icon: IconHistory, tone: "", action: () => showHistoryModal(), key: "page-history", hay: "history browser 历史记录" },
      { title: t("设置", "Settings"), sub: t("应用", "App"), icon: IconSettings, tone: "", action: () => { setSettingsSection("account"); setTab("settings"); }, key: "page-settings", hay: "settings 设置" },
    ];
    for (const pg of pages) {
      items.push({
        type: "page",
        group: t("页面", "Jump to"),
        icon: pg.icon,
        tone: pg.tone,
        title: pg.title,
        sub: pg.sub,
        badge: t("页面", "View"),
        badgeTone: "",
        key: pg.key,
        hay: pg.hay.toLowerCase(),
        action: pg.action,
      });
    }

    return items;
  }, [historyList, savedDocsIndex, supplierData, poolList, t, deStats.total]);

  useEffect(() => {
    if (!quickSearchOpen) return;
    warmDataSources();
  }, [quickSearchOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || quickSearchOpen) return;
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      const typing = tag === "input" || tag === "textarea" || tag === "select" || (e.target as HTMLElement | null)?.isContentEditable;
      if (typing) return;
      e.preventDefault();
      openQuickSearch();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [quickSearchOpen, openQuickSearch]);

  // Precompute the History filter counts and the filtered/sorted list once per
  // dependency change instead of re-running every filter chain on each render.
  const historyCounts = useMemo(() => {
    let bank = 0, importCount = 0, paid = 0, unpaid = 0;
    for (const h of historyList) {
      if (h.doc_type === "import") importCount += 1;
      else {
        bank += 1;
        if (h.paid) paid += 1;
        else unpaid += 1;
      }
    }
    return { all: historyList.length, bank, import: importCount, paid, unpaid };
  }, [historyList]);

  const filteredHistory = useMemo(() => {
    const typeFiltered = historyFilter === "all"
      ? historyList
      : historyList.filter(h => historyFilter === "import" ? h.doc_type === "import" : h.doc_type !== "import");
    const statusFiltered = typeFiltered.filter(h =>
      historyStatusFilter === "all"
        ? true
        : historyStatusFilter === "pending"
          ? h.delete_requested_at != null
          : (h.final_decision || "") === historyStatusFilter
    );
    const paidFiltered = statusFiltered.filter(h => {
      if (h.doc_type === "import") {
        return historyFilter === "import" || historyPaidFilter === "all";
      }
      return historyPaidFilter === "all" ? true : historyPaidFilter === "paid" ? h.paid === true : h.paid !== true;
    });
    return [...paidFiltered].sort((a, b) => {
      if (historySort === "label") return String(a.label || "").localeCompare(String(b.label || ""));
      const at = a.ts ?? snapshotTs(a.created_at);
      const bt = b.ts ?? snapshotTs(b.created_at);
      if (historySort === "oldest") return at - bt;
      return bt - at;
    });
  }, [historyList, historyFilter, historyStatusFilter, historyPaidFilter, historySort]);

  useEffect(() => {
    setHistoryVisible(80);
  }, [historySearch, historyFilter, historyStatusFilter, historyPaidFilter, historySort, historyTab]);

  const bankRowKey = (r: any) => `${r.sheet}|${r.row}`;

  const scanBankPayments = async () => {
    setBankPaymentsBusy(true);
    try {
      const picked = await open({
        multiple: false,
        filters: [{ name: "Excel", extensions: ["xlsx", "xlsm"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const docs = historyList.map((h: HistoryEntry) => {
        const s = resolveSnapshotSummary(h);
        return {
          id: String(h.id),
          label: String(h.label || ""),
          serial: String(s.doc_serial || h.label || ""),
          amount: toAbsAmount(s.val_10A),
          doc_type: String(s.doc_type || "bank"),
          doc_currency: String(s.doc_currency || "EGP"),
          fx_rate: toAbsAmount(s.payment_exchange_rate),
          remote: !!h.remote,
        };
      });
      const result = await invoke<{ rows: any[]; matched: number; skipped: number }>(
        "scan_bank_statement", { path: picked, docs }
      );
      setBankScanRows(result.rows || []);
      setBankScanCounts({ matched: result.matched || 0, skipped: result.skipped || 0 });
      setBankScanSelection((result.rows || []).filter((r: any) => r.status === "matched").map(bankRowKey));
      setShowBankPayments(true);
    } catch (e: any) {
      showAlert(`${t("读取银行流水失败", "Could not read the bank statement")}: ${e.message || e}`);
    } finally {
      setBankPaymentsBusy(false);
    }
  };

  const applyBankPayments = async () => {
    const selected = bankScanRows.filter((r: any) =>
      r.status === "matched" && bankScanSelection.includes(bankRowKey(r))
    );
    if (!selected.length) {
      showAlert(t("请先选择至少一条匹配记录", "Select at least one matched row first"));
      return;
    }
    setBankPaymentsBusy(true);
    let applied = 0;
    let failed = 0;
    try {
      for (const row of selected) {
        const entry = historyList.find((h: HistoryEntry) =>
          String(h.id) === String(row.doc_id) && !!h.remote === !!row.doc_remote
        );
        if (!entry) { failed += 1; continue; }
        try {
          let parsed: any = {};
          try { parsed = await loadEntryDocument(entry); } catch { parsed = {}; }
          const rawDate = String(row.value_date || "").trim();
          const iso = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
            ? `${rawDate}T00:00:00`
            : rawDate;
          const patched = {
            ...parsed,
            paid: true,
            paid_at: iso,
            paid_by: "Bank Statement",
            bank_ref: String(row.bank_ref || ""),
          };
          const dataJson = JSON.stringify(patched);
          if (entry.remote && authUser) {
            await updateSnapshotRemote(entry.id, entry.label, entry.notes || "", dataJson);
          } else {
            await invoke("update_history_data", { id: entry.id, dataJson });
          }
          const updatedSummary = buildSnapshotSummary(patched);
          setHistoryList((prev) => prev.map((h: HistoryEntry) =>
            h === entry
              ? {
                  ...h,
                  ...(h.data_json ? { data_json: dataJson } : {}),
                  paid: true, paid_at: iso, paid_by: "Bank Statement",
                  summary: updatedSummary,
                  draft_no: updatedSummary.draft_no,
                  doc_serial: updatedSummary.doc_serial,
                }
              : h
          ));
          applied += 1;
        } catch { failed += 1; }
      }
      try { await loadSavedDocsIndex(); } catch {}
      invalidateView("history");
      showAlert(`${t("已更新付款状态", "Payment status updated")}: ${applied}${failed ? ` · ${t("失败", "failed")}: ${failed}` : ""}`);
      setShowBankPayments(false);
      setBankScanRows([]);
      setBankScanSelection([]);
    } finally {
      setBankPaymentsBusy(false);
    }
  };

  const deletePoolInvoice = async (id: number) => {
    try {
      const p = poolList.find((x: any) => x.id === id);
      const invUuid = p?.uuid;
      let deletedNow = false;
      if (authUser) {
        if (isAdminUser) {
          if (!invUuid) throw new Error("Missing invoice uuid");
          // Soft-delete in the cloud first: other devices need the tombstone
          // to remove their local copy instead of re-uploading it.
          await markPoolInvoiceDeletedRemote(invUuid);
          await invoke("delete_pool_invoice", { id });
          deletedNow = true;
        } else {
          await invoke("request_pool_delete", { id, requestedBy: authUserId || authUser });
          try { if (invUuid) await requestPoolDeleteRemote(invUuid); } catch (e) { console.error("requestPoolDeleteRemote failed", e); }
        }
      } else {
        await invoke("delete_pool_invoice", { id });
        deletedNow = true;
      }
      if (deletedNow && p) {
        // Remove the claim from the open document (and its saved snapshot)
        // before the alert, so I don't leave a stale pill pointing at a
        // pool invoice that no longer exists. Other saved documents that still
        // reference it are cleaned too, so duplicate-payment checks do not keep
        // pointing at the deleted pool row.
        await removePoolRowsFromOpenDocument([p]);
        await detachPoolRowsFromSavedDocuments([p]);
      }
      if (authUser) {
        if (isAdminUser) {
          showAlert(t("发票已删除", "Invoice deleted"));
        } else {
          showAlert(t("删除请求已提交，等待管理员确认", "Delete request submitted, awaiting admin approval"));
        }
      }
      loadPool();
    } catch (e: any) {
      showAlert(`${t("删除失败", "Delete failed")}: ${e.message || e}`);
    }
  };

  const rejectDelete = async (id: number) => {
    try {
      await rejectDeleteSnapshot(id);
      showAlert(t("删除请求已拒绝", "Delete request rejected"));
    } catch (e: any) {
      showAlert(`${t("拒绝失败", "Reject failed")}: ${e.message || e}`);
    }
    loadHistoryList(historySearch);
  };

  // Latest Suppliers actions for the memoized tab (stable ref, so handlers do
  // not invalidate the memo on every parent render).
  const suppliersApiRef = useRef<SuppliersTabApi>(null as any);
  suppliersApiRef.current = {
    removeManualSupplier,
    markSupplierFreeZone,
    saveSupplierEditor,
    saveCertEditor,
    loadCertImage: loadWhtCertImage,
    showHistoryModal,
    openDocumentBySerial,
  };

  return (
    <div className="app">
      {showSplash && (
        <div className="splash-screen" aria-hidden="true">
          <div className="splash-glow" />
          <div className="splash-grid" />
          <div className="splash-stack">
            <div className="splash-logo"><img src="/assets/vouchify.svg" alt="Vouchify" /></div>
            <div className="splash-name">Vouchify</div>
            <div className="splash-tag">{t("付款凭证", "Payment Voucher")}</div>
            <div className="splash-progress"><i /></div>
            <div className="splash-dots"><span /><span /><span /></div>
          </div>
          <div className="splash-credit">By <b>Omar Mahmoud</b></div>
        </div>
      )}
      <div ref={overlayRef} className="loading-overlay" style={{ display: 'none' }}>
        <div className="loading-modal">
          <div className="loading-spinner" />
          <p className="loading-message">{progressMsg || t("正在上传PDF，请稍候...", "Uploading PDF, please wait...")}</p>
        </div>
      </div>
      {modalMsg !== null && (() => {
        const kind = alertKind(modalMsg);
        const title = kind === "ok" ? t("已完成", "Done")
          : kind === "error" ? t("无法继续", "Cannot continue")
          : kind === "warn" ? t("请注意", "Please note")
          : t("提示", "Notice");
        const glyph = kind === "ok" ? "✓" : kind === "error" ? "!" : kind === "warn" ? "⚠" : "i";
        return (
          <div className="modal-overlay history-overlay" style={{ position: 'fixed', zIndex: 10000 }} onClick={() => setModalMsg(null)}>
            <div className={`modal history-modal alert-modal ${kind}`} onClick={e => e.stopPropagation()}>
              <div className={`alert-ic ${kind}`}>{glyph}</div>
              <div className="alert-ttl">{title}</div>
              <div className="alert-msg">{modalMsg}</div>
              <button className="hc-btn pri" onClick={() => setModalMsg(null)}>{t("确定", "OK")}</button>
            </div>
          </div>
        );
      })()}
      <aside className={`sidebar${sidebarCollapsed ? " collapsed" : ""}`}>
        {sidebarCollapsed ? (
          <div className="sb-rail">
            <div className="rail-logo-mark" aria-hidden="true">
              <img src="/assets/vouchify.svg" alt="Vouchify" />
            </div>
            <button className="rail-btn" data-tip={t("展开", "Expand")} aria-label={t("展开", "Expand")} onClick={toggleSidebar}>
              <IconPanelOpen size={16} />
            </button>
            <button className="rail-btn search" data-tip={t("快速搜索 (/)", "Quick search (/)")} aria-label={t("快速搜索", "Quick search")} onClick={openQuickSearch}>
              <IconSearch size={16} />
            </button>
            <div className="rail-scroll">
              <span className="rail-div" />
              <button className={`rail-btn${tab === "bank" ? " on" : ""}`} data-tip={t("银行", "Bank")} aria-label={t("银行", "Bank")} onClick={() => switchDocType("bank")}>
                <IconBank size={16} />
              </button>
              <button className={`rail-btn${tab === "import" ? " on" : ""}`} data-tip={t("进口", "Import")} aria-label={t("进口", "Import")} onClick={() => switchDocType("import")}>
                <IconTruck size={16} />
              </button>
              <button className={`rail-btn${tab === "entries" ? " on" : ""}`} data-tip={t("日报分录", "Daily Entries")} aria-label={t("日报分录", "Daily Entries")} onClick={() => setTab("entries")}>
                <IconList size={16} />
                {deStats.total > 0 && <span className="rail-badge">{deStats.total > 99 ? "99+" : deStats.total}</span>}
              </button>
              <button className={`rail-btn${tab === "suppliers" ? " on" : ""}`} data-tip={t("供应商", "Suppliers")} aria-label={t("供应商", "Suppliers")} onClick={() => setTab("suppliers")}>
                <IconBuilding size={16} />
                {supplierData.length > 0 && <span className="rail-badge">{supplierData.length > 99 ? "99+" : supplierData.length}</span>}
              </button>
              <button className="rail-btn" data-tip={t("发票池", "Invoice Pool")} aria-label={t("发票池", "Invoice Pool")} onClick={openPool}>
                <IconLayers size={16} />
                {availablePoolCount > 0 && <span className="rail-badge">{availablePoolCount > 99 ? "99+" : availablePoolCount}</span>}
              </button>
              <button className="rail-btn" data-tip={t("打开 ETA 门户", "Open ETA portal")} aria-label={t("打开 ETA 门户", "Open ETA portal")} onClick={() => openUrl("https://invoicing.eta.gov.eg").catch(err => showAlert(`${t("无法打开浏览器", "Failed to open browser")}: ${err}`))}>
                <IconGlobe size={16} />
              </button>
            </div>
            <div className="rail-foot">
              <div className="rail-actions">
                <button className="rail-btn rail-act" type="button" data-tip={t("新会话", "New Session")} aria-label={t("新会话", "New Session")} onClick={newSession}>
                  <IconPlus size={15} />
                </button>
                <button className="rail-btn rail-act" type="button" data-tip={t("历史记录", "History")} aria-label={t("历史记录", "History")} onClick={showHistoryModal}>
                  <IconHistory size={15} />
                </button>
                <button className="rail-btn rail-act" type="button" data-tip={t("上传PDF (OCR)", "Upload PDF (OCR)")} aria-label={t("上传PDF (OCR)", "Upload PDF (OCR)")} onClick={importPdf}>
                  <IconScan size={15} />
                </button>
                <button className="rail-btn rail-act" type="button" data-tip={t("导出结算报告", "Export Settlement Report")} aria-label={t("导出结算报告", "Export Settlement Report")} onClick={exportExcel}>
                  <IconDownload size={15} />
                </button>
              </div>
              <span className="rail-div" />
              <button className="rail-avatar" data-tip={authUser || t("登录以同步", "Sign in to sync")} onClick={() => { setSettingsSection("account"); setTab("settings"); }}>
                {authUser ? authUser.charAt(0).toUpperCase() : "?"}
              </button>
              <button className="rail-save" data-tip={t("保存", "Save")} aria-label={t("保存", "Save")} onClick={() => void saveSnapshot()}>
                <IconSave size={15} color="#fff" />
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="sb-head">
              <div className="sb-brand">
                <div className="sb-logo-mark">
                  <img src="/assets/vouchify.svg" alt="Vouchify" />
                </div>
                <div className="sb-brand-text">
                  <div className="sb-brand-name">Vouchify</div>
                  <div className="sb-brand-sub">{t("付款凭证", "Payment Voucher")}</div>
                </div>
              </div>
              <button className="sb-icon-btn" data-tip={t("收起", "Collapse")} aria-label={t("收起侧边栏", "Collapse sidebar")} onClick={toggleSidebar}>
                <IconPanelClose size={15} />
              </button>
            </div>

            <button className="sb-quick-search" onClick={openQuickSearch}>
              <IconSearch size={15} />
              <span className="sb-qs-text">
                <span className="sb-qs-label">{t("快速搜索", "Quick search")}</span>
                <span className="sb-qs-hint">{t("发票、供应商、文档…", "Invoices, suppliers, documents…")}</span>
              </span>
              <kbd>/</kbd>
            </button>

            <div className="sb-doc">
              <div className="sb-doc-top">
                <span className="sb-doc-kicker">{t("当前文档", "Current document")}</span>
                <span className={`sb-pill ${docPill.cls}`}>{docPill.label}</span>
              </div>
              <div className="sb-doc-serial" title={data.doc_serial || draftLabel(data.draft_no ?? draftNo)}>
                {data.doc_serial || draftLabel(data.draft_no ?? draftNo)}
              </div>
              <div className="sb-doc-meta">
                <span className="sb-pill type">{isImport ? t("进口", "Import") : t("银行", "Bank")}</span>
                {!isImport && <span>{`${(data.invoices ?? []).length} ${t("发票", "invoices")}`}</span>}
                {!isImport && <>
                  <span className="sb-dot" />
                  <span>{data.paid ? t("已付款", "Paid") : t("未付款", "Unpaid")}</span>
                </>}
              </div>
              <div className="sb-doc-track">
                <i style={{ width: `${(() => {
                  const total = isImport
                    ? new Set((data.import_entries ?? [])
                        .filter((e: any) => e.attached_invoice)
                        .map((e: any) => String(e.attached_uuid || e.attached_invoice))).size
                    : (data.invoices ?? []).length;
                  if (!total) return data.doc_serial ? 100 : 18;
                  if (isImport) return 100;
                  return data.paid ? 100 : 45;
                })()}%` }} />
              </div>
              {!isImport && (
                <div className={`sb-doc-pay${data.paid ? " is-paid" : ""}`}>
                  <span className="sb-doc-pay-state">
                    {data.paid
                      ? `✓ ${t("已付款", "Paid")}${data.paid_at ? ` · ${paidDateLabel(data.paid_at)}` : ""}`
                      : `○ ${t("未付款", "Unpaid")}`}
                  </span>
                  <button
                    className={`sb-doc-pay-btn${data.paid ? " unpay" : ""}`}
                    onClick={() => requestPaidChange(!data.paid, { kind: "current" })}
                    title={overwriteTarget ? t("立即更新保存的文档", "Updates the saved document immediately") : t("保存文档时一并保存", "Saved with the document")}
                  >
                    {data.paid ? t("标记未付款", "Mark unpaid") : t("标记已付款", "Mark paid")}
                  </button>
                </div>
              )}
            </div>

            <div className="sb-scroll">
              <section className={`sb-acc${sidebarSections.document ? "" : " collapsed"}`}>
                <button className="sb-acc-head" type="button" aria-expanded={!!sidebarSections.document} onClick={() => toggleSidebarSection("document")}>
                  <span className="sb-acc-title">{t("文档", "Document")}</span>
                  <span className="sb-acc-count">{isImport ? t("进口", "Import") : t("银行", "Bank")}</span>
                  <IconChevronDown size={12} style={{ opacity: 0.7, transform: sidebarSections.document ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform .16s" }} />
                </button>
                {sidebarSections.document && (
                  <div className="sb-acc-body">
                    <div className="sb-seg">
                      <button className={tab === "bank" ? "on" : ""} type="button" onClick={() => switchDocType("bank")}>{t("银行", "Bank")}</button>
                      <button className={tab === "import" ? "on" : ""} type="button" onClick={() => switchDocType("import")}>{t("进口", "Import")}</button>
                    </div>
                  </div>
                )}
              </section>

              <section className={`sb-acc${sidebarSections.workspace ? "" : " collapsed"}`}>
                <button className="sb-acc-head" type="button" aria-expanded={!!sidebarSections.workspace} onClick={() => toggleSidebarSection("workspace")}>
                  <span className="sb-acc-title">{t("工作区", "Workspace")}</span>
                  <span className="sb-acc-count">3</span>
                  <IconChevronDown size={12} style={{ opacity: 0.7, transform: sidebarSections.workspace ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform .16s" }} />
                </button>
                {sidebarSections.workspace && (
                  <div className="sb-acc-body">
                    <button type="button" className={`sb-navitem${tab === "entries" ? " on" : ""}`} onClick={() => setTab("entries")}>
                      <span className="sb-navtile"><IconList size={14} /></span>
                      <span className="sb-navlabel">{t("日报分录", "Daily Entries")}</span>
                      {deStats.total > 0 && <span className="sb-navbadge teal">{deStats.total}</span>}
                    </button>
                    <button type="button" className={`sb-navitem${tab === "suppliers" ? " on" : ""}`} onClick={() => setTab("suppliers")}>
                      <span className="sb-navtile"><IconBuilding size={14} /></span>
                      <span className="sb-navlabel">{t("供应商", "Suppliers")}</span>
                      {supplierData.length > 0 && <span className="sb-navbadge">{supplierData.length}</span>}
                    </button>
                    <button type="button" className="sb-navitem" onClick={openPool}>
                      <span className="sb-navtile"><IconLayers size={14} /></span>
                      <span className="sb-navlabel">{t("发票池", "Invoice Pool")}</span>
                      {availablePoolCount > 0 && <span className="sb-navbadge violet">{availablePoolCount}</span>}
                    </button>
                  </div>
                )}
              </section>

              <section className={`sb-acc${sidebarSections.integrations ? "" : " collapsed"}`}>
                <button className="sb-acc-head" type="button" aria-expanded={!!sidebarSections.integrations} onClick={() => toggleSidebarSection("integrations")}>
                  <span className="sb-acc-title">{t("集成", "Integrations")}</span>
                  <span className="sb-acc-count">1</span>
                  <IconChevronDown size={12} style={{ opacity: 0.7, transform: sidebarSections.integrations ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform .16s" }} />
                </button>
                {sidebarSections.integrations && (
                  <div className="sb-acc-body">
                    <button type="button" className="sb-navitem eta" onClick={() => openUrl("https://invoicing.eta.gov.eg").catch(err => showAlert(`${t("无法打开浏览器", "Failed to open browser")}: ${err}`))}>
                      <span className="sb-navtile"><IconGlobe size={14} /></span>
                      <span className="sb-navlabel">{t("ETA 门户", "ETA Portal")}</span>
                      <IconExternal size={12} style={{ opacity: 0.55 }} />
                    </button>
                  </div>
                )}
              </section>
            </div>

            <div className="sb-bottom">
              <div className="sb-account">
                <button className="sb-avatar" data-tip={authUser || t("登录以同步", "Sign in to sync")} onClick={() => { setSettingsSection("account"); setTab("settings"); }}>
                  {authUser ? authUser.charAt(0).toUpperCase() : "?"}
                </button>
                <div className="sb-acct-info">
                  <div className="sb-acct-name">{authUser ? (authUser || "").split("@")[0] : t("未登录", "Not signed in")}</div>
                  <div className="sb-acct-status"><span className={`sb-status-dot${synced ? "" : " red"}`} />{synced ? t("已同步", "Synced") : t("未同步", "Not synced")}</div>
                </div>
                <button className={`sb-acct-gear${tab === "settings" ? " active" : ""}`} data-tip={t("设置", "Settings")} aria-label={t("设置", "Settings")} onClick={() => { setSettingsSection("account"); setTab("settings"); }}>
                  <IconSettings size={14} />
                </button>
              </div>
              {!authUser && (
                <button className="sb-signin-link" onClick={() => { setSettingsSection("account"); setTab("settings"); }}>
                  {t("登录以同步", "Sign in to sync")}
                </button>
              )}
              <button className="sb-save-btn" onClick={() => void saveSnapshot()} data-tip={t("保存", "Save")}>
                <IconSave size={14} color="#fff" /> <span>{t("保存文档", "Save Document")}</span>
              </button>
              <div className="sb-actions">
                <button className="sb-act" type="button" onClick={newSession} data-tip={t("新会话", "New Session")}>
                  <IconPlus size={14} /><span>{t("新建", "New")}</span>
                </button>
                <button className="sb-act" type="button" onClick={showHistoryModal} data-tip={t("历史记录", "History")}>
                  <IconHistory size={14} /><span>{t("历史", "History")}</span>
                </button>
                <button className="sb-act" type="button" onClick={importPdf} data-tip={t("上传PDF (OCR)", "Upload PDF (OCR)")}>
                  <IconScan size={14} /><span>{t("OCR", "OCR")}</span>
                </button>
                <button className="sb-act" type="button" onClick={exportExcel} data-tip={t("导出结算报告", "Export Settlement Report")}>
                  <IconDownload size={14} /><span>{t("导出", "Export")}</span>
                </button>
              </div>
            </div>
          </>
        )}
      </aside>
      <main className="content" ref={contentRef}>
        <div className="tab-view" key={tab}>
        {tab === "bank" ? (
          <>
            <div className="bank-jump">
              {([
                ["sec-info", t("文件", "Document")],
                ["sec-audit", t("审计", "Audit")],
                ["sec-settlement", t("结算审计", "Settlement")],
                ["sec-queue", t("队列", "Queue")],
                ["sec-checklist", t("清单", "Checklist")],
              ] as [string, string][]).map(([id, label]) => (
                <button key={id} className={bankRowId(bankSection) === bankRowId(id) ? "on" : ""} onClick={() => {
                  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}>{label}</button>
              ))}
            </div>

            <div id="sec-info" className="bank-anchor">{AuditInfoCard()}</div>
            <div id="sec-audit" className="bank-anchor">{BankAuditCenterCard()}</div>
            <div id="sec-settlement" className="bank-anchor">{BankSettlementAuditCard()}</div>
            {!isImport && (
              <CollapsibleSection id="sec-queue" title={t("发票审核队列", "Invoice Review Queue")} summary={`${(data.invoices ?? []).length}`}>
                {BankInvoiceQueueCard()}
              </CollapsibleSection>
            )}
            <div id="sec-checklist" className="bank-anchor">{AuditChecklistCard()}</div>
            {AuditNotesDecisionCard()}
          </>
        ) : tab === "import" ? (
          <>
            <div className="bank-jump">
              {([
                ["sec-imp-info", t("文件", "Document")],
                ["sec-imp-invoice", t("发票与费用", "Invoice & Costs")],
                ["sec-imp-providers", t("服务商", "Providers")],
                ["sec-imp-summary", t("汇总", "Summary")],
                ["sec-imp-checklist", t("清单", "Checklist")],
              ] as [string, string][]).map(([id, label]) => (
                <button key={id} className={bankSection === id ? "on" : ""} onClick={() => {
                  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}>{label}</button>
              ))}
            </div>
            <div id="sec-imp-info" className="bank-anchor">{AuditInfoCard()}</div>
            {ImportTab()}
            <div id="sec-imp-checklist" className="bank-anchor">{AuditChecklistCard()}</div>
            {AuditNotesDecisionCard()}
          </>
        ) : tab === "suppliers" ? (
          <SuppliersTab
            t={t}
            supplierData={supplierData}
            suppliersLoading={suppliersLoading}
            supplierSearch={supplierSearch}
            setSupplierSearch={setSupplierSearch}
            supplierFilter={supplierFilter}
            setSupplierFilter={setSupplierFilter}
            supplierVisible={supplierVisible}
            setSupplierVisible={setSupplierVisible}
            whtCerts={whtCerts}
            whtCertImages={whtCertImages}
            hiddenButtons={hiddenButtons}
            vatPopover={vatPopover}
            setVatPopover={setVatPopover}
            supplierEditor={supplierEditor}
            setSupplierEditor={setSupplierEditor}
            certEditor={certEditor}
            setCertEditor={setCertEditor}
            api={suppliersApiRef}
          />
        ) : tab === "settings" ? (
          SettingsTab()
        ) : (
          DailyEntriesTab()
        )}
        </div>
      </main>

      {paidDialog && (
        <div
          className="modal-overlay history-overlay paid-confirm-overlay"
          style={{ position: 'fixed', zIndex: 10001 }}
          onClick={() => { if (!paidBusy) setPaidDialog(null); }}
        >
          <div
            className={`modal history-modal paid-confirm-modal ${paidDialog.next ? "is-paid" : "is-unpaid"}`}
            onClick={e => e.stopPropagation()}
          >
            <div className="paid-confirm-head">
              <span className={`paid-confirm-ico ${paidDialog.next ? "paid" : "unpaid"}`}>
                {paidDialog.next ? "✓" : "↺"}
              </span>
              <div className="paid-confirm-title">
                <h3>
                  {paidDialog.next
                    ? t("标记为已付款？", "Mark as paid?")
                    : t("标记为未付款？", "Mark as unpaid?")}
                </h3>
                <p className="paid-confirm-serial">
                  {paidDialog.target.kind === "current"
                    ? ((data.doc_serial || "").trim() || draftLabel(data.draft_no ?? draftNo))
                    : paidDialog.target.entry.label}
                </p>
              </div>
            </div>
            <p className="paid-confirm-msg">
              {paidDialog.next
                ? t("文档将标记为已付款，并记录付款日期和操作人。已认领的发票会继续保留在本文件上，防止被另一份文档再次认领。",
                    "The document will be marked as paid with today’s date and your name. Its invoices stay claimed to this document so they cannot be claimed again elsewhere.")
                : t("文档将恢复为未付款。已认领的发票可以选择退回发票池，以便认领到新的付款文档。",
                    "The document will return to unpaid. You can release its claimed invoices back to the pool so they can be claimed on the replacement document.")}
            </p>
            {!paidDialog.next && paidDialog.claimCount > 0 && (
              <label className="paid-confirm-opt">
                <input
                  type="checkbox"
                  checked={paidDialog.release}
                  onChange={e => setPaidDialog(prev => prev ? { ...prev, release: e.target.checked } : prev)}
                />
                <span>
                  <b>{t(`将 ${paidDialog.claimCount} 张发票退回发票池`, `Release its ${paidDialog.claimCount} invoice(s) back to the pool`)}</b>
                  <em>{t("发票会立即从未付款文档中移除并变为未认领，可附加到新文档。", "The invoices are removed from the unpaid document and become unclaimed immediately, ready for the new document.")}</em>
                </span>
              </label>
            )}
            <div className="paid-confirm-actions">
              <button className="hc-btn" disabled={paidBusy} onClick={() => setPaidDialog(null)}>
                {t("取消", "Cancel")}
              </button>
              <button
                className={`hc-btn ${paidDialog.next ? "hc-pay" : "hc-unpay"}`}
                disabled={paidBusy}
                onClick={confirmPaidChange}
              >
                {paidBusy
                  ? t("正在保存...", "Saving...")
                  : paidDialog.next
                    ? `✓ ${t("标记为已付款", "Mark as paid")}`
                    : paidDialog.release
                      ? `↺ ${t("标记未付款并退回发票", "Mark unpaid & release")}`
                      : `↺ ${t("标记为未付款", "Mark as unpaid")}`}
              </button>
            </div>
          </div>
        </div>
      )}

      <div ref={historyOverlayRef} className="modal-overlay history-overlay history-browser-overlay" style={{ visibility: 'hidden', opacity: 0, pointerEvents: 'none' }} onClick={hideHistoryModal}>
        <div className="modal history-modal" onClick={e => e.stopPropagation()}>
          <div className="modal-header">
            <h3>{t("历史记录", "History Browser")} <span className="history-count">{historyTab === "trash" ? trashList.length : historyList.length} {t("份", "docs")}</span></h3>
            <div style={{display:'flex',gap:8,alignItems:'center'}}>
              {historyTab === "history" && (
                <>
                  <button className="hc-btn pri" onClick={() => setShowHistoryExport(true)} title={t("导出历史记录清单", "Export history registry")}>
                    <IconExport size={13} /> {t("导出清单", "Export Registry")}
                  </button>
                  <button className="hc-btn" disabled={bankPaymentsBusy} onClick={scanBankPayments} title={t("从银行流水标记已付款文档", "Mark paid documents from a bank statement")}>
                    <IconUpload size={13} /> {bankPaymentsBusy ? t("读取中…", "Reading…") : t("银行付款", "Bank Payments")}
                  </button>
                </>
              )}
              <button className="modal-close" onClick={hideHistoryModal}>✕</button>
            </div>
          </div>
          <div className="modal-search">
            <input className="field-input" placeholder={t("搜索快照...", "Search snapshots...")} value={historySearch} onChange={e => onHistorySearch(e.target.value)} />
          </div>
          <div className="history-filters history-view-tabs">
            <button className={historyTab === "history" ? "active" : ""} onClick={() => switchHistoryTab("history")}>{t("历史记录", "History")}</button>
            <button className={historyTab === "trash" ? "active" : ""} onClick={() => switchHistoryTab("trash")}>{t("回收站", "Recently deleted")}</button>
          </div>
          {historyTab === "history" && (<>
          <div className="history-filters history-type-filters">
            <button className={historyFilter === "all" ? "active" : ""} onClick={() => setHistoryFilter("all")}>{t("全部", "All")} <b>{historyCounts.all}</b></button>
            <button className={historyFilter === "bank" ? "active" : ""} onClick={() => setHistoryFilter("bank")}>{t("银行", "Bank")} <b>{historyCounts.bank}</b></button>
            <button className={historyFilter === "import" ? "active" : ""} onClick={() => setHistoryFilter("import")}>{t("进口", "Import")} <b>{historyCounts.import}</b></button>
          </div>
          <div className="history-filters history-status history-status-filters">
            <button className={historyStatusFilter === "all" ? "active" : ""} onClick={() => setHistoryStatusFilter("all")}>{t("任意状态", "Any status")}</button>
            <button className={`st-approve ${historyStatusFilter === "approve" ? "active" : ""}`} onClick={() => setHistoryStatusFilter("approve")}>{t("已批准", "Approved")}</button>
            <button className={`st-conditional ${historyStatusFilter === "conditional" ? "active" : ""}`} onClick={() => setHistoryStatusFilter("conditional")}>{t("有条件", "Conditional")}</button>
            <button className={`st-reject ${historyStatusFilter === "reject" ? "active" : ""}`} onClick={() => setHistoryStatusFilter("reject")}>{t("已拒绝", "Rejected")}</button>
            <button className={`st-pending ${historyStatusFilter === "pending" ? "active" : ""}`} onClick={() => setHistoryStatusFilter("pending")}>{t("待删除", "Pending delete")}</button>
          </div>
          <div className="history-filters history-status history-pay-filters">
            {historyFilter !== "import" && (
              <>
                <button className={`st-paid ${historyPaidFilter === "paid" ? "active" : ""}`} onClick={() => setHistoryPaidFilter(historyPaidFilter === "paid" ? "all" : "paid")}>{t("已付款", "Paid")} <b>{historyCounts.paid}</b></button>
                <button className={`st-unpaid ${historyPaidFilter === "unpaid" ? "active" : ""}`} onClick={() => setHistoryPaidFilter(historyPaidFilter === "unpaid" ? "all" : "unpaid")}>{t("未付款", "Unpaid")} <b>{historyCounts.unpaid}</b></button>
              </>
            )}
            <GlassSelect
              className="history-sort-select"
              value={historySort}
              onChange={v => setHistorySort(v as any)}
              options={[
                { value: "newest", label: t("最新优先", "Newest first") },
                { value: "oldest", label: t("最早优先", "Oldest first") },
                { value: "label", label: t("编号 A–Z", "Serial A–Z") },
              ]}
            />
          </div>
          </>)}
          <div className="history-list" style={historyLoading ? { opacity: 0.5 } : {}}>
            {historyLoading ? (
              <div className="history-empty">{t("加载中...", "Loading...")}</div>
            ) : historyTab === "trash" ? (() => {
              if (trashList.length === 0) return <div className="history-empty">{t("回收站为空", "Trash is empty")}</div>;
              return trashList.map(h => {
                const deletedAt = h.deleted_at || h.delete_requested_at || "";
                const deletedBy = h.deleted_by || (h.delete_requested_by && !isTrashedSnapshot(h) ? h.delete_requested_by : "");
                const deletedLabel = deletedAt
                  ? (h.remote ? new Date(deletedAt).toLocaleString() : deletedAt)
                  : "—";
                return (
                  <div key={`${h.remote ? "r" : "l"}-${h.id}`} className="hc-item trash">
                    <span className="hc-bar" />
                    <div className="hc-row1">
                      <strong className="hc-serial">{h.label || `#${h.id}`}</strong>
                      <span className="hc-pill hc-del">{t("已删除", "Deleted")}</span>
                      <span className="hc-date">{h.created_at}</span>
                    </div>
                    <div className="hc-meta">
                      {t("删除于", "Deleted")} {deletedLabel}
                      {deletedBy ? ` · ${t("操作人", "by")} ${deletedBy}` : ""}
                      {h.notes ? ` · ${h.notes}` : ""}
                    </div>
                    <div className="hc-actions">
                      <button className="hc-btn hc-ok" onClick={() => restoreSnapshotEntry(h.id, !!h.remote, h.label)}>{t("恢复", "Restore")}</button>
                      <button className="hc-btn hc-danger" onClick={() => setPurgeConfirm({ id: h.id, remote: !!h.remote, label: h.label })}>{t("永久删除", "Delete permanently")}</button>
                    </div>
                  </div>
                );
              });
            })() : (() => {
              const sorted = filteredHistory;
              if (sorted.length === 0) return <div className="history-empty">{t("未找到快照", "No snapshots found")}</div>;
              const shown = sorted.slice(0, historyVisible);
              return (
                <>
                {shown.map(h => {
                const isOwn = !h.owner || h.owner === authUserId;
                const pendingDelete = h.delete_requested_at != null;
                const auditorName = h.auditor ? h.auditor.split("@")[0] : "";
                const summary = resolveSnapshotSummary(h);
                const snapInfo = (() => {
                  const rows: { label: string; value: string }[] = [];
                  if (summary.remainder_of) rows.push({ label: t("剩余部分", "Remainder of"), value: summary.remainder_of });
                  const keptTax = dedupeTaxIds(new Set(summary.tax_ids));
                  if (keptTax.length > 0) rows.push({ label: t("卖方税号", "Seller TAX ID"), value: keptTax.join(", ") });
                  if (h.doc_type !== "import" && summary.sellers.length > 0) rows.push({ label: t("公司名称", "Company"), value: summary.sellers.join(", ") });
                  const invNos = Array.from(new Set(summary.invoices.map(inv => inv.no).filter(Boolean)));
                  if (invNos.length > 0) rows.push({ label: t("发票", "Invoices"), value: invNos.join(", ") });
                  return rows;
                })();
                const snapCurrency = summary.currency || "EGP";
                const remInfo = snapInfo.find(r => r.label === t("剩余部分", "Remainder of"));
                const paidInfo = h.doc_type === "import"
                  ? ""
                  : h.paid
                    ? [t("已付款", "Paid"), h.paid_at ? paidDateLabel(h.paid_at) : "", h.paid_by ? h.paid_by.split("@")[0] : ""].filter(Boolean).join(" · ")
                    : t("未付款", "Not paid");
                return (
                <div key={h.id} className={`hc-item ${h.final_decision === "approve" ? "ap" : h.final_decision === "conditional" ? "co" : h.final_decision === "reject" ? "rj" : ""}${pendingDelete ? " pending" : ""}${h.doc_type === "import" ? "" : h.paid ? " paid-doc" : " unpaid-doc"}`}>
                  <span className="hc-bar" />
                  <div className="hc-row1">
                    <strong className="hc-serial">{h.label}</strong>
                    {h.final_decision === "approve" && <span className="hc-pill hc-ap">{t("已批准", "Approved")}</span>}
                    {h.final_decision === "conditional" && <span className="hc-pill hc-co">{t("有条件", "Conditional")}</span>}
                    {h.final_decision === "reject" && <span className="hc-pill hc-rj">{t("已拒绝", "Rejected")}</span>}
                    <span className={`hc-pill ${h.doc_type === "import" ? "hc-imp" : "hc-bank"}`}>{h.doc_type === "import" ? t("进口", "Import") : t("银行", "Bank")}</span>
                    <span className={`hc-pill hc-cur${snapCurrency === "EGP" ? " egp" : ""}`} title={t("文档币种", "Document currency")}>{snapCurrency}</span>
                    {h.doc_type !== "import" && (
                      <button
                        type="button"
                        className={`hc-pill hc-pill-toggle ${h.paid ? "hc-paid" : "hc-unpaid"}`}
                        title={h.paid ? t("点击标记未付款", "Click to mark unpaid") : t("点击标记已付款", "Click to mark paid")}
                        aria-label={h.paid ? t("标记未付款", "Mark unpaid") : t("标记已付款", "Mark paid")}
                        onClick={() => requestPaidChange(!h.paid, { kind: "history", entry: h })}
                      >
                        {h.paid ? `✓ ${t("已付款", "Paid")}` : `○ ${t("未付款", "Unpaid")}`}
                      </button>
                    )}
                    {pendingDelete && <span className="hc-pill hc-del">{t("待删除", "Pending delete")}</span>}
                    <span className="hc-date">{h.created_at}</span>
                  </div>
                  <div className="hc-meta">
                    {isOwn ? t("我的", "Mine") : t("他人", "Other user")}
                    {auditorName ? ` · ${t("审核", "auditor")} ${auditorName}` : ""}
                    <span className={h.doc_type !== "import" && h.paid ? " hc-paid-meta" : ""}>{paidInfo ? ` · ${paidInfo}` : ""}</span>
                    {remInfo ? ` · ⤷ ${t("剩余", "remainder of")} ${remInfo.value}` : ""}
                  </div>
                  {snapInfo.length > 0 && (
                    <div className="hc-infos">
                      {snapInfo.map((r, i) => (
                        <span key={i} className="hc-info" title={`${r.label}: ${r.value}`}>
                          <span className="hc-info-k">{r.label}</span>
                          <b>{r.value.length > 46 ? r.value.slice(0, 46) + "…" : r.value}</b>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="hc-actions">
                    <button className="hc-btn pri" onClick={() => loadSnapshot(h.id, !!h.remote, h.label)}>Load</button>
                    {isAdminUser && pendingDelete && (
                      <>
                        <button className="hc-btn hc-ok" onClick={() => requestSnapshotApprove(h)}>{t("批准", "Approve")}</button>
                        <button className="hc-btn" onClick={() => rejectDelete(h.id)}>{t("拒绝", "Reject")}</button>
                      </>
                    )}
                    {isAdminUser && !pendingDelete && (
                      <button className="hc-btn hc-danger" onClick={() => requestSnapshotDelete(h)}>{t("移入回收站", "Move to Trash")}</button>
                    )}
                    {!isAdminUser && authUser && !pendingDelete && (
                      <button className="hc-btn hc-danger" onClick={() => requestSnapshotDelete(h)}>{t("请求删除", "Request delete")}</button>
                    )}
                    {!authUser && <button className="hc-btn hc-danger" onClick={() => requestSnapshotDelete(h)}>{t("移入回收站", "Move to Trash")}</button>}
                  </div>
                </div>
                );
                })}
                {sorted.length > historyVisible && (
                  <button className="hc-btn history-more" onClick={() => setHistoryVisible(v => v + 80)}>
                    {t("显示更多", "Show more")} ({shown.length}/{sorted.length})
                  </button>
                )}
                </>
              );
            })()}
          </div>
</div>
        </div>

      {showHistoryExport && (
        <div className="modal-overlay history-overlay" style={{position:'fixed'}} onClick={() => { if (historyExportProgress == null) setShowHistoryExport(false); }}>
          <div className="modal history-modal history-export-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{t("历史记录清单导出", "History Registry Export")}</h3>
              <button className="modal-close" onClick={() => { if (historyExportProgress == null) setShowHistoryExport(false); }}>✕</button>
            </div>
            {historyExportProgress == null ? (
              <div className="history-export-body">
                <div className="history-export-field">
                  <label>{t("开始日期", "From date")}</label>
                  <GlassDate value={historyExportFrom} onChange={setHistoryExportFrom} placeholder={t("起始日期", "From date")} />
                </div>
                <div className="history-export-field">
                  <label>{t("结束日期", "To date")}</label>
                  <GlassDate value={historyExportTo} onChange={setHistoryExportTo} placeholder={t("结束日期", "To date")} />
                </div>
                <div className="history-export-field">
                  <label>{t("审核结果", "Decision")}</label>
                  <GlassSelect
                    value={historyExportDecision}
                    onChange={v => setHistoryExportDecision(v as typeof historyExportDecision)}
                    options={[
                      { value: "all", label: t("全部", "All") },
                      { value: "approve", label: t("已批准", "Approved") },
                      { value: "conditional", label: t("有条件批准", "Conditionally Approved") },
                      { value: "reject", label: t("已拒绝", "Rejected") },
                    ]}
                  />
                </div>
                <div className="history-export-field">
                  <label>{t("文档类型", "Document Type")}</label>
                  <GlassSelect
                    value={historyExportDocType}
                    onChange={v => setHistoryExportDocType(v as typeof historyExportDocType)}
                    options={[
                      { value: "all", label: t("两者", "Both") },
                      { value: "bank", label: t("银行", "Bank") },
                      { value: "import", label: t("进口", "Import") },
                    ]}
                  />
                </div>
                <div className="history-export-field">
                  <label>{t("付款状态", "Payment Status")}</label>
                  <GlassSelect
                    value={historyExportPaid}
                    onChange={v => setHistoryExportPaid(v as typeof historyExportPaid)}
                    options={[
                      { value: "all", label: t("两者", "Both") },
                      { value: "paid", label: t("已付款", "Paid") },
                      { value: "unpaid", label: t("未付款", "Unpaid") },
                    ]}
                  />
                  {historyExportPaid === "paid" && (
                    <div className="history-export-note">
                      {t("已付款文档将使用专用登记表格式导出", "Paid documents are exported with the dedicated register layout")}
                    </div>
                  )}
                </div>
                <div className="history-export-actions">
                  <button className="hc-btn pri" onClick={exportHistoryRegistry}>{t("导出", "Export")}</button>
                  <button className="hc-btn" onClick={() => setShowHistoryExport(false)}>{t("取消", "Cancel")}</button>
                </div>
              </div>
            ) : (
              <div className="history-export-progress">
                <h3>{t("正在导出历史记录...", "Exporting history...")}</h3>
                <div className="pool-progress-track">
                  <div className="pool-progress-fill" style={{width:`${historyExportProgress}%`}} />
                </div>
                <div className="history-export-progress-label">
                  {historyExportProgress}%{historyExportStatus ? ` · ${historyExportStatus}` : ""}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {showEtaResult && (etaValidating || (etaResult && etaResult.length > 0)) && (
        <div className="modal-overlay history-overlay eta-result-overlay" style={{position:'fixed'}} onClick={() => setShowEtaResult(false)}>
          <div className="modal history-modal eta-result-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>
                {t("ETA XML 验证结果", "ETA XML Validation Result")}
                <span className="history-count">
                  {etaValidating
                    ? t("正在验证…", "Validating…")
                    : `${etaResult?.length ?? 0} ${t("发票", "invoices")}${
                        etaCreditNoteCount > 0
                          ? ` · ${etaCreditNoteCount} ${t("贷项通知单", "credit notes")}`
                          : ""
                      }`}
                </span>
              </h3>
              <div style={{display:'flex',gap:8,alignItems:'center'}}>
                <button className="hc-btn pri" onClick={exportValidationReport} disabled={etaValidating || !etaResult?.length}>
                  {t("导出报告", "Export Report")}
                </button>
                <button className="modal-close" onClick={() => setShowEtaResult(false)}>✕</button>
              </div>
            </div>

            {etaValidating ? (
              <div className="eta-validating">
                <div className="loading-spinner" />
                <div className="eta-validating-text">
                  {t("正在验证已附加的发票…", "Validating attached invoices…")}
                </div>
              </div>
            ) : (
            <>
            <div className="eta-search">
              <input
                className="field-input"
                style={{width:'100%',boxSizing:'border-box'}}
                placeholder={t("搜索发票ID或卖方...", "Search invoices...")}
                value={resultSearch}
                onChange={e => { setResultSearch(e.target.value); setResultLimit(60); }}
              />
            </div>

            {(() => {
              const totalErrors = shownEtaResults.reduce((s: number, r: any) => s + (r.issues || []).filter((i: any) => i.severity === "error").length, 0);
              const totalWarnings = shownEtaResults.reduce((s: number, r: any) => s + (r.issues || []).filter((i: any) => i.severity === "warning").length, 0);
              const allValid = shownEtaResults.length > 0 && shownEtaResults.every((r: any) => r.is_valid);
              return (
                <div className="val-summary">
                  <div className={`val-tile ${allValid ? 'pass' : 'fail'}`}>
                    <div className="big" style={{color: allValid ? 'var(--green)' : 'var(--red)'}}>{allValid ? '✓' : '✗'}</div>
                    <div className="lab">{allValid ? t("全部通过", "All Passed") : t("存在问题", "Issues Found")}</div>
                  </div>
                  <div className="val-tile">
                    <div className="big" style={{color:'var(--red)'}}>{totalErrors}</div>
                    <div className="lab">{t("错误", "Errors")}</div>
                  </div>
                  <div className="val-tile">
                    <div className="big" style={{color:'var(--orange)'}}>{totalWarnings}</div>
                    <div className="lab">{t("警告", "Warnings")}</div>
                  </div>
                </div>
              );
            })()}

            <div className="eta-result-list">
              {shownEtaResults.slice(0, resultLimit).map((r: any, idx: number) => {
                const issues = r.issues || [];
                const errorCount = issues.filter((i: any) => i.severity === "error").length;
                const warnCount = issues.filter((i: any) => i.severity === "warning").length;
                const cardCls = r.is_valid ? "ok" : errorCount > 0 ? "bad" : "warn";
                const creditIds: string[] = (Array.isArray(r.credit_note_ids) ? r.credit_note_ids : [])
                  .map((id: any) => String(id || "").trim())
                  .filter(Boolean);
                const creditNet = Number(r.credit_net || 0);
                const creditVat = Number(r.credit_vat || 0);
                const creditWht = Number(r.credit_wht || 0);
                const creditDeduction = creditNet + creditVat - creditWht;
                const hasCredit = creditIds.length > 0 || Math.abs(creditDeduction) > 0.004;
                const invGrand = Number(r.invoice.grand_total || 0);
                const effectiveGrand = invGrand - creditDeduction;
                const invCurrency = String(r.invoice.currency || "EGP").trim().toUpperCase();
                const creditRows = (creditIds.length > 0 ? creditIds : ["—"]).map((id: string) => {
                  const matches = (poolList as any[]).filter((p: any) =>
                    isCreditNote(p) && String(p.invoice_id || "").trim() === id
                  );
                  const cn = matches.find((p: any) =>
                    !p.seller_tax_id || !r.invoice.seller_tax_id ||
                    String(p.seller_tax_id).trim() === String(r.invoice.seller_tax_id).trim()
                  ) || matches[0] || null;
                  return { id, cn };
                });
                return (
                <div key={idx} className={`hc-item val-card ${cardCls}`}>
                  <span className="hc-bar" />
                  <div className="hc-row">
                    <div className="hc-main">
                      <div className="hc-row1">
                        <strong className="hc-serial">{r.invoice.invoice_id || `Invoice ${idx + 1}`}</strong>
                        {r.is_valid ? (
                          <span className="hc-pill hc-ap">{t("有效", "Valid")}</span>
                        ) : errorCount > 0 ? (
                          <span className="hc-pill hc-rj">{errorCount} {t("错误", "errors")}</span>
                        ) : (
                          <span className="hc-pill hc-co">{warnCount} {t("警告", "warnings")}</span>
                        )}
                        {r.invoice.currency && r.invoice.currency !== 'EGP' && (
                          <span className="hc-pill pp-cur">{r.invoice.currency}</span>
                        )}
                        <span className="hc-date">{r.invoice.seller_name || r.invoice.seller_tax_id || ""}</span>
                      </div>
                      <div className="hc-amts">
                        <span className="hc-info">{t("净额", "Net")} <b>{r.invoice.net_amount.toFixed(2)}</b></span>
                        <span className="hc-info">VAT <b>{r.invoice.total_vat.toFixed(2)}</b></span>
                        <span className="hc-info">WHT <b>{r.invoice.total_wht.toFixed(2)}</b></span>
                        <span className="hc-info">{t("合计", "Total")} <b>{r.invoice.grand_total.toFixed(2)}</b></span>
                      </div>
                      {hasCredit && (
                        <div className="val-credits">
                          <div className="val-credits-head">
                            <span>{t("贷项通知单", "Credit notes")}</span>
                            <span className="val-credit-effect">
                              {t("减抵", "Deducted")} −{creditDeduction.toFixed(2)} {invCurrency}
                              {" · "}
                              {t("有效合计", "Effective total")} <b>{effectiveGrand.toFixed(2)}</b>
                            </span>
                          </div>
                          {creditRows.map(({ id, cn }: any) => (
                            <div key={id} className="val-credit-row">
                              <div className="val-credit-main">
                                <strong className="val-credit-id">{id}</strong>
                                <span className="hc-pill val-credit-pill">{t("贷项通知单", "Credit note")}</span>
                                {cn?.issue_date && (
                                  <span className="hc-date">{String(cn.issue_date).slice(0, 10)}</span>
                                )}
                                {cn && (
                                  <span className="hc-date">{cn.seller_name || cn.seller_tax_id || ""}</span>
                                )}
                              </div>
                              {cn && (
                                <div className="val-credit-amts">
                                  <span>{t("净额", "Net")} <b>{Number(cn.net_amount || 0).toFixed(2)}</b></span>
                                  <span>VAT <b>{Number(cn.total_vat || 0).toFixed(2)}</b></span>
                                  <span>WHT <b>{Number(cn.total_wht || 0).toFixed(2)}</b></span>
                                  <span>{t("合计", "Total")} <b>{Number(cn.grand_total || 0).toFixed(2)}</b></span>
                                  {(cn.currency || invCurrency) && (
                                    <span>{String(cn.currency || invCurrency).toUpperCase()}</span>
                                  )}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                      {issues.length === 0 ? (
                        <div className="val-passed">✓ {t("所有检查均通过", "All checks passed")}</div>
                      ) : (
                        <div className="val-issues">
                          {issues.map((issue: any, i: number) => (
                            <div key={i} className={`val-issue ${issue.severity === 'error' ? 'error' : 'warning'}`}>
                              <span className="mk">{issue.severity === 'error' ? '✗' : '⚠'}</span>
                              <div>
                                <span className="fld">{issue.field}</span>
                                <span className="m">{issue.message}</span>
                                <div className="vals">XML: {issue.xml_value} → {t("表单", "Form")}: {issue.form_value}</div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
                );
              })}
              {shownEtaResults.length > resultLimit && (
                <button className="hc-btn" onClick={() => setResultLimit(n => n + 60)}>
                  {t("显示更多", "Show more")} ({shownEtaResults.length - resultLimit})
                </button>
              )}
            </div>
            </>
            )}
          </div>
        </div>
      )}

      {showBankPayments && (
        <div className="modal-overlay history-overlay bank-payments-overlay" style={{position:'fixed'}} onClick={() => setShowBankPayments(false)}>
          <div className="modal history-modal bank-payments-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{t("银行付款匹配", "Bank Payment Matches")}</h3>
              <button className="modal-close" onClick={() => setShowBankPayments(false)}>✕</button>
            </div>
            <div className="bank-payments-body">
              <p className="history-export-note">
                {t("仅序列号与借方金额同时匹配时才标记为已付款。美元文档若填写了付款汇率，会按该汇率核对；否则按 45–60 的合理 EGP/USD 区间识别。请复核后应用。银行参考将写入文档，用于已付款清单导出。", "Documents are marked paid when serial and debit amount match. A USD document with a recorded payment rate is checked at that rate; otherwise a difference consistent with an EGP/USD rate of 45–60 is shown as an FX match for review. The bank reference is saved for the paid register export.")}
              </p>
              <div className="bank-payments-summary">
                <span>{t("匹配", "Matched")}: {bankScanCounts.matched}</span>
                <span>{t("跳过", "Skipped")}: {bankScanCounts.skipped}</span>
              </div>
              <div className="bank-payments-list">
                {bankScanRows.length === 0 && <div className="history-empty">{t("未找到可审核的付款行", "No payment rows to review")}</div>}
                {bankScanRows.map((r: any) => {
                  const key = bankRowKey(r);
                  const selected = bankScanSelection.includes(key);
                  return (
                    <div key={key} className={`bank-pay-row ${r.status}`}>
                      {r.status === "matched" ? (
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => setBankScanSelection(prev =>
                            prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key]
                          )}
                        />
                      ) : <span className="bank-pay-skip-dot" />}
                      <div className="bank-pay-main">
                        <b>{r.doc_label || r.customer_ref}</b>
                        <small>{r.sheet} · {t("行", "Row")} {r.row} · {r.account}</small>
                      </div>
                      <div className="bank-pay-meta">
                        <span>{r.value_date || "—"}</span>
                        <span>{fmt(r.amount)}</span>
                        <span>{t("银行参考", "Bank ref")}: {r.bank_ref || "—"}</span>
                        <span className="bank-pay-reason">{r.reason}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="bank-payments-actions">
              <button className="hc-btn pri" disabled={!bankScanSelection.length || bankPaymentsBusy} onClick={applyBankPayments}>
                {bankPaymentsBusy ? t("处理中…", "Applying…") : t("应用匹配", "Apply Matches")}
              </button>
              <button className="hc-btn" disabled={bankPaymentsBusy} onClick={() => setShowBankPayments(false)}>
                {t("取消", "Cancel")}
              </button>
            </div>
          </div>
        </div>
      )}

      {showPool && (
        <div className="modal-overlay history-overlay" style={{position:'fixed'}} onClick={() => setShowPool(false)}>
          <div className="modal history-modal pool-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{t("发票池", "Invoice Pool")} <span className="history-count">
                {poolHeaderStats.invoices} {t("张发票", "invoices")}
                {poolHeaderStats.creditNotes > 0 ? ` · ${poolHeaderStats.creditNotes} ${t("张贷项通知单", "credit notes")}` : ""}
                {" · "}{poolHeaderStats.unclaimed} {t("未认领", "unclaimed")}
                {" · "}{poolHeaderStats.claimed} {t("已认领", "claimed")}
              </span></h3>
              <button className="modal-close" onClick={() => setShowPool(false)}>✕</button>
            </div>
            <div className="pool-body">
              <div className="pool-toolbar">
                <button className="hc-btn pri" onClick={() => importToPool("files")} disabled={!!poolImportProgress}>
                  {poolImportProgress ? t("上传中…", "Uploading…") : `＋ ${t("上传XML", "Upload XML")}`}
                </button>
                <button className="hc-btn" onClick={() => importToPool("folder")} disabled={!!poolImportProgress} title={t("递归导入文件夹中的所有 XML 文件", "Recursively import every XML file in a folder")}>
                  {t("上传文件夹", "Upload Folder")}
                </button>
                <button className="hc-btn" onClick={() => importToPool("zip")} disabled={!!poolImportProgress} title={t("导入 ZIP 压缩包中的所有 XML 文件", "Import every XML file inside a ZIP archive")}>
                  {t("上传 ZIP", "Upload ZIP")}
                </button>
                <button className="hc-btn" onClick={async () => {
                  setPoolLoading(true);
                  await syncPoolRemote({ force: true });
                  await refreshPoolList();
                  setPoolLoading(false);
                }}>{t("同步云端", "Sync Now")}</button>
                <span style={{flex:1}} />
                {!hiddenButtons.restoreDocClaims && <button className="hc-btn" onClick={async () => {
                  const n = await restoreClaimsFromDocument();
                  showAlert(n > 0
                    ? `${t("已认领", "Claimed")} ${n} ${t("张本文档引用的发票", "invoice(s) referenced by this document")}`
                    : t("本文档没有可恢复的发票", "No recoverable invoices for this document"));
                }}>{t("恢复本文档认领", "Restore Doc Claims")}</button>}
                {!hiddenButtons.restoreAllClaims && <button className="hc-btn" onClick={async () => {
                  const n = await restoreAllClaims();
                  showAlert(n > 0
                    ? `${t("已恢复", "Restored")} ${n} ${t("张发票在所有已保存文档中的认领", "invoice claim(s) across all saved documents")}`
                    : t("没有可恢复的发票", "No recoverable invoices"));
                }}>{t("恢复全部文档认领", "Restore All Claims")}</button>}
              </div>
              <div className={`pool-syncinfo ${poolSyncInfo.ok ? 'ok' : 'err'}`}>
                <span>sync: local={poolSyncInfo.local} · cloud={poolSyncInfo.cloud} · ↑{poolSyncInfo.pushed} ↓{poolSyncInfo.pulled}</span>
                {poolSyncInfo.error && <span style={{marginLeft:8}}>ERROR: {poolSyncInfo.error}</span>}
              </div>
              {poolImportProgress && (() => {
                const pp = poolImportProgress;
                const pct = pp.total > 0 ? Math.round((pp.processed / pp.total) * 100) : 0;
                return (
                  <div>
                    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',fontSize:11,marginBottom:4,color:'var(--text-secondary)'}}>
                      <span>{pp.total > 0 ? `${t("正在导入发票到池", "Importing invoices into pool")}…` : t("正在扫描文件", "Scanning files") + "…"}</span>
                      <span style={{display:'flex',alignItems:'center',gap:8}}>
                        <span style={{fontFamily:'var(--font-mono)',fontWeight:600}}>{pp.processed}/{pp.total} ({pct}%)</span>
                        <button className="hc-btn hc-danger" onClick={() => { void invoke("cancel_pool_import"); }}>{t("取消", "Cancel")}</button>
                      </span>
                    </div>
                    <div className="pool-progress-track">
                      <div className="pool-progress-fill" style={{width:`${pct}%`}} />
                    </div>
                    {pp.file && (
                      <div style={{fontSize:10,color:'var(--text-muted)',marginTop:3,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>📄 {pp.file}</div>
                    )}
                  </div>
                );
              })()}
              {poolUploadProgress && (() => {
                const up = poolUploadProgress;
                const pct = up.total > 0 ? Math.round((up.done / up.total) * 100) : 0;
                return (
                  <div style={{marginTop:6}}>
                    <div style={{display:'flex',justifyContent:'space-between',fontSize:11,marginBottom:4,color:'var(--text-secondary)'}}>
                      <span>{t("后台同步到云端", "Syncing to cloud in background")}…</span>
                      <span style={{fontFamily:'var(--font-mono)',fontWeight:600}}>{up.done}/{up.total} ({pct}%)</span>
                    </div>
                    <div className="pool-progress-track">
                      <div className="pool-progress-fill" style={{width:`${pct}%`}} />
                    </div>
                  </div>
                );
              })()}
              <div className="pool-hint">
                {t("选择要附加到本文档的发票（点击“添加”将其加入发票列表并标记为已认领）", "Select invoices to attach to this document. Click \"Add\" to include them in the invoice list and mark them as claimed.")}
              </div>
              <input
                className="field-input"
                style={{width:'100%', boxSizing:'border-box'}}
                placeholder={t("搜索发票ID、卖方税号、文件名或序列号...", "Search invoice ID, seller tax ID, file name, or serial...")}
                value={poolSearch}
                onChange={e => setPoolSearch(e.target.value)}
              />
              {(() => {
                const { sellers, currencies, sellerNameByTax } = poolFacetData;
                const page = poolPage;
                const pageStatus = page?.status_counts || { Valid: 0, Rejected: 0, Cancelled: 0, Credit: 0 };
                const statusCounts = {
                  Valid: Number(pageStatus.Valid || 0),
                  Rejected: Number(pageStatus.Rejected || 0),
                  Cancelled: Number(pageStatus.Cancelled || 0),
                  Credit: Number(pageStatus.Credit || 0),
                };
                const baseLength = Number(page?.base_total ?? poolList.length);
                const unclaimedCount = Number(page?.unclaimed ?? 0);
                const claimedCount = Number(page?.claimed ?? 0);
                const tabBaseLength = statusCounts.Valid + statusCounts.Rejected + statusCounts.Cancelled + statusCounts.Credit;
                const shown = (page?.rows || []) as any[];
                const totalFiltered = Number(page?.total ?? 0);
                const selectedIds = shown.filter((p: any) => p.status === 'available' && poolRowUsable(p) && poolSelected.has(p.id)).map((p: any) => p.id);
                return (
                  <>
                    <div className="pool-seg">
                      <button className={poolTab === 'all' ? 'active' : ''} onClick={() => setPoolTab('all')}>
                        {t("全部", "All")} ({baseLength})
                      </button>
                      <button className={poolTab === 'unclaimed' ? 'active' : ''} onClick={() => setPoolTab('unclaimed')}>
                        {t("未认领", "Unclaimed")} ({unclaimedCount})
                      </button>
                      <button className={poolTab === 'claimed' ? 'active' : ''} onClick={() => setPoolTab('claimed')}>
                        {t("已认领", "Claimed")} ({claimedCount})
                      </button>
                    </div>
                    <div className="pool-chips">
                      {([
                        ["all", t("全部", "All"), tabBaseLength, "#3b82f6"],
                        ["Valid", t("有效", "Valid"), statusCounts.Valid, "var(--green)"],
                        ["Rejected", t("已拒绝", "Rejected"), statusCounts.Rejected, "var(--red)"],
                        ["Cancelled", t("已取消", "Cancelled"), statusCounts.Cancelled, "#64748b"],
                        ["Credit", t("贷项通知单", "Credit Notes"), statusCounts.Credit, "#7c3aed"],
                      ] as [string, string, number, string][]).map(([key, label, count, color]) => (
                        <button key={key} className={`pool-chip pool-chip-${key.toLowerCase()}${poolDocFilter === key ? ' pool-chip-active' : ''}`} onClick={() => setPoolDocFilter(key as any)}>
                          <span className="dot" style={{ background: poolDocFilter === key ? '#fff' : color }} />
                          {label} ({count})
                        </button>
                      ))}
                    </div>
                    {selectedIds.length > 0 && (
                      <div className="pool-selected">
                        <button className="hc-btn pri" onClick={() => attachBatchFromPool(selectedIds)}>
                          {t("添加选中", "Attach Selected")} ({selectedIds.length})
                        </button>
                      </div>
                    )}
                    {poolTab !== 'claimed' && (
                      <div className="pool-filterbar">
                        <GlassSelect value={poolCurrency} allLabel={t("所有货币", "All currencies")} options={currencies.map(c => ({ value: c, label: c }))} onChange={setPoolCurrency} />
                        <GlassSelect value={poolSeller} allLabel={t("所有卖方", "All sellers")} searchable searchPlaceholder={t("搜索卖方…", "Search sellers…")} options={sellers.map(s => ({ value: s, label: sellerNameByTax.get(s) ? `${sellerNameByTax.get(s)} · ${s}` : s }))} onChange={setPoolSeller} />
                        <GlassDate value={poolDateFrom} onChange={setPoolDateFrom} placeholder={t("起始日期", "From date")} />
                        <GlassDate value={poolDateTo} onChange={setPoolDateTo} placeholder={t("结束日期", "To date")} />
                        {(poolSeller !== 'all' || poolCurrency !== 'all' || poolDateFrom || poolDateTo) && (
                          <button className="pool-chip pool-filter-reset" onClick={() => { setPoolSeller('all'); setPoolCurrency('all'); setPoolDateFrom(''); setPoolDateTo(''); }}>
                            ✕ {t("重置", "Reset")}
                          </button>
                        )}
                      </div>
                    )}
                    <div className="pool-list" style={poolLoading ? {opacity:0.5} : {}}>
                      {poolLoading ? (
                        <div className="history-empty">{t("加载中...", "Loading...")}</div>
                      ) : poolList.length === 0 ? (
                        <div className="history-empty">{t("发票池为空，上传XML发票以开始", "Pool is empty. Upload XML invoices to get started.")}</div>
                      ) : totalFiltered === 0 ? (
                        <div className="history-empty">{page ? t("无匹配结果", "No matching invoices") : t("加载中...", "Loading...")}</div>
                      ) : shown.map((p: any) => {
                        const pendingDelete = p.delete_requested_at != null;
                        const docStatus = p.doc_status || "Valid";
                        const credit = isCreditNote(p);
                        const debit = isDebitNote(p);
                        const cancelledByCn = isCancelledByCredit(p);
                        const unusable = docStatus !== "Valid" || credit || cancelledByCn;
                        const cardCls = pendingDelete ? "cancelled"
                          : credit ? "credit"
                          : cancelledByCn ? "cancelled"
                          : unusable ? (docStatus === "Cancelled" ? "cancelled" : "rejected")
                          : p.status === 'used' ? "claimed" : "unclaimed";
                        const dim = cardCls !== "unclaimed";
                        const cnRefs: string[] = credit ? (() => {
                          try { return JSON.parse(p.references_json || "[]"); } catch { return []; }
                        })() : [];
                        const cnRefIds = cnRefs
                          .map((u: string) => poolList.find((x: any) => String(x.uuid || "").trim().toUpperCase() === String(u).trim().toUpperCase())?.invoice_id)
                          .filter(Boolean);
                        const amountMatchedIds = credit
                          ? poolList.filter((x: any) =>
                              String(x.cancelled_by || "") === String(p.invoice_id || "") &&
                              String(x.seller_tax_id || "") === String(p.seller_tax_id || "") &&
                              (String(x.cancelled_via || "") === "amount" || String(x.cancelled_via || "") === "manual"))
                            .map((x: any) => x.invoice_id)
                          : [];
                        const manualMatchedIds = credit
                          ? poolList.filter((x: any) =>
                              String(x.cancelled_by || "") === String(p.invoice_id || "") &&
                              String(x.cancelled_via || "") === "manual")
                            .map((x: any) => x.invoice_id)
                          : [];
                        const cnCandidates = credit ? creditNoteCandidates(p) : [];
                        const cnSelectedUuid = String(p.credit_target_uuid || "").trim().toUpperCase();
                        const cnTargetInfo = credit ? creditNoteTargetInfo(p) : null;
                        return (
                        <div key={p.id} className={`hc-item pool-card ${cardCls}${dim ? " dim" : ""}`}>
                          <span className="hc-bar" />
                          <div className="hc-row">
                            {(poolTab === 'unclaimed' || poolTab === 'all') && p.status === 'available' && poolRowUsable(p) && (
                              <input
                                type="checkbox"
                                className="hc-check"
                                checked={poolSelected.has(p.id)}
                                onChange={() => {
                                  const next = new Set(poolSelected);
                                  if (next.has(p.id)) next.delete(p.id);
                                  else next.add(p.id);
                                  setPoolSelected(next);
                                }}
                              />
                            )}
                            <div className="hc-main">
                              <div className="hc-row1">
                                <strong className="hc-serial">{p.invoice_id}</strong>
                                {pendingDelete && <span className="hc-pill pp-cn">⚠ {t("待删除", "Pending delete")}</span>}
                                {credit ? (
                                  <span className="hc-pill pp-cr">{t("贷项通知单", "Credit Note")}</span>
                                ) : debit ? (
                                  <span className="hc-pill pp-db">{t("借项通知单", "Debit Note")}</span>
                                ) : null}
                                {credit && docStatus !== "Valid" && (
                                  <span className={`hc-pill ${docStatus === "Cancelled" ? "pp-cn" : "pp-rj"}`}>
                                    {docStatus === "Cancelled" ? t("已取消", "Cancelled") : t("已拒绝", "Rejected")}
                                  </span>
                                )}
                                {cancelledByCn && !credit ? (
                                  <span className="hc-pill pp-cnby" title={p.cancelled_via === "amount"
                                    ? t("按金额匹配的贷项通知单已全额抵销本发票", "Fully offset by a credit note matched by amount")
                                    : p.cancelled_via === "manual"
                                    ? t("手动指定的贷项通知单已全额抵销本发票", "Fully offset by a manually assigned credit note")
                                    : t("引用本发票的贷项通知单已全额抵销", "Fully offset by a referencing credit note")}>
                                    {t("已被贷项通知单取消", "Cancelled by credit note")}{p.cancelled_by ? ` · ${p.cancelled_by}` : ""}
                                  </span>
                                ) : null}
                                {!credit && !cancelledByCn && unusable ? (
                                  docStatus === "Cancelled" ? (
                                    <span className="hc-pill pp-cn">{t("已取消", "Cancelled")}</span>
                                  ) : (
                                    <span className="hc-pill pp-rj">{t("已拒绝", "Rejected")}</span>
                                  )
                                ) : null}
                                {!credit && !cancelledByCn && !unusable && p.status === 'used' && (
                                  <span className="hc-pill pp-cl">{t("已认领", "Claimed")}</span>
                                )}
                                {!credit && !cancelledByCn && !unusable && p.status !== 'used' && (
                                  <span className="hc-pill pp-un">{t("未认领", "Unclaimed")}</span>
                                )}
                                {p.status === 'used' && p.used_by_label && (
                                  <span
                                    className="hc-pill pp-ser"
                                    title={t("点击打开对应文档", "Click to open the linked document")}
                                    onClick={(e) => { e.stopPropagation(); openDocumentBySerial(p.used_by_label); }}
                                  >{t("序列号", "Serial")}: {p.used_by_label} ↗</span>
                                )}
                                {p.currency && p.currency !== 'EGP' && (
                                  <span className="hc-pill pp-cur">{p.currency}</span>
                                )}
                                <span className="hc-date">{p.issue_date}</span>
                              </div>
                              <div className="hc-meta">
                                {p.seller_name || p.seller_tax_id}
                                {p.seller_name && p.seller_tax_id ? ` · ${p.seller_tax_id}` : ''}
                              </div>
                              {credit && (
                                <div className="hc-cn-ref">
                                  {cnTargetInfo
                                    ? cnTargetInfo.full
                                      ? `↳ ${t("抵销", "Cancels")}: ${cnTargetInfo.target.invoice_id}`
                                      : `↳ ${t("减抵", "Reduces")}: ${cnTargetInfo.target.invoice_id} (${cnTargetInfo.offset.total.toFixed(2)} / ${Number(cnTargetInfo.target.grand_total || 0).toFixed(2)})`
                                    : cnRefIds.length > 0
                                      ? `↳ ${t("抵销", "Cancels")}: ${cnRefIds.join(", ")}`
                                      : manualMatchedIds.length > 0
                                        ? `↳ ${t("抵销（手动指定）", "Cancels (selected manually)")}: ${manualMatchedIds.join(", ")}`
                                        : amountMatchedIds.length > 0
                                        ? `↳ ${t("抵销（按金额匹配）", "Cancels (matched by amount)")}: ${amountMatchedIds.join(", ")}`
                                        : cnRefs.length > 0
                                          ? t("↳ 关联发票不在池中（无法自动取消）", "↳ Linked invoice not in pool (cannot auto-cancel)")
                                          : cnCandidates.length > 0
                                            ? t("↳ 未关联发票（可在下方选择要减抵的发票）", "↳ No linked invoice (choose an invoice to reduce below)")
                                            : t("↳ 未关联发票（无法自动取消）", "↳ No linked invoice (cannot auto-cancel)")}
                                </div>
                              )}
                              {credit && cnRefs.length === 0 && cnCandidates.length > 0 && (
                                <div className="hc-cn-choices">
                                  <span className="hc-cn-choices-label">{t("选择要减抵的发票", "Apply to which invoice")}:</span>
                                  {cnCandidates.map((x: any) => {
                                    const selected = cnSelectedUuid === String(x.uuid || "").trim().toUpperCase();
                                    return (
                                      <button
                                        key={String(x.uuid || x.id)}
                                        className={`hc-cn-choice${selected ? " sel" : ""}`}
                                        title={selected ? t("当前选择", "Currently selected") : t("点击将此贷项通知单应用于该发票（同额则抵销，较小则减抵）", "Click to apply this credit note to the invoice (equal cancels, smaller reduces)")}
                                        onClick={() => chooseCreditNoteTarget(p, String(x.uuid || ""))}
                                      >{x.invoice_id}</button>
                                    );
                                  })}
                                  {cnSelectedUuid && (
                                    <button className="hc-cn-choice clear" onClick={() => chooseCreditNoteTarget(p, "")}>
                                      {t("清除", "Clear")}
                                    </button>
                                  )}
                                </div>
                              )}
                              {p.file_name && (
                                <div className="hc-file">📄 {p.file_name}</div>
                              )}
                              <div className="hc-amts">
                                <span className="hc-info">{t("净额", "Net")} <b>{p.net_amount.toFixed(2)}</b></span>
                                <span className="hc-info">VAT <b>{p.total_vat.toFixed(2)}</b></span>
                                {p.total_wht > 0 && <span className="hc-info">WHT <b>{p.total_wht.toFixed(2)}</b></span>}
                                <span className="hc-info">{t("合计", "Total")} <b>{p.grand_total.toFixed(2)}</b></span>
                              </div>
                              <div className="hc-actions">
                                {p.status === 'available' && poolRowUsable(p) && (
                                  <button className="hc-btn pri" onClick={() => attachFromPool(p.id)}>
                                    {t("添加", "Add")}
                                  </button>
                                )}
                                {p.status === 'used' && !pendingDelete && (
                                  <button className="hc-btn" onClick={() => unclaimPoolInvoice(p.id)}>
                                    {t("解除认领", "Unclaim")}
                                  </button>
                                )}
                                {!pendingDelete && (
                                  <button className="hc-btn hc-danger" onClick={() => deletePoolInvoice(p.id)}>✕</button>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                        );
                      })}
                      {!poolLoading && page?.has_more && (
                        <button className="hc-btn pool-more" onClick={() => setPoolVisible(v => v + 150)}>
                          {t("显示更多", "Show more")} ({Math.max(0, totalFiltered - shown.length)})
                        </button>
                      )}
                    </div>
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}
      {showRemainderPicker && (
        <div className="modal-overlay" onClick={() => setShowRemainderPicker(false)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{t("选择包含本结算完整费用的文档", "Select the document that carries the full deductions")}</h3>
              <button className="modal-close" onClick={() => setShowRemainderPicker(false)}>✕</button>
            </div>
            <div className="modal-search">
              <input className="field-input" placeholder={t("搜索快照...", "Search snapshots...")} value={remainderSearch} onChange={e => setRemainderSearch(e.target.value)} />
            </div>
            <div className="history-list">
              {(() => {
                const q = remainderSearch.trim().toLowerCase();
                const filtered = !q ? savedDocsIndex : savedDocsIndex.filter((d: any) =>
                  (d.label || "").toLowerCase().includes(q) ||
                  (d.sellers || []).some((s: string) => s.toLowerCase().includes(q)) ||
                  (d.taxIds || []).some((s: string) => String(s).toLowerCase().includes(q)) ||
                  (d.invoices || []).some((di: any) => String(di.no).toLowerCase().includes(q))
                );
                if (filtered.length === 0) {
                  return <div className="history-empty">{savedDocsIndex.length === 0 ? t("无已保存文档", "No saved documents") : t("未找到快照", "No snapshots found")}</div>;
                }
                return filtered.map((d: any, i: number) => {
                  const related = currentInvs.length > 0 && d.invoices.some((di: any) => currentInvs.some((cur: any) => sameInvoiceRef(cur, di)));
                  const sellerName = d.sellers && d.sellers.length > 0
                    ? d.sellers.join(" · ")
                    : (d.taxIds && d.taxIds.length > 0 ? (poolList.find((p: any) => p.seller_tax_id === d.taxIds[0])?.seller_name || "") : "");
                  const decisionColor = d.final_decision === "approve" ? "var(--green)" : d.final_decision === "conditional" ? "var(--orange)" : d.final_decision === "reject" ? "var(--red)" : "";
                  return (
                    <button
                      key={`${d.label}-${i}`}
                      className={`remainder-picker-row${related ? " related" : ""}`}
                      onClick={() => linkRemainderOf(d.label)}
                    >
                      <span className="remainder-picker-main">
                        <span className="remainder-picker-title">
                          {decisionColor && <span className="decision-dot" style={{ background: decisionColor }} title={d.final_decision} />}
                          <strong className="remainder-picker-label">{d.label}</strong>
                        </span>
                        {sellerName && <small className="remainder-picker-sellers">{sellerName}</small>}
                        <small className="remainder-picker-meta">{d.invoices.map((di: any) => di.no).join(", ") || "—"}</small>
                      </span>
                      {related && <span className="remainder-picker-tag">⬅ {t("同一发票", "same invoice")}</span>}
                    </button>
                  );
                });
              })()}
            </div>
          </div>
        </div>
      )}
      {vatPopover && (() => {
        const sup = supplierData.find(x => x.taxId === vatPopover.taxId);
        return (
          <div className="vat-popover-backdrop" onClick={() => setVatPopover(null)}>
            <div className="vat-popover" onClick={e => e.stopPropagation()}>
              <div className="vat-popover-head">
                <div className="vat-popover-title">
                  <strong>{vatPopover.rate} VAT</strong>
                  <span className="vat-popover-sub">{sup ? (sup.name || vatPopover.taxId) : vatPopover.taxId}</span>
                </div>
                <button className="modal-close" onClick={() => setVatPopover(null)}>✕</button>
              </div>
              <div className="vat-popover-list">
                {vatPopover.items.length === 0
                  ? <div className="supplier-empty">{t("暂无明细", "No items")}</div>
                  : vatPopover.items.map((it, i) => (
                    <div className="vat-popover-item" key={`${it.kind}-${i}`}>
                      <span>{vatKindLabel(it.kind, t)}</span>
                      <span className="vat-popover-count">{it.count} {t("项", "lines")}</span>
                    </div>
                  ))}
              </div>
            </div>
          </div>
        );
      })()}

      {deleteConfirm && (
        <div
          className="modal-overlay history-overlay"
          style={{ position: "fixed", inset: 0, zIndex: 400 }}
          onClick={() => setDeleteConfirm(null)}
        >
          <div className="modal history-modal unsaved-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>
                {deleteConfirm.approve
                  ? t("批准并移入回收站？", "Approve move to Trash?")
                  : deleteConfirm.request
                    ? t("提交删除请求？", "Submit deletion request?")
                    : t("移入回收站？", "Move snapshot to Trash?")}
              </h3>
              <button className="modal-close" onClick={() => setDeleteConfirm(null)}>✕</button>
            </div>
            <div className="uc-body">
              <p><b>{deleteConfirm.label || `#${deleteConfirm.id}`}</b></p>
              <p>
                {deleteConfirm.request
                  ? t("该操作会提交删除请求；管理员批准后快照将移入回收站，仍可恢复。", "This submits a deletion request; once an admin approves it, the snapshot moves to Trash and can still be restored.")
                  : t("该快照将移入回收站，数据会完整保留。您可以随时在“回收站”中恢复它。", "The snapshot will be moved to Trash with its full data preserved. You can restore it any time from Recently deleted.")}
              </p>
            </div>
            <div className="uc-actions">
              <button className="hc-btn" onClick={() => setDeleteConfirm(null)}>{t("取消", "Cancel")}</button>
              <button
                className="hc-btn hc-danger"
                onClick={() => {
                  const d = deleteConfirm;
                  setDeleteConfirm(null);
                  if (d.approve) void approveDelete(d.id, d.label);
                  else if (d.request) void requestSnapshotDeletion(d.id);
                  else void moveSnapshotToTrash(d.id, d.remote, d.label);
                }}
              >
                {deleteConfirm.approve
                  ? t("批准并移入回收站", "Approve & move to Trash")
                  : deleteConfirm.request
                    ? t("提交请求", "Submit request")
                    : t("移入回收站", "Move to Trash")}
              </button>
            </div>
          </div>
        </div>
      )}
      {purgeConfirm && (
        <div
          className="modal-overlay history-overlay"
          style={{ position: "fixed", inset: 0, zIndex: 410 }}
          onClick={() => setPurgeConfirm(null)}
        >
          <div className="modal history-modal unsaved-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{t("永久删除快照？", "Permanently delete snapshot?")}</h3>
              <button className="modal-close" onClick={() => setPurgeConfirm(null)}>✕</button>
            </div>
            <div className="uc-body">
              <p><b>{purgeConfirm.label || `#${purgeConfirm.id}`}</b></p>
              <p>
                <span className="uc-ico">⚠</span>{" "}
                {t("这会从回收站中永久删除该快照，无法恢复。此操作不同于“移入回收站”。", "This permanently deletes the snapshot from Trash and cannot be undone. It is different from moving it to Trash.")}
              </p>
            </div>
            <div className="uc-actions">
              <button className="hc-btn" onClick={() => setPurgeConfirm(null)}>{t("取消", "Cancel")}</button>
              <button
                className="hc-btn hc-danger"
                onClick={() => {
                  const d = purgeConfirm;
                  setPurgeConfirm(null);
                  void purgeSnapshotEntry(d.id, d.remote);
                }}
              >
                {t("永久删除", "Delete permanently")}
              </button>
            </div>
          </div>
        </div>
      )}
      {trashToast && (
        <div className="undo-toast" role="status" aria-live="polite">
          <span className="undo-toast-msg">
            {t("已移入回收站", "Moved to Trash")}: <b>{trashToast.label || `#${trashToast.id}`}</b>
          </span>
          <button className="undo-toast-btn" onClick={undoTrashMove}>{t("撤销", "Undo")}</button>
          <button className="undo-toast-close" aria-label={t("关闭", "Close")} onClick={() => setTrashToast(null)}>✕</button>
        </div>
      )}
      {pendingAction && (
        <div className="modal-overlay history-overlay" style={{ position: 'fixed', zIndex: 400 }} onClick={() => setPendingAction(null)}>
          <div className="modal history-modal unsaved-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3><span className="uc-ico">⚠</span> {t("未保存的更改", "Unsaved changes")}</h3>
              <button className="modal-close" onClick={() => setPendingAction(null)}>✕</button>
            </div>
            <div className="uc-body">
              <p>{t("当前文档有未保存的更改。您想怎么做？", "This document has unsaved changes. What would you like to do?")}</p>
            </div>
            <div className="uc-actions">
              <button className="hc-btn hc-danger" onClick={() => { const run = pendingAction.run; setPendingAction(null); run(); }}>{t("放弃更改", "Discard changes")}</button>
              <button className="hc-btn pri" onClick={async () => {
                const run = pendingAction.run;
                const ok = await saveSnapshot();
                if (ok) { setPendingAction(null); run(); }
              }}>{t("保存并继续", "Save & continue")}</button>
            </div>
          </div>
        </div>
      )}
      {closeWarning && (
        <div className="modal-overlay history-overlay" style={{ position: 'fixed', zIndex: 401 }}>
          <div className="modal history-modal unsaved-modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3><span className="uc-ico">⚠</span> {t("文档尚未保存", "Document not saved")}</h3>
            </div>
            <div className="uc-body">
              <p>{t("自动保存未能完成。关闭应用会丢失未保存的更改。", "Automatic save could not complete. Closing now would lose unsaved changes.")}</p>
              {closeWarning && <p style={{ color: 'var(--red)', marginTop: 8 }}>{closeWarning}</p>}
            </div>
            <div className="uc-actions">
              <button className="hc-btn" onClick={() => setCloseWarning(null)}>{t("继续编辑", "Keep editing")}</button>
              <button className="hc-btn pri" onClick={() => void retryCloseSave()}>{t("重新保存并关闭", "Save & close")}</button>
              <button className="hc-btn hc-danger" onClick={() => void discardAndClose()}>{t("放弃更改并关闭", "Discard changes & close")}</button>
            </div>
          </div>
        </div>
      )}
      {quickSearchOpen && (
        <QuickSearchPalette
          items={quickSearchItems}
          onClose={closeQuickSearch}
          t={t}
          docCount={historyList.length}
          supplierCount={supplierData.length}
          poolCount={poolList.length}
        />
      )}
      {tip && <div className="sb-tooltip" style={{ left: tip.x, top: tip.y }}>{tip.text}</div>}
    </div>
  );
}

export default App;
