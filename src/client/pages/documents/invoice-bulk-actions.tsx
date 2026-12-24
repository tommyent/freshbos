// The actions for ticked invoices, and the dialogs they open: Invoices and a client's Invoices tab.
import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Bell,
  CheckCircle,
  CreditCard,
  FileDown,
  FolderPlus,
  Mail,
  Printer,
  RotateCcw,
  Send,
  Trash2,
} from "lucide-react";
import { apiSend, clientNameMap, invalidateFinancialViews, useUpdateResource } from "../../lib/api";
import type { InvoiceRow, Raw } from "../../lib/api";
import { useToday } from "../../lib/business";
import { useClientsByIds } from "../../lib/client-picker";
import { defaultCurrency, money } from "../../lib/format";
import { markInvoicePaid, recordBulkPayment } from "../../lib/mark-paid";
import { assertEmailDelivered, emailErrorMessage } from "../../components/kit";
import type { BulkAction, BulkSelection } from "../../components/kit";
import { useToast } from "../../components/toast";
import { depositSettingsOf, invoiceListStatus } from "../../../shared/invoice-list";
import { buildZip } from "../../../shared/zip";
import { AssignProjectModal } from "../forms";
import {
  MAX_MARK_PAID,
  MAX_PRINT,
  draftsToMarkSent,
  invoiceHasBilledWork,
  invoicesPrintUrl,
  markSentMessage,
  sharedClient,
} from "./invoice-list";
import {
  BulkAddPaymentsModal,
  bulkPaymentsSummary,
  BulkMarkPaidModal,
} from "./invoice-list-modals";
import { useDocumentLifecycle } from "./lifecycle";
import type { AllMatchingInvoices } from "./lifecycle";
import { canSendReminder, sendInvoiceReminder } from "./reminders";
import { errorMessage } from "./states";

