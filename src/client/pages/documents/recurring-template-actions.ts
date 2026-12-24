// Delete for recurring templates in a list: Recurring Templates and a client's tab.
import { useDeleteResource } from "../../lib/api";
import { useToast } from "../../components/toast";

export function useDeleteTemplates() {
  const toast = useToast();
  const deleteTemplate = useDeleteResource("recurringProfiles");
  /** Delete after confirmation. */
  return async (rows: { sourceId: string; sourceNumber?: string | null }[]) => {
    const one = rows.length === 1;
    const what = one
      ? `recurring template ${rows[0].sourceNumber ?? rows[0].sourceId}`
      : `${rows.length} recurring templates`;
    if (
      !window.confirm(
        `Delete ${what}? ${one ? "It stops" : "They stop"} issuing invoices. You can restore ${one ? "it" : "them"} from the deleted templates.`,
      )
    )
      return;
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
  };
}
