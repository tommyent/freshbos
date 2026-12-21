// "Report a problem" opens the bug report dialog for the team, never for a client on a public page.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { FEEDBACK_URL } from "../../shared/app-info";
import { RouteErrorScreen } from "./route-status";

function errorScreenAt(path: string): string {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  return renderToStaticMarkup(
    <RouterContextProvider router={router}>
      <RouteErrorScreen error={new Error("Boom")} reset={() => {}} />
    </RouterContextProvider>,
  );
}

describe("RouteErrorScreen", () => {
  it("opens the feedback dialog on the team's own pages", () => {
    const html = errorScreenAt("/invoices");
    expect(html).toMatch(/<button[^>]*>Report a problem<\/button>/);
    expect(html).not.toContain(FEEDBACK_URL);
  });

  it.each(["/portal", "/view/invoice/123", "/checkout/deposit", "/c/deposit", "/sign/abc"])(
    "keeps the plain link on the client page %s",
    (path) => {
      const html = errorScreenAt(path);
      expect(html).toContain(`href="${FEEDBACK_URL}"`);
      expect(html).not.toMatch(/<button[^>]*>Report a problem<\/button>/);
    },
  );
});
