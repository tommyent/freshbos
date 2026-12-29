/**
 * What going back to earlier books loses: every record made, changed or deleted since, from the
 * activity log. The owner sees it in numbers before a restore, and as a list to enter again after it.
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { formatMinor, moneyDecimals } from "../../shared/money";

export type LostRecord = {
  resource: string;
  sourceId: string;
  change: "new" | "changed" | "deleted" | "restored";
  /** When it was last changed (ISO 8601, UTC). */
  at: string;
  /** "Invoice", "Payment", ... */
  kind: string;
  number: string | null;
  /** What it says: "0000012 · Globex". */
  name: string;
  /** The record's own date, and what it comes to. */
  date: string | null;
  amount: string | null;
  currency: string | null;
};

/** shortcut: the books keep the newest 5,000 changes; page the list when someone makes more in 30 days. */
export const MAX_LOST = 5000;

const clientOf = (id: string) =>
  `(SELECT COALESCE(NULLIF(c.organization, ''), trim(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')))
    FROM clients c WHERE c.source_id = ${id})`;
const CLIENT = clientOf("t.client_source_id");
const DELETED = "COALESCE(t.visibility_state, 0) = 1";

type Listed = {
  kind: string;
  table: string;
  name: string;
  number?: string;
  date?: string;
  amount?: string;
  currency?: string;
  /** SQL that's true for a deleted one. */
  gone?: string;
};
const money = { amount: "t.amount", currency: "t.currency_code", gone: DELETED };

const LISTED: Record<string, Listed> = {
  clients: { kind: "Client", table: "clients", name: clientOf("t.source_id"), gone: DELETED },
  invoices: {
    ...money,
    kind: "Invoice",
    table: "invoices",
    number: "t.invoice_number",
    name: CLIENT,
    date: "t.create_date",
  },
  estimates: {
    ...money,
    kind: "Estimate",
    table: "estimates",
    number: "t.estimate_number",
    name: CLIENT,
    date: "t.create_date",
  },
  payments: {
    ...money,
    kind: "Payment",
    table: "payments",
    number: "(SELECT i.invoice_number FROM invoices i WHERE i.source_id = t.invoice_source_id)",
    name: `COALESCE((SELECT ${clientOf("i.client_source_id")} FROM invoices i WHERE i.source_id = t.invoice_source_id), ${CLIENT})`,
    date: "t.date",
  },
  creditNotes: {
    ...money,
    kind: "Credit",
    table: "credit_notes",
    number: "t.credit_number",
    name: CLIENT,
    date: "t.date",
  },
  expenses: {
    kind: "Expense",
    table: "expenses",
    name: "COALESCE(NULLIF(t.vendor, ''), t.notes)",
    date: "t.date",
    amount: "t.amount",
    currency: "t.currency_code",
  },
  bills: {
    ...money,
    kind: "Bill",
    table: "bills",
    number: "t.bill_number",
    name: "(SELECT v.name FROM bill_vendors v WHERE v.source_id = t.vendor_source_id)",
    date: "t.issue_date",
  },
  billPayments: {
    ...money,
    kind: "Bill payment",
    table: "bill_payments",
    name: "(SELECT v.name FROM bill_vendors v WHERE v.source_id = t.vendor_source_id)",
    date: "t.date",
  },
  otherIncomes: {
    ...money,
    kind: "Other income",
    table: "other_incomes",
    name: "COALESCE(NULLIF(t.source_name, ''), t.category_name)",
    date: "t.date",
  },
  manualJournalEntries: {
    kind: "Journal entry",
    table: "manual_journal_entries",
    name: "t.name",
    date: "t.user_entered_date",
    amount: "t.total_debit",
    currency: "t.currency_code",
    gone: DELETED,
  },
  taxPayments: {
    kind: "Tax payment",
    table: "tax_payments",
    name: "t.tax_name",
    date: "t.date",
    amount: "t.amount_minor",
    currency: "t.currency_code",
  },
  timeEntries: {
    kind: "Time entry",
    table: "time_entries",
    name: `printf('%.2f h', COALESCE(t.duration, 0) / 3600.0) || COALESCE(' · ' || NULLIF(${CLIENT}, ''), '') || COALESCE(' · ' || NULLIF(t.note, ''), '')`,
    date: "substr(COALESCE(t.local_started_at, t.started_at), 1, 10)",
  },
  recurringProfiles: {
    ...money,
    kind: "Recurring template",
    table: "recurring_profiles",
    name: CLIENT,
    date: "t.create_date",
  },
  retainers: {
    ...money,
    kind: "Retainer",
    table: "retainers",
    name: `COALESCE(t.title || ' · ', '') || COALESCE(${CLIENT}, '')`,
    date: "t.start_date",
  },
  projects: { kind: "Project", table: "projects", name: "t.title" },
  services: { kind: "Service", table: "services", name: "t.name", gone: DELETED },
  items: { kind: "Item", table: "items", name: "t.name", gone: DELETED },
  billVendors: { kind: "Vendor", table: "bill_vendors", name: "t.name" },
};
LISTED.otherIncome = LISTED.otherIncomes!;

