import { and, asc, eq, sql } from "drizzle-orm";
import { formatBusinessDate } from "../../shared/field-date-format";
import type { DateFormatChoice } from "../../shared/field-date-format";
import type { DatabaseClient } from "../../db/client";
import {
  businessSettings,
  clients,
  creditNotes,
  estimateLines,
  estimates,
  invoiceLines,
  invoices,
  payments,
  taxes,
} from "../../db/schema";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";
import { countryDisplayName } from "../../shared/countries";
import { addressLines, clientAddress, documentAddress } from "../../shared/address";
import {
  documentFontStack,
  BANNER_RATIO,
  inkOnAccent,
  resolveDocumentStyle,
} from "../../shared/document-style";
import type { DocumentFont, DocumentTemplate } from "../../shared/document-style";
import { uniqueTaxesByName } from "../repositories/account-mapping";
import { taxLabel, taxRegistrationNumbers } from "../../shared/document-style";
import { getBusinessProfile, logoUrlFor } from "../settings-store";
import type { PdfImage } from "./pdf-image";
import { richTextBlocks, sanitizeRichText } from "../../shared/rich-text";
import {
  EmbeddedFontUse,
  embeddedFont,
  embeddedFontCanDraw,
  embeddedGlyphWidth,
  documentFallbackFonts,
  isCjkChar,
  loadCjkFonts,
  loadEmojiFont,
  loadShapedFonts,
  setDocumentCjkFonts,
  shapedFonts,
  standardFont,
} from "./pdf-font";
import type { TrueTypeFont } from "./pdf-font";
import {
  hasShapedText,
  keepParagraphDirection,
  layOutLine,
  needsLayout,
  splitThaiWords,
  spokenLine,
} from "./pdf-shaper";
import {
  discountLabel,
  documentTranslator,
  proposalSectionTitle,
  resolveDocumentLocale,
} from "../../shared/document-i18n";
import type { DocumentStringKey, Translate } from "../../shared/document-i18n";
import { invoiceTermsDays } from "../../shared/invoice-terms";
import { depositProgress, requestedDepositMinor } from "../../shared/deposit";
import {
  currencyMinor,
  formatCurrencyMinor,
  formatMinor,
  moneyFractionDigits,
  shownQty,
} from "../../shared/money";
import { agreementTranslator } from "../../shared/agreement-i18n";
import {
  computeClientStatement,
  computeClientStatements,
  statementCurrencies,
  statementLabelsFor,
  statementRowDescription,
  statementRowLabel,
} from "../../shared/client-statement";
import type { ClientStatement } from "../../shared/client-statement";
import type { ReportTable } from "../../shared/report-export";
import type { InstallmentStatus } from "../../shared/payment-schedule";
import { invoiceLateFeeMinor, invoiceSchedule } from "../repositories/payment-schedule";
import { loadReportRefunds } from "../repositories/report-refunds";
import { splitInvoicePayments } from "../../shared/overpayment";

/** Escape a value for HTML text and attribute contexts. Every interpolated value must go through this. */
export function esc(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function num(value: unknown): number {
  if (
    typeof value === "object" &&
    value !== null &&
    "amount" in (value as Record<string, unknown>)
  ) {
    const inner = Number((value as Record<string, unknown>).amount);
    return Number.isFinite(inner) ? inner : 0;
  }
  const n = typeof value === "string" ? Number(value) : (value as number);
  return Number.isFinite(n) ? n : 0;
}

/**
 * What the document being rendered is drawn with: its locale, currency, language, fonts and accent.
 * Every render (each exported render function, and each PDF through withPdfFonts) starts from a
 * fresh one, and renders are synchronous, so nothing of one document, or one business, reaches the
 * next, even when Durable Objects of several businesses share this isolate.
 */
type RenderState = {
  /** Locale used to format numbers and dates. Set from the business settings (getSenderInfo). */
  locale: string;
  currency: string;
  /** Settings → Business → Date Format ("" is Automatic: the locale's numeric date). */
  dateFormat: DateFormatChoice;
  /** Language of the document's words (the client's language; see shared/document-i18n.ts). */
  lang: string;
  t: Translate;
  /** The PDF is set in the embedded Noto Sans (see withPdfFonts). */
  unicode: boolean;
  /** The PDF has text only the embedded font can draw: render it again with that font. */
  needsUnicode: boolean;
  /** CJK characters the render had no font for. pdfWithFonts loads fallback fonts for them. */
  cjkWanted: Set<string>;
  /** Emoji the render had no font for. pdfWithFonts loads the emoji fallback font for them. */
  emojiWanted: Set<string>;
  /** Arabic, Hebrew, Devanagari and Thai characters the render had no font for, likewise. */
  shapedWanted: Set<string>;
  /** Characters printed as "?", because no font has them. */
  placeholders: Set<string>;
  /** The PDF's WinAnsi font family (see pdfFontFor). */
  font: PdfFontFamily;
  /** Brand colour and template, set by drawSenderHeader. */
  accent: PdfColor;
  template: DocumentTemplate;
  /** The right edge of the lines, totals and notes on this page: the margin, or short of Modern's side column. */
  right: number;
};

type PdfColor = [number, number, number];

function freshRenderState(): RenderState {
  return {
    locale: EMPTY_BUSINESS_PROFILE.locale,
    currency: EMPTY_BUSINESS_PROFILE.currency,
    dateFormat: EMPTY_BUSINESS_PROFILE.dateFormat,
    lang: "en",
    t: documentTranslator("en"),
    unicode: false,
    needsUnicode: false,
    cjkWanted: new Set(),
    emojiWanted: new Set(),
    shapedWanted: new Set(),
    placeholders: new Set(),
    font: "helvetica",
    accent: [0.2, 0.255, 0.333], // #334155
    template: "simple",
    right: 564,
  };
}

/** The render in progress (see RenderState). */
let R: RenderState = freshRenderState();

/**
 * Switch the render to the client's language: labels in that language, and dates and numbers in its
 * locale. Call right after getSenderInfo (which resets both to the business's).
 */
function applyClientLanguage(
  sender: { locale: string },
  client: { language?: string | null; pCountry?: string | null } | null | undefined,
) {
  const resolved = resolveDocumentLocale({
    clientLanguage: client?.language,
    clientCountry: client?.pCountry,
    businessLocale: sender.locale,
  });
  R.locale = resolved.locale;
  R.lang = resolved.language;
  R.t = documentTranslator(resolved.language, resolved);
}

/** A label for the binary PDF's small capitals headings, upper-cased for the document's language. */
function upper(key: DocumentStringKey, vars?: Record<string, string | number>): string {
  return R.t(key, vars).toLocaleUpperCase(R.locale);
}

function fmtMoney(amount: unknown, currency = R.currency): string {
  const n = num(amount);
  try {
    return new Intl.NumberFormat(R.locale, {
      style: "currency",
      currency: currency || R.currency,
      ...moneyFractionDigits(currency || R.currency),
    }).format(n);
  } catch {
    return `${n < 0 ? "-" : ""}${Math.abs(n).toFixed(2)} ${currency}`;
  }
}

/** The invoice's payment terms: "Net 15", or "Due on receipt". Null without a due date. */
function paymentTermsText(inv: { createDate?: string | null; dueDate?: string | null }) {
  const days = invoiceTermsDays(inv.createDate, inv.dueDate);
  if (days === null) return null;
  return days === 0 ? R.t("paymentTermsDueOnReceipt") : R.t("paymentTermsNet", { days });
}

/** A date in the business's date format (Settings → Business → Date Format, #586), in R.locale when Automatic. */
function fmtDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  return formatBusinessDate(dateStr.slice(0, 10), R.locale, R.dateFormat);
}

function rawSetting(raw: unknown, key: string): string {
  if (raw && typeof raw === "object" && key in (raw as Record<string, unknown>)) {
    const v = (raw as Record<string, unknown>)[key];
    return typeof v === "string" ? v : "";
  }
  return "";
}

/**
 * Sender identity for documents, read only from business settings. Missing fields stay blank:
 * never fall back to sample or personal data.
 */
function getSenderInfo(db: DatabaseClient) {
  const bs = db.select().from(businessSettings).get();
  const raw = bs?.rawJson;
  // The business profile reads Settings → Business (raw_json.settings.business), where setup saves the locale.
  const profile = getBusinessProfile(db);
  const locale = profile.locale || rawSetting(raw, "locale") || EMPTY_BUSINESS_PROFILE.locale;
  const currency =
    bs?.baseCurrency ||
    profile.currency ||
    rawSetting(raw, "currency") ||
    EMPTY_BUSINESS_PROFILE.currency;
  const timezone =
    profile.timezone || rawSetting(raw, "timezone") || EMPTY_BUSINESS_PROFILE.timezone;
  R.locale = locale;
  R.currency = currency;
  R.dateFormat = profile.dateFormat;
  applyClientLanguage({ locale }, null);
  // Settings → Brand Appearance (template, accent, font, show logo) and Settings → Tax (show tax number).
  const brand = profile.documentBrand;
  return {
    brand,
    companyName: bs?.companyName || "",
    ownerName: bs?.ownerName || "",
    street: bs?.street || "",
    street2: bs?.street2 || "",
    city: bs?.city || "",
    province: bs?.province || "",
    postalCode: bs?.postalCode || "",
    // Documents print the country's name ("Canada"), not its code.
    country: countryDisplayName(bs?.country, locale),
    phone: bs?.phone || "",
    email: bs?.email || "",
    taxName: bs?.taxName || "",
    taxNumber: brand.showTaxNumber ? bs?.taxNumber || "" : "",
    /** Registration numbers of the user's taxes, by name, printed beside each tax (FreshBooks). */
    taxNumbers: taxRegistrationNumbers(
      uniqueTaxesByName(
        db
          .select({
            id: taxes.id,
            name: taxes.name,
            number: taxes.number,
            visibilityState: taxes.visibilityState,
          })
          .from(taxes)
          .all(),
      ),
      brand.showTaxNumber,
    ),
    primaryColor: brand.accentColor,
    font: brand.font as DocumentFont,
    template: brand.template as DocumentTemplate,
    logoUrl: brand.showLogo ? logoUrlFor(db, bs?.logoFileSourceId, "logo") : "",
    bannerUrl: profile.bannerUrl,
    /** The decoded logo and banner for the binary PDF (loadDocumentImages), when the caller loaded them. */
    logoImage: null as PdfImage | null,
    bannerImage: null as PdfImage | null,
    locale,
    currency,
    timezone,
  };
}

type SenderInfo = ReturnType<typeof getSenderInfo>;

/** The sender with the document's own style (accent colour and font chosen in the editor) over the business default. */
function withDocumentAccent(sender: SenderInfo, rawJson: unknown): SenderInfo {
  const style = resolveDocumentStyle(rawJson, sender.brand);
  return {
    ...sender,
    primaryColor: style.accentColor,
    font: style.fontFamily,
    template: style.templateStyle,
  };
}

/** The sender with the decoded logo (when Show Logo is on and a logo is configured) and banner. */
function withImages(sender: SenderInfo, options: PdfOptions): SenderInfo {
  return {
    ...sender,
    logoImage: (sender.logoUrl && options.logo) || null,
    bannerImage: options.banner ?? null,
  };
}

/** Options for the binary PDF generators. */
export type PdfOptions = {
  /** The business logo (loadDocumentImages). Without it the PDF shows the company name. */
  logo?: PdfImage | null;
  /** The picture under the band of the Modern template (loadDocumentImages). */
  banner?: PdfImage | null;
  /** Images of a proposal's sections by file id (loadProposalImages). Missing ones show their alt text. */
  proposalImages?: Map<string, PdfImage> | null;
};

/**
 * Sum of decimal amounts, each rounded to the currency's stored scale first (cents, or thousandths
 * for KWD and the other three-decimal currencies), so the PDF's rows match the web document.
 */
function sumMoneyRows(values: number[], currency: string): number {
  return Number(
    formatCurrencyMinor(
      values.reduce((acc, v) => acc + currencyMinor(v, currency), 0),
      currency,
    ),
  );
}

/** A unit price: like fmtMoney, but keeps up to 4 decimals (0.333 stays 0.333, as stored). */
function fmtRate(amount: unknown, currency = R.currency): string {
  const n = num(amount);
  try {
    return new Intl.NumberFormat(R.locale, {
      style: "currency",
      currency: currency || R.currency,
      maximumFractionDigits: 4,
    }).format(n);
  } catch {
    return fmtMoney(n, currency);
  }
}

/** An address's lines (src/shared/address.ts) as escaped `<div>`s. */
function addressLinesHtml(lines: string[]): string {
  return lines.map((line) => `<div>${esc(line)}</div>`).join("");
}

function senderCityLine(sender: SenderInfo): string {
  const cityProv = [sender.city, sender.province].filter(Boolean).join(", ");
  return [cityProv, sender.postalCode].filter(Boolean).join(" ");
}

