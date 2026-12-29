// A locked month keeps its figures, so a change to it shows, whatever made the change: these tests write
// to the database directly, the way an import or a mistake in the app would get past the lock date.
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { importDomainRecord } from "../importers";
import { listExportTables } from "./ops/admin";
import { runRestore } from "./ops/admin-restore";
import { syncPeriodCloses } from "./repositories/period-closes";
import { createTeamMemberRecord } from "./services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, `/api/${path}`, body);
  if (status < 200 || status >= 300) throw new Error(`${method} ${path} ${status} ${json.error}`);
  return json.data;
}
const lock = (financialLockDate: string) =>
  api("PUT", "settings/accounting", { financialLockDate });
const changes = () => api("GET", "reports/locked-months");
/** Keeps the new figures of what the page shows now. */
async function keepNew() {
  const { json } = await app.request("GET", "/api/reports/locked-months");
  return api("POST", "reports/locked-months", { version: json.version });
}
const auditRows = async () => {
  const path = "/api/reports/audit-log?start=2026-01-01&end=2026-12-31";
  const { json } = await app.request("GET", path);
  return json.rows
    .map((r: any) => String(r.cells.at(-2)))
    .filter((d: string) => d.includes("2026-01"));
};
const sql = (text: string) => app.sqlite.prepare(text).run();

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-03-20T15:00:00Z"), toFake: ["Date"] });
  app = createTestApp();
  await api("POST", "setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
});
afterEach(() => {
  app.close();
  vi.useRealTimers();
});

/** An expense of 40 in January, and an invoice of 100 plus 13% in January that is paid in February. */
async function books() {
  const client = await api("POST", "resources/clients", { organization: "Acme Inc." });
  const invoice = await api("POST", "resources/invoices", {
    clientSourceId: client.sourceId,
    createDate: "2026-01-10",
    status: "sent",
    lines: [{ name: "Design", qty: 1, unitCost: 100, taxName1: "HST", taxPercent1: 13 }],
  });
  await api("POST", "resources/payments", {
    invoiceSourceId: invoice.sourceId,
    amount: 113,
    date: "2026-02-05",
  });
  const expense = await api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    date: "2026-01-15",
    amount: 40,
  });
  return { client, invoice, expense };
}

it("says nothing while a locked month is as it was", async () => {
  await books();
  expect(await changes()).toEqual([]);
  await lock("2026-01-31");
  expect(await changes()).toEqual([]);
  // The open months are free to change.
  await api("POST", "resources/expenses", { vendor: "Later", date: "2026-02-10", amount: 9 });
  await lock("2026-02-28");
  expect(await changes()).toEqual([]);
});

it("shows the old and the new figures of a locked month that changed", async () => {
  const { expense } = await books();
  await lock("2026-02-28");
  sql(`UPDATE expenses SET amount = '55' WHERE source_id = '${expense.sourceId}'`);

  const [january, ...rest] = await changes();
  expect(rest).toEqual([]);
  expect(january).toMatchObject({ month: "2026-01", currency: "USD" });
  expect(january.keptAt.slice(0, 10)).toBe("2026-03-20");
  const by = new Map(january.figures.map((f: any) => [f.label, [f.before, f.after]]));
  expect(by.get("Total Expenses (cash basis)")).toEqual([40, 55]);
  expect([...by.values()]).toContainEqual([-40, -55]); // what left the cash account
  // The invoice didn't change, so its figures aren't listed.
  expect([...by.keys()].some((label) => String(label).startsWith("Sales"))).toBe(false);

  // Changed back: nothing left to say.
  sql(`UPDATE expenses SET amount = '40' WHERE source_id = '${expense.sourceId}'`);
  expect(await changes()).toEqual([]);
});

