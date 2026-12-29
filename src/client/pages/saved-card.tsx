import { useEffect, useId, useRef, useState } from "react";
import { formatDate, formatDateTime, money } from "../lib/format";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard, Landmark, RotateCw, Send } from "lucide-react";
import { useToast } from "../components/toast";
import { apiGet, apiSend, errorMessage, invalidateFinancialViews } from "../lib/api";
import { useCanRequest } from "../lib/can";

/** One saved card or bank account (src/server/payments/saved-cards.ts savedCardDto). */
export type SavedMethod = {
  id: string;
  isDefault: boolean;
  expired?: boolean;
  kind?: "card" | "bank";
  label?: string;
  brand: string;
  bankName?: string | null;
  last4: string;
  expMonth: number | null;
  expYear: number | null;
  savedAt: string;
};

type SavedCardResponse = {
  /** The default saved method. */
  data: SavedMethod | null;
  /** Every saved method, the default first (#1252). */
  methods?: SavedMethod[];
  autoBill: { enabled: boolean; stripeReady: boolean };
  cardRequest?: { requestedAt: string | null; hasEmail: boolean; verifying: boolean };
};

function cardName(brand: string, last4: string): string {
  const b = brand && brand !== "card" ? brand.charAt(0).toUpperCase() + brand.slice(1) : "Card";
  return last4 ? `${b} ending ${last4}` : b;
}

function shortDate(iso: string): string {
  return formatDate(iso);
}

/**
 * What the client's saved payment method is: "card", "bank", or null when there's none, it isn't
 * known yet, or the user can't see it. Shares the saved-card query with SavedCardBar.
 */
export function useSavedMethodKind(
  clientSourceId: string | null | undefined,
): "card" | "bank" | null {
  const can = useCanRequest();
  const path = `/api/clients/${encodeURIComponent(clientSourceId ?? "")}/saved-card`;
  const canRead = Boolean(clientSourceId) && can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["saved-card", clientSourceId],
    queryFn: () => apiGet<SavedCardResponse>(path),
  });
  const card = canRead ? q.data?.data : null;
  if (!card) return null;
  return card.kind === "bank" ? "bank" : "card";
}

/** "saved card", "saved bank account", or "saved payment method" when the kind isn't known. */
export function savedMethodWords(kind: "card" | "bank" | null): string {
  return kind === "bank"
    ? "saved bank account"
    : kind === "card"
      ? "saved card"
      : "saved payment method";
}

/** "Visa ending 4242 (expires 04/27)", or "Bank account ending 6789 (Acme Bank)". */
export function savedMethodText(m: SavedMethod): string {
  const name = m.label || cardName(m.brand, m.last4);
  const expires =
    m.kind !== "bank" && m.expMonth && m.expYear
      ? ` (expires ${String(m.expMonth).padStart(2, "0")}/${String(m.expYear).slice(-2)})`
      : "";
  return `${name}${expires}`;
}

/**
 * What a recurring template's AutoPay charges (#1252): the method it names, or the client's default
 * when it names none, or when the one it named was removed (`removed`).
 */
export function templateMethodChoice(
  methods: SavedMethod[],
  chosenId: string | null | undefined,
): { method: SavedMethod | null; removed: boolean } {
  const chosen = chosenId ? methods.find((m) => m.id === chosenId) : undefined;
  if (chosen) return { method: chosen, removed: false };
  const fallback = methods.find((m) => m.isDefault) ?? methods[0] ?? null;
  return { method: fallback, removed: Boolean(chosenId) };
}

/**
 * The client's cards and bank accounts on file for AutoPay and Charge Card (brand, last 4, expiry),
 * the default first, with Make default and Remove, and Request card details: emails the client a link
 * to add one in their client account without paying anything (FreshBooks Advanced Payments). Shown
 * on the client's page whenever Stripe is set up, and on a recurring template with AutoPay
 * (`forAutoPay`), where it also picks the card the template charges (`chosenMethodId`).
 */
