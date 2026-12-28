import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  appEvents,
  checkoutLinks,
  creditNotes,
  invoices,
  onlinePaymentOrders,
  otherIncomes,
  payments,
} from "../../db/schema";
import { refundedLabel } from "../../client/components/refund-payment-modal";
import { deliverNotificationEmails } from "../notifications/notification-emails";
import { runRemindersStep } from "../reminders/reminders";
import { runReport } from "../repositories/reports";
import { createTypedResource } from "../repositories/resources";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { webhookEventsFor } from "../webhooks/webhooks";

const SECRET = "whsec_test";
const CLIENT_EMAIL = "jane@example.com";
let t: ReturnType<typeof createTestApp>;
let clientSourceId: string;
let events = 0;
/** What Stripe lists as the charge's refunds. */
let refunds: Array<Record<string, unknown>>;

beforeEach(async () => {
  t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: SECRET });
  const setup = { business: { ...TEST_BUSINESS, timezone: "UTC" }, owner: TEST_OWNER };
  expect((await t.request("POST", "/api/setup", setup)).status).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const client = { organization: "Acme Inc.", email: CLIENT_EMAIL };
  clientSourceId = (await t.request("POST", "/api/resources/clients", client)).json.data.sourceId;
  refunds = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ object: "list", has_more: false, data: refunds })),
  );
});
afterEach(() => {
  configureEmailBinding(null);
  t.close();
  vi.unstubAllGlobals();
});

/** The emails BosBooks sends from here on. */
function outbox() {
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  configureEmailBinding({
    send: async (m) => {
      sent.push({ to: String(m.to), subject: String(m.subject), text: String(m.text) });
      return { messageId: "<m@example.com>" };
    },
  });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "bills@example.com" });
  return sent;
}

