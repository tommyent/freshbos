/**
 * FreshbosDatabaseDO: the single SQLite-backed Durable Object that holds the Freshbos database.
 *
 * - `call(op, input, meta)` is the Workers RPC entry point used by every Start server route
 *   (through `callDb()` in src/server/rpc.ts). Session checks, RBAC and the operation all run here,
 *   in one round trip, against the synchronous SQLite API.
 * - The object has no `fetch` handler: HTTP is only ever served by the Start routes in the Worker.
 * - `alarm()` runs background work via `runScheduledWork()` (src/server/runtime/scheduled-work.ts):
 *   in-app FreshBooks import, AI categorization, recurring invoices and expenses, retainers,
 *   reminders and late fees, automatic billing retries, daily bank refresh, notification emails,
 *   push notifications and outbound webhook deliveries.
 * - Start-up saves a restore point (a point-in-time recovery bookmark) before it runs pending
 *   migrations (src/server/backups/restore-points.ts). If start-up throws, the object serves only
 *   recovery mode (src/server/backups/recovery.ts): every op answers 503 and /recovery can restore
 *   the database to before the update.
 */
import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import { createWorkerSqliteDatabase, ensureWorkerSchema } from "../../db/d1-adapter";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { schemaStatus } from "../../db/migrations";
import { APP_NAME } from "../../shared/app-info";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { configureAiBinding } from "../ai/decider";
import type { WorkersAiBinding } from "../ai/decider";
import { createServices, prepareDatabase } from "../app-context";
import type { AppServices } from "../app-context";
import { handleAuthRequest } from "../auth/handler";
import type { SerializedRequest, SerializedResponse } from "../auth/handler";
import {
  enterRecovery,
  handleRecovery,
  holdApplies,
  r2HoldStore,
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
} from "../backups/restore-points";
import type { PitrStorage, RestoreCarry } from "../backups/restore-points";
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
import type { EmailBinding, SmtpConnector } from "../services/email-service";
import { createFileStorage } from "../storage/sqlite-file-storage";
import { loadRuntimeConfig } from "./env";
import type { RuntimeConfig, WorkerEnv } from "./env";
import {
  aiPendingAt,
  mutationPendingAlarmAt,
  notifyPendingAlarmAt,
  runScheduledWork,
  startupPendingAlarmAt,
} from "./scheduled-work";

export class FreshbosDatabaseDO extends DurableObject<WorkerEnv> {
  private db!: DatabaseClient;
  private sqlite: SqliteDatabase | null = null;
  private readonly config: RuntimeConfig;
  private services!: AppServices;
  /** Set when start-up failed (or a restore holds this version back): recovery mode only. */
  private recovery: RecoveryState | null = null;
  private readonly hold: HoldStore | null;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.config = loadRuntimeConfig(env);

    // Process-wide runtime settings (this isolate only ever hosts this one object).
    configureSecretKey(this.config.settingsEncryptionKey);
    configureEmailRuntime({ runtime: "worker", env: this.config.vars });
    configureSmtpConnector(connect as unknown as SmtpConnector);
    configureEmailBinding((env as { EMAIL?: unknown }).EMAIL as EmailBinding | undefined);
    configureAiBinding((env as { AI?: unknown }).AI as WorkersAiBinding | undefined);
    // Local development (workerd) hands out bookmarks but can't restore them: no restore points there.
    configurePitr(
      this.config.runtimeEnv.production ? (ctx.storage as unknown as Partial<PitrStorage>) : null,
    );
    this.hold = r2HoldStore((env as { FILES?: R2Bucket }).FILES);

