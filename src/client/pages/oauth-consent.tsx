/**
 * OAuth sign-in and consent (`/oauth/consent`) for MCP clients such as Claude. Better Auth's
 * authorization endpoint (/api/auth/oauth2/authorize) sends the browser here with a signed copy of
 * the request. Signed-out visitors see the login screen first (AuthGate); then the member sees
 * which app is asking and where it sends them back to, can allow read-only access, and approves or
 * denies. Better Auth checks the signed request again and answers with the redirect.
 *
 * This page renders on its own, without the app's navigation.
 */
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Link2 } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useSession } from "../lib/session";
import { useMyBusinesses } from "../lib/businesses";
import type { MyBusiness } from "../lib/businesses";
import { AuthLayout, FormError } from "./login";

const READ = "mcp:read";
const WRITE = "mcp:write";
/** OpenID scopes that let the app read the member's name and email from userinfo. */
const IDENTITY_SCOPES = ["openid", "profile", "email"];

/**
 * Only scopes originally requested at /oauth2/authorize can be approved on /oauth2/consent
 * (Better Auth rejects unrequested scopes with invalid_request). Drop mcp:write when the member
 * chooses read-only; never append scopes the client didn't ask for (#1111).
 */
export function resolveConsentScopes(requested: string[], readOnly: boolean): string[] {
  return requested.filter((s) => !(readOnly && s === WRITE));
}

type PublicClient = { client_id: string; client_name?: string; client_uri?: string };

function hostOf(uri: string): string {
  try {
    const url = new URL(uri);
    return url.host || `${url.protocol}//`;
  } catch {
    return uri;
  }
}

