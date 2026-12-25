/**
 * An item's or service's Income Account (#1391): an invoice line keeps the account it was added
 * with, and the ledger and Profit and Loss show its income there, with the same totals as before.
 *
 *   Invoice 2026-03-10, 10% off, 8.25% tax on the first line, one third paid on 2026-04-05:
 *     Widget 100.01 (Sales), Workshop 200.02 (Training), Strategy 33.33 (Consulting, by service)
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { writeSettingsSection } from "../settings-store";
import { accountUsage, archiveBlocker, deleteBlocker } from "./chart-account-usage";
import { syncPeriodCloses } from "./period-closes";
import { runReport } from "./reports";
import type { Report } from "./reports";
import { createTypedResource, executeResourceAction, updateTypedResource } from "./resources";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps.splice(0)) a.close();
});

const any = (v: unknown) => v as Record<string, any>;
const YEAR = { start: "2026-01-01", end: "2026-12-31", currency: "USD" };
const cells = (r: Report, label: string) => r.rows.find((x) => x.label === label)?.cells;

/** The same books, with or without income accounts on the item and the service. */
function books(withAccounts: boolean) {
  const t = createTestApp();
  apps.push(t);
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const make = (resource: Parameters<typeof createTypedResource>[1], body: object) =>
    any(createTypedResource(db, resource, body as Record<string, unknown>));
  const account = (accountName: string, accountNumber: string, accountType = "income") =>
    make("journalEntryAccounts", { accountName, accountNumber, accountType }).sourceId as string;
  const training = account("Training", "4100");
  const consulting = account("Consulting", "4200");
  const rent = account("Rent", "6100", "expense");
  const client = make("clients", { organization: "Globex", email: "billing@example.com" });
  const widget = make("items", { name: "Widget", rate: "100.01" });
  const workshop = make("items", {
    name: "Workshop",
    rate: "200.02",
    ...(withAccounts ? { accountSourceId: training } : {}),
  });
  const strategy = make("services", {
    name: "Strategy",
    ...(withAccounts ? { accountSourceId: consulting } : {}),
  });
  const time = make("timeEntries", {
    clientSourceId: client.sourceId,
    serviceSourceId: strategy.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    startedAt: "2026-03-01T12:00:00",
  });
  const lines = [
    {
      name: "Widget",
      qty: 1,
      unitCost: 100.01,
      itemSourceId: widget.sourceId,
      taxName1: "Tax",
      taxRate1: 8.25,
    },
    { name: "Workshop", qty: 1, unitCost: 200.02, itemSourceId: workshop.sourceId },
    { name: "Strategy", qty: 1, unitCost: 33.33, modernTimeEntries: [time.sourceId] },
  ];
  const invoice = make("invoices", {
    clientSourceId: client.sourceId,
    status: "sent",
    createDate: "2026-03-10",
    dueDate: "2026-03-10",
    discountValue: 10,
    lines,
  });
  make("payments", { invoiceSourceId: invoice.sourceId, amount: 100, date: "2026-04-05" });
  const accountsOf = (invoiceId: string) =>
    db
      .select()
      .from(schema.invoiceLines)
      .where(eq(schema.invoiceLines.invoiceSourceId, invoiceId))
      .all()
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((l) => l.accountSourceId);
  return {
    t,
    db,
    make,
    training,
    consulting,
    rent,
    client,
    workshop,
    strategy,
    invoice,
    accountsOf,
  };
}

