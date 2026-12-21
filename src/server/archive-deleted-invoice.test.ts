// A deleted invoice can't be archived: an archived one counts in the books, so it would be back
// without Restore's checks (#242), and what it billed (time, expenses, an estimate) could be billed
// twice. Bringing it back with an update goes through the same checks. Fictional data only.
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp>;
afterEach(() => t.close());

const act = (resource: string, id: string, action: string, body: Record<string, unknown> = {}) =>
  t.request("POST", `/api/resources/${resource}/${id}/actions/${action}`, body);
const record = async (resource: string, id: string) =>
  (await t.request("GET", `/api/resources/${resource}/${id}`)).json.data as Record<string, any>;
const setVisibility = (id: string, visibilityState: number) =>
  t.request("PUT", `/api/resources/invoices/${id}`, { visibilityState });
const remove = async (id: string) =>
  expect((await t.request("DELETE", `/api/resources/invoices/${id}`)).status).toBe(200);

async function create(resource: string, body: Record<string, unknown>) {
  const res = await t.request("POST", `/api/resources/${resource}`, body);
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return String(res.json.data.sourceId);
}

/** What the books say was billed and is owed. */
function books() {
  const card = (kind: string, label: string) =>
    Number(
      runReport(t.db, kind, {
        start: "2026-01-01",
        end: "2099-12-31",
        asOf: "2099-12-31",
        currency: "USD",
        method: "accrual",
      }).summaryCards?.find((c) => c.label === label)?.value,
    );
  return {
    profit: card("profit-loss", "Net Profit (USD)"),
    owed: card("accounts-aging", "Total Outstanding"),
  };
}

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return create("clients", { organization: "Globex Ltd." });
}

/** An hour of time worth 100.00, billed on an invoice that was then deleted. */
async function deletedTimeInvoice() {
  const client = await setup();
  const project = await create("projects", {
    title: "Website",
    clientSourceId: client,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: "100",
  });
  await create("timeEntries", {
    projectSourceId: project,
    clientSourceId: client,
    duration: 3600,
    startedAt: "2026-12-01T10:00:00",
    localStartedAt: "2026-12-01T10:00:00",
    isLogged: true,
    billable: true,
  });
  const billTime = async () => {
    const res = await act("timeEntries", "all", "generate_invoice", {
      clientSourceId: client,
      includeExpenses: "none",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const id = String(res.json.invoiceSourceId);
    expect((await act("invoices", id, "mark_sent")).status).toBe(200);
    return id;
  };
  const deleted = await billTime();
  expect(books()).toEqual({ profit: 100, owed: 100 });
  await remove(deleted);
  expect(books()).toEqual({ profit: 0, owed: 0 });
  return { deleted, billAgain: billTime };
}

/** An estimate of 500.00, converted to an invoice that was then deleted. */
async function deletedEstimateInvoice() {
  const client = await setup();
  const estimate = await create("estimates", {
    clientSourceId: client,
    createDate: "2026-12-01",
    status: "sent",
    lines: [{ name: "Website", qty: 1, unitCost: "500.00" }],
  });
  const convert = async () => {
    const res = await act("estimates", estimate, "convert_to_invoice");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const id = String(res.json.invoiceSourceId);
    expect((await act("invoices", id, "mark_sent")).status).toBe(200);
    return id;
  };
  const deleted = await convert();
  await remove(deleted);
  return { estimate, deleted, billAgain: convert };
}

const WAYS = [
  { way: "the archive action", archive: (id: string) => act("invoices", id, "archive") },
  { way: "an update", archive: (id: string) => setVisibility(id, 2) },
];

describe("archiving a deleted invoice", () => {
  it.each(WAYS)("is refused, so its time is billed once: $way", async ({ archive }) => {
    const s = await deletedTimeInvoice();
    const res = await archive(s.deleted);
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/^Invoice \S+ was deleted, so it can't be archived\./);
    expect((await record("invoices", s.deleted)).visibilityState).toBe(1);
    await s.billAgain();
    expect(books()).toEqual({ profit: 100, owed: 100 });
  });

  it.each(WAYS)("is refused once its estimate is on another invoice: $way", async ({ archive }) => {
    const s = await deletedEstimateInvoice();
    await s.billAgain();
    expect((await archive(s.deleted)).status).toBe(409);
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });

  it("is reported by the invoice list's Archive, which archives the others", async () => {
    const s = await deletedEstimateInvoice();
    const live = await s.billAgain();
    const res = await t.request("POST", "/api/invoices/bulk", {
      action: "archive",
      sourceIds: [s.deleted, live],
    });
    expect(res.json).toMatchObject({ done: 1, failed: [{ sourceId: s.deleted }] });
    expect(res.json.failed[0].error).toMatch(/was deleted, so it can't be archived/);
    expect((await record("invoices", s.deleted)).visibilityState).toBe(1);
    expect((await record("invoices", live)).visibilityState).toBe(2);
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });
});

describe("bringing back a deleted invoice made from an estimate with an update", () => {
  it("links the estimate again, so it isn't converted twice", async () => {
    const s = await deletedEstimateInvoice();
    expect((await record("estimates", s.estimate)).invoiced).toBe(false);
    const res = await setVisibility(s.deleted, 0);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect((await record("estimates", s.estimate)).invoiced).toBe(true);
    expect((await act("estimates", s.estimate, "convert_to_invoice")).status).toBe(409);
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });

  it("is refused once the estimate is on another invoice, as Restore is", async () => {
    const s = await deletedEstimateInvoice();
    await s.billAgain();
    const restored = await act("invoices", s.deleted, "restore");
    const updated = await setVisibility(s.deleted, 0);
    expect([restored.status, updated.status]).toEqual([409, 409]);
    expect(updated.json.error).toBe(restored.json.error);
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });

  it("keeps a deleted draft a draft instead of posting it as sent", async () => {
    const client = await setup();
    const draftId = await create("invoices", {
      clientSourceId: client,
      createDate: "2026-12-01",
      dueDate: "2026-12-31",
      lines: [{ name: "Draft work", qty: 1, unitCost: "500.00" }],
    });
    await remove(draftId);
    const res = await setVisibility(draftId, 0);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const restored = await record("invoices", draftId);
    expect({
      visibilityState: restored.visibilityState,
      status: restored.status,
      displayStatus: restored.displayStatus,
    }).toEqual({ visibilityState: 0, status: "draft", displayStatus: "draft" });
    expect(books()).toEqual({ profit: 0, owed: 0 });
  });

  it("keeps a sent one sent when it was imported without a display status", async () => {
    const s = await deletedEstimateInvoice();
    t.sqlite
      .prepare("UPDATE invoices SET display_status = NULL WHERE source_id = ?")
      .run(s.deleted);
    expect((await setVisibility(s.deleted, 0)).status).toBe(200);
    expect((await record("invoices", s.deleted)).status).toBe("sent");
    expect(books()).toEqual({ profit: 500, owed: 500 });
  });
});
