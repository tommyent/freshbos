/**
 * Restoring earlier books never sends or charges anything twice.
 *
 * Before BosBooks sends an invoice or a reminder or charges a card by itself, it writes that down in
 * the books. A restore takes those notes back too, and it would all go out again. So they're read out
 * of the books being replaced, and written into the restored ones before anything can go out:
 *
 * - a backup file (src/server/ops/admin-restore.ts): in the transaction that replaces the books;
 * - a restore point, a moment, an undo (./restore-points.ts): kept meanwhile in the login directory,
 *   which no restore touches, and written at the object's next start (src/server/runtime/database-do.ts).
 *
 * Every restore hands on all of it, also what has no place in the restored books (a payment on an
 * invoice they don't have yet): the next restore may go forward again. So the books being replaced
 * always know best. Only a file from elsewhere (an old install) has a history nobody here knows:
 * there, automatic billing waits until the owner turns it on.
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { APP_NAME } from "../../shared/app-info";
import { OpError } from "../ops/types";
import { splitDocumentNumber } from "../repositories/document-numbers";
import { perDatabase } from "../runtime/per-database";
import { deleteMeta, getMeta, setMeta } from "../services/auth-store";
import { lostSince } from "./lost-records";
import type { LostRecord } from "./lost-records";

type Row = Record<string, unknown>;

/** What one business's books say went out. */
type BooksLog = {
  /**
   * The oldest entries of their activity log, which earlier books of the same business have too: of
   * any kind (cleared away after a year), and the first change to a record (kept for years).
   */
  early: Array<{ id: number; type: string; received_at: string }>;
  /** Rows carried as they are, by table. */
  rows: Record<string, Row[]>;
  /** Templates and retainers that billed since: their next date, and how many they made. */
  schedules: Record<ScheduleTable, Array<{ id: string; next: string | null; made: number }>>;
  /** What was paid on each invoice, and where its online payment stands. */
  invoices: Array<{ id: string; paid: string; state: string | null }>;
  /** The highest id each table has given out (nextNumericSourceId), and numbers clients have. */
  marks: Array<{ key: string; value: string }>;
  /** Automatic billing waited for the owner already. */
  waits: string | null;
  lost: LostRecord[];
  /** Something couldn't be read: nobody knows what went out, so billing waits for the owner. */
  damaged: boolean;
};

export type SendingLog = {
  /** Starts with when it was taken: the newest one is the one that counts. */
  id: string;
  /** Whose books it's from (nameBooks). */
  books: string | null;
  /** What earlier restores left over, then these books' own. */
  logs: BooksLog[];
};

/** The earlier books: the moment they're from, and whether the log says all that went out since. */
export type EarlierBooks = { at: string; known: boolean };

/** The next restore can go back further than this one: Cloudflare keeps 30 days. */
const REACH_MS = 30 * 86_400_000;
/** The time in the books and Cloudflare's can differ. */
const MARGIN_MS = 2 * 86_400_000;

const APPLIED_KEY = "sending_log";
const LEFT_KEY = "sending_log_left";
const WAITS_KEY = "billing_waits_since";
const LAST_RESTORE_KEY = "last_restore";
/** Which business's books these are, as this install's login directory names it. */
const BOOKS_KEY = "books_of";
const MARK = "source_id_high_water:";
/** The number of a document that a restore took away, by kind (nextDocumentNumber). */
const LOST_NUMBER = "lost_document_number:";

/** Rows that say something went out, and the record that has to be there for them. */
const CARRIED: Array<{ table: string; where: string; parent?: [column: string, table: string] }> = [
  {
    table: "recurring_runs",
    where: "created_at >= ?",
    parent: ["profile_source_id", "recurring_profiles"],
  },
  { table: "retainer_periods", where: "created_at >= ?", parent: ["retainer_source_id", "retainers"] },
  // Not a late fee: its line went with the invoice, so it's added again, which sends nothing.
  {
    table: "invoice_automation_runs",
    where: "created_at >= ? AND kind = 'reminder'",
    parent: ["invoice_source_id", "invoices"],
  },
  { table: "autobill_retries", where: "updated_at >= ?", parent: ["invoice_source_id", "invoices"] },
  { table: "notification_emails", where: "updated_at >= ?" },
];

