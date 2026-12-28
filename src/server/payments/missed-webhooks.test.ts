/**
 * Money that moved in Stripe without BosBooks hearing of it: the answer was lost and the webhook never
 * came (none is ever delivered here). The Durable Object's own alarm finds each one, whether it kept
 * running or started again meanwhile. A fake Stripe; fictional data only.
 */
import DatabaseFile from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createWorkerSqliteDatabase } from "../../db/client";
import * as schema from "../../db/schema";
import { fakeDurableObjectStorage } from "../../db/test-durable-object-storage";
import { refundsPendingAt, runRefundStep } from "../ops/payment-refunds";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

vi.mock("cloudflare:sockets", () => ({ connect: () => null }));
const { FreshbosDatabaseDO } = await import("../runtime/database-do");

const HOUR = 3_600_000;
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Row = Record<string, any>;

function fakeStripe() {
  const intents: Row = {};
  const sessions: Row = {};
  const refunds: Row[] = [];
  const state = {
    intents,
    sessions,
    refunds,
    loseNextAnswer: false,
    refuseNext: false,
    /** Stripe reads its list of refunds now, but the answer arrives once this settles. */
    slowList: null as Promise<void> | null,
    listing: 0,
    refundStatus: "succeeded",
  };
  const metadata = (q: URLSearchParams) =>
    Object.fromEntries(
      [...q].flatMap(([k, v]) => (k.startsWith("metadata[") ? [[k.slice(9, -1), v]] : [])),
    );
  const answer = (method: string, path: string, q: URLSearchParams): Row | null => {
    const [, , kind, id, action] = path.split("/");
    if (kind === "payment_intents" && method === "POST" && !id) {
      const made = { id: "pi_1", amount: Number(q.get("amount")), currency: q.get("currency") };
      return (intents.pi_1 = {
        ...made,
        client_secret: "pi_1_secret",
        status: "requires_payment_method",
        metadata: metadata(q),
      });
    }
    if (kind === "payment_intents" && id && intents[id]) {
      if (action === "cancel") intents[id].status = "canceled";
      return intents[id];
    }
    if (path === "/v1/checkout/sessions" && method === "POST")
      return (sessions.cs_1 = {
        id: "cs_1",
        url: "https://checkout.stripe.com/c/cs_1",
        status: "open",
        payment_status: "unpaid",
        amount_total: Number(q.get("line_items[0][price_data][unit_amount]")),
        currency: "usd",
        expires_at: Math.floor(Date.now() / 1000) + 24 * 3600,
        metadata: metadata(q),
      });
    if (kind === "checkout") return sessions[path.split("/")[4]] ?? null;
    if (kind === "refunds" && method === "POST") {
      const refund = {
        id: `re_${refunds.length + 1}`,
        amount: Number(q.get("amount")),
        currency: "usd",
        payment_intent: q.get("payment_intent"),
        status: state.refundStatus,
        created: Math.floor(Date.now() / 1000),
        metadata: metadata(q),
      };
      refunds.push(refund);
      return refund;
    }
    if (kind === "refunds") return { object: "list", has_more: false, data: refunds };
    return null;
  };
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const q = method === "POST" ? new URLSearchParams(String(init?.body ?? "")) : u.searchParams;
    if (method === "POST" && state.refuseNext) {
      state.refuseNext = false;
      return Response.json({ error: { message: "Refused" } }, { status: 400 });
    }
    const json = structuredClone(answer(method, u.pathname, q));
    if (method === "GET" && u.pathname === "/v1/refunds" && state.slowList) {
      state.listing++;
      await state.slowList;
    }
    if (method === "POST" && state.loseNextAnswer) {
      state.loseNextAnswer = false;
      throw new TypeError("fetch failed");
    }
    return json
      ? Response.json(json)
      : Response.json({ error: { message: "Not found" } }, { status: 404 });
  });
  return state;
}

