/**
 * A deleted record comes back as it was: only its state changes, never its values, its links or a
 * report. Both ways of restoring one are tried, the Restore action and the save the pages send.
 */
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { KNOWN_REPORT_TYPES, runReport } from "./repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const app = createTestApp();
const made: Record<string, string> = {};

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, `/api/${path}`, body);
  expect(status, `${method} ${path}: ${json.error}`).toBeLessThan(300);
  return json.data ?? json;
}
async function add(kind: string, body: Record<string, unknown>, name = kind) {
  made[name] = String((await api("POST", `resources/${kind}`, body)).sourceId);
  return made[name];
}
/** Adds a bank line and matches the record to it, as Banking does. */
async function bankLine(amount: number, date: string, type: string, sourceId: string) {
  const line = { bankConnectionSourceId: made.bankConnections, date, amount, merchant: type };
  const id = await add("bankTransactions", line);
  await api("POST", `banking/transactions/${id}/match`, { type, sourceId });
}

beforeAll(async () => {
  await api("POST", "setup", {
    business: { ...TEST_BUSINESS, currency: "USD", locale: "en-US" },
    owner: TEST_OWNER,
  });
  const clientSourceId = await add("clients", { organization: "Acme Inc." });
  await add("taxes", { name: "Tax A", amount: "5" });
  await add("items", { name: "Widget", unitCost: 10, inventory: "20" });
  await add("services", { name: "Design" });
  const projectSourceId = await add("projects", { title: "Site", clientSourceId });
  const date = "2026-06-05";
  const lines = [{ name: "Work", qty: 3, unitCost: 33.33, taxName1: "Tax A", taxAmount1: 5 }];
  const sent = { clientSourceId, status: "sent", createDate: date, lines };
  await add("invoices", {
    ...sent,
    discountValue: "10",
    lines: [...lines, { name: "Widget", itemSourceId: made.items, qty: 2, unitCost: 10 }],
  });
  await add("estimates", { clientSourceId, createDate: date, lines });
  const invoiceSourceId = await add("invoices", sent, "paidInvoice");
  // More than the invoice: the rest is the client's credit.
  const paid = { invoiceSourceId, clientSourceId, amount: "150.00", date, type: "Check" };
  await add("payments", paid);
  await add("creditNotes", {
    clientSourceId,
    creditType: "goodwill",
    date,
    lines: [{ name: "Sorry", qty: 1, unitCost: 20 }],
  });
  await add("otherIncomes", { source: "Birch", category: "Other", date, amount: "64.00" });
  await add("expenseCategories", { name: "Yarn" });
  const spent = { vendor: "Linen Mill", date, amount: "84.00", taxName1: "Tax A", taxAmount1: "4" };
  await add("expenses", { ...spent, projectSourceId });
  const vendorSourceId = await add("billVendors", { name: "Paper Co.", currencyCode: "USD" });
  const billSourceId = await add("bills", {
    vendorSourceId,
    issue_date: date,
    due_date: "2026-07-05",
    lines: [{ category: "Supplies", quantity: 2, unitCost: "50.00", amount: "100.00" }],
  });
  await add("billPayments", { billSourceId, vendorSourceId, amount: "20.00", date, type: "Check" });
  const template = { frequency: "m", status: "active", createDate: "2099-01-05", lines };
  await add("recurringProfiles", { clientSourceId, ...template });
  await add("retainers", {
    clientSourceId,
    title: "Care",
    amount: "500",
    period: "month",
    startDate: "2099-01-01",
  });
  await add("checkoutLinks", { name: "Consulting", amount: "100" });

  const account = { institutionName: "Fog Bank", accountName: "Daily", accountType: "checking" };
  await add("bankConnections", account);
  await bankLine(-150, date, "payment", made.payments);
  await bankLine(-64, date, "other_income", made.otherIncomes);
  await bankLine(20, date, "bill_payment", made.billPayments);
  await bankLine(84, date, "expense", made.expenses);

  // One deposit made of two records, one record paid in with two deposits, and one charge of two expenses.
  const income = (amount: string, name: string) =>
    add("otherIncomes", { source: "Birch", category: "Other", date, amount }, name);
  const line = (amount: number, name: string) => {
    const at = { bankConnectionSourceId: made.bankConnections, date };
    return add("bankTransactions", { ...at, amount, merchant: name }, name);
  };
  const matchSeveral = (id: string, type: string, records: string[], more: string[] = []) =>
    api("POST", `banking/transactions/${id}/match-several`, {
      records: records.map((sourceId) => ({ type, sourceId })),
      additionalTransactionIds: more,
    });
  const part = await income("60.00", "partOfDeposit");
  const rest = await income("40.00", "restOfDeposit");
  await matchSeveral(await line(-100, "deposit"), "other_income", [part, rest]);
  const whole = await income("90.00", "twoDeposits");
  const second = await line(-40, "second");
  await matchSeveral(await line(-50, "first"), "other_income", [whole], [second]);
  const spend = (amount: string, name: string) =>
    add("expenses", { vendor: "Paper Co.", date, amount }, name);
  const paper = await spend("30.00", "partOfCharge");
  await matchSeveral(await line(50, "charge"), "expense", [paper, await spend("20.00", "other")]);
});
afterAll(() => app.close());

