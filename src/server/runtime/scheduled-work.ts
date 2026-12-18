/**
 * Scheduled background work shared by both runtimes: the Cloudflare Durable Object (`alarm()`) and
 * the Node server (`setTimeout`). Runs one bounded step of every background job and returns the
 * earliest epoch millisecond when work is next due, or null.
 */
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { APP_NAME } from "../../shared/app-info";
import { aiCategorizationPendingAt, runAiCategorizationStep } from "../ai/categorize";
import type { AppServices } from "../app-context";
import { bankRefreshPendingAt, runBankRefreshStep } from "../banking/bank-refresh";
import { freshbooksHosts } from "../freshbooks/client";
import { pendingAlarmAt, runImportStep } from "../freshbooks/import-job";
import {
  deliverNotificationEmails,
  notificationsPendingAt,
} from "../notifications/notification-emails";
import { deliverPushNotifications, pushesPendingAt } from "../notifications/push";
import { getStripeCheckoutConfig } from "../ops/public-shared";
import { autoBillRetriesPendingAt, runAutoBillRetriesStep } from "../payments/autobill-retries";
import { recordLockedSkips } from "../recurring/locked-skips";
import type { LockedSkip } from "../recurring/locked-skips";
import { recurringPendingAt, runRecurringStep } from "../recurring/recurring";
import {
  recurringExpensesPendingAt,
  runRecurringExpensesStep,
} from "../recurring/recurring-expenses";
import { retainersPendingAt, runRetainersStep } from "../recurring/retainers";
import { remindersPendingAt, runRemindersStep } from "../reminders/reminders";
import { baselineAllInventory } from "../repositories/inventory";
import { deliverWebhooks, webhooksPendingAt } from "../webhooks/webhooks";

export function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function safePending(fn: () => number | null): number | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

export type ScheduledWorkDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  services: AppServices;
};

export function aiPendingAt(db: DatabaseClient, sqlite: SqliteDatabase): number | null {
  return safePending(() => aiCategorizationPendingAt({ db, sqlite }));
}

export function recurringAt(db: DatabaseClient): number | null {
  const invoicesAt = safePending(() => recurringPendingAt(db));
  const expensesAt = safePending(() => recurringExpensesPendingAt(db));
  const retainersAt = safePending(() => retainersPendingAt(db));
  return earliest(earliest(invoicesAt, expensesAt), retainersAt);
}

export function remindersAt(db: DatabaseClient, sqlite: SqliteDatabase): number | null {
  return safePending(() => remindersPendingAt(db, sqlite));
}

export function notificationsAt(db: DatabaseClient): number | null {
  const emailsAt = safePending(() => notificationsPendingAt(db));
  const pushesAt = safePending(() => pushesPendingAt(db));
  return earliest(emailsAt, pushesAt);
}

export function autoBillRetriesAt(db: DatabaseClient): number | null {
  return safePending(() => autoBillRetriesPendingAt(db));
}

export function bankRefreshAt(db: DatabaseClient): number | null {
  return safePending(() => bankRefreshPendingAt(db));
}

export function webhooksAt(sqlite: SqliteDatabase): number | null {
  return safePending(() => webhooksPendingAt(sqlite));
}

/** Next time any background job should run after startup or restart, or null. */
export function startupPendingAlarmAt(db: DatabaseClient, sqlite: SqliteDatabase): number | null {
  let pending = earliest(
    earliest(pendingAlarmAt(sqlite), aiPendingAt(db, sqlite)),
    earliest(recurringAt(db), earliest(notificationsAt(db), remindersAt(db, sqlite))),
  );
  pending = earliest(earliest(pending, webhooksAt(sqlite)), bankRefreshAt(db));
  return earliest(pending, autoBillRetriesAt(db));
}

/** Next time work queued by a mutating op should run, or null. */
export function mutationPendingAlarmAt(db: DatabaseClient, sqlite: SqliteDatabase): number | null {
  return earliest(
    earliest(earliest(aiPendingAt(db, sqlite), recurringAt(db)), autoBillRetriesAt(db)),
    earliest(remindersAt(db, sqlite), bankRefreshAt(db)),
  );
}

