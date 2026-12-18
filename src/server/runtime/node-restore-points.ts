/**
 * File-backed pre-migration restore points and migration hold store for the Node / Docker runtime.
 *
 * Uses SQLite's online backup API (`better-sqlite3`'s `sqlite.backup()`) to write a consistent
 * sibling `.sqlite` snapshot before pending migrations run, and a sibling JSON hold file so
 * restoring from `/recovery` prevents a broken version from re-running the failed migration.
 */
import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import type { MigratableDatabase } from "../../db/migrations";
import { APP_NAME } from "../../shared/app-info";
import type { HoldStore, MigrationHold } from "../backups/recovery";
import { isRestorable, RESTORE_POINTS_TABLE } from "../backups/restore-points";
import type { PitrStorage } from "../backups/restore-points";

const BOOKMARK_PREFIX = "file:";

export function pendingRestorePathFor(dbFilePath: string): string {
  return `${path.resolve(dbFilePath)}.pending-restore`;
}

function safeTimestamp(): string {
  return new Date().toISOString().replaceAll(/[:.]/g, "-");
}

function resolveSnapshotPath(dbDir: string, dbBase: string, bookmark: string): string {
  if (!bookmark.startsWith(BOOKMARK_PREFIX)) {
    throw new Error("Invalid restore point bookmark");
  }
  const filename = bookmark.slice(BOOKMARK_PREFIX.length);
  const expectedPrefix = `${dbBase}.restore-`;
  if (
    !filename ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0") ||
    filename.includes("..") ||
    !filename.startsWith(expectedPrefix) ||
    !filename.endsWith(".sqlite")
  ) {
    throw new Error("Invalid restore point filename");
  }
  const resolvedDir = path.resolve(dbDir);
  const resolved = path.resolve(resolvedDir, filename);
  if (!resolved.startsWith(`${resolvedDir}${path.sep}`)) {
    throw new Error("Invalid restore point path");
  }
  return resolved;
}

