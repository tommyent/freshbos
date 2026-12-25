/**
 * Rules every amount follows, each tried on made-up records with the awkward values: zeros, blanks,
 * returns, discounts, late fees, compound taxes, and currencies with no or three decimals.
 *
 *  1. What is saved is what the screen showed.
 *  2. Opening and saving without a change never moves an amount.
 *  3. A copy, or a credit, comes to what the original charged.
 *  4. Paid in full leaves nothing owing, even when the tax settings changed since.
 *  5. Every list and report counts the same records the same way.
 *
 * A failure prints the record, and the records are the same on every run.
 */
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { PaperDocumentData } from "../client/components/kit/PaperDocument";
import {
  creditDraftProblem,
  creditDraftsFromInvoice,
  creditDraftToApiLines,
  creditDraftTotals,
  creditNoteToDrafts,
} from "../client/pages/documents/credit-note-lines";
import { copyLines } from "../client/pages/documents/line-taxes";
import { apiLineFromPaper, badDebtLines } from "../client/pages/documents/invoice-list";
import { documentLines } from "../client/pages/documents/portal-data";
import { computeDocumentTotals, storedDocumentTotals } from "../client/pages/documents/totals";
import type { TotalsLine } from "../client/pages/documents/totals";
import { amt, mapRawLinesToPaperLines, paperDocToApiBody } from "../client/pages/forms";
import { otherIncomeSuggestedTaxes, taxSlotsForNewAmount } from "../client/pages/other-income";
import * as schema from "../db/schema";
import { importRecordBatch, recordSourceExport } from "../importers/records";
import { compoundTaxLookup } from "../shared/document-math";
import { isReceivableInvoice } from "../shared/receivables";
import { isTaxRoundedOnce } from "../shared/tax-rounding";
import { businessToday, loadReportBusinessInfo } from "./repositories/business-info";
import { runReport } from "./repositories/reports";
import { getOrCreatePublicToken } from "./services/auth-store";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const WEBHOOK_SECRET = "whsec_rules";
const UNITS = { USD: 100, JPY: 1, KWD: 1000 } as const;
type Currency = keyof typeof UNITS;
const CURRENCIES = Object.keys(UNITS) as Currency[];
const TAXES = [
  { name: "GST", amount: "5" },
  { name: "VAT", amount: "8.875" },
  { name: "QST", amount: "9.975", compound: true },
];
const isCompound = compoundTaxLookup(TAXES);

let app: ReturnType<typeof createTestApp>;
let clientId = "";

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, `/api/${path}`, body);
  if (r.status < 200 || r.status >= 300)
    throw Error(
      `${method} ${path} ${r.status} ${JSON.stringify(r.json)} for ${JSON.stringify(body)}`,
    );
  return r.json.data;
}

/** The same "random" numbers on every run. */
function dice(seed: number) {
  let s = seed;
  const next = (n: number) => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    // The low bits of this generator repeat quickly.
    return Math.floor((s / 2 ** 32) * n);
  };
  return { next, pick: <T>(list: readonly T[]): T => list[next(list.length)] };
}
type Dice = ReturnType<typeof dice>;

type Doc = Pick<
  PaperDocumentData,
  "lines" | "discountPercent" | "discountAmount" | "taxRoundedOnce"
> & {
  currencyCode: Currency;
};

const shown = (doc: Doc) =>
  computeDocumentTotals(doc.lines as TotalsLine[], {
    discountPercent: doc.discountPercent,
    discountAmount: doc.discountAmount,
    currency: doc.currencyCode,
    isCompound,
    taxRoundedOnce: doc.taxRoundedOnce,
  });

