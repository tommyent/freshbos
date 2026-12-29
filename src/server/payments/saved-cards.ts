/**
 * Saved payment methods and auto-bill (FreshBooks AutoPay).
 *
 * - A client's card or bank account is saved when they add it in their client account without paying
 *   (./card-setup.ts, also from the owner's "Request card details" email), or when they pay one of their invoices through Stripe
 *   Checkout while one of their recurring templates has auto-bill on (src/server/ops/public.ts asks
 *   Checkout to save it; the webhook in src/server/ops/stripe.ts stores it). It stays in Stripe:
 *   BosBooks keeps Stripe's customer and payment method IDs, the brand or bank, last 4 and expiry,
 *   and for a bank account the mandate it's debited under. A client can have several (#1252), one of
 *   them the default; a newly added one becomes the default unless whoever added it said otherwise.
 * - A recurring template can name the saved method AutoPay charges (recurring_profiles.
 *   saved_payment_method_id); with none named, or when the named one was removed, it charges the
 *   client's default (savedMethodForTemplate). Retry payment charges the same way.
 * - Bank accounts: ACH (us_bank_account), Canadian pre-authorized debit (acss_debit) and SEPA Direct
 *   Debit (sepa_debit), whichever the owner turned on in their Stripe dashboard. A bank debit settles
 *   days later: the charge is "processing" until payment_intent.succeeded or payment_failed arrives,
 *   and the invoice stays pending (no pay link) until then. A mandate the client revokes
 *   (mandate.updated, inactive) removes the saved account.
 * - When a recurring template with auto-bill issues an invoice (src/server/recurring/recurring.ts),
 *   autoBillInvoice charges the saved method off-session. The payment is recorded by the webhook
 *   (payment_intent.succeeded), like Checkout payments. Until then the invoice's pay link is off
 *   (raw_json.autobill.status = "pending"), so the client can't pay it twice.
 * - A failed charge is retried once, 24 hours later, like FreshBooks (status "retrying", the client
 *   is emailed); when the retry fails too the invoice is declined (status "failed"): the owner and the
 *   client are emailed and the invoice goes out with the usual pay link. The owner can retry by hand
 *   (Retry payment). See ./autobill-retries.ts.
 */
import { stripeCurrencyProblem } from "./stripe-currencies";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  autobillRetries,
  clientPaymentMethods,
  clients,
  invoices,
  recurringProfiles,
  recurringRuns,
} from "../../db/schema";
import {
  cardAmountProblem,
  splitCardStep,
  stripeCardCharge,
  wholeStepText,
} from "../../shared/gateway-amounts";
import { currencyMinor, formatCurrencyMinor, parseMinor } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { isDraft } from "../reminders/reminders";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { executeResourceAction, inTransaction } from "../repositories/resources";
import { chargeSavedCardPatiently, detachStripePaymentMethod, isBankMethodType } from "../stripe";
import { recordDeclinedCharge, stripeDeclineReason } from "./declined-charges";
import type { SavedCardDetails, StripeConfig } from "../stripe";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
export type SavedCardRow = typeof clientPaymentMethods.$inferSelect;

/**
 * The client's default saved method: what AutoPay, Charge Card and the portal's "Pay with saved
 * card" use unless another is chosen. Null when the client has none.
 */
export function getSavedCard(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): SavedCardRow | null {
  if (!clientSourceId) return null;
  const rows = listSavedCards(db, clientSourceId);
  return rows.find((r) => r.isDefault) ?? rows[0] ?? null;
}

/** All of the client's saved cards and bank accounts: the default first, then the newest. */
export function listSavedCards(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): SavedCardRow[] {
  if (!clientSourceId) return [];
  return db
    .select()
    .from(clientPaymentMethods)
    .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
    .orderBy(
      desc(clientPaymentMethods.isDefault),
      desc(clientPaymentMethods.createdAt),
      desc(clientPaymentMethods.id),
    )
    .all();
}

/** One of the client's saved methods by its id (never another client's). */
export function getSavedCardById(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
  id: string | null | undefined,
): SavedCardRow | null {
  if (!clientSourceId || !id) return null;
  return (
    db
      .select()
      .from(clientPaymentMethods)
      .where(
        and(
          eq(clientPaymentMethods.clientSourceId, clientSourceId),
          eq(clientPaymentMethods.id, id),
        ),
      )
      .get() ?? null
  );
}

/**
 * The method AutoPay charges for a recurring template: the one it names, or the client's default
 * when it names none or the one it named was removed (`fellBack`).
 */
export function savedMethodForTemplate(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
  savedPaymentMethodId: string | null | undefined,
): { card: SavedCardRow | null; fellBack: boolean } {
  const chosen = getSavedCardById(db, clientSourceId, savedPaymentMethodId);
  if (chosen) return { card: chosen, fellBack: false };
  return { card: getSavedCard(db, clientSourceId), fellBack: Boolean(savedPaymentMethodId) };
}

/** The template an invoice was issued from (recurring.ts keeps it in raw_json), or null. */
function templateOfInvoice(
  db: DatabaseClient,
  inv: { sourceId: string; rawJson: unknown },
): string | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const id = raw.recurring_profile_source_id;
  if (typeof id === "string" && id) return id;
  if (typeof id === "number") return String(id);
  const run = db
    .select({ profile: recurringRuns.profileSourceId })
    .from(recurringRuns)
    .where(eq(recurringRuns.invoiceSourceId, inv.sourceId))
    .get();
  return run?.profile ?? null;
}

