import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { runReport } from "../repositories/reports";
import {
  completeReconciliation,
  findMatchCandidates,
  matchBankTransaction,
  matchBankTransactionToSeveral,
  setCleared,
  startReconciliation,
  undoReconciliation,
} from "../services/reconciliation-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type StripeRefundObj = {
  id: string;
  object: "refund";
  amount: number;
  currency: string;
  payment_intent: string;
  status: string;
  reason: string | null;
  created: number;
  metadata: Record<string, string>;
};

/** A stand-in for Stripe's Refunds API, with idempotency keys. */
function fakeStripe(
  opts: {
    refundStatus?: string;
    loseFirstResponse?: boolean;
    keepMetadata?: boolean;
    /** Answer refunds after a pause; a request whose key is still being answered gets a 409, as at Stripe. */
    slow?: boolean;
    /** Refund ids' prefix: `re_` for cards, `pyr_` for bank debits such as Canadian PADs (#363). */
    idPrefix?: string;
  } = {},
) {
  const refunds: StripeRefundObj[] = [];
  const byKey = new Map<string, StripeRefundObj>();
  const keysInProgress = new Set<string>();
  const posts: Array<{ params: URLSearchParams; idempotencyKey: string | null }> = [];
  let lost = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      if (method === "POST" && u.pathname === "/v1/refunds") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const key = headers.get("Idempotency-Key");
        posts.push({ params, idempotencyKey: key });
        if (opts.slow && key) {
          if (keysInProgress.has(key))
            return Response.json(
              { error: { type: "idempotency_error", message: "Key in use" } },
              { status: 409 },
            );
          keysInProgress.add(key);
          await new Promise((r) => setTimeout(r, 30));
          keysInProgress.delete(key);
        }
        let refund = key ? byKey.get(key) : undefined;
        if (!refund) {
          refund = {
            id: `${opts.idPrefix ?? "re_"}${refunds.length + 1}`,
            object: "refund",
            amount: Number(params.get("amount")),
            currency: "usd",
            payment_intent: String(params.get("payment_intent")),
            status: opts.refundStatus ?? "succeeded",
            reason: params.get("reason"),
            created: 1_800_000_000,
            metadata:
              opts.keepMetadata === false
                ? {}
                : Object.fromEntries(
                    [...params]
                      .filter(([k]) => k.startsWith("metadata["))
                      .map(([k, v]) => [k.slice(9, -1), v]),
                  ),
          };
          refunds.push(refund);
          if (key) byKey.set(key, refund);
        }
        if (opts.loseFirstResponse && !lost) {
          lost = true;
          throw new TypeError("fetch failed");
        }
        return Response.json(refund);
      }
      if (method === "GET" && u.pathname === "/v1/refunds") {
        const pi = u.searchParams.get("payment_intent");
        return Response.json({
          object: "list",
          has_more: false,
          data: refunds.filter((r) => r.payment_intent === pi).reverse(),
        });
      }
      if (u.pathname.startsWith("/v1/payment_intents/"))
        return Response.json({ error: { message: "No such payment_intent" } }, { status: 404 });
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return {
    refunds,
    posts,
    /** A refund made in the Stripe dashboard. */
    dashboardRefund(amount: number, status = "succeeded", created = 1_800_000_000) {
      const refund: StripeRefundObj = {
        id: `${opts.idPrefix ?? "re_"}dash_${refunds.length + 1}`,
        object: "refund",
        amount,
        currency: "usd",
        payment_intent: "pi_1",
        status,
        reason: null,
        created,
        metadata: {},
      };
      refunds.push(refund);
      return refund;
    },
  };
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data;
  const inv = createTypedResource(t.db, "invoices", {
    clientSourceId: client.sourceId,
    status: "sent",
    createDate: "2027-01-01",
    dueDate: "2099-01-31",
    lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
  }) as Record<string, unknown>;
  const invoiceSourceId = String(inv.sourceId);

  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  // The client pays the invoice through Stripe Checkout.
  const paid = await webhook({
    id: "evt_paid",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_1",
        payment_status: "paid",
        amount_total: 10000,
        currency: "usd",
        payment_intent: "pi_1",
        metadata: {
          bosbooks_kind: "invoice",
          bosbooks_business: "primary",
          invoice_source_id: invoiceSourceId,
        },
      },
    },
  });
  expect(paid.status, JSON.stringify(paid.json)).toBe(200);
  const payment = () =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .get()!;
  const invoice = () =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, invoiceSourceId)).get()!;
  const order = () =>
    t.db
      .select()
      .from(schema.onlinePaymentOrders)
      .where(eq(schema.onlinePaymentOrders.chargeId, "pi_1"))
      .get()!;
  const refundPath = `/api/payments/${payment().sourceId}/refund`;
  const refund = (body: Record<string, unknown>) => t.request("POST", refundPath, body);
  const chargeRefunded = (id: string) =>
    webhook({
      id,
      type: "charge.refunded",
      data: { object: { id: "ch_1", object: "charge", payment_intent: "pi_1" } },
    });
  return {
    t,
    client,
    invoiceSourceId,
    webhook,
    payment,
    invoice,
    order,
    refund,
    refundPath,
    chargeRefunded,
  };
}

