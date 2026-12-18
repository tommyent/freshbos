#!/usr/bin/env node
/**
 * Standalone Node.js HTTP server for Freshbos (`pnpm run build:node && pnpm run start:node`).
 * Serves the built TanStack Start app (`dist/server/server-node.js`) and static client assets
 * (`dist/client/`) behind any reverse proxy (such as Caddy in docker-compose.yml) or directly.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
};

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const DEFAULT_CLIENT_DIR = path.join(ROOT_DIR, "dist", "client");
const DEFAULT_SERVER_ENTRY = path.join(ROOT_DIR, "dist", "server", "server-node.js");
/** Cap request bodies on Node above UPLOAD_BODY_LIMIT (~14.06 MB) to bound memory usage. */
export const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;

const PRIVATE_CIDRS = [
  ["127.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
];

/** Normalizes an IP address (strips IPv6 brackets, zone IDs, and `::ffff:` IPv4-mapped prefixes). */
export function normalizeIp(raw) {
  if (typeof raw !== "string") return "";
  let ip = raw.trim();
  if (!ip) return "";
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (ip.toLowerCase().startsWith("::ffff:")) {
    const v4 = ip.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  return isIP(ip) ? ip : "";
}

/**
 * Parses `TRUSTED_PROXIES` (comma-separated IPs, CIDRs, or presets `none`, `loopback`, `private`).
 * Empty/unset or `none` trusts no proxies.
 */
export function parseTrustedProxies(spec) {
  const list = new BlockList();
  const raw = typeof spec === "string" ? spec.trim() : "";
  if (!raw || raw.toLowerCase() === "none") {
    return { isTrusted: () => false, isEmpty: true };
  }

  let added = 0;
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (lower === "none") continue;
    if (lower === "loopback") {
      list.addSubnet("127.0.0.0", 8, "ipv4");
      list.addAddress("::1", "ipv6");
      added += 1;
      continue;
    }
    if (lower === "private") {
      for (const [netAddr, prefix, type] of PRIVATE_CIDRS) {
        list.addSubnet(netAddr, prefix, type);
      }
      list.addAddress("::1", "ipv6");
      added += 1;
      continue;
    }
    const slash = token.indexOf("/");
    if (slash >= 0) {
      const addr = normalizeIp(token.slice(0, slash));
      const prefixStr = token.slice(slash + 1).trim();
      const family = isIP(addr);
      if (!family || !/^\d+$/.test(prefixStr)) {
        throw new Error(`Invalid TRUSTED_PROXIES entry: ${token}`);
      }
      const prefix = Number(prefixStr);
      const maxPrefix = family === 4 ? 32 : 128;
      if (prefix < 0 || prefix > maxPrefix) {
        throw new Error(`Invalid TRUSTED_PROXIES prefix length: ${token}`);
      }
      list.addSubnet(addr, prefix, family === 4 ? "ipv4" : "ipv6");
      added += 1;
    } else {
      const addr = normalizeIp(token);
      const family = isIP(addr);
      if (!family) {
        throw new Error(`Invalid TRUSTED_PROXIES entry: ${token}`);
      }
      list.addAddress(addr, family === 4 ? "ipv4" : "ipv6");
      added += 1;
    }
  }

  return {
    isEmpty: added === 0,
    isTrusted(rawIp) {
      if (added === 0) return false;
      const ip = normalizeIp(rawIp);
      const family = isIP(ip);
      if (!family) return false;
      return list.check(ip, family === 4 ? "ipv4" : "ipv6");
    },
  };
}

function headerValues(raw) {
  if (raw === undefined) return [];
  const items = Array.isArray(raw) ? raw : [String(raw)];
  const out = [];
  for (const item of items) {
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

/**
 * Resolves the client IP. Only trusts `X-Forwarded-For` / `X-Real-IP` when the TCP peer is in
 * `trustedProxies`, and walks right-to-left to pick the rightmost untrusted hop.
 */
export function resolveClientIp(nodeHeaders, remoteAddress, trustedProxies) {
  const peerIp = normalizeIp(remoteAddress ?? "");
  if (!peerIp) return "";
  if (!trustedProxies?.isTrusted(peerIp)) return peerIp;

  const forwarded = headerValues(nodeHeaders["x-forwarded-for"]);
  if (forwarded.length > 0) {
    const chain = [...forwarded, peerIp];
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const hop = normalizeIp(chain[i]);
      if (!hop) return peerIp;
      if (!trustedProxies.isTrusted(hop)) return hop;
    }
    for (const entry of forwarded) {
      const hop = normalizeIp(entry);
      if (hop) return hop;
    }
    return peerIp;
  }

  const realIps = headerValues(nodeHeaders["x-real-ip"]);
  if (realIps.length > 0) {
    const hop = normalizeIp(realIps[realIps.length - 1]);
    return hop || peerIp;
  }
  return peerIp;
}

export function resolveStaticFile(pathname, clientDir = DEFAULT_CLIENT_DIR) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded || decoded === "/" || decoded.includes("\0") || decoded.includes("\\")) return null;
  const rel = decoded.replace(/^\/+/, "");
  const resolvedClientDir = path.resolve(clientDir);
  const full = path.resolve(resolvedClientDir, rel);
  if (!full.startsWith(`${resolvedClientDir}${path.sep}`)) return null;
  return full;
}

