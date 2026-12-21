/**
 * A time entry's start is a YYYY-MM-DD day or an ISO timestamp, through the API and MCP. Any other
 * text ("12/18/2026") used to be saved, and then no day, month or date range listed the entry.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let token = "";
beforeEach(async () => {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  token = (await t.request("POST", "/api/auth/tokens", { name: "Assistant" })).json.token;
});
afterEach(() => t.close());

const URL = "/api/resources/timeEntries";
const create = (body: Record<string, unknown>) =>
  t.request("POST", URL, { duration: 3600, note: "Design", ...body });
const edit = (id: string, body: Record<string, unknown>) => t.request("PUT", `${URL}/${id}`, body);
const mcp = async (name: string, args: Record<string, unknown>) =>
  (
    await t.request(
      "POST",
      "/api/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      { Cookie: "", Authorization: `Bearer ${token}` },
    )
  ).json.result;
const saved = () => t.db.select().from(schema.timeEntries).all();
const listedOn = async (day: string) =>
  (await t.request("GET", `${URL}?from=${day}&to=${day}`)).json.data.map(
    (e: { sourceId: string }) => e.sourceId,
  );
/** An entry already stored with this start, as the server saved it before it checked. */
const stored = (startedAt: string, extra: Partial<typeof schema.timeEntries.$inferInsert> = {}) => {
  t.db
    .insert(schema.timeEntries)
    .values({
      sourceId: "9001",
      startedAt,
      localStartedAt: startedAt,
      duration: 3600,
      note: "Design",
      billable: true,
      billed: false,
      isLogged: true,
      activeTimer: false,
      rawJson: { started_at: startedAt, local_started_at: startedAt, duration: 3600 },
      ...extra,
    })
    .run();
  return "9001";
};

const FORMAT = "Date must be YYYY-MM-DD or an ISO timestamp";
const REFUSED = [
  ["12/18/2026", FORMAT],
  ["2026-2-5", FORMAT],
  ["not-a-date", FORMAT],
  ["2026-12-18 at nine", FORMAT],
  ["2026-12-18T25:00:00", FORMAT],
  ["2026-02-30", "2026-02-30 isn't a real date"],
  ["2026-02-30T10:00:00Z", "2026-02-30 isn't a real date"],
] as const;
const ACCEPTED = [
  "2026-12-18",
  "2026-12-18T09:30",
  "2026-12-18T09:30:00",
  "2026-12-18 09:30:00",
  "2026-12-18T14:30:00Z",
  "2026-12-18T14:30:00.000Z",
  "2026-12-18T09:30:00-05:00",
];

describe("a time entry's start", () => {
  it.each(REFUSED)("%s is refused when creating", async (startedAt, error) => {
    const res = await create({ startedAt });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe(error);
    expect((await create({ started_at: startedAt })).status).toBe(400);

    const tool = await mcp("create_time_entry", { data: { duration: 3600, startedAt } });
    expect(tool.isError).toBe(true);
    expect(tool.content[0].text).toContain(error);
    expect(saved()).toEqual([]);
  });

  it.each(REFUSED)("%s is refused when editing", async (startedAt, error) => {
    const id = (await create({ startedAt: "2026-12-18T09:30:00" })).json.data.sourceId;
    const before = saved();
    const res = await edit(id, { startedAt });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe(error);

    const tool = await mcp("update_resource", {
      resource: "timeEntries",
      sourceId: id,
      data: { startedAt },
    });
    expect(tool.isError).toBe(true);
    expect(saved()).toEqual(before);
  });

  it.each(ACCEPTED)("%s is saved and listed on its day", async (startedAt) => {
    const made = await create({ startedAt });
    expect(made.status).toBe(201);
    const moved = (await create({ startedAt: "2026-11-02T12:00:00" })).json.data.sourceId;
    expect((await edit(moved, { startedAt })).status).toBe(200);
    expect(new Set(await listedOn("2026-12-18"))).toEqual(
      new Set([made.json.data.sourceId, moved]),
    );
  });

  it("left out is now", async () => {
    expect((await create({})).status).toBe(201);
    expect((await create({ startedAt: "" })).status).toBe(201);
  });
});

describe("an entry already stored with a start that is refused now", () => {
  it.each(["12/18/2026", "not-a-date", "2026-02-30"])(
    "%s sent back unchanged saves the rest, and a real date puts it on its day",
    async (startedAt) => {
      const id = stored(startedAt);
      const res = await edit(id, { startedAt, note: "Design review" });
      expect(res.status).toBe(200);
      expect(res.json.data).toMatchObject({ startedAt, note: "Design review" });

      expect((await edit(id, { date: "2026-12-18" })).status).toBe(200);
      expect(await listedOn("2026-12-18")).toEqual([id]);
    },
  );

  it("is still copied by Copy Previous Week when its day is a real one", async () => {
    const identitySourceId = (await create({ startedAt: "2026-11-02" })).json.data.identitySourceId;
    stored("2026-12-18 9:30 AM", { identitySourceId });
    const res = await t.request("POST", `${URL}/all/actions/copy_previous_week`, {
      weekStart: "2026-12-20",
    });
    expect(res.json).toMatchObject({ ok: true, copied: 1 });
    expect(await listedOn("2026-12-25")).toHaveLength(1);
  });
});
