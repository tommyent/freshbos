/**
 * A recurring template edited in the invoice editor (#244): the template's own settings (schedule
 * and delivery), and the API body that turns the editor's invoice into a template.
 *
 * FreshBooks edits recurring templates in the invoice editor, with "Recurring Template Settings"
 * (how often, how many, when to send) beside it, and offers "Make Recurring" on a new invoice.
 */
import { scheduleFromCode, schedulePayload } from "../recurring-schedule";
import type { ScheduleValues } from "../recurring-schedule";
import { addMonths } from "../../../shared/payment-schedule";

/** FreshBooks frequency codes, as stored; older templates may hold the label instead. */
export const RECURRING_FREQUENCIES: Array<{ code: string; label: string }> = [
  { code: "w", label: "Weekly" },
  { code: "2w", label: "Every 2 weeks" },
  { code: "4w", label: "Every 4 weeks" },
  { code: "m", label: "Monthly" },
  { code: "2m", label: "Every 2 months" },
  { code: "3m", label: "Quarterly" },
  { code: "6m", label: "Every 6 months" },
  { code: "y", label: "Yearly" },
  { code: "2y", label: "Every 2 years" },
];
/** Labels the server also reads as frequencies (src/server/recurring/recurring.ts FREQUENCY_LABELS). */
const FREQUENCY_ALIASES: Record<string, string> = {
  daily: "d",
  weekly: "w",
  "every 2 weeks": "2w",
  biweekly: "2w",
  "every 4 weeks": "4w",
  monthly: "m",
  "every 2 months": "2m",
  quarterly: "3m",
  "every 6 months": "6m",
  "semi-annually": "6m",
  yearly: "y",
  annually: "y",
  "every 2 years": "2y",
};

/**
 * The stored frequency as a code ("m", "2w", "d"...). Every label or code the server accepts maps to
 * the same schedule, so an unchanged save never turns "biweekly" or "2 w" into Monthly (#313).
 */
export function frequencyCode(value: string | null | undefined): string {
  const v = (value ?? "").trim().toLowerCase();
  const byLabel = RECURRING_FREQUENCIES.find((f) => f.label.toLowerCase() === v)?.code;
  const code = byLabel ?? FREQUENCY_ALIASES[v] ?? v;
  const m = /^(\d*)\s*([dwmy])$/.exec(code);
  if (!m) return code || "m";
  const n = Number(m[1] || 1);
  return `${n === 1 ? "" : n}${m[2]}`;
}

/**
 * A template's status as the editor and list show it: "Active", "Paused" or "Completed". Stored in
 * either case: templates imported from FreshBooks arrive "paused" (or "disabled", a template stopped
 * in FreshBooks), and the scheduler marks a finished one "completed" (#1549).
 */
