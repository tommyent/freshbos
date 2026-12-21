// Lock Date: sending a draft posts it on its own date, so a draft dated in the locked period can't be
// sent, whichever way: Mark as Sent, Send by Email (one or many invoices) or the `share_link` action.
// An invoice sent before the lock isn't changed by them, and still goes out. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { runReport } from "./repositories/reports";
import { configureEmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp>;
let mails: string[];
let mailTexts: string[];
let client: string;

beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  mails = [];
  mailTexts = [];
  configureEmailBinding({
    send: async (m) => {
      mails.push(m.subject);
      mailTexts.push(m.text ?? "");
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

/** A draft invoice of 1,000.00 plus 10% tax, dated in January unless given. */
async function draft(createDate = "2026-01-15") {
  const res = await t.request("POST", "/api/resources/invoices", {
    clientSourceId: client,
    createDate,
    dueDate: "2026-03-31",
    lines: [
      { name: "Consulting", qty: 1, unitCost: "1000.00", taxName1: "Sales Tax", taxRate1: "10" },
    ],
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  expect(res.json.data.status).toBe("draft");
  return String(res.json.data.sourceId);
}

const act = (id: string, action: string) =>
  t.request("POST", `/api/resources/invoices/${id}/actions/${action}`, { attachPdf: false });
const statusOf = async (id: string) =>
  (await t.request("GET", `/api/resources/invoices/${id}`)).json.data.status as string;
const lockJanuary = async () =>
  expect(
    (await t.request("PUT", "/api/settings/accounting", { financialLockDate: "2026-01-31" }))
      .status,
  ).toBe(200);

/** January's profit and tax: what the accountant was given. */
function january() {
  const card = (kind: string, label: string) =>
    Number(
      runReport(t.db, kind, {
        start: "2026-01-01",
        end: "2026-01-31",
        asOf: "2026-01-31",
        currency: "USD",
        method: "accrual",
      }).summaryCards?.find((c) => c.label === label)?.value,
    );
  return {
    profit: card("profit-loss", "Net Profit (USD)"),
    tax: card("tax-summary", "Net Tax Owing"),
  };
}

describe("sending an invoice dated in a locked period", () => {
  it.each(["mark_sent", "send_by_email", "share_link"])(
    "refuses a draft, and leaves January as it was: %s",
    async (action) => {
      const id = await draft();
      await lockJanuary();
      const res = await act(id, action);
      expect({ http: res.status, mails, status: await statusOf(id), ...january() }).toEqual({
        http: 409,
        mails: [],
        status: "draft",
        profit: 0,
        tax: 0,
      });
      expect(res.json.error).toMatch(/^Your books are locked through .*, so this invoice can't be/);
    },
  );

  it("sends the drafts dated after it", async () => {
    const locked = await draft();
    const open = await draft("2026-02-01");
    await lockJanuary();
    expect((await act(locked, "send_by_email")).status).toBe(409);
    expect((await act(open, "send_by_email")).status).toBe(200);
    expect(mails).toHaveLength(1);
    expect(await statusOf(open)).not.toBe("draft");
  });

  it.each(["send_by_email", "share_link"])(
    "still works for one that was sent before the lock: %s",
    async (action) => {
      const id = await draft();
      expect((await act(id, "mark_sent")).status).toBe(200);
      await lockJanuary();
      const before = january();
      expect(before).toEqual({ profit: 1000, tax: 100 });
      const res = await act(id, action);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(mails).toHaveLength(action === "send_by_email" ? 1 : 0);
      expect(january()).toEqual(before);
    },
  );

  it("gives a draft its share link, which leaves it a draft", async () => {
    const id = await draft();
    await lockJanuary();
    expect((await t.request("GET", `/api/invoices/${id}/share-link`)).status).toBe(200);
    expect(await statusOf(id)).toBe("draft");
  });

  it("refuses to send or post a locked draft when its linked agreement is signed", async () => {
    const id = await draft();
    const ag = await t.request("POST", "/api/agreements", {
      title: "Services agreement",
      bodyHtml: "<p>Please sign.</p>",
      clientSourceId: client,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
      invoiceSourceId: id,
      onSignedSendInvoice: true,
    });
    expect(ag.status, JSON.stringify(ag.json)).toBe(201);
    const agId = String(ag.json.data.sourceId);
    const ownerCookie = t.getCookie();
    expect((await t.request("POST", `/api/agreements/${agId}/send`, {})).status).toBe(200);
    const token = /\/sign\/([A-Za-z0-9_-]+)/.exec(mailTexts.join("\n"))?.[1];
    expect(token).toBeTruthy();
    const mailsBeforeSign = mails.length;

    await lockJanuary();
    t.setCookie("");
    const signed = await t.request("POST", `/api/public/agreements/${token}/sign`, {
      signature: { type: "typed", text: "Sam Client" },
      consent: true,
    });
    expect(signed.status).toBe(200);
    t.setCookie(ownerCookie);
    const after = (await t.request("GET", `/api/agreements/${agId}`)).json.data;
    expect(after.onSignedResult?.invoice).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Your books are locked through .*, so this invoice can't be/),
    });
    // The signed-agreement copy goes out; no invoice email does.
    expect(after.status).toBe("completed");
    expect(mails.slice(mailsBeforeSign)).toEqual(["Signed: Services agreement"]);
    expect(await statusOf(id)).toBe("draft");
    expect(january()).toEqual({ profit: 0, tax: 0 });
  });
});
