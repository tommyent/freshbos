import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WORKER_SCHEMA_DDL } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import { createDatabase } from "../../db/node-sqlite";

const fsFaults = vi.hoisted(() => ({
  linkCode: null as string | null,
  failWxWriteAfterCreate: false,
  wxOpenCode: null as string | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async link(...args: Parameters<typeof actual.link>) {
      if (fsFaults.linkCode) {
        const err = new Error(`simulated ${fsFaults.linkCode}`) as NodeJS.ErrnoException;
        err.code = fsFaults.linkCode;
        throw err;
      }
      return actual.link(...args);
    },
    async open(...args: Parameters<typeof actual.open>) {
      const [, flags] = args;
      if (flags === "wx" && fsFaults.wxOpenCode) {
        const err = new Error(`simulated ${fsFaults.wxOpenCode}`) as NodeJS.ErrnoException;
        err.code = fsFaults.wxOpenCode;
        throw err;
      }
      const fh = await actual.open(...args);
      if (flags === "wx" && fsFaults.failWxWriteAfterCreate) {
        return {
          ...fh,
          async writeFile() {
            const err = new Error("simulated ENOSPC") as NodeJS.ErrnoException;
            err.code = "ENOSPC";
            throw err;
          },
          close: () => fh.close(),
        } as unknown as FileHandle;
      }
      return fh;
    },
  };
});

import {
  createNodeFilePitr,
  pendingRestorePathFor,
  RestoreAlreadyPendingError,
} from "./node-restore-points";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "freshbos-node-pitr-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  fsFaults.linkCode = null;
  fsFaults.failWxWriteAfterCreate = false;
  fsFaults.wxOpenCode = null;
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("writePendingRestore wx fallback cleanup", () => {
  it("unlinks the pending-restore file created by this attempt when the wx write throws", async () => {
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const ts = new Date(Date.now() - 60_000).toISOString().replaceAll(/[:.]/g, "-");
    const snap = `freshbos.sqlite.restore-${ts}-wxfail01.sqlite`;

    const db = createDatabase(dbPath, { migrate: false });
    try {
      db.sqlite.exec(WORKER_SCHEMA_DDL);
      migrateDatabase(db.sqlite);
      copyFileSync(dbPath, path.join(dataDir, snap));

      const pitr = createNodeFilePitr(dbPath, () => db.sqlite);
      const markerPath = pendingRestorePathFor(dbPath);

      fsFaults.linkCode = "ENOTSUP";
      fsFaults.failWxWriteAfterCreate = true;

      await expect(pitr.storage.onNextSessionRestoreBookmark(`file:${snap}`)).rejects.toThrow(
        /ENOSPC/,
      );
      expect(existsSync(markerPath)).toBe(false);

      // Once the transient write error clears, the wx fallback succeeds.
      fsFaults.failWxWriteAfterCreate = false;
      await expect(pitr.storage.onNextSessionRestoreBookmark(`file:${snap}`)).resolves.toMatch(
        /^file:freshbos\.sqlite\.restore-/,
      );
      expect(readFileSync(markerPath, "utf-8")).toBe(`${snap}\n`);
    } finally {
      db.sqlite.close();
    }
  });

  it("does not unlink an existing pending-restore file when wx fails before creating it", async () => {
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const ts = new Date(Date.now() - 60_000).toISOString().replaceAll(/[:.]/g, "-");
    const snapA = `freshbos.sqlite.restore-${ts}-wxkeep0a.sqlite`;
    const snapB = `freshbos.sqlite.restore-${ts}-wxkeep0b.sqlite`;

    const db = createDatabase(dbPath, { migrate: false });
    try {
      db.sqlite.exec(WORKER_SCHEMA_DDL);
      migrateDatabase(db.sqlite);
      copyFileSync(dbPath, path.join(dataDir, snapA));
      copyFileSync(dbPath, path.join(dataDir, snapB));

      const pitr = createNodeFilePitr(dbPath, () => db.sqlite);
      const markerPath = pendingRestorePathFor(dbPath);
      writeFileSync(markerPath, `${snapA}\n`, "utf-8");

      // 1. EEXIST on wx open: throws RestoreAlreadyPendingError and leaves existing marker intact.
      fsFaults.linkCode = "ENOTSUP";
      await expect(
        pitr.storage.onNextSessionRestoreBookmark(`file:${snapB}`),
      ).rejects.toBeInstanceOf(RestoreAlreadyPendingError);
      expect(existsSync(markerPath)).toBe(true);
      expect(readFileSync(markerPath, "utf-8")).toBe(`${snapA}\n`);

      // 2. Non-EEXIST error on wx open (e.g. EACCES): rethrows and leaves existing marker intact.
      fsFaults.wxOpenCode = "EACCES";
      await expect(pitr.storage.onNextSessionRestoreBookmark(`file:${snapB}`)).rejects.toThrow(
        /EACCES/,
      );
      expect(existsSync(markerPath)).toBe(true);
      expect(readFileSync(markerPath, "utf-8")).toBe(`${snapA}\n`);
    } finally {
      db.sqlite.close();
    }
  });
});
