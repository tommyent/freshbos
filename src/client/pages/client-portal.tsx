// The client portal account (/portal): a client signs in with a one-time email link and sees all of
// their invoices, estimates, payments and credits. Public page: it only calls /api/portal/*, which
// authenticates the client with its own cookie (never a team member session). Each document opens
// on its existing share page, where it can be paid or accepted.
import {
  currencyMinor,
  formatCurrencyMinor,
  fromThousandths,
  moneyDecimals,
  settleAmountText,
  toThousandths,
} from "../../shared/money";
import { cardAmountProblem, stripeCardCharge } from "../../shared/gateway-amounts";
import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { todayISO } from "../../shared/business";
import {
  documentTranslator,
  normalizeDocumentLanguage,
  usesQuotes,
} from "../../shared/document-i18n";
import type { DocumentStringKey, Translate } from "../../shared/document-i18n";
import { NarrowRowSummary } from "../components/kit/NarrowRowSummary";
import { Loading, onTabListKeyDown } from "../components/ui";
import { formatDate, money } from "../lib/format";
import {
  PublicFetchError,
  businessToCompany,
  publicGet,
  publicPost,
} from "./documents/portal-data";
import type { Raw } from "./documents/portal-data";
import { PortalShell } from "./public-portal";
import { queryClient } from "../app/query-client";
import { ClientComments } from "./documents/client-comments";
import {
  MAX_PROJECT_FILE_BYTES,
  PROJECT_FILE_ACCEPT,
  uploadProjectFile,
} from "../../shared/project-files";
import { clientPayError, clientPortalHref, withPageBusiness } from "./documents/portal-data";
import {
  payWithSavedMethod,
  savedMethodExpires,
  savedMethodName,
  usePaymentAction,
  SavedMethodPay,
} from "./documents/saved-method-pay";
import type { SavedMethod } from "./documents/saved-method-pay";
import { DecimalInput } from "../components/decimal-input";

type Money = { currencyCode: string; amount: string };

type PortalInvoice = {
  token: string;
  payable: boolean;
  payment: {
    allowPartial: boolean;
    minimum: string;
    depositDue: string | null;
    /** A payment schedule's next installment, still owed. */
    installmentDue?: string | null;
  } | null;
  invoiceNumber: string;
  status: string;
  createDate: string;
  dueDate: string;
  amount: string;
  paidAmount: string;
  outstanding: string;
  currencyCode: string;
  url: string;
};
type PortalEstimate = {
  token: string;
  estimateNumber: string;
  status: string;
  isProposal: boolean;
  createDate: string;
  amount: string;
  currencyCode: string;
  url: string;
};
type PortalPayment = {
  date: string;
  amount: string;
  currencyCode: string;
  type: string;
  invoiceNumber: string;
  /** What was refunded of it (#699), or null. */
  refunded?: string | null;
};
type PortalCredit = {
  creditNumber: string;
  date: string;
  description: string;
  amount: string;
  remaining: string;
  currencyCode: string;
  status: string;
};
type PortalProjectFile = {
  fileSourceId: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
  /** This person shared it (and may remove it). */
  mine?: boolean;
};
type PortalProject = {
  id: string;
  title: string;
  description: string;
  dueDate: string;
  complete: boolean;
  files: PortalProjectFile[];
};
type PortalDocuments = {
  client: { name: string; currencyCode?: string };
  business: Raw;
  onlinePayment: boolean;
  documentLocale?: { language: string; locale: string; quotes?: boolean };
  totals: { outstanding: Money[]; credit: Money[] };
  invoices: PortalInvoice[];
  estimates: PortalEstimate[];
  payments: PortalPayment[];
  credits: PortalCredit[];
  /** Projects the client was invited to (older servers don't send it). */
  projects?: PortalProject[];
};
/** An agreement sent to the client (GET /api/portal/agreements). */
type PortalAgreement = {
  id: string;
  number: string;
  title: string;
  status: string;
  sentAt: string | null;
  completedAt: string | null;
  /** The signed-in address is one of its signers (null: read only). */
  you: { status: string; signedAt: string | null } | null;
  /** Waiting for the signed-in address's signature now. */
  awaitingYou: boolean;
  hasSignedPdf: boolean;
};
type SessionPayload = {
  authenticated: boolean;
  client?: { name: string; email: string };
  /** The client's own address or a contact the business added; invited team members can't manage the team. */
  canManageTeam?: boolean;
  /** "documents": an invited team member who sees invoices and estimates only (#555). */
  access?: "full" | "documents";
  business?: Raw;
  error?: string;
};

