// Archive, Restore and Delete for recurring templates in a list: Recurring Templates and a client's tab.
import { Archive, RotateCcw, Trash2 } from "lucide-react";
import { useDeleteResource, useUpdateResource } from "../../lib/api";
import { useCanRequest } from "../../lib/can";
import type { BulkAction } from "../../components/kit";
import { useToast } from "../../components/toast";

type Template = {
  sourceId: string;
  sourceNumber?: string | null;
  /** 0 active, 1 deleted, 2 archived. */
  visibilityState?: number | null;
};

export function useDeleteTemplates() {
  const toast = useToast();
  const deleteTemplate = useDeleteResource("recurringProfiles");
  /** Delete after confirmation; false when it was cancelled. */
  return async (rows: Template[]) => {
    const one = rows.length === 1;
    const what = one
      ? `recurring template ${rows[0].sourceNumber ?? rows[0].sourceId}`
      : `${rows.length} recurring templates`;
    if (
      !window.confirm(
        `Delete ${what}? ${one ? "It stops" : "They stop"} issuing invoices. You can restore ${one ? "it" : "them"} from the deleted templates.`,
      )
    )
      return false;
    const results = await Promise.allSettled(
      rows.map((r) => deleteTemplate.mutateAsync(r.sourceId)),
    );
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length) {
      const reason = (failed[0].reason as Error)?.message ?? "Couldn't delete the template";
      toast(
        one ? reason : `Deleted ${rows.length - failed.length}; ${failed.length} failed: ${reason}`,
        "error",
      );
    } else
      toast(
        one ? "Recurring template deleted" : `Deleted ${rows.length} recurring templates`,
        "success",
      );
    return true;
  };
}

const stateOf = (r: Template) => Number(r.visibilityState ?? 0);

/** The actions for ticked templates. Each shows only when the ticked rows can take it. */
export function useTemplateBulkActions<T extends Template>(): BulkAction<T>[] {
  const toast = useToast();
  const can = useCanRequest();
  const canEdit = can("PUT", "/api/resources/recurringProfiles/x");
  const canDelete = can("DELETE", "/api/resources/recurringProfiles/x");
  const updateTemplate = useUpdateResource("recurringProfiles");
  const deleteTemplates = useDeleteTemplates();

  const setState = async (rows: T[], visibilityState: 0 | 2, done: string, clear: () => void) => {
    const results = await Promise.allSettled(
      rows.map((r) =>
        updateTemplate.mutateAsync({ sourceId: r.sourceId, body: { visibilityState } }),
      ),
    );
    const failed = results.filter((r) => r.status === "rejected");
    const count = rows.length - failed.length;
    if (failed.length)
      toast(
        `${done} ${count}; ${failed.length} failed: ${(failed[0].reason as Error)?.message ?? "unknown error"}`,
        "error",
      );
    else toast(`${done} ${count} recurring template${count === 1 ? "" : "s"}`, "success");
    if (count) clear();
  };

  const edit: BulkAction<T>[] = [
    {
      label: "Archive",
      icon: <Archive size={13} />,
      isVisible: (rows) => rows.some((r) => stateOf(r) === 0),
      onClick: (rows, clear) =>
        void setState(
          rows.filter((r) => stateOf(r) === 0),
          2,
          "Archived",
          clear,
        ),
    },
    {
      label: "Restore",
      icon: <RotateCcw size={13} />,
      isVisible: (rows) => rows.some((r) => stateOf(r) !== 0),
      onClick: (rows, clear) =>
        void setState(
          rows.filter((r) => stateOf(r) !== 0),
          0,
          "Restored",
          clear,
        ),
    },
  ];
  const remove: BulkAction<T> = {
    label: "Delete",
    icon: <Trash2 size={13} />,
    danger: true,
    isVisible: (rows) => rows.every((r) => stateOf(r) !== 1),
    onClick: async (rows, clear) => {
      if (await deleteTemplates(rows)) clear();
    },
  };
  return [...(canEdit ? edit : []), ...(canDelete ? [remove] : [])];
}