function cacheControlFor(pathname) {
  if (pathname.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  if (pathname === "/sw.js" || pathname === "/manifest.webmanifest") return "no-cache";
  return "public, max-age=3600";
}

async function tryServeStatic(req, res, pathname, clientDir) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const filePath = resolveStaticFile(pathname, clientDir);
  if (!filePath) return false;
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return false;
  }
  if (!info.isFile()) return false;

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(info.size),
    "Cache-Control": cacheControlFor(pathname),
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  try {
    await pipeline(createReadStream(filePath), res);
  } catch {
    if (!res.destroyed) res.destroy();
  }
  return true;
}

function rightmostForwardedProto(nodeHeaders) {
  const values = headerValues(nodeHeaders["x-forwarded-proto"]);
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const val = values[i].toLowerCase();
    if (val === "https" || val === "http") return val;
  }
  return null;
}

function rightmostForwardedHost(nodeHeaders) {
  const values = headerValues(nodeHeaders["x-forwarded-host"]);
  return values.length > 0 ? values[values.length - 1] : null;
}

export function buildRequestUrl(req, { port = 3000, trustedProxies } = {}) {
  const peerIp = normalizeIp(req.socket?.remoteAddress ?? "");
  const trusted = Boolean(peerIp && trustedProxies?.isTrusted(peerIp));

  const proto = trusted ? (rightmostForwardedProto(req.headers) ?? "http") : "http";
  const candidateHost = trusted
    ? (rightmostForwardedHost(req.headers) ?? String(req.headers.host ?? "").trim())
    : String(req.headers.host ?? "").trim();
  const fallbackHost = `localhost:${port}`;
  const host = candidateHost || fallbackHost;

  try {
    return new URL(req.url || "/", `${proto}://${host}`);
  } catch {
    return new URL(req.url || "/", `${proto}://${fallbackHost}`);
  }
}

export function toWebHeaders(nodeHeaders, remoteAddress, { trustedProxies } = {}) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }

  const peerIp = normalizeIp(remoteAddress ?? "");
  const trusted = Boolean(peerIp && trustedProxies?.isTrusted(peerIp));
  const clientIp = resolveClientIp(nodeHeaders, remoteAddress, trustedProxies);
  // Overwrite CF-Connecting-IP (which Better Auth and rpc.ts read for rate limiting) with the
  // server-verified client IP so clients can neither spoof it nor fall into a shared bucket.
  if (clientIp) {
    headers.set("cf-connecting-ip", clientIp);
    headers.set("x-forwarded-for", clientIp);
    headers.set("x-real-ip", clientIp);
  } else {
    headers.delete("cf-connecting-ip");
    headers.delete("x-forwarded-for");
    headers.delete("x-real-ip");
  }

  if (!trusted) {
    headers.delete("x-forwarded-proto");
    headers.delete("x-forwarded-host");
  } else {
    const proto = rightmostForwardedProto(nodeHeaders);
    if (proto) headers.set("x-forwarded-proto", proto);
    else headers.delete("x-forwarded-proto");

    const host = rightmostForwardedHost(nodeHeaders);
    if (host) headers.set("x-forwarded-host", host);
    else headers.delete("x-forwarded-host");
  }

  return headers;
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body is too large");
    this.name = "BodyTooLargeError";
  }
}

