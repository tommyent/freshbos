/**
 * Durable idempotent money saves: repeated creates of payments, invoices, expenses, credits,
 * credit refunds, other income, bills, bill payments and tax payments count once across restarts
 * and concurrent requests, refuse changed payloads with 409, leave refused saves free to retry,
 * accept blank/missing ids, scope ids per user and kind, and never leak records a member can no
 * longer see.
 */
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createWorkerSqliteDatabase } from "../../db/client";
import { MIGRATIONS, migrateDatabase } from "../../db/migrations";
import { fakeDurableObjectStorage } from "../../db/test-durable-object-storage";
import { ensureDefaultChartOfAccounts } from "../repositories/chart-of-accounts";
import { writeSettingsSection } from "../settings-store";
import { storeSavedCard } from "../payments/saved-cards";
import { getOrCreatePublicToken } from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { vi } from "vite-plus/test";

type TestApp = ReturnType<typeof createTestApp>;

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  while (cleanup.length) cleanup.pop()!();
});

async function inviteMember(
  app: TestApp,
  ownerCookie: string,
  role: string,
  email: string,
): Promise<{ userSourceId: string; cookie: string }> {
  app.setCookie(ownerCookie);
  const res = await app.request("POST", "/api/team-members", {
    firstName: "Alex",
    lastName: "Example",
    email,
    role,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const userSourceId = String(res.json.data.sourceId);
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  app.setCookie("");
  expect(
    (
      await app.request("POST", "/api/auth/reset-password", {
        token,
        password: `pw-${crypto.randomUUID()}`,
      })
    ).status,
  ).toBe(200);
  const cookie = app.getCookie();
  app.setCookie(ownerCookie);
  return { userSourceId, cookie };
}

function openBook(prev?: { raw: Database.Database; app: TestApp }) {
  const raw = new Database(prev ? prev.raw.serialize() : ":memory:");
  const storage = fakeDurableObjectStorage(raw);
  const database = createWorkerSqliteDatabase(storage);
  const app = createTestApp({}, { database, directory: prev?.app.directory });
  cleanup.push(() => {
    app.close();
    raw.close();
  });
  if (prev) app.setCookie(prev.app.getCookie());
  const req = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    app.request(method, path, body, headers);
  const count = (table: string) =>
    Number(raw.prepare(`SELECT count(*) FROM ${table}`).pluck().get());
  return { raw, app, req, count };
}

async function setupBook() {
  const b = openBook();
  expect(
    (await b.req("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (await b.req("POST", "/api/resources/clients", { organization: "Acme Inc." })).json
    .data;
  const vendor = (await b.req("POST", "/api/resources/billVendors", { name: "Paper Co" })).json
    .data;
  const invoice = (
    await b.req("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      status: "sent",
      createDate: "2026-02-01",
      dueDate: "2026-03-01",
      lines: [{ name: "Design", qty: 1, unitCost: 200 }],
    })
  ).json.data;
  const bill = (
    await b.req("POST", "/api/resources/bills", {
      vendorSourceId: vendor.sourceId,
      currencyCode: "USD",
      status: "unpaid",
      issueDate: "2026-02-01",
      dueDate: "2026-03-01",
      lines: [{ description: "Supplies", amount: 150 }],
    })
  ).json.data;
  const credit = (
    await b.req("POST", "/api/resources/creditNotes", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      date: "2026-02-01",
      lines: [{ name: "Credit", qty: 1, unitCost: 100 }],
    })
  ).json.data;
  return { b, client, vendor, invoice, bill, credit };
}

describe("durable money saves across restart", () => {
  it("records a payment once across a restart, keeps .data, and refuses changed details with 409", async () => {
    const { b, invoice, client } = await setupBook();
    const body = {
      invoiceSourceId: invoice.sourceId,
      clientSourceId: client.sourceId,
      amount: "40.00",
      date: "2026-02-10",
      type: "Check",
      clientRequestId: "pay-restart-1",
    };
    const first = await b.req("POST", "/api/resources/payments", body);
    expect(first.status).toBe(201);
    expect(first.json.data.sourceId).toBeTruthy();
    expect(first.json.replayed).toBeUndefined();

    // Restart: new app instance on the serialized SQLite database.
    const next = openBook(b);
    // Same details with different key order still replays with the same shape and .data.
    const { amount, ...rest } = body;
    const repeat = await next.req("POST", "/api/resources/payments", { amount, ...rest });
    expect(repeat.status).toBe(201);
    expect(repeat.json.replayed).toBe(true);
    expect(repeat.json.data.sourceId).toBe(first.json.data.sourceId);
    expect(repeat.json.data.amount).toBe("40.00");

    // Different details ($60 instead of $40) with the same id gets 409.
    const changed = await next.req("POST", "/api/resources/payments", {
      ...body,
      amount: "60.00",
    });
    expect(changed.status).toBe(409);
    expect(changed.json.error).toMatch(/different details/i);

    expect(next.count("payments")).toBe(1);
    expect(next.raw.prepare("SELECT sum(amount) FROM payments").pluck().get()).toBe(40);
  });

  it("records every money kind once across a restart and refuses changed payloads with 409", async () => {
    const { b, client, vendor, invoice, bill, credit } = await setupBook();

    ensureDefaultChartOfAccounts(b.app.db, "USD");
    const cases: Array<{
      label: string;
      path: string;
      body: Record<string, unknown>;
      changed: Record<string, unknown>;
      expectedStatus: number;
      table: string;
      countBefore: number;
      idOf: (json: Record<string, any>) => string;
    }> = [
      {
        label: "invoice",
        path: "/api/resources/invoices",
        body: {
          clientSourceId: client.sourceId,
          currencyCode: "USD",
          status: "sent",
          createDate: "2026-02-05",
          lines: [{ name: "Audit", qty: 1, unitCost: 75 }],
          clientRequestId: "inv-restart-1",
        },
        changed: {
          clientSourceId: client.sourceId,
          currencyCode: "USD",
          status: "sent",
          createDate: "2026-02-05",
          lines: [{ name: "Audit", qty: 1, unitCost: 90 }],
          clientRequestId: "inv-restart-1",
        },
        expectedStatus: 201,
        table: "invoices",
        countBefore: b.count("invoices"),
        idOf: (j) => j.data.sourceId,
      },
      {
        label: "expense via /api/resources/expenses",
        path: "/api/resources/expenses",
        body: {
          vendor: "Office Depot",
          amount: "25.00",
          date: "2026-02-05",
          clientRequestId: "exp-res-restart-1",
        },
        changed: {
          vendor: "Office Depot",
          amount: "35.00",
          date: "2026-02-05",
          clientRequestId: "exp-res-restart-1",
        },
        expectedStatus: 201,
        table: "expenses",
        countBefore: b.count("expenses"),
        idOf: (j) => j.data.sourceId,
      },
      {
        label: "expense via /api/expenses",
        path: "/api/expenses",
        body: {
          vendor: "Cloud Host",
          amount: "19.00",
          date: "2026-02-06",
          clientRequestId: "exp-api-restart-1",
        },
        changed: {
          vendor: "Cloud Host",
          amount: "29.00",
          date: "2026-02-06",
          clientRequestId: "exp-api-restart-1",
        },
        expectedStatus: 201,
        table: "expenses",
        countBefore: b.count("expenses") + 1,
        idOf: (j) => j.data.sourceId,
      },
      {
        label: "manual journal entry",
        path: "/api/resources/manualJournalEntries",
        body: {
          name: "Owner deposit",
          userEnteredDate: "2026-02-05",
          currencyCode: "USD",
          lines: [
            { accountSourceId: "default-1000", debit: "1000.00", credit: 0 },
            { accountSourceId: "default-3000", debit: 0, credit: "1000.00" },
          ],
          clientRequestId: "je-restart-1",
        },
        changed: {
          name: "Owner deposit",
          userEnteredDate: "2026-02-05",
          currencyCode: "USD",
          lines: [
            { accountSourceId: "default-1000", debit: "2000.00", credit: 0 },
            { accountSourceId: "default-3000", debit: 0, credit: "2000.00" },
          ],
          clientRequestId: "je-restart-1",
        },
        expectedStatus: 201,
        table: "manual_journal_entries",
        countBefore: b.count("manual_journal_entries"),
        idOf: (j) => j.data.sourceId,
      },
      {
        label: "credit note",
        path: "/api/resources/creditNotes",
        body: {
          clientSourceId: client.sourceId,
          currencyCode: "USD",
          date: "2026-02-06",
          lines: [{ name: "Goodwill", qty: 1, unitCost: 30 }],
          clientRequestId: "cn-restart-1",
        },
        changed: {
          clientSourceId: client.sourceId,
          currencyCode: "USD",
          date: "2026-02-06",
          lines: [{ name: "Goodwill", qty: 1, unitCost: 45 }],
          clientRequestId: "cn-restart-1",
        },
        expectedStatus: 201,
        table: "credit_notes",
        countBefore: b.count("credit_notes"),
        idOf: (j) => j.data.sourceId,
      },
      {
        label: "other income",
        path: "/api/resources/otherIncomes",
        body: {
          sourceName: "Affiliate",
          categoryName: "Other",
          paymentType: "Bank Transfer",
          amount: "50.00",
          currencyCode: "USD",
          date: "2026-02-06",
          clientRequestId: "oi-restart-1",
        },
        changed: {
          sourceName: "Affiliate",
          categoryName: "Other",
          paymentType: "Bank Transfer",
          amount: "80.00",
          currencyCode: "USD",
          date: "2026-02-06",
          clientRequestId: "oi-restart-1",
        },
        expectedStatus: 201,
        table: "other_incomes",
        countBefore: b.count("other_incomes"),
        idOf: (j) => j.data.sourceId,
      },
      {
        label: "bill",
        path: "/api/resources/bills",
        body: {
          vendorSourceId: vendor.sourceId,
          currencyCode: "USD",
          status: "unpaid",
          issueDate: "2026-02-06",
          lines: [{ description: "Hosting", amount: 65 }],
          clientRequestId: "bill-restart-1",
        },
        changed: {
          vendorSourceId: vendor.sourceId,
          currencyCode: "USD",
          status: "unpaid",
          issueDate: "2026-02-06",
          lines: [{ description: "Hosting", amount: 95 }],
          clientRequestId: "bill-restart-1",
        },
        expectedStatus: 201,
        table: "bills",
        countBefore: b.count("bills"),
        idOf: (j) => j.data.sourceId,
      },
      {
        label: "bill payment",
        path: "/api/resources/billPayments",
        body: {
          billSourceId: bill.sourceId,
          vendorSourceId: vendor.sourceId,
          amount: "50.00",
          currencyCode: "USD",
          date: "2026-02-07",
          type: "Check",
          clientRequestId: "billpay-restart-1",
        },
        changed: {
          billSourceId: bill.sourceId,
          vendorSourceId: vendor.sourceId,
          amount: "70.00",
          currencyCode: "USD",
          date: "2026-02-07",
          type: "Check",
          clientRequestId: "billpay-restart-1",
        },
        expectedStatus: 201,
        table: "bill_payments",
        countBefore: b.count("bill_payments"),
        idOf: (j) => j.data.sourceId,
      },
      {
        label: "tax payment",
        path: "/api/tax-payments",
        body: {
          taxName: "GST",
          date: "2026-02-08",
          amount: "42.50",
          currencyCode: "USD",
          clientRequestId: "taxpay-restart-1",
        },
        changed: {
          taxName: "GST",
          date: "2026-02-08",
          amount: "62.50",
          currencyCode: "USD",
          clientRequestId: "taxpay-restart-1",
        },
        expectedStatus: 201,
        table: "tax_payments",
        countBefore: b.count("tax_payments"),
        idOf: (j) => j.sourceId,
      },
      {
        label: "credit refund",
        path: `/api/resources/creditNotes/${credit.sourceId}/actions/refund_credit`,
        body: {
          amount: "21.00",
          date: "2026-02-08",
          method: "Check",
          clientRequestId: "refund-restart-1",
        },
        changed: {
          amount: "31.00",
          date: "2026-02-08",
          method: "Check",
          clientRequestId: "refund-restart-1",
        },
        expectedStatus: 200,
        table: "credit_notes",
        countBefore: b.count("credit_notes"),
        idOf: (j) => `${j.data.sourceId}:${j.refund.id}`,
      },
      {
        label: "apply credit",
        path: `/api/resources/invoices/${invoice.sourceId}/actions/apply_credit`,
        body: {
          creditNoteSourceId: credit.sourceId,
          amount: "15.00",
          date: "2026-02-09",
          requestId: "apply-restart-1",
        },
        changed: {
          creditNoteSourceId: credit.sourceId,
          amount: "25.00",
          date: "2026-02-09",
          requestId: "apply-restart-1",
        },
        expectedStatus: 200,
        table: "payments",
        countBefore: b.count("payments"),
        idOf: (j) => j.payment.sourceId,
      },
    ];

    const firstIds = new Map<string, string>();
    for (const c of cases) {
      const res = await b.req("POST", c.path, c.body);
      expect(res.status, `${c.label}: ${JSON.stringify(res.json)}`).toBe(c.expectedStatus);
      expect(res.json.replayed, c.label).toBeUndefined();
      firstIds.set(c.label, c.idOf(res.json));
    }

    // Restart on the same database.
    const next = openBook(b);
    for (const c of cases) {
      const replay = await next.req("POST", c.path, c.body);
      expect(replay.status, `replay ${c.label}: ${JSON.stringify(replay.json)}`).toBe(
        c.expectedStatus,
      );
      expect(replay.json.replayed, `replay flag ${c.label}`).toBe(true);
      expect(c.idOf(replay.json), `replay id ${c.label}`).toBe(firstIds.get(c.label));

      const conflict = await next.req("POST", c.path, c.changed);
      expect(conflict.status, `conflict ${c.label}`).toBe(409);
    }

    // Exact counts: every create added 1 record; credit refund + apply credit reduced 100 -> 64.
    expect(next.count("invoices")).toBe(2);
    expect(next.count("expenses")).toBe(2);
    expect(next.count("credit_notes")).toBe(2);
    expect(next.count("other_incomes")).toBe(1);
    expect(next.count("bills")).toBe(2);
    expect(next.count("bill_payments")).toBe(1);
    expect(next.count("tax_payments")).toBe(1);
    expect(next.count("manual_journal_entries")).toBe(1);
    expect(next.count("payments")).toBe(1);
    expect(
      Number(
        next.raw
          .prepare("SELECT remaining_amount FROM credit_notes WHERE source_id = ?")
          .pluck()
          .get(credit.sourceId),
      ),
    ).toBe(64);
  });
});

describe("refused saves, blank ids, concurrency, scoping, and visibility", () => {
  it("leaves nothing behind when a save is refused so the corrected save succeeds with the same id", async () => {
    const { b, invoice, credit } = await setupBook();

    // Refused payment (bad amount) -> fix -> succeeds with same id.
    const badPay = await b.req("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "10.005",
      date: "2026-02-10",
      clientRequestId: "retry-pay-1",
    });
    expect(badPay.status).toBe(400);
    expect(b.count("request_receipts")).toBe(0);
    const okPay = await b.req("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "10.00",
      date: "2026-02-10",
      clientRequestId: "retry-pay-1",
    });
    expect(okPay.status).toBe(201);
    expect(okPay.json.replayed).toBeUndefined();

    // Refused tax payment (locked month) -> unlock -> succeeds with same id.
    writeSettingsSection(b.app.db, "accounting", { financialLockDate: "2026-02-28" });
    const lockedTax = await b.req("POST", "/api/tax-payments", {
      taxName: "GST",
      date: "2026-02-15",
      amount: "20.00",
      clientRequestId: "retry-tax-1",
    });
    expect(lockedTax.status).toBe(409);
    expect(b.count("tax_payments")).toBe(0);
    writeSettingsSection(b.app.db, "accounting", { financialLockDate: null });
    const okTax = await b.req("POST", "/api/tax-payments", {
      taxName: "GST",
      date: "2026-02-15",
      amount: "20.00",
      clientRequestId: "retry-tax-1",
    });
    expect(okTax.status).toBe(201);

    // Refused credit refund (more than remaining) -> fix -> succeeds with same id.
    const badRefund = await b.req(
      "POST",
      `/api/resources/creditNotes/${credit.sourceId}/actions/refund_credit`,
      { amount: "500.00", date: "2026-02-15", method: "Check", clientRequestId: "retry-ref-1" },
    );
    expect(badRefund.status).toBe(400);
    const okRefund = await b.req(
      "POST",
      `/api/resources/creditNotes/${credit.sourceId}/actions/refund_credit`,
      { amount: "25.00", date: "2026-02-15", method: "Check", clientRequestId: "retry-ref-1" },
    );
    expect(okRefund.status).toBe(200);
    expect(okRefund.json.replayed).toBeUndefined();
  });

  it("accepts blank and missing ids without 400 and never guesses two equal saves are the same", async () => {
    const { b, invoice } = await setupBook();
    for (const id of [undefined, null, "", "   "]) {
      const body: Record<string, unknown> = {
        invoiceSourceId: invoice.sourceId,
        amount: "10.00",
        date: "2026-02-10",
        type: "Check",
      };
      if (id !== undefined) body.clientRequestId = id;
      const res = await b.req("POST", "/api/resources/payments", body);
      expect(res.status, `payment id=${JSON.stringify(id)}`).toBe(201);
    }
    expect(b.count("payments")).toBe(4);
    expect(b.count("request_receipts")).toBe(0);

    // Same for tax payments and /api/expenses.
    expect(
      (
        await b.req("POST", "/api/tax-payments", {
          taxName: "GST",
          date: "2026-02-10",
          amount: "5.00",
          clientRequestId: "",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await b.req("POST", "/api/tax-payments", {
          taxName: "GST",
          date: "2026-02-10",
          amount: "5.00",
          clientRequestId: "   ",
        })
      ).status,
    ).toBe(201);
    expect(b.count("tax_payments")).toBe(2);
    expect(b.count("request_receipts")).toBe(0);
  });

  it("handles two concurrent requests with one id safely (same details -> 1 record; different -> 409)", async () => {
    const { b, invoice, bill } = await setupBook();
    const payBody = {
      invoiceSourceId: invoice.sourceId,
      amount: "25.00",
      date: "2026-02-10",
      type: "Check",
      clientRequestId: "conc-pay-1",
    };
    const [p1, p2] = await Promise.all([
      b.req("POST", "/api/resources/payments", payBody),
      b.req("POST", "/api/resources/payments", payBody),
    ]);
    expect([p1.status, p2.status]).toEqual([201, 201]);
    expect(p1.json.data.sourceId).toBe(p2.json.data.sourceId);
    expect(b.count("payments")).toBe(1);

    // Concurrent requests with one id and different amounts: one wins (201), the other gets 409.
    const [d1, d2] = await Promise.all([
      b.req("POST", "/api/resources/billPayments", {
        billSourceId: bill.sourceId,
        amount: "30.00",
        date: "2026-02-10",
        type: "Check",
        clientRequestId: "conc-billpay-diff",
      }),
      b.req("POST", "/api/resources/billPayments", {
        billSourceId: bill.sourceId,
        amount: "45.00",
        date: "2026-02-10",
        type: "Check",
        clientRequestId: "conc-billpay-diff",
      }),
    ]);
    expect([d1.status, d2.status].sort((a, b) => a - b)).toEqual([201, 409]);
    expect(b.count("bill_payments")).toBe(1);

    // Concurrent tax payments with one id.
    const taxBody = {
      taxName: "GST",
      date: "2026-02-10",
      amount: "12.00",
      clientRequestId: "conc-tax-1",
    };
    const [t1, t2] = await Promise.all([
      b.req("POST", "/api/tax-payments", taxBody),
      b.req("POST", "/api/tax-payments", taxBody),
    ]);
    expect([t1.status, t2.status]).toEqual([201, 201]);
    expect(t1.json.sourceId).toBe(t2.json.sourceId);
    expect(b.count("tax_payments")).toBe(1);
  });

  it("scopes ids to the person and kind of record, and never leaks a record after access is revoked", async () => {
    const { b, invoice, client } = await setupBook();
    const clientB = (await b.req("POST", "/api/resources/clients", { organization: "Initech LLC" }))
      .json.data;
    const ownerCookie = b.app.getCookie();

    // Add a second admin member with limited Client Access (Client A only).
    const admin = await inviteMember(b.app, ownerCookie, "admin", "admin@example.com");
    const setAccess = await b.req("PUT", `/api/team-members/${admin.userSourceId}`, {
      clientAccess: { mode: "specific", clientIds: [client.sourceId] },
    });
    expect(setAccess.status).toBe(200);

    // Owner and Admin use the EXACT same clientRequestId on payments -> neither blocks or sees the other.
    const ownerPay = await b.req("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "30.00",
      date: "2026-02-10",
      type: "Check",
      clientRequestId: "shared-id-1",
    });
    expect(ownerPay.status).toBe(201);

    b.app.setCookie(admin.cookie);
    const adminPay = await b.req("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "45.00",
      date: "2026-02-10",
      type: "Check",
      clientRequestId: "shared-id-1",
    });
    expect(adminPay.status).toBe(201);
    expect(adminPay.json.replayed).toBeUndefined();
    expect(adminPay.json.data.sourceId).not.toBe(ownerPay.json.data.sourceId);
    expect(b.count("payments")).toBe(2);

    // Same user using the same id for a different kind of record (invoices vs payments) -> allowed.
    const adminInv = await b.req("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      status: "sent",
      createDate: "2026-02-10",
      lines: [{ name: "Consulting", qty: 1, unitCost: 50 }],
      clientRequestId: "shared-id-1",
    });
    expect(adminInv.status).toBe(201);

    // Owner revokes Admin's access to Client A (now Client B only).
    b.app.setCookie(ownerCookie);
    expect(
      (
        await b.req("PUT", `/api/team-members/${admin.userSourceId}`, {
          clientAccess: { mode: "specific", clientIds: [clientB.sourceId] },
        })
      ).status,
    ).toBe(200);

    // Admin replays their earlier Client A invoice/payment id -> 404, never leaks the record, never duplicates!
    b.app.setCookie(admin.cookie);
    const leakedInv = await b.req("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      status: "sent",
      createDate: "2026-02-10",
      lines: [{ name: "Consulting", qty: 1, unitCost: 50 }],
      clientRequestId: "shared-id-1",
    });
    expect(leakedInv.status).toBe(404);
    expect(leakedInv.json.data).toBeUndefined();

    const leakedPay = await b.req("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "45.00",
      date: "2026-02-10",
      type: "Check",
      clientRequestId: "shared-id-1",
    });
    expect(leakedPay.status).toBe(404);
    expect(leakedPay.json.data).toBeUndefined();
    expect(b.count("payments")).toBe(2);
  });

  it("keeps only money saves in request_receipts (no draft edits, settings, or non-money creates)", async () => {
    const { b, invoice } = await setupBook();
    expect(b.count("request_receipts")).toBe(0);

    // Non-money creates and draft edits with clientRequestId write 0 rows to request_receipts.
    expect(
      (
        await b.req("POST", "/api/resources/clients", {
          organization: "Globex",
          clientRequestId: "non-money-client-1",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await b.req("PUT", `/api/resources/invoices/${invoice.sourceId}`, {
          notes: "Updated note",
          clientRequestId: "edit-invoice-1",
        })
      ).status,
    ).toBe(200);
    expect(b.count("request_receipts")).toBe(0);

    // One money save with an id adds exactly 1 row.
    expect(
      (
        await b.req("POST", "/api/resources/payments", {
          invoiceSourceId: invoice.sourceId,
          amount: "10.00",
          date: "2026-02-10",
          clientRequestId: "one-row-1",
        })
      ).status,
    ).toBe(201);
    expect(b.count("request_receipts")).toBe(1);
  });

  it("handles deleted-and-restored records, JPY/KWD currencies, and older DB upgrade", async () => {
    const { b, client } = await setupBook();

    // JPY and KWD invoices + payments replay cleanly across restart.
    for (const [currencyCode, unitCost, payAmount] of [
      ["JPY", 1500, "1500"],
      ["KWD", 10.255, "10.255"],
    ] as const) {
      const inv = (
        await b.req("POST", "/api/resources/invoices", {
          clientSourceId: client.sourceId,
          currencyCode,
          status: "sent",
          createDate: "2026-02-01",
          lines: [{ name: `Work ${currencyCode}`, qty: 1, unitCost }],
          clientRequestId: `inv-${currencyCode}`,
        })
      ).json.data;
      const first = await b.req("POST", "/api/resources/payments", {
        invoiceSourceId: inv.sourceId,
        amount: payAmount,
        currencyCode,
        date: "2026-02-10",
        clientRequestId: `pay-${currencyCode}`,
      });
      expect(first.status).toBe(201);
      const restarted = openBook(b);
      const replay = await restarted.req("POST", "/api/resources/payments", {
        invoiceSourceId: inv.sourceId,
        amount: payAmount,
        currencyCode,
        date: "2026-02-10",
        clientRequestId: `pay-${currencyCode}`,
      });
      expect(replay.status).toBe(201);
      expect(replay.json.replayed).toBe(true);
      expect(replay.json.data.sourceId).toBe(first.json.data.sourceId);
    }

    // Deleted and restored payment: a repeat while deleted says so, and makes no second payment.
    const inv = (
      await b.req("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        currencyCode: "USD",
        status: "sent",
        createDate: "2026-02-01",
        lines: [{ name: "Work", qty: 1, unitCost: 100 }],
      })
    ).json.data;
    const payBody = {
      invoiceSourceId: inv.sourceId,
      amount: "20.00",
      date: "2026-02-10",
      clientRequestId: "del-restore-pay",
    };
    const created = await b.req("POST", "/api/resources/payments", payBody);
    expect(created.status).toBe(201);
    const payId = created.json.data.sourceId;
    expect((await b.req("DELETE", `/api/resources/payments/${payId}`)).status).toBe(200);
    const afterDelete = await b.req("POST", "/api/resources/payments", payBody);
    expect(afterDelete.status).toBe(409);
    expect(afterDelete.json.error).toContain("deleted");
    expect(b.count("payments")).toBe(3); // JPY + KWD + this 1
    // Restore the payment and replay again: still the same payment, now active again.
    expect(
      (await b.req("POST", `/api/resources/payments/${payId}/actions/undelete`, {})).status,
    ).toBe(200);
    const afterRestore = await b.req("POST", "/api/resources/payments", payBody);
    expect(afterRestore.status).toBe(201);
    expect(afterRestore.json.replayed).toBe(true);
    expect(afterRestore.json.data.sourceId).toBe(payId);
    expect(afterRestore.json.data.visibilityState).toBe(0);
    expect(b.count("payments")).toBe(3);

    // Hard-deleted tax payment: replay refuses with 409 instead of creating a duplicate.
    const taxBody = {
      taxName: "GST",
      date: "2026-02-10",
      amount: "15.00",
      clientRequestId: "tax-1",
    };
    const taxCreated = await b.req("POST", "/api/tax-payments", taxBody);
    expect(taxCreated.status).toBe(201);
    const taxReplay = await b.req("POST", "/api/tax-payments", taxBody);
    expect(taxReplay.status).toBe(201);
    expect(taxReplay.json.replayed).toBe(true);
    expect(taxReplay.json.sourceId).toBe(taxCreated.json.sourceId);
    expect((await b.req("DELETE", `/api/tax-payments/${taxCreated.json.sourceId}`)).status).toBe(
      200,
    );
    const afterTaxDelete = await b.req("POST", "/api/tax-payments", taxBody);
    expect(afterTaxDelete.status).toBe(409);
    expect(b.count("tax_payments")).toBe(0);

    // Older database (before migration 69) upgrades cleanly.
    const oldDb = new Database(":memory:");
    cleanup.push(() => oldDb.close());
    oldDb.exec(
      "CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);",
    );
    for (const m of MIGRATIONS.filter((m) => m.id < 69)) {
      m.up(oldDb);
      oldDb
        .prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, 't')")
        .run(m.id, m.name);
    }
    expect(migrateDatabase(oldDb).join()).toContain("request_receipts");
    expect(migrateDatabase(oldDb)).toEqual([]);
  });

  it("lets two clients in the client portal pay with the same requestId without colliding", async () => {
    const raw = new Database(":memory:");
    const storage = fakeDurableObjectStorage(raw);
    const database = createWorkerSqliteDatabase(storage);
    const app = createTestApp(
      {
        stripeSecretKey: "sk_test_portal_two_clients",
        stripeWebhookSecret: "whsec_portal_two_clients",
      },
      { database },
    );
    cleanup.push(() => {
      app.close();
      raw.close();
    });
    const req = (m: string, p: string, body?: unknown, headers?: Record<string, string>) =>
      app.request(m, p, body, headers);
    expect(
      (await req("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
    ).toBe(200);
    writeSettingsSection(app.db, "payments", { stripe: true });
    const client1 = (
      await req("POST", "/api/resources/clients", {
        organization: "Client One",
        email: "one@example.com",
      })
    ).json.data;
    const client2 = (
      await req("POST", "/api/resources/clients", {
        organization: "Client Two",
        email: "two@example.com",
      })
    ).json.data;
    const makeInv = async (clientSourceId: string) =>
      (
        await req("POST", "/api/resources/invoices", {
          clientSourceId,
          currencyCode: "USD",
          status: "sent",
          createDate: "2026-02-01",
          lines: [{ name: "Service", qty: 1, unitCost: 50 }],
        })
      ).json.data;
    const inv1 = await makeInv(client1.sourceId);
    const inv2 = await makeInv(client2.sourceId);
    storeSavedCard(app.db, client1.sourceId, {
      customerId: "cus_one",
      paymentMethodId: "pm_one",
      brand: "visa",
      last4: "4242",
      expMonth: 4,
      expYear: 2031,
      methodType: "card",
    });
    storeSavedCard(app.db, client2.sourceId, {
      customerId: "cus_two",
      paymentMethodId: "pm_two",
      brand: "visa",
      last4: "4242",
      expMonth: 4,
      expYear: 2031,
      methodType: "card",
    });

    const intents = new Map<string, Record<string, unknown>>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = new URL(String(url));
        const method = init?.method ?? "GET";
        const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
        if (method === "POST" && u.pathname === "/v1/payment_intents") {
          const id = `pi_portal_${intents.size + 1}`;
          const amount = Number(params.get("amount"));
          const metadata: Record<string, string> = {};
          for (const [k, v] of params) {
            const m = /^metadata\[(.+)\]$/.exec(k);
            if (m) metadata[m[1]] = v;
          }
          const pi = {
            id,
            object: "payment_intent",
            amount,
            amount_received: amount,
            currency: params.get("currency"),
            customer: params.get("customer"),
            status: "succeeded",
            metadata,
            latest_charge: {
              id: `ch_portal_${intents.size + 1}`,
              payment_method_details: { type: "card", card: {} },
            },
          };
          intents.set(id, pi);
          return Response.json(pi);
        }
        const get = /^\/v1\/payment_intents\/([^/]+)$/.exec(u.pathname);
        if (method === "GET" && get && intents.has(get[1])) {
          return Response.json(intents.get(get[1]));
        }
        return Response.json({ data: [] });
      }),
    );

    const pay = async (clientSourceId: string, email: string, inv: typeof inv1) => {
      const token = getOrCreatePublicToken(app.sqlite, "invoice", inv.sourceId);
      const sess = createClientPortalSession(app.sqlite, clientSourceId, email);
      const res = await app.app.request("https://books.example.com/api/portal/pay-saved", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "10.55.0.1",
          Cookie: `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(sess.token)}`,
        },
        body: JSON.stringify({
          token,
          amount: inv.amount,
          currencyCode: inv.currencyCode,
          requestId: "same-portal-req-1",
        }),
      });
      return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
    };

    const r1 = await pay(client1.sourceId, "one@example.com", inv1);
    const r2 = await pay(client2.sourceId, "two@example.com", inv2);
    expect(r1.status, JSON.stringify(r1.json)).toBe(200);
    expect(r2.status, JSON.stringify(r2.json)).toBe(200);
    expect(r1.json.data.status).toBe("succeeded");
    expect(r2.json.data.status).toBe("succeeded");
    expect(Number(raw.prepare("SELECT count(*) FROM payments").pluck().get())).toBe(2);
  });

  it("shares scope across otherIncome/otherIncomes aliases, covers mark-bill-payment, drafts, and mileage across restart, and uses only the PK index", async () => {
    const { b, vendor, bill } = await setupBook();

    // Alias check: otherIncome and otherIncomes share the same scope.
    const oiBody = {
      sourceName: "Referral",
      categoryName: "Other",
      paymentType: "Check",
      amount: "33.00",
      currencyCode: "USD",
      date: "2026-02-11",
      clientRequestId: "oi-alias-1",
    };
    const oi1 = await b.req("POST", "/api/resources/otherIncome", oiBody);
    expect(oi1.status).toBe(201);
    const oi2 = await b.req("POST", "/api/resources/otherIncomes", oiBody);
    expect(oi2.status).toBe(201);
    expect(oi2.json.replayed).toBe(true);
    expect(oi2.json.data.sourceId).toBe(oi1.json.data.sourceId);
    expect(b.count("other_incomes")).toBe(1);

    // Mark expense as bill payment replays across restart instead of 409.
    const exp = (
      await b.req("POST", "/api/resources/expenses", {
        vendor: "Paper Co",
        amount: "25.00",
        currencyCode: "USD",
        date: "2026-02-11",
      })
    ).json.data;
    const markBody = {
      sourceIds: [exp.sourceId],
      billSourceId: bill.sourceId,
      clientRequestId: "mark-bp-1",
    };
    const m1 = await b.req("POST", "/api/expenses/mark-bill-payment", markBody);
    expect(m1.status, JSON.stringify(m1.json)).toBe(200);
    const next1 = openBook(b);
    const m2 = await next1.req("POST", "/api/expenses/mark-bill-payment", markBody);
    expect(m2.status).toBe(200);
    expect(m2.json.replayed).toBe(true);
    expect(next1.count("bill_payments")).toBe(1);

    // Mileage trip + expense replays across restart.
    const tripBody = {
      date: "2026-02-12",
      distance: 10,
      rateId: "US",
      purpose: "Client visit",
      clientRequestId: "trip-1",
    };
    const tr1 = await b.req("POST", "/api/expenses/mileage", tripBody);
    expect(tr1.status, JSON.stringify(tr1.json)).toBe(201);
    const next2 = openBook(b);
    const tr2 = await next2.req("POST", "/api/expenses/mileage", tripBody);
    expect(tr2.status).toBe(201);
    expect(tr2.json.replayed).toBe(true);
    expect(tr2.json.data.source_id).toBe(tr1.json.data.source_id);
    expect(next2.count("mileage_trips")).toBe(1);

    // Exact index count on request_receipts: only the primary-key autoindex, 0 secondary indexes.
    const indexes = b.raw.prepare("PRAGMA index_list(request_receipts)").all() as Array<{
      name: string;
      origin: string;
    }>;
    expect(indexes).toHaveLength(1);
    expect(indexes[0].origin).toBe("pk");

    // Expense draft saved twice across restart creates 1 expense and replays with .data.
    b.raw
      .prepare(
        `INSERT INTO expense_drafts (source_id, staff_source_id, file_source_id, fields_json, review_json, created_at)
         VALUES ('draft-1', ?, NULL, ?, '{}', '2026-02-12T00:00:00Z')`,
      )
      .run(
        String(b.raw.prepare("SELECT source_id FROM users LIMIT 1").pluck().get()),
        JSON.stringify({
          vendor: "Cafe",
          amount: "14.50",
          date: "2026-02-12",
          currencyCode: "USD",
        }),
      );
    const draftBody = {
      vendor: "Cafe",
      amount: "14.50",
      date: "2026-02-12",
      currencyCode: "USD",
      clientRequestId: "draft-save-1",
    };
    const dr1 = await b.req("POST", "/api/expenses/drafts/draft-1", draftBody);
    expect(dr1.status, JSON.stringify(dr1.json)).toBe(201);
    const next3 = openBook(b);
    const dr2 = await next3.req("POST", "/api/expenses/drafts/draft-1", draftBody);
    expect(dr2.status).toBe(201);
    expect(dr2.json.replayed).toBe(true);
    expect(dr2.json.data.sourceId).toBe(dr1.json.data.sourceId);

    // Concurrent credit refunds with the same id record once; deleting the refund makes replay 409;
    // replaying does not emit duplicate audit/notification events.
    const cn = (
      await b.req("POST", "/api/resources/creditNotes", {
        clientSourceId: (
          await b.req("POST", "/api/resources/clients", { organization: "Beta Corp" })
        ).json.data.sourceId,
        currencyCode: "USD",
        date: "2026-02-01",
        lines: [{ name: "Credit", qty: 1, unitCost: 80 }],
      })
    ).json.data;
    const eventsBefore = Number(
      b.raw
        .prepare("SELECT count(*) FROM app_events WHERE type = 'creditNotes.refund_credit'")
        .pluck()
        .get(),
    );
    const refBody = {
      amount: "20.00",
      date: "2026-02-12",
      method: "Check",
      requestId: "conc-ref-1",
    };
    const [rf1, rf2] = await Promise.all([
      b.req("POST", `/api/resources/creditNotes/${cn.sourceId}/actions/refund_credit`, refBody),
      b.req("POST", `/api/resources/creditNotes/${cn.sourceId}/actions/refund_credit`, refBody),
    ]);
    expect([rf1.status, rf2.status]).toEqual([200, 200]);
    expect(rf1.json.refund.id).toBe(rf2.json.refund.id);
    const eventsAfter = Number(
      b.raw
        .prepare("SELECT count(*) FROM app_events WHERE type = 'creditNotes.refund_credit'")
        .pluck()
        .get(),
    );
    expect(eventsAfter - eventsBefore).toBe(1);
    expect(
      (
        await b.req("POST", `/api/resources/creditNotes/${cn.sourceId}/actions/delete_refund`, {
          refundId: rf1.json.refund.id,
        })
      ).status,
    ).toBe(200);
    const afterRefDelete = await b.req(
      "POST",
      `/api/resources/creditNotes/${cn.sourceId}/actions/refund_credit`,
      refBody,
    );
    expect(afterRefDelete.status).toBe(409);
    const refundPath = `/api/resources/creditNotes/${cn.sourceId}/actions/refund_credit`;
    const replacement = { amount: "15.00", date: "2026-02-12", clientRequestId: "replacement" };
    expect((await b.req("POST", refundPath, replacement)).status).toBe(200);
    const restarted = openBook(b);
    const oldRefund = await restarted.req("POST", refundPath, refBody);
    expect(oldRefund.status).toBe(409);
    expect(oldRefund.json.error).toContain("deleted");
    expect((await restarted.req("POST", refundPath, replacement)).json.replayed).toBe(true);
    expect(vendor.sourceId).toBeTruthy();
  });
});

