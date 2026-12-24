/**
 * GET /api/bills/list: the Bills list filtered, sorted, paged and totalled on the server
 * (src/shared/bill-list.ts), with the stored payments that need review and the bills to link them to.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { billPayments, bills } from "../../db/schema";
import { billListStatus, filterBillList } from "../../shared/bill-list";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("Bills list on the server", () => {
  it("pages, searches, filters and totals bills", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const vendor = (
      await app.request("POST", "/api/resources/billVendors", { name: "Paper & Co." })
    ).json.data;
    const other = (
      await app.request("POST", "/api/resources/billVendors", { name: "Example Fiber" })
    ).json.data;
    const made: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await app.request("POST", "/api/resources/bills", {
        vendorSourceId: i < 3 ? vendor.sourceId : other.sourceId,
        billNumber: `B-${i}`,
        issueDate: `2025-01-0${i + 1}`,
        dueDate: i === 0 ? "2025-01-31" : "2999-01-01",
        lines: [{ description: "Supplies", amount: 100 * (i + 1) }],
      });
      expect(res.status).toBeLessThan(300);
      made.push(res.json.data.sourceId);
    }
    // Pay the second bill in full.
    await app.request("POST", "/api/resources/billPayments", {
      billSourceId: made[1],
      amount: 200,
      date: "2025-01-10",
      type: "Check",
    });

    const list = async (qs: string) =>
      (await app.request("GET", `/api/bills/list?${qs}`)).json.data;
    const page = await list("limit=2");
    expect(page.total).toBe(5);
    expect(page.rows).toHaveLength(2);
    expect(page.rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([made[4], made[3]]);
    expect(page.rows[0]).toMatchObject({ lines: expect.any(Array), payments: [] });
    // Owed: 100 + 300 + 400 + 500; overdue: the first bill only. In thousandths, per currency (#460).
    expect(page.totals.outstanding).toEqual({ USD: 1300000 });
    expect(page.totals.overdue).toEqual({ USD: 100000 });
    expect(page.review.payments).toEqual([]);

    expect((await list("q=fiber")).total).toBe(2);
    expect((await list("q=B-2")).total).toBe(1);
    expect((await list("status=paid")).total).toBe(1);
    const paid = (await list("status=paid")).rows[0];
    expect(paid.payments).toHaveLength(1);
    const byAmount = await list("sort=amount&dir=asc&limit=1");
    expect(byAmount.rows[0].sourceId).toBe(made[0]);
    expect((await list("all=1")).rows).toHaveLength(5);

    // An archived bill still owed counts in the totals, and one with no due date is due on its issue date.
    app.db.update(bills).set({ visibilityState: 2 }).where(eq(bills.sourceId, made[0])).run();
    app.db.update(bills).set({ dueDate: null }).where(eq(bills.sourceId, made[2])).run();
    const { totals } = await list("limit=1");
    expect(totals.outstanding).toEqual({ USD: 1300000 });
    expect(totals.overdue).toEqual({ USD: 400000 });
    expect((await list("status=overdue")).total).toBe(2);
    const vendors = (await app.request("GET", "/api/bills/vendors")).json.data;
    expect(vendors.totals).toEqual(totals);
    expect(vendors.byVendor[vendor.sourceId]).toEqual({ USD: 400000 });
    app.db.update(bills).set({ visibilityState: 0 }).where(eq(bills.sourceId, made[0])).run();

    // A stored payment that pays no bill is listed for review, with the open bills to link it to.
    app.db
      .insert(billPayments)
      .values({
        sourceId: "review-1",
        billSourceId: "missing-bill",
        vendorSourceId: vendor.sourceId,
        amount: "25.00",
        currencyCode: "USD",
        date: "2025-02-01",
        type: "Check",
        rawJson: {},
      })
      .run();
    const withReview = await list("limit=1");
    expect(withReview.review.payments.map((p: { sourceId: string }) => p.sourceId)).toEqual([
      "review-1",
    ]);
    expect(withReview.review.payments[0]).toMatchObject({ needsReview: true });
    expect(withReview.review.bills.map((b: { sourceId: string }) => b.sourceId).sort()).toEqual(
      [made[0], made[2], made[3], made[4]].sort(),
    );
  });

  it("filters by vendor, status (unpaid/overdue), aging, issue dates and currency (#991)", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const today = businessToday(loadReportBusinessInfo(app.db));
    const shift = (days: number) => {
      const d = new Date(`${today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };

    const vPaper = (
      await app.request("POST", "/api/resources/billVendors", { name: "Paper & Co." })
    ).json.data;
    const vFiber = (
      await app.request("POST", "/api/resources/billVendors", { name: "Example Fiber" })
    ).json.data;

    const addBill = async (body: Record<string, unknown>) => {
      const res = await app.request("POST", "/api/resources/bills", body);
      expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
      return res.json.data.sourceId as string;
    };

    // Paper & Co.:
    // 1. Current (due in 10 days), USD, unpaid
    const bCurrent = await addBill({
      vendorSourceId: vPaper.sourceId,
      billNumber: "P-CURR",
      issueDate: shift(-5),
      dueDate: shift(10),
      currencyCode: "USD",
      lines: [{ description: "Paper", amount: 100 }],
    });
    // 2. 15 days overdue (1-30), partially paid, USD
    const bPartial = await addBill({
      vendorSourceId: vPaper.sourceId,
      billNumber: "P-15",
      issueDate: shift(-45),
      dueDate: shift(-15),
      currencyCode: "USD",
      lines: [{ description: "Ink", amount: 200 }],
    });
    await app.request("POST", "/api/resources/billPayments", {
      billSourceId: bPartial,
      amount: 50,
      date: shift(-10),
      type: "Check",
    });
    // 3. 45 days overdue (31-60), archived but still unpaid, USD
    const bArchived = await addBill({
      vendorSourceId: vPaper.sourceId,
      billNumber: "P-45",
      issueDate: shift(-75),
      dueDate: shift(-45),
      currencyCode: "USD",
      lines: [{ description: "Toner", amount: 300 }],
    });
    await app.request("PUT", `/api/resources/bills/${bArchived}`, { visibilityState: 2 });
    // 4. Paid bill, USD
    const bPaid = await addBill({
      vendorSourceId: vPaper.sourceId,
      billNumber: "P-PAID",
      issueDate: shift(-20),
      dueDate: shift(-5),
      currencyCode: "USD",
      lines: [{ description: "Labels", amount: 75 }],
    });
    await app.request("POST", "/api/resources/billPayments", {
      billSourceId: bPaid,
      amount: 75,
      date: shift(-4),
      type: "Check",
    });
    // 5. Draft bill, USD
    const bDraft = await addBill({
      vendorSourceId: vPaper.sourceId,
      billNumber: "P-DRAFT",
      issueDate: shift(-2),
      dueDate: shift(-1),
      currencyCode: "USD",
      status: "draft",
      lines: [{ description: "Draft order", amount: 90 }],
    });
    // 6. Future-dated bill (issued tomorrow), USD
    const bFuture = await addBill({
      vendorSourceId: vPaper.sourceId,
      billNumber: "P-FUT",
      issueDate: shift(1),
      dueDate: shift(30),
      currencyCode: "USD",
      lines: [{ description: "Future", amount: 60 }],
    });
    // 7. CAD bill for Example Fiber, 100 days overdue (91+)
    const bCad = await addBill({
      vendorSourceId: vFiber.sourceId,
      billNumber: "F-CAD",
      issueDate: shift(-120),
      dueDate: shift(-100),
      currencyCode: "CAD",
      lines: [{ description: "Transit", amount: 400 }],
    });

    const ids = async (qs: string) =>
      (
        (await app.request("GET", `/api/bills/list?${qs}`)).json.data.rows as Array<{
          sourceId: string;
        }>
      )
        .map((r) => r.sourceId)
        .sort();

    const first = (await app.request("GET", "/api/bills/list?limit=1")).json.data;
    expect(first.currencies).toEqual(["CAD", "USD"]);

    // vendor + status=unpaid + currency + to=today matches unpaid, partial, and archived owed (not paid, draft, future, other vendor/currency).
    expect(await ids(`vendor=${vPaper.sourceId}&status=unpaid&currency=USD&to=${today}`)).toEqual(
      [bArchived, bCurrent, bPartial].sort(),
    );

    // status=overdue excludes current, paid, draft.
    expect(await ids(`vendor=${vPaper.sourceId}&status=overdue&currency=USD&to=${today}`)).toEqual(
      [bArchived, bPartial].sort(),
    );

    // status=partial, paid, draft match their exact stored statuses.
    expect(await ids(`vendor=${vPaper.sourceId}&status=partial`)).toEqual([bPartial]);
    expect(await ids(`vendor=${vPaper.sourceId}&status=paid`)).toEqual([bPaid]);
    expect(await ids(`vendor=${vPaper.sourceId}&status=draft`)).toEqual([bDraft]);

    // aging buckets
    expect(await ids(`vendor=${vPaper.sourceId}&aging=1-30&currency=USD&to=${today}`)).toEqual([
      bPartial,
    ]);
    expect(await ids(`vendor=${vPaper.sourceId}&aging=31-60&currency=USD&to=${today}`)).toEqual([
      bArchived,
    ]);
    expect(await ids(`vendor=${vPaper.sourceId}&aging=61-90&currency=USD&to=${today}`)).toEqual([]);
    expect(await ids(`vendor=${vFiber.sourceId}&aging=91%2B&currency=CAD&to=${today}`)).toEqual([
      bCad,
    ]);

    // Issue date range (from/to)
    expect(
      await ids(
        `vendor=${vPaper.sourceId}&status=unpaid&currency=USD&from=${shift(-60)}&to=${shift(-31)}`,
      ),
    ).toEqual([bPartial]);
    expect(await ids(`vendor=${vPaper.sourceId}&from=${shift(1)}`)).toEqual([bFuture]);

    // Calendar-day comparison when issueDate is stored as an ISO timestamp (matching #992 review).
    const tsRows = [
      {
        sourceId: "ts-1",
        vendorSourceId: "v1",
        vendorName: "Paper & Co.",
        billNumber: "B-TS",
        notes: "",
        status: "unpaid",
        amount: "100.00",
        outstandingMills: 100000,
        currencyCode: "USD",
        issueDate: "2026-11-19T14:30:00Z",
        dueDate: "2026-12-19",
        visibilityState: 0,
      },
      {
        sourceId: "no-date",
        vendorSourceId: "v1",
        vendorName: "Paper & Co.",
        billNumber: "B-ND",
        notes: "",
        status: "unpaid",
        amount: "50.00",
        outstandingMills: 50000,
        currencyCode: "USD",
        issueDate: null,
        dueDate: null,
        visibilityState: 0,
      },
    ];
    expect(
      filterBillList(tsRows, {
        vendor: "v1",
        status: "unpaid",
        from: "2026-11-19",
        to: "2026-11-19",
        today: "2026-12-20",
        defaultCurrency: "USD",
      }).map((r) => r.sourceId),
    ).toEqual(["ts-1"]);
    // Dateless bills do not slip through a `to` bound.
    expect(
      filterBillList(tsRows, {
        to: "2026-12-20",
        today: "2026-12-20",
        defaultCurrency: "USD",
      }).map((r) => r.sourceId),
    ).toEqual(["ts-1"]);
  });

  it("shows a bill still owed past its due date as overdue", () => {
    const today = "2026-12-20";
    const bill = { amount: "50.00", dueDate: "2026-12-19" };
    expect(billListStatus({ ...bill, status: "unpaid" }, today)).toBe("Overdue");
    expect(billListStatus({ ...bill, status: "partial", paidAmount: "10.00" }, today)).toBe(
      "Overdue",
    );
    expect(billListStatus({ ...bill, status: "unpaid", dueDate: today }, today)).toBe("unpaid");
    for (const status of ["paid", "draft"])
      expect(billListStatus({ ...bill, status }, today)).toBe(status);
  });
});
