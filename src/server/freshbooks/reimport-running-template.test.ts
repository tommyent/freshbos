// Importing from FreshBooks again with "Overwrite records imported earlier": a recurring template
// that has made invoices in Freshbos is left as it is, as FreshBooks' copy knows nothing of them. One
// that never issued here is overwritten like any other record. The import job against the fake
// FreshBooks, then the scheduler. Fictional data only.
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { addMonths, runProfile, runRecurringStep } from "../recurring/recurring";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createFakeFreshBooks } from "./fake-freshbooks";
import { runImportStep } from "./import-job";
import type { JobProgress } from "./import-job";

const CLIENT_ID = "fb-client-id-e2e";
const CLIENT_SECRET = "fb-client-secret-e2e";
const TEMPLATE = "41002";
const YEAR_END = "2031-12-31";

let t: ReturnType<typeof createTestApp>;
afterEach(() => {
  t.close();
  configureEmailBinding(null);
});

/**
 * A monthly FreshBooks template that ends after `total` invoices (0: never), 3 of them already
 * issued there. It is imported, then switched on in Freshbos from January 31.
 */
async function runningTemplate(total: number) {
  const fb = createFakeFreshBooks({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  t = createTestApp(
    { production: true, vars: { SETTINGS_ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef" } },
    { fetch: fb.fetch, scheduleAlarm: () => {} },
  );
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const inFreshBooks = fb.state.data.invoiceProfiles.find((p) => String(p.id) === TEMPLATE)!;
  Object.assign(inFreshBooks, { frequency: "m", numberRecurring: total, occurrences_to_date: 3 });
  const connect = await t.request("POST", "/api/import/freshbooks/connect", {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
  const state = new URL(connect.json.authorizeUrl).searchParams.get("state")!;
  fb.state.codes.add("good-code");
  await t.request(
    "GET",
    `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
  );
  let now = Date.now();
  /** Runs an import to its end; what its summary says about templates. */
  const importNow = async (mode: "merge" | "refresh") => {
    const start = await t.request("POST", "/api/import/freshbooks/start", { mode });
    expect(start.status, JSON.stringify(start.json)).toBe(202);
    for (;;) {
      const { nextRunAt } = await runImportStep({
        sqlite: t.sqlite,
        storage: t.storage,
        fetch: fb.fetch,
        now: () => now,
        db: t.db,
      });
      if (nextRunAt === null) break;
      now = Math.max(now, nextRunAt);
    }
    const { job } = (await t.request("GET", "/api/import/freshbooks")).json;
    expect(job.status).toBe("completed");
    return (job.progress as JobProgress).resources.find((r) => r.id === "invoiceProfiles")!;
  };
  const update = async (body: Record<string, unknown>) => {
    const res = await t.request("PUT", `/api/resources/recurringProfiles/${TEMPLATE}`, body);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  };
  const template = () =>
    t.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, TEMPLATE))
      .get()!;
  /** The scheduler on `today`: the issue dates it made invoices for. */
  const schedule = async (today: string) => {
    if (template().status?.toLowerCase() !== "active") return [];
    return (await runProfile({ db: t.db, sqlite: t.sqlite }, template(), { today }))
      .filter((r) => r.invoiceSourceId)
      .map((r) => r.issueDate);
  };
  await importNow("merge");
  await update({ status: "Active", nextDate: "2031-01-31", sendEmail: false });
  expect(template()).toMatchObject({ occurrences: 3, totalOccurrences: total });
  return { fb, inFreshBooks, importNow, update, template, schedule };
}

describe("overwriting imported records when a template has issued in Freshbos", () => {
  it("keeps the count, so the client isn't billed past the template's limit", async () => {
    const s = await runningTemplate(6);
    await s.schedule("2031-01-31");
    expect(s.template().occurrences).toBe(4);
    await s.importNow("refresh");
    // Three were issued in FreshBooks and one here, so two are left.
    expect(await s.schedule(YEAR_END)).toEqual(["2031-02-28", "2031-03-31"]);
    expect(s.template()).toMatchObject({ status: "completed", occurrences: 6 });
  });

  it("keeps the day of the month it bills on", async () => {
    const s = await runningTemplate(0);
    await s.schedule("2031-01-31");
    await s.importNow("refresh");
    expect(await s.schedule("2031-03-31")).toEqual(["2031-02-28", "2031-03-31"]);
    expect(s.template().nextDate).toBe("2031-04-30");
  });

  it("changes nothing on one that is paused now", async () => {
    const s = await runningTemplate(6);
    await s.schedule("2031-01-31");
    await s.update({ status: "Paused", notes: "Changed in Freshbos" });
    const before = s.template();
    expect(before).toMatchObject({ status: "Paused", occurrences: 4, nextDate: "2031-02-28" });
    await s.importNow("refresh");
    expect(s.template()).toEqual(before);
  });

  it("says in the import summary how many were left alone", async () => {
    const s = await runningTemplate(6);
    await s.schedule("2031-01-31");
    const summary = await s.importNow("refresh");
    expect(summary.inUse).toBe(1);
    expect(summary.notImported).toEqual([
      {
        reason: "in_use",
        message: expect.stringContaining("Already made invoices in Freshbos"),
        count: 1,
        ids: [TEMPLATE],
      },
    ]);
    expect(summary.imported).toBe(summary.fetched - 1);
  });
});

it("overwriting while the scheduler is emailing keeps the template it is on, and bills the next from the new copy", async () => {
  const s = await runningTemplate(6);
  const today = new Date().toISOString().slice(0, 10);
  // The template after it in the list: due too, and never issued here.
  const waiting = "41003";
  const all = () => t.db.select().from(schema.recurringProfiles).all();
  const one = (id: string) => all().find((p) => p.sourceId === id)!;
  t.db.update(schema.recurringProfiles).set({ status: "Paused" }).run();
  for (const [id, sendEmail] of [
    [TEMPLATE, true],
    [waiting, false],
  ] as const)
    t.db
      .update(schema.recurringProfiles)
      .set({ status: "Active", nextDate: today, frequency: "m", sendEmail, autoBill: false })
      .where(eq(schema.recurringProfiles.sourceId, id))
      .run();
  writeSettingsSection(t.db, "emails", {
    provider: "cloudflare",
    smtpFrom: "billing@example.com",
  });
  Object.assign(s.inFreshBooks, { occurrences_to_date: 2, description: "FreshBooks' copy" });
  Object.assign(
    s.fb.state.data.invoiceProfiles.find((p) => String(p.id) === waiting)!,
    {
      occurrences_to_date: 7,
      send_email: false,
      description: "FreshBooks' copy",
    },
  );
  // The import runs from start to end while the first template's invoice is being emailed.
  let sends = 0;
  configureEmailBinding({
    send: async () => {
      sends += 1;
      await s.importNow("refresh");
      return { messageId: "<m@example.com>" };
    },
  });
  await runRecurringStep({ db: t.db, sqlite: t.sqlite, recordEvent: () => {} });
  expect(sends).toBe(1);
  expect(one(TEMPLATE)).toMatchObject({ occurrences: 4, nextDate: addMonths(today, 1) });
  expect(one(TEMPLATE).description).not.toBe("FreshBooks' copy");
  expect(one(waiting)).toMatchObject({
    occurrences: 8,
    // Yearly in FreshBooks.
    nextDate: addMonths(today, 12),
    description: "FreshBooks' copy",
  });
});

it("overwrites a template that never issued in Freshbos", async () => {
  const s = await runningTemplate(6);
  Object.assign(s.inFreshBooks, { numberRecurring: 12, occurrences_to_date: 5 });
  const summary = await s.importNow("refresh");
  expect(s.template()).toMatchObject({ occurrences: 5, totalOccurrences: 12 });
  expect(summary.inUse).toBeUndefined();
  expect(summary.imported).toBe(summary.fetched);
});

// Freshbos gives its own templates the highest id + 1, which FreshBooks can give to a new one later.
it.each(["merge", "refresh"] as const)(
  "keeps a template made in Freshbos when FreshBooks has another with its id (%s)",
  async (mode) => {
    const s = await runningTemplate(6);
    const made = await t.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId: s.template().clientSourceId,
      frequency: "m",
      amount: "75.00",
      description: "Made in Freshbos",
      nextDate: "2031-01-31",
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const templates = () => t.db.select().from(schema.recurringProfiles).all();
    const before = templates().find((p) => p.description === "Made in Freshbos")!;
    const id = Number(before.sourceId);
    s.fb.state.data.invoiceProfiles.push({
      ...s.inFreshBooks,
      id,
      profileid: id,
      description: "Made in FreshBooks",
    });
    const summary = await s.importNow(mode);
    expect(templates().find((p) => p.sourceId === before.sourceId)).toEqual(before);
    expect(summary.notImported).toEqual([
      expect.objectContaining({ reason: "conflict", count: 1, ids: [before.sourceId] }),
    ]);
  },
);