/** A business with one sent invoice of 100.00, and the Durable Object that runs its alarm. */
async function business(restarted: boolean) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-05T15:00:00Z") });
  const stripe = fakeStripe();
  const file = new DatabaseFile(":memory:");
  const base = fakeDurableObjectStorage(file);
  let alarm: number | null = null;
  /** The alarms the requests themselves asked for. */
  const asked: number[] = [];
  const scheduleAlarm = async (at: number) => {
    asked.push(at);
    alarm = alarm === null ? at : Math.min(alarm, at);
  };
  const t = createTestApp(
    { stripeSecretKey: "sk_test_x", stripePublishableKey: "pk_test_x", stripeWebhookSecret: "w" },
    { database: createWorkerSqliteDatabase(base), scheduleAlarm },
  );
  closers.push(() => {
    t.close();
    file.close();
  });
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  writeSettingsSection(t.db, "payments", { stripe: true });
  const made = async (resource: string, body: Row) => {
    const res = await t.request("POST", `/api/resources/${resource}`, body);
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return String(res.json.data.sourceId);
  };
  const invoice = await made("invoices", {
    clientSourceId: await made("clients", { organization: "Acme Inc." }),
    status: "sent",
    createDate: "2027-01-01",
    dueDate: "2027-01-31",
    lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
  });

  class TestDatabaseDO extends FreshbosDatabaseDO {
    protected override directory() {
      return t.directory.client;
    }
  }
  const kv = new Map<string, unknown>();
  const start = async () => {
    const work: Array<Promise<unknown>> = [];
    const object = new TestDatabaseDO(
      {
        storage: Object.assign(Object.create(base), {
          get: async (key: string) => kv.get(key),
          put: async (key: string, value: unknown) => void kv.set(key, value),
          delete: async (key: string) => kv.delete(key),
          getAlarm: async () => alarm,
          setAlarm: async (at: number) => void (alarm = at),
        }),
        id: { toString: () => "primary", name: "primary" },
        waitUntil: (task: Promise<unknown>) => void work.push(task),
        blockConcurrencyWhile: (fn: () => Promise<unknown>) => void work.push(fn()),
      } as never,
      {
        ENVIRONMENT: "production",
        APP_URL: "https://books.example.com",
        STRIPE_SECRET_KEY: "sk_test_x",
        STRIPE_PUBLISHABLE_KEY: "pk_test_x",
        STRIPE_WEBHOOK_SECRET: "w",
      } as never,
    );
    while (work.length) await work.shift();
    return object;
  };
  let object = await start();

  return {
    t,
    stripe,
    asked,
    made,
    invoice,
    /** Time passes: the alarm fires whenever it's due. */
    async pass(hours: number) {
      if (restarted) {
        alarm = null;
        object = await start();
      }
      const end = Date.now() + hours * HOUR;
      for (let runs = 0; alarm !== null && alarm <= end; runs++) {
        expect(runs, "alarm runs").toBeLessThan(100);
        vi.setSystemTime(Math.max(alarm, Date.now()));
        alarm = null;
        await object.alarm();
      }
      vi.setSystemTime(end);
    },
    payments: () =>
      t.db
        .select()
        .from(schema.payments)
        .all()
        .map((p) => p.amount),
    due: () =>
      t.db
        .select()
        .from(schema.invoices)
        .all()
        .find((i) => i.sourceId === invoice)!.outstanding,
    async typeCard() {
      const res = await t.request("POST", `/api/invoices/${invoice}/charge`, {
        requestId: "typed-form-1",
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(asked).toContain(Date.now() + HOUR / 4);
      return stripe.intents.pi_1 as Row;
    },
  };
}

describe.each([
  ["the object keeps running", false],
  ["the object starts again", true],
])("without a webhook, when %s", (_name, restarted) => {
  it("records a checkout link's sale", async () => {
    const b = await business(restarted);
    const link = await b.made("checkoutLinks", {
      name: "Workshop",
      amount: "60.00",
      currencyCode: "USD",
      active: true,
    });
    const share = await b.t.request("GET", `/api/checkout-links/${link}/share-link`);
    const slug = new URL(share.json.url).pathname.split("/").pop();
    const res = await b.t.request("POST", `/api/public/checkout-links/${slug}/checkout`, {});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(b.asked).toContain(Date.now() + HOUR);
    Object.assign(b.stripe.sessions.cs_1, {
      status: "complete",
      payment_status: "paid",
      payment_intent: "pi_link",
      customer_details: { email: "jane@example.com", name: "Jane Doe" },
    });
    await b.pass(2);
    expect(b.payments()).toEqual(["60.00"]);
    await b.pass(48);
    expect(b.payments()).toEqual(["60.00"]);
  });

  it("records a typed card that the browser never reported", async () => {
    const b = await business(restarted);
    Object.assign(await b.typeCard(), { status: "succeeded", amount_received: 10000 });
    await b.pass(1);
    expect(b.payments()).toEqual(["100.00"]);
    expect(b.due()).toBe("0.00");
  });

  it("leaves a card form that's still open alone, and cancels it after a day", async () => {
    const b = await business(restarted);
    const intent = await b.typeCard();
    await b.pass(20);
    expect(intent.status).toBe("requires_payment_method");
    await b.pass(6);
    expect(intent.status).toBe("canceled");
    expect(b.payments()).toEqual([]);
    expect(b.due()).toBe("100.00");
  });

  it("records a refund whose answer was lost, and a bank's once it's paid out", async () => {
    const b = await business(restarted);
    Object.assign(await b.typeCard(), { status: "succeeded", amount_received: 10000 });
    await b.pass(1);
    const path = `/api/payments/${b.t.db.select().from(schema.payments).get()!.sourceId}/refund`;

    b.stripe.loseNextAnswer = true;
    const lost = await b.t.request("POST", path, { amount: "30.00", requestId: "refund-form-1" });
    expect(lost.status).toBe(502);
    expect(b.asked).toContain(Date.now() + HOUR / 4);
    expect(b.payments()).toEqual(["100.00"]);
    await b.pass(1);
    expect(b.payments()).toEqual(["70.00"]);

    b.stripe.refundStatus = "pending";
    const slow = await b.t.request("POST", path, { amount: "20.00", requestId: "refund-form-2" });
    expect(slow.status, JSON.stringify(slow.json)).toBe(200);
    await b.pass(30);
    expect(b.payments()).toEqual(["70.00"]);
    b.stripe.refunds[1].status = "succeeded";
    await b.pass(24);
    expect(b.payments()).toEqual(["50.00"]);
    expect(b.stripe.refunds).toHaveLength(2);
  });
});

describe("an invoice that moves to another client while a card form is open", () => {
  async function move(b: Awaited<ReturnType<typeof business>>) {
    const other = await b.made("clients", { organization: "Birch Studio" });
    const res = await b.t.request("PUT", `/api/resources/invoices/${b.invoice}`, {
      clientSourceId: other,
    });
    const inv = b.t.db.select().from(schema.invoices).get()!;
    return { res, moved: inv.clientSourceId === other };
  }

  it("moves, and the form can't charge any more", async () => {
    const b = await business(false);
    const intent = await b.typeCard();
    const { res, moved } = await move(b);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(moved).toBe(true);
    expect(intent.status).toBe("canceled");
  });

  it.each([
    { notes: "Later" },
    // In the same second as the save before it, so the invoice's updatedAt stays the same.
    { lines: [{ name: "Later", qty: 1, unitCost: 100 }] },
  ])("doesn't undo what someone else saves while Stripe answers: %j", async (change) => {
    const b = await business(false);
    await b.typeCard();
    const { clientSourceId } = b.t.db.select().from(schema.invoices).get()!;
    const send = fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      // As the invoice editor saves: with the client it has on screen. It doesn't wait for the move.
      if (url.endsWith("/cancel"))
        await b.t.request("PUT", `/api/resources/invoices/${b.invoice}`, {
          clientSourceId,
          ...change,
        });
      return send(url, init);
    });
    const { res, moved } = await move(b);
    expect(res.status, JSON.stringify(res.json)).toBe(409);
    expect(moved).toBe(false);
    const saved = [
      b.t.db.select().from(schema.invoices).get()!.notes,
      b.t.db.select().from(schema.invoiceLines).get()!.name,
    ];
    expect(saved).toContain("Later");
  });

  it("stays with the client whose card was charged", async () => {
    const b = await business(false);
    Object.assign(await b.typeCard(), { status: "succeeded", amount_received: 10000 });
    const { res, moved } = await move(b);
    expect(res.status, JSON.stringify(res.json)).toBe(409);
    expect(moved).toBe(false);
    expect(b.payments()).toEqual(["100.00"]);
  });
});

