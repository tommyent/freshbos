/**
 * A deleted business was restored, or automatic billing waited for the owner after books from
 * elsewhere were (src/server/backups/sending-log.ts): what came due meanwhile is never billed, charged
 * or mailed to a client, not later either. Invoices, payments and expenses stay as they were; only what
 * comes next moves. Runs before the alarm is armed (src/server/runtime/deletion.ts), and running it
 * again changes nothing.
 */
import { and, eq, lte } from "drizzle-orm";
import { notificationEmails, recurringProfiles } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { REOPENED_AT_KEY } from "../agreements/agreements";
import type { AppServices } from "../app-context";
import { stopPassedRetries } from "../payments/autobill-retries";
import { skipPassedSteps } from "../reminders/reminders";
import { loadReportBusinessInfo } from "../repositories/business-info";
import { setMeta } from "../services/auth-store";
import { resumeRecurringExpenses } from "./recurring-expenses";
import { addDays, resumeTemplateSchedule, zonedMorning } from "./recurring";
import { resumeRetainers } from "./retainers";

/** The first date whose recurring work, which runs that morning (scheduleAlarmAt), is after `time`. */
function firstDateAfter(db: AppServices["db"], time: Date): string {
  const { timezone } = loadReportBusinessInfo(db);
  const day = todayISO(timezone, time);
  return zonedMorning(day, timezone) > time.getTime() ? day : addDays(day, 1);
}

/** Today's work may run right after midnight, and again until it's done: from here on it hasn't yet. */
export const tomorrow = (db: AppServices["db"], time = new Date()): string =>
  addDays(todayISO(loadReportBusinessInfo(db).timezone, time), 1);

/**
 * `since`: when it was deleted. `at`: when its restore was asked for. `next`: the first date that's
 * billed again. `why`: starts a sentence.
 */
export function resumeBusiness({
  db,
  sqlite,
  recordEvent,
  since,
  at,
  next = firstDateAfter(db, at),
  why = "The business was deleted",
}: Pick<AppServices, "db" | "sqlite" | "recordEvent"> & {
  since: Date;
  at: Date;
  next?: string;
  why?: string;
}): void {
  // What has a time of its own.
  stopPassedRetries({ db, sqlite, recordEvent }, at, why);
  // The owner's own notices still go out.
  db.update(notificationEmails)
    .set({ status: "skipped", lastError: `${why} when this was due.` })
    .where(
      and(
        eq(notificationEmails.status, "pending"),
        eq(notificationEmails.recipient, "client"),
        lte(notificationEmails.nextAttemptAt, at.toISOString()),
      ),
    )
    .run();
  setMeta(sqlite, REOPENED_AT_KEY, at.toISOString());

  const from = firstDateAfter(db, since);
  if (from === next) return;
  // As if each template had been deleted. A paused one skips the dates it missed by itself.
  for (const { sourceId } of db
    .select({ sourceId: recurringProfiles.sourceId })
    .from(recurringProfiles)
    .all())
    resumeTemplateSchedule(db, sourceId, { visibilityState: 1 }, next);
  resumeRetainers(db, next);
  resumeRecurringExpenses(db, next);
  skipPassedSteps(db, sqlite, from, next);
}
