// Switching from FreshBooks gradually (#1591): an invoice made in BosBooks, then a FreshBooks
// recurring invoice that goes out with the same number. A later import keeps both (FreshBooks
// records are matched by their FreshBooks id, never by number), says so in the import summary, and
// either number can then be changed. Its FreshBooks payment stays on the FreshBooks invoice. The
// import job against the fake FreshBooks. Fictional data only.
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createFakeFreshBooks } from "./fake-freshbooks";
import { runImportStep } from "./import-job";
import type { JobError, JobProgress } from "./import-job";

const CLIENT_ID = "fb-client-id-1591";
const CLIENT_SECRET = "fb-client-secret-1591";
/** FreshBooks invoice FB-0001 (paid in full by cheque: payment 74001) and FB-0002 (unpaid). */
const FB_INVOICE = "73001";

let t: ReturnType<typeof createTestApp>;
afterEach(() => t.close());

async function setup() {
  const fb = createFakeFreshBooks({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  t = createTestApp(
    { production: true, vars: { SETTINGS_ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef" } },
    { fetch: fb.fetch, scheduleAlarm: () => {} },
  );
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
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
  const importNow = async (mode: "merge" | "refresh" = "merge") => {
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
    const resources = (job.progress as JobProgress).resources;
    return {
      resource: (id: string) => resources.find((r) => r.id === id)!,
      errors: job.errors as JobError[],
    };
  };

  // Made in BosBooks before FreshBooks sent its own FB-0001, EST-001 and CR-0001.
  const acme = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." }))
    .json.data;
  const made = async (path: string, body: Record<string, unknown>) => {
    const res = await t.request("POST", `/api/resources/${path}`, {
      clientSourceId: acme.sourceId,
      ...body,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return String(res.json.data.sourceId);
  };
  const lines = [{ name: "Design", qty: 1, unitCost: 250 }];
  const local = {
    invoice: await made("invoices", { invoiceNumber: "FB-0001", status: "sent", lines }),
    estimate: await made("estimates", { estimateNumber: "EST-001", lines }),
    credit: await made("creditNotes", { creditNumber: "CR-0001", amount: "10" }),
  };
  return { importNow, local };
}

const invoiceRow = (sourceId: string) =>
  t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, sourceId)).get()!;

describe("a FreshBooks document with the number of one made in BosBooks (#1591)", () => {
  it("is imported, kept alongside it, and named in the import summary", async () => {
    const { importNow, local } = await setup();
    const { resource, errors } = await importNow();

    expect(resource("invoices").sameNumber).toEqual({
      count: 1,
      items: [{ id: FB_INVOICE, number: "FB-0001", localId: local.invoice }],
    });
    expect(resource("estimates").sameNumber).toEqual({
      count: 1,
      items: [{ id: "31001", number: "EST-001", localId: local.estimate }],
    });
    expect(resource("creditNotes").sameNumber).toEqual({
      count: 1,
      items: [{ id: "95001", number: "CR-0001", localId: local.credit }],
    });
    expect(errors.map((e) => e.message)).toContain(
      "FreshBooks invoice FB-0001 has the same number as an invoice created in BosBooks. Change the number on one of them.",
    );
    expect(errors.map((e) => e.message)).toContain(
      "FreshBooks estimate EST-001 has the same number as an estimate created in BosBooks. Change the number on one of them.",
    );
    // Nothing dropped: both invoices exist with the number.
    expect(invoiceRow(FB_INVOICE).invoiceNumber).toBe("FB-0001");
    expect(invoiceRow(local.invoice).invoiceNumber).toBe("FB-0001");
    // Only the clashing ones are named.
    expect(resource("invoices").imported).toBeGreaterThan(1);
  });

  it("puts the FreshBooks payment on the FreshBooks invoice, not the BosBooks one", async () => {
    const { importNow, local } = await setup();
    await importNow();

    const payments = t.db.select().from(schema.payments).all();
    const onImported = payments.filter((p) => p.invoiceSourceId === FB_INVOICE);
    expect(onImported.length).toBeGreaterThan(0);
    expect(payments.filter((p) => p.invoiceSourceId === local.invoice)).toEqual([]);

    const mine = (await t.request("GET", `/api/resources/invoices/${local.invoice}`)).json.data;
    expect(Number(mine.paidAmount ?? 0)).toBe(0);
    expect(Number(mine.outstanding)).toBe(250);
    const theirs = (await t.request("GET", `/api/resources/invoices/${FB_INVOICE}`)).json.data;
    expect(Number(theirs.outstanding)).toBe(0);
    expect(Number(theirs.paidAmount)).toBeGreaterThan(0);
  });

  it("lets either invoice be edited and renumbered to a free number", async () => {
    const { importNow, local } = await setup();
    await importNow();
    const put = (id: string, body: Record<string, unknown>) =>
      t.request("PUT", `/api/resources/invoices/${id}`, body);

    // Other edits still save while the two share a number.
    expect((await put(local.invoice, { notes: "Thanks, Acme Inc." })).status).toBe(200);
    expect((await put(FB_INVOICE, { notes: "Paid by cheque" })).status).toBe(200);
    // A number another invoice uses is still refused.
    expect((await put(local.invoice, { invoiceNumber: "FB-0002" })).status).toBe(409);
    // A free one is not, on either of them.
    expect((await put(local.invoice, { invoiceNumber: "FB-0101" })).status).toBe(200);
    expect(invoiceRow(local.invoice).invoiceNumber).toBe("FB-0101");
    expect((await put(FB_INVOICE, { invoiceNumber: "FB-0102" })).status).toBe(200);
    expect(invoiceRow(FB_INVOICE).invoiceNumber).toBe("FB-0102");
  });

  it("says nothing once the BosBooks one is renumbered", async () => {
    const { importNow, local } = await setup();
    await importNow();
    await t.request("PUT", `/api/resources/invoices/${local.invoice}`, {
      invoiceNumber: "FB-0101",
    });
    const { resource } = await importNow("refresh");
    expect(resource("invoices").sameNumber).toBeUndefined();
    expect(resource("estimates").sameNumber?.count).toBe(1);
  });
});
