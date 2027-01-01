// #1006: Credit note line project assignment — stored as `project_id` in line raw_json,
// deducted in Profitability Summary & Details, preserved on edit & duplicate, defaulted when
// created from an invoice, and guarded by client/currency + Client Access checks.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import type { Report } from "./repositories/reports";
import { createTeamMemberRecord } from "./services/auth-service";

// The reports below cover 2026, and documents made without a date (a duplicate, a generated
// invoice) are dated today: keep today in 2026 so they stay in range whatever the real date.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-15T12:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

let app: ReturnType<typeof createTestApp>;

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { ...TEST_BUSINESS, currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  for (const [sourceId, organization, currencyCode] of [
    ["c-acme", "Acme Inc.", "USD"],
    ["c-other", "Example Co.", "USD"],
    ["c-euro", "Euro GmbH", "EUR"],
  ]) {
    app.db
      .insert(schema.clients)
      .values({ sourceId, organization, currencyCode, rawJson: {} })
      .run();
  }
  app.db
    .insert(schema.services)
    .values({ sourceId: "s-design", name: "Design", rawJson: {} })
    .run();
});

afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) {
    throw Error(`${method} ${path} ${r.status} ${JSON.stringify(r.json)}`);
  }
  return r.json.data ?? r.json;
}

const report = (type: string, params: Record<string, string> = {}) =>
  runReport(app.db, type, { asOf: "2026-12-31", currency: "USD", ...params });
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;
const row = (r: Report, label: string) => r.rows.find((x) => x.label === label);
const val = (r: Report, label: string, key: string) => row(r, label)?.cells[col(r, key)];

function addProject(
  sourceId: string,
  title: string,
  clientSourceId: string | null,
  extra: Partial<typeof schema.projects.$inferInsert> = {},
) {
  app.db
    .insert(schema.projects)
    .values({
      sourceId,
      title,
      clientSourceId,
      active: true,
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
      ...extra,
    })
    .run();
}

function addTime(sourceId: string, projectSourceId: string, duration = 3600) {
  app.db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      projectSourceId,
      serviceSourceId: "s-design",
      duration,
      startedAt: "2026-03-02T10:00:00",
      localStartedAt: "2026-03-02T10:00:00",
      isLogged: true,
      billable: true,
      rawJson: {},
    })
    .run();
}

async function billProject(projectSourceId: string, date = "2026-03-10") {
  const r = await app.request(
    "POST",
    `/api/resources/projects/${projectSourceId}/actions/generate_invoice`,
    { currencyCode: "USD", includeExpenses: true },
  );
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  const id = String(r.json.invoiceSourceId ?? r.json.data?.sourceId);
  await api("PUT", `resources/invoices/${id}`, { createDate: date, status: "sent" });
  return id;
}

