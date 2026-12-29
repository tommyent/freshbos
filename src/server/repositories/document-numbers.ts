/**
 * Invoice, estimate and credit numbers (#509), as FreshBooks numbers them:
 * - "The same estimate number cannot be used twice, regardless of whether the estimate is archived
 *   or deleted" (likewise invoices): a number in use on another row is refused with 409.
 * - "The estimate number you set will automatically increment +1": the next default number is the
 *   last number with its trailing digits incremented, keeping its prefix, suffix and zero padding
 *   (EST-100 → EST-101, 2026-001 → 2026-002, 0000009 → 0000010).
 *
 * Each lookup is one query (migration 46 indexes invoice and estimate numbers), whatever the size of
 * the books, and binds at most a handful of parameters.
 */
import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import type { SqliteDatabase } from "../../db/d1-adapter";
import { creditNotes, estimates, invoices } from "../../db/schema";

export type NumberedDocument = "invoices" | "estimates";

const DEFAULT_WIDTH = 7;

function columns(kind: NumberedDocument | "creditNotes") {
  if (kind === "creditNotes")
    return {
      table: creditNotes,
      number: creditNotes.creditNumber,
      id: creditNotes.id,
      sourceId: creditNotes.sourceId,
    };
  return kind === "invoices"
    ? {
        table: invoices,
        number: invoices.invoiceNumber,
        id: invoices.id,
        sourceId: invoices.sourceId,
      }
    : {
        table: estimates,
        number: estimates.estimateNumber,
        id: estimates.id,
        sourceId: estimates.sourceId,
      };
}

/** A number split around its last run of digits: "INV-2026-001a" → ["INV-2026-", "001", "a"]. */
export function splitDocumentNumber(
  value: string,
): { prefix: string; digits: string; suffix: string } | null {
  let end = value.length;
  while (end > 0) {
    const ch = value.charCodeAt(end - 1);
    if (ch >= 48 && ch <= 57) break;
    end -= 1;
  }
  if (end === 0) return null;
  let start = end;
  while (start > 0) {
    const ch = value.charCodeAt(start - 1);
    if (ch < 48 || ch > 57) break;
    start -= 1;
  }
  return {
    prefix: value.slice(0, start),
    digits: value.slice(start, end),
    suffix: value.slice(end),
  };
}

/** The number after `value`: its trailing digits plus one, zero padded to the same width. */
export function incrementDocumentNumber(value: string): string {
  const parts = splitDocumentNumber(value.trim());
  if (!parts) return `${value.trim()}1`;
  const next = (BigInt(parts.digits) + 1n).toString().padStart(parts.digits.length, "0");
  return `${parts.prefix}${next}${parts.suffix}`;
}

/** In app_meta, by kind: numbers of documents that a restore took away and clients may have (a JSON list). */
export const LOST_NUMBERS = "lost_document_numbers:";

function lostNumbers(db: DatabaseClient, kind: string): string[] {
  const row = db.get<{ value: string }>(
    sql`SELECT value FROM app_meta WHERE key = ${`${LOST_NUMBERS}${kind}`}`,
  );
  return row ? (JSON.parse(row.value) as string[]) : [];
}

const NUMBERED = {
  invoices: "SELECT invoice_number AS number, source_id, id FROM invoices",
  estimates: "SELECT estimate_number AS number, source_id, id FROM estimates",
  creditNotes: "SELECT credit_number AS number, source_id, id FROM credit_notes",
};

/**
 * The highest number of each shape (prefix and suffix) these books or `others` have given a document
 * of each kind, deleted ones included; the shape used last comes last.
 */
export function highestNumbers(
  sqlite: SqliteDatabase,
  others: Array<Record<string, string[]>> = [],
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [kind, select] of Object.entries(NUMBERED)) {
    const lost = sqlite
      .prepare("SELECT value FROM app_meta WHERE key = ?")
      .get(`${LOST_NUMBERS}${kind}`) as { value: string } | undefined;
    const highest = new Map<string, { digits: string; number: string }>();
    for (const number of [
      ...(lost ? (JSON.parse(lost.value) as string[]) : []),
      ...(
        sqlite.prepare(`${select} ORDER BY CAST(source_id AS INTEGER), id`).all() as Array<{
          number: string | null;
        }>
      ).map((r) => r.number ?? ""),
      ...others.flatMap((o) => o[kind] ?? []),
    ]) {
      const parts = splitDocumentNumber(number.trim());
      if (!parts) continue;
      const shape = JSON.stringify([parts.prefix, parts.suffix]);
      const before = highest.get(shape);
      highest.delete(shape);
      highest.set(
        shape,
        before && Number(before.digits) >= Number(parts.digits)
          ? before
          : { digits: parts.digits, number: number.trim() },
      );
    }
    out[kind] = [...highest.values()].map((h) => h.number);
  }
  return out;
}

