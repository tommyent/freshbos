import { apiIn, createBusiness } from "./business-helpers";
import { expectNoSeriousViolations } from "./axe-helpers";
import { OWNER, expect, test, today, uniq } from "./helpers";

/**
 * Settings → Backups: restoring a backup file says what it would lose, lists it afterwards, and the
 * invoice that was paid since isn't asked for again (src/server/backups/sending-log.ts). In a
 * business of its own. Going back to a moment needs Cloudflare: src/server/runtime/deletion.test.ts.
 */
test("restoring a backup file lists what was entered since, and asks nobody to pay twice", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  const biz = await createBusiness(page, uniq("Restored Studio"));
  const call = (method: "GET" | "POST", path: string, body?: unknown) =>
    apiIn(page, biz, method, path, body);
  const make = async (resource: string, body: unknown) =>
    (await call("POST", `/api/resources/${resource}`, body)).data as Record<string, any>;

  const client = await make("clients", { organization: "Globex", email: "ap@example.com" });
  const line = (rate: string) => ({
    clientSourceId: client.sourceId,
    createDate: today(-3),
    dueDate: today(27),
    lines: [{ name: "Design", quantity: "1", unitCost: rate }],
  });
  const paid = await make("invoices", { ...line("250.00"), status: "sent" });

  const { grant } = await call("POST", "/api/backups/authorize", {
    purpose: "download",
    password: OWNER.password,
  });
  const backup = await call("GET", `/api/backups/download?grant=${encodeURIComponent(grant)}`);
  expect(String(backup)).toContain("INSERT");

  // Entered after the backup.
  await make("payments", { invoiceSourceId: paid.sourceId, amount: "250.00", type: "Check" });
  await make("invoices", line("900.00"));
  for (const [vendor, amount] of [
    ["Example Hosting", "24.00"],
    ["Office Supply Co.", "61.15"],
  ])
    await make("expenses", { vendor, amount, date: today(), currencyCode: "USD" });

  await page.goto(`/settings/backups?business=${biz}`);
  const choose = (sql: string) =>
    page.locator('input[type="file"][accept^=".sql"]').setInputFiles({
      name: "database.sql",
      mimeType: "application/sql",
      buffer: Buffer.from(sql),
    });
  const dialog = page.getByRole("dialog", { name: "Restore from backup" });
  const others = String(backup).replace(/('books_of',\s*)'[^']+'/, "$1'biz_another'");
  expect(others).not.toBe(String(backup));
  await choose(others);
  await expect(dialog).toContainText("This file isn't from these books.");
  await expectNoSeriousViolations(page, "restore dialog of another file", testInfo);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await choose(String(backup));
  await expect(dialog).toContainText("You would lose what was entered since");
  for (const text of ["1 invoice, $900.00", "1 payment, $250.00", "2 expenses, $85.15"])
    await expect(dialog.getByRole("listitem").filter({ hasText: text })).toBeVisible();
  await expect(dialog).toContainText("Clients won't be billed twice.");
  await expectNoSeriousViolations(page, "restore dialog", testInfo);
  await dialog.getByRole("checkbox").check();
  await dialog.getByLabel("Your password").fill(OWNER.password);
  await dialog.getByRole("button", { name: "Restore from backup" }).click();

  const list = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "What was entered since" }) });
  await expect(list).toBeVisible({ timeout: 20_000 });
  for (const text of ["Example Hosting", "Office Supply Co.", "$900.00", "$250.00"])
    await expect(list.getByRole("row").filter({ hasText: text })).toBeVisible();
  await expect(page.getByText("Automatic billing is waiting for you.")).toHaveCount(0);
  await expectNoSeriousViolations(page, "list after a restore", testInfo);
  const download = page.waitForEvent("download");
  await list.getByRole("button", { name: "Download" }).click();
  expect((await download).suggestedFilename()).toMatch(/^entered-since-.*\.csv$/);

  // The invoice is unpaid again in these books, and says that it was paid.
  await page.goto(`/invoices/${paid.sourceId}?business=${biz}`);
  const bar = page.getByRole("status").filter({ hasText: "since these books were restored" });
  await expect(bar).toContainText("A payment of $250.00 on this invoice is gone");
  await bar.getByRole("button", { name: "It wasn't paid" }).click();
  await expect(bar).toHaveCount(0);

  await page.goto(`/settings/backups?business=${biz}`);
  await list.getByRole("button", { name: "Done with this list" }).click();
  await expect(list).toHaveCount(0);
});
