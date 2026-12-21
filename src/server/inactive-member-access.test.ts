/**
 * People who were suspended, archived or deleted before the directory kept that (0.8.10) lose what
 * they still had there when their business starts on this version: connected apps, access tokens and
 * an active membership. Once per business, and never in the way of the business starting.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createSession } from "./services/auth-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const ORIGIN = "https://books.example.com";
const CASEY = { email: "casey@example.com", password: "Casey-password-42" };

const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  vi.restoreAllMocks();
});

async function setUp(app: App, owner = TEST_OWNER) {
  apps.push(app);
  const res = await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return app;
}

/** Invites Casey, who sets a password. Returns their id; the app stays signed in as the owner. */
async function addCasey(app: App): Promise<string> {
  const owner = app.getCookie();
  const invited = await app.request("POST", "/api/team-members", {
    firstName: "Casey",
    email: CASEY.email,
    role: "admin",
  });
  expect(invited.status).toBe(201);
  const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
  app.setCookie("");
  const joined = await app.request("POST", "/api/auth/reset-password", {
    token,
    password: CASEY.password,
  });
  expect(joined.status).toBe(200);
  app.setCookie(owner);
  return invited.json.data.userSourceId as string;
}

let ipCounter = 0;
/** Each call from an address of its own: registrations are limited per address. */
const oauth = (app: App, path: string, body: string, type = "application/x-www-form-urlencoded") =>
  app.app.request(`${ORIGIN}/api/auth/oauth2/${path}`, {
    method: "POST",
    headers: { "Content-Type": type, "cf-connecting-ip": `198.51.100.${++ipCounter}` },
    body,
  });

/** Connects an app as `userId`; `refresh(type)` renews its access as JSON or as a form. */
async function connectApp(app: App, userId: string, resource = `${ORIGIN}/api/mcp`) {
  const callback = "https://claude.ai/api/mcp/auth_callback";
  const registered = await oauth(
    app,
    "register",
    JSON.stringify({
      client_name: "Assistant",
      redirect_uris: [callback],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    "application/json",
  );
  expect(registered.status).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: callback,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "s",
    scope: "mcp:read mcp:write offline_access",
    resource,
  });
  const before = app.getCookie();
  app.setCookie(app.sessionCookie(userId));
  const authorized = await app.request("GET", `/api/auth/oauth2/authorize?${query}`);
  const approved = await app.request("POST", "/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: new URL(authorized.headers.get("location")!, ORIGIN).search.slice(1),
  });
  app.setCookie(before);
  expect(approved.status, JSON.stringify(approved.json)).toBe(200);
  const granted = await oauth(
    app,
    "token",
    new URLSearchParams({
      grant_type: "authorization_code",
      code: new URL(approved.json.url).searchParams.get("code")!,
      redirect_uri: callback,
      code_verifier: verifier,
      client_id: clientId,
      resource,
    }).toString(),
  );
  expect(granted.status).toBe(200);
  const tokens = (await granted.json()) as { refresh_token: string };
  const fields = {
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: clientId,
    resource,
  };
  return {
    fields,
    refresh: async (via: App = app) =>
      (await oauth(via, "token", new URLSearchParams(fields).toString())).status,
  };
}

/** As a version before 0.8.10 left it: the status only in the business, not in the directory. */
function setOldStatus(app: App, userId: string, status: "Suspended" | "Archived" | "Deleted") {
  const visibility = { Suspended: 0, Archived: 1, Deleted: 2 }[status];
  for (const [table, key] of [
    ["users", "source_id"],
    ["memberships", "user_source_id"],
  ])
    app.sqlite
      .prepare(
        `UPDATE ${table} SET raw_json = json_set(raw_json, '$.status', ?, '$.visibilityState', ?) WHERE ${key} = ?`,
      )
      .run(status, visibility, userId);
}

/** The directory as an older version left it: no business has been checked. */
function forgetCheck(app: App) {
  app.directory.sqlite.prepare("DELETE FROM app_meta WHERE key LIKE 'members-checked:%'").run();
}

/** The same business, started again on its database (a deploy). */
async function restart(app: App): Promise<App> {
  const next = createTestApp(
    {},
    {
      world: app.world,
      database: { db: app.db, sqlite: app.sqlite },
      doName: app.services.businessDoName,
      businessId: app.businessId ?? undefined,
    },
  );
  next.setCookie(app.getCookie());
  await next.services.identity.registration();
  return next;
}

const membership = (app: App, userId: string, businessId: string) =>
  (
    app.directory.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status: string } | undefined
  )?.status;

