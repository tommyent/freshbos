/**
 * A deleted business's own Durable Object (./deletion.ts): its alarm does nothing, a delete or a
 * restore that breaks off halfway puts itself right, a charge under way is never half recorded, and
 * nothing is billed for the time it was deleted. And one whose books went back to an earlier copy
 * (../backups/sending-log.ts): nothing goes out twice. A fake Stripe; fictional data only.
 */
import DatabaseFile from "better-sqlite3";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { buildBackupSql, parseBackupSql, restoreBackup } from "../../scripts/lib/backup-file";
import { createWorkerSqliteDatabase } from "../../db/client";
import * as schema from "../../db/schema";
import { fakeDurableObjectStorage } from "../../db/test-durable-object-storage";
import { paidBeforeRestore } from "../payments/saved-cards";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  updateTypedResource,
} from "../repositories/resources";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  activateInvitedMember,
  createTeamMemberRecord,
  listTeamMembers,
} from "../services/auth-service";

vi.mock("cloudflare:sockets", () => ({ connect: () => null }));
const { FreshbosDatabaseDO } = await import("./database-do");

const DAY = 86_400_000;
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  configureEmailBinding(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Row = Record<string, any>;
const ADMIN_TOKEN = "a-very-long-admin-seed-token";
const ELSE = { ...TEST_OWNER, email: "kim@initech.example.com" };

/** A signed-in owner's business, its Durable Object, and a directory the test can break. */
async function business(setUpAt = "2027-01-05T15:00:00Z", owner = TEST_OWNER) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(setUpAt) });
  const charges: Row[] = [];
  /** `slow`: Stripe takes the charge, but its answer waits. `looking`: so does reading a charge. */
  const stripe = {
    charges,
    slow: null as Promise<void> | null,
    looking: null as Promise<void> | null,
    /** A Checkout, as Stripe has it. */
    session: null as Row | null,
  };
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    if (init?.method === "POST" && pathname === "/v1/payment_intents") {
      const q = new URLSearchParams(String(init.body));
      const amount = Number(q.get("amount"));
      charges.push({
        id: `pi_${charges.length + 1}`,
        status: "succeeded",
        amount,
        amount_received: amount,
        currency: q.get("currency"),
        customer: q.get("customer"),
        metadata: Object.fromEntries(
          [...q].flatMap(([k, v]) => (k.startsWith("metadata[") ? [[k.slice(9, -1), v]] : [])),
        ),
      });
      const made = charges.at(-1);
      await stripe.slow;
      return Response.json(made);
    }
    if (pathname === "/v1/payment_intents/pi_declined") {
      await stripe.looking;
      return Response.json({ id: "pi_declined", status: "canceled" });
    }
    if (pathname === `/v1/checkout/sessions/${stripe.session?.id}`)
      return Response.json(stripe.session);
    const found = charges.find((c) => pathname === `/v1/payment_intents/${c.id}`);
    if (found) return Response.json(found);
    return Response.json({ object: "list", has_more: false, data: [] });
  });

  let file = new DatabaseFile(":memory:");
  let live = fakeDurableObjectStorage(file);
  /** The object's storage, whose whole database a restore point swaps for an earlier one. */
  const base: typeof live = {
    sql: { exec: ((...args: [string]) => live.sql.exec(...args)) as typeof live.sql.exec },
    transactionSync: (closure) => live.transactionSync!(closure),
  };
  /** Every statement the business runs, with what it's asked for. */
  const statements: string[] = [];
  const exec = base.sql.exec.bind(base.sql);
  base.sql.exec = ((query: string, ...bindings: never[]) => {
    statements.push(`${query} ${JSON.stringify(bindings)}`);
    return exec(query, ...bindings);
  }) as typeof exec;
  let alarm: number | null = null;
  let alarmBroken = false;
  const t = createTestApp(
    { stripeSecretKey: "sk_test_x", stripePublishableKey: "pk_test_x", stripeWebhookSecret: "w" },
    { database: createWorkerSqliteDatabase(base), adminToken: ADMIN_TOKEN },
  );
  const exported = async (method: string, body?: unknown) =>
    (
      await t.request(method, "/api/admin/export", body, {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
      })
    ).json;
  closers.push(() => {
    t.close();
    file.close();
  });
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner });
  writeSettingsSection(t.db, "payments", { stripe: true });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  const mail: string[] = [];
  const EMAIL: EmailBinding = {
    send: async (m) => {
      mail.push(m.to.join(","));
      return { messageId: `<m${mail.length}@example.com>` };
    },
  };
  const client = createTypedResource(t.db, "clients", {
    organization: "Globex",
    email: "ap@example.com",
  }) as Row;
  t.db
    .insert(schema.clientPaymentMethods)
    .values({
      clientSourceId: client.sourceId,
      provider: "stripe",
      customerId: "cus_1",
      paymentMethodId: "pm_card",
      methodType: "card",
      brand: "visa",
      last4: "4242",
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    })
    .run();

  const directory = {
    deleted: false,
    restoredAt: null as string | null,
    down: false,
    /** Goes down once it has answered this. */
    downAfter: null as string | null,
    asked: 0,
  };
  const ask = () => {
    directory.asked++;
    if (directory.down) throw new Error("The directory can't be reached");
  };
  class TestDatabaseDO extends FreshbosDatabaseDO {
    protected override directory() {
      const { client } = t.directory;
      /** What the restores ask, answered by the real directory unless it's down. */
      const reached = Object.fromEntries(
        ["registerBusiness", "keepRestore", "keptRestore", "forgetRestore"].map((method) => [
          method,
          async (...args: unknown[]) => {
            if (directory.down) throw new Error("The directory can't be reached");
            const answer = await (client as Row)[method](...args);
            if (directory.downAfter === method)
              Object.assign(directory, { down: true, downAfter: null });
            return answer;
          },
        ]),
      );
      return {
        ...client,
        ...reached,
        deletionOf: async () => {
          ask();
          return { deleted: directory.deleted, restoredAt: directory.restoredAt };
        },
        businessOpened: async () => {
          ask();
          directory.deleted = false;
        },
      };
    }
  }
  const kv = new Map<string, unknown>();
  /** Cloudflare's point-in-time recovery: everything the object stores, as it was at each bookmark. */
  const bookmarks: Array<{ at: number; file: Buffer; kv: Array<[string, unknown]> }> = [];
  const bookmark = () =>
    `bookmark-${bookmarks.push({ at: Date.now(), file: file.serialize(), kv: [...kv] }) - 1}`;
  const recovery = { goingTo: null as string | null, broken: false };
  const start = async () => {
    const work: Array<Promise<unknown>> = [];
    if (recovery.goingTo) {
      const past = bookmarks[Number(recovery.goingTo.split("-")[1])]!;
      recovery.goingTo = null;
      file.close();
      file = new DatabaseFile(past.file);
      live = fakeDurableObjectStorage(file);
      kv.clear();
      for (const [key, value] of past.kv) kv.set(key, value);
    }
    const object = new TestDatabaseDO(
      {
        storage: Object.assign(Object.create(base), {
          get: async (key: string) => kv.get(key),
          put: async (key: string, value: unknown) => void kv.set(key, value),
          delete: async (key: string) => kv.delete(key),
          getAlarm: async () => alarm,
          setAlarm: async (at: number) => {
            if (alarmBroken) throw new Error("Storage failed");
            alarm = at;
          },
          getCurrentBookmark: async () => bookmark(),
          getBookmarkForTime: async (at: number) =>
            `bookmark-${bookmarks.filter((b) => b.at <= at).length - 1}`,
          onNextSessionRestoreBookmark: async (to: string) => {
            if (recovery.broken) throw new Error("Cloudflare is having a moment");
            recovery.goingTo = to;
            return bookmark();
          },
        }),
        id: { toString: () => "primary", name: "primary" },
        waitUntil: (task: Promise<unknown>) => void work.push(task),
        blockConcurrencyWhile: (fn: () => Promise<unknown>) => void work.push(fn()),
      } as never,
      {
        ENVIRONMENT: "production",
        EMAIL,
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
  const signIn = async (password = TEST_OWNER.password) => {
    const { email } = t.db.select().from(schema.users).get()!;
    return t.request("POST", "/api/auth/login", { email: email!, password });
  };
  const rows = (table: "invoices" | "payments" | "expenses" | "clients") =>
    t.db.select().from(schema[table]).all() as Row[];

  return {
    t,
    client,
    stripe,
    directory,
    mail,
    kv,
    rows,
    statements,
    alarmAt: () => alarm,
    breakAlarm: (broken: boolean) => void (alarmBroken = broken),
    call: (method: string, op: string, input: unknown = {}) =>
      object.call(op, input, {
        method,
        url: "https://books.example.com/api/x",
        cookie: t.getCookie(),
        authorization: null,
        userAgent: null,
        forwardedProto: null,
        clientIp: "203.0.113.9",
      }),
    async restart() {
      object = await start();
    },
    /** Delete, as the op does it: the directory is told while the object is closed. */
    remove: (
      tell = async () => {
        Object.assign(directory, { deleted: true, restoredAt: null });
      },
    ) => (object as unknown as Row).closeBusiness(tell) as Promise<void>,
    /** Restore, as the op does it: the directory keeps when, then the object is told. */
    async restore() {
      directory.restoredAt = new Date().toISOString();
      await object.reopen();
    },
    fire: () => object.alarm(),
    recovery,
    signIn,
    /** The books as a backup file. */
    copy: () =>
      buildBackupSql(
        {
          list: () => exported("GET"),
          page: (table, afterRowid) => exported("POST", { table, afterRowid, limit: 50 }),
        },
        { source: "https://books.example.com" },
      ),
    /** Settings → Backups: restores that file. Everyone is signed out by it. */
    async restoreCopy(copy: { sql: string }) {
      await signIn();
      const grant = (await this.call("POST", "backups.authorize", {
        purpose: "restore",
        password: TEST_OWNER.password,
      })) as Row;
      await restoreBackup(parseBackupSql(copy.sql), async (step) => {
        const res = (await this.call("POST", "backups.restore", {
          grant: grant.data.grant,
          restore: step,
        })) as Row;
        if (!res.ok) throw new Error(res.error);
        return res.data;
      });
      await signIn();
    },
    /** Settings → Backups: back to a moment, or to a restore point. The object restarts, as the route has it. */
    async goBack(to: { at: string } | { id: number }, password = TEST_OWNER.password) {
      await signIn(password);
      const res = (await this.call(
        "POST",
        "at" in to ? "backups.restoreMoment" : "backups.restorePoint",
        {
          ...to,
          password,
        },
      )) as Row;
      if (!res.ok) throw new Error(res.error);
      object = await start();
    },
    /** Remembers the books as they are now, to go back to either way. */
    async save(how: "a backup file" | "a moment") {
      if (how === "a moment") {
        bookmark();
        const at = new Date().toISOString();
        return () => this.goBack({ at });
      }
      const copy = await this.copy();
      return () => this.restoreCopy(copy);
    },
    /** Whether automatic billing waits for the owner, without signing in. */
    waits: () =>
      file.prepare("SELECT value FROM app_meta WHERE key = 'billing_waits_since'").get() !==
      undefined,
    backups: async () => {
      await signIn();
      return (
        (await object.call("backups.status", undefined, {
          method: "GET",
          url: "https://books.example.com/api/backups",
          cookie: t.getCookie(),
          authorization: null,
          userAgent: null,
          forwardedProto: null,
          clientIp: "203.0.113.9",
        })) as Row
      ).data as Row;
    },
    toClient: () => mail.filter((to) => to === "ap@example.com").length,
    /** Time passes: the alarm fires whenever it's due. */
    async pass(days: number) {
      const end = Date.now() + days * DAY;
      for (let runs = 0; alarm !== null && alarm <= end; runs++) {
        expect(runs, "alarm runs").toBeLessThan(200);
        vi.setSystemTime(Math.max(alarm, Date.now()));
        alarm = null;
        await object.alarm();
      }
      vi.setSystemTime(end);
    },
    /** Later that day: whatever is due then runs. */
    async on(day: string) {
      vi.setSystemTime(new Date(`${day}T15:00:00Z`));
      await object.alarm();
      await this.pass(1);
    },
    /** A monthly template that charges the saved card and emails the invoice. */
    template: (nextDate: string, more: Row = {}) =>
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: client.sourceId,
        frequency: "m",
        lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
        sendEmail: true,
        autoBill: true,
        nextDate,
        status: "Active",
        ...more,
      }) as Row,
    invoice: (body: Row = {}) =>
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2027-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        ...body,
      }) as Row,
    /** An invoice whose automatic charge was declined, to be retried at `dueAt`. */
    declined(dueAt: number | null) {
      const { sourceId } = this.invoice();
      t.db
        .update(schema.invoices)
        .set({
          rawJson: { autobill: { status: "failed", attempt: 1, paymentIntentId: "pi_declined" } },
        })
        .run();
      const at = new Date().toISOString();
      if (dueAt !== null)
        t.db
          .insert(schema.autobillRetries)
          .values({
            invoiceSourceId: sourceId,
            attempt: 2,
            trigger: "schedule",
            status: "scheduled",
            dueAt: new Date(dueAt).toISOString(),
            createdAt: at,
            updatedAt: at,
            clientSourceId: client.sourceId,
            amountMinor: 10000,
            currency: "USD",
          })
          .run();
      return sourceId as string;
    },
    retry: () => t.db.select().from(schema.autobillRetries).get()!,
    /** An agreement out for signature, whose signer is reminded every three days. */
    agreement(reminderDays: number | null = 3) {
      const at = "2027-01-04T15:00:00.000Z";
      const dates = { sentAt: at, createdAt: at, updatedAt: at };
      t.db
        .insert(schema.agreements)
        .values({
          sourceId: "agr-1",
          agreementNumber: "A-1",
          title: "Services",
          bodyHtml: "<p>Terms</p>",
          status: "sent",
          reminderDays,
          ...dates,
        })
        .run();
      t.db
        .insert(schema.agreementSigners)
        .values({
          sourceId: "sig-1",
          agreementSourceId: "agr-1",
          position: 0,
          name: "Sam Lee",
          email: "sam@example.com",
          status: "sent",
          sentAt: at,
        })
        .run();
    },
  };
}