function senderBlockHtml(sender: SenderInfo): string {
  if (sender.template === "band") {
    const div = (line: string) => (line ? `<div>${esc(line)}</div>` : "");
    const banner = sender.bannerUrl;
    return `
    <div class="top-row" style="color: ${inkOnAccent(sender.primaryColor)}">
      <div class="band-name">
        <strong>${esc(sender.companyName)}</strong>
        ${div(sender.phone)}
        ${div(sender.email)}
      </div>
      <div class="sender-info">
        ${[sender.ownerName, ...senderAddress(sender)].map(div).join("")}
      </div>
    </div>
    ${banner ? `<img class="banner" src="${esc(banner)}" alt="" />` : ""}`;
  }
  const logo = sender.logoUrl;
  const street = [sender.street, sender.street2].filter(Boolean).join(", ");
  const cityLine = senderCityLine(sender);
  return `
    <div class="top-row">
      <div class="logo-wrap">
        ${logo ? `<img src="${esc(logo)}" alt="${esc(sender.companyName)}" />` : esc(sender.companyName)}
      </div>
      <div class="sender-info">
        ${sender.companyName ? `<div class="company-name">${esc(sender.companyName)}</div>` : ""}
        ${sender.ownerName ? `<div>${esc(sender.ownerName)}</div>` : ""}
        ${sender.phone ? `<div>${esc(sender.phone)}</div>` : ""}
        ${sender.email ? `<div>${esc(sender.email)}</div>` : ""}
        ${street ? `<div>${esc(street)}</div>` : ""}
        ${cityLine ? `<div>${esc(cityLine)}</div>` : ""}
        ${sender.country ? `<div>${esc(sender.country)}</div>` : ""}
        ${sender.taxNumber ? `<div>${esc(sender.taxName || R.t("tax"))} # ${esc(sender.taxNumber)}</div>` : ""}
      </div>
    </div>`;
}

type TaxedLine = {
  taxName1?: string | null;
  taxRate1?: number;
  taxAmount1: number;
  taxName2?: string | null;
  taxRate2?: number;
  taxAmount2: number;
};

type LineTaxNames = Pick<TaxedLine, "taxName1" | "taxRate1" | "taxName2" | "taxRate2">;

/** The taxes on a line, printed under it: "Taxes: GST (5%), PST (7%)". */
function lineTaxText(line: LineTaxNames): string {
  const names = [
    line.taxName1 ? taxLabel(line.taxName1, line.taxRate1) : "",
    line.taxName2 ? taxLabel(line.taxName2, line.taxRate2) : "",
  ].filter(Boolean);
  return names.length ? `${R.t("taxes")}: ${names.join(", ")}` : "";
}

/**
 * Group line taxes by name and rate so each tax gets its own labelled total row, with the tax's
 * registration number when it has one (`numbers`, by tax name).
 */
function taxGroups(
  lines: TaxedLine[],
  currency: string,
  numbers: Record<string, string> = {},
): Array<{ label: string; amount: number }> {
  const map = new Map<string, { label: string; amount: number }>();
  const add = (name: string | null | undefined, rate: number | undefined, amount: number) => {
    if (!amount) return;
    const label = name ? taxLabel(name, rate, numbers[name.trim()]) : taxLabel(R.t("tax"), rate);
    const cur = map.get(label) ?? { label, amount: 0 };
    cur.amount = sumMoneyRows([cur.amount, amount], currency);
    map.set(label, cur);
  };
  for (const l of lines) {
    add(l.taxName1, l.taxRate1, l.taxAmount1);
    add(l.taxName2, l.taxRate2, l.taxAmount2);
  }
  return Array.from(map.values());
}

function taxRowsHtml(
  lines: TaxedLine[],
  currency: string,
  numbers: Record<string, string> = {},
): string {
  return taxGroups(lines, currency, numbers)
    .map(
      (t) => `<tr>
                <td class="label">${esc(t.label)}</td>
                <td class="val">${esc(fmtMoney(t.amount, currency))}</td>
              </tr>`,
    )
    .join("");
}

/**
 * The client's tax ID line ("VAT: GB123456789"): the document's own copy first, then the client's.
 * FreshBooks prints it under the client's address.
 */
function clientTaxIdLine(
  doc: { vatName?: string | null; vatNumber?: string | null },
  client?: { vatName?: string | null; vatNumber?: string | null },
): string {
  const number = doc.vatNumber?.trim() || client?.vatNumber?.trim() || "";
  if (!number) return "";
  const name = (doc.vatNumber?.trim() ? doc.vatName : client?.vatName)?.trim() || "VAT";
  return `${name}: ${number}`;
}

/** Find a document by source id, falling back to its document number. Never returns an unrelated row. */
/** Tax percent of a raw (JSON) line: explicit taxPercentN/taxRateN first, then the FreshBooks taxAmountN percent. */
function rawLineTaxPercent(l: Record<string, unknown>, slot: 1 | 2): number {
  return num(l[`taxPercent${slot}`] ?? l[`taxRate${slot}`] ?? l[`taxAmount${slot}`]);
}

export function findInvoice(db: DatabaseClient, id: string) {
  return (
    db.select().from(invoices).where(eq(invoices.sourceId, id)).get() ??
    db.select().from(invoices).where(eq(invoices.invoiceNumber, id)).get() ??
    null
  );
}

export function findEstimate(db: DatabaseClient, id: string) {
  return (
    db.select().from(estimates).where(eq(estimates.sourceId, id)).get() ??
    db.select().from(estimates).where(eq(estimates.estimateNumber, id)).get() ??
    null
  );
}

function findClient(db: DatabaseClient, id: string) {
  return db.select().from(clients).where(eq(clients.sourceId, id)).get() ?? null;
}

/**
 * The only script allowed in document pages (by hash, via the CSP below). It wires the print button and
 * auto-print, so no inline event handlers are needed and injected markup can't run script.
 */
const DOC_SCRIPT =
  'document.addEventListener("DOMContentLoaded",function(){var b=document.getElementById("print-btn");if(b)b.addEventListener("click",function(){window.print()});if(document.body.getAttribute("data-autoprint")==="1"){setTimeout(function(){window.print()},150)}});';
const DOC_SCRIPT_HASH = "sha256-xoKw2+jNhhye1T8XhxToaGF69Rq6lFUO1Svk8wm9CLc=";
export const DOCUMENT_CSP = `default-src 'none'; img-src 'self' data: https:; style-src 'unsafe-inline'; script-src '${DOC_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;

/** One document's printable parts: what buildPaperDocumentHtml lays out on a sheet. */
export type PaperParts = {
  title: string;
  accentColor: string;
  font?: DocumentFont;
  template?: DocumentTemplate;
  downloadUrl?: string;
  bodyHtml: string;
};
/** Notes and terms side by side under a rule, as on the page. */
function notesAndTermsHtml(notes?: string | null, terms?: string | null): string {
  const sections = [
    notes ? [R.t("notes"), notes] : null,
    terms ? [R.t("terms"), terms] : null,
  ].filter((s) => s !== null);
  if (!sections.length) return "";
  return `<div class="notes-terms">${sections
    .map(
      ([heading, text]) => `<div>
            <div class="footer-heading">${esc(heading)}</div>
            <div class="footer-text">${esc(text)}</div>
          </div>`,
    )
    .join("")}</div>`;
}

function buildPaperDocumentHtml(opts: {
  title: string;
  accentColor: string;
  font?: DocumentFont;
  template?: DocumentTemplate;
  autoPrint?: boolean;
  downloadUrl?: string;
  bodyHtml: string;
  /**
   * Several documents on one printable page (bulk Print), each on its own sheet with its own accent,
   * font and template. `bodyHtml` is then unused, and there's no single PDF to download.
   */
  papers?: PaperParts[];
}): string {
  const { title, accentColor, autoPrint, downloadUrl, bodyHtml, papers } = opts;
  const fontStack = documentFontStack(opts.font);
  const dlHref = downloadUrl || "?download=1";
  return `<!DOCTYPE html>
<html lang="${esc(R.lang)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="${esc(DOCUMENT_CSP)}" />
  <title>${esc(title)}</title>
  <style>
    :root {
      --accent: ${esc(accentColor || "#334155")};
      --ink: #1e293b;
      --muted: #64748b;
      --border: #e2e8f0;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      background: #f1f5f9;
      color: var(--ink);
      font-family: ${fontStack};
      font-size: 13px;
      line-height: 1.5;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .print-toolbar {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      max-width: 820px;
      margin: 0 auto 16px auto;
      display: flex;
      justify-content: space-between;
      align-items: center;
      background: #ffffff;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 16px;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
    }
    .print-toolbar .doc-label {
      font-weight: 700;
      font-size: 14px;
      color: var(--ink);
    }
    .toolbar-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .print-btn {
      background: var(--accent);
      color: #ffffff;
      border: none;
      border-radius: 6px;
      padding: 8px 16px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .print-btn.secondary {
      background: #0f172a;
    }
    .print-btn:hover { opacity: 0.92; }
    .paper {
      max-width: 820px;
      margin: 0 auto;
      background: #ffffff;
      border-radius: 4px;
      box-shadow: 0 4px 20px rgba(15, 23, 42, 0.08);
      --pad-top: 48px;
      --pad-side: 52px;
      padding: var(--pad-top) var(--pad-side);
    }
    .top-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 24px;
      margin-bottom: 36px;
    }
    .logo-wrap {
      font-size: 26px;
      font-weight: 700;
      color: #1f2937;
    }
    .logo-wrap img {
      max-height: 90px;
      max-width: 220px;
      object-fit: contain;
      display: block;
    }
    .sender-info {
      text-align: right;
      color: #111827;
      font-size: 13.5px;
      line-height: 1.45;
    }
    .sender-info .company-name {
      font-weight: 700;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: 1.4fr 1fr 1fr 1.2fr;
      gap: 20px;
      margin-bottom: 28px;
      align-items: start;
    }
    .meta-label {
      color: var(--accent);
      font-size: 12.5px;
      font-weight: 500;
      margin-bottom: 4px;
    }
    .meta-value {
      font-size: 13.5px;
      color: #111827;
      line-height: 1.45;
    }
    .meta-sub {
      margin-top: 18px;
    }
    .amount-due-box {
      text-align: right;
    }
    .amount-due-box .big-amount {
      font-size: 36px;
      font-weight: 500;
      color: #000000;
      letter-spacing: -0.02em;
      line-height: 1.15;
    }
    .accent-rule {
      border: 0;
      border-top: 3px solid var(--accent);
      margin: 8px 0 0 0;
    }
    table.line-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 24px;
    }
    table.line-table thead th {
      color: var(--accent);
      font-size: 12.5px;
      font-weight: 500;
      padding: 12px 8px;
      text-align: left;
    }
    table.line-table thead th.num,
    table.line-table tbody td.num {
      text-align: right;
      white-space: nowrap;
    }
    table.line-table tbody td {
      padding: 13px 8px;
      border-bottom: 1px solid #d8dee6;
      font-size: 13.5px;
      color: #111827;
      vertical-align: top;
    }
    .line-name {
      font-weight: 500;
      color: #111827;
      overflow-wrap: anywhere;
    }
    table.line-table :is(th, td):first-child { padding-left: 0; }
    table.line-table :is(th, td):last-child { padding-right: 0; }
    .line-taxes { color: #64748b; font-size: 11.5px; margin-top: 4px; }
    .line-desc {
      color: #4b5563;
      font-size: 12.5px;
      white-space: pre-wrap;
      margin-top: 2px;
      overflow-wrap: anywhere;
    }
    /* A statement has seven columns: breaking anywhere would split its ordinary words. */
    .statement-table .line-name,
    .statement-table .line-desc {
      overflow-wrap: normal;
    }
    .totals-wrap {
      display: flex;
      justify-content: flex-end;
      margin-top: 12px;
      margin-bottom: 36px;
    }
    .totals-table {
      width: 340px;
      border-collapse: collapse;
    }
    .totals-table td {
      padding: 6px 0;
      font-size: 13.5px;
    }
    .totals-table td.label {
      color: #334155;
    }
    .totals-table td.val {
      text-align: right;
      color: #111827;
      white-space: nowrap;
    }
    .totals-table tr.total-row td {
      border-top: 1px solid #cbd5e1;
      padding-top: 10px;
      font-weight: 600;
    }
    .totals-table tr.amount-due-row td {
      border-top: 3px double #cbd5e1;
      border-bottom: 1px solid #cbd5e1;
      padding: 10px 0;
      font-weight: 600;
    }
    .footer-section {
      margin-top: 28px;
      page-break-inside: avoid;
    }
    .notes-terms {
      display: grid;
      grid-auto-flow: column;
      grid-auto-columns: 1fr;
      gap: 22px;
      margin-top: 32px;
      padding-top: 18px;
      border-top: 1px solid var(--border);
    }
    .proposal-section { border-top: 2px solid var(--accent); padding-top: 14px; margin-bottom: 20px; }
    .proposal-section .proposal-heading { color: var(--accent); font-size: 15px; font-weight: 700; margin-bottom: 8px; }
    .proposal-section .footer-text { color: #334155; font-size: 13.5px; }
    .footer-heading {
      color: var(--accent);
      font-size: 12.5px;
      font-weight: 500;
      margin-bottom: 4px;
    }
    .footer-text {
      color: #1f2937;
      white-space: pre-wrap;
      font-size: 13px;
      line-height: 1.55;
      overflow-wrap: anywhere;
    }
    /* Proposal sections: sanitised rich text (src/shared/rich-text.ts). */
    .rich-text { white-space: normal; line-height: 1.6; }
    .rich-text p, .rich-text ul, .rich-text ol, .rich-text blockquote { margin: 0 0 8px; }
    .rich-text h2, .rich-text h3 { color: var(--ink); margin: 12px 0 6px; font-size: 14px; }
    .rich-text h3 { font-size: 13px; }
    .rich-text blockquote { border-left: 3px solid var(--accent); padding-left: 10px; color: var(--muted); }
    .rich-text img { display: block; max-width: 100%; height: auto; margin: 8px 0; }
    .rich-text a { color: var(--accent); }
    .amount-due-row td.label { color: var(--accent) !important; }
    /* The templates, as documents.css has them. */
    .tpl-classic .paper { display: grid; grid-template-columns: minmax(0, 1fr) 300px; grid-template-rows: auto auto auto 1fr; column-gap: 32px; }
    .tpl-classic .top-row, .tpl-classic .meta-grid { display: contents; }
    .tpl-classic .logo-wrap { grid-area: 1 / 2; justify-self: end; text-align: right; }
    .tpl-classic .sender-info { grid-area: 1 / 1; text-align: left; min-height: 90px; margin-bottom: 48px; }
    .tpl-classic .meta-grid > :nth-child(1) { grid-area: 2 / 1 / span 3; margin-bottom: 28px; }
    .tpl-classic .meta-grid > :nth-child(1) > .meta-label { position: absolute; clip-path: inset(50%); }
    .tpl-classic .meta-grid > :nth-child(3) { grid-area: 2 / 2; }
    .tpl-classic .meta-grid > :nth-child(2) { grid-area: 3 / 2; }
    .tpl-classic .meta-grid > :nth-child(2), .tpl-classic .meta-grid > :nth-child(3), .tpl-classic .amount-due-box { display: grid; grid-template-columns: 1fr auto; gap: 6px 16px; align-items: center; padding: 3px 0; }
    .tpl-classic .meta-sub { display: contents; }
    .tpl-classic .meta-grid > :nth-child(n + 2) .meta-label { margin: 0; }
    .tpl-classic .meta-grid > :nth-child(n + 2) .meta-value { text-align: right; }
    .tpl-classic .amount-due-box { grid-area: 4 / 2; align-self: start; border-top: 2px solid var(--accent); margin-top: 8px; padding-top: 8px; }
    .tpl-classic .amount-due-box .meta-label { text-align: left; }
    .tpl-classic .amount-due-box .big-amount { font-size: 18px; font-weight: 700; letter-spacing: 0; }
    .tpl-classic .paper-body { grid-area: 5 / 1 / auto / span 2; min-width: 0; margin-top: 28px; }
    .tpl-band .top-row { background: var(--accent); margin: calc(-1 * var(--pad-top)) calc(-1 * var(--pad-side)) 34px; padding: 30px var(--pad-side); min-height: 120px; border-radius: 4px 4px 0 0; }
    .tpl-band .top-row .sender-info { color: inherit; }
    .banner { display: block; grid-column: 1 / -1; width: calc(100% + 2 * var(--pad-side)); max-width: none; aspect-ratio: 816 / 190; object-fit: cover; margin: -34px calc(-1 * var(--pad-side)) 34px; }
    .band-name { font-size: 13.5px; line-height: 1.45; min-width: 0; overflow-wrap: anywhere; }
    .band-name strong { display: block; font-size: 26px; font-weight: 500; line-height: 1.25; }
    .tpl-band .meta-label, .tpl-band table.line-table:not(.schedule) thead th, .tpl-band .footer-heading { font-weight: 700; }
    .tpl-band .paper:not(:has(.statement-table)) { display: grid; grid-template-columns: minmax(0, 1fr) 190px; }
    .tpl-band .paper:not(:has(.statement-table)) > .top-row { grid-column: 1 / -1; }
    .tpl-band .paper:not(:has(.statement-table)) > .paper-body { grid-area: 3 / 1; min-width: 0; padding-right: 28px; }
    .tpl-band .paper:not(:has(.statement-table)) > .meta-grid { grid-area: 3 / 2; display: flex; flex-direction: column; align-items: stretch; gap: 22px; margin: 0; padding-left: 24px; border-left: 1px dotted #94a3b8; text-align: right; }
    .tpl-band .paper:not(:has(.statement-table)) .amount-due-box { order: -1; }
    .tpl-band .paper:not(:has(.statement-table)) .amount-due-box .big-amount { font-size: 28px; overflow-wrap: anywhere; }
    .tpl-band .paper:not(:has(.statement-table)) .meta-grid > :nth-child(2) { order: 1; }
    .tpl-band .paper:not(:has(.statement-table)) .accent-rule { display: none; }
    .sheet + .sheet { margin-top: 24px; }
    @media print {
      body {
        background: #ffffff;
        padding: 0;
      }
      .sheet + .sheet { margin-top: 0; break-before: page; page-break-before: always; }
      .no-print {
        display: none !important;
      }
      .paper {
        box-shadow: none;
        --pad-top: 20px;
        --pad-side: 20px;
        max-width: 100%;
      }
    }
  </style>
</head>
<body class="${papers ? "multi" : `tpl-${esc(opts.template ?? "simple")}`}" data-autoprint="${autoPrint ? "1" : "0"}">
  <div class="print-toolbar no-print">
    <span class="doc-label">${esc(title)}</span>
    <div class="toolbar-actions">
      ${papers ? "" : `<a class="print-btn secondary" href="${esc(dlHref)}" download>⬇ ${esc(R.t("downloadPdf"))}</a>`}
      <button class="print-btn" id="print-btn" type="button">🖨 ${esc(R.t("print"))}</button>
    </div>
  </div>
  ${
    papers
      ? papers
          .map(
            (p) => `<div class="sheet tpl-${esc(p.template ?? "simple")}">
    <div class="paper" style="--accent: ${esc(p.accentColor || "#334155")}; font-family: ${esc(documentFontStack(p.font))}">
      ${p.bodyHtml}
    </div>
  </div>`,
          )
          .join("\n  ")
      : `<div class="paper">
    ${bodyHtml}
  </div>`
  }
  <script>${DOC_SCRIPT}</script>
</body>
</html>`;
}

export function renderInvoicePdfHtml(
  db: DatabaseClient,
  sourceId: string,
  opts?: { print?: boolean },
): string | null {
  R = freshRenderState();
  const parts = invoicePaperParts(db, sourceId);
  return parts ? buildPaperDocumentHtml({ ...parts, autoPrint: opts?.print }) : null;
}

/**
 * Several invoices on one printable page, each on its own sheet (Invoices → Bulk Actions → Print).
 * Invoices that don't exist are left out; null when none do.
 */
export function renderInvoicesPrintHtml(
  db: DatabaseClient,
  sourceIds: string[],
  opts?: { print?: boolean },
): string | null {
  R = freshRenderState();
  const papers = sourceIds
    .map((id) => invoicePaperParts(db, id))
    .filter((p): p is PaperParts => p !== null);
  if (papers.length === 0) return null;
  return buildPaperDocumentHtml({
    ...papers[0],
    title: papers.length === 1 ? papers[0].title : `${papers.length} invoices`,
    papers,
    autoPrint: opts?.print,
  });
}

function invoicePaperParts(db: DatabaseClient, sourceId: string): PaperParts | null {
  const inv = findInvoice(db, sourceId);
  if (!inv) return null;

  const effectiveSourceId = inv.sourceId;
  const sender = withDocumentAccent(getSenderInfo(db), inv.rawJson);
  const client = inv.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, inv.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, effectiveSourceId))
    .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
    .all();

  const rawObj = (typeof inv.rawJson === "object" && inv.rawJson ? inv.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = inv.currencyCode || sender.currency;
  const subtotal = sumMoneyRows(
    lines.map((l) => l.amount),
    currency,
  );
  const discountTotal = Math.abs(num(inv.discountTotal));
  const taxTotal = sumMoneyRows(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const totalAmount = num(inv.amount ?? subtotal - discountTotal + taxTotal);
  const paidAmount = num(inv.paidAmount ?? totalAmount - num(inv.outstanding));
  const paidSplit = splitInvoicePayments(paidAmount, totalAmount, currency);
  const outstandingAmount = num(inv.outstanding ?? Math.max(0, totalAmount - paidAmount));

  const clientOrg = inv.organization || client?.organization || "";
  const clientPerson = [inv.firstName || client?.firstName, inv.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const billedToLines = addressLines(documentAddress(inv, client), R.locale);
  const clientTaxId = clientTaxIdLine(inv, client);

  const invPayments = db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.invoiceSourceId, effectiveSourceId),
        sql`${payments.visibilityState} IS NOT 1`,
      ),
    )
    .all();

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(R.t("billedTo"))}</div>
        <div class="meta-value">
          ${clientOrg ? `<div><strong>${esc(clientOrg)}</strong></div>` : ""}
          ${clientPerson ? `<div>${esc(clientPerson)}</div>` : ""}
          ${addressLinesHtml(billedToLines)}
          ${clientTaxId ? `<div>${esc(clientTaxId)}</div>` : ""}
          ${client?.phone ? `<div>${esc(client.phone)}</div>` : ""}
          ${client?.email ? `<div class="line-desc">${esc(client.email)}</div>` : ""}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(R.t("dateOfIssue"))}</div>
        <div class="meta-value">${esc(fmtDate(inv.createDate))}</div>
        <div class="meta-sub">
          <div class="meta-label">${esc(R.t("dueDate"))}</div>
          <div class="meta-value">${esc(fmtDate(inv.dueDate || inv.createDate))}</div>
        </div>
        ${
          paymentTermsText(inv)
            ? `<div class="meta-sub">
          <div class="meta-label">${esc(R.t("paymentTermsLabel"))}</div>
          <div class="meta-value">${esc(paymentTermsText(inv)!)}</div>
        </div>`
            : ""
        }
      </div>
      <div>
        <div class="meta-label">${esc(R.t("invoiceNumber"))}</div>
        <div class="meta-value">${esc(inv.invoiceNumber || inv.sourceId)}</div>
        ${
          inv.poNumber
            ? `<div class="meta-sub"><div class="meta-label">${esc(R.t("poNumber"))}</div><div class="meta-value">${esc(inv.poNumber)}</div></div>`
            : ""
        }
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(R.t("amountDue"))} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(outstandingAmount, currency))}</div>
      </div>
    </div>

    <div class="paper-body">
    <hr class="accent-rule" />
    <table class="line-table">
      <thead>
        <tr>
          <th style="width: 52%;">${esc(R.t("description"))}</th>
          <th class="num" style="width: 16%;">${esc(R.t("rate"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("qty"))}</th>
          <th class="num" style="width: 20%;">${esc(R.t("lineTotal"))}</th>
        </tr>
      </thead>
      <tbody>
        ${lines
          .map(
            (l) => `
          <tr>
            <td>
              ${l.name ? `<div class="line-name">${esc(l.name)}</div>` : ""}
              ${l.description ? `<div class="line-desc">${esc(l.description)}</div>` : ""}
              ${lineTaxText(l) ? `<div class="line-taxes">${esc(lineTaxText(l))}</div>` : ""}
            </td>
            <td class="num">${esc(fmtRate(l.unitCost, currency))}</td>
            <td class="num">${esc(shownQty(l.qty))}</td>
            <td class="num">${esc(fmtMoney(l.amount, currency))}</td>
          </tr>`,
          )
          .join("")}
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        <tr>
          <td class="label">${esc(R.t("subtotal"))}</td>
          <td class="val">${esc(fmtMoney(subtotal, currency))}</td>
        </tr>
        ${
          discountTotal > 0
            ? `<tr>
                <td class="label">${esc(discountLabel(R.t, inv.discountValue))}</td>
                <td class="val" style="color: #dc2626">-${esc(fmtMoney(discountTotal, currency))}</td>
              </tr>`
            : ""
        }
        ${taxTotal > 0 ? taxRowsHtml(lines, currency, sender.taxNumbers) : ""}
        <tr class="total-row">
          <td class="label">${esc(R.t("total"))}</td>
          <td class="val">${esc(fmtMoney(totalAmount, currency))}</td>
        </tr>
        <tr>
          <td class="label">${esc(R.t("amountPaid"))}</td>
          <td class="val">${esc(fmtMoney(paidSplit.applied, currency))}</td>
        </tr>
        ${
          paidSplit.overpaid > 0
            ? `<tr>
                <td class="label">${esc(R.t("overpaid"))}</td>
                <td class="val" style="color: #b45309">${esc(fmtMoney(paidSplit.overpaid, currency))}</td>
              </tr>`
            : ""
        }
        <tr class="amount-due-row">
          <td class="label">${esc(R.t("amountDue"))} (${esc(currency)})</td>
          <td class="val">${esc(fmtMoney(outstandingAmount, currency))}</td>
        </tr>
        ${(() => {
          const d = depositOf(
            rawObj,
            totalAmount,
            currency,
            invoiceLateFeeMinor(db, effectiveSourceId),
          );
          return d
            ? `<tr>
                <td class="label">${esc(depositLabel(d, paidAmount, currency))}</td>
                <td class="val" style="font-weight: 600">${esc(fmtMoney(d.amount, currency))}</td>
              </tr>`
            : "";
        })()}
      </table>
    </div>

    ${(() => {
      const rows = scheduleTextRows(db, inv, currency);
      return rows.length
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("paymentSchedule"))}</div>
            <table class="line-table schedule">
              <thead><tr>${scheduleHeaders()
                .map((text) => `<th>${esc(text)}</th>`)
                .join("")}</tr></thead>
              <tbody>${rows.map((cells) => `<tr>${cells.map((text) => `<td>${esc(text)}</td>`).join("")}</tr>`).join("")}</tbody>
            </table>
          </div>`
        : "";
    })()}

    ${
      invPayments.length > 0
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("paymentsRecorded"))}</div>
            <div class="footer-text">${invPayments
              .map(
                (p) =>
                  `${esc(fmtDate(p.date))} — ${esc(p.type || R.t("payment"))}: ${esc(fmtMoney(p.amount, p.currencyCode || currency))}${p.note ? ` (${esc(p.note)})` : ""}`,
              )
              .join("\n")}</div>
          </div>`
        : ""
    }

    ${notesAndTermsHtml(inv.notes, inv.terms)}
    </div>
  `;

  return {
    title: `${R.t("invoiceNo", { number: inv.invoiceNumber || inv.sourceId })}${sender.companyName ? ` — ${sender.companyName}` : ""}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    downloadUrl: `/api/invoices/${encodeURIComponent(effectiveSourceId)}/pdf?download=1`,
    bodyHtml,
  };
}