async function webhook(type: string, object: Record<string, unknown>, status = 200, created = 0) {
  const event = { id: `evt_${++events}`, type, created, data: { object } };
  const ts = Math.floor(Date.now() / 1000);
  event.created ||= ts;
  const v1 = createHmac("sha256", SECRET)
    .update(`${ts}.${JSON.stringify(event)}`)
    .digest("hex");
  const res = await t.request("POST", "/api/webhooks/stripe", event, {
    "Stripe-Signature": `t=${ts},v1=${v1}`,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(status);
  return res.json;
}

const newInvoice = (over: Record<string, unknown> = {}) =>
  String(
    (
      createTypedResource(t.db, "invoices", {
        clientSourceId,
        invoiceNumber: "A1",
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2027-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        ...over,
      }) as Record<string, unknown>
    ).sourceId,
  );
async function pay(id: string, over: Record<string, unknown> = {}, tip?: string) {
  await webhook("checkout.session.completed", {
    id: "cs_1",
    payment_status: "paid",
    amount_total: 10_000,
    currency: "usd",
    payment_intent: "pi_1",
    metadata: {
      bosbooks_kind: "invoice",
      bosbooks_business: "primary",
      invoice_source_id: id,
      ...(tip ? { tip_amount: tip } : {}),
    },
    ...over,
  });
  // Received on January 10, a month before the dispute.
  for (const table of [payments, otherIncomes, creditNotes])
    t.db.update(table).set({ date: "2027-01-10" }).run();
  t.db.update(onlinePaymentOrders).set({ transactionDate: "2027-01-10" }).run();
  return id;
}

const at = (day: string) => Date.parse(`${day}T12:00:00Z`) / 1000;
type Move = [cents: number, day: string];
/** Stripe's Dispute object, after these moves of money. */
const dispute = (moves: Move[], over: Record<string, unknown> = {}) => ({
  id: "du_1",
  object: "dispute",
  amount: 10_000,
  currency: "usd",
  payment_intent: "pi_1",
  reason: "product_not_received",
  status: "needs_response",
  created: at("2027-02-03"),
  evidence_details: { due_by: at("2027-02-20") },
  balance_transactions: moves.map(([amount, day], i) => ({
    id: `txn_${i}`,
    amount,
    currency: String(over.currency ?? "usd"),
    fee: amount < 0 ? 1500 : 0,
    created: at(day),
  })),
  ...over,
});
const TAKEN: Move = [-10_000, "2027-02-03"];
const BACK: Move = [10_000, "2027-04-05"];
const taken = () => webhook("charge.dispute.created", dispute([TAKEN]));
const won = () =>
  webhook("charge.dispute.funds_reinstated", dispute([TAKEN, BACK], { status: "won" }));
const CHARGE = { id: "ch_1", object: "charge", payment_intent: "pi_1" };
async function refunded(cents: number, day: string, status = 200) {
  refunds.push({
    id: `re_${refunds.length + 1}`,
    object: "refund",
    amount: cents,
    currency: "usd",
    payment_intent: "pi_1",
    status: "succeeded",
    created: at(day),
  });
  await webhook("charge.refunded", CHARGE, status);
}

const invoice = (id: string) =>
  t.db.select().from(invoices).where(eq(invoices.sourceId, id)).get()!;
const owed = (id: string) => Number(invoice(id).outstanding);
const left = () =>
  t.db
    .select()
    .from(payments)
    .all()
    .map((p) => Number(p.amount));
const creditLeft = () =>
  t.db
    .select()
    .from(creditNotes)
    .all()
    .map((c) => Number(c.remainingAmount));
const eventsOf = (type: string) =>
  t.db
    .select()
    .from(appEvents)
    .where(eq(appEvents.type, type))
    .all()
    .map((e) => e.payloadJson as Record<string, unknown>);
/** What the owner was told about disputes, in order. */
const told = () => eventsOf("payments.disputed").map((p) => `${p.title}: ${p.message}`);
const lock = (financialLockDate: string) =>
  writeSettingsSection(t.db, "accounting", { financialLockDate });
/** Payments Collected's lines of one month. */
const collected = (mm: string) => {
  const end = `2027-${mm}-28`;
  return runReport(t.db, "payments-collected", { start: `2027-${mm}-01`, end, currency: "USD" })
    .rows.filter((r) => r.kind === "line")
    .map((r) => Number(r.cells.at(-1)));
};

const OPENED =
  "Payment disputed on invoice A1: Acme Inc. disputed a payment with their bank, and the bank took back $100.00 paid on invoice A1. You can answer in Stripe until 02/20/2027.";
const FEE = "Stripe also charged a fee of $15.00: record it as an expense.";

it("takes a disputed payment off its invoice once, in the month the bank took it", async () => {
  const id = await pay(newInvoice());
  expect(invoice(id).paymentStatus).toBe("paid");
  // Two events carry the same move of money, and Stripe can deliver each more than once.
  for (const type of ["created", "funds_withdrawn", "updated", "created"])
    await webhook(`charge.dispute.${type}`, dispute([TAKEN]));
  expect([left(), owed(id), invoice(id).paymentStatus]).toEqual([[0], 100, "unpaid"]);
  expect([collected("01"), collected("02")]).toEqual([[100], [-100]]);
  expect(told()).toEqual([
    `${OPENED} It is off the payment, and automatic reminders and late fees are off for invoice A1. ${FEE}`,
  ]);
});

it("tells the owner by email and in the bell, and never tells the client they were refunded", async () => {
  const id = await pay(newInvoice());
  await deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
  const sent = outbox();
  await taken();
  await taken();
  await deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
  const about = sent.filter((m) => /disput|refund/i.test(m.subject + m.text));
  expect(about.map((m) => [m.to, m.subject])).toEqual([
    [TEST_OWNER.email, "Payment disputed on invoice A1"],
  ]);
  expect(about[0].text).toContain("the bank took back $100.00");
  const bell = (await t.request("GET", "/api/notifications")).json;
  expect(JSON.stringify(bell)).toContain("the bank took back $100.00");
  expect(JSON.stringify(bell)).not.toContain("dispute part");
  // Connected apps hear that the payment and the invoice changed.
  const [part] = eventsOf("payments.dispute_part");
  expect(
    webhookEventsFor("payments.dispute_part", part).map((e) => [e.resource, e.objectId]),
  ).toEqual([
    ["payments", part.paymentSourceId],
    ["invoices", id],
  ]);
});

it("sends no reminder and adds no late fee for a disputed invoice, until the owner turns them on", async () => {
  const late = {
    lateReminders: [{ enabled: true, delay: 1, when: "after" }],
    lateFee: { enabled: true, type: "flat", value: "15", days: 1 },
  };
  const id = await pay(newInvoice(late));
  const other = newInvoice({ ...late, invoiceNumber: "A2", dueDate: "2027-02-02" });
  const sent = outbox();
  await taken();
  const step = (today: string) =>
    runRemindersStep({
      db: t.db,
      sqlite: t.sqlite,
      appUrl: "https://books.example.com",
      today,
      recordEvent: vi.fn(),
    });
  await step("2027-02-03");
  // Another invoice of the client keeps its own.
  expect([owed(id), owed(other), sent.map((m) => m.to)]).toEqual([100, 115, [CLIENT_EMAIL]]);
  expect(sent[0].subject).toContain("A2");
  const res = await t.request("PUT", `/api/resources/invoices/${id}`, late);
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  await step("2027-02-04");
  expect(owed(id)).toBe(115);
});

it("tells the owner once that a dispute was won, and leaves recording the money to them", async () => {
  const id = await pay(newInvoice());
  await taken();
  await won();
  await won();
  // An event from before that, delivered late.
  await webhook("charge.dispute.updated", dispute([TAKEN]));
  expect([left(), owed(id), told().slice(1)]).toEqual([
    [0],
    100,
    [
      "Dispute won on invoice A1: The bank gave back $100.00 that was paid on invoice A1. BosBooks doesn't add it by itself: record it as a payment.",
    ],
  ]);
  const back = { invoiceSourceId: id, amount: 100, date: BACK[1], type: "Other" };
  expect((await t.request("POST", "/api/resources/payments", back)).status).toBe(201);
  expect([owed(id), collected("02"), collected("04")]).toEqual([0, [-100], [100]]);
  // A refund of the charge after that isn't silent: nothing is left of the first payment.
  await refunded(2500, "2027-05-02");
  expect([left(), owed(id)]).toEqual([[0, 100], 0]);
  expect(eventsOf("payments.refund_not_applied")).toMatchObject([
    { message: expect.stringContaining("25.00 USD more than is left") },
  ]);
});

it("records the dispute when its win is the first thing Stripe sends", async () => {
  const id = await pay(newInvoice());
  await won();
  await taken();
  expect([owed(id), collected("02"), told().length]).toEqual([100, [-100], 2]);
});

it("has Stripe send a dispute or refund again that came before its payment was recorded", async () => {
  let metadata: Record<string, string> = { bosbooks_kind: "invoice", bosbooks_business: "primary" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) =>
      new URL(String(url)).pathname === "/v1/payment_intents/pi_1"
        ? Response.json({ id: "pi_1", object: "payment_intent", status: "succeeded", metadata })
        : Response.json({ object: "list", has_more: false, data: refunds }),
    ),
  );
  await webhook("charge.dispute.created", dispute([TAKEN]), 503);
  await refunded(4000, "2027-01-20", 503);
  // Not forever: Stripe stops sending events to an address that keeps refusing them.
  const yesterday = Date.now() / 1000 - 90_000;
  for (const [type, object] of [
    ["charge.dispute.created", dispute([TAKEN])],
    ["charge.refunded", CHARGE],
  ] as const)
    expect(await webhook(type, object, 200, yesterday)).toMatchObject({ ignored: true });
  const id = await pay(newInvoice());
  await webhook("charge.refunded", CHARGE);
  expect(owed(id)).toBe(40);
  await taken();
  expect([owed(id), told().length]).toEqual([100, 1]);
  // One whose payment is another business's, or names none, is left alone.
  t.db.delete(onlinePaymentOrders).run();
  for (metadata of [
    {},
    { freshbos_kind: "invoice" },
    { bosbooks_kind: "invoice", bosbooks_business: "b-other" },
  ])
    for (const res of [await taken(), await webhook("charge.refunded", CHARGE)])
      expect(res).toMatchObject({ ignored: true });
});