describe("refunding a Stripe payment", () => {
  it("won't lower a payment in a finished bank reconciliation, from the app or a webhook", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const pay = s.payment();
    // The deposit is matched to the payment and its statement period is reconciled.
    s.t.db
      .insert(schema.bankConnections)
      .values({
        sourceId: "acct-1",
        institutionName: "Example Bank",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    s.t.db
      .insert(schema.bankTransactions)
      .values({
        sourceId: "tx-1",
        bankConnectionSourceId: "acct-1",
        date: pay.date,
        amount: "-100.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    matchBankTransaction(s.t.db, "tx-1", { type: "payment", sourceId: pay.sourceId });
    const rec = startReconciliation(
      s.t.db,
      {
        bankConnectionSourceId: "acct-1",
        statementEndDate: pay.date!,
        openingBalance: "0",
        endingBalance: "100.00",
      },
      null,
    );
    const recId = rec.reconciliation.sourceId;
    setCleared(s.t.db, recId, ["tx-1"], true);
    completeReconciliation(s.t.db, recId, null);

    // From the app: refused before any money moves.
    const res = await s.refund({ amount: "30.00" });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe(
      "This payment is in a finished reconciliation. Undo the reconciliation first.",
    );
    expect(stripe.posts).toHaveLength(0);
    expect(s.payment().amount).toBe("100.00");

    // From the Stripe dashboard: acknowledged, the payment is unchanged, the owner is told.
    stripe.dashboardRefund(2500);
    const hook = await s.chargeRefunded("evt_refund_locked");
    expect(hook.status).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    const notice = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .find((e) => e.type === "payments.refund_not_applied");
    expect((notice?.payloadJson as Record<string, unknown> | undefined)?.message).toBe(
      "This payment is in a finished reconciliation. Undo the reconciliation first.",
    );

    // After undoing the reconciliation, the next sync records the dashboard refund.
    undoReconciliation(s.t.db, recId);
    const synced = await s.t.request("GET", s.refundPath);
    expect(synced.status).toBe(200);
    expect(s.payment().amount).toBe("75.00");
  });

  it("refunds a payment dated in locked books on an open date, leaving the locked period as it was (#712)", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // Paid in January; the books are locked through June.
    s.t.db
      .update(schema.payments)
      .set({ date: "2026-01-15" })
      .where(eq(schema.payments.sourceId, s.payment().sourceId))
      .run();
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: "2026-06-30" });
    const januarySales = () =>
      Number(
        runReport(s.t.db, "profit-loss", {
          currency: "USD",
          start: "2026-01-01",
          end: "2026-01-31",
          method: "cash",
        })
          .rows.find((r) => r.label === "Sales")
          ?.cells.at(-1) ?? 0,
      );
    expect(januarySales()).toBe(100);

    // Refunded today, an open date: allowed, from the app and from Stripe.
    const res = await s.refund({ amount: "30.00" });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stripe.posts).toHaveLength(1);
    expect(s.payment().amount).toBe("70.00");
    stripe.dashboardRefund(2500);
    expect((await s.chargeRefunded("evt_refund_open")).status).toBe(200);
    expect(s.payment().amount).toBe("45.00");
    // The locked month is unchanged.
    expect(januarySales()).toBe(100);
  });

  it("names the earlier Stripe refund in locked books that stops a new one", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const daysAgo = (n: number) => Date.now() - n * 86_400_000;
    // Made in the Stripe dashboard, and its webhook never arrived; the books were locked since.
    stripe.dashboardRefund(1000, "succeeded", Math.floor(daysAgo(10) / 1000));
    writeSettingsSection(s.t.db, "accounting", {
      financialLockDate: new Date(daysAgo(5)).toISOString().slice(0, 10),
    });
    const res = await s.refund({ amount: "20.00" });
    expect(res.json.error).toMatch(/so this refund of 10\.00 USD made on \S+ can't be added/);
    expect(stripe.posts).toHaveLength(0);
  });

  it("refuses a refund dated in locked books, from the app or a webhook", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const pay = s.payment();
    // Locked through today: a refund made today would land in locked books.
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: pay.date });

    const res = await s.refund({ amount: "30.00" });
    expect(res.status).toBe(409);
    expect(res.json.error).toContain("Your books are locked through");
    expect(stripe.posts).toHaveLength(0);
    expect(s.payment().amount).toBe("100.00");

    // Made in the Stripe dashboard today: acknowledged, not recorded, the owner is told.
    stripe.dashboardRefund(2500, "succeeded", Math.floor(Date.now() / 1000));
    const hook = await s.chargeRefunded("evt_refund_books_locked");
    expect(hook.status).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    expect(
      s.t.db
        .select()
        .from(schema.appEvents)
        .all()
        .some((e) => e.type === "payments.refund_not_applied"),
    ).toBe(true);

    // Moving the lock date back lets the next sync record the dashboard refund.
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: "" });
    expect((await s.t.request("GET", s.refundPath)).status).toBe(200);
    expect(s.payment().amount).toBe("75.00");
  });

  it("refunds part of a payment through Stripe and updates the payment and invoice", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    expect(s.invoice().v3Status).toBe("paid");

    const res = await s.refund({
      amount: "30.00",
      reason: "requested_by_customer",
      requestId: "req-partial-1",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stripe.posts).toHaveLength(1);
    const { params, idempotencyKey } = stripe.posts[0];
    expect(params.get("payment_intent")).toBe("pi_1");
    expect(params.get("amount")).toBe("3000");
    expect(params.get("reason")).toBe("requested_by_customer");
    expect(idempotencyKey).toMatch(/^freshbos-refund-/);
    expect(res.json.data).toMatchObject({
      refunded: "30.00",
      refundable: "70.00",
      charged: "100.00",
    });

    expect(s.payment().amount).toBe("70.00");
    expect(s.invoice()).toMatchObject({ outstanding: "30.00", paymentStatus: "partial" });
    expect(s.order().status).toBe("partially_refunded");

    // Stripe's webhooks for the same refund change nothing, however often they arrive.
    for (const id of ["evt_r1", "evt_r1", "evt_r2"]) {
      expect((await s.chargeRefunded(id)).status).toBe(200);
    }
    expect(
      (
        await s.webhook({
          id: "evt_r3",
          type: "refund.updated",
          data: { object: stripe.refunds[0] },
        })
      ).status,
    ).toBe(200);
    expect(s.payment().amount).toBe("70.00");
    expect(s.invoice().outstanding).toBe("30.00");

    // A second partial refund, then the rest.
    expect((await s.refund({ amount: "20", requestId: "req-partial-2" })).status).toBe(200);
    expect(s.payment().amount).toBe("50.00");
    const rest = await s.refund({ requestId: "req-rest-0001" });
    expect(rest.status).toBe(200);
    expect(stripe.posts.at(-1)!.params.get("amount")).toBe("5000");
    expect(s.payment().amount).toBe("0.00");
    expect(s.invoice()).toMatchObject({
      outstanding: "100.00",
      paymentStatus: "unpaid",
      v3Status: "sent",
    });
    expect(s.order().status).toBe("refunded");

    // Nothing left to refund.
    expect((await s.refund({ requestId: "req-again-01" })).status).toBe(409);
    expect(stripe.posts).toHaveLength(3);
  });

  it("refunds in full by default", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.refund({});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stripe.posts[0].params.get("amount")).toBe("10000");
    expect(stripe.posts[0].params.get("metadata[bosbooks_kind]")).toBe("refund");
    expect(stripe.posts[0].params.get("metadata[freshbos_kind]")).toBeNull();
    expect(s.payment().amount).toBe("0.00");
    expect((s.payment().rawJson as Record<string, any>).stripe_refunds).toEqual([
      expect.objectContaining({ source: "bosbooks" }),
    ]);
    expect(s.invoice().paymentStatus).toBe("unpaid");
    const reports = await s.t.request(
      "GET",
      "/api/reports/online-payments?start=2000-01-01&end=2100-01-01",
    );
    expect(reports.status, JSON.stringify(reports.json)).toBe(200);
    const report = reports.json.data ?? reports.json;
    const lines = report.rows.filter((r: { kind: string }) => r.kind === "line");
    const total = report.rows.find((r: { kind: string }) => r.kind === "total");
    // Payment on its own day, refund on its own day, and totals match.
    expect(lines.map((l: { cells: unknown[] }) => l.cells.slice(4))).toEqual([
      ["REFUND", 0, 100, 0, -100],
      ["PAID", 100, 0, 0, 100],
    ]);
    expect(total.cells.slice(5)).toEqual([100, 100, 0, 0]);
  });

  it("keeps an imported order's refund total when the linked payment has unreadable details", async () => {
    const s = await setup();
    const id = s.payment().sourceId;
    s.t.db
      .update(schema.onlinePaymentOrders)
      .set({ transactionDate: "2026-01-15", rawJson: { refunded_amount: "10.00" } })
      .where(eq(schema.onlinePaymentOrders.paymentSourceId, id))
      .run();
    s.t.sqlite.prepare("UPDATE payments SET raw_json = 'broken' WHERE source_id = ?").run(id);
    const report = runReport(s.t.db, "online-payments", {
      start: "2026-01-01",
      end: "2026-01-31",
      currency: "USD",
    });
    expect(report.rows.find((r) => r.kind === "total")?.cells.slice(5)).toEqual([100, 10, 0, 90]);
  });

  it("dates refunds on their own day in Online Payments report so closed months stay unchanged", async () => {
    const s = await setup();
    const order = s.t.db
      .select()
      .from(schema.onlinePaymentOrders)
      .where(eq(schema.onlinePaymentOrders.paymentSourceId, s.payment().sourceId))
      .get()!;
    s.t.db
      .update(schema.payments)
      .set({ date: "2026-01-15" })
      .where(eq(schema.payments.sourceId, s.payment().sourceId))
      .run();
    s.t.db
      .update(schema.onlinePaymentOrders)
      .set({ transactionDate: "2026-01-15", feeAmount: "3.20", netAmount: "96.80" })
      .where(eq(schema.onlinePaymentOrders.sourceId, order.sourceId))
      .run();
    expect(
      (await s.t.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-01-31" }))
        .status,
    ).toBe(200);

    const reportOf = (start: string, end: string) =>
      runReport(s.t.db, "online-payments", { start, end, currency: "USD" });
    const janBefore = reportOf("2026-01-01", "2026-01-31");
    expect(janBefore.rows.find((r) => r.kind === "total")?.cells.slice(5)).toEqual([
      100, 0, 3.2, 96.8,
    ]);

    // Refund $10.00 in February (open month).
    const stripe = fakeStripe();
    stripe.dashboardRefund(
      1000,
      "succeeded",
      Math.floor(Date.parse("2026-02-10T12:00:00Z") / 1000),
    );
    await s.webhook({
      id: "evt_feb_ref",
      type: "charge.refunded",
      data: {
        object: {
          id: "ch_1",
          payment_intent: "pi_1",
          currency: "usd",
          amount: 10000,
          amount_refunded: 1000,
          refunds: { data: stripe.refunds },
        },
      },
    });

    // Closed January stays identical.
    const janAfter = reportOf("2026-01-01", "2026-01-31");
    expect(janAfter.rows.find((r) => r.kind === "line")?.cells.slice(4)).toEqual([
      "PAID",
      100,
      0,
      3.2,
      96.8,
    ]);
    expect(janAfter.rows.find((r) => r.kind === "total")?.cells.slice(5)).toEqual([
      100, 0, 3.2, 96.8,
    ]);

    // February shows the refund on its own day.
    const feb = reportOf("2026-02-01", "2026-02-28");
    const febLines = feb.rows.filter((r) => r.kind === "line");
    expect(febLines).toHaveLength(1);
    expect(febLines[0].label).toBe("2026-02-10");
    expect(febLines[0].cells.slice(4)).toEqual(["REFUND", 0, 10, 0, -10]);
    expect(feb.rows.find((r) => r.kind === "total")?.cells.slice(5)).toEqual([0, 10, 0, -10]);

    // Full quarter equals Jan + Feb.
    const q1 = reportOf("2026-01-01", "2026-03-31");
    expect(q1.rows.find((r) => r.kind === "total")?.cells.slice(5)).toEqual([100, 10, 3.2, 86.8]);

    // Online Payments list keeps the partially refunded payment in its totals.
    const list = (await s.t.request("GET", "/api/online-payments/list")).json.data;
    expect(list.summary.totals).toEqual([
      { currency: "USD", gross: 100, refunded: 10, fees: 3.2, hasFees: true },
    ]);
  });

  it("won't refund more than is left, and checks before calling Stripe", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.refund({ amount: "100.01" });
    expect(res.status).toBe(400);
    expect(stripe.posts).toHaveLength(0);
    expect((await s.refund({ amount: "0" })).status).toBe(400);
    expect(s.payment().amount).toBe("100.00");
  });

  // QA round 3: deleting it reopened the paid invoice for payment again (FreshBooks: refund only).
  it("can't be deleted through the API: refund it instead", async () => {
    const s = await setup();
    const res = await s.t.request("DELETE", `/api/resources/payments/${s.payment().sourceId}`);
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.json)).toContain(
      "made online through Stripe, so it can't be deleted",
    );
    const hidden = await s.t.request("PUT", `/api/resources/payments/${s.payment().sourceId}`, {
      visibilityState: 1,
    });
    expect(hidden.status).toBe(409);
    expect(s.payment().visibilityState).toBe(0);
    expect(s.invoice().paidAmount).toBe("100.00");
  });

  // QA round 3: "1.005" was refunded as 1.01; payments and credit already refused it.
  it("refuses an amount with more than 2 decimal places, before calling Stripe", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.refund({ amount: "1.005" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toContain("no more than 2 decimal places");
    expect(stripe.posts).toHaveLength(0);
    expect(s.payment().amount).toBe("100.00");
  });

  it("won't refund an overpayment whose credit was already used, before any money moves", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // The client paid 100.00 too much on a second invoice: that became a credit, applied to a third.
    const second = String(
      (
        createTypedResource(s.t.db, "invoices", {
          clientSourceId: s.client.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2099-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        }) as Record<string, unknown>
      ).sourceId,
    );
    const third = String(
      (
        createTypedResource(s.t.db, "invoices", {
          clientSourceId: s.client.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2099-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        }) as Record<string, unknown>
      ).sourceId,
    );
    await s.webhook({
      id: "evt_over",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 20000,
          currency: "usd",
          payment_intent: "pi_2",
          metadata: {
            bosbooks_kind: "invoice",
            bosbooks_business: "primary",
            invoice_source_id: second,
          },
        },
      },
    });
    const credit = s.t.db.select().from(schema.creditNotes).all().at(-1)!;
    expect(credit.amount).toBe("100.00");
    const applied = await s.t.request("POST", "/api/resources/payments", {
      invoiceSourceId: third,
      creditNoteSourceId: credit.sourceId,
      amount: "100.00",
    });
    expect(applied.status, JSON.stringify(applied.json)).toBe(201);
    const overpaid = s.t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, second))
      .get()!;
    const res = await s.t.request("POST", `/api/payments/${overpaid.sourceId}/refund`, {
      amount: "50.00",
    });
    expect(res.status).toBe(409);
    expect(stripe.posts).toHaveLength(0);
    expect(
      s.t.db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.sourceId, overpaid.sourceId))
        .get()!.amount,
    ).toBe("200.00");
  });

  it("refunds once when the request is sent again after a lost response", async () => {
    const s = await setup();
    // Without the request id in Stripe's metadata, the Idempotency-Key alone stops a second refund.
    const stripe = fakeStripe({ loseFirstResponse: true, keepMetadata: false });
    const body = { amount: "25.00", requestId: "req-lost-0001" };
    const lost = await s.refund(body);
    expect(lost.status).toBe(502);
    expect(lost.json).toMatchObject({ uncertain: true });
    const retry = await s.refund(body);
    expect(retry.status, JSON.stringify(retry.json)).toBe(200);
    expect(stripe.refunds).toHaveLength(1);
    expect(stripe.posts[0].idempotencyKey).toBe(stripe.posts[1].idempotencyKey);
    expect(stripe.posts[0].idempotencyKey).toBe(
      `freshbos-refund-${s.payment().sourceId}-req-lost-0001`,
    );
    expect(s.payment().amount).toBe("75.00");
  });

  it("answers a double click's extra requests with the first refund, not an error", async () => {
    const s = await setup();
    const stripe = fakeStripe({ slow: true });
    const body = { amount: "15.25", requestId: "req-double-01" };
    const answers = await Promise.all([s.refund(body), s.refund(body), s.refund(body)]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(answers.filter((a) => a.json.replayed === true)).toHaveLength(2);
    for (const a of answers) expect(a.json.refund).toMatchObject({ amount: "15.25" });
    expect(stripe.refunds).toHaveLength(1);
    expect(s.payment().amount).toBe("84.75");
  });

  it("says a refund is already in progress, not Stripe's idempotency text (#766)", async () => {
    const s = await setup();
    const stripe = fakeStripe({ slow: true });
    // Two tabs, no request id: the same key, the second while Stripe is still on the first.
    const answers = await Promise.all([
      s.refund({ amount: "15.25" }),
      s.refund({ amount: "15.25" }),
    ]);
    expect(answers.map((a) => a.status).sort((a, b) => a - b)).toEqual([200, 409]);
    const refused = answers.find((a) => a.status === 409)!;
    expect(JSON.stringify(refused.json)).toMatch(/already in progress/);
    expect(JSON.stringify(refused.json)).not.toMatch(/Idempotent|Key in use/);
    expect(stripe.refunds).toHaveLength(1);
  });

  it("answers a retried full refund with the first refund, without asking Stripe again", async () => {
    const s = await setup();
    const stripe = fakeStripe({ loseFirstResponse: true });
    const lost = await s.refund({ requestId: "req-full-lost-1" });
    expect(lost.status).toBe(502);
    expect(stripe.posts[0].params.get("metadata[bosbooks_request_id]")).toBe("req-full-lost-1");

    // Stripe made the refund; the retry's sync finds it by its request id (no "already refunded").
    const retry = await s.refund({ requestId: "req-full-lost-1" });
    expect(retry.status, JSON.stringify(retry.json)).toBe(200);
    expect(retry.json).toMatchObject({
      replayed: true,
      refund: { amount: "100.00", requestId: "req-full-lost-1" },
    });
    expect(stripe.posts).toHaveLength(1);
    expect(s.payment().amount).toBe("0.00");

    // Again, from a reopened form with the kept id: still the first refund.
    const again = await s.refund({ amount: "10.00", requestId: "req-full-lost-1" });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ replayed: true });
    expect(stripe.posts).toHaveLength(1);
  });

  it("tells the form a refund Stripe declined is final", async () => {
    const s = await setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: RequestInit) =>
        (init?.method ?? "GET") === "POST"
          ? Response.json({ error: { message: "Charge already refunded" } }, { status: 400 })
          : Response.json({ object: "list", has_more: false, data: [] }),
      ),
    );
    const res = await s.refund({ amount: "5.00", requestId: "req-declined-1" });
    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({ uncertain: false, error: "Stripe: Charge already refunded" });
  });

  it("records refunds made in the Stripe dashboard, once", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // A Checkout payment: BosBooks can't tell a card from a bank account.
    expect((await s.t.request("GET", s.refundPath)).json.method).toBeNull();
    stripe.dashboardRefund(4000);
    expect((await s.chargeRefunded("evt_dash")).status).toBe(200);
    expect((await s.chargeRefunded("evt_dash")).status).toBe(200);
    expect(s.payment().amount).toBe("60.00");
    expect(s.invoice().outstanding).toBe("40.00");
    const raw = s.payment().rawJson as Record<string, any>;
    expect(raw.stripe_refunds).toEqual([
      expect.objectContaining({ id: "re_dash_1", amount: "40.00", source: "stripe" }),
    ]);

    // The refund modal's sync agrees, and only 60.00 is left to refund.
    const info = await s.t.request("GET", s.refundPath);
    expect(info.json.data).toMatchObject({ refunded: "40.00", refundable: "60.00" });
    expect(s.payment().amount).toBe("60.00");

    // A notification for the owner.
    const events = s.t.db.select().from(schema.appEvents).all();
    expect(events.filter((e) => e.type === "payments.refunded")).toHaveLength(1);
  });

  it("counts a pending refund only once it succeeds, and never a failed one", async () => {
    const s = await setup();
    const stripe = fakeStripe({ refundStatus: "pending" });
    expect((await s.refund({ amount: "10" })).status).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    expect((await s.t.request("GET", s.refundPath)).json.data).toMatchObject({
      pending: "10.00",
      refundable: "90.00",
    });

    stripe.refunds[0].status = "succeeded";
    const updated = { id: "evt_u1", type: "refund.updated", data: { object: stripe.refunds[0] } };
    expect((await s.webhook(updated)).status).toBe(200);
    expect(s.payment().amount).toBe("90.00");

    // An older event arriving late doesn't undo it.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const stale = { ...stripe.refunds[0], status: "pending" };
    expect(
      (await s.webhook({ id: "evt_old", type: "refund.created", data: { object: stale } })).status,
    ).toBe(200);
    expect(s.payment().amount).toBe("90.00");

    // A refund that fails later gives the amount back to the payment.
    const failed = { ...stripe.refunds[0], status: "failed" };
    expect(
      (await s.webhook({ id: "evt_f", type: "refund.failed", data: { object: failed } })).status,
    ).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    expect(s.invoice().paymentStatus).toBe("paid");
  });

  it("ignores refunds of charges BosBooks didn't record", async () => {
    const s = await setup();
    fakeStripe();
    const res = await s.webhook({
      id: "evt_other",
      type: "charge.refunded",
      data: { object: { id: "ch_x", payment_intent: "pi_other" } },
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ignored: true });
  });

  it("only refunds Stripe payments", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // A payment recorded by hand (the API makes one with no invoice the client's credit, #1407).
    const manual = createTypedResource(s.t.db, "payments", {
      clientSourceId: s.client.sourceId,
      amount: "10.00",
      type: "Check",
    }) as Record<string, unknown>;
    expect((await s.t.request("POST", `/api/payments/${manual.sourceId}/refund`, {})).status).toBe(
      409,
    );
    expect((await s.t.request("POST", "/api/payments/nope/refund", {})).status).toBe(404);
    expect(stripe.posts).toHaveLength(0);
  });

  it("is for owners and admins only", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const invited = await s.t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Manager",
      email: "manager@example.com",
      role: "manager",
    });
    expect(invited.status).toBe(201);
    const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
    s.t.setCookie("");
    expect(
      (
        await s.t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    expect((await s.refund({})).status).toBe(403);
    expect((await s.t.request("GET", s.refundPath)).status).toBe(403);
    expect(stripe.posts).toHaveLength(0);
    expect(s.payment().amount).toBe("100.00");
  });
});

