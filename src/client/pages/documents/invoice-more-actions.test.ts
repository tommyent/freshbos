import { describe, expect, it } from "vite-plus/test";
import {
  invoiceMoreActions,
  markPaidConfirmText,
  markPaidResultToast,
} from "./invoice-more-actions";
import type { InvoiceMoreActionsState } from "./invoice-more-actions";

const all = {
  edit: true,
  delete: true,
  send: true,
  create: true,
  createTemplate: true,
  recordPayment: true,
};

function state(over: Partial<InvoiceMoreActionsState> = {}): InvoiceMoreActionsState {
  return {
    status: "Sent",
    archived: false,
    outstanding: 100,
    canRemind: true,
    canChargeCard: false,
    can: all,
    ...over,
  };
}

const PAYMENT_ITEMS = ["addPayment", "markPaid", "chargeCard", "applyCredit"] as const;

describe("invoice More Actions (#1018)", () => {
  it("a draft has no payment items, as in FreshBooks", () => {
    const items = invoiceMoreActions(
      state({ status: "Draft", canRemind: false, canChargeCard: true }),
    );
    for (const item of PAYMENT_ITEMS) expect(items).not.toContain(item);
    expect(items).not.toContain("badDebt");
    expect(items).toEqual([
      "print",
      "sendByEmail",
      "markSent",
      "downloadPdf",
      "archive",
      "delete",
      "shareLink",
      "separator",
      "duplicate",
      "assignProject",
      "auditLog",
      "separator",
      "makeRecurring",
      "clientPortal",
    ]);
  });

  it("a sent invoice: FreshBooks' items first, then payments, then BosBooks' extras", () => {
    expect(invoiceMoreActions(state({ canChargeCard: true }))).toEqual([
      "print",
      "sendReminder",
      "sendByEmail",
      "downloadPdf",
      "archive",
      "delete",
      "shareLink",
      "separator",
      "addPayment",
      "markPaid",
      "chargeCard",
      "applyCredit",
      "duplicate",
      "assignProject",
      "auditLog",
      "separator",
      "makeRecurring",
      "clientPortal",
      "badDebt",
    ]);
  });

  it("a paid invoice has no Mark as Paid, Charge Card, Apply Credit, reminder or bad debt", () => {
    const items = invoiceMoreActions(
      state({ status: "Paid", outstanding: 0, canRemind: false, canChargeCard: true }),
    );
    expect(items).toContain("addPayment");
    for (const item of ["markPaid", "chargeCard", "applyCredit", "sendReminder", "badDebt"])
      expect(items).not.toContain(item);
  });

  it("a partly paid invoice can be marked paid, or take a credit", () => {
    const items = invoiceMoreActions(state({ status: "Partially Paid", outstanding: 40 }));
    expect(items).toContain("markPaid");
    expect(items).toContain("applyCredit");
  });

  it("an archived invoice offers Unarchive and keeps payments", () => {
    const items = invoiceMoreActions(state({ archived: true }));
    expect(items).toContain("unarchive");
    expect(items).not.toContain("archive");
    expect(items).not.toContain("shareLink");
    expect(items).not.toContain("sendByEmail");
    expect(items).toContain("addPayment");
  });

  it("a read-only role sees no write items and no stray separators", () => {
    const items = invoiceMoreActions(
      state({
        can: {
          edit: false,
          delete: false,
          send: false,
          create: false,
          createTemplate: false,
          recordPayment: false,
        },
      }),
    );
    expect(items).toEqual([
      "print",
      "downloadPdf",
      "separator",
      "auditLog",
      "separator",
      "clientPortal",
    ]);
  });

  it("Mark as Paid's confirm names the amount, date and method", () => {
    const text = markPaidConfirmText({
      invoiceLabel: "0000021",
      amount: "$7.00",
      date: "Dec 20, 2026",
      method: "Bank Transfer",
    });
    expect(text).toContain("$7.00");
    expect(text).toContain("Dec 20, 2026");
    expect(text).toContain("Bank Transfer");
    expect(text).toContain("0000021");
  });

  it("Mark as Paid's toast reports what is owed now on balance_changed instead of already paid", () => {
    const fmt = (v: string) => `$${v}`;
    expect(markPaidResultToast({ status: "paid", amount: "60.00" }, fmt)).toEqual({
      message: "Recorded a payment of $60.00",
      variant: "success",
    });
    expect(markPaidResultToast({ status: "already_paid" }, fmt)).toEqual({
      message: "This invoice is already paid",
      variant: "success",
    });
    const changed = markPaidResultToast({ status: "balance_changed", outstanding: "100.00" }, fmt);
    expect(changed.variant).toBe("error");
    expect(changed.message).toContain("$100.00");
    expect(changed.message).not.toMatch(/already paid/i);
  });
});
