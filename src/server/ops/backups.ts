/**
 * Settings → Backups (owners only): restore points, downloading a backup, restoring one.
 *
 * Everything here hands out or replaces the whole database (password hashes, bank credentials,
 * settings secrets), so every op needs:
 * - the owner, signed in with a browser session (not an API token or a connected app);
 * - a fresh password check, plus the two-factor code when the owner has two-factor on
 *   (`requireFreshAuth`), rate limited. A download or an upload gets a short-lived grant from that
 *   check (`backups.authorize`), used by the requests that page through it.
 *
 * Restore points, and restoring to any moment in the last 30 days, use Cloudflare's point-in-time
 * recovery (src/server/backups/restore-points.ts). They roll back this business's database only,
 * never the login directory.
 * The download is the same database.sql as /api/admin/export and `pnpm run backup`; the upload
 * runs the same staged restore as /api/admin/restore (src/server/ops/admin-restore.ts). Files in
 * R2 aren't in it. Every download and restore is written to the activity log.
 */
import { z } from "zod";
import { schemaStatus } from "../../db/migrations";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { APP_VERSION } from "../../shared/version";
import {
  bookmarkForTime,
  getRestorePoint,
  isRestorable,
  listRestorePoints,
  PITR_WINDOW_MS,
  pitrConfigured,
  PitrUnavailableError,
  recordRestorePoint,
  restorePointNow,
  scheduleRestore,
} from "../backups/restore-points";
import type { RestorePoint, RestoreTarget } from "../backups/restore-points";
import { lostSince } from "../backups/lost-records";
import {
  billingWaitsSince,
  booksName,
  forgetLastRestore,
  lastRestore,
  replacingBooks,
  stopWaiting,
} from "../backups/sending-log";
import { resumeBusiness, tomorrow } from "../recurring/resume-business";
import { randomToken } from "../security/passwords";
import { FreshAuthInput, requireFreshOwnerAuth, requireOwnerSession } from "./fresh-auth";
import { ExportTableInput, exportTablePage, listExportTables } from "./admin";
import { forgetRestoredCaches, RestoreInput, runRestore } from "./admin-restore";
import { perDatabase } from "../runtime/per-database";
import { PRIMARY_DO_NAME } from "../directory/identity";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const BACKUPS_DOCS_URL = `${REPO_URL}/blob/main/docs/deploy-cloudflare.md#backups`;
/** A grant from a password check is good for this long without use. */
const GRANT_IDLE_MS = 10 * 60 * 1000;

/** The signed-in owner, with a browser session. Throws 403 otherwise. */
export function requireOwner(ctx: OpContext) {
  return requireOwnerSession(ctx, "use backups", "Backups");
}

export { FreshAuthInput };

/** The owner's password again (and the two-factor code, when it's on): see ./fresh-auth.ts. */
export function requireFreshAuth(
  ctx: OpContext,
  input: z.infer<typeof FreshAuthInput>,
): Promise<{ userSourceId: string }> {
  return requireFreshOwnerAuth(ctx, input, { what: "use backups", feature: "Backups" });
}

// ---------------------------------------------------------------------------
// Grants: one password check covers the many requests of one download or upload
// ---------------------------------------------------------------------------

type GrantPurpose = "download" | "restore";
type Grant = {
  userSourceId: string;
  purpose: GrantPurpose;
  expiresAt: number;
  /** A download's grant starts one download only. */
  started: boolean;
};
/** Grants of each database (perDatabase): a grant never works in another business's object. */
const grantsOf = perDatabase(() => new Map<string, Grant>());

function issueGrant(ctx: OpContext, userSourceId: string, purpose: GrantPurpose): string {
  const grants = grantsOf(ctx.sqlite);
  const now = Date.now();
  for (const [k, g] of grants) if (g.expiresAt <= now) grants.delete(k);
  const token = randomToken(24);
  grants.set(token, { userSourceId, purpose, expiresAt: now + GRANT_IDLE_MS, started: false });
  return token;
}

