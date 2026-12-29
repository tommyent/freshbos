/**
 * Retrying failed automatic charges, as FreshBooks does
 * (https://support.freshbooks.com/hc/en-us/articles/115003957327): when an AutoPay charge fails the
 * client is emailed and the invoice goes into Retry; the same saved payment method is charged again
 * within 24 hours. If that fails too the invoice is declined and retries stop; the owner can then
 * use Retry payment on the invoice.
 *
 * Never charging twice:
 * - Each attempt is a row in autobill_retries (invoice, attempt), claimed ("running") before
 *   anything is sent to Stripe, so a retried alarm or a double-clicked Retry payment runs it once.
 * - Each attempt has its own Stripe idempotency key (saved-cards.ts autoBillIdempotencyKey).
 * - Before charging, the previous attempt's PaymentIntent is checked: if it went through (or is a
 *   bank debit still processing) nothing is charged; otherwise it is canceled, so it can never be paid
 *   later alongside the new charge.
 * - A Checkout the client opened for the invoice is checked too: one that completed (or a bank debit
 *   from it is clearing) stops the retry, and one still open is expired first.
 * - The invoice must still have something due when the attempt runs.
 *
 * Charging only what was declined: a scheduled retry charges the client whose charge was declined,
 * for at most the amount declined, less what was paid since. Money paid since that went back out (a
 * refund, a deleted payment) isn't charged again: the client may have been refunded on purpose. An
 * invoice moved to another client or paid in full meanwhile isn't charged; it is declined, and the
 * owner can use Retry payment.
 */
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { autobillRetries, clientPaymentMethods, clients, invoices } from "../../db/schema";
import { fromStripeAmount } from "../../shared/gateway-amounts";
import { currencyMinor, parseMinor } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import { loadReportBusinessInfo } from "../repositories/business-info";
import {
  cancelStripePaymentIntent,
  expireStripeCheckoutSession,
  getStripePaymentIntent,
} from "../stripe";
import type { StripeConfig } from "../stripe";
import { oneAtATime } from "./charge-lock";
import { settlePriorCheckout } from "./checkout-reconcile";
import {
  AUTOBILL_RETRY_DELAY_MS,
  autoBillInvoice,
  autoBillStateOf,
  isDraftInvoice,
  isSavedChargePending,
  paidBeforeRestore,
  setAutoBillState,
} from "./saved-cards";
import type { AutoBillResult, AutoBillState } from "./saved-cards";
import { settleTypedCharge } from "./virtual-terminal";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
export type RetryDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  stripe: StripeConfig | null;
  recordEvent?: RecordEvent;
};

/** PaymentIntents that haven't taken money and won't on their own: canceled before a retry. */
const CANCELABLE = new Set(["requires_payment_method", "requires_confirmation", "requires_action"]);

/** Retries run per alarm; the rest wait for the next run, scheduled right away. */
const BATCH = 10;
/** A retry that couldn't reach Stripe to check the earlier charge waits this long, */
const UNREACHABLE_WAIT_MS = 60 * 60 * 1000;
/** for this long after it was due. Then the owner is told, and can use Retry payment. */
const UNREACHABLE_FOR_MS = 48 * 60 * 60 * 1000;
/**
 * An attempt still "running" after this long was cut off (the server stopped). One that never sent
 * its charge runs again.
 */
const STUCK_RUNNING_MS = 10 * 60 * 1000;

export type RetryOutcome =
  | { status: "charged"; result: AutoBillResult }
  | { status: "skipped"; reason: string };