/** Many records in one go: each is in its own list, which the owner still has. */
const IMPORTS: Record<string, string> = {
  "freshbooks.import.started": "FreshBooks import",
  "banking.import_statement": "Bank statement import",
};

const CHANGES = {
  create: "new",
  update: "changed",
  delete: "deleted",
  restore: "restored",
} as const;

const field = (path: string) =>
  `COALESCE(json_extract(payload_json, '$.audit.${path}'), json_extract(payload_json, '$.${path}'))`;

/** Each record once, as it was last. */
export function eachOnce(changes: LostRecord[]): LostRecord[] {
  const found = new Map<string, LostRecord>();
  for (const r of changes) {
    const key = `${r.resource} ${r.sourceId || `${r.kind} ${r.at}`}`;
    // Made since and changed after that: still new.
    const isNew = found.get(key)?.change === "new";
    found.delete(key);
    // Made and deleted since: nothing is lost.
    if (isNew && r.change === "deleted") continue;
    found.set(key, { ...r, change: isNew ? "new" : r.change });
  }
  return [...found.values()];
}

/** Without the changes these books have. */
export function stillLost(sqlite: SqliteDatabase, lost: LostRecord[]): LostRecord[] {
  if (!lost.length) return [];
  const first = lost.reduce((at, r) => (r.at < at ? r.at : at), lost[0]!.at);
  const key = (r: LostRecord) => [r.at, r.kind, r.sourceId, r.change].join(" ");
  const here = new Set(changesFrom(sqlite, ">=", first).map(key));
  return lost.filter((r) => !here.has(key(r)));
}

/** What going back to how the books were at `since` (ISO) loses. */
export const lostSince = (sqlite: SqliteDatabase, since: string): LostRecord[] =>
  eachOnce(changesSince(sqlite, since));

/** The changes after `at` (ISO), or from it on, oldest first, without what their records say. */
function changesFrom(sqlite: SqliteDatabase, from: ">" | ">=", at: string): LostRecord[] {
  const events = sqlite
    .prepare(
      `SELECT type, received_at AS at, ${field("resource")} AS resource, ${field("sourceId")} AS id,
         json_extract(payload_json, '$.audit.action') AS action
       FROM app_events WHERE received_at ${from} ? AND json_valid(payload_json) ORDER BY app_events.id`,
    )
    .all(at) as Array<Record<"type" | "at" | "resource" | "id" | "action", string | null>>;

  const changes: LostRecord[] = [];
  for (const e of events) {
    const at = e.at!;
    const blank = { number: null, name: "", date: at.slice(0, 10), amount: null, currency: null };
    if (IMPORTS[e.type!]) {
      const kind = IMPORTS[e.type!]!;
      changes.push({ ...blank, resource: "import", sourceId: "", change: "new", at, kind });
      continue;
    }
    const change =
      CHANGES[(e.action ?? e.type!.slice(e.type!.lastIndexOf(".") + 1)) as keyof typeof CHANGES];
    if (!change || !e.resource || !e.id || !LISTED[e.resource]) continue;
    const { kind } = LISTED[e.resource]!;
    changes.push({ ...blank, resource: e.resource, sourceId: String(e.id), change, at, kind });
  }
  return changes;
}

/** Every change after `since` (ISO), oldest first, with what its record says now. */
export function changesSince(sqlite: SqliteDatabase, since: string): LostRecord[] {
  const changes = changesFrom(sqlite, ">", since);
  for (const [resource, listed] of Object.entries(LISTED)) {
    const mine = changes.filter((r) => r.resource === resource);
    if (!mine.length) continue;
    const rows = sqlite
      .prepare(
        `SELECT t.source_id AS id, ${listed.number ?? "NULL"} AS number, ${listed.name} AS name,
           ${listed.date ?? "NULL"} AS date, ${listed.amount ?? "NULL"} AS amount,
           ${listed.currency ?? "NULL"} AS currency
         FROM ${listed.table} t WHERE t.source_id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(mine.map((r) => r.sourceId))) as Array<
      Record<"id" | "number" | "name" | "date" | "currency", string | null> & {
        amount: string | number | null;
      }
    >;
    const now = new Map(rows.map((row) => [String(row.id), row]));
    for (const r of mine) {
      const row = now.get(r.sourceId);
      if (!row) continue;
      const amount =
        typeof row.amount === "number" && resource === "taxPayments"
          ? formatMinor(row.amount, moneyDecimals(row.currency))
          : row.amount;
      Object.assign(r, {
        number: row.number,
        name: [row.number, row.name].filter(Boolean).join(" · "),
        date: row.date?.slice(0, 10) ?? null,
        amount: amount === null ? null : String(amount),
        currency: amount === null ? null : row.currency,
      });
    }
  }
  return changes;
}
