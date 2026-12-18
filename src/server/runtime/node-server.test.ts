import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
// @ts-expect-error plain ESM server script without declaration file
import * as nodeServer from "../../../scripts/node-server.mjs";

const {
  buildRequestUrl,
  createNodeHttpServer,
  createShutdownHandler,
  MAX_REQUEST_BODY_BYTES,
  normalizeIp,
  parseTrustedProxies,
  resolveClientIp,
  resolveStaticFile,
  toWebHeaders,
  warnIfUntrustedHttpsProxy,
} = nodeServer;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "freshbos-node-server-"));
  tempDirs.push(dir);
  return dir;
}

/** Runs one HTTP request through an `http.Server` request listener without opening a TCP socket. */
async function dispatchRequest(
  server: http.Server,
  opts: {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    remoteAddress?: string;
    body?: string | string[];
  },
): Promise<{
  status: number;
  headers: Map<string, string>;
  body: string;
  socketDestroyed: boolean;
}> {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  req.method = opts.method ?? "GET";
  req.url = opts.url;
  req.headers = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    req.headers[k.toLowerCase()] = v;
  }
  let socketDestroyed = false;
  (req as unknown as { socket: { remoteAddress: string; destroy: () => void } }).socket = {
    remoteAddress: opts.remoteAddress ?? "127.0.0.1",
    destroy() {
      socketDestroyed = true;
    },
  };
  if (Array.isArray(opts.body)) {
    for (const chunk of opts.body) (req as unknown as PassThrough).write(chunk);
    (req as unknown as PassThrough).end();
  } else if (opts.body !== undefined) {
    (req as unknown as PassThrough).end(opts.body);
  } else {
    (req as unknown as PassThrough).end();
  }

  const chunks: Buffer[] = [];
  const headers = new Map<string, string>();
  let status = 200;

  return await new Promise((resolve, reject) => {
    const res = new PassThrough() as unknown as http.ServerResponse & {
      headersSent: boolean;
    };
    res.headersSent = false;
    res.setHeaders = ((h: Headers) => {
      h.forEach((value, key) => headers.set(key.toLowerCase(), value));
      return res;
    }) as http.ServerResponse["setHeaders"];
    res.writeHead = ((code: number, arg2?: unknown, arg3?: unknown) => {
      status = code;
      res.headersSent = true;
      const hdrs = typeof arg2 === "object" && arg2 !== null ? arg2 : arg3;
      if (hdrs && typeof hdrs === "object") {
        for (const [k, v] of Object.entries(hdrs as Record<string, string>)) {
          headers.set(k.toLowerCase(), String(v));
        }
      }
      return res;
    }) as http.ServerResponse["writeHead"];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      setImmediate(() => {
        resolve({
          status: res.headersSent ? status : 0,
          headers,
          body: Buffer.concat(chunks).toString("utf-8"),
          socketDestroyed,
        });
      });
    };
    (res as unknown as PassThrough).on("data", (chunk: Buffer) => chunks.push(chunk));
    (res as unknown as PassThrough).on("end", finish);
    (res as unknown as PassThrough).on("close", finish);
    (res as unknown as PassThrough).on("error", reject);

    server.emit("request", req, res);
  });
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("node-server IP and TRUSTED_PROXIES parsing", () => {
  it("normalizes IPv4, IPv6, bracketed IPv6, zone IDs, and IPv4-mapped IPv6", () => {
    expect(normalizeIp("203.0.113.5")).toBe("203.0.113.5");
    expect(normalizeIp("::ffff:172.18.0.3")).toBe("172.18.0.3");
    expect(normalizeIp("::FFFF:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIp("[::1]")).toBe("::1");
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80::1");
    expect(normalizeIp("not-an-ip")).toBe("");
    expect(normalizeIp("")).toBe("");
  });

  it("trusts no proxies by default or with 'none', and honors private/loopback/CIDR/IP entries", () => {
    const none = parseTrustedProxies("");
    expect(none.isTrusted("127.0.0.1")).toBe(false);
    expect(none.isTrusted("172.18.0.3")).toBe(false);

    const explicitNone = parseTrustedProxies("none");
    expect(explicitNone.isTrusted("127.0.0.1")).toBe(false);

    const loopback = parseTrustedProxies("loopback");
    expect(loopback.isTrusted("127.0.0.1")).toBe(true);
    expect(loopback.isTrusted("::ffff:127.0.0.1")).toBe(true);
    expect(loopback.isTrusted("::1")).toBe(true);
    expect(loopback.isTrusted("172.18.0.3")).toBe(false);

    const priv = parseTrustedProxies("private");
    expect(priv.isTrusted("172.18.0.3")).toBe(true);
    expect(priv.isTrusted("::ffff:172.18.0.3")).toBe(true);
    expect(priv.isTrusted("10.0.0.5")).toBe(true);
    expect(priv.isTrusted("192.168.1.10")).toBe(true);
    expect(priv.isTrusted("fd00::1")).toBe(true);
    expect(priv.isTrusted("203.0.113.5")).toBe(false);

    const custom = parseTrustedProxies("198.51.100.10, 2001:db8::/32");
    expect(custom.isTrusted("198.51.100.10")).toBe(true);
    expect(custom.isTrusted("198.51.100.11")).toBe(false);
    expect(custom.isTrusted("2001:db8::abcd")).toBe(true);
    expect(custom.isTrusted("2001:db9::1")).toBe(false);

    expect(() => parseTrustedProxies("bad-cidr/99")).toThrow(/Invalid TRUSTED_PROXIES/);
    expect(() => parseTrustedProxies("10.0.0.0/33")).toThrow(/Invalid TRUSTED_PROXIES/);
  });
});

describe("node-server forwarded header trust", () => {
  it("ignores spoofed X-Forwarded-* and CF-Connecting-IP from untrusted peers", () => {
    const trusted = parseTrustedProxies("none");
    const req = {
      url: "/api/auth/login",
      headers: {
        host: "books.example.com",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "evil.example",
        "x-forwarded-for": "1.2.3.4",
        "x-real-ip": "5.6.7.8",
        "cf-connecting-ip": "9.9.9.9",
      },
      socket: { remoteAddress: "::ffff:203.0.113.9" },
    };

    const url = buildRequestUrl(req, { port: 3000, trustedProxies: trusted });
    expect(url.toString()).toBe("http://books.example.com/api/auth/login");

    const headers = toWebHeaders(req.headers, req.socket.remoteAddress, {
      trustedProxies: trusted,
    });
    expect(headers.get("x-forwarded-for")).toBe("203.0.113.9");
    expect(headers.get("x-real-ip")).toBe("203.0.113.9");
    expect(headers.get("cf-connecting-ip")).toBe("203.0.113.9");
    expect(headers.get("x-forwarded-proto")).toBeNull();
    expect(headers.get("x-forwarded-host")).toBeNull();
  });

  it("uses rightmost untrusted hop and rightmost proto/host when peer is trusted", () => {
    const trusted = parseTrustedProxies("private");

    // Client spoofed 1.1.1.1, edge proxy appended real client 203.0.113.42, internal proxy is 10.0.0.2,
    // and TCP peer is Caddy at 172.18.0.3.
    const req = {
      url: "/api/setup",
      headers: {
        host: "freshbos:3000",
        "x-forwarded-proto": "http, https",
        "x-forwarded-host": "evil.example, books.example.com",
        "x-forwarded-for": "1.1.1.1, 203.0.113.42, 10.0.0.2",
        "cf-connecting-ip": "8.8.8.8",
      },
      socket: { remoteAddress: "::ffff:172.18.0.3" },
    };

    const url = buildRequestUrl(req, { port: 3000, trustedProxies: trusted });
    expect(url.toString()).toBe("https://books.example.com/api/setup");

    const headers = toWebHeaders(req.headers, req.socket.remoteAddress, {
      trustedProxies: trusted,
    });
    expect(headers.get("x-forwarded-for")).toBe("203.0.113.42");
    expect(headers.get("x-real-ip")).toBe("203.0.113.42");
    expect(headers.get("cf-connecting-ip")).toBe("203.0.113.42");
    expect(headers.get("x-forwarded-proto")).toBe("https");
    expect(headers.get("x-forwarded-host")).toBe("books.example.com");
  });

  it("falls back to leftmost forwarded IP when every hop is trusted (local proxy test)", () => {
    const trusted = parseTrustedProxies("private");
    expect(
      resolveClientIp({ "x-forwarded-for": "127.0.0.1, 172.18.0.1" }, "172.18.0.3", trusted),
    ).toBe("127.0.0.1");
    expect(resolveClientIp({ "x-real-ip": "198.51.100.7" }, "172.18.0.3", trusted)).toBe(
      "198.51.100.7",
    );
  });

  it("rejects untrusted external peer even when TRUSTED_PROXIES=private", () => {
    const trusted = parseTrustedProxies("private");
    expect(resolveClientIp({ "x-forwarded-for": "1.2.3.4" }, "203.0.113.77", trusted)).toBe(
      "203.0.113.77",
    );
  });

  it("sets distinct cf-connecting-ip headers for distinct peers and strips forged values when peer is unknown", () => {
    const trusted = parseTrustedProxies("none");
    const first = toWebHeaders({ "cf-connecting-ip": "9.9.9.9" }, "::ffff:198.51.100.1", {
      trustedProxies: trusted,
    });
    const second = toWebHeaders({ "cf-connecting-ip": "9.9.9.9" }, "::ffff:198.51.100.2", {
      trustedProxies: trusted,
    });
    expect(first.get("cf-connecting-ip")).toBe("198.51.100.1");
    expect(second.get("cf-connecting-ip")).toBe("198.51.100.2");
    expect(first.get("cf-connecting-ip")).not.toBe(second.get("cf-connecting-ip"));

    const noPeer = toWebHeaders({ "cf-connecting-ip": "9.9.9.9" }, "", {
      trustedProxies: trusted,
    });
    expect(noPeer.get("cf-connecting-ip")).toBeNull();
  });

  it("stops on a malformed forwarded hop and returns the peer IP instead of stepping left", () => {
    const trusted = parseTrustedProxies("private");
    expect(resolveClientIp({ "x-forwarded-for": "1.2.3.4, unknown" }, "172.18.0.3", trusted)).toBe(
      "172.18.0.3",
    );
    expect(resolveClientIp({ "x-forwarded-for": "unknown, 10.0.0.2" }, "172.18.0.3", trusted)).toBe(
      "172.18.0.3",
    );
    // A valid untrusted hop appended by the trusted proxy on the right is still honored.
    expect(
      resolveClientIp({ "x-forwarded-for": "garbage, 203.0.113.55" }, "172.18.0.3", trusted),
    ).toBe("203.0.113.55");
    expect(resolveClientIp({ "x-real-ip": "1.2.3.4, unknown" }, "172.18.0.3", trusted)).toBe(
      "172.18.0.3",
    );
  });

  it("warns at startup when production has TRUSTED_PROXIES=none and an https APP_URL", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const none = parseTrustedProxies("none");
    const priv = parseTrustedProxies("private");

    expect(
      warnIfUntrustedHttpsProxy(
        { ENVIRONMENT: "production", APP_URL: "https://books.example.com" },
        none,
      ),
    ).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("TRUSTED_PROXIES");

    expect(
      warnIfUntrustedHttpsProxy(
        { ENVIRONMENT: "production", APP_URL: "https://books.example.com" },
        priv,
      ),
    ).toBe(false);
    expect(
      warnIfUntrustedHttpsProxy(
        { ENVIRONMENT: "development", APP_URL: "https://books.example.com" },
        none,
      ),
    ).toBe(false);
    expect(
      warnIfUntrustedHttpsProxy(
        { ENVIRONMENT: "production", APP_URL: "http://books.example.com" },
        none,
      ),
    ).toBe(false);
  });
});

describe("node-server static file resolution, request dispatch, and shutdown", () => {
  it("resolves files under clientDir and blocks traversal, backslashes, nulls, and root", () => {
    const clientDir = makeTempDir();
    expect(resolveStaticFile("/assets/app.js", clientDir)).toBe(
      path.join(clientDir, "assets", "app.js"),
    );
    expect(resolveStaticFile("/", clientDir)).toBeNull();
    expect(resolveStaticFile("/../package.json", clientDir)).toBeNull();
    expect(resolveStaticFile("/%2e%2e/package.json", clientDir)).toBeNull();
    expect(resolveStaticFile("/assets/%2e%2e/%2e%2e/secret", clientDir)).toBeNull();
    expect(resolveStaticFile(String.raw`/assets\app.js`, clientDir)).toBeNull();
    expect(resolveStaticFile("/assets/app%00.js", clientDir)).toBeNull();
    expect(resolveStaticFile("/%E0%A4%A", clientDir)).toBeNull();
  });

  it("serves static files and forwards sanitized headers to serverEntry.fetch", async () => {
    const clientDir = makeTempDir();
    mkdirSync(path.join(clientDir, "assets"), { recursive: true });
    writeFileSync(path.join(clientDir, "assets", "hello.txt"), "hello-static");

    let seenUrl = "";
    let seenXff = "";
    let seenProto: string | null = null;
    let seenCf: string | null = null;

    const server = createNodeHttpServer({
      clientDir,
      port: 3000,
      trustedProxies: parseTrustedProxies("none"),
      serverEntry: {
        async fetch(request: Request) {
          seenUrl = request.url;
          seenXff = request.headers.get("x-forwarded-for") ?? "";
          seenProto = request.headers.get("x-forwarded-proto");
          seenCf = request.headers.get("cf-connecting-ip");
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    });

    const staticRes = await dispatchRequest(server, {
      url: "/assets/hello.txt",
      headers: { host: "books.example.com" },
    });
    expect(staticRes.status).toBe(200);
    expect(staticRes.body).toBe("hello-static");
    expect(staticRes.headers.get("cache-control")).toContain("immutable");

    const apiRes = await dispatchRequest(server, {
      url: "/api/health",
      remoteAddress: "::ffff:198.51.100.20",
      headers: {
        host: "books.example.com",
        "x-forwarded-for": "1.2.3.4",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "evil.example",
        "cf-connecting-ip": "9.9.9.9",
      },
    });
    expect(apiRes.status).toBe(200);
    expect(seenUrl).toBe("http://books.example.com/api/health");
    expect(seenXff).toBe("198.51.100.20");
    expect(seenProto).toBeNull();
    expect(seenCf).toBe("198.51.100.20");
  });

  it("enforces body size limits for both declared Content-Length and chunked streams", async () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(16 * 1024 * 1024);

    let fetchCalls = 0;
    const server = createNodeHttpServer({
      clientDir: makeTempDir(),
      port: 3000,
      maxBodyBytes: 64,
      serverEntry: {
        async fetch(request: Request) {
          fetchCalls += 1;
          const text = await request.text();
          return new Response(JSON.stringify({ len: text.length }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    });

    // Under/at limit works normally.
    const okRes = await dispatchRequest(server, {
      method: "POST",
      url: "/api/test",
      headers: { host: "books.example.com", "content-type": "application/json" },
      body: ["a".repeat(32), "b".repeat(32)],
    });
    expect(okRes.status).toBe(200);
    expect(JSON.parse(okRes.body)).toEqual({ len: 64 });
    expect(okRes.socketDestroyed).toBe(false);
    expect(fetchCalls).toBe(1);

    // Declared Content-Length over limit fails immediately without calling fetch().
    const declaredRes = await dispatchRequest(server, {
      method: "POST",
      url: "/api/test",
      headers: {
        host: "books.example.com",
        "content-length": "65",
        "content-type": "application/json",
      },
      body: "x".repeat(65),
    });
    expect(declaredRes.status).toBe(413);
    expect(declaredRes.headers.get("connection")).toBe("close");
    expect(declaredRes.socketDestroyed).toBe(true);
    expect(fetchCalls).toBe(1);

    // Chunked body (no Content-Length) over limit ends with 413 and closes the socket.
    const chunkedRes = await dispatchRequest(server, {
      method: "POST",
      url: "/api/test",
      headers: {
        host: "books.example.com",
        "transfer-encoding": "chunked",
        "content-type": "application/json",
      },
      body: ["x".repeat(40), "y".repeat(40), "z".repeat(40)],
    });
    expect(chunkedRes.status).toBe(413);
    expect(chunkedRes.headers.get("connection")).toBe("close");
    expect(chunkedRes.socketDestroyed).toBe(true);
  });

  it("does not log client disconnects, aborted requests, or 413 errors, while still logging real errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Premature close (ERR_STREAM_PREMATURE_CLOSE) while streaming a response
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const streamServer = createNodeHttpServer({
      clientDir: makeTempDir(),
      port: 3000,
      serverEntry: {
        async fetch() {
          const body = new ReadableStream({
            async pull(controller) {
              controller.enqueue(new TextEncoder().encode("part1"));
              await streamGate;
              controller.enqueue(new TextEncoder().encode("part2"));
              controller.close();
            },
          });
          return new Response(body, { status: 200 });
        },
      },
    });

    await new Promise<void>((resolve) => {
      const req = new PassThrough() as unknown as http.IncomingMessage;
      req.method = "GET";
      req.url = "/api/stream";
      req.headers = { host: "books.example.com" };
      (req as unknown as { socket: { remoteAddress: string; destroy: () => void } }).socket = {
        remoteAddress: "127.0.0.1",
        destroy() {},
      };
      (req as unknown as PassThrough).end();

      const res = new PassThrough() as unknown as http.ServerResponse & { headersSent: boolean };
      res.headersSent = false;
      res.setHeaders = (() => res) as unknown as http.ServerResponse["setHeaders"];
      res.writeHead = (() => {
        res.headersSent = true;
        return res;
      }) as unknown as http.ServerResponse["writeHead"];
      (res as unknown as PassThrough).once("data", () => {
        res.destroy();
        releaseStream();
        setTimeout(resolve, 25);
      });
      streamServer.emit("request", req, res);
    });
    expect(errorSpy).not.toHaveBeenCalled();

    // 2. Aborted request while reading request body
    const abortServer = createNodeHttpServer({
      clientDir: makeTempDir(),
      port: 3000,
      serverEntry: {
        async fetch(request: Request) {
          await request.text();
          return new Response("ok");
        },
      },
    });
    await new Promise<void>((resolve) => {
      const req = new PassThrough() as unknown as http.IncomingMessage;
      req.method = "POST";
      req.url = "/api/upload";
      req.headers = { host: "books.example.com", "transfer-encoding": "chunked" };
      (req as unknown as { socket: { remoteAddress: string; destroy: () => void } }).socket = {
        remoteAddress: "127.0.0.1",
        destroy() {},
      };
      const res = new PassThrough() as unknown as http.ServerResponse & { headersSent: boolean };
      res.headersSent = false;
      res.setHeaders = (() => res) as unknown as http.ServerResponse["setHeaders"];
      res.writeHead = (() => {
        res.headersSent = true;
        return res;
      }) as unknown as http.ServerResponse["writeHead"];

      abortServer.emit("request", req, res);
      setImmediate(() => {
        (req as unknown as PassThrough).write("partial");
        req.emit("aborted");
        setTimeout(resolve, 25);
      });
    });
    expect(errorSpy).not.toHaveBeenCalled();

    // 3. 413 path (both declared length and chunked overflow)
    const limitServer = createNodeHttpServer({
      clientDir: makeTempDir(),
      port: 3000,
      maxBodyBytes: 16,
      serverEntry: {
        async fetch(request: Request) {
          await request.text();
          return new Response("ok");
        },
      },
    });
    const declared413 = await dispatchRequest(limitServer, {
      method: "POST",
      url: "/api/test",
      headers: { host: "books.example.com", "content-length": "100" },
      body: "x".repeat(100),
    });
    expect(declared413.status).toBe(413);
    const chunked413 = await dispatchRequest(limitServer, {
      method: "POST",
      url: "/api/test",
      headers: { host: "books.example.com", "transfer-encoding": "chunked" },
      body: ["a".repeat(10), "b".repeat(20)],
    });
    expect(chunked413.status).toBe(413);
    expect(errorSpy).not.toHaveBeenCalled();

    // 4. Real server error is still logged and returns 500
    const boomServer = createNodeHttpServer({
      clientDir: makeTempDir(),
      port: 3000,
      serverEntry: {
        async fetch() {
          throw new Error("unexpected database failure");
        },
      },
    });
    const boomRes = await dispatchRequest(boomServer, {
      method: "GET",
      url: "/api/boom",
      headers: { host: "books.example.com" },
    });
    expect(boomRes.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toBe("[Freshbos] Unhandled request error");

    // 5. Application error whose cause has ECONNRESET is logged and returns 500
    const causeErr = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const stripeErr = new Error("Stripe charge failed", { cause: causeErr });
    const stripeServer = createNodeHttpServer({
      clientDir: makeTempDir(),
      port: 3000,
      serverEntry: {
        async fetch() {
          throw stripeErr;
        },
      },
    });
    const stripeRes = await dispatchRequest(stripeServer, {
      method: "POST",
      url: "/api/charge",
      headers: { host: "books.example.com" },
    });
    expect(stripeRes.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy.mock.calls[1]?.[0]).toBe("[Freshbos] Unhandled request error");
    expect(errorSpy.mock.calls[1]?.[1]).toBe(stripeErr);

    // 6. Streamed response error whose cause has ECONNRESET is also logged
    const streamErr = new Error("backup page failed", { cause: causeErr });
    const badStreamServer = createNodeHttpServer({
      clientDir: makeTempDir(),
      port: 3000,
      serverEntry: {
        async fetch() {
          const body = new ReadableStream({
            start(controller) {
              controller.error(streamErr);
            },
          });
          return new Response(body, { status: 200 });
        },
      },
    });
    await new Promise<void>((resolve) => {
      const req = new PassThrough() as unknown as http.IncomingMessage;
      req.method = "GET";
      req.url = "/api/backup-stream";
      req.headers = { host: "books.example.com" };
      (req as unknown as { socket: { remoteAddress: string; destroy: () => void } }).socket = {
        remoteAddress: "127.0.0.1",
        destroy() {},
      };
      (req as unknown as PassThrough).end();

      const res = new PassThrough() as unknown as http.ServerResponse & { headersSent: boolean };
      res.headersSent = false;
      res.setHeaders = (() => res) as unknown as http.ServerResponse["setHeaders"];
      res.writeHead = (() => {
        res.headersSent = true;
        return res;
      }) as unknown as http.ServerResponse["writeHead"];
      res.once("close", () => setImmediate(resolve));
      badStreamServer.emit("request", req, res);
    });
    expect(errorSpy).toHaveBeenCalledTimes(3);
    expect(errorSpy.mock.calls[2]?.[0]).toBe("[Freshbos] Unhandled request error");
    expect(errorSpy.mock.calls[2]?.[1]).toBe(streamErr);

    // 7. AbortError in the cause chain is still quieted
    const abortCause = new DOMException("The operation was aborted", "AbortError");
    const wrappedAbortServer = createNodeHttpServer({
      clientDir: makeTempDir(),
      port: 3000,
      serverEntry: {
        async fetch() {
          throw new Error("read aborted", { cause: abortCause });
        },
      },
    });
    await new Promise<void>((resolve) => {
      const req = new PassThrough() as unknown as http.IncomingMessage;
      req.method = "POST";
      req.url = "/api/upload";
      req.headers = { host: "books.example.com" };
      (req as unknown as { socket: { remoteAddress: string; destroy: () => void } }).socket = {
        remoteAddress: "127.0.0.1",
        destroy() {},
      };
      (req as unknown as PassThrough).end();

      const res = new PassThrough() as unknown as http.ServerResponse & { headersSent: boolean };
      res.headersSent = false;
      res.setHeaders = (() => res) as unknown as http.ServerResponse["setHeaders"];
      res.writeHead = (() => {
        res.headersSent = true;
        return res;
      }) as unknown as http.ServerResponse["writeHead"];
      res.once("close", () => setImmediate(resolve));
      wrappedAbortServer.emit("request", req, res);
    });
    expect(errorSpy).toHaveBeenCalledTimes(3);
  });

  it("closes idle keep-alive sockets and awaits closeRuntime on graceful shutdown", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const events: string[] = [];
    const fakeServer = {
      close(cb: () => void) {
        events.push("server.close");
        queueMicrotask(cb);
      },
      closeIdleConnections() {
        events.push("server.closeIdleConnections");
      },
    };

    const exitCode = await new Promise<number>((resolve) => {
      const shutdown = createShutdownHandler({
        server: fakeServer,
        closeRuntime: async () => {
          events.push("closeRuntime:start");
          await new Promise((r) => setTimeout(r, 15));
          events.push("closeRuntime:done");
        },
        timeoutMs: 2_000,
        exit: (code: number) => {
          events.push(`exit:${code}`);
          resolve(code);
        },
      });
      shutdown("SIGTERM");
      // Second signal is ignored once shutting down.
      shutdown("SIGINT");
    });

    expect(exitCode).toBe(0);
    expect(events).toEqual([
      "server.close",
      "server.closeIdleConnections",
      "closeRuntime:start",
      "closeRuntime:done",
      "exit:0",
    ]);
  });
});
