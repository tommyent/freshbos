import { createFileRoute } from "@tanstack/react-router";
import { requestBucketKey } from "../../../../server/business-routing";
import { env } from "cloudflare:workers";
import { inferMediaType } from "../../../../server/app-helpers";
import { MAX_UPLOAD_BYTES } from "../../../../server/file-storage";
import { readLimitedBytes } from "../../../../server/request-body";
import {
  ApiError,
  apiHandlers,
  callDb,
  jsonResponse,
  refuseWrongAdminToken,
} from "../../../../server/rpc";

/**
 * PUT /api/admin/seed-r2/<key>: uploads one file (used by `pnpm run cf:export-seed`). Goes straight
 * to the FILES R2 bucket when it's bound; without R2, the file is stored in the database Durable
 * Object like any upload. Needs the ADMIN_SEED_TOKEN bearer token.
 */
export const Route = createFileRoute("/api/admin/seed-r2/$")({
  server: {
    handlers: apiHandlers({
      PUT: async ({ request, params }) => {
        const refused = await refuseWrongAdminToken(request);
        if (refused) return refused;
        let key: string;
        try {
          key = decodeURIComponent(params._splat ?? "");
        } catch {
          throw new ApiError(400, "Invalid key");
        }
        if (!key || key.includes("..") || key.startsWith("/"))
          throw new ApiError(400, "Invalid key");
        const files = (env as { FILES?: R2Bucket }).FILES;
        const bytes = await readLimitedBytes(
          request,
          files ? MAX_UPLOAD_BYTES * 5 : MAX_UPLOAD_BYTES,
          "File is too large",
        );
        const contentType = request.headers.get("content-type") || inferMediaType(key);
        if (!files)
          return callDb(request, "admin.seedFile", {
            key,
            contentType,
            bytes,
          });
        // The business's own place in R2 (`--business` sends X-Freshbos-Business).
        await files.put(await requestBucketKey(request, key), bytes, {
          httpMetadata: { contentType, cacheControl: "private, max-age=300" },
        });
        return jsonResponse({ ok: true, key, byteLength: bytes.byteLength, contentType });
      },
    }),
  },
});
