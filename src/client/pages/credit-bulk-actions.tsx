// The actions for ticked credits: Payments → Credit Notes and a client's Credits tab.
import { useQueryClient } from "@tanstack/react-query";
import { Mail, Printer, RotateCcw, Send, Trash2 } from "lucide-react";
import {
  apiSend,
  invalidateFinancialViews,
  useDeleteResource,
  useUpdateResource,
} from "../lib/api";
import type { GenericRow } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { creditSentStatus } from "../lib/credits";
import { tabUrl } from "../lib/tab-business";
import { assertEmailDelivered, emailErrorMessage } from "../components/kit";
import type { BulkAction } from "../components/kit";
import { useToast } from "../components/toast";
import { MAX_PRINT } from "./documents/invoice-list";

/** 0 active, 1 deleted, 2 archived. */
const visibility = (c: GenericRow) =>
  Number((c as unknown as { visibilityState?: number | null }).visibilityState ?? 0);
const isDeleted = (c: GenericRow) => visibility(c) === 1;
const some = (n: number) => `${n} ${n === 1 ? "credit" : "credits"}`;

export function useCreditBulkActions() {
  const toast = useToast();
  const qc = useQueryClient();
  const can = useCanRequest();
  const deleteCredit = useDeleteResource("creditNotes");
  const updateCredit = useUpdateResource("creditNotes");

  /** Runs one action on each credit in turn. A credit that fails is named; the others still run. */
  const runOnEach = async (
    credits: GenericRow[],
    action: "send_by_email" | "mark_sent",
    done: string,
    clear: () => void,
  ) => {
    const failed: string[] = [];
    for (const c of credits) {
      try {
        const res = await apiSend<{ ok?: boolean; error?: string }>(
          `/api/resources/creditNotes/${encodeURIComponent(c.sourceId)}/actions/${action}`,
          "POST",
          {},
        );
        if (action === "send_by_email") assertEmailDelivered(res);
        else if (res.ok === false) throw new Error(res.error || "Couldn't mark it as sent");
      } catch (err) {
        failed.push(`${c.sourceNumber || c.sourceId}: ${emailErrorMessage(err)}`);
      }
    }
    const ok = credits.length - failed.length;
    if (failed.length)
      toast(`${done} ${ok} of ${some(credits.length)}. Not done: ${failed.join("; ")}`, "error");
    else toast(`${done} ${some(ok)}`, "success");
    if (ok) clear();
    for (const r of ["creditNotes", "sentEmails"])
      qc.invalidateQueries({ queryKey: ["resources", r] });
    void invalidateFinancialViews(qc);
  };

  const restoreCredits = async (rows: GenericRow[]) => {
    const results = await Promise.allSettled(
      rows.map((r) =>
        updateCredit.mutateAsync({ sourceId: r.sourceId, body: { visibilityState: 0 } }),
      ),
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected.length)
      toast(
        `Restored ${rows.length - rejected.length} credit note(s); ${rejected.length} failed: ${(rejected[0].reason as Error)?.message ?? ""}`,
        "error",
      );
    else toast(`Restored ${rows.length} credit note(s)`, "success");
  };

  const deleteCredits = async (rows: GenericRow[], clear: () => void) => {
    if (
      !window.confirm(
        `Delete ${rows.length} credit note(s)? You can restore them from the deleted view.`,
      )
    )
      return;
    const results = await Promise.allSettled(rows.map((r) => deleteCredit.mutateAsync(r.sourceId)));
    const failed = results.filter((r) => r.status === "rejected").length;
    clear();
    if (failed) toast(`Deleted ${rows.length - failed} credit note(s); ${failed} failed`, "error");
    else toast(`Deleted ${rows.length} credit note(s)`, "success");
  };

  // A list with its own menu doesn't get ListTable's Restore and Delete, so they're here too.
  const bulkActions: BulkAction<GenericRow>[] = [
    {
      label: "Print",
      icon: <Printer size={13} />,
      onClick: (selected) => {
        if (selected.length > MAX_PRINT) {
          toast(`Print up to ${MAX_PRINT} credits at once`, "default");
          return;
        }
        const ids = selected.map((c) => encodeURIComponent(c.sourceId)).join(",");
        window.open(tabUrl(`/api/credit-notes/print?ids=${ids}&print=1`), "_blank", "noopener");
      },
    },
    ...(can("POST", "/api/resources/creditNotes/_/actions/mark_sent")
      ? ([
          {
            label: "Send by Email",
            icon: <Mail size={13} />,
            isVisible: (selected) =>
              can("POST", "/api/resources/invoices") && !selected.some(isDeleted),
            onClick: async (selected, clear) => {
              if (
                !window.confirm(
                  selected.length === 1
                    ? "Email this credit to its client?"
                    : `Email ${some(selected.length)} to their clients?`,
                )
              )
                return;
              await runOnEach(selected, "send_by_email", "Sent", clear);
            },
          },
          {
            label: "Mark as Sent",
            icon: <Send size={13} />,
            isVisible: (selected) => !selected.some(isDeleted),
            onClick: async (selected, clear) => {
              const unsent = selected.filter((c) => !creditSentStatus(c));
              if (unsent.length === 0) {
                toast("The selected credits were already sent", "default");
                return;
              }
              await runOnEach(unsent, "mark_sent", "Marked as sent:", clear);
            },
          },
        ] satisfies BulkAction<GenericRow>[])
      : []),
    ...(can("PUT", "/api/resources/creditNotes/_")
      ? [
          {
            label: "Restore",
            icon: <RotateCcw size={13} />,
            isVisible: (selected: GenericRow[]) => selected.every((c) => visibility(c) !== 0),
            onClick: (selected: GenericRow[], clear: () => void) =>
              void restoreCredits(selected).then(clear),
          },
        ]
      : []),
    ...(can("DELETE", "/api/resources/creditNotes/_")
      ? [
          {
            label: "Delete",
            icon: <Trash2 size={13} />,
            danger: true,
            isVisible: (selected: GenericRow[]) => !selected.some(isDeleted),
            onClick: (selected: GenericRow[], clear: () => void) =>
              void deleteCredits(selected, clear),
          },
        ]
      : []),
  ];

  return { bulkActions, restoreCredits };
}
