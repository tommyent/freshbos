// Archive, restore and delete for projects in a list: Projects and a client's Projects tab.
import { useDeleteResource, useUpdateResource } from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { useToast } from "../../components/toast";

export function useProjectListActions() {
  const toast = useToast();
  const updateProject = useUpdateResource("projects");
  const delProject = useDeleteResource("projects");

  const archiveProject = async (p: GenericRow) => {
    try {
      await updateProject.mutateAsync({ sourceId: p.sourceId, body: { visibilityState: 2 } });
      toast(`Archived "${p.title}"`, "success");
    } catch (err) {
      toast(
        `Could not archive project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const restoreProject = async (p: GenericRow) => {
    try {
      await updateProject.mutateAsync({ sourceId: p.sourceId, body: { visibilityState: 0 } });
      toast(`Restored "${p.title}"`, "success");
    } catch (err) {
      toast(
        `Could not restore project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  /** Delete after confirmation. */
  const deleteProjects = async (rows: GenericRow[]) => {
    if (
      !window.confirm(
        `Delete ${rows.length} project(s)? You can restore them later from the deleted view.`,
      )
    )
      return;
    const results = await Promise.allSettled(rows.map((p) => delProject.mutateAsync(p.sourceId)));
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed) toast(`Deleted ${rows.length - failed} project(s); ${failed} failed`, "error");
    else toast(`Deleted ${rows.length} project(s)`, "success");
  };

  return { archiveProject, restoreProject, deleteProjects };
}