it("changes nothing for a bank's inquiry, or for a charge that isn't BosBooks'", async () => {
  await pay(newInvoice());
  const inquiry = dispute([], { status: "warning_needs_response" });
  expect(await webhook("charge.dispute.created", inquiry)).toMatchObject({ ignored: true });
  for (const payment_intent of ["pi_other", null])
    expect(
      await webhook("charge.dispute.created", dispute([TAKEN], { payment_intent })),
    ).toMatchObject({ ignored: true });
  expect([left(), told()]).toEqual([[100], []]);
});

it("takes only the disputed part, in the payment's currency when the account has another", async () => {
  const id = await pay(newInvoice());
  const part = dispute(
    [
      [-3660, "2027-02-03"],
      [3600, "2027-04-05"],
    ],
    { amount: 4000 },
  );
  for (const m of part.balance_transactions) m.currency = "eur";
  await webhook("charge.dispute.funds_reinstated", part);
  expect([left(), owed(id), invoice(id).paymentStatus]).toEqual([[60], 40, "partial"]);
  expect(told()[0]).toContain("the bank took back $40.00");
  // The fee is in the account's currency.
  expect(told()[0]).toContain("a fee of €15.00");
  expect(told()[1]).toContain("The bank gave back $40.00");
});

it("tells the owner when the client disputes more than was left of the payment", async () => {
  const id = await pay(newInvoice());
  await refunded(3000, "2027-01-20");
  await taken();
  expect([left(), owed(id), collected("02")]).toEqual([[0], 100, [-70]]);
  expect(told()).toEqual([
    `${OPENED} $30.00 of it is more than was left of the payment, so your books don't show that part: record it as an expense. ${FEE}`,
  ]);
  // Nothing is left to refund from BosBooks either.
  const [{ sourceId }] = t.db.select().from(payments).all();
  const seen = await t.request("GET", `/api/payments/${sourceId}/refund`);
  expect(seen.json.data).toMatchObject({ refundable: "0.00", refunds: [{ id: "re_1" }, {}] });
});

