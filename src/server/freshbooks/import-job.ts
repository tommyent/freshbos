/**
 * The in-app FreshBooks import job. A full import can take thousands of API calls, far more than one
 * request may make, so it runs inside the database Durable Object as a resumable state machine:
 *
 *   start/retry op ──▶ job row (status "queued") + DO alarm
 *   alarm() ──▶ runImportStep(): ONE bounded chunk (one page of one resource, a few dependent
 *               lookups, or a few file downloads), then saves the cursor and progress in SQLite and
 *               returns when the next alarm should fire.
 *
 * Everything the job needs survives a restart: the step index, page and cursor are in
 * `freshbooks_import_jobs`, and the Durable Object re-arms the alarm on startup.
 *
 * - Access tokens are refreshed shortly before they expire, and again after any 401.
 * - 429 / 5xx / network errors never sleep inside the alarm: the job goes to "waiting" and the next
 *   alarm fires after Retry-After (or exponential backoff). After MAX_ATTEMPTS failures in a row it
 *   stops as "failed" and "Retry" resumes it from the same place.
 * - Cloudflare's daily limit (Workers Free) stops it as "failed" at once, with its place kept.
 * - A resource FreshBooks refuses (e.g. 403 for a missing scope) is marked skipped, like the CLI does.
 * - Records are written with the same importers as the CLI (src/importers), so re-runs are
 *   idempotent and never touch records created in BosBooks.
 * - Receipts and the logo are downloaded into the FILES bucket through FileStorage.
 */
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { isDailyLimitError } from "../../db/daily-limit";
import {
  hasUncategorizedDuplicates,
  importedFromFreshBooks,
  mergeUncategorizedCategories,
} from "../../db/merge-uncategorized";
import {
  isRecord,
  numberOrNull,
  resolveImportIdentity,
  sourceId,
  stringOrNull,
} from "../../importers/context";
import type {
  ImportContext,
  ImportIdentity,
  JsonRecord,
  TeamImportLimits,
} from "../../importers/context";
import { restrictsClients } from "../../shared/client-access";
import { ALL_CAPABILITY_KEYS, ALL_MODULE_KEYS } from "../../shared/roles";
import { getTeamMemberByUserId } from "../services/auth-service";
import {
  cleanupStaleRows,
  DELETION_ENDPOINTS,
  hasEarlierImports,
  importBusinessSettings,
  importDeletedRecords,
  importLogoFile,
  importNeededDeletedClients,
  importRecordBatch,
  linkTimeEntriesToInvoices,
  logoFileSourceId,
  missingReferencedClientIds,
  recordSourceExport,
  sameNumberMessage,
} from "../../importers/records";
import type {
  BatchResult,
  DeletedBatchResult,
  ImportMode,
  SameNumber,
} from "../../importers/records";
import { allFreshBooksEndpoints } from "../../shared/freshbooks-endpoints";
import type { EndpointDefinition } from "../../shared/types";
import { ALLOWED_UPLOAD_TYPES, sniffMediaType } from "../file-storage";
import type { FileStorage } from "../file-storage";
import { perDatabase } from "../runtime/per-database";
import {
  backoffMs,
  FRESHBOOKS_HOSTS,
  FRESHBOOKS_USERS_ME_PATH,
  FreshBooksApiError,
  FreshBooksClient,
  parsePage,
  requestTokens,
} from "./client";
import type { FetchLike, FreshBooksHosts } from "./client";
import { CredentialsUnavailableError, loadCredentials, saveTokens } from "./store";
import type { FreshBooksCredentials } from "./store";

/** Consecutive retryable failures before the job stops as "failed". */
export const MAX_ATTEMPTS = 8;
/** Parents looked up per alarm for dependent resources (service rates, invoice payment options). */
export const DEPENDENT_CHUNK = 10;
/** Files downloaded per alarm. */
export const FILE_CHUNK = 5;
/** Files larger than this are skipped (and reported). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Refresh the access token when it expires within this window. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MAX_STORED_ERRORS = 50;
export const IMPORT_LIMIT_MESSAGE =
  "This import reached the daily database limit of Cloudflare's free plan. It kept its place: press “Retry from where it stopped” after 00:00 UTC, when the limit resets, or sooner on the Workers Paid plan. Run a new import afterwards if anything changes in FreshBooks before then.";

export type JobStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";
const ACTIVE_STATUSES: JobStatus[] = ["queued", "running", "waiting"];

type Step =
  | { kind: "identity"; id: "identity"; label: string }
  | { kind: "list"; id: string; label: string; endpoint: EndpointDefinition }
  | {
      kind: "dependent";
      id: string;
      label: string;
      endpoint: EndpointDefinition;
      parentEndpointId: string;
      pathTemplate: string;
    }
  | { kind: "missingClients"; id: "missingClients"; label: string }
  | { kind: "finalize"; id: "finalize"; label: string }
  | { kind: "files"; id: "files"; label: string };

/** Lookups made once per parent record, in the same order as the CLI export. */
const DEPENDENT: Record<string, { parentEndpointId: string; pathTemplate: string }> = {
  serviceRates: { parentEndpointId: "services", pathTemplate: "service/{id}/rate" },
  invoicePaymentOptions: {
    parentEndpointId: "invoices",
    pathTemplate: "invoice/{id}/payment_options",
  },
};

/** Every step of an import, in order. users/me comes first: it identifies the business. */
export const IMPORT_STEPS: Step[] = [
  { kind: "identity", id: "identity", label: "Account and business" },
  ...allFreshBooksEndpoints
    .filter(
      (endpoint) =>
        endpoint.exportable && endpoint.id !== "users" && endpoint.id !== "businessMemberships",
    )
    .map((endpoint): Step => {
      const dependent = DEPENDENT[endpoint.id];
      return dependent
        ? { kind: "dependent", id: endpoint.id, label: endpoint.label, endpoint, ...dependent }
        : { kind: "list", id: endpoint.id, label: endpoint.label, endpoint };
    }),
  { kind: "missingClients", id: "missingClients", label: "Clients deleted in FreshBooks" },
  { kind: "finalize", id: "finalize", label: "Linking records and business settings" },
  { kind: "files", id: "files", label: "Receipts and logo" },
];

export type ResourceProgress = {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "skipped";
  pages: number;
  totalPages: number | null;
  fetched: number;
  imported: number;
  skipped: number;
  /** Not imported: a record created in BosBooks already has the same id. */
  conflicts: number;
  /** Not imported: it would change a posting on or before the lock date. */
  locked?: number;
  /** Not imported: writing it failed. */
  failed?: number;
  /** Deleted in FreshBooks since an earlier import, and marked deleted here (#389). */
  deleted?: { count: number; ids: string[] };
  /** Deleted in FreshBooks, imported as archived because live records still point to them. */
  archivedDeleted?: { count: number; ids: string[] };
  /** Kept here as it is: deleted in FreshBooks but used in BosBooks, or a template that issued here. */
  inUse?: number;
  /** Why records were not imported, with a few of their FreshBooks ids (for the summary). */
  notImported?: NotImported[];
  /**
   * Imported, but with the same number as a document created in BosBooks (#1591), with up to
   * MAX_EXAMPLE_IDS of them, so the summary can say which to renumber.
   */
  sameNumber?: { count: number; items: SameNumber[] };
  error?: string;
};

