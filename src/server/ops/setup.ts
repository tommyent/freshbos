/**
 * First-run setup: GET /api/setup/status and POST /api/setup.
 */
import { z } from "zod";
import { businesses } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { ensureDefaultExpenseCategories } from "../repositories/expense-categories";
import { randomToken, safeEqual, validatePasswordPolicy } from "../security/passwords";
import {
  createTeamMemberRecord,
  findLoginMember,
  getPrimaryBusiness,
  getTeamMemberByUserId,
  isValidEmail,
  updateTeamMemberRecord,
} from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";
import { durableRateLimit, rateLimit, markHasPassword } from "../services/auth-store";
import { isValidCurrency, isValidTimezone, writeSettingsSection } from "../settings-store";
import type { AppServices } from "../app-context";
import { buildSessionPayload, computeNeedsSetup, hasAnyUser, toSessionUser } from "./session";
import { perDatabase } from "../runtime/per-database";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { rateLimitIp } from "../client-ip";
import {
  collectFilesToRestore,
  listOffsiteBackups,
  restoreOffsiteDatabase,
} from "../offsite/restore";
import { isLocalEndpoint } from "../offsite/run";
import { createS3Client, S3Error } from "../offsite/s3-client";
import { normalizePrefix, startOffsiteFileRestore } from "../offsite/store";
import { dohResolver } from "../webhooks/destination";
import { forgetRestoredCaches } from "./admin-restore";
import { checkEndpoint, DestinationFields } from "./offsite-backups";

const FIFTEEN_MIN = 15 * 60 * 1000;

export const SetupInput = z.object({
  setupCode: z.string().max(200).optional(),
  business: z.object({
    name: z.string().trim().min(1).max(200),
    country: z.string().trim().min(2).max(56),
    currency: z.string().trim().toUpperCase().refine(isValidCurrency, "Unknown currency code"),
    timezone: z.string().trim().refine(isValidTimezone, "Unknown timezone"),
    locale: z.string().trim().max(35).optional(),
    address1: z.string().trim().max(200).optional(),
    address2: z.string().trim().max(200).optional(),
    city: z.string().trim().max(100).optional(),
    province: z.string().trim().max(100).optional(),
    postalCode: z.string().trim().max(20).optional(),
    phone: z.string().trim().max(40).optional(),
    email: z.string().trim().max(254).optional(),
    taxNumber: z.string().trim().max(60).optional(),
  }),
  owner: z.object({
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().max(100).default(""),
    email: z.string().trim().toLowerCase().refine(isValidEmail, "Enter a valid email address"),
    password: z.string().max(1024),
  }),
});
export type SetupInput = z.input<typeof SetupInput>;

/**
 * A public deployment (e.g. a fresh *.workers.dev URL) must not be claimable by whoever opens it
 * first, so setup needs proof that you run it:
 * - SETUP_TOKEN set: the wizard asks for that secret.
 * - Otherwise in production: a one-time setup code printed to the Worker log (`pnpm exec cf observability tail --worker <worker name>`).
 *   It lives in the Durable Object instance's memory, with its database (perDatabase), and is
 *   re-printed after a restart.
 * - Development, or a request to localhost: no code.
 * An install with users but no owner who can sign in (e.g. a seeded import) always needs a code.
 */
const setupCodeOf = perDatabase<{ code: string | null }>(() => ({ code: null }));
/** A setup in progress (per database): a second one waits for nothing and is refused. */
const setupRunningOf = perDatabase<{ on: boolean }>(() => ({ on: false }));

type SetupGate = { kind: "token"; secret: string } | { kind: "code" } | null;

function protectionFor(services: AppServices): "token" | "code" | "off" {
  if (services.env.setupProtection === "token" && services.env.setupToken) return "token";
  if (services.env.setupProtection === "code") return "code";
  return hasAnyUser(services) ? "code" : "off";
}

