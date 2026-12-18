/**
 * Node / Docker TanStack Start server entry (selected when building with `FRESHBOS_TARGET=node`).
 * Serves the app shell, OAuth discovery (`/.well-known/*`), and every API route against the
 * in-process Node SQLite and disk-storage backend.
 */
import handler from "@tanstack/react-start/server-entry";

import { handleWellKnown } from "./server/auth/forward";
import { withDocumentHeaders } from "./server/document-headers";
import { closeNodeRuntime, initNodeRuntime } from "./server/runtime/node-workers-shim";

export { closeNodeRuntime, initNodeRuntime };

export default {
  async fetch(request: Request, ...rest: unknown[]): Promise<Response> {
    // OAuth discovery for the MCP endpoint lives at the site root, outside the /api routes.
    const wellKnown = handleWellKnown(request);
    if (wellKnown) return wellKnown;
    const response = await (
      handler.fetch as (req: Request, ...args: unknown[]) => Promise<Response>
    )(request, ...rest);
    return withDocumentHeaders(response);
  },
};
