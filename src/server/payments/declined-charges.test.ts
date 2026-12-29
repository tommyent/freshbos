/**
 * #1545: a declined online charge (AutoPay, Charge Card, Pay now, a saved card in the client portal,
 * PayPal) is listed under Payments → Online Payments → Declined with its client, invoice, amount,
 * date and reason. A declined attempt is never money received: it changes no invoice balance, no
 * report total, doesn't stop the invoice moving to another client, and can't be refunded or
 * disputed. Fictional data only.
 */
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { clearPayPalTokens } from "../paypal";
import { createTypedResource } from "../repositories/resources";
import { runReport } from "../repositories/reports";
import { getOrCreatePublicToken } from "../services/auth-store";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { parseStripeDispute } from "../stripe";
import { recordDispute } from "./disputes";
import { autoBillInvoice } from "./saved-cards";
import { sharedChargeOrders, stripeOrderForPaymentIntent } from "./refunds";
import { stripeDeclineReason } from "./declined-charges";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
  clearPayPalTokens();
});

/** Stripe: each charge of a saved card answers with the next outcome in `outcomes`. */
function fakeStripe(outcomes: Array<"decline" | "succeed">) {
  let charges = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      if (method === "POST" && u.pathname === "/v1/payment_intents") {
        charges += 1;
        const outcome = outcomes[Math.min(charges, outcomes.length) - 1];
        if (outcome === "decline")
          return Response.json(
            {
              error: {
                type: "card_error",
                code: "card_declined",
                decline_code: "insufficient_funds",
                message: "Your card has insufficient funds.",
                payment_intent: { id: `pi_try${charges}`, status: "requires_payment_method" },
              },
            },
            { status: 402 },
          );
        return Response.json({ id: `pi_try${charges}`, status: "succeeded" });
      }
      if (method === "GET" && u.pathname.startsWith("/v1/payment_intents/")) {
        const id = u.pathname.split("/").pop();
        return Response.json({
          id,
          status: "succeeded",
          amount: 25000,
          amount_received: 25000,
          currency: "usd",
          customer: "cus_1",
          payment_method: { id: "pm_1", type: "card", card: { brand: "visa", last4: "0341" } },
          metadata: {},
        });
      }
      if (method === "GET" && u.pathname === "/v1/checkout/sessions")
        return Response.json({ data: [], has_more: false });
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
}

async function setup(opts: { paypal?: boolean } = {}) {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  if (opts.paypal) {
    const saved = await t.request("PUT", "/api/settings/payments", {
      password: TEST_OWNER.password,
      stripe: true,
      paypal: true,
      paypalClientId: "client-id",
      paypalClientSecret: "client-secret",
      paypalWebhookId: "WH-1",
      paypalSandbox: true,
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  }
  const newClient = async (organization: string, email: string) =>
    (await t.request("POST", "/api/resources/clients", { organization, email })).json.data as {
      sourceId: string;
    };
  const acme = await newClient("Acme Inc.", "jane@example.com");
  const other = await newClient("Example Co.", "ap@example.com");
  const sentInvoice = (amount = 250) =>
    String(
      (
        createTypedResource(t.db, "invoices", {
          clientSourceId: acme.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2027-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
        }) as Record<string, unknown>
      ).sourceId,
    );
  const invoice = (id: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, id)).get()!;
  const payments = () =>
    t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.visibilityState !== 1);
  const orders = () => t.db.select().from(schema.onlinePaymentOrders).all();
  const saveCard = () =>
    t.db
      .insert(schema.clientPaymentMethods)
      .values({
        clientSourceId: acme.sourceId,
        provider: "stripe",
        customerId: "cus_1",
        paymentMethodId: "pm_1",
        brand: "visa",
        last4: "0341",
        expMonth: 4,
        expYear: 2030,
        createdAt: "2027-01-01T00:00:00.000Z",
        updatedAt: "2027-01-01T00:00:00.000Z",
      })
      .run();
  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const list = async (status?: string) =>
    (
      await t.request(
        "GET",
        `/api/online-payments/list${status ? `?status=${encodeURIComponent(status)}` : ""}`,
      )
    ).json.data as {
      rows: Array<Record<string, any>>;
      total: number;
      summary: {
        statusCounts: Record<string, number>;
        totals: Array<{ currency: string; gross: number }>;
      };
    };
  const deps = { recordEvent: t.services.recordEvent };
  const stripe = { secretKey: "sk_test_x", webhookSecret: WEBHOOK_SECRET };
  return {
    t,
    acme,
    other,
    sentInvoice,
    invoice,
    payments,
    orders,
    saveCard,
    webhook,
    list,
    deps,
    stripe,
  };
}

