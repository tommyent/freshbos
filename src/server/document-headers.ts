/**
 * Headers for HTML documents (the app, login and the public portal). API responses get theirs in
 * apiHandlers (src/server/rpc.ts). Pages may only be framed by this origin (the app previews its
 * own files in iframes), which stops clickjacking of the login, settings and estimate-accept pages.
 * `base-uri 'self'` stops an injected <base> tag from redirecting the app's relative script and
 * API URLs, and `form-action 'self'` an injected <form> from posting to another site (no page posts
 * a native form elsewhere: Stripe, PayPal and sign-in providers use scripts, iframes and
 * redirects). Permissions-Policy turns off browser features nothing here uses. Over HTTPS, browsers are told to keep using HTTPS (HSTS, this host only).
 *
 * Scripts: every page gets a fresh nonce (src/server.ts), which TanStack Start puts on the
 * scripts it renders (router `ssr.nonce`, src/router.tsx). `'strict-dynamic'` lets those scripts
 * load the rest: the app's own chunks, the lazy Sentry SDK, Stripe.js and Plaid Link. An injected
 * inline script or `<script src>` has no nonce and doesn't run. `'self' https: 'unsafe-inline'`
 * are ignored by browsers that understand nonces and are only a fallback for very old ones.
 * Styles, images, frames and connections are not restricted (Stripe and Plaid use iframes).
 */
import { normalizeApiPath } from "../shared/api-permissions";

export const APP_CSP = "frame-ancestors 'self'; base-uri 'self'; form-action 'self'";
export const HSTS = "max-age=31536000";
/** Browser features no page here uses (photos of receipts go through the file picker). */
export const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), midi=(), display-capture=()";

/** The policy for an app page whose scripts carry `nonce`. */
export function appCsp(nonce: string): string {
  return [
    `script-src 'nonce-${nonce}' 'strict-dynamic' 'self' https: 'unsafe-inline'`,
    "object-src 'none'",
    "worker-src 'self' blob:",
    APP_CSP,
  ].join("; ");
}

/** A random, base64 nonce for one response (128 bits). */
export function createCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

export function withDocumentHeaders(
  response: Response,
  request?: Request,
  nonce?: string,
): Response {
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/html")) return response;
  const res = new Response(response.body, response);
  res.headers.set("X-Frame-Options", "SAMEORIGIN");
  if (!res.headers.has("Content-Security-Policy"))
    res.headers.set("Content-Security-Policy", nonce ? appCsp(nonce) : APP_CSP);
  res.headers.set("X-Content-Type-Options", "nosniff");
  if (!res.headers.has("Permissions-Policy"))
    res.headers.set("Permissions-Policy", PERMISSIONS_POLICY);
  if (!res.headers.has("Referrer-Policy")) res.headers.set("Referrer-Policy", "same-origin");
  if (request && isHttps(request)) res.headers.set("Strict-Transport-Security", HSTS);
  // Client portal and signing pages show a signed-in client's documents: never kept in the
  // browser's cache (or back/forward cache), so Back after signing out on a shared computer
  // doesn't show the previous client's agreement.
  if (request && isPrivatePage(request)) res.headers.set("Cache-Control", "private, no-store");
  return res;
}

/** Pages that show one client's documents: the client portal and the signing pages. */
export function isPrivatePage(request: Request): boolean {
  try {
    const path = normalizeApiPath(new URL(request.url).pathname);
    return path === null || /^\/(portal|sign)(\/|$)/.test(path);
  } catch {
    return false;
  }
}

function isHttps(request: Request): boolean {
  try {
    if (new URL(request.url).protocol === "https:") return true;
  } catch {
    // ignore
  }
  return request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
}
