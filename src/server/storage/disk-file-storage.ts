import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SqliteDatabase } from "../../db/client";
import type { FileStorage } from "../file-storage";
import { createSqliteFileStorage } from "./sqlite-file-storage";

const SYMLINK_ERROR = "Refusing to follow symbolic link in storage path";

function resolveSafePath(rootDir: string, key: string): string {
  if (
    !key ||
    key.includes("\0") ||
    key.includes("\\") ||
    key.startsWith("/") ||
    key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error("Invalid storage key");
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, key);
  if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error("Invalid storage key");
  }
  return resolvedTarget;
}

/**
 * Checks every existing path component from `resolvedRoot` down through `key` with `lstat` and
 * rejects if any component is a symbolic link.
 */
async function assertNoSymlinks(resolvedRoot: string, key: string): Promise<void> {
  const segments = key.split("/");
  let current = resolvedRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(SYMLINK_ERROR);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw err;
    }
  }
}

/**
 * Disk-backed FileStorage for the Node / Docker target. Keys always come from the database, never
 * directly from a URL, and are still verified against path traversal and symlinks before touching
 * the filesystem. Writes go through a sibling temp file and atomic rename so a crash never leaves
 * a half-written file.
 */
export function createDiskFileStorage(rootDir: string): FileStorage {
  const resolvedRoot = path.resolve(rootDir);
  return {
    async put(key, bytes) {
      const target = resolveSafePath(resolvedRoot, key);
      await assertNoSymlinks(resolvedRoot, key);
      const dir = path.dirname(target);
      await mkdir(dir, { recursive: true });
      const tmp = path.join(dir, `.${path.basename(target)}.${randomUUID()}.tmp`);
      try {
        await writeFile(tmp, bytes);
        await rename(tmp, target);
      } catch (err) {
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
    },
    async get(key) {
      if (!key) return null;
      let target: string;
      try {
        target = resolveSafePath(resolvedRoot, key);
      } catch {
        return null;
      }
      await assertNoSymlinks(resolvedRoot, key);
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      let handle;
      try {
        handle = await open(target, flags);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") return null;
        if (code === "ELOOP") throw new Error(SYMLINK_ERROR);
        throw err;
      }
      try {
        const buf = await handle.readFile();
        const body = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return { body, size: body.byteLength };
      } finally {
        await handle.close();
      }
    },
    async delete(key) {
      if (!key) return;
      let target: string;
      try {
        target = resolveSafePath(resolvedRoot, key);
      } catch {
        return;
      }
      await assertNoSymlinks(resolvedRoot, key);
      try {
        await unlink(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
    },
  };
}

/**
 * File storage for the Node / Docker runtime: writes go to disk under `rootDir`, while reads fall
 * back to SQLite `file_blobs` so a database restored from a no-R2 Cloudflare deploy keeps serving
 * previously uploaded files.
 */
export function createNodeFileStorage(rootDir: string, sqlite: SqliteDatabase): FileStorage {
  const disk = createDiskFileStorage(rootDir);
  const database = createSqliteFileStorage(sqlite);
  return {
    put: (key, bytes, contentType) => disk.put(key, bytes, contentType),
    async get(key) {
      return (await disk.get(key)) ?? (await database.get(key));
    },
    async delete(key) {
      await disk.delete?.(key);
      await database.delete?.(key);
    },
  };
}
