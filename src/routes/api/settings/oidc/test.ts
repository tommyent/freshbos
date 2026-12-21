import { createFileRoute } from "@tanstack/react-router";
import { OidcTestInput } from "../../../../server/ops/oidc";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/settings/oidc/test: owner-only OIDC discovery + JWKS check (#1114). */
export const Route = createFileRoute("/api/settings/oidc/test")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "settings.oidc.test", await readJson(request, OidcTestInput)),
    }),
  },
});
