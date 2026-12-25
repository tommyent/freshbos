import { depositProgress, requestedDepositMinor } from "../../../shared/deposit";
import {
  isBadDebtLine,
  isDiscountableLine,
  normalizeLateFee,
  normalizeReminders,
} from "../../../shared/late-payments";
import { currencyMinor, formatCurrencyMinor } from "../../../shared/money";
import { isTaxRoundedOnce } from "../../../shared/tax-rounding";
import type { InvoiceRow } from "../../lib/api";

// Per-line tax fields. Lines carry up to two taxes. The rate is a percent and is stored explicitly in
// taxPercentN / taxRateN. taxAmountN follows the FreshBooks line convention (also a percent) and is only
// read as a fallback for imported data that has no explicit rate.
type Raw = Record<string, unknown>;

function rate(v: unknown): number {
  if (v && typeof v === "object" && "amount" in (v as Raw)) return rate((v as Raw).amount);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** A stored line's quantity: 1 when it has none. A quantity of 0 is kept, since it bills nothing. */
export function lineQty(l: Raw): number {
  const qty = l.qty ?? l.quantity;
  return qty === undefined || qty === null || qty === "" ? 1 : rate(qty);
}

/** Tax percent for tax slot 1 or 2 of a stored line. */
export function lineTaxPercent(l: Raw, slot: 1 | 2): number {
  return rate(l[`taxPercent${slot}`] ?? l[`taxRate${slot}`] ?? l[`taxAmount${slot}`]);
}

/** Both taxes of a stored line, in the shape the create/update APIs accept. Used when copying lines. */
export function copyLineTaxes(l: Raw): Raw {
  const out: Raw = {};
  for (const slot of [1, 2] as const) {
    const name = l[`taxName${slot}`];
    if (!name) continue;
    const pct = lineTaxPercent(l, slot);
    out[`taxName${slot}`] = name;
    out[`taxPercent${slot}`] = pct;
    out[`taxRate${slot}`] = pct;
    out[`taxAmount${slot}`] = String(pct);
    if (l[`taxNumber${slot}`]) out[`taxNumber${slot}`] = l[`taxNumber${slot}`];
  }
  return out;
}

/** Deposit requested on a document: { depositPercent, depositAmount } for PaperDocumentSheet, or {} when none. */
export function documentDeposit(
  raw: Raw,
  total: number,
  currency?: string | null,
): { depositPercent?: number; depositAmount?: number } {
  const { percent, amountMinor } = requestedDepositMinor(raw, currencyMinor(total, currency), {
    currencyCode: currency,
  });
  const amount = Number(formatCurrencyMinor(amountMinor, currency));
  return amount > 0 ? { depositPercent: percent || undefined, depositAmount: amount } : {};
}

/** An invoice's deposit with its progress from the payments so far: "Deposit Due", then "Deposit Paid". */
export function invoiceDeposit(
  raw: Raw,
  total: number,
  amountPaid: number,
  currency?: string | null,
): { depositPercent?: number; depositAmount?: number; depositStatus?: "due" | "partial" | "paid" } {
  const deposit = documentDeposit(raw, total, currency);
  if (!deposit.depositAmount) return deposit;
  const { status } = depositProgress(
    currencyMinor(deposit.depositAmount, currency),
    currencyMinor(amountPaid, currency),
  );
  return status === "none" ? deposit : { ...deposit, depositStatus: status };
}

/** What is left to pay of an invoice's deposit (invoiceDeposit), or 0 when it is paid or there is none. */
export function depositStillDue(
  deposit: ReturnType<typeof invoiceDeposit>,
  amountPaid: number,
  currency?: string | null,
): number {
  if (!deposit.depositAmount || deposit.depositStatus === "paid") return 0;
  const { dueMinor } = depositProgress(
    currencyMinor(deposit.depositAmount, currency),
    currencyMinor(amountPaid, currency),
  );
  return Number(formatCurrencyMinor(dueMinor, currency));
}

const FONTS = ["sans", "serif", "classic", "mono"] as const;
const TEMPLATES = ["modern", "classic", "simple"] as const;

/**
 * A document's saved style (accent colour, font, template) for PaperDocumentSheet, or {} for the
 * defaults. The sheet resolves it against Settings → Brand Appearance (shared/document-style.ts).
 */
export function documentStyle(raw: Raw): {
  accentColor?: string;
  fontFamily?: (typeof FONTS)[number];
  templateStyle?: (typeof TEMPLATES)[number];
  styleOverride?: boolean;
} {
  // Only the editor's own choice: presentation.theme_primary_color is the brand colour copied at creation.
  const accent = String(raw.accentColor ?? "").trim();
  const font = String(raw.fontFamily ?? "");
  const template = String(raw.templateStyle ?? "");
  return {
    ...(/^#[0-9a-f]{6}$/i.test(accent) ? { accentColor: accent } : {}),
    ...((FONTS as readonly string[]).includes(font)
      ? { fontFamily: font as (typeof FONTS)[number] }
      : {}),
    ...((TEMPLATES as readonly string[]).includes(template)
      ? { templateStyle: template as (typeof TEMPLATES)[number] }
      : {}),
    ...(raw.styleOverride === true ? { styleOverride: true } : {}),
  };
}

/** A stored line, in the shape the create API accepts, for a duplicate: amounts, taxes, the saved item it sells and its income account. */
export function copyLine(l: Raw): Raw {
  const item = l.itemSourceId ?? l.itemid;
  const compoundedTax = l.compoundedTax ?? l.compounded_tax;
  return {
    name: l.name,
    description: l.description,
    qty: rate(l.qty ?? l.quantity ?? 1),
    unitCost: rate(l.unit_cost ?? l.unitCost ?? 0),
    ...copyLineTaxes(l),
    ...(compoundedTax != null ? { compoundedTax } : {}),
    ...(item !== undefined && item !== null && item !== "" && item !== 0
      ? { itemSourceId: String(item) }
      : {}),
    ...(l.accountSourceId !== undefined ? { accountSourceId: l.accountSourceId } : {}),
  };
}

/**
 * A document's stored lines, for a duplicate. A late fee is left out: it was charged for the original
 * being paid late, and the copy gets its own if it is paid late. So are Bad Debt lines: they wrote
 * off what the original's client didn't pay, and a copy of them would make the new invoice's total
 * negative. So is an import difference, which only makes the original's total match its source. The
 * copy bills the work only.
 */
export function copyLines(lines: unknown): Raw[] {
  return (Array.isArray(lines) ? (lines as unknown[]) : [])
    .filter(
      (l): l is Raw =>
        typeof l === "object" && l !== null && isDiscountableLine(l) && !isBadDebtLine(l),
    )
    .map(copyLine);
}

/**
 * Document-level fields a duplicate keeps besides its lines, notes and terms: the discount (a
 * percentage, or a fixed amount, which is stored only as the total), the PO number, the deposit and
 * the style.
 */
export function copiedDocumentFields(
  row: { discountValue?: unknown; discountTotal?: unknown; poNumber?: unknown },
  raw: Raw,
): Raw {
  const discount = rate(row.discountValue ?? raw.discount_value);
  const fixedDiscount = Math.abs(rate(row.discountTotal ?? raw.discount_total));
  const po = String(row.poNumber ?? raw.po_number ?? raw.poNumber ?? "").trim();
  // A percent deposit is worked out again against the copy's total; else a fixed one is kept.
  const depositPercent = rate(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent);
  const depositAmount = rate(raw.depositAmount ?? raw.deposit_amount);
  return {
    ...(discount > 0
      ? { discountValue: discount }
      : fixedDiscount > 0
        ? { discountTotal: fixedDiscount }
        : {}),
    ...(po ? { poNumber: po } : {}),
    ...(depositPercent > 0 ? { depositPercent } : depositAmount > 0 ? { depositAmount } : {}),
    ...documentStyle(raw),
  };
}

/**
 * An invoice's own settings a duplicate keeps (FreshBooks copies them with the invoice): whether it takes
 * online payments, whether it allows partial payments, and its reminders and late fee (none stays none,
 * rather than picking up the client's or Settings' defaults). A setting the original never chose is left
 * out, so the copy takes the default as the original did.
 */
export function copiedInvoiceSettings(row: Partial<InvoiceRow>, raw: Raw): Raw {
  const reminders = raw.late_reminders !== undefined ? raw.late_reminders : row.lateRemindersJson;
  const lateFee = raw.late_fee !== undefined ? raw.late_fee : row.lateFeeJson;
  return {
    ...(isTaxRoundedOnce(row.lines, row.amount, row.currencyCode) ? { taxRoundedOnce: true } : {}),
    ...(typeof raw.onlinePaymentsEnabled === "boolean"
      ? { onlinePaymentsEnabled: raw.onlinePaymentsEnabled }
      : {}),
    ...(typeof raw.allowPartialPayments === "boolean"
      ? { allowPartialPayments: raw.allowPartialPayments }
      : {}),
    ...(reminders !== undefined ? { lateReminders: normalizeReminders(reminders) ?? [] } : {}),
    // No late fee is sent as a turned-off one: the API reads a missing or null fee as "use the defaults".
    ...(lateFee !== undefined
      ? { lateFee: normalizeLateFee(lateFee) ?? normalizeLateFee({ enabled: false }) }
      : {}),
  };
}