function takeGrant(ctx: OpContext, token: string, purpose: GrantPurpose): Grant {
  const session = requireOwner(ctx);
  const grants = grantsOf(ctx.sqlite);
  const grant = grants.get(token);
  if (
    !grant ||
    grant.purpose !== purpose ||
    grant.userSourceId !== session.userSourceId ||
    grant.expiresAt <= Date.now()
  ) {
    if (grant && grant.expiresAt <= Date.now()) grants.delete(token);
    throw new OpError(403, "Confirm your password again", { reauth: "password" });
  }
  grant.expiresAt = Date.now() + GRANT_IDLE_MS;
  return grant;
}

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

function pointForClient(point: RestorePoint) {
  const { bookmark: _bookmark, ...rest } = point;
  return { ...rest, restorable: isRestorable(point) };
}

/** GET /api/backups: restore points and what's needed to confirm. */
export const status = defineOp({
  access: "session",
  run: async (ctx) => {
    const session = requireOwner(ctx);
    const points = listRestorePoints(ctx.sqlite, 100);
    const { current } = schemaStatus(ctx.sqlite);
    return {
      ok: true as const,
      pitrAvailable: pitrConfigured(ctx.sqlite),
      /** "Restore to a moment": the earliest time Cloudflare still has (30 days back), and now. */
      momentWindow: { earliest: new Date(Date.now() - PITR_WINDOW_MS).toISOString() },
      restorePoints: points.map(pointForClient),
      /** From right before the last restore: "Undo the last restore" restores it. */
      undoPointId: points.find((p) => p.kind !== "update" && isRestorable(p))?.id ?? null,
      /** From right before the update these books had last: "Undo the last update" restores it. */
      updatePointId:
        points.find((p) => p.kind === "update" && p.schemaTo === current && isRestorable(p))?.id ??
        null,
      /** What the last restore took away, until the owner puts the list away. */
      lastRestore: lastRestore(ctx.sqlite),
      /** Whose books these are: a backup file says it too, unless it's older than that. */
      books: booksName(ctx.sqlite),
      billingWaits: billingWaitsSince(ctx.sqlite) !== null,
      twoFactorRequired: await ctx.services.identity.hasTwoFactor(session.userSourceId),
      appVersion: APP_VERSION,
      docsUrl: BACKUPS_DOCS_URL,
    };
  },
});

export const LostInput = z.object({ since: z.string().datetime({ offset: true }) });

/** GET /api/backups/lost?since=: what going back to that moment would lose. */
export const lost = defineOp({
  access: "session",
  input: LostInput,
  run: (ctx, { since }) => {
    requireOwner(ctx);
    return { ok: true as const, lost: lostSince(ctx.sqlite, new Date(since).toISOString()) };
  },
});

/** POST /api/backups/list-done: puts the list of what the last restore took away, away. */
export const listDone = defineOp({
  access: "session",
  run: (ctx) => {
    requireOwner(ctx);
    forgetLastRestore(ctx.sqlite);
    return { ok: true as const };
  },
});

/**
 * POST /api/backups/start-billing: automatic billing waited for the owner, because BosBooks can't
 * know what went out after this backup (../backups/sending-log.ts). From here on it goes on; what
 * came due before now isn't sent after all, what was due as the backup was made included.
 */
export const startBilling = defineOp({
  access: "session",
  run: (ctx) => {
    const { userSourceId } = requireOwner(ctx);
    const since = billingWaitsSince(ctx.sqlite);
    if (!since) return { ok: true as const };
    ctx.sqlite.transaction(() => {
      stopWaiting(ctx.sqlite);
      resumeBusiness({
        db: ctx.db,
        sqlite: ctx.sqlite,
        recordEvent: ctx.services.recordEvent,
        since: new Date(Date.parse(since) - 86_400_000),
        at: new Date(),
        next: tomorrow(ctx.db),
        why: "Automatic billing was waiting for you after a restore",
      });
    })();
    ctx.services.recordEvent("backup.billing_started", "backups", { userSourceId, since });
    return { ok: true as const };
  },
});

