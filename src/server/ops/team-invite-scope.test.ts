/**
 * Invites and team edits stay within what the person making them has, as in FreshBooks (an
 * inviter can't grant more than they have):
 * - A member limited by Client Access can't invite, or re-invite, someone who sees more clients,
 *   and an invite they leave on the team default is capped at their own access.
 * - Correcting an invitee's email cancels the link already sent to the old address.
 * - Non-owners can't delete anyone above their own level.
 * - Restoring an archived invite that was never accepted brings it back as Invited.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
let ada = "";
let adaId = "";
let c1 = "";
let c2 = "";

const call = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

const tokenOf = (inviteUrl: string) => new URL(inviteUrl).searchParams.get("reset") ?? "";

async function accept(inviteUrl: string) {
  t.setCookie("");
  const res = await t.request("POST", "/api/auth/reset-password", {
    token: tokenOf(inviteUrl),
    password: `pw-${crypto.randomUUID()}`,
  });
  return { status: res.status, cookie: t.getCookie() };
}

async function invite(cookie: string, body: Record<string, unknown>) {
  return call(cookie, "POST", "/api/team-members", { firstName: "Casey", ...body });
}

async function clientsSeenBy(cookie: string): Promise<string[]> {
  const res = await call(cookie, "GET", "/api/resources/clients");
  expect(res.status).toBe(200);
  return (res.json.data as Array<{ sourceId: string }>).map((c) => c.sourceId).sort();
}

async function memberByEmail(email: string) {
  const list = (await call(owner, "GET", "/api/team-members")).json.data as Array<{
    email: string;
    status: string;
    sourceId: string;
    clientAccess: unknown;
  }>;
  return list.find((m) => m.email === email)!;
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  c1 = (await call(owner, "POST", "/api/resources/clients", { organization: "Example Customer" }))
    .json.data.sourceId;
  c2 = (await call(owner, "POST", "/api/resources/clients", { organization: "Other Customer" }))
    .json.data.sourceId;
  const res = await invite(owner, {
    lastName: "Admin",
    email: "ada@example.com",
    role: "admin",
    clientAccess: { mode: "specific", clientIds: [c1] },
  });
  expect(res.status).toBe(201);
  adaId = res.json.data.sourceId;
  ada = (await accept(res.json.inviteUrl)).cookie;
  expect(await clientsSeenBy(ada)).toEqual([c1]);
});

afterAll(() => t?.close());

describe("a member limited by Client Access", () => {
  it("can't invite someone who sees more clients than they do", async () => {
    for (const clientAccess of [
      { mode: "all", clientIds: [] },
      { mode: "all", clientIds: [c2] },
      { mode: "specific", clientIds: [c1, c2] },
    ]) {
      const res = await invite(ada, {
        email: `wide-${clientAccess.mode}-${clientAccess.clientIds.length}@example.com`,
        role: "admin",
        clientAccess,
      });
      expect(res.status, JSON.stringify(clientAccess)).toBe(403);
    }
    const ok = await invite(ada, {
      email: "narrow@example.com",
      role: "manager",
      clientAccess: { mode: "specific", clientIds: [c1] },
    });
    expect(ok.status).toBe(201);
    expect(ok.json.data.clientAccess).toEqual({ mode: "specific", clientIds: [c1] });
  });

  it("an invite they leave on the team default is capped at their own access", async () => {
    const res = await invite(ada, { email: "default@example.com", role: "manager" });
    expect(res.status).toBe(201);
    const { status, cookie } = await accept(res.json.inviteUrl);
    expect(status).toBe(200);
    expect(await clientsSeenBy(cookie)).toEqual([c1]);
  });

  it("the cap meets the team default when both limit clients", async () => {
    await call(owner, "PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "all", clientIds: [c1] },
    });
    try {
      const res = await invite(ada, { email: "both@example.com", role: "manager" });
      expect(res.status).toBe(201);
      const { cookie } = await accept(res.json.inviteUrl);
      expect(await clientsSeenBy(cookie)).toEqual([]);
    } finally {
      await call(owner, "PUT", "/api/settings/team", {
        defaultClientAccess: { mode: "all", clientIds: [] },
      });
    }
  });

  it("can't re-invite a pending member who sees more clients", async () => {
    const amy = await invite(owner, { email: "amy@example.com", role: "admin" });
    expect(amy.status).toBe(201);
    const res = await call(ada, "POST", `/api/team-members/${amy.json.data.sourceId}/invite`, {});
    expect(res.status).toBe(403);
    expect(res.json.inviteUrl).toBeUndefined();
    // The owner still can.
    const byOwner = await call(
      owner,
      "POST",
      `/api/team-members/${amy.json.data.sourceId}/invite`,
      {},
    );
    expect(byOwner.status).toBe(200);
  });

  it("can't bring back a deleted member who saw more clients", async () => {
    const gone = await invite(owner, { email: "gone@example.com", role: "manager" });
    expect(gone.status).toBe(201);
    expect(
      (await call(owner, "DELETE", `/api/team-members/${gone.json.data.sourceId}`)).status,
    ).toBe(200);
    const res = await invite(ada, { email: "gone@example.com", role: "manager" });
    expect(res.status).toBe(403);
    // Passing an explicit narrower clientAccess does not bypass the check either.
    const explicit = await invite(ada, {
      email: "gone@example.com",
      role: "manager",
      clientAccess: { mode: "specific", clientIds: [c1] },
    });
    expect(explicit.status).toBe(403);
  });

  it("resets a deleted member's Client Access to Default Client Access on re-invite", async () => {
    const bob = await invite(owner, {
      email: "bob-reinvite@example.com",
      role: "manager",
      clientAccess: { mode: "all", clientIds: [] },
    });
    expect(bob.status).toBe(201);
    expect((await accept(bob.json.inviteUrl)).status).toBe(200);
    expect(
      (await call(owner, "DELETE", `/api/team-members/${bob.json.data.sourceId}`)).status,
    ).toBe(200);

    await call(owner, "PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "specific", clientIds: [c1] },
    });
    try {
      const revived = await invite(owner, {
        email: "bob-reinvite@example.com",
        role: "manager",
      });
      expect(revived.status).toBe(201);
      expect(revived.json.data.clientAccess).toEqual({ mode: "specific", clientIds: [c1] });
      const { status, cookie } = await accept(revived.json.inviteUrl);
      expect(status).toBe(200);
      expect(await clientsSeenBy(cookie)).toEqual([c1]);
    } finally {
      await call(owner, "PUT", "/api/settings/team", {
        defaultClientAccess: { mode: "all", clientIds: [] },
      });
    }
  });

  it("caps a re-invited deleted member at the intersection of Default Client Access and inviter scope", async () => {
    const scoped = await invite(ada, {
      email: "scoped-reinvite@example.com",
      role: "manager",
      clientAccess: { mode: "specific", clientIds: [c1] },
    });
    expect(scoped.status).toBe(201);
    expect(
      (await call(owner, "DELETE", `/api/team-members/${scoped.json.data.sourceId}`)).status,
    ).toBe(200);

    await call(owner, "PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "all", clientIds: [c1] },
    });
    try {
      const revived = await invite(ada, {
        email: "scoped-reinvite@example.com",
        role: "manager",
      });
      expect(revived.status).toBe(201);
      expect(revived.json.data.clientAccess).toEqual({ mode: "specific", clientIds: [] });
      const { status, cookie } = await accept(revived.json.inviteUrl);
      expect(status).toBe(200);
      expect(await clientsSeenBy(cookie)).toEqual([]);
    } finally {
      await call(owner, "PUT", "/api/settings/team", {
        defaultClientAccess: { mode: "all", clientIds: [] },
      });
    }
  });

  it("a re-invited deleted member gets the team default as it stands when they accept", async () => {
    // Ada's first invite is capped at her own clients; the owner's re-invite isn't.
    const first = await invite(ada, { email: "dana-reinvite@example.com", role: "manager" });
    expect(first.status).toBe(201);
    const memberPath = `/api/team-members/${first.json.data.sourceId}`;
    expect((await call(owner, "DELETE", memberPath)).status).toBe(200);
    const setDefault = (mode: string, clientIds: string[]) =>
      call(owner, "PUT", "/api/settings/team", { defaultClientAccess: { mode, clientIds } });
    try {
      await setDefault("specific", [c1]);
      const revived = await invite(owner, { email: "dana-reinvite@example.com", role: "manager" });
      expect(revived.status).toBe(201);
      await setDefault("specific", [c2]);
      const { status, cookie } = await accept(revived.json.inviteUrl);
      expect(status).toBe(200);
      expect(await clientsSeenBy(cookie)).toEqual([c2]);

      // Once they've joined, a new default is for new invites only.
      await setDefault("specific", [c1]);
      expect(await clientsSeenBy(cookie)).toEqual([c2]);

      // Clients chosen on a re-invite stay as chosen.
      expect((await call(owner, "DELETE", memberPath)).status).toBe(200);
      const chosen = await invite(owner, {
        email: "dana-reinvite@example.com",
        role: "manager",
        clientAccess: { mode: "specific", clientIds: [c2] },
      });
      expect(chosen.status).toBe(201);
      expect(await clientsSeenBy((await accept(chosen.json.inviteUrl)).cookie)).toEqual([c2]);
    } finally {
      await setDefault("all", []);
    }
  });

  it("a deleted former owner can be invited again in a lower role with chosen clients", async () => {
    const former = await invite(owner, { email: "former-owner@example.com", role: "owner" });
    expect(former.status).toBe(201);
    expect((await accept(former.json.inviteUrl)).status).toBe(200);
    const memberPath = `/api/team-members/${former.json.data.sourceId}`;
    expect((await call(owner, "DELETE", memberPath)).status).toBe(200);

    const chosen = { mode: "specific", clientIds: [c1] };
    const asOwner = await invite(owner, {
      email: "former-owner@example.com",
      role: "owner",
      clientAccess: chosen,
    });
    expect(asOwner.status).toBe(403);
    expect(asOwner.json.error).toBe("Owners always see every client");

    const asManager = await invite(owner, {
      email: "former-owner@example.com",
      role: "manager",
      clientAccess: chosen,
    });
    expect(asManager.status, JSON.stringify(asManager.json)).toBe(201);
    const { status, cookie } = await accept(asManager.json.inviteUrl);
    expect(status).toBe(200);
    expect(await clientsSeenBy(cookie)).toEqual([c1]);
  });

  it("refuses re-inviting a deleted member whose prior role was higher than the inviter's", async () => {
    const senior = await invite(owner, { email: "senior-deleted@example.com", role: "admin" });
    expect(senior.status).toBe(201);
    expect(
      (await call(owner, "DELETE", `/api/team-members/${senior.json.data.sourceId}`)).status,
    ).toBe(200);

    const mgr = await invite(owner, { email: "mgr-inviter@example.com", role: "manager" });
    expect(mgr.status).toBe(201);
    const mgrCookie = (await accept(mgr.json.inviteUrl)).cookie;
    expect(
      (
        await call(owner, "POST", `/api/team-members/${mgr.json.data.sourceId}/permissions`, {
          customPermissions: { capabilities: { canInviteTeamMembers: true } },
        })
      ).status,
    ).toBe(200);

    const attempt = await invite(mgrCookie, {
      email: "senior-deleted@example.com",
      role: "employee",
    });
    expect(attempt.status).toBe(403);
  });
});

describe("correcting an invitee's email", () => {
  it("cancels the link sent to the old address", async () => {
    const res = await invite(owner, { email: "hana-typo@example.com", role: "admin" });
    expect(res.status).toBe(201);
    const oldToken = tokenOf(res.json.inviteUrl);
    t.setCookie("");
    expect(
      (await t.request("GET", `/api/auth/reset-password?token=${encodeURIComponent(oldToken)}`))
        .status,
    ).toBe(200);
    const fixed = await call(owner, "PUT", `/api/team-members/${res.json.data.sourceId}`, {
      email: "hana@example.com",
    });
    expect(fixed.status).toBe(200);
    t.setCookie("");
    expect(
      (await t.request("GET", `/api/auth/reset-password?token=${encodeURIComponent(oldToken)}`))
        .status,
    ).toBe(400);
    expect((await accept(res.json.inviteUrl)).status).toBe(400);
    // A fresh invite to the corrected address works.
    const again = await call(
      owner,
      "POST",
      `/api/team-members/${res.json.data.sourceId}/invite`,
      {},
    );
    expect(again.status).toBe(200);
    expect((await accept(again.json.inviteUrl)).status).toBe(200);
  });

  it("saving the same email keeps the link", async () => {
    const res = await invite(owner, { email: "same@example.com", role: "employee" });
    const saved = await call(owner, "PUT", `/api/team-members/${res.json.data.sourceId}`, {
      email: "Same@example.com",
      phone: "555-0100",
    });
    expect(saved.status).toBe(200);
    expect((await accept(res.json.inviteUrl)).status).toBe(200);
  });
});

describe("deleting a team member", () => {
  it("non-owners can't delete anyone above their own level", async () => {
    const max = await invite(owner, { email: "max@example.com", role: "manager" });
    expect(max.status).toBe(201);
    const maxCookie = (await accept(max.json.inviteUrl)).cookie;
    const perms = await call(
      owner,
      "POST",
      `/api/team-members/${max.json.data.sourceId}/permissions`,
      {
        customPermissions: {
          capabilities: {
            canDeleteTeamMembers: true,
            canDeleteRecords: true,
            canInviteTeamMembers: true,
          },
        },
      },
    );
    expect(perms.status).toBe(200);
    const res = await call(maxCookie, "DELETE", `/api/team-members/${adaId}`);
    expect(res.status).toBe(403);
    expect((await memberByEmail("ada@example.com")).status).toBe("Active");
    // Someone at or below their level they can still delete.
    const low = await invite(owner, { email: "low@example.com", role: "employee" });
    expect(
      (await call(maxCookie, "DELETE", `/api/team-members/${low.json.data.sourceId}`)).status,
    ).toBe(200);
  });
});

describe("restoring an archived invite", () => {
  it("brings it back as Invited, so the default Client Access still applies", async () => {
    await call(owner, "PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "specific", clientIds: [c1] },
    });
    try {
      const res = await invite(owner, { email: "yan@example.com", role: "manager" });
      expect(res.status).toBe(201);
      const id = res.json.data.sourceId;
      expect(
        (
          await call(owner, "PUT", `/api/team-members/${id}`, {
            status: "Archived",
            visibilityState: 1,
          })
        ).status,
      ).toBe(200);
      const restored = await call(owner, "PUT", `/api/team-members/${id}`, {
        status: "Active",
        visibilityState: 0,
      });
      expect(restored.status).toBe(200);
      expect(restored.json.data.status).toBe("Invited");
      const again = await call(owner, "POST", `/api/team-members/${id}/invite`, {});
      expect(again.status).toBe(200);
      const { cookie } = await accept(again.json.inviteUrl);
      expect(await clientsSeenBy(cookie)).toEqual([c1]);
    } finally {
      await call(owner, "PUT", "/api/settings/team", {
        defaultClientAccess: { mode: "all", clientIds: [] },
      });
    }
  });

  it("an accepted member restores as Active", async () => {
    const id = (await memberByEmail("max@example.com")).sourceId;
    await call(owner, "PUT", `/api/team-members/${id}`, { status: "Archived", visibilityState: 1 });
    const restored = await call(owner, "PUT", `/api/team-members/${id}`, {
      status: "Active",
      visibilityState: 0,
    });
    expect(restored.json.data.status).toBe("Active");
  });
});
