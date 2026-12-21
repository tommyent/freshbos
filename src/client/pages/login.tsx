import { useEffect, useRef, useState } from "react";
import { setTabBusiness } from "../lib/tab-business";
import type { FormEvent, ReactNode } from "react";
import { APP_NAME, FEEDBACK_URL } from "../../shared/app-info";
import { LogoMark } from "../components/Logo";
import { ApiError, apiGet, apiSend, errorMessage } from "../lib/api";
import { takeOidcError } from "../lib/oidc-error";
import { usePageTitle } from "../lib/page-title";
import { passwordProblem, MIN_PASSWORD_LENGTH } from "../lib/session";

/** Centered card layout shared by the login, password-reset and onboarding screens. */
export function AuthLayout({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className="auth-page">
      <main className={`auth-card${wide ? " wide" : ""}`}>
        <div className="auth-brand">
          <LogoMark size={36} />
          <span className="auth-brand-name">{APP_NAME}</span>
        </div>
        {children}
      </main>
      <footer className="auth-footer">
        <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
          Feedback & bug reports
        </a>
      </footer>
    </div>
  );
}

/**
 * A form-wide error (role="alert", so it's announced). Give it an `id` and point the fields it's
 * about at it (`aria-invalid` + `aria-describedby`, see `invalidProps`): when it appears, focus
 * moves to the first of those fields (WCAG 3.3.1).
 */
export function FormError({ message, id }: { message: string | null; id?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!message) return;
    ref.current?.closest("form")?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [message]);
  if (!message) return null;
  return (
    <div className="auth-error" role="alert" id={id} ref={ref}>
      {message}
    </div>
  );
}

/** Marks a field as one a FormError is about. */
export function invalidProps(error: string | null, errorId: string) {
  return error ? { "aria-invalid": true as const, "aria-describedby": errorId } : {};
}

function readResetToken(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("reset");
}

/** Team invite links are reset links with `&invite=1`: the new member sets their first password. */
function isInviteLink(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("invite") === "1";
}

export function LoginScreen({ onAuthenticated }: { onAuthenticated: () => Promise<void> }) {
  const [mode, setMode] = useState<"login" | "forgot" | "reset">(() =>
    readResetToken() ? "reset" : "login",
  );
  // The tab says which screen this is, not "Sign in" for all of them (#523).
  usePageTitle(
    mode === "forgot"
      ? "Reset password"
      : mode === "reset"
        ? isInviteLink()
          ? "Set your password"
          : "Choose a new password"
        : "Sign in",
  );
  return (
    <AuthLayout>
      {mode === "login" ? (
        <LoginForm onAuthenticated={onAuthenticated} onForgot={() => setMode("forgot")} />
      ) : null}
      {mode === "forgot" ? <ForgotPasswordForm onBack={() => setMode("login")} /> : null}
      {mode === "reset" ? (
        <ResetPasswordForm
          token={readResetToken() ?? ""}
          invite={isInviteLink()}
          onForgot={() => {
            window.history.replaceState(null, "", "/login");
            setMode("forgot");
          }}
          onSignedIn={async () => {
            // The server signs the member in when they set their password: go straight into the app.
            window.history.replaceState(null, "", "/");
            await onAuthenticated();
          }}
          onDone={() => {
            window.history.replaceState(null, "", "/login");
            setMode("login");
          }}
        />
      ) : null}
    </AuthLayout>
  );
}

