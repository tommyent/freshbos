/**
 * Settings → Backups → Off-site backups (#911), for the owner only, with a browser session:
 *
 *   GET  /api/backups/offsite          the destination (secrets redacted) and the last results
 *   PUT  /api/backups/offsite          save it; needs the owner's password (and two-factor code),
 *                                      as it decides where a copy of the whole database goes
 *   POST /api/backups/offsite/test     "Test connection" (the form's values; a blank secret uses the
 *                                      saved one, for the saved endpoint, bucket and key only)
 *   POST /api/backups/offsite/run      "Back up now": the alarm runs it right away
 *   GET  /api/backups/offsite/health   the sign-in warning: is the last good backup overdue? When
 *                                      it is, a backup is tried again now.
 *
 * The backup itself runs in the alarm (src/server/offsite/run.ts).
 */
import { z } from "zod";
import { APP_VERSION } from "../../shared/version";
import { createRestorePoint } from "../backups/restore-points";
import { OffsiteStorageError } from "../offsite/destination";
import {
  buildGoogleAuthorizeUrl,
  DEFAULT_GOOGLE_FOLDER_NAME,
  exchangeGoogleCode,
  fetchGoogleDriveAccountEmail,
  findOrCreateGoogleBackupFolder,
  GoogleDriveError,
  googleHosts,
  googleOAuthApp,
} from "../offsite/google-drive";
import {
  collectFilesToRestore,
  listOffsiteBackups,
  restoreOffsiteDatabase,
} from "../offsite/restore";
import {
  destinationFor,
  isConfigured,
  offsiteBackupPendingAt,
  testOffsiteConnection,
} from "../offsite/run";
import { MIN_PASSPHRASE_LENGTH } from "../offsite/encryption";
import {
  consumeOffsiteOAuthState,
  createOffsiteOAuthState,
  disconnectGoogleDrive,
  normalizePrefix,
  patchOffsiteState,
  readOffsiteConfig,
  readOffsiteRestoreStatus,
  readOffsiteState,
  saveGoogleDriveConnection,
  saveOffsiteConfig,
  staleSince,
  startOffsiteFileRestore,
  updateGoogleRefreshToken,
} from "../offsite/store";
import type { OffsiteConfig } from "../offsite/store";
import { perDatabase } from "../runtime/per-database";
import { isEncryptionEnabled } from "../security/secret-box";
import { getPrimaryBusiness } from "../services/auth-service";
import { billingWaitsSince, replacingBooks } from "../backups/sending-log";
import { forgetRestoredCaches } from "./admin-restore";
import { FreshAuthInput, requireFreshAuth, requireOwner } from "./backups";
import { sessionOf } from "./domain-shared";
import { dohResolver, publicHostProblem } from "../webhooks/destination";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const GOOGLE_CALLBACK_PATH = "/api/backups/offsite/google/callback";

/** The OAuth redirect URI registered in Google Cloud: APP_URL, or this request's origin. */
export function googleCallbackUrl(ctx: Pick<OpContext, "env" | "request">): string {
  const base = ctx.env.appUrl ?? new URL(ctx.request.url).origin;
  return `${base.replace(/\/$/, "")}${GOOGLE_CALLBACK_PATH}`;
}

/** An https:// endpoint (http:// only for a local one in development, e.g. MinIO). */
export function checkEndpoint(ctx: OpContext, endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new OpError(400, "The endpoint must be a URL, like https://s3.us-east-1.amazonaws.com");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local && !ctx.env.production))
    throw new OpError(400, "The endpoint must start with https://");
  if (url.username || url.password || url.search || url.hash)
    throw new OpError(400, "The endpoint is the storage address only, with no user or query");
  if (url.pathname !== "/" && url.pathname !== "")
    throw new OpError(
      400,
      "The endpoint is the storage address only: put the bucket and folder in their own fields",
    );
  // A public address, as for webhooks (the local one above is for development only).
  const problem = url.protocol === "http:" ? null : publicHostProblem(url.hostname);
  if (problem) throw new OpError(400, problem.replace("The URL", "The endpoint"));
  return url.origin;
}