/** Agreements that were out for signature, with who signed them and when. */
const AGREEMENT_TABLES = [
  ["agreements", "source_id"],
  ["agreement_signers", "agreement_source_id"],
  ["agreement_events", "agreement_source_id"],
] as const;
const SIGNED_SINCE = `SELECT source_id FROM agreements a WHERE status != 'draft' AND EXISTS (
  SELECT 1 FROM agreement_events e WHERE e.agreement_source_id = a.source_id AND e.created_at >= ?)`;

type ScheduleTable = "recurring_profiles" | "retainers";
/** `set` takes `v`: the next date, and how many it made (writeSchedule). */
const SCHEDULES = {
  recurring_profiles: {
    runs: "SELECT profile_source_id FROM recurring_runs WHERE created_at >= ?",
    next: "next_date",
    made: "occurrences",
    total: "total_occurrences",
    ended: "completed",
    set: "next_date = v.next, occurrences = v.made, raw_json = json_set(COALESCE(raw_json, '{}'), '$.next_date', v.next, '$.occurrences_to_date', v.made)",
  },
  retainers: {
    runs: "SELECT retainer_source_id FROM retainer_periods WHERE created_at >= ?",
    next: "next_issue_date",
    made: "json_extract(raw_json, '$.occurrences')",
    total: "json_extract(raw_json, '$.total_occurrences')",
    ended: "inactive",
    set: "next_issue_date = v.next, raw_json = json_set(COALESCE(raw_json, '{}'), '$.next_issue_date', v.next, '$.occurrences', v.made)",
  },
} as const;
const SCHEDULE_TABLES = ["recurring_profiles", "retainers"] as const;

/** What BosBooks keeps on an invoice about a payment going through (PAYMENT_STATE in src/importers). */
const PAYMENT_KEYS = [
  "autobill",
  "card_charge",
  "card_typed",
  "paypal_order_id",
  "paypal_orders",
  "stripe_checkout",
];
const PAYMENT_STATE = `CASE WHEN ${PAYMENT_KEYS.map((k) => `json_extract(raw_json, '$.${k}')`).join(" IS NOT NULL OR ")} IS NOT NULL
  THEN json_object(${PAYMENT_KEYS.map((k) => `'${k}', json_extract(raw_json, '$.${k}')`).join(", ")}) END`;
const NOTED = "json_extract(raw_json, '$.paid_before_restore')";
/** An earlier restore's note counts as paid too. */
const PAID = `CASE WHEN CAST(COALESCE(${NOTED}, 0) AS REAL) > CAST(COALESCE(paid_amount, 0) AS REAL)
  THEN ${NOTED} ELSE COALESCE(paid_amount, '0') END`;

const HAS_AUDIT =
  "(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.audit.action') END) IS NOT NULL";

const all = <T = Row>(sqlite: SqliteDatabase, sql: string, ...params: unknown[]) =>
  sqlite.prepare(sql).all(...params) as T[];

const hasTable = (sqlite: SqliteDatabase, name: string) =>
  all(sqlite, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).length > 0;

const idsOf = (sqlite: SqliteDatabase, table: string) =>
  new Set(all(sqlite, `SELECT source_id FROM ${table}`).map((r) => String(r.source_id)));

/** Characters in one row: under Cloudflare's 2 MB whatever they are. */
const PART = 500_000;

/** A value of app_meta of any length, in parts. */
function setLong(sqlite: SqliteDatabase, key: string, value: string | null): void {
  sqlite
    .prepare("DELETE FROM app_meta WHERE substr(key, 1, ?) = ?")
    .run(key.length + 1, `${key}:`);
  for (let part = 0; value && part * PART < value.length; part++)
    setMeta(
      sqlite,
      `${key}:${String(part).padStart(4, "0")}`,
      value.slice(part * PART, (part + 1) * PART),
    );
}

function getLong<T>(sqlite: SqliteDatabase, key: string): T | null {
  const parts = all<{ value: string }>(
    sqlite,
    "SELECT value FROM app_meta WHERE substr(key, 1, ?) = ? ORDER BY key",
    key.length + 1,
    `${key}:`,
  );
  return parts.length ? (JSON.parse(parts.map((p) => p.value).join("")) as T) : null;
}

