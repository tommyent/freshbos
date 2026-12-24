import { createFileRoute } from "@tanstack/react-router";
import { imageOpResponse } from "../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../server/rpc";

/** GET /api/public/logo: the business logo (or ?image=banner) for the public portal and checkout pages. */
export const Route = createFileRoute("/api/public/logo")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const image =
          new URL(request.url).searchParams.get("image") === "banner" ? "banner" : "logo";
        return imageOpResponse(await callOp(request, "public.logo", { image }));
      },
    }),
  },
});