export function SavedCardBar({
  clientSourceId,
  forAutoPay = false,
  chosenMethodId,
  onChooseMethod,
}: {
  clientSourceId: string;
  /** On a recurring template with AutoPay on: shown even before the template is saved. */
  forAutoPay?: boolean;
  /** The saved method the template charges ("" or null: the client's default). */
  chosenMethodId?: string | null;
  /** With forAutoPay: picks the template's card ("" for the client's default). */
  onChooseMethod?: (id: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [working, setWorking] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  // Set the moment a click starts: a second click in the same tick, before React re-renders the
  // disabled button, would otherwise send a second request (and a second email).
  const busy = useRef(false);
  const selectId = useId();
  const path = `/api/clients/${encodeURIComponent(clientSourceId)}/saved-card`;
  const methodPath = (id: string) =>
    `/api/clients/${encodeURIComponent(clientSourceId)}/saved-cards/${encodeURIComponent(id)}`;
  const requestPath = `/api/clients/${encodeURIComponent(clientSourceId)}/card-request`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["saved-card", clientSourceId],
    queryFn: () => apiGet<SavedCardResponse>(path),
  });
  if (!canRead || !q.data) return null;
  const { data: card, autoBill, cardRequest } = q.data;
  const methods = q.data.methods ?? (card ? [card] : []);
  const autoPayOn = autoBill.enabled || forAutoPay;
  if (!methods.length && !autoPayOn && !autoBill.stripeReady) return null;

  const canRequestCard =
    autoBill.stripeReady && Boolean(cardRequest?.hasEmail) && can("POST", requestPath);
  const requestCard = async () => {
    if (busy.current) return;
    busy.current = true;
    setRequesting(true);
    try {
      const res = await apiSend<{ email: string; alreadySent?: boolean }>(requestPath, "POST", {});
      await qc.invalidateQueries({ queryKey: ["saved-card", clientSourceId] });
      toast(
        res.alreadySent
          ? `Card details were just requested from ${res.email}. Wait a minute to send another email.`
          : `Card details requested from ${res.email}`,
        "success",
      );
    } catch (err) {
      toast(errorMessage(err, "Couldn't send the request"), "error");
    } finally {
      busy.current = false;
      setRequesting(false);
    }
  };
  const requestButton = canRequestCard ? (
    <button type="button" className="btn sm" onClick={requestCard} disabled={requesting}>
      <Send size={14} aria-hidden />{" "}
      {requesting ? "Sending…" : methods.length ? "Request another card" : "Request card details"}
    </button>
  ) : null;
  const requested = cardRequest?.requestedAt
    ? ` Card details were requested on ${shortDate(cardRequest.requestedAt)}.`
    : "";
  const verifying = cardRequest?.verifying
    ? " A bank account the client added is waiting for their bank to verify it."
    : "";

  if (!methods.length) {
    return (
      <div className="saved-card-bar" role="status">
        <span>
          <CreditCard size={15} aria-hidden />{" "}
          {autoPayOn
            ? "Automatic billing is on, but no card or bank account is saved yet. "
            : "No card or bank account on file. "}
          {autoBill.stripeReady
            ? canRequestCard
              ? "Request the client's card details, or it's saved the next time they pay one of their invoices online."
              : "The client's card or bank account is saved the next time they pay one of their invoices online, or when they add one in their client account."
            : "Set up Stripe in Settings → Payments so clients can pay online and save a card or bank account."}
          {requested}
          {verifying}
        </span>
        {requestButton}
      </div>
    );
  }

  const act = async (m: SavedMethod, action: "remove" | "default") => {
    const name = m.label || cardName(m.brand, m.last4);
    const bank = m.kind === "bank";
    if (
      action === "remove" &&
      !window.confirm(
        m.isDefault && methods.length === 1
          ? `Remove the ${name}? Recurring invoices will go out with a pay link until the client pays online again.`
          : m.isDefault
            ? `Remove the ${name}? The client's newest other saved method becomes the default, and recurring templates that charge the default charge that one.`
            : `Remove the ${name}? Recurring templates that charge it will charge the client's default instead.`,
      )
    )
      return;
    if (busy.current) return;
    busy.current = true;
    setWorking(m.id);
    try {
      if (action === "remove") await apiSend(methodPath(m.id), "DELETE");
      else await apiSend(`${methodPath(m.id)}/default`, "POST", {});
      await qc.invalidateQueries({ queryKey: ["saved-card", clientSourceId] });
      toast(
        action === "default"
          ? `${name} is now the default`
          : bank
            ? "Saved bank account removed"
            : "Saved card removed",
        "success",
      );
    } catch (err) {
      toast(
        errorMessage(
          err,
          action === "remove" ? "Couldn't remove the card" : "Couldn't change the default",
        ),
        "error",
      );
    } finally {
      busy.current = false;
      setWorking(null);
    }
  };
  const defaultMethod = methods.find((m) => m.isDefault) ?? methods[0]!;
  const anyBank = defaultMethod.kind === "bank";
  const choice = templateMethodChoice(methods, chosenMethodId);
  const canManage = can("DELETE", methodPath("_"));

  return (
    <div className="saved-card-bar saved-card-list" role="status" data-testid="saved-methods">
      <div style={{ flex: "1 1 100%" }}>
        {methods.length === 1 ? (anyBank ? "Saved bank account" : "Saved card") : "Saved cards"}
        {forAutoPay
          ? null
          : autoPayOn
            ? anyBank
              ? ". Recurring invoices set to auto-bill are debited from the default unless the template picks another (bank debits take a few business days to clear)."
              : ". Recurring invoices set to auto-bill are charged to the default unless the template picks another."
            : ". No recurring template charges them right now."}
        {verifying}
      </div>
      <ul
        style={{
          listStyle: "none",
          margin: 0,
          padding: 0,
          flex: "1 1 100%",
          display: "grid",
          gap: 6,
        }}
      >
        {methods.map((m) => (
          <li
            key={m.id}
            data-testid="saved-method"
            style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
          >
            {m.kind === "bank" ? (
              <Landmark size={15} aria-hidden />
            ) : (
              <CreditCard size={15} aria-hidden />
            )}
            <strong>{savedMethodText(m)}</strong>
            {m.isDefault ? <span className="badge">Default</span> : null}
            {m.expired ? <span style={{ color: "var(--amber)" }}>Expired</span> : null}
            <span style={{ flex: 1 }} />
            {canManage && !m.isDefault ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => void act(m, "default")}
                disabled={working !== null}
              >
                {working === m.id ? "Saving…" : "Make default"}
              </button>
            ) : null}
            {canManage ? (
              <button
                type="button"
                className="btn sm"
                aria-label={`Remove ${m.label || cardName(m.brand, m.last4)}`}
                onClick={() => void act(m, "remove")}
                disabled={working !== null}
              >
                {working === m.id ? "Removing…" : "Remove"}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {forAutoPay && onChooseMethod ? (
        <div className="field" style={{ flex: "1 1 100%", margin: 0 }}>
          <label htmlFor={selectId}>Charge this template to</label>
          <select
            id={selectId}
            className="input"
            value={
              choice.removed
                ? (chosenMethodId ?? "")
                : choice.method && chosenMethodId
                  ? chosenMethodId
                  : ""
            }
            onChange={(e) => onChooseMethod(e.target.value)}
          >
            <option value="">The client's default ({savedMethodText(defaultMethod)})</option>
            {choice.removed && chosenMethodId ? (
              <option value={chosenMethodId}>A removed card (charges the default)</option>
            ) : null}
            {methods.map((m) => (
              <option key={m.id} value={m.id}>
                {savedMethodText(m)}
              </option>
            ))}
          </select>
          {choice.removed ? (
            <div role="alert" style={{ fontSize: 12, color: "var(--amber)", marginTop: 4 }}>
              The card chosen for this template was removed, so AutoPay charges the client's default
              ({savedMethodText(defaultMethod)}). Choose another card to change it.
            </div>
          ) : null}
        </div>
      ) : null}
      {requestButton ? <div>{requestButton}</div> : null}
    </div>
  );
}

type AutoPayResponse = {
  data: {
    /** "charge": a Charge Card charge of the saved method, still with Stripe (#363). */
    kind?: "autopay" | "charge";
    amount?: string;
    status: "pending" | "paid" | "failed" | "retrying";
    method: "card" | "bank";
    paymentMethod: string | null;
    message: string | null;
    attempt: number;
    retryAt: string | null;
    canRetry: boolean;
    /** The client's saved card now: what Retry payment charges. */
    savedMethod?: string | null;
    /** The template's card was removed, so the client's default was charged (#1252). */
    usedDefault?: boolean;
    /** The invoice's client (or currency) changed since the decline, or it was paid: no retry. */
    retryWontCharge?: "client" | "currency" | "paid" | null;
    /** The most the retry charges (declined, less paid since), when the invoice now asks for more. */
    retryAmount?: string | null;
  } | null;
};

/**
 * The reason a charge failed, ready to be followed by ". ": Stripe's and our own messages often end
 * in a full stop already ("…pay with the invoice's link.").
 */
export function failureReason(message: string | null | undefined): string {
  const text = (message ?? "").trim().replace(/[.\s]+$/, "");
  return text || "the payment didn't go through";
}

/**
 * The banner for a declined AutoPay. A reason that already says to use the invoice's link (as older
 * failures recorded) doesn't get it said twice.
 */
export function autoPayDeclinedText(message: string | null | undefined): string {
  const reason = failureReason(message);
  const tail = /invoice's link/i.test(reason) ? "" : "; the client can pay with the invoice's link";
  return `AutoPay declined: ${reason}. It won't be retried automatically${tail}.`;
}

/**
 * The banner for a declined AutoPay charge that has a retry scheduled. The retry charges only the
 * client whose charge was declined, for at most what was declined.
 */
export function autoPayRetryingText(
  state: {
    message: string | null;
    retryWontCharge?: "client" | "currency" | "paid" | null;
    retryAmount?: string | null;
  },
  what: string,
  when: string | null,
  currency?: string,
): string {
  const failed = `AutoPay failed: ${failureReason(state.message)}.`;
  if (state.retryWontCharge === "client")
    return `${failed} The invoice was moved to another client, so it won't be charged again automatically. Use Retry payment to charge the client it's for now.`;
  if (state.retryWontCharge === "currency")
    return `${failed} The invoice's currency changed, so it won't be charged again automatically. Use Retry payment to charge it.`;
  if (state.retryWontCharge === "paid")
    return `${failed} The invoice was paid another way, so it won't be charged again automatically. Use Retry payment to charge anything that's still due.`;
  const amount = state.retryAmount
    ? ` for ${money(state.retryAmount, currency)}, the amount that stayed unpaid since AutoPay started`
    : "";
  return `${failed} ${what} will be tried again${when ? ` on ${when}` : " within 24 hours"}${amount}. The client was emailed.`;
}

/**
 * The notice for a pending charge of the client's saved method: AutoPay's, or one staff made with
 * Charge Card (a bank debit takes a few business days to clear).
 */
export function pendingChargeText(
  state: { kind?: "autopay" | "charge"; method: "card" | "bank"; amount?: string },
  what: string,
  currency?: string,
): string {
  if (state.kind === "charge") {
    const amount = state.amount ? `${money(state.amount, currency)} from ` : "";
    return state.method === "bank"
      ? `Payment processing: ${amount}${what} is being debited. Bank payments take a few business days to clear; the payment is recorded when it does.`
      : `Payment processing: ${amount}${what} is being charged. The payment is recorded when Stripe confirms it.`;
  }
  return state.method === "bank"
    ? `AutoPay: ${what} is being debited. Bank payments take a few business days to clear; the payment is recorded when it does.`
    : `AutoPay: ${what} is being charged. The payment is recorded when Stripe confirms it.`;
}

/**
 * An invoice's automatic payment, as FreshBooks shows it: charging (a bank debit takes days),
 * Retry (failed, tried again within 24 hours) or Declined, with Retry payment for owners and admins.
 * Also a Charge Card charge of the saved method while it clears. Hidden when the invoice was never
 * auto-billed or charged, or is paid.
 */
export function AutoPayBar({
  invoiceSourceId,
  currency,
}: {
  invoiceSourceId: string;
  /** The invoice's currency, for the amount of a pending Charge Card charge. */
  currency?: string;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [retrying, setRetrying] = useState(false);
  const path = `/api/invoices/${encodeURIComponent(invoiceSourceId)}/autopay`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["autopay", invoiceSourceId],
    queryFn: () => apiGet<AutoPayResponse>(path),
    // While a charge is going through, look again until Stripe's answer is recorded.
    refetchInterval: (query) => (query.state.data?.data?.status === "pending" ? 4000 : false),
  });
  const state = q.data?.data;
  // The charge settled (paid, failed, retrying): the invoice's balance and status changed too.
  const lastStatus = useRef(state?.status);
  useEffect(() => {
    const prev = lastStatus.current;
    lastStatus.current = state?.status;
    if (prev === "pending" && state?.status !== "pending") {
      void qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] });
      void qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      void qc.invalidateQueries({ queryKey: ["resources", "payments"] });
      void qc.invalidateQueries({ queryKey: ["resources", "clients"] });
      void invalidateFinancialViews(qc);
    }
  }, [state?.status, qc, invoiceSourceId]);
  if (!canRead || !state || state.status === "paid") return null;
  const what =
    state.paymentMethod || (state.method === "bank" ? "The saved bank account" : "The saved card");
  // In the business's date format, with the time of day (#761).
  const when = state.retryAt ? formatDateTime(state.retryAt) : null;
  let text: string;
  if (state.status === "pending") {
    text = pendingChargeText(state, what, currency);
  } else if (state.status === "retrying") {
    text = autoPayRetryingText(state, what, when, currency);
  } else {
    text = autoPayDeclinedText(state.message);
  }
  if (state.usedDefault)
    text +=
      " The card chosen for its recurring template was removed, so the client's default was charged.";
  const retry = async () => {
    const charged =
      state.savedMethod || (state.method === "bank" ? "the saved bank account" : "the saved card");
    const again = state.savedMethod && state.savedMethod === state.paymentMethod ? " again" : "";
    if (!window.confirm(`Charge ${charged}${again} now for what's due on this invoice?`)) return;
    setRetrying(true);
    try {
      await apiSend(path, "POST", {});
      toast("Payment retried", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't retry the payment"), "error");
    } finally {
      setRetrying(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["autopay", invoiceSourceId] }),
        qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] }),
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] }),
        qc.invalidateQueries({ queryKey: ["resources", "payments"] }),
        qc.invalidateQueries({ queryKey: ["resources", "clients"] }),
        invalidateFinancialViews(qc),
      ]);
    }
  };
  return (
    <div className="saved-card-bar" role="status" style={{ marginBottom: 14 }}>
      <span>
        {state.method === "bank" ? (
          <Landmark size={15} aria-hidden />
        ) : (
          <CreditCard size={15} aria-hidden />
        )}{" "}
        {text}
      </span>
      {state.canRetry && can("POST", path) ? (
        <button type="button" className="btn sm" onClick={retry} disabled={retrying}>
          <RotateCw size={14} aria-hidden /> {retrying ? "Retrying…" : "Retry payment"}
        </button>
      ) : null}
    </div>
  );
}

