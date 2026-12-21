// Refunds of one Stripe charge at the same time. Stripe stops a charge being refunded past its amount,
// but one charge that paid two invoices has room for the same payment twice, so Freshbos makes one
// refund at a time per charge, and none while it can't see what was refunded already. A fake Stripe
// that can hold a call open. Fictional data only.
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_refund_races";
const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps.splice(0)) a.close();
  vi.unstubAllGlobals();
});

type Refund = { id: string; amount: number; status: string; [key: string]: unknown };

/** One charge (`pi_1`) that Stripe refunds up to `charged`, once per idempotency key. */
function fakeStripe(charged: number) {
  const refunds: Refund[] = [];
  const byKey = new Map<string, Refund>();
  const state = {
    refunds,
    posts: 0,
    /** Set: a refund is made only once this settles. */
    hold: null as Promise<void> | null,
    /** The next refund is made, but its answer never arrives. */
    loseNextAnswer: false,
    listFails: false,
    sentBack: () => refunds.reduce((sum, r) => sum + r.amount, 0) / 100,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (new URL(String(url)).pathname !== "/v1/refunds")
        return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
      if (init?.method !== "POST") {
        if (state.listFails)
          return Response.json({ error: { message: "Stripe is unavailable" } }, { status: 503 });
        return Response.json({ object: "list", has_more: false, data: [...refunds].reverse() });
      }
      state.posts += 1;
      const hold = state.hold;
      state.hold = null;
      if (hold) await hold;
      const params = new URLSearchParams(String(init.body));
      const key = new Headers(init.headers).get("Idempotency-Key") ?? "";
      let refund = byKey.get(key);
      if (!refund) {
        const amount = Number(params.get("amount"));
        if (refunds.reduce((sum, r) => sum + r.amount, 0) + amount > charged)
          return Response.json(
            { error: { code: "charge_already_refunded", message: "More than is left" } },
            { status: 400 },
          );
        refund = {
          id: `re_${refunds.length + 1}`,
          object: "refund",
          amount,
          currency: "usd",
          payment_intent: "pi_1",
          status: "succeeded",
          reason: null,
          created: Math.floor(Date.now() / 1000) + refunds.length,
          metadata: {
            freshbos_payment_source_id: params.get("metadata[freshbos_payment_source_id]"),
            freshbos_request_id: params.get("metadata[freshbos_request_id]"),
          },
        };
        refunds.push(refund);
        byKey.set(key, refund);
      }
      if (state.loseNextAnswer) {
        state.loseNextAnswer = false;
        throw new TypeError("fetch failed");
      }
      return Response.json(refund);
    }),
  );
  return state;
}