/** The saved method AutoPay (and Retry payment) charges for an invoice. */
export function savedMethodForInvoice(
  db: DatabaseClient,
  inv: { sourceId: string; clientSourceId: string | null; rawJson: unknown },
  recurringProfileSourceId?: string | null,
): { card: SavedCardRow | null; fellBack: boolean } {
  const profileId = recurringProfileSourceId ?? templateOfInvoice(db, inv);
  const profile = profileId
    ? db
        .select({ savedPaymentMethodId: recurringProfiles.savedPaymentMethodId })
        .from(recurringProfiles)
        .where(eq(recurringProfiles.sourceId, profileId))
        .get()
    : undefined;
  return savedMethodForTemplate(db, inv.clientSourceId, profile?.savedPaymentMethodId ?? null);
}

/** A new id for a saved method. */
export function newSavedMethodId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `cpm_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Makes one of the client's saved methods the default (the others stop being it). */
export function setDefaultSavedCard(
  db: DatabaseClient,
  clientSourceId: string,
  id: string,
): boolean {
  return inTransaction(db, () => {
    if (!getSavedCardById(db, clientSourceId, id)) return false;
    db.update(clientPaymentMethods)
      .set({ isDefault: false })
      .where(
        and(
          eq(clientPaymentMethods.clientSourceId, clientSourceId),
          eq(clientPaymentMethods.isDefault, true),
        ),
      )
      .run();
    db.update(clientPaymentMethods)
      .set({ isDefault: true })
      .where(eq(clientPaymentMethods.id, id))
      .run();
    return true;
  });
}

/** A client with saved methods but no default (it was removed): the newest becomes the default. */
function ensureDefault(db: DatabaseClient, clientSourceId: string): void {
  const rows = listSavedCards(db, clientSourceId);
  if (!rows.length || rows.some((r) => r.isDefault)) return;
  db.update(clientPaymentMethods)
    .set({ isDefault: true })
    .where(eq(clientPaymentMethods.id, rows[0]!.id))
    .run();
}

/**
 * Who a Canadian PAD mandate is with: "business" for a client with an organization name, "personal"
 * for an individual (a client with only a person's name).
 */
export function padPayerType(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): "personal" | "business" {
  if (!clientSourceId) return "business";
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  return client && !(client.organization ?? "").trim() ? "personal" : "business";
}

/** The same card or account saved again (a new Stripe payment method for it): same kind, brand, last 4 and expiry. */
function sameMethod(row: SavedCardRow, card: SavedCardDetails): boolean {
  return (
    (row.methodType ?? "card") === (card.methodType ?? "card") &&
    (row.brand ?? null) === (card.brand ?? null) &&
    (row.last4 ?? null) === (card.last4 ?? null) &&
    (row.expMonth ?? null) === (card.expMonth ?? null) &&
    (row.expYear ?? null) === (card.expYear ?? null) &&
    (row.bankName ?? null) === (card.bankName ?? null)
  );
}

/**
 * Saves a card or bank account on the client, next to the ones they have (#1252). It becomes the
 * default when `makeDefault` (the default: a method the client or staff just added is the one to
 * use, as when it replaced the old one) or when the client has no default. The same Stripe method
 * saved again is updated in place; the same card saved again as a new Stripe method (same brand,
 * last 4 and expiry) replaces that row, keeping its id so templates that named it still charge it.
 * Returns the method it replaced, when any: pass it to detachReplacedMethod once the transaction is
 * done.
 */
export function storeSavedCard(
  db: DatabaseClient,
  clientSourceId: string,
  card: SavedCardDetails,
  opts: { makeDefault?: boolean } = {},
): SavedCardRow | null {
  return inTransaction(db, () => {
    const rows = listSavedCards(db, clientSourceId);
    const now = new Date().toISOString();
    const values = {
      provider: "stripe",
      customerId: card.customerId,
      paymentMethodId: card.paymentMethodId,
      methodType: card.methodType ?? "card",
      brand: card.brand,
      last4: card.last4,
      expMonth: card.expMonth,
      expYear: card.expYear,
      bankName: card.bankName ?? null,
      mandateId: card.mandateId ?? null,
      updatedAt: now,
    };
    const same = rows.find((r) => r.paymentMethodId === card.paymentMethodId);
    const duplicate = same ? null : (rows.find((r) => sameMethod(r, card)) ?? null);
    const existing = same ?? duplicate;
    const makeDefault = opts.makeDefault !== false || !rows.some((r) => r.isDefault);
    let id: string;
    if (existing) {
      id = existing.id;
      db.update(clientPaymentMethods)
        .set(duplicate ? { ...values, createdAt: now } : values)
        .where(eq(clientPaymentMethods.id, id))
        .run();
    } else {
      id = newSavedMethodId();
      db.insert(clientPaymentMethods)
        .values({ id, clientSourceId, isDefault: false, createdAt: now, ...values })
        .run();
    }
    if (makeDefault) setDefaultSavedCard(db, clientSourceId, id);
    return duplicate;
  });
}

/**
 * Takes the method a new one replaced off the client's Stripe customer, as when it's removed, so no
 * old card stays attached in Stripe. A failure leaves it attached but unused by BosBooks, and is
 * logged. Call it after the transaction that saved the new method.
 */
export async function detachReplacedMethod(
  stripe: StripeConfig | null,
  recordEvent: RecordEvent,
  actor: string,
  clientSourceId: string,
  previous: SavedCardRow | null | undefined,
): Promise<void> {
  if (!stripe || !previous) return;
  try {
    await detachStripePaymentMethod(stripe, previous.paymentMethodId);
  } catch (err) {
    recordEvent("stripe.card_remove_failed", actor, {
      clientSourceId,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
  }
}

/**
 * Removes one saved method. When it was the default, the client's newest other method becomes the
 * default. Templates that named it charge the default from then on (savedMethodForTemplate).
 */
export function deleteSavedCard(
  db: DatabaseClient,
  row: Pick<SavedCardRow, "id" | "clientSourceId">,
): void {
  inTransaction(db, () => {
    db.delete(clientPaymentMethods).where(eq(clientPaymentMethods.id, row.id)).run();
    ensureDefault(db, row.clientSourceId);
  });
}

/**
 * Forgets a saved bank account Stripe refused to debit because it has no mandate (`mandate_missing`,
 * #658), as a revoked mandate is forgotten: it can't be debited until the client authorizes it again
 * by adding it from their client account, so recurring invoices stop trying it (and emailing about it)
 * and go out with their pay link. Only when that account is still one of the client's saved methods.
 */
export function forgetMethodWithoutMandate(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
  paymentMethodId: string,
  recordEvent: RecordEvent | undefined,
  actor: string,
): SavedCardRow | null {
  const saved = listSavedCards(db, clientSourceId).find(
    (r) => r.paymentMethodId === paymentMethodId,
  );
  if (!saved) return null;
  deleteSavedCard(db, saved);
  recordEvent?.("clients.card_removed", actor, {
    clientSourceId: saved.clientSourceId,
    card: cardLabel(saved),
    reason: "mandate_missing",
  });
  return saved;
}

/** Forgets a card that was removed in Stripe (payment_method.detached), on every client that had it. */
export function forgetPaymentMethod(db: DatabaseClient, paymentMethodId: string): void {
  const rows = db
    .select()
    .from(clientPaymentMethods)
    .where(eq(clientPaymentMethods.paymentMethodId, paymentMethodId))
    .all();
  for (const row of rows) deleteSavedCard(db, row);
}

/**
 * Forgets a bank account whose mandate the client revoked (mandate.updated, inactive). A bank account
 * linked from Stripe after a copy between accounts (src/server/ops/stripe-card-link.ts) has no mandate
 * id saved: it's found by the mandate's payment method.
 */
export function forgetMandate(
  db: DatabaseClient,
  mandateId: string,
  paymentMethodId?: string | null,
): SavedCardRow | null {
  const row =
    db
      .select()
      .from(clientPaymentMethods)
      .where(eq(clientPaymentMethods.mandateId, mandateId))
      .get() ??
    (paymentMethodId
      ? db
          .select()
          .from(clientPaymentMethods)
          .where(
            and(
              eq(clientPaymentMethods.paymentMethodId, paymentMethodId),
              isNull(clientPaymentMethods.mandateId),
            ),
          )
          .get()
      : undefined) ??
    null;
  if (row) deleteSavedCard(db, row);
  return row;
}

export function savedCardDto(row: SavedCardRow) {
  const bank = isBankMethodType(row.methodType);
  return {
    /** BosBooks's id for this saved method (what a recurring template names). */
    id: row.id,
    /** The client's default method: AutoPay charges it unless a template names another. */
    isDefault: Boolean(row.isDefault),
    expired: isSavedCardExpired(row),
    /** "card" or "bank". */
    kind: bank ? ("bank" as const) : ("card" as const),
    methodType: row.methodType ?? "card",
    brand: bank ? "bank" : (row.brand ?? "card"),
    bankName: row.bankName ?? null,
    last4: row.last4 ?? "",
    expMonth: row.expMonth,
    expYear: row.expYear,
    label: cardLabel(row),
    savedAt: row.updatedAt,
  };
}

const BANK_KIND: Record<string, string> = {
  us_bank_account: "Bank account",
  acss_debit: "Bank account",
  sepa_debit: "SEPA account",
};

type LabelFields = Pick<SavedCardRow, "brand" | "last4"> & {
  methodType?: string | null;
  bankName?: string | null;
};

/** "Visa ending 4242", "Bank account ending 6789 (Acme Bank)". */
export function cardLabel(row: LabelFields): string {
  if (isBankMethodType(row.methodType)) {
    const kind = BANK_KIND[row.methodType ?? ""] ?? "Bank account";
    const base = row.last4 ? `${kind} ending ${row.last4}` : kind;
    return row.bankName ? `${base} (${row.bankName})` : base;
  }
  const brand = row.brand ? row.brand.charAt(0).toUpperCase() + row.brand.slice(1) : "Card";
  return row.last4 ? `${brand} ending ${row.last4}` : brand;
}

/** The payment type a charge of this saved method is recorded as. */
export function paymentTypeFor(methodType: string | null | undefined): string {
  if (methodType === "us_bank_account") return "ACH";
  if (isBankMethodType(methodType)) return "Bank Transfer";
  return "Credit Card";
}

/**
 * Whether Checkout should save this client's card: one of their recurring templates has auto-bill on
 * (active or paused, not completed or deleted).
 */
export function clientUsesAutoBill(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): boolean {
  if (!clientSourceId) return false;
  return db
    .select()
    .from(recurringProfiles)
    .where(
      and(
        eq(recurringProfiles.clientSourceId, clientSourceId),
        eq(recurringProfiles.autoBill, true),
      ),
    )
    .all()
    .some(
      (p) => (p.visibilityState ?? 0) !== 1 && (p.status ?? "active").toLowerCase() !== "completed",
    );
}

export type AutoBillState = {
  /**
   * "pending": a charge is with Stripe (a bank debit stays here until it clears); "retrying": it
   * failed and is tried again at `retryAt`; "failed": declined, no more automatic tries; "paid".
   */
  status: "pending" | "paid" | "failed" | "retrying";
  paymentIntentId?: string | null;
  card?: string;
  /** "card" or "bank". */
  method?: "card" | "bank";
  message?: string;
  /** Which charge this is: 1 for the first, 2 for the first retry, ... */
  attempt?: number;
  retryAt?: string | null;
  /** The Stripe customer charged: where the charge is looked for when its answer was lost (#659). */
  customerId?: string | null;
  /** Stripe said it was still making the charge (409): never cleared because it isn't found. */
  stripeHasIt?: boolean;
  /** The charge request as sent, when its answer was lost: asked again with its key later. */
  replay?: { key: string; body: string } | null;
  /** The template named a saved method that was removed, so the client's default was charged (#1252). */
  usedDefault?: boolean;
  at: string;
};

export function autoBillStateOf(inv: { rawJson: unknown }): AutoBillState | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return isRecord(raw.autobill) ? (raw.autobill as AutoBillState) : null;
}

/** An auto-bill charge is waiting for Stripe's webhook: the client must not be offered the pay link. */
export function isAutoBillPending(inv: { rawJson: unknown }): boolean {
  return autoBillStateOf(inv)?.status === "pending";
}

/**
 * Charge Card with the client's saved method (src/server/ops/virtual-terminal.ts): the charge staff
 * started. "pending" while Stripe has it (a bank debit stays pending for days, until its webhook), so
 * the client isn't offered the pay link and nobody charges it again; "failed" with Stripe's message
 * when a bank debit failed later. Kept in invoices.raw_json.card_charge; removed once paid.
 */
export type CardChargeState = {
  status: "pending" | "failed";
  /** The Charge Card form's request id: a retried request of the same form may continue. */
  requestId: string;
  paymentIntentId: string | null;
  /** The Stripe payment method asked for; missing on a charge an earlier version started. */
  paymentMethodId?: string;
  card: string;
  method: "card" | "bank";
  amount: string;
  message?: string;
  /** The Stripe customer charged: where the charge is looked for when its answer was lost (#659). */
  customerId?: string | null;
  /** Stripe said it was still making the charge (409): never cleared because it isn't found. */
  stripeHasIt?: boolean;
  /** The charge request as sent, when its answer was lost: asked again with its key later. */
  replay?: { key: string; body: string } | null;
  at: string;
};

export function cardChargeStateOf(inv: { rawJson: unknown }): CardChargeState | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return isRecord(raw.card_charge) ? (raw.card_charge as CardChargeState) : null;
}

/** Sets (or, with null, removes) the invoice's Charge Card state. */
export function setCardChargeState(
  db: DatabaseClient,
  invoiceSourceId: string,
  next: Omit<CardChargeState, "at"> | null,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
  if (next) raw.card_charge = { ...next, at: new Date().toISOString() };
  else if (!("card_charge" in raw)) return;
  else delete raw.card_charge;
  db.update(invoices).set({ rawJson: raw }).where(eq(invoices.sourceId, invoiceSourceId)).run();
}

/**
 * The client's saved method is being charged for this invoice, by AutoPay or by staff with Charge
 * Card: the payment is recorded from Stripe's webhook, and nothing else may charge it meanwhile.
 * Returns what is being charged ("Visa ending 4242", card or bank).
 */
export function savedChargePending(inv: {
  rawJson: unknown;
}): { card: string; method: "card" | "bank" } | null {
  const auto = autoBillStateOf(inv);
  if (auto?.status === "pending")
    return { card: auto.card ?? "saved card", method: auto.method ?? "card" };
  const manual = cardChargeStateOf(inv);
  if (manual?.status === "pending") return { card: manual.card, method: manual.method };
  return null;
}

/**
 * Whether the invoice's pending Charge Card state is this very charge asked again: the same request
 * for the same amount to the same card. Stripe's idempotency key carries the amount, so the same
 * request id with another amount (staff edited it after "not known yet") would be a second charge
 * (#895). With another card, Stripe refuses the key, which says nothing about the first charge. Both
 * wait, like any other charge, until the first is settled or checked with Stripe.
 */
export function isSameSavedCharge(
  inv: { rawJson: unknown },
  state: Pick<CardChargeState, "requestId" | "amount" | "paymentMethodId">,
): boolean {
  const mine = cardChargeStateOf(inv);
  return (
    mine?.status === "pending" &&
    mine.requestId === state.requestId &&
    mine.amount === state.amount &&
    mine.paymentMethodId === state.paymentMethodId
  );
}

/**
 * Claims invoices for one saved-method charge (Charge Card, or the client portal for one invoice or
 * several): each is read fresh and, when none is already being charged (AutoPay, or another request's
 * charge), all are marked pending in one transaction, with no await between the check and the mark.
 * The same request for the same amount and card may claim again (a retried request continues its own
 * charge). Returns the first invoice that is already being charged, or null when every one is now claimed.
 */
export function claimSavedCharge(
  db: DatabaseClient,
  claims: Array<{
    invoiceSourceId: string;
    state: Omit<CardChargeState, "at"> & { paymentMethodId: string };
  }>,
): string | null {
  return inTransaction(db, () => {
    for (const { invoiceSourceId, state } of claims) {
      const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
      if (!inv) continue;
      if ((savedChargePending(inv) && !isSameSavedCharge(inv, state)) || paypalCaptureUnknown(inv))
        return invoiceSourceId;
    }
    for (const { invoiceSourceId, state } of claims) {
      const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
      const mine = inv ? cardChargeStateOf(inv) : null;
      // A retried request keeps the PaymentIntent its first try got.
      const keep = inv && isSameSavedCharge(inv, state) ? (mine?.paymentIntentId ?? null) : null;
      setCardChargeState(db, invoiceSourceId, {
        ...state,
        paymentIntentId: state.paymentIntentId ?? keep,
      });
    }
    return null;
  });
}

/**
 * Updates the pending Charge Card state of `requestId` (its PaymentIntent, once Stripe answers), or
 * with null releases it (nothing was charged). Another charge's state, or one already cleared because
 * the payment was recorded, is left alone.
 */
export function updateOwnCardCharge(
  db: DatabaseClient,
  invoiceSourceId: string,
  requestId: string,
  patch: Partial<Omit<CardChargeState, "at" | "requestId">> | null,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const state = inv ? cardChargeStateOf(inv) : null;
  if (!state || state.status !== "pending" || state.requestId !== requestId) return;
  setCardChargeState(db, invoiceSourceId, patch ? { ...state, ...patch } : null);
}

/**
 * A saved-method charge was recorded (now, or before: a replayed request or a repeated webhook): the
 * invoice's Charge Card state is done with, so it can be paid or charged again. Only the state of
 * this charge (its PaymentIntent, or its request before Stripe's answer gave the id) or a failed one
 * is removed; another charge that is pending keeps its own.
 */
export function clearCardChargeFor(
  db: DatabaseClient,
  invoiceSourceId: string,
  paymentIntentId: string,
  requestId: string | null,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const state = inv ? cardChargeStateOf(inv) : null;
  if (!state) return;
  const ours =
    state.status !== "pending" ||
    state.paymentIntentId === paymentIntentId ||
    (!state.paymentIntentId && Boolean(requestId) && state.requestId === requestId);
  if (ours) setCardChargeState(db, invoiceSourceId, null);
}

/**
 * A PayPal capture for the invoice whose answer was lost (src/server/ops/paypal.ts, #659): it may
 * have taken the money, so nothing else may charge the invoice until PayPal says.
 */
export function paypalCaptureUnknown(inv: { rawJson: unknown }): boolean {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const list = Array.isArray(raw.paypal_orders) ? raw.paypal_orders : [];
  const last = list[list.length - 1];
  return isRecord(last) && last.capturing === true && last.settled !== true;
}

/** Whether a saved card or bank account is being charged for the invoice (see savedChargePending). */
export function isSavedChargePending(inv: { rawJson: unknown }): boolean {
  return savedChargePending(inv) !== null;
}

/**
 * What was paid on the invoice before these books were put back (src/server/backups/sending-log.ts),
 * while less than that is recorded here. Nothing asks the client for it again by itself, and it can't
 * be paid online; staff record the payment again, or say it wasn't paid.
 */
export function paidBeforeRestore(inv: {
  rawJson: unknown;
  paidAmount: string | null;
}): string | null {
  const paid = isRecord(inv.rawJson) ? inv.rawJson.paid_before_restore : null;
  return typeof paid === "string" && Number(paid) > Number(inv.paidAmount || 0) ? paid : null;
}

/** Pause collection even for a partial debit until the remaining balance is known. */
export function paymentInProgress(inv: { rawJson: unknown }): boolean {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return (
    isSavedChargePending(inv) ||
    paypalCaptureUnknown(inv) ||
    (isRecord(raw.stripe_checkout) && raw.stripe_checkout.clearing === true)
  );
}

/** Whether a saved card's expiry (month/year) has passed. Bank accounts don't expire. */
export function isSavedCardExpired(
  row: Pick<SavedCardRow, "methodType" | "expMonth" | "expYear">,
  now = new Date(),
): boolean {
  if (isBankMethodType(row.methodType) || !row.expYear || !row.expMonth) return false;
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  return row.expYear < y || (row.expYear === y && row.expMonth < m);
}

/** Updates the invoice's auto-bill state. A recorded payment ("paid") is never overwritten. */
export function setAutoBillState(
  db: DatabaseClient,
  invoiceSourceId: string,
  next: Omit<AutoBillState, "at">,
): void {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const prev = isRecord(raw.autobill) ? (raw.autobill as AutoBillState) : null;
  if (prev?.status === "paid" && next.status !== "paid") return;
  if (next.status === "paid" || next.status === "failed")
    db.delete(autobillRetries)
      .where(
        and(
          eq(autobillRetries.invoiceSourceId, invoiceSourceId),
          eq(autobillRetries.status, "pending"),
        ),
      )
      .run();
  const autobill: AutoBillState = { ...(prev ?? {}), ...next, at: new Date().toISOString() };
  if (next.status !== "retrying") autobill.retryAt = null;
  db.update(invoices)
    .set({ rawJson: { ...raw, autobill } })
    .where(eq(invoices.sourceId, invoiceSourceId))
    .run();
}

// ---------------------------------------------------------------------------
// Failed charges: retry once after 24 hours, then decline (FreshBooks' rule)
// ---------------------------------------------------------------------------

/** FreshBooks retries a failed recurring payment once, within the next 24 hours. */
export const AUTOBILL_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;
/** Charges made automatically per invoice: the first one and one retry. */
export const AUTOBILL_MAX_AUTOMATIC_ATTEMPTS = 2;

/** Failures a retry can't fix: the client must act (confirm with their bank, authorize debits again, pay by link). */
const NOT_RETRYABLE = new Set([
  "authentication_required",
  "network_error",
  "mandate_missing",
  "business_deleted",
]);

/**
 * Records a failed charge. While automatic attempts are left (and a retry could help), schedules the
 * next one 24 hours later and emails the client; otherwise declines the invoice and tells the owner
 * and the client. Idempotent per attempt: a repeated webhook schedules and emails nothing new.
 */
export function recordAutoBillFailure(
  db: DatabaseClient,
  invoiceSourceId: string,
  failure: {
    attempt: number;
    paymentIntentId: string | null;
    code: string | null;
    message: string;
    card: string | null;
    method?: "card" | "bank";
    recordEvent?: RecordEvent;
    now?: Date;
    /** The invoice stays a draft (default: whether it is one now). */
    invoiceDraft?: boolean;
    /**
     * Who was charged and for how much (in the currency's minor units): kept with the scheduled
     * retry, which charges only that client, for at most that amount.
     */
    declined?: {
      clientSourceId: string | null;
      amountMinor: number | null;
      currency: string | null;
    };
  },
): "retrying" | "failed" {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return "failed";
  const now = failure.now ?? new Date();
  const retryable =
    failure.attempt < AUTOBILL_MAX_AUTOMATIC_ATTEMPTS && !NOT_RETRYABLE.has(failure.code ?? "");
  const method = failure.method ?? autoBillStateOf(inv)?.method ?? "card";
  const base = {
    invoiceSourceId,
    invoiceNumber: inv.invoiceNumber,
    organization: inv.organization,
    card: failure.card,
    method,
    attempt: failure.attempt,
    attempted: true,
    // Stripe's decline code: the client's email words some of them for the client.
    code: failure.code,
    // Left a draft (a template that doesn't send): the client isn't sent a pay link for it.
    invoiceDraft: failure.invoiceDraft ?? isDraftInvoice(inv),
  };
  if (retryable) {
    const retryAt = new Date(now.getTime() + AUTOBILL_RETRY_DELAY_MS).toISOString();
    const nowIso = now.toISOString();
    // A bank debit can be declined days later, when part or all was paid another way meanwhile.
    const currency = (inv.currencyCode || loadReportBusinessInfo(db).baseCurrency).toUpperCase();
    const owed = currencyMinor(
      inv.outstanding !== null && inv.outstanding !== "" ? inv.outstanding : (inv.amount ?? 0),
      currency,
    );
    const schedule = { dueAt: retryAt, status: "scheduled", createdAt: nowIso, updatedAt: nowIso };
    const attempt = failure.attempt + 1;
    const amountMinor = Math.min(failure.declined?.amountMinor ?? owed, owed);
    const bank = method === "bank";
    const scheduled = bank
      ? db
          .update(autobillRetries)
          .set({
            ...schedule,
            amountMinor: sql`min(${autobillRetries.amountMinor}, ${amountMinor})`,
          })
          .where(
            and(
              eq(autobillRetries.invoiceSourceId, invoiceSourceId),
              eq(autobillRetries.attempt, attempt),
              eq(autobillRetries.status, "pending"),
            ),
          )
          .returning()
          .get()
      : db
          .insert(autobillRetries)
          .values({
            ...schedule,
            invoiceSourceId,
            attempt,
            trigger: "schedule",
            clientSourceId: failure.declined?.clientSourceId ?? null,
            amountMinor,
            currency: failure.declined?.amountMinor == null ? null : failure.declined.currency,
          })
          .onConflictDoNothing()
          .returning()
          .get();
    if (bank && !scheduled) {
      const existing = db
        .select({ status: autobillRetries.status, dueAt: autobillRetries.dueAt })
        .from(autobillRetries)
        .where(
          and(
            eq(autobillRetries.invoiceSourceId, invoiceSourceId),
            eq(autobillRetries.attempt, attempt),
          ),
        )
        .get();
      if (existing) {
        if (existing.status === "scheduled") {
          setAutoBillState(db, invoiceSourceId, {
            status: "retrying",
            card: failure.card ?? undefined,
            paymentIntentId: failure.paymentIntentId ?? autoBillStateOf(inv)?.paymentIntentId,
            message: failure.message,
            attempt: failure.attempt,
            retryAt: existing.dueAt,
          });
          return "retrying";
        }
        return autoBillStateOf(inv)?.status === "retrying" ? "retrying" : "failed";
      }
      // A debit already pending at upgrade has no record of money paid and returned.
      const message =
        owed <= 0
          ? "The invoice was already paid, so the failed bank debit wasn't retried."
          : "BosBooks couldn't confirm how much stayed unpaid while the bank debit was pending. Check the invoice, then use Retry payment to charge what's due.";
      setAutoBillState(db, invoiceSourceId, {
        status: "failed",
        message,
        attempt: failure.attempt,
        paymentIntentId: failure.paymentIntentId,
      });
      if (owed > 0)
        failure.recordEvent?.("invoice.autobill_failed", "autobill", {
          ...base,
          attempted: false,
          message,
          reason: message,
        });
      return "failed";
    }
    setAutoBillState(db, invoiceSourceId, {
      status: "retrying",
      card: failure.card ?? undefined,
      paymentIntentId: failure.paymentIntentId,
      message: failure.message,
      attempt: failure.attempt,
      retryAt,
    });
    // Don't promise another debit (or email a different client) when the retry will skip it.
    if (
      scheduled &&
      (!bank ||
        (scheduled.amountMinor !== 0 &&
          scheduled.clientSourceId === inv.clientSourceId &&
          scheduled.currency === currency))
    )
      failure.recordEvent?.("invoice.autobill_retrying", "autobill", {
        ...base,
        message: failure.message,
        reason: failure.message,
        retryAt,
      });
    return "retrying";
  }
  setAutoBillState(db, invoiceSourceId, {
    status: "failed",
    card: failure.card ?? undefined,
    paymentIntentId: failure.paymentIntentId,
    message: failure.message,
    attempt: failure.attempt,
  });
  failure.recordEvent?.("invoice.autobill_failed", "autobill", {
    ...base,
    reason: failure.message,
    message: failure.card ? `${failure.card} wasn't charged: ${failure.message}` : failure.message,
  });
  return "failed";
}