it("notices what only the cash basis shows", async () => {
  // February is open and January, when the payment came in, is locked.
  const client = await api("POST", "resources/clients", { organization: "Acme Inc." });
  const invoice = await api("POST", "resources/invoices", {
    clientSourceId: client.sourceId,
    createDate: "2026-02-10",
    status: "sent",
    lines: [{ name: "Design", qty: 1, unitCost: 100 }],
  });
  await api("POST", "resources/payments", {
    invoiceSourceId: invoice.sourceId,
    amount: 100,
    date: "2026-01-20",
  });
  await lock("2026-01-31");
  // An import that adds a tax inside the same total: January's payment is now partly tax.
  sql(`UPDATE invoice_lines SET amount = '80', unit_cost_amount = '80', tax_name_1 = 'HST',
       tax_rate_1 = '25', tax_amount_1 = '20' WHERE invoice_source_id = '${invoice.sourceId}'`);
  const [january] = await changes();
  expect(january.figures).toContainEqual({
    label: "Total Income (cash basis)",
    before: 100,
    after: 80,
  });
});

it("notices a record that turns up in a month that had none, or before the first one", async () => {
  await books();
  await lock("2026-02-28");
  await lock("");
  await api("POST", "resources/expenses", { vendor: "Old", date: "2025-06-03", amount: 7 });
  await lock("2026-02-28");
  const found = await changes();
  expect(found.map((c: any) => [c.month, c.keptAt])).toEqual([["2025-06", null]]);
  expect(found[0].figures).toContainEqual({
    label: "Total Expenses (cash basis)",
    before: 0,
    after: 7,
  });
});

it("compares a month that was reopened once it is locked again, until its new figures are kept", async () => {
  const { expense } = await books();
  await lock("2026-02-28");
  await lock("2025-12-31");
  await api("PUT", `resources/expenses/${expense.sourceId}`, { amount: 41 });
  expect(await changes()).toEqual([]); // open: nothing to compare
  await lock("2026-02-28");
  expect((await changes()).map((c: any) => c.month)).toEqual(["2026-01"]);

  vi.setSystemTime(new Date("2026-03-21T15:00:00Z"));
  await keepNew();
  expect(await changes()).toEqual([]);
  expect((await auditRows()).join()).toContain("total expenses (cash basis): 40 USD");
  sql(`UPDATE expenses SET amount = '42' WHERE source_id = '${expense.sourceId}'`);
  const [january] = await changes();
  expect(january.keptAt.slice(0, 10)).toBe("2026-03-21");
  expect(january.figures).toContainEqual({
    label: "Total Expenses (cash basis)",
    before: 41,
    after: 42,
  });
});

it("keeps only whole months that are over", async () => {
  const { expense } = await books();
  await lock("2026-01-20"); // January is half locked, so December is the last whole month
  sql(`UPDATE expenses SET amount = '50' WHERE source_id = '${expense.sourceId}'`);
  expect(await changes()).toEqual([]);
  await lock("2026-12-31"); // and March isn't over
  const march = await app.request("POST", "/api/resources/expenses", {
    vendor: "Now",
    date: "2026-03-19",
    amount: 5,
  });
  expect(march.status).toBe(409);
  const kept = app.sqlite.prepare("SELECT month FROM locked_months ORDER BY month").all();
  expect(kept).toEqual([{ month: "2025-12" }, { month: "2026-01" }, { month: "2026-02" }]);
});

it("keeps the figures at start-up of books that were locked before this existed", async () => {
  const { expense } = await books();
  await lock("2026-02-28");
  sql("DELETE FROM locked_months");
  expect(await changes()).toEqual([]);
  syncPeriodCloses(app.db);
  expect(await changes()).toEqual([]);
  sql(`UPDATE expenses SET amount = '55' WHERE source_id = '${expense.sourceId}'`);
  syncPeriodCloses(app.db); // a restart changes nothing
  expect((await changes()).map((c: any) => c.month)).toEqual(["2026-01"]);
});

