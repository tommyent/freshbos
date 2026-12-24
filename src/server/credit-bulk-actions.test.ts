// Print, Send by Email and Mark as Sent on credits (#1391). Fictional data only.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { creditNotes } from "../db/schema";
import { runReport } from "./repositories/reports";
import { configureEmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp>;
let mails: string[];
let mailbox: "works" | "down";
let client: string;

beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  mails = [];
  mailbox = "works";
  configureEmailBinding({
    send: async (m) => {
      if (mailbox === "down") throw new Error("Mailbox is down");
      mails.push(m.subject);
      return { messageId: `<m${mails.length}@example.com>` };
    },
  });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex Ltd.",
      email: "ap@globex.example.com",
    })
  ).json.data.sourceId;
});
afterEach(() => {
  configureEmailBinding(null);
  t.close();
});

async function credit(body: Record<string, unknown> = {}) {
  const res = await t.request("POST", "/api/resources/creditNotes", {
    clientSourceId: client,
    date: "2026-01-15",
    lines: [{ name: "Goodwill", qty: 2, unitCost: 25, taxName1: "GST", taxPercent1: 5 }],
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return String(res.json.data.sourceId);
}
const act = (id: string, action: string) =>
  t.request("POST", `/api/resources/creditNotes/${id}/actions/${action}`, {});
const statusOf = (id: string) => {
  const c = t.db.select().from(creditNotes).where(eq(creditNotes.sourceId, id)).get()!;
  const raw = c.rawJson as Record<string, unknown>;
  return [c.status, c.displayStatus, c.v3Status, raw.status, raw.display_status];
};
const all = (status: string) => Array.from({ length: 5 }, () => status);
const setStatus = (id: string, status: string) =>
  t.db
    .update(creditNotes)
    .set({ status, displayStatus: status, v3Status: status })
    .where(eq(creditNotes.sourceId, id))
    .run();
const income = () => {
  const range = { start: "2026-01-01", end: "2026-01-31", asOf: "2026-01-31", currency: "USD" };
  return JSON.stringify(runReport(t.db, "profit-loss", range).rows);
};
const lockJanuary = async () =>
  expect(
    (await t.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-01-31" }))
      .status,
  ).toBe(200);

describe("sending credits", () => {
  it("Mark as Sent records it, and changes no amount", async () => {
    const id = await credit();
    const before = income();
    expect(statusOf(id)).toEqual(all("created"));
    const res = await act(id, "mark_sent");
    expect(res.json).toMatchObject({ ok: true });
    expect(statusOf(id)).toEqual(all("sent"));
    expect(income()).toBe(before);
    expect(mails).toEqual([]);
  });

  it("Send by Email records it once the email went out, not before", async () => {
    const id = await credit();
    mailbox = "down";
    await act(id, "send_by_email");
    expect(statusOf(id)).toEqual(all("created"));
    mailbox = "works";
    expect((await act(id, "send_by_email")).status).toBe(200);
    expect(mails).toHaveLength(1);
    expect(statusOf(id)).toEqual(all("sent"));
  });

  it("a credit the client has viewed stays Viewed", async () => {
    const id = await credit();
    setStatus(id, "viewed");
    await act(id, "mark_sent");
    await act(id, "send_by_email");
    expect(statusOf(id).slice(0, 3)).toEqual(["viewed", "viewed", "viewed"]);
  });

  it("a copy of a sent credit starts unsent", async () => {
    const id = await credit();
    await act(id, "mark_sent");
    const copy = await act(id, "duplicate");
    expect(statusOf(String(copy.json.sourceId))).toEqual(all("created"));
  });

  it("a deleted credit is refused", async () => {
    const id = await credit();
    await t.request("DELETE", `/api/resources/creditNotes/${id}`);
    expect((await act(id, "mark_sent")).status).toBe(409);
  });

  it.each(["mark_sent", "send_by_email"])(
    "keeps an imported draft out of locked books: %s",
    async (action) => {
      const id = await credit();
      // Imports can carry a display_status of "created" alongside a v3_status of "draft".
      t.db.update(creditNotes).set({ v3Status: "draft" }).where(eq(creditNotes.sourceId, id)).run();
      await lockJanuary();
      const before = income();
      const res = await act(id, action);
      expect({ status: res.status, mailed: mails.length, unchanged: income() === before }).toEqual({
        status: 409,
        mailed: 0,
        unchanged: true,
      });
    },
  );

  it("in a locked period, a credit in the books can be sent and a draft can't", async () => {
    const booked = await credit();
    const draft = await credit();
    setStatus(draft, "draft");
    const before = income();
    await lockJanuary();
    expect((await act(booked, "mark_sent")).status).toBe(200);
    expect((await act(draft, "mark_sent")).status).toBe(409);
    expect((await act(draft, "send_by_email")).status).toBe(409);
    expect(statusOf(draft)[0]).toBe("draft");
    expect(mails).toEqual([]);
    expect(income()).toBe(before);
  });
});

describe("printing credits", () => {
  const print = (ids: string[], cookie = t.getCookie()) =>
    t.app.request(`https://books.example.com/api/credit-notes/print?ids=${ids.join(",")}&print=1`, {
      headers: cookie ? { Cookie: cookie } : {},
    });

  it("puts each credit on its own sheet, with its taxes and total", async () => {
    const a = await credit();
    const b = await credit({ lines: [{ name: "Late delivery <b>", qty: 1, unitCost: 10 }] });
    const res = await print([a, b]);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
    const html = await res.text();
    expect(html.match(/class="sheet /g)).toHaveLength(2);
    for (const text of ["Goodwill", "GST", "$2.50", "$52.50", "Globex Ltd.", "$10.00"])
      expect(html).toContain(text);
    expect(html).toContain("Late delivery &lt;b&gt;");
    expect(html).toContain('data-autoprint="1"');
  });

  it("prints a credit without line detail as one line for its whole amount", async () => {
    const id = await credit({ lines: undefined, amount: 40, description: "Moved from old books" });
    const html = await (await print([id])).text();
    expect(html).toContain("Moved from old books");
    expect(html).toContain("$40.00");
  });

  it("refuses none, more than 50, one that isn't there and a visitor", async () => {
    const id = await credit();
    expect((await print([])).status).toBe(400);
    expect((await print(Array.from({ length: 51 }, (_, i) => String(i + 1)))).status).toBe(400);
    expect((await print(["999999"])).status).toBe(404);
    expect((await print([id], "")).status).toBe(401);
  });
});