/** Not the books: logs and history, counters, and when something was last saved. */
const LOGS =
  /^(sqlite_|app_events|app_meta|record_changes|request_receipts|recurring_profile_events)/;
const LOG_COLUMNS = new Set(["id", "created_at", "updated_at", "raw_json", "audit_logs_json"]);

function books() {
  const all: Record<string, unknown> = {};
  const { sqlite } = app;
  for (const { name } of sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>) {
    if (LOGS.test(name)) continue;
    all[name] = (sqlite.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>)
      .map((row) =>
        JSON.stringify(Object.entries(row).filter(([column]) => !LOG_COLUMNS.has(column))),
      )
      .sort();
  }
  const span = { start: "2026-01-01", end: "2026-12-31", asOf: "2026-12-31", currency: "USD" };
  for (const type of KNOWN_REPORT_TYPES)
    for (const method of ["accrual", "cash"] as const) {
      const { generatedAt: _at, ...report } = runReport(app.db, type, { ...span, method });
      if (type !== "audit-log") all[`${type} ${method}`] = report;
    }
  return all;
}

const KINDS = [
  "clients",
  "taxes",
  "items",
  "services",
  "projects",
  "invoices",
  "estimates",
  "payments",
  "creditNotes",
  "otherIncomes",
  "expenseCategories",
  "expenses",
  "bills",
  "billPayments",
  "billVendors",
  "recurringProfiles",
  "retainers",
  "checkoutLinks",
  // Matched to the bank together with others.
  "partOfDeposit",
  "twoDeposits",
  "partOfCharge",
];
const RESOURCE: Record<string, string> = {
  partOfDeposit: "otherIncomes",
  twoDeposits: "otherIncomes",
  partOfCharge: "expenses",
};
const pathOf = (name: string, kind = RESOURCE[name] ?? name) => `resources/${kind}/${made[name]}`;

for (const way of ["the Restore action", "a save"])
  it.each(KINDS)(`brings back deleted %s as they were, by ${way}`, async (kind) => {
    const was = books();
    const path = pathOf(kind);
    await api("DELETE", path);
    expect(books()).not.toEqual(was);
    if (way === "a save") await api("PUT", path, { visibilityState: 0 });
    else await api("POST", `${path}/actions/restore`, {});
    expect(books()).toEqual(was);
  });

/** The records a bank line is matched to. */
function matchedTo(line: string) {
  const rows = app.sqlite
    .prepare(
      `SELECT match_source_id AS id FROM bank_transaction_matches
       WHERE bank_transaction_source_id = @line AND match_source_id IS NOT NULL
       UNION ALL SELECT match_source_id FROM bank_transaction_match_records
       WHERE bank_transaction_source_id = @line`,
    )
    .all({ line: made[line] }) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

it("matches a deposit again once all of its records are back", async () => {
  const income = (name: string) => pathOf(name, "otherIncomes");
  await api("DELETE", income("partOfDeposit"));
  await api("DELETE", income("restOfDeposit"));
  await api("PUT", income("partOfDeposit"), { visibilityState: 0 });
  expect(matchedTo("deposit")).toEqual([]);
  await api("PUT", income("restOfDeposit"), { visibilityState: 0 });
  expect(matchedTo("deposit")).toEqual([made.partOfDeposit, made.restOfDeposit]);
});

it("leaves a bank line alone when it or the record is no longer what it was", async () => {
  const date = "2026-06-06";
  const income = (amount: string, name: string) =>
    add("otherIncomes", { source: "Elm", category: "Other", date, amount }, name);
  const matched = async (amount: number, name: string) => {
    await bankLine(-amount, date, "other_income", await income(String(amount), name));
    made[`${name}Line`] = made.bankTransactions;
    return pathOf(name, "otherIncomes");
  };

  // One of the two lines of a record was matched to another record meanwhile.
  await api("DELETE", pathOf("twoDeposits"));
  const sourceId = await income("40.00", "elm");
  const match = { type: "other_income", sourceId };
  await api("POST", `banking/transactions/${made.second}/match`, match);
  await api("PUT", pathOf("twoDeposits"), { visibilityState: 0 });
  expect(matchedTo("first")).toEqual([]);
  expect(matchedTo("second")).toEqual([made.elm]);

  // Restored with another amount, then deleted and restored as it is.
  const oak = await matched(25, "oak");
  await api("DELETE", oak);
  await api("PUT", oak, { visibilityState: 0, amount: "20.00" });
  await api("DELETE", oak);
  await api("PUT", oak, { visibilityState: 0 });
  expect(matchedTo("oakLine")).toEqual([]);

  // The line's currency was corrected while the record was deleted.
  const ash = await matched(15, "ash");
  await api("DELETE", ash);
  await api("PUT", pathOf("ashLine", "bankTransactions"), { currencyCode: "EUR" });
  await api("PUT", ash, { visibilityState: 0 });
  expect(matchedTo("ashLine")).toEqual([]);
});