export function templateStatusLabel(status: string | null | undefined): string {
  const s = String(status || "Active").trim();
  if (/^disabled$/i.test(s)) return "Paused";
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

/** The statuses a template can have: the list's Status filter (FreshBooks' recurring template filter). */
export const TEMPLATE_STATUSES = ["Active", "Paused", "Completed"] as const;

/**
 * The value the list sorts its Last Issued / Next Issue Date column by: the date it last issued an
 * invoice, then its next issue date (a template not issued yet sorts as the oldest) (#1549).
 */
export function templateIssuedSortValue(
  lastIssueDate: string | null | undefined,
  nextDate: string | null | undefined,
): string {
  return `${lastIssueDate ?? ""}|${nextDate ?? ""}`;
}

export type TemplateSettingsValues = {
  schedule: ScheduleValues;
  /** Email each invoice to the client (else it's saved as a draft). */
  sendEmail: boolean;
  includePdf: boolean;
  /** Charge the client's saved card when each invoice is created. */
  autoBill: boolean;
  /** The saved card AutoPay charges (its id); "" for the client's default (#1252). */
  savedPaymentMethodId: string;
  /** Payment due, in days after each issue date. */
  dueOffsetDays: string;
  status: string;
  /**
   * FreshBooks' unbilled time and expenses line: each invoice pulls in the client's unbilled time
   * and/or expenses up to its issue date (src/server/recurring/recurring.ts).
   */
  unbilled: { time: boolean; expenses: boolean; format: "detailed" | "grouped" | "simple" };
  /** The template's own email: To and Cc (comma-separated), subject and message; empty = defaults. */
  email: { to: string; cc: string; subject: string; message: string };
};

type TemplateRowLike = {
  frequency?: string | null;
  nextDate?: string | null;
  occurrences?: number | null;
  totalOccurrences?: number | null;
  sendEmail?: boolean | null;
  includePdf?: boolean | null;
  autoBill?: boolean | null;
  savedPaymentMethodId?: string | null;
  status?: string | null;
  rawJson?: unknown;
};

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The settings of a stored template, or a new template's defaults. */
export function templateSettingsFrom(
  tpl: TemplateRowLike | null | undefined,
  today: string,
  /** A new template's due offset: the client's payment terms or the business's (#735). */
  defaultDueDays = 30,
): TemplateSettingsValues {
  const raw = isRec(tpl?.rawJson) ? tpl.rawJson : {};
  const due = Number(raw.due_offset_days ?? raw.dueOffsetDays);
  const unbilled = isRec(raw.unbilled) ? raw.unbilled : {};
  const email = isRec(raw.email) ? raw.email : {};
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    schedule: scheduleFromCode(
      frequencyCode(tpl?.frequency ?? (raw.frequency as string | undefined)),
      tpl?.nextDate ?? (raw.next_date as string | undefined) ?? null,
      today,
      Number(tpl?.occurrences ?? 0),
      Number(tpl?.totalOccurrences ?? 0),
    ),
    sendEmail: tpl ? Boolean(tpl.sendEmail) : true,
    includePdf: tpl ? tpl.includePdf !== false : true,
    autoBill: Boolean(tpl?.autoBill),
    savedPaymentMethodId: tpl?.savedPaymentMethodId ?? "",
    dueOffsetDays:
      Number.isFinite(due) && due >= 0 ? String(Math.round(due)) : String(defaultDueDays),
    // In the select's words, so a template imported "paused" shows Paused, not Active (#1549).
    status: templateStatusLabel(tpl?.status),
    unbilled: {
      time: Boolean(unbilled.time),
      expenses: Boolean(unbilled.expenses),
      format:
        unbilled.format === "grouped" || unbilled.format === "simple"
          ? unbilled.format
          : "detailed",
    },
    email: {
      to: text(email.to),
      cc: text(email.cc),
      subject: text(email.subject),
      message: text(email.message),
    },
  };
}

/**
 * The first issue date of a template made from a saved invoice: a month after an invoice that was
 * sent, because a template that starts today bills and emails the same work again at once. Today for a
 * draft, or when that date has passed.
 */
export function firstIssueDate(
  invoice: { createDate?: string | null; draft: boolean },
  today: string,
): string {
  const next = invoice.draft ? "" : addMonths(invoice.createDate ?? "", 1);
  return next > today ? next : today;
}

/**
 * FreshBooks doesn't backdate a recurring template: its next issue date must be today or later.
 * A past date would bill every missed period at once. An existing template may keep a past date it
 * already has (the schedule catches it up); only a new or changed date is checked.
 */
export function pastNextDateProblem(
  nextDate: string,
  today: string,
  savedNextDate?: string | null,
): string | null {
  if (!nextDate || nextDate >= today || nextDate === savedNextDate) return null;
  return "The next issue date can't be in the past. Choose today or a later date.";
}

/** Why the delivery settings can't be saved, or null. (The schedule is checked by scheduleProblem.) */
export function templateSettingsProblem(settings: TemplateSettingsValues): string | null {
  const due = settings.dueOffsetDays.trim();
  if (!/^\d+$/.test(due) || Number(due) > 365)
    return "Payment due must be a whole number of days from 0 to 365 after the issue date.";
  return null;
}