it("never changes locked books, and leaves the dispute to the owner from then on", async () => {
  const id = await pay(newInvoice());
  lock("2027-02-28");
  await taken();
  expect([left(), owed(id), told().length]).toEqual([[100], 0, 1]);
  expect(told()[0]).toMatch(
    /^A dispute couldn't be recorded on invoice A1: .*Your books don't show it, so record it as an expense\. Stripe also .* The reason: ./,
  );
  // Opened again later, a repeated event doesn't take it off a second time.
  lock("");
  await taken();
  await won();
  expect([left(), owed(id), told().length]).toEqual([[100], 0, 2]);
  expect(told()[1]).toContain("record it by lowering the expense, if you recorded one.");
});

it("never asks for a payment that is still in the books, even when the win comes first", async () => {
  const id = await pay(newInvoice());
  lock("2027-02-28");
  await won();
  expect([left(), owed(id)]).toEqual([[100], 0]);
  expect(told()[1]).toContain("record it by lowering the expense");
});

it("takes it off the credit a payment was kept as, and says so when that was used", async () => {
  const id = newInvoice();
  t.db.update(invoices).set({ visibilityState: 1 }).where(eq(invoices.sourceId, id)).run();
  await pay(id);
  expect(creditLeft()).toEqual([100]);
  const { sourceId: creditNoteSourceId } = t.db.select().from(creditNotes).get()!;
  const used = { creditNoteSourceId, amount: "60.00", date: "2027-01-15" };
  const url = `/api/resources/invoices/${newInvoice({ invoiceNumber: "A2" })}/actions/apply_credit`;
  expect((await t.request("POST", url, used)).status).toBe(200);
  await taken();
  await taken();
  expect([creditLeft(), collected("02"), told().length]).toEqual([[0], [-40], 1]);
  expect(told()[0]).toContain("$60.00 of it is more than was left");
  await won();
  expect(told()[1]).toContain(
    "record $40.00 as a credit for the client and $60.00 by lowering the expense, if you recorded one.",
  );
});

it("takes a checkout link's payment off its total", async () => {
  const link = { name: "Print", amount: "100.00", currencyCode: "USD", status: "active" };
  const { sourceId } = (await t.request("POST", "/api/resources/checkoutLinks", link)).json.data;
  await pay("", {
    customer_details: { email: CLIENT_EMAIL, name: "Jane Doe" },
    metadata: {
      bosbooks_kind: "checkout_link",
      bosbooks_business: "primary",
      checkout_link_source_id: String(sourceId),
    },
  });
  const total = () => Number(t.db.select().from(checkoutLinks).get()!.totalCollected);
  expect(total()).toBe(100);
  await taken();
  expect([total(), left(), told().length]).toEqual([0, [0], 1]);
});

