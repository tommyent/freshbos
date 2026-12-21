import { describe, expect, it } from "vite-plus/test";
import { consentBusiness, resolveConsentScopes } from "./oauth-consent";
import type { MyBusiness } from "../lib/businesses";

const b = (businessId: string, primary: boolean, status: "active" | "invited"): MyBusiness => ({
  businessId,
  name: businessId,
  primary,
  status,
  roleLabel: null,
  current: false,
});

describe("the business an app asks to connect to", () => {
  const list = [b("biz_0000000001", true, "active"), b("biz_0000000002", false, "invited")];

  it("is the first business for /api/mcp, or the one in /api/mcp/<id>", () => {
    expect(consentBusiness("https://books.example.com/api/mcp", list)?.businessId).toBe(
      "biz_0000000001",
    );
    expect(consentBusiness(null, list)?.businessId).toBe("biz_0000000001");
  });

  it("is none for a business you're only invited to, or don't belong to", () => {
    expect(consentBusiness("https://books.example.com/api/mcp/biz_0000000002", list)).toBeNull();
    expect(consentBusiness("https://books.example.com/api/mcp/biz_0000000003", list)).toBeNull();
  });
});

describe("resolveConsentScopes (#1111)", () => {
  it("never appends unrequested scopes when a client asks only for OIDC + offline_access", () => {
    expect(resolveConsentScopes(["openid", "email", "offline_access"], true)).toEqual([
      "openid",
      "email",
      "offline_access",
    ]);
    expect(resolveConsentScopes(["openid", "email", "offline_access"], false)).toEqual([
      "openid",
      "email",
      "offline_access",
    ]);
  });

  it("drops mcp:write when read-only is chosen and keeps it otherwise", () => {
    const req = ["openid", "email", "offline_access", "mcp:read", "mcp:write"];
    expect(resolveConsentScopes(req, true)).toEqual([
      "openid",
      "email",
      "offline_access",
      "mcp:read",
    ]);
    expect(resolveConsentScopes(req, false)).toEqual(req);
  });
});
