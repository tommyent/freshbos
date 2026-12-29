import { createFileRoute } from "@tanstack/react-router";
import { query } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/backups/lost?since=: what going back to that moment would lose. */
export const Route = createFileRoute("/api/backups/lost")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "backups.lost", { since: query(request, "since") ?? "" }),
    }),
  },
});