export const DestinationFields = {
  endpoint: z.string().trim().min(1, "Enter the endpoint").max(300),
  region: z
    .string()
    .trim()
    .max(64)
    .regex(/^[a-z0-9-]*$/, "The region is like us-east-1, or auto for Cloudflare R2")
    .default("auto"),
  bucket: z
    .string()
    .trim()
    .min(3, "Enter the bucket name")
    .max(63)
    .regex(/^[a-z0-9][a-z0-9.\-_]*[a-z0-9]$/i, "That isn't a bucket name"),
  pathPrefix: z
    .string()
    .trim()
    .max(200)
    .refine((p) => !p.split("/").includes(".."), "The folder can't contain ..")
    .default(""),
  accessKeyId: z.string().trim().min(1, "Enter the access key ID").max(200),
  /** "" keeps the saved one. */
  secretAccessKey: z.string().max(500).default(""),
};

const S3SaveConfig = z.object({
  provider: z.literal("s3").default("s3"),
  ...DestinationFields,
  enabled: z.boolean(),
  /** "" keeps the saved one. */
  passphrase: z.string().max(500).default(""),
  schedule: z.enum(["daily", "weekly"]).default("daily"),
  keepCopies: z.number().int().min(1).max(365).default(14),
});

const GoogleDriveSaveConfig = z.object({
  provider: z.literal("google_drive"),
  pathPrefix: DestinationFields.pathPrefix,
  enabled: z.boolean(),
  /** "" keeps the saved one. */
  passphrase: z.string().max(500).default(""),
  schedule: z.enum(["daily", "weekly"]).default("daily"),
  keepCopies: z.number().int().min(1).max(365).default(14),
});

export const OffsiteSaveInput = FreshAuthInput.extend({
  config: z.union([GoogleDriveSaveConfig, S3SaveConfig]),
});

const S3TestInput = z.object({
  provider: z.literal("s3").default("s3"),
  ...DestinationFields,
});

const GoogleDriveTestInput = z.object({
  provider: z.literal("google_drive"),
  pathPrefix: DestinationFields.pathPrefix,
});

export const OffsiteTestInput = z.union([GoogleDriveTestInput, S3TestInput]);

export const GoogleConnectInput = FreshAuthInput.extend({
  folderName: z
    .string()
    .trim()
    .max(100, "The folder name can be at most 100 characters")
    .refine((s) => !s.includes("/") && !s.includes("\\"), "Enter a single folder name")
    .default(DEFAULT_GOOGLE_FOLDER_NAME),
});

export const GoogleCallbackInput = z.object({
  code: z.string().max(2000).optional(),
  state: z.string().max(200).optional(),
  error: z.string().max(200).optional(),
  error_description: z.string().max(500).optional(),
});

export const GoogleDisconnectInput = FreshAuthInput;

export const OffsiteRestoreInput = FreshAuthInput.extend({
  /** Folder name under `<prefix>backups/`, e.g. `bosbooks-2026-12-20T02-00-00-000Z`. */
  folder: z.string().trim().min(1, "Choose a backup to restore").max(200),
  passphrase: z.string().min(1, "Enter the backup passphrase").max(500),
});

/** Prevents two off-site restores from running simultaneously on the same database. */
const restoreRunningOf = perDatabase<{ on: boolean }>(() => ({ on: false }));

function hasDestination(config: OffsiteConfig | null): config is OffsiteConfig {
  if (!config) return false;
  if (config.provider === "google_drive") {
    return Boolean(config.googleRefreshTokenSet && config.googleFolderId);
  }
  return Boolean(
    config.endpoint && config.bucket && config.accessKeyId && config.secretAccessKeySet,
  );
}

function savedDestination(ctx: OpContext) {
  const config = readOffsiteConfig(ctx.sqlite);
  if (!hasDestination(config)) {
    throw new OpError(409, "Set up an off-site backup destination first");
  }
  if (config.provider === "google_drive") {
    if (!googleOAuthApp(ctx.env)) {
      throw new OpError(
        503,
        "Google Drive OAuth isn't configured on this install (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).",
      );
    }
    if (!config.googleRefreshToken) {
      throw new OpError(
        400,
        "The saved Google Drive connection can't be read (was SETTINGS_ENCRYPTION_KEY changed?). Reconnect Google Drive in Settings → Backups.",
      );
    }
  } else if (!config.secretAccessKey) {
    throw new OpError(
      400,
      "The saved secret access key can't be read (was SETTINGS_ENCRYPTION_KEY changed?). Enter it again in Settings → Backups.",
    );
  }
  const fetchImpl = ctx.services.fetch ?? ((input, init) => fetch(input, init));
  const client = destinationFor(config, {
    fetch: fetchImpl,
    resolve: dohResolver(fetchImpl),
    env: ctx.env,
    onRefreshToken: (token) => updateGoogleRefreshToken(ctx.sqlite, token),
  });
  return { config, client };
}