const sessions = (app: App, userId: string) =>
  app.directory.sqlite.prepare("SELECT id FROM auth_session WHERE user_id = ?").all(userId).length;

/** Acme with Casey, an app Casey connected, and a directory no start of this version has checked. */
async function acmeWithCasey() {
  const acme = await setUp(createTestApp());
  const businessId = await acme.services.identity.businessId();
  const casey = await addCasey(acme);
  const connected = await connectApp(acme, casey);
  forgetCheck(acme);
  return { acme, businessId, casey, connected };
}

/** Jane, Acme's owner, is an admin of Globex too, with an app connected to Globex. */
async function janeInTwoBusinesses() {
  const acme = await setUp(createTestApp());
  const globex = await setUp(createSecondBusiness(acme), {
    ...TEST_OWNER,
    email: "sam@globex.example.com",
  });
  const globexId = globex.businessId!;
  const invited = await globex.request("POST", "/api/team-members", {
    firstName: "Jane",
    email: TEST_OWNER.email,
    role: "admin",
  });
  const jane = invited.json.data.userSourceId as string;
  acme.verifySignInEmail(TEST_OWNER.email);
  expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
  const connected = await connectApp(acme, jane, `${ORIGIN}/api/mcp/${globexId}`);
  forgetCheck(acme);
  return { acme, globex, globexId, jane, connected };
}