class RequestAbortedError extends Error {
  constructor() {
    super("Request aborted");
    this.name = "RequestAbortedError";
    this.code = "ECONNRESET";
  }
}

const IGNORABLE_ERROR_CODES = new Set([
  "ERR_STREAM_PREMATURE_CLOSE",
  "ECONNRESET",
  "EPIPE",
  "ERR_STREAM_DESTROYED",
]);

function isIgnorableRequestError(err) {
  if (
    err &&
    typeof err === "object" &&
    typeof err.code === "string" &&
    IGNORABLE_ERROR_CODES.has(err.code)
  ) {
    return true;
  }
  let cur = err;
  for (let depth = 0; cur && depth < 4; depth += 1) {
    if (cur instanceof BodyTooLargeError || cur instanceof RequestAbortedError) return true;
    if (typeof cur === "object") {
      if (cur.name === "BodyTooLargeError" || cur.name === "AbortError") return true;
      if (cur.message === "Request aborted") return true;
    }
    cur = cur?.cause;
  }
  return false;
}

function parseDeclaredContentLength(header) {
  if (header === undefined) return null;
  const values = Array.isArray(header) ? header : [String(header)];
  let max = null;
  for (const v of values) {
    const trimmed = String(v).trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const n = Number(trimmed);
    if (Number.isFinite(n)) max = max === null ? n : Math.max(max, n);
  }
  return max;
}

function sendPayloadTooLarge(req, res) {
  if (res.headersSent || res.destroyed) {
    req.socket?.destroy?.();
    return;
  }
  res.writeHead(413, {
    "Content-Type": "application/json; charset=utf-8",
    Connection: "close",
  });
  res.end(JSON.stringify({ ok: false, error: "Request body is too large" }), () => {
    req.socket?.destroy?.();
  });
}

function createLimitedBodyStream(req, maxBytes, onLimitExceeded) {
  let received = 0;
  let settled = false;
  let onData;
  let onEnd;
  let onError;
  let onAborted;

  const cleanup = () => {
    if (onData) req.off("data", onData);
    if (onEnd) req.off("end", onEnd);
    if (onError) req.off("error", onError);
    if (onAborted) req.off("aborted", onAborted);
  };

  return new ReadableStream({
    start(controller) {
      onData = (chunk) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        received += buf.byteLength;
        if (received > maxBytes) {
          settled = true;
          req.pause();
          cleanup();
          onLimitExceeded();
          controller.error(new BodyTooLargeError());
          return;
        }
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          req.pause();
        }
      };
      onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        controller.close();
      };
      onError = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        controller.error(err);
      };
      onAborted = () => {
        if (settled) return;
        settled = true;
        cleanup();
        controller.error(new RequestAbortedError());
      };
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("aborted", onAborted);
      req.pause();
    },
    pull() {
      if (!settled) req.resume();
    },
    cancel() {
      if (settled) return;
      settled = true;
      req.pause();
      cleanup();
    },
  });
}