function publicConfig(config: OffsiteConfig | null, state: ReturnType<typeof readOffsiteState>) {
  if (!config) return null;
  const {
    secretAccessKey: _secret,
    googleRefreshToken: _googleRefresh,
    passphrase: _passphrase,
    ...rest
  } = config;
  return {
    ...rest,
    secretAccessKeyReadable: !config.secretAccessKeySet || config.secretAccessKey !== null,
    googleConnected: Boolean(config.googleRefreshTokenSet && config.googleFolderId),
    googleRefreshTokenReadable: !config.googleRefreshTokenSet || config.googleRefreshToken !== null,
    googleNeedsReconnect:
      config.provider === "google_drive" && state.lastFailureCode === "invalid_grant",
    passphraseReadable: !config.passphraseSet || config.passphrase !== null,
  };
}

function statusOf(ctx: OpContext) {
  const config = readOffsiteConfig(ctx.sqlite);
  const state = readOffsiteState(ctx.sqlite);
  const next = offsiteBackupPendingAt(ctx.sqlite);
  return {
    ok: true as const,
    config: publicConfig(config, state),
    configured: isConfigured(config),
    googleOAuthConfigured: Boolean(googleOAuthApp(ctx.env)),
    googleRedirectUri: googleCallbackUrl(ctx),
    googleEncryptionReady: !ctx.env.production || isEncryptionEnabled(),
    lastSuccess: state.lastSuccessAt
      ? {
          at: state.lastSuccessAt,
          folder: state.lastSuccessFolder,
          bytes: state.lastSuccessBytes,
          files: state.lastSuccessFiles,
        }
      : null,
    lastFailure: state.lastFailureAt
      ? {
          at: state.lastFailureAt,
          message: state.lastFailureMessage,
          code: state.lastFailureCode,
          consecutive: state.consecutiveFailures,
        }
      : null,
    running: state.runFolder ? { since: state.runStartedAt, files: state.runFiles ?? 0 } : null,
    nextRunAt: next === null ? null : new Date(next).toISOString(),
    staleSince: staleSince(config, state),
    restore: readOffsiteRestoreStatus(ctx.sqlite),
    minPassphraseLength: MIN_PASSPHRASE_LENGTH,
  };
}

/** GET /api/backups/offsite */
export const get = defineOp({
  access: "session",
  run: (ctx) => {
    requireOwner(ctx);
    return statusOf(ctx);
  },
});

async function wake(ctx: OpContext) {
  const next = offsiteBackupPendingAt(ctx.sqlite);
  if (next !== null) await ctx.services.scheduleAlarm?.(next);
}

/** PUT /api/backups/offsite `{ password, code?, config }` */
export const save = defineOp({
  access: "session",
  input: OffsiteSaveInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    const c = input.config;
    const before = readOffsiteConfig(ctx.sqlite);
    if (c.passphrase && c.passphrase.length < MIN_PASSPHRASE_LENGTH)
      throw new OpError(
        400,
        `The backup passphrase needs at least ${MIN_PASSPHRASE_LENGTH} characters`,
      );
    if (!c.passphrase && !before?.passphraseSet)
      throw new OpError(400, "Choose a backup passphrase");

    if (c.provider === "google_drive") {
      if (!before?.googleRefreshTokenSet || !before.googleFolderId) {
        throw new OpError(400, "Connect Google Drive first");
      }
      saveOffsiteConfig(ctx.sqlite, {
        provider: "google_drive",
        enabled: c.enabled,
        pathPrefix: normalizePrefix(c.pathPrefix),
        passphrase: c.passphrase,
        schedule: c.schedule,
        keepCopies: c.keepCopies,
      });
      ctx.services.recordEvent("backups.offsite_configured", "backups", {
        userSourceId,
        provider: "google_drive",
        enabled: c.enabled,
        folderName: before.googleFolderName,
        schedule: c.schedule,
        keepCopies: c.keepCopies,
        passphraseChanged: Boolean(c.passphrase),
      });
      await wake(ctx);
      return statusOf(ctx);
    }

    const endpoint = checkEndpoint(ctx, c.endpoint);
    if (!c.secretAccessKey && !before?.secretAccessKeySet)
      throw new OpError(400, "Enter the secret access key");
    saveOffsiteConfig(ctx.sqlite, {
      ...c,
      provider: "s3",
      endpoint,
      pathPrefix: normalizePrefix(c.pathPrefix),
    });
    ctx.services.recordEvent("backups.offsite_configured", "backups", {
      userSourceId,
      provider: "s3",
      enabled: c.enabled,
      endpointHost: new URL(endpoint).host,
      bucket: c.bucket,
      schedule: c.schedule,
      keepCopies: c.keepCopies,
      passphraseChanged: Boolean(c.passphrase),
    });
    await wake(ctx);
    return statusOf(ctx);
  },
});