function isLoopbackRequest(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "[::1]" ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

/** Prints a one-time setup code to the log when setup needs one (DO start-up and every status check). */
export async function prepareSetupCode(services: AppServices): Promise<void> {
  const setupCode = setupCodeOf(services.sqlite);
  if (!(await computeNeedsSetup(services))) {
    setupCode.code = null;
    return;
  }
  if (protectionFor(services) === "code" && !setupCode.code) {
    setupCode.code = printOneTimeCode(
      (code) =>
        `Setup is not finished. Enter this one-time setup code in the setup wizard to create the owner account: ${code}`,
    );
  }
}

/**
 * A one-time code printed to the Worker log (`pnpm exec cf observability tail --worker <worker
 * name>`, or the dashboard's Logs): proof that whoever enters it runs this deployment. First-run
 * setup and the recovery page (src/server/backups/recovery.ts) use it when SETUP_TOKEN isn't set.
 */
export function printOneTimeCode(message: (code: string) => string): string {
  const code = randomToken(9);
  console.warn(`[${APP_NAME}] ${message(code)}`);
  return code;
}

/** What the current request must present to complete setup, or null. */
function setupGate(services: AppServices, requestUrl: string | undefined): SetupGate {
  const protection = protectionFor(services);
  if (protection === "token") return { kind: "token", secret: services.env.setupToken! };
  if (protection === "off") return null;
  // A fresh, empty local dev server needs no code; an import with users still does.
  if (!hasAnyUser(services) && isLoopbackRequest(requestUrl)) return null;
  return { kind: "code" };
}

export const setupStatus = defineOp({
  access: "public",
  run: async ({ services, request }) => {
    // Re-check on every call: users can appear after start-up (e.g. seeding an import).
    await prepareSetupCode(services);
    const needsSetup = await computeNeedsSetup(services);
    const gate = needsSetup ? setupGate(services, request.url) : null;
    return {
      needsSetup,
      appName: APP_NAME,
      setupCodeRequired: gate !== null,
      setupCodeKind: gate?.kind ?? null,
    };
  },
});

export const completeSetup = defineOp({
  access: "public",
  input: SetupInput,
  run: async (ctx, input) => {
    const { sqlite, services } = ctx;
    // One setup at a time: the directory calls below let another request in between.
    const running = setupRunningOf(sqlite);
    if (running.on) throw new OpError(409, "Setup is already running.");
    running.on = true;
    try {
      return await completeSetupRun(ctx, input);
    } finally {
      running.on = false;
    }
  },
});

async function requireSetupAccess(ctx: OpContext, setupCode: string | undefined): Promise<void> {
  const { sqlite, services } = ctx;
  if (!(await computeNeedsSetup(services)))
    throw new OpError(409, "Setup has already been completed.");
  await prepareSetupCode(services);
  if (
    !durableRateLimit(sqlite, `setup-ip:${rateLimitIp(ctx.request.clientIp)}`, 20, FIFTEEN_MIN)
      .allowed
  ) {
    throw new OpError(429, "Too many attempts. Try again later.");
  }
  const gate = setupGate(services, ctx.request.url);
  if (gate?.kind === "token" && !safeEqual(String(setupCode ?? "").trim(), gate.secret)) {
    throw new OpError(403, "Enter the SETUP_TOKEN secret you set on the server.");
  }
  const code = setupCodeOf(sqlite).code;
  if (gate?.kind === "code" && (!code || !safeEqual(String(setupCode ?? "").trim(), code))) {
    throw new OpError(
      403,
      "Enter the setup code printed in the server log (pnpm exec cf observability tail --worker <worker name>).",
    );
  }
}

async function completeSetupRun(ctx: OpContext, input: z.infer<typeof SetupInput>) {
  {
    const { db, sqlite, services } = ctx;
    await requireSetupAccess(ctx, input.setupCode);
    const policy = validatePasswordPolicy(input.owner.password);
    if (!policy.ok) throw new OpError(400, policy.error);

    const owner = establishBusiness(db, input);
    await services.identity.setPassword(owner.userSourceId, policy.password, {
      revokeSessions: true,
    });
    markHasPassword(sqlite, owner.userSourceId);
    setupCodeOf(sqlite).code = null;
    const fresh = getTeamMemberByUserId(db, owner.userSourceId)!;
    await ctx.startSession(fresh);
    await services.identity.setBusinessName(input.business.name);
    services.recordEvent("setup.completed", "auth-api", { userSourceId: owner.userSourceId });
    return {
      ...(await buildSessionPayload(services, fresh)),
      ok: true as const,
      user: toSessionUser(services, fresh),
    };
  }
}

export const SetupOffsiteListInput = z.object({
  ...DestinationFields,
  secretAccessKey: z.string().min(1, "Enter the secret access key").max(500),
  setupCode: z.string().max(200).optional(),
});

export const SetupOffsiteRestoreInput = SetupOffsiteListInput.extend({
  folder: z.string().trim().min(1, "Choose a backup to restore").max(200),
  passphrase: z.string().min(1, "Enter the backup passphrase").max(500),
});

function setupS3Client(ctx: OpContext, input: z.infer<typeof SetupOffsiteListInput>) {
  const endpoint = checkEndpoint(ctx, input.endpoint);
  const fetchImpl = ctx.services.fetch ?? ((u, init) => fetch(u, init));
  const client = createS3Client(
    {
      endpoint,
      region: input.region || "auto",
      bucket: input.bucket,
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
    },
    fetchImpl,
    { resolve: dohResolver(fetchImpl), allowLocal: isLocalEndpoint(endpoint) },
  );
  return { endpoint, pathPrefix: normalizePrefix(input.pathPrefix), client };
}

/**
 * POST /api/setup/offsite/list: lists available backups in an S3-compatible bucket during first-run
 * setup (#941). Protected by the same SETUP_TOKEN / one-time code gate as `POST /api/setup`.
 */
export const offsiteList = defineOp({
  access: "public",
  input: SetupOffsiteListInput,
  run: async (ctx, input) => {
    await requireSetupAccess(ctx, input.setupCode);
    const { pathPrefix, client } = setupS3Client(ctx, input);
    try {
      const backups = await listOffsiteBackups(client, pathPrefix);
      return { ok: true as const, backups };
    } catch (err) {
      if (err instanceof S3Error) {
        throw new OpError(502, `Couldn't list backups in storage: ${err.message}`);
      }
      throw err;
    }
  },
});

/**
 * POST /api/setup/offsite/restore: restores a fresh deployment directly from an off-site backup
 * during first-run setup (#941), then queues uploaded files to restore in the background.
 */
export const offsiteRestore = defineOp({
  access: "public",
  input: SetupOffsiteRestoreInput,
  run: async (ctx, input) => {
    const running = setupRunningOf(ctx.sqlite);
    if (running.on) throw new OpError(409, "Setup is already running.");
    running.on = true;
    try {
      await requireSetupAccess(ctx, input.setupCode);
      const { endpoint, pathPrefix, client } = setupS3Client(ctx, input);
      const result = await restoreOffsiteDatabase({
        db: ctx.db,
        sqlite: ctx.sqlite,
        client,
        pathPrefix,
        folder: input.folder,
        passphrase: input.passphrase,
      });
      await forgetRestoredCaches(ctx.services);
      const biz = getPrimaryBusiness(ctx.db);
      if (biz?.name) await ctx.services.identity.setBusinessName(biz.name);
      setupCodeOf(ctx.sqlite).code = null;

      const files = collectFilesToRestore(ctx.sqlite, result.manifestFileKeys);
      const restoreStatus = startOffsiteFileRestore(ctx.sqlite, {
        folder: input.folder.trim().replaceAll(/^\/+|\/+$/g, ""),
        endpoint,
        region: input.region || "auto",
        bucket: input.bucket,
        pathPrefix,
        accessKeyId: input.accessKeyId,
        secretAccessKey: input.secretAccessKey,
        passphrase: input.passphrase,
        files,
      });
      if (files.length > 0) await ctx.services.scheduleAlarm?.(Date.now());

      ctx.services.recordEvent("setup.restored_from_offsite", "backups", {
        folder: restoreStatus.folder,
        tables: result.tables,
        rows: result.rows,
        queuedFiles: files.length,
      });
      return {
        ok: true as const,
        tables: result.tables,
        rows: result.rows,
        ...(result.warning ? { warning: result.warning } : {}),
        queuedFiles: files.length,
        businessName: biz?.name ?? null,
      };
    } finally {
      running.on = false;
    }
  },
});

/**
 * The business and its owner, from first-run setup's answers: an imported business row and a user
 * with the owner's email are reused. `userSourceId`: the owner already has a login (a business
 * created by someone signed in to another one, #290), so their member record takes that id.
 */
/** The usual number and date format for a country (`GB` → `en-GB`), or "" when unknown. */
export function localeForCountry(country: string | undefined): string {
  if (!country || !/^[A-Za-z]{2}$/.test(country)) return "";
  try {
    const likely = new Intl.Locale(`und-${country.toUpperCase()}`).maximize();
    return likely.language && likely.region === country.toUpperCase()
      ? `${likely.language}-${likely.region}`
      : "";
  } catch {
    return "";
  }
}

export function establishBusiness(
  db: OpContext["db"],
  input: {
    business: z.infer<typeof SetupInput>["business"];
    owner: { firstName: string; lastName: string; email: string };
  },
  opts: { userSourceId?: string } = {},
): TeamMemberRecord {
  // Business: reuse an imported business row if there is one, otherwise create one.
  let biz = getPrimaryBusiness(db);
  if (!biz) {
    const sourceId = `biz-${crypto.randomUUID()}`;
    db.insert(businesses)
      .values({
        sourceId,
        businessUuid: crypto.randomUUID(),
        name: input.business.name,
        defaultCurrencyCode: input.business.currency,
        timezone: input.business.timezone,
        country: input.business.country,
        addressStreet: input.business.address1 ?? null,
        addressCity: input.business.city ?? null,
        addressProvince: input.business.province ?? null,
        addressPostalCode: input.business.postalCode ?? null,
        addressCountry: input.business.country,
        phoneNumber: input.business.phone ?? null,
        updatedAt: new Date().toISOString(),
        rawJson: { createdBy: "setup" },
      })
      .run();
    biz = { sourceId, accountId: null, name: input.business.name };
  }
  writeSettingsSection(db, "business", {
    businessSourceId: biz.sourceId,
    name: input.business.name,
    // `||`: an empty business email from an API client falls back to the owner's, like a missing one.
    email: input.business.email || input.owner.email,
    businessPhone: input.business.phone ?? "",
    country: input.business.country,
    address1: input.business.address1 ?? "",
    address2: input.business.address2 ?? "",
    city: input.business.city ?? "",
    province: input.business.province ?? "",
    postalCode: input.business.postalCode ?? "",
    timezone: input.business.timezone,
    // Without one chosen (Create a business), dates and numbers follow the country (#831).
    locale: input.business.locale || localeForCountry(input.business.country),
  });
  writeSettingsSection(db, "finance", {
    defaultCurrency: input.business.currency,
    baseCurrencyCode: input.business.currency,
    taxNumber: input.business.taxNumber ?? "",
  });
  ensureDefaultExpenseCategories(db);

  // Owner: attach to an existing (e.g. imported) user with the same email, or create one.
  const existing = findLoginMember(db, input.owner.email);
  let owner: TeamMemberRecord;
  if (existing) {
    owner = updateTeamMemberRecord(db, existing.userSourceId, {
      firstName: input.owner.firstName,
      lastName: input.owner.lastName,
      role: "owner",
      status: "Active",
      timezone: input.business.timezone,
    });
  } else {
    owner = createTeamMemberRecord(
      db,
      {
        firstName: input.owner.firstName,
        lastName: input.owner.lastName,
        email: input.owner.email,
        role: "owner",
        timezone: input.business.timezone,
        language: input.business.locale?.split("-")[0],
      },
      { status: "Active", allowOwner: true, userSourceId: opts.userSourceId },
    );
  }
  return owner;
}