function isLoopback(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The business an app asks to connect to (#755): its MCP endpoint is the request's `resource`
 * (RFC 8707), `/api/mcp` for the first business or `/api/mcp/<id>`. No resource: the first one.
 */
export function consentBusiness(resource: string | null, list: MyBusiness[]): MyBusiness | null {
  let id: string | null = null;
  if (resource) {
    try {
      id = /^\/api\/mcp\/(biz_[a-f0-9]{10})\/?$/.exec(new URL(resource).pathname)?.[1] ?? null;
    } catch {
      return null;
    }
  }
  // Only a business the person belongs to (not one they're just invited to).
  const active = list.filter((b) => b.status === "active");
  return (id ? active.find((b) => b.businessId === id) : active.find((b) => b.primary)) ?? null;
}

export function OAuthConsentPage() {
  const search = typeof window === "undefined" ? "" : window.location.search;
  const query = useMemo(() => new URLSearchParams(search), [search]);
  const clientId = query.get("client_id") ?? "";
  const redirectUri = query.get("redirect_uri") ?? "";
  const requested = (query.get("scope") ?? "").split(/\s+/).filter(Boolean);
  // Only offer Read & write when the client actually requested mcp:write (Better Auth rejects
  // unrequested scopes at consent, and fills default scopes when the client omits scope altogether).
  const writeRequested = requested.includes(WRITE);
  const booksRequested = writeRequested || requested.includes(READ);
  const identityRequested = requested.some((s) => IDENTITY_SCOPES.includes(s));
  const { state: session } = useSession();
  const businesses = useMyBusinesses(Boolean(session?.user));
  const business = consentBusiness(query.get("resource"), businesses.data?.data ?? []);

  const client = useQuery({
    queryKey: ["oauth-public-client", clientId],
    queryFn: () =>
      apiGet<PublicClient>(
        `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
      ),
    enabled: Boolean(clientId),
    retry: false,
  });
  const [accessLevel, setAccessLevel] = useState<"read" | "write" | null>(null);
  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = `Connect an app · ${APP_NAME}`;
  }, []);

  const decide = async (accept: boolean) => {
    if (accept && writeRequested && accessLevel === null) {
      setError("Choose Read-only or Read & write access before allowing this app.");
      return;
    }
    setSubmitting(accept ? "approve" : "deny");
    setError(null);
    const readOnly = !writeRequested || accessLevel === "read";
    const scopes = resolveConsentScopes(requested, readOnly);
    try {
      const res = await apiSend<{ url: string }>("/api/auth/oauth2/consent", "POST", {
        accept,
        ...(accept ? { scope: scopes.join(" ") } : {}),
        oauth_query: search.replace(/^\?/, ""),
      });
      window.location.assign(res.url);
    } catch (err) {
      setError(errorMessage(err));
      setSubmitting(null);
    }
  };

  if (!clientId || !redirectUri) {
    return (
      <AuthLayout>
        <h1 className="auth-title">Can't connect this app</h1>
        <FormError message="This page needs a sign-in request from an app." />
        <p className="muted" style={{ fontSize: 13.5 }}>
          Start connecting again from the app, for example with <strong>Connect</strong> on the
          connector in Claude.
        </p>
      </AuthLayout>
    );
  }

  if (client.isLoading) {
    return (
      <AuthLayout>
        <p className="muted" aria-busy="true">
          Loading…
        </p>
      </AuthLayout>
    );
  }

  if (client.error || !client.data) {
    return (
      <AuthLayout>
        <h1 className="auth-title">Can't connect this app</h1>
        <FormError message={errorMessage(client.error, "This app isn't registered.")} />
        <p className="muted" style={{ fontSize: 13.5 }}>
          Start the connection again from the app. If it keeps failing, use a personal access token
          from Settings → AI Assistants &amp; MCP instead.
        </p>
      </AuthLayout>
    );
  }

  // The app asks for a business the person doesn't belong to: nothing to approve here.
  if (session?.user && businesses.data && !business) {
    return (
      <AuthLayout>
        <h1 className="auth-title">Can't connect this app</h1>
        <FormError message="This app asked for a business you don't belong to on this site." />
        <p className="muted" style={{ fontSize: 13.5 }}>
          Check the connector's address: each business has its own MCP endpoint, shown under
          Settings → AI Assistants &amp; MCP in that business.
        </p>
      </AuthLayout>
    );
  }

  const name = client.data.client_name || hostOf(clientId) || "An app";
  const publishedBy = clientId.startsWith("https://") ? hostOf(clientId) : null;
  const native = !/^https?:/.test(redirectUri);
  const loopback = isLoopback(redirectUri);
  const writeAllowed = writeRequested && accessLevel === "write";
  const member = session?.user;

  return (
    <AuthLayout>
      <h1 className="auth-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Link2 size={20} aria-hidden="true" /> Connect {name}?
      </h1>
      <p style={{ margin: "0 0 12px", fontSize: 14 }}>
        <strong>{name}</strong> wants to use your {APP_NAME} books
        {business ? (
          <>
            {" "}
            for <strong>{business.name}</strong>
          </>
        ) : null}
        {member ? (
          <>
            {" "}
            as <strong>{member.name || member.email}</strong>
          </>
        ) : null}
        .
      </p>
      <dl style={{ display: "grid", gap: 6, margin: "0 0 14px", fontSize: 13.5 }}>
        <div>
          <dt className="muted" style={{ display: "inline" }}>
            Sends you back to:{" "}
          </dt>
          <dd style={{ display: "inline", margin: 0 }}>
            <strong>{hostOf(redirectUri)}</strong>
          </dd>
        </div>
        <div>
          <dt className="muted" style={{ display: "inline" }}>
            App identity:{" "}
          </dt>
          <dd style={{ display: "inline", margin: 0 }}>
            {publishedBy ? (
              <>
                published by <strong>{publishedBy}</strong>
              </>
            ) : (
              "self-registered (the name isn't verified)"
            )}
          </dd>
        </div>
      </dl>

      {loopback || native ? (
        <div
          className="notice warn"
          role="note"
          style={{ display: "flex", gap: 8, marginBottom: 14, fontSize: 13.5 }}
        >
          <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            {loopback
              ? "Access goes to a program on this computer. "
              : "Access goes to an app installed on this device. "}
            Only continue if you started connecting from that app just now.
          </span>
        </div>
      ) : null}

      <p style={{ margin: "0 0 6px", fontSize: 13.5 }}>It will be able to:</p>
      <ul style={{ margin: "0 0 14px", paddingLeft: 20, fontSize: 13.5, display: "grid", gap: 4 }}>
        {booksRequested ? (
          <li>Read clients, invoices, estimates, expenses, payments, time and reports</li>
        ) : null}
        {writeAllowed ? <li>Create and change records</li> : null}
        {identityRequested ? <li>See your name and email address</li> : null}
        <li>Only what your role allows; you can disconnect it any time in Settings</li>
      </ul>

      {writeRequested ? (
        <fieldset
          style={{
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: "10px 12px 12px",
            margin: "0 0 16px",
            display: "grid",
            gap: 8,
          }}
        >
          <legend style={{ fontSize: 13, fontWeight: 600, padding: "0 4px" }}>Access level</legend>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 13.5 }}>
            <input
              id="oauth-access-read"
              type="radio"
              name="oauthAccessLevel"
              value="read"
              checked={accessLevel === "read"}
              onChange={() => {
                setAccessLevel("read");
                setError(null);
              }}
              style={{ marginTop: 3 }}
            />
            <label htmlFor="oauth-access-read" style={{ cursor: "pointer" }}>
              <strong>Read-only</strong> — let it look things up and run reports, but not create,
              edit or delete anything
            </label>
          </div>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 13.5 }}>
            <input
              id="oauth-access-write"
              type="radio"
              name="oauthAccessLevel"
              value="write"
              checked={accessLevel === "write"}
              onChange={() => {
                setAccessLevel("write");
                setError(null);
              }}
              style={{ marginTop: 3 }}
            />
            <label htmlFor="oauth-access-write" style={{ cursor: "pointer" }}>
              <strong>Read &amp; write</strong> — let it look things up and create, edit or delete
              records within your role's permissions
            </label>
          </div>
        </fieldset>
      ) : (
        <p className="muted" style={{ fontSize: 13.5, margin: "0 0 16px" }}>
          This app asked for read-only access.
        </p>
      )}

      {writeRequested && accessLevel === null ? (
        <p className="muted" style={{ fontSize: 12.5, margin: "-8px 0 14px" }}>
          Choose Read-only or Read &amp; write to continue.
        </p>
      ) : null}

      <FormError message={error} />
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn primary auth-submit"
          onClick={() => decide(true)}
          disabled={submitting !== null || (writeRequested && accessLevel === null)}
          style={{ flex: 1 }}
        >
          {submitting === "approve" ? "Connecting…" : "Allow"}
        </button>
        <button
          type="button"
          className="btn auth-submit"
          onClick={() => decide(false)}
          disabled={submitting !== null}
          style={{ flex: 1 }}
        >
          {submitting === "deny" ? "Cancelling…" : "Cancel"}
        </button>
      </div>
    </AuthLayout>
  );
}