describe("a bank refund on its way while another is asked for", () => {
  async function refunding() {
    const b = await business(false);
    Object.assign(await b.typeCard(), { status: "succeeded", amount_received: 10000 });
    await b.pass(1);
    const path = `/api/payments/${b.t.db.select().from(schema.payments).get()!.sourceId}/refund`;
    const refund = (amount: string) =>
      b.t.request("POST", path, { amount, requestId: `refund-form-${amount.slice(0, 2)}` });
    b.stripe.refundStatus = "pending";
    expect((await refund("30.00")).status).toBe(200);
    b.stripe.refundStatus = "succeeded";
    return { b, refund };
  }

  it("is still recorded when the other one is refused", async () => {
    const { b, refund } = await refunding();
    b.stripe.refuseNext = true;
    expect((await refund("10.00")).status).toBe(502);
    b.stripe.refunds[0].status = "succeeded";
    await b.pass(48);
    expect(b.payments()).toEqual(["70.00"]);
  });

  it("isn't put back by a list Stripe made before the other one", async () => {
    const { b, refund } = await refunding();
    let answerNow = () => {};
    b.stripe.slowList = new Promise((resolve) => (answerNow = resolve));
    const passing = b.pass(24.1);
    await vi.waitFor(() => expect(b.stripe.listing).toBe(1));
    b.stripe.slowList = null;
    b.stripe.refunds[0].status = "succeeded";
    expect((await refund("10.00")).status).toBe(200);
    expect(b.payments()).toEqual(["60.00"]);
    answerNow();
    await passing;
    expect(b.payments()).toEqual(["60.00"]);
  });

  it("is looked at once a day, not every hour, while Stripe isn't connected", async () => {
    const { b } = await refunding();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const due = refundsPendingAt(b.t.db)!;
    const { services } = b.t;
    const env = { ...services.env, stripeSecretKey: null };
    const next = await runRefundStep({ db: b.t.db, env, services }, { now: due });
    expect(next).toBe(due + 24 * HOUR);
  });
});
