import { and, eq, or, sql } from "drizzle-orm";
import { tookMoney } from "./order-status";
import type { DatabaseClient } from "../../db/client";
import { onlinePaymentOrders, otherIncomes } from "../../db/schema";
import { CARD_ROUNDING_CATEGORY, TIPS_CATEGORY } from "../../shared/other-income-categories";
import { isRecord } from "../app-helpers";

export const EXTRA_KINDS = [
  { category: CARD_ROUNDING_CATEGORY, key: "card_rounding", label: "Card Rounding" },
  { category: TIPS_CATEGORY, key: "tip", label: "Tips" },
] as const;
export type ExtraKind = (typeof EXTRA_KINDS)[number];

/** Refunds and reports follow the charge even after a category or note edit. */
export function loadChargeIncome(db: DatabaseClient) {
  const rows = db
    .select()
    .from(otherIncomes)
    .where(
      or(
        eq(otherIncomes.categoryName, TIPS_CATEGORY),
        eq(otherIncomes.categoryName, CARD_ROUNDING_CATEGORY),
        sql`case when json_valid(${otherIncomes.rawJson}) then coalesce(json_extract(${otherIncomes.rawJson}, '$.tip.transaction_id'), json_extract(${otherIncomes.rawJson}, '$.card_rounding.transaction_id')) end is not null`,
      ),
    )
    .all()
    .filter((r) => r.visibilityState !== 1);

  return (order: typeof onlinePaymentOrders.$inferSelect, kind: ExtraKind) => {
    const tx = order.chargeId;
    if (!tx) return null;
    // A charge can pay several invoices. Prefer the explicit link over a copied note.
    const linked = rows.find((r) => {
      const meta = isRecord(r.rawJson) ? r.rawJson[kind.key] : null;
      return (
        isRecord(meta) &&
        meta.transaction_id === tx &&
        (!order.invoiceSourceId ||
          !meta.invoice_source_id ||
          meta.invoice_source_id === order.invoiceSourceId)
      );
    });
    return (
      linked ??
      rows.find(
        (r) =>
          r.categoryName === kind.category &&
          (r.note ?? "").endsWith(` ${tx})`) &&
          !(
            isRecord(r.rawJson) &&
            [r.rawJson.tip, r.rawJson.card_rounding].some((m) => isRecord(m) && m.transaction_id)
          ),
      ) ??
      null
    );
  };
}

/**
 * The online charge a tip or Card Rounding income came with, null for income entered by hand.
 * Before it stored a charge id, only the generated note named it. Keep the link on edit.
 */
export function onlineIncome(db: DatabaseClient, income: Record<string, unknown>) {
  const raw = isRecord(income.rawJson) ? income.rawJson : {};
  for (const { key } of EXTRA_KINDS) {
    const link = raw[key];
    if (isRecord(link) && link.transaction_id && link.gateway) return { key, link };
  }
  const kind = EXTRA_KINDS.find((k) => k.category === income.categoryName);
  const match = /^(?:Tip with|Card rounding on) invoice .+ \((Stripe|PayPal) ([^() ]+)\)$/.exec(
    String(income.note ?? ""),
  );
  if (!kind || !match) return null;
  const [, gateway, transaction_id] = match;
  const order = db
    .select()
    .from(onlinePaymentOrders)
    .where(
      and(
        eq(onlinePaymentOrders.chargeId, transaction_id),
        eq(onlinePaymentOrders.gateway, gateway),
        tookMoney,
      ),
    )
    .get();
  if (!order || loadChargeIncome(db)(order, kind)?.sourceId !== income.sourceId) return null;
  const old = raw[kind.key];
  return {
    key: kind.key,
    link: {
      ...(isRecord(old) ? old : {}),
      gateway,
      transaction_id,
      invoice_source_id: order.invoiceSourceId,
    },
  };
}
