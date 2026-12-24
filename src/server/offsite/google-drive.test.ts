/**
 * Google Drive off-site backups (#939): OAuth start/callback security (owner-only, fresh auth,
 * CSRF state bound to user/session/business, encrypted refresh token), token refresh and
 * `invalid_grant` failure handling, 256 KiB-aligned resumable uploads, incremental file copies,
 * retention, orphaned file pruning, and full database + R2 file restore round-trip.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { listNotificationEmails } from "../notifications/notification-emails";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { decryptBytes } from "./encryption";
import {
  alignDriveChunkBytes,
  createGoogleDriveClient,
  DRIVE_CHUNK_GRANULARITY,
  GOOGLE_DRIVE_SCOPE,
} from "./google-drive";
import { offsiteRestorePendingAt, runOffsiteRestoreStep } from "./restore";
import { offsiteBackupPendingAt, runOffsiteBackupStep } from "./run";
import { FILES_PER_RUN, OFFSITE_SUBREQUEST_BUDGET } from "./subrequests";
import {
  listCopiedKeys,
  readOffsiteConfig,
  readOffsiteRestoreJob,
  readOffsiteRestoreStatus,
  readOffsiteState,
} from "./store";

type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
});

const PASS = "a long backup passphrase for drive";
const GOOGLE_ENV = {
  vars: {
    GOOGLE_CLIENT_ID: "google-test-client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "google-test-client-secret",
    SETTINGS_ENCRYPTION_KEY: "k".repeat(40),
  },
};

const FOLDER_MIME = "application/vnd.google-apps.folder";

type FakeDriveItem = {
  id: string;
  name: string;
  mimeType: string;
  parentId: string;
  content: Uint8Array;
};

type FakeUploadSession = {
  fileId: string | null;
  name: string;
  parentId: string;
  chunks: Uint8Array[];
  received: number;
};

/**
 * In-memory fake of Google OAuth (`oauth2.googleapis.com`) and Google Drive v3 API
 * (`www.googleapis.com/drive/v3` + `/upload/drive/v3`), enforcing bearer tokens, `drive.file`
 * folder hierarchy, and 256 KiB resumable upload rules.
 */