/** The one-time token from an emailed link (`/portal#token=...`). Kept in the fragment so it never reaches logs. */
function readLinkToken(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash.replace(/^#/, "");
  return new URLSearchParams(hash).get("token");
}

/**
 * Drops the link's token; a "Request card details" link keeps `?card=add`, and a project invite
 * keeps `?project=<id>` (#554), for after sign-in.
 */
function clearLinkToken() {
  const params = new URLSearchParams(window.location.search);
  const project = readProjectParam();
  window.history.replaceState(
    null,
    "",
    withPageBusiness(
      params.get("card") === "add"
        ? "/portal?card=add"
        : project
          ? `/portal?project=${encodeURIComponent(project)}`
          : "/portal",
    ),
  );
}

/** `?project=<id>`: a project invite's link opens that project once signed in (#554). */
function readProjectParam(): string | null {
  if (typeof window === "undefined") return null;
  const v = new URLSearchParams(window.location.search).get("project");
  return v && v.length <= 200 ? v : null;
}

/**
 * Before sign-in the client isn't known: the browser's language when BosBooks writes it, else the
 * business's. Once signed in, the dashboard uses the client's own language.
 */
function signedOutTranslator(business?: Raw): Translate {
  const fromBrowser =
    typeof navigator === "undefined"
      ? []
      : [...(navigator.languages ?? []), navigator.language].map(normalizeDocumentLanguage);
  const businessLocale = typeof business?.locale === "string" ? business.locale : null;
  const language = fromBrowser.find(Boolean) ?? normalizeDocumentLanguage(businessLocale) ?? "en";
  return documentTranslator(language, { quotes: usesQuotes(businessLocale) });
}

export function ClientPortalPage() {
  const [linkToken, setLinkToken] = useState<string | null>(() => readLinkToken());
  const [session, setSession] = useState<SessionPayload | null>(null);

  const loadSession = async () => {
    try {
      setSession(await publicGet<SessionPayload>("/api/portal/session"));
    } catch (err) {
      setSession({
        authenticated: false,
        error: err instanceof Error ? err.message : "Couldn't reach the server.",
      });
    }
  };

  useEffect(() => {
    void loadSession();
  }, []);

  // An emailed link opened in the tab that shows "Check your email" only changes the fragment, so
  // the page doesn't reload: pick the token up when the fragment changes.
  useEffect(() => {
    const onHashChange = () => {
      const token = readLinkToken();
      if (token) setLinkToken(token);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const company = businessToCompany(session?.business);
  const t = signedOutTranslator(session?.business);

  if (linkToken) {
    return (
      <PortalShell company={company}>
        <ConfirmLink
          t={t}
          token={linkToken}
          onSignedIn={async () => {
            clearLinkToken();
            setLinkToken(null);
            await loadSession();
          }}
          onCancel={() => {
            clearLinkToken();
            setLinkToken(null);
          }}
        />
      </PortalShell>
    );
  }
  if (!session) return <Loading />;
  if (!session.authenticated) {
    return (
      <PortalShell company={company}>
        <RequestLinkForm t={t} />
      </PortalShell>
    );
  }
  return (
    <Dashboard
      onSignedOut={loadSession}
      fallbackT={t}
      canManageTeam={session.canManageTeam !== false}
      limited={session.access === "documents"}
    />
  );
}

function Card({ children, narrow }: { children: ReactNode; narrow?: boolean }) {
  return (
    <div
      className="card pad"
      style={{ maxWidth: narrow ? 460 : undefined, margin: narrow ? "48px auto" : undefined }}
    >
      {children}
    </div>
  );
}

function RequestLinkForm({ t }: { t: Translate }) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!email.trim()) {
      setError(t("enterEmailError"));
      return;
    }
    setState("sending");
    try {
      const res = await publicPost("/api/portal/request-link", { email: email.trim() });
      if (!res.ok) {
        setState("idle");
        setError(
          res.status === 429
            ? t("tooManyAttempts")
            : res.status === 400
              ? t("enterEmailError")
              : t("signInLinkError"),
        );
        return;
      }
      setState("sent");
    } catch {
      setState("idle");
      setError(t("signInLinkError"));
    }
  };

  if (state === "sent") {
    return (
      <Card narrow>
        <h1 style={{ marginTop: 0, fontSize: 24 }}>{t("checkYourEmail")}</h1>
        <p className="muted">{t("signInLinkSent")}</p>
        <button type="button" className="link-btn" onClick={() => setState("idle")}>
          {t("useDifferentAddress")}
        </button>
      </Card>
    );
  }

  return (
    <Card narrow>
      <form onSubmit={submit} noValidate>
        <h1 style={{ marginTop: 0, fontSize: 24 }}>{t("signInTitle")}</h1>
        <p className="muted" style={{ marginTop: 0 }}>
          {t("signInIntro")}
        </p>
        {error ? (
          <div
            className="form-error"
            role="alert"
            style={{ color: "var(--danger-text)", marginBottom: 12 }}
          >
            {error}
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="portal-email">{t("emailLabel")}</label>
          <input
            id="portal-email"
            type="email"
            className="input"
            autoComplete="email"
            autoFocus
            placeholder="jane@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <button
          type="submit"
          className="btn primary"
          disabled={state === "sending"}
          style={{ width: "100%" }}
        >
          {state === "sending" ? t("sending") : t("sendSignInLink")}
        </button>
      </form>
    </Card>
  );
}

/** Signing in is a deliberate click, so a mail scanner that opens the link can't use it up. */
function ConfirmLink({
  t,
  token,
  onSignedIn,
  onCancel,
}: {
  t: Translate;
  token: string;
  onSignedIn: () => Promise<void>;
  onCancel: () => void;
}) {
  const [state, setState] = useState<"idle" | "working" | "failed">("idle");
  const [error, setError] = useState("");

  const confirm = async () => {
    setState("working");
    try {
      const res = await publicPost("/api/portal/verify", { token });
      if (res.ok) {
        await onSignedIn();
        return;
      }
      setError(res.status === 429 ? t("tooManyAttempts") : t("invalidSignInLink"));
    } catch {
      setError(t("signInError"));
    }
    setState("failed");
  };

  return (
    <Card narrow>
      {state === "failed" ? (
        <>
          <h1 style={{ marginTop: 0, fontSize: 24 }}>{t("linkDidntWork")}</h1>
          <p className="muted">{error}</p>
          <button type="button" className="btn primary" onClick={onCancel}>
            {t("requestNewLink")}
          </button>
        </>
      ) : (
        <>
          <h1 style={{ marginTop: 0, fontSize: 24 }}>{t("signInTitle")}</h1>
          <p className="muted">{t("continueToAccount")}</p>
          <button
            type="button"
            className="btn primary"
            disabled={state === "working"}
            onClick={confirm}
            style={{ width: "100%" }}
          >
            {state === "working" ? t("signingIn") : t("continue")}
          </button>
        </>
      )}
    </Card>
  );
}

type Tab = "invoices" | "estimates" | "payments" | "credits" | "team" | "projects" | "agreements";

type CommentTarget = { kind: "invoice" | "estimate"; token: string; number: string };

function Dashboard({
  onSignedOut,
  fallbackT,
  canManageTeam,
  limited,
}: {
  onSignedOut: () => Promise<void>;
  fallbackT: Translate;
  canManageTeam: boolean;
  /** Invoices and estimates only (#555): no payments, credits, team, projects, agreements or card. */
  limited: boolean;
}) {
  const [docs, setDocs] = useState<PortalDocuments | null>(null);
  const [agreements, setAgreements] = useState<PortalAgreement[]>([]);
  const [error, setError] = useState(false);
  const [commentsFor, setCommentsFor] = useState<CommentTarget | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("invoices");
  const [checkoutResult] = useState(() => readCheckoutResult());
  const [linkedProject] = useState(() => readProjectParam());

  const loadDocs = (first = false) =>
    publicGet<{ data: PortalDocuments }>("/api/portal/documents")
      .then((res) => {
        setDocs(res.data);
        // A project invite's link: open that project (only one the client was invited to).
        if (first && linkedProject && res.data.projects?.some((p) => p.id === linkedProject)) {
          setTab("projects");
          setProjectId(linkedProject);
        }
      })
      .catch((err) => {
        if (err instanceof PublicFetchError && err.status === 401) void onSignedOut();
        else setError(true);
      });

  useEffect(() => {
    if (checkoutResult || linkedProject) window.history.replaceState(null, "", clientPortalHref());
    void loadDocs(true);
    // Agreements sent to the client (#408); the tab shows when there are any.
    if (limited) return;
    publicGet<{ data: PortalAgreement[] }>("/api/portal/agreements")
      .then((res) => setAgreements(res.data))
      .catch(() => undefined);
  }, []);

  const signOut = async () => {
    await publicPost("/api/portal/logout", {}).catch(() => undefined);
    // Forget everything this client's session loaded (an agreement page kept in the query cache),
    // and load the sign-in page afresh, so Back on a shared computer can't show their documents.
    queryClient.clear();
    window.location.replace(clientPortalHref());
    await onSignedOut();
  };

  const company = businessToCompany(docs?.business);
  const t = docs
    ? documentTranslator(docs.documentLocale?.language, docs.documentLocale)
    : fallbackT;
  const locale = docs?.documentLocale?.locale;
  const actions = (
    <button type="button" className="btn" onClick={signOut}>
      {t("signOut")}
    </button>
  );

  if (error) {
    return (
      <PortalShell company={company} actions={actions}>
        <Card narrow>
          <h1 style={{ marginTop: 0, fontSize: 24 }}>{t("accountLoadError")}</h1>
          <p className="muted">{t("accountLoadErrorDetail")}</p>
        </Card>
      </PortalShell>
    );
  }
  if (!docs) return <Loading />;

  const tabs: Array<[Tab, string, number | null]> = [
    ["invoices", t("invoicesTab"), docs.invoices.length],
    ["estimates", t("estimatesTab"), docs.estimates.length],
    ...(limited
      ? []
      : ([
          ["payments", t("paymentsTab"), docs.payments.length],
          ["credits", t("creditsTab"), docs.credits.length],
          ["team", t("teamTab"), null],
        ] as Array<[Tab, string, number | null]>)),
    ...(docs.projects?.length
      ? [["projects", t("projectsTab"), docs.projects.length] as [Tab, string, number]]
      : []),
    ...(agreements.length
      ? [["agreements", t("agreementsTab"), agreements.length] as [Tab, string, number]]
      : []),
  ];
  const openedProject = docs.projects?.find((p) => p.id === projectId) ?? null;
  const openProject = (id: string) => {
    setProjectId(id);
    requestAnimationFrame(() =>
      document.getElementById("portal-project")?.scrollIntoView({ behavior: "smooth" }),
    );
  };
  const openComments = (target: CommentTarget) => {
    setCommentsFor(target);
    requestAnimationFrame(() =>
      document.getElementById("portal-comments")?.scrollIntoView({ behavior: "smooth" }),
    );
  };

  return (
    <PortalShell company={company} actions={actions}>
      <h1 style={{ margin: "0 0 4px", fontSize: 22, color: "var(--text)" }}>{docs.client.name}</h1>
      <p className="muted" style={{ margin: "0 0 16px" }}>
        {t("yourDocumentsFrom", { business: company.name || t("theSender") })}
        {limited ? ` ${t("portalLimitedAccessNote")}` : null}
      </p>
      {checkoutResult ? (
        <div
          className="card pad"
          role="status"
          style={{
            marginBottom: 16,
            borderColor: checkoutResult === "success" ? "var(--success)" : undefined,
          }}
        >
          {checkoutResult === "success" ? t("portalCheckoutSuccess") : t("portalCheckoutCancelled")}
        </div>
      ) : null}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
          gap: 12,
          marginBottom: 16,
        }}
      >
        <Stat
          label={t("outstanding")}
          values={docs.totals.outstanding}
          locale={locale}
          currencyCode={docs.client.currencyCode}
        />
        {limited ? null : (
          <Stat
            label={t("availableCredit")}
            values={docs.totals.credit}
            locale={locale}
            currencyCode={docs.client.currencyCode}
          />
        )}
      </div>
      <div
        className="tabs portal-tabs"
        role="tablist"
        onKeyDown={onTabListKeyDown}
        style={{ marginBottom: 12 }}
      >
        {tabs.map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            tabIndex={tab === key ? 0 : -1}
            className={`tab${tab === key ? " active" : ""}`}
            onClick={() => {
              setTab(key);
              setCommentsFor(null);
            }}
          >
            {count === null ? label : `${label} (${count})`}
          </button>
        ))}
      </div>
      <div className="card" style={{ overflow: "hidden" }}>
        <div className="table-wrap">
          {tab === "invoices" ? (
            <InvoiceTable
              rows={docs.invoices}
              onlinePayment={docs.onlinePayment}
              timezone={typeof docs.business?.timezone === "string" ? docs.business.timezone : ""}
              t={t}
              locale={locale}
              onComments={openComments}
              onChanged={() => void loadDocs()}
            />
          ) : null}
          {tab === "estimates" ? (
            <EstimateTable rows={docs.estimates} t={t} locale={locale} onComments={openComments} />
          ) : null}
          {tab === "payments" ? <PaymentTable rows={docs.payments} t={t} locale={locale} /> : null}
          {tab === "credits" ? <CreditTable rows={docs.credits} t={t} locale={locale} /> : null}
          {tab === "team" ? (
            <TeamSection
              t={t}
              locale={locale}
              business={company.name || t("theSender")}
              canManage={canManageTeam}
            />
          ) : null}
          {tab === "agreements" ? <AgreementTable rows={agreements} t={t} locale={locale} /> : null}
          {tab === "projects" ? (
            <ProjectList
              rows={docs.projects ?? []}
              t={t}
              locale={locale}
              selected={projectId}
              onOpen={openProject}
            />
          ) : null}
        </div>
      </div>
      {tab === "projects" && openedProject ? (
        <div id="portal-project">
          <ProjectPanel
            project={openedProject}
            t={t}
            locale={locale}
            business={company.name || t("theSender")}
          />
        </div>
      ) : null}
      {commentsFor ? (
        <div id="portal-comments">
          <h2 style={{ margin: "20px 0 0", fontSize: 17 }}>
            {t(commentsFor.kind === "invoice" ? "invoiceNo" : "estimateNo", {
              number: commentsFor.number,
            })}
          </h2>
          <ClientComments
            key={`${commentsFor.kind}:${commentsFor.token}`}
            t={t}
            locale={locale}
            business={company.name || t("theSender")}
            listUrl={withPageBusiness(
              `/api/portal/comments?kind=${commentsFor.kind}&token=${encodeURIComponent(commentsFor.token)}`,
            )}
            postUrl={withPageBusiness("/api/portal/comments")}
            extraBody={{ kind: commentsFor.kind, token: commentsFor.token }}
          />
        </div>
      ) : null}
      {limited ? null : (
        <SavedCardSection
          t={t}
          locale={locale}
          canRemove={canManageTeam}
          business={company.name || t("theSender")}
        />
      )}
    </PortalShell>
  );
}

