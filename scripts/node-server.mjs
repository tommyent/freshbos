#!/usr/bin/env node
/**
 * Standalone Node.js HTTP server for Freshbos (`pnpm run build:node && pnpm run start:node`).
 * Serves the built TanStack Start app (`dist/server/server-node.js`) and static client assets
 * (`dist/client/`) behind any reverse proxy (such as Caddy in docker-compose.yml) or directly.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLIENT_DIR = path.join(ROOT_DIR, "dist", "client");
const SERVER_ENTRY = path.join(ROOT_DIR, "dist", "server", "server-node.js");

const HOST = process.env.HOST?.trim() || "0.0.0.0";
const PORT = Number(process.env.PORT ?? "3000");

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`[Freshbos] Invalid PORT: ${process.env.PORT}`);
  process.exit(1);
}

const mod = await import(pathToFileURL(SERVER_ENTRY).href);
const serverEntry = mod.default;
const initNodeRuntime = mod.initNodeRuntime;
const closeNodeRuntime = mod.closeNodeRuntime;

if (typeof serverEntry?.fetch !== "function") {
  console.error(`[Freshbos] Built server entry (${SERVER_ENTRY}) has no default.fetch() handler.`);
  process.exit(1);
}

// Validate environment variables, open SQLite, run migrations and print any first-run setup code now.
const backend = typeof initNodeRuntime === "function" ? initNodeRuntime() : null;

function resolveStaticFile(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded || decoded === "/" || decoded.includes("\0") || decoded.includes("\\")) return null;
  const rel = decoded.replace(/^\/+/, "");
  const full = path.resolve(CLIENT_DIR, rel);
  if (!full.startsWith(`${CLIENT_DIR}${path.sep}`)) return null;
  return full;
}

function cacheControlFor(pathname) {
  if (pathname.startsWith("/assets/")) return "public, max-age=31536000, immutable";
  if (pathname === "/sw.js" || pathname === "/manifest.webmanifest") return "no-cache";
  return "public, max-age=3600";
}

async function tryServeStatic(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const filePath = resolveStaticFile(pathname);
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

function buildRequestUrl(req) {
  const rawProto = String(req.headers["x-forwarded-proto"] ?? "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  const proto = rawProto === "https" || rawProto === "http" ? rawProto : "http";
  const rawHost = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "")
    .split(",")[0]
    ?.trim();
  const host = rawHost || `localhost:${PORT}`;
  return new URL(req.url || "/", `${proto}://${host}`);
}

function toWebHeaders(nodeHeaders, remoteAddress) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  if (!headers.has("x-forwarded-for") && !headers.has("x-real-ip") && remoteAddress) {
    headers.set("x-real-ip", remoteAddress);
  }
  return headers;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = buildRequestUrl(req);
    if (await tryServeStatic(req, res, url.pathname)) return;

    const method = (req.method || "GET").toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const init = {
      method,
      headers: toWebHeaders(req.headers, req.socket.remoteAddress),
      ...(hasBody ? { body: Readable.toWeb(req), duplex: "half" } : {}),
    };
    const webRequest = new Request(url.toString(), init);
    const webResponse = await serverEntry.fetch(webRequest);

    res.setHeaders(webResponse.headers);
    res.writeHead(webResponse.status, webResponse.statusText);
    if (method === "HEAD" || !webResponse.body) {
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(webResponse.body), res);
  } catch (err) {
    console.error("[Freshbos] Unhandled request error", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Internal server error" }));
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Freshbos] Received ${signal}, shutting down...`);
  server.close(() => {
    if (typeof closeNodeRuntime === "function") closeNodeRuntime();
    process.exit(0);
  });
  setTimeout(() => {
    if (typeof closeNodeRuntime === "function") closeNodeRuntime();
    process.exit(1);
  }, 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(PORT, HOST, () => {
  const details = backend ? ` (db: ${backend.databaseUrl}, files: ${backend.filesDir})` : "";
  console.log(`[Freshbos] Listening on http://${HOST}:${PORT}${details}`);
});