describe("#1006 credit note line project assignment", () => {
  it("stores project_id on created lines and lowers revenue in Profitability Summary & Details", async () => {
    addProject("p-1", "Website", "c-acme");
    addTime("t-1", "p-1", 7200); // 2h @ $100 = $200
    await billProject("p-1");

    const cn = await api("POST", "resources/creditNotes", {
      clientSourceId: "c-acme",
      creditType: "credit",
      currencyCode: "USD",
      date: "2026-04-01",
      lines: [
        {
          name: "Design refund",
          qty: 1,
          unitCost: 50,
          taxName1: "GST",
          taxPercent1: 5,
          projectSourceId: "p-1",
        },
      ],
    });

    const storedLines = app.db
      .select()
      .from(schema.creditNoteLines)
      .where(eq(schema.creditNoteLines.creditNoteSourceId, cn.sourceId))
      .all();
    expect(storedLines).toHaveLength(1);
    expect(storedLines[0]?.rawJson).toMatchObject({ project_id: "p-1", projectSourceId: "p-1" });

    // Profitability Summary: 200 invoiced - 50 pre-tax credit = 150 billed & profit.
    const summary = report("profitability-summary");
    expect(val(summary, "Website", "billed")).toBe(150);
    expect(val(summary, "Website", "profit")).toBe(150);

    // Profitability Details: shows the Credit Notes line (-50) and net total (150).
    const details = report("profitability-details", { project: "p-1" });
    expect(val(details, "Design", "billed")).toBe(200);
    expect(val(details, "Credit Notes", "billed")).toBe(-50);
    expect(val(details, "Total Website", "billed")).toBe(150);
    expect(val(details, "Total Website", "profit")).toBe(150);
  });

  it("preserves, updates, and clears line project_id across edits and duplicates", async () => {
    addProject("p-1", "Website", "c-acme");
    addProject("p-2", "Mobile App", "c-acme");
    addTime("t-1", "p-1", 3600); // $100
    await billProject("p-1");

    const cn = await api("POST", "resources/creditNotes", {
      clientSourceId: "c-acme",
      creditType: "credit",
      currencyCode: "USD",
      date: "2026-04-01",
      lines: [
        {
          name: "Scope credit",
          qty: 1,
          unitCost: 40,
          taxName1: "GST",
          taxPercent1: 10,
          projectSourceId: "p-1",
        },
      ],
    });
    expect(val(report("profitability-summary"), "Website", "billed")).toBe(60);

    // Duplicate preserves project_id and taxes, gets a new credit number, and deducts again.
    const dupRes = await api("POST", `resources/creditNotes/${cn.sourceId}/actions/duplicate`, {});
    const dup = dupRes.data ?? dupRes;
    expect(dup.sourceId).not.toBe(cn.sourceId);
    expect(dup.creditNumber).not.toBe(cn.creditNumber);
    expect(dup.amount).toBe("44.00");
    const dupLines = app.db
      .select()
      .from(schema.creditNoteLines)
      .where(eq(schema.creditNoteLines.creditNoteSourceId, dup.sourceId))
      .all();
    expect(dupLines[0]?.rawJson).toMatchObject({
      project_id: "p-1",
      taxName1: "GST",
      taxRate1: 10,
    });
    // 100 - 40 - 40 = 20.
    expect(val(report("profitability-summary"), "Website", "billed")).toBe(20);

    // Edit: move the duplicate's line to p-2 -> Website goes back to 60, Mobile App gets -40.
    await api("PUT", `resources/creditNotes/${dup.sourceId}`, {
      lines: [
        {
          name: "Scope credit",
          qty: 1,
          unitCost: 40,
          taxName1: "GST",
          taxPercent1: 10,
          projectSourceId: "p-2",
        },
      ],
    });
    const afterMove = report("profitability-summary");
    expect(val(afterMove, "Website", "billed")).toBe(60);
    expect(val(afterMove, "Mobile App", "billed")).toBe(-40);

    // Edit: clear project on the original credit note -> Website goes back to 100.
    await api("PUT", `resources/creditNotes/${cn.sourceId}`, {
      lines: [{ name: "Scope credit", qty: 1, unitCost: 40, projectSourceId: null }],
    });
    const clearedLines = app.db
      .select()
      .from(schema.creditNoteLines)
      .where(eq(schema.creditNoteLines.creditNoteSourceId, cn.sourceId))
      .all();
    expect(
      (clearedLines[0]?.rawJson as Record<string, unknown> | undefined)?.project_id,
    ).toBeUndefined();
    expect(val(report("profitability-summary"), "Website", "billed")).toBe(100);
  });

  it("defaults each credit note line's project when created from an invoice", async () => {
    addProject("p-1", "Website", "c-acme");
    addProject("p-2", "Mobile App", "c-acme");
    const inv = await api("POST", "resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      createDate: "2026-03-10",
      status: "sent",
      lines: [
        { name: "Web design", qty: 1, unitCost: 200, projectSourceId: "p-1" },
        { name: "App review", qty: 1, unitCost: 100, projectSourceId: "p-2" },
      ],
    });

    // Copying all lines from the invoice preserves both lines' projects.
    const full = await api("POST", "resources/creditNotes", {
      invoiceSourceId: inv.sourceId,
      creditType: "credit",
      date: "2026-04-05",
    });
    expect(full.clientSourceId).toBe("c-acme");
    expect(full.currencyCode).toBe("USD");
    expect(full.amount).toBe("300.00");
    const fullLines = app.db
      .select()
      .from(schema.creditNoteLines)
      .where(eq(schema.creditNoteLines.creditNoteSourceId, full.sourceId))
      .all();
    expect(fullLines.map((l) => (l.rawJson as Record<string, unknown>).project_id)).toEqual([
      "p-1",
      "p-2",
    ]);

    // Passing custom lines with invoiceSourceId defaults omitted projects, while null clears.
    const partial = await api("POST", "resources/creditNotes", {
      invoiceSourceId: inv.sourceId,
      creditType: "credit",
      date: "2026-04-06",
      lines: [
        { name: "Partial web refund", qty: 1, unitCost: 25 },
        { name: "Unassigned adjustment", qty: 1, unitCost: 15, projectSourceId: null },
      ],
    });
    const partialLines = app.db
      .select()
      .from(schema.creditNoteLines)
      .where(eq(schema.creditNoteLines.creditNoteSourceId, partial.sourceId))
      .all();
    expect(
      partialLines.map((l) => (l.rawJson as Record<string, unknown>).project_id ?? null),
    ).toEqual(["p-1", null]);
  });

  it("refuses another client's, wrong-currency, internal, or deleted project, and enforces Client Access", async () => {
    addProject("p-acme", "Acme Site", "c-acme");
    addProject("p-other", "Other Site", "c-other");
    addProject("p-euro", "Euro Site", "c-euro");
    addProject("p-internal", "Internal Ops", null, { internal: true });
    addProject("p-deleted", "Deleted Site", "c-acme", { active: false, rawJson: { vis_state: 1 } });

    // Another client's project -> 400
    const otherRes = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Credit", qty: 1, unitCost: 20, projectSourceId: "p-other" }],
    });
    expect(otherRes.status).toBe(400);
    expect(String(otherRes.json.error)).toMatch(/another client/i);

    // Wrong currency (EUR credit note for USD client's project) -> 400
    const currencyRes = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: "c-acme",
      currencyCode: "EUR",
      lines: [{ name: "Credit", qty: 1, unitCost: 20, projectSourceId: "p-acme" }],
    });
    expect(currencyRes.status).toBe(400);
    expect(String(currencyRes.json.error)).toMatch(/USD.*EUR/);

    // Internal project -> 400
    const internalRes = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Credit", qty: 1, unitCost: 20, projectSourceId: "p-internal" }],
    });
    expect(internalRes.status).toBe(400);

    // Deleted project -> 400
    const deletedRes = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Credit", qty: 1, unitCost: 20, projectSourceId: "p-deleted" }],
    });
    expect(deletedRes.status).toBe(400);

    // Client Access: a manager limited to c-acme gets 404 (not 400) when referencing c-other's project.
    const limited = createTeamMemberRecord(
      app.db,
      {
        email: "limited-manager@example.com",
        firstName: "Alex",
        role: "manager",
        clientAccess: { mode: "specific", clientIds: ["c-acme"] },
      },
      { status: "Active" },
    );
    app.setCookie(app.sessionCookie(limited.userSourceId));

    const hiddenCreate = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Credit", qty: 1, unitCost: 20, project_id: "p-other" }],
    });
    expect(hiddenCreate.status).toBe(404);

    // They CAN assign c-acme's own project.
    const allowedCreate = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Credit", qty: 1, unitCost: 20, project_id: "p-acme" }],
    });
    expect(allowedCreate.status).toBe(201);
    const createdId = String(allowedCreate.json.data.sourceId);

    // Updating the line to reference c-other's project also returns 404.
    const hiddenUpdate = await app.request("PUT", `/api/resources/creditNotes/${createdId}`, {
      lines: [{ name: "Credit", qty: 1, unitCost: 20, project_id: "p-other" }],
    });
    expect(hiddenUpdate.status).toBe(404);
  });
});
