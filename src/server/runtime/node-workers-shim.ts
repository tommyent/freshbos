/**
 * Node / Docker build shim for `"cloudflare:workers"` (wired via `resolve.alias` in vite.config.ts
 * ONLY when building for `FRESHBOS_TARGET=node`). Keeps `src/server/rpc.ts` and API routes
 * identical across Cloudflare Workers and Node without leaking Cloudflare imports into the Node
 * server bundle.
 */
import { createNodeBackend } from "./node-backend";
import type { NodeBackend, NodeBackendOptions } from "./node-backend";

let backend: NodeBackend | null = null;
let closing = false;

/** Exposed as `env` from `cloudflare:workers` on the Node target. */
export const env: Record<string, unknown> = {
  ...process.env,
  __FRESHBOS_RUNTIME__: "node",
};

/** Eagerly initializes the Node backend (and validates configuration). Idempotent. */
export function initNodeRuntime(options?: NodeBackendOptions): NodeBackend {
  if (closing && !options) {
    throw new Error("Server is shutting down");
  }
  if (!backend) {
    closing = false;
    const source = options?.env ?? process.env;
    for (const key of Object.keys(env)) delete env[key];
    Object.assign(env, source, { __FRESHBOS_RUNTIME__: "node" });
    backend = createNodeBackend({ ...options, env: source });
  }
  return backend;
}

/** Returns the singleton Node backend, initializing it lazily on first use. */
export function getNodeBackend(): NodeBackend {
  return initNodeRuntime();
}

/** Stops background timers and closes SQLite cleanly on process shutdown. */
export async function closeNodeRuntime(): Promise<void> {
  closing = true;
  if (backend) {
    const active = backend;
    backend = null;
    await active.close();
  }
}

/** Exposed as `exports` from `cloudflare:workers` on the Node target. */
export const exports = {
  FreshbosDatabaseDO: {
    idFromName(name: string) {
      return name;
    },
    get() {
      return getNodeBackend();
    },
  },
};
