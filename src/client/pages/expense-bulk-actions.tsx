// The actions for ticked expenses, and the dialogs they open: Expenses and a client's Expenses tab.
import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  Archive,
  CircleDollarSign,
  CircleOff,
  CreditCard,
  FileText,
  History,
  Percent,
  RotateCcw,
  Store,
  Tag,
  Trash2,
  User,
} from "lucide-react";
import { apiSend, invalidateFinancialViews, invalidateResource, useResourceList } from "../lib/api";
import type { ExpenseRow, GenericRow } from "../lib/api";
import { useToday } from "../lib/business";
import { useCanRequest } from "../lib/can";
import { defaultCurrency } from "../lib/format";
import type { BulkAction } from "../components/kit";
import { useToast } from "../components/toast";
import { normalizeExpenseCategoryRows } from "../components/expense-category-picker";
import type { RawExpenseCategoryRow } from "../components/expense-category-picker";
import { MarkAsBillPaymentModal } from "./expense-bill-payment";
import { BulkEditExpensesModal, bulkUpdateExpenses, MAX_BULK_EXPENSES } from "./expense-bulk-edit";
import type { BulkEditMode, BulkTaxOption } from "./expense-bulk-edit";
import { bulkExpenseInvoice } from "./expense-bulk-invoice";
import { parseAmount } from "./ops/shared";

export function useUpdateExpenseItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sourceId, patch }: { sourceId: string; patch: Record<string, unknown> }) =>
      apiSend(`/api/expenses/${encodeURIComponent(sourceId)}`, "PUT", patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["expense-detail"] });
      void invalidateFinancialViews(qc);
    },
  });
}

export function useDeleteExpenseItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sourceId: string) =>
      apiSend(`/api/expenses/${encodeURIComponent(sourceId)}`, "DELETE"),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["expense-detail"] });
      void invalidateFinancialViews(qc);
    },
  });
}

export function expId(e: ExpenseRow): string {
  return String(e.source_id ?? e.sourceId ?? e.id ?? "");
}

/** FreshBooks vis_state: 0 active, 1 deleted, 2 archived. */
const VIS_DELETED = 1;
export const VIS_ARCHIVED = 2;

/** The list table's view: 0 active, 1 archived, 2 deleted (the server's 1 and 2 are the other way round). */
export function expenseTableVisibility(e: ExpenseRow): number {
  const v = Number(e.visibility_state ?? 0);
  if (v === VIS_ARCHIVED) return 1;
  if (v === VIS_DELETED) return 2;
  return 0;
}

type TaxRow = GenericRow & { name?: string | null; amount?: string | null };

/** The business's tax rates (Settings → Taxes) as the expense forms offer them. */
export function expenseTaxOptions(taxes: TaxRow[] | undefined): BulkTaxOption[] {
  return (taxes ?? [])
    .map((t) => ({
      id: String(t.sourceId),
      name: String(t.name ?? t.title ?? "").trim(),
      percent: parseAmount(t.amount ?? (t as { rate?: string | null }).rate ?? null),
    }))
    .filter((t) => t.name);
}

type Picked = { rows: ExpenseRow[]; clear: () => void };

/** The bulk edit dialog with its choices, which load when it opens. */
function BulkEditDialog({
  mode,
  picked,
  onClose,
}: {
  mode: BulkEditMode;
  picked: Picked;
  onClose: () => void;
}) {
  const categoriesQuery = useResourceList<RawExpenseCategoryRow>("expenseCategories", undefined, {
    list: { includeArchived: true },
  });
  const projectsQuery = useResourceList<GenericRow>("projects");
  const taxesQuery = useResourceList<TaxRow>("taxes");
  const categories = useMemo(
    () =>
      normalizeExpenseCategoryRows(categoriesQuery.data).filter(
        (c) => Number(c.visibilityState ?? 0) === 0,
      ),
    [categoriesQuery.data],
  );
  const taxes = useMemo(() => expenseTaxOptions(taxesQuery.data), [taxesQuery.data]);
  return (
    <BulkEditExpensesModal
      mode={mode}
      rows={picked.rows}
      categories={categories}
      projects={projectsQuery.data ?? []}
      taxes={taxes}
      onClose={onClose}
      onDone={() => {
        picked.clear();
        onClose();
      }}
    />
  );
}