export type NotImported = {
  reason: "conflict" | "locked" | "failed" | "in_use";
  message: string;
  count: number;
  /** Up to MAX_EXAMPLE_IDS FreshBooks ids. */
  ids: string[];
};
const MAX_EXAMPLE_IDS = 20;

export type JobProgress = {
  resources: ResourceProgress[];
  files: { total: number | null; downloaded: number; failed: number };
};

export type JobError = { at: string; step: string; message: string };

type JobRow = {
  id: string;
  status: JobStatus;
  mode: ImportMode;
  business_id: string;
  business_name: string | null;
  account_id: string | null;
  business_uuid: string | null;
  identity_json: string | null;
  step_index: number;
  page: number;
  cursor: string | null;
  attempts: number;
  next_run_at: number | null;
  progress_json: string;
  errors_json: string;
  last_error: string | null;
  started_by: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
};

/** The job as the API returns it. */
export type ImportJobView = {
  id: string;
  status: JobStatus;
  mode: ImportMode;
  business: { id: string; name: string | null };
  step: { index: number; total: number; id: string | null; label: string | null; page: number };
  progress: JobProgress;
  totals: { fetched: number; imported: number; skipped: number };
  errors: JobError[];
  lastError: string | null;
  attempts: number;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};

export type ImportJobDeps = {
  sqlite: SqliteDatabase;
  storage: FileStorage;
  fetch?: FetchLike;
  /** Default: the real FreshBooks. A local mock only in development (see `freshbooksHosts`). */
  hosts?: FreshBooksHosts;
  now?: () => number;
  /** The import's last work (the Durable Object records imported invoices' stock: inventory.ts). */
  onCompleted?: () => void;
  /**
   * Runs after records deleted in FreshBooks were marked deleted here, with FreshBooks' copies, and
   * for the payments of paymentsOutsideBalances, so the Durable Object can bring the balances that
   * depend on them up to date (#389).
   */
  refreshBalances?: (endpointId: string, records: JsonRecord[]) => void;
  /**
   * The same database through Drizzle. The importers use it to compare the books on or before the
   * lock date before and after each write, and roll back any write that changes them (#211).
   */
  db?: DatabaseClient;
};

export class ImportJobError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ImportJobError";
  }
}

// ---------------------------------------------------------------------------
// Reading and changing jobs (called from ops)
// ---------------------------------------------------------------------------

function nowOf(deps: Pick<ImportJobDeps, "now">): number {
  return deps.now?.() ?? Date.now();
}

/**
 * The job that stopped while Cloudflare refused every write, so "failed" couldn't be saved either.
 * Read in place of its saved row, which keeps its cursor, until Retry can write again.
 */
const unsavedStopOf = perDatabase((): { row: JobRow | null } => ({ row: null }));