describe("repeats and copies", () => {
  it("reads the id from the body only, not from a header", async () => {
    const { b } = await setupBook();
    const body = { taxName: "GST", date: "2026-02-10", amount: "15.00" };
    for (let i = 0; i < 2; i++)
      expect(
        (await b.req("POST", "/api/tax-payments", body, { "Idempotency-Key": "header-1" })).status,
      ).toBe(201);
    expect(b.count("tax_payments")).toBe(2);
    expect(b.count("request_receipts")).toBe(0);
  });

  it("lets two people apply a credit to one invoice with the same id", async () => {
    const { b, client, invoice, credit } = await setupBook();
    const ownerCookie = b.app.getCookie();
    const admin = await inviteMember(b.app, ownerCookie, "admin", "admin@example.com");
    expect(client.sourceId).toBeTruthy();
    const path = `/api/resources/invoices/${invoice.sourceId}/actions/apply_credit`;
    const body = { creditNoteSourceId: credit.sourceId, requestId: "credit-1" };
    expect((await b.req("POST", path, { ...body, amount: "10.00" })).status).toBe(200);
    b.app.setCookie(admin.cookie);
    const second = await b.req("POST", path, { ...body, amount: "15.00" });
    expect(second.status).toBe(200);
    expect(second.json.replayed).toBeUndefined();
    expect(second.json.payment.amount).toBe("15.00");
    expect(second.json.data.paidAmount).toBe("25.00");
    expect(b.count("payments")).toBe(2);
    // Each payment still names the request that recorded it, for a client whose answer was lost.
    const saved = await b.req("GET", `/api/resources/invoices/${invoice.sourceId}`);
    expect(
      saved.json.data.payments.map(
        (p: { rawJson: { request_id?: string } }) => p.rawJson.request_id,
      ),
    ).toEqual(["credit-1", "credit-1"]);
    expect((await b.req("POST", path, { ...body, amount: "15.00" })).json.replayed).toBe(true);
    expect(b.count("payments")).toBe(2);
  });

  it("invoices a retainer's next period once when the button is sent again", async () => {
    const { b, client } = await setupBook();
    const retainer = (
      await b.req("POST", "/api/resources/retainers", {
        clientSourceId: client.sourceId,
        title: "Monthly care",
        amount: "1000",
        currencyCode: "USD",
        period: "month",
        startDate: "2099-01-01",
      })
    ).json.data;
    const path = `/api/resources/retainers/${retainer.sourceId}/actions/generate_invoice`;
    const before = b.count("invoices");
    const body = { early: true, clientRequestId: "retainer-1" };
    const preview = await b.req("POST", path, { ...body, preview: true });
    expect(b.count("invoices")).toBe(before);
    expect(preview.status).toBe(400);
    expect((await b.req("POST", path, { ...body, early: false })).status).toBe(400);
    const [first, twin] = await Promise.all([b.req("POST", path, body), b.req("POST", path, body)]);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(twin.json.invoiceSourceId).toBe(first.json.invoiceSourceId);

    const next = openBook(b);
    const again = await next.req("POST", path, body);
    expect(again.status).toBe(200);
    expect(again.json.replayed).toBe(true);
    expect(again.json.invoiceSourceId).toBe(first.json.invoiceSourceId);
    expect(again.json.nextIssueDate).toBe(first.json.nextIssueDate);
    expect(next.count("invoices")).toBe(before + 1);

    // A new press bills the period after it.
    const later = await next.req("POST", path, { early: true, clientRequestId: "retainer-2" });
    expect(later.json.invoiceSourceId).not.toBe(first.json.invoiceSourceId);
    expect(next.count("invoices")).toBe(before + 2);
  });

  it("invoices a retainer's extra hours once, for one period, when the request is sent again", async () => {
    const { b, client } = await setupBook();
    const retainer = (
      await b.req("POST", "/api/resources/retainers", {
        clientSourceId: client.sourceId,
        title: "Monthly care",
        amount: "500",
        currencyCode: "USD",
        period: "month",
        startDate: "2026-01-01",
        hoursBudget: "10",
        rateAmount: "100",
      })
    ).json.data;
    // Two periods that have ended, each with hours over the 10 included.
    for (const [start, end, hours] of [
      ["2026-01-01", "2026-02-01", 12],
      ["2026-02-01", "2026-03-01", 13],
    ] as const) {
      b.raw
        .prepare(
          `INSERT OR IGNORE INTO retainer_periods (retainer_source_id, period_start, period_end, fee,
             hours_budget, excess_rate, currency_code, created_at)
           VALUES (?, ?, ?, '500.00', '10', '100.00', 'USD', 't')`,
        )
        .run(retainer.sourceId, start, end);
      const at = `${start.slice(0, 8)}15T10:00:00`;
      await b.req("POST", "/api/resources/timeEntries", {
        clientSourceId: client.sourceId,
        startedAt: at,
        localStartedAt: at,
        duration: hours * 3600,
        billable: true,
      });
    }
    const path = `/api/resources/retainers/${retainer.sourceId}/actions/invoice_excess`;
    const before = b.count("invoices");
    const preview = await b.req("POST", path, { clientRequestId: "extra-1", preview: true });
    expect(preview.status).toBe(400);
    expect(b.count("invoices")).toBe(before);
    const first = await b.req("POST", path, { clientRequestId: "extra-1" });
    expect(first.status, JSON.stringify(first.json)).toBe(200);

    const next = openBook(b);
    const again = await next.req("POST", path, { clientRequestId: "extra-1" });
    expect(again.json.invoiceSourceId).toBe(first.json.invoiceSourceId);
    expect(again.json.replayed).toBe(true);
    expect(next.count("invoices")).toBe(before + 1);

    // A new press bills the other period.
    const other = await next.req("POST", path, { clientRequestId: "extra-2" });
    expect(other.json.invoiceSourceId).not.toBe(first.json.invoiceSourceId);
    expect(next.count("invoices")).toBe(before + 2);
  });

  it("invoices a project, or a client's time, once when the request is sent again", async () => {
    const { b, client } = await setupBook();
    const project = (
      await b.req("POST", "/api/resources/projects", {
        title: "Website",
        clientSourceId: client.sourceId,
        projectType: "fixed_price",
        fixedPriceAmount: "1000.00",
      })
    ).json.data;
    await b.req("POST", "/api/expenses", {
      vendor: "Paper Co",
      amount: "50.00",
      date: "2026-01-15",
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      billable: true,
    });
    const path = `/api/resources/projects/${project.sourceId}/actions/generate_invoice`;
    const body = { includeExpenses: true, rebill: true, clientRequestId: "project-1" };
    const before = b.count("invoices");
    const first = await b.req("POST", path, body);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.expensesAdded).toBe(1);

    const next = openBook(b);
    const again = await next.req("POST", path, body);
    expect(again.json).toMatchObject({
      invoiceSourceId: first.json.invoiceSourceId,
      expensesAdded: 1,
      replayed: true,
    });
    expect(next.count("invoices")).toBe(before + 1);
    expect((await next.req("POST", path, { ...body, rebill: false })).status).toBe(409);
    // A new press bills the price again, as asked.
    await next.req("POST", path, { ...body, clientRequestId: "project-2" });
    expect(next.count("invoices")).toBe(before + 2);

    await next.req("POST", "/api/resources/timeEntries", {
      clientSourceId: client.sourceId,
      startedAt: "2026-01-15T10:00:00",
      duration: 3600,
      billable: true,
    });
    const time = "/api/resources/timeEntries/all/actions/generate_invoice";
    const pick = { clientSourceId: client.sourceId, rate: 90, clientRequestId: "time-1" };
    // A preview saves nothing, so it doesn't use up the id.
    expect((await next.req("POST", time, { ...pick, preview: true })).status).toBe(200);
    const made = await next.req("POST", time, pick);
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const repeat = await next.req("POST", time, pick);
    expect(repeat.json.invoiceSourceId).toBe(made.json.invoiceSourceId);
    expect(next.count("invoices")).toBe(before + 3);
    await next.req("DELETE", `/api/resources/invoices/${made.json.invoiceSourceId}`);
    expect((await next.req("POST", time, pick)).status).toBe(409);
  });

  it("records a payment with no invoice once as client credit when it is sent again", async () => {
    const { b, client } = await setupBook();
    const before = b.count("credit_notes");
    const body = {
      clientSourceId: client.sourceId,
      amount: "40.00",
      date: "2026-02-10",
      type: "Check",
      clientRequestId: "on-account-1",
    };
    const first = await b.req("POST", "/api/resources/payments", body);
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    expect(first.json.recordedAs).toBe("credit");

    const next = openBook(b);
    const again = await next.req("POST", "/api/resources/payments", body);
    expect(again.status).toBe(201);
    expect(again.json).toMatchObject({ recordedAs: "credit", replayed: true });
    expect(again.json.data.sourceId).toBe(first.json.data.sourceId);
    expect(next.count("credit_notes")).toBe(before + 1);
    const changed = await next.req("POST", "/api/resources/payments", { ...body, amount: "60.00" });
    expect(changed.status).toBe(409);

    await next.req("DELETE", `/api/resources/creditNotes/${first.json.data.sourceId}`);
    expect((await next.req("POST", "/api/resources/payments", body)).status).toBe(409);
    expect(next.count("credit_notes")).toBe(before + 1);
  });

  it("says so when a repeat asks for a bill payment or a trip that was deleted since", async () => {
    const { b, bill } = await setupBook();
    const expense = (
      await b.req("POST", "/api/expenses", {
        vendor: "Paper Co",
        amount: "25.00",
        date: "2026-02-11",
      })
    ).json.data;
    const mark = {
      sourceIds: [expense.sourceId],
      billSourceId: bill.sourceId,
      clientRequestId: "mark-1",
    };
    const paid = await b.req("POST", "/api/expenses/mark-bill-payment", mark);
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    const paymentId = paid.json.payments[0].billPaymentSourceId;
    expect((await b.req("DELETE", `/api/resources/billPayments/${paymentId}`)).status).toBe(200);
    const markAgain = await b.req("POST", "/api/expenses/mark-bill-payment", mark);
    expect(markAgain.status).toBe(409);
    expect(markAgain.json.error).toContain("already saved");

    const trip = {
      date: "2026-02-12",
      distance: 10,
      rateId: "US",
      purpose: "Client visit",
      clientRequestId: "trip-1",
    };
    const saved = await b.req("POST", "/api/expenses/mileage", trip);
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    const tripId = saved.json.data.source_id;
    expect((await b.req("DELETE", `/api/expenses/mileage/${tripId}`)).status).toBe(200);
    const tripAgain = await b.req("POST", "/api/expenses/mileage", trip);
    expect(tripAgain.status).toBe(409);
    expect(tripAgain.json.error).toContain("already saved");
    expect(b.count("mileage_trips")).toBe(0);
  });

  it("says so when a repeat asks for an applied credit, a copy or an expense that was deleted since", async () => {
    const { b, invoice, credit } = await setupBook();
    const repeatAfterDelete = async (
      path: string,
      body: Record<string, unknown>,
      deletePath: (saved: Record<string, any>) => string,
    ) => {
      const saved = await b.req("POST", path, body);
      expect(saved.status, path).toBeLessThan(300);
      expect((await b.req("DELETE", deletePath(saved.json))).status, path).toBe(200);
      const again = await b.req("POST", path, body);
      expect(again.status, path).toBe(409);
      expect(again.json.error, path).toContain("deleted");
    };
    await repeatAfterDelete(
      `/api/resources/invoices/${invoice.sourceId}/actions/apply_credit`,
      {
        creditNoteSourceId: credit.sourceId,
        amount: "60.00",
        date: "2026-02-05",
        requestId: "apply-1",
      },
      (j) => `/api/resources/payments/${j.payment.sourceId}`,
    );
    await repeatAfterDelete(
      `/api/resources/invoices/${invoice.sourceId}/actions/duplicate`,
      { clientRequestId: "copy-1" },
      (j) => `/api/resources/invoices/${j.sourceId}`,
    );
    await repeatAfterDelete(
      "/api/expenses",
      { vendor: "Example Cafe", amount: "12.00", date: "2026-02-12", clientRequestId: "expense-1" },
      (j) => `/api/expenses/${j.data.sourceId}`,
    );
  });

  it("keeps to the first credit when it was applied before ids were kept in the database", async () => {
    const { b, invoice, credit } = await setupBook();
    const path = `/api/resources/invoices/${invoice.sourceId}/actions/apply_credit`;
    const body = { creditNoteSourceId: credit.sourceId, amount: "40.00", requestId: "credit-old" };
    expect((await b.req("POST", path, body)).status).toBe(200);
    // As an older version saved it: the id on the payment itself, no receipt.
    b.raw.exec("DELETE FROM request_receipts");
    b.raw.exec("UPDATE payments SET raw_json = json_set(raw_json, '$.request_id', 'credit-old')");

    const again = await b.req("POST", path, { ...body, amount: 40 });
    expect(again.status).toBe(200);
    expect(again.json.replayed).toBe(true);
    expect((await b.req("POST", path, { ...body, amount: "80.00" })).status).toBe(409);
    expect((await b.req("POST", path, { ...body, creditNoteSourceId: "other" })).status).toBe(409);
    expect(b.count("payments")).toBe(1);
    const paymentPath = `/api/resources/payments/${again.json.payment.sourceId}`;
    expect((await b.req("DELETE", paymentPath)).status).toBe(200);
    const deleted = await b.req("POST", path, body);
    expect(deleted.status).toBe(409);
    expect(deleted.json.error).toContain("deleted");
    expect(b.count("payments")).toBe(1);
  });

  it("reads an id sent as a number, and tells apart long ids that start the same", async () => {
    const { b } = await setupBook();
    const send = (clientRequestId: unknown) =>
      b.req("POST", "/api/tax-payments", {
        taxName: "GST",
        date: "2026-02-10",
        amount: "15.00",
        clientRequestId,
      });
    await send(4512);
    expect((await send(4512)).json.replayed).toBe(true);
    expect((await send("4512")).json.replayed).toBe(true);
    expect(b.count("tax_payments")).toBe(1);
    const long = "x".repeat(200);
    await send(`${long}1`);
    expect((await send(`${long}2`)).json.replayed).toBeUndefined();
    expect(b.count("tax_payments")).toBe(3);
  });

  it("copies an invoice, a credit note and an expense once when Duplicate is sent again", async () => {
    const setup = await setupBook();
    let b = setup.b;
    const expense = (
      await b.req("POST", "/api/expenses", {
        vendor: "Paper Co",
        amount: "12.00",
        date: "2026-02-03",
      })
    ).json.data;
    for (const [resource, table, sourceId] of [
      ["invoices", "invoices", setup.invoice.sourceId],
      ["creditNotes", "credit_notes", setup.credit.sourceId],
      ["expenses", "expenses", expense.sourceId],
    ]) {
      const path = `/api/resources/${resource}/${sourceId}/actions/duplicate`;
      const before = b.count(table);
      const first = await b.req("POST", path, { clientRequestId: "copy-1" });
      expect(first.status, JSON.stringify(first.json)).toBe(200);
      b = openBook(b);
      const again = await b.req("POST", path, { clientRequestId: "copy-1" });
      expect(again.status).toBe(200);
      expect(again.json.replayed, resource).toBe(true);
      expect(again.json.sourceId).toBe(first.json.sourceId);
      expect(again.json.data.sourceId).toBe(first.json.sourceId);
      expect(b.count(table), resource).toBe(before + 1);
      // A new id, or none, is a second copy on purpose.
      const other = await b.req("POST", path, { clientRequestId: "copy-2" });
      expect(other.json.replayed).toBeUndefined();
      expect((await b.req("POST", path, {})).json.replayed).toBeUndefined();
      expect(b.count(table), resource).toBe(before + 3);
    }
    // Both names of other income are one kind of record.
    const income = (
      await b.req("POST", "/api/resources/otherIncomes", {
        source: "Sale",
        amount: "30.00",
        date: "2026-02-03",
      })
    ).json.data;
    const copyAs = (name: string) =>
      b.req("POST", `/api/resources/${name}/${income.sourceId}/actions/duplicate`, {
        clientRequestId: "copy-income",
      });
    const copied = await copyAs("otherIncome");
    expect(copied.status, JSON.stringify(copied.json)).toBe(200);
    expect((await copyAs("otherIncomes")).json.sourceId).toBe(copied.json.sourceId);
    expect(b.count("other_incomes")).toBe(2);
    // Copying something that isn't money keeps nothing.
    const kept = b.count("request_receipts");
    await b.req("POST", `/api/resources/clients/${setup.client.sourceId}/actions/duplicate`, {
      clientRequestId: "copy-3",
    });
    expect(b.count("request_receipts")).toBe(kept);
  });

  it("doesn't show a copy that has moved to a client the person can't see", async () => {
    const { b, client, invoice } = await setupBook();
    const other = (await b.req("POST", "/api/resources/clients", { organization: "Initech" })).json
      .data;
    const ownerCookie = b.app.getCookie();
    const admin = await inviteMember(b.app, ownerCookie, "admin", "admin@example.com");
    await b.req("PUT", `/api/team-members/${admin.userSourceId}`, {
      clientAccess: { mode: "specific", clientIds: [client.sourceId] },
    });
    b.app.setCookie(admin.cookie);
    const path = `/api/resources/invoices/${invoice.sourceId}/actions/duplicate`;
    const copy = await b.req("POST", path, { clientRequestId: "copy-1" });
    expect(copy.status).toBe(200);
    b.app.setCookie(ownerCookie);
    expect(
      (
        await b.req("PUT", `/api/resources/invoices/${copy.json.sourceId}`, {
          clientSourceId: other.sourceId,
        })
      ).status,
    ).toBe(200);
    b.app.setCookie(admin.cookie);
    const again = await b.req("POST", path, { clientRequestId: "copy-1" });
    expect(again.status).toBe(404);
    expect(again.json.data).toBeUndefined();
  });

  it("doesn't show an employee a copy that now belongs to someone else", async () => {
    const { b } = await setupBook();
    const employee = await inviteMember(b.app, b.app.getCookie(), "employee", "emp@example.com");
    b.app.setCookie(employee.cookie);
    const own = await b.req("POST", "/api/expenses", {
      vendor: "Paper Co",
      amount: "12.00",
      date: "2026-02-03",
    });
    expect(own.status, JSON.stringify(own.json)).toBe(201);
    const path = `/api/resources/expenses/${own.json.data.sourceId}/actions/duplicate`;
    const copy = await b.req("POST", path, { clientRequestId: "copy-1" });
    expect(copy.status, JSON.stringify(copy.json)).toBe(200);
    b.raw
      .prepare("UPDATE expenses SET staff_source_id = 'someone-else' WHERE source_id = ?")
      .run(copy.json.sourceId);
    const again = await b.req("POST", path, { clientRequestId: "copy-1" });
    expect(again.status).toBe(404);
    expect(again.json.data).toBeUndefined();
  });

  it("says in plain words what happened when a changed save reuses an id", async () => {
    const { b, invoice } = await setupBook();
    const pay = (amount: string) =>
      b.req("POST", "/api/resources/payments", {
        invoiceSourceId: invoice.sourceId,
        amount,
        date: "2026-02-10",
        type: "Check",
        clientRequestId: "pay-1",
      });
    await pay("40.00");
    const changed = await pay("60.00");
    expect(changed.status).toBe(409);
    expect(changed.json.code).toBe("idempotency_conflict");
    expect(changed.json.error).toBe(
      "This was already saved once with different details, so nothing was saved this time. Open the saved record to change it. To add another one, close this form and start again (through the API, send a new clientRequestId).",
    );
  });
});