export function createNodeHttpServer({
  serverEntry,
  clientDir = DEFAULT_CLIENT_DIR,
  port = 3000,
  trustedProxies = parseTrustedProxies("none"),
  maxBodyBytes = MAX_REQUEST_BODY_BYTES,
}) {
  return http.createServer(async (req, res) => {
    let bodyTooLarge = false;
    try {
      const url = buildRequestUrl(req, { port, trustedProxies });
      if (await tryServeStatic(req, res, url.pathname, clientDir)) return;

      const method = (req.method || "GET").toUpperCase();
      const hasBody = method !== "GET" && method !== "HEAD";
      if (hasBody) {
        const declaredLength = parseDeclaredContentLength(req.headers["content-length"]);
        if (declaredLength !== null && declaredLength > maxBodyBytes) {
          req.pause();
          sendPayloadTooLarge(req, res);
          return;
        }
      }

      const init = {
        method,
        headers: toWebHeaders(req.headers, req.socket.remoteAddress, { trustedProxies }),
        ...(hasBody
          ? {
              body: createLimitedBodyStream(req, maxBodyBytes, () => {
                bodyTooLarge = true;
                sendPayloadTooLarge(req, res);
              }),
              duplex: "half",
            }
          : {}),
      };
      const webRequest = new Request(url.toString(), init);
      const webResponse = await serverEntry.fetch(webRequest);
      if (bodyTooLarge) return;

      res.setHeaders(webResponse.headers);
      res.writeHead(webResponse.status, webResponse.statusText);
      if (method === "HEAD" || !webResponse.body) {
        res.end();
        return;
      }
      await pipeline(Readable.fromWeb(webResponse.body), res);
    } catch (err) {
      if (bodyTooLarge) return;
      if (isIgnorableRequestError(err)) {
        if (!res.destroyed && !res.writableEnded) res.destroy();
        return;
      }
      console.error("[Freshbos] Unhandled request error", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Internal server error" }));
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });
}

export function createShutdownHandler({
  server,
  closeRuntime,
  // Stay well below docker-compose.yml's stop_grace_period (30s) so SQLite always finishes closing before SIGKILL.
  timeoutMs = 20_000,
  exit = (code) => process.exit(code),
}) {
  let shuttingDown = false;
  return function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Freshbos] Received ${signal}, shutting down...`);
    const timer = setTimeout(() => {
      void Promise.resolve(closeRuntime?.())
        .catch(() => {})
        .finally(() => exit(1));
    }, timeoutMs);
    timer.unref?.();

    server.close(() => {
      clearTimeout(timer);
      void Promise.resolve(closeRuntime?.())
        .catch((err) => {
          console.error("[Freshbos] Error while closing runtime", err);
        })
        .finally(() => exit(0));
    });
    // Drop idle keep-alive sockets (e.g. Caddy's upstream pool) so server.close() finishes promptly.
    server.closeIdleConnections?.();
  };
}

export function warnIfUntrustedHttpsProxy(env, trustedProxies) {
  const isProduction = (env.ENVIRONMENT ?? "production").trim().toLowerCase() !== "development";
  const appUrl = (env.APP_URL ?? "").trim().toLowerCase();
  if (isProduction && trustedProxies?.isEmpty && appUrl.startsWith("https://")) {
    console.warn(
      "[Freshbos] TRUSTED_PROXIES is 'none' while ENVIRONMENT=production and APP_URL uses https://. " +
        "X-Forwarded-Proto from a reverse proxy will be ignored and sign-in will fail with 500. " +
        "Set TRUSTED_PROXIES (e.g. loopback, private, or your proxy IP/CIDR) if a TLS proxy sits in front.",
    );
    return true;
  }
  return false;
}

export async function startNodeServer() {
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const port = Number(process.env.PORT ?? "3000");

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[Freshbos] Invalid PORT: ${process.env.PORT}`);
    process.exit(1);
  }

  let trustedProxies;
  try {
    trustedProxies = parseTrustedProxies(process.env.TRUSTED_PROXIES ?? "none");
  } catch (err) {
    console.error(`[Freshbos] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  warnIfUntrustedHttpsProxy(process.env, trustedProxies);

  const mod = await import(pathToFileURL(DEFAULT_SERVER_ENTRY).href);
  const serverEntry = mod.default;
  const initNodeRuntime = mod.initNodeRuntime;
  const closeNodeRuntime = mod.closeNodeRuntime;

  if (typeof serverEntry?.fetch !== "function") {
    console.error(
      `[Freshbos] Built server entry (${DEFAULT_SERVER_ENTRY}) has no default.fetch() handler.`,
    );
    process.exit(1);
  }

  // Validate environment variables, open SQLite, run migrations and print any first-run setup code now.
  const backend = typeof initNodeRuntime === "function" ? initNodeRuntime() : null;
  if (backend?.ready) await backend.ready;

  const server = createNodeHttpServer({
    serverEntry,
    clientDir: DEFAULT_CLIENT_DIR,
    port,
    trustedProxies,
  });

  const shutdown = createShutdownHandler({
    server,
    closeRuntime: typeof closeNodeRuntime === "function" ? closeNodeRuntime : undefined,
  });
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  server.listen(port, host, () => {
    const details = backend ? ` (db: ${backend.databaseUrl}, files: ${backend.filesDir})` : "";
    console.log(`[Freshbos] Listening on http://${host}:${port}${details}`);
  });
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isMain) {
  await startNodeServer();
}