export function useExpenseBulkActions() {
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const today = useToday();
  const updateExpense = useUpdateExpenseItem();
  const deleteExpenseItem = useDeleteExpenseItem();
  const can = useCanRequest();
  const canPayBills = can("POST", "/api/resources/billPayments");
  const [bulkEdit, setBulkEdit] = useState<{ mode: BulkEditMode; picked: Picked } | null>(null);
  // Mark as Bill Payment (#303): the expenses, and how to clear the selection.
  const [billPayment, setBillPayment] = useState<Picked | null>(null);

  /** FreshBooks: up to 50 at a time. */
  const tooMany = (rows: ExpenseRow[]) => {
    if (rows.length <= MAX_BULK_EXPENSES) return false;
    toast(`Select up to ${MAX_BULK_EXPENSES} expenses at a time`, "error");
    return true;
  };
  const openBulkEdit = (mode: BulkEditMode, rows: ExpenseRow[], clear: () => void) => {
    if (!tooMany(rows)) setBulkEdit({ mode, picked: { rows, clear } });
  };
  const markAsBillPayment = (rows: ExpenseRow[], clear: () => void) => {
    if (!tooMany(rows)) setBillPayment({ rows, clear });
  };

  /** Bulk Archive, Restore or Delete: each selected expense, then one toast with the count. */
  async function bulkEach(
    rows: ExpenseRow[],
    clear: () => void,
    verb: string,
    run: (row: ExpenseRow) => Promise<unknown>,
  ) {
    const results = await Promise.allSettled(rows.map(run));
    const failed = results.filter((r) => r.status === "rejected");
    clear();
    await qc.invalidateQueries({ queryKey: ["expenses"] });
    await invalidateFinancialViews(qc);
    if (failed.length)
      toast(
        `${verb} ${rows.length - failed.length} expense(s); ${failed.length} failed: ${((failed[0] as PromiseRejectedResult).reason as Error)?.message ?? ""}`,
        "error",
      );
    else toast(`${verb} ${rows.length} expense(s)`, "success");
  }

  /** Bulk Generate Invoice: one new invoice for the selected expenses' client, then open it. */
  async function bulkGenerateInvoice(rows: ExpenseRow[], clear: () => void) {
    const plan = bulkExpenseInvoice(rows, defaultCurrency());
    if ("error" in plan) {
      toast(plan.error, "error");
      return;
    }
    try {
      const res = await apiSend<{ data?: { sourceId?: string } }>(
        "/api/resources/invoices",
        "POST",
        { ...plan.body, createDate: today },
      );
      clear();
      invalidateResource(qc, "invoices");
      const invoiceId = res.data?.sourceId;
      toast(`Invoice created for ${rows.length} expense(s)`, "success");
      if (invoiceId)
        navigate({ to: "/invoices/$invoiceId", params: { invoiceId: String(invoiceId) } });
    } catch (err) {
      toast(`Could not generate the invoice: ${(err as Error).message}`, "error");
    }
  }

  async function bulkSetBillable(rows: ExpenseRow[], clear: () => void, billable: boolean) {
    try {
      const n = await bulkUpdateExpenses(rows, { billable });
      clear();
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      await invalidateFinancialViews(qc);
      toast(`Marked ${n} expense(s) ${billable ? "billable" : "not billable"}`, "success");
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  const bulkActions: BulkAction<ExpenseRow>[] = [
    {
      label: "Change Category",
      icon: <Tag size={13} />,
      onClick: (rows, clear) => openBulkEdit("category", rows, clear),
    },
    {
      label: "Change Merchant",
      icon: <Store size={13} />,
      onClick: (rows, clear) => openBulkEdit("merchant", rows, clear),
    },
    {
      label: "Change Client/Project",
      icon: <User size={13} />,
      onClick: (rows, clear) => openBulkEdit("client", rows, clear),
    },
    {
      label: "Change Taxes",
      icon: <Percent size={13} />,
      onClick: (rows, clear) => openBulkEdit("taxes", rows, clear),
    },
    {
      label: "Mark Billable",
      icon: <CircleDollarSign size={13} />,
      onClick: (rows, clear) => bulkSetBillable(rows, clear, true),
    },
    {
      label: "Mark Not Billable",
      icon: <CircleOff size={13} />,
      onClick: (rows, clear) => bulkSetBillable(rows, clear, false),
    },
    {
      label: "Generate Invoice",
      icon: <FileText size={13} />,
      onClick: (rows, clear) => void bulkGenerateInvoice(rows, clear),
    },
    {
      label: "Mark as Bill Payment",
      icon: <CreditCard size={13} />,
      isVisible: (rows) => canPayBills && rows.every((r) => expenseTableVisibility(r) !== 1),
      onClick: markAsBillPayment,
    },
    {
      // FreshBooks: the Audit Log report for this expense only.
      label: "View Audit Log",
      icon: <History size={13} />,
      isVisible: (rows) => rows.length === 1 && can("GET", "/api/reports/audit-log"),
      onClick: (rows) =>
        void navigate({
          to: "/reports/$reportId",
          params: { reportId: "audit-log" },
          search: { preset: "allTime", record: `expenses:${expId(rows[0])}` },
        }),
    },
    // A custom bar replaces ListTable's default one, so Archive and Delete are listed here (#276).
    {
      label: "Archive",
      icon: <Archive size={13} />,
      isVisible: (rows) => rows.some((r) => expenseTableVisibility(r) === 0),
      onClick: (rows, clear) =>
        void bulkEach(
          rows.filter((r) => expenseTableVisibility(r) === 0),
          clear,
          "Archived",
          (r) =>
            updateExpense.mutateAsync({
              sourceId: expId(r),
              patch: { visibilityState: VIS_ARCHIVED },
            }),
        ),
    },
    {
      label: "Restore",
      icon: <RotateCcw size={13} />,
      isVisible: (rows) => rows.every((r) => expenseTableVisibility(r) !== 0),
      onClick: (rows, clear) =>
        void bulkEach(rows, clear, "Restored", (r) =>
          updateExpense.mutateAsync({ sourceId: expId(r), patch: { visibilityState: 0 } }),
        ),
    },
    {
      label: "Delete",
      icon: <Trash2 size={13} />,
      danger: true,
      onClick: (rows, clear) => {
        if (!window.confirm(`Delete ${rows.length} expense(s)? You can restore them later.`))
          return;
        void bulkEach(rows, clear, "Deleted", (r) => deleteExpenseItem.mutateAsync(expId(r)));
      },
    },
  ];

  const bulkDialogs = (
    <>
      {billPayment && (
        <MarkAsBillPaymentModal
          rows={billPayment.rows}
          onClose={() => setBillPayment(null)}
          onDone={() => {
            billPayment.clear();
            setBillPayment(null);
          }}
        />
      )}
      {bulkEdit && <BulkEditDialog {...bulkEdit} onClose={() => setBulkEdit(null)} />}
    </>
  );

  return { bulkActions, bulkDialogs, markAsBillPayment };
}