/** A draft invoice: not sent to the client yet, so not in their portal or payable by link. */
export function isDraftInvoice(inv: {
  status?: unknown;
  v3Status?: unknown;
  displayStatus?: unknown;
}): boolean {
  const is = (v: unknown) => String(v ?? "").toLowerCase() === "draft";
  return is(inv.v3Status) || is(inv.displayStatus) || String(inv.status ?? "") === "1";
}

/** Stops any retry when the charge was recorded as a payment or client credit. */
export function cancelScheduledRetries(db: DatabaseClient, invoiceSourceId: string): void {
  db.update(autobillRetries)
    .set({ status: "canceled", updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(autobillRetries.invoiceSourceId, invoiceSourceId),
        inArray(autobillRetries.status, ["pending", "scheduled"]),
      ),
    )
    .run();
}

export type AutoBillResult =
  | { status: "charging"; paymentIntentId: string; card: string }
  | { status: "failed"; message: string; card: string | null; retrying?: boolean }
  | {
      status: "skipped";
      reason:
        | "stripe-off"
        | "no-card"
        | "nothing-due"
        | "online-off"
        | "currency-unsupported"
        | "not-chargeable"
        | "already-charging"
        | "paid-before-restore";
    };

/** The idempotency key of a charge attempt: the first keeps the key earlier versions used. */
export function autoBillIdempotencyKey(invoiceSourceId: string, attempt: number): string {
  return attempt <= 1
    ? `freshbos-autobill-${invoiceSourceId}`
    : `freshbos-autobill-${invoiceSourceId}-attempt-${attempt}`;
}

