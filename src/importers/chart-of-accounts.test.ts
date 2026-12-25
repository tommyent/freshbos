import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { createDatabase } from "../db/node-sqlite";
import { createAccountMapper, loadTaxRules } from "../server/repositories/account-mapping";
import { syncPeriodCloses } from "../server/repositories/period-closes";
import { writeSettingsSection } from "../server/settings-store";
import type { ImportContext } from "./context";
import { importDomainRecord } from "./index";

let sqlite: Database.Database | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function makeContext(db: Database.Database): ImportContext {
  return {
    sqlite: db,
    importedAt: new Date().toISOString(),
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "EUR",
      timezone: "UTC",
    },
  };
}

function seedDefault(db: Database.Database, number: string, name: string, type: string) {
  const sourceId = `default-${number}`;
  db.prepare(
    `INSERT INTO journal_entry_accounts (source_id, account_number, name, account_name, account_type, balance, currency_code, custom, created_at, sub_accounts_json, raw_json)
     VALUES (?, ?, ?, ?, ?, '0.00', 'EUR', 0, '2026-01-01', '[]', ?)`,
  ).run(sourceId, number, name, name, type, JSON.stringify({ id: sourceId, seeded: true }));
}

describe("importing the chart of accounts over a fresh install", () => {
  it("merges seeded default accounts into imported ones instead of duplicating them", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    seedDefault(sqlite, "1000", "Cash", "asset");
    seedDefault(sqlite, "4000", "Sales", "income");
    seedDefault(sqlite, "6000", "Operating Expenses", "expense");

    // A ledger line and a manual entry the user posted against the seeded Cash account.
    sqlite
      .prepare(
        "INSERT INTO journal_entry_details (source_id, account_source_id, raw_json) VALUES ('manual-1-0', 'default-1000', '{}')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO manual_journal_entries (source_id, lines_json, raw_json) VALUES ('manual-1', ?, '{}')",
      )
      .run(JSON.stringify([{ accountSourceId: "default-1000", debit: "10.00" }]));

    const ctx = makeContext(sqlite);
    // Matches by number.
    importDomainRecord(ctx, "journalEntryAccounts", {
      accountid: 501,
      account_number: "1000",
      account_name: "Cash",
      account_type: "asset",
    });
    // Matches by name (different number).
    importDomainRecord(ctx, "journalEntryAccounts", {
      accountid: 502,
      account_number: "4100",
      account_name: "sales",
      account_type: "income",
    });
    // No match: added alongside.
    importDomainRecord(ctx, "journalEntryAccounts", {
      accountid: 503,
      account_number: "7000",
      account_name: "Travel",
      account_type: "expense",
    });

    const ids = (
      sqlite
        .prepare("SELECT source_id FROM journal_entry_accounts ORDER BY source_id")
        .all() as Array<{ source_id: string }>
    ).map((r) => r.source_id);
    expect(ids).toEqual(["501", "502", "503", "default-6000"]);

    const detail = sqlite
      .prepare("SELECT account_source_id FROM journal_entry_details WHERE source_id = 'manual-1-0'")
      .get() as {
      account_source_id: string;
    };
    expect(detail.account_source_id).toBe("501");
    const manual = sqlite
      .prepare("SELECT lines_json FROM manual_journal_entries WHERE source_id = 'manual-1'")
      .get() as { lines_json: string };
    expect(JSON.parse(manual.lines_json)[0].accountSourceId).toBe("501");
  });

  it("keeps live and locked mappings when an import replaces starter accounts", () => {
    const app = createDatabase(":memory:", { migrate: true });
    sqlite = app.sqlite;
    const ctx = makeContext(sqlite);
    seedDefault(sqlite, "4000", "Sales", "income");
    seedDefault(sqlite, "4900", "Other Income", "income");
    seedDefault(sqlite, "5000", "Cost of Goods Sold", "expense");
    seedDefault(sqlite, "2000", "Accounts Payable", "liability");
    const line = { accountSourceId: "default-4900", description: "default-4900" };
    sqlite.exec(`
      INSERT INTO items (source_id, account_source_id, raw_json) VALUES ('i', 'default-4900', '{}');
      INSERT INTO services (source_id, account_source_id, raw_json) VALUES ('s', 'default-4900', '{}');
      INSERT INTO expense_categories (source_id, account_source_id, raw_json) VALUES ('c', 'default-5000', '{}');
      INSERT INTO taxes (source_id, name, account_source_id, raw_json) VALUES ('t', 'VAT', 'default-2000', '{}');
      INSERT INTO bank_connections (source_id, account_source_id, raw_json) VALUES ('b', 'default-2000', '{}');
      INSERT INTO journal_entry_sub_accounts (source_id, parent_account_source_id, raw_json)
        VALUES ('sub1', 'default-4900', '{}');
    `);
    sqlite
      .prepare("INSERT INTO invoices (source_id, raw_json) VALUES ('inv', ?)")
      .run(JSON.stringify({ lines: [line] }));
    sqlite
      .prepare(
        "INSERT INTO invoice_lines (invoice_source_id, account_source_id, raw_json) VALUES ('inv', 'default-4900', ?)",
      )
      .run(JSON.stringify(line));
    sqlite
      .prepare(
        "INSERT INTO recurring_profiles (source_id, lines_json, raw_json) VALUES ('r', ?, '{}')",
      )
      .run(JSON.stringify([line]));
    writeSettingsSection(app.db, "accounting", { financialLockDate: "2026-03-31" });
    syncPeriodCloses(app.db);
    for (const [number, type] of [
      ["4900", "income"],
      ["5000", "expense"],
      ["2000", "liability"],
    ]) {
      importDomainRecord(ctx, "journalEntryAccounts", {
        accountid: number,
        account_number: number,
        account_type: type,
        account_name: "Imported " + number,
      });
    }

    for (const table of ["items", "services", "invoice_lines"]) {
      expect
        .soft(sqlite.prepare(`SELECT account_source_id FROM ${table}`).get())
        .toEqual({ account_source_id: "4900" });
    }
    const mapped = { ...line, accountSourceId: "4900" };
    expect
      .soft(sqlite.prepare("SELECT raw_json FROM invoices").get())
      .toEqual({ raw_json: JSON.stringify({ lines: [mapped] }) });
    expect
      .soft(sqlite.prepare("SELECT lines_json FROM recurring_profiles").get())
      .toEqual({ lines_json: JSON.stringify([mapped]) });
    const mapper = createAccountMapper(app.db, loadTaxRules(app.db, false));
    for (const date of ["2026-03-01", "2026-04-01"]) {
      expect.soft(mapper.income("4900", date).accountSourceId).toBe("4900");
      expect.soft(mapper.income("sub:sub1", date).accountSourceId).toBe("4900");
      expect.soft(mapper.category("c", date)?.accountSourceId).toBe("5000");
      expect.soft(mapper.tax("VAT", date).accountSourceId).toBe("2000");
      expect.soft(mapper.bank("b", date)?.accountSourceId).toBe("2000");
    }
  });

  it("re-importing is idempotent", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    seedDefault(sqlite, "1000", "Cash", "asset");
    const ctx = makeContext(sqlite);
    const raw = {
      accountid: 501,
      account_number: "1000",
      account_name: "Cash",
      account_type: "asset",
    };
    importDomainRecord(ctx, "journalEntryAccounts", raw);
    importDomainRecord(ctx, "journalEntryAccounts", raw);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM journal_entry_accounts").get()).toEqual({
      n: 1,
    });
  });
});
