/**
 * FreshBooks API shapes the importer must read correctly (https://www.freshbooks.com/api). Each case
 * was a bug found by importing the fake business in src/server/freshbooks/fake-freshbooks.ts.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import * as schema from "../db/schema";
import { parsePage } from "../server/freshbooks/client";
import { clearCardChargeFor } from "../server/payments/saved-cards";
import { allFreshBooksEndpoints } from "../shared/freshbooks-endpoints";
import { refOrNull, sourceId } from "./context";
import type { ImportContext } from "./context";
import { importDomainRecord, normalizeEstimateStatus, normalizeInvoiceStatus } from "./index";
import { importDeletedRecords, importRecordBatch, recordSourceExport } from "./records";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function ctx(): ImportContext {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  recordSourceExport(sqlite as unknown as ImportContext["sqlite"], {
    id: "x",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  return {
    sqlite: sqlite as unknown as ImportContext["sqlite"],
    importedAt: "2026-01-01T00:00:00.000Z",
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "USD",
      timezone: "UTC",
    },
  };
}

const endpoint = (id: string) => allFreshBooksEndpoints.find((e) => e.id === id)!;

it.each([
  ["invoices", "invoice_lines", "JPY", "1010", "1061", "51"],
  ["estimates", "estimate_lines", "KWD", "1.010", "1.061", "0.051"],
  ["creditNotes", "credit_note_lines", "KWD", "1.010", "1.061", "0.051"],
])(
  "uses the document currency for %s with unlabelled amounts",
  (id, table, code, net, gross, tax) => {
    const c = ctx();
    const doc = {
      id: 1,
      currency_code: code,
      amount: id === "invoices" ? { amount: gross, code } : gross,
      lines: [{ amount: net, taxName1: "GST", taxAmount1: "5" }],
    };
    expect(importRecordBatch(c, { exportId: "x", mode: "merge" }, id, [doc]).imported).toBe(1);
    expect(c.sqlite.prepare(`SELECT tax_amount_1 FROM ${table}`).all()).toEqual([
      { tax_amount_1: tax },
    ]);
  },
);

const list = (key: string, items: unknown[]) => ({
  response: { result: { [key]: items, page: 1, pages: 1, per_page: 100, total: items.length } },
});

describe("list keys", () => {
  it("reads bill payments, bill vendors and other income under the keys FreshBooks uses", () => {
    expect(parsePage(endpoint("billPayments"), list("bill_payments", [{ id: 1 }])).data).toEqual([
      { id: 1 },
    ]);
    expect(
      parsePage(endpoint("billVendors"), list("bill_vendors", [{ vendorid: 2 }])).data,
    ).toEqual([{ vendorid: 2 }]);
    expect(
      parsePage(endpoint("otherIncomes"), list("other_income", [{ incomeid: 3 }])).data,
    ).toEqual([{ incomeid: 3 }]);
    // The older keys still work.
    expect(parsePage(endpoint("billPayments"), list("billPayments", [{ id: 1 }])).data).toEqual([
      { id: 1 },
    ]);
  });
});

describe("ids", () => {
  it("uses other income's incomeid, not the userid of who entered it", () => {
    expect(sourceId({ incomeid: 1501, userid: 1 })).toBe("1501");
    expect(sourceId({ id: 7, userid: 7 })).toBe("7");
  });

  it("treats FreshBooks' 0 as no reference", () => {
    expect(refOrNull(0)).toBeNull();
    expect(refOrNull("0")).toBeNull();
    expect(refOrNull("")).toBeNull();
    expect(refOrNull(6101)).toBe("6101");
  });
});

describe("statuses", () => {
  it("maps FreshBooks invoice v3_status and numeric statuses onto BosBooks' statuses", () => {
    const s = (raw: Record<string, unknown>) => normalizeInvoiceStatus(raw);
    expect(s({ v3_status: "autopaid" })).toBe("paid");
    expect(s({ v3_status: "auto-paid" })).toBe("paid");
    expect(s({ v3_status: "deposit-paid" })).toBe("partial");
    expect(s({ v3_status: "deposit-partial" })).toBe("partial");
    expect(s({ v3_status: "created" })).toBe("draft");
    expect(s({ status: 5 })).toBe("paid");
    expect(s({ status: 8 })).toBe("partial");
    expect(s({ v3_status: "overdue" })).toBe("overdue");
  });

  it("maps estimate statuses: 4 is Replied, 5 Accepted, 6 Invoiced", () => {
    const s = (raw: Record<string, unknown>) => normalizeEstimateStatus(raw);
    expect(s({ status: 4, ui_status: "replied" })).toBe("viewed");
    expect(s({ status: 4 })).toBe("viewed");
    expect(s({ status: 5 })).toBe("accepted");
    expect(s({ status: 6 })).toBe("invoiced");
    expect(s({ ui_status: "created" })).toBe("draft");
    expect(s({ accepted: true, status: 2 })).toBe("accepted");
  });
});

describe("starter expense categories", () => {
  function seed(c: ImportContext) {
    const insert = c.sqlite.prepare(
      "INSERT INTO expense_categories (source_id, category, is_cogs, raw_json) VALUES (?, ?, 0, '{}')",
    );
    insert.run("1", "Advertising & Marketing");
    insert.run("2", "Meals & Entertainment");
    insert.run("3", "Travel");
    insert.run("4", "My own category");
    // An expense made in BosBooks before the import, in a starter category.
    c.sqlite
      .prepare(
        "INSERT INTO expenses (source_id, category_source_id, amount, currency_code, date, raw_json) VALUES ('900', '2', '10.00', 'USD', '2025-01-01', '{}')",
      )
      .run();
  }
  const rows = () =>
    sqlite!.prepare("SELECT source_id, category FROM expense_categories ORDER BY category").all();

  it("folds a starter category into FreshBooks' category of the same name, and moves a starter off a FreshBooks id", () => {
    const c = ctx();
    seed(c);
    const result = importRecordBatch(c, { exportId: "x", mode: "merge" }, "expenseCategories", [
      { id: 5003, categoryid: 5003, category: "Meals and Entertainment", vis_state: 0 },
      // FreshBooks' category 3 is not Travel: the starter Travel moves to a free id.
      { id: 3, categoryid: 3, category: "Hosting", vis_state: 0 },
      // A category the owner made is a real clash, still reported.
      { id: 4, categoryid: 4, category: "Rent", vis_state: 0 },
    ]);
    expect(result).toMatchObject({ imported: 2, conflicts: ["4"] });
    expect(rows()).toEqual([
      { source_id: "1", category: "Advertising & Marketing" },
      { source_id: "3", category: "Hosting" },
      { source_id: "5003", category: "Meals and Entertainment" },
      { source_id: "4", category: "My own category" },
      { source_id: "5004", category: "Travel" },
    ]);
    // The expense that used the starter category now uses FreshBooks' one.
    expect(
      sqlite!.prepare("SELECT category_source_id AS c FROM expenses WHERE source_id = '900'").get(),
    ).toEqual({ c: "5003" });
  });

  it("folds Operating and COGS starter categories named Other Expenses independently (#1179)", () => {
    const c = ctx();
    const insert = c.sqlite.prepare(
      "INSERT INTO expense_categories (source_id, category, is_cogs, raw_json) VALUES (?, ?, ?, '{}')",
    );
    insert.run("1", "Other Expenses", 0);
    insert.run("2", "Other Expenses", 1);
    const result = importRecordBatch(c, { exportId: "x", mode: "merge" }, "expenseCategories", [
      { id: 7001, categoryid: 7001, category: "Other Expenses", is_cogs: true, vis_state: 0 },
    ]);
    expect(result).toMatchObject({ imported: 1, conflicts: [] });
    expect(
      sqlite!
        .prepare("SELECT source_id, category, is_cogs FROM expense_categories ORDER BY is_cogs")
        .all(),
    ).toEqual([
      { source_id: "1", category: "Other Expenses", is_cogs: 0 },
      { source_id: "7001", category: "Other Expenses", is_cogs: 1 },
    ]);
  });
});

describe("the category that comes with an expense", () => {
  const rent = { id: 4, categoryid: 4, category: "Rent", vis_state: 0 };
  const expense = (id: number) => ({
    id,
    expenseid: id,
    categoryid: 4,
    vendor: "Example Properties",
    amount: { amount: "10.00", code: "USD" },
    date: "2026-01-02",
    category: rent,
  });
  const categories = () =>
    sqlite!.prepare("SELECT source_id AS id, category FROM expense_categories").all();
  const importInto = (c: ImportContext, mode: "merge" | "refresh", endpoint: string, raw: object) =>
    importRecordBatch(c, { exportId: "x", mode }, endpoint, [raw]);

  it("leaves a category renamed here alone, unless the import overwrites", () => {
    const c = ctx();
    importInto(c, "merge", "expenses", expense(77));
    expect(categories()).toEqual([{ id: "4", category: "Rent" }]);
    c.sqlite.prepare("UPDATE expense_categories SET category = 'Studio rent'").run();
    // A new expense in FreshBooks, on a later import.
    expect(importInto(c, "merge", "expenses", expense(78))).toMatchObject({ imported: 1 });
    expect(categories()).toEqual([{ id: "4", category: "Studio rent" }]);
    const gone = importDeletedRecords(c, { exportId: "x" }, "expenses", [
      { ...expense(77), vis_state: 1 },
    ]);
    expect(gone.deleted).toHaveLength(1);
    expect(categories()).toEqual([{ id: "4", category: "Studio rent" }]);
    importInto(c, "refresh", "expenses", expense(78));
    expect(categories()).toEqual([{ id: "4", category: "Rent" }]);
  });

  it("keeps a payment still going through when an import overwrites its invoice", () => {
    const c = ctx();
    const amount = { amount: "100.00", code: "USD" };
    const invoice = (notes: string) => ({
      id: 5,
      invoiceid: 5,
      invoice_number: "INV-5",
      amount,
      outstanding: amount,
      notes,
      create_date: "2026-01-02",
    });
    const raw = () =>
      sqlite!.prepare("SELECT raw_json AS raw FROM invoices").get() as { raw: string };
    importInto(c, "merge", "invoices", invoice("first"));
    const autobill = { status: "pending", paymentIntentId: "pi_1" };
    // Stripe's answer was lost, so the charge's id isn't known yet.
    const card_charge = { status: "pending", paymentIntentId: null, requestId: "request-1" };
    c.sqlite
      .prepare(
        "UPDATE invoices SET raw_json = json_set(raw_json, '$.autobill', json(?), '$.card_charge', json(?), '$.old', 1)",
      )
      .run(JSON.stringify(autobill), JSON.stringify(card_charge));
    importInto(c, "refresh", "invoices", invoice("second"));
    expect(JSON.parse(raw().raw)).toMatchObject({ ...invoice("second"), autobill });
    expect(JSON.parse(raw().raw)).not.toHaveProperty("old");
    clearCardChargeFor(drizzle(sqlite!, { schema }), "5", "pi_2", "request-1");
    expect(JSON.parse(raw().raw)).toEqual({ ...invoice("second"), autobill });
  });

  it.each(["merge", "refresh"] as const)(
    "doesn't replace a category made here with the same id, and the clash is reported (%s)",
    (mode) => {
      const c = ctx();
      c.sqlite
        .prepare(
          "INSERT INTO expense_categories (source_id, category, is_cogs, raw_json) VALUES ('4', 'My own category', 0, '{}')",
        )
        .run();
      expect(importInto(c, mode, "expenses", expense(77))).toMatchObject({ imported: 1 });
      expect(categories()).toEqual([{ id: "4", category: "My own category" }]);
      // The expense keeps the category FreshBooks gave it in its own record.
      expect(sqlite!.prepare("SELECT raw_json AS raw FROM expenses").get()).toMatchObject({
        raw: expect.stringContaining('"category":"Rent"'),
      });
      expect(importInto(c, mode, "expenseCategories", rent)).toMatchObject({ conflicts: ["4"] });
    },
  );

  it.each(["merge", "refresh"] as const)(
    "doesn't fold a starter category into a clashing category made here (%s)",
    (mode) => {
      const c = ctx();
      const insert = c.sqlite.prepare(
        "INSERT INTO expense_categories (source_id, category, is_cogs, raw_json) VALUES (?, ?, 0, '{}')",
      );
      insert.run("4", "My own category");
      insert.run("9", "Rent");
      c.sqlite
        .prepare(
          "INSERT INTO expenses (source_id, category_source_id, vendor, amount, currency_code, date, raw_json) VALUES ('local-1', '9', 'Owner Landlord', '500.00', 'USD', '2025-12-01', '{}')",
        )
        .run();
      expect(importInto(c, mode, "expenses", expense(77))).toMatchObject({ imported: 1 });
      expect(categories()).toEqual([
        { id: "4", category: "My own category" },
        { id: "9", category: "Rent" },
      ]);
      expect(
        sqlite!
          .prepare("SELECT category_source_id AS c FROM expenses WHERE source_id = 'local-1'")
          .get(),
      ).toEqual({ c: "9" });
    },
  );

  it.each(["merge", "refresh"] as const)(
    "claims a starter category with the same id and name instead of reporting a conflict (%s)",
    (mode) => {
      const c = ctx();
      c.sqlite
        .prepare(
          "INSERT INTO expense_categories (source_id, category, is_cogs, raw_json) VALUES ('4', 'Rent', 0, '{}')",
        )
        .run();
      expect(importInto(c, mode, "expenses", expense(77))).toMatchObject({ imported: 1 });
      expect(importInto(c, mode, "expenseCategories", rent)).toMatchObject({
        imported: 1,
        conflicts: [],
      });
      expect(
        sqlite!
          .prepare("SELECT source_id FROM source_records WHERE endpoint_id = 'expenseCategories'")
          .all(),
      ).toEqual([{ source_id: "4" }]);
    },
  );
});

describe("a record that can't be saved", () => {
  it("imports the rest of the batch and reports it", () => {
    const c = ctx();
    c.sqlite
      .prepare(
        `CREATE TRIGGER fail_one BEFORE INSERT ON clients WHEN NEW.source_id = '2'
         BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`,
      )
      .run();
    const result = importRecordBatch(c, { exportId: "x", mode: "merge" }, "clients", [
      { id: 1, organization: "Acme Inc." },
      { id: 2, organization: "Globex Corp" },
      { id: 3, organization: "Initech LLC" },
    ]);
    expect(result).toMatchObject({
      imported: 2,
      failed: [{ id: "2", message: "disk on fire" }],
    });
    expect(sqlite!.prepare("SELECT source_id FROM clients ORDER BY source_id").all()).toEqual([
      { source_id: "1" },
      { source_id: "3" },
    ]);
    // Nothing half-written for the failed one.
    expect(
      sqlite!.prepare("SELECT 1 FROM source_records WHERE source_id = '2'").get(),
    ).toBeUndefined();
  });
});

describe("manual journal amounts", () => {
  it.each([
    ["KWD", "10.125", ["10.125"], "10.125"],
    ["KWD", "10.125", ["5.062", "5.063"], "10.125"],
    ["USD", "1.005", ["1.005"], "1.01"],
    ["JPY", "42", ["42"], "42.00"],
  ] as const)(
    "balances and stores %s %s at the entry's scale (%#)",
    (code, debit, credits, expected) => {
      const c = ctx();
      const options = { exportId: "x", mode: "merge" } as const;
      importRecordBatch(c, options, "ledgerAccounts", [
        { id: "a", account_uuid: "cash", account_name: "Cash", account_type: "asset" },
        { id: "b", account_uuid: "sales", account_name: "Sales", account_type: "income" },
      ]);
      const result = importRecordBatch(c, options, "manualJournalEntries", [
        {
          id: "journal",
          userEnteredDate: "2026-05-01",
          details: [
            { accountId: "cash", type: "DEBIT", amount: { amount: debit } },
            ...credits.map((amount) => ({
              accountId: "sales",
              type: "CREDIT",
              amount: { amount, code },
            })),
          ],
        },
      ]);
      expect(result.imported).toBe(1);
      const row = sqlite!.prepare("SELECT * FROM manual_journal_entries").get() as {
        lines_json: string;
      };
      expect(row).toMatchObject({
        currency_code: code,
        total_debit: expected,
        total_credit: expected,
      });
      const amounts = credits.length === 1 ? [expected] : credits;
      expect(JSON.parse(row.lines_json)).toMatchObject([
        { debit: Number(expected) },
        ...amounts.map((v) => ({ credit: Number(v) })),
      ]);
      expect(
        sqlite!
          .prepare(
            "SELECT debit_amount,credit_amount,balance FROM journal_entry_details ORDER BY source_id",
          )
          .raw()
          .all(),
      ).toEqual([[expected, null, expected], ...amounts.map((v) => [null, v, "-" + v])]);
    },
  );
});

describe("compounded_tax flag", () => {
  it.each(["false", "0"])(
    "reads compounded_tax %j as non-compound on invoices, estimates and credit notes",
    (flag) => {
      const c = ctx();
      const line = {
        lineid: 1,
        type: 0,
        name: "Consulting",
        qty: "1",
        unit_cost: { amount: "100.00", code: "CAD" },
        amount: { amount: "100.00", code: "CAD" },
        taxName1: "GST",
        taxAmount1: "5",
        taxName2: "QST",
        taxAmount2: "9.975",
        compounded_tax: flag,
      };
      // Non-compound: 100.00 + 5.00 + 9.98 = 114.98 (compound would be 115.47).
      importDomainRecord(c, "invoices", {
        id: 201,
        invoice_number: "INV-1",
        customerid: 101,
        create_date: "2026-01-15",
        currency_code: "CAD",
        amount: { amount: "114.98", code: "CAD" },
        paid: { amount: "0.00", code: "CAD" },
        outstanding: { amount: "114.98", code: "CAD" },
        vis_state: 0,
        lines: [line],
      });
      importDomainRecord(c, "estimates", {
        id: 202,
        estimate_number: "EST-1",
        customerid: 101,
        create_date: "2026-01-15",
        currency_code: "CAD",
        amount: { amount: "114.98", code: "CAD" },
        vis_state: 0,
        lines: [line],
      });
      importDomainRecord(c, "creditNotes", {
        id: 203,
        credit_number: "CN-1",
        clientid: 101,
        credit_type: "goodwill",
        create_date: "2026-01-15",
        currency_code: "CAD",
        amount: { amount: "114.98", code: "CAD" },
        paid: { amount: "0.00", code: "CAD" },
        vis_state: 0,
        lines: [line],
      });

      const invLines = sqlite!
        .prepare(
          "SELECT name, tax_amount_1, tax_amount_2, compounded_tax FROM invoice_lines WHERE invoice_source_id = '201'",
        )
        .all();
      expect(invLines).toEqual([
        { name: "Consulting", tax_amount_1: "5.00", tax_amount_2: "9.98", compounded_tax: 0 },
      ]);
      const estLines = sqlite!
        .prepare(
          "SELECT tax_amount_1, tax_amount_2, compounded_tax FROM estimate_lines WHERE estimate_source_id = '202'",
        )
        .all();
      expect(estLines).toEqual([{ tax_amount_1: "5.00", tax_amount_2: "9.98", compounded_tax: 0 }]);
      const cnLines = sqlite!
        .prepare(
          "SELECT tax_amount_1, tax_amount_2 FROM credit_note_lines WHERE credit_note_source_id = '203'",
        )
        .all();
      expect(cnLines).toEqual([{ tax_amount_1: "5.00", tax_amount_2: "9.98" }]);
    },
  );
});
