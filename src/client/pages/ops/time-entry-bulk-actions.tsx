// The actions for ticked time entries, and the dialog they open: Time Tracking's All view and a
// client's Time Tracking tab.
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, FilePlus, Hourglass, Trash2 } from "lucide-react";
import { apiSend, invalidateFinancialViews, useDeleteResource } from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { useCanRequest } from "../../lib/can";
import { useSession } from "../../lib/session";
import type { BulkAction } from "../../components/kit";
import { useToast } from "../../components/toast";
import { GenerateInvoiceModal } from "./generate-invoice-modal";
import { entryIsBilled, entryIsLocked } from "./projects";
import { timeEntryRights, useBaseCurrency, useMayDeleteTimeEntry } from "./shared";

export function useTimeEntryBulkActions(refreshKey: number, clientId?: string) {
  const toast = useToast();
  const qc = useQueryClient();
  const can = useCanRequest();
  const canInvoice = useSession().state?.permissions.modules.invoices === true;
  const mayDelete = useMayDeleteTimeEntry();
  const deleteEntry = useDeleteResource("timeEntries");
  const baseCurrency = useBaseCurrency();
  /** The entries to bill: the dialog bills exactly these. */
  const [invoiceIds, setInvoiceIds] = useState<string[] | null>(null);
  const openInvoice = (ids: string[]) => {
    if (!canInvoice) {
      toast(
        "Your role can't create invoices. Ask an owner or admin to invoice this time.",
        "error",
      );
      return;
    }
    setInvoiceIds(ids);
  };

  const bulkActions: BulkAction<GenericRow>[] = [
    {
      label: "Mark as Billed",
      icon: <CheckCircle2 size={13} />,
      onClick: async (selected, clear) => {
        const ids = selected.filter((e) => !entryIsBilled(e)).map((e) => e.sourceId);
        if (!ids.length) {
          toast("The selected entries are already billed", "error");
          return;
        }
        // One request: the server marks all of them or none (Non-Billable time can't be).
        try {
          const res = await apiSend<{ ok: boolean; error?: string }>(
            `/api/resources/timeEntries/${encodeURIComponent(ids[0])}/actions/mark_billed`,
            "POST",
            { timeEntryIds: ids },
          );
          if (!res.ok) throw new Error(res.error || "Couldn't mark the entries as billed");
          toast(
            `Marked ${ids.length} time ${ids.length === 1 ? "entry" : "entries"} as Billed`,
            "success",
          );
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        } finally {
          await qc.invalidateQueries({ queryKey: ["resources"] });
          await invalidateFinancialViews(qc);
          clear();
        }
      },
    },
    {
      // Undo "Mark as Billed". Time on an invoice is released by removing it from the invoice.
      label: "Mark as Unbilled",
      icon: <CheckCircle2 size={13} />,
      onClick: async (selected, clear) => {
        const ids = selected.filter((e) => entryIsBilled(e)).map((e) => e.sourceId);
        if (!ids.length) {
          toast("None of the selected entries are billed", "error");
          return;
        }
        try {
          const res = await apiSend<{ ok: boolean; error?: string }>(
            `/api/resources/timeEntries/${encodeURIComponent(ids[0])}/actions/mark_unbilled`,
            "POST",
            { timeEntryIds: ids },
          );
          if (!res.ok) throw new Error(res.error || "Couldn't mark the entries as unbilled");
          toast(
            `Marked ${ids.length} time ${ids.length === 1 ? "entry" : "entries"} as Unbilled`,
            "success",
          );
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        } finally {
          await qc.invalidateQueries({ queryKey: ["resources"] });
          await invalidateFinancialViews(qc);
          clear();
        }
      },
    },
    {
      // The server decides which time fits: billable, unbilled, and a retainer active on its date.
      label: "Apply to Retainer",
      icon: <Hourglass size={13} />,
      onClick: async (selected, clear) => {
        const ids = selected.map((e) => e.sourceId);
        try {
          const { applied, already } = await apiSend<{ applied: number; already: number }>(
            `/api/resources/timeEntries/${encodeURIComponent(ids[0])}/actions/apply_to_retainer`,
            "POST",
            { timeEntryIds: ids },
          );
          const skipped = ids.length - applied - already;
          toast(
            `Applied ${applied} time ${applied === 1 ? "entry" : "entries"} to the retainer${
              skipped
                ? `. Skipped ${skipped}: billed, non-billable, or no retainer active on that date`
                : ""
            }`,
            "success",
          );
          clear();
        } catch (err) {
          toast(err instanceof Error ? err.message : String(err), "error");
        } finally {
          await qc.invalidateQueries({ queryKey: ["resource", "retainers"] });
          await qc.invalidateQueries({ queryKey: ["resources"] });
          await invalidateFinancialViews(qc);
        }
      },
    },
    {
      label: "Generate Invoice",
      icon: <FilePlus size={13} />,
      onClick: (selected, clear) => {
        // Bill exactly the selected entries.
        clear();
        openInvoice(selected.map((e) => e.sourceId));
      },
    },
    ...(can("DELETE", "/api/resources/timeEntries/_")
      ? [
          {
            label: "Delete",
            icon: <Trash2 size={13} />,
            danger: true,
            onClick: async (selected: GenericRow[], clear: () => void) => {
              const billed = selected.filter((e) => entryIsLocked(e)).length;
              const others = selected.filter((e) => !entryIsLocked(e) && !mayDelete(e)).length;
              const deletable = selected.filter(
                (e) => timeEntryRights(can, entryIsLocked(e), mayDelete(e)).canDelete,
              );
              if (deletable.length === 0) {
                toast(
                  others
                    ? "You can only delete your own time entries."
                    : "Billed time can't be deleted. Remove it from its invoice first.",
                  "error",
                );
                return;
              }
              if (
                !window.confirm(
                  `Delete ${deletable.length} time entries? This cannot be undone.${billed ? ` ${billed} billed ${billed === 1 ? "entry is" : "entries are"} kept.` : ""}`,
                )
              )
                return;
              let failed = 0;
              for (const e of deletable) {
                try {
                  await deleteEntry.mutateAsync(e.sourceId);
                } catch {
                  failed++;
                }
              }
              if (failed)
                toast(`${failed} of ${deletable.length} entries could not be deleted`, "error");
              else
                toast(
                  `Deleted ${deletable.length} time entries${billed ? `; ${billed} billed kept` : ""}`,
                  "success",
                );
              clear();
            },
          },
        ]
      : []),
  ];

  const bulkDialogs = invoiceIds ? (
    <GenerateInvoiceModal
      onClose={() => setInvoiceIds(null)}
      baseCurrency={baseCurrency}
      selectedIds={invoiceIds}
      clientId={clientId}
      refreshKey={refreshKey}
    />
  ) : null;

  return { bulkActions, bulkDialogs };
}
