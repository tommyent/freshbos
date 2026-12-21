// Integrations page (/apps): the integrations Freshbos actually has, with their real configured status.
import { useState } from "react";
import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard, FileUp, Landmark, Mail, Sparkles } from "lucide-react";
import { apiGet, useResourceList } from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { PageHeader } from "../../components/ui";
import { Field, Modal, TextField } from "../../components/form-bits";
import { MoneyInput, Select } from "../../components/inputs";
import { useToast } from "../../components/toast";
import { money } from "../../lib/format";
import {
  EXPENSE_CATEGORIZER_STATS_KEY,
  EXPENSE_CATEGORY_CHANGE_KEYS,
} from "../../lib/expense-query-keys";
import { useBusinessProfile } from "../../lib/business";
import { APP_NAME } from "../../../shared/app-info";
import { emailProviderName } from "../../../shared/email-providers";
import { IMPORT_PAGE_PATH } from "../../lib/docs-links";
import { currencyOptions } from "../settings/options";
import { assertNoRefusedAmount } from "../../lib/refused-amount";

type Settings = Record<string, Record<string, unknown>>;
type Status = { tone: "ok" | "warn" | "muted"; label: string };

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

async function postJson<T = Record<string, unknown>>(path: string, body: unknown): Promise<T> {
  // Nothing is sent while a number field in the same form refuses its text (#717).
  assertNoRefusedAmount();
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok || data.ok === false) {
    throw new Error(typeof data.error === "string" ? data.error : `Request failed (${res.status})`);
  }
  return data as T;
}

function StatusPill({ status }: { status: Status }) {
  const palette = {
    ok: { bg: "var(--green-soft)", fg: "var(--green-text)" },
    warn: { bg: "var(--amber-soft)", fg: "var(--amber-text)" },
    muted: { bg: "var(--surface-muted)", fg: "var(--text-muted)" },
  }[status.tone];
  return (
    <span
      style={{
        fontSize: 11.5,
        fontWeight: 700,
        padding: "2px 8px",
        borderRadius: 999,
        background: palette.bg,
        color: palette.fg,
        // Long labels ("Configured (Cloudflare Email Service)") wrap on a phone instead of widening the page (#760).
        maxWidth: "100%",
        overflowWrap: "anywhere",
      }}
    >
      {status.label}
    </span>
  );
}

