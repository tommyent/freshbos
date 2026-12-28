/** A deleted invoice comes back when what it billed is as it was, and nothing is billed twice. */
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import {
  importRecordBatch,
  linkTimeEntriesToInvoices,
  recordSourceExport,
} from "../importers/records";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const app = createTestApp();
let clientSourceId = "";
let vendorSourceId = "";

async function api(method: string, path: string, body?: unknown, ok = 200) {
  const { status, json } = await app.request(method, `/api/${path}`, body);
  if (ok === 200) expect(status, `${method} ${path}: ${json.error}`).toBeLessThan(300);
  else expect(status, JSON.stringify(json)).toBe(ok);
  return json.data ?? json;
}
const add = (kind: string, body: unknown) => api("POST", `resources/${kind}`, body);
/** Restores an invoice both ways, the Restore action and an edit: they refuse the same things. */
const restore = async (kind: string, id: string, ok = 200) => {
  if (ok !== 200 && kind === "invoices")
    await api("PUT", `resources/${kind}/${id}`, { visibilityState: 0 }, ok);
  return api("POST", `resources/${kind}/${id}/actions/restore`, {}, ok);
};
const remove = (kind: string, id: string) => api("DELETE", `resources/${kind}/${id}`);
const client = async (organization: string) =>
  (await add("clients", { organization })).sourceId as string;

beforeAll(async () => {
  await api("POST", "setup", {
    business: { ...TEST_BUSINESS, currency: "USD", locale: "en-US" },
    owner: TEST_OWNER,
  });
  clientSourceId = (await add("clients", { organization: "Acme Inc." })).sourceId;
  vendorSourceId = (await add("billVendors", { name: "Paper Co.", currencyCode: "USD" })).sourceId;
});
afterAll(() => app.close());

/** An $80 billable expense on a deleted invoice. */
async function expenseOfDeletedInvoice() {
  const expense = await api("POST", "expenses", {
    clientSourceId,
    vendor: "Linen Mill",
    date: "2026-06-05",
    amount: "80.00",
    currencyCode: "USD",
    billable: true,
  });
  const invoice = await add("invoices", {
    clientSourceId,
    status: "sent",
    createDate: "2026-06-06",
    lines: [{ name: "Fabric", qty: 1, unitCost: 80, expenseSourceId: expense.sourceId }],
  });
  await remove("invoices", invoice.sourceId);
  return { expense: expense.sourceId as string, invoice: invoice.sourceId as string };
}

it.each([
  ["personal", () => ({ isPersonal: true, billable: false })],
  ["not billable", () => ({ billable: false })],
  ["for another amount", () => ({ amount: "50.00" })],
  ["in another currency", () => ({ currencyCode: "JPY", amount: "80" })],
  [
    "another client's",
    async () => ({
      clientSourceId: (await add("clients", { organization: "Dune Yarn" })).sourceId as string,
    }),
  ],
])("doesn't bring back an invoice whose expense is now %s", async (_label, change) => {
  const { expense, invoice } = await expenseOfDeletedInvoice();
  await api("PUT", `expenses/${expense}`, await change());
  await restore("invoices", invoice, 409);
  expect((await api("GET", `resources/expenses/${expense}`)).invoiceSourceId ?? null).toBeNull();
});

it("brings back an invoice whose expense is as it was", async () => {
  const { expense, invoice } = await expenseOfDeletedInvoice();
  await restore("invoices", invoice);
  expect((await api("GET", `resources/expenses/${expense}`)).invoiceSourceId).toBe(invoice);
});

it("doesn't bring back an invoice without the expense that was deleted after it", async () => {
  const { expense, invoice } = await expenseOfDeletedInvoice();
  await remove("expenses", expense);
  await restore("invoices", invoice, 409);
  await restore("expenses", expense);
  await restore("invoices", invoice);
  expect((await api("GET", `resources/expenses/${expense}`)).invoiceSourceId).toBe(invoice);
});

/** An hour of time on a deleted invoice. */
async function hourOfDeletedInvoice() {
  const entry = await add("timeEntries", {
    clientSourceId,
    startedAt: "2026-04-02T09:00:00Z",
    duration: 3600,
    billable: true,
  });
  const bill = (hours: number) =>
    add("invoices", {
      clientSourceId,
      status: "sent",
      lines: [{ name: "Work", qty: hours, unitCost: 100, modernTimeEntries: [entry.sourceId] }],
    });
  const invoice = await bill(1);
  await remove("invoices", invoice.sourceId);
  return { entry: entry.sourceId as string, invoice: invoice.sourceId as string, bill };
}

it("doesn't bring back an invoice whose time was deleted since", async () => {
  const { entry, invoice } = await hourOfDeletedInvoice();
  await remove("timeEntries", entry);
  await restore("invoices", invoice, 409);
});

