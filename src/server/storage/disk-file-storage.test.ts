import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createDatabase } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import { createDiskFileStorage, createNodeFileStorage } from "./disk-file-storage";
import { createSqliteFileStorage } from "./sqlite-file-storage";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "freshbos-disk-storage-"));
  tempDirs.push(dir);
  return dir;
}

async function bytesOf(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  return body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
}

function pattern(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 29 + 11) % 251;
  return out;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("disk-backed file storage", () => {
  it("round-trips nested files, overwrites cleanly, and deletes them", async () => {
    const dir = makeTempDir();
    const storage = createDiskFileStorage(dir);
    const data = pattern(16_384);

    await storage.put("receipts/2026/inv-1.pdf", data, "application/pdf");
    const got = await storage.get("receipts/2026/inv-1.pdf");
    expect(got).not.toBeNull();
    expect(got!.size).toBe(data.byteLength);
    expect(Buffer.from(await bytesOf(got!.body)).equals(Buffer.from(data))).toBe(true);

    // Overwrite with smaller content
    const replacement = pattern(42);
    await storage.put("receipts/2026/inv-1.pdf", replacement, "application/pdf");
    const updated = await storage.get("receipts/2026/inv-1.pdf");
    expect(updated!.size).toBe(42);
    expect(Buffer.from(await bytesOf(updated!.body)).equals(Buffer.from(replacement))).toBe(true);

    // Missing file returns null
    expect(await storage.get("receipts/does-not-exist.pdf")).toBeNull();

    // Delete removes the file and is idempotent
    await storage.delete!("receipts/2026/inv-1.pdf");
    expect(await storage.get("receipts/2026/inv-1.pdf")).toBeNull();
    await expect(storage.delete!("receipts/2026/inv-1.pdf")).resolves.toBeUndefined();
  });

  it("rejects path traversal and invalid keys", async () => {
    const storage = createDiskFileStorage(makeTempDir());
    const data = new Uint8Array([1, 2, 3]);
    const badKeys = [
      "",
      "/etc/passwd",
      "../escape.txt",
      "receipts/../../escape.txt",
      "receipts/./file.pdf",
      "receipts//file.pdf",
      String.raw`receipts\file.pdf`,
      "receipts/bad\0name.pdf",
    ];
    for (const key of badKeys) {
      await expect(storage.put(key, data, "application/pdf")).rejects.toThrow(
        /Invalid storage key/,
      );
      expect(await storage.get(key)).toBeNull();
    }
  });

  it("writes new files to disk while still reading older SQLite file_blobs", async () => {
    const dir = makeTempDir();
    const database = createDatabase(":memory:");
    migrateDatabase(database.sqlite);

    const legacy = pattern(128);
    await createSqliteFileStorage(database.sqlite).put("legacy/logo.png", legacy, "image/png");

    const storage = createNodeFileStorage(dir, database.sqlite);
    const fresh = pattern(256);
    await storage.put("uploads/receipt.png", fresh, "image/png");

    // New upload is on disk, not in SQLite file_blobs
    expect((await createDiskFileStorage(dir).get("uploads/receipt.png"))?.size).toBe(256);
    expect(await createSqliteFileStorage(database.sqlite).get("uploads/receipt.png")).toBeNull();

    // Both disk and legacy SQLite files can be read
    expect((await storage.get("uploads/receipt.png"))?.size).toBe(256);
    expect((await storage.get("legacy/logo.png"))?.size).toBe(128);

    // Delete removes from both stores
    await storage.delete!("legacy/logo.png");
    expect(await storage.get("legacy/logo.png")).toBeNull();
    await storage.delete!("uploads/receipt.png");
    expect(await storage.get("uploads/receipt.png")).toBeNull();

    database.sqlite.close();
  });

  it("refuses to read, write, or delete through symlinks", async () => {
    const storageDir = makeTempDir();
    const outsideDir = makeTempDir();
    const secretFile = path.join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "top-secret");

    mkdirSync(path.join(storageDir, "uploads"), { recursive: true });
    symlinkSync(secretFile, path.join(storageDir, "uploads", "linked.txt"));
    symlinkSync(outsideDir, path.join(storageDir, "linked-dir"));

    const storage = createDiskFileStorage(storageDir);
    const payload = new Uint8Array([1, 2, 3, 4]);

    await expect(storage.get("uploads/linked.txt")).rejects.toThrow(/symbolic link/i);
    await expect(storage.put("uploads/linked.txt", payload, "text/plain")).rejects.toThrow(
      /symbolic link/i,
    );
    await expect(storage.delete!("uploads/linked.txt")).rejects.toThrow(/symbolic link/i);

    await expect(storage.get("linked-dir/secret.txt")).rejects.toThrow(/symbolic link/i);
    await expect(storage.put("linked-dir/new.txt", payload, "text/plain")).rejects.toThrow(
      /symbolic link/i,
    );
    await expect(storage.delete!("linked-dir/secret.txt")).rejects.toThrow(/symbolic link/i);

    // Outside file remains untouched.
    expect(readFileSync(secretFile, "utf-8")).toBe("top-secret");
  });
});
