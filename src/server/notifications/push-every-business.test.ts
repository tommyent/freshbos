/**
 * A sign-in is shared by all of the person's businesses, so signing out and changing a password stop
 * push notifications in every one of them, not only in the business the request was for.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
const ADMIN_TOKEN = "test-admin-token";
const LAPTOP = "https://fcm.googleapis.com/fcm/send/laptop";
const PHONE = "https://fcm.googleapis.com/fcm/send/phone";
const NEW_PASSWORD = "Another-password-42";

const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  vi.restoreAllMocks();
});

function subscribe(app: App, userSourceId: string, endpoint: string) {
  app.db
    .insert(schema.pushSubscriptions)
    .values({
      id: `${userSourceId}-${endpoint.split("/").pop()}`,
      userSourceId,
      endpoint,
      p256dh: "key",
      auth: "secret",
      createdAt: new Date().toISOString(),
    })
    .run();
}

const endpoints = (app: App) =>
  app.db
    .select()
    .from(schema.pushSubscriptions)
    .all()
    .map((s) => s.endpoint)
    .sort();

/** Jane is in Acme and Globex, signed in at Acme, with a laptop and a phone subscribed in both. */
async function install() {
  const acme = createTestApp({}, { adminToken: ADMIN_TOKEN });
  apps.push(acme);
  const setUp = (app: App, owner: typeof TEST_OWNER) =>
    app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner });
  expect((await setUp(acme, TEST_OWNER)).status).toBe(200);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  expect((await setUp(globex, { ...TEST_OWNER, email: "sam@globex.example.com" })).status).toBe(
    200,
  );
  const invited = await globex.request("POST", "/api/team-members", {
    firstName: "Jane",
    email: TEST_OWNER.email,
    role: "admin",
  });
  const jane = invited.json.data.userSourceId as string;
  acme.verifySignInEmail(TEST_OWNER.email);
  const joined = await acme.request("POST", `/api/businesses/${globex.businessId}/accept`, {});
  expect(joined.status).toBe(200);
  for (const app of [acme, globex])
    for (const endpoint of [LAPTOP, PHONE]) subscribe(app, jane, endpoint);
  // Someone else's device in Globex, which nothing here may touch.
  const sam = globex.db.select().from(schema.users).all()[0]!.sourceId;
  expect(sam).not.toBe(jane);
  subscribe(globex, sam, `${LAPTOP}-of-sam`);
  return { acme, globex, jane };
}

