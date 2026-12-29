import { createFileRoute } from "@tanstack/react-router";
import { LostInput } from "../../../server/ops/backups";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/backups/lost?since=: what going back to that moment would lose. */
export const Route = createFileRoute("/api/backups/lost")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(
          request,
          "backups.lost",
          LostInput.parse({ since: new URL(request.url).searchParams.get("since") }),
        ),
    }),
  },
});
