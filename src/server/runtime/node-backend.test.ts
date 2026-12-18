import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WORKER_SCHEMA_DDL } from "../../db/client";
import { MIGRATIONS, migrateDatabase, schemaStatus } from "../../db/migrations";
import { createDatabase } from "../../db/node-sqlite";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import {
  configurePitr,
  ensureRestorePointsTable,
  listRestorePoints,
  PITR_WINDOW_MS,
  recordRestorePoint,
  RestoreApplyError,
} from "../backups/restore-points";
import { loadRuntimeConfig } from "./env";
import { createNodeBackend, resolveNodeStoragePaths } from "./node-backend";
import type { NodeBackend } from "./node-backend";
import {
  applySnapshotFile,
  createNodeFilePitr,
  createNodeHoldStore,
  pendingRestorePathFor,
} from "./node-restore-points";

const tempDirs: string[] = [];
const backends: NodeBackend[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "freshbos-node-backend-"));
  tempDirs.push(dir);
  return dir;
}

function makeMeta(method: string, urlPath: string, cookie?: string) {
  return {
    method,
    url: `http://localhost:3000${urlPath}`,
    cookie: cookie ?? null,
    authorization: null,
    userAgent: "vitest",
    forwardedProto: null,
    clientIp: "127.0.0.1",
  };
}

const last = MIGRATIONS.length - 1;
const savedMigrations = [{ ...MIGRATIONS[last - 1]! }, { ...MIGRATIONS[last]! }];

