import type { Page } from "@playwright/test";
import { expect, test } from "./helpers";

/**
 * Apps (/apps). The Expense Auto-Categorizer works on every expense and bank transaction in the
 * business, which the other specs share, so its runs are answered here; what a run does is tested in
 * src/server/services/banking-service.test.ts.
 */

type Run = {
  categorizedCount: number;
  bankTransactionsCategorized: number;
  createdExpensesCount: number;
};

/** Opens the categorizer with every run answered by `result`, and previews. */
async function previewCategorizer(page: Page, result: Run) {
  const runs: Array<{ dryRun: boolean }> = [];
  await page.route("**/api/apps/expense-categorizer/run", async (route) => {
    const body = route.request().postDataJSON() as { dryRun: boolean };
    runs.push(body);
    await route.fulfill({
      json: {
        ok: true,
        scannedExpenses: 3,
        taxBackfilledCount: 0,
        categorizedItems: [],
        ...result,
      },
    });
  });
  await page.goto("/apps");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Expense Auto-Categorizer" });
  await dialog.getByRole("button", { name: "Preview changes" }).click();
  await expect(dialog).toContainText("of 3 expense(s) would get a category");
  return { dialog, runs };
}

test("the Auto-Categorizer applies when only bank transactions are left", async ({ page }) => {
  const asked: string[] = [];
  page.on("dialog", (d) => asked.push(d.message()));
  const { dialog, runs } = await previewCategorizer(page, {
    categorizedCount: 0,
    bankTransactionsCategorized: 5,
    createdExpensesCount: 4,
  });
  await dialog.getByRole("button", { name: "Apply to 5 bank transactions" }).click();
  await expect(
    page.getByText(
      "Applied to 5 bank transactions. Created 4 expenses from the bank transactions.",
    ),
  ).toBeVisible();
  expect(asked).toEqual([
    "Set categories on 5 bank transactions? 4 new expenses will be created from the bank transactions. Bank transactions with no known category stay uncategorized. This can't be undone automatically.",
  ]);
  expect(runs.map((r) => r.dryRun)).toEqual([true, false]);
});

test("the Auto-Categorizer names expenses and bank transactions when it changes both", async ({
  page,
}) => {
  const { dialog } = await previewCategorizer(page, {
    categorizedCount: 1,
    bankTransactionsCategorized: 2,
    createdExpensesCount: 0,
  });
  await dialog.getByRole("button", { name: "Apply to 1 expense and 2 bank transactions" }).click();
  await expect(page.getByText("Applied to 1 expense and 2 bank transactions.")).toBeVisible();
});

test("the Auto-Categorizer has nothing to apply when nothing would change", async ({ page }) => {
  const { dialog } = await previewCategorizer(page, {
    categorizedCount: 0,
    bankTransactionsCategorized: 0,
    createdExpensesCount: 0,
  });
  await expect(dialog.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
});

test("Apps only says the cards with a status show one", async ({ page }) => {
  await page.goto("/apps");
  const main = page.getByRole("main");
  await expect(main).toContainText(
    "The payment, email and bank cards show whether they are set up on this install.",
  );
  await expect(main).not.toContainText("Each card shows");
});
