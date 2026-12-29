/**
 * A client disputes a card payment with their bank (a chargeback), and Stripe takes the money out of
 * the account at once. It comes off the payment the way a refund does (refunds.ts), under the
 * dispute's id, so the invoice is open again; its automatic reminders and late fees are turned off.
 *
 * When the business wins, the bank gives the money back. That is a new payment on a later day, which
 * the owner is asked to record, as they may have been paid another way meanwhile.
 *
 * Every event carries the dispute as it is now, so one delivered twice or late changes nothing.
 */
import { tookMoney } from "./order-status";
import { and, eq, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoices, onlinePaymentOrders, payments } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { fromThousandths, toThousandths } from "../../shared/money";
import { turnOffLateNotices } from "../reminders/config";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { inTransaction } from "../repositories/resources";
import { recordStripeEventOnce } from "../services/auth-store";
import type { SqlLike } from "../services/auth-store";
import { businessDate, formatMoney } from "../settings-store";
import type { StripeDispute } from "../stripe";
import {
  applySharedChargeRefunds,
  paymentRefunds,
  sharedChargeOrders,
  tipIncomeFor,
} from "./refunds";
import { keptCreditsOf } from "./unapplied-payment";

const ACTOR = "stripe-webhook";

/** Records a dispute of one of BosBooks' charges; false for any other charge on the Stripe account. */
export function recordDispute(
  db: DatabaseClient,
  sqlite: SqlLike,
  recordEvent: (type: string, source: string, payload: Record<string, unknown>) => void,
  { taken, returned, won, fee, dueBy }: StripeDispute,
): boolean {
  const paymentIntentId = taken.paymentIntentId ?? "";
  // A declined attempt on the same PaymentIntent took no money, so it can't be disputed (#1545).
  const charge = and(
    eq(onlinePaymentOrders.chargeId, paymentIntentId),
    eq(onlinePaymentOrders.gateway, "Stripe"),
    tookMoney,
  );
  const paid = db
    .select({
      invoiceSourceId: payments.invoiceSourceId,
      paymentSourceId: payments.sourceId,
      invoiceNumber: invoices.invoiceNumber,
      organization: invoices.organization,
    })
    .from(onlinePaymentOrders)
    .innerJoin(payments, eq(payments.sourceId, onlinePaymentOrders.paymentSourceId))
    .leftJoin(invoices, eq(invoices.sourceId, payments.invoiceSourceId))
    .where(charge)
    .all();
  const credits = keptCreditsOf(db, "Stripe", paymentIntentId);
  if (paid.length + credits.length === 0) return false;

  const money = (amount: string | number) => formatMoney(Number(amount) || 0, taken.currency);
  const named = (rows: Array<{ invoiceNumber: string | null }>) => {
    const numbers = [...new Set(rows.map((p) => p.invoiceNumber).filter(Boolean))];
    return `invoice${numbers.length > 1 ? "s" : ""} ${numbers.join(", ")}`;
  };
  const on = named([...paid, ...credits]);
  /** What this dispute took off a payment, in thousandths. */
  const offPayment = (paymentSourceId: string) =>
    paymentRefunds(
      db
        .select({ rawJson: payments.rawJson })
        .from(payments)
        .where(eq(payments.sourceId, paymentSourceId))
        .get()?.rawJson,
    )
      .filter((r) => r.id === taken.id)
      .reduce((sum, r) => sum + toThousandths(r.amount), 0);
  /** Tells the owner once: this part of this dispute, however often Stripe sends it. */
  const tell = (part: string, title: string, message: string) =>
    inTransaction(db, () => {
      if (recordStripeEventOnce(sqlite, `dispute-${part}:${taken.id}`, "charge.dispute"))
        recordEvent("payments.disputed", ACTOR, {
          ...paid[0],
          key: `${taken.id}:${part}`,
          title: `${title} ${on}`,
          message,
        });
    });
  const opened = `${paid[0]?.organization || "The client"} disputed a payment with their bank, and the bank took back ${money(taken.amount)} paid on ${on}.${
    dueBy
      ? ` You can answer in Stripe until ${businessDate(db, todayISO(loadReportBusinessInfo(db).timezone, new Date(dueBy * 1000)))}.`
      : ""
  }`;
  const charged = fee.amount
    ? ` Stripe also charged a fee of ${formatMoney(fee.amount, fee.currency)}: record it as an expense.`
    : "";
  // Refused once, it stays the owner's to record: a later event must not add it a second time.
  const refused = sqlite
    .prepare("SELECT 1 FROM stripe_events WHERE id = ?")
    .get(`dispute-refused:${taken.id}`);
  try {
    inTransaction(db, () => {
      if (refused) return;
      // From now on a refund of this charge only takes what is left of it (isSharedCharge).
      db.update(onlinePaymentOrders)
        .set({
          rawJson: sql`json_set(coalesce(${onlinePaymentOrders.rawJson}, '{}'), '$.disputed', json('true'))`,
        })
        .where(charge)
        .run();
      const { newlyRefunded, creditsRefunded, unplacedMinor } = applySharedChargeRefunds(
        db,
        // The client asked their bank, so they aren't told that the business refunded them.
        (type, source, payload) =>
          recordEvent(
            type === "payments.refunded" ? "payments.dispute_part" : type,
            source,
            payload,
          ),
        {
          paymentIntentId,
          orders: sharedChargeOrders(db, paymentIntentId),
          incoming: [taken],
          authoritative: false,
          source: "stripe",
          actor: ACTOR,
        },
      );
      const reopened = paid.filter((p) => offPayment(p.paymentSourceId) > 0);
      if (newlyRefunded.length > 0)
        turnOffLateNotices(
          db,
          reopened.flatMap((p) => p.invoiceSourceId ?? []),
        );
      if (newlyRefunded.length + creditsRefunded > 0 || unplacedMinor > 0)
        tell(
          "taken",
          "Payment disputed on",
          `${opened} ${
            unplacedMinor > 0
              ? `${money(fromThousandths(unplacedMinor))} of it is more than was left of the payment, so your books don't show that part: record it as an expense.`
              : newlyRefunded.length > 0
                ? `It is off the payment, and automatic reminders and late fees are off for ${named(reopened)}.`
                : "The payment was kept as the client's credit, and it is off that credit."
          }${charged}`,
        );
    });
  } catch (err) {
    tell(
      "refused",
      "A dispute couldn't be recorded on",
      `${opened} Your books don't show it, so record it as an expense.${charged} The reason: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`,
    );
  }
  if (returned > 0) {
    const fromPayments = paid.reduce((sum, p) => sum + offPayment(p.paymentSourceId), 0);
    const fromCredits = keptCreditsOf(db, "Stripe", paymentIntentId).reduce(
      (sum, c) => sum + (c.parts.get(taken.id) ?? 0),
      0,
    );
    const tip = sharedChargeOrders(db, paymentIntentId).some((order) => tipIncomeFor(db, order));
    // It goes back the way it went out; what the books never showed was the owner's to record.
    const ways = [
      {
        minor: fromPayments,
        how: `as a payment${tip ? " (a tip in it goes under Other Income)" : ""}`,
      },
      { minor: fromCredits, how: "as a credit for the client" },
      {
        minor: toThousandths(taken.amount) - fromPayments - fromCredits,
        how: "by lowering the expense, if you recorded one",
      },
    ].filter((way) => way.minor > 0);
    const all = returned >= taken.amount;
    const how =
      ways.length > 1 && all
        ? ways.map((way) => `${money(fromThousandths(way.minor))} ${way.how}`).join(" and ")
        : `it ${ways.map((way) => way.how).join(" or ")}`;
    tell(
      "won",
      won ? "Dispute won on" : "Money back from the dispute on",
      `The bank gave back ${money(returned)} that was paid on ${on}. BosBooks doesn't add it by itself: record ${how}.`,
    );
  }
  return true;
}