it("doesn't take time back from the client it was given to", async () => {
  const { entry, invoice } = await hourOfDeletedInvoice();
  const other = await client("Dune Yarn");
  await api("PUT", `resources/timeEntries/${entry}`, { clientSourceId: other });
  await restore("invoices", invoice, 409);
  expect((await api("GET", `resources/timeEntries/${entry}`)).clientSourceId).toBe(other);
});

it("checks time against what this invoice billed, not what a later one did", async () => {
  const { entry, invoice, bill } = await hourOfDeletedInvoice();
  await api("PUT", `resources/timeEntries/${entry}`, { duration: 7200 });
  const second = await bill(2);
  await restore("invoices", invoice, 409);
  await remove("invoices", second.sourceId);
  await restore("invoices", invoice, 409);
  await restore("invoices", second.sourceId);
});

it("bills nothing while a deleted invoice's lines are edited", async () => {
  const { entry, invoice, bill } = await hourOfDeletedInvoice();
  const lines = [{ name: "Work", qty: 1, unitCost: 90, modernTimeEntries: [entry] }];
  await api("PUT", `resources/invoices/${invoice}`, { lines });
  expect((await api("GET", `resources/timeEntries/${entry}`)).billed).toBe(false);
  await restore("invoices", invoice);
  expect((await api("GET", `resources/timeEntries/${entry}`)).billed).toBe(true);
  expect((await bill(1).catch(String)).toString()).toMatch(/already billed on invoice/);
});

it("brings back an invoice an earlier version deleted, unless its time changed", async () => {
  const { entry, invoice } = await hourOfDeletedInvoice();
  // What it wrote: nothing on the invoice, and on the time what the last invoice billed.
  app.sqlite.exec(
    `UPDATE invoices SET raw_json = json_remove(raw_json, '$.when_deleted') WHERE source_id = '${invoice}';
     UPDATE time_entries SET raw_json = json_set(raw_json, '$.billed_as',
       json('{"duration":3600,"date":"2026-04-02","project":null}')) WHERE source_id = '${entry}'`,
  );
  await api("PUT", `resources/timeEntries/${entry}`, { duration: 7200 });
  await restore("invoices", invoice, 409);
  await api("PUT", `resources/timeEntries/${entry}`, { duration: 3600 });
  await restore("invoices", invoice);
});

it("brings back an imported invoice that bills time and an expense a new one couldn't", async () => {
  const { expense, invoice } = await expenseOfDeletedInvoice();
  await restore("invoices", invoice);
  app.sqlite.exec(
    `UPDATE expenses SET billable = 0 WHERE source_id = '${expense}';
     UPDATE invoice_lines SET modern_time_entries_json = '["never-imported"]' WHERE invoice_source_id = '${invoice}'`,
  );
  await remove("invoices", invoice);
  await restore("invoices", invoice);
});

it("doesn't bring back an invoice of a deleted client", async () => {
  const gone = await client("Birch & Co.");
  const lines = [{ name: "Work", qty: 1, unitCost: 100 }];
  const invoice = await add("invoices", { clientSourceId: gone, status: "sent", lines });
  await remove("invoices", invoice.sourceId);
  await remove("clients", gone);
  await restore("invoices", invoice.sourceId, 409);
  await restore("clients", gone);
  await restore("invoices", invoice.sourceId);
});

it("doesn't bring back an invoice whose time is no longer billable", async () => {
  const project = await add("projects", { title: "Website", clientSourceId, rate: 120 });
  const entry = await add("timeEntries", {
    projectSourceId: project.sourceId,
    startedAt: "2026-04-01T09:00:00Z",
    duration: 3600,
  });
  const invoice = await add(`projects/${project.sourceId}/actions/generate_invoice`, {});
  expect(invoice.amount).toBe("120.00");
  await remove("invoices", invoice.sourceId);
  await api("PUT", `resources/timeEntries/${entry.sourceId}`, { billable: false });
  await restore("invoices", invoice.sourceId, 409);
  await api("PUT", `resources/timeEntries/${entry.sourceId}`, { billable: true });
  await restore("invoices", invoice.sourceId);
});

async function paidBill() {
  const bill = await add("bills", {
    vendorSourceId,
    issue_date: "2026-11-01",
    due_date: "2026-11-30",
    currencyCode: "USD",
    amount: "100.00",
    category: "Supplies",
  });
  const payment = await add("billPayments", {
    vendorSourceId,
    billSourceId: bill.sourceId,
    date: "2026-11-10",
    amount: "100.00",
    currencyCode: "USD",
    type: "Cash",
  });
  return { bill: bill.sourceId as string, payment: payment.sourceId as string };
}

