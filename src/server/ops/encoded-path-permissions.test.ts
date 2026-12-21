/**
 * The permission rules judge an address the way the router reads it, however it is written: a
 * percent-encoded letter or a trailing encoded space reaches the same route, so it gets the same
 * answer. Through the real routes and ops, with fictional data.
 */
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { getNormalizedURL } from "@tanstack/react-router/ssr/server";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { agreements, clients } from "../../db/schema";
import { checkApiEndpointPermission, normalizeApiPath } from "../../shared/api-permissions";
import { resolveMemberPermissions } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import * as agreementOps from "./agreements";
import * as resources from "./domain-resources";
import { MCP_UNAUTHENTICATED_LIMIT } from "./execute";
import { feeExpensesPreview } from "./fee-expenses-preview";
import type { OpContext } from "./types";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps.splice(0)) a.close();
});

type Overrides = { modules?: Record<string, boolean>; capabilities?: Record<string, boolean> };

/** A business with one client and one invoice, signed in as a member with these overrides. */
async function asMember(role: string, customPermissions: Overrides = {}) {
  const t = createTestApp();
  apps.push(t);
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex Ltd.",
      email: "ap@globex.example.com",
    })
  ).json.data;
  const invoice = {
    clientSourceId: client.sourceId,
    createDate: "2026-12-01",
    lines: [{ name: "Consulting", qty: 1, unitCost: "750.00" }],
  };
  expect((await t.request("POST", "/api/resources/invoices", invoice)).status).toBe(201);
  const invited = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: "Member",
    email: "casey@example.com",
    role,
    customPermissions,
  });
  expect(invited.status, JSON.stringify(invited.json)).toBe(201);
  const owner = t.getCookie();
  const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  const password = `pw-${crypto.randomUUID()}`;
  expect((await t.request("POST", "/api/auth/reset-password", { token, password })).status).toBe(
    200,
  );
  return { t, owner, member: t.getCookie(), client, invoice };
}

const encodeFirst = (name: string) => `%${name.charCodeAt(0).toString(16)}${name.slice(1)}`;

describe("a percent-encoded resource name", () => {
  it("doesn't let an Admin without Invoices read or make invoices", async () => {
    const { t, owner, invoice } = await asMember("admin", { modules: { invoices: false } });
    for (const path of ["/api/resources/invoices", "/api/resources/%69nvoices"]) {
      const read = await t.request("GET", path);
      expect({ status: read.status, data: read.json.data }, path).toEqual({
        status: 403,
        data: undefined,
      });
      expect((await t.request("POST", path, invoice)).status, path).toBe(403);
    }
    t.setCookie(owner);
    const stored = await t.request("GET", "/api/resources/invoices?visibilityState=all");
    expect(stored.json.data).toHaveLength(1);
  });

  it.each([
    ["payments", { modules: { payments: false, invoices: false } }],
    ["expenses", { modules: { expenses: false } }],
    ["bankConnections", { modules: { banking: false } }],
    ["journalEntryAccounts", { modules: { accounting: false } }],
  ])("doesn't open %s to an Admin with that module off", async (name, custom) => {
    const { t } = await asMember("admin", custom);
    expect((await t.request("GET", `/api/resources/${name}`)).status).toBe(403);
    expect((await t.request("GET", `/api/resources/${encodeFirst(name)}`)).status).toBe(403);
  });

  it("still opens a resource the member may use", async () => {
    const { t } = await asMember("admin");
    for (const path of ["/api/resources/%69nvoices", "/api/resources/invoices"])
      expect((await t.request("GET", path)).json.data, path).toHaveLength(1);
  });

  it("still finds a record whose id has a percent sign, a slash or a space in it, in the API and over MCP", async () => {
    const { t } = await asMember("admin");
    const token = (await t.request("POST", "/api/auth/tokens", { name: "Assistant" })).json.token;
    for (const id of ["50%off", "a/b", "a b"]) {
      t.db.update(clients).set({ sourceId: id }).run();
      const read = await t.request("GET", `/api/resources/clients/${encodeURIComponent(id)}`);
      expect(read.json.data?.organization, id).toBe("Globex Ltd.");
      const call = { name: "get_client", arguments: { sourceId: id } };
      const answer = await t.request(
        "POST",
        "/api/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: call },
        { Cookie: "", Authorization: `Bearer ${token}` },
      );
      expect(answer.json.result.content[0].text, id).toContain("Globex Ltd.");
    }
  });
});

