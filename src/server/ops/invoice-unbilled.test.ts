// A client's unbilled billable expenses (with or without a project) and time can go on any invoice,
// as FreshBooks' "Import Unbilled Time, Expenses and Projects" on an invoice
// (https://support.freshbooks.com/hc/en-us/articles/231963968): saving bills them, removing the line
// or deleting the invoice makes them unbilled again.
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

let ipCounter = 0;
const nextIp = () => `10.91.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function setup() {
  const t = createTestApp();
  apps.push(t);
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    { "CF-Connecting-IP": nextIp() },
  );
  expect(res.status).toBe(200);
  const cookie = t.getCookie();
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        Cookie: cookie,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: (await r.json()) as any };
  };

  for (const [sourceId, organization] of [
    ["c-acme", "Acme Inc."],
    ["c-globex", "Globex"],
  ])
    t.db
      .insert(schema.clients)
      .values({ sourceId, organization, currencyCode: "USD", rawJson: {} })
      .run();
  t.db
    .insert(schema.projects)
    .values({
      sourceId: "p-web",
      title: "Website",
      clientSourceId: "c-acme",
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
    })
    .run();
  const expense = (
    sourceId: string,
    v: Partial<typeof schema.expenses.$inferInsert> & { amount: string },
  ) =>
    t.db
      .insert(schema.expenses)
      .values({
        sourceId,
        vendor: `Vendor ${sourceId}`,
        currencyCode: "USD",
        date: "2026-12-02",
        billable: true,
        status: 1,
        visibilityState: 0,
        rawJson: {},
        ...v,
      })
      .run();
  // Client, no project, 10% markup: the case that could never be invoiced.
  expense("501", { clientSourceId: "c-acme", amount: "56.00", markupPercent: "10" });
  // Another currency: left off a USD invoice.
  expense("502", { clientSourceId: "c-acme", amount: "20.00", currencyCode: "EUR" });
  // On the client's project, without the client set on the expense.
  expense("503", { projectSourceId: "p-web", amount: "20.00" });
  // Not billable, and another client's.
  expense("504", { clientSourceId: "c-acme", amount: "9.00", billable: false, status: 0 });
  expense("505", { clientSourceId: "c-globex", amount: "9.00" });
  t.db
    .insert(schema.timeEntries)
    .values({
      sourceId: "te-1",
      projectSourceId: "p-web",
      clientSourceId: "c-acme",
      duration: 7200,
      startedAt: "2026-12-01T10:00:00",
      isLogged: true,
      billable: true,
      rawJson: {},
    })
    .run();
  const exp = (id: string) =>
    t.db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, id)).get()!;
  return { t, call, exp };
}

const manual = { name: "Consulting", qty: 1, unitCost: 100, expenseSourceId: null };

describe("unbilled expenses and time on an invoice", () => {
  it("lists the client's unbilled billable expenses, with or without a project", async () => {
    const { call } = await setup();
    const res = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenses: true,
      preview: true,
      skipUnrated: true,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.expensesOtherCurrency).toBe(1);
    const preview = res.json.preview;
    expect(preview.lines).toHaveLength(1);
    expect(preview.lines[0]).toMatchObject({ modernTimeEntries: ["te-1"], amount: 200 });
    expect(
      preview.extraLines.map((l: any) => [l.expenseSourceId, l.unitCost, l.description]),
    ).toEqual([
      ["501", 61.6, "2026-12-02 · incl. 10% markup"],
      ["503", 20, "2026-12-02"],
    ]);

    // Time picked for one project brings only that project's expenses.
    const project = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      projectSourceId: "p-web",
      includeExpenses: true,
      preview: true,
    });
    expect(project.json.preview.extraLines.map((l: any) => l.expenseSourceId)).toEqual(["503"]);
  });

  it("bills an expense added in the editor, and unbills it when its line is removed", async () => {
    const { call, exp } = await setup();
    const created = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [
        manual,
        { name: "Vendor 501", qty: 1, unitCost: 61.6, expenseSourceId: "501" },
        { name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] },
      ],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = created.json.data.sourceId;
    expect(exp("501")).toMatchObject({ status: 2, invoiceSourceId: id });

    // The editor drops the 501 line and adds 503.
    const updated = await call("PUT", `/api/resources/invoices/${id}`, {
      lines: [
        manual,
        { name: "Vendor 503", qty: 1, unitCost: 20, expenseSourceId: "503" },
        { name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] },
      ],
    });
    expect(updated.status, JSON.stringify(updated.json)).toBe(200);
    expect(exp("501")).toMatchObject({ status: 1, invoiceSourceId: null });
    expect(exp("503")).toMatchObject({ status: 2, invoiceSourceId: id });
    const fetched = await call("GET", `/api/resources/invoices/${id}`);
    expect(fetched.json.data.lines.map((l: any) => l.expenseSourceId)).toEqual([null, "503", null]);

    // A client that doesn't send expense links keeps them (same line, same name).
    await call("PUT", `/api/resources/invoices/${id}`, {
      lines: [
        { name: "Consulting", qty: 1, unitCost: 150 },
        { name: "Vendor 503", qty: 1, unitCost: 20 },
        { name: "Website", qty: 2, unitCost: 100, modernTimeEntries: ["te-1"] },
      ],
    });
    expect(exp("503")).toMatchObject({ status: 2, invoiceSourceId: id });

    // Deleting the invoice releases it.
    expect((await call("DELETE", `/api/resources/invoices/${id}`)).status).toBe(200);
    expect(exp("503")).toMatchObject({ status: 1, invoiceSourceId: null });
  });

  it("offers a flat-rate project with no time, and its line on a saved invoice bills it", async () => {
    const { t, call } = await setup();
    t.db
      .insert(schema.projects)
      .values({
        sourceId: "p-flat",
        title: "Acme Site",
        clientSourceId: "c-acme",
        projectType: "fixed_price",
        fixedPriceAmount: "2500",
        rawJson: {},
      })
      .run();
    const preview = async () =>
      (
        await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
          clientSourceId: "c-acme",
          currencyCode: "USD",
          includeExpenses: true,
          preview: true,
          skipUnrated: true,
        })
      ).json.preview;
    const before = await preview();
    const flat = before.lines.find((l: any) => l.projectSourceId === "p-flat");
    expect(flat).toMatchObject({ rateSource: "flat", amount: 2500, modernTimeEntries: [] });

    // The editor adds it as a line linked to the project (unbilled-lines.ts), then saves.
    const created = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: flat.name, qty: 1, unitCost: 2500, projectSourceId: "p-flat" }],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const project = t.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.sourceId, "p-flat"))
      .get()!;
    expect(project).toMatchObject({ billedStatus: "billed" });
    expect(Number(project.billedAmount)).toBe(2500);
    // It isn't offered again.
    const after = await preview();
    expect(after.lines.some((l: any) => l.projectSourceId === "p-flat")).toBe(false);
  });

  it("refuses an expense that is already on another invoice", async () => {
    const { call } = await setup();
    const first = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      lines: [{ name: "Vendor 501", qty: 1, unitCost: 61.6, expenseSourceId: "501" }],
    });
    expect(first.status).toBe(201);
    const second = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      lines: [manual],
    });
    const res = await call("PUT", `/api/resources/invoices/${second.json.data.sourceId}`, {
      lines: [manual, { name: "Vendor 501", qty: 1, unitCost: 61.6, expenseSourceId: "501" }],
    });
    expect(res.status).toBe(409);
  });

  it("Generate Invoice by client adds the client's expenses too", async () => {
    const { call, exp } = await setup();
    const res = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      includeExpenses: true,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ ok: true, expensesAdded: 2, expensesOtherCurrency: 1 });
    const id = res.json.invoiceSourceId;
    expect(exp("501")).toMatchObject({ status: 2, invoiceSourceId: id });
    expect(exp("503")).toMatchObject({ status: 2, invoiceSourceId: id });
    expect(exp("505").invoiceSourceId).toBeNull();
    const inv = await call("GET", `/api/resources/invoices/${id}`);
    expect(Number(inv.json.data.amount)).toBe(281.6);
  });
});

describe("flat-rate project duplicate claim protection", () => {
  function insertFlatProject(
    t: ReturnType<typeof createTestApp>,
    sourceId: string,
    title: string,
    fixedPriceAmount = "125.00",
  ) {
    t.db
      .insert(schema.projects)
      .values({
        sourceId,
        title,
        clientSourceId: "c-acme",
        projectType: "fixed_price",
        fixedPriceAmount,
        rawJson: {},
      })
      .run();
  }

  function projectRow(t: ReturnType<typeof createTestApp>, sourceId: string) {
    return t.db.select().from(schema.projects).where(eq(schema.projects.sourceId, sourceId)).get()!;
  }

  function clientInvoices(t: ReturnType<typeof createTestApp>, clientSourceId: string) {
    return t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.clientSourceId, clientSourceId))
      .all();
  }

  async function previewFlat(
    call: Awaited<ReturnType<typeof setup>>["call"],
    projectSourceId: string,
  ) {
    const res = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      projectSourceIds: [projectSourceId],
      preview: true,
      skipUnrated: true,
      includeExpenses: "none",
      format: "detailed",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json.preview;
  }

  for (const [label, extraFields] of [
    ["projectSourceId with flatRate full", { flatRate: "full" }],
    ["web body with only projectSourceId", { modernTimeEntries: [], expenseSourceId: null }],
  ] as const) {
    it(`refuses a duplicate draft POST for a fixed-price project without time (${label})`, async () => {
      const { t, call } = await setup();
      const projectId = `p-flat-${label.startsWith("web") ? "web" : "full"}`;
      insertFlatProject(t, projectId, "Fixed Site", "125.00");

      // Both editors preview the unbilled project before either saves.
      const previews = await Promise.all([
        previewFlat(call, projectId),
        previewFlat(call, projectId),
      ]);
      for (const p of previews) {
        expect(p.lines).toMatchObject([
          { projectSourceId: projectId, amount: 125, flatRate: "full", modernTimeEntries: [] },
        ]);
      }

      const line = {
        name: previews[0].lines[0].name,
        qty: 1,
        unitCost: 125,
        projectSourceId: projectId,
        ...extraFields,
      };
      const post = (reqId: string) =>
        call("POST", "/api/resources/invoices", {
          clientSourceId: "c-acme",
          currencyCode: "USD",
          status: "draft",
          clientRequestId: reqId,
          lines: [line],
        });

      const replies = await Promise.all([post(`${projectId}-1`), post(`${projectId}-2`)]);
      expect(replies.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
      expect(clientInvoices(t, "c-acme")).toHaveLength(1);
      const proj = projectRow(t, projectId);
      expect(proj.billedStatus).toBe("billed");
      expect(Number(proj.billedAmount)).toBe(125);
    });
  }

  it("refuses adding a stale flat-rate project preview to another draft via PUT", async () => {
    const { t, call } = await setup();
    insertFlatProject(t, "p-flat-put", "Fixed Audit", "125.00");
    const preview = await previewFlat(call, "p-flat-put");
    const flatLine = preview.lines[0];

    const otherDraft = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      status: "draft",
      lines: [{ name: "Independent work", qty: 1, unitCost: 12 }],
    });
    expect(otherDraft.status).toBe(201);
    const otherId = otherDraft.json.data.sourceId;

    // Another draft claims the flat-rate project first.
    const claimed = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      status: "draft",
      lines: [
        {
          name: flatLine.name,
          qty: 1,
          unitCost: 125,
          projectSourceId: "p-flat-put",
          flatRate: "full",
        },
      ],
    });
    expect(claimed.status).toBe(201);

    // Editing the unrelated draft to add the stale preview must fail for both payload shapes.
    const putWithFlatRate = await call("PUT", `/api/resources/invoices/${otherId}`, {
      lines: [
        { name: "Independent work", qty: 1, unitCost: 12 },
        {
          name: flatLine.name,
          qty: 1,
          unitCost: 125,
          projectSourceId: "p-flat-put",
          flatRate: "full",
        },
      ],
    });
    expect(putWithFlatRate.status).toBe(409);

    const putWebShape = await call("PUT", `/api/resources/invoices/${otherId}`, {
      lines: [
        { name: "Independent work", qty: 1, unitCost: 12 },
        {
          name: flatLine.name,
          qty: 1,
          unitCost: 125,
          modernTimeEntries: [],
          expenseSourceId: null,
          projectSourceId: "p-flat-put",
        },
      ],
    });
    expect(putWebShape.status).toBe(409);

    const reloaded = await call("GET", `/api/resources/invoices/${otherId}`);
    expect(Number(reloaded.json.data.amount)).toBe(12);
    expect(reloaded.json.data.lines).toHaveLength(1);
    expect(Number(projectRow(t, "p-flat-put").billedAmount)).toBe(125);
  });

  it("allows normal edits on the draft that owns the flat-rate claim, and releasing it for another draft", async () => {
    const { t, call } = await setup();
    insertFlatProject(t, "p-flat-edit", "Fixed Redesign", "125.00");

    const first = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      status: "draft",
      lines: [
        {
          name: "Fixed Redesign",
          qty: 1,
          unitCost: 125,
          projectSourceId: "p-flat-edit",
          flatRate: "full",
        },
      ],
    });
    expect(first.status).toBe(201);
    const firstId = first.json.data.sourceId;

    // Editing the same draft (web shape without flatRate, plus a manual line) succeeds.
    const edited = await call("PUT", `/api/resources/invoices/${firstId}`, {
      lines: [
        {
          name: "Fixed Redesign",
          description: "Phase 1 & 2",
          qty: 1,
          unitCost: 125,
          modernTimeEntries: [],
          expenseSourceId: null,
          projectSourceId: "p-flat-edit",
        },
        manual,
      ],
    });
    expect(edited.status, JSON.stringify(edited.json)).toBe(200);
    expect(Number(projectRow(t, "p-flat-edit").billedAmount)).toBe(125);

    // Removing the project line releases the claim so another draft can bill it.
    const released = await call("PUT", `/api/resources/invoices/${firstId}`, {
      lines: [manual],
    });
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    expect(projectRow(t, "p-flat-edit")).toMatchObject({ billedStatus: "unbilled" });
    expect(Number(projectRow(t, "p-flat-edit").billedAmount)).toBe(0);

    const second = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      status: "draft",
      lines: [
        {
          name: "Fixed Redesign",
          qty: 1,
          unitCost: 125,
          projectSourceId: "p-flat-edit",
          flatRate: "full",
        },
      ],
    });
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    expect(Number(projectRow(t, "p-flat-edit").billedAmount)).toBe(125);
  });

  it("allows partial bills up to the flat-rate price, refuses exceeding it, and keeps invoice-level project links", async () => {
    const { t, call } = await setup();
    insertFlatProject(t, "p-flat-parts", "Fixed Milestone", "125.00");

    const part1 = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      status: "draft",
      lines: [{ name: "Deposit", qty: 1, unitCost: 50, projectSourceId: "p-flat-parts" }],
    });
    expect(part1.status, JSON.stringify(part1.json)).toBe(201);

    // Remaining balance (75) fits within the 125 fixed price.
    const part2 = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      status: "draft",
      lines: [
        {
          name: "Balance",
          qty: 1,
          unitCost: 75,
          projectSourceId: "p-flat-parts",
          flatRate: "rest",
        },
      ],
    });
    expect(part2.status, JSON.stringify(part2.json)).toBe(201);
    expect(Number(projectRow(t, "p-flat-parts").billedAmount)).toBe(125);

    // Any further claim on another invoice pushes past the 125 fixed price.
    const over = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      status: "draft",
      lines: [{ name: "Extra", qty: 1, unitCost: 10, projectSourceId: "p-flat-parts" }],
    });
    expect(over.status).toBe(409);
    expect(Number(projectRow(t, "p-flat-parts").billedAmount)).toBe(125);

    // Linking a manual invoice at the invoice level (Assign to Project) does not bill the flat price.
    const assigned = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      status: "draft",
      projectSourceId: "p-flat-parts",
      lines: [manual],
    });
    expect(assigned.status, JSON.stringify(assigned.json)).toBe(201);
    expect(Number(projectRow(t, "p-flat-parts").billedAmount)).toBe(125);
  });

  it("keeps intentional project rebill working, and lets the rebilled draft be edited", async () => {
    const { t, call } = await setup();
    insertFlatProject(t, "p-flat-rebill", "Fixed Retainer Build", "125.00");

    const path = "/api/resources/projects/p-flat-rebill/actions/generate_invoice";
    const first = await call("POST", path, {});
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(Number(first.json.data.amount)).toBe(125);

    const repeat = await call("POST", path, {});
    expect(repeat.json.ok).toBe(false);
    expect(repeat.json.code).toBe("already_billed");

    const rebill = await call("POST", path, { rebill: true });
    expect(rebill.status, JSON.stringify(rebill.json)).toBe(200);
    expect(rebill.json.data.sourceId).not.toBe(first.json.data.sourceId);
    expect(Number(rebill.json.data.amount)).toBe(125);
    expect(Number(projectRow(t, "p-flat-rebill").billedAmount)).toBe(250);

    // Editing the rebilled draft without increasing its project claim stays allowed.
    const edited = await call("PUT", `/api/resources/invoices/${rebill.json.data.sourceId}`, {
      lines: [
        {
          name: "Fixed Retainer Build",
          description: "Intentional second billing",
          qty: 1,
          unitCost: 125,
          projectSourceId: "p-flat-rebill",
          flatRate: "full",
        },
      ],
    });
    expect(edited.status, JSON.stringify(edited.json)).toBe(200);
    expect(Number(projectRow(t, "p-flat-rebill").billedAmount)).toBe(250);

    // So does splitting its line.
    const half = { name: "Half", qty: 1, unitCost: 62.5, projectSourceId: "p-flat-rebill" };
    const split = await call("PUT", `/api/resources/invoices/${rebill.json.data.sourceId}`, {
      lines: [half, half],
    });
    expect(split.status, JSON.stringify(split.json)).toBe(200);
    expect(Number(projectRow(t, "p-flat-rebill").billedAmount)).toBe(250);
  });

  it("checks a line added to an invoice that already bills part of the project", async () => {
    const { t, call, exp } = await setup();
    insertFlatProject(t, "p-flat-add", "Fixed Launch", "125.00");
    const line = (name: string, unitCost: number) => ({
      name,
      qty: 1,
      unitCost,
      projectSourceId: "p-flat-add",
    });
    const post = (lines: unknown[]) =>
      call("POST", "/api/resources/invoices", { clientSourceId: "c-acme", lines });
    const deposit = await post([line("Deposit", 50)]);
    expect((await post([line("Second part", 25)])).status).toBe(201);
    const path = `/api/resources/invoices/${deposit.json.data.sourceId}`;

    // 50 is left once the other invoice's 25 and this one's own 50 are counted, each once.
    const over = await call("PUT", path, { lines: [line("Deposit", 50), line("Rest", 75)] });
    expect(over.status).toBe(409);
    expect(over.json.error).toMatch(/Fixed Launch.*125\.00/);
    const kept = await call("GET", path);
    expect(kept.json.data.lines.map((l: any) => l.name)).toEqual(["Deposit"]);
    expect(Number(projectRow(t, "p-flat-add").billedAmount)).toBe(75);

    const rest = await call("PUT", path, { lines: [line("Deposit", 50), line("Rest", 50)] });
    expect(rest.status, JSON.stringify(rest.json)).toBe(200);
    expect(Number(projectRow(t, "p-flat-add").billedAmount)).toBe(125);

    // An expense rebilled for the project isn't part of its price.
    const expense = await post([{ ...line("Vendor 501", 61.6), expenseSourceId: "501" }]);
    expect(expense.status, JSON.stringify(expense.json)).toBe(201);
    expect(exp("501")).toMatchObject({ status: 2, invoiceSourceId: expense.json.data.sourceId });
  });
});