it("isn't fooled by a new name for an account, a tax, a category or a client", async () => {
  const training = await api("POST", "resources/journalEntryAccounts", {
    accountName: "Training",
    accountNumber: "4100",
    accountType: "income",
  });
  const tax = await api("POST", "resources/taxes", { name: "HST", amount: "13" });
  const food = await api("POST", "resources/expenseCategories", { category: "Food" });
  const meals = await api("POST", "resources/expenseCategories", { category: "Meals out" });
  const { client } = await books();
  await api("POST", "resources/invoices", {
    clientSourceId: client.sourceId,
    createDate: "2026-01-12",
    status: "sent",
    lines: [{ name: "Course", qty: 1, unitCost: 50, accountSourceId: training.sourceId }],
  });
  await api("POST", "resources/expenses", {
    vendor: "Cafe",
    date: "2026-01-15",
    amount: 12,
    categorySourceId: food.sourceId,
  });
  await lock("2026-02-28");

  await api("PUT", `resources/journalEntryAccounts/${training.sourceId}`, {
    accountName: "Courses",
    accountNumber: "4150",
  });
  await api("PUT", `resources/taxes/${tax.sourceId}`, { name: "Harmonized", amount: "15" });
  await api("PUT", `resources/expenseCategories/${food.sourceId}`, { category: "Snacks" });
  await api("PUT", `resources/expenseCategories/${meals.sourceId}`, { category: "Food" });
  await api("PUT", `resources/clients/${client.sourceId}`, { organization: "Globex Inc." });
  expect(await changes()).toEqual([]);

  // A real change shows the account under the name it has now.
  sql(`UPDATE invoice_lines SET amount = '60', unit_cost_amount = '60' WHERE name = 'Course'`);
  sql("UPDATE invoices SET amount = '60', outstanding = '60' WHERE amount * 1 = 50");
  const [january] = await changes();
  expect(january.figures).toContainEqual({ label: "Courses (4150)", before: 50, after: 60 });
});

/** What the FreshBooks importer does with a record. */
const importRecord = (domain: string, record: Record<string, unknown>) =>
  importDomainRecord(
    {
      sqlite: app.sqlite,
      importedAt: "2026-03-20T15:00:00Z",
      identity: {
        userSourceId: "u-1",
        businessSourceId: "b-1",
        accountSourceId: "acct-1",
        baseCurrency: "USD",
        timezone: "UTC",
      },
    },
    domain as Parameters<typeof importDomainRecord>[1],
    record,
  );

it("follows a default account into an imported chart, whatever number it has there", async () => {
  await api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    date: "2026-01-15",
    amount: 85,
  });
  await lock("2026-02-28");
  await lock("");
  importRecord("journalEntryAccounts", {
    accountid: 801,
    account_number: "1030",
    account_name: "Cash",
    account_type: "asset",
  });
  await lock("2026-02-28");
  expect(await changes()).toEqual([]);

  // Another account takes the old number, and the money moves there: that is a change.
  await lock("");
  const reserve = await api("POST", "resources/journalEntryAccounts", {
    accountName: "Equipment reserve",
    accountNumber: "1000",
    accountType: "asset",
  });
  await api("POST", "resources/manualJournalEntries", {
    name: "Moved",
    userEnteredDate: "2026-01-20",
    currencyCode: "USD",
    lines: [
      { accountSourceId: "801", debit: "85", credit: 0 },
      { accountSourceId: reserve.sourceId, debit: 0, credit: "85" },
    ],
  });
  await lock("2026-02-28");
  expect((await changes())[0].figures).toEqual([
    { label: "Cash (1000)", before: -85, after: 0 }, // its number when it was locked
    { label: "Equipment reserve (1000)", before: 0, after: -85 },
  ]);
});

it("doesn't add up imported accounts that have no id or number", async () => {
  const post = (amount: string) => {
    for (const [id, side, name] of [
      ["d-1", "debit", "Petty cash"],
      ["d-2", "credit", "Till"],
    ] as const)
      importRecord("journalEntryDetails", {
        id,
        user_entered_date: "2026-01-20",
        account: { account_name: name, account_type: "asset" },
        entry: { entryid: "e-1" },
        [side]: { amount, code: "USD" },
      });
  };
  post("85.00");
  await lock("2026-02-28");
  await lock("");
  post("125.00");
  await lock("2026-02-28");
  expect((await changes())[0].figures).toEqual([
    { label: "Petty cash", before: 85, after: 125 },
    { label: "Till", before: -85, after: -125 },
  ]);
});

