/**
 * Moving a part-paid invoice to another client (#1406). Payments recorded by hand move with it, so
 * the new client owes what's left and the old client nothing. A payment made from the old client's
 * credit, or charged online through Stripe or PayPal, is money that came from the old client: the
 * move is refused with why.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { onlinePaymentOrders } from "../db/schema";
import { createTypedResource } from "./repositories/resources";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

// The reports below cover 2026, and documents made without a date (a duplicate, a generated
// invoice) are dated today: keep today in 2026 so they stay in range whatever the real date.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-15T12:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = async (organization: string) =>
    (
      await app.request("POST", "/api/resources/clients", {
        organization,
        currencyCode: "USD",
      })
    ).json.data.sourceId as string;
  const acme = await client("Acme Inc.");
  const initech = await client("Initech");
  const invoice = async (clientSourceId: string, amount: number) => {
    const res = await app.request("POST", "/api/resources/invoices", {
      clientSourceId,
      status: "sent",
      createDate: "2026-02-01",
      currencyCode: "USD",
      lines: [{ name: "Work", qty: 1, unitCost: amount }],
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data.sourceId as string;
  };
  const statement = async (clientSourceId: string) =>
    (await app.request("GET", `/api/clients/${clientSourceId}/statement?format=json`)).json.data
      .closingMinor as number;
  return { app, acme, initech, invoice, statement };
}

describe("changing the client of a part-paid invoice (#1406)", () => {
  it("moves recorded payments with the invoice", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    const pay = await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 40,
      date: "2026-02-05",
      type: "Check",
      currencyCode: "USD",
    });
    expect(pay.status).toBe(201);

    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);

    // The issue's table: the invoice, Initech's statement and Acme's statement agree.
    const saved = (await app.request("GET", `/api/resources/invoices/${inv}`)).json.data;
    expect(saved.clientSourceId).toBe(initech);
    expect(Number(saved.outstanding)).toBe(60);
    expect(await statement(initech)).toBe(6000);
    expect(await statement(acme)).toBe(0);

    const payment = (await app.request("GET", `/api/resources/payments/${pay.json.data.sourceId}`))
      .json.data;
    expect(payment.clientSourceId).toBe(initech);
  }, 30_000);

  it("refuses the move when the old client's credit paid part of it", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    const credit = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: acme,
      currencyCode: "USD",
      createDate: "2026-02-01",
      lines: [{ name: "Goodwill", qty: 1, unitCost: 30 }],
    });
    expect(credit.status, JSON.stringify(credit.json)).toBe(201);
    const applied = await app.request(
      "POST",
      `/api/resources/invoices/${inv}/actions/apply_credit`,
      { creditNoteSourceId: credit.json.data.sourceId, amount: 30, date: "2026-02-05" },
    );
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);

    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status).toBe(409);
    expect(moved.json.error).toContain("paid in part with its client's credit");
    const saved = (await app.request("GET", `/api/resources/invoices/${inv}`)).json.data;
    expect(saved.clientSourceId).toBe(acme);
    expect(await statement(initech)).toBe(0);
  }, 30_000);

  for (const gateway of ["Stripe", "PayPal"] as const) {
    it(`refuses the move when part of it was paid online through ${gateway}`, async () => {
      const { app, acme, initech, invoice } = await setup();
      const inv = await invoice(acme, 100);
      createTypedResource(app.db, "payments", {
        invoiceSourceId: inv,
        amount: 40,
        date: "2026-02-05",
        type: "Credit Card",
        gateway,
        transactionId: "txn_test_1406",
        currencyCode: "USD",
      });

      const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
        clientSourceId: initech,
      });
      expect(moved.status).toBe(409);
      expect(moved.json.error).toContain(`paid in part online through ${gateway}`);
      const saved = (await app.request("GET", `/api/resources/invoices/${inv}`)).json.data;
      expect(saved.clientSourceId).toBe(acme);
    }, 30_000);
  }

  it("refuses the move when its overpayment already paid another invoice", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const overpaid = await invoice(acme, 100);
    const second = await invoice(acme, 40);
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: overpaid,
      amount: 140,
      date: "2026-02-05",
      type: "Check",
    });
    const applied = await app.request(
      "POST",
      `/api/resources/invoices/${second}/actions/apply_credit`,
      { amount: 40, date: "2026-02-06" },
    );
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    expect(await statement(acme)).toBe(0);

    const moved = await app.request("PUT", `/api/resources/invoices/${overpaid}`, {
      clientSourceId: initech,
    });
    expect(await statement(acme)).toBe(0);
    expect(await statement(initech)).toBe(0);
    expect(moved.status).toBe(409);
    expect(moved.json.error).toContain("was overpaid, and that credit was already");
  }, 30_000);

  it("moves an overpayment nobody has used yet along with the invoice", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 140,
      date: "2026-02-05",
      type: "Check",
    });
    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(await statement(acme)).toBe(0);
    expect(await statement(initech)).toBe(-4000);
  }, 30_000);

  it("refuses the move when a payment is in a locked period", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 40,
      date: "2026-01-25",
      type: "Check",
    });
    const locked = await app.request("PUT", "/api/settings/accounting", {
      financialLockDate: "2026-01-31",
    });
    expect(locked.status, JSON.stringify(locked.json)).toBe(200);

    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status).toBe(409);
    expect(moved.json.error).toMatch(/locked/i);
    expect(await statement(acme)).toBe(6000);
  }, 30_000);

  it("moves an unpaid invoice as before", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status).toBe(200);
    expect(await statement(initech)).toBe(10000);
    expect(await statement(acme)).toBe(0);
  }, 30_000);

  it("refuses the move when an online payment order exists even if payments.gateway is blank", async () => {
    const { app, acme, initech, invoice } = await setup();
    const inv = await invoice(acme, 200);
    const pay = (
      await app.request("POST", "/api/resources/payments", {
        invoiceSourceId: inv,
        amount: 200,
        date: "2026-02-05",
        type: "Credit Card",
        currencyCode: "USD",
      })
    ).json.data as { sourceId: string };

    app.db
      .insert(onlinePaymentOrders)
      .values({
        sourceId: "stripe-pi_move_order_1",
        paymentSourceId: pay.sourceId,
        invoiceSourceId: inv,
        clientSourceId: acme,
        gateway: "Stripe",
        chargeId: "pi_move_order_1",
        transactionDate: "2026-02-05",
        status: "paid",
        amount: "200.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();

    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status).toBe(409);
    expect(moved.json.error).toContain("paid in part online through Stripe");
    const saved = (await app.request("GET", `/api/resources/invoices/${inv}`)).json.data;
    expect(saved.clientSourceId).toBe(acme);
    const ord = app.db
      .select()
      .from(onlinePaymentOrders)
      .where(eq(onlinePaymentOrders.sourceId, "stripe-pi_move_order_1"))
      .get();
    expect(ord?.clientSourceId).toBe(acme);
  }, 30_000);

  it("checks the project lines saved in the same edit as a client change", async () => {
    const { app, acme, initech, invoice } = await setup();
    const inv = await invoice(acme, 100);
    const project = await app.request("POST", "/api/resources/projects", {
      title: "Spring catalog",
      clientSourceId: acme,
    });
    expect(project.status).toBe(201);
    const path = `/api/resources/invoices/${inv}`;
    const line = {
      name: "Work",
      qty: 1,
      unitCost: 100,
      projectSourceId: project.json.data.sourceId,
    };
    const moved = await app.request("PUT", path, { clientSourceId: initech, lines: [line] });
    expect(moved.status).toBe(409);
    expect((await app.request("GET", path)).json.data.clientSourceId).toBe(acme);
    expect((await app.request("PUT", path, { lines: [line] })).status).toBe(200);
    const unlinked = await app.request("PUT", path, {
      clientSourceId: initech,
      lines: [{ name: "New work", qty: 1, unitCost: 100 }],
    });
    expect(unlinked.status).toBe(200);
  });

  it("refuses moving an invoice linked to another client's project or billed expense", async () => {
    const { app, acme, initech } = await setup();
    const proj = (
      await app.request("POST", "/api/resources/projects", {
        title: "Alpha Site",
        clientSourceId: acme,
        projectType: "fixed_price",
        fixedPriceAmount: "500.00",
      })
    ).json.data.sourceId as string;

    const gen = (
      await app.request("POST", `/api/resources/projects/${proj}/actions/generate_invoice`, {})
    ).json.data.sourceId as string;
    await app.request("POST", `/api/resources/invoices/${gen}/actions/mark_sent`, {});
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: gen,
      amount: "500.00",
      date: "2026-02-15",
      type: "Check",
      currencyCode: "USD",
    });

    const moved = await app.request("PUT", `/api/resources/invoices/${gen}`, {
      clientSourceId: initech,
    });
    expect(moved.status).toBe(409);
    expect(moved.json.error).toContain('project "Alpha Site"');

    const saved = (await app.request("GET", `/api/resources/invoices/${gen}`)).json.data;
    expect(saved.clientSourceId).toBe(acme);

    // Revenue by Client and Profitability Details both stay on Acme / Alpha Site.
    const rev = runReport(app.db, "revenue-by-client", {
      start: "2026-01-01",
      end: "2026-12-31",
      currency: "USD",
    });
    const pp = runReport(app.db, "profitability-details", {
      asOf: "2026-12-31",
      currency: "USD",
    });
    expect(Number(rev.rows.find((r) => r.label === "Acme Inc.")?.cells.at(-1) ?? 0)).toBe(500);
    expect(Number(rev.rows.find((r) => r.label === "Initech")?.cells.at(-1) ?? 0)).toBe(0);
    expect(Number(pp.rows.find((r) => r.label === "Total Alpha Site")?.cells[2] ?? 0)).toBe(500);

    // Editing notes on the same client still succeeds.
    const noteEdit = await app.request("PUT", `/api/resources/invoices/${gen}`, {
      clientSourceId: acme,
      notes: "Milestone 1",
    });
    expect(noteEdit.status).toBe(200);

    // An invoice billing a client's expense also refuses moving to another client.
    const exp = (
      await app.request("POST", "/api/expenses", {
        vendor: "Cloud Host",
        date: "2026-02-05",
        amount: "80.00",
        currencyCode: "USD",
        clientSourceId: acme,
        billable: true,
      })
    ).json.data.sourceId as string;
    const expInv = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: acme,
        status: "sent",
        createDate: "2026-02-06",
        currencyCode: "USD",
        lines: [{ name: "Cloud Host", qty: 1, unitCost: 80, expenseSourceId: exp }],
      })
    ).json.data.sourceId as string;
    const movedExpInv = await app.request("PUT", `/api/resources/invoices/${expInv}`, {
      clientSourceId: initech,
    });
    expect(movedExpInv.status).toBe(409);
    expect(movedExpInv.json.error).toMatch(/expenses/i);
  }, 30_000);
});
