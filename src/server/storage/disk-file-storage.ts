import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SqliteDatabase } from "../../db/client";
import type { FileStorage } from "../file-storage";
import { createSqliteFileStorage } from "./sqlite-file-storage";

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
 * Disk-backed FileStorage for the Node / Docker target. Keys always come from the database, never
 * directly from a URL, and are still verified against path traversal before touching the filesystem.
 * Writes go through a sibling temp file and atomic rename so a crash never leaves a half-written file.
 */
export function createDiskFileStorage(rootDir: string): FileStorage {
  const resolvedRoot = path.resolve(rootDir);
  return {
    async put(key, bytes) {
      const target = resolveSafePath(resolvedRoot, key);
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
      try {
        const buf = await readFile(target);
        const body = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return { body, size: body.byteLength };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw err;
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
