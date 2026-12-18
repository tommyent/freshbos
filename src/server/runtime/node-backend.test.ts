import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WORKER_SCHEMA_DDL } from "../../db/client";
import { MIGRATIONS, migrateDatabase, schemaStatus } from "../../db/migrations";
import { createDatabase } from "../../db/node-sqlite";
import { configurePitr } from "../backups/restore-points";
import { loadRuntimeConfig } from "./env";
import { createNodeBackend, resolveNodeStoragePaths } from "./node-backend";
import type { NodeBackend } from "./node-backend";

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
