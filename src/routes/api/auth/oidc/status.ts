import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/auth/oidc/status: public minimal status ({ enabled, providerName }) for /login. */
export const Route = createFileRoute("/api/auth/oidc/status")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "auth.oidc.status"),
    }),
  },
});