describe("refunding a bank debit (Canadian pre-authorized debit) through Stripe (#363)", () => {
  it("records a pyr_ refund made from BosBooks", async () => {
    const s = await setup();
    const stripe = fakeStripe({ idPrefix: "pyr_", refundStatus: "pending" });
    const res = await s.refund({ amount: "30.00", requestId: "req-bank-1" });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stripe.refunds[0].id).toBe("pyr_1");
    // A bank refund starts pending: held, not refunded yet.
    expect(s.payment().amount).toBe("100.00");
    const info = await s.t.request("GET", s.refundPath);
    expect(info.json.data).toMatchObject({ pending: "30.00", refundable: "70.00" });
    // The dialog says the money goes back to a bank account.
    expect(info.json.method).toBe("bank");

    // It clears: refund.updated records it.
    stripe.refunds[0].status = "succeeded";
    const ok = await s.webhook({
      id: "evt_pyr_ok",
      type: "refund.updated",
      data: { object: stripe.refunds[0] },
    });
    expect(ok.status).toBe(200);
    expect(s.payment().amount).toBe("70.00");
    expect(s.invoice().outstanding).toBe("30.00");
    const raw = s.payment().rawJson as Record<string, any>;
    expect(raw.stripe_refunds).toEqual([
      expect.objectContaining({ id: "pyr_1", amount: "30.00", status: "succeeded" }),
    ]);
  });

  it("gives the amount back when a bank refund fails after it was recorded", async () => {
    const s = await setup();
    const stripe = fakeStripe({ idPrefix: "pyr_" });
    expect((await s.refund({ amount: "40.00" })).status).toBe(200);
    expect(s.payment().amount).toBe("60.00");

    // The client's bank returns the refund.
    stripe.refunds[0].status = "failed";
    const res = await s.webhook({
      id: "evt_pyr_failed",
      type: "refund.updated",
      data: { object: stripe.refunds[0] },
    });
    expect(res.status).toBe(200);
    expect(s.payment().amount).toBe("100.00");
    expect(s.invoice().paymentStatus).toBe("paid");
    const info = await s.t.request("GET", s.refundPath);
    expect(info.json.data).toMatchObject({
      refunded: "0.00",
      pending: "0.00",
      refundable: "100.00",
    });
  });

  it("records a pyr_ refund made in the Stripe dashboard from charge.refunded", async () => {
    const s = await setup();
    const stripe = fakeStripe({ idPrefix: "pyr_" });
    const refund = stripe.dashboardRefund(2500);
    // The event carries the refund too, as older API versions do; with Stripe unreachable it's enough.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const res = await s.webhook({
      id: "evt_pyr_charge",
      type: "charge.refunded",
      data: {
        object: {
          id: "py_1",
          object: "charge",
          payment_intent: "pi_1",
          refunds: { object: "list", data: [refund] },
        },
      },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(s.payment().amount).toBe("75.00");
    expect((s.payment().rawJson as Record<string, any>).stripe_refunds).toEqual([
      expect.objectContaining({ id: "pyr_dash_1", amount: "25.00", source: "stripe" }),
    ]);
  });

  it("picks up a bank refund Stripe made before BosBooks could read it, on the next sync", async () => {
    const s = await setup();
    const stripe = fakeStripe({ idPrefix: "pyr_" });
    // Refunded in Stripe while BosBooks dropped pyr_ refunds: its webhook was acknowledged, nothing recorded.
    stripe.dashboardRefund(10000);
    expect(s.payment().amount).toBe("100.00");

    // Opening the refund dialog reads Stripe's list and records it.
    const info = await s.t.request("GET", s.refundPath);
    expect(info.status).toBe(200);
    expect(info.json.data).toMatchObject({ refunded: "100.00", refundable: "0.00" });
    expect(s.payment().amount).toBe("0.00");

    // A webhook for it later changes nothing.
    expect((await s.chargeRefunded("evt_pyr_late")).status).toBe(200);
    expect(s.payment().amount).toBe("0.00");
  });

  it("keeps the two original deposits matched when a refund posts separately", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const pay = s.payment();
    const bank = (
      await s.t.request("POST", "/api/resources/bankConnections", {
        institutionName: "Example Bank",
        accountName: "Checking",
      })
    ).json.data;
    s.t.db
      .insert(schema.bankTransactions)
      .values(
        ["-99.99", "-0.01"].map((amount, i) => ({
          sourceId: `part-${i}`,
          bankConnectionSourceId: bank.sourceId,
          date: pay.date,
          amount,
          currencyCode: "USD",
          rawJson: {},
        })),
      )
      .run();
    const record = { type: "payment" as const, sourceId: pay.sourceId };
    matchBankTransactionToSeveral(s.t.db, "part-0", [record], ["part-1"]);
    stripe.dashboardRefund(4000);
    expect((await s.chargeRefunded("evt_split_payout")).status).toBe(200);
    expect(s.payment().amount).toBe("60.00");
    for (const id of ["part-0", "part-1"])
      expect(findMatchCandidates(s.t.db, id)).toMatchObject({
        groupSize: 2,
        transaction: { match: record },
      });
  });

  it("matches a partially or fully refunded payment (and refunded tip) to its original bank deposit", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const pay = s.payment();
    stripe.dashboardRefund(4000);
    expect((await s.chargeRefunded("evt_bank_refund_1")).status).toBe(200);
    expect(s.payment().amount).toBe("60.00");

    s.t.db
      .insert(schema.bankConnections)
      .values({
        sourceId: "acct-ref",
        institutionName: "Example Bank",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    s.t.db
      .insert(schema.bankTransactions)
      .values([
        {
          sourceId: "tx-100",
          bankConnectionSourceId: "acct-ref",
          date: pay.date,
          amount: "-100.00",
          currencyCode: "USD",
          rawJson: {},
        },
        {
          sourceId: "tx-60",
          bankConnectionSourceId: "acct-ref",
          date: pay.date,
          amount: "-60.00",
          currencyCode: "USD",
          rawJson: {},
        },
        {
          sourceId: "tx-payout",
          bankConnectionSourceId: "acct-ref",
          date: pay.date,
          amount: "-97.00",
          currencyCode: "USD",
          rawJson: {},
        },
      ])
      .run();

    // Candidate search suggests the $100.00 original deposit, not the $60.00 left after refund.
    expect(findMatchCandidates(s.t.db, "tx-100").candidates).toEqual([
      expect.objectContaining({ type: "payment", sourceId: pay.sourceId, amount: "100.00" }),
    ]);
    expect(findMatchCandidates(s.t.db, "tx-60").candidates).toEqual([]);

    // Single match against the $100.00 bank deposit succeeds.
    matchBankTransaction(s.t.db, "tx-100", { type: "payment", sourceId: pay.sourceId });

    // Multi-match: $100.00 payment less $3.00 fee expense matches a $97.00 bank payout.
    const fee = createTypedResource(s.t.db, "expenses", {
      vendor: "Stripe Fee",
      amount: "3.00",
      date: pay.date,
      currencyCode: "USD",
    }) as { sourceId: string };
    // Unmatch tx-100 first so pay can be matched in tx-payout.
    expect((await s.t.request("POST", "/api/banking/transactions/tx-100/unmatch", {})).status).toBe(
      200,
    );
    const several = findMatchCandidates(s.t.db, "tx-payout", { several: true }).candidates;
    expect(several).toContainEqual(
      expect.objectContaining({ type: "payment", sourceId: pay.sourceId, amount: "100.00" }),
    );
    matchBankTransactionToSeveral(s.t.db, "tx-payout", [
      { type: "payment", sourceId: pay.sourceId },
      { type: "expense", sourceId: fee.sourceId },
    ]);
  });
});