export function renderEstimatePdfHtml(
  db: DatabaseClient,
  sourceId: string,
  opts?: { print?: boolean },
): string | null {
  R = freshRenderState();
  const est = findEstimate(db, sourceId);
  if (!est) return null;

  const effectiveSourceId = est.sourceId;
  const sender = withDocumentAccent(getSenderInfo(db), est.rawJson);
  const client = est.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, est.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(estimateLines)
    .where(eq(estimateLines.estimateSourceId, effectiveSourceId))
    .orderBy(asc(estimateLines.position), asc(estimateLines.id))
    .all();

  const rawObj = (typeof est.rawJson === "object" && est.rawJson ? est.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = est.currencyCode || sender.currency;
  const subtotal = sumMoneyRows(
    lines.map((l) => l.amount),
    currency,
  );
  const discountTotal = Math.abs(num(est.discountTotal));
  const taxTotal = sumMoneyRows(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const totalAmount = num(est.amount ?? subtotal - discountTotal + taxTotal);

  const clientOrg = est.organization || client?.organization || "";
  const clientPerson = [est.firstName || client?.firstName, est.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const billedToLines = addressLines(documentAddress(est, client), R.locale);
  const clientTaxId = clientTaxIdLine(est, client);
  const isProposal = isProposalRaw(rawObj);
  const docNo = R.t(isProposal ? "proposalNo" : "estimateNo", {
    number: est.estimateNumber || est.sourceId,
  });
  const numberLabel = R.t(isProposal ? "proposalNumber" : "estimateNumber");
  const totalLabel = R.t(isProposal ? "proposalTotal" : "estimateTotal");
  const validUntil = estimateValidUntil(rawObj);
  const sectionsHtml = proposalSectionsOf(rawObj)
    .map(
      (sec) => `<div class="proposal-section">
            <div class="proposal-heading">${esc(proposalSectionTitle(sec, R.t))}</div>
            <div class="footer-text rich-text">${sanitizeRichText(sec.content, { imageSrc: (id) => `/api/files/${encodeURIComponent(id)}/content` })}</div>
          </div>`,
    )
    .join("");
  const estDeposit = depositOf(rawObj, totalAmount, currency);

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(R.t("preparedFor"))}</div>
        <div class="meta-value">
          ${clientOrg ? `<div><strong>${esc(clientOrg)}</strong></div>` : ""}
          ${clientPerson ? `<div>${esc(clientPerson)}</div>` : ""}
          ${addressLinesHtml(billedToLines)}
          ${clientTaxId ? `<div>${esc(clientTaxId)}</div>` : ""}
          ${client?.phone ? `<div>${esc(client.phone)}</div>` : ""}
          ${client?.email ? `<div class="line-desc">${esc(client.email)}</div>` : ""}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(R.t("dateOfIssue"))}</div>
        <div class="meta-value">${esc(fmtDate(est.createDate))}</div>
        ${
          validUntil
            ? `<div class="meta-sub"><div class="meta-label">${esc(R.t("validUntil"))}</div><div class="meta-value">${esc(fmtDate(validUntil))}</div></div>`
            : ""
        }
      </div>
      <div>
        <div class="meta-label">${esc(numberLabel)}</div>
        <div class="meta-value">${esc(est.estimateNumber || est.sourceId)}</div>
        ${
          est.poNumber
            ? `<div class="meta-sub"><div class="meta-label">${esc(R.t("poNumber"))}</div><div class="meta-value">${esc(est.poNumber)}</div></div>`
            : ""
        }
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(totalLabel)} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(totalAmount, currency))}</div>
      </div>
    </div>

    <div class="paper-body">
    ${sectionsHtml}
    <hr class="accent-rule" />
    <table class="line-table">
      <thead>
        <tr>
          <th style="width: 52%;">${esc(R.t("description"))}</th>
          <th class="num" style="width: 16%;">${esc(R.t("rate"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("qty"))}</th>
          <th class="num" style="width: 20%;">${esc(R.t("lineTotal"))}</th>
        </tr>
      </thead>
      <tbody>
        ${lines
          .map(
            (l) => `
          <tr>
            <td>
              ${l.name ? `<div class="line-name">${esc(l.name)}</div>` : ""}
              ${l.description ? `<div class="line-desc">${esc(l.description)}</div>` : ""}
              ${lineTaxText(l) ? `<div class="line-taxes">${esc(lineTaxText(l))}</div>` : ""}
            </td>
            <td class="num">${esc(fmtRate(l.unitCost, currency))}</td>
            <td class="num">${esc(shownQty(l.qty))}</td>
            <td class="num">${esc(fmtMoney(l.amount, currency))}</td>
          </tr>`,
          )
          .join("")}
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        <tr>
          <td class="label">${esc(R.t("subtotal"))}</td>
          <td class="val">${esc(fmtMoney(subtotal, currency))}</td>
        </tr>
        ${
          discountTotal > 0
            ? `<tr>
                <td class="label">${esc(discountLabel(R.t, est.discountValue))}</td>
                <td class="val" style="color: #dc2626">-${esc(fmtMoney(discountTotal, currency))}</td>
              </tr>`
            : ""
        }
        ${taxTotal > 0 ? taxRowsHtml(lines, currency, sender.taxNumbers) : ""}
        <tr class="total-row">
          <td class="label">${esc(R.t("total"))}</td>
          <td class="val">${esc(fmtMoney(totalAmount, currency))}</td>
        </tr>
        <tr class="amount-due-row">
          <td class="label">${esc(totalLabel)} (${esc(currency)})</td>
          <td class="val">${esc(fmtMoney(totalAmount, currency))}</td>
        </tr>
        ${
          estDeposit
            ? `<tr>
                <td class="label">${esc(depositLabel(estDeposit))}</td>
                <td class="val" style="font-weight: 600">${esc(fmtMoney(estDeposit.amount, currency))}</td>
              </tr>`
            : ""
        }
      </table>
    </div>

    ${notesAndTermsHtml(est.notes, est.terms)}
    </div>
  `;

  return buildPaperDocumentHtml({
    title: `${docNo}${sender.companyName ? ` — ${sender.companyName}` : ""}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    autoPrint: opts?.print,
    downloadUrl: `/api/estimates/${encodeURIComponent(effectiveSourceId)}/pdf?download=1`,
    bodyHtml,
  });
}

/** The client's statement for the period: invoices, payments and credits in the client's currency. */
export function loadClientStatement(
  db: DatabaseClient,
  clientSourceId: string,
  currency: string,
  opts?: StatementOptions,
): ClientStatement {
  return loadClientStatements(db, clientSourceId, currency, opts)[0];
}

/**
 * The client's statements for the period, one per currency: the client's own currency first, then
 * each other currency they were invoiced, paid or credited in.
 */
export function loadClientStatements(
  db: DatabaseClient,
  clientSourceId: string,
  currency: string,
  opts?: StatementOptions,
): ClientStatement[] {
  const input = clientStatementInput(db, clientSourceId, currency, opts);
  // The Currency filter (#968): that one currency's statement, in place of all of them.
  const only = opts?.currency?.trim().toUpperCase();
  if (only)
    return [computeClientStatement({ ...input, currency: only, defaultCurrency: currency })];
  return computeClientStatements(input);
}

/** A statement's period, and optionally the one currency to show (#968). */
export type StatementOptions = {
  start?: string | null;
  end?: string | null;
  currency?: string | null;
};

function clientStatementInput(
  db: DatabaseClient,
  clientSourceId: string,
  currency: string,
  opts?: StatementOptions,
) {
  const rows = <T extends { clientSourceId: unknown; visibilityState: unknown }>(table: any) =>
    db
      .select()
      .from(table)
      .where(and(eq(table.clientSourceId, clientSourceId), sql`${table.visibilityState} IS NOT 1`))
      .all() as T[];
  const refunds = loadReportRefunds(db);
  return {
    currency,
    start: opts?.start,
    end: opts?.end,
    invoices: rows<typeof invoices.$inferSelect>(invoices),
    payments: rows<typeof payments.$inferSelect>(payments).map((p) => {
      const received = refunds.received.get(`payments:${p.sourceId}`);
      if (received === undefined) return p;
      const own = refunds.lines.filter((l) => l.table === "payments" && l.sourceId === p.sourceId);
      return { ...p, received, refunds: own };
    }),
    // Removed ones too: the client had an overpayment credit until a refund used it up.
    credits: db
      .select()
      .from(creditNotes)
      .where(eq(creditNotes.clientSourceId, clientSourceId))
      .all(),
  };
}

/**
 * Why a statement can't be shown in `currency` (the Currency filter, #968), or null when it can:
 * it must be one of the currencies the client has records in (or their own). Blank means all.
 */
export function statementCurrencyProblem(
  db: DatabaseClient,
  client: { sourceId: string; currencyCode: string | null } | undefined,
  currency: string | null | undefined,
): string | null {
  const wanted = (currency ?? "").trim().toUpperCase();
  if (!wanted || !client) return null;
  if (!/^[A-Z]{3}$/.test(wanted)) return "currency must be a three-letter currency code";
  const own = (client.currencyCode || getBusinessProfile(db).currency || "USD").toUpperCase();
  if (!loadStatementCurrencies(db, client.sourceId, own).includes(wanted))
    return `This client has no invoices, payments or credits in ${wanted}`;
  return null;
}

/** The currencies a client's statement can be shown in: their own first (#968). */
export function loadStatementCurrencies(
  db: DatabaseClient,
  clientSourceId: string,
  currency: string,
): string[] {
  return statementCurrencies(clientStatementInput(db, clientSourceId, currency));
}

/** "Jan 1, 2026 – Dec 31, 2026"; open ends show as "…". */
function statementPeriodText(st: ClientStatement): string | null {
  if (!st.start && !st.end) return null;
  return `${st.start ? fmtDate(st.start) : "…"} – ${st.end ? fmtDate(st.end) : "…"}`;
}

export function renderClientStatementHtml(
  db: DatabaseClient,
  clientSourceId: string,
  opts?: StatementOptions & { print?: boolean },
): string | null {
  R = freshRenderState();
  const client = findClient(db, clientSourceId);
  if (!client) return null;

  const effectiveClientId = client.sourceId;
  const sender = getSenderInfo(db);
  applyClientLanguage(sender, client);
  const [st, ...others] = loadClientStatements(
    db,
    effectiveClientId,
    client.currencyCode || sender.currency,
    opts,
  );
  // The statement's currency: the client's, or the one the Currency filter chose (#968).
  const currency = st.currency;
  const L = statementLabelsFor(R.t);
  // Minor units of the statement's currency: cents, or fils for KWD (#481).
  const fromMinorNum = (m: number, cur: string) => Number(formatCurrencyMinor(m, cur));
  const totalInvoiced = fromMinorNum(st.invoicedMinor, st.currency);
  const totalPaid = fromMinorNum(st.paidMinor, st.currency);
  const balanceDue = fromMinorNum(st.closingMinor, st.currency);
  const periodText = statementPeriodText(st);

  const clientName =
    client.organization ||
    [client.firstName, client.lastName].filter(Boolean).join(" ") ||
    client.sourceId;
  const statementAddress = addressLines(clientAddress(client), R.locale);

  // One currency's rows and totals: the client's own currency, then each other one.
  const sectionHtml = (x: ClientStatement) => `
    <table class="line-table statement-table">
      <thead>
        <tr>
          <th style="width: 12%;">${esc(R.t("date"))}</th>
          <th style="width: 20%;">${esc(R.t("document"))}</th>
          <th style="width: 12%;">${esc(R.t("invoiceDue"))}</th>
          <th style="width: 20%;">${esc(R.t("description"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("amount"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("paymentCredit"))}</th>
          <th class="num" style="width: 12%;">${esc(R.t("balance"))}</th>
        </tr>
      </thead>
      <tbody>
        ${
          x.start
            ? `<tr>
            <td>${esc(fmtDate(x.start))}</td>
            <td colspan="5"><div class="line-name">${esc(R.t("openingBalance"))}</div></td>
            <td class="num">${esc(fmtMoney(fromMinorNum(x.openingMinor, x.currency), x.currency))}</td>
          </tr>`
            : ""
        }
        ${
          x.rows.length > 0
            ? x.rows
                .map(
                  (r) => `
          <tr>
            <td>${esc(fmtDate(r.date))}</td>
            <td><div class="line-name">${esc(statementRowLabel(r, L))}</div></td>
            <td>${r.dueDate ? esc(fmtDate(r.dueDate)) : ""}</td>
            <td><div class="line-desc">${esc(statementRowDescription(r, L))}</div></td>
            <td class="num">${r.chargeMinor > 0 ? esc(fmtMoney(fromMinorNum(r.chargeMinor, x.currency), x.currency)) : "—"}</td>
            <td class="num">${r.creditMinor > 0 ? esc(fmtMoney(fromMinorNum(r.creditMinor, x.currency), x.currency)) : r.infoMinor > 0 ? `(${esc(fmtMoney(fromMinorNum(r.infoMinor, x.currency), x.currency))})` : "—"}</td>
            <td class="num">${esc(fmtMoney(fromMinorNum(r.balanceMinor, x.currency), x.currency))}</td>
          </tr>`,
                )
                .join("")
            : `<tr><td colspan="7" style="text-align:center;color:#64748b;padding:24px;">${esc(R.t("noActivity"))}</td></tr>`
        }
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        ${
          x.start
            ? `<tr>
          <td class="label">${esc(R.t("openingBalance"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.openingMinor, x.currency), x.currency))}</td>
        </tr>`
            : ""
        }
        <tr>
          <td class="label">${esc(R.t("totalInvoiced"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.invoicedMinor, x.currency), x.currency))}</td>
        </tr>
        <tr>
          <td class="label">${esc(R.t("totalPaymentsReceived"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.paidMinor, x.currency), x.currency))}</td>
        </tr>
        ${
          x.refundedMinor !== 0
            ? `<tr>
          <td class="label">${esc(R.t("totalRefunds"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.refundedMinor, x.currency), x.currency))}</td>
        </tr>`
            : ""
        }
        ${
          x.creditedMinor !== 0
            ? `<tr>
          <td class="label">${esc(R.t("creditsIssued"))}</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.creditedMinor, x.currency), x.currency))}</td>
        </tr>`
            : ""
        }
        <tr class="amount-due-row">
          <td class="label">${esc(R.t("balanceDue"))} (${esc(x.currency)})</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.closingMinor, x.currency), x.currency))}</td>
        </tr>
        ${
          x.creditBalanceMinor !== 0
            ? `<tr>
          <td class="label">${esc(R.t("creditBalance"))} (${esc(x.currency)})</td>
          <td class="val">${esc(fmtMoney(fromMinorNum(x.creditBalanceMinor, x.currency), x.currency))}</td>
        </tr>`
            : ""
        }
      </table>
    </div>
  `;

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(R.t("statementFor"))}</div>
        <div class="meta-value">
          <div><strong>${esc(clientName)}</strong></div>
          ${addressLinesHtml(statementAddress)}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(R.t("statementDate"))}</div>
        <div class="meta-value">${esc(fmtDate(todayISO(sender.timezone)))}</div>
        ${
          periodText
            ? `<div class="meta-sub">
          <div class="meta-label">${esc(R.t("period"))}</div>
          <div class="meta-value">${esc(periodText)}</div>
        </div>`
            : ""
        }
      </div>
      <div>
        <div class="meta-label">${esc(R.t("totalInvoiced"))}</div>
        <div class="meta-value">${esc(fmtMoney(totalInvoiced, currency))}</div>
        <div class="meta-sub">
          <div class="meta-label">${esc(R.t("totalPaid"))}</div>
          <div class="meta-value">${esc(fmtMoney(totalPaid, currency))}</div>
        </div>
        ${
          st.refundedMinor !== 0
            ? `<div class="meta-sub">
          <div class="meta-label">${esc(R.t("totalRefunds"))}</div>
          <div class="meta-value">${esc(fmtMoney(fromMinorNum(st.refundedMinor, currency), currency))}</div>
        </div>`
            : ""
        }
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(R.t("balanceDue"))} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(balanceDue, currency))}</div>
      </div>
    </div>

    <div class="paper-body">
    <hr class="accent-rule" />
    ${sectionHtml(st)}
    ${others
      .map(
        (o) => `
    <h2 class="statement-currency" style="margin:28px 0 6px;font-size:15px;">${esc(R.t("statementOfAccount"))} (${esc(o.currency)}): ${esc(R.t("balanceDue"))} ${esc(fmtMoney(fromMinorNum(o.closingMinor, o.currency), o.currency))}</h2>
    ${sectionHtml(o)}`,
      )
      .join("")}

    ${
      sender.taxNumber
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(R.t("taxRegistration"))}</div>
            <div class="footer-text">${esc(`${sender.taxName || R.t("tax")} # ${sender.taxNumber}`)}</div>
          </div>`
        : ""
    }
    </div>
  `;

  return buildPaperDocumentHtml({
    title: `${R.t("statementOfAccount")} — ${clientName}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    autoPrint: opts?.print,
    downloadUrl: `/api/clients/${encodeURIComponent(effectiveClientId)}/statement?${new URLSearchParams({ download: "1", ...(st.start ? { start: st.start } : {}), ...(st.end ? { end: st.end } : {}) })}`,
    bodyHtml,
  });
}

// ============================================================================
// REAL BINARY %PDF-1.7 GENERATOR ENGINE (tagged, #413)
// ============================================================================

/** Windows-1252 code points for the characters outside Latin-1 that WinAnsiEncoding supports. */
const WIN_ANSI_EXTRA: Record<string, number> = {
  "€": 0x80,
  "‚": 0x82,
  ƒ: 0x83,
  "„": 0x84,
  "…": 0x85,
  "†": 0x86,
  "‡": 0x87,
  ˆ: 0x88,
  "‰": 0x89,
  Š: 0x8a,
  "‹": 0x8b,
  Œ: 0x8c,
  Ž: 0x8e,
  "‘": 0x91,
  "’": 0x92,
  "“": 0x93,
  "”": 0x94,
  "•": 0x95,
  "–": 0x96,
  "—": 0x97,
  "˜": 0x98,
  "™": 0x99,
  š: 0x9a,
  "›": 0x9b,
  œ: 0x9c,
  ž: 0x9e,
  Ÿ: 0x9f,
};

/** True when every character can be drawn with the WinAnsi-encoded standard fonts. */
function isWinAnsiEncodable(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x202f || code === 0x2009) continue; // narrow/thin spaces are mapped to a space
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || ch in WIN_ANSI_EXTRA)
      continue;
    return false;
  }
  return true;
}

/**
 * Which fonts the PDF being rendered uses. Documents are first laid out with the WinAnsi fonts (the
 * metrics of Helvetica, Times or Courier, smallest file). When that run meets text they can't draw but
 * the embedded Noto Sans can (Greek, Cyrillic, "ő", "ș", "₽", …), the document is rendered again
 * with Noto Sans.
 */

/** True when the current PDF's fonts can draw every character of `text`. */
function canDraw(text: string): boolean {
  return R.unicode ? embeddedFontCanDraw(text) : isWinAnsiEncodable(text);
}

/** True for a line that is shaped and put in order (pdf-shaper.ts), not drawn a character at a time. */
function isShapedLine(text: string): boolean {
  return R.unicode && shapedFonts().size > 0 && needsLayout(text);
}

/**
 * The fallback fonts pdfWithFonts loaded for the render it is about to run: set and cleared
 * synchronously around that one render, never across an await.
 */
let NEXT_CJK_FONTS: TrueTypeFont[] = [];

/** Notes text the standard fonts can't draw but the embedded font can (see R.unicode). */
function noteUnicode(text: string): void {
  if (isWinAnsiEncodable(text)) return;
  for (const ch of text) if (isCjkChar(ch) && !embeddedFontCanDraw(ch)) R.cjkWanted.add(ch);
  if (hasShapedText(text))
    for (const ch of text)
      if (hasShapedText(ch) && !embeddedFontCanDraw(ch)) R.shapedWanted.add(ch);
  for (const [base] of text.matchAll(EMOJI_SEQUENCE_RE)) {
    const ch = String.fromCodePoint(base.codePointAt(0) ?? 0);
    if (!embeddedFontCanDraw(ch)) R.emojiWanted.add(ch);
  }
  if (R.unicode || R.needsUnicode) return;
  for (const ch of withoutEmoji(text.normalize("NFC"), embeddedFontCanDraw)) {
    if (!isWinAnsiEncodable(ch) && !(ch in PUNCTUATION_FALLBACK) && embeddedFontCanDraw(ch)) {
      R.needsUnicode = true;
      return;
    }
  }
}

/**
 * Renders a PDF with the standard fonts, or again with the embedded font when the document has text
 * the standard fonts can't draw.
 */
function withPdfFonts<A extends unknown[]>(
  render: (...args: A) => Buffer | null,
): (...args: A) => Buffer | null {
  return (...args) => {
    R = freshRenderState();
    setDocumentCjkFonts(NEXT_CJK_FONTS);
    try {
      const standard = render(...args);
      if (!standard || !R.needsUnicode) return standard;
      R.unicode = true;
      R.placeholders.clear();
      return render(...args);
    } finally {
      R.unicode = false;
      R.needsUnicode = false;
      setDocumentCjkFonts([]);
    }
  };
}

/**
 * Runs a PDF render (generateInvoicePdfBuffer and the others) and, when the document has Japanese,
 * Chinese, Korean, Arabic, Hebrew, Devanagari or Thai text or emoji, loads the fallback fonts for it
 * (static assets, see pdf-font.ts) and renders it again with them. Without those fonts (not deployed,
 * or unreachable) that text prints as "?" and emoji are left out, and a warning is logged.
 */
export async function pdfWithFonts<T>(render: () => T): Promise<T> {
  NEXT_CJK_FONTS = [];
  const first = render();
  // Read before the first await: another document may be rendered while the fonts load.
  const { cjkWanted, emojiWanted, shapedWanted, placeholders } = R;
  if (!first) return first;
  const fonts = cjkWanted.size ? await loadCjkFonts(cjkWanted) : [];
  if (shapedWanted.size) fonts.push(...(await loadShapedFonts(shapedWanted)));
  const emoji = await loadEmojiFont(emojiWanted);
  if (emoji) fonts.push(emoji);
  if (fonts.length === 0) {
    warnPlaceholders(placeholders);
    return first;
  }
  NEXT_CJK_FONTS = fonts;
  try {
    const second = render();
    warnPlaceholders(R.placeholders);
    return second;
  } finally {
    NEXT_CJK_FONTS = [];
  }
}

/** One warning for a document that has "?" in place of characters no font has. */
function warnPlaceholders(chars: ReadonlySet<string>): void {
  if (chars.size === 0) return;
  // By code point, not in the order of the text, which may be somebody's name.
  const codes = Array.from(chars, (ch) => ch.codePointAt(0)!)
    .sort((a, b) => a - b)
    .map((cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
  const more = codes.length > 10 ? ` and ${codes.length - 10} more` : "";
  console.warn(
    `[BosBooks] The PDF fonts can't draw ${codes.slice(0, 10).join(", ")}${more}: printed as "?"`,
  );
}

// A joiner after an Arabic or Devanagari letter or mark picks that letter's form: it isn't an emoji's.
const EMOJI_RE =
  /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}]|(?<![\p{Script=Arabic}\u0600-\u06FF\p{Script=Devanagari}])\u{200D}|\u{FE0E}|\u{FE0F}|\u{20E3}/gu;
const PUNCTUATION_FALLBACK: Record<string, string> = {
  "\u2010": "-",
  "\u2011": "-",
  "\u2012": "-",
  "\u2212": "-",
  "\u2032": "'",
  "\u2033": '"',
  "\u2044": "/",
  "\u2190": "<-",
  "\u2192": "->",
  "\u2264": "<=",
  "\u2265": ">=",
  "\u2260": "!=",
  "\u2713": "",
  "\u2714": "",
};

/**
 * An emoji with its variation selector, skin tone and keycap marks, and the emoji joined to it (a
 * ZWJ sequence such as 👩‍💻). The PDF draws single code points only, so a sequence prints as its
 * first (base) emoji.
 */