function Stat({
  label,
  values,
  locale,
  currencyCode,
}: {
  label: string;
  values: Money[];
  locale?: string;
  /** The client's currency: a zero total is shown in it. */
  currencyCode?: string;
}) {
  return (
    <div className="card stat-card pad">
      <div className="label">{label}</div>
      <div className="value">
        {values.length === 0
          ? money(0, currencyCode, locale)
          : values.map((v) => (
              <div key={v.currencyCode}>{money(v.amount, v.currencyCode, locale)}</div>
            ))}
      </div>
    </div>
  );
}

function Empty({ cols, children }: { cols: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={cols} className="muted" style={{ textAlign: "center", padding: 24 }}>
        {children}
      </td>
    </tr>
  );
}

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1).replaceAll("_", " ") : "");

const ESTIMATE_STATUS_KEYS: Record<string, DocumentStringKey> = {
  sent: "statusSent",
  viewed: "statusViewed",
  accepted: "statusAccepted",
  declined: "statusDeclined",
  invoiced: "statusInvoiced",
};

function invoiceBadge(
  inv: PortalInvoice,
  today: string,
  t: Translate,
): { paid: boolean; label: string; tone: string } {
  const outstanding = Number(inv.outstanding);
  const total = Number(inv.amount);
  if (inv.status.toLowerCase() === "paid" || (total > 0 && outstanding <= 0))
    return { paid: true, label: t("badgePaid"), tone: "green" };
  if (inv.dueDate && inv.dueDate.slice(0, 10) < today)
    return { paid: false, label: t("badgeOverdue"), tone: "red" };
  if (outstanding < total) return { paid: false, label: t("badgePartial"), tone: "amber" };
  return { paid: false, label: t("badgeDue"), tone: "blue" };
}

function CommentsButton({ t, onClick }: { t: Translate; onClick: () => void }) {
  return (
    <button type="button" className="btn" onClick={onClick} style={{ marginRight: 6 }}>
      {t("comments")}
    </button>
  );
}

/** `?checkout=success|cancelled` from Stripe's redirect back to the portal. */
function readCheckoutResult(): "success" | "cancelled" | null {
  if (typeof window === "undefined") return null;
  const v = new URLSearchParams(window.location.search).get("checkout");
  return v === "success" || v === "cancelled" ? v : null;
}

/** Amounts in minor units, so sums are exact. */
// Exact for every amount BosBooks keeps (KWD has 3 decimals).
const toMinor = (v: string) => toThousandths(v || "0");
const fromMinor = (m: number) => fromThousandths(m);

/**
 * The invoice list, with checkboxes to pay several outstanding invoices in one Checkout (FreshBooks:
 * "Pay Outstanding Invoices"). Each selected invoice pays its balance, or what its own rules allow
 * (the deposit still due, or a partial amount); the server checks every amount again.
 */
