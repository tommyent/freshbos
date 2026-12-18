/**
 * Node / Docker backend: the in-process equivalent of `FreshbosDatabaseDO` for self-hosted VPS
 * deployments. Uses better-sqlite3 on a file in a volume, disk-backed file storage (with SQLite
 * fallback for databases restored from no-R2 Cloudflare installs), Node `net`/`tls` SMTP sockets,
 * sibling SQLite snapshot restore points, and a `setTimeout`-based scheduler for background work.
 */
import path from "node:path";
import type Database from "better-sqlite3";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { ensureWorkerSchema } from "../../db/d1-adapter";
import { schemaStatus } from "../../db/migrations";
import { createDatabase } from "../../db/node-sqlite";
import { APP_NAME } from "../../shared/app-info";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { configureAiBinding } from "../ai/decider";
import { createServices, prepareDatabase } from "../app-context";
import type { AppServices } from "../app-context";
import { handleAuthRequest } from "../auth/handler";
import type { SerializedRequest, SerializedResponse } from "../auth/handler";
import {
  enterRecovery,
  handleRecovery,
  holdApplies,
  RECOVERY_MESSAGE,
  recoveryOpResult,
} from "../backups/recovery";
import type {
  HoldStore,
  RecoveryInput,
  RecoveryResponse,
  RecoveryState,
} from "../backups/recovery";
import {
  applyRestoreCarry,
  configurePitr,
  createUpdateRestorePoint,
  ensureRestorePointsTable,
  markUpdateCompleted,
  RestoreApplyError,
} from "../backups/restore-points";
import type { RestoreCarry } from "../backups/restore-points";
import { executeOp } from "../ops/execute";
import { prepareSetupCode } from "../ops/setup";
import type { OpResult, RequestMeta } from "../ops/types";
import { ingestReceiptEmail } from "../receipts/inbox";
import type { InboundReceiptEmail, IngestResult } from "../receipts/types";
import { configureSecretKey, isEncryptionEnabled } from "../security/secret-box";
import {
  configureEmailBinding,
  configureEmailRuntime,
  configureSmtpConnector,
} from "../services/email-service";
import type { SmtpConnector } from "../services/email-service";
import { createNodeFileStorage } from "../storage/disk-file-storage";
import { loadRuntimeConfig } from "./env";
import type { RuntimeConfig } from "./env";
import {
  applySnapshotFile,
  createNodeFilePitr,
  createNodeHoldStore,
  InvalidPendingRestoreError,
  pruneRestorePoints,
  RestoreAlreadyPendingError,
} from "./node-restore-points";
import type { NodeFilePitr } from "./node-restore-points";
import { createNodeSmtpConnector } from "./node-smtp";
import {
  aiPendingAt,
  mutationPendingAlarmAt,
  notifyPendingAlarmAt,
  runScheduledWork,
  startupPendingAlarmAt,
} from "./scheduled-work";
import type { ScheduledWorkDeps } from "./scheduled-work";

/** Cap single setTimeout delays so values never overflow Node's 32-bit timer limit (~24.8 days). */
const MAX_TIMER_MS = 6 * 60 * 60 * 1000;
/** Retry delay when a scheduled background step throws without returning a next run time. */
const ALARM_RETRY_DELAY_MS = 5 * 60 * 1000;

export type NodeStoragePaths = {
  databaseUrl: string;
  filesDir: string;
};

/**
 * Resolves where the Node server stores its SQLite database and uploaded files.
 *
 * Precedence:
 * - `DATABASE_URL` overrides the SQLite path; otherwise `<FRESHBOS_DATA_DIR || ./data>/freshbos.sqlite`.
 * - `FRESHBOS_FILES_DIR` overrides the uploads folder; otherwise `<FRESHBOS_DATA_DIR>/files`, or
 *   `<dirname(DATABASE_URL)>/files` when `DATABASE_URL` points to a file, else `./data/files`.
 */
export function resolveNodeStoragePaths(env: Record<string, string | undefined>): NodeStoragePaths {
  const dataDir = env.FRESHBOS_DATA_DIR?.trim() || undefined;
  const rawDb = env.DATABASE_URL?.trim() || undefined;
  const databaseUrl = rawDb ?? path.join(dataDir ?? "./data", "freshbos.sqlite");

  const rawFilesDir = env.FRESHBOS_FILES_DIR?.trim() || undefined;
  let filesDir: string;
  if (rawFilesDir) {
    filesDir = rawFilesDir;
  } else if (dataDir) {
    filesDir = path.join(dataDir, "files");
  } else {
    const dbFile = databaseUrl.replace(/^file:/, "");
    filesDir = dbFile !== ":memory:" ? path.join(path.dirname(dbFile), "files") : "./data/files";
  }

  return { databaseUrl, filesDir };
}

