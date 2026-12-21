/**
 * An update that sets the deleted state is a delete: PUT /api/expenses/:id, the MCP update_expense
 * tool and PUT /api/team-members/:id ask for the same permission as DELETE, and leave the record as
 * DELETE leaves it.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { bankTransactions } from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
type Call = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; json: any }>;

let t: App | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const as =
  (app: App, cookie: string): Call =>
  (method, path, body) => {
    app.setCookie(cookie);
    return app.request(method, path, body);
  };

async function setup() {
  const app = (t = createTestApp());
  const res = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(res.status).toBe(200);
  return { app, owner: as(app, app.getCookie()) };
}

/** Invites a member and accepts the invite. */
async function addMember(app: App, owner: Call, role: string, customPermissions = {}) {
  const email = `${crypto.randomUUID()}@example.com`;
  const invite = await owner("POST", "/api/team-members", {
    firstName: "Sam",
    lastName: "Tester",
    email,
    role,
    customPermissions,
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  const password = `pw-${crypto.randomUUID()}`;
  app.setCookie("");
  const accepted = await app.request("POST", "/api/auth/reset-password", {
    token: new URL(invite.json.inviteUrl).searchParams.get("reset"),
    password,
  });
  expect(accepted.status).toBe(200);
  const id = invite.json.data.userSourceId as string;
  return { id, email, password, call: as(app, app.getCookie()) };
}

async function addExpense(call: Call): Promise<string> {
  const res = await call("POST", "/api/resources/expenses", {
    vendor: "Acme Cloud",
    amount: 120,
    date: "2026-01-12",
    billable: true,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.sourceId;
}

const putOnInvoice = (app: App, id: string) =>
  app.sqlite
    .prepare("UPDATE expenses SET status = 2, invoice_source_id = '999' WHERE source_id = ?")
    .run(id);

const visibilityOf = (app: App, id: string) =>
  Number(
    (
      app.sqlite
        .prepare("SELECT COALESCE(visibility_state, 0) AS v FROM expenses WHERE source_id = ?")
        .get(id) as { v: number }
    ).v,
  );

const eventTypes = (app: App, id: string) =>
  (
    app.sqlite
      .prepare(
        "SELECT type FROM app_events WHERE json_extract(payload_json, '$.sourceId') = ? ORDER BY id",
      )
      .all(id) as Array<{ type: string }>
  ).map((e) => e.type);

/** Deletes an expense through the MCP update_expense tool; the tool's answer as text. */
async function updateExpenseOverMcp(app: App, token: string, sourceId: string) {
  const res = await app.request(
    "POST",
    "/api/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "update_expense", arguments: { sourceId, data: { visibilityState: 1 } } },
    },
    { Cookie: "", Authorization: `Bearer ${token}` },
  );
  expect(res.status).toBe(200);
  return res.json.result as { isError?: boolean; content: Array<{ text: string }> };
}

const newToken = async (call: Call) =>
  (await call("POST", "/api/auth/tokens", { name: "Assistant" })).json.token as string;

describe("deleting an expense by updating it", () => {
  it("is refused to a member without Delete Records, on an invoice or not, in the API and over MCP", async () => {
    const { app, owner } = await setup();
    const manager = await addMember(app, owner, "manager");
    const token = await newToken(manager.call);
    const plain = await addExpense(owner);
    const billed = await addExpense(owner);
    putOnInvoice(app, billed);
    for (const id of [plain, billed]) {
      expect((await manager.call("DELETE", `/api/expenses/${id}`)).status).toBe(403);
      const put = await manager.call("PUT", `/api/expenses/${id}`, { visibilityState: 1 });
      expect(put.status).toBe(403);
      const answer = await updateExpenseOverMcp(app, token, id);
      expect(answer.isError).toBe(true);
      expect(answer.content[0].text).toContain("does not have permission to delete records");
      expect(visibilityOf(app, id)).toBe(0);
    }
    // Other changes, archiving included, are still theirs to make.
    const archived = await manager.call("PUT", `/api/expenses/${plain}`, { visibilityState: 2 });
    expect(archived.status).toBe(200);
  });

  it("lets an employee delete their own expense unless it's on an invoice", async () => {
    const { app, owner } = await setup();
    const employee = await addMember(app, owner, "employee");
    const own = await addExpense(employee.call);
    const put = await employee.call("PUT", `/api/expenses/${own}`, { visibilityState: 1 });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.data).toMatchObject({ sourceId: own, visibilityState: 1 });

    const billed = await addExpense(employee.call);
    putOnInvoice(app, billed);
    const refused = await employee.call("PUT", `/api/expenses/${billed}`, { visibilityState: 1 });
    expect(refused.status).toBe(409);
    expect(visibilityOf(app, billed)).toBe(0);

    const someoneElses = await addExpense(owner);
    const hidden = await employee.call("PUT", `/api/expenses/${someoneElses}`, {
      visibilityState: 1,
    });
    expect(hidden.status).toBe(404);
  });

  it("ends as DELETE does: logged as a delete, its bank transaction free to match again", async () => {
    const { app, owner } = await setup();
    const token = await newToken(owner);
    const ways: Record<string, (id: string) => Promise<unknown>> = {
      DELETE: (id) => owner("DELETE", `/api/expenses/${id}`),
      PUT: (id) => owner("PUT", `/api/expenses/${id}`, { visibilityState: 1 }),
      update_expense: (id) => updateExpenseOverMcp(app, token, id),
    };
    for (const [way, run] of Object.entries(ways)) {
      const id = await addExpense(owner);
      app.db
        .insert(bankTransactions)
        .values({
          sourceId: `line-${way}`,
          date: "2026-01-12",
          amount: "-120.00",
          currencyCode: "USD",
          status: "matched",
          matchedExpenseSourceId: id,
          rawJson: {},
        })
        .run();
      await run(id);
      expect(visibilityOf(app, id), way).toBe(1);
      expect(eventTypes(app, id).at(-1), way).toBe("expenses.delete");
      const line = app.sqlite
        .prepare(
          "SELECT status, matched_expense_source_id AS expense FROM bank_transactions WHERE source_id = ?",
        )
        .get(`line-${way}`);
      expect(line, way).toEqual({ status: "unmatched", expense: null });
    }
  });
});

describe("deleting a team member by updating them", () => {
  const DELETED_BODIES = [{ status: "Deleted" }, { visibilityState: 2 }, { vis_state: "2" }];

  it.each([
    ["Delete Team Members", { canDeleteTeamMembers: false, canDeleteRecords: true }],
    ["Delete Records", { canDeleteTeamMembers: true, canDeleteRecords: false }],
  ])("is refused without %s, as DELETE is", async (_name, capabilities) => {
    const { app, owner } = await setup();
    const editor = await addMember(app, owner, "manager", {
      modules: { teamMembers: true },
      capabilities: { canEditTeamRoles: true, ...capabilities },
    });
    const { id } = await addMember(app, owner, "employee");
    expect((await editor.call("DELETE", `/api/team-members/${id}`)).status).toBe(403);
    for (const body of DELETED_BODIES) {
      const put = await editor.call("PUT", `/api/team-members/${id}`, body);
      expect(put.status, JSON.stringify(body)).toBe(403);
    }
    expect((await owner("GET", `/api/team-members/${id}`)).json.data.status).toBe("Active");
    // Archiving can be undone, so it stays part of editing a member.
    const archived = await editor.call("PUT", `/api/team-members/${id}`, { status: "Archived" });
    expect(archived.status, JSON.stringify(archived.json)).toBe(200);
  });

  it("ends as DELETE does: the old password is gone, also after they're brought back", async () => {
    const { app, owner } = await setup();
    const signIn = async (member: { email: string; password: string }) => {
      app.setCookie("");
      const { email: username, password } = member;
      return (await app.request("POST", "/api/auth/login", { username, password })).status;
    };
    for (const body of [null, ...DELETED_BODIES]) {
      const way = JSON.stringify(body);
      const member = await addMember(app, owner, "employee");
      const path = `/api/team-members/${member.id}`;
      expect(await signIn(member), way).toBe(200);
      const res = body ? await owner("PUT", path, body) : await owner("DELETE", path);
      expect(res.status, way).toBe(200);
      const deleted = (await owner("GET", path)).json.data;
      expect(deleted, way).toMatchObject({ status: "Deleted", hasPassword: false });
      if (body) expect(res.json.data, way).toMatchObject({ status: "Deleted", hasPassword: false });

      const restored = await owner("PUT", path, { status: "Active" });
      expect(restored.json.data.status, way).toBe("Invited");
      expect(await signIn(member), way).toBe(401);
    }
  });
});