function IntegrationCard({
  icon,
  title,
  description,
  status,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  status?: Status;
  action: ReactNode;
}) {
  return (
    <section
      className="card"
      style={{ padding: 20, display: "flex", flexDirection: "column", gap: 10, minHeight: 170 }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
          <div
            aria-hidden="true"
            style={{
              width: 38,
              height: 38,
              borderRadius: 8,
              background: "var(--accent-soft)",
              color: "var(--accent)",
              display: "grid",
              placeItems: "center",
            }}
          >
            {icon}
          </div>
          <h3 style={{ margin: 0, fontSize: 15.5, color: "var(--ui-navy)" }}>{title}</h3>
        </div>
        {status ? <StatusPill status={status} /> : null}
      </div>
      <p className="muted" style={{ margin: 0, fontSize: 13, lineHeight: 1.5, flex: 1 }}>
        {description}
      </p>
      <div>{action}</div>
    </section>
  );
}

export function AppsPage() {
  // Own key: the Settings page caches a *normalized* copy under ["settings"], so sharing that key would mix shapes.
  // It still sits under the "settings" prefix, so saving settings invalidates it.
  const settingsQuery = useQuery({
    queryKey: ["settings", "integrations-raw"],
    queryFn: () => apiGet<Settings>("/api/settings"),
  });
  const bankConnQuery = useResourceList<GenericRow>("bankConnections");
  const [categorizerOpen, setCategorizerOpen] = useState(false);

  const s = settingsQuery.data ?? {};
  const payments = s.payments ?? {};
  const emails = s.emails ?? {};
  const loading = settingsQuery.isLoading;

  // Status comes from flags the server computes, which also count Worker secrets (STRIPE_*, EMAIL_*, SMTP_*, PLAID_*).
  const stripeStatus: Status = loading
    ? { tone: "muted", label: "Checking…" }
    : payments.stripeConfigured === true
      ? { tone: "ok", label: "Configured" }
      : payments.stripeSecretKeyConfigured === true
        ? {
            tone: "warn",
            label: payments.stripe === true ? "Webhook secret missing" : "Switched off",
          }
        : { tone: "muted", label: "Not connected" };

  // The provider mail actually goes through (a Worker variable can override the saved choice).
  const emailProvider = emails.activeProvider ?? emails.provider ?? "smtp";
  const emailStatus: Status = loading
    ? { tone: "muted", label: "Checking…" }
    : emails.configured === true
      ? { tone: "ok", label: `Configured (${emailProviderName(emailProvider)})` }
      : { tone: "warn", label: "Not configured" };

  const bankCount = bankConnQuery.data?.length ?? 0;
  const plaidConfigured = payments.plaidConfigured === true;
  const bankStatus: Status = bankConnQuery.isLoading
    ? { tone: "muted", label: "Checking…" }
    : bankCount > 0
      ? { tone: "ok", label: `${bankCount} account${bankCount === 1 ? "" : "s"}` }
      : { tone: "muted", label: "No accounts" };

  return (
    <>
      <PageHeader
        title="Integrations"
        description={`Services ${APP_NAME} can work with, and its built-in tools. The payment, email and bank cards show whether they are set up on this install.`}
      />

      {settingsQuery.isError ? (
        <div className="card pad" style={{ marginBottom: 16, color: "var(--danger-text)" }}>
          Couldn't load settings, so integration status is unknown.
        </div>
      ) : null}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(min(300px, 100%), 1fr))",
          gap: 16,
        }}
      >
        <IntegrationCard
          icon={<CreditCard size={18} />}
          title="Stripe payments"
          description="Let clients pay invoices online through Stripe Checkout. Payments are recorded from Stripe's webhook."
          status={stripeStatus}
          action={
            <Link to="/settings/$section" params={{ section: "payments" }} className="btn sm">
              {stripeStatus.tone === "ok" ? "Manage" : "Set up"}
            </Link>
          }
        />
        <IntegrationCard
          icon={<Mail size={18} />}
          title="Email"
          description={
            emails.configured === true
              ? `Invoices, estimates and reminders go out through ${emailProviderName(emailProvider)}.`
              : "Send invoices, estimates and reminders through SMTP, Cloudflare Email Service, Resend or Postmark."
          }
          status={emailStatus}
          action={
            <Link to="/settings/$section" params={{ section: "emails" }} className="btn sm">
              {emailStatus.tone === "ok" ? "Manage" : "Set up"}
            </Link>
          }
        />
        <IntegrationCard
          icon={<Landmark size={18} />}
          title="Bank feeds (Plaid & SimpleFIN)"
          description={`Pull bank and card transactions automatically, or import statements by hand.${
            plaidConfigured ? " Plaid credentials are saved." : ""
          }`}
          status={bankStatus}
          action={
            <Link to="/banking" className="btn sm">
              Open Bank Connections
            </Link>
          }
        />
        <IntegrationCard
          icon={<Sparkles size={18} />}
          title="Expense Auto-Categorizer"
          description="Suggests categories for uncategorized expenses and imported bank transactions, learned from the expenses you've already categorized."
          action={
            <button type="button" className="btn sm" onClick={() => setCategorizerOpen(true)}>
              Open
            </button>
          }
        />
        <IntegrationCard
          icon={<FileUp size={18} />}
          title="Import from FreshBooks"
          description={`Moving from FreshBooks? ${APP_NAME} can import your clients, invoices, expenses and more using the FreshBooks API.`}
          action={
            <Link to={IMPORT_PAGE_PATH} className="btn sm">
              Import from FreshBooks
            </Link>
          }
        />
      </div>

      {categorizerOpen && <ExpenseCategorizerModal onClose={() => setCategorizerOpen(false)} />}
    </>
  );
}

// ============================================================================
// Expense Auto-Categorizer
// ============================================================================

type CategorizerStats = {
  totalExpenses: number;
  categorizedExpenses: number;
  uncategorizedExpenses: number;
  rulesCount: number;
  sampleRules: Array<{ merchant: string; category: string; count: number }>;
};

type TestResult = { categoryName: string; confidence: number; matchedRule: string };

type DryRun = {
  scanned: number;
  toCategorize: number;
  /** Expenses the server says it would also add a tax line to. Must be 0: taxes are never applied from here. */
  taxesWouldChange: number;
  /** Bank transactions the server would categorize. */
  bankTransactions: number;
  /** Expenses it would create from them. */
  createdExpenses: number;
  items: Array<{ vendor: string; categoryName: string; amount: string }>;
};

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** "1 expense and 5 bank transactions"; a kind there are none of is left out. */
const changeSummary = (expenses: number, bankTransactions: number) =>
  [
    expenses > 0 ? count(expenses, "expense") : "",
    bankTransactions > 0 ? count(bankTransactions, "bank transaction") : "",
  ]
    .filter(Boolean)
    .join(" and ");

function ExpenseCategorizerModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { currency: businessCurrency } = useBusinessProfile();

  const statsQuery = useQuery({
    queryKey: EXPENSE_CATEGORIZER_STATS_KEY,
    queryFn: async (): Promise<CategorizerStats> => {
      const res = await apiGet<Record<string, unknown>>("/api/apps/expense-categorizer/stats");
      const d = ((res.data as Record<string, unknown> | undefined) ?? res) as Record<
        string,
        unknown
      >;
      const rules = Array.isArray(d.sampleRules)
        ? (d.sampleRules as Array<Record<string, unknown>>)
        : [];
      return {
        totalExpenses: num(d.totalExpenses),
        categorizedExpenses: num(d.categorizedExpenses),
        uncategorizedExpenses: num(d.uncategorizedExpenses),
        rulesCount: num(d.rulesCount),
        sampleRules: rules.map((r) => ({
          merchant: String(r.merchantKey ?? r.merchant ?? r.vendor ?? ""),
          category: String(r.categoryName ?? r.category ?? ""),
          count: num(r.count),
        })),
      };
    },
  });

  const [testMerchant, setTestMerchant] = useState("");
  const [testAmount, setTestAmount] = useState("");
  const [testCurrency, setTestCurrency] = useState(businessCurrency);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [dryRun, setDryRun] = useState<DryRun | null>(null);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);

  const stats = statsQuery.data;

  const handleTest = async () => {
    if (!testMerchant.trim()) {
      toast("Enter a merchant or description to test", "error");
      return;
    }
    setTesting(true);
    try {
      const res = await postJson<Record<string, unknown>>("/api/apps/expense-categorizer/test", {
        merchant: testMerchant.trim(),
        description: testMerchant.trim(),
        amount: testAmount || undefined,
        currencyCode: testCurrency,
      });
      const d = ((res.data as Record<string, unknown> | undefined) ?? res) as Record<
        string,
        unknown
      >;
      setTestResult({
        categoryName: String(d.categoryName ?? "Uncategorized"),
        confidence: num(d.confidence),
        matchedRule: String(d.matchedRule ?? ""),
      });
    } catch (err) {
      toast(`Test failed: ${errMsg(err)}`, "error");
    } finally {
      setTesting(false);
    }
  };

  const handlePreview = async () => {
    setBusy("preview");
    try {
      const res = await postJson<Record<string, unknown>>("/api/apps/expense-categorizer/run", {
        dryRun: true,
        backfillTaxes: false,
      });
      const d = ((res.data as Record<string, unknown> | undefined) ?? res) as Record<
        string,
        unknown
      >;
      const items = Array.isArray(d.categorizedItems)
        ? (d.categorizedItems as Array<Record<string, unknown>>)
        : [];
      setDryRun({
        scanned: num(d.scannedExpenses),
        toCategorize: num(d.categorizedCount),
        taxesWouldChange: num(d.taxBackfilledCount),
        bankTransactions: num(d.bankTransactionsCategorized),
        createdExpenses: num(d.createdExpensesCount),
        items: items.slice(0, 50).map((i) => ({
          vendor: String(i.vendor ?? "—"),
          categoryName: String(i.categoryName ?? ""),
          amount: String(i.amount ?? ""),
        })),
      });
    } catch (err) {
      toast(`Preview failed: ${errMsg(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleApply = async () => {
    if (!dryRun || !toApply || dryRun.taxesWouldChange > 0) return;
    const newExpenses = dryRun.createdExpenses
      ? ` ${count(dryRun.createdExpenses, "new expense")} will be created from the bank transactions.`
      : "";
    const unknown = dryRun.bankTransactions
      ? " Bank transactions with no known category stay uncategorized."
      : "";
    if (
      !window.confirm(
        `Set categories on ${toApply}?${newExpenses}${unknown} This can't be undone automatically.`,
      )
    )
      return;
    setBusy("apply");
    try {
      const res = await postJson<Record<string, unknown>>("/api/apps/expense-categorizer/run", {
        dryRun: false,
        backfillTaxes: false,
      });
      const d = ((res.data as Record<string, unknown> | undefined) ?? res) as Record<
        string,
        unknown
      >;
      await Promise.all(
        // Bank transactions too: they get categories and expenses.
        [
          ...EXPENSE_CATEGORY_CHANGE_KEYS,
          ["resources", "bankTransactions"],
          ["reconciliation"],
        ].map((queryKey) => qc.invalidateQueries({ queryKey })),
      );
      setDryRun(null);
      const changed = changeSummary(num(d.categorizedCount), num(d.bankTransactionsCategorized));
      const created = num(d.createdExpensesCount);
      toast(
        (changed ? `Applied to ${changed}.` : "Nothing was left to change.") +
          (created ? ` Created ${count(created, "expense")} from the bank transactions.` : ""),
        "success",
      );
    } catch (err) {
      toast(`Categorizer failed: ${errMsg(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const notEnoughData = stats && stats.rulesCount === 0;
  /** What Apply would change, in words; empty when there's nothing to do. */
  const toApply = dryRun ? changeSummary(dryRun.toCategorize, dryRun.bankTransactions) : "";

  return (
    <Modal
      title="Expense Auto-Categorizer"
      onClose={onClose}
      footer={
        // Wraps on a phone, where Apply's label can be wider than the window.
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 10 }}>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy !== null || !stats}
            onClick={handlePreview}
          >
            {busy === "preview" ? "Checking…" : "Preview changes"}
          </button>
          <button
            type="button"
            className="btn primary"
            style={{ whiteSpace: "normal" }}
            disabled={busy !== null || !dryRun || !toApply || dryRun.taxesWouldChange > 0}
            onClick={handleApply}
          >
            {busy === "apply" ? "Applying…" : toApply ? `Apply to ${toApply}` : "Apply"}
          </button>
        </div>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Learns which category you use for each merchant from your categorized expenses, then
          suggests categories for uncategorized ones. Preview first; nothing changes until you
          apply.
        </p>

        {statsQuery.isLoading ? (
          <div className="muted">Loading…</div>
        ) : statsQuery.isError ? (
          <div style={{ color: "var(--danger-text)", fontSize: 13 }}>
            Couldn't load categorizer stats.
          </div>
        ) : stats ? (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
              {[
                ["Expenses", stats.totalExpenses],
                ["Uncategorized", stats.uncategorizedExpenses],
                ["Learned merchants", stats.rulesCount],
              ].map(([label, value]) => (
                <div
                  key={String(label)}
                  style={{
                    background: "var(--surface-subtle)",
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    padding: 10,
                  }}
                >
                  <div className="muted" style={{ fontSize: 11.5, fontWeight: 600 }}>
                    {label}
                  </div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>
                    {Number(value).toLocaleString()}
                  </div>
                </div>
              ))}
            </div>
            {notEnoughData ? (
              <div style={{ fontSize: 13, color: "var(--amber)" }}>
                Not enough categorized expenses yet. Categorize a few expenses by hand and the
                categorizer will learn from them.
              </div>
            ) : stats.sampleRules.length > 0 ? (
              <div>
                <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>
                  Learned merchants (sample)
                </div>
                <div
                  style={{
                    maxHeight: 150,
                    overflowY: "auto",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                  }}
                >
                  <table className="tbl" style={{ width: "100%", fontSize: 12.5 }}>
                    <tbody>
                      {stats.sampleRules.map((r) => (
                        <tr key={r.merchant}>
                          <td>{r.merchant}</td>
                          <td>{r.category}</td>
                          <td className="muted" style={{ textAlign: "right" }}>
                            {r.count}×
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        {dryRun ? (
          <div
            style={{
              background: "var(--surface-subtle)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              padding: 12,
              fontSize: 13,
            }}
          >
            <strong>{dryRun.toCategorize}</strong> of {dryRun.scanned} expense(s) would get a
            category.
            {dryRun.bankTransactions > 0 ? (
              <div style={{ marginTop: 6 }}>
                {count(dryRun.bankTransactions, "bank transaction")} would get a category where one
                is known
                {dryRun.createdExpenses > 0
                  ? `, and ${count(dryRun.createdExpenses, "new expense")} created from them`
                  : ""}
                .
              </div>
            ) : null}
            {dryRun.taxesWouldChange > 0 ? (
              <div style={{ marginTop: 6, color: "var(--danger-text)" }}>
                This server would also add a tax line to {dryRun.taxesWouldChange} expense(s), so
                applying is disabled. Update {APP_NAME} to a version whose categorizer leaves taxes
                alone.
              </div>
            ) : null}
            {dryRun.items.length > 0 ? (
              <ul style={{ margin: "8px 0 0", paddingLeft: 18, maxHeight: 140, overflowY: "auto" }}>
                {dryRun.items.map((i, idx) => (
                  <li key={idx}>
                    {i.vendor} {i.amount ? `(${money(i.amount)})` : ""} → {i.categoryName}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <hr style={{ border: "none", borderTop: "1px solid var(--border)", margin: 0 }} />

        <div>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Try it</div>
          <div className="form-grid">
            <TextField
              label="Merchant or description"
              value={testMerchant}
              onChange={setTestMerchant}
              placeholder="e.g. Acme Hosting"
              full
            />
            <Field label="Amount (optional)">
              <MoneyInput value={testAmount} onChange={setTestAmount} currency={testCurrency} />
            </Field>
            <Field label="Currency">
              <Select
                value={testCurrency}
                options={currencyOptions(testCurrency)}
                onChange={setTestCurrency}
                searchable
              />
            </Field>
          </div>
          <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 12 }}>
            <button type="button" className="btn sm" disabled={testing} onClick={handleTest}>
              {testing ? "Testing…" : "Suggest category"}
            </button>
            {testResult ? (
              <span style={{ fontSize: 13 }}>
                → <strong>{testResult.categoryName}</strong>
                {testResult.confidence
                  ? ` (${Math.round(testResult.confidence * 100)}% confidence)`
                  : ""}
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