it.each([{ amount: "20.00" }, { amount: "100", currencyCode: "JPY" }])(
  "doesn't bring back a paid bill with a change its payments don't fit: %j",
  async (change) => {
    const { bill, payment } = await paidBill();
    await api("PUT", `resources/bills/${bill}`, change, 400);
    await api("DELETE", `resources/bills/${bill}`);
    await api("PUT", `resources/bills/${bill}`, { visibilityState: 0, ...change }, 400);
    // Nothing is half restored.
    expect((await api("GET", `resources/bills/${bill}`)).visibilityState).toBe(1);
    expect((await api("GET", `resources/billPayments/${payment}`)).visibilityState).toBe(1);
    await api("PUT", `resources/bills/${bill}`, { visibilityState: 0, notes: "Back" });
    expect(await api("GET", `resources/bills/${bill}`)).toMatchObject({ paidAmount: "100.00" });
  },
);

it("doesn't bring back a payment in another currency than its bill", async () => {
  const { bill, payment } = await paidBill();
  await api("DELETE", `resources/billPayments/${payment}`);
  await api("PUT", `resources/bills/${bill}`, { currencyCode: "JPY", amount: "100" });
  await restore("billPayments", payment, 409);
  await api("PUT", `resources/bills/${bill}`, { currencyCode: "USD", amount: "100.00" });
  await restore("billPayments", payment);
});

it("doesn't bring back an invoice whose retainer's excess hours are billed again", async () => {
  const retainer = await add("retainers", {
    clientSourceId,
    title: "Monthly care",
    amount: "500",
    period: "month",
    startDate: "2026-11-01",
    hoursBudget: "10",
    rateAmount: "100",
  });
  const entry = await add("timeEntries", {
    clientSourceId,
    startedAt: "2026-11-12T09:00:00",
    localStartedAt: "2026-11-12T09:00:00",
    duration: 12 * 3600,
    billable: true,
  });
  const excess = (status?: number) =>
    api(
      "POST",
      `resources/retainers/${retainer.sourceId}/actions/invoice_excess`,
      { periodStart: "2026-11-01" },
      status,
    );
  const first = await excess();
  expect(first.amount).toBe("200.00");
  await api("DELETE", `resources/invoices/${first.sourceId}`);
  const second = await excess();
  await restore("invoices", first.sourceId, 409);
  // The later one is gone: the first bills the hours again, and only it.
  await api("DELETE", `resources/invoices/${second.sourceId}`);
  await restore("invoices", first.sourceId);
  await excess(400);
  await restore("invoices", second.sourceId, 409);
  // The time is corrected to fewer hours than it bills, then back. Neither a discount on the hours
  // nor paper at the same price changes how many hours it bills.
  const [hours] = (await api("GET", `resources/invoices/${first.sourceId}`)).lines;
  await api("PUT", `resources/invoices/${first.sourceId}`, {
    lines: [
      { name: `${hours.name} (November)`, qty: 2, unitCost: 90 },
      { name: "Paper rolls", qty: 3, unitCost: 100 },
    ],
  });
  await api("DELETE", `resources/invoices/${first.sourceId}`);
  await api("PUT", `resources/timeEntries/${entry.sourceId}`, { duration: 11 * 3600 });
  await restore("invoices", first.sourceId, 409);
  await api("PUT", `resources/timeEntries/${entry.sourceId}`, { duration: 12 * 3600 });
  await restore("invoices", first.sourceId);
});

it("leaves a bank deposit that was corrected since for review", async () => {
  const date = "2026-06-03";
  const account = await add("bankConnections", {
    institutionName: "Fog Bank",
    accountName: "Daily",
    accountType: "checking",
  });
  const tx = await add("bankTransactions", {
    bankConnectionSourceId: account.sourceId,
    date,
    amount: -64,
    merchant: "Birch",
  });
  const income = await add("otherIncome", {
    source: "Birch",
    category: "Other",
    date,
    amount: "64",
  });
  const matched = () =>
    (
      app.sqlite.prepare("SELECT count(*) AS n FROM bank_transaction_matches").get() as {
        n: number;
      }
    ).n;
  await api("POST", `banking/transactions/${tx.sourceId}/match`, {
    type: "other_income",
    sourceId: income.sourceId,
  });
  await remove("otherIncome", income.sourceId);
  await restore("otherIncome", income.sourceId);
  expect(matched()).toBe(1);
  await remove("otherIncome", income.sourceId);
  await api("PUT", `resources/bankTransactions/${tx.sourceId}`, { amount: -91 });
  await restore("otherIncome", income.sourceId);
  expect(matched()).toBe(0);
});

it("still knows what an invoice billed when it is deleted a second time", async () => {
  const { entry, invoice } = await hourOfDeletedInvoice();
  await api("PUT", `resources/timeEntries/${entry}`, { duration: 7200 });
  await remove("invoices", invoice);
  await restore("invoices", invoice, 409);
});

