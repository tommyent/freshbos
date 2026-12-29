/** Time from another app (#1017): a day can be sent any number of times and never bills twice. */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { Row } from "../../scripts/lib/backup-file";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { listExportTables } from "./admin";
import { runRestore } from "./admin-restore";

let t: ReturnType<typeof createTestApp>;
let site = "";
let shop = "";

const DAY = "2026-11-03";
const send = (entries: unknown, day = DAY, source = "acme-timer") =>
  t.request("PUT", `/api/time-intake/${source}/${day}`, { entries });
const add = async (resource: string, body: Record<string, unknown>) => {
  const res = await t.request("POST", `/api/resources/${resource}`, body);
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return String(res.json.data.sourceId);
};
const time = async () =>
  (await t.request("GET", "/api/resources/timeEntries")).json.data as Array<Record<string, any>>;
const statuses = (res: { json: any }) =>
  Object.fromEntries(res.json.data.map((r: any) => [r.externalId, r.status]));

const draft = () => ({
  externalId: "a1",
  startedAt: "2026-11-04T01:30:00Z",
  duration: 5400,
  note: "Homepage draft",
  billable: true,
  projectSourceId: site,
});
const call = () => ({
  externalId: "a2",
  startedAt: "2026-11-03T15:00:00Z",
  duration: 1800,
  note: "Planning call",
  billable: false,
  projectSourceId: shop,
});

beforeEach(async () => {
  t = createTestApp();
  const business = { ...TEST_BUSINESS, timezone: "America/New_York" };
  await t.request("POST", "/api/setup", { business, owner: TEST_OWNER });
  const clientSourceId = await add("clients", { organization: "Harbor Light Cafe" });
  const project = { clientSourceId, billingMethod: "project_rate", rate: "100.00" };
  site = await add("projects", { ...project, title: "Menu website" });
  shop = await add("projects", { ...project, title: "Online shop" });
});
afterEach(() => t.close());