it("keeps only the new figures the admin was looking at", async () => {
  const { expense } = await books();
  await lock("2026-02-28");
  sql(`UPDATE expenses SET amount = '41' WHERE source_id = '${expense.sourceId}'`);
  const seen = await app.request("GET", "/api/reports/locked-months");
  sql(`UPDATE expenses SET amount = '42' WHERE source_id = '${expense.sourceId}'`);
  const late = await app.request("POST", "/api/reports/locked-months", {
    version: seen.json.version,
  });
  expect(late.status).toBe(409);
  expect((await app.request("POST", "/api/reports/locked-months", {})).status).toBe(400);
  expect((await changes())[0].figures).toContainEqual({
    label: "Cash (1000)",
    before: -40,
    after: -42,
  });
});

it("keeps the old figures when the Audit Log can't be written", async () => {
  const { expense } = await books();
  await lock("2026-02-28");
  sql(`UPDATE expenses SET amount = '41' WHERE source_id = '${expense.sourceId}'`);
  const { json } = await app.request("GET", "/api/reports/locked-months");
  sql(`CREATE TRIGGER no_events BEFORE INSERT ON app_events
       BEGIN SELECT RAISE(ABORT, 'full'); END`);
  const failed = await app.request("POST", "/api/reports/locked-months", { version: json.version });
  expect(failed.status).toBe(500);
  sql("DROP TRIGGER no_events");
  expect(await changes()).toEqual(json.data);
});

it("writes every old figure to the Audit Log in full", async () => {
  await books();
  for (let i = 1; i <= 9; i++) {
    const category = await api("POST", "resources/expenseCategories", {
      category: `Contract labor and professional fees for technical consulting and field services, division ${i}`,
    });
    await api("POST", "resources/expenses", {
      vendor: "Example Supplier",
      date: "2026-01-16",
      amount: i,
      categorySourceId: category.sourceId,
    });
  }
  await lock("2026-02-28");
  sql("UPDATE expenses SET amount = amount * 2");
  const [{ figures }] = await changes();
  expect(figures.length).toBeGreaterThan(10);
  await keepNew();
  const log = (await auditRows()).join("; ").toLowerCase();
  expect(log).not.toContain("…");
  for (const { label, before, after } of figures)
    expect(log).toContain(`2026-01 ${label}: ${before} USD → ${after} USD`.toLowerCase());
});

it("tells accounts with the same name apart", async () => {
  await lock("2026-02-28");
  await lock("");
  const savings: any[] = [];
  for (const accountNumber of ["1631", "1632"])
    savings.push(
      await api("POST", "resources/journalEntryAccounts", {
        accountName: "Savings",
        accountNumber,
        accountType: "asset",
      }),
    );
  await api("POST", "resources/manualJournalEntries", {
    name: "Set aside",
    userEnteredDate: "2026-01-20",
    currencyCode: "USD",
    lines: [
      { accountSourceId: savings[0].sourceId, debit: "85", credit: 0 },
      { accountSourceId: "default-1000", debit: 0, credit: "85" },
    ],
  });
  await lock("2026-02-28");
  const seen = await app.request("GET", "/api/reports/locked-months");
  expect(seen.json.data[0].figures).toContainEqual({
    label: "Savings (1631)",
    before: 0,
    after: 85,
  });

  // The same lines in another order are the same change.
  sql("UPDATE journal_entry_details SET id = 1000 - id");
  const again = await app.request("GET", "/api/reports/locked-months");
  expect(again.json.version).toBe(seen.json.version);

  // The same amount under the same name, but not in the account the admin saw.
  sql(`UPDATE journal_entry_details SET account_source_id = '${savings[1].sourceId}',
       account_number = '1632' WHERE account_source_id = '${savings[0].sourceId}'`);
  const late = await app.request("POST", "/api/reports/locked-months", {
    version: seen.json.version,
  });
  expect(late.status).toBe(409);
  expect((await changes())[0].figures).toContainEqual({
    label: "Savings (1632)",
    before: 0,
    after: 85,
  });
});

