import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** POST /api/backups/list-done: puts away the list of what the last restore took away. */
export const Route = createFileRoute("/api/backups/list-done")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "backups.listDone"),
    }),
  },
});
