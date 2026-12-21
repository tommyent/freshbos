import { createFileRoute } from "@tanstack/react-router";
import { OidcSaveInput } from "../../../server/ops/oidc";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET/PUT /api/settings/oidc: owner-only install-level OIDC configuration (#1114). */
export const Route = createFileRoute("/api/settings/oidc")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "settings.oidc.get"),
      PUT: async ({ request }) =>
        callDb(request, "settings.oidc.save", await readJson(request, OidcSaveInput)),
    }),
  },
});
