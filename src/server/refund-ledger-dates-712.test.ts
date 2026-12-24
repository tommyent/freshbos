// #712: a refund of an online payment posts on its own date in the cash Profit and Loss, the
// General Ledger, the Balance Sheet and Accounts Aging; the payment (and its tip) stay at what was
// received on their own date, so a past or locked period never changes. Through a signed Stripe
// webhook and Stripe's refunds. Fictional data only.
//
// Hand-checked fixture: a $100.00 invoice paid on d0 with a $10.00 tip ($110.00 charged, a 100.00
// payment and 10.00 of Tips income). $30.00 is refunded on d1 (off the payment), and the other
// $80.00 on d2 ($70.00 off the payment, then the $10.00 tip).
//   cash P&L d0: Sales 100, Other Income 10       (before and after the refunds)
//   cash P&L d1: Sales -30;  d2: Sales -70, Other Income -10;  d0..d2: 0
//   Balance Sheet as of d0: Cash 110, AR 0;  d1: Cash 80, AR 30;  d2: Cash 0, AR 100
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTypedResource } from "./repositories/resources";
import { runReport } from "./repositories/reports";
import {
  statementLabelsFor,
  statementRowDescription,
  statementRowLabel,
} from "../shared/client-statement";
import { documentTranslator } from "../shared/document-i18n";
import { overlappingTextBoxes, pdfTextBoxes } from "./pdf-test-text";
import {
  generateClientStatementPdfBuffer,
  loadClientStatement,
  renderClientStatementHtml,
} from "./services/pdf-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const WEBHOOK_SECRET = "whsec_ledger_712";
const DAY = 86_400;
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  writeSettingsSection(t.db, "payment-options", { allowTips: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "ap@acme.example.com",
      currencyCode: "USD",
    })
  ).json.data;
  const invoiceSourceId = String(
    (
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        currencyCode: "USD",
        status: "sent",
        createDate: "2026-01-01",
        dueDate: "2099-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: "100.00" }],
      }) as Record<string, unknown>
    ).sourceId,
  );
  let events = 0;
  const webhook = (type: string, object: Record<string, unknown>) => {
    const event = { id: `evt_${++events}`, type, data: { object } };
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET)
      .update(`${ts}.${JSON.stringify(event)}`)
      .digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const paid = await webhook("checkout.session.completed", {
    id: "cs_1",
    payment_status: "paid",
    amount_total: 11000,
    currency: "usd",
    payment_intent: "pi_1",
    metadata: {
      bosbooks_kind: "invoice",
      bosbooks_business: "primary",
      invoice_source_id: invoiceSourceId,
      tip_amount: "10.00",
    },
  });
  expect(paid.status, JSON.stringify(paid.json)).toBe(200);
  const payment = () =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .get()!;
  const refunds: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === "/v1/refunds")
        return Response.json({ object: "list", has_more: false, data: [...refunds].reverse() });
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  const refundInStripe = async (amount: number, daysLater: number) => {
    refunds.push({
      id: `re_${refunds.length + 1}`,
      object: "refund",
      amount,
      currency: "usd",
      payment_intent: "pi_1",
      status: "succeeded",
      reason: null,
      created: Math.floor(Date.now() / 1000) + daysLater * DAY,
      metadata: {},
    });
    const res = await webhook("charge.refunded", {
      id: "ch_1",
      object: "charge",
      payment_intent: "pi_1",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const kept = (payment().rawJson as { stripe_refunds: Array<{ id: string; date: string }> })
      .stripe_refunds;
    return kept.find((r) => r.id === `re_${refunds.length}`)!.date;
  };
  const report = (kind: string, start: string, end: string, method = "accrual") =>
    runReport(t.db, kind, { currency: "USD", start, end, asOf: end, method });
  const row = (r: ReturnType<typeof report>, label: string) =>
    Number(r.rows.find((x) => x.label === label)?.cells.at(-1) ?? 0);
  /** Cash P&L: Sales and Other Income. */
  const pl = (start: string, end: string) => {
    const r = report("profit-loss", start, end, "cash");
    return { sales: row(r, "Sales"), other: row(r, "Other Income") };
  };
  const tb = (end: string, name: string) =>
    report("trial-balance", "2026-01-01", end)
      .rows.filter((r) => r.label.startsWith(`${name} (`))
      .reduce((n, r) => n + Number(r.cells[1] ?? 0) - Number(r.cells[2] ?? 0), 0);
  const sheet = (end: string) => {
    const bs = report("balance-sheet", "2026-01-01", end);
    return {
      cash: Math.round(tb(end, "Cash") * 100) / 100,
      ar: Math.round(tb(end, "Accounts Receivable") * 100) / 100,
      assets: Number(bs.summaryCards?.find((c) => c.label === "Total Assets")?.value),
      aging: Number(
        report("accounts-aging", "2026-01-01", end).summaryCards?.find(
          (c) => c.label === "Total Outstanding",
        )?.value,
      ),
    };
  };
  /** The client's credit on a date, everywhere it's shown, and whether the trial balance adds up. */
  const credit = (end: string) => ({
    ledger: 0 - Math.round(tb(end, "Client Credits") * 100) / 100,
    report: row(report("credit-balance", "2026-01-01", end), "Acme Inc."),
    statement: loadClientStatement(t.db, client.sourceId, "USD", { end }).creditBalanceMinor / 100,
    difference:
      Math.round(
        report("trial-balance", "2026-01-01", end)
          .rows.filter((r) => r.kind === "line")
          .reduce((n, r) => n + Number(r.cells[1] ?? 0) - Number(r.cells[2] ?? 0), 0) * 100,
      ) / 100,
  });
  const statement = (start: string, end: string) =>
    loadClientStatement(t.db, client.sourceId, "USD", { start, end });
  return {
    t,
    clientSourceId: String(client.sourceId),
    statement,
    invoiceSourceId,
    payment,
    refundInStripe,
    report,
    pl,
    sheet,
    credit,
    paidOn: payment().date!,
  };
}

describe("a refund on the client's statement", () => {
  const L = statementLabelsFor(documentTranslator("en"));
  const START = "2026-01-01";

  it("has its own line on its own day, and the payment stays at what was received", async () => {
    const s = await setup();
    const d0 = s.paidOn;
    const before = s.statement(START, d0);
    const d1 = await s.refundInStripe(3000, 40);
    const d2 = await s.refundInStripe(8000, 70);
    const st = s.statement(START, d2);
    expect(
      st.rows.map((r) => [
        r.date,
        statementRowLabel(r, L),
        statementRowDescription(r, L),
        r.chargeMinor,
        r.creditMinor,
        r.balanceMinor,
      ]),
    ).toEqual([
      [START, "Invoice #0000001", "Consulting", 10000, 0, 10000],
      [d0, "Payment (Credit Card)", expect.any(String), 0, 10000, 0],
      [d1, "Refund", "Invoice #0000001", 3000, 0, 3000],
      // The other $10.00 of this refund was the tip, which was never on the statement.
      [d2, "Refund", "Invoice #0000001", 7000, 0, 10000],
    ]);
    // A statement up to an earlier day is what it was before the refunds.
    expect(s.statement(START, d0)).toEqual(before);
    // One that starts after the payment brings the right balance forward.
    const later = s.statement(d1, d1);
    expect([later.openingMinor, later.rows.length, later.closingMinor]).toEqual([0, 1, 3000]);
    expect(s.statement(d2, d2).openingMinor).toBe(3000);
    // The balance is what the books say is owed on each day.
    for (const day of [d0, d1, d2])
      expect([day, s.statement(START, day).closingMinor / 100]).toEqual([day, s.sheet(day).ar]);
  });

  it("agrees with the books when the refunded payment had become the client's credit", async () => {
    const s = await setup();
    createTypedResource(s.t.db, "payments", {
      invoiceSourceId: s.invoiceSourceId,
      amount: "100.00",
      date: "2026-01-05",
      type: "Check",
    });
    const d0 = s.paidOn;
    const d1 = await s.refundInStripe(2000, 40);
    const d2 = await s.refundInStripe(8000, 70);
    const balances = [d0, d1, d2].map((day) => s.statement(START, day).closingMinor / 100);
    expect(balances).toEqual([-100, -80, 0]);
    expect(balances).toEqual([d0, d1, d2].map((day) => s.sheet(day).ar - s.credit(day).ledger));
  });

  it("totals payments received and refunds apart, on the page and in the PDF", async () => {
    const s = await setup();
    const d0 = s.paidOn;
    const d1 = await s.refundInStripe(3000, 40);
    const totals = (start: string, end: string) => {
      const st = s.statement(start, end);
      expect(st.closingMinor).toBe(
        st.openingMinor + st.invoicedMinor - st.paidMinor + st.refundedMinor - st.creditedMinor,
      );
      return [st.paidMinor, st.refundedMinor];
    };
    expect(totals(START, d0)).toEqual([10000, 0]);
    expect(totals(START, d1)).toEqual([10000, 3000]);
    expect(totals(d1, d1)).toEqual([0, 3000]);

    // "Refunds" stands at the top and at the bottom, only when the period has any.
    const page = (end: string) =>
      renderClientStatementHtml(s.t.db, s.clientSourceId, { start: START, end })!;
    expect(page(d1).match(/>Refunds<[^$]*\$30\.00</g)).toHaveLength(2);
    expect(page(d0)).not.toContain(">Refunds<");
    const pdf = (end: string) =>
      pdfTextBoxes(
        generateClientStatementPdfBuffer(s.t.db, s.clientSourceId, { start: START, end })!,
      );
    const texts = pdf(d1).map((b) => b.text);
    expect(texts.filter((x) => /^refunds$/i.test(x))).toEqual(["Refunds", "Refunds"]);
    expect(texts.filter((x) => x === "$30.00").length).toBeGreaterThanOrEqual(3);
    expect(pdf(d0).filter((b) => /^refunds$/i.test(b.text))).toEqual([]);
    for (const language of ["en", "de"]) {
      s.t.db.update(schema.clients).set({ language }).run();
      expect([language, overlappingTextBoxes(pdf(d1))]).toEqual([language, []]);
    }
  });
});

describe("a refund posts on its own date in the books (#712)", () => {
  it("cash P&L, Balance Sheet, aging and the General Ledger keep the payment's date as it was", async () => {
    const s = await setup();
    const d0 = s.paidOn;
    const plBefore = s.pl(d0, d0);
    expect(plBefore).toEqual({ sales: 100, other: 10 });
    const sheetBefore = s.sheet(d0);
    expect(sheetBefore).toEqual({ cash: 110, ar: 0, assets: 110, aging: 0 });

    const d1 = await s.refundInStripe(3000, 40);
    const d2 = await s.refundInStripe(8000, 70);
    expect(d0 < d1 && d1 < d2).toBe(true);
    expect(s.payment().amount).toBe("0.00");

    // The payment's own day is unchanged.
    expect(s.pl(d0, d0)).toEqual(plBefore);
    expect(s.sheet(d0)).toEqual(sheetBefore);
    // Each refund is income given back on its own day.
    expect(s.pl(d1, d1)).toEqual({ sales: -30, other: 0 });
    expect(s.pl(d2, d2)).toEqual({ sales: -70, other: -10 });
    expect(s.pl(d0, d2)).toEqual({ sales: 0, other: 0 });
    // Cash goes out and the invoice is owed again from the refund's date.
    expect(s.sheet(d1)).toEqual({ cash: 80, ar: 30, assets: 110, aging: 30 });
    expect(s.sheet(d2)).toEqual({ cash: 0, ar: 100, assets: 100, aging: 100 });

    // The General Ledger: the payment at 100.00 on d0, the refunds on their own days.
    const gl = JSON.stringify(s.report("general-ledger", d0, d2).rows);
    expect(gl).toContain("Refund of payment");
    const glDay0 = s.report("general-ledger", d0, d0).rows;
    expect(JSON.stringify(glDay0)).not.toContain("Refund of");
    const glDay1 = JSON.stringify(s.report("general-ledger", d1, d1).rows);
    expect(glDay1).toContain("Refund of payment");
    expect(glDay1).not.toContain("Refund of other income");
    expect(JSON.stringify(s.report("general-ledger", d2, d2).rows)).toContain(
      "Refund of other income",
    );
  });

  // The invoice was paid by check too, so the online $100.00 became the client's credit on d0.
  // $20.00 of it is refunded on d1 and the other $80.00 on d2.
  it("a refund of a double payment leaves the credit in the locked period as it was", async () => {
    const s = await setup();
    const d0 = s.paidOn;
    createTypedResource(s.t.db, "payments", {
      invoiceSourceId: s.invoiceSourceId,
      amount: "100.00",
      date: "2026-01-05",
      type: "Check",
    });
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: d0 });
    const credit = (amount: number) => ({
      ledger: amount,
      report: amount,
      statement: amount,
      difference: 0,
    });
    const closed = { cash: 210, ar: 0, assets: 210, aging: 0 };
    expect([s.sheet(d0), s.credit(d0)]).toEqual([closed, credit(100)]);

    const d1 = await s.refundInStripe(2000, 40);
    expect([s.sheet(d0), s.credit(d0)]).toEqual([closed, credit(100)]);
    expect([s.sheet(d1), s.credit(d1)]).toEqual([
      { cash: 190, ar: 0, assets: 190, aging: 0 },
      credit(80),
    ]);

    // Refunding the rest removes the credit.
    const d2 = await s.refundInStripe(8000, 70);
    expect([s.sheet(d0), s.credit(d0)]).toEqual([closed, credit(100)]);
    expect(s.credit(d1)).toEqual(credit(80));
    expect([s.sheet(d2), s.credit(d2)]).toEqual([
      { cash: 110, ar: 0, assets: 110, aging: 0 },
      credit(0),
    ]);
    expect(JSON.stringify(s.report("general-ledger", d2, d2).rows)).toContain(
      "Refund of Overpayment credit",
    );
  });
});