function fakeGoogleDrive() {
  let nextId = 1;
  const items = new Map<string, FakeDriveItem>();
  const sessions = new Map<string, FakeUploadSession>();
  const calls: string[] = [];
  const uploadedChunkSizes: number[] = [];

  const state = {
    validAccessToken: "ya29.initial-access",
    validRefreshToken: "1//refresh-token-initial",
    accountEmail: "owner@example.com",
    tokenRefreshCount: 0,
    invalidGrant: false,
    force401Once: false,
    redirectNext: false,
    badUploadLocation: false,
    omitRefreshTokenOnExchange: false,
    resumableCompleted: 0,
    tokenEndpointCalls: 0,
  };

  function unescapeQuery(s: string): string {
    return s.replaceAll(String.raw`\'`, "'").replaceAll(String.raw`\\`, "\\");
  }

  function filterByQuery(q: string): FakeDriveItem[] {
    const parentMatch = /'((?:\\.|[^'])*)' in parents/.exec(q);
    const nameMatch = /name = '((?:\\.|[^'])*)'/.exec(q);
    const isFolder = q.includes(`mimeType = '${FOLDER_MIME}'`);
    const notFolder = q.includes(`mimeType != '${FOLDER_MIME}'`);
    const parentId = parentMatch ? unescapeQuery(parentMatch[1]!) : null;
    const name = nameMatch ? unescapeQuery(nameMatch[1]!) : null;
    return [...items.values()].filter((item) => {
      if (parentId !== null && item.parentId !== parentId) return false;
      if (name !== null && item.name !== name) return false;
      if (isFolder && item.mimeType !== FOLDER_MIME) return false;
      if (notFolder && item.mimeType === FOLDER_MIME) return false;
      return true;
    });
  }

  function deleteTree(id: string): void {
    items.delete(id);
    const childIds = Array.from(items.values())
      .filter((child) => child.parentId === id)
      .map((child) => child.id);
    for (const childId of childIds) {
      deleteTree(childId);
    }
  }

  function pathOf(item: FakeDriveItem): string {
    const parts = [item.name];
    let cur = item.parentId;
    while (cur && cur !== "root") {
      const parent = items.get(cur);
      if (!parent) break;
      parts.unshift(parent.name);
      cur = parent.parentId;
    }
    return parts.join("/");
  }

  function allFilePaths(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const item of items.values()) {
      if (item.mimeType !== FOLDER_MIME) out.set(pathOf(item), item.content);
    }
    return out;
  }

  const fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);

    if (url.host === "cloudflare-dns.com") {
      return Response.json({ Status: 0, Answer: [{ type: 1, data: "142.250.80.10" }] });
    }

    if (state.redirectNext) {
      state.redirectNext = false;
      return new Response(null, {
        status: 302,
        headers: { location: "https://elsewhere.example/steal" },
      });
    }

    // OAuth token endpoint
    if (url.host === "oauth2.googleapis.com" && url.pathname === "/token") {
      state.tokenEndpointCalls++;
      calls.push(`POST /token`);
      const params = new URLSearchParams(String(init.body ?? ""));
      expect(params.get("client_id")).toBe(GOOGLE_ENV.vars.GOOGLE_CLIENT_ID);
      expect(params.get("client_secret")).toBe(GOOGLE_ENV.vars.GOOGLE_CLIENT_SECRET);
      const grantType = params.get("grant_type");
      if (grantType === "authorization_code") {
        if (params.get("code") === "bad-code") {
          return Response.json(
            { error: "invalid_grant", error_description: "Malformed auth code" },
            { status: 400 },
          );
        }
        state.validAccessToken = `ya29.code-${state.tokenEndpointCalls}`;
        return Response.json({
          access_token: state.validAccessToken,
          expires_in: 3600,
          token_type: "Bearer",
          ...(state.omitRefreshTokenOnExchange ? {} : { refresh_token: state.validRefreshToken }),
        });
      }
      if (grantType === "refresh_token") {
        if (state.invalidGrant || params.get("refresh_token") !== state.validRefreshToken) {
          return Response.json(
            { error: "invalid_grant", error_description: "Token has been expired or revoked." },
            { status: 400 },
          );
        }
        state.tokenRefreshCount++;
        state.validAccessToken = `ya29.refreshed-${state.tokenRefreshCount}`;
        return Response.json({
          access_token: state.validAccessToken,
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }

    // Resumable upload chunk PUT / abort DELETE (session URI carries session id, no auth header needed)
    if (url.host === "www.googleapis.com" && url.pathname.startsWith("/upload/session/")) {
      const sessionId = url.pathname.slice("/upload/session/".length);
      const session = sessions.get(sessionId);
      if (!session) return new Response("Not found", { status: 404 });
      if (method === "DELETE") {
        sessions.delete(sessionId);
        return new Response(null, { status: 499 });
      }
      if (method === "PUT") {
        const chunk = init.body ? new Uint8Array(init.body as ArrayBuffer) : new Uint8Array();
        const range = headers.get("content-range") ?? "";
        const m = /^bytes (\d+)-(\d+)\/(\*|\d+)$/.exec(range);
        const zeroFinal = /^bytes \*\/0$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = Number(m[2]);
          const total = m[3] === "*" ? null : Number(m[3]);
          expect(start).toBe(session.received);
          expect(end - start + 1).toBe(chunk.byteLength);
          if (total === null) {
            // Google Drive requires intermediate chunks to be multiples of 256 KiB!
            expect(chunk.byteLength % DRIVE_CHUNK_GRANULARITY).toBe(0);
            expect(chunk.byteLength).toBeGreaterThan(0);
          }
          uploadedChunkSizes.push(chunk.byteLength);
          session.chunks.push(new Uint8Array(chunk));
          session.received += chunk.byteLength;
          if (total === null) {
            return new Response(null, {
              status: 308,
              headers: { range: `bytes=0-${session.received - 1}` },
            });
          }
          expect(session.received).toBe(total);
        } else if (zeroFinal) {
          expect(chunk.byteLength).toBe(0);
          expect(session.received).toBe(0);
        } else {
          return new Response("Bad Content-Range", { status: 400 });
        }
        const combined = new Uint8Array(session.received);
        let at = 0;
        for (const c of session.chunks) {
          combined.set(c, at);
          at += c.byteLength;
        }
        let id = session.fileId;
        if (id && items.has(id)) {
          const existing = items.get(id)!;
          existing.content = combined;
          existing.name = session.name;
        } else {
          id = `file-${nextId++}`;
          items.set(id, {
            id,
            name: session.name,
            mimeType: "application/octet-stream",
            parentId: session.parentId,
            content: combined,
          });
        }
        sessions.delete(sessionId);
        state.resumableCompleted++;
        return Response.json({ id, name: session.name });
      }
    }

    // Authenticated Drive API calls
    const auth = headers.get("authorization");
    if (state.force401Once) {
      state.force401Once = false;
      return Response.json(
        { error: { code: 401, message: "Invalid Credentials", errors: [{ reason: "authError" }] } },
        { status: 401 },
      );
    }
    if (auth !== `Bearer ${state.validAccessToken}`) {
      return Response.json(
        { error: { code: 401, message: "Unauthorized", errors: [{ reason: "authError" }] } },
        { status: 401 },
      );
    }

    // About endpoint
    if (url.pathname === "/drive/v3/about" && method === "GET") {
      calls.push("GET /drive/v3/about");
      return Response.json({ user: { emailAddress: state.accountEmail } });
    }

    // Resumable upload initiation (POST new / PATCH existing)
    if (
      url.pathname.startsWith("/upload/drive/v3/files") &&
      url.searchParams.get("uploadType") === "resumable"
    ) {
      const meta = JSON.parse(String(init.body ?? "{}")) as { name?: string; parents?: string[] };
      const existingId =
        method === "PATCH"
          ? decodeURIComponent(url.pathname.slice("/upload/drive/v3/files/".length))
          : null;
      const existing = existingId ? items.get(existingId) : null;
      const sessionId = `sess-${nextId++}`;
      sessions.set(sessionId, {
        fileId: existing?.id ?? null,
        name: meta.name ?? existing?.name ?? "unnamed",
        parentId: existing?.parentId ?? meta.parents?.[0] ?? "root",
        chunks: [],
        received: 0,
      });
      calls.push(`${method} ${url.pathname}?uploadType=resumable`);
      const location = state.badUploadLocation
        ? "https://evil.example/upload/session/x"
        : `https://www.googleapis.com/upload/session/${sessionId}`;
      return new Response(null, { status: 200, headers: { location } });
    }

    // List files/folders
    if (url.pathname === "/drive/v3/files" && method === "GET") {
      calls.push("GET /drive/v3/files");
      const q = url.searchParams.get("q") ?? "";
      const matched = filterByQuery(q).map((f) => ({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
      }));
      return Response.json({ files: matched });
    }

    // Create folder
    if (url.pathname === "/drive/v3/files" && method === "POST") {
      calls.push("POST /drive/v3/files");
      const body = JSON.parse(String(init.body ?? "{}")) as {
        name: string;
        mimeType: string;
        parents?: string[];
      };
      const id = `folder-${nextId++}`;
      items.set(id, {
        id,
        name: body.name,
        mimeType: body.mimeType,
        parentId: body.parents?.[0] ?? "root",
        content: new Uint8Array(),
      });
      return Response.json({ id, name: body.name });
    }

    // Download or delete file/folder by id
    if (url.pathname.startsWith("/drive/v3/files/")) {
      const id = decodeURIComponent(url.pathname.slice("/drive/v3/files/".length));
      const item = items.get(id);
      if (method === "GET" && url.searchParams.get("alt") === "media") {
        calls.push(`GET /drive/v3/files/${id}?alt=media`);
        if (!item) {
          return Response.json(
            { error: { code: 404, message: "File not found", errors: [{ reason: "notFound" }] } },
            { status: 404 },
          );
        }
        return new Response(new Uint8Array(item.content));
      }
      if (method === "DELETE") {
        calls.push(`DELETE /drive/v3/files/${id}`);
        if (!item) {
          return Response.json(
            { error: { code: 404, message: "File not found", errors: [{ reason: "notFound" }] } },
            { status: 404 },
          );
        }
        deleteTree(id);
        return new Response(null, { status: 204 });
      }
    }

    return Response.json({ error: { code: 404, message: "Unknown path" } }, { status: 404 });
  };

  return { items, sessions, calls, uploadedChunkSizes, state, fetch, allFilePaths };
}