// ---------------------------------------------------------------------------
// Out of the books being replaced
// ---------------------------------------------------------------------------

/** What the books, about to go back to how they were at `to`, already sent and charged. */
export function takeSendingLog(sqlite: SqliteDatabase, to: string): SendingLog {
  const now = Date.now();
  const since = new Date(Math.min(Date.parse(to), now - REACH_MS) - MARGIN_MS).toISOString();
  let damaged = false;
  /** An update that failed halfway may not have every table yet. */
  const read = <T>(table: string, fallback: T, fn: () => T): T => {
    try {
      return hasTable(sqlite, table) ? fn() : fallback;
    } catch (err) {
      console.error(`[${APP_NAME}] Before a restore: ${table} couldn't be read`, err);
      damaged = true;
      return fallback;
    }
  };

  const rows: BooksLog["rows"] = {};
  for (const { table, where } of CARRIED)
    rows[table] = read(table, [], () => all(sqlite, `SELECT * FROM ${table} WHERE ${where}`, since));
  // The text of an email that went out isn't needed again.
  for (const mail of rows.notification_emails!) if (mail.status !== "pending") mail.body = "";
  for (const [table, column] of AGREEMENT_TABLES)
    rows[table] = read(table, [], () =>
      all(sqlite, `SELECT * FROM ${table} WHERE ${column} IN (${SIGNED_SINCE}) ORDER BY rowid`, since),
    );
  const schedule = (table: ScheduleTable) =>
    read(table, [], () => {
      const { next, made, runs } = SCHEDULES[table];
      return all<BooksLog["schedules"][ScheduleTable][number]>(
        sqlite,
        `SELECT source_id AS id, ${next} AS next, COALESCE(${made}, 0) AS made
         FROM ${table} WHERE source_id IN (${runs})`,
        since,
      );
    });
  const own: Omit<BooksLog, "damaged"> = {
    early: read("app_events", [], () =>
      [`WHERE ${HAS_AUDIT}`, ""].flatMap((where) =>
        all<BooksLog["early"][number]>(
          sqlite,
          `SELECT id, type, received_at FROM app_events ${where} ORDER BY id LIMIT 1`,
        ),
      ),
    ),
    rows,
    schedules: { recurring_profiles: schedule("recurring_profiles"), retainers: schedule("retainers") },
    invoices: read("invoices", [], () =>
      all(sqlite, `SELECT source_id AS id, ${PAID} AS paid, ${PAYMENT_STATE} AS state FROM invoices`),
    ),
    marks: read("app_meta", [], () =>
      [MARK, LOST_NUMBER].flatMap((prefix) =>
        all<BooksLog["marks"][number]>(
          sqlite,
          "SELECT key, value FROM app_meta WHERE substr(key, 1, ?) = ?",
          prefix.length,
          prefix,
        ),
      ),
    ),
    waits: read("app_meta", null, () => billingWaitsSince(sqlite)),
    lost: read("app_events", [], () => [
      ...(lastRestore(sqlite)?.lost ?? []),
      ...lostSince(sqlite, to),
    ]),
  };
  const left = read("app_meta", [], () => getLong<BooksLog[]>(sqlite, LEFT_KEY) ?? []);
  return {
    id: `${new Date(now).toISOString()} ${crypto.randomUUID()}`,
    books: read("app_meta", null, () => getMeta(sqlite, BOOKS_KEY)),
    logs: [...left, { ...own, damaged }],
  };
}

/** Says whose books these are, so a backup file of them is known again (earlierFile). */
export function nameBooks(sqlite: SqliteDatabase, businessId: string): void {
  if (getMeta(sqlite, BOOKS_KEY) !== businessId) setMeta(sqlite, BOOKS_KEY, businessId);
}

/**
 * A backup file, whose tables are in `staged(table)`: the moment it's from, and whether it's of the
 * books it's about to replace, which then know all that went out since.
 */