/** Invoice-only fields the editor's body carries that a template doesn't keep. */
const INVOICE_ONLY_KEYS = [
  "invoiceNumber",
  "estimateNumber",
  "dueDate",
  "depositPercent",
  "depositAmount",
  "allowPartialPayments",
  "paymentSchedule",
  "lateReminders",
  "lateFee",
  "paymentRemindersEnabled",
  "lateFeesEnabled",
  "proposalSections",
  "rich_proposal",
  "status",
  "uiStatus",
  "attachments",
] as const;

type BilledWork = { modernTimeEntries?: unknown[]; expenseSourceId?: unknown; flatRate?: unknown };
const billsTime = (l: BilledWork) => Boolean(l.modernTimeEntries?.length);

/**
 * Takes the lines off that bill tracked time, a flat-rate project's price or an expense (they carry what
 * they bill). That work is billed once, so a template can't keep them: each invoice it makes would bill
 * it again (#313). The template's unbilled time and expenses line bills new time and expenses instead
 * (FreshBooks: Import Unbilled Time and Expenses on a recurring template).
 *
 * The editor does it before it shows the lines, so its total is what the template bills.
 */
export function splitBilledWork<L extends BilledWork>(lines: L[]) {
  const left = lines.filter((l) => billsTime(l) || l.expenseSourceId || l.flatRate);
  return {
    kept: lines.filter((l) => !left.includes(l)),
    left,
    time: left.some(billsTime),
    expenses: left.some((l) => l.expenseSourceId),
    /** A flat price without time on it: a template never bills one, so it needs its own invoice. */
    flatPrice: left.some((l) => l.flatRate && !billsTime(l)),
  };
}

/**
 * The template body for the editor's invoice body (paperDocToApiBody) and the settings. The
 * template keeps the lines, taxes, discount, notes, terms, PO number, currency and online payments;
 * `createDate` is kept from the stored template (a new one starts today).
 */
export function templateBody(
  invoiceBody: Record<string, unknown>,
  settings: TemplateSettingsValues,
  opts: {
    createDate: string;
    occurrences?: number;
    isNew: boolean;
    /** The stored template's description: the editor has no field for it, so it is kept (#313). */
    description?: string | null;
  },
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...invoiceBody };
  for (const key of INVOICE_ONLY_KEYS) delete body[key];
  // A new template is described by its first line (invoiceBody's description); a saved one keeps its own.
  if (!opts.isNew) body.description = opts.description ?? "";
  const { unbilled } = settings;
  const { frequency, nextDate, totalOccurrences } = schedulePayload(
    settings.schedule,
    opts.occurrences ?? 0,
  );
  const onlinePayments = body.onlinePaymentsEnabled !== false;
  return {
    ...body,
    createDate: opts.createDate,
    frequency,
    nextDate,
    totalOccurrences,
    sendEmail: settings.sendEmail,
    includePdf: settings.sendEmail && settings.includePdf,
    // AutoPay charges online, so it needs online payments on.
    autoBill: onlinePayments && settings.autoBill,
    // The card it charges; null for the client's default. Kept as it is while AutoPay is off.
    ...(onlinePayments && settings.autoBill
      ? { savedPaymentMethodId: settings.savedPaymentMethodId || null }
      : {}),
    dueOffsetDays: Math.min(365, Math.max(0, Math.round(Number(settings.dueOffsetDays) || 0))),
    unbilled: unbilled.time || unbilled.expenses ? unbilled : null,
    email: {
      to: settings.email.to.trim(),
      cc: settings.email.cc.trim(),
      subject: settings.email.subject.trim(),
      message: settings.email.message.trim(),
    },
    // A new template made here starts Active (FreshBooks starts it on its first issue date).
    ...(opts.isNew ? { status: "Active" } : { status: settings.status }),
  };
}