const EMOJI_MARK = String.raw`(?:\u{FE0E}|\u{FE0F}|\u{20E3}|[\u{1F3FB}-\u{1F3FF}])`;
const EMOJI_SEQUENCE_RE = new RegExp(
  String.raw`\p{Extended_Pictographic}${EMOJI_MARK}*(?:\u{200D}\p{Extended_Pictographic}${EMOJI_MARK}*)*`,
  "gu",
);

/**
 * `text` without the emoji the fonts can't draw, and without joiners, variation selectors, skin
 * tones and flag letters. An emoji the fonts draw (the emoji fallback font, or ©, ® and ™ as text)
 * is kept; of a sequence only its base emoji is kept.
 */
function withoutEmoji(text: string, draw: (text: string) => boolean = canDraw): string {
  return text
    .replaceAll(EMOJI_SEQUENCE_RE, (m) => {
      const base = String.fromCodePoint(m.codePointAt(0) ?? 0);
      return draw(base) ? base : "";
    })
    .replaceAll(EMOJI_RE, (m) => (/^\p{Extended_Pictographic}$/u.test(m) && draw(m) ? m : ""));
}

/** `ch` without its accents, or `ch` itself when nothing is left. */
function withoutAccents(ch: string): string {
  return ch.normalize("NFD").replaceAll(/\p{M}+/gu, "") || ch;
}

/** True for a character the PDF prints as "?": no font has it, nor a stand-in, and it isn't invisible. */
function printsAsPlaceholder(ch: string): boolean {
  if (canDraw(ch)) return false;
  if (isCjkChar(ch)) return true;
  if (ch in PUNCTUATION_FALLBACK || withoutEmoji(ch) === "") return false;
  if (/[\p{M}\p{Z}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(ch)) return false;
  const base = withoutAccents(ch);
  return base === ch || !canDraw(base);
}

/**
 * The text the PDF's fonts can draw (the standard fonts, or Noto Sans when the document embeds it).
 * Emoji print with the emoji fallback font when pdfWithFonts loaded it (a sequence as its base
 * emoji) and are otherwise left out, accented letters the fonts lack lose their accent ("ő" → "o"
 * in the standard fonts), and a few symbols get an ASCII stand-in, so without the emoji font
 * "Maple 🍁 Studio" prints as "Maple Studio" instead of "Maple ? Studio". Any other character the
 * fonts don't have prints as "?" rather than vanishing; only invisible ones and accents are dropped.
 */
export function pdfDisplayText(value: unknown): string {
  const text = String(value ?? "").normalize("NFC");
  if (canDraw(text)) return text;
  const shaped = isShapedLine(text);
  let out = "";
  for (const ch of withoutEmoji(text)) {
    if (canDraw(ch) || ch === "\n" || ch === "\r" || ch === "\t") {
      out += ch;
      continue;
    }
    // Joiners and direction marks: never drawn, but the layout of the line follows them.
    if (shaped && /\p{Default_Ignorable_Code_Point}/u.test(ch)) {
      out += ch;
      continue;
    }
    if (ch in PUNCTUATION_FALLBACK) {
      out += PUNCTUATION_FALLBACK[ch];
      continue;
    }
    const base = withoutAccents(ch);
    if (base !== ch && canDraw(base)) {
      out += base;
      continue;
    }
    if (printsAsPlaceholder(ch)) {
      R.placeholders.add(ch);
      out += "?";
    }
  }
  return out.replaceAll(/ {2,}/g, " ").replaceAll(/^ +| +$/g, (m) => (out.trim() ? "" : m));
}

/**
 * Text for the WinAnsi fonts (Latin-1 plus the Windows-1252 extras, see standardFont), so accented
 * names like "Société Générale" render correctly. Characters those fonts can't draw become "?"
 * instead of silently disappearing.
 */
function winAnsiText(value: unknown): string {
  if (value === undefined || value === null) return "";
  let out = "";
  for (const ch of String(value).normalize("NFC")) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n" || ch === "\r" || ch === "\t" || code === 0x202f || code === 0x2009) out += " ";
    else if (
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0xa0 && code <= 0xff) ||
      ch in WIN_ANSI_EXTRA
    )
      out += ch;
    else out += "?";
  }
  return out;
}

/** A unit price for the binary PDF (up to 4 decimals), with the same ISO-code fallback as pdfMoney. */
function pdfRate(amount: unknown, currency = R.currency): string {
  const formatted = fmtRate(amount, currency);
  noteUnicode(formatted);
  return canDraw(formatted) ? formatted : pdfMoney(amount, currency);
}

/** Money for the binary PDF: falls back to the ISO code when the currency symbol can't be encoded (e.g. ₹). */
function pdfMoney(amount: unknown, currency = R.currency): string {
  const formatted = fmtMoney(amount, currency);
  noteUnicode(formatted);
  if (canDraw(formatted)) return formatted;
  try {
    return new Intl.NumberFormat(R.locale, {
      style: "currency",
      currency,
      currencyDisplay: "code",
      ...moneyFractionDigits(currency),
    }).format(num(amount));
  } catch {
    return formatted;
  }
}

// Advance widths (1/1000 em) of the standard Helvetica and Helvetica-Bold fonts for ASCII 32..126,
// from the Adobe core font metrics, so right-aligned and wrapped text lines up.
// prettier-ignore
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
// prettier-ignore
const HELVETICA_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];
// Times-Roman and Times-Bold (Adobe core font metrics), ASCII 32..126. Courier is fixed pitch (600).
// The embedded WinAnsi fonts (standardFont) have these same advances; a test checks.
// prettier-ignore
const TIMES_WIDTHS = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
  921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
  556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
  333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
  500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
];
// prettier-ignore
const TIMES_BOLD_WIDTHS = [
  250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
  930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
  611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500,
  333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500,
  556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
];

/** The layout widths of ASCII 32..126, by font family and weight [regular, bold] (for tests). */
export const STANDARD_WIDTHS = {
  sans: [HELVETICA_WIDTHS, HELVETICA_BOLD_WIDTHS],
  serif: [TIMES_WIDTHS, TIMES_BOLD_WIDTHS],
  mono: [Array<number>(95).fill(600), Array<number>(95).fill(600)],
} as const;

/**
 * The brand font maps to one of three embedded WinAnsi fonts with the metrics of the standard PDF
 * fonts (see standardFont): Modern (sans) and the editor's "Classic" (Trebuchet) → Helvetica, Classic
 * (Georgia serif) → Times, Mono → Courier. Set at the start of every (synchronous) render. A document
 * with text those fonts can't draw (Greek, Cyrillic, "ș", …) is set in the embedded Noto Sans instead,
 * whatever the brand font (see R.unicode).
 */
type PdfFontFamily = "helvetica" | "times" | "courier";
const PDF_FONT_FILES = { helvetica: "sans", times: "serif", courier: "mono" } as const;
function pdfFontFor(font: DocumentFont | undefined): PdfFontFamily {
  return font === "serif" ? "times" : font === "mono" ? "courier" : "helvetica";
}

function glyphWidth(ch: string, bold: boolean): number {
  if (R.unicode) {
    const w = embeddedGlyphWidth(ch === "\t" ? " " : ch, bold);
    if (w !== null) return w;
    // Match pdfDisplayText: a character no font has prints as "?".
    return printsAsPlaceholder(ch) ? (embeddedGlyphWidth("?", bold) ?? 556) : 0;
  }
  if (R.font === "courier") return 600;
  const table =
    R.font === "times"
      ? bold
        ? TIMES_BOLD_WIDTHS
        : TIMES_WIDTHS
      : bold
        ? HELVETICA_BOLD_WIDTHS
        : HELVETICA_WIDTHS;
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 32 && code <= 126) return table[code - 32];
  // Everything else as drawn: the embedded font's advance for the WinAnsi character (or "?").
  return (
    embeddedGlyphWidth(winAnsiText(ch), bold, standardFont(PDF_FONT_FILES[R.font], bold)) ?? 556
  );
}

/** The smallest size drawText's `maxWidth` shrinks text to. */
const MIN_PDF_FONT_SIZE = 6;

/** Width in points of `text` in the current PDF font (Helvetica unless the brand font or the text says otherwise) at `fontSize`. */
export function pdfTextWidth(text: string, fontSize: number, bold = false): number {
  const line = String(text ?? "");
  let units = 0;
  if (isShapedLine(line)) units = layOutPdfLine(line, bold).width;
  else for (const ch of line) units += glyphWidth(ch, bold);
  return (units / 1000) * fontSize;
}

/** A line with Arabic, Hebrew, Devanagari or Thai text, shaped and in the order it is drawn. */
function layOutPdfLine(line: string, bold: boolean) {
  return layOutLine(line, shapedFonts(), (ch) => glyphWidth(ch, bold));
}

/**
 * `text` as lines no wider than `maxWidthPt` (in the bold font with `bold`), broken between words. A
 * single word wider than that stays whole: draw it with drawText's `maxWidth` so it shrinks to fit.
 * One too wide even at drawText's smallest size (a pasted link) is broken anywhere instead.
 */
function wrapPdfText(text: string, maxWidthPt: number, fontSize: number, bold = false): string[] {
  return wrapPdfWords(text, maxWidthPt, fontSize, bold).flatMap((line) =>
    pdfTextWidth(line, MIN_PDF_FONT_SIZE, bold) > maxWidthPt
      ? breakPdfWord(line, maxWidthPt, fontSize, bold)
      : [line],
  );
}

/** Upper bounds so very long text cannot accumulate unbounded lines or pages in memory. */
const MAX_PDF_LINE_CHARS = 500;
const MAX_PDF_WRAP_LINES = 5_000;
const MAX_PDF_PAGES = 200;

/** Grapheme segmenter: stateless, so one is shared. */
const GRAPHEMES = new Intl.Segmenter();

/** A word in pieces that fit `maxWidthPt`, broken anywhere and without hyphens, like the page's `overflow-wrap: anywhere`. */
function breakPdfWord(word: string, maxWidthPt: number, fontSize: number, bold: boolean) {
  const out: string[] = [];
  let piece = "";
  let width = 0;
  // By grapheme, so an accented letter is never split from its accent; summed, so a long word stays linear.
  for (const { segment } of GRAPHEMES.segment(word)) {
    const w = pdfTextWidth(segment, fontSize, bold);
    if (piece && (width + w > maxWidthPt || piece.length + segment.length > MAX_PDF_LINE_CHARS)) {
      out.push(piece);
      if (out.length >= MAX_PDF_WRAP_LINES) return out;
      piece = "";
      width = 0;
    }
    piece += segment;
    width += w;
  }
  out.push(piece);
  return out;
}

/** A word wider than `maxWidthPt` in pieces that fit, each but the last ending in a hyphen. */
function hyphenatePdfWord(word: string, maxWidthPt: number, fontSize: number, bold: boolean) {
  const out: string[] = [];
  // By grapheme, so an accented letter is never split from its accent.
  let rest = Array.from(new Intl.Segmenter().segment(word), (g) => g.segment);
  while (rest.length > 1 && pdfTextWidth(rest.join(""), fontSize, bold) > maxWidthPt) {
    let n = rest.length - 1;
    while (n > 1 && pdfTextWidth(`${rest.slice(0, n).join("")}-`, fontSize, bold) > maxWidthPt) n--;
    out.push(`${rest.slice(0, n).join("")}-`);
    rest = rest.slice(n);
  }
  out.push(rest.join(""));
  return out;
}

/**
 * A header label wrapped to its column at its own size: between words, and a single word wider than
 * the column (a German or Swedish compound) is hyphenated rather than shrunk.
 */
function wrapPdfLabel(text: string, maxWidthPt: number, fontSize: number, bold = false): string[] {
  return wrapPdfText(text, maxWidthPt, fontSize, bold).flatMap((line) =>
    pdfTextWidth(line, fontSize, bold) > maxWidthPt
      ? hyphenatePdfWord(line, maxWidthPt, fontSize, bold)
      : [line],
  );
}

export function wrapPdfWords(
  text: string,
  maxWidthPt: number,
  fontSize: number,
  bold: boolean,
): string[] {
  const rawLines = (text || "").split(/\r?\n/);
  const result: string[] = [];
  const spaceWidth = pdfTextWidth(" ", fontSize, bold);
  for (const rawLine of rawLines) {
    if (result.length >= MAX_PDF_WRAP_LINES) break;
    const trimmed = rawLine.trim();
    if (!trimmed) {
      result.push("");
      continue;
    }
    const shaped = isShapedLine(trimmed);
    const lines: string[] = [];
    let current = "";
    let currentWidth = 0;
    for (const word of trimmed.split(/\s+/)) {
      if (result.length + lines.length >= MAX_PDF_WRAP_LINES) break;
      // Thai words follow each other without a space, and a line may end between any two.
      for (const [i, piece] of splitThaiWords(word).entries()) {
        if (result.length + lines.length >= MAX_PDF_WRAP_LINES) break;
        const sep = current && i === 0 ? " " : "";
        if (!current) {
          current = piece;
          currentWidth = shaped ? 0 : pdfTextWidth(piece, fontSize, bold);
          continue;
        }
        const exceedsChars = current.length + sep.length + piece.length > MAX_PDF_LINE_CHARS;
        if (shaped) {
          const candidate = `${current}${sep}${piece}`;
          if (!exceedsChars && pdfTextWidth(candidate, fontSize, bold) <= maxWidthPt) {
            current = candidate;
          } else {
            lines.push(current);
            current = piece;
          }
        } else {
          const pieceWidth = pdfTextWidth(piece, fontSize, bold);
          const nextWidth = currentWidth + (sep ? spaceWidth : 0) + pieceWidth;
          if (!exceedsChars && nextWidth <= maxWidthPt) {
            current = `${current}${sep}${piece}`;
            currentWidth = nextWidth;
          } else {
            lines.push(current);
            current = piece;
            currentWidth = pieceWidth;
          }
        }
      }
    }
    if (current && result.length + lines.length < MAX_PDF_WRAP_LINES) lines.push(current);
    result.push(...(shapedFonts().size > 0 ? keepParagraphDirection(lines) : lines));
  }
  return result.length > 0 ? result : [""];
}

/**
 * Tagged PDF (#413, PDF/UA): every text run and figure is marked content (BDC … EMC with an MCID)
 * that belongs to a structure element, so screen readers get headings, paragraphs and tables in
 * reading order. Rules, boxes and running headers and footers are artifacts.
 */
type StructKid = StructElem | { page: number; mcid: number };
type StructElem = {
  /** Standard structure type: Document, H1, P, Table, TR, TH, TD, Figure, L, LI, … */
  type: string;
  kids: StructKid[];
  parent: StructElem | null;
  /** Alternate description (Figure). */
  alt?: string;
  /** Attribute dictionary (/A), e.g. a header cell's scope. */
  attrs?: string;
  /** Its text in reading order (/ActualText) and language, when it is drawn in another order (Span). */
  spoken?: ReturnType<typeof spokenLine>;
};

/** Structure types that hold other elements, never text of their own. */
const GROUPING_TYPES = new Set(["Document", "Sect", "Div", "Table", "TR", "L", "LI"]);
/** Elements kept even when empty, so every table row keeps all its cells. */
const KEEP_EMPTY = new Set(["TH", "TD"]);

/** The attribute dictionary of a table header cell. */
function thScope(scope: "Column" | "Row"): string {
  return `<< /O /Table /Scope /${scope} >>`;
}
/** A totals row's label: the header of its row. */
const ROW_HEADER = thScope("Row");