export function earlierFile(
  sqlite: SqliteDatabase,
  staged: (table: string) => string,
): EarlierBooks {
  const [events, meta] = [staged("app_events"), staged("app_meta")];
  if (!hasTable(sqlite, events)) return { at: new Date(0).toISOString(), known: false };
  const newest = (where: string) =>
    all<{ id: number; type: string; received_at: string }>(
      sqlite,
      `SELECT id, type, received_at FROM ${events} ${where} ORDER BY id DESC LIMIT 1`,
    )[0];
  const last = newest("");
  const at = last?.received_at ?? new Date(0).toISOString();
  const books = getMeta(sqlite, BOOKS_KEY);
  if (
    books &&
    hasTable(sqlite, meta) &&
    all(sqlite, `SELECT 1 FROM ${meta} WHERE key = ? AND value = ?`, BOOKS_KEY, books).length
  )
    return { at, known: true };
  // A file from before the books had a name: these have the newest thing in it.
  const known = newest(`WHERE ${HAS_AUDIT}`) ?? last;
  return { at, known: Boolean(known && hasEvent(sqlite, known)) };
}

const hasEvent = (sqlite: SqliteDatabase, e: BooksLog["early"][number]) =>
  all(
    sqlite,
    "SELECT 1 FROM app_events WHERE id = ? AND type = ? AND received_at = ?",
    e.id,
    e.type,
    e.received_at,
  ).length > 0;

// ---------------------------------------------------------------------------
// Into the restored books
// ---------------------------------------------------------------------------

/** The books a log was taken from, and those it was written into, never need it (again). */
export const markApplied = (sqlite: SqliteDatabase, id: string): void =>
  setMeta(sqlite, APPLIED_KEY, id);
export const wasApplied = (sqlite: SqliteDatabase, id: string): boolean =>
  (getMeta(sqlite, APPLIED_KEY) ?? "") >= id;

/** Writes the log into the restored books. */
export function applySendingLog(
  sqlite: SqliteDatabase,
  log: SendingLog,
  { at, known }: EarlierBooks,
): void {
  sqlite.transaction(() => {
    markApplied(sqlite, log.id);
    if (log.books) setMeta(sqlite, BOOKS_KEY, log.books);
    else deleteMeta(sqlite, BOOKS_KEY);
    // Between two restores of the same books, a file of another business may have been restored.
    const [ours, others] = [[], []] as [BooksLog[], BooksLog[]];
    for (const one of log.logs) (sameBooks(sqlite, one) ? ours : others).push(one);
    const newest = String(
      all(sqlite, "SELECT max(received_at) AS at FROM app_events")[0]?.at ?? "",
    );
    const lost = ours.flatMap((one) => one.lost).filter((r) => r.at > newest);
    const left = [...others, ...ours.map((one) => writeBooks(sqlite, one, lost))].filter(
      (one) =>
        one.invoices.length ||
        Object.values(one.rows).some((rows) => rows.length) ||
        SCHEDULE_TABLES.some((table) => one.schedules[table].length),
    );
    setLong(sqlite, LEFT_KEY, left.length ? JSON.stringify(left) : null);
    keepNumbers(sqlite, ours, lost);
    const last: LastRestore = { at: new Date().toISOString(), restoredTo: at, lost };
    setLong(sqlite, LAST_RESTORE_KEY, lost.length ? JSON.stringify(last) : null);

    const waits = ours.at(-1)?.waits;
    deleteMeta(sqlite, WAITS_KEY);
    if (!known || !ours.length || ours.some((one) => one.damaged)) waitForOwner(sqlite, at);
    else if (waits) waitForOwner(sqlite, waits);
  })();
}

/** Whether the books at hand are earlier (or later) ones of the business the log is about. */
function sameBooks(sqlite: SqliteDatabase, log: BooksLog): boolean {
  const newest = Number(all(sqlite, "SELECT max(id) AS id FROM app_events")[0]?.id ?? 0);
  return log.early.length ? log.early.some((e) => hasEvent(sqlite, e)) : newest === 0;
}