function LoginForm({
  onAuthenticated,
  onForgot,
}: {
  onAuthenticated: () => Promise<void>;
  onForgot: () => void;
}) {
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsSecondFactor, setNeedsSecondFactor] = useState(false);
  const [oidc, setOidc] = useState<{ enabled: boolean; providerName: string | null }>({
    enabled: false,
    providerName: null,
  });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oidcError = params.has("oidcError");
    // Signed in through SSO with two-factor authentication on: the code step comes next.
    const twoFactor = params.get("twoFactor") === "1";
    if (oidcError) setError(takeOidcError());
    if (twoFactor) setNeedsSecondFactor(true);
    if (oidcError || twoFactor) {
      params.delete("oidcError");
      params.delete("twoFactor");
      const next = params.toString();
      window.history.replaceState(null, "", next ? `/login?${next}` : "/login");
    }
    let live = true;
    apiGet<{ enabled?: boolean; providerName?: string | null }>("/api/auth/oidc/status")
      .then((res) => {
        if (live && res?.enabled) {
          setOidc({ enabled: true, providerName: res.providerName ?? "SSO" });
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  if (needsSecondFactor) {
    return (
      <TwoFactorForm
        onAuthenticated={onAuthenticated}
        onBack={() => {
          setNeedsSecondFactor(false);
          setPassword("");
        }}
      />
    );
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!identifier.trim() || !password) {
      setError("Enter your email (or username) and password.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiSend<{ twoFactorRequired?: boolean; switchBusiness?: string }>(
        "/api/auth/login",
        "POST",
        { identifier: identifier.trim(), password },
      );
      setPassword("");
      // Signed in to the business they used last (they aren't a member of this one, #290).
      if (res.switchBusiness) setTabBusiness(res.switchBusiness);
      if (res.twoFactorRequired) {
        setNeedsSecondFactor(true);
        return;
      }
      await onAuthenticated();
    } catch (err) {
      setError(errorMessage(err, "Sign-in failed. Check your details and try again."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">Sign in</h1>
      <FormError message={error} id="login-error" />
      {oidc.enabled ? (
        <>
          <a
            href="/api/auth/oidc/start"
            className="btn auth-submit"
            style={{ textAlign: "center" }}
          >
            Sign in with {oidc.providerName || "SSO"}
          </a>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              color: "var(--text-muted)",
              fontSize: 12.5,
            }}
          >
            <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
            <span>or</span>
            <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
          </div>
        </>
      ) : null}
      <div className="field">
        <label htmlFor="login-identifier">Email or username</label>
        <input
          id="login-identifier"
          {...invalidProps(error, "login-error")}
          className="input"
          autoComplete="username"
          autoFocus
          placeholder="jane@example.com"
          value={identifier}
          onChange={(e) => setIdentifier(e.target.value)}
        />
      </div>
      <div className="field">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
          <label htmlFor="login-password">Password</label>
          <button type="button" className="link-btn" onClick={onForgot}>
            Forgot password?
          </button>
        </div>
        <input
          id="login-password"
          {...invalidProps(error, "login-error")}
          type="password"
          className="input"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      <button type="submit" className="btn primary auth-submit" disabled={submitting}>
        {submitting ? "Signing in…" : "Sign in"}
      </button>
      <p className="auth-hint">New team members join by invitation from an owner or admin.</p>
      <p className="auth-hint">
        A client? <a href="/portal">Sign in to your client account</a>.
      </p>
    </form>
  );
}

/**
 * Second sign-in step for members with two-factor authentication: a code from their authenticator
 * app, or one of their backup codes (Better Auth's two-factor plugin).
 */
function TwoFactorForm({
  onAuthenticated,
  onBack,
}: {
  onAuthenticated: () => Promise<void>;
  onBack: () => void;
}) {
  const [code, setCode] = useState("");
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [trustDevice, setTrustDevice] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const value = code.replaceAll(/\s/g, "");
    if (!value) {
      setError(useBackupCode ? "Enter a backup code." : "Enter the 6-digit code.");
      return;
    }
    setSubmitting(true);
    try {
      await apiSend(
        useBackupCode
          ? "/api/auth/two-factor/verify-backup-code"
          : "/api/auth/two-factor/verify-totp",
        "POST",
        { code: value, trustDevice },
      );
      await onAuthenticated();
    } catch (err) {
      setError(errorMessage(err, "That code didn't work. Try again."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">Two-factor authentication</h1>
      <p className="muted">
        {useBackupCode
          ? "Enter one of the backup codes you saved when you turned on two-factor authentication. Each code works once."
          : "Enter the 6-digit code from your authenticator app."}
      </p>
      <FormError message={error} id="login-code-error" />
      <div className="field">
        <label htmlFor="login-code">{useBackupCode ? "Backup code" : "Code"}</label>
        <input
          id="login-code"
          {...invalidProps(error, "login-code-error")}
          className="input"
          autoComplete="one-time-code"
          inputMode={useBackupCode ? "text" : "numeric"}
          autoFocus
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
      </div>
      <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}>
        <input
          type="checkbox"
          checked={trustDevice}
          onChange={(e) => setTrustDevice(e.target.checked)}
        />
        Don't ask again on this device for 30 days
      </label>
      <button type="submit" className="btn primary auth-submit" disabled={submitting}>
        {submitting ? "Checking…" : "Verify"}
      </button>
      <p className="auth-hint">
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            setUseBackupCode((v) => !v);
            setCode("");
            setError(null);
          }}
        >
          {useBackupCode ? "Use your authenticator app instead" : "Use a backup code instead"}
        </button>
        {" · "}
        <button type="button" className="link-btn" onClick={onBack}>
          Back to sign in
        </button>
      </p>
    </form>
  );
}

function ForgotPasswordForm({ onBack }: { onBack: () => void }) {
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setError("Enter the email address on your account.");
      return;
    }
    setSubmitting(true);
    try {
      await apiSend("/api/auth/forgot-password", "POST", { email: trimmed });
      setSent(true);
    } catch (err) {
      // 503 means the server has no email transport configured; anything else is shown as-is.
      setError(errorMessage(err, "Couldn't send a reset email. Try again later."));
    } finally {
      setSubmitting(false);
    }
  };

  if (sent) {
    return (
      <div className="auth-form">
        <h1 className="auth-title">Check your email</h1>
        <p className="muted">
          If an account exists for <strong>{email.trim()}</strong>, we've sent a link to reset your
          password.
        </p>
        <button type="button" className="btn auth-submit" onClick={onBack}>
          Back to sign in
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">Reset your password</h1>
      <p className="muted" style={{ marginTop: 0 }}>
        Enter your account email and we'll send you a reset link.
      </p>
      <FormError message={error} id="forgot-error" />
      <div className="field">
        <label htmlFor="forgot-email">Email</label>
        <input
          id="forgot-email"
          {...invalidProps(error, "forgot-error")}
          type="email"
          className="input"
          autoComplete="email"
          autoFocus
          placeholder="jane@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <button type="submit" className="btn primary auth-submit" disabled={submitting}>
        {submitting ? "Sending…" : "Send reset link"}
      </button>
      <button type="button" className="link-btn" onClick={onBack}>
        Back to sign in
      </button>
    </form>
  );
}