function savedRow(sqlite: SqliteDatabase): JobRow | null {
  return (
    (sqlite
      .prepare("SELECT * FROM freshbooks_import_jobs ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get() as JobRow | undefined) ?? null
  );
}

function latestRow(sqlite: SqliteDatabase): JobRow | null {
  const row = savedRow(sqlite);
  const stopped = unsavedStopOf(sqlite).row;
  return stopped && stopped.id === row?.id ? stopped : row;
}

function activeRow(sqlite: SqliteDatabase): JobRow | null {
  const row = latestRow(sqlite);
  return row && ACTIVE_STATUSES.includes(row.status) ? row : null;
}

function emptyProgress(): JobProgress {
  return {
    resources: IMPORT_STEPS.filter(
      (s) => s.kind === "list" || s.kind === "dependent" || s.kind === "identity",
    ).map((s) => ({
      id: s.id,
      label: s.label,
      status: "pending",
      pages: 0,
      totalPages: null,
      fetched: 0,
      imported: 0,
      skipped: 0,
      conflicts: 0,
    })),
    files: { total: null, downloaded: 0, failed: 0 },
  };
}

function parseJson<T>(json: string | null, fallback: T): T {
  try {
    return json ? (JSON.parse(json) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function toView(row: JobRow): ImportJobView {
  const progress = parseJson<JobProgress>(row.progress_json, emptyProgress());
  const step = IMPORT_STEPS[row.step_index] ?? null;
  const totals = progress.resources.reduce(
    (acc, r) => ({
      fetched: acc.fetched + r.fetched,
      imported: acc.imported + r.imported,
      skipped: acc.skipped + r.skipped,
    }),
    { fetched: 0, imported: 0, skipped: 0 },
  );
  return {
    id: row.id,
    status: row.status,
    mode: row.mode,
    business: { id: row.business_id, name: row.business_name },
    step: {
      index: row.step_index,
      total: IMPORT_STEPS.length,
      id: step?.id ?? null,
      label: step?.label ?? null,
      page: row.page,
    },
    progress,
    totals,
    errors: parseJson<JobError[]>(row.errors_json, []),
    lastError: row.last_error,
    attempts: row.attempts,
    nextRunAt:
      row.next_run_at && ACTIVE_STATUSES.includes(row.status)
        ? new Date(row.next_run_at).toISOString()
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export function getLatestJob(sqlite: SqliteDatabase): ImportJobView | null {
  const row = latestRow(sqlite);
  return row ? toView(row) : null;
}

/** When the Durable Object alarm should next fire for the active job, or null when there is none. */
export function pendingAlarmAt(sqlite: SqliteDatabase, now = Date.now()): number | null {
  const row = activeRow(sqlite);
  if (!row) return null;
  return Math.max(row.next_run_at ?? now, now);
}

/** Creates a new job for the selected business. Fails while another job is active. */
export function startImport(
  deps: ImportJobDeps,
  options: { mode: ImportMode; startedBy: string; credentials: FreshBooksCredentials },
): ImportJobView {
  const { sqlite } = deps;
  if (activeRow(sqlite))
    throw new ImportJobError(
      409,
      "An import is already running. Cancel it first, or wait for it to finish.",
    );
  const { credentials } = options;
  if (!credentials.tokens) throw new ImportJobError(409, "Connect FreshBooks first.");
  const business = credentials.businesses.find(
    (b) => b.businessId === credentials.selectedBusinessId,
  );
  if (!business) throw new ImportJobError(409, "Choose which FreshBooks business to import first.");
  if (!business.accountId)
    throw new ImportJobError(
      409,
      "FreshBooks did not return an account id for this business, so it can't be imported.",
    );

  const now = nowOf(deps);
  const iso = new Date(now).toISOString();
  const id = `fb-import-${iso.replaceAll(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}`;
  sqlite
    .prepare(
      `INSERT INTO freshbooks_import_jobs (
        id, status, mode, business_id, business_name, account_id, business_uuid, step_index, page,
        attempts, next_run_at, progress_json, errors_json, started_by, created_at, updated_at
      ) VALUES (?, 'queued', ?, ?, ?, ?, ?, 0, 1, 0, ?, ?, '[]', ?, ?, ?)`,
    )
    .run(
      id,
      options.mode,
      business.businessId,
      business.name,
      business.accountId,
      business.businessUuid,
      now,
      JSON.stringify(emptyProgress()),
      options.startedBy,
      iso,
      iso,
    );
  return toView(latestRow(sqlite)!);
}

/** Resumes the latest job from where it stopped (after a failure or a cancel). */
export function retryImport(deps: ImportJobDeps, startedBy?: string): ImportJobView {
  const { sqlite } = deps;
  const row = latestRow(sqlite);
  if (!row) throw new ImportJobError(404, "There is no import to retry.");
  // A restart resumes the job by itself, while a page opened before it still offers Retry.
  if (ACTIVE_STATUSES.includes(row.status)) return toView(row);
  if (row.status === "completed")
    throw new ImportJobError(409, "The last import finished. Start a new import instead.");
  const now = nowOf(deps);
  sqlite
    .prepare(
      // Whoever resumes it runs it from here on, with their own limits (teamLimitsOf).
      "UPDATE freshbooks_import_jobs SET status = 'queued', attempts = 0, next_run_at = ?, last_error = NULL, finished_at = NULL, started_by = COALESCE(?, started_by), updated_at = ? WHERE id = ?",
    )
    .run(now, startedBy ?? null, new Date(now).toISOString(), row.id);
  unsavedStopOf(sqlite).row = null;
  return toView(latestRow(sqlite)!);
}

export function cancelImport(deps: ImportJobDeps): ImportJobView | null {
  const { sqlite } = deps;
  // The saved row: a stop that couldn't be saved (unsavedStopOf) goes on after a restart.
  const row = savedRow(sqlite);
  if (!row || !ACTIVE_STATUSES.includes(row.status)) return getLatestJob(sqlite);
  const iso = new Date(nowOf(deps)).toISOString();
  sqlite
    .prepare(
      "UPDATE freshbooks_import_jobs SET status = 'cancelled', next_run_at = NULL, finished_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(iso, iso, row.id);
  unsavedStopOf(sqlite).row = null;
  return toView(latestRow(sqlite)!);
}

// ---------------------------------------------------------------------------
// Running one step (called from the Durable Object alarm)
// ---------------------------------------------------------------------------

type StepState = { row: JobRow; progress: JobProgress; errors: JobError[] };

/** The synchronous part of a step, run after the network work if the job is still active. */
type Commit = (state: StepState) => {
  advance: boolean;
  page?: number;
  cursor?: string | null;
  identity?: ImportIdentity;
};

/**
 * Runs one bounded chunk of the active job. Returns when the next alarm should fire (epoch ms), or
 * null when no job needs more work. Never throws.
 */
export async function runImportStep(deps: ImportJobDeps): Promise<{ nextRunAt: number | null }> {
  const { sqlite } = deps;
  const startedAt = nowOf(deps);
  const row = activeRow(sqlite);
  if (!row) return { nextRunAt: null };
  // An alarm can fire early (e.g. one set by a start op while the job waits on a 429).
  if (row.next_run_at && row.next_run_at > startedAt) return { nextRunAt: row.next_run_at };

  const step = IMPORT_STEPS[row.step_index];
  if (!step) {
    sqlite.transaction(() => {
      runOnCompleted(deps);
      finish(deps, row.id, "completed");
    })();
    return { nextRunAt: null };
  }

  let commit: Commit;
  try {
    setStatus(deps, row.id, "running");
    const credentials = loadCredentials(sqlite);
    if (!credentials?.tokens)
      throw new ImportJobError(
        409,
        "FreshBooks is not connected. Connect FreshBooks again, then retry.",
      );
    const client = await clientFor(deps, credentials, row);
    commit = await prepareStep(deps, client, row, step);
  } catch (error) {
    return handleFailure(deps, row.id, step, error);
  }

  // The job may have been cancelled (or restarted) while this step waited on the network.
  const current = latestRow(sqlite);
  if (!current || current.id !== row.id || !ACTIVE_STATUSES.includes(current.status))
    return { nextRunAt: pendingAlarmAt(sqlite, nowOf(deps)) };

  // Together, or not at all: the step's records and their balances, its counts and the import's place.
  // Whatever stops it halfway (the daily limit), Retry runs the whole step again.
  const save = sqlite.transaction(() => {
    const state: StepState = {
      row: current,
      progress: parseJson<JobProgress>(current.progress_json, emptyProgress()),
      errors: parseJson<JobError[]>(current.errors_json, []),
    };
    const result = commit(state);
    const resource = state.progress.resources.find((r) => r.id === step.id);
    if (resource && resource.status === "pending") resource.status = "running";
    if (result.advance && resource && resource.status === "running") resource.status = "done";
    const nextIndex = result.advance ? current.step_index + 1 : current.step_index;
    const now = nowOf(deps);
    const done = nextIndex >= IMPORT_STEPS.length;
    if (done) runOnCompleted(deps);
    sqlite
      .prepare(
        `UPDATE freshbooks_import_jobs SET
          status = ?, step_index = ?, page = ?, cursor = ?, attempts = 0, next_run_at = ?,
          progress_json = ?, errors_json = ?, identity_json = COALESCE(?, identity_json),
          last_error = NULL, updated_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        done ? "completed" : "running",
        nextIndex,
        result.advance ? 1 : (result.page ?? current.page),
        result.advance ? null : result.cursor !== undefined ? result.cursor : current.cursor,
        done ? null : now,
        JSON.stringify(state.progress),
        JSON.stringify(state.errors.slice(-MAX_STORED_ERRORS)),
        result.identity ? JSON.stringify(result.identity) : null,
        new Date(now).toISOString(),
        done ? new Date(now).toISOString() : null,
        current.id,
      );
    return { nextRunAt: done ? null : now };
  });
  try {
    return save();
  } catch (error) {
    return handleFailure(deps, row.id, step, error);
  }
}

/** Builds an API client with a fresh access token; refreshes it (and saves the new one) when needed. */
async function clientFor(
  deps: ImportJobDeps,
  credentials: FreshBooksCredentials,
  row: JobRow,
): Promise<FreshBooksClient> {
  let tokens = credentials.tokens!;
  const refresh = async (): Promise<string> => {
    if (!tokens.refreshToken) {
      throw new ImportJobError(
        401,
        "The FreshBooks access token expired and there is no refresh token. Connect FreshBooks again, then retry.",
      );
    }
    try {
      tokens = await requestTokens(
        credentials,
        { refreshToken: tokens.refreshToken },
        { fetch: deps.fetch, now: nowOf(deps), hosts: deps.hosts },
      );
    } catch (error) {
      if (error instanceof FreshBooksApiError && error.retryable) throw error;
      throw new ImportJobError(
        401,
        "FreshBooks refused to refresh the access token. Connect FreshBooks again, then retry.",
      );
    }
    saveTokens(deps.sqlite, tokens);
    return tokens.accessToken;
  };
  if (tokens.expiresAt !== null && tokens.expiresAt - REFRESH_MARGIN_MS <= nowOf(deps))
    await refresh();
  return new FreshBooksClient({
    accessToken: () => tokens.accessToken,
    ids: {
      accountId: row.account_id,
      businessId: row.business_id,
      businessUuid: row.business_uuid,
    },
    refresh,
    fetch: deps.fetch,
    hosts: deps.hosts,
    // Never sleep inside an alarm: a 429 or 5xx reschedules the alarm instead.
    maxAttempts: 1,
    maxInlineWaitMs: 0,
    timeoutMs: 30_000,
  });
}

/** Nothing: what the import applies when it can't tell who runs it. */
const NO_TEAM_LIMITS: TeamImportLimits = {
  mayAddMembers: false,
  level: 0,
  modules: Object.fromEntries(
    ALL_MODULE_KEYS.map((k) => [k, false]),
  ) as TeamImportLimits["modules"],
  capabilities: Object.fromEntries(
    ALL_CAPABILITY_KEYS.map((k) => [k, false]),
  ) as TeamImportLimits["capabilities"],
  clientAccessCap: { mode: "specific", clientIds: [] },
};

/**
 * What the member running the import may give the team members it adds, read at every step (a
 * change to their access applies at once): nothing more than an invite from them could (team.ts).
 * None for an owner.
 */
function teamLimitsOf(deps: ImportJobDeps, startedBy: string | null): TeamImportLimits | undefined {
  const member = startedBy && deps.db ? getTeamMemberByUserId(deps.db, startedBy) : null;
  if (!member || ["Suspended", "Archived", "Deleted"].includes(member.status))
    return NO_TEAM_LIMITS;
  if (member.role === "owner") return undefined;
  return {
    mayAddMembers: member.permissions.capabilities.canInviteTeamMembers === true,
    level: member.level,
    modules: member.permissions.modules,
    capabilities: member.permissions.capabilities,
    clientAccessCap: restrictsClients(member.clientAccess) ? member.clientAccess : null,
  };
}

function importContext(deps: ImportJobDeps, row: JobRow, identity: ImportIdentity): ImportContext {
  return {
    sqlite: deps.sqlite,
    importedAt: row.created_at,
    identity,
    teamLimits: teamLimitsOf(deps, row.started_by),
    db: deps.db,
  };
}

function identityOf(row: JobRow): ImportIdentity {
  const identity = parseJson<ImportIdentity | null>(row.identity_json, null);
  if (!identity)
    throw new ImportJobError(
      500,
      "The import lost track of the FreshBooks business. Start a new import.",
    );
  return identity;
}

async function prepareStep(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
  step: Step,
): Promise<Commit> {
  switch (step.kind) {
    case "identity":
      return prepareIdentity(deps, client, row);
    case "list":
      return prepareList(deps, client, row, step);
    case "dependent":
      return prepareDependent(deps, client, row, step);
    case "missingClients":
      return prepareMissingClients(deps, client, row, step);
    case "finalize":
      return () => {
        const identity = identityOf(row);
        const ctx = importContext(deps, row, identity);
        linkTimeEntriesToInvoices(deps.sqlite);
        for (const { endpointId, records } of paymentsOutsideBalances(deps.sqlite, row.id))
          if (records.length) deps.refreshBalances?.(endpointId, records);
        const logoId = importLogoFile(ctx, findImportedLogoSrc(deps.sqlite));
        importBusinessSettings(deps.sqlite, identity, logoId);
        return { advance: true };
      };
    case "files":
      return prepareFiles(deps, client, row);
  }
}

/**
 * Payments that the invoice, credit or bill they belong to doesn't count yet: this run added the
 * payment and kept the record from an earlier import, or replaced the record with FreshBooks' copy,
 * which doesn't know a payment recorded in BosBooks. Or the payments cover more of it than the record
 * says is paid: one made in FreshBooks since the record was read, or added by a run that never finished.
 * What goes beyond its total doesn't count: FreshBooks keeps that as a credit of its own. Nor does the
 * payment that brought in a prepayment: it says nothing about what was used of the credit.
 */
function paymentsOutsideBalances(sqlite: SqliteDatabase, jobId: string) {
  const find = (
    endpointId: string,
    table: string,
    parent: string,
    parentTable: string,
    column: string,
    as: string,
  ) => ({
    endpointId,
    records: sqlite
      .prepare(
        `WITH counted AS (
           SELECT * FROM "${table}" WHERE COALESCE(visibility_state, 0) != 1
             ${parent === "creditNotes" ? "AND (from_credit = 1 OR invoice_source_id IS NOT NULL)" : ""}),
         recorded AS (SELECT ${column} AS id, SUM(amount) AS total FROM counted GROUP BY ${column})
         SELECT 1 AS added, p.${column} AS ${as}, ${table === "payments" ? "p.client_source_id" : "NULL"} AS clientid
           FROM counted p
           JOIN source_records r ON r.endpoint_id = '${parent}' AND r.source_id = p.${column}
           JOIN "${parentTable}" o ON o.source_id = p.${column}
           JOIN recorded ON recorded.id = p.${column}
           LEFT JOIN source_records s ON s.endpoint_id = '${endpointId}' AND s.source_id = p.source_id
          WHERE (s.export_id = @jobId AND r.export_id != @jobId)
             OR (s.source_id IS NULL AND r.export_id = @jobId)
             OR min(recorded.total, CAST(o.amount AS REAL)) > COALESCE(o.paid_amount, 0) + 0.0005`,
      )
      .all({ jobId }) as JsonRecord[],
  });
  return [
    find("payments", "payments", "invoices", "invoices", "invoice_source_id", "invoiceid"),
    find(
      "payments",
      "payments",
      "creditNotes",
      "credit_notes",
      "credit_note_source_id",
      "creditid",
    ),
    find("billPayments", "bill_payments", "bills", "bills", "bill_source_id", "billid"),
    // FreshBooks doesn't say which credit a use of a prepayment came from. A credit kept from an
    // earlier import may not count it yet, so the client's are matched with their uses again.
    {
      endpointId: "payments",
      records: sqlite
        .prepare(
          `SELECT DISTINCT 1 AS added, 1 AS from_credit, p.client_source_id AS clientid
             FROM payments p
             JOIN credit_notes c ON c.client_source_id = p.client_source_id
             JOIN source_records r ON r.endpoint_id = 'creditNotes' AND r.source_id = c.source_id
            WHERE p.from_credit = 1 AND p.credit_note_source_id IS NULL
              AND COALESCE(p.visibility_state, 0) != 1 AND r.export_id != @jobId`,
        )
        .all({ jobId }) as JsonRecord[],
    },
  ];
}

async function prepareIdentity(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
): Promise<Commit> {
  const raw = await client.requestJson({
    endpoint: { base: "auth" },
    path: FRESHBOOKS_USERS_ME_PATH,
  });
  return (state) => {
    const { sqlite } = deps;
    const users = parsePage({}, raw).data;
    const memberships = parsePage({ collectionKey: "business_memberships" }, raw).data;
    const fallbackCurrency =
      (
        sqlite
          .prepare(
            "SELECT base_currency FROM business_settings WHERE base_currency IS NOT NULL AND base_currency != '' LIMIT 1",
          )
          .get() as { base_currency: string } | undefined
      )?.base_currency ?? null;
    const identity = resolveImportIdentity(users, {
      businessId: row.business_id,
      accountId: row.account_id,
      baseCurrency: fallbackCurrency,
    });
    const ctx = importContext(deps, row, identity);
    cleanupStaleRows(sqlite);
    recordSourceExport(
      sqlite,
      {
        id: row.id,
        createdAt: row.created_at,
        accountId: row.account_id,
        businessId: row.business_id,
      },
      {
        id: row.id,
        createdAt: row.created_at,
        source: "bosbooks-in-app-import",
        mode: row.mode,
        accountId: row.account_id,
        businessId: row.business_id,
      },
    );
    const a = importRecordBatch(ctx, { exportId: row.id, mode: row.mode }, "users", users);
    const b = importRecordBatch(
      ctx,
      { exportId: row.id, mode: row.mode },
      "businessMemberships",
      memberships,
    );
    const resource = state.progress.resources.find((r) => r.id === "identity")!;
    Object.assign(resource, {
      pages: 1,
      totalPages: 1,
      fetched: users.length + memberships.length,
    });
    const at = new Date(nowOf(deps)).toISOString();
    addBatch(state, resource, a, at);
    addBatch(state, resource, b, at);
    return { advance: true, identity };
  };
}

async function prepareList(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
  step: Extract<Step, { kind: "list" }>,
): Promise<Commit> {
  const { endpoint } = step;
  if (row.cursor === DELETED_PHASE) return prepareDeleted(deps, client, row, step);
  let page;
  try {
    page = await client.fetchPage(endpoint, row.page, 100);
  } catch (error) {
    if (!isSkippable(error)) throw error;
    // Some accounts reject optional includes; the CLI retries without them too.
    if (endpoint.includes?.length) {
      try {
        page = await client.fetchPageWithoutIncludes(endpoint, row.page, 100);
      } catch (retryError) {
        if (!isSkippable(retryError)) throw retryError;
        return skipResource(step, retryError);
      }
    } else {
      return skipResource(step, error);
    }
  }
  const fetched = page;
  // One saved copy per report, replaced by the next import. Asking for every year, currency and
  // basis is left to `freshbooks:export`: here it would cost hundreds of requests and rows.
  const records = endpoint.id.startsWith("report:")
    ? fetched.data.map((r) => (isRecord(r) ? { ...r, id: `${endpoint.id}:default` } : r))
    : fetched.data;
  return (state) => {
    const ctx = importContext(deps, row, identityOf(row));
    const result = importRecordBatch(
      ctx,
      { exportId: row.id, mode: row.mode },
      endpoint.id,
      records,
    );
    const resource = state.progress.resources.find((r) => r.id === step.id)!;
    resource.pages = row.page;
    resource.totalPages = endpoint.supportsPagination ? Math.max(fetched.pages || 1, row.page) : 1;
    // Deleted clients in a list response (e.g. an older snapshot or mock with --deleted) are
    // handled in missingClients only when a live record needs them.
    resource.fetched +=
      endpoint.id === "clients"
        ? fetched.data.filter((r) => !isRecord(r) || numberOrNull(r.vis_state) !== 1).length
        : fetched.data.length;
    addBatch(state, resource, result, new Date(nowOf(deps)).toISOString());
    const more =
      endpoint.supportsPagination && row.page < (fetched.pages || 1) && fetched.data.length > 0;
    if (more) return { advance: false, page: row.page + 1 };
    // Then the records deleted in FreshBooks since an earlier import (#389).
    return checksDeletions(deps.sqlite, endpoint.id, row.id)
      ? { advance: false, page: 1, cursor: DELETED_PHASE }
      : { advance: true };
  };
}

/** The cursor of a list step while it pages through FreshBooks' deleted records (#389). */
const DELETED_PHASE = "deleted";

function checksDeletions(sqlite: SqliteDatabase, endpointId: string, jobId: string): boolean {
  return (
    (DELETION_ENDPOINTS as readonly string[]).includes(endpointId) &&
    hasEarlierImports(sqlite, endpointId, jobId)
  );
}

/**
 * One page of a resource's deleted records (`search[vis_state]=1`): those imported earlier are
 * marked deleted here unless locked or used (importDeletedRecords). An account that refuses the
 * filter just ends the step: deletions are a refinement, not a reason to stop the import.
 */
async function prepareDeleted(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
  step: Extract<Step, { kind: "list" }>,
): Promise<Commit> {
  const { endpoint } = step;
  let page;
  try {
    page = await client.fetchPageWithoutIncludes(endpoint, row.page, 100, { vis_state: 1 });
  } catch (error) {
    if (!isSkippable(error)) throw error;
    return (state) => {
      state.errors.push({
        at: new Date(nowOf(deps)).toISOString(),
        step: step.label,
        message: `Could not check for records deleted in FreshBooks: ${errorMessage(error)}`,
      });
      return { advance: true };
    };
  }
  const fetched = page;
  return (state) => {
    const result = importDeletedRecords(
      importContext(deps, row, identityOf(row)),
      { exportId: row.id },
      endpoint.id,
      fetched.data,
    );
    const resource = state.progress.resources.find((r) => r.id === step.id)!;
    addDeleted(state, resource, result, new Date(nowOf(deps)).toISOString());
    if (result.deleted.length) deps.refreshBalances?.(endpoint.id, result.deleted);
    const more =
      endpoint.supportsPagination && row.page < (fetched.pages || 1) && fetched.data.length > 0;
    return more ? { advance: false, page: row.page + 1 } : { advance: true };
  };
}

/** Adds what a page of deleted records did to a resource's summary. */
function addDeleted(
  state: StepState,
  resource: ResourceProgress,
  result: DeletedBatchResult,
  at: string,
) {
  if (result.deleted.length) {
    const ids = result.deleted.map((raw) => sourceId(raw));
    const entry = (resource.deleted ??= { count: 0, ids: [] });
    entry.count += ids.length;
    for (const id of ids) if (entry.ids.length < MAX_EXAMPLE_IDS) entry.ids.push(id);
    state.errors.push({
      at,
      step: resource.label,
      message: `Deleted in FreshBooks, so marked deleted here: ${ids.slice(0, MAX_EXAMPLE_IDS).join(", ")}${ids.length > MAX_EXAMPLE_IDS ? ", …" : ""}`,
    });
  }
  if (result.locked.length) {
    resource.locked = (resource.locked ?? 0) + result.locked.length;
    noteNotImported(
      state,
      resource,
      at,
      "locked",
      result.locked,
      "Deleted in FreshBooks, but dated on or before the lock date (Settings → Accounting), so it was kept here.",
    );
  }
  const byWhy = new Map<string, string[]>();
  for (const u of result.inUse) byWhy.set(u.why, [...(byWhy.get(u.why) ?? []), u.id]);
  for (const [why, ids] of byWhy) {
    resource.inUse = (resource.inUse ?? 0) + ids.length;
    noteNotImported(
      state,
      resource,
      at,
      "in_use",
      ids,
      `Deleted in FreshBooks, but kept here because ${why} uses it. Delete it in BosBooks if it should go.`,
    );
  }
}

async function prepareMissingClients(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
  step: Extract<Step, { kind: "missingClients" }>,
): Promise<Commit> {
  const progress = parseJson<JobProgress>(row.progress_json, emptyProgress());
  if (progress.resources.find((r) => r.id === "clients")?.status === "skipped")
    return () => ({ advance: true });
  if (missingReferencedClientIds(deps.sqlite).size === 0) return () => ({ advance: true });
  const endpoint = allFreshBooksEndpoints.find((e) => e.id === "clients");
  if (!endpoint) return () => ({ advance: true });
  let page;
  try {
    page = await client.fetchPage(endpoint, row.page, 100, { vis_state: 1 });
  } catch (error) {
    if (!isSkippable(error)) throw error;
    if (endpoint.includes?.length) {
      try {
        page = await client.fetchPageWithoutIncludes(endpoint, row.page, 100, { vis_state: 1 });
      } catch (retryError) {
        if (!isSkippable(retryError)) throw retryError;
        return (state) => {
          state.errors.push({
            at: new Date(nowOf(deps)).toISOString(),
            step: step.label,
            message: `Could not look up clients deleted in FreshBooks: ${errorMessage(retryError)}`,
          });
          return { advance: true };
        };
      }
    } else {
      return (state) => {
        state.errors.push({
          at: new Date(nowOf(deps)).toISOString(),
          step: step.label,
          message: `Could not look up clients deleted in FreshBooks: ${errorMessage(error)}`,
        });
        return { advance: true };
      };
    }
  }
  const fetched = page;
  return (state) => {
    const result = importNeededDeletedClients(
      importContext(deps, row, identityOf(row)),
      { exportId: row.id, mode: row.mode },
      fetched.data,
    );
    const resource = state.progress.resources.find((r) => r.id === "clients");
    const at = new Date(nowOf(deps)).toISOString();
    if (resource) {
      resource.fetched += result.imported;
      resource.imported += result.imported;
      if (result.ids.length) {
        const entry = (resource.archivedDeleted ??= { count: 0, ids: [] });
        entry.count += result.ids.length;
        for (const id of result.ids) if (entry.ids.length < MAX_EXAMPLE_IDS) entry.ids.push(id);
      }
      if (result.conflicts.length) {
        resource.conflicts = (resource.conflicts ?? 0) + result.conflicts.length;
        noteNotImported(
          state,
          resource,
          at,
          "conflict",
          result.conflicts,
          "A record created in BosBooks already uses the same id, so it was kept.",
          "Not imported, because records created in BosBooks already use these ids",
        );
      }
      for (const failure of result.failed) {
        resource.failed = (resource.failed ?? 0) + 1;
        noteNotImported(
          state,
          resource,
          at,
          "failed",
          [failure.id],
          `Could not be saved: ${failure.message}`,
        );
      }
    }
    const more =
      endpoint.supportsPagination &&
      row.page < (fetched.pages || 1) &&
      fetched.data.length > 0 &&
      missingReferencedClientIds(deps.sqlite).size > 0;
    return more ? { advance: false, page: row.page + 1 } : { advance: true };
  };
}

async function prepareDependent(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
  step: Extract<Step, { kind: "dependent" }>,
): Promise<Commit> {
  const afterRowid = Number(row.cursor ?? 0);
  const parents = deps.sqlite
    .prepare(
      "SELECT rowid AS rid, source_id FROM source_records WHERE endpoint_id = ? AND rowid > ? ORDER BY rowid LIMIT ?",
    )
    .all(step.parentEndpointId, afterRowid, DEPENDENT_CHUNK) as Array<{
    rid: number;
    source_id: string;
  }>;
  const records: unknown[] = [];
  const problems: string[] = [];
  for (const parent of parents) {
    const path = `/${step.pathTemplate.replace("{id}", encodeURIComponent(parent.source_id))}`;
    try {
      const raw = await client.requestJson({ endpoint: step.endpoint, path });
      records.push({
        parentEndpointId: step.parentEndpointId,
        parentSourceId: parent.source_id,
        response: raw,
      });
    } catch (error) {
      if (!isSkippable(error)) throw error;
      if ((error as FreshBooksApiError).status !== 404)
        problems.push(`${step.parentEndpointId} ${parent.source_id}: ${errorMessage(error)}`);
    }
  }
  return (state) => {
    const resource = state.progress.resources.find((r) => r.id === step.id)!;
    if (records.length) {
      const result = importRecordBatch(
        importContext(deps, row, identityOf(row)),
        { exportId: row.id, mode: row.mode },
        step.id,
        records,
      );
      addBatch(state, resource, result, new Date(nowOf(deps)).toISOString());
    }
    resource.fetched += records.length;
    resource.pages += parents.length ? 1 : 0;
    for (const message of problems)
      state.errors.push({ at: new Date(nowOf(deps)).toISOString(), step: step.label, message });
    const last = parents.at(-1);
    return parents.length < DEPENDENT_CHUNK || !last
      ? { advance: true }
      : { advance: false, cursor: String(last.rid) };
  };
}

type FileRow = {
  rid: number;
  source_id: string;
  source_jwt: string | null;
  media_type: string | null;
  raw_json: string | null;
};

async function prepareFiles(
  deps: ImportJobDeps,
  client: FreshBooksClient,
  row: JobRow,
): Promise<Commit> {
  const { sqlite, storage } = deps;
  const identity = identityOf(row);
  const logoId = logoFileSourceId(identity);
  const pendingWhere = `storage_status != 'downloaded' AND ((source_id LIKE 'expense-attachment:%' AND source_jwt IS NOT NULL AND source_jwt != '') OR source_id = ?)`;
  const afterRowid = Number(row.cursor ?? 0);
  const files = sqlite
    .prepare(
      `SELECT rowid AS rid, source_id, source_jwt, media_type, raw_json FROM files WHERE rowid > ? AND ${pendingWhere} ORDER BY rowid LIMIT ?`,
    )
    .all(afterRowid, logoId, FILE_CHUNK) as FileRow[];
  const total =
    row.cursor === null
      ? (
          sqlite.prepare(`SELECT count(*) AS n FROM files WHERE ${pendingWhere}`).get(logoId) as {
            n: number;
          }
        ).n
      : null;

  const downloaded: Array<{
    sourceId: string;
    key: string;
    sha256: string;
    byteLength: number;
    mediaType: string;
  }> = [];
  const failed: Array<{ sourceId: string; message: string }> = [];
  for (const file of files) {
    const isLogo = file.source_id === logoId;
    const jwt = isLogo ? logoJwt(file.raw_json) : file.source_jwt;
    if (!jwt) {
      failed.push({
        sourceId: file.source_id,
        message: "FreshBooks did not give a download link for this file.",
      });
      continue;
    }
    const hosts = deps.hosts ?? FRESHBOOKS_HOSTS;
    const url = `${isLogo ? hosts.imageUrl : hosts.attachmentUrl}/${jwt}`;
    try {
      const { bytes, contentType } = await client.download(url, {
        maxBytes: MAX_FILE_BYTES,
        tooLarge: `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`,
      });
      if (bytes.byteLength === 0) throw new Error("FreshBooks returned an empty file.");
      if (bytes.byteLength > MAX_FILE_BYTES)
        throw new Error(`The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
      const mediaType =
        sniffMediaType(bytes) ?? contentType ?? file.media_type ?? "application/octet-stream";
      const ext = ALLOWED_UPLOAD_TYPES[mediaType] ?? ".bin";
      const idPart = isLogo
        ? `logo-${safeKeyPart(identity.businessSourceId)}`
        : `expense-attachment-${safeKeyPart(file.source_id.slice("expense-attachment:".length))}`;
      const key = `blobs/${idPart}${ext}`;
      await storage.put(key, bytes, mediaType);
      downloaded.push({
        sourceId: file.source_id,
        key,
        sha256: await sha256Hex(bytes),
        byteLength: bytes.byteLength,
        mediaType,
      });
    } catch (error) {
      if (error instanceof FreshBooksApiError && (error.retryable || error.status === 401))
        throw error;
      // Without R2 the file is written to the database.
      if (isDailyLimitError(error)) throw error;
      failed.push({ sourceId: file.source_id, message: errorMessage(error) });
    }
  }

  return (state) => {
    if (total !== null) state.progress.files.total = total;
    const update = sqlite.prepare(
      `UPDATE files SET local_path = ?, sha256 = ?, byte_length = ?, media_type = ?, storage_status = 'downloaded', downloaded_at = ?
       WHERE source_id = ?`,
    );
    const at = new Date(nowOf(deps)).toISOString();
    for (const file of downloaded)
      update.run(file.key, file.sha256, file.byteLength, file.mediaType, at, file.sourceId);
    state.progress.files.downloaded += downloaded.length;
    state.progress.files.failed += failed.length;
    for (const f of failed)
      state.errors.push({ at, step: "Receipts and logo", message: `${f.sourceId}: ${f.message}` });
    const last = files.at(-1);
    return files.length < FILE_CHUNK || !last
      ? { advance: true }
      : { advance: false, cursor: String(last.rid) };
  };
}

/** Lists records that were not imported (or kept), with why and a few of their ids. */
function noteNotImported(
  state: StepState,
  resource: ResourceProgress,
  at: string,
  reason: NotImported["reason"],
  ids: string[],
  message: string,
  detail = message,
) {
  if (!ids.length) return;
  const list = (resource.notImported ??= []);
  let entry = list.find((n) => n.reason === reason && n.message === message);
  if (!entry) {
    entry = { reason, message, count: 0, ids: [] };
    list.push(entry);
  }
  entry.count += ids.length;
  for (const id of ids) if (entry.ids.length < MAX_EXAMPLE_IDS) entry.ids.push(id);
  state.errors.push({
    at,
    step: resource.label,
    message: `${detail}: ${ids.slice(0, MAX_EXAMPLE_IDS).join(", ")}${ids.length > MAX_EXAMPLE_IDS ? ", …" : ""}`,
  });
}

/** Adds a batch's counts to a resource, and reports the records it did not import and why. */
function addBatch(state: StepState, resource: ResourceProgress, result: BatchResult, at: string) {
  resource.imported += result.imported;
  resource.skipped += result.skipped;
  const note = (reason: NotImported["reason"], ids: string[], message: string, detail = message) =>
    noteNotImported(state, resource, at, reason, ids, message, detail);
  if (result.conflicts.length) {
    resource.conflicts = (resource.conflicts ?? 0) + result.conflicts.length;
    note(
      "conflict",
      result.conflicts,
      "A record created in BosBooks already uses the same id, so it was kept.",
      "Not imported, because records created in BosBooks already use these ids",
    );
  }
  if (result.locked?.length) {
    resource.locked = (resource.locked ?? 0) + result.locked.length;
    note(
      "locked",
      result.locked,
      "Dated on or before the lock date (Settings → Accounting), so the closed period was left unchanged.",
      "Not imported, because they would change the books on or before the lock date",
    );
  }
  if (result.matchedHere?.length) {
    resource.inUse = (resource.inUse ?? 0) + result.matchedHere.length;
    note(
      "in_use",
      result.matchedHere,
      "Kept to preserve a match between several bank transactions and one record in BosBooks.",
    );
  }
  if (result.issuedHere?.length) {
    resource.inUse = (resource.inUse ?? 0) + result.issuedHere.length;
    note(
      "in_use",
      result.issuedHere,
      "Already made invoices in BosBooks, so the template, its schedule and its count were left as they are here.",
    );
  }
  for (const failure of result.failed ?? []) {
    resource.failed = (resource.failed ?? 0) + 1;
    note("failed", [failure.id], `Could not be saved: ${failure.message}`);
  }
  for (const clash of result.sameNumber ?? []) {
    const entry = (resource.sameNumber ??= { count: 0, items: [] });
    entry.count += 1;
    if (entry.items.length < MAX_EXAMPLE_IDS) entry.items.push(clash);
    state.errors.push({ at, step: resource.label, message: sameNumberMessage(resource.id, clash) });
  }
}

function skipResource(step: Step, error: unknown): Commit {
  return (state) => {
    const resource = state.progress.resources.find((r) => r.id === step.id);
    const message = errorMessage(error);
    if (resource) Object.assign(resource, { status: "skipped", error: message });
    state.errors.push({
      at: new Date().toISOString(),
      step: step.label,
      message: `Skipped: ${message}`,
    });
    return { advance: true };
  };
}

/** A FreshBooks refusal that retrying won't fix (403 scope, 404, 400): skip, like the CLI export. */
function isSkippable(error: unknown): boolean {
  return (
    error instanceof FreshBooksApiError &&
    !error.retryable &&
    error.status !== 401 &&
    error.status >= 400 &&
    error.status < 500
  );
}

/**
 * The alarm that would run the job was refused (on Start or Retry, after a run, or after a restart,
 * which forgets `unsavedStopOf`): at the write limit the job stops with the message instead of looking like it is
 * still importing.
 */
export function handleAlarmRefused(deps: ImportJobDeps, error: unknown): void {
  const row = activeRow(deps.sqlite);
  const step = row && IMPORT_STEPS[row.step_index];
  if (!step || !isDailyLimitError(error)) throw error;
  handleFailure(deps, row.id, step, error);
}

function handleFailure(
  deps: ImportJobDeps,
  jobId: string,
  step: Step,
  error: unknown,
): { nextRunAt: number | null } {
  const { sqlite } = deps;
  const row = latestRow(sqlite);
  if (!row || row.id !== jobId || !ACTIVE_STATUSES.includes(row.status))
    return { nextRunAt: pendingAlarmAt(sqlite, nowOf(deps)) };
  const now = nowOf(deps);
  const iso = new Date(now).toISOString();
  const message = isDailyLimitError(error) ? IMPORT_LIMIT_MESSAGE : errorMessage(error);
  const errors = parseJson<JobError[]>(row.errors_json, []);
  errors.push({ at: iso, step: step.label, message });
  const attempts = row.attempts + 1;
  const retryable = error instanceof FreshBooksApiError && error.retryable;
  if (retryable && attempts < MAX_ATTEMPTS) {
    const wait = Math.max(
      (error as FreshBooksApiError).retryAfterMs ?? 0,
      attempts > 1 ? backoffMs(attempts) : 0,
    );
    const nextRunAt = now + wait;
    try {
      sqlite
        .prepare(
          "UPDATE freshbooks_import_jobs SET status = 'waiting', attempts = ?, next_run_at = ?, last_error = ?, errors_json = ?, updated_at = ? WHERE id = ?",
        )
        .run(
          attempts,
          nextRunAt,
          message,
          JSON.stringify(errors.slice(-MAX_STORED_ERRORS)),
          iso,
          jobId,
        );
    } catch (saveError) {
      return handleFailure(deps, jobId, step, saveError);
    }
    return { nextRunAt };
  }
  if (
    !(error instanceof FreshBooksApiError) &&
    !(error instanceof ImportJobError) &&
    !(error instanceof CredentialsUnavailableError)
  ) {
    console.error("FreshBooks import step failed", error);
  }
  const errorsJson = JSON.stringify(errors.slice(-MAX_STORED_ERRORS));
  try {
    sqlite
      .prepare(
        "UPDATE freshbooks_import_jobs SET status = 'failed', attempts = ?, next_run_at = NULL, last_error = ?, errors_json = ?, updated_at = ?, finished_at = ? WHERE id = ?",
      )
      .run(attempts, message, errorsJson, iso, iso, jobId);
  } catch (saveError) {
    if (!isDailyLimitError(saveError)) throw saveError;
    unsavedStopOf(sqlite).row = {
      ...row,
      status: "failed",
      attempts,
      next_run_at: null,
      last_error: message,
      errors_json: errorsJson,
      updated_at: iso,
      finished_at: iso,
    };
  }
  return { nextRunAt: null };
}

function setStatus(deps: ImportJobDeps, jobId: string, status: JobStatus) {
  deps.sqlite
    .prepare(
      "UPDATE freshbooks_import_jobs SET status = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running', 'waiting')",
    )
    .run(status, new Date(nowOf(deps)).toISOString(), jobId);
}

/** Runs before the import is marked completed: at the daily limit it stops, and Retry does this again. */
function runOnCompleted(deps: ImportJobDeps) {
  const part = (what: string, fn: () => void) => {
    try {
      deps.sqlite.transaction(fn)();
    } catch (error) {
      if (isDailyLimitError(error)) throw error;
      console.error(`FreshBooks import: ${what} failed`, error);
    }
  };
  part("merging Uncategorized categories", () => {
    // One Uncategorized Expenses category after every import and re-import (#430): FreshBooks'
    // own is kept; a category that posts elsewhere (or in a locked period) is left alone.
    if (hasUncategorizedDuplicates(deps.sqlite))
      mergeUncategorizedCategories(deps.sqlite, { prefer: importedFromFreshBooks(deps.sqlite) });
  });
  part("post-import step", () => deps.onCompleted?.());
}

function finish(deps: ImportJobDeps, jobId: string, status: JobStatus) {
  const iso = new Date(nowOf(deps)).toISOString();
  deps.sqlite
    .prepare(
      "UPDATE freshbooks_import_jobs SET status = ?, next_run_at = NULL, finished_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(status, iso, iso, jobId);
}

/** The logo URL FreshBooks keeps in invoice presentation settings, from the imported invoices. */
function findImportedLogoSrc(sqlite: SqliteDatabase): string | null {
  const row = sqlite
    .prepare(
      `SELECT json_extract(raw_json, '$.presentation.image_logo_src') AS src FROM source_records
       WHERE endpoint_id = 'invoices' AND json_extract(raw_json, '$.presentation.image_logo_src') IS NOT NULL
         AND json_extract(raw_json, '$.presentation.image_logo_src') != ''
       LIMIT 1`,
    )
    .get() as { src: string } | undefined;
  return row?.src ?? null;
}

function logoJwt(rawJson: string | null): string | null {
  const raw = parseJson<Record<string, unknown> | null>(rawJson, null);
  const src = isRecord(raw) ? stringOrNull(raw.image_logo_src) : null;
  return src?.trim().split("/").pop() || null;
}

/** Ids come from FreshBooks; keep them to a filename-safe alphabet so a key can never leave blobs/. */
function safeKeyPart(id: string): string {
  return id.replaceAll(/[^A-Za-z0-9_-]/g, "_");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.slice(0, 300);
}