/** A partial retry must fit under the cap. Keep a sub-step amount for the minimum check. */
export function partialRetryAmount(maxMinor: number, currency: string): string {
  const { wholeMinor } = splitCardStep(maxMinor, currency);
  return formatCurrencyMinor(wholeMinor || maxMinor, currency);
}

/** Charges the client's saved card or bank account for what's due on an invoice. Never throws. */
export async function autoBillInvoice(
  db: DatabaseClient,
  stripe: StripeConfig | null,
  invoiceSourceId: string,
  opts: {
    recurringProfileSourceId?: string;
    recordEvent?: RecordEvent;
    /** 1 for the first charge; retries pass theirs (./autobill-retries.ts). */
    attempt?: number;
    /**
     * The most to charge, in the invoice currency's minor units: a scheduled retry charges no more
     * than the charge that was declined (./autobill-retries.ts), and less when part was paid since.
     */
    maxMinor?: number;
    /**
     * Whether the invoice stays a draft after this charge (a template that doesn't send
     * automatically). Default: whether it is one now.
     */
    invoiceDraft?: boolean;
  } = {},
): Promise<AutoBillResult> {
  const attempt = Math.max(1, opts.attempt ?? 1);
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return { status: "skipped", reason: "nothing-due" };
  // Already being charged (Charge Card, the client portal, or an earlier AutoPay charge still with
  // Stripe): never a second charge. Read fresh, and nothing below awaits before this charge's own
  // pending state is set, so no other charge can start in between (#597).
  if (savedChargePending(inv) || paypalCaptureUnknown(inv))
    return { status: "skipped", reason: "already-charging" };
  if (paidBeforeRestore(inv)) return { status: "skipped", reason: "paid-before-restore" };
  const invoiceDraft = opts.invoiceDraft ?? isDraftInvoice(inv);
  const notify = (message: string, card: string | null, extra: Record<string, unknown> = {}) =>
    opts.recordEvent?.("invoice.autobill_failed", "recurring", {
      invoiceSourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      card,
      attempt,
      message,
      invoiceDraft,
      ...extra,
    });

  // Online payments turned off for this invoice (its settings panel): no card is charged for it either.
  const raw = inv.rawJson as Record<string, unknown> | null;
  if (raw && typeof raw === "object" && raw.onlinePaymentsEnabled === false)
    return { status: "skipped", reason: "online-off" };
  if (!stripe) {
    notify("Stripe isn't set up in Settings → Payments, so no card was charged.", null);
    return { status: "skipped", reason: "stripe-off" };
  }
  // The card the invoice's template names, else the client's default (#1252).
  const { card, fellBack } = savedMethodForInvoice(db, inv, opts.recurringProfileSourceId);
  if (!card) {
    notify(
      "This client has no saved card or bank account yet. When they pay this invoice online, it's saved for next time, or use Request card details on the client's page to ask for one now.",
      null,
    );
    return { status: "skipped", reason: "no-card" };
  }
  const balance = inv.outstanding !== null && inv.outstanding !== "" ? inv.outstanding : inv.amount;
  const amountMinor = parseMinor(balance ?? 0, 3);
  if (amountMinor <= 0) return { status: "skipped", reason: "nothing-due" };

  const label = cardLabel(card);
  const method = isBankMethodType(card.methodType) ? ("bank" as const) : ("card" as const);
  const currency = (inv.currencyCode || loadReportBusinessInfo(db).baseCurrency).toUpperCase();
  // What is charged: the balance, or less when a retry may charge no more than was declined.
  const balanceMinorFull = currencyMinor(balance ?? 0, currency);
  const outstanding =
    opts.maxMinor !== undefined && opts.maxMinor < balanceMinorFull
      ? partialRetryAmount(Math.max(0, opts.maxMinor), currency)
      : balance;
  // The Stripe account can't charge this currency (#461): don't try, and tell the owner why.
  const currencyProblem = stripeCurrencyProblem(db, stripe, currency);
  if (currencyProblem) {
    notify(currencyProblem, label);
    return { status: "skipped", reason: "currency-unsupported" };
  }
  // A balance Stripe can't charge without making a new fraction of credit (¥8,765.50, a pre-#459 ¥0.50,
  // ISK 99.50) is refused here, like Checkout and the portal (#508, #523): no card is charged, and the
  // owner settles the fraction with an exact payment.
  const balanceMinor = currencyMinor(outstanding ?? 0, currency);
  if (cardAmountProblem(balanceMinor, balanceMinor, currency)) {
    // A whole-unit fraction (¥8,765.50) is settled by charging the whole units first: a ¥0.50 payment
    // is refused while more is owed (#545). Below one step (KWD 0.005), recording it settles it.
    const { wholeMinor, fractionMinor } = splitCardStep(balanceMinor, currency);
    const next =
      wholeMinor > 0
        ? `Charge the whole ${wholeStepText(wholeMinor, currency)} to the card with Charge Card first, then record the ${formatCurrencyMinor(fractionMinor, currency)} ${currency} left as a payment.`
        : "Record the fraction as a payment, then charge the rest.";
    notify(
      `${label}: the ${formatCurrencyMinor(balanceMinor, currency)} ${currency} left on this invoice can't be charged to a card exactly (Stripe charges ${currency} in larger steps), so no card was charged. ${next}`,
      label,
    );
    return { status: "skipped", reason: "not-chargeable" };
  }
  // The balance in the currency's own decimals, rounded up to what Stripe can charge (KWD 24.695 →
  // 24.700), so the charge settles it; the extra fils are Card Rounding income (#523).
  const amount = formatCurrencyMinor(
    stripeCardCharge(currencyMinor(outstanding ?? 0, currency), 0, currency).chargeMinor,
    currency,
  );
  // Pending before the charge: Stripe's webhook can arrive before its answer to this request.
  // Only a failed debit schedules this row. Until then it tracks payments and client merges.
  if (method === "bank" && attempt < AUTOBILL_MAX_AUTOMATIC_ATTEMPTS) {
    const now = new Date().toISOString();
    db.insert(autobillRetries)
      .values({
        invoiceSourceId,
        attempt: attempt + 1,
        status: "pending",
        trigger: "schedule",
        createdAt: now,
        updatedAt: now,
        dueAt: now,
        clientSourceId: card.clientSourceId,
        amountMinor: currencyMinor(amount, currency),
        currency,
      })
      .onConflictDoNothing()
      .run();
  }
  setAutoBillState(db, invoiceSourceId, {
    status: "pending",
    card: label,
    method,
    attempt,
    paymentIntentId: null,
    message: undefined,
    customerId: card.customerId,
    stripeHasIt: false,
    replay: null,
    usedDefault: fellBack,
  });
  const charge = () =>
    chargeSavedCardPatiently(stripe, {
      amount,
      currency,
      customerId: card.customerId,
      paymentMethodId: card.paymentMethodId,
      methodType: card.methodType,
      mandateId: card.mandateId,
      description: `Invoice ${inv.invoiceNumber ?? invoiceSourceId}`,
      idempotencyKey: autoBillIdempotencyKey(invoiceSourceId, attempt),
      metadata: {
        bosbooks_kind: "autobill",
        invoice_source_id: invoiceSourceId,
        autobill_attempt: String(attempt),
        payment_method_type: card.methodType ?? "card",
        // The client charged: a bank debit that fails days later retries only this client.
        ...(card.clientSourceId ? { client_source_id: card.clientSourceId } : {}),
        ...(opts.recurringProfileSourceId
          ? { recurring_profile_source_id: opts.recurringProfileSourceId }
          : {}),
      },
    });
  // Stripe may have charged the card even when its answer didn't arrive. Asking again with the same
  // idempotency key returns that charge (or makes it once), so a lost answer isn't taken for a decline.
  const result = await charge();
  // A webhook may have already settled the debit before Stripe answered this request.
  if (method === "bank") {
    const current = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
    const state = current && autoBillStateOf(current);
    if (state?.status === "paid")
      return {
        status: "charging",
        paymentIntentId: state.paymentIntentId ?? result.paymentIntentId ?? "",
        card: label,
      };
    if (state?.attempt === attempt && (state.status === "retrying" || state.status === "failed"))
      return {
        status: "failed",
        message: state.message ?? "The payment failed",
        card: label,
        retrying: state.status === "retrying",
      };
  }
  if (result.outcome === "failed" && result.code === "network_error") {
    // Still no answer: the charge may have gone through. Keep the pay link off and let the owner check
    // Stripe; payment_intent.succeeded or payment_failed settles it when it arrives. Never retried
    // automatically, so it can't be charged twice.
    const message = `Stripe didn't answer, so it's not known yet whether ${method === "bank" ? "the account was debited" : "the card was charged"}. BosBooks is confirming it with Stripe; the invoice's pay link is off until then.`;
    setAutoBillState(db, invoiceSourceId, {
      status: "pending",
      stripeHasIt: result.stripeHasIt === true,
      replay: result.replay ?? null,
    });
    // Being confirmed, not declined (#659): the owner's email says so, and the client isn't emailed.
    notify(`${label}: ${message}`, label, { unknown: true, method });
    return { status: "failed", message, card: label };
  }
  if (result.outcome === "started") {
    setAutoBillState(db, invoiceSourceId, {
      status: "pending",
      card: label,
      method,
      attempt,
      paymentIntentId: result.paymentIntentId,
    });
    // A charged invoice has been issued, emailed or not: it isn't a draft waiting for review. Read
    // again, since the charge took a while. An archived one refuses to be marked sent.
    const now = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
    if (now && !now.visibilityState && isDraft(now))
      await executeResourceAction(db, "invoices", invoiceSourceId, "mark_sent", {});
    return { status: "charging", paymentIntentId: result.paymentIntentId, card: label };
  }
  const message =
    result.code === "authentication_required"
      ? "The client's bank wants them to confirm this payment themselves."
      : result.message.replace(/^Stripe: /, "").slice(0, 300);
  // Stripe declined it: listed under Online Payments → Declined (#1545). Never money received.
  if (result.paymentIntentId)
    recordDeclinedCharge(db, {
      gateway: "Stripe",
      attemptId: result.paymentIntentId,
      chargeId: result.paymentIntentId,
      currency,
      invoices: [{ invoiceSourceId, amountMinor: currencyMinor(amount, currency) }],
      clientSourceId: card.clientSourceId,
      reason: stripeDeclineReason(result.code, message),
      code: result.code,
      kind: "autobill",
    });
  const next = recordAutoBillFailure(db, invoiceSourceId, {
    attempt,
    paymentIntentId: result.paymentIntentId,
    code: result.code,
    message,
    card: label,
    method,
    recordEvent: opts.recordEvent,
    invoiceDraft,
    declined: {
      clientSourceId: card.clientSourceId,
      amountMinor: currencyMinor(amount, currency),
      currency,
    },
  });
  if (result.code === "mandate_missing")
    forgetMethodWithoutMandate(
      db,
      inv.clientSourceId,
      card.paymentMethodId,
      opts.recordEvent,
      "autobill",
    );
  return { status: "failed", message, card: label, retrying: next === "retrying" };
}