it("says what to do about time that was marked billed by hand", async () => {
  const { entry, invoice } = await hourOfDeletedInvoice();
  await api("POST", `resources/timeEntries/${entry}/actions/mark_billed`, {});
  const refused = await restore("invoices", invoice, 409);
  expect(refused.error).toMatch(/marked billed\. Mark it unbilled first/);
  await api("POST", `resources/timeEntries/${entry}/actions/mark_unbilled`, {});
  await restore("invoices", invoice);
});

it("brings back an invoice whose client was merged into another", async () => {
  const double = await client("Elm Studio");
  const kept = await client("Elm Studio Inc.");
  const entry = await add("timeEntries", {
    clientSourceId: double,
    startedAt: "2026-04-02T09:00:00Z",
    duration: 3600,
    billable: true,
  });
  const invoice = await add("invoices", {
    clientSourceId: double,
    status: "sent",
    lines: [{ name: "Work", qty: 1, unitCost: 100, modernTimeEntries: [entry.sourceId] }],
  });
  await remove("invoices", invoice.sourceId);
  await api("POST", `clients/${kept}/merge`, { duplicateSourceId: double });
  await restore("invoices", invoice.sourceId);
  expect(await api("GET", `resources/timeEntries/${entry.sourceId}`)).toMatchObject({
    billed: true,
    clientSourceId: kept,
  });
});

const usd = (amount: string) => ({ amount, code: "USD" });
/** An invoice for one hour, as FreshBooks sends it. Imported again, records here stay as they are. */
function importInvoice(id: number, over: Record<string, unknown> = {}, paid?: string) {
  const importedAt = "2026-06-06T00:00:00Z";
  const time = { id: id + 1, client_id: id, started_at: "2026-05-04T09:00:00Z", duration: 3600 };
  const line = { name: "Weaving", qty: 1, amount: usd("100.00"), unit_cost: usd("100.00") };
  const invoice = {
    id: id + 2,
    customerid: id,
    invoice_number: `I-${id}`,
    vis_state: 0,
    status: 2,
    display_status: "sent",
    create_date: "2026-05-05",
    amount: usd("100.00"),
    paid: usd("0.00"),
    outstanding: usd("100.00"),
    lines: [{ ...line, modern_time_entries: [{ id: id + 1 }] }],
    ...over,
  };
  const payment = { id: id + 3, invoiceid: id + 2, amount: usd(paid ?? ""), date: "2026-05-06" };
  const identity = {
    userSourceId: "1",
    accountSourceId: "1",
    businessSourceId: "1",
    baseCurrency: "USD",
    timezone: "UTC",
  };
  recordSourceExport(app.sqlite, { id: `export-${id}`, createdAt: importedAt });
  for (const [endpoint, record] of [
    ["clients", { id, organization: `Imported ${id}`, vis_state: 0 }],
    ["timeEntries", { ...time, billable: true, billed: true, is_logged: true }],
    ["invoices", invoice],
    ...(paid ? [["payments", payment] as const] : []),
  ] as const)
    importRecordBatch(
      { sqlite: app.sqlite, importedAt, identity },
      { exportId: `export-${id}`, mode: "merge" },
      endpoint,
      [record],
    );
  linkTimeEntriesToInvoices(app.sqlite);
  return { entry: String(id + 1), invoice: String(id + 2) };
}

it("leaves the hours of a deleted invoice unbilled when FreshBooks is imported again", async () => {
  const { entry, invoice } = importInvoice(9100);
  await remove("invoices", invoice);
  importInvoice(9100);
  const time = () => api("GET", `resources/timeEntries/${entry}`);
  expect((await time()).invoiceSourceId ?? null).toBeNull();
  await restore("invoices", invoice);
  expect(await time()).toMatchObject({ billed: true, invoiceSourceId: invoice });
});

it("keeps an imported invoice paid that FreshBooks sent no payment for", async () => {
  const { invoice } = importInvoice(9200, {
    status: 4,
    payment_status: "paid",
    paid: usd("100.00"),
    outstanding: usd("0.00"),
    date_paid: "2026-05-06",
  });
  await remove("invoices", invoice);
  await restore("invoices", invoice);
  expect(await api("GET", `resources/invoices/${invoice}`)).toMatchObject({
    status: "paid",
    paymentStatus: "paid",
    outstanding: "0.00",
    datePaid: "2026-05-06",
  });
});

it("counts a payment FreshBooks left on an invoice that was deleted there", async () => {
  const { invoice } = importInvoice(9300, { vis_state: 1 }, "40.00");
  await restore("invoices", invoice);
  expect(await api("GET", `resources/invoices/${invoice}`)).toMatchObject({
    paymentStatus: "partial",
    outstanding: "60.00",
  });
});