/** A PDF text string: a literal for printable ASCII, else UTF-16BE with a byte order mark. */
function pdfTextString(value: string): string {
  if (/^[\u0020-\u007e]*$/.test(value)) return `(${value.replaceAll(/[\\()]/g, String.raw`\$&`)})`;
  let hex = "FEFF";
  for (let i = 0; i < value.length; i++) hex += value.charCodeAt(i).toString(16).padStart(4, "0");
  return `<${hex.toUpperCase()}>`;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

class PdfDocumentBuilder {
  private pages: string[][] = [[]];
  private images: PdfImage[] = [];
  /**
   * The regular (/F1) and bold (/F2) fonts, both embedded: Noto Sans for text WinAnsi can't hold
   * (R.unicode), else the WinAnsi stand-ins for Helvetica, Times or Courier.
   */
  private readonly unicode = R.unicode;
  private readonly embedded = [false, true].map(
    (bold) =>
      new EmbeddedFontUse(
        R.unicode ? embeddedFont(bold) : standardFont(PDF_FONT_FILES[R.font], bold),
        R.unicode ? documentFallbackFonts() : [],
      ),
  );
  /** Page size in points: US Letter portrait unless a report asks for landscape (#962). */
  pageWidth = 612;
  pageHeight = 792;
  private currentY = 740;
  /** Root of the structure tree; `current` is the element new content goes into. */
  private readonly root: StructElem = { type: "Document", kids: [], parent: null };
  private current: StructElem = this.root;
  /** Per page, the structure element of each MCID (the page's entry in the ParentTree). */
  private readonly mcids: StructElem[][] = [[]];
  /** Open begin() calls: whether each one made an element (it doesn't inside an artifact). */
  private readonly open: boolean[] = [];
  /** Inside artifact(): content is drawn as an artifact of this type, not tagged. */
  private artifactType: string | null = null;
  /** Document title (Info /Title, XMP dc:title); viewers show it instead of the file name. */
  title = "";
  /** Document label repeated at the top of every continuation page ("Invoice #0001"). */
  runningTitle = "";
  /** Redraws the line-item table header on a continuation page while line items are being drawn. */
  tableHeader: ((pdf: PdfDocumentBuilder) => void) | null = null;

  get y(): number {
    return this.currentY;
  }

  set y(val: number) {
    this.currentY = val;
  }

  /** Opens a structure element inside the current one; close it with end(). */
  begin(type: string, opts?: { alt?: string; attrs?: string }) {
    if (this.artifactType) {
      this.open.push(false);
      return;
    }
    const el: StructElem = { type, kids: [], parent: this.current, ...opts };
    this.current.kids.push(el);
    this.current = el;
    this.open.push(true);
  }

  end() {
    if (this.open.pop()) this.current = this.current.parent ?? this.root;
  }

  /** Runs `draw` inside a new structure element. */
  tag(type: string, draw: () => void, opts?: { alt?: string; attrs?: string }) {
    this.begin(type, opts);
    try {
      draw();
    } finally {
      this.end();
    }
  }

  /** Runs `draw` with its content marked as an artifact (running headers, decorations). */
  artifact(draw: () => void, type = "Pagination") {
    const before = this.artifactType;
    this.artifactType = before ?? type;
    try {
      draw();
    } finally {
      this.artifactType = before;
    }
  }

  /**
   * `content` as marked content: an artifact, or tagged with an MCID in the current structure
   * element. Text drawn straight into a grouping element (a table row, the document) gets a P.
   * Content that is read otherwise than it is drawn (`spoken`) gets a Span that says how.
   */
  private mark(content: string, spoken?: StructElem["spoken"]): string {
    if (this.artifactType) return `/Artifact <</Type /${this.artifactType}>> BDC ${content} EMC`;
    let el = this.current;
    if (GROUPING_TYPES.has(el.type)) {
      el = { type: "P", kids: [], parent: el };
      this.current.kids.push(el);
    }
    if (spoken) {
      const span: StructElem = { type: "Span", kids: [], parent: el, spoken };
      el.kids.push(span);
      el = span;
    }
    const page = this.pages.length - 1;
    const mcid = this.mcids[page].push(el) - 1;
    el.kids.push({ page, mcid });
    return `/${el.type} <</MCID ${mcid}>> BDC ${content} EMC`;
  }

  /** `text` as a PDF string in the font /F1 (regular) or /F2 (bold). */
  private encodeText(text: string, bold: boolean): string {
    return this.embedded[bold ? 1 : 0].encode(this.unicode ? text : winAnsiText(text));
  }

  private pushCmd(cmd: string) {
    this.pages[this.pages.length - 1].push(cmd);
  }

  newPage() {
    // Modern's side column is on the first page only: the rest use the full width.
    R.right = 564;
    this.pages.push([]);
    this.mcids.push([]);
    this.currentY = this.pageHeight - 44;
    // The running title and the repeated table header are pagination artifacts.
    this.artifact(() => {
      if (this.runningTitle) {
        this.drawText(R.t("continued", { title: this.runningTitle }), 48, this.currentY, {
          fontSize: 9,
          bold: true,
          color: [0.392, 0.455, 0.545],
        });
        this.currentY -= 22;
      }
      this.tableHeader?.(this);
    });
  }

  /**
   * Draws lines wrapped to the right margin, starting a new page whenever the next line doesn't fit.
   * Only a word wider than that shrinks to fit.
   */
  drawParagraph(
    lines: string[],
    x: number,
    opts: { fontSize: number; color: [number, number, number]; lineHeight: number },
    maxWidth = R.right - x,
  ) {
    let drawn = 0;
    const startPages = this.pages.length;
    for (const line of lines) {
      if (drawn >= MAX_PDF_WRAP_LINES) break;
      // One paragraph (a note, terms, a description) fills at most MAX_PDF_PAGES pages; the
      // document's other parts (line items, totals) are never cut.
      if (this.currentY - opts.lineHeight < 64 && this.pages.length - startPages >= MAX_PDF_PAGES)
        break;
      this.ensureSpace(opts.lineHeight);
      if (line)
        this.drawText(line, x, this.currentY, {
          fontSize: opts.fontSize,
          color: opts.color,
          maxWidth,
        });
      this.currentY -= opts.lineHeight;
      drawn += 1;
    }
  }

  /**
   * `text` wrapped to `width` from (x, y) down, `lineHeight` apart, at its own size: only a word
   * wider than the column shrinks to fit. With align "right", x is the right edge. Returns the
   * baseline after the last line.
   */
  drawWrapped(
    text: string,
    x: number,
    y: number,
    width: number,
    opts: {
      fontSize: number;
      lineHeight: number;
      bold?: boolean;
      color?: [number, number, number];
      align?: "left" | "right";
    },
  ): number {
    let lineY = y;
    for (const line of wrapPdfText(text, width, opts.fontSize, opts.bold)) {
      if (line) this.drawText(line, x, lineY, { ...opts, maxWidth: width });
      lineY -= opts.lineHeight;
    }
    return lineY;
  }

  ensureSpace(heightNeeded: number) {
    if (this.currentY - heightNeeded < 64) {
      this.newPage();
    }
  }

  drawText(
    text: string,
    x: number,
    y: number,
    opts?: {
      fontSize?: number;
      bold?: boolean;
      color?: [number, number, number];
      align?: "left" | "right" | "center";
      /** Shrink the font (down to 6pt) so the text fits this width, e.g. a translated label in a narrow column. */
      maxWidth?: number;
      /** Tag the run as its own structure element of this type (a table cell, a heading). */
      tag?: string;
      /** Attributes of that element (thScope). */
      attrs?: string;
    },
  ) {
    const bold = Boolean(opts?.bold);
    let fontSize = opts?.fontSize ?? 10;
    const widthOf = (value: string) => pdfTextWidth(value, fontSize, bold);
    if (opts?.maxWidth) {
      const width = widthOf(String(text ?? ""));
      if (width > opts.maxWidth)
        fontSize = Math.max(MIN_PDF_FONT_SIZE, (fontSize * opts.maxWidth) / width);
    }
    const [r, g, b] = opts?.color ?? [0.118, 0.161, 0.231];
    noteUnicode(String(text ?? ""));
    const clean = pdfDisplayText(text);
    let drawX = x;
    if (opts?.align === "right") {
      drawX = x - widthOf(clean);
    } else if (opts?.align === "center") {
      drawX = x - widthOf(clean) / 2;
    }
    const fontRef = bold ? "/F2" : "/F1";
    if (opts?.tag) this.begin(opts.tag, opts.attrs ? { attrs: opts.attrs } : undefined);
    const shaped = isShapedLine(clean);
    const string = shaped ? this.encodeShapedLine(clean, bold) : this.encodeText(clean, bold);
    this.pushCmd(
      this.mark(
        `BT ${fontRef} ${fontSize.toFixed(1)} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${drawX.toFixed(2)} ${y.toFixed(2)} Td ${string} Tj ET`,
        shaped ? spokenLine(clean) : null,
      ),
    );
    if (opts?.tag) this.end();
  }

  /**
   * A line with shaped text as a PDF string, from left to right: PDF readers expect that of
   * right-to-left text too, and put it back in reading order when they copy it.
   */
  private encodeShapedLine(line: string, bold: boolean): string {
    const strings = layOutPdfLine(line, bold).pieces.map((piece) =>
      typeof piece === "string"
        ? this.encodeText(piece, bold)
        : this.embedded[bold ? 1 : 0].encodeShaped(piece.font, piece.clusters),
    );
    return `<${strings.map((hex) => hex.slice(1, -1)).join("")}>`;
  }

  /**
   * Draws an image with its bottom-left corner at (x, y), scaled to w × h points. With `alt` it is a
   * Figure with that alternate text; without, a decorative artifact.
   */
  drawImage(img: PdfImage, x: number, y: number, w: number, h: number, alt?: string) {
    let idx = this.images.indexOf(img);
    if (idx < 0) idx = this.images.push(img) - 1;
    const cmd = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /Im${idx + 1} Do Q`;
    const description = alt?.trim();
    if (!description || this.artifactType) {
      this.pushCmd(`/Artifact BMC ${cmd} EMC`);
      return;
    }
    const bbox = [x, y, x + w, y + h].map((v) => v.toFixed(2)).join(" ");
    this.tag("Figure", () => this.pushCmd(this.mark(cmd)), {
      alt: description,
      attrs: `<< /O /Layout /BBox [${bbox}] /Placement /Block >>`,
    });
  }

  /** Fills w × h points with the middle of a decorative image, cropped as CSS `cover` does. */
  drawCover(img: PdfImage, x: number, y: number, w: number, h: number) {
    const scale = Math.max(w / img.width, h / img.height);
    const [iw, ih] = [img.width * scale, img.height * scale];
    const box = [x, y, w, h].map((v) => v.toFixed(2)).join(" ");
    this.pushCmd(`q ${box} re W n`);
    this.drawImage(img, x + (w - iw) / 2, y + (h - ih) / 2, iw, ih);
    this.pushCmd("Q");
  }

  drawRect(x: number, y: number, w: number, h: number, color: [number, number, number]) {
    const [r, g, b] = color;
    this.pushCmd(
      `/Artifact BMC ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f EMC`,
    );
  }

  drawLine(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    lineWidth = 1,
    color: [number, number, number] = [0.886, 0.91, 0.941],
    dash: number[] = [],
  ) {
    const [r, g, b] = color;
    const dashed = dash.length ? `[${dash.join(" ")}] 0 d ` : "";
    this.pushCmd(
      `/Artifact BMC ${dashed}${lineWidth.toFixed(2)} w ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S${dashed && " [] 0 d"} EMC`,
    );
  }

  toBuffer(): Buffer {
    // Object 1: Catalog
    // Object 2: Pages
    // Object 3: Font /F1 (regular)
    // Object 4: Font /F2 (bold)
    const objects: string[] = [];
    const pageObjIds: number[] = [];

    // "Page n of m" footer on multi-page documents.
    if (this.pages.length > 1) {
      const total = this.pages.length;
      this.pages.forEach((cmds, i) => {
        const label = R.t("pageOf", { page: i + 1, total });
        const x = this.pageWidth - 48 - pdfTextWidth(label, 8);
        cmds.push(
          `/Artifact <</Type /Pagination /Subtype /Footer>> BDC BT /F1 8.0 Tf 0.392 0.455 0.545 rg ${x.toFixed(2)} 36.00 Td ${this.encodeText(label, false)} Tj ET EMC`,
        );
      });
    }

    // Reserve 1..4
    objects.push(""); // 1: Catalog
    objects.push(""); // 2: Pages
    // 3 and 4: the embedded (Type0) fonts; the objects they refer to follow.
    objects.push("", "");
    this.embedded.forEach((use, i) => {
      const { type0, rest } = use.objects(objects.length + 1);
      objects[2 + i] = type0;
      objects.push(...rest);
    });

    // Image XObjects (the logo, a proposal's photos). Their bytes are kept apart until the end: as
    // text, a few phone photos would take several times their size in memory.
    const imageRefs: string[] = [];
    const imageBytes = new Map<number, Uint8Array>();
    for (const [i, img] of this.images.entries()) {
      imageBytes.set(objects.length, img.data);
      objects.push(
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${img.colorSpace} /BitsPerComponent 8 /Filter ${img.filter}${img.extra ? ` ${img.extra}` : ""} /Length ${img.data.length} >>\nstream\n`,
      );
      imageRefs.push(`/Im${i + 1} ${objects.length} 0 R`);
    }
    const xobjects = imageRefs.length ? ` /XObject << ${imageRefs.join(" ")} >>` : "";

    for (const [pageIndex, pageCmds] of this.pages.entries()) {
      const streamContent = pageCmds.join("\n");
      const streamByteLen = Buffer.byteLength(streamContent, "latin1");
      const pageObjId = objects.length + 1;
      const streamObjId = objects.length + 2;
      pageObjIds.push(pageObjId);

      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.pageWidth} ${this.pageHeight}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobjects} >> /Contents ${streamObjId} 0 R /StructParents ${pageIndex} /Tabs /S >>`,
      );
      objects.push(`<< /Length ${streamByteLen} >>\nstream\n${streamContent}\nendstream`);
    }

    // The structure tree: StructTreeRoot → Document → headings, paragraphs, tables, figures.
    const ids = new Map<StructElem, number>();
    const keep = (el: StructElem): boolean =>
      KEEP_EMPTY.has(el.type) ||
      el.type === "Document" ||
      el.kids.some((k) => !("type" in k) || keep(k));
    const number = (el: StructElem) => {
      ids.set(el, objects.length + ids.size + 2); // +1 for the StructTreeRoot, numbered first
      for (const kid of el.kids) if ("type" in kid && keep(kid)) number(kid);
    };
    number(this.root);
    const structRootId = objects.length + 1;
    const elems: string[] = [];
    const firstPage = (el: StructElem): number | null => {
      for (const kid of el.kids) {
        if (!("type" in kid)) return kid.page;
      }
      return null;
    };
    for (const [el, id] of ids) {
      const page = firstPage(el);
      const kids = el.kids.flatMap((kid) => {
        if ("type" in kid) return ids.has(kid) ? [`${ids.get(kid)} 0 R`] : [];
        if (kid.page === page) return [String(kid.mcid)];
        return [`<< /Type /MCR /Pg ${pageObjIds[kid.page]} 0 R /MCID ${kid.mcid} >>`];
      });
      const parentId = el.parent ? ids.get(el.parent) : structRootId;
      const { text, lang } = el.spoken ?? {};
      const spoken = `${lang ? ` /Lang (${lang})` : ""}${text ? ` /ActualText ${pdfTextString(text)}` : ""}`;
      elems[id - structRootId - 1] =
        `<< /Type /StructElem /S /${el.type}${spoken} /P ${parentId} 0 R${page === null ? "" : ` /Pg ${pageObjIds[page]} 0 R`} /K [${kids.join(" ")}]${el.alt ? ` /Alt ${pdfTextString(el.alt)}` : ""}${el.attrs ? ` /A ${el.attrs}` : ""} >>`;
    }
    const parentTree = this.mcids
      .map((list, i) => `${i} [${list.map((el) => `${ids.get(el)} 0 R`).join(" ")}]`)
      .join(" ");
    objects.push(
      `<< /Type /StructTreeRoot /K [${ids.get(this.root)} 0 R] /ParentTree << /Nums [${parentTree}] >> /ParentTreeNextKey ${this.pages.length} >>`,
    );
    objects.push(...elems);

    // Document information and XMP metadata: the title, language and the PDF/UA identification
    // (every font is embedded, as PDF/UA requires).
    const title = this.title.trim() || this.runningTitle || "Document";
    const lang = R.lang || "en";
    const xmp = [
      '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/">',
      `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${xmlEscape(title)}</rdf:li></rdf:Alt></dc:title>`,
      `<dc:language><rdf:Bag><rdf:li>${xmlEscape(lang)}</rdf:li></rdf:Bag></dc:language>`,
      "<pdf:Producer>BosBooks</pdf:Producer>",
      "<pdfuaid:part>1</pdfuaid:part>",
      "</rdf:Description>",
      "</rdf:RDF>",
      "</x:xmpmeta>",
      '<?xpacket end="r"?>',
    ]
      .filter(Boolean)
      .join("\n");
    const xmpBytes = Buffer.from(xmp, "utf-8").toString("latin1");
    objects.push(
      `<< /Type /Metadata /Subtype /XML /Length ${xmpBytes.length} >>\nstream\n${xmpBytes}\nendstream`,
    );
    const metadataId = objects.length;
    objects.push(`<< /Title ${pdfTextString(title)} /Producer (BosBooks) >>`);
    const infoId = objects.length;

    objects[0] = `<< /Type /Catalog /Pages 2 0 R /Lang ${pdfTextString(lang)} /MarkInfo << /Marked true >> /StructTreeRoot ${structRootId} 0 R /ViewerPreferences << /DisplayDocTitle true >> /Metadata ${metadataId} 0 R >>`;
    objects[1] = `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageObjIds.length} >>`;

    const chunks: Uint8Array[] = [];
    const offsets: number[] = [0];
    let currentOffset = 0;
    const add = (part: string | Uint8Array) => {
      const bytes = typeof part === "string" ? Buffer.from(part, "latin1") : part;
      chunks.push(bytes);
      currentOffset += bytes.byteLength;
    };
    add("%PDF-1.7\n%âãÏÓ\n");

    for (let i = 0; i < objects.length; i++) {
      offsets.push(currentOffset);
      add(`${i + 1} 0 obj\n${objects[i]}`);
      const image = imageBytes.get(i);
      if (image) {
        add(image);
        add("\nendstream");
      }
      add("\nendobj\n");
    }

    const xrefOffset = currentOffset;
    const xrefLines: string[] = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f "];
    for (let i = 1; i <= objects.length; i++) {
      xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `);
    }
    xrefLines.push(
      "trailer",
      `<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoId} 0 R >>`,
      "startxref",
      String(xrefOffset),
      "%%EOF\n",
    );

    add(xrefLines.join("\n"));
    return Buffer.concat(chunks);
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0.2, 0.255, 0.333];
  const n = Number.parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
const INK_RGB: [number, number, number] = [0.118, 0.161, 0.231]; // #1e293b
const MUTED_RGB: [number, number, number] = [0.392, 0.455, 0.545]; // #64748b
const BORDER_RGB: [number, number, number] = [0.886, 0.91, 0.941]; // #e2e8f0

/**
 * The PDF is drawn to match the document on screen (PaperDocumentSheet and documents.css): these are
 * the sheet's CSS pixels, scaled from its 748px of content to the page's 516pt. A CSS weight of 500
 * is drawn regular, 600 and up bold.
 */
const pt = (cssPx: number) => Math.round(((cssPx * 516) / 748) * 10) / 10;
const TEXT_RGB = hexToRgb("#111827");
const RULE_RGB = hexToRgb("#cbd5e1");
const BODY_TEXT = { fontSize: pt(13.5), color: TEXT_RGB };
const SMALL_TEXT = { fontSize: pt(12.5), color: MUTED_RGB };

/** A label in the accent colour, bold in Modern. */
function labelStyle() {
  return { fontSize: pt(12.5), color: R.accent, bold: R.template === "band" };
}

/** The rule above the lines. Modern's lines start beside the details, without one. */
function drawDivider(pdf: PdfDocumentBuilder) {
  // A proposal can end just above the footer. Keep the divider, headings and a row together.
  pdf.ensureSpace(pt(28) + TABLE_HEADER_GAP + 26);
  if (R.right < 564) {
    pdf.y -= pt(8);
    return;
  }
  pdf.drawRect(48, pdf.y, 516, pt(3), R.accent);
  pdf.y -= pt(28);
}

/** A builder in the document's font (set before the builder is created: it picks its font objects then). */
function startPdf(sender: SenderInfo): PdfDocumentBuilder {
  R.font = pdfFontFor(sender.font);
  R.right = 564;
  return new PdfDocumentBuilder();
}

/** The sender header's two sides: the name on the left ends here, the address block starts here. */
const SENDER_LEFT_RIGHT = 330;
const SENDER_RIGHT_LEFT = 342;

/** `heading` prints the document's name under the logo, for documents whose details don't say it. */
function drawSenderHeader(
  pdf: PdfDocumentBuilder,
  sender: SenderInfo,
  docLabel: string,
  { heading = false } = {},
) {
  R.accent = hexToRgb(sender.primaryColor);
  R.template = sender.template;
  const name = sender.companyName;
  pdf.title = name ? `${docLabel} — ${name}` : docLabel;
  if (R.template === "band") {
    drawBand(pdf, sender, heading ? docLabel : null);
    return;
  }
  // Classic has the address at the left, for a window envelope, and the logo at the right.
  const classic = R.template === "classic";
  let logoBottom = 752;
  if (sender.logoImage) {
    // The logo (Settings → Brand → Show Logo), at its own size up to 220 × 90 CSS pixels.
    const img = sender.logoImage;
    const scale = Math.min(pt(220) / img.width, pt(90) / img.height, 516 / 748);
    const w = img.width * scale;
    const h = img.height * scale;
    pdf.drawImage(img, classic ? 564 - w : 48, 752 - h, w, h, name || "Logo");
    logoBottom = 752 - h;
  } else if (name) {
    const below = pdf.drawWrapped(name, classic ? 564 : 48, 735, SENDER_LEFT_RIGHT - 48, {
      fontSize: pt(26),
      lineHeight: 21,
      bold: true,
      color: hexToRgb("#1f2937"),
      align: classic ? "right" : "left",
    });
    logoBottom = below + 16;
  }
  if (heading) {
    logoBottom -= 18;
    pdf.drawText(docLabel, classic ? 564 : 48, logoBottom, {
      ...labelStyle(),
      fontSize: 11,
      bold: true,
      align: classic ? "right" : "left",
      maxWidth: SENDER_LEFT_RIGHT - 48,
      tag: "H1",
    });
  }

  // Sender address block: only the fields that are configured, wrapping long lines on its own side.
  let sy = 742;
  const x = classic ? 48 : 564;
  const width = 564 - SENDER_RIGHT_LEFT;
  const style = {
    ...BODY_TEXT,
    lineHeight: pt(19.6),
    align: classic ? ("left" as const) : ("right" as const),
  };
  pdf.tag("P", () => {
    if (name) sy = pdf.drawWrapped(name, x, sy, width, { ...style, bold: true });
    for (const line of [sender.ownerName, sender.phone, sender.email, ...senderAddress(sender)])
      if (line) sy = pdf.drawWrapped(line, x, sy, width, style);
  });

  // Classic's address keeps the height of a logo, so the client's stays in the envelope's window.
  pdf.y = Math.min(sy + 10, logoBottom, classic ? 742 - pt(82) : 742) - pt(56);
}

/** The sender's address and tax number, one line each. */
function senderAddress(sender: SenderInfo): string[] {
  return [
    [sender.street, sender.street2].filter(Boolean).join(", "),
    senderCityLine(sender),
    sender.country,
    sender.taxNumber ? `${sender.taxName || R.t("tax")} # ${sender.taxNumber}` : "",
  ].filter(Boolean);
}

/** Modern's band: the name and contact details at the left, the address at the right. */
function drawBand(pdf: PdfDocumentBuilder, sender: SenderInfo, docLabel: string | null) {
  const color = hexToRgb(inkOnAccent(sender.primaryColor));
  const lineHeight = pt(19.6);
  const nameSize = pt(26);
  const nameHeight = pt(32.5);
  const leftWidth = SENDER_LEFT_RIGHT - 48;
  const rightWidth = 564 - SENDER_RIGHT_LEFT;
  const wrap = (lines: string[], width: number) =>
    lines.filter(Boolean).flatMap((line) => wrapPdfText(line, width, BODY_TEXT.fontSize));
  const name = sender.companyName ? wrapPdfText(sender.companyName, leftWidth, nameSize) : [];
  const contact = wrap([sender.phone, sender.email], leftWidth);
  const address = wrap([sender.ownerName, ...senderAddress(sender)], rightWidth);
  const content = Math.max(
    name.length * nameHeight + contact.length * lineHeight,
    address.length * lineHeight,
  );
  const height = Math.max(pt(120), content + pt(60));
  pdf.drawRect(0, 792 - height, 612, height, R.accent);
  const top = 792 - pt(30);
  const text = { fontSize: BODY_TEXT.fontSize, color };
  pdf.tag("P", () => {
    let y = top - nameSize * 0.95;
    for (const line of name) {
      pdf.drawText(line, 48, y, { fontSize: nameSize, color, maxWidth: leftWidth });
      y -= nameHeight;
    }
    y = top - name.length * nameHeight - pt(14);
    for (const line of contact) {
      pdf.drawText(line, 48, y, { ...text, maxWidth: leftWidth });
      y -= lineHeight;
    }
  });
  pdf.tag("P", () => {
    for (const [i, line] of address.entries())
      pdf.drawText(line, 564, top - pt(14) - i * lineHeight, {
        ...text,
        align: "right",
        maxWidth: rightWidth,
      });
  });
  let bottom = 792 - height;
  if (sender.bannerImage) {
    const bannerHeight = 612 / BANNER_RATIO;
    bottom -= bannerHeight;
    pdf.drawCover(sender.bannerImage, 0, bottom, 612, bannerHeight);
  }
  pdf.y = bottom - pt(48);
  if (docLabel) {
    pdf.drawText(docLabel, 48, pdf.y, { ...labelStyle(), fontSize: 11, maxWidth: 516, tag: "H1" });
    pdf.y -= pt(40);
  }
}

/**
 * The header grid under the sender block: column 1 (who it's for), columns 2 and 3 (label and value
 * pairs) and column 4 (the big amount, right-aligned at 564), in the sheet's 1.3 : 1 : 1 : 1.3. Each
 * column has a fixed band with a gap to the next, so a long translated label or a 999,999,999.99
 * amount can't run into its neighbour: labels wrap at their own size, values and the big amount
 * shrink to their band.
 */
const META_COLUMN_1: [number, number] = [48, 134];
const META_COLUMN_2: [number, number] = [196, 103];
const META_COLUMN_3: [number, number] = [313, 103];
const META_AMOUNT_WIDTH = 134;
const META_LABEL_LEAD = 10;

/** `heading` tags the cell as the document's heading (its number), for screen readers. */
type MetaCell = { label: string; value: string; heading?: boolean; fontSize?: number };