describe("income accounts", () => {
  it("splits an invoice's income by account and changes no total", () => {
    const plain = books(false);
    const split = books(true);
    expect(split.accountsOf(split.invoice.sourceId)).toEqual([
      null,
      split.training,
      split.consulting,
    ]);
    expect(plain.accountsOf(plain.invoice.sourceId)).toEqual([null, null, null]);

    // Billed: each line after its share of the discount.
    const accrual = runReport(split.db, "profit-loss", { ...YEAR, groupBy: "total" });
    expect(cells(accrual, "Sales")).toEqual([90.01]);
    expect(cells(accrual, "Training")).toEqual([180.01]);
    expect(cells(accrual, "Consulting")).toEqual([30]);
    expect(cells(accrual, "Total Income")).toEqual([300.02]);

    for (const method of ["accrual", "cash"]) {
      const params = { ...YEAR, groupBy: "quarter", method };
      const before = runReport(plain.db, "profit-loss", params);
      const after = runReport(split.db, "profit-loss", params);
      for (const label of ["Total Income", "Gross Profit", "Net Profit (USD)"])
        expect(cells(after, label), `${method} ${label}`).toEqual(cells(before, label));
      // The three accounts add up to the total in every column.
      const three = ["Sales", "Training", "Consulting"].map((l) => cells(after, l)!);
      expect(
        three[0].map((_, i) => Math.round(three.reduce((s, c) => s + Number(c[i]), 0) * 100)),
      ).toEqual(cells(after, "Total Income")!.map((v) => Math.round(Number(v) * 100)));
    }
    // By transaction type, the invoice is one amount as before.
    const byType = { ...YEAR, groupBy: "total", breakdown: "transactionType" };
    expect(runReport(split.db, "profit-loss", byType).rows).toEqual(
      runReport(plain.db, "profit-loss", byType).rows,
    );
    expect(runReport(split.db, "balance-sheet", YEAR).rows).toEqual(
      runReport(plain.db, "balance-sheet", YEAR).rows,
    );
  });

  it("keeps separate accounts with the same name and never moves a locked cent on rename", () => {
    const { db, make, training, consulting, client } = books(false);
    const invoice = make("invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2026-05-10",
      lines: [training, consulting].map((accountSourceId) => ({
        name: "Work",
        unitCost: 10,
        qty: 1,
        accountSourceId,
      })),
    });
    make("payments", { invoiceSourceId: invoice.sourceId, amount: 5.01, date: "2026-05-11" });
    writeSettingsSection(db, "accounting", { financialLockDate: "2026-05-31" });
    syncPeriodCloses(db);
    const report = (method: string) =>
      runReport(db, "profit-loss", { ...YEAR, groupBy: "total", method });
    const before = cells(report("cash"), "Consulting");
    expect(before).toBeDefined();
    updateTypedResource(db, "journalEntryAccounts", training, { accountName: "Classes" });
    expect.soft(cells(report("cash"), "Consulting")).toEqual(before);
    updateTypedResource(db, "journalEntryAccounts", training, { accountName: "Consulting" });
    for (const method of ["cash", "accrual"]) {
      const r = report(method);
      expect.soft(cells(r, "Consulting (4200)")).toEqual(method === "cash" ? before : [10]);
      expect.soft(cells(r, "Consulting (4100)")).toBeDefined();
    }
  });

  it("puts the same amounts in the ledger's accounts", () => {
    const { db } = books(true);
    const rows = JSON.stringify(runReport(db, "trial-balance", YEAR).rows);
    for (const amount of ["90.01", "180.01"]) expect(rows).toContain(amount);
  });

  it("keeps an invoice's accounts when the item changes, and uses the new one after that", () => {
    const { db, make, training, consulting, workshop, client, invoice, accountsOf } = books(true);
    updateTypedResource(db, "items", workshop.sourceId, { accountSourceId: consulting });
    const item = db
      .select()
      .from(schema.items)
      .where(eq(schema.items.sourceId, workshop.sourceId))
      .get()!;
    expect(item.accountSourceId).toBe(consulting);
    expect(item.unitCostAmount).toBe("200.02");
    expect(accountsOf(invoice.sourceId)).toEqual([null, training, consulting]);

    // Editing that invoice, from a client that doesn't send accounts, keeps them too.
    const sent = any(invoice).lines.map((l: Record<string, any>) => ({
      name: l.name,
      qty: l.name === "Workshop" ? 2 : 1,
      unitCost: l.unitCostAmount,
      itemSourceId: l.itemSourceId,
      modernTimeEntries: l.modernTimeEntriesJson,
    }));
    updateTypedResource(db, "invoices", invoice.sourceId, { lines: sent });
    expect(accountsOf(invoice.sourceId)).toEqual([null, training, consulting]);
    updateTypedResource(db, "invoices", invoice.sourceId, { discountValue: 5 });
    expect(accountsOf(invoice.sourceId)).toEqual([null, training, consulting]);

    const next = make("invoices", {
      clientSourceId: client.sourceId,
      lines: [
        { name: "Workshop", qty: 1, unitCost: 200.02, itemSourceId: workshop.sourceId },
        { name: "By hand", qty: 1, unitCost: 5, accountSourceId: training },
        {
          name: "Workshop in Sales",
          itemSourceId: workshop.sourceId,
          unitCost: 1,
          accountSourceId: null,
        },
      ],
    });
    expect(accountsOf(next.sourceId)).toEqual([consulting, training, null]);
  });

  it("carries a line's account to a duplicate and from an estimate to its invoice", async () => {
    const { db, make, training, consulting, client, workshop, invoice, accountsOf } = books(true);
    const dup = any(await executeResourceAction(db, "invoices", invoice.sourceId, "duplicate"));
    expect(accountsOf(dup.sourceId)).toEqual([null, training, consulting]);

    const estimate = make("estimates", {
      clientSourceId: client.sourceId,
      lines: [
        { name: "Strategy", qty: 1, unitCost: 50, accountSourceId: consulting },
        { name: "Workshop", qty: 1, unitCost: 200.02, itemSourceId: workshop.sourceId },
        { name: "By hand", qty: 1, unitCost: 5 },
      ],
    });
    await executeResourceAction(db, "estimates", estimate.sourceId, "convert_to_invoice");
    const made = db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.estimateSourceId, estimate.sourceId))
      .get()!;
    expect(accountsOf(made.sourceId)).toEqual([consulting, training, null]);
  });

  it("still makes an invoice when a line's account was archived or deleted since", () => {
    const { db, make, training, rent, client, accountsOf } = books(true);
    const line = (accountSourceId: string) => ({ name: "Work", unitCost: 5, accountSourceId });
    db.update(schema.journalEntryAccounts)
      .set({ rawJson: { archived: true } })
      .where(eq(schema.journalEntryAccounts.sourceId, training))
      .run();
    const made = make("invoices", {
      clientSourceId: client.sourceId,
      lines: [line(training), line("gone")],
    });
    expect(accountsOf(made.sourceId)).toEqual([training, null]);
    expect(() =>
      make("invoices", { clientSourceId: client.sourceId, lines: [line(rent)] }),
    ).toThrow(/not an income account/);
  });

  it("changes only the account on catalog rows with missing imported fields", () => {
    const { db, training, workshop, strategy } = books(false);
    db.update(schema.services)
      .set({ billable: null, rawJson: { name: "Strategy" } })
      .run();
    db.update(schema.items).set({ tax1SourceId: null, unitCostCurrencyCode: null }).run();
    const service = db.select().from(schema.services).get()!;
    const item = () =>
      db.select().from(schema.items).where(eq(schema.items.sourceId, workshop.sourceId)).get()!;
    const before = item();
    const change = { accountSourceId: training };
    updateTypedResource(db, "services", strategy.sourceId, change);
    updateTypedResource(db, "items", workshop.sourceId, change);
    expect.soft(db.select().from(schema.services).get()).toEqual({ ...service, ...change });
    expect.soft(item()).toEqual({ ...before, ...change });
  });

  it("protects accounts used by imported items and services with no visibility flag", () => {
    const { db, training } = books(false);
    for (const table of [schema.items, schema.services]) {
      db.update(table).set({ visibilityState: null, accountSourceId: training }).run();
    }
    expect(accountUsage(db, training).mappedBy).toEqual([
      'item "Widget"',
      'item "Workshop"',
      'service "Strategy"',
    ]);
  });

  it("only takes an income account, and protects one that is used", () => {
    const { db, make, training, rent, workshop } = books(true);
    expect(() => make("items", { name: "Desk", accountSourceId: rent })).toThrow(/income account/);
    expect(() =>
      updateTypedResource(db, "items", workshop.sourceId, { accountSourceId: "nope" }),
    ).toThrow(/No account/);
    expect(archiveBlocker(accountUsage(db, training))).toContain('item "Workshop"');
    updateTypedResource(db, "items", workshop.sourceId, { accountSourceId: null });
    expect(archiveBlocker(accountUsage(db, training))).toBeNull();
    expect(deleteBlocker(accountUsage(db, training))).toContain("has transactions");
  });
});
