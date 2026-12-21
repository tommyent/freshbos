import { createFileRoute } from "@tanstack/react-router";
import { SeedSqlInput } from "../../../server/ops/admin";
import { readLimitedText } from "../../../server/request-body";
import { apiHandlers, callDb, readJson, refuseWrongAdminToken } from "../../../server/rpc";

/** Seed batches stay well under the 32 MiB Workers RPC message limit. */
const SEED_BODY_LIMIT = 25 * 1024 * 1024;

/**
 * POST /api/admin/seed-sql: runs SQL statements in one transaction (used by `pnpm run cf:export-seed`).
 * Body: `{ statements: string[] }`, `{ sql: string }`, or raw SQL text. Needs the ADMIN_SEED_TOKEN bearer token.
 */
export const Route = createFileRoute("/api/admin/seed-sql")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        // The token first: without it the body is never read.
        const refused = await refuseWrongAdminToken(request);
        if (refused) return refused;
        const isJson = (request.headers.get("content-type") ?? "").includes("application/json");
        const input = isJson
          ? await readJson(request, SeedSqlInput, SEED_BODY_LIMIT)
          : { sql: await readLimitedText(request, SEED_BODY_LIMIT) };
        return callDb(request, "admin.seedSql", input);
      },
    }),
  },
});