function sqliteDatabaseSize(sqlite: SqliteDatabase): number {
  try {
    const pageCount = Number(sqlite.pragma("page_count", { simple: true }) ?? 0);
    const pageSize = Number(sqlite.pragma("page_size", { simple: true }) ?? 0);
    return Number.isFinite(pageCount * pageSize) ? pageCount * pageSize : 0;
  } catch {
    return 0;
  }
}

export type NodeBackendOptions = {
  env?: Record<string, string | undefined>;
  databaseUrl?: string;
  filesDir?: string;
  smtpConnector?: SmtpConnector;
  scheduledWork?: (deps: ScheduledWorkDeps) => Promise<number | null>;
  retryDelayMs?: number;
};

export interface NodeBackend {
  readonly config: RuntimeConfig;
  readonly databaseUrl: string;
  readonly filesDir: string;
  readonly ready: Promise<void>;
  call(op: string, input: unknown, meta: RequestMeta): Promise<OpResult>;
  auth(request: SerializedRequest): Promise<SerializedResponse>;
  receiveReceiptEmail(email: InboundReceiptEmail): Promise<IngestResult>;
  recoveryRequest(
    input: RecoveryInput | null,
    meta: Pick<RequestMeta, "clientIp">,
  ): Promise<RecoveryResponse>;
  restart(): Promise<void>;
  afterRestore(carry: RestoreCarry): Promise<void>;
  runAlarmNow(): Promise<void>;
  close(): Promise<void>;
}

