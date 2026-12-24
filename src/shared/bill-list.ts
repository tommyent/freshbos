/**
 * The Bills list's money rules, filters, search and sort, shared by the page and the server that
 * filters, sorts, pages and totals it (src/server/ops/domain-list-pages-documents.ts).
 */
import { toMinor } from "./business";
import { agingRangeFor, daysOverdue } from "./receivables";
import type { AgingKey } from "./receivables";

/** The bill fields these rules read: the stored columns, and the raw record for imports. */
export type BillLike = {
  status?: string | null;
  amount?: unknown;
  paidAmount?: unknown;
  outstandingAmount?: unknown;
  balance?: unknown;
  currencyCode?: string | null;
  dueDate?: string | null;
  issueDate?: string | null;
  rawJson?: unknown;
};

function rawOf(b: BillLike): Record<string, unknown> {
  let raw = b.rawJson;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = {};
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/** The bill's currency (column, else the imported record's, else the business currency). */
export function billListCurrency(b: BillLike, defaultCurrency: string): string {
  const raw = rawOf(b);
  return String(b.currencyCode || raw.currency || raw.currency_code || defaultCurrency);
}

/** Amount still owed on a bill, in thousandths (exact for cents and KWD's fils, #460). */
export function billListOutstandingMills(b: BillLike): number {
  const raw = rawOf(b);
  const st = String(b.status ?? "").toLowerCase();
  if (st === "paid" || st === "draft" || st === "archived" || st === "deleted") return 0;
  const stored = b.outstandingAmount ?? b.balance;
  if (stored !== null && stored !== undefined && stored !== "")
    return Math.max(0, toMinor(stored as string, 3));
  const total = toMinor((b.amount ?? raw.amount ?? 0) as string | number, 3);
  const paid = toMinor((b.paidAmount ?? raw.amount_paid ?? 0) as string | number, 3);
  return Math.max(0, total - paid);
}

/** Whole calendar days past the bill's due date (issue date when there is none) on `asOf`. */
export function billDaysOverdue(
  b: { dueDate?: string | null; issueDate?: string | null },
  asOf: string,
): number {
  return daysOverdue({ dueDate: b.dueDate, createDate: b.issueDate }, asOf);
}

/** The status the list shows: a bill still owed past its due date is overdue, as an invoice is. */
export function billListStatus(b: BillLike, today: string): string {
  const dueDate = String(b.dueDate || rawOf(b).due_date || "");
  return billListOutstandingMills(b) > 0 &&
    billDaysOverdue({ dueDate, issueDate: b.issueDate }, today) > 0
    ? "Overdue"
    : String(b.status ?? "unpaid");
}

/** Open bills summed per currency, in thousandths: what is outstanding, and what of it is overdue. */
export function billListTotals(
  bills: BillLike[],
  today: string,
  defaultCurrency: string,
): { outstanding: Record<string, number>; overdue: Record<string, number> } {
  const outstanding: Record<string, number> = {};
  const overdue: Record<string, number> = {};
  for (const b of bills) {
    const due = billListOutstandingMills(b);
    if (due <= 0) continue;
    const cur = billListCurrency(b, defaultCurrency);
    outstanding[cur] = (outstanding[cur] ?? 0) + due;
    const dueDate = String(b.dueDate || rawOf(b).due_date || "");
    if (billDaysOverdue({ dueDate, issueDate: b.issueDate }, today) > 0)
      overdue[cur] = (overdue[cur] ?? 0) + due;
  }
  return { outstanding, overdue };
}

/** A bill as the server lists and filters it. */
export type BillListRow = {
  sourceId: string;
  vendorSourceId?: string | null;
  vendorName: string;
  billNumber: string;
  notes: string;
  status: string;
  amount: string | null;
  /** Amount still owed in thousandths (billListOutstandingMills). */
  outstandingMills?: number;
  currencyCode?: string | null;
  issueDate: string | null;
  dueDate?: string | null;
  /** Stored visibility: 0 active, 1 deleted, 2 archived. */
  visibilityState: number;
};

export type BillListFilters = {
  view?: "active" | "archived" | "deleted";
  q?: string;
  /**
   * Stored status ("partial", "paid", "draft") or an open-bill status: "unpaid" (any open bill
   * with a balance, including partially paid) or "overdue" (open and past its due date).
   */
  status?: string;
  /** Vendor source id. */
  vendor?: string;
  /** Open bills that are this many days past due (AGING_RANGES). */
  aging?: AgingKey | "";
  /** Issued on or after (YYYY-MM-DD). */
  from?: string;
  /** Issued on or before (YYYY-MM-DD). */
  to?: string;
  /** ISO 4217 currency code. */
  currency?: string;
  /** Business-timezone date (YYYY-MM-DD), used for overdue and aging filters. */
  today?: string;
  /** Fallback currency when a bill has no stored currencyCode. */
  defaultCurrency?: string;
};

const viewOf = (vis: number) => (vis === 1 ? "deleted" : vis === 2 ? "archived" : "active");

function isBillOwed(b: BillListRow): boolean {
  if (b.visibilityState === 1) return false;
  const st = b.status.toLowerCase();
  if (st === "paid" || st === "draft" || st === "archived" || st === "deleted") return false;
  return b.outstandingMills === undefined ? true : b.outstandingMills > 0;
}

export function filterBillList(rows: BillListRow[], f: BillListFilters): BillListRow[] {
  const wanted = f.view ?? "active";
  const q = f.q?.trim().toLowerCase() ?? "";
  const status = f.status?.trim().toLowerCase() ?? "";
  const owedFilter = status === "unpaid" || status === "overdue" || Boolean(f.aging);
  const currency = f.currency?.trim().toUpperCase() ?? "";
  const today = f.today ?? "";
  return rows.filter((b) => {
    const view = viewOf(b.visibilityState);
    const owed = isBillOwed(b);
    // Archived bills still owed join the unpaid, overdue and aging filters (archiving only tidies
    // the list; Accounts Payable Aging still counts them, matching src/shared/invoice-list.ts).
    if (view !== wanted && !(wanted === "active" && owedFilter && view === "archived" && owed))
      return false;
    if (wanted === "active") {
      if (f.aging) {
        if (!owed || !today || agingRangeFor(billDaysOverdue(b, today)) !== f.aging) return false;
      }
      if (status === "unpaid") {
        if (!owed) return false;
      } else if (status === "overdue") {
        if (!owed || !today || !(billDaysOverdue(b, today) > 0)) return false;
      } else if (status && b.status.toLowerCase() !== status) {
        return false;
      }
    } else if (status === "unpaid") {
      const st = b.status.toLowerCase();
      if (st !== "unpaid" && st !== "partial") return false;
    } else if (status === "overdue") {
      const st = b.status.toLowerCase();
      if (st === "paid" || st === "draft" || !today || !(billDaysOverdue(b, today) > 0))
        return false;
    } else if (status && b.status.toLowerCase() !== status) {
      return false;
    }
    if (f.vendor && (b.vendorSourceId ?? "") !== f.vendor) return false;
    if (currency) {
      const billCur = (b.currencyCode || f.defaultCurrency || "").toUpperCase();
      if (billCur !== currency) return false;
    }
    // By calendar day: an issueDate stored as a timestamp still falls on its day (#992 review).
    const issued = (b.issueDate ?? "").slice(0, 10);
    if (f.from && (!issued || issued < f.from)) return false;
    if (f.to && (!issued || issued > f.to)) return false;
    if (q) {
      const numQ = q.startsWith("#") ? q.slice(1).trim() : "";
      const matches =
        `${b.vendorName} ${b.billNumber} ${b.notes}`.toLowerCase().includes(q) ||
        (Boolean(numQ) && b.billNumber.toLowerCase().includes(numQ));
      if (!matches) return false;
    }
    return true;
  });
}

export type BillListSort = "vendor" | "date" | "amount";

export function sortBillList(
  rows: BillListRow[],
  key: BillListSort | null | undefined,
  dir: 1 | -1 = -1,
): BillListRow[] {
  const value = (b: BillListRow): string | number =>
    key === "vendor"
      ? b.vendorName.toLowerCase()
      : key === "amount"
        ? Number(b.amount ?? 0)
        : (b.issueDate ?? "");
  return [...rows].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return 0;
  });
}
