/**
 * Locks that completed bank reconciliations put on the books (src/server/services/reconciliation-service.ts).
 *
 * A bank transaction ticked off in a completed reconciliation is locked: it can't be edited,
 * deleted, matched or unmatched. The record it is matched to (expense, payment, other income or
 * bill payment) is locked too: its amount and date can't change and it can't be deleted. Undoing
 * the reconciliation lifts the lock.
 */
import { and, eq, not, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bankReconciliationItems,
  bankReconciliations,
  bankTransactionMatches,
  bankTransactions,
} from "../../db/schema";
import { parseMinor } from "../../shared/money";
import { getBusinessProfile } from "../settings-store";
import {
  assertTransactionUnlocked,
  bankTransactionMatch,
  pairedBankMatch,
  validBankMatch,
} from "./lock-date";
import { transactionsMatchedTo } from "./bank-match-records";

export const RECONCILED_LOCK_MESSAGE =
  "This transaction is part of a completed bank reconciliation. Undo that reconciliation first.";

/** The completed reconciliation a bank transaction was cleared in, if any. */
export function lockingReconciliation(db: DatabaseClient, txSourceId: string): string | null {
  const row = db
    .select({ sourceId: bankReconciliations.sourceId })
    .from(bankReconciliationItems)
    .innerJoin(
      bankReconciliations,
      eq(bankReconciliations.sourceId, bankReconciliationItems.reconciliationSourceId),
    )
    .where(
      and(
        eq(bankReconciliationItems.bankTransactionSourceId, txSourceId),
        eq(bankReconciliations.status, "completed"),
      ),
    )
    .get();
  return row?.sourceId ?? null;
}

export function isBankTransactionReconciled(db: DatabaseClient, txSourceId: string): boolean {
  return lockingReconciliation(db, txSourceId) !== null;
}

/** Ids of bank transactions with a non-expense match (payment, other income, transfer, ...). */
export function nonExpenseMatchedTransactionIds(db: DatabaseClient): Set<string> {
  return new Set(
    db
      .select({ id: bankTransactionMatches.bankTransactionSourceId })
      .from(bankTransactionMatches)
      .where(validBankMatch(db))
      .all()
      .map((r) => r.id),
  );
}

/** Match types for records that live in their own table, by resource name. */
export const MATCH_TYPE_BY_RESOURCE: Record<string, string> = {
  payments: "payment",
  otherIncome: "other_income",
  otherIncomes: "other_income",
  billPayments: "bill_payment",
  taxPayments: "tax_payment",
  /** A client credit refund, by `<credit note source id>:<refund id>`. */
  creditRefunds: "credit_refund",
};

/** The bank transactions a record is matched to. */
function matchedTransactionIds(db: DatabaseClient, resource: string, sourceId: string): string[] {
  const type = resource === "expenses" ? "expense" : MATCH_TYPE_BY_RESOURCE[resource];
  return type ? transactionsMatchedTo(db, type, sourceId) : [];
}

/** True when the record is matched to a bank transaction in a completed reconciliation. */
export function isRecordReconciled(
  db: DatabaseClient,
  resource: string,
  sourceId: string,
): boolean {
  return matchedTransactionIds(db, resource, sourceId).some((id) =>
    isBankTransactionReconciled(db, id),
  );
}

/** Why a refund (from the app or a Stripe webhook) can't lower a reconciled payment. */
export const PAYMENT_RECONCILED_MESSAGE =
  "This payment is in a finished reconciliation. Undo the reconciliation first.";

/** Refuses to change the amount of a payment matched in a completed reconciliation (refunds). */
export function assertPaymentAmountChangeable(db: DatabaseClient, paymentSourceId: string) {
  if (isRecordReconciled(db, "payments", paymentSourceId))
    throw lockError(PAYMENT_RECONCILED_MESSAGE);
}

function lockError(message: string): Error {
  return Object.assign(new Error(message), { status: 409 });
}

const RECORD_LOCK_MESSAGE =
  "This record is matched to a bank transaction in a completed reconciliation. Undo that reconciliation before changing its amount or date, or deleting it.";

/** Refuses to delete a reconciled record. */
export function assertRecordDeletable(db: DatabaseClient, resource: string, sourceId: string) {
  if (isRecordReconciled(db, resource, sourceId)) throw lockError(RECORD_LOCK_MESSAGE);
}

function readAmount(value: unknown): unknown {
  if (value && typeof value === "object" && "amount" in (value as Record<string, unknown>)) {
    return (value as Record<string, unknown>).amount;
  }
  return value;
}

const day = (value: unknown) => (typeof value === "string" ? value.slice(0, 10) : value);

/**
 * Refuses an update that changes a reconciled record's amount, date or currency, or deletes it
 * (`visState` 1). Other fields (notes, category, ...) stay editable, as in FreshBooks.
 * Pass the values that will be saved (not the raw request body), so derived totals like an
 * expense's tax-inclusive change are caught too.
 */
export function assertRecordUpdatable(
  db: DatabaseClient,
  resource: string,
  sourceId: string,
  existing: Record<string, unknown>,
  next: Record<string, unknown>,
) {
  if (!(resource === "expenses" || resource in MATCH_TYPE_BY_RESOURCE)) return;
  const amount = next.amount !== undefined ? readAmount(next.amount) : undefined;
  const date = next.date ?? next.paidDate ?? next.paid_date;
  const existingDate = existing.date ?? existing.paidDate ?? existing.paid_date;
  const currency = next.currencyCode ?? next.currency_code;
  const existingCurrency =
    existing.currencyCode || existing.currency_code || getBusinessProfile(db).currency;
  const vis = next.visState ?? next.vis_state ?? next.visibilityState;
  const changes =
    (amount !== undefined &&
      amount !== null &&
      parseMinor(amount as string, 3) !== parseMinor(existing.amount as string, 3)) ||
    (date !== undefined && day(date) !== day(existingDate)) ||
    (currency !== undefined &&
      currency !== null &&
      String(currency).toUpperCase() !== String(existingCurrency).toUpperCase()) ||
    (vis !== undefined && Number(vis) === 1);
  if (changes && isRecordReconciled(db, resource, sourceId)) throw lockError(RECORD_LOCK_MESSAGE);
}