/**
 * POST /api/backups/offsite/test: the form's destination. A blank secret uses the saved one, only
 * when the endpoint, bucket and access key are the saved ones.
 */
export const test = defineOp({
  access: "session",
  input: OffsiteTestInput,
  run: async (ctx, input) => {
    requireOwner(ctx);
    const saved = readOffsiteConfig(ctx.sqlite);
    const fetchImpl = ctx.services.fetch ?? ((u, init) => fetch(u, init));
    if (input.provider === "google_drive") {
      if (!googleOAuthApp(ctx.env)) {
        throw new OpError(
          503,
          "Google Drive OAuth isn't configured on this install (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).",
        );
      }
      if (!saved?.googleRefreshTokenSet || !saved.googleFolderId) {
        throw new OpError(400, "Connect Google Drive first");
      }
      if (!saved.googleRefreshToken) {
        throw new OpError(
          400,
          "The saved Google Drive connection can't be read (was SETTINGS_ENCRYPTION_KEY changed?). Reconnect Google Drive.",
        );
      }
      const config: OffsiteConfig = {
        ...saved,
        provider: "google_drive",
        pathPrefix: normalizePrefix(input.pathPrefix),
      };
      const error = await testOffsiteConnection(config, fetchImpl, dohResolver(fetchImpl), ctx.env);
      return { ok: true as const, connected: error === null, error };
    }
    const endpoint = checkEndpoint(ctx, input.endpoint);
    // The saved secret is only ever sent to the saved destination: to test another endpoint,
    // bucket or access key, type the secret again.
    const sameDestination =
      saved !== null &&
      saved.endpoint === endpoint &&
      saved.bucket === input.bucket &&
      saved.accessKeyId === input.accessKeyId;
    if (!input.secretAccessKey && saved?.secretAccessKeySet && !sameDestination)
      throw new OpError(
        400,
        "Enter the secret access key to test a different endpoint, bucket or access key",
      );
    const secret = input.secretAccessKey || saved?.secretAccessKey || "";
    if (!secret) throw new OpError(400, "Enter the secret access key");
    const config: OffsiteConfig = {
      enabled: true,
      provider: "s3",
      endpoint,
      region: input.region || "auto",
      bucket: input.bucket,
      pathPrefix: normalizePrefix(input.pathPrefix),
      accessKeyId: input.accessKeyId,
      secretAccessKey: secret,
      googleRefreshToken: null,
      googleFolderId: "",
      googleFolderName: "",
      googleAccountEmail: "",
      passphrase: null,
      secretAccessKeySet: true,
      googleRefreshTokenSet: false,
      passphraseSet: false,
      schedule: "daily",
      keepCopies: 1,
      configuredAt: null,
      updatedAt: null,
    };
    const error = await testOffsiteConnection(config, fetchImpl, dohResolver(fetchImpl), ctx.env);
    return { ok: true as const, connected: error === null, error };
  },
});

/** POST /api/backups/offsite/google/connect: starts Google Drive OAuth (owner + fresh auth). */
export const googleConnect = defineOp({
  access: "session",
  input: GoogleConnectInput,
  run: async (ctx, input) => {
    await requireFreshAuth(ctx, input);
    const app = googleOAuthApp(ctx.env);
    if (!app) {
      throw new OpError(
        503,
        "Google Drive backups aren't configured on this install yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first.",
      );
    }
    if (ctx.env.production && !isEncryptionEnabled()) {
      throw new OpError(
        503,
        "Set SETTINGS_ENCRYPTION_KEY before connecting Google Drive: the refresh token is only stored encrypted.",
      );
    }
    const session = sessionOf(ctx);
    const redirectUri = googleCallbackUrl(ctx);
    const folderName = input.folderName.trim() || DEFAULT_GOOGLE_FOLDER_NAME;
    const state = createOffsiteOAuthState(ctx.sqlite, session, {
      businessId: ctx.request.businessId ?? null,
      folderName,
    });
    const authorizeUrl = buildGoogleAuthorizeUrl({
      clientId: app.clientId,
      redirectUri,
      state,
      hosts: googleHosts(ctx.env),
    });
    return { ok: true as const, authorizeUrl };
  },
});