export function createNodeBackend(options: NodeBackendOptions = {}): NodeBackend {
  const rawEnv: Record<string, unknown> = {
    ...(options.env ?? process.env),
    __FRESHBOS_RUNTIME__: "node",
  };
  const config = loadRuntimeConfig(rawEnv, { runtime: "node" });
  const resolved = resolveNodeStoragePaths(
    (options.env ?? process.env) as Record<string, string | undefined>,
  );
  const databaseUrl = options.databaseUrl ?? resolved.databaseUrl;
  const filesDir = options.filesDir ?? resolved.filesDir;
  const dbFile = databaseUrl.replace(/^file:/, "");
  const isFileBacked = dbFile !== ":memory:";

  configureSecretKey(config.settingsEncryptionKey);
  configureEmailRuntime({ runtime: "node", env: config.vars });
  configureSmtpConnector(options.smtpConnector ?? createNodeSmtpConnector());
  configureEmailBinding(null);
  configureAiBinding(null);

  let db!: DatabaseClient;
  let sqlite: Database.Database | null = null;
  let services!: AppServices;
  let recovery: RecoveryState | null = null;
  let closed = false;

  const hold: HoldStore | null = isFileBacked ? createNodeHoldStore(dbFile) : null;
  const filePitr: NodeFilePitr | null = isFileBacked
    ? createNodeFilePitr(dbFile, () => sqlite)
    : null;
  const recoveryHold: HoldStore | null = hold
    ? {
        get: () => hold.get(),
        put: (h) => hold.put(h),
        async delete() {
          // Don't delete another in-flight restore's hold if a pending restore marker is active.
          if (await filePitr?.hasPendingRestore()) return;
          await hold.delete();
        },
      }
    : null;
  configurePitr(filePitr?.storage ?? null);

  const runWork = options.scheduledWork ?? runScheduledWork;
  const retryDelayMs = options.retryDelayMs ?? ALARM_RETRY_DELAY_MS;

  let alarmTimer: ReturnType<typeof setTimeout> | null = null;
  let alarmScheduledAt: number | null = null;
  let alarmRunning = false;
  let alarmPromise: Promise<void> | null = null;
  let pendingRescheduleAt: number | null = null;

  const clearAlarmTimer = () => {
    if (alarmTimer) {
      clearTimeout(alarmTimer);
      alarmTimer = null;
    }
    alarmScheduledAt = null;
  };

  const scheduleAlarm = (atMs: number) => {
    if (closed || recovery) return;
    if (alarmRunning) {
      pendingRescheduleAt =
        pendingRescheduleAt === null ? atMs : Math.min(pendingRescheduleAt, atMs);
      return;
    }
    if (alarmScheduledAt !== null && alarmScheduledAt <= atMs) return;
    clearAlarmTimer();
    alarmScheduledAt = atMs;
    const delay = Math.min(Math.max(0, atMs - Date.now()), MAX_TIMER_MS);
    alarmTimer = setTimeout(() => {
      alarmTimer = null;
      const targetAt = alarmScheduledAt;
      alarmScheduledAt = null;
      if (closed || recovery) return;
      if (targetAt !== null && Date.now() + 100 < targetAt) {
        scheduleAlarm(targetAt);
        return;
      }
      void runAlarm();
    }, delay);
    alarmTimer.unref?.();
  };

  const runAlarm = async (): Promise<void> => {
    if (closed || recovery || alarmRunning || !sqlite) return;
    alarmRunning = true;
    const task = (async () => {
      try {
        const next = await runWork({ db, sqlite, services });
        if (next !== null) {
          pendingRescheduleAt =
            pendingRescheduleAt === null ? next : Math.min(pendingRescheduleAt, next);
        }
      } catch (err) {
        console.error(`[${APP_NAME}] Scheduled background work failed`, err);
        const retryAt = Date.now() + retryDelayMs;
        pendingRescheduleAt =
          pendingRescheduleAt === null ? retryAt : Math.min(pendingRescheduleAt, retryAt);
      } finally {
        alarmRunning = false;
        alarmPromise = null;
        const next = pendingRescheduleAt;
        pendingRescheduleAt = null;
        if (next !== null && !closed && !recovery) scheduleAlarm(next);
      }
    })();
    alarmPromise = task;
    await task;
  };

  const start = async (opts?: { isRestart?: boolean }): Promise<Error | null> => {
    recovery = null;
    let swapError: Error | null = null;
    if (isFileBacked && filePitr) {
      let pendingSnapshot: string | null = null;
      try {
        pendingSnapshot = await filePitr.readPendingRestore();
      } catch (err) {
        if (err instanceof InvalidPendingRestoreError) {
          console.warn(`[${APP_NAME}] Removing invalid pending-restore marker: ${err.message}`);
          await filePitr.clearPendingRestore().catch(() => {});
          await hold?.delete().catch(() => {});
          if (opts?.isRestart) swapError = err;
        } else {
          swapError = err instanceof Error ? err : new Error(String(err));
        }
      }
      if (pendingSnapshot) {
        try {
          await applySnapshotFile(dbFile, pendingSnapshot);
          await filePitr.clearPendingRestore();
        } catch (err) {
          swapError = err instanceof Error ? err : new Error(String(err));
        }
      }
      if (swapError && !(swapError instanceof InvalidPendingRestoreError)) {
        console.error(`[${APP_NAME}] Applying restore point snapshot failed`, swapError);
        await filePitr.clearPendingRestore().catch(() => {});
        await hold?.delete().catch(() => {});
      }
    }

    try {
      const database = createDatabase(databaseUrl, { migrate: false });
      db = database.db;
      sqlite = database.sqlite;
      ensureRestorePointsTable(sqlite);
      // Prune snapshots older than PITR_WINDOW_MS and stray .tmp files on process startup.
      if (isFileBacked && !opts?.isRestart) {
        await pruneRestorePoints(dbFile);
      }

      if (schemaStatus(sqlite).pending.length) {
        // A restore from /recovery holds this version back from migrating the restored data again.
        const activeHold = await hold?.get().catch(() => null);
        if (holdApplies(activeHold ?? null, { appVersion: APP_VERSION, commit: APP_COMMIT })) {
          recovery = enterRecovery(sqlite, null, {
            appVersion: APP_VERSION,
            setupToken: config.runtimeEnv.setupToken,
            held: true,
          });
          return swapError;
        }
        await createUpdateRestorePoint(sqlite, APP_VERSION);
      }
      if (closed) return swapError;

      ensureWorkerSchema(sqlite);
      markUpdateCompleted(sqlite);

      prepareDatabase({ db, sqlite, env: config.runtimeEnv });
      if (!isEncryptionEnabled() && config.runtimeEnv.production) {
        console.warn(
          `[${APP_NAME}] SETTINGS_ENCRYPTION_KEY is not set: secrets saved in Settings (SMTP password, API keys) are stored unencrypted.`,
        );
      }
      if (config.runtimeEnv.production && !config.runtimeEnv.appUrl) {
        console.warn(
          `[${APP_NAME}] APP_URL is not set. Password-reset and invite emails, share links and Stripe redirects need it.`,
        );
      }

      services = createServices({
        db,
        sqlite,
        storage: createNodeFileStorage(filesDir, sqlite),
        env: config.runtimeEnv,
        scheduleAlarm: (atMs) => scheduleAlarm(atMs),
        defer: (task) => {
          void Promise.resolve(task).catch((err) => {
            console.error(`[${APP_NAME}] Background task failed`, err);
          });
        },
      });
      prepareSetupCode(services);

      const pending = startupPendingAlarmAt(db, sqlite);
      if (pending !== null) scheduleAlarm(pending);
    } catch (err) {
      recovery = enterRecovery(sqlite, err, {
        appVersion: APP_VERSION,
        setupToken: config.runtimeEnv.setupToken,
      });
    }
    return swapError;
  };

  let ready: Promise<void> = start().then(() => undefined);
  let restartInFlight: Promise<void> | null = null;

  return {
    config,
    databaseUrl,
    filesDir,
    get ready() {
      return ready;
    },

    async call(op, input, meta) {
      await ready;
      if (recovery) {
        // Keep /api/health returning 200 while the process is up so Docker/Caddy stays reachable
        // and operators can open /recovery to inspect the error or restore a snapshot.
        if (op === "system.health") {
          return {
            ok: true,
            status: 200,
            data: {
              ok: true,
              recovery: true,
              runtime: "node",
              version: APP_VERSION,
              commit: APP_COMMIT,
            },
            headers: [],
          };
        }
        return recoveryOpResult();
      }
      const result = await executeOp(
        {
          services,
          adminToken: config.adminSeedToken,
          databaseSize: () => (sqlite ? sqliteDatabaseSize(sqlite) : 0),
        },
        op,
        input,
        meta,
      );
      if (result.ok && meta.method !== "GET" && sqlite) {
        const next = mutationPendingAlarmAt(db, sqlite);
        if (next !== null) scheduleAlarm(next);
      }
      if (sqlite) {
        const notifyAt = notifyPendingAlarmAt(db, sqlite);
        if (notifyAt !== null) scheduleAlarm(notifyAt);
      }
      return result;
    },

    async auth(request) {
      await ready;
      if (recovery) {
        return {
          status: 503,
          headers: [["content-type", "application/json; charset=utf-8"]],
          body: JSON.stringify({ ok: false, recovery: true, error: RECOVERY_MESSAGE }),
        };
      }
      return handleAuthRequest(services, request);
    },

    async receiveReceiptEmail(email) {
      await ready;
      if (recovery) return { ok: false, reason: RECOVERY_MESSAGE };
      const result = await ingestReceiptEmail(services, email);
      if (result.ok && result.expenses.length && sqlite) {
        const next = aiPendingAt(db, sqlite);
        if (next !== null) scheduleAlarm(next);
      }
      return result;
    },

    async recoveryRequest(input, meta) {
      await ready;
      try {
        return await handleRecovery(recovery, input, {
          sqlite,
          clientIp: meta.clientIp,
          setupToken: config.runtimeEnv.setupToken,
          hold: recoveryHold,
          current: { appVersion: APP_VERSION, commit: APP_COMMIT },
        });
      } catch (err) {
        if (err instanceof RestoreAlreadyPendingError) {
          return { status: 409, body: { ok: false, error: err.message } };
        }
        throw err;
      }
    },

    restart() {
      if (restartInFlight) return restartInFlight;
      const prevReady = ready;
      let releaseReady!: () => void;
      ready = new Promise<void>((resolve) => {
        releaseReady = resolve;
      });
      const run = (async () => {
        try {
          await prevReady.catch(() => {});
          clearAlarmTimer();
          if (alarmPromise) await alarmPromise.catch(() => {});
          if (sqlite) {
            try {
              sqlite.pragma("wal_checkpoint(TRUNCATE)");
            } catch {
              // Best-effort before closing.
            }
            sqlite.close();
            sqlite = null;
          }
          if (closed) return;
          const swapError = await start({ isRestart: true });
          if (swapError) {
            throw new RestoreApplyError(
              `Restoring the database snapshot failed (${swapError.message}). The previous database was reopened.`,
            );
          }
        } finally {
          restartInFlight = null;
          releaseReady();
        }
      })();
      restartInFlight = run;
      return run;
    },

    async afterRestore(carry) {
      await ready;
      if (!sqlite) return;
      applyRestoreCarry(sqlite, carry, recovery ? undefined : services.recordEvent);
    },

    async runAlarmNow() {
      await ready;
      await runAlarm();
    },

    async close() {
      if (closed) return;
      closed = true;
      clearAlarmTimer();
      await ready.catch(() => {});
      if (alarmPromise) await alarmPromise.catch(() => {});
      if (sqlite) {
        try {
          sqlite.pragma("wal_checkpoint(TRUNCATE)");
        } catch {
          // Best-effort before closing.
        }
        sqlite.close();
        sqlite = null;
      }
    },
  };
}
