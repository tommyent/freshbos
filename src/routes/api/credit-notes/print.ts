import { createFileRoute } from "@tanstack/react-router";
import { documentResponse, query, queryFlag } from "../../../server/ops/domain-http";
import { ApiError, apiHandlers, callOp } from "../../../server/rpc";

/** Most credits on one printable page (InvoicesPrintInput in src/server/ops/domain-reporting.ts). */
const MAX_PRINT = 50;

/** GET /api/credit-notes/print?ids=1,2,3: up to 50 credits on one printable page (?print=1 opens the print dialog). */
export const Route = createFileRoute("/api/credit-notes/print")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const sourceIds = (query(request, "ids") ?? "")
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
        if (sourceIds.length === 0) throw new ApiError(400, "Choose at least one credit to print");
        if (sourceIds.length > MAX_PRINT)
          throw new ApiError(400, `Print up to ${MAX_PRINT} credits at once`);
        return documentResponse(
          await callOp(request, "documents.creditNotesPrint", {
            sourceIds,
            print: queryFlag(request, "print"),
          }),
        );
      },
    }),
  },
});
