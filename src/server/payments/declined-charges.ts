/**
 * Declined online charges (#1545): each attempt a gateway declined is kept in online_payment_orders
 * with status `declined`, so Payments → Online Payments lists it under Declined with its client,
 * invoice, amount, date and the gateway's reason, like FreshBooks' list of failed online payments.
 *
 * A declined row is never money received. It has no payment (payment_source_id is null), no fee and
 * no net, and its source id starts with `declined-`, never `stripe-` or `paypal-`. Readers that look
 * up a paid order by its charge id or invoice, or add up money, leave it out with `tookMoney` (SQL)
 * (./order-status.ts) or `isNoMoneyOrderStatus` (src/shared/online-payment-list.ts). A retry that later succeeds adds its
 * own paid row; the declined attempt stays listed as declined.
 *
 * Recorded once per attempt: the source id is made from the gateway's own id for the attempt, so a
 * charge's answer and Stripe's webhook for the same decline make one row. A saved card or bank
 * account is charged once per PaymentIntent (each AutoPay retry and each Charge Card request makes
 * its own), so its PaymentIntent names the attempt. A client can try several cards on one Checkout
 * PaymentIntent (and staff on one typed-card Charge Card form): each failed charge is an attempt.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoices, onlinePaymentOrders } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { formatCurrencyMinor } from "../../shared/money";
import { getBusinessProfile } from "../settings-store";

export const DECLINED_ORDER_STATUS = "declined";

/** Stripe's decline codes in plain words for the owner (Stripe's own message speaks to the cardholder). */
const STRIPE_REASONS: Record<string, string> = {
  insufficient_funds: "Insufficient funds",
  expired_card: "The card has expired",
  incorrect_cvc: "The card's security code (CVC) was wrong",
  invalid_cvc: "The card's security code (CVC) was wrong",
  incorrect_number: "The card number was wrong",
  invalid_number: "The card number was wrong",
  invalid_expiry_month: "The card's expiry date was wrong",
  invalid_expiry_year: "The card's expiry date was wrong",
  incorrect_zip: "The card's postal code was wrong",
  lost_card: "The card was reported lost",
  stolen_card: "The card was reported stolen",
  card_velocity_exceeded: "The card's limit was reached",
  withdrawal_count_limit_exceeded: "The card's limit was reached",
  processing_error: "The card couldn't be processed",
  do_not_honor: "The card was declined by the bank",
  generic_decline: "The card was declined",
  card_declined: "The card was declined",
  fraudulent: "The card was declined",
  card_not_supported: "The card doesn't support this kind of payment",
  currency_not_supported: "The card doesn't support this currency",
  authentication_required: "The client's bank wants them to confirm this payment",
  requires_payment_method: "The payment method failed",
  requires_action: "The client's bank wants them to confirm this payment",
  mandate_missing: "There's no debit authorization (mandate) for this bank account",
  debit_not_authorized: "The client's bank says the debit wasn't authorized",
  account_closed: "The bank account is closed",
  no_account: "The bank account wasn't found",
  insufficient_funds_bank: "Insufficient funds",
};

/** The reason a Stripe charge was declined, in plain words: its decline code, else Stripe's message. */
export function stripeDeclineReason(code: string | null | undefined, message: unknown): string {
  const known = code ? STRIPE_REASONS[code] : undefined;
  if (known) return known;
  const text = String(message ?? "")
    .replace(/^Stripe: /, "")
    .replace(/^Your card/, "The card")
    .replace(/^Your /, "The ")
    .trim();
  return (text || "The payment was declined").slice(0, 300);
}

/** PayPal's issue codes in plain words. */
const PAYPAL_REASONS: Record<string, string> = {
  INSTRUMENT_DECLINED: "PayPal declined the client's payment method",
  TRANSACTION_REFUSED: "PayPal refused the payment",
  PAYER_CANNOT_PAY: "The client can't pay with PayPal right now",
  PAYER_ACCOUNT_RESTRICTED: "The client's PayPal account is restricted",
  PAYER_ACCOUNT_LOCKED_OR_CLOSED: "The client's PayPal account is locked or closed",
  CARD_EXPIRED: "The card has expired",
  COMPLIANCE_VIOLATION: "PayPal refused the payment",
  MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED: "Too many attempts to pay with PayPal",
  REDIRECT_PAYER_FOR_ALTERNATE_FUNDING: "PayPal declined the client's payment method",
  DECLINED: "PayPal declined the payment",
  FAILED: "The PayPal payment failed",
};

