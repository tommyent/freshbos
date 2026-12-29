import { describe, expect, it } from "vite-plus/test";
import { setFormatDefaults } from "../lib/format";
import { lostInNumbers } from "./what-a-restore-loses";
import type { LostRecord } from "./what-a-restore-loses";

const record = (kind: string, more: Partial<LostRecord> = {}): LostRecord => ({
  sourceId: "1",
  change: "new",
  at: "2027-01-05T15:00:00.000Z",
  kind,
  name: "",
  date: null,
  amount: null,
  currency: null,
  ...more,
});

describe("what a restore would lose, in numbers", () => {
  it("counts each kind, adds up its money per currency, and counts changes to older records", () => {
    setFormatDefaults({ locale: "en-US", currency: "USD" });
    expect(
      lostInNumbers([
        record("Invoice", { amount: "100.10", currency: "USD" }),
        record("Invoice", { amount: "0.20", currency: "USD" }),
        record("Invoice", { amount: "50.00", currency: "CAD" }),
        record("Client"),
        record("Time entry"),
        record("Time entry"),
        record("Other income", { amount: "5.00", currency: "USD" }),
        record("Other income", { amount: "5.00", currency: "USD" }),
        record("FreshBooks import"),
        record("Invoice", { change: "deleted", amount: "9.00", currency: "USD" }),
      ]),
    ).toEqual([
      "3 invoices, $100.30, CA$50.00",
      "1 client",
      "2 time entries",
      "2 other income, $10.00",
      "1 FreshBooks import",
      "1 change to older records",
    ]);
    expect(lostInNumbers([])).toEqual([]);
  });
});