/** GET /api/backups/offsite/google/callback: validates state, exchanges code, creates/finds folder. */
export const googleCallback = defineOp({
  access: "session",
  input: GoogleCallbackInput,
  run: async (ctx, input) => {
    requireOwner(ctx);
    const session = sessionOf(ctx);
    // Checked and consumed first so a forged or replayed callback never contacts Google.
    const consumed = input.state
      ? consumeOffsiteOAuthState(ctx.sqlite, input.state, session, ctx.request.businessId ?? null)
      : null;
    if (!consumed) {
      throw new OpError(
        400,
        "This Google Drive sign-in expired or was not started from this browser session. Click Connect Google Drive again.",
      );
    }
    if (input.error || !input.code) {
      throw new OpError(
        400,
        input.error === "access_denied"
          ? "Google Drive access was not granted."
          : "Google did not return an authorization code.",
      );
    }
    const app = googleOAuthApp(ctx.env);
    if (!app) {
      throw new OpError(
        503,
        "Google Drive backups aren't configured on this install (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).",
      );
    }
    if (ctx.env.production && !isEncryptionEnabled()) {
      throw new OpError(
        503,
        "Set SETTINGS_ENCRYPTION_KEY before connecting Google Drive: the refresh token is only stored encrypted.",
      );
    }

    const fetchImpl = ctx.services.fetch ?? ((u, init) => fetch(u, init));
    const resolve = dohResolver(fetchImpl);
    const hosts = googleHosts(ctx.env);
    const before = readOffsiteConfig(ctx.sqlite);

    try {
      const tokens = await exchangeGoogleCode(
        {
          clientId: app.clientId,
          clientSecret: app.clientSecret,
          code: input.code,
          redirectUri: googleCallbackUrl(ctx),
        },
        fetchImpl,
        { hosts, resolve },
      );
      const refreshToken = tokens.refreshToken || before?.googleRefreshToken || null;
      if (!refreshToken) {
        throw new OpError(
          400,
          "Google didn't return a refresh token. Remove BosBooks from your Google Account third-party access settings and connect again.",
        );
      }
      const [accountEmail, folder] = await Promise.all([
        fetchGoogleDriveAccountEmail(tokens.accessToken, fetchImpl, { hosts, resolve }),
        findOrCreateGoogleBackupFolder(tokens.accessToken, consumed.folderName, fetchImpl, {
          hosts,
          resolve,
        }),
      ]);
      saveGoogleDriveConnection(ctx.sqlite, {
        refreshToken,
        folderId: folder.id,
        folderName: folder.name,
        accountEmail,
      });
      ctx.services.recordEvent("backups.offsite_google_connected", "backups", {
        userSourceId: session.userSourceId,
        folderName: folder.name,
      });
      await wake(ctx);
      return {
        ok: true as const,
        connected: true,
        folderName: folder.name,
        accountEmail,
      };
    } catch (err) {
      if (err instanceof OpError) throw err;
      if (err instanceof GoogleDriveError) throw new OpError(502, err.message);
      throw err;
    }
  },
});

/** POST /api/backups/offsite/google/disconnect: removes Google Drive credentials (owner + fresh auth). */
export const googleDisconnect = defineOp({
  access: "session",
  input: GoogleDisconnectInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    disconnectGoogleDrive(ctx.sqlite);
    ctx.services.recordEvent("backups.offsite_google_disconnected", "backups", {
      userSourceId,
    });
    return statusOf(ctx);
  },
});

/** POST /api/backups/offsite/run: "Back up now". */
export const runNow = defineOp({
  access: "session",
  run: async (ctx) => {
    requireOwner(ctx);
    const config = readOffsiteConfig(ctx.sqlite);
    if (!config?.enabled || !isConfigured(config))
      throw new OpError(409, "Set up and turn on off-site backups first");
    patchOffsiteState(ctx.sqlite, { retry_at: new Date().toISOString() });
    await wake(ctx);
    return statusOf(ctx);
  },
});

/** A stale warning tries again at most this often (a sign-in in every tab mustn't hammer it). */
const STALE_RETRY_MS = 30 * 60 * 1000;

/**
 * GET /api/backups/offsite/health: whether the owner should be warned that the last good backup is
 * overdue. A run that never started (an alarm lost, a deploy) is tried again now.
 */