/** Whether `number` is used by another document of its kind, archived and deleted ones included. */
export function documentNumberInUse(
  db: DatabaseClient,
  kind: NumberedDocument | "creditNotes",
  number: string,
  exceptSourceId?: string | null,
): boolean {
  const c = columns(kind);
  const where = exceptSourceId
    ? and(eq(c.number, number), ne(c.sourceId, exceptSourceId))
    : eq(c.number, number);
  return Boolean(db.select({ id: c.id }).from(c.table).where(where).limit(1).get());
}

/** Refuses (409) a number another invoice or estimate already uses. */
export function assertDocumentNumberFree(
  db: DatabaseClient,
  kind: NumberedDocument,
  number: string,
  exceptSourceId?: string | null,
): void {
  if (!documentNumberInUse(db, kind, number, exceptSourceId)) return;
  const label = kind === "invoices" ? "invoice" : "estimate";
  throw Object.assign(
    new Error(
      `Another ${label} already uses the number ${number}, including archived and deleted ${label}s. Choose a different number.`,
    ),
    { status: 409 },
  );
}

/**
 * The default number for a new invoice, estimate or credit: the highest number shaped like the last
 * one created (same prefix and suffix, digits between), plus one. With none yet, or when the last
 * has no digits, the highest plain number plus one (0000001 when there is none).
 */
export function nextDocumentNumber(
  db: DatabaseClient,
  kind: NumberedDocument | "creditNotes",
): string {
  const c = columns(kind);
  const last = db
    .select({ number: c.number })
    .from(c.table)
    .where(sql`trim(coalesce(${c.number}, '')) <> ''`)
    // Ids count up in the order documents are made, here and in FreshBooks. Rows don't: a FreshBooks
    // import writes the newest first.
    .orderBy(sql`cast(${c.sourceId} as integer) desc`, desc(c.id))
    .limit(1)
    .get()?.number;
  // Numbers clients may have, on documents that a restore took away (src/server/backups).
  const lost = lostNumbers(db, kind).flatMap((number) => splitDocumentNumber(number) ?? []);
  const parts = (last ? splitDocumentNumber(last.trim()) : lost.at(-1)) ?? {
    prefix: "",
    digits: "0".padStart(DEFAULT_WIDTH, "0"),
    suffix: "",
  };
  // The highest number of the same shape, so imported or out-of-order numbers aren't reused.
  // Compare prefix and suffix with substr rather than GLOB so prefixes over 50 bytes stay valid in
  // Durable Object SQLite.
  const { prefix, suffix, digits } = parts;
  const fixedLen = prefix.length + suffix.length;
  const middle = sql`substr(${c.number}, ${prefix.length + 1}, length(${c.number}) - ${fixedLen})`;
  const conditions = [sql`length(${c.number}) > ${fixedLen}`, sql`${middle} NOT GLOB '*[^0-9]*'`];
  if (prefix.length > 0) {
    conditions.push(sql`substr(${c.number}, 1, ${prefix.length}) = ${prefix}`);
  }
  if (suffix.length > 0) {
    conditions.push(
      sql`substr(${c.number}, length(${c.number}) - ${suffix.length} + 1, ${suffix.length}) = ${suffix}`,
    );
  }
  const row = db
    .select({ max: sql<number | null>`max(cast(${middle} as integer))` })
    .from(c.table)
    .where(and(...conditions))
    .get();
  const max = Math.max(
    Number(row?.max ?? 0),
    ...lost.filter((n) => n.prefix === prefix && n.suffix === suffix).map((n) => Number(n.digits)),
  );
  const highest = Number.isSafeInteger(max) && max > 0 ? BigInt(max) : 0n;
  const base = highest > BigInt(digits) ? highest : BigInt(digits);
  let candidate = `${prefix}${(base + 1n).toString().padStart(digits.length, "0")}${suffix}`;
  // Rarely needed (a number longer than an integer, or one of another shape in the way).
  for (let i = 0; i < 100 && documentNumberInUse(db, kind, candidate); i++)
    candidate = incrementDocumentNumber(candidate);
  return candidate;
}