/** When the next scheduled retry is due (epoch ms), or null. */
export function autoBillRetriesPendingAt(db: DatabaseClient, now = Date.now()): number | null {
  const row = db
    .select({ dueAt: autobillRetries.dueAt })
    .from(autobillRetries)
    .where(eq(autobillRetries.status, "scheduled"))
    .orderBy(asc(autobillRetries.dueAt))
    .limit(1)
    .get();
  const running = db
    .select({ since: autobillRetries.updatedAt })
    .from(autobillRetries)
    .where(eq(autobillRetries.status, "running"))
    .orderBy(asc(autobillRetries.updatedAt))
    .limit(1)
    .get();
  const times = [
    ...(row ? [Date.parse(row.dueAt)] : []),
    ...(running ? [Date.parse(running.since) + STUCK_RUNNING_MS] : []),
  ];
  if (!times.length) return null;
  const at = Math.min(...times);
  return Number.isFinite(at) ? Math.max(at, now) : now;
}

function finish(
  db: DatabaseClient,
  invoiceSourceId: string,
  attempt: number,
  status: "done" | "skipped",
  detail: string | null,
  paymentIntentId: string | null = null,
) {
  db.update(autobillRetries)
    .set({
      status,
      detail: detail?.slice(0, 300) ?? null,
      paymentIntentId,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        eq(autobillRetries.attempt, attempt),
      ),
    )
    .run();
}

/** Claims a scheduled attempt. False when another run already has it. */
function claim(db: DatabaseClient, invoiceSourceId: string, attempt: number): boolean {
  const res = db
    .update(autobillRetries)
    .set({ status: "running", updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        eq(autobillRetries.attempt, attempt),
        eq(autobillRetries.status, "scheduled"),
      ),
    )
    .run();
  return res.changes > 0;
}