/** Column 1 of the header grid: its label, then who the document is for (the first line bold). */
function drawMetaParty(
  pdf: PdfDocumentBuilder,
  top: number,
  label: string,
  lines: string[],
  email?: string | null,
): number {
  const [x, width] = META_COLUMN_1;
  const lineHeight = pt(20.25);
  pdf.begin("P");
  let y = pdf.drawWrapped(label, x, top, width, {
    ...labelStyle(),
    lineHeight: META_LABEL_LEAD,
  });
  y -= pt(22) - META_LABEL_LEAD;
  for (const [i, line] of lines.filter(Boolean).entries()) {
    y = pdf.drawWrapped(line, x, y, width, { ...BODY_TEXT, bold: i === 0, lineHeight });
  }
  if (email) y = pdf.drawWrapped(email, x, y, width, { ...SMALL_TEXT, lineHeight });
  pdf.end();
  return y;
}

/**
 * Columns 2–4 of the header grid: rows of label/value cells in columns 2 and 3, and the big amount
 * with its label in column 4. The values of a row line up below its tallest (wrapped) label.
 * Returns the lowest y the grid uses.
 */
function drawMetaGrid(
  pdf: PdfDocumentBuilder,
  top: number,
  rows: Array<[MetaCell | null, MetaCell | null]>,
  amount: { label: string; value: string },
): number {
  const columns = [META_COLUMN_2, META_COLUMN_3];
  const label = labelStyle();
  const wrapLabel = (text: string, width: number) =>
    wrapPdfLabel(text, width, label.fontSize, label.bold);
  const amountLabel = wrapLabel(amount.label, META_AMOUNT_WIDTH);
  // Where each row starts and how far its labels push its values down.
  const layout: Array<{ top: number; extra: number }> = [];
  let rowTop = top;
  for (const [i, row] of rows.entries()) {
    if (!row[0] && !row[1]) continue;
    const heights = row.map((cell, c) => (cell ? wrapLabel(cell.label, columns[c][1]).length : 1));
    const lines = Math.max(...heights, i === 0 ? amountLabel.length : 1);
    const extra = (lines - 1) * META_LABEL_LEAD;
    layout.push({ top: rowTop, extra });
    rowTop -= pt(56.6) + extra;
  }
  let bottom = top;
  for (const [c, [x, width]] of columns.entries()) {
    let r = 0;
    for (const row of rows) {
      if (!row[0] && !row[1]) continue;
      const cell = row[c];
      const { top: y, extra } = layout[r++];
      bottom = Math.min(bottom, y - extra - pt(22) - pt(20.25));
      if (!cell) continue;
      pdf.begin(cell.heading ? "H1" : "P");
      for (const [j, line] of wrapLabel(cell.label, width).entries()) {
        pdf.drawText(line, x, y - j * META_LABEL_LEAD, { ...label, maxWidth: width });
      }
      pdf.drawText(cell.value, x, y - pt(22) - extra, {
        ...BODY_TEXT,
        fontSize: cell.fontSize ?? BODY_TEXT.fontSize,
        maxWidth: width,
      });
      pdf.end();
    }
  }
  const extra = layout[0]?.extra ?? (amountLabel.length - 1) * META_LABEL_LEAD;
  // As on screen (amountFit): 36px, or less when the figure is long.
  const size = Math.min(pt(36), META_AMOUNT_WIDTH / (Math.max(8, amount.value.length) * 0.62));
  const baseline = top - extra - 6.2 - size * 0.92;
  pdf.begin("P");
  for (const [j, line] of amountLabel.entries()) {
    pdf.drawText(line, 564, top - j * META_LABEL_LEAD, {
      ...label,
      align: "right",
      maxWidth: META_AMOUNT_WIDTH,
    });
  }
  pdf.drawText(amount.value, 564, baseline, {
    fontSize: size,
    color: [0, 0, 0],
    align: "right",
    maxWidth: META_AMOUNT_WIDTH,
  });
  pdf.end();
  return Math.min(bottom, baseline - 14);
}

type MetaRows = Array<[MetaCell | null, MetaCell | null]>;
type Party = { label: string; lines: string[]; email?: string | null };

/**
 * The document's details under its header, as its template places them: a grid (Simple), the client
 * at the left with a small table at the right (Classic), or a column at the right with the rest of
 * the document beside it (Modern). `sideColumn` false keeps the grid in Modern, for a statement's
 * wide table.
 */
function drawDetails(
  pdf: PdfDocumentBuilder,
  party: Party,
  rows: MetaRows,
  amount: { label: string; value: string },
  { sideColumn = true } = {},
) {
  const top = pdf.y;
  if (R.template === "classic") {
    pdf.y = drawClassicDetails(pdf, top, party, rows, amount) - pt(20);
  } else {
    if (R.template === "band" && sideColumn && drawSideDetails(pdf, top, party, rows, amount))
      return;
    const left = drawMetaParty(pdf, top, party.label, party.lines, party.email);
    pdf.y = Math.min(left, drawMetaGrid(pdf, top, rows, amount)) - pt(20);
  }
}

/** The cells in Classic's and Modern's order: the number's column, then the dates'. */
const detailCells = (rows: MetaRows): MetaCell[] =>
  [...rows.map((r) => r[1]), ...rows.map((r) => r[0])].filter((c) => c !== null);

function drawClassicDetails(
  pdf: PdfDocumentBuilder,
  top: number,
  party: Party,
  rows: MetaRows,
  amount: { label: string; value: string },
): number {
  const lineHeight = pt(20.25);
  let left = top;
  pdf.tag("P", () => {
    for (const [i, line] of party.lines.filter(Boolean).entries())
      left = pdf.drawWrapped(line, 48, left, 250, { ...BODY_TEXT, bold: i === 0, lineHeight });
    if (party.email)
      left = pdf.drawWrapped(party.email, 48, left, 250, { ...SMALL_TEXT, lineHeight });
  });
  const x = 564 - pt(300);
  let y = top;
  const row = (cell: MetaCell, style: { fontSize: number; bold?: boolean }) =>
    pdf.tag(cell.heading ? "H1" : "P", () => {
      const valueWidth = Math.min(130, pdfTextWidth(cell.value, style.fontSize, style.bold));
      const labelWidth = pt(300) - valueWidth - 10;
      const label = labelStyle();
      const lines = wrapPdfLabel(cell.label, labelWidth, label.fontSize);
      for (const [i, line] of lines.entries())
        pdf.drawText(line, x, y - i * META_LABEL_LEAD, { ...label, maxWidth: labelWidth });
      pdf.drawText(cell.value, 564, y, {
        color: TEXT_RGB,
        ...style,
        align: "right",
        maxWidth: 130,
      });
      y -= (lines.length - 1) * META_LABEL_LEAD + pt(25.5);
    });
  for (const cell of detailCells(rows)) row(cell, BODY_TEXT);
  y += pt(8);
  pdf.drawRect(x, y, pt(300), pt(2), R.accent);
  y -= pt(26);
  row(amount, { fontSize: pt(18), bold: true });
  return Math.min(left, y);
}

function drawSideDetails(
  pdf: PdfDocumentBuilder,
  top: number,
  party: Party,
  rows: MetaRows,
  amount: { label: string; value: string },
) {
  // As on the sheet: a column of 190px, 24px inside its dotted line, 28px from the lines.
  const edge = 564 - pt(190);
  const width = pt(166);
  const right = { ...BODY_TEXT, align: "right" as const, lineHeight: pt(20.25) };
  const size = Math.min(pt(36), width / (Math.max(8, amount.value.length) * 0.62));
  const amountOffset = size * 0.92 - pt(13);
  const gap = pt(17);
  const cells = detailCells(rows);
  const labelLines = (label: string) => wrapPdfLabel(label, width, labelStyle().fontSize, true);
  // A tall billing address below a banner can push the due date off the page. Use the statement grid then.
  const partyLineCount =
    party.lines
      .filter(Boolean)
      .flatMap((line, i) => wrapPdfText(line, width, right.fontSize, i === 0)).length +
    (party.email ? wrapPdfText(party.email, width, SMALL_TEXT.fontSize).length : 0);
  const labelHeight = [amount, party, ...cells].reduce(
    (height, c) => height + pt(22) + (labelLines(c.label).length - 1) * META_LABEL_LEAD,
    0,
  );
  const valueHeight =
    amountOffset + pt(18) + (partyLineCount + cells.length - 1) * right.lineHeight;
  if (top - labelHeight - valueHeight - (1 + cells.length) * gap < 64) return false;
  let y = top;
  const cell = (label: string, tag: string, value: () => void) =>
    pdf.tag(tag, () => {
      for (const line of labelLines(label)) {
        pdf.drawText(line, 564, y, { ...labelStyle(), align: "right", maxWidth: width });
        y -= META_LABEL_LEAD;
      }
      y -= pt(22) - META_LABEL_LEAD;
      value();
      y -= gap;
    });
  cell(amount.label, "P", () => {
    y -= amountOffset;
    pdf.drawText(amount.value, 564, y, {
      fontSize: size,
      color: [0, 0, 0],
      align: "right",
      maxWidth: width,
    });
    y -= pt(18);
  });
  cell(party.label, "P", () => {
    for (const [i, line] of party.lines.filter(Boolean).entries())
      y = pdf.drawWrapped(line, 564, y, width, { ...right, bold: i === 0 });
    if (party.email) y = pdf.drawWrapped(party.email, 564, y, width, { ...right, ...SMALL_TEXT });
  });
  for (const c of cells) {
    cell(c.label, c.heading ? "H1" : "P", () => {
      pdf.drawText(c.value, 564, y, { ...BODY_TEXT, align: "right", maxWidth: width });
      y -= right.lineHeight;
    });
  }
  pdf.drawLine(edge, top + pt(14), edge, 64, pt(1), hexToRgb("#94a3b8"), [pt(1), pt(2.5)]);
  R.right = edge - pt(28);
  return true;
}

/**
 * The line-item table's columns: the description's left edge and width, and each number column's
 * right edge and width (with a gap between), so a long name wraps and a 999,999,999.99 amount
 * shrinks rather than running into the next column.
 */
const LINE_COLUMNS = {
  description: [48, 278],
  rate: [414, 82],
  qty: [476, 54],
  total: [564, 80],
} as const satisfies Record<string, readonly [number, number]>;

/** The same beside Modern's side column (R.right). */
function lineColumns(): Record<keyof typeof LINE_COLUMNS, readonly [number, number]> {
  if (R.right === 564) return LINE_COLUMNS;
  return {
    description: [48, R.right - 48 - 190],
    rate: [R.right - 114, 66],
    qty: [R.right - 74, 32],
    total: [R.right, 68],
  };
}

/** From a table's headings to its first row, and from a row's rule to the next row (baselines). */
const TABLE_HEADER_GAP = pt(41);
const TABLE_ROW_GAP = pt(26);

/** Line-item table header; also redrawn at the top of each continuation page. */
function drawLineTableHeader(pdf: PdfDocumentBuilder) {
  const th = { ...labelStyle(), tag: "TH", attrs: thScope("Column") };
  pdf.tag("TR", () => {
    const [x, maxWidth] = lineColumns().description;
    pdf.drawText(R.t("description"), x, pdf.y, { ...th, maxWidth });
    for (const [key, label] of [
      ["rate", "rate"],
      ["qty", "qty"],
      ["total", "lineTotal"],
    ] as const) {
      const [right, width] = lineColumns()[key];
      pdf.drawText(R.t(label), right, pdf.y, { ...th, align: "right", maxWidth: width });
    }
  });
  pdf.y -= TABLE_HEADER_GAP;
}

/** The rule under a table row whose last baseline was `last`, then the next row's baseline. */
function endTableRow(pdf: PdfDocumentBuilder, last: number) {
  pdf.y = last - pt(16);
  pdf.drawLine(48, pdf.y, R.right, pdf.y, pt(1), hexToRgb("#d8dee6"));
  pdf.y -= TABLE_ROW_GAP;
}

/** One line-item row; a row taller than a page continues on the next page instead of clipping. */
function drawLineItemRow(
  pdf: PdfDocumentBuilder,
  line: {
    name: string;
    description: string;
    qty: number;
    unitCost: number;
    amount: number;
  } & LineTaxNames,
  currency: string,
) {
  const layout = () => {
    const [descX, descWidth] = lineColumns().description;
    const wrapped = (text: string, style: { fontSize: number; color: PdfColor }, h: number) =>
      text
        ? wrapPdfText(text, descWidth, style.fontSize)
            .filter(Boolean)
            .map((t) => ({ ...style, text: t, h }))
        : [];
    const items = [
      ...wrapped(line.name, BODY_TEXT, 11.6),
      ...wrapped(line.description, { fontSize: pt(12.5), color: hexToRgb("#4b5563") }, 11.4),
      ...wrapped(lineTaxText(line), { fontSize: pt(11.5), color: MUTED_RGB }, 11.4),
    ];
    return { descX, descWidth, items };
  };
  let { descX, descWidth, items } = layout();
  // Room for the row, wrapped again when it starts a new page: in Modern those are wider.
  const makeRoom = (height: number) => {
    pdf.ensureSpace(height);
    ({ descX, descWidth, items } = layout());
  };
  const rowHeight = items.reduce((sum, item) => sum + item.h, 0) + pt(16);
  let last = pdf.y;
  const drawItems = (slice: typeof items) => {
    for (const { text, h, ...style } of slice) {
      pdf.drawText(text, descX, pdf.y, { ...style, maxWidth: descWidth });
      last = pdf.y;
      pdf.y -= h;
    }
  };
  const drawNumbers = (rowTop: number) => {
    for (const [key, text] of [
      ["rate", pdfRate(line.unitCost, currency)],
      ["qty", String(shownQty(line.qty))],
      ["total", pdfMoney(line.amount, currency)],
    ] as const) {
      const [right, maxWidth] = lineColumns()[key];
      pdf.drawText(text, right, rowTop, { ...BODY_TEXT, align: "right", maxWidth, tag: "TD" });
    }
  };
  // Usable height on a continuation page after the running title (22pt), table header and footer margin (64pt).
  if (rowHeight + 20 <= pdf.pageHeight - 130 - TABLE_HEADER_GAP) {
    makeRoom(rowHeight);
    const rowTop = pdf.y;
    last = rowTop;
    pdf.begin("TR");
    pdf.tag("TD", () => drawItems(items));
    drawNumbers(rowTop);
    pdf.end();
  } else {
    makeRoom(40);
    let idx = 0;
    let first = true;
    while (idx < items.length || first) {
      if (!first) pdf.newPage();
      const rowTop = pdf.y;
      let used = 0;
      const start = idx;
      while (idx < items.length && (idx === start || rowTop - used - items[idx].h >= 64)) {
        used += items[idx].h;
        idx += 1;
      }
      pdf.begin("TR");
      // A continued row has no numbers, so its text spans the table's four columns.
      pdf.tag(
        "TD",
        () => drawItems(items.slice(start, idx)),
        first ? undefined : { attrs: "<< /O /Table /ColSpan 4 >>" },
      );
      if (first) drawNumbers(rowTop);
      pdf.end();
      first = false;
    }
  }
  endTableRow(pdf, last);
}

/** The totals under a table, as on the sheet: labels on the left, amounts on the right. */
type TotalRow = {
  label: string;
  value: string;
  /** "total" has a thin rule above; "due" a double rule above, one below, and its label in the accent. */
  kind?: "total" | "due";
  /** Bold amount beside a regular label (a deposit). */
  boldValue?: boolean;
  color?: PdfColor;
};

function drawTotals(pdf: PdfDocumentBuilder, rows: TotalRow[]) {
  const rowPitch = pt(28);
  pdf.ensureSpace(rows.length * rowPitch + 55);
  const left = R.right - pt(340);
  pdf.y -= pt(37);
  pdf.begin("Table");
  for (const row of rows) {
    const bold = Boolean(row.kind);
    const boldValue = bold || row.boldValue;
    if (row.kind) {
      const rule = pdf.y + rowPitch - pt(15);
      pdf.drawLine(left, rule, R.right, rule, pt(1), RULE_RGB);
      if (row.kind === "due")
        pdf.drawLine(left, rule - pt(2), R.right, rule - pt(2), pt(1), RULE_RGB);
      pdf.y = rule - pt(row.kind === "due" ? 26 : 24);
    }
    const valueWidth = Math.min(110, pdfTextWidth(row.value, BODY_TEXT.fontSize, boldValue));
    const rowTop = pdf.y;
    pdf.begin("TR");
    pdf.begin("TH", { attrs: ROW_HEADER });
    const below = pdf.drawWrapped(row.label, left, rowTop, R.right - left - valueWidth - 10, {
      fontSize: BODY_TEXT.fontSize,
      lineHeight: 11.4,
      bold,
      color:
        row.kind === "due"
          ? labelStyle().color
          : row.kind === "total"
            ? INK_RGB
            : hexToRgb("#334155"),
    });
    pdf.end();
    pdf.drawText(row.value, R.right, rowTop, {
      ...BODY_TEXT,
      color: row.color ?? TEXT_RGB,
      bold: boldValue,
      align: "right",
      maxWidth: 110,
      tag: "TD",
    });
    pdf.end();
    pdf.y = below + 11.4 - rowPitch;
    if (row.kind === "due") {
      const rule = below + 11.4 - pt(13);
      pdf.drawLine(left, rule, R.right, rule, pt(1), RULE_RGB);
      pdf.y = rule - pt(23);
    }
  }
  pdf.end();
}

/** Text under a label (Notes, Terms), over the full width and across pages. */
function drawTextSection(pdf: PdfDocumentBuilder, heading: string, text: string) {
  const wrap = () => wrapPdfText(text, R.right - 54, FOOTER_TEXT.fontSize);
  pdf.ensureSpace(Math.min(wrap().length, 3) * FOOTER_TEXT.lineHeight + 24);
  const lines = wrap();
  pdf.drawText(heading, 48, pdf.y, { ...labelStyle(), tag: "H2" });
  pdf.y -= pt(22);
  pdf.tag("P", () => pdf.drawParagraph(lines, 48, FOOTER_TEXT));
  pdf.y -= pt(20);
}
const FOOTER_TEXT = { fontSize: pt(13), color: hexToRgb("#1f2937"), lineHeight: pt(20.15) };

/** Notes and terms under a rule: side by side as on the sheet, or stacked when they don't fit the page. */
function drawFooter(pdf: PdfDocumentBuilder, notes?: string | null, terms?: string | null) {
  const sections = [
    notes ? { heading: R.t("notes"), text: notes } : null,
    terms ? { heading: R.t("terms"), text: terms } : null,
  ].filter((s) => s !== null);
  if (!sections.length) return;
  const layout = () => {
    const width = (R.right - 48 - pt(22)) / 2;
    const columns = sections.map((s) => wrapPdfText(s.text, width, FOOTER_TEXT.fontSize));
    return { width, columns, lines: Math.max(...columns.map((c) => c.length)) };
  };
  pdf.ensureSpace(pt(69) + FOOTER_TEXT.lineHeight * Math.min(layout().lines, 3));
  const { width, columns, lines } = layout();
  pdf.y -= pt(17);
  pdf.drawLine(48, pdf.y, R.right, pdf.y, pt(1), BORDER_RGB);
  pdf.y -= pt(30);
  const height = lines * FOOTER_TEXT.lineHeight;
  if (sections.length === 1 || pdf.y - pt(22) - height < 64) {
    for (const s of sections) drawTextSection(pdf, s.heading, s.text);
    return;
  }
  const top = pdf.y;
  for (const [i, s] of sections.entries()) {
    const x = 48 + i * (width + pt(22));
    pdf.y = top;
    pdf.drawText(s.heading, x, pdf.y, { ...labelStyle(), maxWidth: width, tag: "H2" });
    pdf.y -= pt(22);
    pdf.tag("P", () => pdf.drawParagraph(columns[i], x, FOOTER_TEXT, width));
  }
  pdf.y = top - pt(22) - height;
}

/**
 * A proposal section: its rich text (src/shared/rich-text.ts) as headings, paragraphs, list items
 * and images. Inline formatting isn't drawn; images are fitted to the text width (and to a page).
 */
function drawRichTextSection(
  pdf: PdfDocumentBuilder,
  heading: string,
  content: string,
  images: Map<string, PdfImage> | null,
) {
  pdf.ensureSpace(60);
  pdf.drawRect(48, pdf.y, R.right - 48, pt(2), R.accent);
  pdf.y -= pt(28);
  const fontSize = pt(15);
  pdf.tag("H2", () => {
    for (const line of wrapPdfText(heading, R.right - 48, fontSize, true)) {
      pdf.ensureSpace(19);
      pdf.drawText(line, 48, pdf.y, {
        fontSize,
        bold: true,
        color: R.accent,
        maxWidth: R.right - 48,
      });
      pdf.y -= 19;
    }
  });
  drawRichTextBody(pdf, content, images, hexToRgb("#334155"));
  pdf.y -= pt(10);
}

/**
 * Rich text (src/shared/rich-text.ts) as headings, paragraphs, list items and images, tagged as H3,
 * P, L (LI → Lbl + LBody), BlockQuote and Figure.
 */