export const NotPaidInput = z.object({ invoiceSourceId: z.string().min(1).max(200) });

/**
 * POST /api/backups/not-paid `{ invoiceSourceId }`: an invoice that was paid before the restore
 * wasn't, says the owner: it's reminded and charged again like any other.
 */
export const notPaid = defineOp({
  access: "session",
  input: NotPaidInput,
  run: (ctx, { invoiceSourceId }) => {
    requireOwner(ctx);
    ctx.sqlite
      .prepare(
        "UPDATE invoices SET raw_json = json_remove(raw_json, '$.paid_before_restore') WHERE source_id = ? AND raw_json IS NOT NULL",
      )
      .run(invoiceSourceId);
    return { ok: true as const };
  },
});

export const AuthorizeInput = FreshAuthInput.extend({
  purpose: z.enum(["download", "restore"]),
});

/** POST /api/backups/authorize `{ purpose, password, code? }`: a grant for one download or upload. */
export const authorize = defineOp({
  access: "session",
  input: AuthorizeInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    return {
      ok: true as const,
      grant: issueGrant(ctx, userSourceId, input.purpose),
      expiresInSeconds: GRANT_IDLE_MS / 1000,
    };
  },
});

export const DownloadStartInput = z.object({ grant: z.string().min(1).max(200) });

/** Starts a download (once per grant): the table listing, and the activity log entry. */
export const downloadStart = defineOp({
  access: "session",
  input: DownloadStartInput,
  run: async (ctx, input) => {
    const grant = takeGrant(ctx, input.grant, "download");
    if (grant.started)
      throw new OpError(403, "Confirm your password again", { reauth: "password" });
    grant.started = true;
    // The members' sign-in data lives in the directory: bring it into the file.
    await ctx.services.identity.mirrorForBackup();
    const listing = listExportTables(ctx.sqlite);
    ctx.services.recordEvent("backup.downloaded", "backups", {
      userSourceId: grant.userSourceId,
      tables: listing.tables.length,
      rows: listing.tables.reduce((n, t) => n + t.rows, 0),
    });
    return listing;
  },
});

export const DownloadPageInput = ExportTableInput.extend({ grant: z.string().min(1).max(200) });

/** One page of the download. */
export const downloadPage = defineOp({
  access: "session",
  input: DownloadPageInput,
  run: (ctx, { grant: token, ...page }) => {
    const grant = takeGrant(ctx, token, "download");
    if (!grant.started) throw new OpError(409, "The download hasn't started");
    return exportTablePage(ctx.sqlite, page);
  },
});

export const BackupRestoreInput = z.object({
  grant: z.string().min(1).max(200),
  restore: RestoreInput,
});

/**
 * POST /api/backups/restore `{ grant, restore }`: one step of the staged restore (start, rows,
 * commit, abort). Before `commit` replaces the data, a restore point is saved, so the restore can
 * be undone.
 */
export const restore = defineOp({
  access: "session",
  input: BackupRestoreInput,
  run: async (ctx, { grant: token, restore: step }) => {
    const grant = takeGrant(ctx, token, "restore");
    if (step.step !== "commit") return runRestore(ctx, step);
    const { result, point } = await replacingBooks(ctx.sqlite, ctx.services.alarmDone, async () => {
      const before = await restorePointNow(
        ctx.sqlite,
        "before_restore",
        "Before restoring a backup file",
        APP_VERSION,
      );
      return {
        result: runRestore(ctx, step),
        point: before && recordRestorePoint(ctx.sqlite, before),
      };
    });
    // Members of other businesses have no password in a backup: restored to a new install, they
    // need a reset before they can sign in (docs/multiple-businesses.md).
    const { membersWithoutPassword } = await forgetRestoredCaches(ctx.services);
    grantsOf(ctx.sqlite).delete(token);
    // After the commit: the backup brought its own activity log.
    ctx.services.recordEvent("backup.restored", "backups", {
      userSourceId: grant.userSourceId,
      tables: result.tables,
      rows: result.rows,
      restorePointId: point?.id ?? null,
    });
    return { ...result, restorePointId: point?.id ?? null, membersWithoutPassword };
  },
});