describe("push notifications in every business", () => {
  it("signing out stops that browser's, and leaves the person's other devices", async () => {
    const { acme, globex } = await install();
    const res = await acme.request("POST", "/api/auth/logout", { pushEndpoint: LAPTOP });
    expect(res.status).toBe(200);
    expect(endpoints(acme)).toEqual([PHONE]);
    expect(endpoints(globex)).toEqual([`${LAPTOP}-of-sam`, PHONE]);
  });

  it.each([
    ["the other business", ({ globex }) => globex.businessId!],
    [
      "a business they aren't in",
      async ({ acme }) => {
        const initech = createSecondBusiness(acme, "Initech Inc.");
        apps.push(initech);
        const owner = { ...TEST_OWNER, email: "peter@initech.example.com" };
        const res = await initech.request("POST", "/api/setup", { business: TEST_BUSINESS, owner });
        expect(res.status).toBe(200);
        return initech.businessId!;
      },
    ],
    [
      "a business they're suspended in",
      async ({ globex, jane }) => {
        const path = `/api/team-members/${jane}`;
        expect((await globex.request("PUT", path, { status: "Suspended" })).status).toBe(200);
        subscribe(globex, jane, LAPTOP);
        subscribe(globex, jane, PHONE);
        return globex.businessId!;
      },
    ],
  ] satisfies Array<
    [string, (i: Awaited<ReturnType<typeof install>>) => string | Promise<string>]
  >)("signing out on a tab of %s stops it everywhere too", async (_name, tab) => {
    const { acme, globex, jane } = await install();
    const res = await acme.request(
      "POST",
      "/api/auth/logout",
      { pushEndpoint: LAPTOP },
      { "X-Freshbos-Business": await tab({ acme, globex, jane }) },
    );
    expect(res.status).toBe(200);
    expect(endpoints(acme)).toEqual([PHONE]);
    expect(endpoints(globex)).toEqual([`${LAPTOP}-of-sam`, PHONE]);
    expect((await acme.request("GET", "/api/auth/session")).json.authenticated).toBe(false);
  });

  it("signing out with the session in a header, not a cookie, stops it everywhere", async () => {
    const { acme, globex } = await install();
    const session = decodeURIComponent(acme.getCookie().split("=").slice(1).join("="));
    acme.setCookie("");
    const logout = (headers: Record<string, string>) =>
      acme.request("POST", "/api/auth/logout", { pushEndpoint: LAPTOP }, headers);
    // Nothing says who it is: it answers, and stops nobody's.
    expect((await logout({})).status).toBe(200);
    expect(endpoints(acme)).toHaveLength(2);
    expect((await logout({ Authorization: `Bearer ${session}` })).status).toBe(200);
    expect(endpoints(acme)).toEqual([PHONE]);
    expect(endpoints(globex)).toEqual([`${LAPTOP}-of-sam`, PHONE]);
  });

  it("signing out without a subscription stops none", async () => {
    const { acme, globex } = await install();
    expect((await acme.request("POST", "/api/auth/logout", {})).status).toBe(200);
    expect(endpoints(acme)).toHaveLength(2);
    expect(endpoints(globex)).toHaveLength(3);
  });

  it.each([
    [
      "changing the password",
      ({ acme }) =>
        acme.request("POST", "/api/auth/change-password", {
          currentPassword: TEST_OWNER.password,
          newPassword: NEW_PASSWORD,
        }),
    ],
    [
      "changing it with the profile",
      ({ acme }) =>
        acme.request("PUT", "/api/auth/profile", {
          currentPassword: TEST_OWNER.password,
          newPassword: NEW_PASSWORD,
        }),
    ],
    [
      "resetting it from an emailed link",
      async ({ acme, jane }) => {
        const { token } = await acme.services.identity.createUserToken(jane, "reset");
        acme.setCookie("");
        return acme.request("POST", "/api/auth/reset-password", { token, password: NEW_PASSWORD });
      },
    ],
    [
      "an operator's reset",
      ({ acme }) =>
        acme.request(
          "POST",
          "/api/admin/set-password",
          { identifier: TEST_OWNER.email, password: NEW_PASSWORD },
          { Authorization: `Bearer ${ADMIN_TOKEN}` },
        ),
    ],
  ] satisfies Array<
    [string, (i: Awaited<ReturnType<typeof install>>) => ReturnType<App["request"]>]
  >)("%s stops all of the person's", async (_name, change) => {
    const { acme, globex, jane } = await install();
    const res = await change({ acme, globex, jane });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(endpoints(acme)).toEqual([]);
    expect(endpoints(globex)).toEqual([`${LAPTOP}-of-sam`]);
  });

  it("a business that can't be reached doesn't stop the sign-out", async () => {
    const { acme } = await install();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    acme.services.stopPushIn = async () => {
      throw new Error("Network connection lost.");
    };
    const res = await acme.request("POST", "/api/auth/logout", { pushEndpoint: LAPTOP });
    expect(res.status).toBe(200);
    expect(endpoints(acme)).toEqual([PHONE]);
    expect((await acme.request("GET", "/api/auth/session")).json.authenticated).toBe(false);
    expect(warned).toHaveBeenCalledWith(
      expect.stringContaining("push notifications"),
      "Network connection lost.",
    );
  });

  it("a business that never answers times out instead of holding up sign-out", async () => {
    const { acme, jane } = await install();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    acme.services.stopPushIn = () => new Promise<void>(() => {});
    vi.useFakeTimers();
    try {
      const logout = acme.request("POST", "/api/auth/logout", { pushEndpoint: LAPTOP });
      // Allow the logout op to revoke the session before the other business answers.
      await vi.advanceTimersByTimeAsync(100);
      expect(
        (
          acme.directory.sqlite
            .prepare("SELECT COUNT(*) AS n FROM auth_session WHERE user_id = ?")
            .get(jane) as { n: number }
        ).n,
      ).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      const res = await logout;
      expect(res.status).toBe(200);
      expect(endpoints(acme)).toEqual([PHONE]);
      expect(warned).toHaveBeenCalledWith(
        expect.stringContaining("push notifications"),
        expect.stringContaining("Timed out"),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