export const health = defineOp({
  access: "session",
  run: async (ctx) => {
    requireOwner(ctx);
    const config = readOffsiteConfig(ctx.sqlite);
    const state = readOffsiteState(ctx.sqlite);
    const since = staleSince(config, state);
    if (since && !state.runFolder) {
      const lastTry = Math.max(
        Date.parse(state.retryAt ?? "") || 0,
        Date.parse(state.lastFailureAt ?? "") || 0,
      );
      if (Date.now() - lastTry > STALE_RETRY_MS) {
        patchOffsiteState(ctx.sqlite, { retry_at: new Date().toISOString() });
        await wake(ctx);
      }
    }
    const reconnectRequired =
      Boolean(config?.enabled) &&
      config?.provider === "google_drive" &&
      state.lastFailureCode === "invalid_grant";
    return {
      ok: true as const,
      stale: Boolean(since),
      reconnectRequired,
      /** After restoring a backup from elsewhere (../backups/sending-log.ts). */
      billingWaits: billingWaitsSince(ctx.sqlite) !== null,
      lastSuccessAt: state.lastSuccessAt,
      lastFailureMessage: since || reconnectRequired ? state.lastFailureMessage : null,
      schedule: config?.schedule ?? null,
      appVersion: APP_VERSION,
    };
  },
});

/** GET /api/backups/offsite/list: backup folders in the saved destination, newest first (#941). */
export const list = defineOp({
  access: "session",
  run: async (ctx) => {
    requireOwner(ctx);
    const { config, client } = savedDestination(ctx);
    try {
      const backups = await listOffsiteBackups(client, config.pathPrefix);
      return { ok: true as const, backups };
    } catch (err) {
      if (err instanceof OffsiteStorageError) {
        throw new OpError(502, `Couldn't list backups in storage: ${err.message}`);
      }
      throw err;
    }
  },
});

/**
 * POST /api/backups/offsite/restore `{ password, code?, folder, passphrase }`: restores a backup
 * directly from the saved off-site destination (#941), saving a restore point first and queuing R2
 * files to copy back in batches via the Durable Object alarm.
 */
export const restore = defineOp({
  access: "session",
  input: OffsiteRestoreInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    const lock = restoreRunningOf(ctx.sqlite);
    if (lock.on) throw new OpError(409, "A restore is already in progress.");
    lock.on = true;
    try {
      const { config, client } = savedDestination(ctx);
      const result = await replacingBooks(ctx.sqlite, ctx.services.alarmDone, () =>
        restoreOffsiteDatabase({
          sqlite: ctx.sqlite,
          client,
          pathPrefix: config.pathPrefix,
          folder: input.folder,
          passphrase: input.passphrase,
          createRestorePoint: async () => {
            await ctx.services.identity.mirrorForBackup();
            return createRestorePoint(
              ctx.sqlite,
              "before_restore",
              `Before restoring off-site backup ${input.folder}`,
              APP_VERSION,
            );
          },
        }),
      );
      await forgetRestoredCaches(ctx.services);
      const biz = getPrimaryBusiness(ctx.db);
      if (biz?.name) await ctx.services.identity.setBusinessName(biz.name);

      const files = collectFilesToRestore(ctx.sqlite, result.manifestFileKeys);
      const restoreStatus = startOffsiteFileRestore(ctx.sqlite, {
        provider: config.provider,
        folder: input.folder.trim().replaceAll(/^\/+|\/+$/g, ""),
        endpoint: config.endpoint,
        region: config.region,
        bucket: config.bucket,
        pathPrefix: config.pathPrefix,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey ?? undefined,
        googleRefreshToken: config.googleRefreshToken ?? undefined,
        googleFolderId: config.googleFolderId,
        passphrase: input.passphrase,
        files,
      });
      if (files.length > 0) await ctx.services.scheduleAlarm?.(Date.now());

      ctx.services.recordEvent("backup.offsite_restored", "backups", {
        userSourceId,
        folder: restoreStatus.folder,
        tables: result.tables,
        rows: result.rows,
        restorePointId: result.restorePointId,
        queuedFiles: files.length,
      });
      return {
        ok: true as const,
        tables: result.tables,
        rows: result.rows,
        ...(result.warning ? { warning: result.warning } : {}),
        migrated: result.migrated,
        restorePointId: result.restorePointId,
        queuedFiles: files.length,
        restore: restoreStatus,
      };
    } finally {
      lock.on = false;
    }
  },
});
