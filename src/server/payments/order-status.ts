/**
 * Which online_payment_orders rows took money. A declined attempt is kept there to be listed under
 * Online Payments → Declined (#1545, ./declined-charges.ts), but it is never money received: every
 * reader that looks up a paid order or adds up money leaves it out with this. No imports beyond the
 * schema, so any module can use it without an import cycle.
 */
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { onlinePaymentOrders } from "../../db/schema";
import { NO_MONEY_ORDER_STATUSES } from "../../shared/online-payment-list";

/** SQL: the order's charge took money (it isn't a declined attempt). */
export const tookMoney: SQL = sql`lower(trim(coalesce(${onlinePaymentOrders.status}, ''))) not in (${sql.join(
  NO_MONEY_ORDER_STATUSES.map((s) => sql`${s}`),
  sql`, `,
)})`;
