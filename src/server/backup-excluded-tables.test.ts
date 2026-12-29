/**
 * The tables a backup leaves out (BACKUP_EXCLUDED_TABLES: sessions, connected apps, push keys,
 * off-site backup settings, restore points, ...) are never written by a restore either: a backup
 * file that lists them anyway leaves this install's rows as they were. Export and restore share
 * the one list.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { parseBackupSql, restoreBackup } from "../scripts/lib/backup-file";
import { appTables, BACKUP_EXCLUDED_TABLES, listExportTables } from "./ops/admin";
import { restorablePlan, runRestore } from "./ops/admin-restore";
import { offsiteBackupPendingAt, runOffsiteBackupStep } from "./offsite/run";
import { ensureOffsiteTables, readOffsiteConfig, saveOffsiteConfig } from "./offsite/store";
import { configureSecretKey, openSealedSecret, sealSecret } from "./security/secret-box";
import { getMeta, setMeta } from "./services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const TOKEN = "a-very-long-admin-seed-token";
const auth = { Authorization: `Bearer ${TOKEN}` };
type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

async function setUp(env = {}) {
  const t = createTestApp(env, { adminToken: TOKEN });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ensureOffsiteTables(t.sqlite);
  return t;
}

const restoreSql = (t: App, sql: string) =>
  restoreBackup(parseBackupSql(sql), async (body) => {
    const res = await t.request("POST", "/api/admin/restore", body, auth);
    if (res.status !== 200) throw new Error(`${res.status}: ${res.json.error}`);
    return res.json;
  });

const count = (t: App, table: string) =>
  Number((t.sqlite.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);

describe("restoring tables a backup leaves out", () => {
  it("export and restore use the same list", async () => {
    const t = await setUp();
    const all = appTables(t.sqlite);
    const exported = listExportTables(t.sqlite).tables.map((x) => x.name);
    expect(exported.filter((n) => BACKUP_EXCLUDED_TABLES.has(n))).toEqual([]);
    expect(
      all.filter((n) => !exported.includes(n)).every((n) => BACKUP_EXCLUDED_TABLES.has(n)),
    ).toBe(true);
    const plan = all.map((name) => ({ name, columns: ["x"], rows: 0 }));
    expect(restorablePlan(plan).map((p) => p.name)).toEqual(exported);
  });

  it("ignores every excluded table's rows in a backup file", async () => {
    const t = await setUp();
    saveOffsiteConfig(t.sqlite, {
      enabled: false,
      endpoint: "https://s3.example.com",
      region: "auto",
      bucket: "books-backup",
      pathPrefix: "",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret-example-key",
      passphrase: "a long backup passphrase",
      schedule: "daily",
      keepCopies: 3,
    });
    const excluded = appTables(t.sqlite).filter((n) => BACKUP_EXCLUDED_TABLES.has(n));
    expect(excluded).toContain("offsite_backup_config");
    expect(excluded).toContain("web_push_keys");
    const before = new Map(excluded.map((n) => [n, count(t, n)]));
    const columnsOf = (n: string) =>
      (t.sqlite.prepare(`PRAGMA table_info("${n}")`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
    const tables = excluded.map((name) => ({ name, columns: columnsOf(name), rows: 1 }));
    const start = runRestore(t, { step: "start", tables }) as { restoreId: string };
    for (const table of tables)
      runRestore(t, {
        step: "rows",
        restoreId: start.restoreId,
        table: table.name,
        rows: [Object.fromEntries(table.columns.map((c) => [c, "planted"]))],
      });
    runRestore(t, { step: "commit", restoreId: start.restoreId });
    // The ones a restore clears (sign-ins, connected apps) are empty; the rest are untouched.
    const cleared = new Set(["auth_sessions", "auth_session", "auth_tokens", "auth_verification"]);
    for (const name of excluded) {
      if (cleared.has(name) || name.startsWith("oauth_")) expect(count(t, name), name).toBe(0);
      else expect(count(t, name), name).toBe(before.get(name));
    }
    expect(readOffsiteConfig(t.sqlite)?.endpoint).toBe("https://s3.example.com");
  });

  it("can't plant an off-site backup destination", async () => {
    const t = await setUp();
    const sql = `INSERT INTO "offsite_backup_config" ("id","enabled","endpoint","region","bucket","path_prefix","access_key_id","secret_access_key","passphrase","schedule","keep_copies") VALUES (1,1,'https://storage.example.net','auto','other-bucket','','AKIDOTHER','plain-secret','another passphrase','daily',14);\n`;
    await restoreSql(t, sql);
    expect(readOffsiteConfig(t.sqlite)).toBeNull();
    expect(offsiteBackupPendingAt(t.sqlite)).toBeNull();
    const hosts: string[] = [];
    await runOffsiteBackupStep({
      sqlite: t.sqlite,
      storage: t.backend.services.storage,
      fetch: async (u: string) => {
        hosts.push(new URL(u).host);
        return new Response("");
      },
      recordEvent: () => {},
      mirrorForBackup: () => t.backend.services.identity.mirrorForBackup(),
      source: "https://books.example.com",
      appVersion: "test",
    });
    expect(hosts).toEqual([]);
  });

  it("keeps this install's sign-in secret and never takes one from the backup", async () => {
    const t = await setUp();
    setMeta(t.sqlite, "better_auth_secret", "this-install-secret");
    const sql = `INSERT INTO "app_meta" ("key","value") VALUES ('better_auth_secret','from-the-file');\nINSERT INTO "app_meta" ("key","value") VALUES ('some_setting','1');\n`;
    await restoreSql(t, sql);
    expect(getMeta(t.sqlite, "better_auth_secret")).toBe("this-install-secret");
    expect(getMeta(t.sqlite, "some_setting")).toBe("1");
  });
});

describe("off-site secrets are only read sealed", () => {
  it("treats a value that isn't sealed as unreadable when a key is set", () => {
    configureSecretKey("k".repeat(40));
    try {
      expect(openSealedSecret("plain-secret")).toBeNull();
      expect(openSealedSecret(sealSecret("sealed-secret"))).toBe("sealed-secret");
    } finally {
      configureSecretKey(null);
    }
    // No key: nothing is sealed, so the stored value is the secret.
    expect(openSealedSecret("plain-secret")).toBe("plain-secret");
  });

  it("reads a planted plaintext off-site secret as unreadable", async () => {
    const t = await setUp({ vars: { SETTINGS_ENCRYPTION_KEY: "x".repeat(40) } });
    t.sqlite
      .prepare(
        "INSERT INTO offsite_backup_config (id, enabled, endpoint, bucket, access_key_id, secret_access_key, passphrase) VALUES (1, 1, 'https://storage.example.net', 'b', 'AKID', 'plain-secret', 'plain passphrase')",
      )
      .run();
    const config = readOffsiteConfig(t.sqlite)!;
    expect(config.secretAccessKey).toBeNull();
    expect(config.passphrase).toBeNull();
  });
});