export const RestorePointInput = FreshAuthInput.extend({
  /** The restore point to go back to. */
  id: z.number().int().positive(),
});

/**
 * POST /api/backups/restore-points/restore `{ id, password, code? }`: sets the point for the
 * Durable Object's next start. The route then restarts it
 * (src/routes/api/backups/restore-points/restore.ts).
 */
export const restorePoint = defineOp({
  access: "session",
  input: RestorePointInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    const point = getRestorePoint(ctx.sqlite, input.id);
    if (!point) throw new OpError(404, "Restore point not found");
    if (!isRestorable(point))
      throw new OpError(
        410,
        "This restore point is older than 30 days, the longest Cloudflare keeps.",
      );
    await goBack(ctx, userSourceId, point.kind === "undo" ? "undo" : "settings", () => point);
    return { ok: true as const, restorePointId: point.id };
  },
});

/** Sets this object's books to go back when it next starts, which the route sees to. */
async function goBack<T extends RestoreTarget>(
  ctx: OpContext,
  by: string,
  reason: string,
  target: () => T | Promise<T>,
): Promise<T> {
  const doName = ctx.request.doName ?? PRIMARY_DO_NAME;
  try {
    return await replacingBooks(
      ctx.sqlite,
      ctx.services.alarmDone,
      async () => {
        const point = await target();
        await scheduleRestore(ctx, point, {
          appVersion: APP_VERSION,
          by,
          reason,
          keep: (id, body) => ctx.services.directory.keepRestore(doName, id, body),
        });
        return point;
      },
      { untilRestart: true },
    );
  } catch (err) {
    if (err instanceof OpError) throw err;
    if (err instanceof PitrUnavailableError) throw new OpError(501, err.message);
    console.error(`[${APP_NAME}] Restoring (${reason}) failed`, err);
    throw new OpError(502, "The restore couldn't be set up. Nothing was changed.");
  }
}

/** A moment can't be closer to the 30-day edge than this: the request takes time to arrive. */
const MOMENT_EDGE_MS = 5 * 60 * 1000;

export const RestoreMomentInput = FreshAuthInput.extend({
  /** The moment to go back to (ISO 8601 with a time zone, e.g. from `Date.toISOString()`). */
  at: z.string().datetime({ offset: true }),
});

/**
 * POST /api/backups/restore-moment `{ at, password, code? }`: restores this business's database
 * to how it was at `at`, any time in the last 30 days (Cloudflare's `getBookmarkForTime`). Same
 * checks as a restore point; the restore can be undone with "Undo the last restore". The route
 * restarts the object (src/routes/api/backups/restore-moment.ts).
 */
export const restoreMoment = defineOp({
  access: "session",
  input: RestoreMomentInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    const at = new Date(input.at);
    const now = Date.now();
    if (at.getTime() > now) throw new OpError(400, "Pick a moment in the past.");
    if (now - at.getTime() > PITR_WINDOW_MS - MOMENT_EDGE_MS)
      throw new OpError(
        410,
        "That's more than 30 days ago, the longest Cloudflare keeps. Pick a later moment.",
      );
    const { createdAt } = await goBack(ctx, userSourceId, "moment", () =>
      bookmarkForTime(ctx.sqlite, at).catch((err: unknown) => {
        if (err instanceof PitrUnavailableError) throw err;
        console.error(`[${APP_NAME}] Cloudflare has nothing from ${input.at}:`, String(err));
        throw new OpError(
          502,
          "Cloudflare doesn't have the books from that moment, for example because this business was only just added. Pick a later one. Nothing was changed.",
        );
      }),
    );
    return { ok: true as const, moment: createdAt };
  },
});