/** Next time queued notifications or webhooks should run, or null. */
export function notifyPendingAlarmAt(db: DatabaseClient, sqlite: SqliteDatabase): number | null {
  return earliest(notificationsAt(db), webhooksAt(sqlite));
}

/** Runs one step of all scheduled background jobs and returns the next alarm time, or null. */
export async function runScheduledWork({
  db,
  sqlite,
  services,
}: ScheduledWorkDeps): Promise<number | null> {
  const { nextRunAt: importAt } = await runImportStep({
    sqlite,
    storage: services.storage,
    fetch: services.fetch,
    hosts: freshbooksHosts(services.env),
    // Imported invoices already took their stock in FreshBooks: record it without changing counts.
    onCompleted: () => baselineAllInventory(db),
  });
  let aiAt: number | null = null;
  try {
    aiAt = await runAiCategorizationStep({
      db,
      sqlite,
      recordEvent: services.recordEvent,
    });
  } catch (err) {
    console.error(`[${APP_NAME}] AI categorization step failed`, err);
  }
  // Catch-up dates skipped because the books are locked: one notification for all three steps.
  const lockedSkips: LockedSkip[] = [];
  let nextRecurringAt: number | null = null;
  try {
    nextRecurringAt = await runRecurringStep({
      db,
      sqlite,
      stripe: getStripeCheckoutConfig(services),
      recordEvent: services.recordEvent,
      lockedSkips,
    });
  } catch (err) {
    console.error(`[${APP_NAME}] Recurring invoices step failed`, err);
  }
  try {
    nextRecurringAt = earliest(
      nextRecurringAt,
      await runRetainersStep({
        db,
        sqlite,
        stripe: getStripeCheckoutConfig(services),
        recordEvent: services.recordEvent,
        lockedSkips,
      }),
    );
  } catch (err) {
    console.error(`[${APP_NAME}] Retainer periods step failed`, err);
  }
  let nextRecurringExpensesAt: number | null = null;
  try {
    nextRecurringExpensesAt = await runRecurringExpensesStep({
      db,
      sqlite,
      recordEvent: services.recordEvent,
      lockedSkips,
    });
  } catch (err) {
    console.error(`[${APP_NAME}] Recurring expenses step failed`, err);
  }
  try {
    recordLockedSkips(services.recordEvent, lockedSkips);
  } catch (err) {
    console.error(`[${APP_NAME}] Recording skipped locked dates failed`, err);
  }
  // After recurring invoices, so an invoice issued today is looked at too.
  let nextRemindersAt: number | null = null;
  try {
    nextRemindersAt = await runRemindersStep({
      db,
      sqlite,
      appUrl: services.env.appUrl,
      recordEvent: services.recordEvent,
    });
  } catch (err) {
    console.error(`[${APP_NAME}] Reminders and late fees step failed`, err);
  }
  // Retries of failed automatic charges (FreshBooks: once, 24 hours later). Never throws.
  const retriesAt = await runAutoBillRetriesStep({
    db,
    sqlite,
    stripe: getStripeCheckoutConfig(services),
    recordEvent: services.recordEvent,
  });
  // Live bank connections: the daily refresh. A connection that broke queues the owner's email.
  const bankAt = await runBankRefreshStep({
    db,
    recordEvent: services.recordEvent,
    vars: services.env.vars,
  });
  // Last, so emails queued by the steps above (a recurring invoice sent) go out in this run.
  const emailsAt = await deliverNotificationEmails({ db, sqlite });
  const pushesAt = await deliverPushNotifications({
    db,
    sqlite,
    appUrl: services.env.appUrl,
    fetch: services.fetch,
  });
  const notifyAt = earliest(emailsAt, pushesAt);
  // Webhooks for every change above (and the ops since the last run).
  const nextWebhooksAt = await deliverWebhooks({ db, sqlite });
  return earliest(
    earliest(earliest(importAt, aiAt), earliest(nextWebhooksAt, bankAt)),
    earliest(
      earliest(
        earliest(nextRecurringAt, nextRecurringExpensesAt),
        earliest(nextRemindersAt, notifyAt),
      ),
      retriesAt,
    ),
  );
}