it("notices an account that moved to another part of the balance sheet", async () => {
  await lock("2025-12-31");
  const funding = await api("POST", "resources/journalEntryAccounts", {
    accountName: "Partner funding",
    accountNumber: "2625",
    accountType: "liability",
  });
  await api("POST", "resources/manualJournalEntries", {
    name: "Put in",
    userEnteredDate: "2026-01-20",
    currencyCode: "USD",
    lines: [
      { accountSourceId: "default-1000", debit: "85", credit: 0 },
      { accountSourceId: funding.sourceId, debit: 0, credit: "85" },
    ],
  });
  await lock("2026-02-28");
  await lock("");
  for (const table of ["journal_entry_accounts", "journal_entry_details"])
    sql(`UPDATE ${table} SET account_type = 'equity' WHERE account_number = '2625'`);
  await lock("2026-02-28");
  expect((await changes())[0].figures).toEqual([
    { label: "Partner funding (2625)", before: 85, after: 0 },
    { label: "Partner funding (2625)", before: 0, after: 85 },
  ]);
});

it("says that every figure was zero in a month that was the last one locked", async () => {
  await lock("2026-01-31");
  await lock("");
  await api("POST", "resources/expenses", { vendor: "Late", date: "2026-01-20", amount: 7 });
  await lock("2026-01-31");
  expect(await changes()).toMatchObject([{ month: "2026-01", keptAt: null }]);
});

it("starts over when a backup from before these figures is restored", async () => {
  await books();
  type Row = Record<string, string | number | null>;
  const tables = listExportTables(app.sqlite)
    .tables.filter(({ name }) => name !== "locked_months")
    .map(({ name }) => {
      const all = app.sqlite.prepare(`SELECT * FROM "${name}"`).all() as Row[];
      const rows =
        name === "schema_migrations" ? all.filter((r) => r.name !== "locked_months") : all;
      return { name, columns: Object.keys(rows[0] ?? {}), rows };
    });
  await api("POST", "resources/expenses", { vendor: "Newer", date: "2026-01-17", amount: 24 });
  await lock("2026-02-28");

  const { restoreId } = runRestore(app, {
    step: "start",
    tables: tables.map((table) => ({ ...table, rows: table.rows.length })),
  }) as { restoreId: string };
  for (const { name, rows } of tables)
    if (rows.length) runRestore(app, { step: "rows", restoreId, table: name, rows });
  runRestore(app, { step: "commit", restoreId });
  await lock("2026-02-28");
  expect(await changes()).toEqual([]);
});

it("keeps a month that was locked on its last day before the books are unlocked", async () => {
  const { expense } = await books();
  vi.setSystemTime(new Date("2026-01-31T15:00:00Z"));
  await lock("2026-01-31");
  vi.setSystemTime(new Date("2026-02-01T15:00:00Z"));
  await lock("");
  await api("PUT", `resources/expenses/${expense.sourceId}`, { amount: 41 });
  await lock("2026-01-31");
  expect((await changes()).map((c: any) => c.month)).toEqual(["2026-01"]);
});

it("is for members who see the financial reports, and only an admin can keep new figures", async () => {
  const { expense } = await books();
  await lock("2026-01-31");
  sql(`UPDATE expenses SET amount = '55' WHERE source_id = '${expense.sourceId}'`);
  const owner = app.getCookie();
  const as = async (role: string) => {
    const member = createTeamMemberRecord(
      app.db,
      { email: `${role}@example.com`, firstName: "Ada", role },
      { status: "Active" },
    );
    app.setCookie(app.sessionCookie(member.userSourceId));
    const get = (await app.request("GET", "/api/reports/locked-months")).status;
    const keep = (await app.request("POST", "/api/reports/locked-months", { version: "" })).status;
    app.setCookie(owner);
    return { get, keep };
  };
  expect(await as("employee")).toEqual({ get: 403, keep: 403 });
  expect(await as("accountant")).toEqual({ get: 200, keep: 403 });
  expect(await changes()).toHaveLength(1);
});
