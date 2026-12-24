// The actions for ticked estimates, and the dialog they open: Estimates and a client's Estimates tab.
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Archive, CheckCircle, FolderPlus, RotateCcw, Send, Trash2 } from "lucide-react";
import { apiSend, useUpdateResource } from "../../lib/api";
import type { EstimateRow } from "../../lib/api";
import { useEstimateWording } from "../../lib/estimate-wording";
import type { BulkAction } from "../../components/kit";
import { useToast } from "../../components/toast";
import { ConvertToProjectModal } from "./convert-to-project";
import { canMarkEstimateAccepted, canMarkEstimateSent } from "./estimate-status";
import { useCurrentUserName } from "./history";
import { useDocumentLifecycle } from "./lifecycle";
import { errorMessage } from "./states";

export function useEstimateBulkActions({
  list,
}: {
  /** What the list holds: active estimates, or archived or deleted ones. */
  list: "active" | "hidden";
}) {
  const w = useEstimateWording();
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const updateEstimate = useUpdateResource("estimates");
  const lifecycle = useDocumentLifecycle("estimates");
  const currentUserName = useCurrentUserName();
  // Staff can only mark estimates accepted on the client's behalf; that is never a client signature.
  const staffAcceptBody = { onBehalfOfClient: true, actorName: currentUserName || undefined };
  const [projectModalEst, setProjectModalEst] = useState<EstimateRow | null>(null);

  /** Opens the estimate's project, or the dialog that makes one. */
  const convertToProject = (e: EstimateRow) => {
    if (e.projectSourceId)
      void navigate({
        to: "/projects/$projectId",
        params: (p) => ({ ...p, projectId: String(e.projectSourceId) }),
      });
    else setProjectModalEst(e);
  };

  const bulkActions: BulkAction<EstimateRow>[] = [
    {
      label: "Mark as Sent",
      icon: <Send size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        let done = 0;
        // Accepted and converted estimates keep their status (#509).
        const markable = selectedRows.filter(canMarkEstimateSent);
        const skipped = selectedRows.length - markable.length;
        try {
          for (const e of markable) {
            await updateEstimate.mutateAsync({
              sourceId: e.sourceId,
              body: { status: "sent", uiStatus: "sent" },
            });
            done++;
          }
          toast(
            w(
              `Marked ${markable.length} estimate(s) as sent${skipped ? `; ${skipped} accepted or invoiced left as they are` : ""}`,
            ),
            "success",
          );
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${markable.length} as sent, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      },
    },
    {
      label: "Mark as Accepted",
      icon: <CheckCircle size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        let done = 0;
        // Accepted and converted estimates keep their status (#690).
        const markable = selectedRows.filter(canMarkEstimateAccepted);
        const skipped = selectedRows.length - markable.length;
        try {
          for (const e of markable) {
            await apiSend(
              `/api/resources/estimates/${encodeURIComponent(e.sourceId)}/actions/accept`,
              "POST",
              staffAcceptBody,
            );
            done++;
          }
          toast(
            w(
              `Marked ${markable.length} estimate(s) as accepted${skipped ? `; ${skipped} accepted or invoiced left as they are` : ""}`,
            ),
            "success",
          );
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${markable.length} as accepted, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      },
    },
    // FreshBooks: tick one estimate, then Convert to Project from the checkbox actions (#343).
    ...(list === "hidden"
      ? []
      : [
          {
            label: "Convert to Project",
            icon: <FolderPlus size={13} />,
            isVisible: (selectedRows: EstimateRow[]) => selectedRows.length === 1,
            onClick: (selectedRows: EstimateRow[], clearSelection: () => void) => {
              const e = selectedRows[0];
              if (!e) return;
              clearSelection();
              convertToProject(e);
            },
          },
        ]),
    ...(list === "hidden"
      ? [
          {
            label: "Restore",
            icon: <RotateCcw size={13} />,
            onClick: async (selectedRows: EstimateRow[], clearSelection: () => void) => {
              if (await lifecycle.restore(selectedRows)) clearSelection();
            },
          },
        ]
      : [
          {
            label: "Archive",
            icon: <Archive size={13} />,
            onClick: async (selectedRows: EstimateRow[], clearSelection: () => void) => {
              if (await lifecycle.archive(selectedRows)) clearSelection();
            },
          },
        ]),
    {
      label: "Delete",
      icon: <Trash2 size={13} />,
      danger: true,
      onClick: async (selectedRows, clearSelection) => {
        if (await lifecycle.remove(selectedRows)) clearSelection();
      },
    },
  ];

  const bulkDialogs = projectModalEst ? (
    <ConvertToProjectModal estimate={projectModalEst} onClose={() => setProjectModalEst(null)} />
  ) : null;

  return { bulkActions, bulkDialogs, convertToProject };
}