afterEach(async () => {
  Object.assign(MIGRATIONS[last - 1]!, savedMigrations[0]);
  Object.assign(MIGRATIONS[last]!, savedMigrations[1]);
  while (backends.length) await backends.pop()!.close();
  configurePitr(null);
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore if already removed
    }
    rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("Node storage path and config selection", () => {
  it("resolves default, data-dir, database-url, and explicit file paths", () => {
    expect(resolveNodeStoragePaths({})).toEqual({
      databaseUrl: path.join("./data", "freshbos.sqlite"),
      filesDir: path.join("./data", "files"),
    });

    expect(resolveNodeStoragePaths({ FRESHBOS_DATA_DIR: "/data" })).toEqual({
      databaseUrl: path.join("/data", "freshbos.sqlite"),
      filesDir: path.join("/data", "files"),
    });

    expect(resolveNodeStoragePaths({ DATABASE_URL: "/srv/books/app.sqlite" })).toEqual({
      databaseUrl: "/srv/books/app.sqlite",
      filesDir: path.join("/srv/books", "files"),
    });

    expect(
      resolveNodeStoragePaths({
        DATABASE_URL: "/data/freshbos.sqlite",
        FRESHBOS_FILES_DIR: "/mnt/uploads",
      }),
    ).toEqual({
      databaseUrl: "/data/freshbos.sqlite",
      filesDir: "/mnt/uploads",
    });

    expect(resolveNodeStoragePaths({ DATABASE_URL: ":memory:" })).toEqual({
      databaseUrl: ":memory:",
      filesDir: "./data/files",
    });
  });

  it("selects runtime: 'node' when marked and keeps worker default unchanged", () => {
    const workerCfg = loadRuntimeConfig({ ENVIRONMENT: "development" });
    expect(workerCfg.runtimeEnv.runtime).toBe("worker");

    const nodeCfg = loadRuntimeConfig({
      ENVIRONMENT: "production",
      APP_URL: "https://books.example.com/",
      __FRESHBOS_RUNTIME__: "node",
    });
    expect(nodeCfg.runtimeEnv.runtime).toBe("node");
    expect(nodeCfg.runtimeEnv.appUrl).toBe("https://books.example.com");
    expect(nodeCfg.runtimeEnv.production).toBe(true);

    expect(() => loadRuntimeConfig({ SETUP_TOKEN: "short", __FRESHBOS_RUNTIME__: "node" })).toThrow(
      /check your environment variables \/ \.env/,
    );
  });
});

describe("Node backend lifecycle and persistence", () => {
  it("persists SQLite data and uploaded files on disk across restarts", async () => {
    const dataDir = makeTempDir();
    const env = {
      ENVIRONMENT: "development",
      FRESHBOS_DATA_DIR: dataDir,
      ADMIN_SEED_TOKEN: "0123456789abcdef0123456789abcdef",
    };

    const first = createNodeBackend({ env });
    backends.push(first);

    // Health reports runtime: "node"
    const health = await first.call("system.health", undefined, makeMeta("GET", "/api/health"));
    expect(health.ok).toBe(true);
    if (health.ok) {
      expect(health.data).toMatchObject({ ok: true, runtime: "node" });
    }

    // Complete first-run setup
    const setup = await first.call(
      "setup.complete",
      {
        business: {
          name: "Acme Inc.",
          country: "US",
          currency: "USD",
          timezone: "UTC",
          email: "owner@example.com",
        },
        owner: {
          firstName: "Jane",
          lastName: "Doe",
          email: "owner@example.com",
          password: "A-strong-test-password-123!",
        },
      },
      makeMeta("POST", "/api/setup"),
    );
    expect(setup.ok).toBe(true);
    const cookieHeader = setup.headers.find(([k]) => k.toLowerCase() === "set-cookie")?.[1] ?? "";
    const sessionCookie = cookieHeader.split(";")[0];
    expect(sessionCookie).toContain("freshbos_session=");

    // Upload a file via files.upload (writes to disk storage)
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const upload = await first.call(
      "files.upload",
      {
        filename: "receipt.png",
        bytes: png,
        entityType: "business",
        entitySourceId: null,
        relation: "logo",
      },
      makeMeta("POST", "/api/files/upload", sessionCookie),
    );
    expect(upload.ok).toBe(true);
    const uploadedId = upload.ok
      ? (upload.data as { data?: { sourceId?: string } }).data?.sourceId
      : undefined;
    expect(uploadedId).toBeTruthy();

    // Admin status reports a non-zero SQLite database size
    const adminStatus = await first.call("admin.status", undefined, {
      ...makeMeta("GET", "/api/admin/status"),
      authorization: `Bearer ${env.ADMIN_SEED_TOKEN}`,
    });
    expect(adminStatus.ok).toBe(true);
    if (adminStatus.ok) {
      expect((adminStatus.data as { databaseSize: number }).databaseSize).toBeGreaterThan(0);
    }

    // Confirm SQLite DB file exists in the data directory
    expect(existsSync(path.join(dataDir, "freshbos.sqlite"))).toBe(true);

    // Close and reopen a brand-new backend pointing at the same volume directory
    await first.close();
    backends.pop();

    const second = createNodeBackend({ env });
    backends.push(second);

    const statusAfterRestart = await second.call(
      "setup.status",
      undefined,
      makeMeta("GET", "/api/setup/status"),
    );
    expect(statusAfterRestart.ok).toBe(true);
    if (statusAfterRestart.ok) {
      expect(statusAfterRestart.data).toMatchObject({ needsSetup: false });
    }

    // Previous session still works and uploaded file still reads back from disk
    const content = await second.call(
      "files.content",
      { sourceId: uploadedId! },
      makeMeta("GET", `/api/files/${uploadedId}/content`, sessionCookie),
    );
    expect(content.ok).toBe(true);
    if (content.ok) {
      const returned = (content.data as { bytes: Uint8Array }).bytes;
      expect(Buffer.from(returned).equals(Buffer.from(png))).toBe(true);
    }
  });
});

describe("Node backend recovery mode and pre-migration restore points", () => {
  it("keeps /api/health at 200 with recovery:true when /data cannot be opened", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const readOnlyDir = makeTempDir();
    chmodSync(readOnlyDir, 0o500);

    const backend = createNodeBackend({
      env: {
        ENVIRONMENT: "production",
        FRESHBOS_DATA_DIR: readOnlyDir,
        SETUP_TOKEN: "recovery-test-token-123",
      },
    });
    backends.push(backend);

    const health = await backend.call("system.health", undefined, makeMeta("GET", "/api/health"));
    expect(health.ok).toBe(true);
    expect(health.status).toBe(200);
    if (health.ok) {
      expect(health.data).toMatchObject({ ok: true, recovery: true, runtime: "node" });
    }

    const setup = await backend.call(
      "setup.status",
      undefined,
      makeMeta("GET", "/api/setup/status"),
    );
    expect(setup).toMatchObject({ ok: false, status: 503, details: { recovery: true } });

    const recoveryPublic = await backend.recoveryRequest(null, { clientIp: "127.0.0.1" });
    expect(recoveryPublic.status).toBe(200);
    expect(recoveryPublic.body).toMatchObject({ recovery: true, codeKind: "token" });

    const recoveryStatus = await backend.recoveryRequest(
      { action: "status", code: "recovery-test-token-123" },
      { clientIp: "127.0.0.1" },
    );
    expect(recoveryStatus.status).toBe(200);
    expect(recoveryStatus.body.recovery).toBe(true);
  });

  it("backs up SQLite before pending migrations and restores it from /recovery", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const latest = MIGRATIONS[last]!.id;
    const priorVersion = MIGRATIONS[last - 2]!.id;

    // Prepare an existing database that is 2 migrations behind.
    {
      const seed = createDatabase(dbPath, { migrate: false });
      seed.sqlite.exec(WORKER_SCHEMA_DDL);
      migrateDatabase(seed.sqlite);
      for (const m of MIGRATIONS.slice(-2)) {
        seed.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(m.id);
      }
      expect(schemaStatus(seed.sqlite).current).toBe(priorVersion);
      seed.sqlite.close();
    }

    // First pending migration commits; second throws.
    MIGRATIONS[last - 1]!.up = () => {};
    MIGRATIONS[last]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };

    const code = "recovery-test-token-123";
    const backend = createNodeBackend({
      env: {
        ENVIRONMENT: "production",
        FRESHBOS_DATA_DIR: dataDir,
        SETUP_TOKEN: code,
      },
    });
    backends.push(backend);

    // Health stays 200 with recovery: true while other ops answer 503.
    const health = await backend.call("system.health", undefined, makeMeta("GET", "/api/health"));
    expect(health.ok).toBe(true);
    if (health.ok) {
      expect(health.data).toMatchObject({ ok: true, recovery: true, runtime: "node" });
    }
    expect(
      await backend.call("setup.status", undefined, makeMeta("GET", "/api/setup/status")),
    ).toMatchObject({ ok: false, status: 503 });

    // A sibling SQLite snapshot file was created before migrating.
    const snapshots = readdirSync(dataDir).filter(
      (f) => f.startsWith("freshbos.sqlite.restore-") && f.endsWith(".sqlite"),
    );
    expect(snapshots).toHaveLength(1);

    // /api/recovery shows the error and the pre-update restore point.
    const status = await backend.recoveryRequest(
      { action: "status", code },
      { clientIp: "127.0.0.1" },
    );
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      ok: true,
      recovery: true,
      updateFailed: true,
      pitrAvailable: true,
      holdAvailable: true,
      restorePoint: {
        id: 1,
        schemaFrom: priorVersion,
        schemaTo: latest,
        restorable: true,
      },
    });
    expect(String(status.body.error)).toContain("no such column: widgets.colour");

    // Restoring swaps the snapshot back in, holds this version back, and preserves the undo point.
    const restored = await backend.recoveryRequest(
      { action: "restore", code },
      { clientIp: "127.0.0.1" },
    );
    expect(restored.status).toBe(200);
    expect(restored.restart).toBe(true);
    expect(restored.carry).toBeDefined();

    await backend.restart();
    await backend.afterRestore(restored.carry!);

    // This version stays held in recovery instead of re-running the failing migration.
    const heldStatus = await backend.recoveryRequest(
      { action: "status", code },
      { clientIp: "127.0.0.1" },
    );
    expect(heldStatus.status).toBe(200);
    expect(heldStatus.body).toMatchObject({ recovery: true, held: true });

    // Even the first migration that had committed before the failure is now rolled back.
    {
      const check = createDatabase(dbPath, { migrate: false });
      expect(schemaStatus(check.sqlite).current).toBe(priorVersion);
      check.sqlite.close();
    }

    // Once the failing migration is fixed, "retry" clears the hold and boots cleanly.
    Object.assign(MIGRATIONS[last]!, savedMigrations[1]);
    const retry = await backend.recoveryRequest(
      { action: "retry", code },
      { clientIp: "127.0.0.1" },
    );
    expect(retry.status).toBe(200);
    expect(retry.restart).toBe(true);

    await backend.restart();
    const healthy = await backend.call("system.health", undefined, makeMeta("GET", "/api/health"));
    expect(healthy.ok).toBe(true);
    if (healthy.ok) {
      expect(healthy.data).toMatchObject({ ok: true, runtime: "node" });
      expect((healthy.data as Record<string, unknown>).recovery).toBeUndefined();
    }
  });

  it("reopens the old database, clears the hold, and throws RestoreApplyError if snapshot swap fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");

    // Prepare a DB 2 migrations behind where migration 2 fails.
    {
      const seed = createDatabase(dbPath, { migrate: false });
      seed.sqlite.exec(WORKER_SCHEMA_DDL);
      migrateDatabase(seed.sqlite);
      for (const m of MIGRATIONS.slice(-2)) {
        seed.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(m.id);
      }
      seed.sqlite.close();
    }

    MIGRATIONS[last - 1]!.up = () => {};
    MIGRATIONS[last]!.up = () => {
      throw new Error("simulated migration error");
    };

    const code = "recovery-test-token-123";
    const backend = createNodeBackend({
      env: {
        ENVIRONMENT: "production",
        FRESHBOS_DATA_DIR: dataDir,
        SETUP_TOKEN: code,
      },
    });
    backends.push(backend);
    await backend.ready;

    // Schedule a restore from /recovery (writes hold + .pending-restore + undo snapshot).
    const restoreRes = await backend.recoveryRequest(
      { action: "restore", code },
      { clientIp: "127.0.0.1" },
    );
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.restart).toBe(true);
    expect(existsSync(pendingRestorePathFor(dbPath))).toBe(true);

    // Delete the pre-update snapshot before restart() so applySnapshotFile fails.
    const pendingName = readdirSync(dataDir).find(
      (f) => f.startsWith("freshbos.sqlite.restore-") && f.endsWith(".sqlite"),
    );
    expect(pendingName).toBeTruthy();
    // Remove all snapshot files so whichever one .pending-restore points to is missing.
    for (const f of readdirSync(dataDir)) {
      if (f.startsWith("freshbos.sqlite.restore-") && f.endsWith(".sqlite")) {
        unlinkSync(path.join(dataDir, f));
      }
    }

    await expect(backend.restart()).rejects.toBeInstanceOf(RestoreApplyError);

    // Pending marker and hold were cleared, and the old DB was reopened cleanly.
    expect(existsSync(pendingRestorePathFor(dbPath))).toBe(false);
    const hold = await createNodeHoldStore(dbPath).get();
    expect(hold).toBeNull();

    // Recovery status works (SQLite handle is open, not closed) and held is false.
    const status = await backend.recoveryRequest(
      { action: "status", code },
      { clientIp: "127.0.0.1" },
    );
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ recovery: true, held: false });
  });

  it("applies a persisted pending restore on startup after a crash between hold and swap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const priorVersion = MIGRATIONS[last - 2]!.id;
    const midVersion = MIGRATIONS[last - 1]!.id;

    // 1. Create a pre-update snapshot at priorVersion.
    const snapshotTs = new Date(Date.now() - 60_000).toISOString().replaceAll(/[:.]/g, "-");
    const snapshotName = `freshbos.sqlite.restore-${snapshotTs}-preupdt1.sqlite`;
    const snapshotPath = path.join(dataDir, snapshotName);
    {
      const seed = createDatabase(dbPath, { migrate: false });
      seed.sqlite.exec(WORKER_SCHEMA_DDL);
      migrateDatabase(seed.sqlite);
      for (const m of MIGRATIONS.slice(-2)) {
        seed.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(m.id);
      }
      expect(schemaStatus(seed.sqlite).current).toBe(priorVersion);
      seed.sqlite.close();
    }
    copyFileSync(dbPath, snapshotPath);

    // 2. Simulate half-migrated DB (migration 1 committed, migration 2 still pending) plus
    //    on-disk hold and .pending-restore left by a crash before restart() swapped the file.
    {
      const half = createDatabase(dbPath, { migrate: false });
      half.sqlite
        .prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)")
        .run(midVersion, "mid", new Date().toISOString());
      expect(schemaStatus(half.sqlite).current).toBe(midVersion);
      half.sqlite.close();
    }
    await createNodeHoldStore(dbPath).put({
      appVersion: APP_VERSION,
      commit: APP_COMMIT,
      schemaVersion: priorVersion,
      at: new Date().toISOString(),
    });
    writeFileSync(pendingRestorePathFor(dbPath), `${snapshotName}\n`, "utf-8");

    // 3. Boot a fresh backend: start() must apply .pending-restore before opening SQLite.
    const code = "recovery-test-token-123";
    const backend = createNodeBackend({
      env: {
        ENVIRONMENT: "production",
        FRESHBOS_DATA_DIR: dataDir,
        SETUP_TOKEN: code,
      },
    });
    backends.push(backend);
    await backend.ready;

    expect(existsSync(pendingRestorePathFor(dbPath))).toBe(false);
    const status = await backend.recoveryRequest(
      { action: "status", code },
      { clientIp: "127.0.0.1" },
    );
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ recovery: true, held: true });

    // Confirm the database file on disk was actually restored back to priorVersion.
    const verify = createDatabase(dbPath, { migrate: false });
    expect(schemaStatus(verify.sqlite).current).toBe(priorVersion);
    verify.sqlite.close();
  });

  it("serializes requests arriving during restart() and deduplicates concurrent restarts", async () => {
    const dataDir = makeTempDir();
    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });
    let jobStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });

    const backend = createNodeBackend({
      env: { ENVIRONMENT: "development", FRESHBOS_DATA_DIR: dataDir },
      scheduledWork: async () => {
        jobStarted();
        await jobGate;
        return null;
      },
    });
    backends.push(backend);
    await backend.ready;

    // Hold restart() mid-flight via an in-progress alarm.
    const alarmRun = backend.runAlarmNow();
    await startedPromise;

    try {
      const restart1 = backend.restart();
      const restart2 = backend.restart();
      expect(restart1).toBe(restart2);

      // A request arriving while restart() is in progress must wait on the new `ready` promise
      // instead of racing against the closing/reopening SQLite handle.
      let callResolved = false;
      const healthPromise = backend
        .call("system.health", undefined, makeMeta("GET", "/api/health"))
        .then((res) => {
          callResolved = true;
          return res;
        });

      await new Promise((r) => setTimeout(r, 20));
      expect(callResolved).toBe(false);

      releaseJob();
      const [, , , health] = await Promise.all([alarmRun, restart1, restart2, healthPromise]);
      expect(health.ok).toBe(true);
      expect(health.status).toBe(200);
    } finally {
      releaseJob();
    }
  });

  it("prunes only snapshots older than PITR_WINDOW_MS and stray .tmp files on startup, keeping unrecorded recent snapshots", async () => {
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const ts = (offsetMs: number) =>
      new Date(Date.now() + offsetMs).toISOString().replaceAll(/[:.]/g, "-");

    const recentFile = `freshbos.sqlite.restore-${ts(-60_000)}-recent01.sqlite`;
    const expiredByName = `freshbos.sqlite.restore-${ts(-PITR_WINDOW_MS - 60_000)}-expire01.sqlite`;
    const unrecordedRecent = `freshbos.sqlite.restore-${ts(-60_000)}-unrec001.sqlite`;
    const expiredByMtime = "freshbos.sqlite.restore-custom-old.sqlite";
    const recentByMtime = "freshbos.sqlite.restore-custom-new.sqlite";
    const backupTmp = `freshbos.sqlite.restore-${ts(-60_000)}-crash001.sqlite.deadbeef.tmp`;
    const restoringTmp = "freshbos.sqlite.restoring-12345678.tmp";
    const unrelatedFile = "keep-me.txt";

    {
      const seed = createDatabase(dbPath, { migrate: false });
      seed.sqlite.exec(WORKER_SCHEMA_DDL);
      migrateDatabase(seed.sqlite);
      ensureRestorePointsTable(seed.sqlite);
      recordRestorePoint(seed.sqlite, {
        bookmark: `file:${recentFile}`,
        kind: "before_restore",
        schemaFrom: 1,
        schemaTo: 1,
        appVersion: APP_VERSION,
        note: "recent",
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      });
      recordRestorePoint(seed.sqlite, {
        bookmark: `file:${expiredByName}`,
        kind: "update",
        schemaFrom: 1,
        schemaTo: 2,
        appVersion: APP_VERSION,
        note: "expired",
        createdAt: new Date(Date.now() - PITR_WINDOW_MS - 60_000).toISOString(),
      });
      seed.sqlite.close();
    }

    for (const f of [
      recentFile,
      expiredByName,
      unrecordedRecent,
      expiredByMtime,
      recentByMtime,
      backupTmp,
      restoringTmp,
      unrelatedFile,
    ]) {
      writeFileSync(path.join(dataDir, f), "placeholder", "utf-8");
    }
    const oldDate = new Date(Date.now() - PITR_WINDOW_MS - 60_000);
    utimesSync(path.join(dataDir, expiredByMtime), oldDate, oldDate);

    const backend = createNodeBackend({
      env: { ENVIRONMENT: "development", FRESHBOS_DATA_DIR: dataDir },
    });
    backends.push(backend);
    await backend.ready;

    expect(existsSync(path.join(dataDir, recentFile))).toBe(true);
    expect(existsSync(path.join(dataDir, unrecordedRecent))).toBe(true);
    expect(existsSync(path.join(dataDir, recentByMtime))).toBe(true);
    expect(existsSync(path.join(dataDir, expiredByName))).toBe(false);
    expect(existsSync(path.join(dataDir, expiredByMtime))).toBe(false);
    expect(existsSync(path.join(dataDir, backupTmp))).toBe(false);
    expect(existsSync(path.join(dataDir, restoringTmp))).toBe(false);
    expect(existsSync(path.join(dataDir, unrelatedFile))).toBe(true);
  });

  it("keeps an unrecorded undo snapshot and newer snapshots when booting with a pending-restore marker", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const ts = (offsetMs: number) =>
      new Date(Date.now() + offsetMs).toISOString().replaceAll(/[:.]/g, "-");

    const targetSnapshot = `freshbos.sqlite.restore-${ts(-120_000)}-target01.sqlite`;
    const newerSnapshot = `freshbos.sqlite.restore-${ts(-60_000)}-newer001.sqlite`;
    const undoSnapshot = `freshbos.sqlite.restore-${ts(-10_000)}-undo0001.sqlite`;

    // 1. Seed a migrated DB and take targetSnapshot (contains no rows for newerSnapshot or undoSnapshot).
    {
      const seed = createDatabase(dbPath, { migrate: false });
      seed.sqlite.exec(WORKER_SCHEMA_DDL);
      migrateDatabase(seed.sqlite);
      ensureRestorePointsTable(seed.sqlite);
      seed.sqlite.close();
    }
    copyFileSync(dbPath, path.join(dataDir, targetSnapshot));

    // 2. Later, record newerSnapshot in the live DB, then simulate a crash right after writing
    //    .pending-restore and taking the unrecorded undoSnapshot (before afterRestore runs).
    {
      const live = createDatabase(dbPath, { migrate: false });
      ensureRestorePointsTable(live.sqlite);
      recordRestorePoint(live.sqlite, {
        bookmark: `file:${targetSnapshot}`,
        kind: "update",
        schemaFrom: 1,
        schemaTo: 2,
        appVersion: APP_VERSION,
        note: "target",
        createdAt: new Date(Date.now() - 120_000).toISOString(),
      });
      recordRestorePoint(live.sqlite, {
        bookmark: `file:${newerSnapshot}`,
        kind: "before_restore",
        schemaFrom: 2,
        schemaTo: 2,
        appVersion: APP_VERSION,
        note: "newer",
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      });
      live.sqlite.close();
    }
    copyFileSync(dbPath, path.join(dataDir, newerSnapshot));
    copyFileSync(dbPath, path.join(dataDir, undoSnapshot));
    writeFileSync(pendingRestorePathFor(dbPath), `${targetSnapshot}\n`, "utf-8");

    // 3. Cold-boot: start() applies targetSnapshot and runs pruneRestorePoints.
    const backend = createNodeBackend({
      env: { ENVIRONMENT: "development", FRESHBOS_DATA_DIR: dataDir },
    });
    backends.push(backend);
    await backend.ready;

    expect(existsSync(pendingRestorePathFor(dbPath))).toBe(false);
    expect(existsSync(path.join(dataDir, undoSnapshot))).toBe(true);
    expect(existsSync(path.join(dataDir, newerSnapshot))).toBe(true);
    expect(existsSync(path.join(dataDir, targetSnapshot))).toBe(true);
  });

  it("supports a live Settings restore-point restore and keeps the undo snapshot across restart()", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const password = "A-strong-test-password-123!";
    const env = { ENVIRONMENT: "development", FRESHBOS_DATA_DIR: dataDir };

    const backend = createNodeBackend({ env });
    backends.push(backend);

    const setup = await backend.call(
      "setup.complete",
      {
        business: {
          name: "Acme Inc.",
          country: "US",
          currency: "USD",
          timezone: "UTC",
          email: "owner@example.com",
        },
        owner: {
          firstName: "Jane",
          lastName: "Doe",
          email: "owner@example.com",
          password,
        },
      },
      makeMeta("POST", "/api/setup"),
    );
    expect(setup.ok).toBe(true);
    const sessionCookie =
      (setup.headers.find(([k]) => k.toLowerCase() === "set-cookie")?.[1] ?? "").split(";")[0] ??
      "";

    // Create a valid snapshot file and record it as a restore point before mutating data.
    const beforeTs = new Date(Date.now() - 60_000).toISOString().replaceAll(/[:.]/g, "-");
    const beforeSnapshot = `freshbos.sqlite.restore-${beforeTs}-live0001.sqlite`;
    await backend.close();
    backends.pop();
    copyFileSync(dbPath, path.join(dataDir, beforeSnapshot));
    {
      const seed = createDatabase(dbPath, { migrate: false });
      ensureRestorePointsTable(seed.sqlite);
      recordRestorePoint(seed.sqlite, {
        bookmark: `file:${beforeSnapshot}`,
        kind: "before_restore",
        schemaFrom: 1,
        schemaTo: 1,
        appVersion: APP_VERSION,
        note: "before creating client",
        createdAt: new Date().toISOString(),
      });
      seed.sqlite.close();
    }

    const live = createNodeBackend({ env });
    backends.push(live);
    await live.ready;

    // Create a client after the restore point.
    const created = await live.call(
      "resources.create",
      {
        resource: "clients",
        body: {
          organization: "Post-Snapshot Co",
          firstName: "Sam",
          lastName: "Lee",
          email: "sam@example.com",
        },
      },
      makeMeta("POST", "/api/resources/clients", sessionCookie),
    );
    expect(created.ok).toBe(true);

    // Trigger Settings → Backups restore-point restore.
    const restoreOp = await live.call(
      "backups.restorePoint",
      { id: 1, password },
      makeMeta("POST", "/api/backups/restore-points/restore", sessionCookie),
    );
    expect(restoreOp.ok).toBe(true);
    if (!restoreOp.ok) return;
    const carry = (restoreOp.data as { carry: Parameters<NodeBackend["afterRestore"]>[0] }).carry;
    expect(carry.undo?.bookmark).toMatch(/^file:freshbos\.sqlite\.restore-/);

    await live.restart();
    await live.afterRestore(carry);

    // Client created after the restore point is gone, and undo snapshot still exists on disk.
    const clients = await live.call(
      "resources.list",
      { resource: "clients", query: {} },
      makeMeta("GET", "/api/resources/clients", sessionCookie),
    );
    expect(clients.ok).toBe(true);
    if (clients.ok) {
      const list = (clients.data as { data: Array<{ organization: string }> }).data;
      expect(list.some((c) => c.organization === "Post-Snapshot Co")).toBe(false);
    }

    const undoFile = carry.undo!.bookmark.slice("file:".length);
    expect(existsSync(path.join(dataDir, undoFile))).toBe(true);

    // Confirm the undo row was persisted into restore_points by afterRestore().
    await live.close();
    backends.pop();
    const check = createDatabase(dbPath, { migrate: false });
    const points = listRestorePoints(check.sqlite);
    expect(points.some((p) => p.bookmark === carry.undo!.bookmark && p.kind === "undo")).toBe(true);
    check.sqlite.close();
  });

  it("returns 409 from backups.restorePoint when a restore is already pending", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const password = "A-strong-test-password-123!";
    const env = { ENVIRONMENT: "development", FRESHBOS_DATA_DIR: dataDir };

    const backend = createNodeBackend({ env });
    backends.push(backend);

    const setup = await backend.call(
      "setup.complete",
      {
        business: {
          name: "Acme Inc.",
          country: "US",
          currency: "USD",
          timezone: "UTC",
          email: "owner@example.com",
        },
        owner: {
          firstName: "Jane",
          lastName: "Doe",
          email: "owner@example.com",
          password,
        },
      },
      makeMeta("POST", "/api/setup"),
    );
    expect(setup.ok).toBe(true);
    const sessionCookie =
      (setup.headers.find(([k]) => k.toLowerCase() === "set-cookie")?.[1] ?? "").split(";")[0] ??
      "";

    const beforeTs = new Date(Date.now() - 60_000).toISOString().replaceAll(/[:.]/g, "-");
    const beforeSnapshot = `freshbos.sqlite.restore-${beforeTs}-dup00001.sqlite`;
    await backend.close();
    backends.pop();
    copyFileSync(dbPath, path.join(dataDir, beforeSnapshot));
    {
      const seed = createDatabase(dbPath, { migrate: false });
      ensureRestorePointsTable(seed.sqlite);
      recordRestorePoint(seed.sqlite, {
        bookmark: `file:${beforeSnapshot}`,
        kind: "before_restore",
        schemaFrom: 1,
        schemaTo: 1,
        appVersion: APP_VERSION,
        note: "before duplicate restore",
        createdAt: new Date().toISOString(),
      });
      seed.sqlite.close();
    }

    const live = createNodeBackend({ env });
    backends.push(live);
    await live.ready;

    const first = await live.call(
      "backups.restorePoint",
      { id: 1, password },
      makeMeta("POST", "/api/backups/restore-points/restore", sessionCookie),
    );
    expect(first.ok).toBe(true);

    const second = await live.call(
      "backups.restorePoint",
      { id: 1, password },
      makeMeta("POST", "/api/backups/restore-points/restore", sessionCookie),
    );
    expect(second.ok).toBe(false);
    expect(second.status).toBe(409);
    if (!second.ok) {
      expect(second.error).toBe("A restore is already in progress.");
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("removes stale -wal and -shm files when applying a snapshot", async () => {
    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const snapPath = path.join(dataDir, "freshbos.sqlite.restore-test.sqlite");
    writeFileSync(dbPath, "old-db");
    writeFileSync(`${dbPath}-wal`, "old-wal");
    writeFileSync(`${dbPath}-shm`, "old-shm");
    writeFileSync(snapPath, "restored-db");

    await applySnapshotFile(dbPath, snapPath);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
  });

  it("refuses to schedule a second restore while a pending-restore marker already exists", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});

    const dataDir = makeTempDir();
    const dbPath = path.join(dataDir, "freshbos.sqlite");
    const ts = (offsetMs: number) =>
      new Date(Date.now() + offsetMs).toISOString().replaceAll(/[:.]/g, "-");
    const snapA = `freshbos.sqlite.restore-${ts(-120_000)}-snap000a.sqlite`;
    const snapB = `freshbos.sqlite.restore-${ts(-60_000)}-snap000b.sqlite`;

    const seed = createDatabase(dbPath, { migrate: false });
    seed.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(seed.sqlite);
    seed.sqlite.close();

    copyFileSync(dbPath, path.join(dataDir, snapA));
    copyFileSync(dbPath, path.join(dataDir, snapB));

    // 1. Direct PITR storage rejects a second schedule without overwriting the first marker.
    const live = createDatabase(dbPath, { migrate: false });
    try {
      const pitr = createNodeFilePitr(dbPath, () => live.sqlite);
      await pitr.storage.onNextSessionRestoreBookmark(`file:${snapA}`);
      expect(await pitr.readPendingRestore()).toBe(path.join(dataDir, snapA));

      await expect(pitr.storage.onNextSessionRestoreBookmark(`file:${snapB}`)).rejects.toThrow(
        /already in progress/i,
      );
      expect(await pitr.readPendingRestore()).toBe(path.join(dataDir, snapA));
      await pitr.clearPendingRestore();
    } finally {
      live.sqlite.close();
    }

    // 2. Recovery endpoint returns 409 and preserves both the existing marker and migration hold.
    {
      const prep = createDatabase(dbPath, { migrate: false });
      for (const m of MIGRATIONS.slice(-2)) {
        prep.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(m.id);
      }
      prep.sqlite.close();
    }
    MIGRATIONS[last - 1]!.up = () => {};
    MIGRATIONS[last]!.up = () => {
      throw new Error("simulated migration error");
    };

    const code = "recovery-test-token-123";
    const backend = createNodeBackend({
      env: {
        ENVIRONMENT: "production",
        FRESHBOS_DATA_DIR: dataDir,
        SETUP_TOKEN: code,
      },
    });
    backends.push(backend);
    await backend.ready;

    const first = await backend.recoveryRequest(
      { action: "restore", code },
      { clientIp: "127.0.0.1" },
    );
    expect(first.status).toBe(200);
    const markerBefore = pendingRestorePathFor(dbPath);
    expect(existsSync(markerBefore)).toBe(true);

    const second = await backend.recoveryRequest(
      { action: "restore", code },
      { clientIp: "127.0.0.1" },
    );
    expect(second.status).toBe(409);
    expect(existsSync(markerBefore)).toBe(true);
    expect(await createNodeHoldStore(dbPath).get()).not.toBeNull();
  });

  it("unlinks an empty or invalid pending-restore marker on startup and logs one line", async () => {
    for (const [label, content] of [
      ["empty/whitespace", "   \n"],
      ["invalid snapshot name", "../not-a-valid-snapshot.sqlite\n"],
    ] as const) {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const dataDir = makeTempDir();
      const dbPath = path.join(dataDir, "freshbos.sqlite");
      const markerPath = pendingRestorePathFor(dbPath);
      const ts = new Date(Date.now() - 60_000).toISOString().replaceAll(/[:.]/g, "-");
      const validSnap = `freshbos.sqlite.restore-${ts}-clean001.sqlite`;

      {
        const seed = createDatabase(dbPath, { migrate: false });
        seed.sqlite.exec(WORKER_SCHEMA_DDL);
        migrateDatabase(seed.sqlite);
        seed.sqlite.close();
      }
      copyFileSync(dbPath, path.join(dataDir, validSnap));
      writeFileSync(markerPath, content, "utf-8");

      const backend = createNodeBackend({
        env: { ENVIRONMENT: "development", FRESHBOS_DATA_DIR: dataDir },
      });
      backends.push(backend);
      await backend.ready;

      expect(existsSync(markerPath), label).toBe(false);
      const markerLogs = [...warnSpy.mock.calls, ...errorSpy.mock.calls].filter((args) =>
        String(args[0] ?? "")
          .toLowerCase()
          .includes("pending-restore"),
      );
      expect(markerLogs.length, label).toBe(1);

      // A subsequent restore schedule succeeds instead of hitting RestoreAlreadyPendingError.
      await backend.close();
      backends.pop();
      const live = createDatabase(dbPath, { migrate: false });
      try {
        const pitr = createNodeFilePitr(dbPath, () => live.sqlite);
        await expect(
          pitr.storage.onNextSessionRestoreBookmark(`file:${validSnap}`),
        ).resolves.toMatch(/^file:freshbos\.sqlite\.restore-/);
        await pitr.clearPendingRestore();
      } finally {
        live.sqlite.close();
      }

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("Node backend background retries, shutdown, and SQLite settings", () => {
  it("reschedules a retry when a background step throws without returning a next time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dataDir = makeTempDir();
    let attempts = 0;
    let resolveSecond!: () => void;
    const secondRun = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    const backend = createNodeBackend({
      env: { ENVIRONMENT: "development", FRESHBOS_DATA_DIR: dataDir },
      retryDelayMs: 25,
      scheduledWork: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient import failure");
        resolveSecond();
        return null;
      },
    });
    backends.push(backend);

    await backend.runAlarmNow();
    expect(attempts).toBe(1);

    await secondRun;
    expect(attempts).toBe(2);
  });

  it("waits for an in-flight background job before checkpointing and closing SQLite", async () => {
    const dataDir = makeTempDir();
    const order: string[] = [];
    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });
    let jobStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });

    const backend = createNodeBackend({
      env: { ENVIRONMENT: "development", FRESHBOS_DATA_DIR: dataDir },
      scheduledWork: async ({ sqlite }) => {
        order.push("job:start");
        jobStarted();
        await jobGate;
        // SQLite must still be open until the in-flight job finishes.
        const val = sqlite.pragma("busy_timeout", { simple: true });
        expect(val).toBe(5000);
        order.push("job:done");
        return null;
      },
    });
    backends.push(backend);

    const alarmRun = backend.runAlarmNow();
    await startedPromise;

    const closePromise = backend.close().then(() => {
      order.push("close:done");
    });
    // Give close() a tick to confirm it does not finish before the job finishes.
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["job:start"]);

    releaseJob();
    await Promise.all([alarmRun, closePromise]);
    backends.pop();

    expect(order).toEqual(["job:start", "job:done", "close:done"]);
  });
});