/** An invoice that had more paid before the books were restored (src/server/backups/sending-log.ts). */
export function PaidBeforeRestoreBar({
  invoiceSourceId,
  missing,
}: {
  invoiceSourceId: string;
  /** What was paid and isn't recorded here any more, formatted. */
  missing: string;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [busy, setBusy] = useState(false);
  const path = "/api/backups/not-paid";
  const notPaid = async () => {
    setBusy(true);
    try {
      await apiSend(path, "POST", { invoiceSourceId });
      await qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] });
    } catch (err) {
      toast(errorMessage(err, "Couldn't change the invoice"), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="saved-card-bar" role="status" style={{ marginBottom: 14 }}>
      <span>
        A payment of {missing} on this invoice is gone since these books were restored. Add it
        again. Until then the client isn't reminded or charged, and can't pay it online.
      </span>
      {can("POST", path) ? (
        <button type="button" className="btn sm" onClick={notPaid} disabled={busy}>
          It wasn't paid
        </button>
      ) : null}
    </div>
  );
}

/**
 * A PayPal payment whose capture answer was lost holds the invoice until PayPal says what happened
 * (#659). BosBooks asks PayPal again itself; if PayPal was removed from Settings it can't, so owners
 * and admins can release the hold after checking the order in PayPal.
 */
