import { createFileRoute } from "@tanstack/react-router";
import { NotPaidInput } from "../../../server/ops/backups";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/backups/not-paid `{ invoiceSourceId? }`: what was paid before the restore, wasn't. */
export const Route = createFileRoute("/api/backups/not-paid")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "backups.notPaid", await readJson(request, NotPaidInput)),
    }),
  },
});