/** Runs the retries that are due. Returns when to run next (epoch ms) or null. Never throws. */
export async function runAutoBillRetriesStep(
  deps: RetryDeps,
  opts: { now?: Date } = {},
): Promise<number | null> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  try {
    const cutOff = deps.db
      .select()
      .from(autobillRetries)
      .where(
        and(
          eq(autobillRetries.status, "running"),
          lte(autobillRetries.updatedAt, new Date(now.getTime() - STUCK_RUNNING_MS).toISOString()),
        ),
      )
      .all();
    for (const row of cutOff) resumeCutOff(deps, row, now);
    const due = deps.db
      .select()
      .from(autobillRetries)
      .where(and(eq(autobillRetries.status, "scheduled"), lte(autobillRetries.dueAt, nowIso)))
      .orderBy(asc(autobillRetries.dueAt))
      .limit(BATCH)
      .all();
    for (const row of due) {
      if (!claim(deps.db, row.invoiceSourceId, row.attempt)) continue;
      try {
        await runClaimedAttempt(deps, row.invoiceSourceId, row.attempt);
      } catch (err) {
        if (waitForStripe(deps, row, now, err)) continue;
        finish(
          deps.db,
          row.invoiceSourceId,
          row.attempt,
          "skipped",
          err instanceof Error ? err.message : String(err),
        );
        deps.recordEvent?.("invoice.autobill_retry_error", "autobill", {
          invoiceSourceId: row.invoiceSourceId,
          attempt: row.attempt,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
      }
    }
    return autoBillRetriesPendingAt(deps.db, now.getTime());
  } catch (err) {
    console.error("[BosBooks] Automatic payment retries failed", err);
    return null;
  }
}

/**
 * An attempt the server stopped in the middle of. The invoice is marked pending before the charge is
 * sent, so one that still waits for its retry was never charged: it's scheduled again, or given up
 * and the owner told. Otherwise the charge may have gone through, and isn't made again.
 */
function resumeCutOff(deps: RetryDeps, row: typeof autobillRetries.$inferSelect, now: Date): void {
  const inv = deps.db
    .select()
    .from(invoices)
    .where(eq(invoices.sourceId, row.invoiceSourceId))
    .get();
  const state = inv ? autoBillStateOf(inv) : null;
  if (inv && row.trigger === "schedule" && state?.status === "retrying") {
    scheduleAgain(deps, inv, row, now, now.getTime(), "Interrupted before it charged.");
    return;
  }
  finish(
    deps.db,
    row.invoiceSourceId,
    row.attempt,
    "skipped",
    "Interrupted while charging; not retried in case the charge went through.",
  );
}

/**
 * A scheduled retry stopped before its charge was sent (Stripe couldn't be reached to check the earlier
 * one): scheduled again, or given up and the owner told. False when the charge may have been sent.
 */
function waitForStripe(
  deps: RetryDeps,
  row: typeof autobillRetries.$inferSelect,
  now: Date,
  err: unknown,
): boolean {
  // A local error (even recording a completed attempt) must never schedule another charge.
  if (!isRecord(err) || typeof err.stripeUnavailable !== "boolean") return false;
  const inv = deps.db
    .select()
    .from(invoices)
    .where(eq(invoices.sourceId, row.invoiceSourceId))
    .get();
  // Pending is set before the charge is sent (autoBillInvoice).
  if (!inv || isSavedChargePending(inv)) return false;
  if (!err.stripeUnavailable) {
    giveUp(deps, inv, row.attempt, String(err.message));
    return true;
  }
  scheduleAgain(
    deps,
    inv,
    row,
    now,
    now.getTime() + UNREACHABLE_WAIT_MS,
    "Stripe couldn't be reached.",
  );
  return true;
}

/** Runs an attempt that hasn't charged again at `next`; given up two days after it was due. */
function scheduleAgain(
  deps: RetryDeps,
  inv: typeof invoices.$inferSelect,
  row: typeof autobillRetries.$inferSelect,
  now: Date,
  next: number,
  detail: string,
): void {
  const firstDue = Date.parse(row.createdAt) + AUTOBILL_RETRY_DELAY_MS;
  if (next <= firstDue + UNREACHABLE_FOR_MS) {
    deps.db
      .update(autobillRetries)
      .set({
        status: "scheduled",
        dueAt: new Date(next).toISOString(),
        detail,
        updatedAt: now.toISOString(),
      })
      .where(
        and(
          eq(autobillRetries.invoiceSourceId, row.invoiceSourceId),
          eq(autobillRetries.attempt, row.attempt),
        ),
      )
      .run();
    return;
  }
  giveUp(
    deps,
    inv,
    row.attempt,
    "BosBooks couldn't reach Stripe for two days to retry the declined payment, so nothing was charged. Use Retry payment on the invoice to charge it.",
  );
}

/**
 * Automatic billing goes on after a while (resumeBusiness): retries that came due meanwhile are
 * stopped, and the owner told `why`.
 */
export function stopPassedRetries(deps: Omit<RetryDeps, "stripe">, at: Date, why: string): void {
  const due = deps.db
    .select({ attempt: autobillRetries.attempt, invoice: invoices })
    .from(autobillRetries)
    .innerJoin(invoices, eq(invoices.sourceId, autobillRetries.invoiceSourceId))
    .where(
      and(eq(autobillRetries.status, "scheduled"), lte(autobillRetries.dueAt, at.toISOString())),
    )
    .all();
  for (const { attempt, invoice } of due)
    giveUp(
      deps,
      invoice,
      attempt,
      `${why} when the declined payment was due to be retried, so nothing was charged. Use Retry payment on the invoice to charge it.`,
    );
}

/** Why nothing is left to charge on an invoice, or null when it's still owed. */
function nothingToCharge(
  db: DatabaseClient,
  inv: typeof invoices.$inferSelect | undefined,
): string | null {
  // Archived invoices are still owed (#217) and keep being retried; deleted ones stop (#342).
  if (!inv || inv.visibilityState === 1) return "The invoice was deleted.";
  // A deleted client is charged nothing more, retries already scheduled included (#342).
  if (
    inv.clientSourceId &&
    db
      .select({ v: clients.visibilityState })
      .from(clients)
      .where(eq(clients.sourceId, inv.clientSourceId))
      .get()?.v === 1
  )
    return "The client was deleted.";
  const outstanding =
    inv.outstanding !== null && inv.outstanding !== "" ? inv.outstanding : inv.amount;
  // In thousandths: a KWD 0.004 balance is still owed (#460).
  if (parseMinor(outstanding ?? 0, 3) <= 0) return "The invoice is paid.";
  if (autoBillStateOf(inv)?.status === "paid" || isSavedChargePending(inv))
    return "A payment for the invoice is already going through.";
  if (paidBeforeRestore(inv)) return "The invoice was paid before these books were restored.";
  return null;
}

/**
 * Stops a scheduled retry without charging. The owner is told, unless there's nothing left to
 * charge; the client isn't emailed.
 */
function giveUp(
  deps: Omit<RetryDeps, "stripe">,
  inv: typeof invoices.$inferSelect,
  attempt: number,
  message: string,
): RetryOutcome {
  const settled = nothingToCharge(deps.db, inv);
  finish(deps.db, inv.sourceId, attempt, "skipped", settled ?? message);
  if (settled) return { status: "skipped", reason: settled };
  const state = autoBillStateOf(inv);
  setAutoBillState(deps.db, inv.sourceId, { status: "failed", message });
  deps.recordEvent?.("invoice.autobill_failed", "autobill", {
    invoiceSourceId: inv.sourceId,
    invoiceNumber: inv.invoiceNumber,
    organization: inv.organization,
    card: state?.card ?? null,
    method: state?.method ?? "card",
    attempt,
    attempted: false,
    message,
    reason: message,
    invoiceDraft: isDraftInvoice(inv),
  });
  return { status: "skipped", reason: message };
}

/**
 * Retry payment, by hand (owners and admins): charges the saved method again now. Throws a message
 * for the person when the invoice can't be retried.
 */
export async function retryAutoBillNow(
  deps: RetryDeps,
  invoiceSourceId: string,
): Promise<RetryOutcome> {
  const inv = deps.db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) throw new RetryError(404, "Invoice not found");
  const state = autoBillStateOf(inv);
  if (!state || (state.status !== "failed" && state.status !== "retrying"))
    throw new RetryError(409, "This invoice has no failed automatic payment to retry.");
  const attempt = Math.max(1, state.attempt ?? 1) + 1;
  const nowIso = new Date().toISOString();
  // The scheduled retry (or a leftover pending row), if there is one, is replaced by this one.
  deps.db
    .update(autobillRetries)
    .set({ status: "canceled", detail: "Replaced by Retry payment", updatedAt: nowIso })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        inArray(autobillRetries.status, ["pending", "scheduled"]),
      ),
    )
    .run();
  const inserted = deps.db
    .insert(autobillRetries)
    .values({
      invoiceSourceId,
      attempt,
      dueAt: nowIso,
      status: "running",
      trigger: "manual",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .onConflictDoNothing()
    .run();
  if (inserted.changes === 0) {
    const existing = deps.db
      .select()
      .from(autobillRetries)
      .where(
        and(
          eq(autobillRetries.invoiceSourceId, invoiceSourceId),
          eq(autobillRetries.attempt, attempt),
        ),
      )
      .get();
    // This attempt never took the invoice's state past it, so no charge for it failed or went
    // through: a canceled scheduled row (just above) or a skipped one (Stripe wasn't set up, or an
    // earlier run stopped before charging) can be taken over, and so can one cut off while running.
    // Charging again under the same attempt reuses its Stripe idempotency key, so a charge that did
    // reach Stripe isn't made twice. Only an attempt running right now is refused.
    const stale = new Date(Date.now() - STUCK_RUNNING_MS).toISOString();
    const takeable =
      existing &&
      (existing.status === "canceled" ||
        existing.status === "skipped" ||
        (existing.status === "running" && existing.updatedAt <= stale));
    if (!existing || !takeable) throw new RetryError(409, "This payment is already being retried.");
    const res = deps.db
      .update(autobillRetries)
      .set({ status: "running", trigger: "manual", detail: null, updatedAt: nowIso })
      .where(
        and(
          eq(autobillRetries.invoiceSourceId, invoiceSourceId),
          eq(autobillRetries.attempt, attempt),
          eq(autobillRetries.status, existing.status),
          eq(autobillRetries.updatedAt, existing.updatedAt),
        ),
      )
      .run();
    if (res.changes === 0) throw new RetryError(409, "This payment is already being retried.");
  }
  try {
    return await runClaimedAttempt(deps, invoiceSourceId, attempt);
  } catch (err) {
    finish(
      deps.db,
      invoiceSourceId,
      attempt,
      "skipped",
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
}

export class RetryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * One claimed attempt: the checks that keep it from charging twice, then the charge. The invoice is
 * held throughout (./charge-lock.ts), so the client's portal, Checkout or staff's Charge Card can't
 * start a charge while this one awaits Stripe (#597).
 */
function runClaimedAttempt(
  deps: RetryDeps,
  invoiceSourceId: string,
  attempt: number,
): Promise<RetryOutcome> {
  return oneAtATime(deps.db, invoiceSourceId, () => runHeldAttempt(deps, invoiceSourceId, attempt));
}

async function runHeldAttempt(
  deps: RetryDeps,
  invoiceSourceId: string,
  attempt: number,
): Promise<RetryOutcome> {
  const { db, stripe } = deps;
  const skip = (reason: string): RetryOutcome => {
    finish(db, invoiceSourceId, attempt, "skipped", reason);
    return { status: "skipped", reason };
  };
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const settled = nothingToCharge(db, inv);
  if (!inv || settled) return skip(settled ?? "The invoice was deleted.");
  const state = autoBillStateOf(inv);
  if (!stripe) return skip("Stripe isn't set up in Settings → Payments.");

  // A scheduled retry charges only the client whose charge was declined, for at most that amount.
  // Retry payment (owners and admins, by hand) charges what's due now.
  let maxMinor: number | undefined;
  const row = db
    .select()
    .from(autobillRetries)
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        eq(autobillRetries.attempt, attempt),
      ),
    )
    .get();
  if (row?.trigger === "schedule") {
    const currency = (inv.currencyCode || loadReportBusinessInfo(db).baseCurrency).toUpperCase();
    const stop = (message: string) => giveUp(deps, inv, attempt, message);
    // What's due now was paid once since, and that money went back (recomputeInvoiceBalances).
    if (row.amountMinor === 0)
      return stop(
        "The invoice was paid after its automatic charge started, and that payment was refunded or removed since, so it wasn't charged again automatically. Check the invoice, then use Retry payment to charge what's due.",
      );
    const declined = await declinedCharge(deps, row, inv.clientSourceId, state);
    if (!declined)
      return stop(
        "BosBooks couldn't confirm which client and amount the declined charge was for, so it wasn't charged again automatically. Check the invoice, then use Retry payment to charge it.",
      );
    if (declined.clientSourceId !== inv.clientSourceId)
      return stop(
        "The invoice was moved to another client after its automatic charge started, so it wasn't charged again automatically. Check the invoice, then use Retry payment to charge the client's saved card or bank account.",
      );
    if (declined.currency !== currency)
      return stop(
        "The invoice's currency changed after its automatic charge started, so it wasn't charged again automatically. Check the invoice, then use Retry payment to charge it.",
      );
    maxMinor = declined.amountMinor;
  }

  // A Checkout the client opened for this invoice.
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const checkoutId = isRecord(raw.stripe_checkout) ? stringOrNull(raw.stripe_checkout.id) : null;
  if (checkoutId) {
    // One paid while its webhook was missed is recorded now (checkout-reconcile.ts).
    const recorder = {
      db: deps.db,
      sqlite: deps.sqlite,
      services: { recordEvent: deps.recordEvent ?? (() => {}) },
    };
    const settled = await settlePriorCheckout(recorder, stripe, checkoutId);
    if (settled.state === "recorded")
      return skip("The client paid online; the payment was recorded.");
    if (settled.state === "clearing")
      return skip("The client paid online; the payment is being recorded.");
    if (settled.state === "open") {
      // The client could pay it while the retry charges: close it first.
      await expireStripeCheckoutSession(stripe, checkoutId);
      const after = await settlePriorCheckout(recorder, stripe, checkoutId);
      if (after.state === "recorded")
        return skip("The client paid online; the payment was recorded.");
      if (after.state === "clearing")
        return skip("The client paid online; the payment is being recorded.");
    }
  }

  // A Charge Card PaymentIntent staff left open for a typed card: canceled, so it can't be paid too.
  const typed = await settleTypedCharge(
    { db, sqlite: deps.sqlite, recordEvent: deps.recordEvent ?? (() => {}), stripe },
    invoiceSourceId,
  );
  if (typed === "recorded")
    return skip("A card charged with Charge Card paid it; it was recorded.");
  if (typed === "clearing") return skip("A card charged with Charge Card is going through.");

  // The previous attempt's PaymentIntent: never let it go through alongside the new one.
  if (state?.paymentIntentId) {
    // Read first: Stripe lets a processing bank debit be canceled too, and that one may still clear.
    const current = await getStripePaymentIntent(stripe, state.paymentIntentId);
    let status = current?.status ?? "canceled";
    if (CANCELABLE.has(status)) {
      status = await cancelStripePaymentIntent(
        stripe,
        state.paymentIntentId,
        `freshbos-autobill-cancel-${state.paymentIntentId}`,
      );
    }
    if (status !== "canceled") {
      if (status === "succeeded" || status === "processing" || status === "requires_capture") {
        setAutoBillState(db, invoiceSourceId, {
          status: "pending",
          paymentIntentId: state.paymentIntentId,
        });
      }
      return skip(`The previous charge is ${status}, so it wasn't charged again.`);
    }
  }

  const result = await autoBillInvoice(db, stripe, invoiceSourceId, {
    attempt,
    recordEvent: deps.recordEvent,
    maxMinor,
  });
  finish(
    db,
    invoiceSourceId,
    attempt,
    "done",
    result.status === "failed" ? result.message : result.status,
    result.status === "charging" ? result.paymentIntentId : null,
  );
  return { status: "charged", result };
}

type Declined = { clientSourceId: string | null; amountMinor: number; currency: string };

/**
 * The client and the amount of the charge a scheduled retry follows, or null when that isn't known.
 * Kept on the retry since migration 67. A retry scheduled before has none: the declined charge is
 * read in Stripe instead, and counts as the invoice's client's only when that client has a saved
 * method under the Stripe customer it charged.
 */
async function declinedCharge(
  deps: RetryDeps,
  row: typeof autobillRetries.$inferSelect,
  clientSourceId: string | null,
  state: AutoBillState | null,
): Promise<Declined | null> {
  if (row.clientSourceId && row.amountMinor !== null && row.amountMinor > 0 && row.currency)
    return {
      clientSourceId: row.clientSourceId,
      amountMinor: row.amountMinor,
      currency: row.currency.toUpperCase(),
    };
  if (!deps.stripe || !state?.paymentIntentId) return null;
  const pi = await getStripePaymentIntent(deps.stripe, state.paymentIntentId);
  if (!pi?.currency || !pi.customer || typeof pi.amount !== "number" || pi.amount <= 0) return null;
  const owned =
    clientSourceId &&
    deps.db
      .select({ id: clientPaymentMethods.id })
      .from(clientPaymentMethods)
      .where(
        and(
          eq(clientPaymentMethods.clientSourceId, clientSourceId),
          eq(clientPaymentMethods.customerId, pi.customer),
        ),
      )
      .get();
  const currency = pi.currency.toUpperCase();
  return {
    // Another client's charge: never this invoice's client.
    clientSourceId: owned ? clientSourceId : `stripe:${pi.customer}`,
    // Less, when a payment since left less to pay.
    amountMinor: Math.min(
      currencyMinor(fromStripeAmount(pi.amount, currency), currency),
      row.amountMinor ?? Infinity,
    ),
    currency,
  };
}
