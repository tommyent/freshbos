import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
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

afterEach(() => {
  while (backends.length) backends.pop()!.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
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

    // Upload a file via admin.seedFile (writes to disk storage)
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
    first.close();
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