function InvoiceTable({
  rows,
  onlinePayment,
  timezone,
  t,
  locale,
  onComments,
  onChanged,
}: {
  rows: PortalInvoice[];
  onlinePayment: boolean;
  /** The business's timezone: an invoice is overdue from the business's next day, as on the invoice link. */
  timezone: string;
  t: Translate;
  locale?: string;
  onComments: (target: CommentTarget) => void;
  /** A payment with the saved method went through, or one was refused: the list is read again. */
  onChanged: () => void;
}) {
  const today = todayISO(timezone || "UTC");
  const payableRows = onlinePayment ? rows.filter((r) => r.payable) : [];
  const canPay = payableRows.length > 0;
  // Every invoice can be selected to download; payable ones can also be paid together.
  const canSelect = rows.length > 0;
  const [selected, setSelected] = useState<Record<string, { amount: string; refused?: boolean }>>(
    {},
  );
  const [amountVersion, setAmountVersion] = useState(0);
  const payment = usePaymentAction();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [savedVersion, setSavedVersion] = useState(0);

  const chosen = payableRows.filter((r) => r.token in selected);
  const currencies = [...new Set(chosen.map((r) => r.currencyCode))];
  const mixed = currencies.length > 1;
  // What Stripe charges: each invoice's amount rounded up to one it can charge (KWD in 0.010s; #523).
  const totalMinor = chosen.reduce(
    (sum, r) =>
      sum +
      toThousandths(
        formatCurrencyMinor(
          stripeCardCharge(
            currencyMinor(selected[r.token].amount || "0", r.currencyCode),
            0,
            r.currencyCode,
          ).chargeMinor,
          r.currencyCode,
        ),
      ),
    0,
  );
  const selectedRows = rows.filter((r) => r.token in selected);
  const allSelected = canSelect && selectedRows.length === rows.length;

  const fullAmount = (inv: PortalInvoice) =>
    inv.payment?.allowPartial
      ? settleAmountText(inv.outstanding, inv.currencyCode)
      : inv.outstanding;
  const toggle = (inv: PortalInvoice, on: boolean) => {
    setError(null);
    setNotice(null);
    setSelected((prev) => {
      const next = { ...prev };
      if (on) next[inv.token] = { amount: fullAmount(inv) };
      else delete next[inv.token];
      return next;
    });
  };
  // An update that lands after the invoice was unchecked doesn't select it again.
  const setAmount = (token: string, amount: string) =>
    setSelected((prev) =>
      token in prev ? { ...prev, [token]: { ...prev[token], amount } } : prev,
    );

  const amountProblem = (inv: PortalInvoice, value = selected[inv.token].amount) => {
    const amount = toMinor(value);
    const outstanding = toMinor(inv.outstanding);
    if (amount === outstanding && amount > 0) return null;
    if (inv.payment?.depositDue && amount === toMinor(inv.payment.depositDue)) return null;
    if (inv.payment?.installmentDue && amount === toMinor(inv.payment.installmentDue)) return null;
    if (!inv.payment?.allowPartial) return t("invalidPayAmount");
    if (amount <= 0 || amount < toMinor(inv.payment.minimum) || amount > outstanding)
      return t("enterAmountBetween", {
        min: money(inv.payment.minimum, inv.currencyCode, locale),
        max: money(inv.outstanding, inv.currencyCode, locale),
      });
    return cardAmountProblem(
      currencyMinor(value, inv.currencyCode),
      currencyMinor(inv.outstanding, inv.currencyCode),
      inv.currencyCode,
    )?.message;
  };
  const invalid = chosen.some((inv) => selected[inv.token].refused || amountProblem(inv));
  /** What a payment sends: refused when the invoice has changed since. */
  const shownAmount = (inv: PortalInvoice) => ({
    token: inv.token,
    amount: selected[inv.token].amount,
    currencyCode: inv.currencyCode,
  });

  // The list was read again: an amount that can't be paid any more becomes the balance due now.
  useEffect(() => {
    const stale = rows.filter((r) => r.token in selected && amountProblem(r));
    if (stale.length === 0) return;
    setSelected((prev) => ({
      ...prev,
      ...Object.fromEntries(stale.map((r) => [r.token, { amount: fullAmount(r) }])),
    }));
    setAmountVersion((v) => v + 1);
  }, [rows]);

  const pay = async () => {
    if (!payment.begin("checkout")) return;
    setError(null);
    try {
      const res = await publicPost<{ url?: string }>("/api/portal/checkout", {
        invoices: chosen.map(shownAmount),
      });
      if (res.ok && res.data.url) {
        window.location.assign(res.data.url);
        return;
      }
      setError(clientPayError(t, res));
      // An invoice can have changed: show what is due now.
      onChanged();
    } catch {
      setError(t("payError"));
    }
    payment.finish();
  };

  // The account holder's saved card or bank account pays the selection in one charge (#553, #604),
  // when the server says it can pay these (theirs, payable, a currency the method takes; one
  // currency, so asking about the first is enough).
  const savedTarget = chosen.length > 0 && !mixed ? chosen[0] : null;

  const payWithSaved = async (method: SavedMethod) => {
    if (!savedTarget || !payment.begin("saved")) return;
    setError(null);
    setNotice(null);
    const outcome = await payWithSavedMethod(t, method, {
      invoices: chosen.map(shownAmount),
      formatAmount: (amount) => money(amount, savedTarget.currencyCode, locale),
    });
    payment.finish();
    if (outcome.kind === "confirm") {
      // The bank wants the cardholder to confirm: Checkout asks them.
      await pay();
      return;
    }
    if (outcome.kind === "error") {
      setError(outcome.message);
      setSavedVersion((v) => v + 1);
      onChanged();
      return;
    }
    setNotice(outcome.message);
    setSelected({});
    setSavedVersion((v) => v + 1);
    onChanged();
  };

  const amountControl = (inv: PortalInvoice) => {
    if (!(inv.token in selected) || !inv.payment) return null;
    const { amount: value, refused } = selected[inv.token];
    if (inv.payment.allowPartial) {
      const problem = refused ? null : amountProblem(inv);
      const errorId = `amount-error-${inv.token}`;
      return (
        <>
          <DecimalInput
            key={amountVersion}
            currency={inv.currencyCode}
            className="input"
            aria-label={`${t("amountToPay")} (${inv.invoiceNumber})`}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? errorId : undefined}
            maxDecimals={moneyDecimals(inv.currencyCode)}
            value={value}
            onRefusedChange={(message) => {
              if (!!message !== !!refused)
                setSelected((prev) =>
                  inv.token in prev
                    ? { ...prev, [inv.token]: { ...prev[inv.token], refused: !!message } }
                    : prev,
                );
            }}
            onValueChange={(_, text) => setAmount(inv.token, text)}
            style={{ width: 120, marginTop: 4, textAlign: "right" }}
          />
          {problem ? (
            <span className="decimal-refused" id={errorId} role="alert">
              {problem}
            </span>
          ) : null}
        </>
      );
    }
    const choice = inv.payment.installmentDue
      ? { amount: inv.payment.installmentDue, key: "portalInstallmentOption" as const }
      : inv.payment.depositDue
        ? { amount: inv.payment.depositDue, key: "portalDepositOption" as const }
        : null;
    if (choice) {
      return (
        <select
          className="input"
          aria-label={`${t("amountToPay")} (${inv.invoiceNumber})`}
          value={value}
          onChange={(e) => setAmount(inv.token, e.target.value)}
          style={{ marginTop: 4 }}
        >
          <option value={inv.outstanding}>
            {t("portalFullOption", { amount: money(inv.outstanding, inv.currencyCode, locale) })}
          </option>
          <option value={choice.amount}>
            {t(choice.key, { amount: money(choice.amount, inv.currencyCode, locale) })}
          </option>
        </select>
      );
    }
    return null;
  };

  return (
    <>
      {canSelect ? (
        <div
          className="pad"
          style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}
        >
          {canPay ? <strong>{t("portalPayOutstanding")}</strong> : null}
          <p className="muted" style={{ margin: "4px 0 8px" }}>
            {canPay ? `${t("portalSelectToPay")} ` : ""}
            {t("portalSelectToDownload")}
          </p>
          {selectedRows.length > 0 ? (
            <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              {chosen.length > 0 ? (
                <>
                  <span>{t("portalSelectedCount", { count: chosen.length })}</span>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={!!payment.pending || mixed || invalid}
                    onClick={pay}
                  >
                    {payment.pending === "checkout"
                      ? t("openingCheckout")
                      : invalid || mixed
                        ? t("payNoAmount")
                        : t("payAmount", {
                            amount: money(fromMinor(totalMinor), currencies[0], locale),
                          })}
                  </button>
                  {savedTarget ? (
                    <SavedMethodPay
                      t={t}
                      locale={locale}
                      token={savedTarget.token}
                      version={savedVersion}
                      hidden={invalid}
                      pending={payment.pending}
                      onPay={payWithSaved}
                    />
                  ) : null}
                </>
              ) : null}
              <DownloadButton t={t} invoices={selectedRows.map((r) => r.token)} />
            </div>
          ) : null}
          {mixed ? (
            <div role="alert" style={{ color: "var(--danger-text)", marginTop: 8 }}>
              {t("portalOneCurrency")}
            </div>
          ) : null}
          {error ? (
            <div role="alert" style={{ color: "var(--danger-text)", marginTop: 8 }}>
              {error}
            </div>
          ) : null}
          {notice ? (
            <div role="status" style={{ color: "var(--success)", marginTop: 8 }}>
              {notice}
            </div>
          ) : null}
        </div>
      ) : null}
      <table className="tbl">
        <thead>
          <tr>
            {canSelect ? (
              <th style={{ width: 32 }}>
                <input
                  type="checkbox"
                  aria-label={t("portalSelectAll")}
                  checked={allSelected}
                  onChange={(e) => {
                    setError(null);
                    // Reset retained text too, even when 75.550 and 75.55 compare equal.
                    if (e.target.checked) setAmountVersion((v) => v + 1);
                    setSelected(
                      e.target.checked
                        ? Object.fromEntries(rows.map((r) => [r.token, { amount: fullAmount(r) }]))
                        : {},
                    );
                  }}
                />
              </th>
            ) : null}
            <th>{t("invoice")}</th>
            <th>{t("date")}</th>
            <th>{t("dueDate")}</th>
            <th>{t("status")}</th>
            <th style={{ textAlign: "right" }}>{t("total")}</th>
            <th style={{ textAlign: "right" }}>{t("outstanding")}</th>
            <th>
              <span className="sr-only">{t("actions")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? <Empty cols={canSelect ? 8 : 7}>{t("noInvoicesYet")}</Empty> : null}
          {rows.map((inv) => {
            const badge = invoiceBadge(inv, today, t);
            const selectable = canSelect;
            return (
              <tr key={inv.url}>
                {canSelect ? (
                  <td>
                    {selectable ? (
                      <input
                        type="checkbox"
                        aria-label={t("portalSelectInvoice", { number: inv.invoiceNumber })}
                        checked={inv.token in selected}
                        onChange={(e) => toggle(inv, e.target.checked)}
                      />
                    ) : null}
                  </td>
                ) : null}
                <td>
                  {inv.invoiceNumber || "—"}
                  <NarrowRowSummary>
                    <span>
                      {money(badge.paid ? inv.amount : inv.outstanding, inv.currencyCode, locale)}
                    </span>
                    <span className={`badge ${badge.tone}`}>{badge.label}</span>
                  </NarrowRowSummary>
                  <a className="btn list-narrow-action" href={inv.url}>
                    {badge.paid ? t("view") : t("viewAndPay")}
                  </a>
                </td>
                <td>{formatDate(inv.createDate, locale)}</td>
                <td>{formatDate(inv.dueDate, locale)}</td>
                <td>
                  <span className={`badge ${badge.tone}`}>{badge.label}</span>
                </td>
                <td style={{ textAlign: "right" }}>
                  {money(inv.amount, inv.currencyCode, locale)}
                </td>
                <td style={{ textAlign: "right" }}>
                  {money(inv.outstanding, inv.currencyCode, locale)}
                  {amountControl(inv)}
                </td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <CommentsButton
                    t={t}
                    onClick={() =>
                      onComments({ kind: "invoice", token: inv.token, number: inv.invoiceNumber })
                    }
                  />
                  <a className="btn list-wide-action" href={inv.url}>
                    {badge.paid ? t("view") : t("viewAndPay")}
                  </a>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

type PortalSavedMethod = {
  id: string;
  isDefault: boolean;
  expired?: boolean;
  kind?: "card" | "bank";
  brand: string;
  bankName?: string | null;
  last4: string;
  expMonth: number | null;
  expYear: number | null;
  label?: string;
};

type SavedCardPayload = {
  /** The default saved method (older field; `methods` lists them all). */
  data: PortalSavedMethod | null;
  /** Every saved card and bank account, the default first (#1252). */
  methods?: PortalSavedMethod[];
  autoBill: boolean;
  /** The account holder can add a payment method (Stripe is set up). */
  canAdd?: boolean;
  /** The signed-in person may remove saved methods and pick the default (the account holder). */
  canManage?: boolean;
  /** A bank account they added is waiting for Stripe to verify it. */
  verifying?: boolean;
};

type CardSetupStatus = {
  status: "saved" | "verifying" | "open" | "none";
  data: SavedCardPayload["data"];
};

/** `?card=add` (the owner's "Request card details" link) or `?card=saved|cancelled` (back from Stripe). */
function readCardParam(): "add" | "saved" | "cancelled" | null {
  if (typeof window === "undefined") return null;
  const v = new URLSearchParams(window.location.search).get("card");
  return v === "add" || v === "saved" || v === "cancelled" ? v : null;
}

/**
 * The cards and bank accounts saved for automatic payments (FreshBooks: "Manage Payments" → "Update
 * Credit Card"; several since #1252): the account holder can add one without paying anything, pick
 * the default (what AutoPay charges unless the business chose another card for a recurring invoice)
 * or remove one. Hidden when there is none and none can be added.
 */
function SavedCardSection({
  t,
  locale,
  canRemove,
  business,
}: {
  t: Translate;
  locale?: string;
  /** Only the account holder manages the saved methods; an invited team member just sees them. */
  canRemove: boolean;
  business: string;
}) {
  const [card, setCard] = useState<SavedCardPayload | null>(null);
  // What's running: opening Stripe, or removing / making default one method (its id).
  const [state, setState] = useState<
    { kind: "idle" } | { kind: "opening" } | { kind: "removing" | "defaulting"; id: string }
  >({ kind: "idle" });
  // Set the moment a click starts, so a second click in the same tick (before React re-renders the
  // disabled button) does nothing.
  const busy = useRef(false);
  // What was removed: a bank account is named as one (#363).
  const [removed, setRemoved] = useState<false | "card" | "bank">(false);
  const [error, setError] = useState<string | null>(null);
  const [makeDefault, setMakeDefault] = useState(true);
  const [param] = useState(() => readCardParam());
  const [setupStatus, setSetupStatus] = useState<CardSetupStatus["status"] | null>(null);

  const load = () =>
    publicGet<SavedCardPayload>("/api/portal/saved-card")
      .then((res) => {
        setCard(res);
        // Opened from "Request card details": bring the section into view once it's shown.
        if (param === "add")
          requestAnimationFrame(() =>
            document.getElementById("portal-payment-method")?.scrollIntoView({ block: "center" }),
          );
      })
      .catch(() => setCard(null));

  useEffect(() => {
    if (param) window.history.replaceState(null, "", clientPortalHref());
    if (param === "saved") {
      // Back from Stripe: recorded now if its webhook hasn't arrived yet.
      publicGet<CardSetupStatus>("/api/portal/card-setup")
        .then((res) => setSetupStatus(res.status))
        .catch(() => undefined)
        .finally(() => void load());
    } else {
      void load();
    }
  }, []);

  const methods: PortalSavedMethod[] = card ? (card.methods ?? (card.data ? [card.data] : [])) : [];
  if (!card || (!methods.length && !card.canAdd)) {
    return removed ? (
      <div className="card pad" role="status" style={{ marginTop: 16 }}>
        {t(removed === "bank" ? "bankRemoved" : "cardRemoved")}
      </div>
    ) : null;
  }
  // The server says who manages them; older answers without it: the account holder.
  const canManage = card.canManage ?? canRemove;
  const idle = state.kind === "idle";

  const add = async () => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    setState({ kind: "opening" });
    try {
      // One id per click: if the request is retried, Stripe hands back the same page.
      const res = await publicPost<{ url?: string }>("/api/portal/card-setup", {
        requestId: crypto.randomUUID(),
        // The first one is the default anyway.
        makeDefault: methods.length ? makeDefault : true,
      });
      if (res.ok && res.data.url) {
        window.location.assign(res.data.url);
        return;
      }
    } catch {
      // shown below
    }
    busy.current = false;
    setError(t("addPaymentMethodError"));
    setState({ kind: "idle" });
  };

  const remove = async (m: PortalSavedMethod) => {
    if (busy.current) return;
    const bank = m.kind === "bank";
    if (!window.confirm(t(bank ? "removeBankConfirm" : "removeCardConfirm"))) return;
    busy.current = true;
    setError(null);
    setState({ kind: "removing", id: m.id });
    try {
      const res = await fetch(
        withPageBusiness(`/api/portal/saved-cards/${encodeURIComponent(m.id)}`),
        { method: "DELETE", headers: { Accept: "application/json" } },
      );
      if (res.ok) {
        setRemoved(bank ? "bank" : "card");
        setSetupStatus(null);
        await load();
        return;
      }
      setError(t(bank ? "removeBankError" : "removeCardError"));
    } catch {
      setError(t(bank ? "removeBankError" : "removeCardError"));
    } finally {
      busy.current = false;
      setState({ kind: "idle" });
    }
  };

  const setDefault = async (m: PortalSavedMethod) => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    setState({ kind: "defaulting", id: m.id });
    try {
      const res = await publicPost(
        `/api/portal/saved-cards/${encodeURIComponent(m.id)}/default`,
        {},
      );
      if (res.ok) {
        setRemoved(false);
        setSetupStatus(null);
        await load();
        return;
      }
      setError(t("setDefaultPaymentMethodError"));
    } catch {
      setError(t("setDefaultPaymentMethodError"));
    } finally {
      busy.current = false;
      setState({ kind: "idle" });
    }
  };

  const only = methods.length === 1 ? methods[0] : null;
  const onlyBank = only?.kind === "bank";
  const verifying = setupStatus === "verifying" || (setupStatus !== "saved" && card.verifying);
  const notice = removed
    ? t(removed === "bank" ? "bankRemoved" : "cardRemoved")
    : setupStatus === "saved"
      ? t("paymentMethodSaved")
      : verifying
        ? t("paymentMethodVerifying")
        : param === "add" && card.canAdd
          ? t("paymentMethodRequested", { business })
          : null;
  const title = !methods.length
    ? t("addPaymentMethod")
    : only
      ? t(onlyBank ? "savedBankAccount" : "savedCard")
      : t("savedPaymentMethods");
  const explanation = !methods.length
    ? t("addPaymentMethodIntro")
    : only
      ? card.autoBill
        ? t(onlyBank ? "savedBankAutoBill" : "savedCardAutoBill")
        : t(onlyBank ? "savedBankNoAutoBill" : "savedCardNoAutoBill")
      : card.autoBill
        ? t("savedMethodsAutoBill", { business })
        : t("savedMethodsNoAutoBill");

  return (
    <div
      id="portal-payment-method"
      className="card pad"
      style={{
        marginTop: 16,
        ...(param === "add" && card.canAdd ? { borderColor: "var(--accent)" } : {}),
      }}
    >
      <div className="label" style={{ fontWeight: 600, marginBottom: 4 }}>
        {title}
      </div>
      {notice ? (
        <p role="status" style={{ margin: "0 0 8px" }}>
          {notice}
        </p>
      ) : null}
      {methods.length ? (
        <ul style={{ listStyle: "none", padding: 0, margin: "0 0 8px" }}>
          {methods.map((m) => {
            const bank = m.kind === "bank";
            const expires = savedMethodExpires(t, m, locale);
            return (
              <li
                key={m.id}
                data-testid="portal-saved-method"
                style={{
                  display: "flex",
                  gap: 12,
                  alignItems: "center",
                  flexWrap: "wrap",
                  padding: "6px 0",
                }}
              >
                <span>
                  <strong>
                    {savedMethodName(t, { ...m, kind: m.kind ?? "card" }) || t("savedCard")}
                  </strong>
                  {bank && m.bankName ? <span className="muted"> · {m.bankName}</span> : null}
                  {expires ? <span className="muted"> · {expires}</span> : null}
                  {m.expired ? (
                    <span style={{ color: "var(--danger-text)" }}>
                      {" "}
                      · {t("paymentMethodExpired")}
                    </span>
                  ) : null}
                </span>
                {m.isDefault && methods.length > 1 ? (
                  <span className="badge" data-testid="portal-saved-method-default">
                    {t("defaultPaymentMethod")}
                  </span>
                ) : null}
                {canManage && !m.isDefault ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={!idle}
                    onClick={() => void setDefault(m)}
                  >
                    {t("makeDefaultPaymentMethod")}
                  </button>
                ) : null}
                {canManage ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={!idle}
                    onClick={() => void remove(m)}
                  >
                    {state.kind === "removing" && state.id === m.id
                      ? t("removingCard")
                      : t(bank ? "removeBankAccount" : "removeCard")}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {card.canAdd ? (
        <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
          <button
            type="button"
            className={methods.length ? "btn" : "btn primary"}
            disabled={!idle}
            onClick={add}
          >
            {state.kind === "opening"
              ? t("openingPaymentPage")
              : methods.length
                ? t("addAnotherPaymentMethod")
                : t("addPaymentMethod")}
          </button>
          {methods.length ? (
            <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <input
                type="checkbox"
                checked={makeDefault}
                disabled={!idle}
                onChange={(e) => setMakeDefault(e.target.checked)}
              />
              {t("makeThisMyDefault")}
            </label>
          ) : null}
        </div>
      ) : null}
      <p className="muted" style={{ margin: "8px 0 0" }}>
        {explanation}
      </p>
      {error ? (
        <div role="alert" style={{ color: "var(--danger-text)", marginTop: 8 }}>
          {error}
        </div>
      ) : null}
    </div>
  );
}

function agreementBadge(a: PortalAgreement, t: Translate): { label: string; tone: string } {
  if (a.status === "completed") return { label: t("agreementCompleted"), tone: "green" };
  if (a.status === "declined") return { label: t("statusDeclined"), tone: "red" };
  if (a.status === "voided") return { label: t("agreementCancelled"), tone: "gray" };
  if (a.status === "expired") return { label: t("agreementExpired"), tone: "gray" };
  if (a.status === "awaiting_countersign")
    return { label: t("agreementAwaitingCountersign"), tone: "amber" };
  if (a.awaitingYou) return { label: t("agreementToSign"), tone: "blue" };
  return { label: t("agreementWaiting"), tone: "amber" };
}

/** The agreements sent to the client: each opens in the portal, where its signer signs it. */
function AgreementTable({
  rows,
  t,
  locale,
}: {
  rows: PortalAgreement[];
  t: Translate;
  locale?: string;
}) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>{t("agreementTitle")}</th>
          <th>{t("date")}</th>
          <th>{t("status")}</th>
          <th>
            <span className="sr-only">{t("actions")}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? <Empty cols={4}>{t("noAgreementsYet")}</Empty> : null}
        {rows.map((a) => {
          const badge = agreementBadge(a, t);
          const href = withPageBusiness(`/portal/agreements/${encodeURIComponent(a.id)}`);
          return (
            <tr key={a.id}>
              <td>
                <strong>{a.title}</strong>
                <div className="muted" style={{ fontSize: 12.5 }}>
                  {a.number}
                </div>
                <a
                  className={`btn list-narrow-action${a.awaitingYou ? " primary" : ""}`}
                  href={href}
                >
                  {a.awaitingYou ? t("agreementReviewAndSign") : t("view")}
                </a>
              </td>
              <td>{a.sentAt ? formatDate(a.sentAt.slice(0, 10), locale) : "—"}</td>
              <td>
                <span className={`badge ${badge.tone}`}>{badge.label}</span>
              </td>
              <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                {a.hasSignedPdf ? (
                  <a
                    className="btn"
                    href={withPageBusiness(
                      `/api/portal/agreements/${encodeURIComponent(a.id)}/pdf`,
                    )}
                  >
                    {t("agreementSignedPdf")}
                  </a>
                ) : null}{" "}
                <a className={`btn list-wide-action${a.awaitingYou ? " primary" : ""}`} href={href}>
                  {a.awaitingYou ? t("agreementReviewAndSign") : t("view")}
                </a>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function EstimateTable({
  rows,
  t,
  locale,
  onComments,
}: {
  rows: PortalEstimate[];
  t: Translate;
  locale?: string;
  onComments: (target: CommentTarget) => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const toggle = (token: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(token);
      else next.delete(token);
      return next;
    });
  const canSelect = rows.length > 0;
  return (
    <>
      {canSelect ? (
        <div
          className="pad"
          style={{ padding: "12px 16px", borderBottom: "1px solid var(--border)" }}
        >
          <p className="muted" style={{ margin: "0 0 8px" }}>
            {t("portalSelectToDownload")}
          </p>
          {selected.size > 0 ? <DownloadButton t={t} estimates={[...selected]} /> : null}
        </div>
      ) : null}
      <table className="tbl">
        <thead>
          <tr>
            {canSelect ? (
              <th style={{ width: 32 }}>
                <input
                  type="checkbox"
                  aria-label={t("portalSelectAll")}
                  checked={selected.size === rows.length}
                  onChange={(e) =>
                    setSelected(new Set(e.target.checked ? rows.map((r) => r.token) : []))
                  }
                />
              </th>
            ) : null}
            <th>{t("estimate")}</th>
            <th>{t("date")}</th>
            <th>{t("status")}</th>
            <th style={{ textAlign: "right" }}>{t("total")}</th>
            <th>
              <span className="sr-only">{t("actions")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? <Empty cols={5}>{t("noEstimatesYet")}</Empty> : null}
          {rows.map((est) => {
            const statusKey = ESTIMATE_STATUS_KEYS[est.status.toLowerCase()];
            return (
              <tr key={est.url}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={t("portalSelectEstimate", { number: est.estimateNumber })}
                    checked={selected.has(est.token)}
                    onChange={(e) => toggle(est.token, e.target.checked)}
                  />
                </td>
                <td>
                  {est.estimateNumber || "—"}
                  {est.isProposal ? <span className="muted"> ({t("proposal")})</span> : null}
                  <NarrowRowSummary>
                    <span>{money(est.amount, est.currencyCode, locale)}</span>
                    <span className="badge gray">
                      {statusKey ? t(statusKey) : cap(est.status) || t("statusSent")}
                    </span>
                  </NarrowRowSummary>
                  <a className="btn list-narrow-action" href={est.url}>
                    {t("view")}
                  </a>
                </td>
                <td>{formatDate(est.createDate, locale)}</td>
                <td>
                  <span className="badge gray">
                    {statusKey ? t(statusKey) : cap(est.status) || t("statusSent")}
                  </span>
                </td>
                <td style={{ textAlign: "right" }}>
                  {money(est.amount, est.currencyCode, locale)}
                </td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <CommentsButton
                    t={t}
                    onClick={() =>
                      onComments({ kind: "estimate", token: est.token, number: est.estimateNumber })
                    }
                  />
                  <a className="btn list-wide-action" href={est.url}>
                    {t("view")}
                  </a>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function ProjectList({
  rows,
  t,
  locale,
  selected,
  onOpen,
}: {
  rows: PortalProject[];
  t: Translate;
  locale?: string;
  selected: string | null;
  onOpen: (id: string) => void;
}) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>{t("project")}</th>
          <th>{t("dueDate")}</th>
          <th>{t("projectFiles")}</th>
          <th>
            <span className="sr-only">{t("actions")}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? <Empty cols={4}>{t("noProjectsYet")}</Empty> : null}
        {rows.map((p) => (
          <tr key={p.id} aria-selected={selected === p.id}>
            <td>{p.title || "—"}</td>
            <td>{p.dueDate ? formatDate(p.dueDate, locale) : "—"}</td>
            <td>{p.files.length}</td>
            <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
              <button type="button" className="btn" onClick={() => onOpen(p.id)}>
                {t("view")}
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** One invited project: its description, files and discussion. */
function ProjectPanel({
  project,
  t,
  locale,
  business,
}: {
  project: PortalProject;
  t: Translate;
  locale?: string;
  business: string;
}) {
  const base = `/api/portal/projects/${encodeURIComponent(project.id)}`;
  const [files, setFiles] = useState(project.files);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => setFiles(project.files), [project]);

  /** Uploads one file to the project; `forPost` when it goes with a discussion post. */
  const sendFile = async (
    file: File,
    forPost: boolean,
  ): Promise<{ file?: PortalProjectFile; error?: string }> => {
    if (file.size > MAX_PROJECT_FILE_BYTES)
      return { error: t("projectFileTooLarge", { name: file.name }) };
    try {
      const res = await uploadProjectFile(
        withPageBusiness(`${base}/files${forPost ? "?forPost=1" : ""}`),
        file,
      );
      const json = (await res.json().catch(() => ({}))) as {
        data?: PortalProjectFile[];
        file?: PortalProjectFile | null;
      };
      if (res.ok && json.data) {
        setFiles(json.data);
        return json.file ? { file: json.file } : {};
      }
      if (res.status === 429) return { error: t("tooManyAttempts") };
      if (res.status === 413) return { error: t("projectFileTooLarge", { name: file.name }) };
      return { error: t("projectFileError", { name: file.name }) };
    } catch {
      return { error: t("projectFileError", { name: file.name }) };
    }
  };

  const upload = async (list: FileList | null) => {
    if (!list?.length) return;
    setBusy(true);
    setError(null);
    for (const file of Array.from(list)) {
      const res = await sendFile(file, false);
      if (res.error) setError(res.error);
    }
    setBusy(false);
  };

  const remove = async (f: PortalProjectFile) => {
    if (!window.confirm(t("projectRemoveFileConfirm", { name: f.filename }))) return;
    setError(null);
    try {
      const res = await fetch(
        withPageBusiness(`${base}/files/${encodeURIComponent(f.fileSourceId)}`),
        {
          method: "DELETE",
        },
      );
      const json = (await res.json().catch(() => ({}))) as { data?: PortalProjectFile[] };
      if (res.ok && json.data) setFiles(json.data);
      else setError(t("projectFileRemoveError"));
    } catch {
      setError(t("projectFileRemoveError"));
    }
  };

  return (
    <>
      <h2 style={{ margin: "20px 0 0", fontSize: 17 }}>{project.title}</h2>
      {project.description ? (
        <p className="muted" style={{ whiteSpace: "pre-wrap", margin: "6px 0 0" }}>
          {project.description}
        </p>
      ) : null}
      <section
        className="card pad"
        aria-label={t("projectFiles")}
        style={{ maxWidth: 860, margin: "20px 0 0", padding: 20 }}
      >
        <h3 style={{ marginTop: 0 }}>{t("projectFiles")}</h3>
        {files.length === 0 ? (
          <p className="muted" style={{ fontSize: 13.5, margin: 0 }}>
            {t("noProjectFiles")}
          </p>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {files.map((f) => (
              <li key={f.fileSourceId} style={{ padding: "6px 0" }}>
                <a
                  href={withPageBusiness(`${base}/files/${encodeURIComponent(f.fileSourceId)}`)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {f.filename}
                </a>
                {f.byteLength ? (
                  <span className="muted" style={{ fontSize: 12.5 }}>
                    {" "}
                    · {formatSize(f.byteLength, locale)}
                  </span>
                ) : null}
                {f.mine ? (
                  <>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      {" "}
                      · {t("projectFileFromYou")}
                    </span>{" "}
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: "2px 8px", fontSize: 12.5 }}
                      aria-label={`${t("projectRemoveFile")} ${f.filename}`}
                      onClick={() => remove(f)}
                    >
                      {t("projectRemoveFile")}
                    </button>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 10 }}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            disabled={busy}
            accept={PROJECT_FILE_ACCEPT}
            onChange={(e) => {
              void upload(e.target.files);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            {busy ? t("projectUploading") : t("projectAddFile")}
          </button>
          <span className="muted" style={{ fontSize: 12.5 }}>
            {t("projectFileHint")}
          </span>
        </div>
        {error ? (
          <div role="alert" style={{ color: "var(--danger-text)", fontSize: 13, marginTop: 8 }}>
            {error}
          </div>
        ) : null}
      </section>
      <ClientComments
        key={project.id}
        t={t}
        locale={locale}
        business={business}
        title={t("projectDiscussion")}
        intro={t("projectDiscussionIntro", { business })}
        listUrl={withPageBusiness(`${base}/comments`)}
        postUrl={withPageBusiness(`${base}/comments`)}
        attach={{
          upload: (file) => sendFile(file, true),
          fileUrl: (id) => withPageBusiness(`${base}/files/${encodeURIComponent(id)}`),
        }}
      />
    </>
  );
}

function formatSize(bytes: number, locale?: string): string {
  const fmt = (n: number) =>
    new Intl.NumberFormat(locale || undefined, { maximumFractionDigits: 1 }).format(n);
  if (bytes < 1024) return `${fmt(bytes)} B`;
  if (bytes < 1024 * 1024) return `${fmt(bytes / 1024)} KB`;
  return `${fmt(bytes / (1024 * 1024))} MB`;
}

function PaymentTable({
  rows,
  t,
  locale,
}: {
  rows: PortalPayment[];
  t: Translate;
  locale?: string;
}) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>{t("date")}</th>
          <th>{t("invoice")}</th>
          <th>{t("method")}</th>
          <th style={{ textAlign: "right" }}>{t("amount")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? <Empty cols={4}>{t("noPaymentsYet")}</Empty> : null}
        {rows.map((p, i) => (
          <tr key={`${p.date}-${i}`}>
            <td>{formatDate(p.date, locale)}</td>
            <td>{p.invoiceNumber || "—"}</td>
            <td>{p.type || "—"}</td>
            <td style={{ textAlign: "right" }}>
              {money(p.amount, p.currencyCode, locale)}
              {p.refunded ? (
                <div className="muted small">
                  {t("paymentRefunded", { amount: money(p.refunded, p.currencyCode, locale) })}
                </div>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CreditTable({ rows, t, locale }: { rows: PortalCredit[]; t: Translate; locale?: string }) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>{t("credit")}</th>
          <th>{t("date")}</th>
          <th>{t("description")}</th>
          <th style={{ textAlign: "right" }}>{t("amount")}</th>
          <th style={{ textAlign: "right" }}>{t("remaining")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? <Empty cols={5}>{t("noCredits")}</Empty> : null}
        {rows.map((c, i) => (
          <tr key={`${c.creditNumber}-${i}`}>
            <td>{c.creditNumber || "—"}</td>
            <td>{formatDate(c.date, locale)}</td>
            <td>{c.description || "—"}</td>
            <td style={{ textAlign: "right" }}>{money(c.amount, c.currencyCode, locale)}</td>
            <td style={{ textAlign: "right" }}>{money(c.remaining, c.currencyCode, locale)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Downloads the selected documents as one ZIP of PDFs (FreshBooks: Bulk Actions → Download PDF).
 * POST, so the share tokens stay out of URLs and logs.
 */
function DownloadButton({
  t,
  invoices = [],
  estimates = [],
}: {
  t: Translate;
  invoices?: string[];
  estimates?: string[];
}) {
  const [state, setState] = useState<"idle" | "working" | "failed">("idle");
  const count = invoices.length + estimates.length;
  const download = async () => {
    setState("working");
    try {
      const res = await fetch(withPageBusiness("/api/portal/download"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/zip" },
        body: JSON.stringify({ invoices, estimates }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      const name =
        /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ??
        "Documents.zip";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setState("idle");
    } catch {
      setState("failed");
    }
  };
  return (
    <>
      <button type="button" className="btn" disabled={state === "working"} onClick={download}>
        {state === "working" ? t("preparingDownload") : t("downloadSelected", { count })}
      </button>
      {state === "failed" ? (
        <span role="alert" style={{ color: "var(--danger-text)" }}>
          {t("downloadError")}
        </span>
      ) : null}
    </>
  );
}

type TeamMember = {
  id: string;
  name: string;
  email: string;
  invitedAt: string;
  lastSignInAt: string | null;
  access?: "full" | "documents";
};

/** The longest personal message on an invite (MAX_INVITE_MESSAGE in client-portal-team.ts). */
const MAX_INVITE_MESSAGE = 500;

/**
 * The client's own team (FreshBooks: My Team → Invite → Employee in a client account): people the
 * account holder invites to see and pay the client's documents, each with their own sign-in.
 */
function TeamSection({
  t,
  locale,
  business,
  canManage,
}: {
  t: Translate;
  locale?: string;
  business: string;
  canManage: boolean;
}) {
  const [members, setMembers] = useState<TeamMember[] | null>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [access, setAccess] = useState<"full" | "documents">("full");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = () =>
    publicGet<{ data: TeamMember[] }>("/api/portal/team")
      .then((res) => setMembers(res.data))
      .catch(() => setMembers([]));
  useEffect(() => {
    void load();
  }, []);

  const invite = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null);
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setMessage({ tone: "error", text: t("teamEmailError") });
      return;
    }
    setBusy(true);
    try {
      const res = await publicPost<{ code?: string }>("/api/portal/team", {
        email: address,
        name: name.trim() || null,
        access,
        message: note.trim() || null,
      });
      if (res.ok) {
        setEmail("");
        setName("");
        setNote("");
        setAccess("full");
        setMessage({ tone: "ok", text: t("teamInviteSent", { email: address }) });
        await load();
      } else {
        const code = res.data.code;
        setMessage({
          tone: "error",
          text:
            code === "already_member"
              ? t("teamAlreadyMember")
              : code === "team_full"
                ? t("teamFull")
                : code === "invalid_email"
                  ? t("teamEmailError")
                  : code === "message_has_link"
                    ? t("teamMessageNoLinks")
                    : res.status === 429
                      ? t("tooManyAttempts")
                      : t("teamInviteError"),
        });
      }
    } catch {
      setMessage({ tone: "error", text: t("teamInviteError") });
    }
    setBusy(false);
  };

  const remove = async (member: TeamMember) => {
    if (!window.confirm(t("teamRemoveConfirm", { email: member.email }))) return;
    setMessage(null);
    try {
      const res = await fetch(
        withPageBusiness(`/api/portal/team/${encodeURIComponent(member.id)}`),
        {
          method: "DELETE",
          headers: { Accept: "application/json" },
        },
      );
      if (!res.ok) throw new Error(String(res.status));
      await load();
    } catch {
      setMessage({ tone: "error", text: t("teamRemoveError") });
    }
  };

  return (
    <div className="pad" style={{ padding: 16 }}>
      <p className="muted" style={{ marginTop: 0 }}>
        {t("teamIntro", { business })}
      </p>
      {canManage ? (
        <form
          onSubmit={invite}
          style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}
        >
          <div className="field" style={{ minWidth: 220 }}>
            <label htmlFor="team-email">{t("emailLabel")}</label>
            <input
              id="team-email"
              className="input"
              type="email"
              autoComplete="off"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="field" style={{ minWidth: 180 }}>
            <label htmlFor="team-name">{t("teamNameLabel")}</label>
            <input
              id="team-name"
              className="input"
              autoComplete="off"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field" style={{ minWidth: 200 }}>
            <label htmlFor="team-access">{t("teamAccessLabel")}</label>
            <select
              id="team-access"
              className="input"
              value={access}
              onChange={(e) => setAccess(e.target.value === "documents" ? "documents" : "full")}
            >
              <option value="full">{t("teamAccessFull")}</option>
              <option value="documents">{t("teamAccessDocuments")}</option>
            </select>
          </div>
          <div className="field" style={{ flexBasis: "100%" }}>
            <label htmlFor="team-message">{t("teamMessageLabel")}</label>
            <textarea
              id="team-message"
              className="input"
              rows={3}
              maxLength={MAX_INVITE_MESSAGE}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? t("sending") : t("teamInvite")}
          </button>
        </form>
      ) : (
        <p className="muted">{t("teamHolderOnly")}</p>
      )}
      {message ? (
        <div
          role={message.tone === "error" ? "alert" : "status"}
          style={{
            color: message.tone === "error" ? "var(--danger)" : "var(--success)",
            marginTop: 8,
          }}
        >
          {message.text}
        </div>
      ) : null}
      {members === null ? null : members.length === 0 ? (
        <p className="muted" style={{ marginBottom: 0 }}>
          {t("teamEmpty")}
        </p>
      ) : (
        <table className="tbl" style={{ marginTop: 12 }}>
          <tbody>
            {members.map((m) => (
              <tr key={m.id}>
                <td>
                  {m.name ? <strong>{m.name} </strong> : null}
                  <span className={m.name ? "muted" : undefined}>{m.email}</span>
                </td>
                <td className="muted">
                  {m.access === "documents" ? t("teamAccessDocuments") : t("teamAccessFull")}
                </td>
                <td className="muted">
                  {m.lastSignInAt
                    ? t("teamLastSignIn", { date: formatDate(m.lastSignInAt, locale) })
                    : t("teamInvitedOn", { date: formatDate(m.invitedAt, locale) })}
                </td>
                <td style={{ textAlign: "right" }}>
                  {canManage ? (
                    <button type="button" className="btn" onClick={() => void remove(m)}>
                      {t("teamRemove")}
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