async function setUp(
  drive: ReturnType<typeof fakeGoogleDrive>,
  envOverrides: Partial<Parameters<typeof createTestApp>[0]> = GOOGLE_ENV,
) {
  const t = createTestApp(envOverrides, { fetch: drive.fetch });
  apps.push(t);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

/** Runs the full OAuth connect -> callback flow for an authenticated owner. */
async function connectGoogleDrive(
  t: TestApp,
  options: { folderName?: string; cookie?: string; businessHeader?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.businessHeader) headers["X-Freshbos-Business"] = options.businessHeader;

  const start = await t.request(
    "POST",
    "/api/backups/offsite/google/connect",
    {
      password: TEST_OWNER.password,
      ...(options.folderName ? { folderName: options.folderName } : {}),
    },
    headers,
  );
  expect(start.status).toBe(200);
  const authUrl = new URL(start.json.authorizeUrl as string);
  expect(authUrl.searchParams.get("scope")).toBe(GOOGLE_DRIVE_SCOPE);
  expect(authUrl.searchParams.get("access_type")).toBe("offline");
  expect(authUrl.searchParams.get("prompt")).toBe("consent");
  const state = authUrl.searchParams.get("state")!;
  expect(state).toBeTruthy();

  const cb = await t.request(
    "GET",
    `/api/backups/offsite/google/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
    undefined,
    options.cookie ? { Cookie: options.cookie } : undefined,
  );
  return { start, cb, state, authUrl };
}

async function addStoredFile(t: TestApp, key: string, bytes: Uint8Array) {
  await t.backend.services.storage.put(key, bytes, "application/pdf");
  t.sqlite
    .prepare(
      "INSERT INTO files (source_id, local_path, byte_length, storage_status, raw_json) VALUES (?, ?, ?, 'stored', '{}')",
    )
    .run(`file-${key}`, key, bytes.byteLength);
}

describe("Google Drive OAuth flow and security", () => {
  it("reports unconfigured when GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are absent", async () => {
    const drive = fakeGoogleDrive();
    const t = await setUp(drive, { vars: { SETTINGS_ENCRYPTION_KEY: "k".repeat(40) } });

    const status = await t.request("GET", "/api/backups/offsite");
    expect(status.status).toBe(200);
    expect(status.json.googleOAuthConfigured).toBe(false);
    expect(status.json.googleRedirectUri).toBe(
      "https://books.example.com/api/backups/offsite/google/callback",
    );

    const connect = await t.request("POST", "/api/backups/offsite/google/connect", {
      password: TEST_OWNER.password,
    });
    expect(connect.status).toBe(503);
    expect(connect.json.error).toMatch(/GOOGLE_CLIENT_ID/);
  });

  it("requires fresh password auth and owner role to connect or disconnect", async () => {
    const drive = fakeGoogleDrive();
    const t = await setUp(drive);

    // Wrong password on connect
    const badPw = await t.request("POST", "/api/backups/offsite/google/connect", {
      password: "wrong-password-123",
    });
    expect(badPw.status).toBe(403);

    // Non-owner (admin) is refused
    const ownerCookie = t.getCookie();
    const invite = await t.request("POST", "/api/team-members", {
      email: "admin@example.com",
      firstName: "Alex",
      lastName: "Admin",
      role: "admin",
    });
    expect(invite.status).toBe(201);
    const resetToken = new URL(invite.json.inviteUrl as string).searchParams.get("reset");
    t.setCookie("");
    const accept = await t.request("POST", "/api/auth/reset-password", {
      token: resetToken,
      password: "AdminPassword123!",
    });
    expect(accept.status).toBe(200);
    const adminCookie = t.getCookie();
    t.setCookie(ownerCookie);

    const adminConnect = await t.request(
      "POST",
      "/api/backups/offsite/google/connect",
      { password: "AdminPassword123!" },
      { Cookie: adminCookie },
    );
    expect(adminConnect.status).toBe(403);

    const adminDisconnect = await t.request(
      "POST",
      "/api/backups/offsite/google/disconnect",
      { password: "AdminPassword123!" },
      { Cookie: adminCookie },
    );
    expect(adminDisconnect.status).toBe(403);
  });

  it("enforces CSRF state validation, single-use replay prevention, and encrypted refresh token storage", async () => {
    const drive = fakeGoogleDrive();
    const t = await setUp(drive);

    // Forged state never reaches Google token endpoint
    const forged = await t.request(
      "GET",
      "/api/backups/offsite/google/callback?code=abc&state=primary.forged-state",
    );
    expect(forged.status).toBe(303);
    expect(forged.headers.get("location")).toMatch(/google_error=/);
    expect(drive.state.tokenEndpointCalls).toBe(0);

    // Valid connect + callback
    const { cb, state } = await connectGoogleDrive(t, { folderName: "Acme Drive Backups" });
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe("/settings/backups?google=connected");
    expect(drive.state.tokenEndpointCalls).toBe(1);

    // Replaying the same state is rejected without calling Google again
    const replay = await t.request(
      "GET",
      `/api/backups/offsite/google/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
    );
    expect(replay.status).toBe(303);
    expect(replay.headers.get("location")).toMatch(/google_error=/);
    expect(drive.state.tokenEndpointCalls).toBe(1);

    // Refresh token is sealed in SQLite and redacted from GET /api/backups/offsite
    const rawRow = t.sqlite
      .prepare(
        "SELECT google_refresh_token, google_folder_name, google_account_email FROM offsite_backup_config WHERE id = 1",
      )
      .get() as {
      google_refresh_token: string;
      google_folder_name: string;
      google_account_email: string;
    };
    expect(rawRow.google_refresh_token).toMatch(/^enc:v1:/);
    expect(rawRow.google_refresh_token).not.toContain(drive.state.validRefreshToken);
    expect(rawRow.google_folder_name).toBe("Acme Drive Backups");
    expect(rawRow.google_account_email).toBe("owner@example.com");

    const status = await t.request("GET", "/api/backups/offsite");
    expect(status.status).toBe(200);
    expect(status.json.config.provider).toBe("google_drive");
    expect(status.json.config.googleConnected).toBe(true);
    expect(status.json.config.googleFolderName).toBe("Acme Drive Backups");
    expect(status.json.config.googleAccountEmail).toBe("owner@example.com");
    expect(status.json.config.googleRefreshToken).toBeUndefined();
    expect(JSON.stringify(status.json)).not.toContain(drive.state.validRefreshToken);

    // access_denied returns a clean error without hitting token endpoint
    const start2 = await t.request("POST", "/api/backups/offsite/google/connect", {
      password: TEST_OWNER.password,
    });
    const state2 = new URL(start2.json.authorizeUrl as string).searchParams.get("state")!;
    const denied = await t.request(
      "GET",
      `/api/backups/offsite/google/callback?error=access_denied&state=${encodeURIComponent(state2)}`,
    );
    expect(denied.status).toBe(303);
    expect(
      new URL(denied.headers.get("location")!, "https://books.example.com").searchParams.get(
        "google_error",
      ),
    ).toBe("Google Drive access was not granted.");
    expect(drive.state.tokenEndpointCalls).toBe(1);
  });

  it("routes multi-business OAuth callbacks to the business carried in state", async () => {
    const drive = fakeGoogleDrive();
    const t1 = await setUp(drive);
    const created = await t1.request("POST", "/api/businesses", {
      name: "Second Studio",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
    });
    expect(created.status).toBe(201);
    const businessId = created.json.businessId as string;

    // Connect Google Drive on Business #2 (state carries biz_<id>.)
    // Note: callback is sent WITHOUT X-Freshbos-Business header to verify `state` alone routes it!
    const { cb, state } = await connectGoogleDrive(t1, {
      folderName: "Second Studio Backups",
      businessHeader: businessId,
    });
    expect(state.startsWith(`${businessId}.`)).toBe(true);
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe("/settings/backups?google=connected");
    expect(cb.headers.get("set-cookie")).toContain(`bosbooks_business=${businessId}`);

    // Business #2 is connected; Business #1 is untouched!
    const secondBackend = t1.world.backends.get(`business:${businessId}`)!;
    expect(readOffsiteConfig(secondBackend.services.sqlite)?.googleFolderName).toBe(
      "Second Studio Backups",
    );
    expect(readOffsiteConfig(secondBackend.services.sqlite)?.googleRefreshTokenSet).toBe(true);
    expect(readOffsiteConfig(t1.sqlite)).toBeNull();
  });

  it("creates a BosBooks Backups folder by default on a new connection", async () => {
    const drive = fakeGoogleDrive();
    const t = await setUp(drive);
    const { cb } = await connectGoogleDrive(t);
    expect(cb.status).toBe(303);

    const folders = [...drive.items.values()].filter((i) => i.mimeType === FOLDER_MIME);
    expect(folders.map((f) => f.name)).toEqual(["BosBooks Backups"]);
    expect(readOffsiteConfig(t.sqlite)?.googleFolderName).toBe("BosBooks Backups");
    expect(readOffsiteConfig(t.sqlite)?.googleFolderId).toBe(folders[0]!.id);
  });

  it("keeps using an existing Freshbos Backups folder when reconnecting with the default name", async () => {
    const drive = fakeGoogleDrive();
    drive.items.set("legacy-folder", {
      id: "legacy-folder",
      name: "Freshbos Backups",
      mimeType: FOLDER_MIME,
      parentId: "root",
      content: new Uint8Array(),
    });
    const t = await setUp(drive);
    const { cb } = await connectGoogleDrive(t);
    expect(cb.status).toBe(303);

    const folders = [...drive.items.values()].filter((i) => i.mimeType === FOLDER_MIME);
    expect(folders.map((f) => f.name)).toEqual(["Freshbos Backups"]);
    expect(readOffsiteConfig(t.sqlite)?.googleFolderId).toBe("legacy-folder");
    expect(readOffsiteConfig(t.sqlite)?.googleFolderName).toBe("Freshbos Backups");

    // A folder name the owner chose themselves never falls back to the old default folder.
    const custom = await connectGoogleDrive(t, { folderName: "Acme Drive Backups" });
    expect(custom.cb.status).toBe(303);
    expect(readOffsiteConfig(t.sqlite)?.googleFolderName).toBe("Acme Drive Backups");
    expect(readOffsiteConfig(t.sqlite)?.googleFolderId).not.toBe("legacy-folder");
  });
});

