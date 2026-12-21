import type { Page } from "@playwright/test";
import { expectNoSeriousViolations } from "./axe-helpers";
import { api, create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";

/**
 * Banking: a bank account added by hand with its opening balance, a statement CSV imported into it,
 * one deposit matched to several payments, and the account's own ledger account (Posts To) in the
 * reports. Each test works on its own uniquely named account, so reports are read by its row.
 */

async function connection(page: Page, sourceId: string) {
  return (await api(page, "GET", `/api/resources/bankConnections/${sourceId}`)).data;
}

async function connectionNamed(page: Page, accountName: string) {
  const { data } = await api(page, "GET", "/api/resources/bankConnections");
  return (data as Array<Record<string, any>>).find((c) => c.accountName === accountName);
}

const rowNamed = (page: Page, name: string) =>
  page.getByRole("row").filter({ has: page.getByRole("cell", { name: new RegExp(name) }) });

test("a bank account added by hand: opening balance in the Balance Sheet and General Ledger, then it becomes a credit card", async ({
  page,
}) => {
  const institution = uniq("Example Savings Bank");
  const accountName = uniq("Operating");

  // Banking → Add Bank Account → Manual account.
  await page.goto("/banking");
  await page.getByRole("button", { name: "Add Bank Account" }).click();
  const add = page.getByRole("dialog", { name: "Add a Bank Account" });
  await expect(add.getByRole("tab", { name: "Manual account" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await add.getByLabel("Bank / Institution").fill(institution);
  await add.getByLabel("Account Name").fill(accountName);
  await add.getByLabel("Last 4 digits (optional)").fill("4321");
  await add.getByRole("button", { name: "Add account" }).click();
  await expect(add).toBeHidden();
  await expect(page.getByRole("main")).toContainText(`${accountName} · •••• 4321 · checking`);
  await expect.poll(async () => (await connectionNamed(page, accountName))?.status).toBe("manual");
  const account = (await connectionNamed(page, accountName))!;
  // It has its own account in the chart of accounts from the start (#832).
  expect(account.accountSourceId).toBeTruthy();

  // Accounting → Set opening balance: $1,500.00 as of today.
  await page.goto("/accounting");
  const label = `${accountName} (•••• 4321)`;
  const row = page.getByRole("row").filter({ hasText: label });
  await row.getByRole("button", { name: "Set opening balance" }).click();
  const opening = page.getByRole("dialog").filter({ hasText: "Set Opening Balance" });
  await opening.getByLabel(/Opening Balance Amount/).fill("1500");
  await opening.getByRole("button", { name: "Save Opening Balance" }).click();
  await expect(opening).toBeHidden();
  await expect(row).toContainText("$1,500.00");
  await expect
    .poll(async () => (await connection(page, account.sourceId)).rawJson?.openingBalance)
    .toBe("1500.00");

  // Balance Sheet: the account's own line holds the opening balance.
  await page.goto(`/reports/balance-sheet?asOf=${today()}`);
  await expect(rowNamed(page, accountName).getByRole("cell").last()).toHaveText("$1,500.00");

  // General Ledger for that account: the opening entry, as a debit, and the balance it leaves.
  await page.goto(
    `/reports/general-ledger?account=${account.accountSourceId}&start=${today()}&end=${today()}`,
  );
  const main = page.getByRole("main");
  await expect(main).toContainText(accountName);
  await expect(main).toContainText(/Opening Balance/i);
  await expect(main).toContainText("$1,500.00");

  // Banking → Change type → Credit Card.
  await page.goto("/banking");
  await page.getByRole("button", { name: `Change type of ${institution} ${accountName}` }).click();
  const change = page.getByRole("dialog", { name: "Change account type" });
  await change.getByRole("combobox", { name: /Account type of/ }).selectOption("Credit Card");
  await change.getByRole("button", { name: "Save" }).click();
  await expect(change).toBeHidden();
  await expect(page.getByRole("main")).toContainText(`${accountName} · •••• 4321 · credit card`);
  expect((await connection(page, account.sourceId)).accountType).toBe("credit_card");
});

test("a statement CSV is imported into a bank account, and importing it again skips every row", async ({
  page,
}) => {
  const institution = uniq("Example Bank");
  const accountName = uniq("Checking");
  const bank = await create(page, "bankConnections", {
    institutionName: institution,
    accountName,
    accountType: "checking",
    status: "manual",
    provider: "manual",
  });
  const tag = Math.random().toString(36).slice(2, 8);
  const deposit = `Deposit Acme ${tag}`;
  const charge = `Northwind Supplies ${tag}`;
  const csv = [
    "Date,Description,Amount",
    `${today(-2)},${deposit},660.00`,
    `${today(-1)},${charge},-105.25`,
  ].join("\n");

  const importCsv = async () => {
    await page.goto("/banking");
    await page.getByRole("button", { name: "Import Statement" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Import Bank Statement" });
    await dialog.getByRole("button", { name: /^Account \*/ }).click();
    await page.getByRole("option", { name: `${institution} — ${accountName}` }).click();
    await expect(dialog.getByRole("button", { name: /^Account \*/ })).toContainText(accountName);
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "statement.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(csv),
    });
    await expect(dialog).toContainText("statement.csv");
    await dialog.getByRole("button", { name: "Preview" }).click();
    return dialog;
  };

  const dialog = await importCsv();
  // A signed Amount column: positive is money in.
  await expect(dialog.getByRole("row").filter({ hasText: deposit })).toContainText("Money in");
  await expect(dialog.getByRole("row").filter({ hasText: charge })).toContainText("Money out");
  await dialog.getByRole("button", { name: "Import 2 transaction(s)" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Imported 2 transaction(s)").first()).toBeVisible();

  const lines = async () =>
    (
      (await api(page, "GET", "/api/resources/bankTransactions")).data as Array<Record<string, any>>
    ).filter((t) => t.bankConnectionSourceId === bank.sourceId);
  await expect.poll(async () => (await lines()).length).toBe(2);
  const byMerchant = Object.fromEntries(
    (await lines()).map((t) => [String(t.merchant || t.description), Number(t.amount)]),
  );
  // Stored as the bank sees it: money in is negative, money out positive.
  expect(Object.values(byMerchant).sort((a, b) => a - b)).toEqual([-660, 105.25]);

  // The same file again: both rows are already there, so there's nothing to import.
  const again = await importCsv();
  await expect(again.getByRole("button", { name: "Import 0 transaction(s)" })).toBeDisabled();
  await again.getByRole("button", { name: "Cancel" }).click();
  expect(await lines()).toHaveLength(2);
});

test("one deposit matched to several payments posts them to the bank account's own ledger account", async ({
  page,
}, testInfo) => {
  const accountName = uniq("Deposits Checking");
  const bank = await create(page, "bankConnections", {
    institutionName: "Example Bank",
    accountName,
    accountType: "checking",
    status: "manual",
    provider: "manual",
  });
  const client = await createClient(page);
  for (const amount of [300, 125.5]) {
    const invoice = await createInvoice(page, client.sourceId, amount);
    await create(page, "payments", {
      invoiceSourceId: invoice.sourceId,
      amount,
      date: today(),
      type: "Check",
    });
  }
  const merchant = uniq("Mobile Deposit");
  // Money in is stored negative.
  await create(page, "bankTransactions", {
    bankConnectionSourceId: bank.sourceId,
    date: today(),
    amount: -425.5,
    merchant,
  });
  const { reconciliation } = await api(page, "POST", "/api/banking/reconciliations", {
    bankConnectionSourceId: bank.sourceId,
    statementStartDate: today(-1),
    statementEndDate: today(),
    openingBalance: "0",
    endingBalance: "425.50",
  });

  await page.goto(`/banking/reconcile/${reconciliation.sourceId}`);
  await page
    .getByRole("row", { name: new RegExp(merchant) })
    .getByRole("button", { name: /Match/ })
    .click();
  await page.getByRole("button", { name: "Match several records…" }).click();
  const dialog = page.getByRole("dialog", { name: `Match ${merchant} to several records` });
  await expect(dialog).toContainText("Money in $425.50");
  await dialog.getByRole("searchbox", { name: "Search records" }).fill(client.organization);
  const boxes = dialog.getByRole("checkbox");
  await expect(boxes).toHaveCount(2);
  await expectNoSeriousViolations(page, "Match several dialog", testInfo, '[role="dialog"]');

  const match = dialog.getByRole("button", { name: "Match", exact: true });
  await boxes.nth(0).check();
  // One payment isn't the whole deposit.
  await expect(match).toBeDisabled();
  await boxes.nth(1).check();
  await expect(dialog).toContainText("2 chosen: $425.50 of $425.50");
  await match.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("row", { name: new RegExp(merchant) })).toContainText("2 records");

  // Accounting: the account posts to its own account in the chart of accounts.
  await page.goto("/accounting");
  const postsTo = page.getByRole("combobox", { name: `Account ${accountName} posts to` });
  await expect(postsTo.locator("option:checked")).toContainText(accountName);
  // Trial Balance: the deposit's payments moved into that account (a debit of $425.50).
  await page.goto(`/reports/trial-balance?asOf=${today()}`);
  await expect(rowNamed(page, accountName)).toContainText("$425.50");
});

/** Opens a reconciliation in progress for a new bank account. */
async function openReconciliation(page: Page, accountName: string) {
  const bank = await create(page, "bankConnections", {
    institutionName: "Example Bank",
    accountName,
  });
  const { reconciliation } = await api(page, "POST", "/api/banking/reconciliations", {
    bankConnectionSourceId: bank.sourceId,
    statementEndDate: today(),
    openingBalance: "0",
    endingBalance: "10.00",
  });
  await page.goto(`/banking/reconcile/${reconciliation.sourceId}`);
}

test("leaving while a reconciliation is being deleted doesn't bring you back", async ({ page }) => {
  await openReconciliation(page, uniq("Slow Checking"));
  let finishDelete = () => {};
  const held = new Promise<void>((resolve) => (finishDelete = resolve));
  await page.route("**/api/banking/reconciliations/*", async (route) => {
    if (route.request().method() === "DELETE") await held;
    await route.continue();
  });
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("link", { name: "Clients", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Clients", exact: true })).toBeVisible();

  const deleted = page.waitForResponse((r) => r.request().method() === "DELETE");
  finishDelete();
  expect((await deleted).ok()).toBe(true);
  // Long enough for the page to have moved.
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(/\/clients$/);
});

test("deleting a reconciliation in progress goes back to the list without fetching it again", async ({
  page,
}) => {
  const accountName = uniq("Statement Checking");
  await openReconciliation(page, accountName);
  const refused: string[] = [];
  page.on("response", (r) => {
    if (r.status() >= 400) refused.push(`${r.request().method()} ${r.url()}`);
  });
  await page.getByRole("button", { name: "Delete", exact: true }).click();

  await expect(
    page.getByRole("heading", { name: "Bank Reconciliation", exact: true }),
  ).toBeVisible();
  // The account can start a new one: the list was refreshed.
  await expect(
    page
      .getByRole("row", { name: new RegExp(accountName) })
      .getByRole("button", { name: "Reconcile" }),
  ).toBeVisible();
  await expect(page.getByText("Reconciliation not found")).toHaveCount(0);
  expect(refused).toEqual([]);
});

test("a bank account shows its balance only when one was given", async ({ page }) => {
  const unknown = uniq("No Balance");
  const zero = uniq("Zero Balance");
  await create(page, "bankConnections", { institutionName: "Example Bank", accountName: unknown });
  await create(page, "bankConnections", {
    institutionName: "Example Bank",
    accountName: zero,
    balance: 0,
  });
  await page.goto("/banking");
  const card = (name: string) => page.locator("section.card").filter({ hasText: name });
  await expect(card(zero)).toContainText("Balance $0.00");
  await expect(card(unknown)).toContainText("0 transactions");
  await expect(card(unknown)).not.toContainText("Balance $");
  // Accounting → Your Bank Accounts shows it the same way.
  await page.goto("/accounting");
  await expect(page.getByRole("row", { name: new RegExp(zero) })).toContainText("$0.00");
  await expect(page.getByRole("row", { name: new RegExp(unknown) })).not.toContainText("$0.00");
});

test("the transaction list signs money out as well as money in", async ({ page }) => {
  const accountName = uniq("Signs Checking");
  const bank = await create(page, "bankConnections", {
    institutionName: "Example Bank",
    accountName,
  });
  for (const [merchant, amount] of [
    ["Paper Store", 25],
    ["Deposit Acme", -100],
    ["Waived Fee", 0],
  ] as const)
    await create(page, "bankTransactions", {
      bankConnectionSourceId: bank.sourceId,
      date: today(),
      merchant,
      amount,
    });
  await page.goto("/banking");
  const card = page.locator("section.card").filter({ hasText: accountName });
  await card.getByRole("button", { name: "Show transactions" }).click();
  const amountOf = (merchant: string) =>
    card
      .getByRole("row", { name: new RegExp(merchant) })
      .getByRole("cell")
      .nth(3);
  // As in the import preview.
  await expect(amountOf("Paper Store")).toHaveText("−$25.00");
  await expect(amountOf("Deposit Acme")).toHaveText("+$100.00");
  await expect(amountOf("Waived Fee")).toHaveText("$0.00");
});