describe("declined online charges (#1545)", () => {
  it("lists a declined AutoPay charge under Declined once, and a retry that succeeds adds a paid row", async () => {
    const s = await setup();
    s.saveCard();
    const inv = s.sentInvoice(250);
    fakeStripe(["decline", "succeed"]);

    const first = await autoBillInvoice(s.t.db, s.stripe, inv, { recordEvent: s.deps.recordEvent });
    expect(first.status).toBe("failed");

    let declined = s.orders();
    expect(declined).toHaveLength(1);
    expect(declined[0]).toMatchObject({
      status: "declined",
      gateway: "Stripe",
      chargeId: "pi_try1",
      invoiceSourceId: inv,
      clientSourceId: s.acme.sourceId,
      amount: "250.00",
      currencyCode: "USD",
      paymentSourceId: null,
      feeAmount: null,
      netAmount: null,
    });
    expect((declined[0].rawJson as Record<string, unknown>).decline_reason).toBe(
      "Insufficient funds",
    );

    // Stripe's webhook for the same decline doesn't list it twice.
    const failed = await s.webhook({
      id: "evt_failed_1",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: "pi_try1",
          amount: 25000,
          currency: "usd",
          latest_charge: "ch_declined_1",
          last_payment_error: {
            code: "card_declined",
            decline_code: "insufficient_funds",
            message: "Your card has insufficient funds.",
          },
          metadata: {
            bosbooks_kind: "autobill",
            invoice_source_id: inv,
            autobill_attempt: "1",
            client_source_id: s.acme.sourceId,
          },
        },
      },
    });
    expect(failed.status, JSON.stringify(failed.json)).toBe(200);
    expect(s.orders()).toHaveLength(1);

    // Nothing was received: the invoice still owes it all, and there's no payment.
    expect(s.invoice(inv).outstanding).toBe("250.00");
    expect(s.payments()).toHaveLength(0);

    // Listed under Declined, with the client, invoice, amount and reason; nothing collected.
    let page = await s.list("Declined");
    expect(page.total).toBe(1);
    expect(page.rows[0]).toMatchObject({
      normalizedStatus: "Declined",
      clientName: "Acme Inc.",
      invoiceSourceId: inv,
      amount: "250.00",
      declineReason: "Insufficient funds",
    });
    expect(page.summary.statusCounts.Declined).toBe(1);
    expect(page.summary.totals).toEqual([]);

    // The retry succeeds: a paid row is added, and the declined attempt stays declined.
    const retry = await autoBillInvoice(s.t.db, s.stripe, inv, {
      recordEvent: s.deps.recordEvent,
      attempt: 2,
    });
    expect(retry.status).toBe("charging");
    const paid = await s.webhook({
      id: "evt_paid_2",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_try2",
          amount: 25000,
          amount_received: 25000,
          currency: "usd",
          metadata: { bosbooks_kind: "autobill", invoice_source_id: inv, autobill_attempt: "2" },
        },
      },
    });
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    expect(s.payments()).toHaveLength(1);
    expect(s.invoice(inv).outstanding).toBe("0.00");
    declined = s.orders().filter((o) => o.status === "declined");
    expect(declined).toHaveLength(1);
    expect(s.orders()).toHaveLength(2);
    page = await s.list();
    expect(page.summary.statusCounts).toMatchObject({ All: 2, Declined: 1, Succeeded: 1 });
    // Collected once: only the paid charge.
    expect(page.summary.totals).toEqual([expect.objectContaining({ currency: "USD", gross: 250 })]);
  });

  it("keeps declined rows out of Reports → Online Payments and lets the invoice move to another client", async () => {
    const s = await setup();
    s.saveCard();
    const inv = s.sentInvoice(250);
    fakeStripe(["decline"]);
    await autoBillInvoice(s.t.db, s.stripe, inv, { recordEvent: s.deps.recordEvent });
    expect(s.orders().map((o) => o.status)).toEqual(["declined"]);
    const date = s.orders()[0].transactionDate!;

    const report = runReport(s.t.db, "online-payments", {
      start: date,
      end: date,
      currency: "USD",
    });
    // No entry for it, and Gross, Refunded, Fees and Net stay 0.
    expect(report.rows.filter((r) => r.kind !== "total").map((r) => r.label)).toEqual([
      "No online payments in this period",
    ]);
    const total = report.rows.find((r) => r.kind === "total");
    for (const cell of total?.cells.slice(5) ?? []) expect(Number(cell)).toBe(0);
    for (const card of report.summaryCards ?? [])
      if (card.isMoney) expect(Number(card.value)).toBe(0);

    // A declined attempt took no money from Acme: the invoice can still move.
    const moved = await s.t.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: s.other.sourceId,
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(s.invoice(inv).clientSourceId).toBe(s.other.sourceId);
  });

  it("lists each card a client tried at Pay now, once per Stripe event, and never as the paid order of the charge", async () => {
    const s = await setup();
    const inv = s.sentInvoice(80);
    const failedCheckout = (eventId: string, chargeId: string) =>
      s.webhook({
        id: eventId,
        type: "payment_intent.payment_failed",
        data: {
          object: {
            id: "pi_checkout_1",
            amount: 8000,
            currency: "usd",
            payment_method_types: ["card"],
            latest_charge: chargeId,
            last_payment_error: {
              code: "card_declined",
              decline_code: "expired_card",
              message: "Your card has expired.",
              payment_method: { type: "card" },
            },
            metadata: { bosbooks_kind: "invoice", invoice_source_id: inv },
          },
        },
      });
    expect((await failedCheckout("evt_c1", "ch_1")).status).toBe(200);
    expect((await failedCheckout("evt_c1", "ch_1")).status).toBe(200);
    expect((await failedCheckout("evt_c2", "ch_2")).status).toBe(200);
    const declined = s.orders();
    expect(declined).toHaveLength(2);
    expect(declined.every((o) => o.status === "declined" && o.amount === "80.00")).toBe(true);
    expect((declined[0].rawJson as Record<string, unknown>).decline_reason).toBe(
      "The card has expired",
    );
    expect(s.invoice(inv).outstanding).toBe("80.00");

    // The client then paid on the same PaymentIntent: refunds and disputes find the paid order only.
    s.t.db
      .insert(schema.onlinePaymentOrders)
      .values({
        sourceId: "stripe-pi_checkout_1",
        paymentSourceId: "pay-1",
        invoiceSourceId: inv,
        clientSourceId: s.acme.sourceId,
        gateway: "Stripe",
        chargeId: "pi_checkout_1",
        transactionDate: "2027-01-02",
        status: "paid",
        amount: "80.00",
        currencyCode: "USD",
        rawJson: { shared_charge: true },
      })
      .run();
    expect(stripeOrderForPaymentIntent(s.t.db, "pi_checkout_1")?.sourceId).toBe(
      "stripe-pi_checkout_1",
    );
    expect(sharedChargeOrders(s.t.db, "pi_checkout_1").map((o) => o.sourceId)).toEqual([
      "stripe-pi_checkout_1",
    ]);
    // With only the declined attempts, there's nothing to refund or dispute.
    s.t.db
      .delete(schema.onlinePaymentOrders)
      .where(eq(schema.onlinePaymentOrders.sourceId, "stripe-pi_checkout_1"))
      .run();
    expect(stripeOrderForPaymentIntent(s.t.db, "pi_checkout_1")).toBeNull();
    const dispute = parseStripeDispute({
      object: "dispute",
      id: "dp_1",
      amount: 8000,
      currency: "usd",
      payment_intent: "pi_checkout_1",
      reason: "fraudulent",
      balance_transactions: [{ amount: -8000, currency: "usd", fee: 1500 }],
    });
    expect(dispute).not.toBeNull();
    expect(recordDispute(s.t.db, s.t.sqlite, s.deps.recordEvent, dispute!)).toBe(false);
    for (const o of s.orders())
      expect((o.rawJson as Record<string, unknown>).disputed).toBeUndefined();
  });

  it("lists a saved card Charge Card declined", async () => {
    const s = await setup();
    s.saveCard();
    const inv = s.sentInvoice(250);
    fakeStripe(["decline"]);
    const res = await s.t.request("POST", `/api/invoices/${inv}/charge`, {
      useSavedMethod: true,
      requestId: "req_declined_1",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.status).toBe("declined");
    const rows = s.orders();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "declined", amount: "250.00", invoiceSourceId: inv });
    expect((rows[0].rawJson as Record<string, unknown>).kind).toBe("charge_card");
    expect(s.invoice(inv).outstanding).toBe("250.00");
    expect(s.payments()).toHaveLength(0);
  });

  it("lists a PayPal payment PayPal declined", async () => {
    const s = await setup({ paypal: true });
    const inv = s.sentInvoice(100);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = new URL(String(url));
        const method = init?.method ?? "GET";
        if (u.pathname === "/v1/oauth2/token")
          return Response.json({ access_token: "A21_test", expires_in: 32400 });
        if (method === "POST" && u.pathname === "/v2/checkout/orders")
          return Response.json(
            {
              id: "ORDER1",
              status: "PAYER_ACTION_REQUIRED",
              links: [{ rel: "payer-action", href: "https://www.sandbox.paypal.com/x" }],
            },
            { status: 201 },
          );
        if (method === "POST" && u.pathname === "/v2/checkout/orders/ORDER1/capture")
          return Response.json(
            {
              name: "UNPROCESSABLE_ENTITY",
              details: [
                {
                  issue: "INSTRUMENT_DECLINED",
                  description: "The instrument presented was either declined by the processor.",
                },
              ],
            },
            { status: 422 },
          );
        if (method === "GET" && u.pathname === "/v1/checkout/sessions")
          return Response.json({ data: [], has_more: false });
        return Response.json({ message: "Unexpected request" }, { status: 400 });
      }),
    );
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", inv);
    const opened = await s.t.request("POST", `/api/public/invoices/${token}/paypal`, {});
    expect(opened.status, JSON.stringify(opened.json)).toBe(200);
    const captured = await s.t.request("POST", `/api/public/invoices/${token}/paypal-capture`, {
      orderId: "ORDER1",
    });
    expect(captured.status).toBe(502);
    // Asking again (the webhook, a refresh) doesn't list it twice.
    await s.t.request("POST", `/api/public/invoices/${token}/paypal-capture`, {
      orderId: "ORDER1",
    });
    const rows = s.orders();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "declined",
      gateway: "PayPal",
      chargeId: "ORDER1",
      amount: "100.00",
      invoiceSourceId: inv,
      clientSourceId: s.acme.sourceId,
    });
    expect((rows[0].rawJson as Record<string, unknown>).decline_reason).toBe(
      "PayPal declined the client's payment method",
    );
    expect(s.invoice(inv).outstanding).toBe("100.00");
    expect(s.payments()).toHaveLength(0);
  });

  it("words Stripe's reasons for the owner", () => {
    expect(stripeDeclineReason("insufficient_funds", "Your card has insufficient funds.")).toBe(
      "Insufficient funds",
    );
    expect(stripeDeclineReason("something_new", "Your card was declined.")).toBe(
      "The card was declined.",
    );
    expect(stripeDeclineReason(null, "")).toBe("The payment was declined");
  });
});