describe("refunding a checkout link payment", () => {
  it("lowers the checkout link's totalCollected on partial and full refunds and stays idempotent", async () => {
    const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    writeSettingsSection(t.db, "payments", { stripe: true });

    const link = (
      await t.request("POST", "/api/resources/checkoutLinks", {
        name: "Workshop Ticket",
        amount: "100.00",
        currencyCode: "USD",
      })
    ).json.data;

    const webhook = async (event: Record<string, unknown>) => {
      const body = JSON.stringify(event);
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
      return t.request("POST", "/api/webhooks/stripe", event, {
        "Stripe-Signature": `t=${ts},v1=${sig}`,
      });
    };

    const paid = await webhook({
      id: "evt_cl_paid",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_cl_1",
          payment_status: "paid",
          status: "complete",
          amount_total: 10000,
          currency: "usd",
          payment_intent: "pi_cl_1",
          customer_details: { name: "Buyer One", email: "buyer@example.com" },
          metadata: {
            bosbooks_kind: "checkout_link",
            bosbooks_business: "primary",
            checkout_link_source_id: link.sourceId,
            base_amount: "100.00",
          },
        },
      },
    });
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);

    const readLink = async () =>
      (await t.request("GET", `/api/resources/checkoutLinks/${link.sourceId}`)).json.data;
    expect((await readLink()).totalCollected).toBe("100.00");

    const payment = t.db.select().from(schema.payments).all()[0]!;
    const stripe = fakeStripe();

    // Partial refund ($35.00) drops totalCollected to $65.00.
    expect(
      (await t.request("POST", `/api/payments/${payment.sourceId}/refund`, { amount: "35.00" }))
        .status,
    ).toBe(200);
    expect((await readLink()).totalCollected).toBe("65.00");

    // Repeated webhook for the same refund leaves totalCollected at $65.00.
    expect(
      (
        await webhook({
          id: "evt_cl_ref_dup",
          type: "charge.refunded",
          data: { object: { id: "ch_cl_1", object: "charge", payment_intent: "pi_cl_1" } },
        })
      ).status,
    ).toBe(200);
    expect((await readLink()).totalCollected).toBe("65.00");

    // Refund the remaining $65.00: totalCollected drops to $0.00, matching Payments Collected and Cash P&L.
    expect(
      (await t.request("POST", `/api/payments/${payment.sourceId}/refund`, { amount: "65.00" }))
        .status,
    ).toBe(200);
    expect(stripe.refunds).toHaveLength(2);
    const linkAfter = await readLink();
    expect(linkAfter.totalCollected).toBe("0.00");
    expect((linkAfter.rawJson as Record<string, unknown>).total_collected).toBe("0.00");

    const pc = runReport(t.db, "payments-collected", {
      start: "2020-01-01",
      end: "2099-12-31",
      paymentFor: "checkout-links",
      currency: "USD",
    });
    expect(pc.rows.at(-1)?.cells.at(-1)).toBe(0);

    // If a bank refund later fails, totalCollected goes back up.
    stripe.refunds[1].status = "failed";
    expect(
      (
        await webhook({
          id: "evt_cl_ref_fail",
          type: "refund.updated",
          data: { object: stripe.refunds[1] },
        })
      ).status,
    ).toBe(200);
    expect((await readLink()).totalCollected).toBe("65.00");
  });
});
