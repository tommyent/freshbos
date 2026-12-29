/**
 * Retainer periods, the way FreshBooks retainers work
 * (https://support.freshbooks.com/hc/en-us/articles/360015379391):
 *
 * - An active retainer issues an invoice on its next issue date (the period's start), then keeps
 *   issuing one every period. "Send invoices automatically" (raw send_email) emails each one;
 *   otherwise it is left a draft to send by hand. A retainer can stop after a number of invoices
 *   (raw total_occurrences; 0 = no end) and is then inactive.
 * - Each invoice has the retainer fee line. Time drawn down during the period is counted from
 *   time_entries.retainer_id (src/server/repositories/retainer-usage.ts); unused hours don't roll over.
 * - Excess hours are billed at the excess rate on a separate invoice, made by hand once the period
 *   has ended (invoice_excess).
 *
 * Runs in the Durable Object's alarm next to recurring invoices, and reuses their schedule math and
 * delivery (src/server/recurring/recurring.ts). Each period is written to retainer_periods before its
 * invoice is created, so a retried alarm never issues or emails twice. Missed periods are all
 * created, but only the most recent one is emailed.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clients, retainerPeriods, retainers } from "../../db/schema";
import { loadReportBusinessInfo, businessToday } from "../repositories/business-info";
import { isDateLocked } from "../repositories/lock-date";
import { addLockedSkip } from "./locked-skips";
import type { LockedSkip } from "./locked-skips";
import {
  createTypedResource,
  getResource,
  inTransaction,
  withStoredAmounts,
} from "../repositories/resources";
import { retainerPeriodsWithUsage } from "../repositories/retainer-usage";
import {
  addDays,
  clientBillingBlock,
  stoppedBillingClientIds,
  deliverIssuedInvoice,
  errorText,
  failedToday,
  issuedCount,
  moreDue,
  reportCutOff,
  RECURRING_ACTOR,
  nextIssueDate,
  parseFrequency,
  scheduleAlarmAt,
} from "./recurring";
import type { Deps, RecordEvent } from "./recurring";
import { recordRetainerHistory } from "./mrr-history";
import { storedMoney } from "../../shared/money";

type Retainer = typeof retainers.$inferSelect;

/** Most periods one retainer issues in one run (catch-up after a long idle period). */
const MAX_CATCH_UP = 24;
/** Days from issue to due on a retainer invoice. */
const DUE_DAYS = 15;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawOf(r: Retainer): Record<string, unknown> {
  return isRecord(r.rawJson) ? { ...r.rawJson } : {};
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** An amount in the retainer currency's decimals: a KWD fee keeps its fils (#460). */
function money(v: number, currency: string | null | undefined): string {
  return storedMoney(v, currency);
}

/** A retainer's frequency as a FreshBooks code; anything unknown bills monthly. */
function frequencyOf(r: Retainer): string {
  return parseFrequency(r.frequency) ? (r.frequency as string) : "m";
}

/** The day of month monthly periods keep (the start date's), so Jan 31 -> Feb 29 -> Mar 31. */
function anchorDayOf(r: Retainer, fallback: string): number {
  return Number((r.startDate || fallback).slice(8, 10)) || Number(fallback.slice(8, 10));
}

/** The start of the period after the one starting on `periodStart`. */
export function retainerPeriodEnd(r: Retainer, periodStart: string): string {
  return (
    nextIssueDate(periodStart, frequencyOf(r), anchorDayOf(r, periodStart)) ??
    addDays(periodStart, 30)
  );
}

function totalOccurrences(r: Retainer): number {
  const n = num(rawOf(r).total_occurrences);
  return n > 0 ? Math.floor(n) : 0;
}

function occurrences(r: Retainer): number {
  return Math.floor(num(rawOf(r).occurrences));
}

function isDueCandidate(r: Retainer, deletedClients?: Set<string>): boolean {
  // Deleted retainers never bill. Archived ones still do, as in FreshBooks ("Archived recurring
  // templates and retainers will continue to generate Invoices").
  if ((r.visibilityState ?? 0) === 1) return false;
  // A deleted client's retainer is stopped (#342).
  if (r.clientSourceId && deletedClients?.has(r.clientSourceId)) return false;
  if ((r.status ?? "active").toLowerCase() !== "active") return false;
  if (!r.clientSourceId || !(num(r.amount) > 0)) return false;
  if (!r.nextIssueDate || !/^\d{4}-\d{2}-\d{2}/.test(r.nextIssueDate)) return false;
  const total = totalOccurrences(r);
  return !(total > 0 && occurrences(r) >= total);
}

/** Active retainers whose next period starts today or earlier (business timezone), or just `sourceId`. */
export function dueRetainers(
  db: DatabaseClient,
  today = businessToday(loadReportBusinessInfo(db)),
  sourceId?: string,
): Retainer[] {
  const deletedClients = stoppedBillingClientIds(db);
  return db
    .select()
    .from(retainers)
    .where(sourceId ? eq(retainers.sourceId, sourceId) : undefined)
    .all()
    .filter((r) => {
      if (!isDueCandidate(r, deletedClients)) return false;
      const next = r.nextIssueDate!.slice(0, 10);
      return next <= today && !failedToday(r, next, today);
    });
}

/** When the alarm should next run for retainers: now if a period is due, else early on the next start. */
export function retainersPendingAt(db: DatabaseClient, now = Date.now()): number | null {
  let earliest: string | null = null;
  const today = businessToday(loadReportBusinessInfo(db));
  const deletedClients = stoppedBillingClientIds(db);
  for (const r of db.select().from(retainers).all()) {
    if (!isDueCandidate(r, deletedClients)) continue;
    const next = r.nextIssueDate!.slice(0, 10);
    // A period that failed today is tried again tomorrow.
    const d = failedToday(r, next, today) ? addDays(today, 1) : next;
    if (!earliest || d < earliest) earliest = d;
  }
  return scheduleAlarmAt(db, earliest, now);
}

export type RetainerIssueResult = {
  retainerSourceId: string;
  periodStart: string;
  periodEnd: string;
  invoiceSourceId: string | null;
  sent: boolean;
  sendError?: string;
  skipped?: "already-issued";
  /** Invoices made by a run cut off before it counted them (reportCutOff). */
  recoveredCount?: number;
};

/** Writes the period row; false when it already exists (the period was issued before). */
function claimPeriod(deps: Deps, r: Retainer, periodStart: string, periodEnd: string): boolean {
  const res = deps.sqlite
    .prepare(
      `INSERT OR IGNORE INTO retainer_periods
        (retainer_source_id, period_start, period_end, fee, hours_budget, excess_rate, currency_code, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      r.sourceId,
      periodStart,
      periodEnd,
      money(num(r.amount), r.currencyCode),
      r.hoursBudget,
      r.rateAmount,
      r.currencyCode,
      new Date().toISOString(),
    ) as { changes?: number };
  return (res.changes ?? 0) > 0;
}

/** The retainer fee line: the period, included hours and excess rate in its description. */
function feeLine(r: Retainer, periodStart: string, periodEnd: string) {
  const hours = num(r.hoursBudget);
  const excess = num(r.rateAmount);
  const details = [
    `${r.frequency || "Monthly"} retainer, ${periodStart} to ${addDays(periodEnd, -1)}`,
    hours > 0 ? `${hours} hrs included` : null,
    excess > 0 ? `Excess hours billed at ${money(excess, r.currencyCode)}/hr` : null,
  ].filter(Boolean);
  return {
    name: r.title || "Retainer",
    description: details.join(" · "),
    qty: 1,
    unitCost: num(r.amount),
  };
}

/** Creates the invoice for one period of a retainer. Idempotent per (retainer, period start). */
async function issuePeriod(
  deps: Deps & { recordEvent?: RecordEvent },
  r: Retainer,
  periodStart: string,
  opts: {
    send: boolean;
    invoiceDate?: string;
    recordEvent?: RecordEvent;
    issuedBefore?: number;
    /** Runs in the transaction that saves the invoice. */
    onInvoiced?: (invoiceSourceId: string) => void;
  },
): Promise<RetainerIssueResult> {
  const periodEnd = retainerPeriodEnd(r, periodStart);
  const base: RetainerIssueResult = {
    retainerSourceId: r.sourceId,
    periodStart,
    periodEnd,
    invoiceSourceId: null,
    sent: false,
  };
  if (!claimPeriod(deps, r, periodStart, periodEnd)) {
    const made = deps.db
      .select({ invoiceSourceId: retainerPeriods.invoiceSourceId })
      .from(retainerPeriods)
      .where(eqPeriod(r.sourceId, periodStart))
      .get();
    const recoveredCount = reportCutOff(
      deps,
      made?.invoiceSourceId ?? undefined,
      { retainerSourceId: r.sourceId },
      opts.recordEvent ?? deps.recordEvent,
    );
    return { ...base, skipped: "already-issued", recoveredCount };
  }
  const issueDate = opts.invoiceDate ?? periodStart;
  let invoice: Record<string, unknown> | undefined;
  try {
    invoice = withStoredAmounts(() =>
      inTransaction(deps.db, () => {
        const made = createTypedResource(deps.db, "invoices", {
          clientSourceId: r.clientSourceId,
          currencyCode: r.currencyCode ?? undefined,
          createDate: issueDate,
          dueDate: addDays(issueDate, DUE_DAYS),
          status: "draft",
          description: r.description || r.title || "Retainer",
          notes: r.notes ?? undefined,
          terms: r.terms ?? undefined,
          lines: [feeLine(r, periodStart, periodEnd)],
        }) as Record<string, unknown> | undefined;
        if (made) opts.onInvoiced?.(String(made.sourceId));
        return made;
      }),
    );
  } catch (err) {
    // Nothing was billed for this period: release it, so it is tried again, as a template's date is.
    deps.db.delete(retainerPeriods).where(eqPeriod(r.sourceId, periodStart)).run();
    throw err;
  }
  const invoiceSourceId = invoice ? String(invoice.sourceId) : null;
  deps.db
    .update(retainerPeriods)
    .set({ invoiceSourceId })
    .where(eqPeriod(r.sourceId, periodStart))
    .run();
  if (!invoiceSourceId) return base;
  // The audit trail (when the schedule issues it): the invoice as made, then what delivery changed.
  const audit = trackAutomaticChanges(deps.db);
  audit.created("invoices", invoiceSourceId);
  audit.record(opts.recordEvent, RECURRING_ACTOR, "recurring");
  audit.watch("invoices", invoiceSourceId);
  const delivered = await deliverIssuedInvoice(deps, invoiceSourceId, {
    send: opts.send,
    issuedBefore: opts.issuedBefore,
    clientSourceId: r.clientSourceId,
    includePdf: rawOf(r).include_pdf !== false,
    retainerSourceId: r.sourceId,
    recordEvent: opts.recordEvent,
  });
  audit.record(opts.recordEvent, RECURRING_ACTOR, "recurring");
  return { ...base, invoiceSourceId, sent: delivered.sent, sendError: delivered.sendError };
}

function eqPeriod(retainerSourceId: string, periodStart: string) {
  return and(
    eq(retainerPeriods.retainerSourceId, retainerSourceId),
    eq(retainerPeriods.periodStart, periodStart),
  );
}

/**
 * Moves a retainer on past `issued` new periods. `before` is the retainer when they were started: while
 * they were emailed it may have been paused, edited or invoiced by hand, and that stays.
 */
function advance(
  db: DatabaseClient,
  before: Retainer,
  nextStart: string,
  issued: number,
  /** The period whose invoice couldn't be made: tried again tomorrow (failedToday). */
  failed: { issueDate: string; failedOn: string; message: string } | null,
) {
  const r = loadRetainer(db, before.sourceId) ?? before;
  const next = r.nextIssueDate === before.nextIssueDate ? nextStart : r.nextIssueDate;
  const raw = rawOf(r);
  const count = occurrences(r) + issued;
  const total = totalOccurrences(r);
  const finished = total > 0 && count >= total;
  raw.next_issue_date = finished ? null : next;
  raw.occurrences = count;
  delete raw.issue_error;
  if (failed) raw.issue_error = failed;
  const today = finished ? businessToday(loadReportBusinessInfo(db)) : "";
  if (finished)
    recordRetainerHistory(db, [r.sourceId], today, { backfill: true, backfillOnly: true });
  db.update(retainers)
    .set({
      nextIssueDate: finished ? null : next,
      status: finished ? "inactive" : r.status,
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
      rawJson: raw,
    })
    .where(eq(retainers.sourceId, r.sourceId))
    .run();
  if (finished) recordRetainerHistory(db, [r.sourceId], today);
}

/**
 * A deleted client restored (#342): their retainers pick up with the period running today, without
 * issuing the periods that started and ended while the client was deleted, the way their templates
 * skip the dates they missed (resumeClientTemplates). Skipped periods don't count toward the
 * retainer's number of invoices.
 */
export function resumeClientRetainers(
  db: DatabaseClient,
  clientSourceId: string,
  today = businessToday(loadReportBusinessInfo(db)),
): void {
  const rows = db
    .select()
    .from(retainers)
    .where(eq(retainers.clientSourceId, clientSourceId))
    .all();
  for (const r of rows) skipPeriods(db, r, (_, end) => end <= today);
}

/** A deleted retainer restored picks up the same way: the periods it missed aren't billed. */
export function resumeRetainer(
  db: DatabaseClient,
  sourceId: string,
  today = businessToday(loadReportBusinessInfo(db)),
): void {
  const r = db.select().from(retainers).where(eq(retainers.sourceId, sourceId)).get();
  // Advance a paused schedule too, or subsequent activation bills the deleted months.
  if (r) skipPeriods(db, { ...r, status: "active" }, (_, end) => end <= today);
}

/**
 * A deleted business restored: each (or just `sourceId`) picks up with the first period that starts on
 * or after `from`, one that is paused or deleted itself too, or resuming it later bills them.
 */
export function resumeRetainers(db: DatabaseClient, from: string, sourceId?: string): void {
  for (const r of db
    .select()
    .from(retainers)
    .where(sourceId ? eq(retainers.sourceId, sourceId) : undefined)
    .all())
    skipPeriods(db, { ...r, status: "active", visibilityState: 0 }, (start) => start < from);
}

/** Moves a retainer's next invoice date past the periods that were `missed`. */
function skipPeriods(
  db: DatabaseClient,
  r: Retainer,
  missed: (start: string, end: string) => boolean,
): void {
  if (!isDueCandidate(r)) return;
  const start = r.nextIssueDate!.slice(0, 10);
  let next = start;
  // Bounded: a daily retainer stopped for decades is still a few thousand steps.
  for (let i = 0; i < 40_000; i++) {
    const end = retainerPeriodEnd(r, next);
    if (!end || end <= next || !missed(next, end)) break;
    next = end;
  }
  if (next === start) return;
  db.update(retainers)
    .set({ nextIssueDate: next, rawJson: { ...rawOf(r), next_issue_date: next } })
    .where(eq(retainers.sourceId, r.sourceId))
    .run();
}

/**
 * Issues every due period of one retainer, then moves its next issue date on. Only the latest missed
 * period is emailed (when the retainer sends automatically); earlier ones stay drafts.
 */
export async function runRetainer(
  deps: Deps,
  r: Retainer,
  opts: {
    today?: string;
    recordEvent?: RecordEvent;
    lockedSkips?: LockedSkip[];
    /** false: leave every invoice a draft, whatever the retainer's delivery setting. */
    send?: boolean;
  } = {},
): Promise<RetainerIssueResult[]> {
  const today = opts.today ?? businessToday(loadReportBusinessInfo(deps.db));
  const total = totalOccurrences(r);
  const already = occurrences(r);
  const dates: string[] = [];
  let next: string | null = r.nextIssueDate ? r.nextIssueDate.slice(0, 10) : null;
  while (
    next &&
    next <= today &&
    dates.length < MAX_CATCH_UP &&
    !(total > 0 && already + dates.length >= total)
  ) {
    dates.push(next);
    next = retainerPeriodEnd(r, next);
  }
  if (!dates.length || !next) return [];
  // Not while more are due than one run makes: a later run has the most recent one.
  const sendAutomatically =
    opts.send !== false &&
    rawOf(r).send_email === true &&
    !moreDue(deps.db, dates, next, today, already, total);
  const results: RetainerIssueResult[] = [];
  let failed: { issueDate: string; error: unknown } | null = null;
  for (let i = 0; i < dates.length; i++) {
    // A missed period in locked books (Settings → Accounting) isn't back-dated into the closed period.
    if (isDateLocked(deps.db, dates[i])) {
      addLockedSkip(
        opts.lockedSkips,
        { kind: "retainer", sourceId: r.sourceId, label: r.title || "Retainer" },
        dates[i],
      );
      continue;
    }
    if (deps.takeRecord?.() === false) {
      next = dates[i];
      break;
    }
    try {
      results.push(
        await issuePeriod(deps, r, dates[i], {
          send: sendAutomatically && i === dates.length - 1,
          issuedBefore: i === dates.length - 1 ? issuedCount(results) : 0,
          recordEvent: opts.recordEvent,
        }),
      );
    } catch (error) {
      failed = { issueDate: dates[i], error };
      next = dates[i];
      break;
    }
  }
  advance(
    deps.db,
    r,
    next,
    issuedCount(results),
    failed && {
      issueDate: failed.issueDate,
      failedOn: today,
      message: errorText(failed.error),
    },
  );
  if (failed) throw failed.error;
  return results;
}

/** The client a retainer bills, for messages to the owner. */
function clientLabel(deps: Deps, r: Retainer): string {
  const client = r.clientSourceId
    ? deps.db
        .select({ organization: clients.organization })
        .from(clients)
        .where(eq(clients.sourceId, r.clientSourceId))
        .get()
    : undefined;
  return client?.organization || r.title || "a client";
}

/** Retainers processed per alarm step (matching recurring invoices). */
export const RETAINERS_PER_RUN = 25;

/**
 * One alarm step: issues a bounded batch of due retainer periods. Returns when to run next.
 * `onlySourceIds` limits it to those retainers, and `send: false` leaves their invoices drafts: a
 * retainer just created or edited catches up on its started periods in the same request (so the
 * list shows its real next invoice date at once), without emailing anyone as a side effect of saving.
 */
export async function runRetainersStep(
  deps: Deps & { recordEvent: RecordEvent; lockedSkips?: LockedSkip[] },
  opts: { onlySourceIds?: string[]; send?: boolean } = {},
): Promise<number | null> {
  const { onlySourceIds } = opts;
  const due = dueRetainers(deps.db).filter(
    (r) => !onlySourceIds || onlySourceIds.includes(r.sourceId),
  );
  for (const { sourceId } of due.slice(0, RETAINERS_PER_RUN)) {
    // Read again: it may have been paused or edited while the one before it was emailed.
    const [r] = dueRetainers(deps.db, undefined, sourceId);
    if (!r) continue;
    try {
      const results = await runRetainer(deps, r, {
        recordEvent: deps.recordEvent,
        lockedSkips: deps.lockedSkips,
        send: opts.send,
      });
      if (results.length) {
        deps.recordEvent("retainer.issued", "recurring", {
          retainerSourceId: r.sourceId,
          invoices: results.filter((x) => x.invoiceSourceId).length,
          invoiceSourceIds: results.map((x) => x.invoiceSourceId).filter(Boolean),
          sent: results.filter((x) => x.sent).length,
        });
      }
    } catch (err) {
      deps.recordEvent("recurring.error", "recurring", {
        // Saving runs the scheduler too. Its failure must reach the member who saved.
        userSourceId: null,
        retainerSourceId: r.sourceId,
        clientSourceId: r.clientSourceId,
        label: clientLabel(deps, r),
        message: errorText(err),
      });
    }
  }
  if (due.length > RETAINERS_PER_RUN) return Date.now() + 1_000;
  return retainersPendingAt(deps.db);
}

type ActionResult = { ok: boolean; error?: string; code?: string; [key: string]: unknown };

function loadRetainer(db: DatabaseClient, sourceId: string): Retainer | undefined {
  return db.select().from(retainers).where(eq(retainers.sourceId, sourceId)).get();
}

function loadBillableRetainer(
  db: DatabaseClient,
  sourceId: string,
): { ok: true; retainer: Retainer } | { ok: false; error: string } {
  const r = loadRetainer(db, sourceId);
  if (!r || (r.visibilityState ?? 0) === 1) return { ok: false, error: "Retainer not found" };
  if (!r.clientSourceId)
    return { ok: false, error: "Choose a client for this retainer before invoicing it." };
  const clientBlock = clientBillingBlock(db, r.clientSourceId);
  if (clientBlock) return { ok: false, error: `This retainer's client ${clientBlock}.` };
  return { ok: true, retainer: r };
}

/**
 * generate_invoice on a retainer: invoices its next period now, as a draft dated today, and moves the
 * retainer on. Refuses a period that hasn't started yet unless `early: true`.
 */
export async function generateRetainerInvoice(
  deps: Deps & { recordEvent?: RecordEvent },
  sourceId: string,
  body: { early?: unknown; onInvoiced?: (invoiceSourceId: string) => void },
  today = businessToday(loadReportBusinessInfo(deps.db)),
): Promise<ActionResult> {
  const checked = loadBillableRetainer(deps.db, sourceId);
  if (!checked.ok) return checked;
  const r = checked.retainer;
  if (!(num(r.amount) > 0))
    return { ok: false, error: "Set the retainer fee before invoicing it." };
  const periodStart = (r.nextIssueDate || r.startDate || today).slice(0, 10);
  if (periodStart > today && body.early !== true) {
    return {
      ok: false,
      code: "not_due",
      error: `The next retainer period starts on ${periodStart}. It was already invoiced up to then. Send early: true to invoice it now.`,
    };
  }
  const issued = await issuePeriod(deps, r, periodStart, {
    send: false,
    invoiceDate: today,
    onInvoiced: body.onInvoiced,
  });
  const nextStart = issued.periodEnd;
  // Already issued (say by the alarm a moment ago): move on so the next call bills the next period.
  advance(deps.db, r, nextStart, issuedCount([issued]), null);
  if (!issued.invoiceSourceId)
    return {
      ok: false,
      code: "already_issued",
      error: `The period starting ${periodStart} was already invoiced.`,
    };
  return {
    ok: true,
    data: getResource(deps.db, "invoices", issued.invoiceSourceId),
    invoiceSourceId: issued.invoiceSourceId,
    nextIssueDate: nextStart,
  };
}

/**
 * invoice_excess on a retainer: a draft invoice for the hours logged past a period's included hours,
 * at the period's excess rate (FreshBooks: made by hand once the period has ended). Body: periodStart
 * (default: the latest ended period with excess).
 */
export function invoiceRetainerExcess(
  db: DatabaseClient,
  sourceId: string,
  body: { periodStart?: unknown; onInvoiced?: (invoiceSourceId: string) => void },
  today = businessToday(loadReportBusinessInfo(db)),
): ActionResult {
  const checked = loadBillableRetainer(db, sourceId);
  if (!checked.ok) return checked;
  const r = checked.retainer;
  const periods = retainerPeriodsWithUsage(db, today, [sourceId]).get(sourceId) ?? [];
  const wanted = typeof body.periodStart === "string" ? body.periodStart.slice(0, 10) : null;
  const period = wanted
    ? periods.find((p) => p.periodStart === wanted)
    : periods.find((p) => p.canInvoiceExcess);
  if (!period) return { ok: false, error: "No ended retainer period has excess hours to invoice." };
  if (!period.ended)
    return {
      ok: false,
      code: "not_ended",
      error: `This period runs until ${period.lastDay}. Excess hours are invoiced once it has ended.`,
    };
  if (period.excessInvoiceSourceId)
    return {
      ok: false,
      code: "already_billed",
      error: `The excess hours for this period are already on invoice ${period.excessInvoiceNumber ?? period.excessInvoiceSourceId}.`,
    };
  const rate = num(period.excessRate);
  if (!(period.usage.excessSeconds > 0))
    return { ok: false, error: "This period has no excess hours." };
  if (!(rate > 0))
    return { ok: false, error: "Set an excess hourly rate on the retainer to bill excess hours." };
  const included = period.usage.includedHours ?? 0;
  const inv = withStoredAmounts(() =>
    inTransaction(db, () => {
      const made = createTypedResource(db, "invoices", {
        clientSourceId: r.clientSourceId,
        currencyCode: period.currencyCode ?? r.currencyCode ?? undefined,
        createDate: today,
        dueDate: addDays(today, DUE_DAYS),
        status: "draft",
        description: `${r.title || "Retainer"}: excess hours`,
        lines: [
          {
            name: `${r.title || "Retainer"}: excess hours`,
            description: `${period.periodStart} to ${period.lastDay} · ${period.usage.usedHours} hrs logged, ${included} hrs included`,
            qty: period.usage.excessHours,
            unitCost: rate,
          },
        ],
      }) as Record<string, unknown>;
      db.update(retainerPeriods)
        .set({ excessInvoiceSourceId: String(made.sourceId) })
        .where(eqPeriod(sourceId, period.periodStart))
        .run();
      body.onInvoiced?.(String(made.sourceId));
      return made;
    }),
  );
  return { ok: true, data: inv, invoiceSourceId: String(inv.sourceId) };
}
