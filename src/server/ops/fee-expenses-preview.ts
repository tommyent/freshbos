/**
 * GET /api/settings/payment-options/fee-expenses-preview?from=YYYY-MM-DD (owners and admins): how
 * many processing-fee expenses saving "Add an expense for the processing fee of each online payment"
 * with that date adds right away (#785). Read-only.
 */
import { z } from "zod";
import { isRealIsoDay } from "../../shared/iso-date";
import { countDueFeeExpenses } from "../payments/fee-expenses";
import { sessionOf } from "./domain-shared";
import { defineOp, OpError } from "./types";

export const FeeExpensesPreviewInput = z.object({
  from: z.string().refine(isRealIsoDay, { error: "from must be a date (YYYY-MM-DD)" }),
});

export const feeExpensesPreview = defineOp({
  access: "session",
  input: FeeExpensesPreviewInput,
  run: (ctx, { from }) => {
    const { role } = sessionOf(ctx).member;
    if (role !== "owner" && role !== "admin")
      throw new OpError(403, "Only owners and admins can change settings");
    return { ok: true as const, data: { from, count: countDueFeeExpenses(ctx.db, from) } };
  },
});
