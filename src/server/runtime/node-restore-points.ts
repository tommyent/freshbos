/**
 * File-backed pre-migration restore points and migration hold store for the Node / Docker runtime.
 *
 * Uses SQLite's online backup API (`better-sqlite3`'s `sqlite.backup()`) to write a consistent
 * sibling `.sqlite` snapshot before pending migrations run, and a sibling JSON hold file so
 * restoring from `/recovery` prevents a broken version from re-running the failed migration.
 */
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import type { HoldStore, MigrationHold } from "../backups/recovery";
import type { PitrStorage } from "../backups/restore-points";

const BOOKMARK_PREFIX = "file:";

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
  /** Consumes and returns the scheduled snapshot file path to swap in on restart, or null. */
  takePendingRestore(): string | null;
  /** Clears any pending restore path (e.g. if a restore is aborted). */
  clearPendingRestore(): void;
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
  let pendingRestorePath: string | null = null;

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
        const undoBookmark = await takeSnapshot();
        pendingRestorePath = snapshotPath;
        return undoBookmark;
      },
    },
    takePendingRestore() {
      const next = pendingRestorePath;
      pendingRestorePath = null;
      return next;
    },
    clearPendingRestore() {
      pendingRestorePath = null;
    },
  };
}

/**
 * Atomically replaces `dbFilePath` with a copy of `snapshotPath` and removes any stale WAL/SHM
 * sidecar files so the reopened SQLite handle reads the restored snapshot cleanly.
 */
export async function applySnapshotFile(dbFilePath: string, snapshotPath: string): Promise<void> {
  const resolvedDb = path.resolve(dbFilePath);
  const tmpPath = `${resolvedDb}.restoring-${randomUUID().slice(0, 8)}.tmp`;
  try {
    await copyFile(snapshotPath, tmpPath);
    await rename(tmpPath, resolvedDb);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await unlink(`${resolvedDb}-wal`).catch(() => {});
  await unlink(`${resolvedDb}-shm`).catch(() => {});
}