it("takes back the tip with the payment", async () => {
  const id = await pay(newInvoice(), { amount_total: 11_000 }, "10.00");
  const tips = () =>
    t.db
      .select()
      .from(otherIncomes)
      .all()
      .reduce((sum, o) => sum + Number(o.amount), 0);
  expect([owed(id), tips()]).toEqual([0, 10]);
  const all: Move = [-11_000, TAKEN[1]];
  await webhook("charge.dispute.created", dispute([all], { amount: 11_000 }));
  expect([owed(id), tips(), told().length]).toEqual([100, 0, 1]);
  const both = dispute([all, [11_000, BACK[1]]], { amount: 11_000, status: "won" });
  await webhook("charge.dispute.funds_reinstated", both);
  expect(told()[1]).toContain("record it as a payment (a tip in it goes under Other Income).");
});

it("gives the last day to answer in the business's own time, and only while Stripe takes one", async () => {
  await pay(newInvoice());
  writeSettingsSection(t.db, "business", { timezone: "America/New_York" });
  // Stripe's deadline is the end of the day: February 19 in New York.
  const evidence_details = { due_by: Date.parse("2027-02-20T04:59:59Z") / 1000 };
  await webhook("charge.dispute.created", dispute([TAKEN], { evidence_details }));
  const other = { id: "du_2", amount: 1000, evidence_details };
  for (const over of [
    { ...other, status: "under_review" },
    { ...other, id: "du_3", evidence_details: { ...evidence_details, past_due: true } },
  ])
    await webhook("charge.dispute.created", dispute([[-1000, "2027-02-04"]], over));
  expect(told().map((text) => /until ([\d/]+)/.exec(text)?.[1])).toEqual([
    "02/19/2027",
    undefined,
    undefined,
  ]);
});

it("keeps apart what the owner refunded and what the bank took", async () => {
  const id = await pay(newInvoice());
  const label = () => {
    const p = t.db.select().from(payments).get()!;
    return refundedLabel({ ...p, rawJson: p.rawJson as Record<string, unknown> }, "USD");
  };
  await refunded(3000, "2027-01-20");
  expect(label()).toBe("Refunded $30.00");
  const moves: Move[] = [
    [-10_000, "2027-02-03"],
    [3000, "2027-04-05"],
  ];
  await webhook("charge.dispute.created", dispute(moves.slice(0, 1)));
  expect([left(), owed(id), label()]).toEqual([
    [0],
    100,
    "Disputed: $70.00 taken back, $30.00 refunded",
  ]);
  // Lost, and Stripe returns what the client had been refunded already.
  await webhook("charge.dispute.funds_reinstated", dispute(moves, { status: "lost" }));
  expect(told()[1]).toBe(
    "Money back from the dispute on invoice A1: The bank gave back $30.00 that was paid on invoice A1. BosBooks doesn't add it by itself: record it as a payment or by lowering the expense, if you recorded one.",
  );
});

it("leaves the reminders of an invoice alone when the dispute took nothing off it", async () => {
  const late = { lateReminders: [{ enabled: true, delay: 1, when: "after" }] };
  const ids = ["A1", "A2"].map((invoiceNumber) => newInvoice({ ...late, invoiceNumber }));
  await pay("", {
    amount_total: 20_000,
    metadata: {
      bosbooks_kind: "portal_invoices",
      bosbooks_business: "primary",
      client_source_id: clientSourceId,
      invoice_count: "2",
      inv_0: `100.00:${ids[0]}`,
      inv_1: `100.00:${ids[1]}`,
    },
  });
  expect(ids.map(owed)).toEqual([0, 0]);
  await webhook("charge.dispute.created", dispute([[-5000, TAKEN[1]]], { amount: 5000 }));
  expect(ids.map(owed)).toEqual([50, 0]);
  expect(told()[0]).toMatch(/late fees are off for invoice A1\. Stripe/);
  const reminders = ids.map((id) => (invoice(id).lateRemindersJson as unknown[]).length);
  expect(reminders).toEqual([0, 1]);
});
