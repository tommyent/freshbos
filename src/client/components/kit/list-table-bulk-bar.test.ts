// Restore leads the Bulk Actions menu in archived and deleted views (#346).
import { expect, it } from "vite-plus/test";
import { pinRestore } from "./ListTable";

it("puts Restore first and keeps the other actions in order", () => {
  const actions = ["Send by Email", "Print", "Restore", "Delete"].map((label) => ({ label }));
  expect(pinRestore(actions).map((a) => a.label)).toEqual([
    "Restore",
    "Send by Email",
    "Print",
    "Delete",
  ]);
});