describe("Google Drive client hardening and resumable chunk alignment", () => {
  it("aligns chunk sizes to 256 KiB multiples and streams multi-chunk resumable uploads", async () => {
    expect(alignDriveChunkBytes(1024)).toBe(DRIVE_CHUNK_GRANULARITY);
    expect(alignDriveChunkBytes(DRIVE_CHUNK_GRANULARITY)).toBe(DRIVE_CHUNK_GRANULARITY);
    expect(alignDriveChunkBytes(DRIVE_CHUNK_GRANULARITY + 1)).toBe(2 * DRIVE_CHUNK_GRANULARITY);

    const drive = fakeGoogleDrive();
    const rootId = "root-folder-1";
    drive.items.set(rootId, {
      id: rootId,
      name: "Freshbos Backups",
      mimeType: FOLDER_MIME,
      parentId: "root",
      content: new Uint8Array(),
    });
    const client = createGoogleDriveClient(
      {
        clientId: GOOGLE_ENV.vars.GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_ENV.vars.GOOGLE_CLIENT_SECRET,
        refreshToken: drive.state.validRefreshToken,
        rootFolderId: rootId,
      },
      drive.fetch,
    );

    // 600 KiB payload with 256 KiB chunks -> 256 KiB (308) + 256 KiB (308) + 88 KiB (200)
    const payload = new Uint8Array(600 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const writer = client.putStream("files/large.bin.enc", DRIVE_CHUNK_GRANULARITY);
    await writer.write(payload.subarray(0, 100_000));
    await writer.write(payload.subarray(100_000, 400_000));
    await writer.write(payload.subarray(400_000));
    await writer.close();

    expect(drive.uploadedChunkSizes).toEqual([
      DRIVE_CHUNK_GRANULARITY,
      DRIVE_CHUNK_GRANULARITY,
      600 * 1024 - 2 * DRIVE_CHUNK_GRANULARITY,
    ]);
    const downloaded = await client.getObject("files/large.bin.enc");
    expect(downloaded).toEqual(payload);

    // Exact multiple of 256 KiB (512 KiB) -> 256 KiB (308) + 256 KiB (200), no 0-byte chunk!
    drive.uploadedChunkSizes.length = 0;
    const exact = new Uint8Array(2 * DRIVE_CHUNK_GRANULARITY).fill(42);
    const writer2 = client.putStream("files/exact.bin.enc", DRIVE_CHUNK_GRANULARITY);
    await writer2.write(exact);
    await writer2.close();
    expect(drive.uploadedChunkSizes).toEqual([DRIVE_CHUNK_GRANULARITY, DRIVE_CHUNK_GRANULARITY]);
    expect(await client.getObject("files/exact.bin.enc")).toEqual(exact);
  });

  it("refuses redirects, untrusted resumable upload hosts, and private resolved IPs", async () => {
    const drive = fakeGoogleDrive();
    const rootId = "root-folder-1";
    drive.items.set(rootId, {
      id: rootId,
      name: "Freshbos Backups",
      mimeType: FOLDER_MIME,
      parentId: "root",
      content: new Uint8Array(),
    });

    // Private DNS resolution is refused before fetch
    const calls: string[] = [];
    const blockedClient = createGoogleDriveClient(
      {
        clientId: GOOGLE_ENV.vars.GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_ENV.vars.GOOGLE_CLIENT_SECRET,
        refreshToken: drive.state.validRefreshToken,
        rootFolderId: rootId,
      },
      async (u) => {
        calls.push(u);
        return new Response("");
      },
      { resolve: async () => ["10.0.0.5"] },
    );
    await expect(blockedClient.list("")).rejects.toThrow(/private/);
    expect(calls).toEqual([]);

    // 302 redirect is never followed
    const client = createGoogleDriveClient(
      {
        clientId: GOOGLE_ENV.vars.GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_ENV.vars.GOOGLE_CLIENT_SECRET,
        refreshToken: drive.state.validRefreshToken,
        rootFolderId: rootId,
      },
      drive.fetch,
    );
    drive.state.redirectNext = true;
    await expect(client.list("")).rejects.toThrow(/redirect/);

    // Untrusted Location host on resumable initiation is rejected
    drive.state.badUploadLocation = true;
    await expect(client.putBytes("test.bin", new Uint8Array([1, 2, 3]))).rejects.toThrow(
      /unexpected host/,
    );
    drive.state.badUploadLocation = false;

    // 401 refreshes access token once and retries
    drive.state.force401Once = true;
    const beforeRefreshes = drive.state.tokenRefreshCount;
    await expect(client.putBytes("ok.bin", new Uint8Array([9]))).resolves.toBeUndefined();
    expect(drive.state.tokenRefreshCount).toBe(beforeRefreshes + 1);
  });
});

describe("Google Drive scheduled backups, invalid_grant, retention, pruning, and restore", () => {
  it("runs encrypted backups, incremental copies, retention, pruning, and full restore round-trip", async () => {
    const drive = fakeGoogleDrive();
    const t = await setUp(drive);
    const { cb } = await connectGoogleDrive(t);
    expect(cb.status).toBe(303);

    // Save Google Drive schedule & passphrase via PUT /api/backups/offsite
    const saved = await t.request("PUT", "/api/backups/offsite", {
      password: TEST_OWNER.password,
      config: {
        provider: "google_drive",
        pathPrefix: "",
        enabled: true,
        passphrase: PASS,
        schedule: "daily",
        keepCopies: 2,
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.json.configured).toBe(true);
    expect(saved.json.config.provider).toBe("google_drive");

    // Test connection writes, lists, and deletes a test file cleanly
    const tested = await t.request("POST", "/api/backups/offsite/test", {
      provider: "google_drive",
      pathPrefix: "",
    });
    expect(tested.status).toBe(200);
    expect(tested.json.connected).toBe(true);
    expect([...drive.allFilePaths().keys()]).toEqual([]);

    // Add a client + two R2 files (one > 256 KiB to exercise multi-chunk resumable upload)
    const clientRes = await t.request("POST", "/api/resources/clients", {
      organization: "Northwind Widgets",
      email: "billing@example.org",
    });
    expect(clientRes.status).toBe(201);
    const bigPdf = new Uint8Array(300 * 1024);
    for (let i = 0; i < bigPdf.length; i++) bigPdf[i] = (i * 7) % 256;
    const smallReceipt = new TextEncoder().encode("receipt-v1-content");
    await addStoredFile(t, "receipts/big.pdf", bigPdf);
    await addStoredFile(t, "receipts/small.txt", smallReceipt);

    const day1 = Date.parse("2026-12-20T02:00:00.000Z");
    const runAlarm = async (now: number) => {
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const next = await runOffsiteBackupStep({
        sqlite: t.sqlite,
        storage: t.backend.services.storage,
        fetch: drive.fetch,
        env: t.backend.services.env,
        recordEvent: (type, _source, payload) => {
          events.push({ type, payload });
          t.backend.services.recordEvent(type, "backups", payload);
        },
        mirrorForBackup: () => t.backend.services.identity.mirrorForBackup(),
        source: "https://books.example.com",
        appVersion: "test",
        now: () => now,
        partBytes: DRIVE_CHUNK_GRANULARITY,
      });
      return { next, events };
    };

    // Backup #1: uploads database, manifest, and both R2 files (refreshes token once for this alarm)
    const refreshesBefore1 = drive.state.tokenRefreshCount;
    const r1 = await runAlarm(day1);
    expect(r1.next).toBeGreaterThan(day1);
    expect(drive.state.tokenRefreshCount).toBe(refreshesBefore1 + 1);
    const filesAfter1 = drive.allFilePaths();
    expect(
      filesAfter1.has(
        "BosBooks Backups/backups/bosbooks-2026-12-20T02-00-00-000Z/database.sql.enc",
      ),
    ).toBe(true);
    expect(
      filesAfter1.has(
        "BosBooks Backups/backups/bosbooks-2026-12-20T02-00-00-000Z/manifest.json.enc",
      ),
    ).toBe(true);
    expect(filesAfter1.has("BosBooks Backups/files/receipts/big.pdf.enc")).toBe(true);
    expect(filesAfter1.has("BosBooks Backups/files/receipts/small.txt.enc")).toBe(true);

    // Decrypt manifest to verify encryption round-trip
    const manifestPlain = JSON.parse(
      new TextDecoder().decode(
        await decryptBytes(
          PASS,
          filesAfter1.get(
            "BosBooks Backups/backups/bosbooks-2026-12-20T02-00-00-000Z/manifest.json.enc",
          )!,
        ),
      ),
    ) as { fileKeys: string[] };
    expect(manifestPlain.fileKeys).toEqual(["receipts/big.pdf", "receipts/small.txt"]);

    // Backup #2 (next day): incremental — neither unchanged file is re-uploaded!
    const uploadsBefore2 = drive.state.resumableCompleted;
    const day2 = Date.parse("2026-12-21T02:00:00.000Z");
    await runAlarm(day2);
    // Only database.sql.enc + manifest.json.enc = 2 uploads
    expect(drive.state.resumableCompleted - uploadsBefore2).toBe(2);

    // Delete small.txt from DB & R2, then run Backup #3 and Backup #4 so keepCopies=2 drops #1 and #2
    t.sqlite.prepare("DELETE FROM files WHERE local_path = ?").run("receipts/small.txt");
    await t.backend.services.storage.delete?.("receipts/small.txt");

    await runAlarm(Date.parse("2026-12-22T02:00:00.000Z"));
    // Backup #2 still references small.txt so it is NOT pruned yet, while Backup #1 folder was deleted by retention!
    const filesAfter3 = drive.allFilePaths();
    expect(
      filesAfter3.has(
        "BosBooks Backups/backups/bosbooks-2026-12-20T02-00-00-000Z/database.sql.enc",
      ),
    ).toBe(false);
    expect(filesAfter3.has("BosBooks Backups/files/receipts/small.txt.enc")).toBe(true);

    // Backup #4 ages out Backup #2 -> small.txt is now orphaned and pruned from Google Drive!
    await runAlarm(Date.parse("2026-12-23T02:00:00.000Z"));
    const filesAfter4 = drive.allFilePaths();
    expect(
      filesAfter4.has(
        "BosBooks Backups/backups/bosbooks-2026-12-21T02-00-00-000Z/database.sql.enc",
      ),
    ).toBe(false);
    expect(filesAfter4.has("BosBooks Backups/files/receipts/small.txt.enc")).toBe(false);
    expect(filesAfter4.has("BosBooks Backups/files/receipts/big.pdf.enc")).toBe(true);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/big.pdf"]);

    // List backups via API: newest first (2 kept)
    const listed = await t.request("GET", "/api/backups/offsite/list");
    expect(listed.status).toBe(200);
    expect(listed.json.backups.map((b: { folder: string }) => b.folder)).toEqual([
      "bosbooks-2026-12-23T02-00-00-000Z",
      "bosbooks-2026-12-22T02-00-00-000Z",
    ]);

    // Mutate DB and wipe R2 storage, then restore from the latest Google Drive backup!
    t.sqlite.prepare("DELETE FROM clients").run();
    await t.backend.services.storage.delete?.("receipts/big.pdf");
    expect(await t.backend.services.storage.get("receipts/big.pdf")).toBeNull();

    const restored = await t.request("POST", "/api/backups/offsite/restore", {
      password: TEST_OWNER.password,
      folder: "bosbooks-2026-12-23T02-00-00-000Z",
      passphrase: PASS,
    });
    expect(restored.status).toBe(200);
    expect(restored.json.queuedFiles).toBe(1);

    // Database row is restored immediately!
    const restoredClients = t.sqlite.prepare("SELECT organization FROM clients").all() as Array<{
      organization: string;
    }>;
    expect(restoredClients.map((c) => c.organization)).toContain("Northwind Widgets");

    // Off-site backup alarm pauses while file restore is running
    expect(offsiteRestorePendingAt(t.sqlite)).not.toBeNull();
    expect(offsiteBackupPendingAt(t.sqlite)).toBeNull();

    // Run file restore alarm step -> copies big.pdf back from Google Drive into R2
    const nextRestore = await runOffsiteRestoreStep({
      sqlite: t.sqlite,
      storage: t.backend.services.storage,
      fetch: drive.fetch,
      env: t.backend.services.env,
      recordEvent: () => {},
    });
    expect(nextRestore).toBeNull();
    expect(readOffsiteRestoreStatus(t.sqlite)?.status).toBe("completed");
    expect(readOffsiteRestoreStatus(t.sqlite)?.restoredFiles).toBe(1);

    // Restored file bytes match original bigPdf byte-for-byte, and temporary secrets are wiped
    const restoredObj = await t.backend.services.storage.get("receipts/big.pdf");
    expect(restoredObj?.body).toEqual(bigPdf);
    expect(readOffsiteRestoreJob(t.sqlite)?.googleRefreshToken).toBeNull();
    expect(readOffsiteRestoreJob(t.sqlite)?.passphrase).toBeNull();
  });

  it("handles invalid_grant by marking failed, emailing owner once, showing reconnect banner, and recovering on reconnect", async () => {
    const drive = fakeGoogleDrive();
    const t = await setUp(drive);
    configureEmailBinding({ send: async () => ({ messageId: "<m@example.com>" }) });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    await connectGoogleDrive(t);
    await t.request("PUT", "/api/backups/offsite", {
      password: TEST_OWNER.password,
      config: {
        provider: "google_drive",
        pathPrefix: "",
        enabled: true,
        passphrase: PASS,
        schedule: "daily",
        keepCopies: 5,
      },
    });

    // Simulate revoked Google refresh token
    drive.state.invalidGrant = true;
    const t0 = Date.parse("2026-12-20T02:00:00.000Z");
    const runStep = async (now: number) => {
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      await runOffsiteBackupStep({
        sqlite: t.sqlite,
        storage: t.backend.services.storage,
        fetch: drive.fetch,
        env: t.backend.services.env,
        recordEvent: (type, source, payload) => {
          events.push({ type, payload });
          t.backend.services.recordEvent(type, source, payload);
        },
        mirrorForBackup: () => t.backend.services.identity.mirrorForBackup(),
        source: "https://books.example.com",
        appVersion: "test",
        now: () => now,
      });
      return events;
    };

    const firstEvents = await runStep(t0);
    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]!.type).toBe("backups.offsite_failed");
    expect(firstEvents[0]!.payload.reconnectRequired).toBe(true);
    expect(firstEvents[0]!.payload.provider).toBe("google_drive");

    const state1 = readOffsiteState(t.sqlite);
    expect(state1.consecutiveFailures).toBe(1);
    expect(state1.lastFailureCode).toBe("invalid_grant");

    // Notification email queued once (automatically by recordEvent) with Google Drive reconnect instructions
    const emailRows = listNotificationEmails(t.db).filter(
      (e) => e.toEmail === TEST_OWNER.email && e.kind === "offsite_backup_failed",
    );
    expect(emailRows).toHaveLength(1);
    expect(emailRows[0]!.subject).toContain("off-site backup failed");
    expect(emailRows[0]!.body).toContain("Google Drive");
    expect(emailRows[0]!.body).toMatch(/reconnect/i);

    // Settings API + health banner surface reconnectRequired
    const status = await t.request("GET", "/api/backups/offsite");
    expect(status.json.config.googleNeedsReconnect).toBe(true);
    expect(status.json.lastFailure.code).toBe("invalid_grant");

    const health = await t.request("GET", "/api/backups/offsite/health");
    expect(health.json.reconnectRequired).toBe(true);

    // Retry 2 hours later fails again but does NOT emit a second email event
    const secondEvents = await runStep(t0 + 2 * 60 * 60 * 1000);
    expect(secondEvents).toEqual([]);
    expect(readOffsiteState(t.sqlite).consecutiveFailures).toBe(2);

    // Reconnect Google Drive -> clears reconnect flag and resumes backups cleanly
    drive.state.invalidGrant = false;
    drive.state.validRefreshToken = "1//refresh-token-reconnected";
    const { cb } = await connectGoogleDrive(t);
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe("/settings/backups?google=connected");

    const afterReconnect = await t.request("GET", "/api/backups/offsite");
    expect(afterReconnect.json.config.googleNeedsReconnect).toBe(false);

    // Backup succeeds now
    await runStep(t0 + 3 * 60 * 60 * 1000);
    expect(readOffsiteState(t.sqlite).consecutiveFailures).toBe(0);
    expect(readOffsiteState(t.sqlite).lastSuccessAt).toBeTruthy();

    // Disconnect wipes token and turns off Google Drive backups
    const disc = await t.request("POST", "/api/backups/offsite/google/disconnect", {
      password: TEST_OWNER.password,
    });
    expect(disc.status).toBe(200);
    expect(disc.json.config.googleConnected).toBe(false);
    expect(disc.json.config.enabled).toBe(false);
    expect(readOffsiteConfig(t.sqlite)?.googleRefreshTokenSet).toBe(false);
  });

  it("copies a first backup of 60 files in batches, each run under Workers Free's 50 subrequests (#1369)", async () => {
    const drive = fakeGoogleDrive();
    const t = await setUp(drive);
    await connectGoogleDrive(t);
    await t.request("PUT", "/api/backups/offsite", {
      password: TEST_OWNER.password,
      config: {
        provider: "google_drive",
        pathPrefix: "",
        enabled: true,
        passphrase: PASS,
        schedule: "daily",
        keepCopies: 2,
      },
    });
    for (let n = 0; n < 60; n++)
      await addStoredFile(
        t,
        `b/biz-1/receipts/${String(n).padStart(2, "0")}.pdf`,
        new TextEncoder().encode(`receipt ${n}`),
      );

    let subrequests = 0;
    const fetch = async (input: string, init?: RequestInit) => {
      subrequests++;
      return drive.fetch(input, init);
    };
    let clock = Date.parse("2026-12-20T02:00:00.000Z");
    const perRun: Array<{ subrequests: number; files: number }> = [];
    for (let run = 0; run < 20; run++) {
      subrequests = 0;
      const before = listCopiedKeys(t.sqlite).length;
      const next = await runOffsiteBackupStep({
        sqlite: t.sqlite,
        storage: t.backend.services.storage,
        fetch,
        env: t.backend.services.env,
        recordEvent: () => {},
        mirrorForBackup: () => t.backend.services.identity.mirrorForBackup(),
        source: "https://books.example.com",
        appVersion: "test",
        now: () => clock,
      });
      perRun.push({ subrequests, files: listCopiedKeys(t.sqlite).length - before });
      const state = readOffsiteState(t.sqlite);
      expect(state.lastFailureMessage).toBeNull();
      if (state.runFolder === null) break;
      expect(state.lastSuccessAt).toBeNull();
      expect(next).toBe(clock);
      clock += 1000;
    }
    expect(perRun.length).toBeGreaterThanOrEqual(6);
    for (const r of perRun) {
      expect(r.files).toBeLessThanOrEqual(FILES_PER_RUN);
      expect(r.subrequests).toBeLessThanOrEqual(OFFSITE_SUBREQUEST_BUDGET);
    }
    expect(readOffsiteState(t.sqlite).lastSuccessFiles).toBe(60);
    const paths = [...drive.allFilePaths().keys()];
    expect(paths.filter((p) => p.startsWith("BosBooks Backups/files/"))).toHaveLength(60);
  });

  it("leaves automatic backups off on first connect, and on a reconnect if the owner had them off", async () => {
    const drive = fakeGoogleDrive();
    const t = await setUp(drive);

    // First connect: no backup is scheduled until the owner picks a passphrase and saves.
    const first = await connectGoogleDrive(t);
    expect(first.cb.status).toBe(303);
    const afterFirst = await t.request("GET", "/api/backups/offsite");
    expect(afterFirst.json.config.googleConnected).toBe(true);
    expect(afterFirst.json.config.passphraseSet).toBe(false);
    expect(afterFirst.json.config.enabled).toBe(false);
    expect(offsiteBackupPendingAt(t.sqlite, Date.now())).toBeNull();

    // Owner sets a passphrase and leaves automatic backups off, then reconnects Drive.
    await t.request("PUT", "/api/backups/offsite", {
      password: TEST_OWNER.password,
      config: {
        provider: "google_drive",
        pathPrefix: "",
        enabled: false,
        passphrase: PASS,
        schedule: "daily",
        keepCopies: 5,
      },
    });
    await connectGoogleDrive(t);
    const afterOffReconnect = await t.request("GET", "/api/backups/offsite");
    expect(afterOffReconnect.json.config.passphraseSet).toBe(true);
    expect(afterOffReconnect.json.config.enabled).toBe(false);
    expect(offsiteBackupPendingAt(t.sqlite, Date.now())).toBeNull();
  });
});
