import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** POST /api/backups/start-billing: turns automatic billing back on after a restore. */
export const Route = createFileRoute("/api/backups/start-billing")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "backups.startBilling"),
    }),
  },
});