/** Returns what has no place in these books: they don't have the invoice, template, ... it's about. */
function writeBooks(sqlite: SqliteDatabase, log: BooksLog, lost: LostRecord[]): BooksLog {
  const left: BooksLog = {
    early: log.early,
    rows: {},
    schedules: { recurring_profiles: [], retainers: [] },
    invoices: [],
    marks: [],
    waits: null,
    lost: [],
    damaged: false,
  };
  const gone = new Set(
    lost.filter((r) => r.change === "new").map((r) => `${r.resource} ${r.sourceId}`),
  );
  for (const { table, parent } of CARRIED) {
    const there = parent && idsOf(sqlite, parent[1]);
    left.rows[table] = [];
    for (const row of log.rows[table] ?? []) {
      if (there && !there.has(String(row[parent![0]]))) left.rows[table].push(row);
      // An email about something that's gone.
      else if (row.status === "pending" && gone.has(`${row.entity_type}s ${row.entity_source_id}`))
        replaceRow(sqlite, table, { ...row, status: "skipped", last_error: SKIPPED });
      else replaceRow(sqlite, table, row);
    }
  }
  writeAgreements(sqlite, log.rows, left.rows);
  for (const table of SCHEDULE_TABLES)
    left.schedules[table] = log.schedules[table].filter((one) => !writeSchedule(sqlite, table, one));
  left.invoices = writePayments(sqlite, log.invoices);
  for (const { key, value } of log.marks)
    if (key.startsWith(MARK) && Number(value) > Number(getMeta(sqlite, key) ?? 0))
      setMeta(sqlite, key, value);
  return left;
}

/** The earlier books may be from before a column was added: what they don't have is left out. */
function replaceRow(sqlite: SqliteDatabase, table: string, row: Row): void {
  const columns = all(sqlite, `PRAGMA table_info(${table})`)
    .map((c) => String(c.name))
    .filter((c) => c in row);
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    )
    .run(...columns.map((c) => row[c]));
}

/** A signature is the signer's, not ours to take back. */
function writeAgreements(sqlite: SqliteDatabase, rows: BooksLog["rows"], left: BooksLog["rows"]) {
  const there = hasTable(sqlite, "agreements") ? idsOf(sqlite, "agreements") : new Set<string>();
  for (const [table, column] of AGREEMENT_TABLES) {
    left[table] = (rows[table] ?? []).filter((row) => !there.has(String(row[column])));
    const mine = (rows[table] ?? []).filter((row) => there.has(String(row[column])));
    for (const id of new Set(mine.map((row) => row[column])))
      sqlite.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(id);
    // An event's own number may be another agreement's here.
    for (const { id: _id, ...row } of mine) replaceRow(sqlite, table, row);
  }
}

/** False: these books don't have it. */
function writeSchedule(
  sqlite: SqliteDatabase,
  table: ScheduleTable,
  since: BooksLog["schedules"][ScheduleTable][number],
): boolean {
  const s = SCHEDULES[table];
  const copy = all<{ next: string | null; made: number; total: number }>(
    sqlite,
    `SELECT ${s.next} AS next, COALESCE(${s.made}, 0) AS made, COALESCE(${s.total}, 0) AS total
     FROM ${table} WHERE source_id = ?`,
    since.id,
  )[0];
  if (!copy) return false;
  const made = Math.max(Number(copy.made), Number(since.made));
  const ended = Number(copy.total) > 0 && made >= Number(copy.total);
  const later = copy.next && since.next && since.next > copy.next ? since.next : copy.next;
  sqlite
    .prepare(
      `UPDATE ${table} SET ${s.set}, status = CASE WHEN v.ended THEN '${s.ended}' ELSE status END
       FROM (SELECT ? AS next, ? AS made, ? AS ended, ? AS id) v WHERE source_id = v.id`,
    )
    .run(ended ? null : later, made, ended ? 1 : 0, since.id);
  return true;
}

/** Where a payment stands, and a note on an invoice that had more paid (paidBeforeRestore). */
function writePayments(sqlite: SqliteDatabase, invoices: BooksLog["invoices"]) {
  const here = new Map(
    all<{ id: string; paid: number; state: string | null; noted: string | null }>(
      sqlite,
      `SELECT source_id AS id, CAST(COALESCE(paid_amount, 0) AS REAL) AS paid, ${PAYMENT_STATE} AS state,
         ${NOTED} AS noted FROM invoices`,
    ).map((copy) => [copy.id, copy]),
  );
  const keep = sqlite.prepare(
    "UPDATE invoices SET raw_json = json_patch(COALESCE(raw_json, '{}'), ?) WHERE source_id = ?",
  );
  const left: BooksLog["invoices"] = [];
  for (const was of invoices) {
    const copy = here.get(was.id);
    if (!copy) {
      if (Number(was.paid) > 0 || was.state) left.push(was);
      continue;
    }
    const noted = Number(was.paid) > copy.paid ? was.paid : null;
    if (was.state === copy.state && noted === copy.noted) continue;
    const state = was.state
      ? (JSON.parse(was.state) as Row)
      : Object.fromEntries(PAYMENT_KEYS.map((k) => [k, null]));
    keep.run(JSON.stringify({ ...state, paid_before_restore: noted }), was.id);
  }
  return left;
}