/** An invoice or estimate as the editor holds it, worth more than zero. */
function document(d: Dice, currencyCode: Currency, opts: { lateFee?: boolean } = {}): Doc {
  const units = UNITS[currencyCode];
  const line = (i: number) => {
    // Unit prices keep up to four decimals, except in yen.
    const fine = units === 1 ? 1 : d.pick([units, units, 10_000]);
    const [tax1, tax2] = d.pick([
      [],
      [],
      [TAXES[0]],
      [TAXES[1]],
      [TAXES[0], TAXES[2]],
      [TAXES[2], TAXES[0]],
      [TAXES[0], TAXES[1]],
    ]) as (typeof TAXES)[number][];
    return {
      id: `line-${i + 1}`,
      name: `Item ${i + 1}`,
      description: "",
      qty: d.pick([1, 1, 1, 2, 3, 0, 0, 0.333333, 2.5, 7.25, -1]),
      rate: d.pick([0, 1, 1, 1, 1, 1]) * ((1 + d.next(200 * fine)) / fine),
      ...(tax1 ? { taxName1: tax1.name, taxPercent1: Number(tax1.amount) } : {}),
      ...(tax2 ? { taxName2: tax2.name, taxPercent2: Number(tax2.amount) } : {}),
    };
  };
  for (;;) {
    const lines = Array.from({ length: 1 + d.next(4) }, (_, i) => line(i));
    if (opts.lateFee && d.next(4) === 0)
      lines.push({ ...line(9), name: "Late Fee", qty: 1, lateFee: true } as (typeof lines)[number]);
    const doc = { lines, currencyCode, discountPercent: 0 } as Doc;
    const kind = d.next(3);
    if (kind === 1) doc.discountPercent = d.pick([10, 7.5, 33.33, 50, 99.99]);
    if (kind === 2) doc.discountAmount = (1 + d.next(20 * units)) / units;
    const { subtotal, discountAmount, total } = shown(doc);
    if (total > 0 && subtotal > 0 && discountAmount <= subtotal) return doc;
  }
}

/** The body the editor sends for the document on screen. */
const body = (doc: Doc, type: "invoice" | "estimate" = "invoice"): Record<string, unknown> => ({
  ...paperDocToApiBody({
    ...doc,
    ...shown(doc),
    discountAmount: doc.discountPercent ? 0 : doc.discountAmount,
    type,
    client: { id: clientId, organization: "Acme Inc." },
    issueDate: "2026-06-01",
    dueDate: "2026-07-01",
  } as unknown as PaperDocumentData),
  invoiceNumber: undefined,
  estimateNumber: undefined,
  status: "sent",
});

/** A saved invoice, as its edit page opens it. */
// oxlint-disable-next-line typescript/no-explicit-any -- the API's answer
const opened = (inv: any): Doc => ({
  lines: mapRawLinesToPaperLines(inv.rawJson),
  currencyCode: inv.currencyCode,
  discountPercent: amt(inv.rawJson.discountPercent ?? inv.rawJson.discount_value ?? 0),
  discountAmount: Math.abs(amt(inv.discountTotal ?? 0)) || undefined,
  taxRoundedOnce: isTaxRoundedOnce(inv.lines, inv.amount, inv.currencyCode),
});

const taxesInOrder = (l: Doc["lines"][number]) =>
  l.taxName1 === "QST" && l.taxName2
    ? {
        ...l,
        taxName1: l.taxName2,
        taxPercent1: l.taxPercent2,
        taxName2: l.taxName1,
        taxPercent2: l.taxPercent1,
      }
    : l;

/** Fails with the record, so the case can be tried by hand. */
const same = (actual: unknown, wanted: unknown, record: unknown) => {
  if (Number(actual) !== Number(wanted))
    expect(Number(actual), JSON.stringify(record)).toBe(Number(wanted));
};

