/**
 * Node / Docker backend: the in-process equivalent of `FreshbosDatabaseDO` for self-hosted VPS
 * deployments. Uses better-sqlite3 on a file in a volume, disk-backed file storage (with SQLite
 * fallback for databases restored from no-R2 Cloudflare installs), Node `net`/`tls` SMTP sockets,
 * and a `setTimeout`-based scheduler for all background work.
 */
import path from "node:path";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { ensureWorkerSchema } from "../../db/d1-adapter";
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
  RECOVERY_MESSAGE,
  recoveryOpResult,
} from "../backups/recovery";
import type { RecoveryInput, RecoveryResponse, RecoveryState } from "../backups/recovery";
import {
  applyRestoreCarry,
  configurePitr,
  ensureRestorePointsTable,
  markUpdateCompleted,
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
import { createNodeSmtpConnector } from "./node-smtp";
import {
  aiPendingAt,
  mutationPendingAlarmAt,
  notifyPendingAlarmAt,
  runScheduledWork,
  startupPendingAlarmAt,
} from "./scheduled-work";

/** Cap single setTimeout delays so values never overflow Node's 32-bit timer limit (~24.8 days). */
const MAX_TIMER_MS = 6 * 60 * 60 * 1000;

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
};

export interface NodeBackend {
  readonly config: RuntimeConfig;
  readonly databaseUrl: string;
  readonly filesDir: string;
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
  close(): void;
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

  configureSecretKey(config.settingsEncryptionKey);
  configureEmailRuntime({ runtime: "node", env: config.vars });
  configureSmtpConnector(options.smtpConnector ?? createNodeSmtpConnector());
  configureEmailBinding(null);
  configureAiBinding(null);
  configurePitr(null);

  let db!: DatabaseClient;
  let sqlite: SqliteDatabase | null = null;
  let services!: AppServices;
  let recovery: RecoveryState | null = null;
  let closed = false;

  let alarmTimer: ReturnType<typeof setTimeout> | null = null;
  let alarmScheduledAt: number | null = null;
  let alarmRunning = false;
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
    try {
      const next = await runScheduledWork({ db, sqlite, services });
      if (next !== null) {
        pendingRescheduleAt =
          pendingRescheduleAt === null ? next : Math.min(pendingRescheduleAt, next);
      }
    } catch (err) {
      console.error(`[${APP_NAME}] Scheduled background work failed`, err);
    } finally {
      alarmRunning = false;
      const next = pendingRescheduleAt;
      pendingRescheduleAt = null;
      if (next !== null && !closed && !recovery) scheduleAlarm(next);
    }
  };

  try {
    const database = createDatabase(databaseUrl, { migrate: false });
    db = database.db;
    sqlite = database.sqlite;
    ensureRestorePointsTable(sqlite);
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

  return {
    config,
    databaseUrl,
    filesDir,

    async call(op, input, meta) {
      if (recovery) return recoveryOpResult();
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
      if (recovery) return { ok: false, reason: RECOVERY_MESSAGE };
      const result = await ingestReceiptEmail(services, email);
      if (result.ok && result.expenses.length && sqlite) {
        const next = aiPendingAt(db, sqlite);
        if (next !== null) scheduleAlarm(next);
      }
      return result;
    },

    async recoveryRequest(input, meta) {
      return handleRecovery(recovery, input, {
        sqlite,
        clientIp: meta.clientIp,
        setupToken: config.runtimeEnv.setupToken,
        hold: null,
        current: { appVersion: APP_VERSION, commit: APP_COMMIT },
      });
    },

    async restart() {
      // No Durable Object isolate to abort in Node; PITR is not used here.
    },

    async afterRestore(carry) {
      if (!sqlite) return;
      applyRestoreCarry(sqlite, carry, recovery ? undefined : services.recordEvent);
    },

    async runAlarmNow() {
      await runAlarm();
    },

    close() {
      if (closed) return;
      closed = true;
      clearAlarmTimer();
      sqlite?.close();
    },
  };
}