/** What GET /api/auth/reset-password says about a link: still usable, used up or expired, or unknown. */
export type ResetLinkState = "checking" | "valid" | "invalid" | "unknown";

/** A 400 from the check means the link is used or expired; anything else (offline, 5xx) is unknown. */
export function resetLinkStateFromError(err: unknown): ResetLinkState {
  return err instanceof ApiError && err.status === 400 ? "invalid" : "unknown";
}

function ResetPasswordForm({
  token,
  invite,
  onDone,
  onForgot,
  onSignedIn,
}: {
  token: string;
  invite: boolean;
  onDone: () => void;
  onForgot: () => void;
  onSignedIn: () => Promise<void>;
}) {
  // Check the link when the page opens, so a used or expired one says so straight away instead of
  // after a new password has been typed (#523). The check answers the same neutral purpose for
  // new and existing logins (#954), so the invitee chooses whether to set a password or sign in.
  const [linkState, setLinkState] = useState<ResetLinkState>(token ? "checking" : "invalid");
  // The business that invited them (#749), when the link names one they belong to.
  const [businessName, setBusinessName] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [tokenPurpose, setTokenPurpose] = useState<"invite" | "reset" | null>(null);
  const [inviteStep, setInviteStep] = useState<"set-password" | "sign-in">("set-password");
  useEffect(() => {
    if (!token) return;
    let live = true;
    apiGet<{ valid?: boolean; business?: string; email?: string; purpose?: "invite" | "reset" }>(
      `/api/auth/reset-password?token=${encodeURIComponent(token)}`,
    )
      .then((r) => {
        if (!live) return;
        setBusinessName(typeof r.business === "string" ? r.business : "");
        setInviteEmail(typeof r.email === "string" ? r.email : "");
        setTokenPurpose(r.purpose === "invite" || r.purpose === "reset" ? r.purpose : null);
        setLinkState(r.valid === false ? "invalid" : "valid");
      })
      .catch((err) => live && setLinkState(resetLinkStateFromError(err)));
    return () => {
      live = false;
    };
  }, [token]);
  const isInvite = invite || tokenPurpose === "invite";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const problem = passwordProblem(password, confirm);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiSend<{ user?: unknown }>("/api/auth/reset-password", "POST", {
        token,
        password,
      });
      if (res && res.user) {
        await onSignedIn();
        return;
      }
      setDone(true);
    } catch (err) {
      setError(
        errorMessage(
          err,
          isInvite
            ? "This invite link is invalid or has expired. Ask the person who invited you to send a new one."
            : "This reset link is invalid or has expired.",
        ),
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (linkState === "checking") {
    return (
      <div className="auth-form" aria-busy="true">
        <p className="muted">Checking your link…</p>
      </div>
    );
  }

  if (linkState === "invalid") {
    return (
      <div className="auth-form">
        <h1 className="auth-title">This link is invalid or has expired</h1>
        <p className="muted" style={{ marginTop: 0 }}>
          {isInvite
            ? "It may have been used already. Ask the person who invited you to send a new one, or request a password reset link for your email."
            : "Each link works once and expires after a short time. Request a new one with your email."}
        </p>
        <button type="button" className="btn primary auth-submit" onClick={onForgot}>
          Request a new reset link
        </button>
        <button type="button" className="link-btn" onClick={onDone}>
          Back to sign in
        </button>
      </div>
    );
  }

  if (done) {
    return (
      <div className="auth-form">
        <h1 className="auth-title">{isInvite ? "Password set" : "Password updated"}</h1>
        <p className="muted">
          {isInvite
            ? "Your account is ready. Sign in with your email and new password."
            : "You can now sign in with your new password."}
        </p>
        <button type="button" className="btn primary auth-submit" onClick={onDone}>
          Go to sign in
        </button>
      </div>
    );
  }

  if (isInvite && inviteStep === "sign-in") {
    return (
      <InviteSignInForm
        token={token}
        businessName={businessName}
        initialEmail={inviteEmail}
        onForgot={onForgot}
        onSignedIn={onSignedIn}
        onSetPassword={() => {
          setInviteStep("set-password");
          setError(null);
        }}
      />
    );
  }

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">{isInvite ? "Set your password" : "Choose a new password"}</h1>
      {isInvite ? (
        <p className="muted" style={{ marginTop: 0 }}>
          You've been invited to{" "}
          {businessName ? (
            <>
              join <strong>{businessName}</strong> on {APP_NAME}
            </>
          ) : (
            APP_NAME
          )}
          . Choose a password to finish setting up your account, or sign in if you already have one.
        </p>
      ) : null}
      <FormError message={error} id="reset-error" />
      <div className="field">
        <label htmlFor="reset-password">{isInvite ? "Password" : "New password"}</label>
        <input
          id="reset-password"
          name="new-password"
          {...invalidProps(error, "reset-error")}
          type="password"
          className="input"
          autoComplete="new-password"
          required
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <span className="field-hint">At least {MIN_PASSWORD_LENGTH} characters.</span>
      </div>
      <div className="field">
        <label htmlFor="reset-confirm">
          {isInvite ? "Confirm password" : "Confirm new password"}
        </label>
        <input
          id="reset-confirm"
          name="confirm-password"
          {...invalidProps(error, "reset-error")}
          type="password"
          className="input"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </div>
      <button type="submit" className="btn primary auth-submit" disabled={submitting || !token}>
        {submitting ? "Saving…" : isInvite ? "Set password" : "Set new password"}
      </button>
      {isInvite ? (
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            setInviteStep("sign-in");
            setError(null);
          }}
        >
          Already have a {APP_NAME} account? Sign in to accept
        </button>
      ) : null}
      <button type="button" className="link-btn" onClick={onDone}>
        Back to sign in
      </button>
    </form>
  );
}