export function createNodeHoldStore(dbFilePath: string): HoldStore {
  const holdPath = `${path.resolve(dbFilePath)}.migration-hold.json`;
  return {
    async get() {
      try {
        const raw = await readFile(holdPath, "utf-8");
        return JSON.parse(raw) as MigrationHold;
      } catch {
        return null;
      }
    },
    async put(hold) {
      await mkdir(path.dirname(holdPath), { recursive: true });
      const tmp = `${holdPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(hold), "utf-8");
        await rename(tmp, holdPath);
      } catch (err) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
    },
    async delete() {
      try {
        await unlink(holdPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
    },
  };
}

export type NodeFilePitr = {
  storage: PitrStorage;
  /** Reads and validates any persisted pending restore snapshot path, or returns null. */
  readPendingRestore(): Promise<string | null>;
  /** Removes the persisted pending restore marker if present. */
  clearPendingRestore(): Promise<void>;
};

/**
 * Creates a `PitrStorage` backed by sibling SQLite snapshot files next to `dbFilePath`.
 * `getSqlite()` returns the currently open `better-sqlite3` handle.
 */
export function createNodeFilePitr(
  dbFilePath: string,
  getSqlite: () => Database.Database | null,
): NodeFilePitr {
  const resolvedDb = path.resolve(dbFilePath);
  const dbDir = path.dirname(resolvedDb);
  const dbBase = path.basename(resolvedDb);
  const pendingPath = pendingRestorePathFor(resolvedDb);

  const writePendingRestore = async (filename: string): Promise<void> => {
    await mkdir(dbDir, { recursive: true });
    const tmp = `${pendingPath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmp, `${filename}\n`, "utf-8");
      await rename(tmp, pendingPath);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  };

  const clearPendingRestore = async (): Promise<void> => {
    try {
      await unlink(pendingPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  };

  const readPendingRestore = async (): Promise<string | null> => {
    let raw: string;
    try {
      raw = await readFile(pendingPath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw err;
    }
    const filename = raw.trim();
    if (!filename) return null;
    return resolveSnapshotPath(dbDir, dbBase, `${BOOKMARK_PREFIX}${filename}`);
  };

  const takeSnapshot = async (): Promise<string> => {
    const sqlite = getSqlite();
    if (!sqlite) throw new Error("Database is not open");
    await mkdir(dbDir, { recursive: true });
    const filename = `${dbBase}.restore-${safeTimestamp()}-${randomUUID().slice(0, 8)}.sqlite`;
    const finalPath = path.join(dbDir, filename);
    const tmpPath = `${finalPath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await sqlite.backup(tmpPath);
      await rename(tmpPath, finalPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
    return `${BOOKMARK_PREFIX}${filename}`;
  };

  return {
    storage: {
      async getCurrentBookmark() {
        return takeSnapshot();
      },
      async onNextSessionRestoreBookmark(bookmark) {
        const snapshotPath = resolveSnapshotPath(dbDir, dbBase, bookmark);
        let info;
        try {
          info = await lstat(snapshotPath);
        } catch {
          throw new Error("Restore point snapshot file not found on disk");
        }
        if (info.isSymbolicLink() || !info.isFile()) {
          throw new Error("Restore point snapshot is not a regular file");
        }
        // Persist the pending restore before taking the undo snapshot so a crash mid-restore
        // still applies the restore on next startup rather than stranding a migration hold.
        const filename = bookmark.slice(BOOKMARK_PREFIX.length);
        await writePendingRestore(filename);
        try {
          return await takeSnapshot();
        } catch (err) {
          await clearPendingRestore().catch(() => {});
          throw err;
        }
      },
    },
    readPendingRestore,
    clearPendingRestore,
  };
}

/**
 * Atomically replaces `dbFilePath` with a copy of `snapshotPath`, removing any stale WAL/SHM
 * sidecar files before the rename so a crash between rename and cleanup cannot replay old WAL
 * frames onto the restored database.
 */
export async function applySnapshotFile(dbFilePath: string, snapshotPath: string): Promise<void> {
  const info = await lstat(snapshotPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("Restore point snapshot is not a regular file");
  }
  const resolvedDb = path.resolve(dbFilePath);
  const tmpPath = `${resolvedDb}.restoring-${randomUUID().slice(0, 8)}.tmp`;
  try {
    await copyFile(snapshotPath, tmpPath);
    await unlink(`${resolvedDb}-wal`).catch(() => {});
    await unlink(`${resolvedDb}-shm`).catch(() => {});
    await rename(tmpPath, resolvedDb);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Deletes expired or orphaned restore-point snapshot files and stray `.tmp` files next to the
 * database on startup so snapshots do not grow without bound. Never throws.
 */
export async function pruneRestorePoints(
  dbFilePath: string,
  sqlite: MigratableDatabase,
  now = Date.now(),
): Promise<number> {
  const resolvedDb = path.resolve(dbFilePath);
  const dbDir = path.dirname(resolvedDb);
  const dbBase = path.basename(resolvedDb);
  const snapshotPrefix = `${dbBase}.restore-`;
  const tempPrefix = `${dbBase}.`;

  let deleted = 0;
  try {
    const rows = sqlite
      .prepare(`SELECT bookmark, created_at FROM ${RESTORE_POINTS_TABLE}`)
      .all() as Array<{ bookmark: string; created_at: string }>;
    const keep = new Set<string>();
    for (const row of rows) {
      if (
        typeof row.bookmark === "string" &&
        row.bookmark.startsWith(BOOKMARK_PREFIX) &&
        isRestorable({ createdAt: row.created_at }, now)
      ) {
        keep.add(row.bookmark.slice(BOOKMARK_PREFIX.length));
      }
    }

    const entries = await readdir(dbDir);
    for (const name of entries) {
      const isSnapshot = name.startsWith(snapshotPrefix) && name.endsWith(".sqlite");
      const isStrayTmp = name.startsWith(tempPrefix) && name.endsWith(".tmp");
      if ((!isSnapshot || keep.has(name)) && !isStrayTmp) continue;
      try {
        await unlink(path.join(dbDir, name));
        deleted += 1;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" && code !== "EISDIR") {
          console.warn(`[${APP_NAME}] Couldn't prune stale file ${name}`, err);
        }
      }
    }
  } catch (err) {
    console.warn(`[${APP_NAME}] Couldn't prune restore point files`, err);
  }
  return deleted;
}