/** Clients have the documents that are gone: the next one gets a number after theirs. */
function keepNumbers(sqlite: SqliteDatabase, logs: BooksLog[], lost: LostRecord[]): void {
  for (const kind of ["invoices", "estimates", "creditNotes"]) {
    const key = `${LOST_NUMBER}${kind}`;
    const numbers = [
      ...logs.flatMap((log) => log.marks.filter((m) => m.key === key).map((m) => m.value)),
      ...lost.filter((r) => r.resource === kind && r.change === "new").map((r) => r.number ?? ""),
    ].flatMap((number) => splitDocumentNumber(number.trim()) ?? []);
    const last = numbers.at(-1);
    if (!last) continue;
    const { digits } = numbers
      .filter((n) => n.prefix === last.prefix && n.suffix === last.suffix)
      .reduce((a, b) => (Number(b.digits) > Number(a.digits) ? b : a));
    setMeta(sqlite, key, `${last.prefix}${digits}${last.suffix}`);
  }
}

// ---------------------------------------------------------------------------
// Automatic billing waits for the owner
// ---------------------------------------------------------------------------

const SKIPPED = "These books were restored, and it may have gone out already.";

/** Since when automatic billing waits for the owner (the moment these books are from), or null. */
export const billingWaitsSince = (sqlite: SqliteDatabase): string | null =>
  getMeta(sqlite, WAITS_KEY);

export const stopWaiting = (sqlite: SqliteDatabase): void => deleteMeta(sqlite, WAITS_KEY);

/** Nobody knows what went out since `since`: nothing more does by itself until the owner says so. */
export function waitForOwner(sqlite: SqliteDatabase, since: string): void {
  if (!all(sqlite, "SELECT 1 FROM clients LIMIT 1").length) return;
  setMeta(sqlite, WAITS_KEY, since);
  sqlite
    .prepare(
      "UPDATE notification_emails SET status = 'skipped', last_error = ? WHERE status = 'pending' AND recipient = 'client'",
    )
    .run(SKIPPED);
}

// ---------------------------------------------------------------------------
// What's lost, for the owner to enter again
// ---------------------------------------------------------------------------

export type LastRestore = { at: string; restoredTo: string; lost: LostRecord[] };

export const lastRestore = (sqlite: SqliteDatabase): LastRestore | null =>
  getLong<LastRestore>(sqlite, LAST_RESTORE_KEY);

export const forgetLastRestore = (sqlite: SqliteDatabase): void =>
  setLong(sqlite, LAST_RESTORE_KEY, null);

// ---------------------------------------------------------------------------
// While the books are being replaced
// ---------------------------------------------------------------------------

/**
 * `on`: these books are being replaced, so no background work starts. `restartBy`: they go back when
 * the object starts again, which should have happened by then (epoch ms); nothing may change them.
 */
export const replacing = perDatabase<{ on: boolean; restartBy: number | null }>(() => ({
  on: false,
  restartBy: null,
}));
const RESTART_MS = 30_000;

/** Runs `fn`, which replaces the books, once what BosBooks is sending or charging right now is done. */
export async function replacingBooks<T>(
  sqlite: SqliteDatabase,
  alarmDone: (() => Promise<void>) | undefined,
  fn: () => T | Promise<T>,
  { untilRestart = false } = {},
): Promise<T> {
  const state = replacing(sqlite);
  if (state.on) throw new OpError(409, "A restore is already in progress.");
  state.on = true;
  let restarting = false;
  try {
    await alarmDone?.();
    if (untilRestart) state.restartBy = Date.now() + RESTART_MS;
    const result = await fn();
    restarting = untilRestart;
    return result;
  } finally {
    if (!restarting) Object.assign(state, { on: false, restartBy: null });
  }
}
