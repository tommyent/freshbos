/**
 * Failed bearer tokens are limited per address (src/server/ops/execute.ts), on the admin routes too,
 * without getting in the way of a normal sign-in from that address.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { MCP_UNAUTHENTICATED_LIMIT } from "./execute";

const ADMIN_TOKEN = "an-admin-token-for-tests-only";
const OFFICE = "203.0.113.55";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp({}, { adminToken: ADMIN_TOKEN });
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  t.setCookie("");
}

const send = (method: string, path: string, token: string | null, body?: unknown, ip = OFFICE) =>
  t!.request(method, path, body, {
    "cf-connecting-ip": ip,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });

/** Uses up the address's allowance with a revoked API token. */
async function useUpAllowance(path = "/api/resources/clients") {
  for (let i = 0; i < MCP_UNAUTHENTICATED_LIMIT; i++)
    expect((await send("GET", path, "fbos_revoked")).status).toBe(401);
  const over = await send("GET", path, "fbos_revoked");
  expect(over.status).toBe(429);
  return over;
}

describe("failed bearer tokens", () => {
  it.each([
    ["/api/resources/clients", "/api/auth/login"],
    ["/%61pi/resources/clients", "/api/auth/login"],
    ["/%61pi/resources/clients", "/%61pi/auth/login"],
  ])(
    "at %s never block signing in at %s from the same address, even with an old token on the request",
    async (path, loginPath) => {
      await setup();
      await useUpAllowance(path);
      const login = await send("POST", loginPath, "fbos_revoked", {
        identifier: TEST_OWNER.email,
        password: TEST_OWNER.password,
      });
      expect(login.status, JSON.stringify(login.json)).toBe(200);
      expect((await send("GET", "/api/resources/clients", null)).status).toBe(200);
    },
  );

  it.each(["/api/resources/clients", "/%61pi/resources/clients"])(
    "answer a REST request at %s with the error and the wait, and nothing internal",
    async (path) => {
      await setup();
      const over = await useUpAllowance(path);
      expect(Object.keys(over.json).sort()).toEqual(["error", "ok", "retryAfterSeconds"]);
      expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    },
  );

  it("still get the sign-in challenge at the MCP address, however it is written", async () => {
    await setup();
    await useUpAllowance();
    for (const path of ["/api/mcp", "/api/%6Dcp"]) {
      const over = await send("POST", path, "fbos_revoked", {
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
      });
      expect(over.status, path).toBe(429);
      expect(over.headers.get("www-authenticate"), path).toContain("resource_metadata=");
      expect(over.json.authFailed, path).toBeUndefined();
    }
  });

  it("are limited on every admin route, while the right token keeps working", async () => {
    await setup();
    const routes = [
      ["GET", "/api/admin/status"],
      ["GET", "/api/admin/export"],
      ["GET", "/api/admin/export-file?key=a.png"],
      ["POST", "/api/admin/set-password"],
      ["POST", "/api/admin/restore"],
      ["POST", "/api/admin/seed-sql"],
      ["PUT", "/api/admin/seed-r2/a.png"],
    ] as const;
    // An invalid body: a wrong token is refused before the body is looked at.
    const attempt = (i: number, ip?: string) => {
      const [method, path] = routes[i % routes.length];
      return send(method, path, `wrong-${i}`, method === "GET" ? undefined : { step: 5 }, ip);
    };
    for (let i = 0; i < MCP_UNAUTHENTICATED_LIMIT; i++)
      expect((await attempt(i)).status, routes[i % routes.length][1]).toBe(401);
    for (let i = 0; i < routes.length; i++) {
      const over = await attempt(i);
      expect(over.status, routes[i][1]).toBe(429);
      expect(Number(over.headers.get("retry-after")), routes[i][1]).toBeGreaterThan(0);
    }

    expect((await send("GET", "/api/admin/status", ADMIN_TOKEN)).status).toBe(200);
    const reset = { identifier: TEST_OWNER.email, password: "a-brand-new-password" };
    expect((await send("POST", "/api/admin/set-password", ADMIN_TOKEN, reset)).status).toBe(200);
    expect((await attempt(0, "198.51.100.9")).status).toBe(401);
  });
});
