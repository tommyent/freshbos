/** Plugins (#1017): what a plugin proposes is checked, saved as the person's own time, and never trusted. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PluginInfo } from "../../shared/plugins";
import type { Row } from "../../scripts/lib/backup-file";
import { listExportTables } from "../ops/admin";
import { runRestore } from "../ops/admin-restore";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { pluginsPendingAt, runPluginsStep } from "./connections";
import type { RunPlugin } from "./sandbox";

const KEY = "toggl_sk_not_a_real_key";
const HOUR = 3_600_000;
let t: ReturnType<typeof createTestApp>;
let site = "";
let answer: (input: any) => unknown;
const plugin = vi.fn<RunPlugin>(async (_plugin, _key, input) => answer(input));

const add = async (resource: string, body: Record<string, unknown>) => {
  const res = await t.request("POST", `/api/resources/${resource}`, body);
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return String(res.json.data.sourceId);
};
const time = async () =>
  (await t.request("GET", "/api/resources/timeEntries")).json.data as Array<Record<string, any>>;
const connect = (body: unknown = { key: KEY }) => t.request("PUT", "/api/plugins/toggl", body);
const sync = async () => {
  const res = await t.request("POST", "/api/plugins/toggl/sync");
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return (res.json.data as PluginInfo).connection!;
};
const entry = (over: Record<string, unknown> = {}) => ({
  externalId: "a1",
  startedAt: "2026-11-04T01:30:00Z",
  duration: 5400,
  note: "Homepage draft",
  billable: true,
  projectSourceId: site,
  ...over,
});

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date("2026-11-05T15:00:00Z"), toFake: ["Date"] });
  t = createTestApp({
    vars: { SETTINGS_ENCRYPTION_KEY: "test-encryption-key-that-is-long-enough" },
  });
  t.backend.services.runPlugin = plugin;
  plugin.mockClear();
  answer = () => ({ entries: [entry()], state: { seen: 1 } });
  const business = { ...TEST_BUSINESS, timezone: "America/New_York" };
  await t.request("POST", "/api/setup", { business, owner: TEST_OWNER });
  const clientSourceId = await add("clients", { organization: "Harbor Light Cafe" });
  site = await add("projects", {
    clientSourceId,
    title: "Menu website",
    billingMethod: "project_rate",
    rate: "100.00",
  });
});
afterEach(() => {
  t.close();
  vi.useRealTimers();
});

describe("a connected plugin", () => {
  it("gets project names and its own notes, and its time lands on the right day", async () => {
    expect((await connect({ key: KEY, settings: { workspace: "Main", other: "x" } })).status).toBe(
      200,
    );
    expect((await sync()).lastReport).toMatchObject({ added: 1, refused: 0 });
    expect(await time()).toMatchObject([
      { note: "Homepage draft", duration: 5400, localStartedAt: "2026-11-03T20:30:00" },
    ]);
    const history = t.sqlite.prepare("SELECT * FROM app_events").all() as Row[];
    expect(history.filter((e) => JSON.stringify(e).includes("Toggl plugin"))).toHaveLength(1);
    const [, key, input] = plugin.mock.calls[0];
    expect(key).toBe(KEY);
    expect(input).toEqual({
      projects: [
        {
          id: site,
          name: "Menu website",
          client: { id: expect.any(String), name: "Harbor Light Cafe" },
        },
      ],
      from: "2026-10-06T00:00:00Z",
      to: "2026-11-07T00:00:00Z",
      state: null,
      settings: { workspace: "Main" },
    });
    expect((await sync()).lastReport).toMatchObject({ added: 0, changed: 0, removed: 0 });
    expect((plugin.mock.calls[1][2] as { state: unknown }).state).toEqual({ seen: 1 });
  });

  it("carries over changes, moves and deletes, and leaves time logged by hand alone", async () => {
    await connect();
    await sync();
    const [{ sourceId }] = await time();
    const byHand = entry({ note: "By hand", externalId: undefined });
    await add("timeEntries", byHand);

    // To an earlier day, which would otherwise be sent after the day it left.
    answer = () => ({ entries: [entry({ startedAt: "2026-11-02T15:00:00Z", duration: 7200 })] });
    expect((await sync()).lastReport).toMatchObject({ added: 0, changed: 1, removed: 0 });
    answer = () => ({ entries: [entry({ startedAt: "2026-11-05T14:00:00Z", duration: 7200 })] });
    expect((await sync()).lastReport).toMatchObject({ added: 0, changed: 1, removed: 0 });
    expect((await time()).find((e) => e.note === "Homepage draft")).toMatchObject({
      sourceId,
      duration: 7200,
      localStartedAt: "2026-11-05T09:00:00",
    });

    answer = () => ({ entries: [] });
    expect((await sync()).lastReport).toMatchObject({ removed: 1 });
    expect(await time()).toMatchObject([{ note: "By hand" }]);
  });

  it("keeps the original when a move to another day is refused", async () => {
    await connect();
    await sync();
    const original = await time();
    answer = () => ({
      entries: [entry({ startedAt: "2026-11-05T14:00:00Z", projectSourceId: "999" })],
    });
    expect((await sync()).lastReport).toMatchObject({ refused: 1, removed: 0 });
    expect(await time()).toEqual(original);
  });

  it("keeps both time entries when they swap days", async () => {
    await connect();
    const other = entry({ externalId: "a2", startedAt: "2026-11-05T14:00:00Z" });
    answer = () => ({ entries: [entry(), other] });
    await sync();
    answer = () => ({
      entries: [entry({ startedAt: other.startedAt }), { ...other, startedAt: entry().startedAt }],
    });
    expect((await sync()).lastReport).toMatchObject({ changed: 2, added: 0, removed: 0 });
  });

  it("switched to another workspace, leaves the first one's time alone until it's switched back", async () => {
    await connect({ key: KEY, settings: { workspace: "First" } });
    await sync();
    await connect({ settings: { workspace: "Second" } });
    answer = () => ({ entries: [entry({ externalId: "b1", note: "Second" })] });
    expect((await sync()).lastReport).toMatchObject({ added: 1, removed: 0 });
    // The hourly runs after the first one too.
    expect((await sync()).lastReport).toMatchObject({ added: 0, removed: 0 });
    expect(await time()).toHaveLength(2);

    await connect({ settings: { workspace: "First" } });
    // A delete while away looks the same as a project no longer being visible.
    answer = () => ({ entries: [] });
    expect((await sync()).lastReport).toMatchObject({ removed: 0 });
    expect(await time()).toHaveLength(2);
    answer = () => ({ entries: [entry({ note: "Homepage" })] });
    expect((await sync()).lastReport).toMatchObject({ added: 0, changed: 1, removed: 0 });
    answer = () => ({ entries: [] });
    expect((await sync()).lastReport).toMatchObject({ removed: 1 });
    expect(await time()).toMatchObject([{ note: "Second" }]);
  });

  it("connected again, keeps time the plugin no longer mentions and doubles nothing", async () => {
    await connect();
    answer = () => ({ entries: [entry(), entry({ externalId: "archived", note: "Archived" })] });
    await sync();
    await t.request("DELETE", "/api/plugins/toggl");
    await connect();
    answer = () => ({ entries: [entry()] });
    expect((await sync()).lastReport).toMatchObject({ added: 0, removed: 0 });
    expect((await sync()).lastReport).toMatchObject({ added: 0, removed: 0 });
    expect(await time()).toHaveLength(2);
  });

  it.each([undefined, KEY])(
    "still carries over a delete when the same key is omitted or re-entered (%s)",
    async (key) => {
      await connect({ key: KEY, settings: { workspace: "First" } });
      await sync();
      await connect({ key, settings: { workspace: "First" } });
      answer = () => ({ entries: [] });
      expect((await sync()).lastReport).toMatchObject({ removed: 1 });
      expect(plugin.mock.lastCall![2]).toMatchObject({ state: { seen: 1 } });
    },
  );

  it("keeps the previous account's time when the key changes", async () => {
    await connect();
    await sync();
    await connect({ key: KEY + "_other" });
    answer = () => ({ entries: [] });
    expect((await sync()).lastReport).toMatchObject({ removed: 0 });
    expect(plugin.mock.lastCall![2]).toMatchObject({ state: null });
    expect(await time()).toHaveLength(1);
  });

  it("tries a refused delete again on the next sync", async () => {
    await connect();
    await sync();
    t.sqlite.prepare("UPDATE time_entries SET billed = 1").run();
    answer = () => ({ entries: [] });
    expect((await sync()).lastReport).toMatchObject({ refused: 1, removed: 0 });
    t.sqlite.prepare("UPDATE time_entries SET billed = 0").run();
    expect((await sync()).lastReport).toMatchObject({ refused: 0, removed: 1 });
  });

  it("does not adopt an earlier import for deletion when the new connection's change was refused", async () => {
    await connect();
    await sync();
    const original = await time();
    await connect({ key: KEY + "_other" });
    answer = () => ({ entries: [entry({ projectSourceId: "999" })] });
    expect((await sync()).lastReport).toMatchObject({ refused: 1 });
    answer = () => ({ entries: [] });
    expect((await sync()).lastReport).toMatchObject({ removed: 0 });
    expect(await time()).toEqual(original);
  });

  it("only looks at the last 30 days, and takes an entry sent twice once", async () => {
    await connect();
    answer = () => ({
      entries: [
        entry(),
        entry(),
        entry({ externalId: "old", startedAt: "2026-10-07T03:59:59Z" }),
        entry({ externalId: "first", startedAt: "2026-10-07T04:00:00Z" }),
        entry({ externalId: "tomorrow", startedAt: "2026-11-06T12:00:00Z" }),
      ],
    });
    expect((await sync()).lastReport).toMatchObject({ added: 2 });
  });

  it("says why time wasn't accepted, once per reason", async () => {
    await connect();
    answer = () => ({
      entries: [
        entry({ projectSourceId: "998" }),
        entry({ externalId: "a2", projectSourceId: "999" }),
        entry({ externalId: "a3" }),
      ],
      notes: ["2 left in the other app."],
    });
    expect((await sync()).lastReport).toEqual({
      added: 1,
      changed: 0,
      removed: 0,
      refused: 2,
      reasons: ["Project not found"],
      notes: ["2 left in the other app."],
    });
  });

  it("validates every day before removing time from an earlier day", async () => {
    await connect();
    await sync();
    answer = () => ({
      entries: Array.from({ length: 501 }, (_, i) =>
        entry({ externalId: String(i), startedAt: "2026-11-05T14:00:00Z", duration: 60 }),
      ),
    });
    expect((await sync()).lastError).toBeTruthy();
    expect(await time()).toHaveLength(1);
  });

  it("changes nothing when the plugin fails or answers something else", async () => {
    await connect();
    await sync();
    for (const wrong of [
      undefined,
      {},
      { entries: null },
      { entries: [entry({ billabel: false })] },
      { entries: [entry({ startedAt: "yesterday" })] },
      { entries: [], deleteInvoices: true },
      { entries: [], state: "x".repeat(300_000) },
    ]) {
      answer = () => wrong;
      const { lastError, lastReport } = await sync();
      expect(lastError, JSON.stringify(wrong)?.slice(0, 80)).toMatch(/^Toggl /);
      expect(lastReport).toBeNull();
      expect(await time()).toHaveLength(1);
    }
    answer = () => {
      throw new Error("Toggl's hourly limit is used up.");
    };
    expect((await sync()).lastError).toBe("Toggl's hourly limit is used up.");
    // Its notes from the last good run are still there.
    answer = ({ state }) => ({ entries: [entry()], state });
    await sync();
    expect((plugin.mock.lastCall![2] as { state: unknown }).state).toEqual({ seen: 1 });
  });
});

describe("the key", () => {
  it("lets an employee disconnect their own tracker without Delete Records", async () => {
    t.sqlite.prepare("UPDATE memberships SET role = 'employee'").run();
    expect((await connect()).status).toBe(200);
    expect((await t.request("DELETE", "/api/plugins/toggl")).status).toBe(200);
    expect(t.sqlite.prepare("SELECT * FROM plugin_connections").all()).toEqual([]);
  });

  it("is stored sealed, never sent back, and stays when only a setting changes", async () => {
    await connect();
    const row = () => t.sqlite.prepare("SELECT * FROM plugin_connections").get() as Row;
    expect(JSON.stringify(row())).not.toContain(KEY);
    expect(JSON.stringify((await t.request("GET", "/api/plugins")).json)).not.toContain(KEY);
    expect((await connect({ settings: { workspace: "Second" } })).status).toBe(200);
    await sync();
    expect(plugin.mock.lastCall![1]).toBe(KEY);
    expect((await t.request("DELETE", "/api/plugins/toggl")).status).toBe(200);
    expect(row()).toBeUndefined();
  });

  it("is needed to connect, and isn't kept without encryption", async () => {
    expect((await connect({})).status).toBe(400);
    const open = createTestApp();
    open.backend.services.runPlugin = plugin;
    await open.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    expect((await open.request("PUT", "/api/plugins/toggl", { key: KEY })).status).toBe(409);
    open.close();
  });

  it("isn't in a backup, and a restore forgets it with the plugin's notes", async () => {
    await connect();
    const tables = listExportTables(t.sqlite).tables.map(({ name }) => {
      const rows = t.sqlite.prepare(`SELECT * FROM "${name}"`).all() as Row[];
      return { name, columns: Object.keys(rows[0] ?? {}), rows };
    });
    expect(tables.map(({ name }) => name)).not.toContain("plugin_connections");
    const { restoreId } = runRestore(t, {
      step: "start",
      tables: tables.map((table) => ({ ...table, rows: table.rows.length })),
    }) as { restoreId: string };
    for (const { name, rows } of tables)
      if (rows.length) runRestore(t, { step: "rows", restoreId, table: name, rows });
    runRestore(t, { step: "commit", restoreId });
    expect(t.sqlite.prepare("SELECT * FROM plugin_connections").all()).toEqual([]);
  });

  it("drops a sync from the old workspace when settings change during the run", async () => {
    await connect();
    answer = async () => {
      await connect({ settings: { workspace: "Second" } });
      return { entries: [entry()], state: { workspace: { id: 1 } } };
    };
    await sync();
    expect(await time()).toEqual([]);
    answer = () => ({ entries: [] });
    await sync();
    expect(plugin.mock.lastCall![2]).toMatchObject({
      settings: { workspace: "Second" },
      state: null,
    });
  });

  it("given up while a sync runs, drops what that sync brings", async () => {
    await connect();
    answer = async () => {
      await t.request("DELETE", "/api/plugins/toggl");
      return { entries: [entry()] };
    };
    expect((await t.request("POST", "/api/plugins/toggl/sync")).status).toBe(404);
    expect(await time()).toEqual([]);
  });
});

describe("the hourly run", () => {
  it("runs a connection when it's due, and again an hour later even after a failure", async () => {
    const { services } = t.backend;
    expect(await runPluginsStep(services)).toBeNull();
    await connect();
    const due = Date.now() + HOUR;
    expect(await runPluginsStep(services)).toBe(due);
    expect(plugin).not.toHaveBeenCalled();
    vi.setSystemTime(due);
    answer = () => {
      throw new Error("down");
    };
    expect(await runPluginsStep(services)).toBe(due + HOUR);
    expect(plugin).toHaveBeenCalledTimes(1);
  });

  it("forgets the key of someone who left the team", async () => {
    await connect();
    const { services } = t.backend;
    t.sqlite
      .prepare("UPDATE memberships SET raw_json = json_set(raw_json, '$.status', 'Suspended')")
      .run();
    vi.setSystemTime(Date.now() + HOUR);
    expect(await runPluginsStep(services)).toBeNull();
    expect(plugin).not.toHaveBeenCalled();
    expect(t.sqlite.prepare("SELECT * FROM plugin_connections").all()).toEqual([]);
  });

  it("does nothing on an install without the sandbox, where a saved key can still be removed", async () => {
    await connect();
    t.backend.services.runPlugin = undefined;
    vi.setSystemTime(Date.now() + HOUR);
    expect(pluginsPendingAt(t.backend.services)).toBeNull();
    expect(await runPluginsStep(t.backend.services)).toBeNull();
    expect((await t.request("GET", "/api/plugins")).json).toEqual({ available: false, data: [] });
    expect((await connect()).status).toBe(409);
    expect((await t.request("DELETE", "/api/plugins/toggl")).status).toBe(200);
    expect(t.sqlite.prepare("SELECT * FROM plugin_connections").all()).toEqual([]);
  });
});