const open = { ok: true };
const gone = { ok: false, status: 404, error: "Unknown business" };

describe("the object of a deleted business", { timeout: 60_000 }, () => {
  it("asks the directory nothing while the business is active", async () => {
    const b = await business();
    await b.restart();
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(open);
    await b.fire();
    expect(b.directory.asked).toBe(0);
  });

  it("reads nothing about deletion in an active business's background work", async () => {
    const b = await business();
    b.agreement(null);
    b.statements.length = 0;
    await b.fire();
    expect(b.statements.length).toBeGreaterThan(0);
    expect(b.statements.filter((s) => s.includes("reopened"))).toEqual([]);
  });

  it("does nothing for as long as it's deleted, also after a restart", async () => {
    const b = await business();
    b.template("2027-01-10");
    b.invoice({ dueDate: "2027-01-08" });
    await b.remove();
    await b.restart();
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(gone);
    // An alarm set before the delete still rings.
    await b.on("2027-01-11");
    await b.on("2027-02-11");
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.stripe.charges).toEqual([]);
    expect(b.mail).toEqual([]);
  });

  it("opens again when a delete marked it but never reached the directory", async () => {
    const b = await business();
    const failed = b.remove(async () => {
      throw new Error("The directory can't be reached");
    });
    // A request that arrives meanwhile waits for how it ends.
    const meanwhile = b.call("GET", "invoices.nextNumber");
    await expect(failed).rejects.toThrow(/can't be reached/);
    expect(await meanwhile).toMatchObject(open);
    expect(b.kv.has("bosbooks:deletedAt")).toBe(false);

    // The object stopped between the two steps.
    b.kv.set("bosbooks:deletedAt", new Date().toISOString());
    await b.restart();
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(open);
    expect(b.kv.has("bosbooks:deletedAt")).toBe(false);
  });

  it("opens itself when a restore only reached the directory, as of when it was asked", async () => {
    const b = await business();
    const { sourceId } = b.template("2027-01-10");
    await b.remove();
    // Restored on 14 February, but the object was never told; first reached on 20 March.
    b.directory.restoredAt = "2027-02-14T15:00:00.000Z";
    vi.setSystemTime(new Date("2027-03-20T15:00:00Z"));
    const both = await Promise.all([
      b.call("GET", "invoices.nextNumber"),
      b.call("GET", "invoices.nextNumber"),
    ]);
    // Signed out by now (401), but no longer refused as deleted.
    expect(both.map((r) => r.status)).toEqual([401, 401]);
    const { asked } = b.directory;
    const next = b.t.db.select().from(schema.recurringProfiles).get()!;
    expect(next).toMatchObject({ sourceId, nextDate: "2027-03-10" });
    expect(b.alarmAt()).not.toBeNull();
    await b.call("GET", "invoices.nextNumber");
    expect(b.directory).toMatchObject({ asked, deleted: false });
  });

  it("stays closed while the directory can't say, and a restore says so", async () => {
    const b = await business();
    b.template("2027-01-10");
    await b.remove();
    // The alarm set before the delete is used up meanwhile.
    vi.setSystemTime(new Date("2027-01-11T15:00:00Z"));
    await b.pass(1);
    expect(b.alarmAt()).toBeNull();
    b.directory.down = true;
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(gone);
    await expect(b.restore()).rejects.toThrow();
    expect(b.directory.deleted).toBe(true);
    b.directory.down = false;
    // Pressed again. Nobody visits after that.
    await b.restore();
    expect(b.directory.deleted).toBe(false);
    vi.setSystemTime(new Date("2027-02-10T10:00:00Z"));
    await b.pass(1);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-02-10"]);
  });

  it("asks again by itself when the directory opened it but the answer was lost", async () => {
    const b = await business();
    b.template("2027-01-10");
    await b.remove();
    vi.setSystemTime(new Date("2027-01-11T15:00:00Z"));
    await b.pass(1);
    Object.assign(b.directory, {
      deleted: false,
      restoredAt: new Date().toISOString(),
      down: true,
    });
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(gone);
    await b.pass(1);
    b.directory.down = false;
    // Nobody visits.
    await b.pass(1);
    vi.setSystemTime(new Date("2027-02-10T10:00:00Z"));
    await b.pass(1);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-02-10"]);
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("isn't open until its alarm is set", async () => {
    const b = await business();
    b.template("2027-01-10");
    await b.remove();
    vi.setSystemTime(new Date("2027-01-11T15:00:00Z"));
    await b.pass(1);
    b.breakAlarm(true);
    await expect(b.restore()).rejects.toThrow();
    expect(b.directory.deleted).toBe(true);
    b.breakAlarm(false);
    await b.restore();
    expect(b.directory.deleted).toBe(false);
    expect(b.alarmAt()).not.toBeNull();
  });
});

describe("a charge under way when Delete is pressed", { timeout: 60_000 }, () => {
  it("is waited for when the alarm is making it, and recorded once after a restore", async () => {
    const b = await business();
    b.template("2027-01-05");
    let answer!: () => void;
    b.stripe.slow = new Promise((resolve) => (answer = resolve));
    const alarm = b.fire();
    await vi.waitFor(() => expect(b.stripe.charges).toHaveLength(1));
    const order: string[] = [];
    void alarm.then(() => order.push("charged"));
    const removed = b.remove().then(() => order.push("deleted"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(b.kv.has("bosbooks:deletedAt")).toBe(false);
    answer();
    await Promise.all([alarm, removed]);
    expect(order).toEqual(["charged", "deleted"]);
    await b.pass(3);
    await b.restore();
    await b.pass(2);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.rows("payments").map((p) => p.amount)).toEqual(["100.00"]);
  });

  it("finishes when a request is making it, and is recorded once", async () => {
    const b = await business();
    const sourceId = b.declined(null);
    let answer!: () => void;
    b.stripe.slow = new Promise((resolve) => (answer = resolve));
    const charging = b.call("POST", "invoices.retryAutoPay", { sourceId });
    await vi.waitFor(() => expect(b.stripe.charges).toHaveLength(1));
    await b.remove();
    answer();
    expect(await charging).toMatchObject({ ok: true });
    await b.pass(3);
    await b.restore();
    await b.pass(2);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.rows("payments").map((p) => p.amount)).toEqual(["100.00"]);
    expect(b.rows("invoices")[0].outstanding).toBe("0.00");
  });

  it("never starts when Delete finished while Stripe was asked about the last one", async () => {
    const b = await business();
    const sourceId = b.declined(null);
    let answer!: () => void;
    let asked = false;
    b.stripe.looking = new Promise((resolve) => (answer = resolve));
    const { looking } = b.stripe;
    Object.defineProperty(b.stripe, "looking", { get: () => ((asked = true), looking) });
    const charging = b.call("POST", "invoices.retryAutoPay", { sourceId });
    await vi.waitFor(() => expect(asked).toBe(true));
    await b.remove();
    answer();
    await charging;
    await b.pass(3);
    await b.restore();
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
    expect(b.mail.filter((to) => to === "ap@example.com")).toEqual([]);
    expect(b.rows("invoices")[0]).toMatchObject({
      outstanding: "100.00",
      rawJson: { autobill: { status: "failed" } },
    });
  });
});

describe("what fell due while a business was deleted", { timeout: 60_000 }, () => {
  it("isn't billed, charged or mailed; the next one is", async () => {
    const b = await business();
    b.template("2027-01-10");
    const reminder = { enabled: true, days: 1, subject: "Reminder", message: "Please pay" };
    // Its reminder and late fee fall just before the restore: recent enough to run late otherwise.
    b.invoice({
      dueDate: "2027-02-10",
      lateReminders: [reminder],
      lateFee: { enabled: true, type: "flat", value: "15", days: 2 },
    });
    await b.remove();
    await b.pass(40); // 14 February: 10 January and 10 February have passed.
    await b.restore();
    await b.pass(3);
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.stripe.charges).toEqual([]);
    expect(b.mail.filter((to) => to === "ap@example.com")).toEqual([]);
    expect(b.rows("invoices")[0].amount).toBe("100.00");
    await b.on("2027-03-10");
    const [, made, ...more] = b.rows("invoices");
    expect(made.createDate).toBe("2027-03-10");
    expect(more).toEqual([]);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.mail).toContain("ap@example.com");
  });

  it("still goes out when it's restored the same day", async () => {
    const b = await business();
    b.template("2027-01-05");
    await b.remove();
    await b.restore();
    await b.pass(1);
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("goes by the minute: only what came due in between is skipped", async () => {
    const b = await business();
    b.template("2027-01-06"); // Issued at 06:00 (11:00 UTC).
    vi.setSystemTime(new Date("2027-01-06T08:00:00Z"));
    await b.remove();
    vi.setSystemTime(new Date("2027-01-06T10:00:00Z"));
    await b.restore();
    await b.pass(0.5);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-01-06"]);

    // Deleted again an hour before the next one, and restored an hour after.
    vi.setSystemTime(new Date("2027-02-06T10:00:00Z"));
    await b.remove();
    vi.setSystemTime(new Date("2027-02-06T12:00:00Z"));
    await b.restore();
    await b.pass(1);
    expect(b.rows("invoices")).toHaveLength(1);
    vi.setSystemTime(new Date("2027-03-06T10:00:00Z"));
    await b.pass(1);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-01-06", "2027-03-06"]);
  });

  it("isn't billed by a retainer: the first period is the first to start after the restore", async () => {
    const b = await business();
    createTypedResource(b.t.db, "retainers", {
      clientSourceId: b.client.sourceId,
      title: "Monthly support",
      startDate: "2027-02-01",
      frequency: "Monthly",
      amount: 1500,
      sendEmail: true,
    });
    // One deleted by itself doesn't bill it either, when it's restored later.
    const old = createTypedResource(b.t.db, "retainers", {
      clientSourceId: b.client.sourceId,
      title: "Old support",
      startDate: "2027-02-01",
      frequency: "Monthly",
      amount: 900,
    }) as Row;
    deleteTypedResource(b.t.db, "retainers", old.sourceId);
    vi.setSystemTime(new Date("2027-01-20T15:00:00Z"));
    await b.remove();
    vi.setSystemTime(new Date("2027-02-14T15:00:00Z"));
    await b.restore();
    await b.pass(1);
    expect(b.rows("invoices")).toEqual([]);
    expect(
      b.t.db
        .select()
        .from(schema.retainers)
        .all()
        .map((r) => [r.title, r.visibilityState, r.nextIssueDate]),
    ).toEqual([
      ["Monthly support", 0, "2027-03-01"],
      ["Old support", 1, "2027-03-01"],
    ]);
    vi.setSystemTime(new Date("2027-03-01T10:00:00Z"));
    await b.pass(1);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-03-01"]);
  });

  it("isn't a reminder to a signer, and the next one goes on its own day", async () => {
    const b = await business();
    b.agreement(); // Sent 4 January: reminders on the 7th and the 10th at 15:00 UTC.
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await b.remove();
    vi.setSystemTime(new Date("2027-01-08T15:00:00Z"));
    await b.restore();
    await b.pass(1.9);
    expect(b.mail).toEqual([]);
    await b.pass(0.2);
    expect(b.mail).toEqual(["sam@example.com"]);
  });

  it("isn't mail to a client that was waiting to go out", async () => {
    const b = await business();
    const queue = (dedupeKey: string, nextAttemptAt: string) =>
      b.t.db
        .insert(schema.notificationEmails)
        .values({
          dedupeKey,
          kind: "payment_received",
          recipient: "client",
          toEmail: "ap@example.com",
          subject: dedupeKey,
          body: "Thanks",
          status: "pending",
          nextAttemptAt,
          createdAt: "2027-01-05T14:00:00.000Z",
          updatedAt: "2027-01-05T14:00:00.000Z",
        })
        .run();
    queue("meanwhile", "2027-01-05T16:00:00.000Z");
    queue("later", "2027-01-05T18:00:00.000Z");
    await b.remove();
    vi.setSystemTime(new Date("2027-01-05T17:00:00Z"));
    await b.restore();
    const states = b.t.db.select().from(schema.notificationEmails).all();
    expect(Object.fromEntries(states.map((m) => [m.dedupeKey, m.status]))).toEqual({
      meanwhile: "skipped",
      later: "pending",
    });
  });

  it("leaves a paused or ended template as it was", async () => {
    const b = await business();
    const { sourceId } = b.template("2027-01-10");
    b.t.db.update(schema.recurringProfiles).set({ status: "Paused" }).run();
    const before = b.t.db.select().from(schema.recurringProfiles).get();
    await b.remove();
    await b.pass(40);
    await b.restore();
    expect(b.t.db.select().from(schema.recurringProfiles).get()).toEqual(before);
    expect(before!.sourceId).toBe(sourceId);
  });

  const expenseUntil = async (endDate: string | null) => {
    const b = await business();
    const at = new Date().toISOString();
    b.t.db
      .insert(schema.recurringExpenses)
      .values({
        sourceId: "rexp-1",
        status: "active",
        frequency: "m",
        nextDate: "2027-01-10",
        endDate,
        vendor: "Hosting Co",
        amount: "20.00",
        currencyCode: "USD",
        templateJson: { vendor: "Hosting Co", amount: "20.00", currencyCode: "USD" },
        createdAt: at,
        updatedAt: at,
      })
      .run();
    await b.remove();
    await b.pass(40);
    await b.restore();
    return b;
  };

  it("isn't logged as an expense, and the next one is", async () => {
    const b = await expenseUntil(null);
    await b.pass(1);
    await b.on("2027-03-10");
    expect(b.rows("expenses").map((e) => e.date)).toEqual(["2027-03-10"]);
  });

  it("completes a recurring expense that ended meanwhile", async () => {
    const b = await expenseUntil("2027-02-20");
    expect(b.t.db.select().from(schema.recurringExpenses).get()).toMatchObject({
      status: "completed",
      nextDate: null,
    });
  });

  it("stops a retry of a declined payment, and says so", async () => {
    const b = await business();
    b.declined(Date.now() + 3_600_000);
    await b.remove();
    vi.setSystemTime(Date.now() + 2 * 3_600_000); // The same day.
    await b.restore();
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
    expect(b.retry().status).toBe("skipped");
    expect(JSON.stringify(b.rows("invoices")[0].rawJson)).toContain("business was deleted");
  });

  it("leaves a retry due after the restore as it was", async () => {
    const b = await business();
    b.declined(Date.now() + 3 * 3_600_000);
    await b.remove();
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await b.restore();
    await b.pass(1);
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("says nothing about a retry of an invoice the client paid meanwhile", async () => {
    const b = await business();
    const invoiceSourceId = b.declined(Date.now() + 3_600_000);
    await b.remove();
    createTypedResource(b.t.db, "payments", { invoiceSourceId, amount: "100.00", type: "PayPal" });
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await b.restore();
    const events = b.t.db.select().from(schema.appEvents).all();
    expect(events.filter((e) => e.type === "invoice.autobill_failed")).toEqual([]);
    expect(b.retry().status).toBe("skipped");
  });
});

/** Both ways of going back to earlier books. */
const WAYS = ["a backup file", "a moment"] as const;

describe.each(WAYS)("books put back from %s", { timeout: 60_000 }, (how) => {
  const dates = (b: Awaited<ReturnType<typeof business>>) =>
    b.rows("invoices").map((i) => i.createDate);

  it("bills no recurring invoice again, and goes on with the next one", async () => {
    const b = await business();
    b.template("2027-01-10");
    const goBack = await b.save(how);
    await b.on("2027-01-10");
    expect(b.stripe.charges).toHaveLength(1);
    const mailed = b.toClient();
    expect(mailed).toBeGreaterThan(0);

    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    await b.pass(2);
    await b.restart();
    expect(dates(b)).toEqual([]);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.toClient()).toBe(mailed);

    await b.on("2027-02-10");
    // Neither the id nor the number of the one the client already has.
    expect(b.rows("invoices")).toMatchObject([
      { sourceId: "2", invoiceNumber: "0000002", createDate: "2027-02-10" },
    ]);
    expect(b.stripe.charges).toHaveLength(2);
  });

  it("bills nothing twice when that restore is undone", async () => {
    const b = await business();
    b.template("2027-01-10");
    const goBack = await b.save(how);
    await b.on("2027-01-10");
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    const undo = await b.save(how);
    await goBack();
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(2);
    await undo();
    await b.pass(3);
    expect(dates(b)).toEqual(["2027-01-10"]);
    expect(b.stripe.charges).toHaveLength(2);
    await b.on("2027-03-10");
    expect(b.stripe.charges).toHaveLength(3);
  });

  it("sends a template that ends after two invoices no third one", async () => {
    const b = await business();
    const { sourceId } = b.template("2027-01-10");
    b.t.db.update(schema.recurringProfiles).set({ totalOccurrences: 2 }).run();
    const goBack = await b.save(how);
    await b.on("2027-01-10");
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    await b.on("2027-02-10");
    await b.on("2027-03-10");
    expect(b.stripe.charges).toHaveLength(2);
    expect(
      b.t.db
        .select()
        .from(schema.recurringProfiles)
        .where(eq(schema.recurringProfiles.sourceId, sourceId))
        .get(),
    ).toMatchObject({ status: "completed", occurrences: 2 });
  });

  it("bills no retainer period again", async () => {
    const b = await business();
    createTypedResource(b.t.db, "retainers", {
      clientSourceId: b.client.sourceId,
      title: "Monthly support",
      startDate: "2027-01-10",
      totalOccurrences: 2,
      frequency: "Monthly",
      amount: 1500,
      sendEmail: true,
    });
    const goBack = await b.save(how);
    await b.on("2027-01-10");
    const mailed = b.toClient();
    expect(mailed).toBe(1);
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    await b.pass(2);
    expect(dates(b)).toEqual([]);
    expect(b.toClient()).toBe(mailed);
    await b.on("2027-02-10");
    await b.on("2027-03-10");
    expect(dates(b)).toEqual(["2027-02-10"]);
  });

  it("sends no reminder again", async () => {
    const b = await business();
    b.invoice({
      lateReminders: [1, 20].map((delay) => ({ enabled: true, delay, when: "after" })),
    });
    const goBack = await b.save(how);
    await b.on("2027-02-01");
    expect(b.toClient()).toBe(1);
    await goBack();
    await b.pass(2);
    expect(b.toClient()).toBe(1);
    await b.on("2027-02-20");
    expect(b.toClient()).toBe(2);
  });

  it("neither charges, reminds nor lets a client pay an invoice again that was paid since", async () => {
    const b = await business();
    const sourceId = b.declined(Date.parse("2027-01-20T15:00:00Z"));
    b.t.db
      .update(schema.invoices)
      .set({ lateRemindersJson: [{ enabled: true, delay: 1, when: "after" }] })
      .run();
    const goBack = await b.save(how);
    await b.signIn();
    vi.setSystemTime(new Date("2027-01-12T15:00:00Z"));
    // By check, typed in by hand.
    const pay = () =>
      createTypedResource(b.t.db, "payments", {
        invoiceSourceId: sourceId,
        amount: "100.00",
        type: "Check",
      }) as Row;
    pay();
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    expect(b.rows("payments")).toEqual([]);
    await b.on("2027-01-20");
    await b.on("2027-02-01");
    expect(b.stripe.charges).toEqual([]);
    expect(b.mail).toEqual([]);
    await b.signIn();
    const shown = (await b.call("GET", "resources.get", { resource: "invoices", sourceId })) as Row;
    expect(shown.data?.data ?? shown, JSON.stringify(shown)).toMatchObject({
      paidBeforeRestore: "100.00",
    });

    // Typed in again: an invoice like any other, also when that payment is taken off later.
    const { sourceId: payment } = pay();
    deleteTypedResource(b.t.db, "payments", payment);
    expect(paidBeforeRestore(b.rows("invoices")[0] as never)).toBeNull();
  });

  it("never makes a charge again that the copy still has under way", async () => {
    const b = await business();
    b.template("2027-01-10");
    // Stripe took the charge, and its answer is on its way.
    let answer = () => {};
    b.stripe.slow = new Promise<void>((resolve) => (answer = resolve));
    vi.setSystemTime(new Date("2027-01-10T15:00:00Z"));
    const alarm = b.fire();
    while (!b.stripe.charges.length) await new Promise((resolve) => setImmediate(resolve));
    const goBack = await b.save(how);
    answer();
    await alarm;
    await b.pass(1);
    const mailed = b.toClient();
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    await b.pass(3);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.toClient()).toBe(mailed);
  });

  it("sends no email again that was still waiting to go out", async () => {
    const b = await business();
    const at = new Date().toISOString();
    b.t.db
      .insert(schema.notificationEmails)
      .values({
        dedupeKey: "payment_receipt:1",
        kind: "payment_receipt",
        recipient: "client",
        toEmail: "ap@example.com",
        subject: "Thanks",
        body: "Thanks",
        status: "pending",
        nextAttemptAt: at,
        createdAt: at,
        updatedAt: at,
      })
      .run();
    const goBack = await b.save(how);
    await b.pass(1);
    expect(b.toClient()).toBe(1);
    await goBack();
    await b.pass(1);
    expect(b.toClient()).toBe(1);
  });

  it("keeps an agreement signed that was signed since, and reminds nobody of it", async () => {
    const b = await business();
    b.agreement();
    b.t.db.update(schema.agreements).set({ contentHash: "h" }).run();
    const goBack = await b.save(how);
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    const at = new Date().toISOString();
    b.t.db.update(schema.agreementSigners).set({ status: "signed", signedAt: at }).run();
    b.t.db
      .update(schema.agreements)
      .set({
        status: "completed",
        completedAt: at,
        signedPdfKey: "signed.pdf",
        signedPdfHash: "h",
        onSignedResult: "done",
      } as never)
      .run();
    b.t.db
      .insert(schema.agreementEvents)
      .values({ agreementSourceId: "agr-1", action: "signed", createdAt: at } as never)
      .run();
    await goBack();
    await b.pass(5);
    expect(b.mail).toEqual([]);
    expect(b.t.db.select().from(schema.agreements).get()).toMatchObject({ status: "completed" });
    expect(b.t.db.select().from(schema.agreementSigners).get()).toMatchObject({ signedAt: at });
    expect(b.t.db.select().from(schema.agreementEvents).all()).toHaveLength(1);
  });

  it("waits for a charge under way before it starts", async () => {
    const b = await business();
    b.template("2027-01-10");
    const goBack = await b.save(how);
    let answer = () => {};
    b.stripe.slow = new Promise<void>((resolve) => (answer = resolve));
    vi.setSystemTime(new Date("2027-01-10T15:00:00Z"));
    const alarm = b.fire();
    while (!b.stripe.charges.length) await new Promise((resolve) => setImmediate(resolve));
    const restoring = goBack();
    setTimeout(answer, 50);
    await Promise.all([alarm, restoring]);
    await b.pass(3);
    expect(b.stripe.charges).toHaveLength(1);
    expect(dates(b)).toEqual([]);
  });

  it("lists what was entered since, for the owner to enter again", async () => {
    const b = await business();
    const { sourceId } = b.invoice();
    const goBack = await b.save(how);
    vi.setSystemTime(new Date("2027-01-12T15:00:00Z"));
    await b.signIn();
    const add = async (resource: string, payload: Row) => {
      const res = (await b.call("POST", "resources.create", { resource, body: payload })) as Row;
      expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
    };
    await add("clients", { organization: "Initech", email: "ap@initech.example.com" });
    await add("invoices", {
      clientSourceId: b.client.sourceId,
      createDate: "2027-01-12",
      lines: [{ name: "Design", qty: 1, unitCost: 250 }],
    });
    await add("payments", { invoiceSourceId: sourceId, amount: "100.00", type: "Check" });
    const before = (await b.call("GET", "backups.lost", {
      since: "2027-01-05T15:00:00.000Z",
    })) as Row;
    expect(before.data.lost, JSON.stringify(before)).toHaveLength(4);
    await goBack();
    const { lastRestore } = await b.backups();
    const { lost } = lastRestore as { lost: Row[] };
    expect(lost.sort((a, b) => a.kind.localeCompare(b.kind))).toMatchObject([
      { kind: "Client", name: "Initech", amount: null },
      { kind: "Invoice", name: "0000002 · Globex", amount: "250.00", currency: "USD" },
      { kind: "Item", name: "Design" },
      { kind: "Payment", name: "0000001 · Globex", amount: "100.00" },
    ]);
    expect(await b.call("POST", "backups.listDone")).toMatchObject({ ok: true });
    expect((await b.backups()).lastRestore).toBeNull();
  });

  it("bills hours and expenses once that were on an invoice since", async () => {
    const b = await business();
    b.template("2027-01-10", { unbilled: { time: true, expenses: true, format: "detailed" } });
    const { sourceId: project } = createTypedResource(b.t.db, "projects", {
      title: "Site",
      clientSourceId: b.client.sourceId,
      billingMethod: "project_rate",
      rate: 100,
    }) as Row;
    const work = (day: string) => {
      createTypedResource(b.t.db, "timeEntries", {
        projectSourceId: project,
        clientSourceId: b.client.sourceId,
        startedAt: `${day}T10:00:00Z`,
        duration: 7200,
        billable: true,
        isLogged: true,
      });
      createTypedResource(b.t.db, "expenses", {
        clientSourceId: b.client.sourceId,
        date: day,
        amount: "40.00",
        vendor: "Acme Print",
        billable: true,
      });
    };
    work("2027-01-04");
    const goBack = await b.save(how);
    await b.on("2027-01-10");
    expect(b.stripe.charges.at(-1)).toMatchObject({ amount: 34000 });
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    work("2027-01-20");
    await b.on("2027-02-10");
    // The new ones, not those the client paid for in January.
    expect(b.stripe.charges.map((c) => c.amount)).toEqual([34000, 34000]);
    await b.on("2027-03-10");
    expect(b.stripe.charges.at(-1)).toMatchObject({ amount: 10000 });
  });

  it("gives no credit again that went toward an invoice since", async () => {
    const b = await business();
    b.template("2027-01-10");
    const credit = createTypedResource(b.t.db, "creditNotes", {
      clientSourceId: b.client.sourceId,
      amount: 40,
      date: "2027-01-02",
    }) as Row;
    const goBack = await b.save(how);
    await b.on("2027-01-10");
    expect(b.stripe.charges.at(-1)).toMatchObject({ amount: 6000 });
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    await b.on("2027-02-10");
    expect(b.stripe.charges.at(-1)).toMatchObject({ amount: 10000 });

    // Entered again: from here on it's a credit like any other.
    const january = b.invoice({ createDate: "2027-01-10" });
    await executeResourceAction(b.t.db, "invoices", january.sourceId, "apply_credit", {
      creditNoteSourceId: credit.sourceId,
    });
    const { rawJson } = b.t.db.select().from(schema.creditNotes).get()!;
    expect(rawJson).not.toHaveProperty("used_before_restore");
  });

  it("still uses the part of a credit that nothing went out for", async () => {
    const b = await business();
    b.template("2027-01-10");
    const credit = createTypedResource(b.t.db, "creditNotes", {
      clientSourceId: b.client.sourceId,
      amount: 250,
      date: "2027-01-02",
    }) as Row;
    const goBack = await b.save(how);
    await b.on("2027-01-10");
    expect(b.stripe.charges).toEqual([]);
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    // 100 went toward January's invoice, which is gone: 150 is left, for February and half of March.
    await b.on("2027-02-10");
    expect(b.stripe.charges).toEqual([]);
    await b.on("2027-03-10");
    expect(b.stripe.charges).toMatchObject([{ amount: 5000 }]);
    await b.on("2027-04-10");
    expect(b.stripe.charges).toMatchObject([{ amount: 5000 }, { amount: 10000 }]);

    // January's invoice, entered again, still gets its own.
    const january = b.invoice({ createDate: "2027-01-10" });
    await executeResourceAction(b.t.db, "invoices", january.sourceId, "apply_credit", {
      creditNoteSourceId: credit.sourceId,
    });
    expect(b.t.db.select().from(schema.creditNotes).get()!.remainingAmount).toBe("0.00");
  });

  it("uses no more of an overpayment than was paid by then", async () => {
    const b = await business();
    const paid = b.invoice();
    for (const [amount, date] of [
      ["250.00", "2027-01-02"],
      ["100.00", "2027-02-01"],
    ])
      createTypedResource(b.t.db, "payments", {
        invoiceSourceId: paid.sourceId,
        amount,
        date,
        type: "Check",
      });
    b.template("2027-01-10");
    const goBack = await b.save(how);
    await b.on("2027-01-10");
    expect(b.stripe.charges).toEqual([]);
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    b.template("2027-01-20", { lines: [{ name: "Support", qty: 1, unitCost: 150 }] });
    // 150 by then, of which 100 went toward the invoice that's gone.
    await b.on("2027-01-20");
    expect(b.stripe.charges).toMatchObject([{ amount: 10000 }]);
  });

  it("bills hours and expenses that were only on a draft", async () => {
    const b = await business();
    b.template("2027-01-10", { unbilled: { time: true, expenses: true, format: "detailed" } });
    const { sourceId: project } = createTypedResource(b.t.db, "projects", {
      title: "Site",
      clientSourceId: b.client.sourceId,
      billingMethod: "project_rate",
      rate: 100,
    }) as Row;
    const hours = createTypedResource(b.t.db, "timeEntries", {
      projectSourceId: project,
      clientSourceId: b.client.sourceId,
      startedAt: "2027-01-04T10:00:00Z",
      duration: 7200,
      billable: true,
      isLogged: true,
    }) as Row;
    const print = createTypedResource(b.t.db, "expenses", {
      clientSourceId: b.client.sourceId,
      date: "2027-01-04",
      amount: "40.00",
      vendor: "Acme Print",
      billable: true,
    }) as Row;
    const goBack = await b.save(how);
    await executeResourceAction(b.t.db, "timeEntries", "all", "generate_invoice", {
      timeEntryIds: [hours.sourceId],
    });
    b.invoice({
      status: "draft",
      lines: [{ name: "Acme Print", qty: 1, unitCost: 40, expenseSourceId: print.sourceId }],
    });
    expect(b.rows("invoices").map((i) => i.displayStatus)).toEqual(["draft", "draft"]);
    expect(b.t.db.select().from(schema.timeEntries).get()!.billed).toBe(true);
    expect(b.rows("expenses")[0]!.status).toBe(2);
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await goBack();
    await b.on("2027-01-10");
    expect(b.stripe.charges).toMatchObject([{ amount: 34000 }]);
  });

  it("still bills what failed that night", async () => {
    const b = await business();
    b.template("2027-01-09");
    const goBack = await b.save(how);
    // Four in the morning: it was tried after midnight, and again after six.
    vi.setSystemTime(new Date("2027-01-10T09:00:00Z"));
    const failed = { issueDate: "2027-01-09", failedOn: "2027-01-10", message: "x" };
    b.t.sqlite
      .prepare(
        "UPDATE recurring_profiles SET raw_json = json_set(raw_json, '$.issue_error', json(?))",
      )
      .run(JSON.stringify(failed));
    await goBack();
    await b.pass(2);
    expect(b.rows("invoices")).toMatchObject([{ createDate: "2027-01-09" }]);
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("bills nothing that night for what was paused since", async () => {
    const b = await business();
    b.template("2027-01-10");
    createTypedResource(b.t.db, "retainers", {
      clientSourceId: b.client.sourceId,
      title: "Support",
      startDate: "2027-01-10",
      frequency: "Monthly",
      amount: 1500,
      sendEmail: true,
    });
    const goBack = await b.save(how);
    vi.setSystemTime(new Date("2027-01-08T15:00:00Z"));
    b.t.db.update(schema.recurringProfiles).set({ status: "Paused" }).run();
    b.t.db.update(schema.retainers).set({ status: "inactive" }).run();
    // Three in the morning on the day both would have billed.
    vi.setSystemTime(new Date("2027-01-10T08:00:00Z"));
    await goBack();
    await b.pass(2);
    expect(b.rows("invoices")).toEqual([]);
    expect(b.stripe.charges).toEqual([]);
  });

  it("sends no email about a credit that's gone", async () => {
    const b = await business();
    const goBack = await b.save(how);
    const at = new Date().toISOString();
    const credit = createTypedResource(b.t.db, "creditNotes", {
      clientSourceId: b.client.sourceId,
      amount: 40,
      date: "2027-01-05",
    }) as Row;
    b.t.db
      .insert(schema.notificationEmails)
      .values({
        dedupeKey: "credit:1",
        kind: "credit",
        recipient: "client",
        toEmail: "ap@example.com",
        subject: "Your credit",
        body: "Your credit",
        status: "pending",
        entityType: "credit_note",
        entitySourceId: credit.sourceId,
        nextAttemptAt: at,
        createdAt: at,
        updatedAt: at,
      })
      .run();
    await goBack();
    await b.pass(1);
    expect(b.toClient()).toBe(0);
  });

  it("books no online payment again that was booked since, and sends no second receipt", async () => {
    const b = await business();
    const { sourceId } = b.invoice();
    const checkout = { id: "cs_1", check_at: Date.parse("2027-01-07T15:00:00Z") };
    b.t.db
      .update(schema.invoices)
      .set({
        rawJson: sql`json_set(raw_json, '$.stripe_checkout', json(${JSON.stringify(checkout)}))`,
      })
      .run();
    b.stripe.session = {
      id: "cs_1",
      status: "complete",
      payment_status: "paid",
      amount_total: 10000,
      currency: "usd",
      payment_intent: "pi_checkout",
      metadata: { bosbooks_kind: "invoice", invoice_source_id: sourceId },
    };
    const goBack = await b.save(how);
    await b.on("2027-01-07");
    expect(b.rows("payments")).toHaveLength(1);
    const mailed = b.toClient();
    expect(mailed).toBe(1);

    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    await b.pass(2);
    expect(b.toClient()).toBe(mailed);
    expect(b.rows("payments")).toEqual([]);
    expect(paidBeforeRestore(b.rows("invoices")[0] as never)).toBe("100.00");
    // The owner enters it again.
    createTypedResource(b.t.db, "payments", {
      invoiceSourceId: sourceId,
      amount: "100.00",
      type: "Credit Card",
    });
    await b.pass(2);
    expect(b.rows("payments")).toHaveLength(1);
  });

  it("bills the next month when its date was changed by mistake since", async () => {
    const b = await business();
    const { sourceId } = b.template("2027-01-10");
    await b.on("2027-01-10");
    vi.setSystemTime(new Date("2027-01-12T15:00:00Z"));
    const goBack = await b.save(how);
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    updateTypedResource(b.t.db, "recurringProfiles", sourceId, { nextDate: "2027-03-10" });
    await goBack();
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(2);
  });

  it("bills no months that a template was paused for since", async () => {
    const b = await business();
    const { sourceId } = b.template("2027-01-10");
    const goBack = await b.save(how);
    updateTypedResource(b.t.db, "recurringProfiles", sourceId, { status: "Paused" });
    vi.setSystemTime(new Date("2027-01-28T15:00:00Z"));
    await goBack();
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("gives a new invoice no number a client has, whatever the numbers look like by then", async () => {
    const b = await business();
    b.invoice({ invoiceNumber: "DD-100" });
    const goBack = await b.save(how);
    vi.setSystemTime(new Date("2027-01-12T15:00:00Z"));
    b.invoice({ invoiceNumber: "DD-101" });
    deleteTypedResource(b.t.db, "invoices", b.invoice({ invoiceNumber: "DD-102" }).sourceId);
    b.invoice({ invoiceNumber: "DD-2027-001" });
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    expect(b.invoice()).toMatchObject({ invoiceNumber: "DD-103" });
  });

  it("still lists what's missing after a second restore, once and as it was last", async () => {
    const b = await business();
    const first = await b.save(how);
    vi.setSystemTime(new Date("2027-01-12T15:00:00Z"));
    await b.signIn();
    const body = { organization: "Initech", email: "ap@initech.example.com" };
    const made = (await b.call("POST", "resources.create", { resource: "clients", body })) as Row;
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await first();
    vi.setSystemTime(new Date("2027-01-14T15:00:00Z"));
    const second = await b.save(how);
    const globex = (organization: string) =>
      b.call("PUT", "resources.update", {
        resource: "clients",
        sourceId: b.client.sourceId,
        body: { organization },
      });
    vi.setSystemTime(new Date("2027-01-15T15:00:00Z"));
    expect(await globex("Globex One")).toMatchObject({ ok: true });
    await second();
    vi.setSystemTime(new Date("2027-01-16T15:00:00Z"));
    expect(await globex("Globex Two")).toMatchObject({ ok: true });
    await second();
    const { lost } = (await b.backups()).lastRestore as { lost: Row[] };
    expect(lost).toMatchObject([
      { sourceId: made.data.data?.sourceId ?? made.data.sourceId, name: "Initech", change: "new" },
      { sourceId: b.client.sourceId, name: "Globex Two", change: "changed" },
    ]);
  });
});

describe("books put back to a moment", { timeout: 60_000 }, () => {
  /** A client billed on January 10, and books from before that to go back to on January 13. */
  async function billed() {
    const b = await business();
    b.template("2027-01-10");
    const goBack = await b.save("a moment");
    await b.on("2027-01-10");
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    return { b, goBack };
  }

  it("still knows its restore points, and how to undo it", async () => {
    const { b, goBack } = await billed();
    await goBack();
    const { restorePoints, undoPointId } = await b.backups();
    expect(restorePoints[0]).toMatchObject({ id: undoPointId, kind: "undo" });
    await b.goBack({ id: undoPointId });
    await b.pass(2);
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("still knows what went out when it first went back too far, and then forward again", async () => {
    const b = await business();
    const tooFar = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    b.template("2027-01-10");
    const paid = b.invoice({ lateReminders: [{ enabled: true, delay: 1, when: "after" }] });
    const right = await b.save("a moment");
    await b.on("2027-01-10");
    createTypedResource(b.t.db, "payments", {
      invoiceSourceId: paid.sourceId,
      amount: "100.00",
      type: "Check",
    });
    const mailed = b.toClient();
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));

    await tooFar();
    expect(b.rows("invoices")).toEqual([]);
    await b.pass(1);
    await right();
    await b.pass(1);
    expect(b.rows("invoices")).toHaveLength(1);
    expect(paidBeforeRestore(b.rows("invoices")[0] as never)).toBe("100.00");
    await b.on("2027-02-01");
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.toClient()).toBe(mailed);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(2);
  });

  it("asks for the money again once the owner says an invoice wasn't paid after all", async () => {
    const b = await business();
    const { sourceId } = b.invoice({
      lateReminders: [{ enabled: true, delay: 1, when: "after" }],
    });
    const goBack = await b.save("a moment");
    createTypedResource(b.t.db, "payments", {
      invoiceSourceId: sourceId,
      amount: "100.00",
      type: "Check",
    });
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    await b.signIn();
    expect(await b.call("POST", "backups.notPaid", { invoiceSourceId: "999" })).toMatchObject({
      ok: true,
    });
    expect(paidBeforeRestore(b.rows("invoices")[0] as never)).toBe("100.00");
    expect(await b.call("POST", "backups.notPaid", { invoiceSourceId: sourceId })).toMatchObject({
      ok: true,
    });
    expect(paidBeforeRestore(b.rows("invoices")[0] as never)).toBeNull();
    await b.on("2027-02-01");
    expect(b.toClient()).toBe(1);
  });

  it("still knows which numbers clients have after going back twice", async () => {
    const { b, goBack } = await billed();
    await goBack();
    // These books say so themselves, and are what the next restore goes back to.
    const again = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-14T15:00:00Z"));
    await again();
    expect(b.rows("invoices")).toEqual([]);
    expect(b.invoice()).toMatchObject({ invoiceNumber: "0000002" });
  });

  it("gives no long number out twice", async () => {
    const b = await business();
    const number = (n: number) => `INV-2027010400000000${n}`;
    b.invoice({ invoiceNumber: number(1) });
    const goBack = await b.save("a moment");
    for (const n of [2, 3]) b.invoice({ invoiceNumber: number(n) });
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await goBack();
    expect(b.invoice()).toMatchObject({ invoiceNumber: number(4) });
  });

  it("lists a record that's there, but not as it was last, as changed", async () => {
    const b = await business();
    const start = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await b.signIn();
    const added = (await b.call("POST", "resources.create", {
      resource: "clients",
      body: { organization: "Initech", email: "ap@initech.example.com" },
    })) as Row;
    const { sourceId } = b.rows("clients").find((c) => c.organization === "Initech")!;
    expect(added).toMatchObject({ ok: true });
    const between = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-07T15:00:00Z"));
    const changed = (await b.call("PUT", "resources.update", {
      resource: "clients",
      sourceId,
      body: { organization: "Initech Example" },
    })) as Row;
    expect(changed, JSON.stringify(changed)).toMatchObject({ ok: true });
    vi.setSystemTime(new Date("2027-01-08T15:00:00Z"));
    const lost = async () => (await b.backups()).lastRestore.lost;
    await start();
    expect(await lost()).toMatchObject([{ name: "Initech Example", change: "new" }]);
    await between();
    expect(await lost()).toMatchObject([{ name: "Initech Example", change: "changed" }]);
  });

  it("lists what's gone from the point Cloudflare went back to, not from the moment asked for", async () => {
    const b = await business();
    await b.signIn();
    const add = async (organization: string) => {
      const res = (await b.call("POST", "resources.create", {
        resource: "clients",
        body: { organization, email: "ap@example.com" },
      })) as Row;
      expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
      return b.rows("clients").find((c) => c.organization === organization)!.sourceId as string;
    };
    const stays = await add("Hooli");
    // Cloudflare's last point before the moment.
    await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-05T15:03:00Z"));
    await add("Initech");
    vi.setSystemTime(new Date("2027-01-05T15:08:00Z"));
    const removed = await b.call("DELETE", "resources.delete", {
      resource: "clients",
      sourceId: stays,
    });
    expect(removed, JSON.stringify(removed)).toMatchObject({ ok: true });
    vi.setSystemTime(new Date("2027-01-05T15:20:00Z"));
    await b.goBack({ at: "2027-01-05T15:05:00.000Z" });
    const { lastRestore } = await b.backups();
    expect(lastRestore.lost).toMatchObject([
      { name: "Initech", change: "new" },
      { name: "Hooli", change: "deleted" },
    ]);
  });

  it("lists a record as deleted that these books have, also after going back too far first", async () => {
    const b = await business();
    const start = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await b.signIn();
    await b.call("POST", "resources.create", {
      resource: "clients",
      body: { organization: "Initech", email: "ap@initech.example.com" },
    });
    const { sourceId } = b.rows("clients").find((c) => c.organization === "Initech")!;
    const between = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-07T15:00:00Z"));
    await b.call("DELETE", "resources.delete", { resource: "clients", sourceId });
    vi.setSystemTime(new Date("2027-01-08T15:00:00Z"));
    await start();
    expect((await b.backups()).lastRestore).toBeNull();
    await between();
    expect((await b.backups()).lastRestore.lost).toMatchObject([
      { name: "Initech", change: "deleted" },
    ]);
  });

  it("lists each record as it was last, also when it goes back once more, further", async () => {
    const b = await business();
    await b.signIn();
    const call = async (method: string, op: string, input: Row) => {
      const res = (await b.call(method, op, { resource: "clients", ...input })) as Row;
      expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
    };
    const id = (name: string) =>
      b.rows("clients").find((c) => c.organization === name)!.sourceId as string;
    const add = (organization: string) =>
      call("POST", "resources.create", { body: { organization, email: "ap@example.com" } });
    await add("Hooli");
    const further = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await add("Initech");
    await add("Umbrella");
    // In the same millisecond as the restore point, and after it.
    const back = await b.save("a moment");
    await call("PUT", "resources.update", { sourceId: id("Umbrella"), body: { note: "Net 30" } });
    vi.setSystemTime(new Date("2027-01-07T15:00:00Z"));
    const [hooli, initech, umbrella] = [id("Hooli"), id("Initech"), id("Umbrella")];
    await call("PUT", "resources.update", {
      sourceId: initech,
      body: { organization: "Initech Example" },
    });
    await call("DELETE", "resources.delete", { sourceId: hooli });
    vi.setSystemTime(new Date("2027-01-08T15:00:00Z"));
    const lost = async () => (await b.backups()).lastRestore.lost;
    await back();
    expect(await lost()).toMatchObject([
      { name: "Umbrella", change: "changed" },
      { name: "Initech Example", change: "changed" },
      { name: "Hooli", change: "deleted" },
    ]);
    await b.signIn();
    await call("DELETE", "resources.delete", { sourceId: umbrella });
    vi.setSystemTime(new Date("2027-01-09T15:00:00Z"));
    await further();
    expect(await lost()).toMatchObject([
      { name: "Initech Example", change: "new" },
      { name: "Hooli", change: "deleted" },
    ]);
  });

  it("can still be undone when the earlier books were updated on the way back", async () => {
    const b = await business();
    b.t.sqlite.prepare("DELETE FROM schema_migrations WHERE id >= 73").run();
    const goBack = await b.save("a moment");
    await b.restart();
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await goBack();
    const { restorePoints, undoPointId } = await b.backups();
    expect(restorePoints.map((p: Row) => p.kind).toSorted()).toEqual(["undo", "update", "update"]);
    expect(restorePoints.find((p: Row) => p.kind === "undo").id).toBe(undoPointId);
  });

  it("isn't undone by a file that couldn't be restored", async () => {
    const { b, goBack } = await billed();
    await goBack();
    const { undoPointId } = await b.backups();
    const { data } = (await b.call("POST", "backups.authorize", {
      purpose: "restore",
      password: TEST_OWNER.password,
    })) as Row;
    const step = async (restore: Row) =>
      (await b.call("POST", "backups.restore", { grant: data.grant, restore })) as Row;
    const tables = [{ name: "clients", columns: ["source_id"], rows: 1 }];
    const started = await step({ step: "start", tables });
    // Its one row never arrived.
    const { restoreId } = started.data;
    expect(await step({ step: "commit", restoreId })).toMatchObject({ ok: false, status: 400 });
    expect((await b.backups()).undoPointId).toBe(undoPointId);
  });

  it("changes nothing before the directory has handed over the log", async () => {
    const { b, goBack } = await billed();
    b.directory.downAfter = "registerBusiness";
    await goBack();
    const add = () =>
      b.call("POST", "resources.create", {
        resource: "clients",
        body: { organization: "Initech", email: "ap@initech.example.com" },
      });
    expect(await add()).toMatchObject({ ok: false, status: 503 });
    b.directory.down = false;
    await b.signIn();
    expect(await add()).toMatchObject({ ok: true });
  });

  it("isn't started when the directory can't keep the log", async () => {
    const { b, goBack } = await billed();
    b.directory.down = true;
    await expect(goBack()).rejects.toThrow("Nothing was changed");
    b.directory.down = false;
    await b.restart();
    expect(b.rows("invoices")).toHaveLength(1);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(2);
  });

  it("sends nothing by itself until the directory has handed over the log", async () => {
    const { b, goBack } = await billed();
    const mailed = b.toClient();
    b.directory.downAfter = "keepRestore";
    await goBack();
    expect(b.directory.down).toBe(true);
    await b.fire();
    expect(b.rows("invoices")).toEqual([]);
    b.directory.down = false;
    await b.pass(1);
    expect(b.rows("invoices")).toEqual([]);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.toClient()).toBe(mailed);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(2);
  });

  it("writes no log into books that stayed as they were", async () => {
    const b = await business();
    const { sourceId } = b.invoice();
    const goBack = await b.save("a moment");
    const payment = createTypedResource(b.t.db, "payments", {
      invoiceSourceId: sourceId,
      amount: "100.00",
      type: "Check",
    }) as Row;
    b.recovery.broken = true;
    b.directory.downAfter = "keepRestore";
    await expect(goBack()).rejects.toThrow("Nothing was changed");
    b.directory.down = false;
    // The payment was a mistake, and is taken off since.
    deleteTypedResource(b.t.db, "payments", payment.sourceId);
    await b.restart();
    expect(paidBeforeRestore(b.rows("invoices")[0] as never)).toBeNull();
  });

  it("brings back these books when a file of another business was restored by mistake", async () => {
    const other = await business("2027-01-04T15:00:00Z", ELSE);
    other.template("2027-01-09");
    other.t.db.update(schema.recurringProfiles).set({ autoBill: false }).run();
    await other.on("2027-01-09");
    const wrong = await other.copy();

    const { b } = await billed();
    const { nextDate } = b.t.db.select().from(schema.recurringProfiles).get()!;
    const goBack = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-14T15:00:00Z"));
    await b.restoreCopy(wrong);
    await goBack();
    expect(b.t.db.select().from(schema.recurringProfiles).get()).toMatchObject({ nextDate });
    expect(b.waits()).toBe(false);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(2);
  });

  it.each([
    ["someone else's", ELSE],
    ["the owner's own, from another install", TEST_OWNER],
  ])("signs in again after undoing the restore of a file that's %s", async (_whose, owner) => {
    const wrong = await (await business("2027-01-04T15:00:00Z", owner)).copy();
    const b = await business();
    await b.restoreCopy(wrong);
    // And back and forth: each undo can be undone.
    for (const restores of [1, 2, 3]) {
      const { undoPointId } = await b.backups();
      expect(undoPointId, `restore ${restores}`).toEqual(expect.any(Number));
      await b.goBack({ id: undoPointId });
      expect((await b.signIn()).status, `restore ${restores}`).toBe(200);
    }
    expect(b.rows("clients")).toHaveLength(1);
  });

  it("signs in again at a moment before the wrong file", async () => {
    const wrong = await (await business("2027-01-04T15:00:00Z", ELSE)).copy();
    const b = await business();
    const goBack = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await b.restoreCopy(wrong);
    await goBack();
    expect((await b.signIn()).status).toBe(200);
    expect(b.rows("clients")).toHaveLength(1);
    // Nobody from the wrong file stays behind.
    expect(b.t.directory.service.findUserByEmail(ELSE.email)).toBeNull();
  });

  it("lets the owner of two businesses back in after undoing the wrong file", async () => {
    const wrong = await (await business("2027-01-04T15:00:00Z", ELSE)).copy();
    const b = await business();
    const { service, sqlite } = b.t.directory;
    const other = service.createBusiness("Example Studio");
    const { userId } = service.findUserByEmail(TEST_OWNER.email)!;
    sqlite
      .prepare(
        "INSERT INTO business_memberships (user_id, business_id, status, created_at) VALUES (?, ?, 'active', ?)",
      )
      .run(userId, other.businessId, new Date().toISOString());
    await b.restoreCopy(wrong);
    await b.goBack({ id: (await b.backups()).undoPointId });
    expect((await b.signIn()).status).toBe(200);
    expect((await b.backups()).undoPointId).toEqual(expect.any(Number));
  });

  it("keeps a password that changed since, when the books go back to someone who left", async () => {
    const b = await business();
    const { service } = b.t.directory;
    const { businessId } = await b.t.services.identity.registration();
    const pat = createTeamMemberRecord(
      b.t.db,
      { firstName: "Pat", email: "pat@example.com", role: "admin" },
      { status: "Active" },
    ).userSourceId;
    const profile = { name: "Pat", email: "pat@example.com", roleLabel: null };
    service.setPassword(businessId, pat, profile, "Pats-password-1", { revokeSessions: false });
    const goBack = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await goBack();

    service.removeMember(businessId, pat, { deleted: true });
    const jane = service.findUserByEmail(TEST_OWNER.email)!.userId;
    const janes = { name: "Jane", email: TEST_OWNER.email, roleLabel: null };
    service.setPassword(businessId, jane, janes, "A-changed-password-2", { revokeSessions: false });
    const cookie = async () => (await b.signIn("A-changed-password-2")).status;
    expect(await cookie()).toBe(200);
    const undone = (await b.call("GET", "backups.status")) as Row;
    const res = (await b.call("POST", "backups.restorePoint", {
      id: undone.data.undoPointId,
      password: "A-changed-password-2",
    })) as Row;
    expect(res.ok, JSON.stringify(res)).toBe(true);
    await b.restart();
    expect(await cookie()).toBe(200);
    expect((await b.signIn()).status).toBe(401);
  });

  /** Pat and Lee work here too, each with a password and an access token. */
  async function team() {
    const b = await business();
    const { service } = b.t.directory;
    const { businessId } = await b.t.services.identity.registration();
    const join = (firstName: string) => {
      const email = `${firstName.toLowerCase()}@example.com`;
      const id = createTeamMemberRecord(
        b.t.db,
        { firstName, email, role: "admin" },
        { status: "Active" },
      ).userSourceId;
      const profile = { name: firstName, email, roleLabel: null };
      const setPassword = (password: string) =>
        service.setPassword(businessId, id, profile, password, { revokeSessions: false });
      setPassword(`${firstName}s-password-1`);
      const token = () => service.createApiToken(businessId, id, { name: "Script" });
      return { id, email, setPassword, token };
    };
    const login = async (email: string, password: string) =>
      (await b.t.request("POST", "/api/auth/login", { email, password })).status;
    const works = async (token: string) => {
      const authorization = `Bearer ${token}`;
      const url = "https://books.example.com/api/clients";
      return (await service.authenticate(businessId, { url, authorization } as never)).principal
        ? "works"
        : "refused";
    };
    const [pat, lee] = [join("Pat"), join("Lee")];
    return { b, service, businessId, pat, lee, login, works };
  }

  it("keeps what changed about sign-ins since, when it goes back past a restored file", async () => {
    const { b, service, businessId, pat, lee, login, works } = await team();
    const [pats, lees] = [pat.token(), lee.token()];
    await b.save("a moment");
    const at = new Date().toISOString();
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await b.restoreCopy(await b.copy());
    expect(await login(pat.email, "Pats-password-1")).toBe(200);
    expect(await works(pats.token)).toBe("works");

    // Pat is fired, Lee's token leaked, and the owner has a new password.
    service.removeMember(businessId, pat.id, { deleted: true });
    service.revokeApiToken(businessId, lee.id, lees.record.id);
    const jane = service.findUserByEmail(TEST_OWNER.email)!.userId;
    const janes = { name: "Jane", email: TEST_OWNER.email, roleLabel: null };
    const changed = "A-changed-password-2";
    service.setPassword(businessId, jane, janes, changed, { revokeSessions: false });

    await b.goBack({ at }, changed);
    for (const _undo of [1, 2]) {
      expect(await login(pat.email, "Pats-password-1")).toBe(401);
      expect(await works(pats.token)).toBe("refused");
      expect(await works(lees.token)).toBe("refused");
      expect(await login(lee.email, "Lees-password-1")).toBe(200);
      expect(await login(TEST_OWNER.email, changed)).toBe(200);
      expect(await login(TEST_OWNER.email, TEST_OWNER.password)).toBe(401);
      await b.signIn(changed);
      const { data } = (await b.call("GET", "backups.status")) as Row;
      await b.goBack({ id: data.undoPointId }, changed);
    }
  });

  it("takes back what a restored file changed about sign-ins", async () => {
    const { b, service, businessId, pat, lee, login, works } = await team();
    const old = lee.token();
    const goBack = await b.save("a moment");
    const copy = await b.copy();
    const statusOf = (id: string) =>
      (
        b.t.directory.sqlite
          .prepare("SELECT status FROM business_memberships WHERE user_id = ?")
          .get(id) as Row
      ).status;
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    // Not in the file: Pat is suspended, Lee has another password and another token.
    service.cutAccess(businessId, pat.id);
    lee.setPassword("Lees-password-2");
    service.revokeApiToken(businessId, lee.id, old.record.id);
    const recent = lee.token();
    await b.restoreCopy(copy);
    expect(await login(pat.email, "Pats-password-1")).toBe(200);
    expect(await login(lee.email, "Lees-password-1")).toBe(200);
    expect([await works(old.token), await works(recent.token)]).toEqual(["works", "refused"]);

    await goBack();
    // Who's suspended is up to the books, and Pat isn't in these.
    expect(statusOf(pat.id)).toBe("active");
    expect(await login(lee.email, "Lees-password-1")).toBe(401);
    expect(await login(lee.email, "Lees-password-2")).toBe(200);
    expect([await works(old.token), await works(recent.token)]).toEqual(["refused", "works"]);
  });

  it("gives everyone their sign-in back, also when one's address is someone else's by now", async () => {
    const wrong = await (await business("2027-01-04T15:00:00Z", ELSE)).copy();
    const { b, service, businessId, pat, lee, login, works } = await team();
    const other = service.createBusiness("Example Studio").businessId;
    const { sqlite } = b.t.directory;
    // Lee works for both.
    sqlite
      .prepare(
        "INSERT INTO business_memberships (user_id, business_id, status, created_at) VALUES (?, ?, 'active', ?)",
      )
      .run(lee.id, other, new Date().toISOString());
    const lees = lee.token();
    sqlite
      .prepare("INSERT INTO oidc_links (issuer, subject, user_id, created_at) VALUES (?, ?, ?, ?)")
      .run("https://sso.example.com", "pat", pat.id, new Date().toISOString());
    await b.restoreCopy(wrong);
    expect(await works(lees.token)).toBe("refused");
    const namesake = { name: "Pat", email: pat.email, roleLabel: null };
    service.setPassword(other, "user-namesake", namesake, "Another-password-1", {
      revokeSessions: false,
    });

    await b.goBack({ id: (await b.backups()).undoPointId });
    expect((await b.signIn()).status).toBe(200);
    expect(await login(lee.email, "Lees-password-1")).toBe(200);
    expect(await works(lees.token)).toBe("works");
    expect(service.findUserByEmail(pat.email)!.userId).toBe("user-namesake");
    expect(await works(lees.token)).toBe("works");
    expect(businessId).not.toBe(other);
  });

  it("lets nobody back in who was removed after the last of two restored files", async () => {
    const wrong = await (await business("2027-01-04T15:00:00Z", ELSE)).copy();
    const { b, service, businessId, pat, lee, login } = await team();
    const { sqlite } = b.t.directory;
    const secondFactor = () =>
      sqlite.prepare("SELECT 1 FROM auth_two_factor WHERE user_id = ?").get(lee.id);
    sqlite
      .prepare(
        "INSERT INTO auth_two_factor (id, secret, backup_codes, user_id) VALUES (?, ?, ?, ?)",
      )
      .run("tf-lee", "secret", "codes", lee.id);
    sqlite.prepare("UPDATE auth_user SET two_factor_enabled = 1 WHERE id = ?").run(lee.id);
    const own = await b.copy();
    const goBack = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    // The wrong file, and then the right one.
    await b.restoreCopy(wrong);
    await b.restoreCopy(own);
    expect(await login(pat.email, "Pats-password-1")).toBe(200);
    expect(secondFactor()).toBeTruthy();
    service.removeMember(businessId, pat.id, { deleted: true });
    sqlite.prepare("DELETE FROM auth_two_factor WHERE user_id = ?").run(lee.id);
    sqlite.prepare("UPDATE auth_user SET two_factor_enabled = 0 WHERE id = ?").run(lee.id);

    await goBack();
    expect(await login(pat.email, "Pats-password-1")).toBe(401);
    expect(secondFactor()).toBeUndefined();
    expect(await login(lee.email, "Lees-password-1")).toBe(200);
  });

  it("invites someone again who was deleted since: their login is gone", async () => {
    const { b, service, businessId, pat, lee, login } = await team();
    expect(await login(lee.email, "Lees-password-1")).toBe(200);
    expect(await login(pat.email, "Pats-password-1")).toBe(200);
    // Has a login from another business, and joined from the business menu.
    const email = "noa@example.com";
    const noa = createTeamMemberRecord(b.t.db, { firstName: "Noa", email }).userSourceId;
    const theirs = { name: "Noa", email, roleLabel: null };
    for (const biz of [service.createBusiness("Example Studio").businessId, businessId])
      service.ensureMember(biz, noa, theirs);
    activateInvitedMember(b.t.db, noa);
    const member = (id = lee.id) =>
      listTeamMembers(b.t.db).find((m) => m.userSourceId === id) as unknown as Row;
    const { sourceId } = member();
    await b.signIn();
    const setStatus = async (id: string, status: string) =>
      expect(
        await b.call("PUT", "team.update", { sourceId: member(id).sourceId, body: { status } }),
      ).toMatchObject({ ok: true });
    await setStatus(pat.id, "Suspended");
    await b.save("a moment");
    const at = new Date().toISOString();
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await b.signIn();
    for (const id of [lee.id, pat.id, noa])
      expect(
        await b.call("DELETE", "team.remove", { sourceId: member(id).sourceId }),
      ).toMatchObject({ ok: true });
    vi.setSystemTime(new Date("2027-01-07T15:00:00Z"));
    await b.goBack({ at });
    expect(member()).toMatchObject({ status: "Invited", hasPassword: false });
    expect(member(noa)).toMatchObject({ status: "Invited" });
    expect(member(pat.id)).toMatchObject({ status: "Suspended" });
    await b.signIn();
    await setStatus(pat.id, "Active");
    expect(member(pat.id)).toMatchObject({ status: "Invited" });
    expect(await login(lee.email, "Lees-password-1")).toBe(401);

    await b.signIn();
    // Without email the owner gets the link.
    configureEmailBinding(null);
    const invited = (await b.call("POST", "team.invite", { sourceId, body: {} })) as Row;
    expect(invited, JSON.stringify(invited)).toMatchObject({ ok: true });
    const token = new URL(invited.data.inviteUrl).searchParams.get("reset");
    const password = "Lees-password-2";
    const set = await b.t.request("POST", "/api/auth/reset-password", { token, password });
    expect(set.status, JSON.stringify(set)).toBe(200);
    expect(await login(lee.email, password)).toBe(200);
    expect(member()).toMatchObject({ status: "Active" });

    // Going forward again: deleted, as they were.
    const { undoPointId } = await b.backups();
    await b.goBack({ id: undoPointId });
    expect(member()).toMatchObject({ status: "Deleted" });
    expect(await login(lee.email, password)).toBe(403);
  });

  it("gives everyone their sign-in back, also when they were added again by hand meanwhile", async () => {
    const wrong = await (await business("2027-01-04T15:00:00Z", ELSE)).copy();
    const { b, service, businessId, pat, lee, login, works } = await team();
    const { sqlite } = b.t.directory;
    const other = service.createBusiness("Example Studio").businessId;
    const join = sqlite.prepare(
      "INSERT INTO business_memberships (user_id, business_id, status, created_at) VALUES (?, ?, 'active', ?)",
    );
    for (const { id } of [pat, lee]) join.run(id, other, new Date().toISOString());
    const pats = pat.token();
    await b.restoreCopy(wrong);
    // In the wrong books someone new gets the owner's address, and Lee is invited.
    const profile = { name: "Jane", email: TEST_OWNER.email, roleLabel: null };
    service.setPassword(businessId, "user-again", profile, "Another-password-1", {
      revokeSessions: false,
    });
    service.inviteMember(businessId, lee.id, null);
    // The other business lets Pat go, who has no login at all then.
    service.removeMember(other, pat.id, { deleted: true });

    await b.goBack({ id: (await b.backups()).undoPointId });
    expect((await b.signIn()).status).toBe(200);
    expect(service.findUserByEmail(TEST_OWNER.email)!.userId).not.toBe("user-again");
    expect(await login(lee.email, "Lees-password-1")).toBe(200);
    expect(await works(pats.token)).toBe("refused");
  });

  it.each(["a file of other books", "nothing"])(
    "lets someone in again who joined later, once the books went back too far and forward again, with %s restored in between",
    async (between) => {
      const wrong = await (await business("2027-01-04T15:00:00Z", ELSE)).copy();
      const { b, service, businessId, pat, login, works } = await team();
      const tooFar = await b.save("a moment");
      vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
      const { userSourceId } = createTeamMemberRecord(
        b.t.db,
        { firstName: "Kim", email: "kim@example.com", role: "admin" },
        { status: "Active" },
      );
      const kim = { name: "Kim", email: "kim@example.com", roleLabel: "Owner" };
      service.setPassword(businessId, userSourceId, kim, "Kims-password-1", {
        revokeSessions: false,
      });
      const { token } = service.createApiToken(businessId, userSourceId, { name: "Script" });
      const right = await b.save("a moment");
      vi.setSystemTime(new Date("2027-01-07T15:00:00Z"));
      if (between !== "nothing") await b.restoreCopy(wrong);
      vi.setSystemTime(new Date("2027-01-08T15:00:00Z"));
      await tooFar();
      // The books don't know Kim, so the directory doesn't count on them either.
      expect(service.membershipStatus(businessId, userSourceId)).toBe("inactive");
      expect(await works(token)).toBe("refused");
      vi.setSystemTime(new Date("2027-01-09T15:00:00Z"));
      await right();
      expect(await works(token)).toBe("works");
      expect(await login(kim.email, "Kims-password-1")).toBe(200);
      expect(await login(pat.email, "Pats-password-1")).toBe(200);
      // Back again, and invited: that's not in before they accept.
      await tooFar();
      service.inviteMember(businessId, userSourceId, null);
      expect(await works(token)).toBe("refused");
    },
  );

  it("doesn't let someone back in who had the owner's address in the wrong books, and works elsewhere too", async () => {
    const wrong = await (await business("2027-01-04T15:00:00Z", ELSE)).copy();
    const { b, service, businessId, works } = await team();
    const { sqlite } = b.t.directory;
    const other = service.createBusiness("Example Studio").businessId;
    await b.restoreCopy(wrong);
    const profile = { name: "Jane", email: TEST_OWNER.email, roleLabel: null };
    service.setPassword(businessId, "user-again", profile, "Another-password-1", {
      revokeSessions: false,
    });
    sqlite
      .prepare(
        "INSERT INTO business_memberships (user_id, business_id, status, created_at) VALUES (?, ?, 'active', ?)",
      )
      .run("user-again", other, new Date().toISOString());
    const { token } = service.createApiToken(businessId, "user-again", { name: "Script" });
    await b.goBack({ id: (await b.backups()).undoPointId });
    expect(service.membershipStatus(businessId, "user-again")).not.toBe("active");
    expect(await works(token)).toBe("refused");
  });

  it("asks nobody for a second factor they never finished setting up", async () => {
    const wrong = await (await business("2027-01-04T15:00:00Z", ELSE)).copy();
    const { b, lee } = await team();
    const { sqlite } = b.t.directory;
    sqlite
      .prepare(
        "INSERT INTO auth_two_factor (id, secret, backup_codes, user_id) VALUES (?, ?, ?, ?)",
      )
      .run("tf-lee", "secret", "codes", lee.id);
    await b.restoreCopy(wrong);
    await b.goBack({ id: (await b.backups()).undoPointId });
    const { json } = await b.t.request("POST", "/api/auth/login", {
      email: lee.email,
      password: "Lees-password-1",
    });
    expect(json).toMatchObject({ ok: true });
    expect(json).not.toMatchObject({ twoFactorRequired: true });
  });

  it("bills nothing again when it goes back past a file of another business", async () => {
    const other = await business("2027-01-04T15:00:00Z", ELSE);
    other.template("2027-01-10");
    const wrong = await other.copy();

    // Back to before January 10, which only the books before the wrong file know about.
    const { b, goBack } = await billed();
    await b.restoreCopy(wrong);
    vi.setSystemTime(new Date("2027-01-14T15:00:00Z"));
    await goBack();
    expect(b.waits()).toBe(false);
    await b.pass(2);
    expect(b.stripe.charges).toHaveLength(1);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(2);
  });
});

describe("a backup file from before books had a name", { timeout: 60_000 }, () => {
  const nameless = ({ sql }: { sql: string }) => {
    const lines = sql.split("\n").filter((line) => !line.includes("books_of"));
    expect(lines.length).toBeLessThan(sql.split("\n").length);
    return { sql: lines.join("\n") };
  };

  it("is known by its newest change", async () => {
    const b = await business();
    b.template("2027-01-10");
    const copy = nameless(await b.copy());
    await b.on("2027-01-10");
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await b.restoreCopy(copy);
    expect(await b.backups()).toMatchObject({ billingWaits: false });
    await b.pass(2);
    expect(b.stripe.charges).toHaveLength(1);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(2);
  });

  it("waits for the owner when these books never had that", async () => {
    const old = await business("2027-01-04T15:00:00Z");
    old.template("2027-01-10");
    const copy = nameless(await old.copy());
    const b = await business();
    await b.restoreCopy(copy);
    await b.on("2027-01-10");
    expect(await b.backups()).toMatchObject({ billingWaits: true });
    expect(b.stripe.charges).toEqual([]);
  });
});

describe("a backup file of books from elsewhere", { timeout: 60_000 }, () => {
  it("bills nobody by itself until the owner turns that on", async () => {
    const old = await business("2027-01-04T15:00:00Z");
    old.template("2027-01-10");
    old.invoice({ lateReminders: [{ enabled: true, delay: 1, when: "after" }] });
    old.declined(Date.parse("2027-01-15T15:00:00Z"));
    const copy = await old.copy();

    const b = await business();
    vi.setSystemTime(new Date("2027-01-13T15:00:00Z"));
    await b.restoreCopy(copy);
    expect(await b.backups()).toMatchObject({ billingWaits: true });
    await b.on("2027-01-20");
    await b.on("2027-02-01");
    await b.restart();
    await b.fire();
    expect(b.stripe.charges).toEqual([]);
    expect(b.toClient()).toBe(0);
    expect(b.rows("invoices")).toHaveLength(2);

    await b.signIn();
    expect(await b.call("POST", "backups.startBilling")).toMatchObject({ ok: true });
    expect(await b.backups()).toMatchObject({ billingWaits: false });
    // What came due in between isn't sent after all.
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
    expect(b.toClient()).toBe(0);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(1);
  });

  /** Books from an old install, which billed on January 10 after they were saved, on this one. */
  async function moved(savedAt = "2027-01-05T15:00:00Z") {
    const old = await business("2027-01-04T15:00:00Z");
    old.template("2027-01-10");
    old.invoice({
      dueDate: "2027-01-09",
      lateReminders: [{ enabled: true, delay: 1, when: "after" }],
    });
    vi.setSystemTime(new Date(savedAt));
    old.t.db
      .update(schema.appEvents)
      .set({ receivedAt: new Date(savedAt).toISOString() })
      .run();
    const copy = await old.copy();
    const b = await business();
    vi.setSystemTime(new Date(Math.max(Date.parse(savedAt), Date.parse("2027-01-10T16:00:00Z"))));
    await b.restoreCopy(copy);
    const startBilling = async () => {
      await b.signIn();
      expect(await b.call("POST", "backups.startBilling")).toMatchObject({ ok: true });
    };
    return { b, copy, startBilling };
  }

  it("bills nothing that was due when the file was made, also when that's turned on the same day", async () => {
    // The file is from after that morning, before its background work ran.
    const { b, startBilling } = await moved("2027-01-10T15:00:00Z");
    await startBilling();
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
    expect(b.toClient()).toBe(0);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("bills nothing for the day it's turned on, however early that is", async () => {
    // Four in the morning. The old install may have billed February's right after midnight.
    const { b, startBilling } = await moved();
    vi.setSystemTime(new Date("2027-02-10T09:00:00Z"));
    await startBilling();
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
    await b.on("2027-03-10");
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("waits again when the same file is restored again", async () => {
    const { b, copy, startBilling } = await moved();
    await startBilling();
    await b.pass(1);
    await b.restoreCopy(copy);
    expect(b.waits()).toBe(true);
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
  });

  it("bills nothing old when these books go back to while it waited", async () => {
    const { b, startBilling } = await moved();
    const goBack = await b.save("a moment");
    vi.setSystemTime(new Date("2027-01-11T15:00:00Z"));
    await startBilling();
    await b.pass(1);
    await goBack();
    await b.pass(2);
    expect(b.waits()).toBe(false);
    expect(b.stripe.charges).toEqual([]);
    expect(b.toClient()).toBe(0);
    await b.on("2027-02-10");
    expect(b.stripe.charges).toHaveLength(1);
  });
});