describe("people already inactive when the business starts on this version", () => {
  it.each(["Suspended", "Archived", "Deleted"] as const)(
    "%s: loses the access they had",
    async (status) => {
      const { acme, businessId, casey, connected } = await acmeWithCasey();
      setOldStatus(acme, casey, status);
      expect(membership(acme, casey, businessId)).toBe("active");

      const next = await restart(acme);
      expect(membership(next, casey, businessId)).toBe("inactive");
      expect(sessions(next, casey)).toBe(0);
      expect(await connected.refresh(next)).toBe(400);
    },
  );

  it("someone deleted who isn't on the team list any more loses it too", async () => {
    const { acme, businessId, casey } = await acmeWithCasey();
    setOldStatus(acme, casey, "Deleted");
    acme.sqlite.prepare("DELETE FROM memberships WHERE user_source_id = ?").run(casey);
    acme.sqlite
      .prepare(
        "UPDATE users SET raw_json = json_set(raw_json, '$.vis_state', 2) WHERE source_id = ?",
      )
      .run(casey);
    expect(membership(await restart(acme), casey, businessId)).toBe("inactive");
  });

  it("can't renew an app through another business either", async () => {
    const { acme, globex, globexId, jane, connected } = await janeInTwoBusinesses();
    setOldStatus(globex, jane, "Archived");
    await restart(globex);
    // Renewed at Acme, where Jane is active: only the directory knows about Globex there.
    expect(await connected.refresh(acme)).toBe(400);
    expect(membership(acme, jane, globexId)).toBe("inactive");
    // Jane's sign-in and Acme stay as they were.
    expect((await acme.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
    expect(membership(acme, jane, await acme.services.identity.businessId())).toBe("active");
  });

  it("leaves active and invited people alone", async () => {
    const { acme, businessId, casey, connected } = await acmeWithCasey();
    const invited = await acme.request("POST", "/api/team-members", {
      firstName: "Robin",
      email: "robin@example.com",
      role: "admin",
    });
    const token = new URL(invited.json.inviteUrl).searchParams.get("reset");

    const next = await restart(acme);
    expect(membership(next, casey, businessId)).toBe("active");
    expect(await connected.refresh(next)).toBe(200);
    next.setCookie("");
    const joined = await next.request("POST", "/api/auth/reset-password", {
      token,
      password: "Robin-password-42",
    });
    expect(joined.status).toBe(200);
  });

  it("someone deleted and invited again keeps the invitation", async () => {
    const { acme, casey } = await acmeWithCasey();
    expect((await acme.request("DELETE", `/api/team-members/${casey}`)).status).toBe(200);
    const again = await acme.request("POST", "/api/team-members", {
      firstName: "Casey",
      email: CASEY.email,
      role: "admin",
    });
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    expect(again.json.data.userSourceId).toBe(casey);
    forgetCheck(acme);

    const next = await restart(acme);
    next.setCookie("");
    const joined = await next.request("POST", "/api/auth/reset-password", {
      token: new URL(again.json.inviteUrl).searchParams.get("reset"),
      password: "Casey-new-password-42",
    });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    expect((await next.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
  });

  it("isn't undone by a session an older version left in the business", async () => {
    const { acme, businessId, casey } = await acmeWithCasey();
    // The business's own copy of the sign-in data, which an older version signs people in with.
    await acme.services.identity.mirrorForBackup();
    setOldStatus(acme, casey, "Archived");
    const next = await restart(acme);
    const { token } = createSession(next.sqlite, casey, "older version");
    const secret = next.directory.service.meta("better_auth_secret")!;
    const signature = createHmac("sha256", secret).update(token).digest("base64");
    next.setCookie(`freshbos_session=${encodeURIComponent(`${token}.${signature}`)}`);
    expect((await next.request("GET", "/api/resources/clients")).status).toBe(401);
    expect(membership(next, casey, businessId)).toBe("inactive");
    expect(sessions(next, casey)).toBe(0);
  });

  it("is done once: later starts don't send the list again", async () => {
    const { acme, casey } = await acmeWithCasey();
    setOldStatus(acme, casey, "Archived");
    const cut = vi.spyOn(acme.directory.service, "cutInactiveMembers");
    await restart(acme);
    await restart(acme);
    expect(cut).toHaveBeenCalledTimes(1);
  });

  it("a directory that fails doesn't stop the business, and the next start does it", async () => {
    const { acme, businessId, casey, connected } = await acmeWithCasey();
    setOldStatus(acme, casey, "Archived");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(acme.directory.service, "cutInactiveMembers").mockImplementationOnce(() => {
      throw new Error("Unknown directory method: cutInactiveMembers");
    });

    const failed = await restart(acme);
    expect(warned).toHaveBeenCalledWith(
      expect.stringContaining("inactive members"),
      "Unknown directory method: cutInactiveMembers",
    );
    expect((await failed.request("GET", "/api/team-members")).status).toBe(200);
    expect(membership(failed, casey, businessId)).toBe("active");

    const next = await restart(acme);
    expect(membership(next, casey, businessId)).toBe("inactive");
    expect(await connected.refresh(next)).toBe(400);
  });
});

describe("renewing a connected app for an inactive person", () => {
  it("is refused however the request spells its fields", async () => {
    const { acme, casey, connected } = await acmeWithCasey();
    setOldStatus(acme, casey, "Archived");
    const { refresh_token: token, ...rest } = connected.fields;
    const others = new URLSearchParams({ client_id: rest.client_id, resource: rest.resource });
    const form = `grant_type=refresh%5Ftoken&refresh%5Ftoken=${encodeURIComponent(token)}&${others}`;
    expect((await oauth(acme, "token", form)).status).toBe(400);
    const json = JSON.stringify(connected.fields).replaceAll(
      "refresh_token",
      String.raw`\u0072efresh_token`,
    );
    expect((await oauth(acme, "token", json, "application/json")).status).toBe(400);
  });
});

describe("restoring a backup", () => {
  /** The tables a backup of the team and its sign-in data holds. */
  const TABLES = ["users", "memberships", "auth_user", "auth_account", "auth_two_factor"];
  type Backup = Record<string, Array<Record<string, unknown>>>;
  async function backUp(app: App): Promise<Backup> {
    await app.services.identity.mirrorForBackup();
    return Object.fromEntries(
      TABLES.map((t) => [
        t,
        app.sqlite.prepare(`SELECT * FROM ${t}`).all() as Array<Record<string, unknown>>,
      ]),
    );
  }
  async function restore(app: App, backup: Backup) {
    for (const table of TABLES) app.sqlite.prepare(`DELETE FROM ${table}`).run();
    for (const table of TABLES)
      for (const row of backup[table]!) {
        const columns = Object.keys(row);
        app.sqlite
          .prepare(
            `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
          )
          .run(...columns.map((c) => row[c] as never));
      }
    await app.services.identity.afterRestore();
  }
  const setStatus = async (app: App, userId: string, status: "Active" | "Archived") => {
    const res = await app.request("PUT", `/api/team-members/${userId}`, { status });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  };
  const signIn = async (app: App) => {
    app.setCookie("");
    return (
      await app.request("POST", "/api/auth/login", {
        identifier: CASEY.email,
        password: CASEY.password,
      })
    ).status;
  };

  it("from before someone was archived lets them sign in again", async () => {
    const { acme, casey, businessId } = await acmeWithCasey();
    const backup = await backUp(acme);
    await setStatus(acme, casey, "Archived");
    expect(membership(acme, casey, businessId)).toBe("inactive");

    await restore(acme, backup);
    expect(membership(acme, casey, businessId)).toBe("active");
    expect(await signIn(acme)).toBe(200);
  });

  it("from before someone was archived, when they also belong to another business", async () => {
    const { acme, globex, globexId, jane } = await janeInTwoBusinesses();
    const backup = await backUp(globex);
    await setStatus(globex, jane, "Archived");
    expect(membership(acme, jane, globexId)).toBe("inactive");

    await restore(globex, backup);
    expect(membership(acme, jane, globexId)).toBe("active");
    // Their sign-in is Acme's too: the restore leaves it alone.
    expect((await acme.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
  });

  it("with someone archived in it takes their access away", async () => {
    const { acme, casey, businessId } = await acmeWithCasey();
    setOldStatus(acme, casey, "Archived");
    const backup = await backUp(acme);
    const owner = acme.sessionCookie(ownerId(acme));
    acme.setCookie(owner);
    await setStatus(acme, casey, "Active");
    expect(membership(acme, casey, businessId)).toBe("active");

    await restore(acme, backup);
    expect(membership(acme, casey, businessId)).toBe("inactive");
  });

  it("keeps the password of someone archived before and after, for when they're back", async () => {
    const { acme, casey } = await acmeWithCasey();
    await setStatus(acme, casey, "Archived");
    await restore(acme, await backUp(acme));
    // The restore signed the owner out.
    acme.setCookie(acme.sessionCookie(ownerId(acme)));
    await setStatus(acme, casey, "Active");
    expect(await signIn(acme)).toBe(200);
  });

  it("keeps the password and two-factor of someone archived before the backup and unarchived after it", async () => {
    const { acme, casey, businessId } = await acmeWithCasey();
    acme.directory.sqlite
      .prepare("UPDATE auth_user SET two_factor_enabled = 1 WHERE id = ?")
      .run(casey);
    acme.directory.sqlite
      .prepare(
        "INSERT INTO auth_two_factor (id, secret, backup_codes, user_id, verified) VALUES ('tf-casey', 'secret', '[]', ?, 1)",
      )
      .run(casey);
    await setStatus(acme, casey, "Archived");
    const backup = await backUp(acme);
    await setStatus(acme, casey, "Active");

    await restore(acme, backup);
    expect(membership(acme, casey, businessId)).toBe("inactive");
    expect(
      acme.directory.sqlite.prepare("SELECT 1 AS x FROM auth_account WHERE user_id = ?").get(casey),
    ).toEqual({ x: 1 });
    expect(
      acme.directory.sqlite
        .prepare("SELECT 1 AS x FROM auth_two_factor WHERE user_id = ?")
        .get(casey),
    ).toEqual({ x: 1 });
  });

  /** The backup on a new install, whose directory knows none of its people; signed in as the owner. */
  async function onNewInstall(backup: Backup): Promise<App> {
    const fresh = await setUp(createTestApp());
    await restore(fresh, backup);
    fresh.setCookie(fresh.sessionCookie(ownerId(fresh)));
    return fresh;
  }

  it("onto a new install keeps the password it has for someone archived in it", async () => {
    const { acme, casey } = await acmeWithCasey();
    setOldStatus(acme, casey, "Archived");
    const fresh = await onNewInstall(await backUp(acme));
    const businessId = await fresh.services.identity.businessId();
    expect(membership(fresh, casey, businessId)).toBe("inactive");
    const owner = fresh.getCookie();
    expect(await signIn(fresh)).toBe(403);

    fresh.setCookie(owner);
    await setStatus(fresh, casey, "Active");
    expect(membership(fresh, casey, businessId)).toBe("active");
    expect(await signIn(fresh)).toBe(200);
  });

  it("onto a new install without someone's two-factor secret doesn't ask them for a code", async () => {
    const { acme, casey } = await acmeWithCasey();
    acme.directory.sqlite
      .prepare("UPDATE auth_user SET two_factor_enabled = 1 WHERE id = ?")
      .run(casey);
    // The backup has their login, but neither their password nor their two-factor secret.
    await setStatus(acme, casey, "Archived");
    const fresh = await onNewInstall(await backUp(acme));
    await setStatus(fresh, casey, "Active");
    const { token } = await fresh.services.identity.createUserToken(casey, "reset");
    fresh.setCookie("");
    const reset = await fresh.request("POST", "/api/auth/reset-password", {
      token,
      password: CASEY.password,
    });
    expect(reset.status).toBe(200);
    expect(await signIn(fresh)).toBe(200);
    expect((await fresh.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
  });
});

function ownerId(app: App): string {
  return (
    app.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
      source_id: string;
    }
  ).source_id;
}
