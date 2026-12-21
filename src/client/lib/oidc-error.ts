const COOKIE = "freshbos_oidc_error";

/**
 * The single sign-on error the server left for this page (a short-lived cookie, see
 * src/server/ops/oidc.ts), read once and cleared. The URL only says there is one, so a link from
 * another site can't choose the words.
 */
export function takeOidcError(): string {
  let message = "";
  for (const part of document.cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1 || part.slice(0, eq).trim() !== COOKIE) continue;
    try {
      message = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      message = "";
    }
  }
  document.cookie = `${COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
  return message || "Single sign-on didn't finish. Please try again.";
}
