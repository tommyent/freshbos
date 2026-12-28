/**
 * Clients deleted in FreshBooks (vis_state 1) whose invoices, credits, projects, time, expenses,
 * estimates or recurring templates stay live: imported as archived (visibility_state 2) so their
 * pages, statements, API and MCP lookups work, without appearing in the everyday client list or
 * receiving automated emails. Unused deleted clients (like 6112) stay out. All data is fictional.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { missingReferencedClientIds } from "../../importers/records";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createFakeFreshBooks } from "./fake-freshbooks";
import type { FakeFreshBooksOptions } from "./fake-freshbooks";
import { refreshAfterFreshBooksDeletions } from "./deleted-records";
import { runImportStep } from "./import-job";
import type { ImportJobView } from "./import-job";
import { remindersPendingAt, runInvoiceSteps, runRemindersStep } from "../reminders/reminders";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { addIsoDays } from "../../shared/late-payments";
import { lockedPostingsFingerprint, runReport } from "../repositories/reports";
import { dueProfiles } from "../recurring/recurring";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";

const CLIENT_ID = "fb-client-id-deleted-clients";
const CLIENT_SECRET = "fb-client-secret-deleted-clients";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  configureEmailBinding(null);
  t?.close();
  t = undefined;
});

async function setup(options: FakeFreshBooksOptions = {}) {
  const fb = createFakeFreshBooks({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    perPage: 50,
    ...options,
  });
  let fetchWrapper: typeof fb.fetch = fb.fetch;
  t = createTestApp(
    { production: true, vars: { SETTINGS_ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef" } },
    { fetch: (input, init) => fetchWrapper(input, init), scheduleAlarm: () => {} },
  );
  const app = t;
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  const connect = await app.request("POST", "/api/import/freshbooks/connect", {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
  const state = new URL(connect.json.authorizeUrl).searchParams.get("state")!;
  fb.state.codes.add("good-code");
  expect(
    (
      await app.request(
        "GET",
        `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
      )
    ).headers.get("location"),
  ).toBe("/settings/import?connected=1");

  const clock = { now: Date.now() };
  const drive = async () => {
    for (let i = 0; i < 2000; i += 1) {
      const { nextRunAt } = await runImportStep({
        sqlite: app.sqlite,
        storage: app.storage,
        fetch: (input, init) => fetchWrapper(input, init),
        now: () => clock.now,
        refreshBalances: (endpointId, records) =>
          refreshAfterFreshBooksDeletions(app.db, endpointId, records),
        db: app.db,
      });
      if (nextRunAt === null) return;
      clock.now = Math.max(clock.now, nextRunAt);
    }
    throw new Error("the import did not stop");
  };
  const job = async () =>
    (await app.request("GET", "/api/import/freshbooks")).json.job as ImportJobView;
  const run = async (mode: "merge" | "refresh" = "merge") => {
    const res = await app.request("POST", "/api/import/freshbooks/start", { mode });
    expect(res.status, JSON.stringify(res.json)).toBe(202);
    await drive();
    return job();
  };
  const setFetch = (fn: typeof fb.fetch) => {
    fetchWrapper = fn;
  };
  return { app, fb, run, job, clock, setFetch };
}

function addDeletedClientWithRecords(
  fb: ReturnType<typeof createFakeFreshBooks>,
  today: string,
  clientId = 6120,
) {
  const data = fb.state.data;
  const templateClient = data.deleted.clients[0]!;
  data.deleted.clients.push({
    ...templateClient,
    id: clientId,
    userid: clientId,
    organization: "Former Client Co",
    fname: "Pat",
    lname: "Former",
    email: "former@example.com",
    vis_state: 1,
    has_retainer: true,
    retainer_id: 8899,
    allow_late_fees: true,
    allow_late_notifications: true,
    late_reminders: [{ enabled: true, days: 1, body: "Please pay" }],
    late_fee: { enabled: true, type: "flat", value: "25", days: 1 },
  } as unknown as typeof templateClient);

  const baseInv = data.invoices[0]!;
  // Paid invoice
  data.invoices.push({
    ...baseInv,
    id: 74001,
    invoiceid: 74001,
    invoice_number: "FB-4001",
    customerid: clientId,
    organization: "Former Client Co",
    fname: "Pat",
    lname: "Former",
    create_date: "2025-01-10",
    due_date: "2025-02-09",
    date_paid: "2025-01-25",
    amount: { amount: "300.00", code: "USD" },
    paid: { amount: "300.00", code: "USD" },
    net_paid_amount: { amount: "300.00", code: "USD" },
    outstanding: { amount: "0.00", code: "USD" },
    status: 4,
    v3_status: "paid",
    display_status: "paid",
    payment_status: "paid",
    lines: [
      {
        ...baseInv.lines[0]!,
        name: "Initial audit",
        qty: "1",
        unit_cost: { amount: "300.00", code: "USD" },
        amount: { amount: "300.00", code: "USD" },
      },
    ],
    contacts: [
      {
        contactid: -1,
        email: "former@example.com",
        fname: "Pat",
        lname: "Former",
        userid: clientId,
      },
    ],
  });
  data.payments.push({
    ...data.payments[0]!,
    id: 84001,
    logid: 84001,
    invoiceid: 74001,
    clientid: clientId,
    amount: { amount: "300.00", code: "USD" },
    date: "2025-01-25",
    type: "Check",
  });

  // Unpaid invoice due yesterday with active reminders & late fee
  const dueYesterday = addIsoDays(today, -1);
  data.invoices.push({
    ...baseInv,
    id: 74002,
    invoiceid: 74002,
    invoice_number: "FB-4002",
    customerid: clientId,
    organization: "Former Client Co",
    fname: "Pat",
    lname: "Former",
    create_date: addIsoDays(today, -10),
    due_date: dueYesterday,
    date_paid: null,
    amount: { amount: "400.00", code: "USD" },
    paid: { amount: "0.00", code: "USD" },
    net_paid_amount: { amount: "0.00", code: "USD" },
    outstanding: { amount: "400.00", code: "USD" },
    status: 2,
    v3_status: "overdue",
    display_status: "sent",
    payment_status: "unpaid",
    late_reminders: [{ enabled: true, days: 1, body: "Your invoice is overdue." }],
    late_fee: { enabled: true, type: "flat", value: "25", days: 1 },
    lines: [
      {
        ...baseInv.lines[0]!,
        name: "Follow-up work",
        qty: "1",
        unit_cost: { amount: "400.00", code: "USD" },
        amount: { amount: "400.00", code: "USD" },
      },
    ],
    contacts: [
      {
        contactid: -1,
        email: "former@example.com",
        fname: "Pat",
        lname: "Former",
        userid: clientId,
      },
    ],
  } as unknown as typeof baseInv);

  // Prepayment credit
  data.creditNotes.push({
    ...data.creditNotes[2]!,
    id: 94001,
    creditid: 94001,
    clientid: String(clientId),
    credit_number: "CR-4001",
    credit_type: "prepayment",
    amount: { amount: "125.00", code: "USD" },
    paid: { amount: "0.00", code: "USD" },
    create_date: "2025-02-10",
  });

  // Project
  data.projects.push({
    ...data.projects[0]!,
    id: 1401,
    title: "Legacy Website",
    client_id: clientId,
  } as (typeof data.projects)[number]);
}

describe("clients deleted in FreshBooks whose records stay live", () => {
  it("imports needed deleted clients as archived, leaves unused 6112 out, opens all pages and sends no emails", async () => {
    const { app, fb, run } = await setup();
    const today = businessToday(loadReportBusinessInfo(app.db));
    addDeletedClientWithRecords(fb, today, 6120);

    const sent: unknown[] = [];
    const binding: EmailBinding = {
      send: async (msg) => {
        sent.push(msg);
        return { messageId: `<m${sent.length}@example.com>` };
      },
    };
    configureEmailBinding(binding);
    writeSettingsSection(app.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });

    const done = await run();
    expect(done.status, JSON.stringify(done.errors)).toBe("completed");

    // Summary reports how many deleted clients came in as archived and why.
    const clientsRes = done.progress.resources.find((r) => r.id === "clients")!;
    expect(clientsRes.archivedDeleted?.ids).toContain("6120");
    expect(clientsRes.archivedDeleted?.ids).not.toContain("6112");

    // Unused deleted client 6112 stays out.
    expect(
      app.sqlite.prepare("SELECT 1 FROM clients WHERE source_id = '6112'").get(),
    ).toBeUndefined();

    // Needed deleted client 6120 is imported as archived (visibility_state = 2).
    const row = app.sqlite
      .prepare("SELECT organization, email, visibility_state FROM clients WHERE source_id = '6120'")
      .get() as { organization: string; email: string; visibility_state: number } | undefined;
    expect(row).toEqual({
      organization: "Former Client Co",
      email: "former@example.com",
      visibility_state: 2,
    });

    // Not in everyday active client list; found under archived.
    const activeList = await app.request("GET", "/api/clients/list?view=active");
    const archivedList = await app.request("GET", "/api/clients/list?view=archived&q=Former");
    const activeIds = (activeList.json.data.rows ?? activeList.json.data).map(
      (c: { sourceId: string }) => c.sourceId,
    );
    const archivedIds = (archivedList.json.data.rows ?? archivedList.json.data).map(
      (c: { sourceId: string }) => c.sourceId,
    );
    expect(activeIds).not.toContain("6120");
    expect(archivedIds).toContain("6120");

    // API GET, statement (JSON/PDF/HTML), project, credit balance, aging, and MCP all work.
    const clientGet = await app.request("GET", "/api/resources/clients/6120");
    expect(clientGet.status).toBe(200);
    expect(clientGet.json.data).toMatchObject({
      sourceId: "6120",
      organization: "Former Client Co",
      visibilityState: 2,
    });

    const stmtJson = await app.request("GET", "/api/clients/6120/statement?format=json");
    expect(stmtJson.status).toBe(200);
    const stmtPdf = await app.request("GET", "/api/clients/6120/statement?format=pdf");
    expect(stmtPdf.status).toBe(200);
    const stmtHtml = await app.request("GET", "/api/clients/6120/statement");
    expect(stmtHtml.status).toBe(200);

    const proj = await app.request("GET", "/api/resources/projects/1401");
    expect(proj.status).toBe(200);
    expect(proj.json.data.clientName).toBe("Former Client Co");

    const creditBal = await app.request(
      "GET",
      `/api/reports/credit-balance?asOf=${today}&currency=USD`,
    );
    expect(creditBal.status).toBe(200);
    expect(
      (creditBal.json.rows as Array<{ label: string }>).some((r) => r.label === "Former Client Co"),
    ).toBe(true);

    // MCP lookup resolves the client and finds it when includeArchived is true.
    const pat = (await app.request("POST", "/api/auth/tokens", { name: "MCP", readOnly: false }))
      .json.token as string;
    const mcp = async (name: string, args: Record<string, unknown>) =>
      (
        await app.request(
          "POST",
          "/api/mcp",
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
          { Cookie: "", Authorization: `Bearer ${pat}` },
        )
      ).json.result;
    const mcpGet = await mcp("get_client", { sourceId: "6120" });
    expect(mcpGet.isError).toBeUndefined();
    expect(mcpGet.content[0].text).toContain("Former Client Co");

    // Nothing about the deleted client is emailed: neither during import nor by automated reminders/late fees.
    expect(sent).toHaveLength(0);
    expect(await runInvoiceSteps({ db: app.db, sqlite: app.sqlite }, "74002", { today })).toEqual(
      [],
    );
    await runRemindersStep({ db: app.db, sqlite: app.sqlite, today, recordEvent: () => {} });
    expect(sent).toHaveLength(0);
    // And they don't show up in "These clients have a retainer in FreshBooks" either.
    const retSetup = await app.request("GET", "/api/retainers/setup");
    expect(
      (retSetup.json.data as Array<{ sourceId: string }>).map((c) => c.sourceId),
    ).not.toContain("6120");
  });

  it("repairs books imported earlier in both merge and refresh modes, and keeps a restored client restored", async () => {
    const { app, fb, run } = await setup();
    const today = businessToday(loadReportBusinessInfo(app.db));
    addDeletedClientWithRecords(fb, today, 6120);

    // First import, then simulate an older BosBooks install where 6120 was never imported.
    expect((await run("merge")).status).toBe("completed");
    app.sqlite.prepare("DELETE FROM clients WHERE source_id = '6120'").run();
    app.sqlite
      .prepare("DELETE FROM source_records WHERE endpoint_id = 'clients' AND source_id = '6120'")
      .run();
    expect((await app.request("GET", "/api/resources/clients/6120")).status).toBe(404);

    // Repair via merge mode.
    const repairedMerge = await run("merge");
    expect(repairedMerge.status).toBe("completed");
    expect(
      repairedMerge.progress.resources.find((r) => r.id === "clients")?.archivedDeleted?.ids,
    ).toContain("6120");
    expect(
      (
        app.sqlite
          .prepare("SELECT visibility_state AS v FROM clients WHERE source_id = '6120'")
          .get() as { v: number }
      ).v,
    ).toBe(2);

    // Simulate again and repair via refresh mode.
    app.sqlite.prepare("DELETE FROM clients WHERE source_id = '6120'").run();
    app.sqlite
      .prepare("DELETE FROM source_records WHERE endpoint_id = 'clients' AND source_id = '6120'")
      .run();
    const repairedRefresh = await run("refresh");
    expect(repairedRefresh.status).toBe("completed");
    expect(
      (
        app.sqlite
          .prepare("SELECT visibility_state AS v FROM clients WHERE source_id = '6120'")
          .get() as { v: number }
      ).v,
    ).toBe(2);

    // Restore the client in BosBooks -> must stay restored across both merge and refresh re-imports.
    expect(
      (await app.request("POST", "/api/resources/clients/6120/actions/restore", {})).status,
    ).toBe(200);
    expect((await run("merge")).status).toBe("completed");
    expect(
      (
        app.sqlite
          .prepare("SELECT visibility_state AS v FROM clients WHERE source_id = '6120'")
          .get() as { v: number }
      ).v,
    ).toBe(0);
    expect((await run("refresh")).status).toBe("completed");
    expect(
      (
        app.sqlite
          .prepare("SELECT visibility_state AS v FROM clients WHERE source_id = '6120'")
          .get() as { v: number }
      ).v,
    ).toBe(0);
  });

  it("looks for missing clients within Durable Object SQLite's limit of 5 SELECTs in a UNION", async () => {
    const { app } = await setup();
    // better-sqlite3 allows 500, so a longer UNION passes here and stops every import once deployed.
    const prepare = vi.spyOn(app.sqlite, "prepare");
    missingReferencedClientIds(app.sqlite);
    const statements = prepare.mock.calls.map(([query]) => query);
    prepare.mockRestore();
    expect(statements.length).toBeGreaterThan(0);
    for (const query of statements)
      expect((query.match(/\bUNION\b/g) ?? []).length + 1, query).toBeLessThanOrEqual(5);
  });

  it("leaves a template that can't bill its deleted client out of recurring revenue until restored", async () => {
    const { app, fb, run } = await setup();
    const data = fb.state.data;
    data.deleted.clients.push({ ...data.deleted.clients[0]!, id: 6301, userid: 6301 });
    data.invoiceProfiles.push({
      ...data.invoiceProfiles[0]!,
      id: 44001,
      profileid: 44001,
      customerid: 6301,
    });
    expect((await run()).status).toBe("completed");
    const today = businessToday(loadReportBusinessInfo(app.db));
    const revenue = () =>
      runReport(app.db, "recurring-revenue", {
        start: today,
        end: today,
        currency: "USD",
      }).rows.find((r) => r.kind === "total")!.cells[1] as number;
    const before = revenue();
    // Imported templates arrive paused. Resumed, this one still never bills.
    expect(
      (
        await app.request("PUT", "/api/resources/recurringProfiles/44001", {
          status: "Active",
          nextDate: "2099-01-01",
        })
      ).status,
    ).toBe(200);
    expect(dueProfiles(app.db, "2099-01-01").map((p) => p.sourceId)).not.toContain("44001");
    expect(revenue()).toBe(before);
    // What Recurring Templates reads to show it as Stopped.
    const picked = await app.request("GET", "/api/clients/pick?ids=6301");
    expect(picked.json.data[0]).toMatchObject({
      visibilityState: 2,
      rawJson: { deleted_in_freshbooks: true },
    });

    await app.request("POST", "/api/resources/clients/6301/actions/restore", {});
    expect(dueProfiles(app.db, "2099-01-01").map((p) => p.sourceId)).toContain("44001");
    expect(revenue()).toBeGreaterThan(before);
  });

  it("respects local client id conflicts, ignores lock date for clients, survives search[vis_state] refusal, and avoids unnecessary calls", async () => {
    const { app, fb, run, setFetch } = await setup({ perPage: 3 });
    const data = fb.state.data;

    // 1. Account with NO missing clients (remove any fixture referencing a deleted client if present).
    // Test big-account efficiency: when no client is missing, search[vis_state]=1 is never called.
    const origInvoices = [...data.invoices];
    const origProjects = [...data.projects];
    data.invoices = data.invoices.filter((i) => i.customerid !== 6113);
    data.projects = data.projects.filter((p) => p.client_id !== 6113);

    fb.calls.length = 0;
    expect((await run("merge")).status).toBe("completed");
    const deletedClientCalls = fb.calls.filter(
      (c) =>
        c.url.pathname.endsWith("/users/clients") &&
        c.url.searchParams.get("search[vis_state]") === "1",
    );
    expect(deletedClientCalls).toHaveLength(0);

    // 2. Restore fixtures, add 9 extra deleted clients across multiple pages, and reference only 2 of them.
    data.invoices = origInvoices;
    data.projects = origProjects;
    const baseDeleted = data.deleted.clients[0]!;
    for (let id = 6201; id <= 6209; id += 1) {
      data.deleted.clients.push({
        ...baseDeleted,
        id,
        userid: id,
        organization: `Deleted Co ${id}`,
        vis_state: 1,
      });
    }
    // Live estimate points at 6201; live time entry points at 6202; local client sits on 6203.
    data.estimates.push({
      ...data.estimates[0]!,
      id: 34001,
      estimateid: 34001,
      estimate_number: "EST-4001",
      customerid: 6201,
    });
    data.timeEntries.push({
      ...data.timeEntries[0]!,
      id: 7401,
      client_id: 6202,
      project_id: null,
    });
    // Local client created in BosBooks with id 6203 must NOT be overwritten.
    app.sqlite
      .prepare(
        "INSERT INTO clients (source_id, organization, email, currency_code, visibility_state, raw_json) VALUES ('6203', 'Local Own Client', 'local@example.com', 'USD', 0, '{}')",
      )
      .run();
    data.expenses.push({
      ...data.expenses[0]!,
      id: 94001,
      expenseid: 94001,
      clientid: 6203,
    });

    // Set a lock date AFTER all records: must NOT keep deleted clients out.
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-12-31" }))
        .status,
    ).toBe(200);
    const closedBefore = lockedPostingsFingerprint(app.db, "2026-12-31");

    fb.calls.length = 0;
    const done = await run("merge");
    expect(done.status).toBe("completed");
    expect(lockedPostingsFingerprint(app.db, "2026-12-31")).toBe(closedBefore);

    // 6201 and 6202 came in archived; 6203 stayed Local Own Client; 6204..6209 stayed out.
    expect(
      app.sqlite
        .prepare(
          "SELECT source_id, visibility_state FROM clients WHERE source_id IN ('6201','6202','6203','6204') ORDER BY source_id",
        )
        .all(),
    ).toEqual([
      { source_id: "6201", visibility_state: 2 },
      { source_id: "6202", visibility_state: 2 },
      { source_id: "6203", visibility_state: 0 },
    ]);
    // Never called single-client GET /users/clients/<id>; used paginated list and stopped early.
    const singleClientCalls = fb.calls.filter((c) => /\/users\/clients\/\d+$/.test(c.url.pathname));
    expect(singleClientCalls).toHaveLength(0);
    const listDeletedCalls = fb.calls.filter(
      (c) =>
        c.url.pathname.endsWith("/users/clients") &&
        c.url.searchParams.get("search[vis_state]") === "1",
    );
    expect(listDeletedCalls.length).toBeGreaterThan(0);
    expect(listDeletedCalls.length).toBeLessThan(Math.ceil(data.deleted.clients.length / 3));

    // 3. Account refuses search[vis_state]=1 -> import still completes!
    data.projects.push({
      ...data.projects[0]!,
      id: 1409,
      title: "Refused Test",
      client_id: 6209,
    } as (typeof data.projects)[number]);
    setFetch(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (
        url.pathname.endsWith("/users/clients") &&
        url.searchParams.get("search[vis_state]") === "1"
      ) {
        return new Response(JSON.stringify({ response: { errors: [{ message: "Bad filter" }] } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      return fb.fetch(input, init);
    });
    const refused = await run("merge");
    expect(refused.status).toBe("completed");
    expect(refused.errors.some((e) => /deleted/i.test(e.message))).toBe(true);
  });

  it("checks every live record type that carries a client (recurring invoice, recurring expense, expense, payment, credit) and skips clients used only by deleted records", async () => {
    const { app, fb, run } = await setup();
    const data = fb.state.data;
    const baseDeleted = data.deleted.clients[0]!;
    const addDel = (id: number, org: string) =>
      data.deleted.clients.push({
        ...baseDeleted,
        id,
        userid: id,
        organization: org,
        vis_state: 1,
      });

    addDel(6301, "Recurring Inv Client");
    addDel(6302, "Recurring Exp Client");
    addDel(6303, "Expense Client");
    addDel(6304, "Payment Client");
    addDel(6305, "Deleted Only Client");

    data.invoiceProfiles.push({
      ...data.invoiceProfiles[0]!,
      id: 44001,
      profileid: 44001,
      customerid: 6301,
    });
    data.expenseProfiles.push({
      ...data.expenseProfiles[0]!,
      id: 94001,
      profileid: 94001,
      clientid: 6302,
    } as any);
    data.expenses.push({ ...data.expenses[0]!, id: 94002, expenseid: 94002, clientid: 6303 });
    data.payments.push({
      ...data.payments[0]!,
      id: 84009,
      logid: 84009,
      invoiceid: 73001,
      clientid: 6304,
    });
    // Deleted invoice referencing 6305 -> must NOT pull 6305 in.
    data.deleted.invoices.push({
      ...data.deleted.invoices[0]!,
      id: 74999,
      invoiceid: 74999,
      customerid: 6305,
      vis_state: 1,
    });

    const done = await run("merge");
    expect(done.status).toBe("completed");

    const found = app.sqlite
      .prepare(
        "SELECT source_id, visibility_state FROM clients WHERE source_id BETWEEN '6301' AND '6305' ORDER BY source_id",
      )
      .all() as Array<{ source_id: string; visibility_state: number }>;
    expect(found).toEqual([
      { source_id: "6301", visibility_state: 2 },
      { source_id: "6302", visibility_state: 2 },
      { source_id: "6303", visibility_state: 2 },
      { source_id: "6304", visibility_state: 2 },
    ]);
    // Recurring template for 6301 stays paused and is blocked from billing even if activated while archived-deleted.
    expect(dueProfiles(app.db, "2027-02-01").map((p) => p.sourceId)).not.toContain("44001");
  });

  it("stress: multi-currency (USD, JPY, KWD), deleted/restored/undeleted lifecycle, older raw_json-only rows, purged id, retry mid-step, and limited Client Access", async () => {
    const { app, fb, run, setFetch } = await setup({ perPage: 2 });
    const data = fb.state.data;
    const today = businessToday(loadReportBusinessInfo(app.db));
    const baseDeleted = data.deleted.clients[0]!;

    // 1. Multi-currency deleted client (6401: JPY zero-decimal, KWD 3-decimal, USD 2-decimal).
    data.deleted.clients.push({
      ...baseDeleted,
      id: 6401,
      userid: 6401,
      organization: "Global Former Co",
      fname: "Kai",
      lname: "Former",
      email: "global@example.com",
      currency_code: "KWD",
      vis_state: 1,
    });
    const baseInv = data.invoices[0]!;
    data.invoices.push(
      {
        ...baseInv,
        id: 74401,
        invoiceid: 74401,
        invoice_number: "FB-JPY-1",
        customerid: 6401,
        organization: "Global Former Co",
        currency_code: "JPY",
        amount: { amount: "15000", code: "JPY" },
        paid: { amount: "0", code: "JPY" },
        net_paid_amount: { amount: "0", code: "JPY" },
        outstanding: { amount: "15000", code: "JPY" },
        status: 2,
        v3_status: "sent",
        display_status: "sent",
        payment_status: "unpaid",
        lines: [
          {
            ...baseInv.lines[0]!,
            name: "JPY service",
            qty: "1",
            unit_cost: { amount: "15000", code: "JPY" },
            amount: { amount: "15000", code: "JPY" },
          },
        ],
      },
      {
        ...baseInv,
        id: 74402,
        invoiceid: 74402,
        invoice_number: "FB-KWD-1",
        customerid: 6401,
        organization: "Global Former Co",
        currency_code: "KWD",
        amount: { amount: "12.345", code: "KWD" },
        paid: { amount: "0.000", code: "KWD" },
        net_paid_amount: { amount: "0.000", code: "KWD" },
        outstanding: { amount: "12.345", code: "KWD" },
        status: 2,
        v3_status: "sent",
        display_status: "sent",
        payment_status: "unpaid",
        lines: [
          {
            ...baseInv.lines[0]!,
            name: "KWD service",
            qty: "1",
            unit_cost: { amount: "12.345", code: "KWD" },
            amount: { amount: "12.345", code: "KWD" },
          },
        ],
      },
    );
    data.creditNotes.push({
      ...data.creditNotes[2]!,
      id: 94401,
      creditid: 94401,
      clientid: "6401",
      credit_number: "CR-KWD-1",
      credit_type: "prepayment",
      currency_code: "KWD",
      amount: { amount: "2.500", code: "KWD" },
      paid: { amount: "0.000", code: "KWD" },
    });

    // 2. Deleted client 6402 (for older raw_json-only test) and 6403 (for retry mid-step).
    data.deleted.clients.push(
      { ...baseDeleted, id: 6402, userid: 6402, organization: "Legacy Raw Co", vis_state: 1 },
      { ...baseDeleted, id: 6403, userid: 6403, organization: "Retry Page Co", vis_state: 1 },
    );
    data.invoices.push({
      ...baseInv,
      id: 74403,
      invoiceid: 74403,
      invoice_number: "FB-RETRY-1",
      customerid: 6403,
      organization: "Retry Page Co",
    });
    // Also a live invoice pointing to a permanently purged client id (999999) not in search[vis_state]=1.
    data.invoices.push({
      ...baseInv,
      id: 74404,
      invoiceid: 74404,
      invoice_number: "FB-PURGED-1",
      customerid: 999999,
      organization: "Purged Client",
    });

    // Simulate a transient 429 on page 2 of deleted clients so missingClients waits and retries.
    let rateLimitedOnce = false;
    setFetch(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (
        !rateLimitedOnce &&
        url.pathname.endsWith("/users/clients") &&
        url.searchParams.get("search[vis_state]") === "1" &&
        url.searchParams.get("page") === "2"
      ) {
        rateLimitedOnce = true;
        return new Response(JSON.stringify({ error: "Too Many Requests" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "1" },
        });
      }
      return fb.fetch(input, init);
    });

    const first = await run("merge");
    expect(first.status, JSON.stringify(first.errors)).toBe("completed");
    expect(rateLimitedOnce).toBe(true);
    // Purged client 999999 didn't cause an infinite loop; 6401 and 6403 imported as archived.
    expect(
      app.sqlite
        .prepare(
          "SELECT source_id, visibility_state FROM clients WHERE source_id IN ('6401','6403','999999') ORDER BY source_id",
        )
        .all(),
    ).toEqual([
      { source_id: "6401", visibility_state: 2 },
      { source_id: "6403", visibility_state: 2 },
    ]);

    // Multi-currency statements and 3-decimal KWD payment work cleanly.
    const stmtKwd = await app.request(
      "GET",
      "/api/clients/6401/statement?format=json&currency=KWD",
    );
    expect(stmtKwd.status).toBe(200);
    expect(stmtKwd.json.data.currency).toBe("KWD");
    const stmtJpy = await app.request(
      "GET",
      "/api/clients/6401/statement?format=json&currency=JPY",
    );
    expect(stmtJpy.status).toBe(200);
    expect(stmtJpy.json.data.currency).toBe("JPY");
    const payKwd = await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: "74402",
      amount: "5.005",
      date: today,
      type: "Bank Transfer",
    });
    expect(payKwd.status, JSON.stringify(payKwd.json)).toBe(201);
    expect((await app.request("GET", "/api/resources/invoices/74402")).json.data.outstanding).toBe(
      "7.340",
    );

    // 3. Older DB rows where projects/time_entries only have client_id inside raw_json (client_source_id NULL).
    app.sqlite
      .prepare(
        "INSERT INTO projects (source_id, business_source_id, client_source_id, title, active, raw_json) VALUES ('legacy-p1', '9001', NULL, 'Old Import Project', 1, '{\"id\":9991,\"client_id\":6402}')",
      )
      .run();
    const repairedLegacy = await run("merge");
    expect(repairedLegacy.status).toBe("completed");
    expect(
      app.sqlite.prepare("SELECT visibility_state FROM clients WHERE source_id = '6402'").get(),
    ).toEqual({ visibility_state: 2 });

    // 4. Lifecycle: deleting an archived client in BosBooks stays deleted on re-import;
    //    undeleting a client in FreshBooks brings it back active on refresh.
    expect((await app.request("DELETE", "/api/resources/clients/6402")).status).toBe(200);
    expect((await run("merge")).status).toBe("completed");
    expect((await run("refresh")).status).toBe("completed");
    expect(
      app.sqlite.prepare("SELECT visibility_state FROM clients WHERE source_id = '6402'").get(),
    ).toEqual({ visibility_state: 1 });

    // Undelete 6403 in FreshBooks (moves from deleted.clients to active clients with vis_state 0).
    const idx = data.deleted.clients.findIndex((c) => c.id === 6403);
    const [undeleted] = data.deleted.clients.splice(idx, 1);
    data.clients.push({ ...undeleted!, vis_state: 0 });
    expect((await run("refresh")).status).toBe("completed");
    expect(
      app.sqlite.prepare("SELECT visibility_state FROM clients WHERE source_id = '6403'").get(),
    ).toEqual({ visibility_state: 0 });

    // 5. Restoring 6401 enables reminders again (cleared deleted_in_freshbooks).
    expect(
      (await app.request("PUT", "/api/resources/clients/6401", { visibilityState: 0 })).status,
    ).toBe(200);
    const raw6401 = JSON.parse(
      (
        app.sqlite.prepare("SELECT raw_json AS r FROM clients WHERE source_id = '6401'").get() as {
          r: string;
        }
      ).r,
    ) as Record<string, unknown>;
    expect(raw6401.deleted_in_freshbooks).toBeUndefined();
    // Stays restored across refresh re-import even if FreshBooks still has 6401 deleted.
    expect((await run("refresh")).status).toBe("completed");
    expect(
      app.sqlite.prepare("SELECT visibility_state FROM clients WHERE source_id = '6401'").get(),
    ).toEqual({ visibility_state: 0 });
    expect(remindersPendingAt(app.db, app.sqlite, Date.now())).toBeNull();

    // 6. Limited Client Access: a member restricted to 6101 cannot see archived deleted client 6113 or its statement.
    const ownerCookie = app.getCookie();
    const invite = await app.request("POST", "/api/team-members", {
      firstName: "Sam",
      lastName: "Limited",
      email: "limited@example.com",
      role: "manager",
      clientAccess: { mode: "specific", clientIds: ["6101"] },
    });
    expect(invite.status, JSON.stringify(invite.json)).toBe(201);
    const memberId = invite.json.data.userSourceId as string;
    const acceptUrl = new URL(invite.json.inviteUrl as string);
    app.setCookie("");
    const accept = await app.request("POST", "/api/auth/reset-password", {
      token: acceptUrl.searchParams.get("reset"),
      password: "StrongPassword123!",
    });
    expect(accept.status, JSON.stringify(accept.json)).toBe(200);
    const memberCookie = app.getCookie();

    expect((await app.request("GET", "/api/resources/clients/6113")).status).toBe(404);
    expect((await app.request("GET", "/api/clients/6113/statement?format=json")).status).toBe(404);
    const limitedArchived = await app.request("GET", "/api/clients/list?view=archived");
    const limitedIds = (limitedArchived.json.data.rows ?? limitedArchived.json.data).map(
      (c: { sourceId: string }) => c.sourceId,
    );
    expect(limitedIds).not.toContain("6113");

    // Once the owner grants access to 6113, the member can open it and its statement.
    app.setCookie(ownerCookie);
    expect(
      (
        await app.request("PUT", `/api/team-members/${memberId}`, {
          clientAccess: { mode: "specific", clientIds: ["6101", "6113"] },
        })
      ).status,
    ).toBe(200);
    app.setCookie(memberCookie);
    expect((await app.request("GET", "/api/resources/clients/6113")).status).toBe(200);
    expect((await app.request("GET", "/api/clients/6113/statement?format=json")).status).toBe(200);
  });
});
