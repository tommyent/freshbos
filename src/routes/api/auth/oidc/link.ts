import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET/DELETE /api/auth/oidc/link: signed-in user's linked OIDC identity in My Account (#1114). */
export const Route = createFileRoute("/api/auth/oidc/link")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "auth.oidc.linkStatus"),
      DELETE: ({ request }) => callDb(request, "auth.oidc.unlink"),
    }),
  },
});
