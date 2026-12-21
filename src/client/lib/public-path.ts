/** Pages that open without a team sign-in: the client-facing ones, and recovery. */
export function isPublicPath(pathname: string): boolean {
  return (
    pathname === "/portal" ||
    pathname.startsWith("/portal/") ||
    pathname === "/recovery" ||
    pathname.startsWith("/checkout/") ||
    pathname.startsWith("/c/") ||
    pathname.startsWith("/view/invoice/") ||
    pathname.startsWith("/view/estimate/") ||
    pathname.startsWith("/sign/")
  );
}
