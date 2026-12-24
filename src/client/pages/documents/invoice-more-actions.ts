/**
 * The invoice page's More Actions menu (#1018), in FreshBooks' order. FreshBooks' items come first:
 * Print, Send Reminder, Send by Email, Mark as Sent (drafts), Download PDF, Archive or Unarchive,
 * Delete and Share via Link; then its payment and record items (Add a Payment, Mark as Paid,
 * Charge Card, Apply Credit, Duplicate, Assign to Project, View Audit Log); then BosBooks' own
 * (Make Recurring, Open Client Portal View, Mark as Bad Debt).
 *
 * A draft has no payment items, as in FreshBooks: it is sent (or marked sent) before it is paid,
 * and the server refuses a payment on a draft too.
 */
export type InvoiceMoreAction =
  | "print"
  | "sendReminder"
  | "sendByEmail"
  | "markSent"
  | "downloadPdf"
  | "archive"
  | "unarchive"
  | "delete"
  | "shareLink"
  | "addPayment"
  | "markPaid"
  | "chargeCard"
  | "applyCredit"
  | "duplicate"
  | "assignProject"
  | "auditLog"
  | "makeRecurring"
  | "clientPortal"
  | "badDebt"
  | "separator";

export type InvoiceMoreActionsState = {
  /** The invoice's display status: "Draft", "Sent", "Paid", "Partially Paid", "Overdue"… */
  status: string;
  archived: boolean;
  /** What the invoice still owes. */
  outstanding: number;
  /** A late-payment reminder can go out (not a draft, something owed, a client email). */
  canRemind: boolean;
  /** Charge Card has a saved card to charge. */
  canChargeCard: boolean;
  can: {
    edit: boolean;
    delete: boolean;
    send: boolean;
    create: boolean;
    createTemplate: boolean;
    recordPayment: boolean;
  };
};

export function invoiceMoreActions(s: InvoiceMoreActionsState): InvoiceMoreAction[] {
  const draft = s.status === "Draft";
  const owed = s.outstanding > 0;
  const pay = s.can.recordPayment && !draft;
  const groups: Array<Array<[boolean, InvoiceMoreAction]>> = [
    // FreshBooks' items.
    [
      [true, "print"],
      [s.can.send && s.canRemind && !s.archived, "sendReminder"],
      [s.can.send && !s.archived, "sendByEmail"],
      [s.can.edit && draft && !s.archived, "markSent"],
      [true, "downloadPdf"],
      [s.can.edit, s.archived ? "unarchive" : "archive"],
      [s.can.delete, "delete"],
      // Sharing marks a draft sent: an archived invoice refuses it until unarchived. Only members who
      // may create invoices get a link (mayHoldClientLink on the server).
      [s.can.create && !s.archived, "shareLink"],
    ],
    // Payments (never on a draft) and the record's own items.
    [
      [pay, "addPayment"],
      [pay && owed, "markPaid"],
      [s.canChargeCard && !draft && owed, "chargeCard"],
      [pay && owed, "applyCredit"],
      [s.can.create, "duplicate"],
      [s.can.edit && !s.archived, "assignProject"],
      [true, "auditLog"],
    ],
    // BosBooks' extras.
    [
      [s.can.createTemplate, "makeRecurring"],
      [true, "clientPortal"],
      [s.can.edit && !s.archived && !draft && owed, "badDebt"],
    ],
  ];
  const items: InvoiceMoreAction[] = [];
  for (const group of groups) {
    const shown = group.filter(([show]) => show).map(([, item]) => item);
    if (shown.length === 0) continue;
    if (items.length) items.push("separator");
    items.push(...shown);
  }
  return items;
}

/** Mark as Paid's question: the amount, the date and the method it records, in one sentence. */
export function markPaidConfirmText(opts: {
  invoiceLabel: string;
  amount: string;
  date: string;
  method: string;
}): string {
  return `Mark invoice ${opts.invoiceLabel} as paid? A ${opts.method} payment of ${opts.amount}, dated ${opts.date}, is recorded for the outstanding balance.`;
}

/** The method Mark as Paid records, as bulk Mark as Paid on the list defaults to. */
export const MARK_PAID_METHOD = "Bank Transfer";

export type MarkPaidToastOutcome =
  | { status: "paid"; amount: string }
  | { status: "already_paid" }
  | { status: "balance_changed"; outstanding: string };

/** Toast after one-click Mark as Paid: never claim "already paid" when the balance rose instead. */
export function markPaidResultToast(
  result: MarkPaidToastOutcome,
  formatAmount: (value: string) => string,
): { message: string; variant: "success" | "error" } {
  if (result.status === "paid") {
    return {
      message: `Recorded a payment of ${formatAmount(result.amount)}`,
      variant: "success",
    };
  }
  if (result.status === "balance_changed") {
    return {
      message: `Balance changed — this invoice now owes ${formatAmount(result.outstanding)}. Nothing was recorded.`,
      variant: "error",
    };
  }
  return { message: "This invoice is already paid", variant: "success" };
}