export function PayPalHoldBar({ invoiceSourceId }: { invoiceSourceId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [releasing, setReleasing] = useState(false);
  const path = `/api/invoices/${encodeURIComponent(invoiceSourceId)}/charge/paypal-hold`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["paypal-hold", invoiceSourceId],
    queryFn: () =>
      apiGet<{ data: { held: boolean; orderId: string | null; paypalConfigured: boolean } }>(path),
  });
  const state = q.data?.data;
  if (!canRead || !state?.held) return null;
  const release = async () => {
    if (
      !state.paypalConfigured &&
      !window.confirm(
        `Check PayPal first: open order ${state.orderId} in your PayPal account. If it was captured, the client paid: record that payment on this invoice yourself. Release the hold, so the invoice can be paid or charged again?`,
      )
    )
      return;
    setReleasing(true);
    try {
      const res = await apiSend<{ released: boolean; outcome: string }>(path, "POST", {});
      // With PayPal set up, PayPal is asked about the order rather than the hold being let go.
      toast(
        res.outcome === "released"
          ? "PayPal hold released"
          : res.outcome === "recorded"
            ? "PayPal took the payment: it's recorded on the invoice"
            : res.released
              ? "PayPal didn't take the payment: the invoice can be paid again"
              : "PayPal hasn't confirmed it yet. Try again in a few minutes.",
        "success",
      );
    } catch (err) {
      toast(errorMessage(err, "Couldn't release the hold"), "error");
    } finally {
      setReleasing(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["paypal-hold", invoiceSourceId] }),
        qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] }),
        qc.invalidateQueries({ queryKey: ["resources", "payments"] }),
        invalidateFinancialViews(qc),
      ]);
    }
  };
  return (
    <div className="saved-card-bar" role="status" style={{ marginBottom: 14 }}>
      <span>
        {state.paypalConfigured
          ? "A PayPal payment for this invoice is being confirmed with PayPal. It can't be paid or charged another way until then."
          : "A PayPal payment for this invoice couldn't be confirmed, and PayPal is no longer set up in Settings → Payments, so BosBooks can't ask PayPal about it."}
      </span>
      {can("POST", path) ? (
        <button type="button" className="btn sm" onClick={release} disabled={releasing}>
          {releasing ? "Checking…" : state.paypalConfigured ? "Check with PayPal" : "Release hold"}
        </button>
      ) : null}
    </div>
  );
}