/** Two invoices of 100.00, paid together by one Stripe charge (`pi_1`) in the client portal. */
async function paidTogether() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const id = (row: unknown) => String((row as Record<string, unknown>).sourceId);
  const client = id(
    createTypedResource(t.db, "clients", { organization: "Globex Ltd.", currencyCode: "USD" }),
  );
  const invoices = [1, 2].map(() =>
    id(
      createTypedResource(t.db, "invoices", {
        clientSourceId: client,
        currencyCode: "USD",
        status: "sent",
        createDate: "2026-12-01",
        dueDate: "2099-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: "100.00" }],
      }),
    ),
  );
  const event = {
    id: "evt_paid",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_1",
        payment_status: "paid",
        amount_total: 20000,
        currency: "usd",
        payment_intent: "pi_1",
        metadata: {
          freshbos_kind: "portal_invoices",
          client_source_id: client,
          invoice_count: "2",
          inv_0: `100.00:${invoices[0]}`,
          inv_1: `100.00:${invoices[1]}`,
        },
      },
    },
  };
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${ts}.${JSON.stringify(event)}`)
    .digest("hex");
  const paid = await t.request("POST", "/api/webhooks/stripe", event, {
    "Stripe-Signature": `t=${ts},v1=${sig}`,
  });
  expect(paid.status, JSON.stringify(paid.json)).toBe(200);
  const paymentOf = (invoice: string) =>
    t.db.select().from(schema.payments).where(eq(schema.payments.invoiceSourceId, invoice)).get()!;
  const outstanding = (invoice: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, invoice)).get()!
      .outstanding;
  expect(invoices.map(outstanding)).toEqual(["0.00", "0.00"]);
  const refundPath = (invoice: string) => `/api/payments/${paymentOf(invoice).sourceId}/refund`;
  /** A full refund of the invoice's payment. */
  const refund = (invoice: string, requestId?: string) =>
    t.request("POST", refundPath(invoice), requestId ? { requestId } : {});
  return { t, invoices, paymentOf, outstanding, refund, refundPath };
}

type Answer = ReturnType<Awaited<ReturnType<typeof paidTogether>>["refund"]>;

/** The first refund waits at Stripe while the second one is sent; then the first goes on. */
async function twoAtOnce(
  stripe: ReturnType<typeof fakeStripe>,
  first: () => Answer,
  second: () => Answer,
) {
  let release = () => {};
  stripe.hold = new Promise<void>((resolve) => (release = resolve));
  const one = first();
  await vi.waitFor(() => expect(stripe.posts).toBe(1));
  const two = second();
  // Long enough for the second to reach Stripe if nothing holds it back.
  await new Promise((resolve) => setTimeout(resolve, 100));
  release();
  return Promise.all([one, two]);
}

const IN_PROGRESS = {
  error: "A refund of this payment is already in progress. Refresh to see it.",
  code: "refund_in_progress",
  uncertain: true,
};

describe("two refunds of one charge at the same time", () => {
  it.each([
    { ids: "two request ids", firstId: "request-one-0001", secondId: "request-two-0002" },
    { ids: "no request ids", firstId: undefined, secondId: undefined },
    { ids: "a request id on the first", firstId: "request-one-0001", secondId: undefined },
  ])("sends the payment back once and refuses the second: $ids", async ({ firstId, secondId }) => {
    const stripe = fakeStripe(20000);
    const s = await paidTogether();
    const [one, two] = await twoAtOnce(
      stripe,
      () => s.refund(s.invoices[0], firstId),
      () => s.refund(s.invoices[0], secondId),
    );
    expect({
      sentBack: stripe.sentBack(),
      refundedInvoiceOwes: s.outstanding(s.invoices[0]),
      otherInvoiceOwes: s.outstanding(s.invoices[1]),
      otherPayment: s.paymentOf(s.invoices[1]).amount,
    }).toEqual({
      sentBack: 100,
      refundedInvoiceOwes: "100.00",
      otherInvoiceOwes: "0.00",
      otherPayment: "100.00",
    });
    expect(one.status, JSON.stringify(one.json)).toBe(200);
    expect(two.status).toBe(409);
    expect(two.json).toMatchObject(IN_PROGRESS);
    // Refused before anything was sent to Stripe.
    expect(stripe.posts).toBe(1);
  });

  it("answers the same request sent twice with the first refund", async () => {
    const stripe = fakeStripe(20000);
    const s = await paidTogether();
    const send = () => s.refund(s.invoices[0], "request-one-0001");
    const [one, two] = await twoAtOnce(stripe, send, send);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(two.json).toMatchObject({ replayed: true, refund: { id: one.json.refund.id } });
    expect(stripe.sentBack()).toBe(100);
  });

  it("refuses the charge's other invoice too, until the first refund is done", async () => {
    const stripe = fakeStripe(20000);
    const s = await paidTogether();
    const other = () => s.refund(s.invoices[1], "request-two-0002");
    const [, two] = await twoAtOnce(
      stripe,
      () => s.refund(s.invoices[0], "request-one-0001"),
      other,
    );
    expect(two.status).toBe(409);
    expect(two.json).toMatchObject(IN_PROGRESS);
    expect(stripe.sentBack()).toBe(100);

    expect((await other()).status).toBe(200);
    expect(stripe.sentBack()).toBe(200);
    expect(s.invoices.map(s.outstanding)).toEqual(["100.00", "100.00"]);
  });

  it("refuses a second full refund once the first is done", async () => {
    const stripe = fakeStripe(20000);
    const s = await paidTogether();
    expect((await s.refund(s.invoices[0], "request-one-0001")).status).toBe(200);
    const again = await s.refund(s.invoices[0], "request-two-0002");
    expect(again.status).toBe(409);
    expect(again.json.error).toMatch(/already been refunded in full/);
    expect(stripe.sentBack()).toBe(100);
  });
});

describe("a refund while Freshbos can't tell what Stripe refunded already", () => {
  it("isn't made on top of one it never heard back about", async () => {
    const stripe = fakeStripe(20000);
    const s = await paidTogether();
    // Stripe makes the first refund, but its answer is lost: Freshbos records nothing.
    stripe.loseNextAnswer = true;
    expect((await s.refund(s.invoices[0], "request-one-0001")).status).toBe(502);
    expect(stripe.sentBack()).toBe(100);

    // Another browser (a new request id) tries again while Stripe's list is unavailable.
    stripe.listFails = true;
    const again = await s.refund(s.invoices[0], "request-two-0002");
    expect({ status: again.status, sentBack: stripe.sentBack() }).toEqual({
      status: 502,
      sentBack: 100,
    });
    // It says why, and the form keeps its request id.
    expect(again.json).toMatchObject({ code: "refunds_unchecked", uncertain: true });
    expect(again.json.error).toMatch(/^Nothing was refunded: .*Stripe is unavailable/);
    // Reading the payment's refunds carries the reason too, for the form to show.
    const info = await s.t.request("GET", s.refundPath(s.invoices[0]));
    expect(info.json.warning).toMatch(/Stripe is unavailable/);

    // Stripe answers again: the first refund is found, so nothing is left to refund.
    stripe.listFails = false;
    const later = await s.refund(s.invoices[0], "request-two-0002");
    expect(later.status).toBe(409);
    expect(later.json.error).toMatch(/already been refunded in full/);
    expect(stripe.sentBack()).toBe(100);
  });

  it("isn't made while a refund from Stripe's dashboard can't be recorded", async () => {
    const stripe = fakeStripe(20000);
    const s = await paidTogether();
    // Dated in locked books, so Freshbos refuses to record it.
    stripe.refunds.push({
      id: "re_dashboard",
      object: "refund",
      amount: 10000,
      currency: "usd",
      payment_intent: "pi_1",
      status: "succeeded",
      created: Date.parse("2026-11-15T12:00:00Z") / 1000,
      metadata: {},
    });
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: "2026-11-30" });
    const res = await s.refund(s.invoices[0], "request-one-0001");
    expect({ status: res.status, sentBack: stripe.sentBack() }).toEqual({
      status: 502,
      sentBack: 100,
    });
    expect(res.json.error).toMatch(/^Nothing was refunded: .*books are locked/);
  });
});