    // No request is delivered until start-up has finished (it awaits the restore point bookmark).
    void ctx.blockConcurrencyWhile(() => this.start());
  }

  /** Opens the database, saves a restore point and migrates, then starts the services. Never throws. */
  private async start(): Promise<void> {
    try {
      const database = createWorkerSqliteDatabase(this.ctx.storage);
      this.db = database.db;
      this.sqlite = database.sqlite;
      ensureRestorePointsTable(this.sqlite);
      if (schemaStatus(this.sqlite).pending.length) {
        // A restore from /recovery holds this version back from migrating the restored data again.
        const hold = await this.hold?.get().catch(() => null);
        if (holdApplies(hold ?? null, { appVersion: APP_VERSION, commit: APP_COMMIT })) {
          this.recovery = enterRecovery(this.sqlite, null, {
            appVersion: APP_VERSION,
            setupToken: this.config.runtimeEnv.setupToken,
            held: true,
          });
          return;
        }
        await createUpdateRestorePoint(this.sqlite, APP_VERSION);
      }
      ensureWorkerSchema(this.sqlite);
      // Every migration ran: the update is done. Recovery never offers its restore point for a
      // later start-up failure, which isn't the update's.
      markUpdateCompleted(this.sqlite);
      this.startServices();
    } catch (err) {
      this.recovery = enterRecovery(this.sqlite, err, {
        appVersion: APP_VERSION,
        setupToken: this.config.runtimeEnv.setupToken,
      });
    }
  }

  private startServices(): void {
    const sqlite = this.sqlite!;
    prepareDatabase({ db: this.db, sqlite, env: this.config.runtimeEnv });
    if (!isEncryptionEnabled() && this.config.runtimeEnv.production) {
      console.warn(
        `[${APP_NAME}] SETTINGS_ENCRYPTION_KEY is not set: secrets saved in Settings (SMTP password, API keys) are stored unencrypted.`,
      );
    }
    if (this.config.runtimeEnv.production && !this.config.runtimeEnv.appUrl) {
      console.warn(
        `[${APP_NAME}] APP_URL is not set. Password-reset and invite emails, share links and Stripe redirects need it.`,
      );
    }

    this.services = createServices({
      db: this.db,
      sqlite,
      storage: createFileStorage((this.env as { FILES?: R2Bucket }).FILES, sqlite),
      env: this.config.runtimeEnv,
      scheduleAlarm: (atMs) => this.scheduleAlarm(atMs),
      defer: (task) => this.ctx.waitUntil(task),
    });
    prepareSetupCode(this.services);

    // Resume background work after a restart or deploy: re-arm the alarm if a job is still active.
    const pending = startupPendingAlarmAt(this.db, sqlite);
    if (pending !== null) this.ctx.waitUntil(this.scheduleAlarm(pending));
  }

  /** Sets the alarm to `atMs` unless one is already set to fire sooner. */
  private async scheduleAlarm(atMs: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > atMs) await this.ctx.storage.setAlarm(atMs);
  }

  /** Durable Object alarm: one step of every background job, then re-arm for whichever is next. */
  async alarm(): Promise<void> {
    if (this.recovery) return;
    const next = await runScheduledWork({
      db: this.db,
      sqlite: this.sqlite!,
      services: this.services,
    });
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** Workers RPC: run one registered op. Never throws; errors come back as `{ ok: false, status }`. */
  async call(op: string, input: unknown, meta: RequestMeta): Promise<OpResult> {
    if (this.recovery) return recoveryOpResult();
    const result = await executeOp(
      {
        services: this.services,
        adminToken: this.config.adminSeedToken,
        databaseSize: () => this.ctx.storage.sql.databaseSize,
      },
      op,
      input,
      meta,
    );
    // A change may have added uncategorized expenses, moved a recurring/reminder/retry date, or
    // updated a bank connection: wake the background alarm if work is due.
    if (result.ok && meta.method !== "GET") {
      const next = mutationPendingAlarmAt(this.db, this.sqlite!);
      if (next !== null) await this.scheduleAlarm(next);
    }
    // Any call can queue a notification email or webhook delivery: send it soon.
    const notifyAt = notifyPendingAlarmAt(this.db, this.sqlite!);
    if (notifyAt !== null) await this.scheduleAlarm(notifyAt);
    return result;
  }

  /** Better Auth (/api/auth/*, OAuth discovery): runs against this object's database. */
  async auth(request: SerializedRequest): Promise<SerializedResponse> {
    if (this.recovery)
      return {
        status: 503,
        headers: [["content-type", "application/json; charset=utf-8"]],
        body: JSON.stringify({ ok: false, recovery: true, error: RECOVERY_MESSAGE }),
      };
    return handleAuthRequest(this.services, request);
  }

  /**
   * Workers RPC from the Worker's `email()` handler (src/server/receipts/email-handler.ts): a receipt
   * emailed in by a team member becomes a draft expense or an upload.
   */
  async receiveReceiptEmail(email: InboundReceiptEmail): Promise<IngestResult> {
    if (this.recovery) return { ok: false, reason: RECOVERY_MESSAGE };
    const result = await ingestReceiptEmail(this.services, email);
    // New expenses may be uncategorized: wake the background categorizer if it is on.
    if (result.ok && result.expenses.length) {
      const next = aiPendingAt(this.db, this.sqlite!);
      if (next !== null) await this.scheduleAlarm(next);
    }
    return result;
  }

  /** Workers RPC for /api/recovery (src/routes/api/recovery.ts): GET with no input, POST with input. */
  async recoveryRequest(
    input: RecoveryInput | null,
    meta: Pick<RequestMeta, "clientIp">,
  ): Promise<RecoveryResponse> {
    return handleRecovery(this.recovery, input, {
      sqlite: this.sqlite,
      clientIp: meta.clientIp,
      setupToken: this.config.runtimeEnv.setupToken,
      hold: this.hold,
      current: { appVersion: APP_VERSION, commit: APP_COMMIT },
    });
  }

  /**
   * Workers RPC: restarts the object, which applies a restore set with
   * `onNextSessionRestoreBookmark`. Only called by routes after an op allowed it. The call itself
   * rejects (the object is gone); the caller ignores that.
   */
  async restart(): Promise<void> {
    this.ctx.abort("Restarting to restore the database");
  }

  /** Workers RPC, on the restarted object: puts back the restore points list and logs the restore. */
  async afterRestore(carry: RestoreCarry): Promise<void> {
    if (!this.sqlite) return;
    applyRestoreCarry(this.sqlite, carry, this.recovery ? undefined : this.services.recordEvent);
  }
}