/** Several lines sharing one record form a single match. Categories and transfers aren't records. */
export function bankMatchGroup(db: DatabaseClient, txSourceId: string): string[] {
  const row = bankTransactionMatch(db, txSourceId);
  const ids = row?.expense
    ? transactionsMatchedTo(db, "expense", row.expense)
    : row?.type && row.id && Object.values(MATCH_TYPE_BY_RESOURCE).includes(row.type)
      ? transactionsMatchedTo(db, row.type, row.id)
      : [];
  return ids.length > 1 ? ids : [];
}

/** Refuses to change or delete a bank transaction in a completed reconciliation. */
export function assertBankTransactionUnlocked(db: DatabaseClient, txSourceId: string) {
  if (
    isBankTransactionReconciled(db, txSourceId) ||
    bankMatchGroup(db, txSourceId).some((id) => isBankTransactionReconciled(db, id))
  )
    throw lockError(RECONCILED_LOCK_MESSAGE);
}

/**
 * When a matched record's amount, currency or direction changes, any bank line matched to it
 * (alone or as one of several records) is unmatched again so the ledger never stays out of sync.
 * Refuses (409) when that bank line is in a completed reconciliation or a locked period.
 */
export function unmatchEditedRecord(db: DatabaseClient, resource: string, sourceId: string): void {
  const txIds = matchedTransactionIds(db, resource, sourceId);
  if (txIds.length === 0) return;
  releaseRecordMatch(db, txIds);
}

function releaseRecordMatch(db: DatabaseClient, txIds: string[]) {
  for (const txId of txIds) {
    if (isBankTransactionReconciled(db, txId)) throw lockError(RECONCILED_LOCK_MESSAGE);
    assertTransactionUnlocked(db, "bankTransactions", txId);
  }
  for (const txId of txIds) {
    db.delete(bankTransactionMatches)
      .where(eq(bankTransactionMatches.bankTransactionSourceId, txId))
      .run();
    db.update(bankTransactions)
      .set({
        status: "unmatched",
        // The edited record is still in the books. Sync must not create another expense.
        rawJson: sql`json_set(coalesce(${bankTransactions.rawJson}, '{}'), '$.reviewReason', 'changed match')`,
        matchedExpenseSourceId: null,
      })
      .where(eq(bankTransactions.sourceId, txId))
      .run();
  }
}

/**
 * The other side of a live transfer pair. A transfer mark on its own, or a one-way link kept for a
 * closed period, has no counterpart to release.
 */
export function transferCounterpart(db: DatabaseClient, txSourceId: string) {
  return (
    db
      .select({ other: bankTransactionMatches.matchSourceId })
      .from(bankTransactionMatches)
      .where(
        and(
          eq(bankTransactionMatches.bankTransactionSourceId, txSourceId),
          eq(bankTransactionMatches.matchType, "transfer"),
          pairedBankMatch,
        ),
      )
      .get()?.other ?? null
  );
}

/** Call inside the transaction that removes or replaces the original match. */
export function removeBankMatch(db: DatabaseClient, txSourceId: string) {
  const group = bankMatchGroup(db, txSourceId);
  if (group.length) {
    releaseRecordMatch(db, group);
    return null;
  }
  const other = transferCounterpart(db, txSourceId);
  if (other) {
    assertBankTransactionUnlocked(db, other);
    assertTransactionUnlocked(db, "bankTransactions", other);
    db.delete(bankTransactionMatches)
      .where(eq(bankTransactionMatches.bankTransactionSourceId, other))
      .run();
    db.update(bankTransactions)
      .set({ status: "unmatched" })
      .where(eq(bankTransactions.sourceId, other))
      .run();
  }
  db.delete(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, txSourceId))
    .run();
  return other;
}

/**
 * Drops a one-way transfer link left from before both sides were released together: it matches
 * nothing, but would stop the line from being matched or restored.
 */
export function dropOneWayTransfer(db: DatabaseClient, txSourceId: string) {
  db.delete(bankTransactionMatches)
    .where(
      and(eq(bankTransactionMatches.bankTransactionSourceId, txSourceId), not(validBankMatch(db))),
    )
    .run();
}

/** Removes a deleted bank transaction's match and its tick in a reconciliation in progress. */
export function forgetBankTransaction(db: DatabaseClient, txSourceId: string) {
  removeBankMatch(db, txSourceId);
  db.delete(bankReconciliationItems)
    .where(eq(bankReconciliationItems.bankTransactionSourceId, txSourceId))
    .run();
}

/** Refuses to delete a bank account that has completed reconciliations; drops its drafts otherwise. */
export function prepareBankConnectionDelete(db: DatabaseClient, connectionSourceId: string) {
  const recs = db
    .select()
    .from(bankReconciliations)
    .where(eq(bankReconciliations.bankConnectionSourceId, connectionSourceId))
    .all();
  if (recs.some((r) => r.status === "completed")) {
    throw lockError(
      "This bank account has completed reconciliations. Undo them before deleting the account.",
    );
  }
  for (const r of recs) {
    db.delete(bankReconciliationItems)
      .where(eq(bankReconciliationItems.reconciliationSourceId, r.sourceId))
      .run();
    db.delete(bankReconciliations).where(eq(bankReconciliations.sourceId, r.sourceId)).run();
  }
}