describe("a percent-encoded action", () => {
  it("doesn't let a Manager countersign for the business", async () => {
    const { t, owner, member, client } = await asMember("manager");
    t.setCookie(owner);
    const created = await t.request("POST", "/api/agreements", {
      title: "Services agreement",
      bodyHtml: "<p>Globex Ltd. hires Acme Inc.</p>",
      clientSourceId: client.sourceId,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
      requiresCountersign: true,
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = String(created.json.data.sourceId);
    // As it is once every signer has signed.
    t.db
      .update(agreements)
      .set({ status: "awaiting_countersign" })
      .where(eq(agreements.sourceId, id))
      .run();

    t.setCookie(member);
    const signature = { signature: { type: "typed", text: "Casey Member" }, consent: true };
    for (const action of ["countersign", "%63ountersign"])
      expect(
        (await t.request("POST", `/api/agreements/${id}/${action}`, signature)).status,
        action,
      ).toBe(403);
    const row = t.db.select().from(agreements).where(eq(agreements.sourceId, id)).get()!;
    expect(row.countersignJson).toBeNull();
  });
});

describe("the ops check for themselves, whatever address reached them", () => {
  const ctxFor = (role: "admin" | "manager", overrides: Overrides) =>
    ({
      session: {
        userSourceId: "u1",
        member: { role, permissions: resolveMemberPermissions(role, overrides) },
      },
    }) as unknown as OpContext;

  it("generic resources: the record type the op is about to use", async () => {
    const ctx = ctxFor("admin", { modules: { invoices: false } });
    const input = { resource: "invoices", sourceId: "1", body: {} };
    const refused = { status: 403 };
    for (const run of [
      () => resources.list.run(ctx, input),
      () => resources.get.run(ctx, input),
      () => resources.history.run(ctx, input),
      () => resources.create.run(ctx, input),
      () => resources.update.run(ctx, input),
      () => resources.remove.run(ctx, input),
      () => resources.action.run(ctx, { ...input, action: "duplicate" }),
    ])
      await expect((async () => run())()).rejects.toMatchObject(refused);
  });

  it("countersigning and the processing-fee preview: owners and admins", async () => {
    const ctx = ctxFor("manager", { modules: { settings: true } });
    const countersign = async () =>
      agreementOps.countersignOp.run(ctx, { sourceId: "a1", signature: {} });
    await expect(countersign()).rejects.toMatchObject({ status: 403 });
    const preview = async () => feeExpensesPreview.run(ctx, { from: "2026-12-01" });
    await expect(preview()).rejects.toMatchObject({ status: 403 });
  });
});

describe("the rules and the router read an address the same way", () => {
  const root = createRootRoute();
  const routeTree = root.addChildren(
    [
      "/api/agreements/$sourceId",
      "/api/agreements/$sourceId/countersign",
      "/api/resources/$resource",
      "/api/resources/$resource/$sourceId",
    ].map((path) => createRoute({ getParentRoute: () => root, path })),
  );

  /** The route and ids the router picks, as TanStack Start does it for a request; null for a 404. */
  function routed(path: string): string | null {
    const { url } = getNormalizedURL(new URL(`https://books.example.com${path}`));
    const history = createMemoryHistory({ initialEntries: [url.pathname + url.search] });
    const router = createRouter({ routeTree, history });
    const [, params, route] = router.getMatchedRoutes(router.latestLocation.pathname);
    if (!route || "**" in params) return null;
    return (route.fullPath as string)
      .split("/")
      .map((part) =>
        part.startsWith("$")
          ? encodeURIComponent((params as Record<string, string>)[part.slice(1)]!)
          : part,
      )
      .join("/");
  }

  const SPELLINGS: Array<[what: string, path: string, reaches: string | null]> = [
    ["plain", "/api/agreements/a1/countersign", "/api/agreements/a1/countersign"],
    ["an encoded letter", "/api/agreements/a1/%63ountersign", "/api/agreements/a1/countersign"],
    ["every letter encoded", "/%61%70%69/resources/%74axes", "/api/resources/taxes"],
    ["a trailing space", "/api/agreements/a1/countersign%20", "/api/agreements/a1/countersign"],
    ["a trailing space on a name", "/api/resources/invoices%20", "/api/resources/invoices"],
    [
      "a slash, then a space",
      "/api/agreements/a1/countersign/%20",
      "/api/agreements/a1/countersign",
    ],
    ["a trailing slash", "/api/agreements/a1/countersign/", "/api/agreements/a1/countersign"],
    ["mixed case", "/api/Agreements/a1/CounterSign", "/api/agreements/a1/countersign"],
    [
      "an encoded slash in an id",
      "/api/agreements/a%2Fcountersign",
      "/api/agreements/a%2Fcountersign",
    ],
    [
      "a percent sign in an id",
      "/api/agreements/50%25/countersign",
      "/api/agreements/50%25/countersign",
    ],
    [
      "a question mark in an id",
      "/api/agreements/a%3Fb/countersign",
      "/api/agreements/a%3Fb/countersign",
    ],
    ["a double-encoded letter", "/api/resources/%2569nvoices", "/api/resources/%2569nvoices"],
    ["a double-encoded action", "/api/agreements/a1/%2563ountersign", null],
    ["a tab", "/api/agreements/a1/countersign%09", null],
    ["a newline", "/api/agreements/a1/countersign%0A", null],
    ["a tab in a name", "/api/resources/invoices%09", "/api/resources/invoices%09"],
    [
      "a dot segment with trailing space",
      "/api/resources/projects/x/..%20",
      "/api/resources/projects",
    ],
    ["a single dot with trailing space", "/api/resources/invoices/.%20", "/api/resources/invoices"],
    [
      "an encoded parent segment",
      "/api/agreements/a1/x/%2e%2e/countersign",
      "/api/agreements/a1/countersign",
    ],
    ["a double dot in a name", "/api/resources/a..b", "/api/resources/a..b"],
  ];

  it.each(SPELLINGS)("%s: %s", (_what, path, reaches) => {
    expect(routed(path), "the router").toBe(reaches);
    // Nothing runs on an address no route matches, so the rules may read it as they like.
    if (reaches) expect(normalizeApiPath(path), "the rules").toBe(normalizeApiPath(reaches));
  });

  it("resolves dot segments before checking a rule", () => {
    const employee = { ...resolveMemberPermissions("employee"), role: "employee" };
    const contractor = { ...resolveMemberPermissions("contractor"), role: "contractor" };
    expect(
      checkApiEndpointPermission("POST", "/api/resources/projects/x/..%20", employee).allowed,
    ).toBe(false);
    expect(normalizeApiPath("/api/auth/tokens/%2e%2e/%2e%2e/settings/finance")).toBe(
      "/api/settings/finance",
    );
    expect(
      checkApiEndpointPermission(
        "PUT",
        "/api/auth/tokens/%2e%2e/%2e%2e/settings/finance",
        contractor,
      ).allowed,
    ).toBe(false);
    expect(normalizeApiPath("/api/resources/invoices/..%20")).toBe("/api/resources");
    expect(normalizeApiPath("/api/resources/%2e%2e%2fsettings")).toBe(
      "/api/resources/..%2fsettings",
    );
  });

  it("a doubled slash never reads as something looser than the route it reaches", () => {
    for (const path of ["/api/agreements/a1//countersign", "/api//agreements/a1/countersign"]) {
      expect(normalizeApiPath(path)).toBe("/api/agreements/a1/countersign");
      const reaches = routed(path);
      if (reaches) expect(normalizeApiPath(reaches)).toBe(normalizeApiPath(path));
    }
  });

  it("refuses a malformed escape to everyone, the owner included", () => {
    const owner = { ...resolveMemberPermissions("owner"), role: "owner" };
    for (const path of ["/api/agreements/%ZZ/%63ountersign", "/api/resources/invoices/%E0%A4%A"])
      expect(checkApiEndpointPermission("POST", path, owner).allowed, path).toBe(false);
  });

  it("rate-limits invalid Bearer tokens even when /api/ is percent-encoded", async () => {
    const { t } = await asMember("admin");
    const ip = "203.0.113.42";
    for (let i = 0; i < MCP_UNAUTHENTICATED_LIMIT; i++) {
      const res = await t.request("GET", "/%61pi/resources/invoices", undefined, {
        Cookie: "",
        Authorization: "Bearer fbos_invalid_token_value",
        "cf-connecting-ip": ip,
      });
      expect(res.status, `attempt ${i}`).toBe(401);
    }
    const blocked = await t.request("GET", "/%61pi/resources/invoices", undefined, {
      Cookie: "",
      Authorization: "Bearer fbos_invalid_token_value",
      "cf-connecting-ip": ip,
    });
    expect(blocked.status).toBe(429);
  });
});