/** Downloads the invoices' PDFs: one PDF for one invoice, else a ZIP of them. */
export async function downloadInvoicePdfs(rows: InvoiceRow[]) {
  const files = [];
  for (const inv of rows) {
    const res = await fetch(`/api/invoices/${encodeURIComponent(inv.sourceId)}/pdf?download=1`, {
      credentials: "same-origin",
    });
    if (!res.ok)
      throw new Error(`Invoice ${inv.invoiceNumber ?? inv.sourceId}: HTTP ${res.status}`);
    files.push({
      name: `Invoice-${inv.invoiceNumber ?? inv.sourceId}.pdf`,
      bytes: new Uint8Array(await res.arrayBuffer()),
    });
  }
  if (!files.length) return;
  const blob =
    files.length === 1
      ? new Blob([files[0].bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" })
      : new Blob([buildZip(files)], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = files.length === 1 ? files[0].name : `Invoices-${files.length}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Archived or deleted. */
const isHidden = (inv: InvoiceRow) => (inv.visibilityState ?? 0) !== 0;

type Picked = { rows: InvoiceRow[]; clear: () => void };

export function useInvoiceBulkActions({
  list,
  allMatchingBody,
}: {
  /** What the list holds: active invoices, archived or deleted ones, or both ("mixed"). */
  list: "active" | "hidden" | "mixed";
  /** For a list paged on the server: "every matching invoice", when that is what's selected. */
  allMatchingBody?: (selection: BulkSelection) => AllMatchingInvoices | undefined;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const today = useToday();
  const updateInvoice = useUpdateResource("invoices");
  const lifecycle = useDocumentLifecycle("invoices");
  const [bulkPaid, setBulkPaid] = useState<Picked | null>(null);
  const [bulkPayments, setBulkPayments] = useState<Picked | null>(null);
  const [bulkAssign, setBulkAssign] = useState<Picked | null>(null);
  const payClients = useClientsByIds((bulkPayments?.rows ?? []).map((i) => i.clientSourceId));
  const names = useMemo(() => clientNameMap(payClients.data), [payClients.data]);

  // The selected invoices a payment can go on: something owed, and not a draft (#1018: a draft is
  // sent, or marked sent, before it is paid). Says why when none can.
  const payableRows = (selectedRows: InvoiceRow[]) => {
    const owed = selectedRows.filter((inv) => Number(inv.outstanding ?? inv.amount ?? 0) > 0);
    if (owed.length === 0) {
      toast("The selected invoices have nothing outstanding", "default");
      return [];
    }
    const payable = owed.filter(
      (inv) =>
        invoiceListStatus(inv, today, depositSettingsOf((inv.rawJson ?? {}) as Raw)) !== "Draft",
    );
    const drafts = owed.length - payable.length;
    if (payable.length === 0)
      toast("Drafts can't be paid. Send them, or mark them as sent, first.", "default");
    else if (drafts > 0)
      toast(
        `Skipping ${drafts} draft invoice(s): send them, or mark them as sent, first.`,
        "default",
      );
    return payable;
  };

  const bulkActions: BulkAction<InvoiceRow>[] = [
    // No Edit or Duplicate: both take one invoice, and its row has a button for each.
    {
      // FreshBooks: Bulk Actions → Send by Email, each invoice to its client with the default email.
      label: "Send by Email",
      icon: <Mail size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        const sendable = selectedRows.filter((inv) => (inv.visibilityState ?? 0) === 0);
        if (sendable.length === 0) {
          toast("Archived and deleted invoices can't be sent", "default");
          return;
        }
        if (
          !window.confirm(
            `Email ${sendable.length} invoice(s) to their clients with your default invoice email?`,
          )
        )
          return;
        const failed: string[] = [];
        let done = 0;
        for (const inv of sendable) {
          try {
            const res = await apiSend(
              `/api/resources/invoices/${encodeURIComponent(inv.sourceId)}/actions/send_by_email`,
              "POST",
              { clientSourceId: inv.clientSourceId },
            );
            assertEmailDelivered(res);
            done++;
          } catch (err) {
            failed.push(`${inv.invoiceNumber ?? inv.sourceId}: ${emailErrorMessage(err)}`);
          }
        }
        if (failed.length)
          toast(`Sent ${done} of ${sendable.length}. Not sent: ${failed.join("; ")}`, "error");
        else toast(`Sent ${done} invoice(s)`, "success");
        if (done) clearSelection();
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
        qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
        void invalidateFinancialViews(qc);
      },
    },
    {
      // FreshBooks: Bulk Actions → Download PDF. Several invoices come as one ZIP of PDFs.
      label: "Download PDFs",
      icon: <FileDown size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        try {
          await downloadInvoicePdfs(selectedRows);
          clearSelection();
        } catch (err) {
          toast(`Couldn't download the PDFs: ${errorMessage(err)}`, "error");
        }
      },
    },
    {
      label: "Mark as Sent",
      icon: <Send size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        // Only active drafts: a Viewed, paid or overdue invoice keeps its status (FreshBooks does the
        // same), and archived or deleted invoices are read-only (#242).
        const { drafts, skipped } = draftsToMarkSent(selectedRows);
        if (drafts.length === 0) {
          toast("Only active draft invoices can be marked as sent", "default");
          return;
        }
        let done = 0;
        try {
          for (const inv of drafts) {
            await updateInvoice.mutateAsync({
              sourceId: inv.sourceId,
              body: { status: "sent", displayStatus: "sent" },
            });
            done++;
          }
          toast(markSentMessage(done, skipped), "success");
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${drafts.length} as sent, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      },
    },
    {
      // FreshBooks: Bulk Actions → Send Reminder, to each invoice's client.
      label: "Send Reminder",
      icon: <Bell size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        const due = selectedRows.filter(canSendReminder);
        if (due.length === 0) {
          toast(
            "Reminders only go out for sent invoices with a balance and no payment in progress.",
            "default",
          );
          return;
        }
        if (!window.confirm(`Email a payment reminder for ${due.length} invoice(s)?`)) return;
        let done = 0;
        try {
          for (const inv of due) {
            await sendInvoiceReminder(inv.sourceId);
            done++;
          }
          const skipped = selectedRows.length - due.length;
          toast(
            `Sent ${done} reminder(s)${skipped ? `. Skipped ${skipped} invoice(s).` : ""}`,
            "success",
          );
          clearSelection();
        } catch (err) {
          toast(
            `Sent ${done} of ${due.length} reminder(s), then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      },
    },
    {
      label: "Mark as Paid",
      icon: <CheckCircle size={13} />,
      onClick: (selectedRows, clearSelection) => {
        // Marking as paid records a payment for the outstanding balance; the server recomputes the
        // invoice's paid/outstanding/status from its payments. FreshBooks: up to 30 at once, with a
        // date and method.
        const unpaid = payableRows(selectedRows);
        if (unpaid.length === 0) return;
        if (unpaid.length > MAX_MARK_PAID) {
          toast(`Mark up to ${MAX_MARK_PAID} invoices as paid at once`, "default");
          return;
        }
        setBulkPaid({ rows: unpaid, clear: clearSelection });
      },
    },
    {
      // FreshBooks' bulk payments: one date, type and notes for all (or each its own), and an
      // amount per invoice starting at its balance.
      label: "Add Payments",
      icon: <CreditCard size={13} />,
      onClick: (selectedRows, clearSelection) => {
        const unpaid = payableRows(selectedRows);
        if (unpaid.length === 0) return;
        if (unpaid.length > MAX_MARK_PAID) {
          toast(`Add payments to up to ${MAX_MARK_PAID} invoices at once`, "default");
          return;
        }
        setBulkPayments({ rows: unpaid, clear: clearSelection });
      },
    },
    {
      // FreshBooks: Bulk Actions → Print, up to 50 invoices.
      label: "Print",
      icon: <Printer size={13} />,
      onClick: (selectedRows) => {
        if (selectedRows.length > MAX_PRINT) {
          toast(`Print up to ${MAX_PRINT} invoices at once`, "default");
          return;
        }
        window.open(invoicesPrintUrl(selectedRows.map((r) => r.sourceId)), "_blank", "noopener");
      },
    },
    {
      // FreshBooks: Bulk Actions → Assign to Project, for one client's invoices.
      label: "Assign to Project",
      icon: <FolderPlus size={13} />,
      onClick: (selectedRows, clearSelection) => {
        if (selectedRows.some((r) => (r.visibilityState ?? 0) !== 0)) {
          toast("Archived and deleted invoices can't be assigned to a project", "default");
          return;
        }
        if (!sharedClient(selectedRows)) {
          toast(
            "Choose invoices for one client: they can only go on that client's projects",
            "default",
          );
          return;
        }
        setBulkAssign({ rows: selectedRows, clear: clearSelection });
      },
    },
    ...(list === "active"
      ? []
      : [
          {
            label: "Restore",
            icon: <RotateCcw size={13} />,
            isVisible: (rows: InvoiceRow[]) => list === "hidden" || rows.some(isHidden),
            onClick: async (
              selectedRows: InvoiceRow[],
              clearSelection: () => void,
              selection: BulkSelection,
            ) => {
              const rows = list === "mixed" ? selectedRows.filter(isHidden) : selectedRows;
              if (await lifecycle.restore(rows, allMatchingBody?.(selection))) clearSelection();
            },
          },
        ]),
    ...(list === "hidden"
      ? []
      : [
          {
            label: "Archive",
            icon: <Archive size={13} />,
            isVisible: (rows: InvoiceRow[]) => list === "active" || !rows.every(isHidden),
            onClick: async (
              selectedRows: InvoiceRow[],
              clearSelection: () => void,
              selection: BulkSelection,
            ) => {
              const rows =
                list === "mixed" ? selectedRows.filter((r) => !isHidden(r)) : selectedRows;
              if (await lifecycle.archive(rows, allMatchingBody?.(selection))) clearSelection();
            },
          },
        ]),
    {
      label: "Delete",
      icon: <Trash2 size={13} />,
      danger: true,
      onClick: async (selectedRows, clearSelection, selection) => {
        if (await lifecycle.remove(selectedRows, allMatchingBody?.(selection))) clearSelection();
      },
    },
  ];

  const bulkDialogs = (
    <>
      {bulkPaid && (
        <BulkMarkPaidModal
          count={bulkPaid.rows.length}
          today={today}
          issueDates={bulkPaid.rows.map((r) => r.createDate)}
          onClose={() => setBulkPaid(null)}
          onConfirm={async ({ date, method }) => {
            const unpaid = bulkPaid.rows;
            let done = 0;
            let alreadyPaid = 0;
            try {
              for (const inv of unpaid) {
                // What each invoice owes now, not what the list loaded (#360).
                const result = await markInvoicePaid(apiSend, inv, {
                  date,
                  type: method,
                  note: "Marked as paid",
                });
                if (result.status === "paid") done++;
                else alreadyPaid++;
              }
              toast(
                `Recorded payments for ${done} invoice(s)${alreadyPaid ? `; ${alreadyPaid} already paid` : ""}`,
                "success",
              );
              bulkPaid.clear();
            } catch (err) {
              toast(
                `Recorded ${done} of ${unpaid.length} payment(s), then failed: ${errorMessage(err)}`,
                "error",
              );
            }
            setBulkPaid(null);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            qc.invalidateQueries({ queryKey: ["resources", "payments"] });
            void invalidateFinancialViews(qc);
          }}
        />
      )}

      {bulkPayments && (
        <BulkAddPaymentsModal
          today={today}
          rows={bulkPayments.rows.map((i) => {
            const raw = (i.rawJson ?? {}) as Raw;
            return {
              sourceId: i.sourceId,
              label: `Invoice ${i.invoiceNumber ?? i.sourceId}`,
              clientName:
                names.get(i.clientSourceId ?? "") ||
                (raw.current_organization as string) ||
                (raw.organization as string) ||
                "—",
              currencyCode: i.currencyCode ?? defaultCurrency(),
              outstanding: String(i.outstanding ?? i.amount ?? "0"),
              issueDate: i.createDate,
            };
          })}
          onClose={() => setBulkPayments(null)}
          onConfirm={async ({ entries, sendClientNotification }) => {
            const byId = new Map(bulkPayments.rows.map((r) => [r.sourceId, r]));
            const paid: string[] = [];
            const skipped: string[] = [];
            const moved: string[] = [];
            const failed: string[] = [];
            // Every row is tried, and the toast names what happened to each (#427): one invoice
            // that fails (deleted since the list loaded, say) doesn't stop the others.
            for (const entry of entries) {
              const inv = byId.get(entry.sourceId)!;
              const label = inv.invoiceNumber ?? inv.sourceId;
              try {
                const result = await recordBulkPayment(apiSend, inv, {
                  ...entry,
                  sendClientNotification,
                });
                if (result.status === "paid") paid.push(label);
                else if (result.status === "already_paid") skipped.push(label);
                else
                  moved.push(
                    `${label} (now ${money(result.outstanding, inv.currencyCode ?? defaultCurrency())})`,
                  );
              } catch (err) {
                failed.push(`${label} (${errorMessage(err)})`);
              }
            }
            toast(
              bulkPaymentsSummary({ paid, skipped, moved, failed }),
              moved.length || failed.length ? "error" : "success",
            );
            if (!moved.length && !failed.length) bulkPayments.clear();
            setBulkPayments(null);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            qc.invalidateQueries({ queryKey: ["resources", "payments"] });
            qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
            void invalidateFinancialViews(qc);
          }}
        />
      )}

      {bulkAssign && (
        <AssignProjectModal
          clientSourceId={sharedClient(bulkAssign.rows)}
          billedWork={bulkAssign.rows.some((i) =>
            invoiceHasBilledWork((((i.rawJson ?? {}) as Raw).lines as Raw[] | undefined) ?? []),
          )}
          onClose={() => setBulkAssign(null)}
          onAssign={async (projectId) => {
            let done = 0;
            try {
              for (const inv of bulkAssign.rows) {
                await updateInvoice.mutateAsync({
                  sourceId: inv.sourceId,
                  body: { projectSourceId: projectId },
                });
                done++;
              }
              toast(
                projectId
                  ? `Assigned ${done} invoice(s) to the project`
                  : `Removed ${done} invoice(s) from their project`,
                "success",
              );
              bulkAssign.clear();
            } catch (err) {
              toast(
                `Updated ${done} of ${bulkAssign.rows.length}, then failed: ${errorMessage(err)}`,
                "error",
              );
            }
            setBulkAssign(null);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
          }}
        />
      )}
    </>
  );

  return { bulkActions, bulkDialogs };
}