/** PayPal issues that mean the client's payment was declined (not a stale order or our own error). */
export function isPayPalDeclineIssue(issue: string | null | undefined): boolean {
  return !!issue && issue in PAYPAL_REASONS;
}

/** The reason PayPal declined a payment, in plain words. */
export function paypalDeclineReason(issue: string | null | undefined, message: unknown): string {
  const known = issue ? PAYPAL_REASONS[issue] : undefined;
  if (known) return known;
  const text = String(message ?? "")
    .replace(/^PayPal: /, "")
    .trim();
  return (text || "PayPal declined the payment").slice(0, 300);
}

/** The id of a Stripe charge: a string, or an expanded charge object. */
export function stripeChargeIdOf(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string")
    return (value as { id: string }).id || null;
  return null;
}

/** The failed charge of a payment_intent.payment_failed PaymentIntent, when Stripe made one. */
export function failedChargeOfIntent(intent: Record<string, any>): string | null {
  return (
    stripeChargeIdOf(intent.last_payment_error?.charge) ?? stripeChargeIdOf(intent.latest_charge)
  );
}

export type DeclinedCharge = {
  gateway: "Stripe" | "PayPal";
  /** The gateway's id for this attempt (a Stripe charge, else its PaymentIntent; a PayPal order). */
  attemptId: string;
  /** Shown as the transaction ID: the PaymentIntent or the PayPal order. */
  chargeId: string | null;
  currency: string;
  /** One per invoice the attempt was for, with what it would have paid on it (minor units). */
  invoices: Array<{ invoiceSourceId: string; amountMinor: number }>;
  /** The client charged; default: each invoice's client. */
  clientSourceId?: string | null;
  reason: string;
  code?: string | null;
  /** What made the attempt: autobill, charge_card, client_portal, checkout, paypal. */
  kind: string;
};

/**
 * Lists a declined attempt under Online Payments → Declined. Changes no invoice, payment, report or
 * balance. Once per attempt; never throws (a failure to list it must not undo the decline's handling).
 */
export function recordDeclinedCharge(db: DatabaseClient, charge: DeclinedCharge): number {
  if (!charge.attemptId || charge.invoices.length === 0) return 0;
  let added = 0;
  try {
    const date = todayISO(getBusinessProfile(db).timezone);
    const currency = charge.currency.toUpperCase();
    const many = charge.invoices.length > 1;
    charge.invoices.forEach((line, i) => {
      const inv = db
        .select({ clientSourceId: invoices.clientSourceId })
        .from(invoices)
        .where(eq(invoices.sourceId, line.invoiceSourceId))
        .get();
      const sourceId = `declined-${charge.gateway.toLowerCase()}-${charge.attemptId}${many ? `-${i}` : ""}`;
      const res = db
        .insert(onlinePaymentOrders)
        .values({
          sourceId,
          paymentSourceId: null,
          invoiceSourceId: line.invoiceSourceId,
          clientSourceId: charge.clientSourceId ?? inv?.clientSourceId ?? null,
          gateway: charge.gateway,
          chargeId: charge.chargeId,
          transactionDate: date,
          status: DECLINED_ORDER_STATUS,
          amount: formatCurrencyMinor(Math.max(0, line.amountMinor), currency),
          feeAmount: null,
          netAmount: null,
          currencyCode: currency,
          rawJson: {
            declined: true,
            decline_reason: charge.reason.slice(0, 300),
            decline_code: charge.code ?? null,
            kind: charge.kind,
            attempt_id: charge.attemptId,
          },
        })
        .onConflictDoNothing()
        .run();
      added += res.changes;
    });
  } catch (err) {
    console.warn("Couldn't list a declined online payment", err);
  }
  return added;
}