describe("PUT /api/time-intake/:source/:day", () => {
  it("adds a day once, however often it is sent", async () => {
    const first = await send([draft(), call()]);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(statuses(first)).toEqual({ a1: "added", a2: "added" });
    const saved = await time();
    expect(saved).toHaveLength(2);
    // An evening in New York, though UTC is already on the next day.
    expect(saved.find((e) => e.note === "Homepage draft")).toMatchObject({
      sourceId: first.json.data[0].timeEntrySourceId,
      projectSourceId: site,
      duration: 5400,
      billable: true,
      localStartedAt: "2026-11-03T20:30:00",
    });
    expect(saved.find((e) => e.note === "Planning call")).toMatchObject({ billable: false });

    expect(statuses(await send([draft(), call()]))).toEqual({ a1: "unchanged", a2: "unchanged" });
    // Two at the same moment, as from a retry that overlaps the first try.
    const next = { ...call(), externalId: "a3", note: "Follow-up" };
    await Promise.all([send([draft(), call(), next]), send([draft(), call(), next])]);
    expect(await time()).toHaveLength(3);
  });

  it("carries over changes, removals and an empty day", async () => {
    await send([draft(), call()]);
    const res = await send([{ ...draft(), duration: 7200, projectSourceId: shop }]);
    expect(statuses(res)).toEqual({ a1: "changed", a2: "removed" });
    expect(await time()).toMatchObject([{ duration: 7200, projectSourceId: shop }]);
    expect(statuses(await send([]))).toEqual({ a1: "removed" });
    expect(await time()).toEqual([]);
  });

  it("follows an entry to another day, whichever day is sent first", async () => {
    const moved = { ...draft(), startedAt: "2026-11-05T15:00:00Z" };
    await send([draft()]);
    expect(statuses(await send([moved], "2026-11-05"))).toEqual({ a1: "changed" });
    expect(statuses(await send([]))).toEqual({});
    expect(await time()).toHaveLength(1);

    expect(statuses(await send([], "2026-11-05"))).toEqual({ a1: "removed" });
    expect(statuses(await send([draft()]))).toEqual({ a1: "added" });
    expect(await time()).toHaveLength(1);
  });

  it("leaves other time alone: logged by hand, or from another app", async () => {
    await add("timeEntries", { startedAt: "2026-11-03T14:00:00Z", duration: 600, note: "By hand" });
    await send([draft()], DAY, "other-timer");
    await send([draft()]);
    await send([]);
    const notes = (await time()).map((e) => String(e.note));
    expect(notes.sort((a, b) => a.localeCompare(b))).toEqual(["By hand", "Homepage draft"]);
  });

  it("leaves an entry alone after an owner moves it to a teammate", async () => {
    const invite = await t.request("POST", "/api/team-members", {
      firstName: "Fern",
      lastName: "Tester",
      email: "fern@example.com",
      role: "employee",
    });
    expect(invite.status).toBe(201);
    const [a] = (await send([draft()])).json.data;
    const moved = await t.request("PUT", `/api/resources/timeEntries/${a.timeEntrySourceId}`, {
      identitySourceId: invite.json.data.userSourceId,
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(moved.json.data.identitySourceId).toBe(invite.json.data.userSourceId);
    const changed = await send([{ ...draft(), duration: 3600 }]);
    const removed = await send([]);
    expect(await time()).toMatchObject([{ duration: draft().duration }]);
    expect(statuses(changed)).toEqual({ a1: "refused" });
    expect(statuses(removed)).toEqual({ a1: "refused" });
  });

  it("keeps what was edited or deleted in BosBooks until the app changes it", async () => {
    const [a, b] = (await send([draft(), call()])).json.data;
    await t.request("PUT", `/api/resources/timeEntries/${a.timeEntrySourceId}`, { note: "Mine" });
    await t.request("DELETE", `/api/resources/timeEntries/${b.timeEntrySourceId}`);
    const again = await send([draft(), { ...call(), duration: 3600 }]);
    expect(statuses(again)).toEqual({ a1: "unchanged", a2: "deleted_here" });
    expect(await time()).toMatchObject([{ note: "Mine" }]);
  });

  it("never changes or removes billed time, says why, and saves the rest of the day", async () => {
    const [a] = (await send([draft()])).json.data;
    const path = `/api/resources/timeEntries/${a.timeEntrySourceId}`;
    expect((await t.request("POST", `${path}/actions/generate_invoice`, {})).status).toBe(200);
    // The same day again is no news.
    expect(statuses(await send([draft()]))).toEqual({ a1: "unchanged" });

    const renamed = await send([{ ...draft(), note: "New description" }]);
    expect(renamed.json.data).toMatchObject([
      { status: "refused", error: expect.stringMatching(/billed on invoice \d+/) },
    ]);
    expect(await time()).toMatchObject([{ note: draft().note }]);

    const changed = await send([{ ...draft(), duration: 9000 }, call()]);
    expect(changed.status).toBe(200);
    expect(changed.json.data[0]).toMatchObject({
      status: "refused",
      error: expect.stringMatching(/billed on invoice \d+/),
    });
    expect(statuses(changed)).toEqual({ a1: "refused", a2: "added" });

    const gone = await send([call()]);
    expect(statuses(gone)).toEqual({ a1: "refused", a2: "unchanged" });
    expect((await time()).find((e) => e.sourceId === a.timeEntrySourceId)).toMatchObject({
      duration: 5400,
      billed: true,
    });
  });

  it("carries corrections over to retainer time, which is marked billed as it's logged", async () => {
    const clientSourceId = await add("clients", { organization: "Paper Mill" });
    await add("retainers", { clientSourceId, amount: "100.00", startDate: "2099-01-01" });
    const day = "2099-01-02";
    const entry = { externalId: "a1", clientSourceId, startedAt: day, duration: 600 };
    await send([entry], day);
    expect(await time()).toMatchObject([{ billed: true }]);
    expect(statuses(await send([{ ...entry, duration: 1200 }], day))).toEqual({ a1: "changed" });
    expect(await time()).toMatchObject([{ billed: true, duration: 1200 }]);
    expect(statuses(await send([], day))).toEqual({ a1: "removed" });
    expect(await time()).toEqual([]);
  });

  it("leaves retainer time alone once the period's excess hours are invoiced", async () => {
    const clientSourceId = await add("clients", { organization: "Paper Mill" });
    const retainer = await add("retainers", {
      clientSourceId,
      amount: "500",
      period: "month",
      startDate: "2026-11-01",
      hoursBudget: "10",
      rateAmount: "100",
    });
    const long = {
      ...call(),
      projectSourceId: null,
      clientSourceId,
      billable: true,
      duration: 12 * 3600,
    };
    await send([long]);
    const invoiced = await t.request(
      "POST",
      `/api/resources/retainers/${retainer}/actions/invoice_excess`,
      { periodStart: "2026-11-01" },
    );
    expect(invoiced.status, JSON.stringify(invoiced.json)).toBeLessThan(300);
    for (const day of [[{ ...long, note: "Renamed" }], [{ ...long, duration: 3600 }], []])
      expect((await send(day)).json.data).toMatchObject([
        { status: "refused", error: expect.stringMatching(/billed on invoice \d+/) },
      ]);
    expect(await time()).toMatchObject([{ note: call().note, duration: 12 * 3600 }]);
  });

  it("reports an entry it can't take, and takes it once that is fixed", async () => {
    const wrong = { ...draft(), projectSourceId: "999" };
    const res = await send([wrong, call()]);
    expect(res.json.data[0]).toMatchObject({ status: "refused", error: "Project not found" });
    expect(statuses(res)).toEqual({ a1: "refused", a2: "added" });
    expect(statuses(await send([draft(), call()]))).toEqual({ a1: "added", a2: "unchanged" });
  });

  it("saves an entry and its link together or not at all", async () => {
    t.sqlite
      .prepare(
        "CREATE TRIGGER no_link BEFORE INSERT ON time_intake_links BEGIN SELECT RAISE(ABORT, 'x'); END",
      )
      .run();
    await send([draft()]);
    expect(await time()).toEqual([]);
    t.sqlite.exec("DROP TRIGGER no_link");
    expect(statuses(await send([draft()]))).toEqual({ a1: "added" });
  });

  it("puts itself right on the next send when a link couldn't be saved", async () => {
    const failing = async (write: "INSERT" | "DELETE", entries: unknown[]) => {
      t.sqlite
        .prepare(
          `CREATE TRIGGER no_link BEFORE ${write} ON time_intake_links BEGIN SELECT RAISE(ABORT, 'x'); END`,
        )
        .run();
      expect((await send(entries)).status).toBe(500);
      t.sqlite.exec("DROP TRIGGER no_link");
    };
    const longer = { ...draft(), duration: 7200 };
    await send([draft()]);
    await failing("INSERT", [longer]);
    expect(statuses(await send([longer]))).toEqual({ a1: "changed" });
    expect(await time()).toMatchObject([{ duration: 7200 }]);
    await failing("DELETE", []);
    expect(statuses(await send([]))).toEqual({ a1: "removed" });
    expect(await time()).toEqual([]);
  });

  it("forgets its links when a backup from before them is restored, and reuses no id", async () => {
    const tables = listExportTables(t.sqlite)
      .tables.filter(({ name }) => name !== "time_intake_links")
      .map(({ name }) => {
        const all = t.sqlite.prepare(`SELECT * FROM "${name}"`).all() as Row[];
        const rows =
          name === "schema_migrations" ? all.filter((r) => r.name !== "time_intake_links") : all;
        return { name, columns: Object.keys(rows[0] ?? {}), rows };
      });
    const synced = (await send([draft()])).json.data[0].timeEntrySourceId;

    const { restoreId } = runRestore(t.sqlite, {
      step: "start",
      tables: tables.map((table) => ({ ...table, rows: table.rows.length })),
    }) as { restoreId: string };
    for (const { name, rows } of tables)
      if (rows.length) runRestore(t.sqlite, { step: "rows", restoreId, table: name, rows });
    runRestore(t.sqlite, { step: "commit", restoreId });

    const { externalId: _, ...byHand } = { ...draft(), note: "By hand" };
    expect(t.sqlite.prepare("SELECT count(*) n FROM time_intake_links").get()).toEqual({ n: 0 });
    expect(Number(await add("timeEntries", byHand))).toBeGreaterThan(Number(synced));
    expect(statuses(await send([]))).toEqual({});
    expect(await time()).toMatchObject([{ note: "By hand" }]);
    expect(statuses(await send([draft()]))).toEqual({ a1: "added" });
  });

  it("refuses a day it can't read, and changes nothing", async () => {
    await send([draft()]);
    for (const [entries, day, source] of [
      [[draft(), draft()]],
      [[{ ...draft(), billabel: false }]],
      [[{ ...draft(), duration: 0 }]],
      [[{ ...draft(), startedAt: "   " }]],
      [undefined],
      [[], "2026-02-30"],
      [[], DAY, "no spaces"],
    ] as Array<[unknown, string?, string?]>)
      expect((await send(entries, day, encodeURIComponent(source ?? "acme-timer"))).status).toBe(
        400,
      );
    expect(await time()).toHaveLength(1);
  });
});
