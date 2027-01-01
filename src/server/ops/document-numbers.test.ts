/**
 * GET /api/invoices/next-number and /api/estimates/next-number (#717): the number New Invoice and
 * New Estimate show is the one the server then gives the document (#513 numbering).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { creditNotes } from "../../db/schema";
import { importRecordBatch, recordSourceExport } from "../../importers/records";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("next document number", () => {
  it("matches the number a new invoice or estimate is saved with", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const acme = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const next = async (kind: string) =>
      (await app.request("GET", `/api/${kind}/next-number`)).json.data.number as string;

    expect(await next("invoices")).toBe("0000001");
    expect(await next("estimates")).toBe("0000001");

    await app.request("POST", "/api/resources/invoices", {
      clientSourceId: acme.sourceId,
      invoiceNumber: "INV-0099",
      lines: [{ name: "Work", qty: 1, unitCost: 10 }],
    });
    expect(await next("invoices")).toBe("INV-0100");
    const inv = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: acme.sourceId,
        lines: [{ name: "Work", qty: 1, unitCost: 10 }],
      })
    ).json.data;
    expect(inv.invoiceNumber).toBe("INV-0100");

    await app.request("POST", "/api/resources/estimates", {
      clientSourceId: acme.sourceId,
      estimateNumber: "EST-100",
      lines: [{ name: "Work", qty: 1, unitCost: 10 }],
    });
    expect(await next("estimates")).toBe("EST-101");
    // Estimates and invoices are numbered separately.
    expect(await next("invoices")).toBe("INV-0101");
  });

  it("continues the newest number after a FreshBooks import, which sends the newest first", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const importedAt = "2026-06-06T00:00:00Z";
    const identity = {
      userSourceId: "1",
      accountSourceId: "1",
      businessSourceId: "1",
      baseCurrency: "USD",
      timezone: "UTC",
    };
    recordSourceExport(app.sqlite, { id: "export-1", createdAt: importedAt });
    const write = (endpoint: string, records: unknown[]) =>
      importRecordBatch(
        { sqlite: app.sqlite, importedAt, identity },
        { exportId: "export-1", mode: "merge" },
        endpoint,
        records,
      );
    write("clients", [{ id: 90, organization: "Globex", vis_state: 0 }]);
    const invoice = (id: number, invoice_number: string) => ({
      id,
      invoice_number,
      customerid: 90,
      vis_state: 0,
      create_date: "2026-05-02",
      amount: { amount: "10.00", code: "USD" },
    });
    write("invoices", [
      invoice(1002, "2026-002"),
      invoice(1001, "2026-001"),
      invoice(98, "2019-041"),
    ]);
    const next = (await app.request("GET", "/api/invoices/next-number")).json.data.number;
    expect(next).toBe("2026-003");
  });

  it("continues from a number typed ahead to leave room for FreshBooks while switching (#1591)", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const importedAt = "2026-06-06T00:00:00Z";
    const identity = {
      userSourceId: "1",
      accountSourceId: "1",
      businessSourceId: "1",
      baseCurrency: "USD",
      timezone: "UTC",
    };
    recordSourceExport(app.sqlite, { id: "export-1", createdAt: importedAt });
    const write = (records: unknown[]) =>
      importRecordBatch(
        { sqlite: app.sqlite, importedAt, identity },
        { exportId: "export-1", mode: "merge" },
        "invoices",
        records,
      );
    importRecordBatch(
      { sqlite: app.sqlite, importedAt, identity },
      { exportId: "export-1", mode: "merge" },
      "clients",
      [{ id: 90, organization: "Acme Inc.", vis_state: 0 }],
    );
    const invoice = (id: number, invoice_number: string) => ({
      id,
      invoice_number,
      customerid: 90,
      vis_state: 0,
      create_date: "2026-05-02",
      amount: { amount: "10.00", code: "USD" },
    });
    write([invoice(5012, "0000012"), invoice(5011, "0000011")]);
    const next = async () =>
      (await app.request("GET", "/api/invoices/next-number")).json.data.number as string;
    expect(await next()).toBe("0000013");

    // The first BosBooks invoice skips ahead by 100; later ones continue from it.
    const create = async (invoiceNumber?: string) =>
      (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: "90",
          invoiceNumber,
          lines: [{ name: "Work", qty: 1, unitCost: 10 }],
        })
      ).json.data.invoiceNumber as string;
    expect(await create("0000112")).toBe("0000112");
    expect(await create()).toBe("0000113");

    // FreshBooks fills in the gap meanwhile; a later import doesn't pull BosBooks' numbers back.
    const result = write([invoice(9013, "0000013")]);
    expect(result.sameNumber).toBeUndefined();
    expect(await next()).toBe("0000114");
    expect(await create()).toBe("0000114");
  });

  it("continues the last credit's number, prefix and all", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const acme = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const credit = async (creditNumber?: string) =>
      (
        await app.request("POST", "/api/resources/creditNotes", {
          clientSourceId: acme.sourceId,
          amount: "10",
          creditNumber,
        })
      ).json.data.creditNumber as string;

    expect(await credit()).toBe("0000001");
    expect(await credit()).toBe("0000002");
    expect(await credit("CN-0100")).toBe("CN-0100");
    expect(await credit()).toBe("CN-0101");
    expect(await credit()).toBe("CN-0102");
  });

  it("doesn't reuse an existing plain credit number after a number with no digits", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const acme = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    for (let i = 1; i <= 105; i++) {
      app.db
        .insert(creditNotes)
        .values({
          sourceId: `c-${i}`,
          clientSourceId: acme.sourceId,
          creditNumber: String(i).padStart(7, "0"),
          amount: "1.00",
          remainingAmount: "1.00",
          currencyCode: "USD",
          date: "2026-01-01",
          status: "created",
          visibilityState: 0,
          rawJson: {},
        })
        .run();
    }
    const credit = async (creditNumber?: string) =>
      (
        await app.request("POST", "/api/resources/creditNotes", {
          clientSourceId: acme.sourceId,
          amount: "10",
          creditNumber,
        })
      ).json.data.creditNumber as string;

    expect(await credit("GOODWILL")).toBe("GOODWILL");
    expect(await credit()).toBe("0000106");
  });
});