describe.each(CURRENCIES)("in %s", { timeout: 30_000 }, (currency) => {
  // A save recomputes client balances. Don't make later currencies scan earlier ones' invoices.
  beforeAll(async () => {
    app = createTestApp({ stripeSecretKey: "sk_test_rules", stripeWebhookSecret: WEBHOOK_SECRET });
    await api("POST", "setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    for (const tax of TAXES) await api("POST", "resources/taxes", tax);
    clientId = (await api("POST", "resources/clients", { organization: "Acme Inc." })).sourceId;
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    app.close();
  });

  it("saves what the editor showed, and every page shows what was saved", async () => {
    const d = dice(11);
    for (let i = 0; i < 60; i++) {
      const doc = document(d, currency, { lateFee: true });
      const screen = shown(doc);
      const saved = await api("POST", "resources/invoices", body(doc));
      same(saved.amount, screen.total, doc);
      const inv = await api("GET", `resources/invoices/${saved.sourceId}`);
      same(inv.amount, screen.total, doc);
      // The invoice page, the client's page and the stored totals.
      same(shown(opened(inv)).total, screen.total, doc);
      const stored = storedDocumentTotals(inv.lines, inv);
      same(stored.total, screen.total, doc);
      same(stored.taxTotal, screen.taxTotal, doc);
      const portal = documentLines(inv.lines, inv);
      portal.forEach((l, n) => same(l.lineTotal, screen.lineTotals[n], doc));
      portal.forEach((l, n) => same(l.qty, doc.lines[n].qty, doc));
    }
  });

  it("keeps every amount when an invoice is opened and saved without a change", async () => {
    const d = dice(22);
    for (let i = 0; i < 40; i++) {
      const doc = document(d, currency, { lateFee: true });
      const { sourceId } = await api("POST", "resources/invoices", body(doc));
      const before = await api("GET", `resources/invoices/${sourceId}`);
      for (const _ of [1, 2]) {
        const page = opened(await api("GET", `resources/invoices/${sourceId}`));
        await api("PUT", `resources/invoices/${sourceId}`, body(page));
      }
      const after = await api("GET", `resources/invoices/${sourceId}`);
      same(after.amount, before.amount, doc);
      same(after.discountTotal, before.discountTotal, doc);
      same(after.outstanding, before.outstanding, doc);
    }
  });

  it("keeps an imported invoice's total when it is opened, credited and saved", async () => {
    const d = dice(33);
    const units = UNITS[currency];
    const money = (v: number) => ({
      amount: String(Math.round(v * units) / units),
      code: currency,
    });
    recordSourceExport(app.sqlite, { id: currency, createdAt: "2026-12-21T00:00:00.000Z" });
    const records = Array.from({ length: 40 }, (_, i) => {
      const doc = document(d, currency);
      const { lineTotals, subtotal, discountAmount, total } = shown(doc);
      // Often a few units, sometimes much more, away from what its lines give.
      const stated = total + d.pick([0, 0, -1, 1, 2, 10 * units]) / units;
      return {
        id: `${CURRENCIES.indexOf(currency) + 1}${1000 + i}`,
        invoiceid: `${CURRENCIES.indexOf(currency) + 1}${1000 + i}`,
        invoice_number: `${currency}-${i}`,
        create_date: "2026-06-01",
        due_date: "2026-07-01",
        currency_code: currency,
        vis_state: 0,
        v3_status: "sent",
        status: 2,
        discount_value: String(
          doc.discountPercent || (doc.discountAmount ? (100 * discountAmount) / subtotal : 0),
        ),
        discount_total: money(-discountAmount),
        amount: money(Math.max(stated, 1 / units)),
        outstanding: money(Math.max(stated, 1 / units)),
        paid: money(0),
        // FreshBooks marks a line whose second tax compounds, and puts that tax second.
        lines: doc.lines.map(taxesInOrder).map((l, n) => ({
          lineid: n + 1,
          type: 0,
          name: l.name,
          qty: String(l.qty),
          unit_cost: { amount: String(l.rate), code: currency },
          amount: money(lineTotals[n]),
          taxName1: l.taxName1 ?? null,
          taxAmount1: String(l.taxPercent1 ?? 0),
          taxName2: l.taxName2 ?? null,
          taxAmount2: String(l.taxPercent2 ?? 0),
          compounded_tax: l.taxName2 === "QST" && l.taxName1 === "GST",
        })),
      };
    });
    const result = importRecordBatch(
      {
        sqlite: app.sqlite,
        importedAt: "2026-12-21T00:00:00.000Z",
        identity: {
          userSourceId: "1",
          businessSourceId: "1",
          accountSourceId: "1",
          baseCurrency: "USD",
          timezone: "UTC",
        },
      },
      { exportId: currency, mode: "merge" },
      "invoices",
      records,
    );
    expect(result.failed ?? []).toEqual([]);
    for (const record of records) {
      const path = `resources/invoices/${record.id}`;
      const before = await api("GET", path);
      same(before.amount, record.amount.amount, record);
      same(shown(opened(before)).total, before.amount, record);
      const credit = await api("POST", "resources/creditNotes", { invoiceSourceId: record.id });
      same(credit.amount, before.amount, record);
      const drafts = creditDraftsFromInvoice(before);
      const { taxRoundedOnce } = opened(before);
      same(
        creditDraftTotals(drafts, isCompound, currency, taxRoundedOnce).total,
        before.amount,
        record,
      );
      const typed = await api("POST", "resources/creditNotes", {
        clientSourceId: clientId,
        currencyCode: currency,
        lines: creditDraftToApiLines(drafts, currency),
        taxRoundedOnce,
      });
      same(typed.amount, before.amount, record);
      // The credit, opened and saved with its lines rewritten.
      const creditPath = `resources/creditNotes/${typed.sourceId}`;
      const saved = await api("GET", creditPath);
      expect(isTaxRoundedOnce(saved.lines, saved.amount, currency), JSON.stringify(record)).toBe(
        taxRoundedOnce,
      );
      await api("PUT", creditPath, {
        lines: creditDraftToApiLines(creditNoteToDrafts(saved), currency),
      });
      same((await api("GET", creditPath)).amount, before.amount, record);
      await api("PUT", path, body(opened(before)));
      same((await api("GET", path)).amount, before.amount, record);
    }
  });

  it("saves other income with the tax its rate gives when the amount is retyped", () => {
    const d = dice(38);
    const units = UNITS[currency];
    const suggest = (text: string, slots: Array<{ name: string; percent: string | null }>) =>
      otherIncomeSuggestedTaxes(Number(text) || null, slots, isCompound, currency);
    for (let i = 0; i < 200; i++) {
      const taxes = d.pick([[TAXES[0]], [TAXES[1]], [TAXES[0], TAXES[2]]]);
      const amount = () => String((units + d.next(900 * units)) / units);
      const [from, to] = [amount(), amount()];
      const empty = taxes.map((t) => ({ name: t.name, percent: t.amount, amount: "" }));
      // The form opens the saved entry, then the new amount is typed one key at a time.
      let slots = empty.map((s, n) => ({ ...s, amount: suggest(from, empty)[n]! }));
      let text = from;
      for (const next of ["", ...Array.from(to, (_, n) => to.slice(0, n + 1))]) {
        slots = taxSlotsForNewAmount(slots, suggest(text, slots));
        text = next;
      }
      const suggested = suggest(to, slots);
      slots.forEach((s, n) =>
        same(s.amount || suggested[n], suggest(to, empty)[n], { from, to, taxes }),
      );
    }
  });

  it("copies an invoice or an estimate at its own total", async () => {
    const d = dice(44);
    for (let i = 0; i < 25; i++) {
      const doc = document(d, currency);
      const { total } = shown(doc);
      const inv = await api("POST", "resources/invoices", body(doc));
      const copy = await api("POST", `resources/invoices/${inv.sourceId}/actions/duplicate`, {});
      same(copy.amount, total, doc);
      // The app's own Duplicate, which opens the copy in the editor.
      const stored = await api("GET", `resources/invoices/${inv.sourceId}`);
      const lines = copyLines(stored.rawJson.lines);
      same(
        shown({ ...opened(stored), lines: mapRawLinesToPaperLines({ lines }) }).total,
        total,
        doc,
      );
      // Written off since: a copy still bills the work.
      await api("PUT", `resources/invoices/${inv.sourceId}`, {
        lines: [...(body(doc).lines as object[]), { name: "Bad Debt", qty: 1, unitCost: -1 }],
      });
      const afresh = await api("POST", `resources/invoices/${inv.sourceId}/actions/duplicate`, {});
      same(afresh.amount, total, doc);
      const est = await api("POST", "resources/estimates", body(doc, "estimate"));
      const again = await api("POST", `resources/estimates/${est.sourceId}/actions/duplicate`, {});
      same(again.amount, total, doc);
    }
  });

  it("credits an invoice at what it charged, late fees aside", async () => {
    const d = dice(55);
    for (let i = 0; i < 40; i++) {
      const doc = document(d, currency, { lateFee: true });
      const billed = shown({ ...doc, lines: doc.lines.filter((l) => !l.lateFee) }).total;
      if (billed <= 0) continue;
      const { sourceId } = await api("POST", "resources/invoices", body(doc));
      const inv = await api("GET", `resources/invoices/${sourceId}`);
      const direct = await api("POST", "resources/creditNotes", { invoiceSourceId: sourceId });
      same(direct.amount, billed, doc);
      const drafts = creditDraftsFromInvoice(inv);
      expect(creditDraftProblem(drafts, currency), JSON.stringify(doc)).toBeNull();
      same(creditDraftTotals(drafts, isCompound, currency).total, billed, doc);
      const typed = await api("POST", "resources/creditNotes", {
        clientSourceId: clientId,
        currencyCode: currency,
        lines: creditDraftToApiLines(drafts, currency),
      });
      same(typed.amount, billed, doc);
    }
  });

  it("closes a checkout link sale at what was paid, whatever happened to its tax", async () => {
    const d = dice(66);
    writeSettingsSection(app.db, "payments", { stripe: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- Stripe's session
    let session: any;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const params = new URLSearchParams(String(init?.body));
        const metadata: Record<string, string> = {};
        let total = 0;
        for (const [k, v] of params) {
          const m = k.match(/^metadata\[(.+)\]$/);
          if (m) metadata[m[1]] = v;
          if (/^line_items\[\d+\]\[price_data\]\[unit_amount\]$/.test(k)) total += Number(v);
        }
        const id = `cs_${currency}_${d.next(1e9)}`;
        session = { id, amount_total: total, currency: currency.toLowerCase(), metadata };
        return Response.json({ id, url: `https://checkout.stripe.com/c/${id}` });
      }),
    );
    const units = UNITS[currency];
    for (let i = 0; i < 25; i++) {
      const id = `${currency}${i}`;
      const rate = d.pick(["5", "7.5", "8.875", "12.345", "0"]);
      const amount = String((units + d.next(300 * units)) / units);
      const changed = d.pick(["6", "0", "25", null]);
      const record = { currency, amount, rate, changed };
      app.db
        .insert(schema.taxes)
        .values({ sourceId: id, name: `Tax ${id}`, amount: rate, rawJson: {} })
        .run();
      app.db
        .insert(schema.checkoutLinks)
        .values({
          sourceId: id,
          name: "Consultation",
          amount,
          currencyCode: currency,
          taxSourceId: id,
          rawJson: {},
        })
        .run();
      const slug = getOrCreatePublicToken(app.sqlite, "checkout_link", id);
      const ip = { "CF-Connecting-IP": `10.9.${CURRENCIES.indexOf(currency)}.${i + 1}` };
      const res = await app.request(
        "POST",
        `/api/public/checkout-links/${slug}/checkout`,
        { customerName: "Jane Doe", email: `${id}@example.com` },
        ip,
      );
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const tax = eq(schema.taxes.sourceId, id);
      if (changed === null) app.db.delete(schema.taxes).where(tax).run();
      else app.db.update(schema.taxes).set({ amount: changed }).where(tax).run();
      const raw = JSON.stringify({
        id: `evt_${id}`,
        type: "checkout.session.completed",
        data: {
          object: {
            ...session,
            payment_status: "paid",
            payment_intent: `pi_${id}`,
            customer_details: { email: `${id}@example.com`, name: "Jane Doe" },
          },
        },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${raw}`).digest("hex");
      const hook = await app.app.request("https://books.example.com/api/webhooks/stripe", {
        method: "POST",
        headers: { "Stripe-Signature": `t=${ts},v1=${sig}`, "Content-Type": "application/json" },
        body: raw,
      });
      expect(hook.status, await hook.clone().text()).toBe(200);
      const payment = app.db
        .select()
        .from(schema.payments)
        .all()
        .find((p) => p.note?.includes(`(Stripe pi_${id})`))!;
      const inv = app.db
        .select()
        .from(schema.invoices)
        .where(eq(schema.invoices.sourceId, payment.invoiceSourceId!))
        .get()!;
      same(inv.outstanding, 0, record);
      same(inv.amount, payment.amount, record);
      // Nothing is left over as credit either: Stripe's rounding step is less than 10 units.
      const charged = session.amount_total / (units === 1 ? 1 : units);
      expect(charged - Number(inv.amount), JSON.stringify(record)).toBeLessThan(10 / units);
    }
    vi.unstubAllGlobals();
  });

  it("leaves both sides of a mixed-tax write-off out of a duplicate", async () => {
    const lines = [
      { name: "Work", qty: 1, rate: 100, taxName1: "GST", taxPercent1: 5 },
      { name: "Return", qty: 1, rate: -30 },
    ];
    const debt = badDebtLines(lines, { paid: 0, currency })!;
    const invoice = await api("POST", "resources/invoices", {
      clientSourceId: clientId,
      currencyCode: currency,
      lines: [...lines, ...debt].map(apiLineFromPaper),
    });
    expect(Number(invoice.amount)).toBe(0);
    const copy = await api("POST", `resources/invoices/${invoice.sourceId}/actions/duplicate`, {});
    expect(Number(copy.amount)).toBe(75);
    expect(copyLines(invoice.rawJson.lines)).toHaveLength(2);
  });
});

describe("every list and report", () => {
  let books: ReturnType<typeof createTestApp>;
  let today = "";
  const day = (offset: number) =>
    new Date(Date.parse(`${today}T12:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
  const get = async (path: string) => {
    const r = await books.request("GET", `/api/${path}`);
    expect(r.status, path).toBe(200);
    return r.json.data;
  };
  const add = async (kind: string, value: unknown) => {
    const r = await books.request("POST", `/api/resources/${kind}`, value);
    expect(r.status, JSON.stringify([r.json, value])).toBeLessThan(300);
    return r.json.data.sourceId as string;
  };
  /** A report's total row, by column. */
  const totalsOf = (type: string, params: Record<string, string> = {}) => {
    const r = runReport(books.db, type, { start: day(-400), end: today, ...params });
    const { cells } = r.rows.find((x) => x.kind === "total")!;
    return Object.fromEntries(r.columns.slice(1).map((c, i) => [c.key, Number(cells[i])]));
  };

  beforeAll(async () => {
    // `today` is read once: past midnight in the business's timezone, the lists would be a day on.
    vi.useFakeTimers({ toFake: ["Date"] });
    books = createTestApp();
    await books.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    today = businessToday(loadReportBusinessInfo(books.db));
    const d = dice(77);
    const clients = [];
    const vendors = [];
    for (const n of ["A", "B", "C"]) {
      clients.push(await add("clients", { organization: `Client ${n}` }));
      vendors.push(await add("billVendors", { name: `Vendor ${n}` }));
    }
    for (let i = 0; i < 120; i++) {
      const currencyCode = d.pick(CURRENCIES);
      const createDate = day(-d.pick([0, 1, 5, 30, 31, 61, 95, 200]));
      // Any of them can be archived or have no due date, as an import leaves them.
      const visibilityState = d.pick([0, 0, 0, 2, 1]);
      const dueDate = d.pick([createDate, createDate, today, day(10)]);
      const imported = { visibilityState, ...(d.next(4) === 0 ? { dueDate: null } : {}) };
      const units = UNITS[currencyCode];
      const inv = await add("invoices", {
        ...body(document(d, currencyCode)),
        clientSourceId: d.pick(clients),
        createDate,
        dueDate,
        status: d.pick(["sent", "sent", "sent", "draft"]),
      });
      books.db.update(schema.invoices).set(imported).where(eq(schema.invoices.sourceId, inv)).run();
      const amount = (1 + d.next(500 * units)) / units;
      const bill = await add("bills", {
        vendorSourceId: d.pick(vendors),
        issueDate: createDate,
        dueDate,
        currencyCode,
        lines: [{ description: "Supplies", amount }],
      });
      if (d.next(4) === 0)
        await add("billPayments", { billSourceId: bill, amount, date: createDate, type: "Check" });
      books.db.update(schema.bills).set(imported).where(eq(schema.bills.sourceId, bill)).run();
      const entry = await add("timeEntries", {
        isLogged: true,
        startedAt: `${day(-d.next(20))}T12:00:00`,
        duration: 60 * (1 + d.next(300)),
        billable: d.next(2) === 0,
      });
      if (d.next(3) === 0)
        books.db
          .update(schema.timeEntries)
          .set({ billable: null })
          .where(eq(schema.timeEntries.sourceId, entry))
          .run();
    }
  }, 60_000);
  afterAll(() => {
    vi.useRealTimers();
    books.close();
  });

  it.each(CURRENCIES)("agrees on what clients owe in %s", async (currency) => {
    const { kpis } = await get(`clients/list?kpiCurrency=${currency}`);
    expect(kpis.overdue).toBeGreaterThan(0);
    const aging = totalsOf("accounts-aging", { currency });
    expect(aging.tot).toBe(kpis.outstanding);
    expect(aging.tot - aging.cur).toBeCloseTo(kpis.overdue, 6);
    const { outstanding } = await get(`dashboard/widgets?outstandingCurrency=${currency}`);
    expect(outstanding.overdue).toBe(kpis.overdue);
    const { totals } = await get(`invoices/list?currency=${currency}&kpiCurrency=${currency}`);
    expect(totals).toMatchObject({ overdue: kpis.overdue, outstanding: kpis.outstanding });
  });

  it.each(CURRENCIES)("agrees on what is owed to vendors in %s", async (currency) => {
    const { totals } = await get("bills/list");
    expect(totals.overdue[currency]).toBeGreaterThan(0);
    expect((await get("bills/vendors")).totals).toEqual(totals);
    const aging = totalsOf("accounts-payable-aging", { currency });
    expect(aging.tot).toBe(totals.outstanding[currency] / 1000);
    expect(aging.tot - aging.cur).toBeCloseTo(totals.overdue[currency] / 1000, 6);
  });

  it.each(CURRENCIES)("agrees on what was sold in %s", (currency) => {
    const items = totalsOf("item-sales", { currency });
    const invoices = totalsOf("invoice-details", { currency });
    expect(invoices.amount).toBeGreaterThan(0);
    expect(items.amount + items.tax).toBeCloseTo(invoices.amount, 6);
    // Each item's quantity is the sum of its lines', rounded once.
    const issued = new Set(
      books.db
        .select()
        .from(schema.invoices)
        .all()
        .filter((i) => i.currencyCode === currency && isReceivableInvoice(i))
        .map((i) => i.sourceId),
    );
    const millionths = new Map<string, number>();
    for (const l of books.db.select().from(schema.invoiceLines).all())
      if (issued.has(l.invoiceSourceId))
        millionths.set(
          l.name!,
          (millionths.get(l.name!) ?? 0) + Math.round(Number(l.quantity) * 1e6),
        );
    const report = runReport(books.db, "item-sales", { start: day(-400), end: today, currency });
    for (const [name, sum] of millionths)
      same(report.rows.find((r) => r.label === name)?.cells[0], Math.round(sum / 1e4) / 100, name);
  });

  it("agrees on billable time", () => {
    const team = totalsOf("team-utilization");
    const entries = books.db.select().from(schema.timeEntries).all();
    const billable = entries.filter((t) => t.billable !== false);
    const hours = billable.reduce((n, t) => n + (t.duration ?? 0), 0) / 3600;
    expect(team.billable).toBeCloseTo(hours, 1);
  });
});
