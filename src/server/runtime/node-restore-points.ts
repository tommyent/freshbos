/**
 * File-backed pre-migration restore points and migration hold store for the Node / Docker runtime.
 *
 * Uses SQLite's online backup API (`better-sqlite3`'s `sqlite.backup()`) to write a consistent
 * sibling `.sqlite` snapshot before pending migrations run, and a sibling JSON hold file so
 * restoring from `/recovery` prevents a broken version from re-running the failed migration.
 */
import { randomUUID } from "node:crypto";
import {
  access,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { APP_NAME } from "../../shared/app-info";
import type { HoldStore, MigrationHold } from "../backups/recovery";
import { PITR_WINDOW_MS } from "../backups/restore-points";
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

export class RestoreAlreadyPendingError extends Error {
  constructor() {
    super("A restore is already in progress.");
    this.name = "RestoreAlreadyPendingError";
  }
}

export class InvalidPendingRestoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPendingRestoreError";
  }
}

export type NodeFilePitr = {
  storage: PitrStorage;
  /** Returns true when a pending-restore marker exists on disk. */
  hasPendingRestore(): Promise<boolean>;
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

  const hasPendingRestore = async (): Promise<boolean> => {
    try {
      await access(pendingPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw err;
    }
  };

  const writePendingRestore = async (filename: string): Promise<void> => {
    await mkdir(dbDir, { recursive: true });
    const tmp = `${pendingPath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmp, `${filename}\n`, "utf-8");
      try {
        await link(tmp, pendingPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") throw new RestoreAlreadyPendingError();
        if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
          let fh: FileHandle;
          try {
            fh = await open(pendingPath, "wx");
          } catch (openErr) {
            if ((openErr as NodeJS.ErrnoException)?.code === "EEXIST") {
              throw new RestoreAlreadyPendingError();
            }
            throw openErr;
          }
          let closed = false;
          try {
            await fh.writeFile(`${filename}\n`, "utf-8");
            closed = true;
            await fh.close();
          } catch (wxErr) {
            if (!closed) await fh.close().catch(() => {});
            await unlink(pendingPath).catch(() => {});
            throw wxErr;
          }
        } else {
          throw err;
        }
      }
    } finally {
      await unlink(tmp).catch(() => {});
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
    if (!filename) {
      throw new InvalidPendingRestoreError("Pending restore marker is empty");
    }
    try {
      return resolveSnapshotPath(dbDir, dbBase, `${BOOKMARK_PREFIX}${filename}`);
    } catch (err) {
      throw new InvalidPendingRestoreError(
        err instanceof Error ? err.message : "Invalid restore point filename",
      );
    }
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
    hasPendingRestore,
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

function parseSnapshotTimestamp(name: string, snapshotPrefix: string): number | null {
  const rest = name.slice(snapshotPrefix.length);
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-/.exec(rest);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Deletes restore-point snapshot files older than `PITR_WINDOW_MS` (by the timestamp in the file
 * name, falling back to mtime) and stray `.tmp` files next to the database on startup so snapshots
 * do not grow without bound. Never deletes a snapshot just because no database row points to it
 * (a crash mid-restore leaves an unrecorded undo snapshot that must survive). Never throws.
 */
export async function pruneRestorePoints(dbFilePath: string, now = Date.now()): Promise<number> {
  const resolvedDb = path.resolve(dbFilePath);
  const dbDir = path.dirname(resolvedDb);
  const dbBase = path.basename(resolvedDb);
  const snapshotPrefix = `${dbBase}.restore-`;
  const tempPrefix = `${dbBase}.`;

  let deleted = 0;
  try {
    const entries = await readdir(dbDir);
    for (const name of entries) {
      const isSnapshot = name.startsWith(snapshotPrefix) && name.endsWith(".sqlite");
      const isStrayTmp = name.startsWith(tempPrefix) && name.endsWith(".tmp");
      if (!isSnapshot && !isStrayTmp) continue;

      const fullPath = path.join(dbDir, name);
      if (isSnapshot) {
        let createdAtMs = parseSnapshotTimestamp(name, snapshotPrefix);
        if (createdAtMs === null) {
          try {
            const info = await lstat(fullPath);
            if (!info.isFile()) continue;
            createdAtMs = info.mtimeMs;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== "ENOENT") {
              console.warn(`[${APP_NAME}] Couldn't inspect restore point file ${name}`, err);
            }
            continue;
          }
        }
        if (now - createdAtMs < PITR_WINDOW_MS) continue;
      }

      try {
        await unlink(fullPath);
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
