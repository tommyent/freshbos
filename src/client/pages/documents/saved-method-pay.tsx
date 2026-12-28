/**
 * Paying with the client's saved card or bank account (#553): in the client portal, and on an
 * invoice's page when its client is signed in. FreshBooks: "Once the payment details are saved, you
 * can re-use it anytime you pay another invoice." The server charges it off-session
 * (src/server/ops/client-portal-saved-pay.ts); a bank that wants the cardholder to confirm sends the
 * client to Stripe Checkout instead.
 */
import { useEffect, useRef, useState } from "react";
import type { Translate } from "../../../shared/document-i18n";
import { clientPayError, publicGet, publicPost } from "./portal-data";

type MethodName = { kind: "card" | "bank"; brand: string; last4: string };
type MethodDetail = {
  kind?: "card" | "bank";
  bankName?: string | null;
  expMonth: number | null;
  expYear: number | null;
};
export type SavedMethod = MethodName & MethodDetail & { id: string };

/** "Visa ending 4242", "Bank account ending 6789", in the document's language. */
export function savedMethodName(t: Translate, m: MethodName): string {
  // Its own string: "ending" agrees with "bank account", not with "card" (#661).
  if (m.kind === "bank")
    return m.last4 ? t("bankAccountEnding", { last4: m.last4 }) : t("bankAccount");
  const brandName =
    m.brand && m.brand !== "card" ? m.brand.charAt(0).toUpperCase() + m.brand.slice(1) : "";
  return m.last4
    ? t("cardEnding", { brand: brandName || "Card", last4: m.last4 })
    : brandName || t("savedCard");
}

/** "Expires 04/2031"; empty for a bank account or an unknown expiry. */
export function savedMethodExpires(t: Translate, m: MethodDetail, locale?: string): string {
  if (m.kind === "bank" || !m.expMonth || !m.expYear) return "";
  const date = new Date(Date.UTC(m.expYear, m.expMonth - 1, 1));
  return t("cardExpires", {
    date: new Intl.DateTimeFormat(locale || undefined, {
      month: "2-digit",
      year: "numeric",
      timeZone: "UTC",
    }).format(date),
  });
}

/** Only the signed-in holder sees saved methods. A single method needs just the pay button. */
export function SavedMethodPay({
  t,
  locale,
  token,
  version,
  hidden,
  pending,
  onPay,
}: {
  t: Translate;
  locale?: string;
  token: string;
  version: number;
  hidden: boolean;
  pending: "saved" | "checkout" | null;
  onPay: (method: SavedMethod) => void;
}) {
  const [methods, setMethods] = useState<SavedMethod[]>([]);
  const [chosen, setChosen] = useState<string>();
  useEffect(() => {
    let live = true;
    setMethods([]);
    publicGet<{ methods: SavedMethod[] }>(
      `/api/portal/pay-saved?token=${encodeURIComponent(token)}`,
    )
      .then((res) => live && setMethods(res.methods ?? []))
      .catch(() => live && setMethods([]));
    return () => {
      live = false;
    };
  }, [token, version]);
  const method = methods.find((m) => m.id === chosen) ?? methods[0];
  // A renewed card often keeps its number: only the expiry (or the bank) tells the two apart.
  const choiceName = (m: SavedMethod) => {
    const name = savedMethodName(t, m);
    if (methods.filter((other) => savedMethodName(t, other) === name).length < 2) return name;
    const detail = m.kind === "bank" ? m.bankName : savedMethodExpires(t, m, locale);
    return detail ? `${name} · ${detail}` : name;
  };
  // Keep the choice while a client corrects an invalid amount.
  if (hidden || !method) return null;
  const button = (
    <button
      type="button"
      className="btn"
      disabled={!!pending}
      style={methods.length > 1 ? { whiteSpace: "normal" } : undefined}
      onClick={() => onPay(method)}
    >
      {t(pending === "saved" ? "payingWithSaved" : "payWithSaved", {
        method: savedMethodName(t, method),
      })}
    </button>
  );
  if (methods.length === 1) return button;
  return (
    <div
      className="card"
      role="group"
      aria-label={t("savedPaymentMethods")}
      style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, padding: 8 }}
    >
      <div
        role="radiogroup"
        aria-label={t("savedPaymentMethods")}
        style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 16px" }}
      >
        {methods.map((m) => (
          <label key={m.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="radio"
              name="saved-method"
              value={m.id}
              checked={m.id === method.id}
              disabled={!!pending}
              onChange={() => setChosen(m.id)}
            />
            {choiceName(m)}
          </label>
        ))}
      </div>
      {button}
    </div>
  );
}

/**
 * Back from Stripe Checkout or PayPal with the browser's Back button, the page can come back from the
 * back/forward cache as it was left ("Opening secure checkout…", disabled): `reset` puts it right
 * (#701).
 */
function useResetOnBack(reset: () => void) {
  const latest = useRef(reset);
  useEffect(() => {
    latest.current = reset;
  }, [reset]);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) latest.current();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
}

/** A saved payment and Checkout compete for the same balance, even before React paints. */
export function usePaymentAction() {
  const inFlight = useRef(false);
  const [pending, setPending] = useState<"saved" | "checkout" | null>(null);

  const begin = (action: "saved" | "checkout") => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setPending(action);
    return true;
  };
  const finish = () => {
    inFlight.current = false;
    setPending(null);
  };

  // A successful redirect stays pending until Back restores the page from the browser cache.
  useResetOnBack(() => {
    if (pending === "checkout") finish();
  });

  return { pending, begin, finish };
}

export type SavedPayOutcome =
  | { kind: "paid" | "processing"; message: string }
  /** The bank wants the cardholder to confirm: pay in Checkout instead. */
  | { kind: "confirm" }
  | { kind: "error"; message: string };

function requestId(): string {
  const c = globalThis.crypto;
  return c && "randomUUID" in c
    ? c.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Charges the saved method the `amount` the page shows, for one invoice (`token`) or for several
 * together in one charge (`invoices`, #604).
 */
export async function payWithSavedMethod(
  t: Translate,
  method: SavedMethod,
  input: (
    | { token: string; amount: string; currencyCode?: string; invoices?: undefined }
    | {
        invoices: Array<{ token: string; amount: string; currencyCode: string }>;
        token?: undefined;
        amount?: undefined;
        currencyCode?: undefined;
      }
  ) & { formatAmount: (amount: string) => string },
): Promise<SavedPayOutcome> {
  const name = savedMethodName(t, method);
  try {
    const res = await publicPost<{
      data?: { status?: string; amount?: string };
    }>("/api/portal/pay-saved", {
      requestId: requestId(),
      savedMethodId: method.id,
      invoices: input.invoices,
      token: input.token,
      amount: input.amount,
      currencyCode: input.currencyCode,
    });
    if (!res.ok) return { kind: "error", message: clientPayError(t, res) };
    const data = res.data.data ?? {};
    const amount = input.formatAmount(String(data.amount ?? ""));
    if (data.status === "succeeded")
      return { kind: "paid", message: t("savedPaySucceeded", { amount, method: name }) };
    if (data.status === "processing")
      return { kind: "processing", message: t("savedPayProcessing", { amount, method: name }) };
    if (data.status === "requires_authentication") return { kind: "confirm" };
    return { kind: "error", message: t("savedPayDeclined", { method: name }) };
  } catch {
    return { kind: "error", message: t("payError") };
  }
}