function drawRichTextBody(
  pdf: PdfDocumentBuilder,
  content: string,
  images: Map<string, PdfImage> | null,
  color: PdfColor = MUTED_RGB,
) {
  let inList = false;
  for (const block of richTextBlocks(content)) {
    if (block.kind === "listItem" && !inList) pdf.begin("L");
    else if (block.kind !== "listItem" && inList) pdf.end();
    inList = block.kind === "listItem";
    if (block.kind === "image") {
      const img = images?.get(block.fileId);
      if (!img) {
        // An image the PDF can't draw (a GIF, a WebP, a missing file) is never dropped silently:
        // a note stands in its place, with its alt text.
        const note = block.alt ? `${R.t("imageNotShown")}: ${block.alt}` : R.t("imageNotShown");
        pdf.tag("P", () =>
          pdf.drawParagraph(wrapPdfText(`[${note}]`, R.right - 54, 9), 48, {
            fontSize: 9,
            color,
            lineHeight: 12,
          }),
        );
        pdf.y -= 4;
        continue;
      }
      const scale = Math.min(1, (R.right - 48) / img.width, 420 / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      pdf.ensureSpace(h + 8);
      // An image without alt text is decorative (an artifact), as alt="" is in HTML.
      pdf.drawImage(img, 48, pdf.y - h + 8, w, h, block.alt);
      pdf.y -= h + 14;
      continue;
    }
    if (block.kind === "heading") {
      const lines = wrapPdfText(block.text, R.right - 54, 10.5, true);
      pdf.ensureSpace(lines.length * 14 + 4);
      pdf.tag("H3", () => {
        for (const line of lines) {
          pdf.drawText(line, 48, pdf.y, {
            fontSize: 10.5,
            bold: true,
            color: INK_RGB,
            maxWidth: R.right - 54,
          });
          pdf.y -= 14;
        }
      });
      pdf.y -= 2;
      continue;
    }
    if (block.kind === "listItem") {
      const indent = 48 + block.depth * 14;
      const lines = wrapPdfText(block.text, R.right - 54 - (indent - 48) - 14, 9);
      pdf.ensureSpace(12);
      pdf.tag("LI", () => {
        pdf.drawText(block.marker, indent, pdf.y, { fontSize: 9, color, tag: "Lbl" });
        pdf.tag("LBody", () =>
          pdf.drawParagraph(lines, indent + 14, { fontSize: 9, color, lineHeight: 12 }),
        );
      });
      pdf.y -= 2;
      continue;
    }
    const x = block.kind === "quote" ? 60 : 48;
    pdf.tag(block.kind === "quote" ? "BlockQuote" : "P", () =>
      pdf.drawParagraph(wrapPdfText(block.text, R.right - 54 - (x - 48), 9), x, {
        fontSize: 9,
        color,
        lineHeight: 12,
      }),
    );
    pdf.y -= 6;
  }
  if (inList) pdf.end();
  pdf.y -= 6;
}

const SCHEDULE_STATUS: Record<InstallmentStatus, DocumentStringKey> = {
  paid: "badgePaid",
  partial: "badgePartial",
  due: "badgeDue",
  overdue: "badgeOverdue",
};

/**
 * An invoice's payment schedule, one row per installment ("1 of 3", "Jan 15, 2027", "$500.00",
 * "Paid"), in the client's language. Empty without a schedule.
 */
function scheduleTextRows(
  db: DatabaseClient,
  inv: typeof invoices.$inferSelect,
  currency: string,
): string[][] {
  const schedule = invoiceSchedule(db, inv);
  if (!schedule) return [];
  const count = schedule.installments.length;
  return schedule.installments.map((i) => {
    const status = R.t(SCHEDULE_STATUS[i.status]);
    const left =
      i.paidMinor > 0 && i.dueMinor > 0
        ? ` (${fmtMoney(formatCurrencyMinor(i.dueMinor, currency), currency)} ${R.t("remaining").toLocaleLowerCase(R.locale)})`
        : "";
    return [
      R.t("installmentOf", { n: i.position, count }),
      fmtDate(i.dueDate),
      fmtMoney(formatCurrencyMinor(i.amountMinor, currency), currency),
      `${status}${left}`,
    ];
  });
}

/** Deposit requested on a document, if any: what Checkout charges for it (shared/deposit.ts). */
function depositOf(
  raw: Record<string, unknown>,
  total: number,
  currencyCode: string,
  lateFeeMinor = 0,
): { amount: number; percent: number } | null {
  const baseMinor = currencyMinor(total, currencyCode) - lateFeeMinor;
  const { percent, amountMinor } = requestedDepositMinor(raw, baseMinor, { currencyCode });
  if (amountMinor <= 0) return null;
  return { amount: Number(formatCurrencyMinor(amountMinor, currencyCode)), percent };
}

/** An estimate's deposit is requested; an invoice's is due, partially paid or paid (`paid` so far). */
function depositLabel(
  d: { amount: number; percent: number },
  paid?: number,
  currency?: string,
): string {
  const key =
    paid === undefined
      ? "depositRequested"
      : (
          {
            none: "depositRequested",
            due: "depositDue",
            partial: "depositPartiallyPaid",
            paid: "depositPaid",
          } as const
        )[depositProgress(currencyMinor(d.amount, currency), currencyMinor(paid, currency)).status];
  return `${R.t(key)}${d.percent > 0 ? ` (${d.percent}%)` : ""}`;
}

function discountRows(amount: number, percent: unknown, currency: string): TotalRow[] {
  if (amount <= 0) return [];
  return [
    {
      label: discountLabel(R.t, percent as Parameters<typeof discountLabel>[1]),
      value: `-${pdfMoney(amount, currency)}`,
      color: hexToRgb("#dc2626"),
    },
  ];
}

function taxRows(
  total: number,
  lines: TaxedLine[],
  currency: string,
  sender: SenderInfo,
): TotalRow[] {
  if (total <= 0) return [];
  return taxGroups(lines, currency, sender.taxNumbers).map((tax) => ({
    label: tax.label,
    value: pdfMoney(tax.amount, currency),
  }));
}

function scheduleHeaders() {
  return [R.t("installment"), R.t("dueDate"), R.t("amount"), R.t("status")];
}

/** The payment schedule under the totals: installment, due date, amount and status. */
function drawSchedule(pdf: PdfDocumentBuilder, rows: string[][]) {
  if (!rows.length) return;
  const width = R.right - 48;
  const columns = [0, 112, 232, 352].map((x) => 48 + (x * width) / 516);
  const row = (cells: string[], style: Parameters<PdfDocumentBuilder["drawText"]>[3]) =>
    pdf.tag("TR", () => {
      for (const [i, text] of cells.entries()) {
        const maxWidth = (columns[i + 1] ?? R.right + 12) - columns[i] - 12;
        pdf.drawText(text, columns[i], pdf.y, { ...style, maxWidth });
      }
    });
  pdf.ensureSpace(90);
  pdf.y -= pt(15);
  pdf.drawText(R.t("paymentSchedule"), 48, pdf.y, { ...labelStyle(), tag: "H2" });
  pdf.y -= pt(33);
  const header = () => {
    // The sheet uses ui-paper-table, whose headings keep the accent and case in every template.
    row(scheduleHeaders(), {
      fontSize: pt(12.5),
      color: R.accent,
      tag: "TH",
      attrs: thScope("Column"),
    });
    pdf.y -= TABLE_HEADER_GAP;
  };
  pdf.begin("Table");
  header();
  pdf.tableHeader = header;
  for (const cells of rows) {
    pdf.ensureSpace(pt(16));
    row(cells, { ...BODY_TEXT, tag: "TD" });
    endTableRow(pdf, pdf.y);
  }
  pdf.tableHeader = null;
  pdf.end();
}

/** Valid-until date of an estimate, from whichever field the document was saved with. */
function estimateValidUntil(raw: Record<string, unknown>): string {
  const v = raw.dueDate ?? raw.due_date ?? raw.expiryDate ?? raw.expiry_date ?? raw.validUntil;
  return typeof v === "string" ? v : "";
}

/** Proposal sections (array of {title, content}, or the legacy {overview, scope, timeline} object). */
export function proposalSectionsOf(
  raw: Record<string, unknown>,
): Array<{ title: string; content: string; type?: string }> {
  const src = raw.proposalSections ?? raw.proposal_sections;
  if (Array.isArray(src)) {
    return (
      src
        .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
        // The type is kept so proposalSectionTitle can translate a default title.
        .map((x) => ({
          title: String(x.title ?? ""),
          content: String(x.content ?? ""),
          type: typeof x.type === "string" ? x.type : undefined,
        }))
        .filter((x) => x.title.trim() || x.content.trim())
    );
  }
  if (src && typeof src === "object") {
    const titles: Record<string, string> = {
      overview: "Overview",
      scope: "Scope",
      timeline: "Timeline",
    };
    return Object.entries(src as Record<string, unknown>)
      .filter(([, v]) => typeof v === "string" && v.trim())
      .map(([k, v]) => ({ title: titles[k] ?? k, content: String(v), type: k }));
  }
  return [];
}

function isProposalRaw(raw: Record<string, unknown>): boolean {
  return raw.documentType === "proposal" || raw.type === "proposal" || Boolean(raw.rich_proposal);
}

function renderInvoicePdfBuffer(
  db: DatabaseClient,
  sourceId: string,
  options: PdfOptions = {},
): Buffer | null {
  const inv = findInvoice(db, sourceId);
  if (!inv) return null;

  const effectiveSourceId = inv.sourceId;
  const sender = withImages(withDocumentAccent(getSenderInfo(db), inv.rawJson), options);
  const client = inv.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, inv.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, effectiveSourceId))
    .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
    .all();

  const rawObj = (typeof inv.rawJson === "object" && inv.rawJson ? inv.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = inv.currencyCode || sender.currency;
  const subtotal = sumMoneyRows(
    lines.map((l) => l.amount),
    currency,
  );
  const discountTotal = Math.abs(num(inv.discountTotal));
  const taxTotal = sumMoneyRows(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const totalAmount = num(inv.amount ?? subtotal - discountTotal + taxTotal);
  const paidAmount = num(inv.paidAmount ?? totalAmount - num(inv.outstanding));
  const paidSplit = splitInvoicePayments(paidAmount, totalAmount, currency);
  const outstandingAmount = num(inv.outstanding ?? Math.max(0, totalAmount - paidAmount));

  const clientOrg = inv.organization || client?.organization || "";
  const clientPerson = [inv.firstName || client?.firstName, inv.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const billedToLines = addressLines(documentAddress(inv, client), R.locale);
  const clientTaxId = clientTaxIdLine(inv, client);

  const pdf = startPdf(sender);
  const docNo = R.t("invoiceNo", { number: inv.invoiceNumber || inv.sourceId });
  drawSenderHeader(pdf, sender, docNo);
  pdf.runningTitle = docNo;

  const party = {
    label: R.t("billedTo"),
    lines: [clientOrg, clientPerson, ...billedToLines, clientTaxId, client?.phone ?? ""],
    email: client?.email,
  };
  const terms = paymentTermsText(inv);
  drawDetails(
    pdf,
    party,
    [
      [
        { label: R.t("dateOfIssue"), value: fmtDate(inv.createDate) },
        { label: R.t("invoiceNumber"), value: inv.invoiceNumber || inv.sourceId, heading: true },
      ],
      [
        { label: R.t("dueDate"), value: fmtDate(inv.dueDate || inv.createDate) },
        inv.poNumber ? { label: R.t("poNumber"), value: inv.poNumber } : null,
      ],
      [terms ? { label: R.t("paymentTermsLabel"), value: terms } : null, null],
    ],
    {
      label: `${R.t("amountDue")} (${currency})`,
      value: pdfMoney(outstandingAmount, currency),
    },
  );

  drawDivider(pdf);

  // Table header
  pdf.begin("Table");
  drawLineTableHeader(pdf);
  pdf.tableHeader = drawLineTableHeader;

  // Line items
  for (const line of lines) {
    drawLineItemRow(pdf, line, currency);
  }
  pdf.tableHeader = null;
  pdf.end();

  const deposit = depositOf(
    rawObj,
    totalAmount,
    currency,
    invoiceLateFeeMinor(db, effectiveSourceId),
  );
  drawTotals(pdf, [
    { label: R.t("subtotal"), value: pdfMoney(subtotal, currency) },
    ...discountRows(discountTotal, inv.discountValue, currency),
    ...taxRows(taxTotal, lines, currency, sender),
    { label: R.t("total"), value: pdfMoney(totalAmount, currency), kind: "total" },
    { label: R.t("amountPaid"), value: pdfMoney(paidSplit.applied, currency) },
    // Paid above the total became the client's credit (FreshBooks shows the total as paid).
    ...(paidSplit.overpaid > 0
      ? [
          {
            label: R.t("overpaid"),
            value: pdfMoney(paidSplit.overpaid, currency),
            color: hexToRgb("#b45309"),
          },
        ]
      : []),
    {
      label: `${R.t("amountDue")} (${currency})`,
      value: pdfMoney(outstandingAmount, currency),
      kind: "due",
    },
    ...(deposit
      ? [
          {
            label: depositLabel(deposit, paidAmount, currency),
            value: pdfMoney(deposit.amount, currency),
            boldValue: true,
          },
        ]
      : []),
  ]);

  // Payment schedule, then Notes & Terms
  drawSchedule(pdf, scheduleTextRows(db, inv, currency));
  drawFooter(pdf, inv.notes, inv.terms);

  return pdf.toBuffer();
}

function renderEstimatePdfBuffer(
  db: DatabaseClient,
  sourceId: string,
  options: PdfOptions = {},
): Buffer | null {
  const est = findEstimate(db, sourceId);
  if (!est) return null;

  const effectiveSourceId = est.sourceId;
  const sender = withImages(withDocumentAccent(getSenderInfo(db), est.rawJson), options);
  const client = est.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, est.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(estimateLines)
    .where(eq(estimateLines.estimateSourceId, effectiveSourceId))
    .orderBy(asc(estimateLines.position), asc(estimateLines.id))
    .all();

  const rawObj = (typeof est.rawJson === "object" && est.rawJson ? est.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = est.currencyCode || sender.currency;
  const subtotal = sumMoneyRows(
    lines.map((l) => l.amount),
    currency,
  );
  const discountTotal = Math.abs(num(est.discountTotal));
  const taxTotal = sumMoneyRows(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const totalAmount = num(est.amount ?? subtotal - discountTotal + taxTotal);

  const clientOrg = est.organization || client?.organization || "";
  const clientPerson = [est.firstName || client?.firstName, est.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const billedToLines = addressLines(documentAddress(est, client), R.locale);

  const isProposal = isProposalRaw(rawObj);
  const docNo = R.t(isProposal ? "proposalNo" : "estimateNo", {
    number: est.estimateNumber || est.sourceId,
  });
  const numberLabel = R.t(isProposal ? "proposalNumber" : "estimateNumber");
  const totalLabel = R.t(isProposal ? "proposalTotal" : "estimateTotal");
  const validUntil = estimateValidUntil(rawObj);
  const pdf = startPdf(sender);
  drawSenderHeader(pdf, sender, docNo);
  pdf.runningTitle = docNo;

  const party = {
    label: R.t("preparedFor"),
    lines: [
      clientOrg,
      clientPerson,
      ...billedToLines,
      clientTaxIdLine(est, client),
      client?.phone ?? "",
    ],
    email: client?.email,
  };
  drawDetails(
    pdf,
    party,
    [
      [
        { label: R.t("dateOfIssue"), value: fmtDate(est.createDate) },
        { label: numberLabel, value: est.estimateNumber || est.sourceId, heading: true },
      ],
      [
        validUntil ? { label: R.t("validUntil"), value: fmtDate(validUntil) } : null,
        est.poNumber ? { label: R.t("poNumber"), value: est.poNumber } : null,
      ],
    ],
    { label: `${totalLabel} (${currency})`, value: pdfMoney(totalAmount, currency) },
  );

  for (const section of proposalSectionsOf(rawObj)) {
    drawRichTextSection(
      pdf,
      proposalSectionTitle(section, R.t),
      section.content,
      options.proposalImages ?? null,
    );
  }
  drawDivider(pdf);

  pdf.begin("Table");
  drawLineTableHeader(pdf);
  pdf.tableHeader = drawLineTableHeader;

  for (const line of lines) {
    drawLineItemRow(pdf, line, currency);
  }
  pdf.tableHeader = null;
  pdf.end();

  const estDeposit = depositOf(rawObj, totalAmount, currency);
  drawTotals(pdf, [
    { label: R.t("subtotal"), value: pdfMoney(subtotal, currency) },
    ...discountRows(discountTotal, est.discountValue, currency),
    ...taxRows(taxTotal, lines, currency, sender),
    { label: R.t("total"), value: pdfMoney(totalAmount, currency), kind: "total" },
    { label: `${totalLabel} (${currency})`, value: pdfMoney(totalAmount, currency), kind: "due" },
    ...(estDeposit
      ? [
          {
            label: depositLabel(estDeposit),
            value: pdfMoney(estDeposit.amount, currency),
            boldValue: true,
          },
        ]
      : []),
  ]);
  drawFooter(pdf, est.notes, est.terms);

  return pdf.toBuffer();
}

function renderClientStatementPdfBuffer(
  db: DatabaseClient,
  clientSourceId: string,
  opts?: StatementOptions,
  options: PdfOptions = {},
): Buffer | null {
  const client = findClient(db, clientSourceId);
  if (!client) return null;

  const effectiveClientId = client.sourceId;
  const sender = withImages(getSenderInfo(db), options);
  applyClientLanguage(sender, client);
  const [st, ...others] = loadClientStatements(
    db,
    effectiveClientId,
    client.currencyCode || sender.currency,
    opts,
  );
  // The statement's currency: the client's, or the one the Currency filter chose (#968).
  const currency = st.currency;
  const L = statementLabelsFor(R.t);
  // Minor units of the statement's currency: cents, or fils for KWD (#481).
  const fromMinorNum = (m: number, cur: string) => Number(formatCurrencyMinor(m, cur));
  const totalInvoiced = fromMinorNum(st.invoicedMinor, st.currency);
  const totalPaid = fromMinorNum(st.paidMinor, st.currency);
  const balanceDue = fromMinorNum(st.closingMinor, st.currency);
  const periodText = statementPeriodText(st);
  const clientName =
    client.organization ||
    [client.firstName, client.lastName].filter(Boolean).join(" ") ||
    client.sourceId;

  const pdf = startPdf(sender);
  drawSenderHeader(pdf, sender, R.t("statementOfAccount"), { heading: true });
  pdf.runningTitle = R.t("statementOfAccount");

  const party = {
    label: R.t("statementFor"),
    lines: [clientName, ...addressLines(clientAddress(client), R.locale)],
  };
  drawDetails(
    pdf,
    party,
    [
      [
        { label: R.t("statementDate"), value: fmtDate(todayISO(sender.timezone)) },
        { label: R.t("totalInvoiced"), value: pdfMoney(totalInvoiced, currency) },
      ],
      [
        periodText ? { label: R.t("period"), value: periodText, fontSize: 9 } : null,
        { label: R.t("totalPaid"), value: pdfMoney(totalPaid, currency) },
      ],
      [
        null,
        st.refundedMinor !== 0
          ? {
              label: R.t("totalRefunds"),
              value: pdfMoney(fromMinorNum(st.refundedMinor, currency), currency),
            }
          : null,
      ],
    ],
    { label: `${R.t("balanceDue")} (${currency})`, value: pdfMoney(balanceDue, currency) },
    { sideColumn: false },
  );
  drawDivider(pdf);

  // One currency's rows and balance: the client's own currency, then each other one.
  const drawSection = (x: ClientStatement) => {
    const th = {
      ...labelStyle(),
      tag: "TH",
      attrs: thScope("Column"),
    };
    // Each column's edge (left for date and document, right for the amounts) and width, 8pt apart.
    const col = {
      date: [48, 64],
      document: [118, 128],
      due: [254, 66],
      amount: [410, 82],
      payment: [485, 67],
      balance: [564, 71],
    } as const;
    pdf.begin("Table");
    pdf.tag("TR", () => {
      pdf.drawText(R.t("date"), col.date[0], pdf.y, { ...th, maxWidth: col.date[1] });
      pdf.drawText(R.t("document"), col.document[0], pdf.y, {
        ...th,
        maxWidth: col.document[1],
      });
      pdf.drawText(R.t("invoiceDue"), col.due[0], pdf.y, {
        ...th,
        maxWidth: col.due[1],
      });
      for (const key of ["amount", "payment", "balance"] as const) {
        pdf.drawText(R.t(key), col[key][0], pdf.y, {
          ...th,
          align: "right",
          maxWidth: col[key][1],
        });
      }
    });
    pdf.y -= TABLE_HEADER_GAP;

    const drawRow = (
      date: string,
      label: string,
      charge: string,
      credit: string,
      balance: number,
      due = "",
    ) => {
      pdf.ensureSpace(26);
      pdf.tag("TR", () => {
        pdf.drawText(date, col.date[0], pdf.y, {
          ...BODY_TEXT,
          maxWidth: col.date[1],
          tag: "TD",
        });
        // By grapheme, so a letter keeps its vowel signs and an emoji isn't cut in half.
        const shown = Array.from(new Intl.Segmenter().segment(label), (g) => g.segment);
        pdf.drawText(shown.slice(0, 40).join(""), col.document[0], pdf.y, {
          ...BODY_TEXT,
          maxWidth: col.document[1],
          tag: "TD",
        });
        pdf.drawText(due, col.due[0], pdf.y, {
          ...BODY_TEXT,
          maxWidth: col.due[1],
          tag: "TD",
        });
        pdf.drawText(charge, col.amount[0], pdf.y, {
          ...BODY_TEXT,
          align: "right",
          maxWidth: col.amount[1],
          tag: "TD",
        });
        pdf.drawText(credit, col.payment[0], pdf.y, {
          ...BODY_TEXT,
          align: "right",
          maxWidth: col.payment[1],
          tag: "TD",
        });
        pdf.drawText(pdfMoney(balance, x.currency), col.balance[0], pdf.y, {
          ...BODY_TEXT,
          align: "right",
          maxWidth: col.balance[1],
          tag: "TD",
        });
      });
      endTableRow(pdf, pdf.y);
    };
    if (x.start) {
      drawRow(
        fmtDate(x.start),
        R.t("openingBalance"),
        "",
        "",
        fromMinorNum(x.openingMinor, x.currency),
      );
    }
    if (x.rows.length === 0) {
      pdf.ensureSpace(26);
      pdf.tag("TR", () =>
        pdf.drawText(R.t("noActivity"), 48, pdf.y, {
          fontSize: 9.5,
          color: MUTED_RGB,
          tag: "TD",
          attrs: "<< /O /Table /ColSpan 6 >>",
        }),
      );
      pdf.y -= 19;
    }
    for (const r of x.rows) {
      drawRow(
        fmtDate(r.date),
        statementRowLabel(r, L),
        r.chargeMinor > 0 ? pdfMoney(fromMinorNum(r.chargeMinor, x.currency), x.currency) : "-",
        r.creditMinor > 0
          ? pdfMoney(fromMinorNum(r.creditMinor, x.currency), x.currency)
          : r.infoMinor > 0
            ? `(${pdfMoney(fromMinorNum(r.infoMinor, x.currency), x.currency)})`
            : "-",
        fromMinorNum(r.balanceMinor, x.currency),
        r.dueDate ? fmtDate(r.dueDate) : "",
      );
    }

    pdf.end();

    const money = (minor: number) => pdfMoney(fromMinorNum(minor, x.currency), x.currency);
    drawTotals(pdf, [
      ...(x.start ? [{ label: R.t("openingBalance"), value: money(x.openingMinor) }] : []),
      { label: R.t("totalInvoiced"), value: money(x.invoicedMinor) },
      { label: R.t("totalPaymentsReceived"), value: money(x.paidMinor) },
      ...(x.refundedMinor !== 0
        ? [{ label: R.t("totalRefunds"), value: money(x.refundedMinor) }]
        : []),
      ...(x.creditedMinor !== 0
        ? [{ label: R.t("creditsIssued"), value: money(x.creditedMinor) }]
        : []),
      { label: `${R.t("balanceDue")} (${x.currency})`, value: money(x.closingMinor), kind: "due" },
      ...(x.creditBalanceMinor !== 0
        ? [
            {
              label: `${R.t("creditBalance")} (${x.currency})`,
              value: money(x.creditBalanceMinor),
            },
          ]
        : []),
    ]);
  };
  drawSection(st);
  for (const o of others) {
    pdf.ensureSpace(120);
    pdf.drawText(
      `${R.t("statementOfAccount")} (${o.currency}): ${R.t("balanceDue")} ${pdfMoney(fromMinorNum(o.closingMinor, o.currency), o.currency)}`,
      48,
      pdf.y,
      { fontSize: 11, bold: true, color: INK_RGB, tag: "H2" },
    );
    pdf.y -= 20;
    drawSection(o);
  }

  if (sender.taxNumber) {
    pdf.tag("P", () => {
      pdf.drawText(R.t("taxRegistration"), 48, pdf.y, labelStyle());
      pdf.y -= 13;
      pdf.drawText(`${sender.taxName || R.t("tax")} # ${sender.taxNumber}`, 48, pdf.y, {
        fontSize: 9,
        color: MUTED_RGB,
      });
    });
  }

  return pdf.toBuffer();
}

/** The invoice (or credit note) as a binary PDF, or null when there is no such invoice. */
/** A report as the Send… email attaches it (#962): the report page's table, on paper. */
export type ReportPdfInput = ReportTable & {
  currency: string;
  subtitle?: string;
  dateRangeLabel?: string;
  footnotes?: string[];
  summaryCards?: Array<{
    label: string;
    value: string | number;
    isMoney?: boolean;
    currency?: string;
  }>;
};

/** `text` cut to fit `width` at `fontSize`, with an ellipsis when it was cut. */
function fitPdfText(text: string, width: number, fontSize: number, bold = false): string {
  if (pdfTextWidth(text, fontSize, bold) <= width) return text;
  // Shaped text is cut between graphemes, so a letter keeps its vowel signs.
  const units = hasShapedText(text)
    ? Array.from(new Intl.Segmenter().segment(text), (g) => g.segment)
    : text.split("");
  const cut = (n: number) => `${units.slice(0, n).join("")}…`;
  let lo = 0;
  let hi = units.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (pdfTextWidth(cut(mid), fontSize, bold) <= width) lo = mid;
    else hi = mid - 1;
  }
  return cut(lo);
}

function renderReportPdfBuffer(db: DatabaseClient, report: ReportPdfInput): Buffer | null {
  const sender = getSenderInfo(db);
  const pdf = startPdf(sender);
  // More than five columns (12 months and a total, a comparison) print landscape, like the
  // report page's own print (#962).
  const n = Math.max(1, report.columns.length);
  const landscape = n > 5;
  if (landscape) {
    pdf.pageWidth = 792;
    pdf.pageHeight = 612;
  }
  const left = 48;
  const usable = pdf.pageWidth - 96;
  const right = left + usable;
  R.accent = hexToRgb(sender.primaryColor);
  const company = report.companyName || sender.companyName;
  pdf.title = company ? `${report.title} — ${company}` : report.title;
  pdf.runningTitle = report.title;
  // Each row in its own currency's decimals (All Currencies, #969): 3 for KWD, 2 for USD.
  const numberFormats = new Map<string, Intl.NumberFormat>();
  const numberFormatFor = (currency: string): Intl.NumberFormat => {
    let format = numberFormats.get(currency);
    if (!format) {
      const decimals = Math.max(2, moneyFractionDigits(currency).maximumFractionDigits);
      format = new Intl.NumberFormat(R.locale || "en-US", {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });
      numberFormats.set(currency, format);
    }
    return format;
  };
  const countFormat = new Intl.NumberFormat(R.locale || "en-US", { maximumFractionDigits: 2 });
  const cellText = (
    cell: string | number | undefined,
    num: boolean,
    currency: string = report.currency,
    hours = false,
  ): string => {
    if (cell === "" || cell === null || cell === undefined) return "";
    // Hours read "8.02h", as on screen, whatever the currency's decimals (#974).
    if (hours && typeof cell === "number") return `${cell.toFixed(2)}h`;
    if (num && typeof cell === "number") return numberFormatFor(currency).format(cell);
    const s = String(cell);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? fmtDate(s) : s;
  };

  pdf.y = pdf.pageHeight - 48;
  pdf.drawText(report.title, left, pdf.y, { fontSize: 18, bold: true, color: R.accent, tag: "H1" });
  pdf.y -= 18;
  for (const line of [company, report.subtitle, report.dateRangeLabel]) {
    if (!line) continue;
    pdf.drawText(fitPdfText(line, usable, 9.5), left, pdf.y, { fontSize: 9.5, color: MUTED_RGB });
    pdf.y -= 13;
  }
  pdf.y -= 6;

  // The Summary figures, two to a line. Counts stay whole numbers ("Active Clients: 3").
  const cards = report.summaryCards ?? [];
  const half = usable / 2;
  for (let i = 0; i < cards.length; i += 2) {
    pdf.ensureSpace(16);
    for (const [j, card] of cards.slice(i, i + 2).entries()) {
      const value =
        card.isMoney && card.value !== "" && Number.isFinite(Number(card.value))
          ? pdfMoney(card.value, card.currency ?? report.currency)
          : typeof card.value === "number"
            ? countFormat.format(card.value)
            : cellText(card.value, false);
      pdf.drawText(fitPdfText(`${card.label}: ${value}`, half - 16, 9), left + j * half, pdf.y, {
        fontSize: 9,
        color: INK_RGB,
      });
    }
    pdf.y -= 14;
  }
  if (cards.length) pdf.y -= 6;
  pdf.drawRect(left, pdf.y, usable, 2, R.accent);
  pdf.y -= 16;

  // Column widths: each column as wide as its widest value (per point of font size), the label
  // and text columns capped so a long name is cut rather than squeezing the numbers. The font
  // shrinks until every number fits whole.
  const PAD = 8;
  const natural = report.columns.map((col, i) => {
    const num = i > 0 && Boolean(col.num);
    let w = pdfTextWidth(col.label, 1, true);
    for (const row of report.rows) {
      const strong = row.kind !== "line" && row.kind !== undefined;
      const text =
        i === 0
          ? cellText(row.label, false)
          : cellText(row.cells[i - 1], num, row.currency ?? report.currency, Boolean(col.hours));
      const indent = i === 0 ? (row.indentLevel ?? (row.indent ? 1 : 0)) * 1.4 : 0;
      w = Math.max(w, pdfTextWidth(text, 1, strong) + indent);
    }
    return num ? w : Math.min(w, i === 0 ? 22 : 20);
  });
  const baseSize = landscape ? 8 : 8.5;
  let size = baseSize;
  const needed = (sz: number) => natural.reduce((sum, w) => sum + w * sz + PAD, 0);
  while (size > 6 && needed(size) > usable) size = Math.round((size - 0.25) * 100) / 100;
  // Room left over goes to the label column, so names are cut as little as possible.
  const widths = natural.map((w) => w * size + PAD);
  const spare = usable - widths.reduce((a, b) => a + b, 0);
  if (spare > 0) widths[0] += spare;
  // Still too wide at the smallest size (seven-figure amounts in every month): the label column,
  // whose names are cut to fit anyway, gives up the difference so the last columns stay on the page.
  else widths[0] = Math.max(widths[0] + spare, Math.min(widths[0], 8 * size + PAD));
  const xs: number[] = [];
  widths.reduce((x, w, i) => ((xs[i] = x), x + w), left);
  const lineH = Math.max(10, size * 1.75);
  const indentStep = size * 1.2;

  const drawHeader = (p: PdfDocumentBuilder) => {
    p.tag("TR", () => {
      report.columns.forEach((col, i) => {
        const num = i > 0 && Boolean(col.num);
        // A hair of slack: the column was sized to this label, and rounding mustn't cut it (#974).
        const w = widths[i] - PAD + 0.01;
        p.drawText(fitPdfText(col.label, w, size, true), num ? xs[i] + widths[i] - 4 : xs[i], p.y, {
          fontSize: size,
          bold: true,
          color: R.accent,
          align: num ? "right" : "left",
          tag: "TH",
          attrs: thScope("Column"),
        });
      });
    });
    p.y -= 6;
    p.drawLine(left, p.y, right, p.y, 1.2, R.accent);
    p.y -= lineH - 2;
  };
  pdf.begin("Table");
  drawHeader(pdf);
  pdf.tableHeader = drawHeader;
  for (const row of report.rows) {
    const strong = row.kind === "section" || row.kind === "subtotal" || row.kind === "total";
    if (row.kind === "section") pdf.y -= 4;
    pdf.ensureSpace(lineH + 4);
    if (row.kind === "subtotal" || row.kind === "total") {
      pdf.drawLine(left, pdf.y + lineH - 4, right, pdf.y + lineH - 4, 0.6, MUTED_RGB);
    }
    const indent = (row.indentLevel ?? (row.indent ? 1 : 0)) * indentStep;
    pdf.tag("TR", () => {
      pdf.drawText(
        fitPdfText(cellText(row.label, false), widths[0] - PAD - indent, size, strong),
        left + indent,
        pdf.y,
        {
          fontSize: size,
          bold: strong,
          color: INK_RGB,
          tag: row.kind === "subtotal" || row.kind === "total" ? "TH" : "TD",
          ...(row.kind === "subtotal" || row.kind === "total" ? { attrs: ROW_HEADER } : {}),
        },
      );
      for (let i = 1; i < n; i++) {
        const num = Boolean(report.columns[i]?.num);
        const raw = cellText(
          row.cells[i - 1],
          num,
          row.currency ?? report.currency,
          Boolean(report.columns[i]?.hours),
        );
        // Numbers are never cut: their column is as wide as the widest one.
        const text = num ? raw : fitPdfText(raw, widths[i] - PAD, size, strong);
        pdf.drawText(text, num ? xs[i] + widths[i] - 4 : xs[i], pdf.y, {
          fontSize: size,
          bold: strong,
          color: INK_RGB,
          align: num ? "right" : "left",
          maxWidth: widths[i] - PAD + 0.5,
          tag: "TD",
        });
      }
    });
    pdf.y -= lineH;
  }
  pdf.tableHeader = null;
  pdf.end();

  const notes = report.footnotes ?? [];
  if (notes.length) {
    pdf.y -= 10;
    for (const note of notes)
      pdf.drawParagraph(wrapPdfText(note, usable, 8), left, {
        fontSize: 8,
        color: MUTED_RGB,
        lineHeight: 11,
      });
  }
  return pdf.toBuffer();
}

export const generateReportPdfBuffer = withPdfFonts(renderReportPdfBuffer);

export const generateInvoicePdfBuffer = withPdfFonts(renderInvoicePdfBuffer);
/** The estimate (or proposal) as a binary PDF, or null when there is no such estimate. */
export const generateEstimatePdfBuffer = withPdfFonts(renderEstimatePdfBuffer);
/** The client's statement of account as a binary PDF, or null when there is no such client. */
export const generateClientStatementPdfBuffer = withPdfFonts(renderClientStatementPdfBuffer);

// ---------------------------------------------------------------------------
// Agreements (#361): the agreement, its signatures and an audit trail page
// ---------------------------------------------------------------------------

export type AgreementPdfSignature = {
  name: string;
  email?: string | null;
  /** When they signed (ISO), or null when they haven't. */
  signedAt: string | null;
  type: "typed" | "drawn" | null;
  text: string | null;
  /** The drawn signature, decoded (parsePng). */
  image: PdfImage | null;
};

export type AgreementPdfInput = {
  sourceId: string;
  number: string;
  title: string;
  /** The frozen, sanitised HTML every signer saw. */
  contentHtml: string;
  /** SHA-256 of the content (agreementHashInput), hex. */
  contentHash: string | null;
  /** The document language (the client's). */
  language: string | null;
  clientName: string | null;
  effectiveDate: string | null;
  signers: AgreementPdfSignature[];
  countersign: AgreementPdfSignature | null;
  /** The audit trail, oldest first. Times are ISO (UTC). */
  events: Array<{ at: string; text: string; details: string }>;
  /** The PNG and JPEG images the text shows, decoded, by file id (#409). */
  images?: Map<string, PdfImage> | null;
};

/** A date as the agreement text writes it ("January 1, 2027", "1 janvier 2027"), in the document's locale. */
function fmtLongDate(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr);
  if (!m) return dateStr;
  try {
    return new Intl.DateTimeFormat(R.locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
  } catch {
    return dateStr.slice(0, 10);
  }
}

/** An ISO time as "YYYY-MM-DD HH:MM:SS" in UTC, for the audit trail. */
function utcStamp(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(0, 19).replace("T", " ");
}

function renderAgreementPdfBuffer(
  db: DatabaseClient,
  input: AgreementPdfInput,
  options: PdfOptions = {},
): Buffer | null {
  const sender = withImages(getSenderInfo(db), options);
  applyClientLanguage(sender, { language: input.language });
  const at = agreementTranslator(input.language);
  const pdf = startPdf(sender);
  drawSenderHeader(pdf, sender, at("agreement"), { heading: true });
  pdf.runningTitle = at("agreementNo", { number: input.number });
  pdf.title = `${input.title} — ${pdf.runningTitle}`;

  pdf.tag("H2", () => {
    for (const line of wrapPdfText(input.title, 516, 16, true)) {
      pdf.ensureSpace(20);
      pdf.drawText(line, 48, pdf.y, { fontSize: 16, bold: true, color: INK_RGB, maxWidth: 516 });
      pdf.y -= 20;
    }
  });
  const facts = [
    at("agreementNo", { number: input.number }),
    input.clientName ? at("labelValue", { label: at("preparedFor"), value: input.clientName }) : "",
    input.effectiveDate
      ? at("labelValue", { label: at("effectiveDate"), value: fmtLongDate(input.effectiveDate) })
      : "",
  ].filter(Boolean);
  for (const fact of facts) {
    pdf.y = pdf.drawWrapped(fact, 48, pdf.y, 516, {
      fontSize: 9.5,
      lineHeight: 13,
      color: MUTED_RGB,
    });
  }
  pdf.y -= 4;
  pdf.drawLine(48, pdf.y, 564, pdf.y, 0.75, BORDER_RGB);
  pdf.y -= 18;

  drawRichTextBody(pdf, input.contentHtml, input.images ?? null);

  // Signatures: each signer, then the business's countersignature.
  pdf.y -= 8;
  pdf.ensureSpace(110);
  pdf.drawText(at("signatures").toLocaleUpperCase(R.locale), 48, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: R.accent,
    tag: "H2",
  });
  pdf.y -= 18;
  const blocks = [
    ...input.signers.map((s) => ({ s, label: "" })),
    ...(input.countersign
      ? [{ s: input.countersign, label: at("countersignedBy", { business: sender.companyName }) }]
      : []),
  ];
  for (const { s, label } of blocks) {
    pdf.ensureSpace(96);
    pdf.begin("Div");
    const top = pdf.y;
    if (label) {
      pdf.drawText(label, 48, top, { fontSize: 8.5, color: MUTED_RGB });
      pdf.y -= 12;
    }
    const lineY = pdf.y - 46;
    if (s.signedAt && s.type === "drawn" && s.image) {
      const scale = Math.min(220 / s.image.width, 44 / s.image.height);
      pdf.drawImage(
        s.image,
        48,
        lineY + 2,
        s.image.width * scale,
        s.image.height * scale,
        `${s.name}: ${at("signedOn", { date: `${utcStamp(s.signedAt)} UTC` })}`,
      );
    } else if (s.signedAt && s.text) {
      pdf.drawText(s.text, 52, lineY + 8, { fontSize: 18, color: INK_RGB, maxWidth: 260 });
    }
    pdf.drawLine(48, lineY, 300, lineY, 0.75, INK_RGB);
    pdf.y = lineY - 13;
    pdf.y = pdf.drawWrapped(s.name, 48, pdf.y, 516, {
      fontSize: 10,
      lineHeight: 12,
      bold: true,
      color: INK_RGB,
    });
    const meta = [
      s.email ?? "",
      s.signedAt ? at("signedOn", { date: `${utcStamp(s.signedAt)} UTC` }) : at("notSigned"),
    ].filter(Boolean);
    pdf.y = pdf.drawWrapped(meta.join("  ·  "), 48, pdf.y, 516, {
      fontSize: 8.5,
      lineHeight: 11,
      color: MUTED_RGB,
    });
    pdf.y -= 15;
    pdf.end();
  }

  // The audit trail, on its own page.
  pdf.newPage();
  pdf.drawText(at("auditTrail").toLocaleUpperCase(R.locale), 48, pdf.y, {
    fontSize: 11,
    bold: true,
    color: R.accent,
    tag: "H2",
  });
  pdf.y -= 20;
  const kv = (k: string, v: string) =>
    pdf.tag("P", () => {
      // The key wraps in its own column (48–156) when a translation is long.
      const keyBottom = pdf.drawWrapped(k, 48, pdf.y, 108, {
        fontSize: 9,
        lineHeight: 12,
        bold: true,
        color: INK_RGB,
      });
      for (const line of wrapPdfText(v, 400, 9)) {
        pdf.drawText(line, 164, pdf.y, { fontSize: 9, color: INK_RGB, maxWidth: 400 });
        pdf.y -= 12;
      }
      pdf.y = Math.min(pdf.y, keyBottom);
    });
  kv(at("agreement"), `${input.number} · ${input.title}`);
  kv(at("agreementId"), input.sourceId);
  kv(at("documentHash"), input.contentHash ?? "—");
  pdf.y -= 2;
  pdf.tag("P", () =>
    pdf.drawParagraph(wrapPdfText(`${at("hashNote")} ${at("timesUtc")}`, 516, 8.5), 48, {
      fontSize: 8.5,
      color: MUTED_RGB,
      lineHeight: 11,
    }),
  );
  pdf.y -= 10;
  const header = () => {
    const th = { fontSize: 8, bold: true, color: R.accent, tag: "TH", attrs: thScope("Column") };
    pdf.tag("TR", () => {
      pdf.drawText(at("colTime").toLocaleUpperCase(R.locale), 48, pdf.y, th);
      pdf.drawText(at("colEvent").toLocaleUpperCase(R.locale), 150, pdf.y, th);
      pdf.drawText(at("colDetails").toLocaleUpperCase(R.locale), 340, pdf.y, th);
    });
    pdf.y -= 7;
    pdf.drawLine(48, pdf.y, 564, pdf.y, 0.75, BORDER_RGB);
    pdf.y -= 12;
  };
  pdf.begin("Table");
  header();
  pdf.tableHeader = header;
  for (const ev of input.events) {
    const what = wrapPdfText(ev.text, 180, 8.5);
    const details = wrapPdfText(ev.details, 224, 8);
    const rows = Math.max(what.length, details.length, 1);
    pdf.ensureSpace(rows * 11 + 4);
    const y = pdf.y;
    pdf.tag("TR", () => {
      pdf.drawText(utcStamp(ev.at), 48, y, { fontSize: 8.5, color: INK_RGB, tag: "TD" });
      pdf.tag("TD", () =>
        what.forEach((line, i) =>
          pdf.drawText(line, 150, y - i * 11, { fontSize: 8.5, color: INK_RGB, maxWidth: 180 }),
        ),
      );
      pdf.tag("TD", () =>
        details.forEach((line, i) =>
          pdf.drawText(line, 340, y - i * 11, { fontSize: 8, color: MUTED_RGB, maxWidth: 224 }),
        ),
      );
    });
    pdf.y = y - rows * 11 - 5;
  }
  pdf.tableHeader = null;
  pdf.end();
  return pdf.toBuffer();
}

/** The agreement as a PDF: its text, the signatures and an audit trail page. */
export const generateAgreementPdfBuffer = withPdfFonts(renderAgreementPdfBuffer);