/**
 * Existing-account branch of a unified invite link (#954): signs in with the person's existing
 * password without modifying it, accepting the pending invitation when their email is confirmed
 * (or confirmed by this emailed invite link).
 */
function InviteSignInForm({
  token,
  businessName,
  initialEmail,
  onForgot,
  onSignedIn,
  onSetPassword,
}: {
  token: string;
  businessName: string;
  initialEmail: string;
  onForgot: () => void;
  onSignedIn: () => Promise<void>;
  onSetPassword: () => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsSecondFactor, setNeedsSecondFactor] = useState(false);

  if (needsSecondFactor) {
    return (
      <TwoFactorForm
        onAuthenticated={onSignedIn}
        onBack={() => {
          setNeedsSecondFactor(false);
          setPassword("");
        }}
      />
    );
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiSend<{ twoFactorRequired?: boolean; switchBusiness?: string }>(
        "/api/auth/login",
        "POST",
        { identifier: email.trim(), password, inviteToken: token },
      );
      setPassword("");
      if (res.switchBusiness) setTabBusiness(res.switchBusiness);
      if (res.twoFactorRequired) {
        setNeedsSecondFactor(true);
        return;
      }
      await onSignedIn();
    } catch (err) {
      setError(errorMessage(err, "Sign-in failed. Check your details and try again."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="auth-form" noValidate>
      <h1 className="auth-title">Sign in to accept</h1>
      <p className="muted" style={{ marginTop: 0 }}>
        Sign in with your {APP_NAME} account to{" "}
        {businessName ? (
          <>
            join <strong>{businessName}</strong>
          </>
        ) : (
          "accept your invitation"
        )}
        .
      </p>
      <FormError message={error} id="invite-login-error" />
      <div className="field">
        <label htmlFor="invite-login-email">Email</label>
        <input
          id="invite-login-email"
          name="email"
          {...invalidProps(error, "invite-login-error")}
          type="email"
          className="input"
          autoComplete="username"
          spellCheck={false}
          required
          autoFocus={!initialEmail}
          placeholder="jane@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <div className="field">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
          <label htmlFor="invite-login-password">Password</label>
          <button type="button" className="link-btn" onClick={onForgot}>
            Forgot password?
          </button>
        </div>
        <input
          id="invite-login-password"
          name="password"
          {...invalidProps(error, "invite-login-error")}
          type="password"
          className="input"
          autoComplete="current-password"
          required
          autoFocus={Boolean(initialEmail)}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      <button type="submit" className="btn primary auth-submit" disabled={submitting}>
        {submitting ? "Signing in…" : "Sign in and accept"}
      </button>
      <button type="button" className="link-btn" onClick={onSetPassword}>
        New to {APP_NAME}? Set your password instead
      </button>
    </form>
  );
}
