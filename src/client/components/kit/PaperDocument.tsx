import { useEffect, useMemo, useRef, useState } from "react";
import { useEstimateWording } from "../../lib/estimate-wording";
import { useCanRead, useCanRequest } from "../../lib/can";
import { useDebouncedValue } from "../../lib/use-debounced-value";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { defaultCurrency, formatDate, money as formatMoney, unitPrice } from "../../lib/format";
import { fetchBusinessProfile, useBusinessProfile, useToday } from "../../lib/business";
import type { BusinessProfile } from "../../../shared/business";
import { countryDisplayName } from "../../../shared/countries";
import { addressLines } from "../../../shared/address";
import {
  defaultInvoiceDueDate,
  invoiceTermsDays,
  normalizePaymentTermsDays,
} from "../../../shared/invoice-terms";
import {
  DEFAULT_DOCUMENT_BRAND,
  DOCUMENT_ACCENT_SWATCHES,
  DOCUMENT_FONT_OPTIONS,
  DOCUMENT_HEX_COLOR_ERROR,
  DOCUMENT_TEMPLATE_OPTIONS,
  documentFontStack,
  inkOnAccent,
  resolveDocumentStyle,
} from "../../../shared/document-style";
import type { DocumentBrand, DocumentFont, DocumentTemplate } from "../../../shared/document-style";
import { taxRegistrationNumbers } from "../../../shared/document-style";
import { computeDocumentTotals } from "../../pages/documents/totals";
import { isValidHex } from "../../pages/settings/options";
import { compoundTaxLookup } from "../../../shared/document-math";
import { currencyOptions } from "../../pages/documents/locale";
import { appendLines } from "../../pages/documents/unbilled-lines";
import { apiGet, useResourceList } from "../../lib/api";
import {
  LateFeeEditor,
  ReminderRowsEditor,
  summarizeLateFee,
  summarizeReminders,
} from "../late-payments";
import {
  REMINDER_GRACE_DAYS,
  isIsoDate,
  lateFeeDate,
  lateFeeOn,
  normalizeRemindersSettings,
} from "../../../shared/late-payments";
import type { LateFee, LateReminder } from "../../../shared/late-payments";
import {
  MAX_INSTALLMENTS,
  MIN_INSTALLMENTS,
  convertedSchedule,
  evenInstallmentAmountsMinor,
  evenSchedule,
  installmentAmountsMinor,
  resizedInstallments,
  schedulePayload,
  validatePaymentSchedule,
} from "../../../shared/payment-schedule";
import type { PaymentSchedule } from "../../../shared/payment-schedule";
import {
  discountLabel,
  documentTranslator,
  proposalSectionTitle,
  usesQuotes,
} from "../../../shared/document-i18n";
import type { DocumentLocale, Translate } from "../../../shared/document-i18n";
import {
  statementLabelsFor,
  statementRowDescription,
  statementRowLabel,
} from "../../../shared/client-statement";
import type { ClientStatement } from "../../../shared/client-statement";
import { percentDepositMinor, requestedDepositMinor } from "../../../shared/deposit";
import {
  currencyMinor,
  formatCurrencyMinor,
  formatMinor,
  moneyScale,
  MAX_MONEY_MINOR,
  MAX_MONEY_TEXT,
  QTY_DECIMALS,
  shownQty,
  UNIT_COST_DECIMALS,
} from "../../../shared/money";
import { DecimalInput } from "../decimal-input";
import { splitInvoicePayments } from "../../../shared/overpayment";
import "../../pages/documents/documents.css";
import { RichTextEditor, RichTextView } from "./RichText";
import { DatePicker } from "../date-input";
import { FreeTextCombobox } from "../inputs";
import type { Option } from "../inputs";
import { useLockWhileSaving } from "../form-bits";
import { stopForRefusedAmount } from "../../lib/refused-amount";
import { useToast } from "../toast";
import { UnsavedChangesGuard } from "../unsaved-changes";
import {
  CREATE_TAX,
  CreateTaxModal,
  EditBusinessModal,
  EditClientModal,
} from "./paper-editor-modals";
import type { EditedClient, NewTax } from "./paper-editor-modals";

/**
 * The big Amount Due figure shrinks to fit its box (#269): styles.css sizes it from the box's width
 * and the number of characters, up to its usual 36px.
 */
function amountFit(text: string): React.CSSProperties {
  return { "--amount-chars": Math.max(8, text.length) } as React.CSSProperties;
}

export type PaperDocumentType = "invoice" | "estimate" | "proposal" | "credit_note" | "statement";

export interface PaperLineItem {
  id?: string;
  name: string;
  description?: string;
  rate: number;
  qty: number;
  taxName1?: string;
  taxPercent1?: number;
  taxName2?: string;
  taxPercent2?: number;
  /** A saved line whose second tax was charged on the line plus the first (a compound tax). */
  compoundedTax?: boolean;
  lineTotal?: number;
  /** Time entries this line bills (invoices from time). Kept on save; removing the line unbills them. */
  modernTimeEntries?: string[];
  /** The project a generated line bills, for the project's billed amount. */
  projectSourceId?: string;
  /** Display name of the project assigned to this line (e.g. on credit note previews). */
  projectName?: string;
  /** The billable expense this line rebills. Kept on save; removing the line unbills the expense. */
  expenseSourceId?: string;
  /** The late fee line added to an overdue invoice: not discounted, and left out of a percentage deposit. */
  lateFee?: boolean;
  /** The line the importer added for a difference in the source total: not discounted. Kept on save. */
  importAdjustment?: boolean;
  /** The catalog item the line sells: sending the invoice takes it out of stock when the item tracks inventory. */
  itemSourceId?: string;
}

export interface PaperTaxBreakdown {
  name: string;
  percent?: number;
  registrationNumber?: string;
  amount: number;
}

export interface PaperProposalSection {
  id: string;
  title: string;
  type: "overview" | "scope" | "timeline" | "custom";
  content: string;
}

export interface PaperClientInfo {
  id?: string;
  organization?: string;
  contactName?: string;
  /** The contact's first name: emails greet it. */
  firstName?: string;
  email?: string;
  street?: string;
  street2?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  country?: string;
  phone?: string;
  vatNumber?: string;
  /** The name of the client's tax ID ("VAT", "GST"); printed before the number. */
  vatName?: string;
  /** The client's language: emails to them default to it. */
  language?: string;
  /** The client's currency: a new invoice or estimate for them starts in it (FreshBooks parity). */
  currencyCode?: string;
  /** The client's own late-payment reminders and late fee; null when they use Settings → Reminders. */
  lateReminders?: LateReminder[] | null;
  lateFee?: LateFee | null;
  /** The client's own payment terms (days to pay); null when they use Settings → Invoices (#735). */
  paymentTermsDays?: number | null;
}

export interface PaperCompanyInfo {
  name: string;
  ownerName?: string;
  phone?: string;
  email?: string;
  street: string;
  cityProvincePostal: string;
  country: string;
  taxNumber?: string;
  logoUrl?: string;
  /** The picture under the band in the Modern template. */
  bannerUrl?: string;
}

export interface PaperDocumentData {
  type?: PaperDocumentType;
  documentNumber: string;
  status?: string;
  issueDate: string;
  dueDate?: string;
  poNumber?: string;
  referenceName?: string;
  currencyCode?: string;
  language?: string;
  client?: PaperClientInfo;
  company?: PaperCompanyInfo;
  lines: PaperLineItem[];
  subtotal?: number;
  discountPercent?: number;
  discountAmount?: number;
  /** The editor's discount type: a percent of the subtotal, or a flat amount. */
  discountMode?: "percent" | "amount";
  taxes?: PaperTaxBreakdown[];
  /** Each tax is rounded once on the invoice (isTaxRoundedOnce), so an edit keeps its total. */
  taxRoundedOnce?: boolean;
  total?: number;
  amountPaid?: number;
  depositPercent?: number;
  depositAmount?: number;
  /** The deposit's progress on an invoice ("due", "partial", "paid"), shown under the deposit. */
  depositStatus?: "due" | "partial" | "paid";
  amountDue?: number;
  terms?: string;
  notes?: string;
  /** Rich text (sanitised HTML, src/shared/rich-text.ts) per section. */
  proposalSections?: PaperProposalSection[];
  /** Where the sections' images are read from; the team files API when omitted. */
  proposalImageSrc?: (fileId: string) => string | null;
  acceptedAt?: string;
  acceptedBy?: string;
  accentColor?: string;
  fontFamily?: DocumentFont;
  templateStyle?: DocumentTemplate;
  /** The style above was chosen for this document (or already resolved, e.g. by the portal API): don't apply the brand defaults. */
  styleOverride?: boolean;
  onlinePaymentsEnabled?: boolean;
  paymentRemindersEnabled?: boolean;
  lateFeesEnabled?: boolean;
  /**
   * This invoice's own late-payment reminders and late fee (src/server/reminders). Undefined on a new
   * invoice until edited: the server then copies the client's settings or Settings → Reminders.
   */
  lateReminders?: LateReminder[] | null;
  lateFee?: LateFee | null;
  /** Invoice only: this invoice's own "allow partial payments", or null/undefined for the Payment Options default. */
  allowPartialPayments?: boolean | null;
  /** Invoice only: the payment schedule as saved (the editor), null to remove it. */
  paymentScheduleInput?: PaymentSchedule | null;
  /** Invoice only: the payment schedule's installments and their progress (the sheet). */
  paymentSchedule?: PaperScheduleRow[];
  attachments?: Array<{ name: string; size?: string; url?: string }>;
  /** Statements: the ledger computed by src/shared/client-statement.ts (shown instead of lines). */
  statement?: ClientStatement;
  /** Statements: wraps a row's invoice number in a link to the invoice (#968). */
  statementInvoiceLink?: (invoiceSourceId: string, children: ReactNode) => ReactNode;
}

/** One installment of an invoice's payment schedule, with its progress (amounts as decimal strings). */
export type PaperScheduleRow = {
  position: number;
  dueDate: string;
  amount: string;
  paid: string;
  due: string;
  status: "paid" | "partial" | "due" | "overdue";
};

const SCHEDULE_STATUS_KEYS = {
  paid: "badgePaid",
  partial: "badgePartial",
  due: "badgeDue",
  overdue: "badgeOverdue",
} as const;

/** Neutral default accent colour for new documents (overridable per document). */
export const DEFAULT_DOCUMENT_ACCENT = "#1e293b";

/** Build the sender block shown on documents from the configured business profile. */
export function companyFromProfile(
  p: Partial<BusinessProfile> | null | undefined,
): PaperCompanyInfo {
  const cityProv = [p?.city, p?.province].filter(Boolean).join(", ");
  const brand = p?.documentBrand ?? DEFAULT_DOCUMENT_BRAND;
  return {
    name: p?.name ?? "",
    phone: p?.phone || undefined,
    email: p?.email || undefined,
    street: [p?.address1, p?.address2].filter(Boolean).join(", "),
    cityProvincePostal: [cityProv, p?.postalCode].filter(Boolean).join(" "),
    country: countryDisplayName(p?.country ?? "", p?.locale),
    // Settings → Tax → Show Tax Number and Settings → Brand → Show Logo.
    taxNumber: brand.showTaxNumber ? p?.taxNumber || undefined : undefined,
    logoUrl: brand.showLogo ? p?.logoUrl || undefined : undefined,
    bannerUrl: p?.bannerUrl || undefined,
  };
}

/** Settings → Brand Appearance defaults for documents (neutral defaults while loading or without a session). */
export function useDocumentBrand(enabled = true): DocumentBrand {
  const q = useQuery({
    queryKey: ["business-profile"],
    queryFn: fetchBusinessProfile,
    staleTime: 60_000,
    enabled,
  });
  return q.data?.documentBrand ?? DEFAULT_DOCUMENT_BRAND;
}

/**
 * Each tax's registration number by tax name, from the user's tax records, for the tax rows of a
 * saved document (FreshBooks prints "GST (5% #123456789)"). Empty when Settings → Tax → Show Tax
 * Number on Invoices is off.
 */
export function useDocumentTaxNumbers(): Record<string, string> {
  const brand = useDocumentBrand();
  const taxes = useResourceList("taxes");
  return useMemo(
    () =>
      taxRegistrationNumbers(
        (taxes.data ?? []).map((t) => ({
          name: t.title,
          number: (t as { number?: string | null }).number ?? t.sourceNumber,
        })),
        brand.showTaxNumber,
      ),
    [taxes.data, brand.showTaxNumber],
  );
}

/**
 * The company shown as the sender: the explicit override when given (e.g. from a public portal
 * payload), otherwise the signed-in business profile. Never sample data.
 */
export function useDocumentCompany(override?: PaperCompanyInfo): PaperCompanyInfo {
  const q = useQuery({
    queryKey: ["business-profile"],
    queryFn: fetchBusinessProfile,
    staleTime: 60_000,
    enabled: !override,
  });
  return override ?? companyFromProfile(q.data);
}

/** The configured company logo, or the company name in text when there is no logo. */
export function CompanyLogo({
  logoUrl,
  name,
  className,
}: {
  logoUrl?: string;
  name?: string;
  className?: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => setImgFailed(false), [logoUrl]);
  if (logoUrl && !imgFailed) {
    return (
      <div className={`ui-paper-logo ${className ?? ""}`}>
        <img
          src={logoUrl}
          alt={name || "Company logo"}
          onError={() => setImgFailed(true)}
          style={{ maxHeight: 90, maxWidth: 220, objectFit: "contain" }}
        />
      </div>
    );
  }
  if (!name) return <div className={`ui-paper-logo ${className ?? ""}`} />;
  return (
    <div
      className={`ui-paper-logo ${className ?? ""}`}
      style={{ fontSize: 26, fontWeight: 700, color: "#1f2937" }}
    >
      {name}
    </div>
  );
}

/**
 * The top of the sheet: the logo and the sender block, or Modern's band with the name and contact
 * details on the left and the address on the right, above the banner picture if there is one.
 */
function PaperTop({
  company,
  template,
  onEdit,
}: {
  company: PaperCompanyInfo;
  template: DocumentTemplate;
  onEdit?: () => void;
}) {
  if (template !== "band") {
    return (
      <div className="ui-paper-top">
        <CompanyLogo logoUrl={company.logoUrl} name={company.name} />
        <CompanySender company={company} onEdit={onEdit} />
      </div>
    );
  }
  const { name, phone, email, bannerUrl, ...address } = company;
  return (
    <>
      <div className="ui-paper-top">
        <div className="ui-paper-band-name">
          <strong>{name}</strong>
          {phone ? <div>{phone}</div> : null}
          {email ? <div>{email}</div> : null}
        </div>
        <CompanySender company={{ ...address, name: "" }} onEdit={onEdit} />
      </div>
      {bannerUrl ? (
        <img
          key={bannerUrl}
          className="ui-paper-banner"
          src={bannerUrl}
          alt=""
          onError={(e) => {
            e.currentTarget.style.display = "none";
          }}
        />
      ) : null}
    </>
  );
}

/** A small drawing of a template's layout, for the pickers in Settings and the editor. */
export function TemplateThumbnail({
  template,
  accentColor,
}: {
  template: DocumentTemplate;
  accentColor: string;
}) {
  const line = (x: number, y: number, width: number, fill = "#cbd5e1") => (
    <rect key={`${x}-${y}`} x={x} y={y} width={width} height={2} rx={1} fill={fill} />
  );
  return (
    <svg viewBox="0 0 80 56" aria-hidden="true" className="ui-paper-thumb">
      <rect width={80} height={56} fill="#ffffff" />
      {template === "band" ? (
        <>
          <rect width={80} height={15} fill={accentColor} />
          {[line(6, 6, 20, inkOnAccent(accentColor)), line(58, 6, 16, inkOnAccent(accentColor))]}
          {[line(6, 23, 44), line(6, 30, 44), line(6, 37, 44), line(30, 46, 20, accentColor)]}
          <path d="M55 20v32" stroke="#94a3b8" strokeWidth={0.8} strokeDasharray="1 2" />
          {[line(60, 23, 14, accentColor), line(64, 30, 10), line(62, 37, 12), line(64, 44, 10)]}
        </>
      ) : (
        <>
          <rect
            x={template === "classic" ? 60 : 6}
            y={5}
            width={14}
            height={8}
            rx={1}
            fill={accentColor}
          />
          {template === "classic"
            ? [line(6, 5, 18), line(6, 9, 14), line(6, 18, 18), line(6, 22, 14)]
            : [line(58, 5, 16), line(62, 9, 12), line(6, 19, 14), line(27, 19, 10)]}
          {template === "classic"
            ? [line(48, 18, 26), line(48, 22, 26)]
            : [line(43, 19, 10), line(60, 19, 14, accentColor)]}
          <rect x={6} y={28} width={68} height={1.6} fill={accentColor} />
          {[line(6, 34, 68), line(6, 40, 68), line(48, 48, 26, accentColor)]}
        </>
      )}
    </svg>
  );
}

/** Sender block (top right of the sheet). Only configured fields are shown. */
function CompanySender({
  company,
  onEdit,
}: {
  company: PaperCompanyInfo;
  /** The editor, for members who can change the business details (#519). */
  onEdit?: () => void;
}) {
  return (
    <div className="ui-paper-sender">
      {company.name ? <strong>{company.name}</strong> : null}
      {company.ownerName ? <div>{company.ownerName}</div> : null}
      {company.phone ? <div>{company.phone}</div> : null}
      {company.email ? <div>{company.email}</div> : null}
      {company.street ? <div>{company.street}</div> : null}
      {company.cityProvincePostal ? <div>{company.cityProvincePostal}</div> : null}
      {company.country ? <div>{company.country}</div> : null}
      {company.taxNumber ? <div>Tax # {company.taxNumber}</div> : null}
      {onEdit ? (
        <button type="button" className="ui-paper-edit-business" onClick={onEdit}>
          Edit business details
        </button>
      ) : null}
    </div>
  );
}

/**
 * Status banner displayed above the paper sheet (e.g. "This invoice has been paid", "This invoice is overdue by 14 days")
 */
/**
 * Switching the deposit between a percent and a flat amount keeps the deposit: the amount it came to
 * becomes the new flat amount, or the flat amount becomes a percent of the total (2 decimals). A value
 * already typed in for the new type is kept.
 */
export function switchDepositMode(
  current: {
    mode: "percent" | "amount";
    percent: number;
    flat: number;
    amount: number;
    base: number;
  },
  mode: "percent" | "amount",
): { mode: "percent" | "amount"; percent: number; flat: number } {
  const { percent, flat } = current;
  if (mode === current.mode) return { mode, percent, flat };
  if (mode === "amount")
    return { mode, percent, flat: flat > 0 ? flat : Math.max(0, current.amount) };
  const fromFlat =
    current.base > 0 ? Math.round((current.amount / current.base) * 10_000) / 100 : 0;
  return { mode, percent: percent > 0 ? percent : Math.min(100, Math.max(0, fromFlat)), flat };
}

/**
 * The deposit the editor previews and sends, worked out with the same rule as saving and Checkout
 * (requestedDepositMinor in shared/deposit.ts).
 */
export function editorDepositAmount(input: {
  mode: "percent" | "amount";
  percent: number;
  flat: number;
  depositBase: number;
  currencyCode?: string | null;
  /** The deposit as the document was opened. */
  saved?: { percent?: number; amount?: number };
}): number {
  const { currencyCode } = input;
  const baseMinor = currencyMinor(input.depositBase, currencyCode);
  const amountMinor =
    input.mode === "percent"
      ? percentDepositMinor(baseMinor, input.percent, currencyCode, input.saved)
      : requestedDepositMinor({ depositAmount: input.flat }, baseMinor, { currencyCode })
          .amountMinor;
  return Number(formatCurrencyMinor(amountMinor, input.currencyCode));
}

export function DocumentStatusBanner({
  status,
  message,
  actionLabel,
  onAction,
}: {
  status?: string;
  message?: ReactNode;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const s = (status ?? "").toLowerCase();
  const isPaid = s.includes("paid") || s.includes("accepted") || s.includes("invoiced");
  const isOverdue = s.includes("overdue") || s.includes("declined");
  const isSent = s.includes("sent") || s.includes("viewed") || s.includes("partial");

  const defaultMessage = useMemo(() => {
    if (message) return message;
    if (s === "paid") return "This invoice has been paid in full.";
    if (s === "overdue") return "This invoice is overdue.";
    if (s === "sent") return "This document has been sent.";
    if (s === "viewed") return "This document was viewed by the client.";
    if (s === "accepted") return "This estimate was accepted by the client.";
    if (s === "invoiced") return "This estimate has been converted to an invoice.";
    if (s === "partial") return "This invoice has been partially paid.";
    return "This document is currently a draft.";
  }, [message, s]);

  const variantClass = isPaid
    ? "ui-doc-status-banner--paid paid"
    : isOverdue
      ? "ui-doc-status-banner--overdue overdue"
      : isSent
        ? "ui-doc-status-banner--sent sent"
        : "ui-doc-status-banner--draft draft";

  return (
    <div
      className={`ui-doc-status-banner ui-status-banner ${variantClass}`}
      style={{
        flex: 1,
        minWidth: 0,
        width: "100%",
        maxWidth: "100%",
        boxSizing: "border-box",
        margin: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
        {/* Decoration: the message says it all, so screen readers skip the glyph. */}
        <span
          aria-hidden="true"
          style={{
            display: "inline-flex",
            width: 22,
            height: 22,
            borderRadius: "50%",
            alignItems: "center",
            justifyContent: "center",
            background: isPaid ? "#16a34a" : isOverdue ? "#dc2626" : isSent ? "#0284c7" : "#64748b",
            color: "#ffffff",
            fontSize: 12,
            fontWeight: 700,
            flexShrink: 0,
          }}
        >
          {isPaid ? "✓" : isOverdue ? "!" : "i"}
        </span>
        <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{defaultMessage}</span>
      </div>
      {actionLabel && onAction ? (
        <button type="button" className="btn btn-secondary btn-sm" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

const ENGLISH = documentTranslator("en");

/**
 * The words of a document shown in the app (no client locale): English, saying Quote for Estimate
 * when the account language is English (UK) (#514).
 */
function useAppTranslator(enabled = true): Translate {
  const q = useQuery({
    queryKey: ["business-profile"],
    queryFn: fetchBusinessProfile,
    staleTime: 60_000,
    enabled,
  });
  const quotes = usesQuotes(q.data?.locale);
  return useMemo(() => (quotes ? documentTranslator("en", { quotes }) : ENGLISH), [quotes]);
}

function getDocLabels(
  type: PaperDocumentType = "invoice",
  currency = defaultCurrency(),
  t: Translate = ENGLISH,
) {
  switch (type) {
    case "estimate":
    case "proposal": {
      const total = `${t(type === "proposal" ? "proposalTotal" : "estimateTotal")} (${currency})`;
      return {
        title: t(type),
        billedTo: t("preparedFor"),
        dateLabel: t("dateOfIssue"),
        dueLabel: t("validUntil"),
        numberLabel: t(type === "proposal" ? "proposalNumber" : "estimateNumber"),
        amountHeaderLabel: total,
        bottomTotalLabel: total,
      };
    }
    case "credit_note":
      return {
        title: t("creditNote"),
        billedTo: t("preparedFor"),
        dateLabel: t("dateOfIssue"),
        dueLabel: t("status"),
        numberLabel: t("creditNoteNumber"),
        amountHeaderLabel: `${t("availableCredit")} (${currency})`,
        bottomTotalLabel: `${t("availableCredit")} (${currency})`,
      };
    case "statement":
      return {
        title: t("statementOfAccount"),
        billedTo: t("to"),
        dateLabel: t("statementDate"),
        dueLabel: t("period"),
        numberLabel: t("account"),
        amountHeaderLabel: `${t("amountDue")} (${currency})`,
        bottomTotalLabel: `${t("amountDue")} (${currency})`,
      };
    case "invoice":
    default:
      return {
        title: t("invoice"),
        billedTo: t("billedTo"),
        dateLabel: t("dateOfIssue"),
        dueLabel: t("dueDate"),
        numberLabel: t("invoiceNumber"),
        amountHeaderLabel: `${t("amountDue")} (${currency})`,
        bottomTotalLabel: `${t("amountDue")} (${currency})`,
      };
  }
}

export interface PaperDocumentSheetProps {
  data: PaperDocumentData;
  statusBanner?: ReactNode;
  childrenBelowTotals?: ReactNode;
  onAcceptEstimate?: (signatureName: string) => void;
  className?: string;
  /**
   * Show the document in the client's language and locale (the client portal). Without it the sheet
   * uses English labels and the business locale, as in the app.
   */
  documentLocale?: DocumentLocale;
}

/**
 * Read-only paper document sheet.
 * Works for Invoices, Estimates, Proposals, Credit Notes, and Client Statements.
 */
export function PaperDocumentSheet({
  data,
  statusBanner,
  childrenBelowTotals,
  onAcceptEstimate,
  className,
  documentLocale,
}: PaperDocumentSheetProps) {
  const [signatureInput, setSignatureInput] = useState("");
  const type = data.type ?? "invoice";
  const currency = data.currencyCode || defaultCurrency();
  const company = useDocumentCompany(data.company);
  const client = data.client;
  // The document's own style over Settings → Brand Appearance (the portal sends all three already resolved).
  const hasCompleteStyle =
    data.styleOverride === true &&
    Boolean(data.accentColor) &&
    Boolean(data.fontFamily) &&
    Boolean(data.templateStyle);
  const brand = useDocumentBrand(!hasCompleteStyle);
  const style = resolveDocumentStyle(data, brand);
  const accentColor = style.accentColor;
  const appT = useAppTranslator(!documentLocale);
  const t = useMemo(
    () => (documentLocale ? documentTranslator(documentLocale.language, documentLocale) : appT),
    [documentLocale, appT],
  );
  const locale = documentLocale?.locale;
  const labels = getDocLabels(type, currency, t);
  const fmtDate = (v: string | null | undefined) => formatDate(v, locale);
  const fmtMoney = (v: number | string | null | undefined, c?: string) => formatMoney(v, c, locale);

  // Totals are computed in minor units with the discount applied before tax (see pages/documents/totals.ts).
  const computed = useMemo(
    () =>
      computeDocumentTotals(data.lines ?? [], {
        discountPercent: data.discountPercent,
        discountAmount: data.discountAmount,
        currency,
      }),
    [data.lines, data.discountPercent, data.discountAmount, currency],
  );

  const computedLines = useMemo(() => {
    return (data.lines ?? []).map((line, i) => {
      const rate = Number(line.rate) || 0;
      const qty = Number(line.qty) || 0;
      const lineTotal =
        line.lineTotal !== undefined ? Number(line.lineTotal) : computed.lineTotals[i];
      return { ...line, rate, qty, lineTotal };
    });
  }, [data.lines, computed]);

  const subtotal = data.subtotal !== undefined ? Number(data.subtotal) : computed.subtotal;
  const discountAmount =
    data.discountAmount !== undefined ? Number(data.discountAmount) : computed.discountAmount;
  const taxes: PaperTaxBreakdown[] =
    data.taxes && data.taxes.length > 0 ? data.taxes : computed.taxes;
  const taxTotal = taxes.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
  const total = data.total !== undefined ? Number(data.total) : computed.total;

  const amountPaid = Number(data.amountPaid ?? 0);
  // Paid above the total is the client's credit: show the total as paid, and the rest as overpaid.
  const paidSplit = splitInvoicePayments(amountPaid, total, currency);

  const amountDue = useMemo(() => {
    if (data.amountDue !== undefined) return Number(data.amountDue);
    if (type === "estimate" || type === "proposal") return total;
    return Math.max(0, total - amountPaid);
  }, [data.amountDue, total, amountPaid, type]);

  const fontStack = documentFontStack(style.fontFamily);
  const termsDays = type === "invoice" ? invoiceTermsDays(data.issueDate, data.dueDate) : null;

  return (
    <div className={className}>
      {statusBanner ? <div style={{ marginBottom: 14, maxWidth: 860 }}>{statusBanner}</div> : null}
      <div
        className={`ui-paper-sheet ui-paper-tpl-${style.templateStyle}${type === "statement" ? " is-wide" : ""}`}
        style={
          {
            "--paper-accent": accentColor,
            "--paper-on-accent": inkOnAccent(accentColor),
            fontFamily: fontStack,
          } as React.CSSProperties
        }
      >
        {/* The templates (documents.css) place these three: the top, the details and the body. */}
        <div className="ui-paper-page">
          <PaperTop company={company} template={style.templateStyle} />

          {/* Metadata Grid: Billed To | Date of Issue / Due Date | Invoice Number / PO Number | Big Amount Due */}
          <div className="ui-paper-meta-grid">
            <div>
              <div className="ui-paper-label">{labels.billedTo}</div>
              {client ? (
                <div className="ui-paper-value" style={{ lineHeight: 1.5 }}>
                  <div style={{ fontWeight: 600 }}>
                    {client.organization || client.contactName || t("client")}
                  </div>
                  {client.organization && client.contactName ? (
                    <div>{client.contactName}</div>
                  ) : null}
                  {addressLines(client, documentLocale?.locale).map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                  {client.vatNumber ? (
                    <div>
                      {client.vatName || "VAT"}: {client.vatNumber}
                    </div>
                  ) : null}
                  {client.phone ? <div>{client.phone}</div> : null}
                  {client.email ? (
                    <div style={{ color: "#64748b", fontSize: 12.5 }}>{client.email}</div>
                  ) : null}
                </div>
              ) : (
                <div className="ui-paper-value" style={{ color: "var(--text-faint)" }}>
                  {t("noClient")}
                </div>
              )}
            </div>

            <div>
              <div className="ui-paper-field">
                <div className="ui-paper-label">{labels.dateLabel}</div>
                <div className="ui-paper-value">{fmtDate(data.issueDate)}</div>
              </div>
              {data.dueDate ? (
                <div className="ui-paper-field">
                  <div className="ui-paper-label">{labels.dueLabel}</div>
                  <div className="ui-paper-value">
                    {data.dueDate.includes("-") ? fmtDate(data.dueDate) : data.dueDate}
                  </div>
                </div>
              ) : null}
              {termsDays !== null ? (
                <div className="ui-paper-field">
                  <div className="ui-paper-label">{t("paymentTermsLabel")}</div>
                  <div className="ui-paper-value">
                    {termsDays === 0
                      ? t("paymentTermsDueOnReceipt")
                      : t("paymentTermsNet", { days: termsDays })}
                  </div>
                </div>
              ) : null}
            </div>

            <div>
              <div className="ui-paper-field">
                <div className="ui-paper-label">{labels.numberLabel}</div>
                <div className="ui-paper-value">{data.documentNumber}</div>
              </div>
              {data.poNumber || data.referenceName ? (
                <div className="ui-paper-field">
                  <div className="ui-paper-label">
                    {data.referenceName ? t("reference") : t("poNumber")}
                  </div>
                  <div className="ui-paper-value">{data.referenceName || data.poNumber}</div>
                </div>
              ) : null}
            </div>

            <div className="ui-paper-amount-due-box">
              <div className="ui-paper-label">{labels.amountHeaderLabel}</div>
              <div
                className="ui-paper-amount-due-value"
                style={amountFit(fmtMoney(amountDue, currency))}
              >
                {fmtMoney(amountDue, currency)}
              </div>
            </div>
          </div>

          <div className="ui-paper-body">
            {/* Proposal Rich-Text Sections (Overview, Scope of Work, Timeline) when type === "proposal" */}
            {type === "proposal" && data.proposalSections && data.proposalSections.length > 0 ? (
              <div
                className="ui-paper-proposal-sections"
                style={{ margin: "34px 0 28px", display: "grid", gap: 20 }}
              >
                {data.proposalSections.map((sec) => (
                  <div
                    key={sec.id}
                    className="ui-paper-proposal-section"
                    style={{
                      borderTop: `2px solid ${accentColor}`,
                      paddingTop: 14,
                    }}
                  >
                    <div
                      className="ui-paper-proposal-heading"
                      style={{
                        fontSize: 15,
                        fontWeight: 700,
                        color: accentColor,
                        marginBottom: 8,
                      }}
                    >
                      {proposalSectionTitle(sec, t)}
                    </div>
                    <RichTextView
                      html={sec.content}
                      imageSrc={data.proposalImageSrc}
                      style={{ fontSize: 13.5, color: "#334155" }}
                    />
                  </div>
                ))}
              </div>
            ) : null}

            {/* Accent divider */}
            <hr className="ui-paper-divider" />

            {type === "statement" && data.statement ? (
              <StatementLedger
                statement={data.statement}
                t={t}
                fmtDate={fmtDate}
                fmtMoney={fmtMoney}
                invoiceLink={data.statementInvoiceLink}
              />
            ) : (
              <>
                {/* Line Items Table: Description | Rate | Qty | Line Total */}
                <table className="ui-paper-lines-table">
                  <thead>
                    <tr>
                      <th style={{ width: "56%" }}>{t("description")}</th>
                      <th style={{ width: "16%" }}>{t("rate")}</th>
                      <th style={{ width: "12%" }}>{t("qty")}</th>
                      <th style={{ width: "16%" }}>{t("lineTotal")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {computedLines.length === 0 ? (
                      <tr>
                        <td colSpan={4} style={{ color: "var(--text-faint)", padding: "24px 0" }}>
                          {t("noLineItems")}
                        </td>
                      </tr>
                    ) : (
                      computedLines.map((line, index) => {
                        const taxBadges: string[] = [];
                        if (line.taxName1) {
                          taxBadges.push(
                            line.taxPercent1
                              ? `${line.taxName1} (${line.taxPercent1}%)`
                              : line.taxName1,
                          );
                        }
                        if (line.taxName2) {
                          taxBadges.push(
                            line.taxPercent2
                              ? `${line.taxName2} (${line.taxPercent2}%)`
                              : line.taxName2,
                          );
                        }
                        return (
                          <tr key={line.id ?? index}>
                            <td>
                              <div className="ui-paper-line-title">{line.name || t("item")}</div>
                              {line.description ? (
                                <div className="ui-paper-line-desc">{line.description}</div>
                              ) : null}
                              {line.projectName ? (
                                <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 4 }}>
                                  Project: {line.projectName}
                                </div>
                              ) : null}
                              {taxBadges.length > 0 ? (
                                <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 4 }}>
                                  {t("taxes")}: {taxBadges.join(", ")}
                                </div>
                              ) : null}
                            </td>
                            <td>{unitPrice(line.rate, currency, locale)}</td>
                            <td>{shownQty(line.qty)}</td>
                            <td style={{ fontWeight: 500 }}>
                              {fmtMoney(line.lineTotal, currency)}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>

                {/* Right-aligned Totals Block */}
                <div className="ui-paper-totals-wrap">
                  <div className="ui-paper-totals">
                    <div className="ui-paper-totals-row">
                      <span className="ui-paper-totals-label">{t("subtotal")}</span>
                      <span className="ui-paper-totals-val">{fmtMoney(subtotal, currency)}</span>
                    </div>

                    {discountAmount > 0 ? (
                      <div className="ui-paper-totals-row">
                        <span className="ui-paper-totals-label">
                          {discountLabel(t, data.discountPercent)}
                        </span>
                        <span className="ui-paper-totals-val" style={{ color: "#dc2626" }}>
                          -{fmtMoney(discountAmount, currency)}
                        </span>
                      </div>
                    ) : null}

                    {taxes.map((tax, idx) => (
                      <div key={idx} className="ui-paper-totals-row">
                        <span className="ui-paper-totals-label">
                          {tax.name}
                          {tax.percent !== undefined
                            ? ` (${tax.percent}%${tax.registrationNumber ? ` #${tax.registrationNumber}` : ""})`
                            : ""}
                        </span>
                        <span className="ui-paper-totals-val">
                          {fmtMoney(tax.amount, currency)}
                        </span>
                      </div>
                    ))}

                    <div className="ui-paper-totals-row is-total">
                      <span
                        className="ui-paper-totals-label"
                        style={{ fontWeight: 600, color: "#1e293b" }}
                      >
                        {t("total")}
                      </span>
                      <span className="ui-paper-totals-val">{fmtMoney(total, currency)}</span>
                    </div>

                    {type === "invoice" || type === "statement" ? (
                      <div className="ui-paper-totals-row">
                        <span className="ui-paper-totals-label">{t("amountPaid")}</span>
                        <span className="ui-paper-totals-val">
                          {fmtMoney(type === "invoice" ? paidSplit.applied : amountPaid, currency)}
                        </span>
                      </div>
                    ) : null}

                    {type === "invoice" && paidSplit.overpaid > 0 ? (
                      <div className="ui-paper-totals-row">
                        <span className="ui-paper-totals-label">{t("overpaid")}</span>
                        <span className="ui-paper-totals-val" style={{ color: "#b45309" }}>
                          {fmtMoney(paidSplit.overpaid, currency)}
                        </span>
                      </div>
                    ) : null}

                    <div className="ui-paper-totals-row is-amount-due">
                      <span className="ui-paper-totals-label">{labels.bottomTotalLabel}</span>
                      <span className="ui-paper-totals-val">{fmtMoney(amountDue, currency)}</span>
                    </div>

                    {data.depositAmount && data.depositAmount > 0 ? (
                      <div className="ui-paper-totals-row" style={{ marginTop: 4 }}>
                        <span className="ui-paper-totals-label">
                          {data.depositStatus === "paid"
                            ? t("depositPaid")
                            : data.depositStatus === "partial"
                              ? t("depositPartiallyPaid")
                              : type === "invoice"
                                ? t("depositDue")
                                : t("depositRequested")}
                          {data.depositPercent ? ` (${data.depositPercent}%)` : ""}
                        </span>
                        <span className="ui-paper-totals-val" style={{ fontWeight: 600 }}>
                          {fmtMoney(data.depositAmount, currency)}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </div>
              </>
            )}

            {type === "invoice" && data.paymentSchedule?.length ? (
              <div className="ui-paper-schedule">
                <div className="ui-paper-label">{t("paymentSchedule")}</div>
                <table className="ui-paper-table">
                  <thead>
                    <tr>
                      <th>{t("installment")}</th>
                      <th>{t("dueDate")}</th>
                      <th>{t("amount")}</th>
                      <th>{t("status")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.paymentSchedule.map((row) => (
                      <tr key={row.position}>
                        <td>
                          {t("installmentOf", {
                            n: row.position,
                            count: data.paymentSchedule!.length,
                          })}
                        </td>
                        <td>{fmtDate(row.dueDate)}</td>
                        <td>{fmtMoney(row.amount, currency)}</td>
                        <td>
                          {t(SCHEDULE_STATUS_KEYS[row.status])}
                          {row.status === "partial" ||
                          (row.status === "overdue" && Number(row.paid) > 0)
                            ? ` (${fmtMoney(row.due, currency)} ${t("remaining").toLowerCase()})`
                            : ""}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            {childrenBelowTotals}

            {/* Estimate / Proposal Electronic Signature & Acceptance Block */}
            {(type === "estimate" || type === "proposal") &&
            (data.acceptedAt || onAcceptEstimate) ? (
              <div
                className="ui-paper-signature"
                style={{
                  marginTop: 32,
                  padding: "18px 20px",
                  borderRadius: 6,
                  background: data.acceptedAt ? "#f0fdf4" : "#f8fafc",
                  border: `1px solid ${data.acceptedAt ? "#bbf7d0" : "#e2e8f0"}`,
                }}
              >
                {data.acceptedAt ? (
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <div>
                      <div
                        style={{
                          fontSize: 12,
                          fontWeight: 700,
                          color: "#15803d",
                          textTransform: "uppercase",
                        }}
                      >
                        ✓ {t("signedAndAccepted")}
                      </div>
                      <div
                        style={{
                          fontSize: 15,
                          fontFamily: "Georgia, serif",
                          fontStyle: "italic",
                          marginTop: 4,
                        }}
                      >
                        {t("signedBy", {
                          name:
                            data.acceptedBy ||
                            client?.contactName ||
                            client?.organization ||
                            t("client"),
                        })}
                      </div>
                    </div>
                    <div style={{ fontSize: 12.5, color: "#475569" }}>
                      {fmtDate(data.acceptedAt)}
                    </div>
                  </div>
                ) : onAcceptEstimate ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                    <div style={{ flex: 1, minWidth: 220 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: "#1e293b" }}>
                        Ready to approve this {type}?
                      </div>
                      <div style={{ fontSize: 12, color: "#64748b" }}>
                        Type your full name below to electronically sign and accept.
                      </div>
                    </div>
                    <input
                      type="text"
                      className="input"
                      style={{ maxWidth: 220 }}
                      placeholder="Type full name to sign..."
                      value={signatureInput}
                      onChange={(e) => setSignatureInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!signatureInput.trim()}
                      onClick={() => {
                        if (signatureInput.trim()) {
                          onAcceptEstimate(signatureInput.trim());
                        }
                      }}
                    >
                      Accept
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Bottom Notes & Terms */}
            {data.terms || data.notes ? (
              <div className="ui-paper-footer">
                {data.notes ? (
                  <div>
                    <div className="ui-paper-label">{t("notes")}</div>
                    <div className="ui-paper-footer-text">{data.notes}</div>
                  </div>
                ) : null}
                {data.terms ? (
                  <div>
                    <div className="ui-paper-label">{t("terms")}</div>
                    <div className="ui-paper-footer-text">{data.terms}</div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ==========================================================================
   2. Interactive WYSIWYG On-Paper Document Editor + Right-hand Settings Panel
   ========================================================================== */

export interface CatalogItemOption {
  id: string;
  name: string;
  description?: string;
  rate: number;
  /** The currency the item's rate is in, when it has one (a KWD item keeps 3 decimals, #688). */
  currencyCode?: string;
  /** The item's id, for catalog items (not services). */
  itemSourceId?: string;
  /** In stock, when the item tracks inventory. */
  stock?: number | null;
  taxName1?: string;
  taxPercent1?: number;
  taxName2?: string;
  taxPercent2?: number;
  compoundedTax?: boolean;
}

export interface TaxOption {
  id: string;
  name: string;
  percent: number;
  number?: string;
  /** A compound tax: charged on top of the line's other (primary) tax. */
  compound?: boolean;
}

/** False when nothing was saved, or a navigation to run once the leave guard knows it saved. */
export type SaveOutcome = void | boolean | (() => void | Promise<void>);

/**
 * Keep asking before leaving during a slow save and after a failure (#540, #1288). Once saved, the
 * document on screen counts as saved, also when something arrived while the editor was locked: the
 * save's own navigation must not ask, because staying would leave the editor locked for good.
 */
export async function trackSave(
  savedKey: { current: string | null },
  currentKey: { current: string },
  fn: () => SaveOutcome | Promise<SaveOutcome>,
): Promise<void> {
  const outcome = await fn();
  if (outcome === false) return;
  savedKey.current = currentKey.current;
  if (typeof outcome === "function") await outcome();
}

export interface PaperDocumentEditorProps {
  type?: PaperDocumentType;
  initialData?: Partial<PaperDocumentData>;
  clients?: PaperClientInfo[];
  /**
   * Searches clients on the server as the picker is typed in (large books, #492). Without it, the
   * picker filters `clients`.
   */
  onSearchClients?: (q: string) => Promise<PaperClientInfo[]>;
  catalogItems?: CatalogItemOption[];
  /** The business's taxes; undefined until they have loaded. */
  availableTaxes?: TaxOption[];
  /** Shown above the lines: items, services or taxes that couldn't be loaded. */
  linesNotice?: ReactNode;
  saving?: boolean;
  /** Present while the email dialog is open. The leave guard also covers its delivery request. */
  sendDialog?: { isSending: () => boolean };
  /** True while clients, items or taxes are still loading: Save and Send stay disabled. */
  loading?: boolean;
  onCancel: () => void;
  /** Return (or resolve) `false` when nothing was saved, so leaving still asks (see trackSave). */
  onSaveDraft: (data: PaperDocumentData) => SaveOutcome | Promise<SaveOutcome>;
  onSend: (data: PaperDocumentData) => SaveOutcome | Promise<SaveOutcome>;
  /** Creates the client on the server and returns it with its real id. Throw to report a failure. */
  onCreateInlineClient?: (client: PaperClientInfo) => Promise<PaperClientInfo>;
  /** "edit" changes the page title from "New …" to "Edit …". */
  mode?: "new" | "edit";
  /** The document's Attachments section (pages/documents/attachments.tsx), under Notes and Terms. */
  attachmentsSlot?: ReactNode;
  /** A file is uploading in `attachmentsSlot`: Save and Send wait for it. */
  attaching?: boolean;
  /**
   * Invoices: "Add Unbilled Time & Expenses" next to "Add a Line" (pages/documents/unbilled-import.tsx).
   * Gets the chosen client, the currency and the lines; `addLines` puts the picked lines on the invoice.
   */
  renderUnbilledImport?: (ctx: {
    clientId: string | undefined;
    currencyCode: string;
    lines: PaperLineItem[];
    addLines: (lines: PaperLineItem[]) => void;
  }) => ReactNode;
  /** Replaces the page title ("New Invoice"). */
  heading?: string;
  /**
   * A recurring template's invoice: no number, dates, deposit, payment schedule, partial payments,
   * reminders or late fee (each generated invoice gets its own), and no Send button.
   */
  recurringTemplate?: boolean;
  /** Shown at the top of the settings panel (the recurring template's schedule and delivery). */
  settingsSlot?: ReactNode;
  /** What `settingsSlot` holds: leaving with a change to it asks first too. */
  settingsValue?: unknown;
  /** The Save button's label. */
  saveLabel?: string;
  /** Called with the client when another one is chosen (and with the first one). */
  onClientChange?: (client: PaperClientInfo | undefined) => void;
  /** Called with the "Online Payments" setting when it changes (and with the first value). */
  onOnlinePaymentsChange?: (enabled: boolean) => void;
  /**
   * Why the lines can't change (a converted estimate, #528). The lines, Add a Line, discount and
   * deposit are read-only and say why; notes, terms and dates stay editable.
   */
  linesLockedReason?: string;
  /** Why the currency can't change (an invoice with payments): read-only, and says why. */
  currencyLockedReason?: string;
  /**
   * Edit Client (#519): saves the chosen client's details and returns them; the document shows the
   * new name and address. Throw to report a failure. Without it there's no Edit Client.
   */
  onUpdateClient?: (
    client: EditedClient,
    changed: Partial<EditedClient>,
  ) => Promise<PaperClientInfo>;
  /** Create Tax from a line's tax picker (#519): creates the tax and returns it. Throw to report a failure. */
  onCreateTax?: (tax: NewTax) => Promise<TaxOption>;
  /**
   * Filled with `markSaved()`: a page that saves the document later than Save or Send (Edit
   * Invoice's Send dialog, #599) calls it once the save succeeds, so its navigation away isn't
   * blocked. Until then the changes count as unsaved.
   */
  saveControl?: { current: PaperEditorSaveControl | null };
}

export type PaperEditorSaveControl = { markSaved: () => void };

/** `list` with the item at `from` moved to `to`. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function PaperDocumentEditor({
  type = "invoice",
  initialData,
  clients = [],
  onSearchClients,
  catalogItems = [],
  availableTaxes: loadedTaxes,
  linesNotice,
  saving = false,
  sendDialog,
  loading = false,
  onCancel,
  onSaveDraft,
  onSend,
  onCreateInlineClient,
  mode = "new",
  attachmentsSlot,
  attaching = false,
  renderUnbilledImport,
  heading,
  recurringTemplate = false,
  settingsSlot,
  settingsValue,
  saveLabel,
  onClientChange,
  onOnlinePaymentsChange,
  linesLockedReason,
  currencyLockedReason,
  onUpdateClient,
  onCreateTax,
  saveControl,
}: PaperDocumentEditorProps) {
  const todayIso = useToday();
  // Save and Send run once at a time: clicks while one is running (even in the same tick, before
  // `saving` re-renders the buttons disabled) are ignored, so they can't make duplicates.
  const submitting = useRef(false);
  // Unsaved-changes tracking (see markStart below): the saved document and the one on screen.
  const savedKey = useRef<string | null>(null);
  const currentKey = useRef("");
  const [submittingNow, setSubmittingNow] = useState(false);
  const busy = saving || submittingNow;
  const lock = useLockWhileSaving(busy);
  // Images on their way into a proposal's sections: each section uploads its own.
  const [imageUploads, setImageUploads] = useState(0);
  const uploading = attaching || imageUploads > 0;
  const toast = useToast();
  const submitOnce = async (fn: () => SaveOutcome | Promise<SaveOutcome>) => {
    if (submitting.current) return;
    // A refused number needs focus before the editor becomes inert (#717).
    const refused = stopForRefusedAmount();
    if (refused) return toast(refused, "error");
    submitting.current = true;
    setSubmittingNow(true);
    try {
      await trackSave(savedKey, currentKey, fn);
    } finally {
      submitting.current = false;
      setSubmittingNow(false);
    }
  };
  // Payment terms (#735): the business's (Settings → Invoices), or the chosen client's own.
  const business = useBusinessProfile();
  const businessTermsDays = business.paymentTermsDays;
  const [editingBusiness, setEditingBusiness] = useState(false);
  const canEditBusiness =
    useCanRequest()("PUT", "/api/settings/business") && !business.isLoading && !business.error;
  const defaultDueIso = useMemo(
    () => defaultInvoiceDueDate(todayIso, normalizePaymentTermsDays(businessTermsDays) ?? 30),
    [todayIso, businessTermsDays],
  );

  const [docType, setDocType] = useState<PaperDocumentType>(initialData?.type ?? type);
  // Empty means "assign the next number on save" (the server numbers new documents).
  const [documentNumber, setDocumentNumber] = useState(initialData?.documentNumber ?? "");
  // A new invoice or estimate shows the number it will get (#717; FreshBooks prefills it), read once
  // from the server's own numbering (#513). Left as is, the field still saves empty, so the server
  // assigns the next number even if another document took this one in the meantime.
  const [suggestedNumber, setSuggestedNumber] = useState("");
  const [numberEdited, setNumberEdited] = useState(false);
  const numberKind =
    mode === "new" && !recurringTemplate && !initialData?.documentNumber
      ? docType === "invoice"
        ? "invoices"
        : docType === "estimate" || docType === "proposal"
          ? "estimates"
          : null
      : null;
  useEffect(() => {
    if (!numberKind) return;
    let live = true;
    apiGet<{ data?: { number?: string } }>(`/api/${numberKind}/next-number`)
      .then((r) => {
        if (live) setSuggestedNumber(String(r.data?.number ?? ""));
      })
      .catch(() => {
        // No suggestion: the field stays empty and the server still numbers it on save.
      });
    return () => {
      live = false;
    };
  }, [numberKind]);
  const shownNumber =
    numberEdited || !numberKind ? documentNumber : documentNumber || suggestedNumber;
  const [issueDate, setIssueDate] = useState(initialData?.issueDate ?? todayIso);
  const [dueDate, setDueDate] = useState(initialData?.dueDate ?? defaultDueIso);
  const [poNumber, setPoNumber] = useState(initialData?.poNumber ?? "");
  const [currencyCode, setCurrencyCode] = useState(initialData?.currencyCode || defaultCurrency());
  const catalogOptions: Option[] = useMemo(
    () =>
      catalogItems.map((ci) => ({
        id: ci.id,
        value: ci.name,
        label: ci.name,
        sublabel: ci.description
          ? `${ci.description} — ${unitPrice(ci.rate, ci.currencyCode || currencyCode)}`
          : unitPrice(ci.rate, ci.currencyCode || currencyCode),
      })),
    [catalogItems, currencyCode],
  );
  const language = initialData?.language;

  const [selectedClient, setSelectedClient] = useState<PaperClientInfo | undefined>(
    initialData?.client,
  );
  // A new document opened for a client (?clientId=) gets that client once the clients have
  // loaded, which can be after the first render, and starts in the client's currency unless the
  // person already picked a currency (#242).
  const clientSeeded = useRef(mode !== "new");
  const currencyPicked = useRef(false);
  const seedClient = initialData?.client;
  useEffect(() => {
    if (clientSeeded.current || !seedClient) return;
    clientSeeded.current = true;
    setSelectedClient(seedClient);
    if (seedClient.currencyCode && !currencyPicked.current)
      setCurrencyCode(seedClient.currencyCode);
  }, [seedClient]);
  const selectedClientId = selectedClient?.id;
  // A new invoice's due date follows the payment terms (the client's, else the business's) and its
  // issue date, until the due date is changed by hand (#735, FreshBooks' "Payment Due").
  const dueTouched = useRef(Boolean(initialData?.dueDate));
  const termsDays =
    selectedClient?.paymentTermsDays ?? normalizePaymentTermsDays(businessTermsDays) ?? 30;
  useEffect(() => {
    if (dueTouched.current) return;
    setDueDate(defaultInvoiceDueDate(isIsoDate(issueDate) ? issueDate : todayIso, termsDays));
  }, [issueDate, termsDays, todayIso]);
  const chooseDueDate = (value: string) => {
    dueTouched.current = true;
    setDueDate(value);
  };
  // "Select a client" shown next to the client picker, tied to its button (WCAG 3.3.1).
  const [clientError, setClientError] = useState<string | null>(null);
  const addClientRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selectedClientId) setClientError(null);
  }, [selectedClientId]);
  /** Every document needs a client: say so at the picker and move focus there instead of saving. */
  const requireClient = (fn: () => SaveOutcome | Promise<SaveOutcome>) => () => {
    if (!selectedClientId) {
      setClientError(`Select or add a client before saving this ${labels.title.toLowerCase()}.`);
      addClientRef.current?.focus();
      return;
    }
    void submitOnce(fn);
  };
  useEffect(() => {
    onClientChange?.(selectedClient);
    // Only when the client changes; the callback may be a new function each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedClientId]);
  const [clientPickerOpen, setClientPickerOpen] = useState(false);
  // Edit Client and Create Tax dialogs (#519). Create Tax remembers the line and slot it was picked on.
  const [editingClient, setEditingClient] = useState(false);
  const [creatingTaxFor, setCreatingTaxFor] = useState<{ idx: number; slot: 1 | 2 } | null>(null);
  const [clientSearch, setClientSearch] = useState("");
  const [creatingNewClient, setCreatingNewClient] = useState(false);
  const [newClientOrg, setNewClientOrg] = useState("");
  const [newClientName, setNewClientName] = useState("");
  const [newClientEmail, setNewClientEmail] = useState("");
  const [newClientCity, setNewClientCity] = useState("");
  const [newClientCountry, setNewClientCountry] = useState("");
  const [inlineClientError, setInlineClientError] = useState("");
  const [inlineClientSaving, setInlineClientSaving] = useState(false);

  const [lines, setLines] = useState<PaperLineItem[]>(
    initialData?.lines && initialData.lines.length > 0
      ? initialData.lines
      : [
          {
            id: "line-1",
            name: "",
            description: "",
            rate: 0,
            qty: 1,
          },
        ],
  );

  // FreshBooks warns when a line sells more of an item than is in stock. A sent invoice already took
  // its saved quantities out of stock, so those count as available while it's edited.
  const heldStock = useMemo(() => {
    const held = new Map<string, number>();
    const status = String(initialData?.status ?? "draft").toLowerCase();
    if (type !== "invoice" || status === "draft" || status === "deleted") return held;
    for (const l of initialData?.lines ?? []) {
      if (l.itemSourceId) held.set(l.itemSourceId, (held.get(l.itemSourceId) ?? 0) + (l.qty || 0));
    }
    return held;
  }, [initialData, type]);
  const stockShortfall = (line: PaperLineItem): { available: number } | null => {
    if (!line.itemSourceId || docType !== "invoice") return null;
    const item = catalogItems.find((c) => c.itemSourceId === line.itemSourceId);
    if (!item || item.stock === null || item.stock === undefined) return null;
    const available = item.stock + (heldStock.get(line.itemSourceId) ?? 0);
    const wanted = lines
      .filter((l) => l.itemSourceId === line.itemSourceId)
      .reduce((sum, l) => sum + (l.qty || 0), 0);
    return wanted > available ? { available } : null;
  };

  // A discount is a percent of the subtotal or a flat amount (FreshBooks: "Add a Discount").
  const [discountMode, setDiscountMode] = useState<"percent" | "amount">(
    !initialData?.discountPercent && (initialData?.discountAmount ?? 0) > 0 ? "amount" : "percent",
  );
  const [discountPercentInput, setDiscountPercent] = useState<number>(
    initialData?.discountPercent ?? 0,
  );
  const [discountFlat, setDiscountFlat] = useState<number>(
    initialData?.discountPercent ? 0 : (initialData?.discountAmount ?? 0),
  );
  const discountPercent = discountMode === "percent" ? discountPercentInput : 0;
  const discountFlatInput = discountMode === "amount" ? Math.max(0, discountFlat || 0) : 0;
  const [discountEditorOpen, setDiscountEditorOpen] = useState(false);

  // A deposit is a percent of the total or a flat amount (FreshBooks: "Request a Deposit").
  const [depositMode, setDepositMode] = useState<"percent" | "amount">(
    !initialData?.depositPercent && (initialData?.depositAmount ?? 0) > 0 ? "amount" : "percent",
  );
  const [depositPercent, setDepositPercent] = useState<number>(initialData?.depositPercent ?? 0);
  const [depositFlat, setDepositFlat] = useState<number>(
    initialData?.depositPercent ? 0 : (initialData?.depositAmount ?? 0),
  );
  const [depositEditorOpen, setDepositEditorOpen] = useState(false);
  // Said when a flat discount or deposit typed above the invoice's amount was lowered to it.
  const [capNote, setCapNote] = useState<string | null>(null);
  const [allowPartialPayments, setAllowPartialPayments] = useState<boolean | null>(
    initialData?.allowPartialPayments ?? null,
  );
  // Invoice only: a payment schedule of 2 to 12 installments (FreshBooks: "Add a Payment Schedule").
  const [schedule, setSchedule] = useState<PaymentSchedule | null>(
    initialData?.paymentScheduleInput ?? null,
  );
  const [onlinePaymentsEnabled, setOnlinePaymentsEnabled] = useState<boolean>(
    initialData?.onlinePaymentsEnabled ?? true,
  );
  useEffect(() => {
    onOnlinePaymentsChange?.(onlinePaymentsEnabled);
    // Only when the setting changes; the callback may be a new function each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlinePaymentsEnabled]);

  const [notes, setNotes] = useState(initialData?.notes ?? "");
  const [terms, setTerms] = useState(initialData?.terms ?? "");

  const [proposalSections, setProposalSections] = useState<PaperProposalSection[]>(
    initialData?.proposalSections ?? [
      { id: "sec-overview", title: "Overview", type: "overview", content: "" },
      { id: "sec-scope", title: "Scope", type: "scope", content: "" },
      { id: "sec-timeline", title: "Timeline", type: "timeline", content: "" },
    ],
  );

  // Settings Panel State
  // The document's saved style, else Settings → Brand Appearance. Only fields picked here (or
  // already saved as explicit overrides) are sent with `styleOverride`, so untouched fields keep
  // following the business default.
  const brand = useDocumentBrand();
  const initialStyle = resolveDocumentStyle(initialData ?? {}, brand);
  const [accentSel, setAccentColor] = useState<string | null>(null);
  const [accentInput, setAccentInput] = useState<string | null>(null);
  const [fontSel, setFontFamily] = useState<DocumentFont | null>(null);
  const [templateSel, setTemplateStyle] = useState<DocumentTemplate | null>(null);
  const accentColor = accentSel ?? initialStyle.accentColor;
  const rawAccent = accentInput ?? accentColor;
  const accentValid = isValidHex(rawAccent);
  const fontFamily = fontSel ?? initialStyle.fontFamily;
  const templateStyle = templateSel ?? initialStyle.templateStyle;
  const styleOverride =
    Boolean(initialData?.styleOverride) ||
    accentSel !== null ||
    fontSel !== null ||
    templateSel !== null;
  // Online payments and language per document have no effect anywhere yet, so the editor doesn't
  // offer them (reminders and late fees are in the settings panel). Saved values are kept as-is on
  // save. `attachments` is the list of names saved on imported documents; real attachments come
  // through `attachmentsSlot`.
  const paymentRemindersEnabled = initialData?.paymentRemindersEnabled ?? true;
  const lateFeesEnabled = initialData?.lateFeesEnabled ?? false;
  const [openSettingAccordion, setOpenSettingAccordion] = useState<string | null>("style");
  // Late-payment reminders and late fee for this invoice. Only sent when edited here, so a new
  // invoice otherwise takes its client's settings or Settings → Reminders (as in FreshBooks).
  const [lateReminders, setLateReminders] = useState<LateReminder[] | null | undefined>(
    initialData?.lateReminders,
  );
  const [lateFee, setLateFee] = useState<LateFee | null | undefined>(initialData?.lateFee);
  const [lateEdited, setLateEdited] = useState({ reminders: false, fee: false });
  const canRead = useCanRead();
  const reminderDefaults = useQuery({
    queryKey: ["settings", "reminders"],
    queryFn: async () =>
      normalizeRemindersSettings(await apiGet<Record<string, unknown>>("/api/settings/reminders")),
    // Readable by owners, admins and anyone who creates invoices (src/shared/api-permissions.ts).
    enabled: (initialData?.type ?? type) === "invoice" && canRead("/api/settings/reminders"),
    staleTime: 60_000,
  });
  // What the invoice will use when it isn't set here: the client's own settings, else the defaults
  // (src/server/reminders/config.ts lateSettingsForNewInvoice).
  const effectiveReminders =
    lateReminders === undefined
      ? (selectedClient?.lateReminders ?? reminderDefaults.data?.reminders)
      : lateReminders;
  const effectiveLateFee =
    lateFee === undefined ? (selectedClient?.lateFee ?? reminderDefaults.data?.lateFee) : lateFee;
  const lateSource = selectedClient?.lateReminders ? "Client's settings" : "Default settings";
  const feeSource = selectedClient?.lateFee ? "Client's settings" : "Default settings";
  const attachments = initialData?.attachments ?? [];

  useEffect(() => {
    setDocType(initialData?.type ?? type);
  }, [initialData?.type, type]);

  const appT = useAppTranslator();
  const w = useEstimateWording();
  const labels = getDocLabels(docType, currencyCode, appT);
  const company = useDocumentCompany(initialData?.company);

  const remoteSearch = useDebouncedValue(clientSearch.trim(), 200);
  const remoteClients = useQuery({
    queryKey: ["resources", "clients", "paper-search", remoteSearch],
    enabled: Boolean(onSearchClients) && clientPickerOpen,
    queryFn: () => onSearchClients!(remoteSearch),
    placeholderData: (previous) => previous,
  });
  const filteredClients = useMemo(() => {
    if (onSearchClients) return remoteClients.data ?? [];
    const q = clientSearch.trim().toLowerCase();
    if (!q) return clients.slice(0, 15);
    return clients
      .filter((c) => {
        const hay = `${c.organization ?? ""} ${c.contactName ?? ""} ${c.email ?? ""}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 15);
  }, [clients, clientSearch, onSearchClients, remoteClients.data]);

  const availableTaxes = useMemo(() => loadedTaxes ?? [], [loadedTaxes]);
  const taxNumbers = useMemo(() => {
    const out: Record<string, string | undefined> = {};
    for (const t of availableTaxes) if (t.number) out[t.name] = t.number;
    return out;
  }, [availableTaxes]);
  // Until the taxes are in, a saved line compounds as it was stored.
  const isCompound = useMemo(() => loadedTaxes && compoundTaxLookup(loadedTaxes), [loadedTaxes]);

  const taxRoundedOnce = initialData?.taxRoundedOnce;

  // Discount is applied before tax; amounts are computed in minor units (see pages/documents/totals.ts).
  const totals = useMemo(
    () =>
      computeDocumentTotals(lines, {
        discountPercent,
        discountAmount: discountFlatInput,
        currency: currencyCode,
        taxNumbers,
        isCompound,
        taxRoundedOnce,
      }),
    [
      lines,
      discountPercent,
      discountFlatInput,
      currencyCode,
      taxNumbers,
      isCompound,
      taxRoundedOnce,
    ],
  );
  const subtotal = totals.subtotal;
  const discountAmount = totals.discountAmount;
  const computedTaxes: PaperTaxBreakdown[] = totals.taxes;
  const taxTotal = totals.taxTotal;

  const total = totals.total;
  const amountPaid = Number(initialData?.amountPaid ?? 0);
  // Amounts round to the currency's scale: thousandths for KWD (#460), else cents.
  const scaleFactor = 10 ** moneyScale(currencyCode);
  const amountDue = Math.max(0, Math.round((total - amountPaid) * scaleFactor) / scaleFactor);
  const depositAmount = editorDepositAmount({
    mode: depositMode,
    percent: depositPercent,
    flat: depositFlat,
    depositBase: totals.depositBase,
    currencyCode,
    saved: { percent: initialData?.depositPercent, amount: initialData?.depositAmount },
  });
  const hasDeposit = depositMode === "percent" ? depositPercent > 0 : depositFlat > 0;
  // The schedule covers the total without late fees, like a percentage deposit.
  const scheduleBaseMinor = Math.round(totals.depositBase * scaleFactor);
  const scheduleError =
    docType === "invoice" && schedule
      ? validatePaymentSchedule(schedule, scheduleBaseMinor, currencyCode)
      : null;
  const scheduleAmounts = schedule
    ? installmentAmountsMinor(schedule, scheduleBaseMinor, currencyCode)
    : [];
  // What the server refuses (#269), said here before saving: an invoice due before it's issued, and
  // a total below zero (it would be stored as 0.00) or above 999,999,999.99.
  const dueProblem =
    docType === "invoice" && !recurringTemplate && issueDate && dueDate && dueDate < issueDate
      ? "The due date can't be before the date of issue"
      : null;
  const signedTotal =
    Math.round((subtotal - discountAmount + taxTotal) * scaleFactor) / scaleFactor;
  // The amount box and the bottom total show what the Total row shows, even below zero (#704).
  const shownDue = signedTotal < 0 ? signedTotal : amountDue;
  const totalProblem =
    signedTotal < 0
      ? `The total can't be less than zero (the lines come to ${formatMoney(signedTotal, currencyCode)}). To give a client money back, add a credit instead.`
      : Math.max(Math.abs(subtotal), Math.abs(signedTotal)) * 100 > MAX_MONEY_MINOR ||
          totals.lineTotals.some((t) => Math.abs(t) * 100 > MAX_MONEY_MINOR)
        ? `This total is too large: amounts can be at most ${MAX_MONEY_TEXT}`
        : null;
  const accentProblem = accentValid ? null : DOCUMENT_HEX_COLOR_ERROR;
  const saveProblem = accentProblem ?? scheduleError ?? dueProblem ?? totalProblem;
  const lastInstallmentDate = schedule?.installments.at(-1)?.dueDate ?? "";
  function updateInstallment(index: number, patch: Partial<{ dueDate: string; value: string }>) {
    setSchedule((prev) =>
      prev
        ? {
            ...prev,
            installments: prev.installments.map((inst, i) =>
              i === index ? { ...inst, ...patch } : inst,
            ),
          }
        : prev,
    );
  }
  function setInstallmentCount(count: number) {
    setSchedule((prev) => {
      if (!prev) return prev;
      const even = evenSchedule(count, prev.installments[0]?.dueDate || dueDate || todayIso);
      // Keep the dates already chosen; a new installment comes a month after the one before it.
      const installments = resizedInstallments(prev.installments, even.installments);
      if (prev.mode === "amount" && installments.length) {
        const scale = moneyScale(currencyCode);
        const amounts = evenInstallmentAmountsMinor(
          scheduleBaseMinor,
          installments.length,
          currencyCode,
        );
        installments.forEach((inst, i) => {
          inst.value = formatMinor(amounts[i], scale);
        });
      }
      return { mode: prev.mode, installments };
    });
  }
  function setScheduleMode(mode: "percent" | "amount") {
    setSchedule((prev) => {
      if (!prev || prev.mode === mode) return prev;
      return convertedSchedule(prev, mode, scheduleBaseMinor, currencyCode);
    });
  }

  function buildPayload(): PaperDocumentData {
    return {
      type: docType,
      documentNumber,
      issueDate,
      dueDate,
      poNumber: poNumber || undefined,
      currencyCode,
      language,
      client: selectedClient,
      company,
      lines: lines.map((l, i) => ({
        ...l,
        rate: Number(l.rate) || 0,
        qty: Number(l.qty) || 0,
        lineTotal: totals.lineTotals[i] ?? 0,
      })),
      subtotal,
      discountPercent: discountPercent || undefined,
      discountAmount: discountAmount || undefined,
      discountMode,
      taxes: computedTaxes,
      total,
      amountPaid,
      // A percent, or (flat) only an amount. No deposit sends neither, which the API reads as "clear it".
      depositPercent: depositMode === "percent" && depositPercent > 0 ? depositPercent : undefined,
      depositAmount: depositAmount || undefined,
      amountDue,
      notes,
      terms,
      proposalSections: docType === "proposal" ? proposalSections : undefined,
      accentColor: accentSel ?? (initialData?.styleOverride ? initialData.accentColor : undefined),
      fontFamily: fontSel ?? (initialData?.styleOverride ? initialData.fontFamily : undefined),
      templateStyle:
        templateSel ?? (initialData?.styleOverride ? initialData.templateStyle : undefined),
      styleOverride,
      onlinePaymentsEnabled,
      paymentRemindersEnabled,
      lateFeesEnabled,
      ...(lateEdited.reminders ? { lateReminders: lateReminders ?? null } : {}),
      ...(lateEdited.fee ? { lateFee: lateFee ?? null } : {}),
      allowPartialPayments: docType === "invoice" ? allowPartialPayments : undefined,
      ...(docType === "invoice"
        ? { paymentScheduleInput: schedule ? schedulePayload(schedule) : null }
        : {}),
      attachments,
    };
  }

  function updateLine(idx: number, patch: Partial<PaperLineItem>) {
    setLines((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  }

  function applyCatalogChoice(idx: number, line: PaperLineItem, val: string, optId?: string) {
    const matched =
      (optId ? catalogItems.find((c) => c.id === optId) : undefined) ??
      catalogItems.find((c) => c.name.toLowerCase() === val.toLowerCase());
    updateLine(
      idx,
      matched
        ? {
            name: matched.name,
            description: matched.description ?? line.description,
            rate: matched.rate,
            taxName1: matched.taxName1,
            taxPercent1: matched.taxPercent1,
            taxName2: matched.taxName2,
            taxPercent2: matched.taxPercent2,
            compoundedTax: matched.compoundedTax,
            itemSourceId: matched.itemSourceId,
          }
        : { name: val, itemSourceId: undefined },
    );
  }

  function addLine() {
    setLines((prev) => [
      ...prev,
      {
        id: `line-${Date.now()}-${prev.length}`,
        name: "",
        description: "",
        rate: 0,
        qty: 1,
      },
    ]);
  }

  function removeLine(idx: number) {
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== idx)));
  }

  // Reordering lines (#518): drag a line's handle, or focus it and press the Up or Down arrow.
  // The saved order is the order on screen. Each move is announced for screen readers.
  const [lineMoveNote, setLineMoveNote] = useState("");
  const [dragLine, setDragLine] = useState<number | null>(null);
  const [dropLine, setDropLine] = useState<number | null>(null);
  const lineHandles = useRef<Array<HTMLButtonElement | null>>([]);
  function moveLine(from: number, to: number, focus = false) {
    if (from === to || to < 0 || to >= lines.length) return;
    const moved = lines[from];
    setLines(moveItem(lines, from, to));
    setLineMoveNote(
      `Moved ${moved.name.trim() || "the line"} to line ${to + 1} of ${lines.length}.`,
    );
    // Keep focus on the moved line's handle so the arrows keep moving it.
    if (focus) requestAnimationFrame(() => lineHandles.current[to]?.focus());
  }

  async function handleSaveInlineClient() {
    if (!newClientOrg.trim() && !newClientName.trim()) {
      setInlineClientError("Enter a company or contact name.");
      return;
    }
    if (!onCreateInlineClient) {
      setInlineClientError(
        "Clients can't be created from here. Add the client on the Clients page first.",
      );
      return;
    }
    const draft: PaperClientInfo = {
      organization: newClientOrg.trim() || newClientName.trim(),
      contactName: newClientName.trim() || undefined,
      email: newClientEmail.trim() || undefined,
      city: newClientCity.trim() || undefined,
      country: newClientCountry.trim() || undefined,
    };
    setInlineClientError("");
    setInlineClientSaving(true);
    try {
      const created = await onCreateInlineClient(draft);
      if (!created?.id) throw new Error("The client was not saved.");
      clientSeeded.current = true;
      setSelectedClient(created);
      setCreatingNewClient(false);
      setClientPickerOpen(false);
    } catch (err) {
      setInlineClientError(err instanceof Error ? err.message : "Couldn't create the client.");
    } finally {
      setInlineClientSaving(false);
    }
  }

  const fontStack = documentFontStack(fontFamily);

  // Unsaved changes (#523): the document as it was when the person first touched the editor (after
  // the client, currency and settings have loaded in), compared with the document now.
  // The business details are saved on their own (EditBusinessModal), not with the document.
  const docKey = JSON.stringify([{ ...buildPayload(), company: undefined }, settingsValue]);
  useEffect(() => {
    currentKey.current = docKey;
  }, [docKey]);
  const markStart = () => {
    if (savedKey.current === null) savedKey.current = currentKey.current;
  };
  const isDirty = () =>
    uploading ||
    (sendDialog && (saving || sendDialog.isSending())) ||
    (savedKey.current !== null && savedKey.current !== currentKey.current);
  const disabled = busy || uploading || inlineClientSaving || loading || Boolean(saveProblem);
  useEffect(() => {
    if (!saveControl) return;
    saveControl.current = {
      markSaved: () => {
        savedKey.current = currentKey.current;
      },
    };
    return () => {
      saveControl.current = null;
    };
  }, [saveControl]);

  return (
    <div
      className="ui-paper-editor"
      inert={Boolean(sendDialog)}
      onInputCapture={markStart}
      onPointerDownCapture={markStart}
      onKeyDownCapture={markStart}
    >
      <UnsavedChangesGuard
        isDirty={isDirty}
        message={
          uploading
            ? "Leave this page? Your files haven't finished uploading."
            : sendDialog
              ? "Leave this page? You may lose changes to your document or email."
              : `Leave this page? Your changes to this ${recurringTemplate ? "recurring template" : labels.title.toLowerCase()} haven't been saved.`
        }
      />
      {editingBusiness ? (
        <EditBusinessModal business={business} onClose={() => setEditingBusiness(false)} />
      ) : null}
      {editingClient && selectedClient && onUpdateClient ? (
        <EditClientModal
          client={selectedClient}
          onClose={() => setEditingClient(false)}
          onSave={async (edited, changed) => {
            const saved = await onUpdateClient(edited, changed);
            setSelectedClient(saved);
            setEditingClient(false);
          }}
        />
      ) : null}
      {creatingTaxFor && onCreateTax ? (
        <CreateTaxModal
          description="The tax is added to Settings → Taxes and to this line."
          onClose={() => setCreatingTaxFor(null)}
          onSave={async (tax) => {
            const created = await onCreateTax(tax);
            const { idx, slot } = creatingTaxFor;
            updateLine(
              idx,
              slot === 1
                ? { taxName1: created.name, taxPercent1: created.percent }
                : { taxName2: created.name, taxPercent2: created.percent },
            );
            setCreatingTaxFor(null);
          }}
        />
      ) : null}
      {/* Top action header */}
      <div className="page-header" style={{ marginBottom: 20 }}>
        <h1 className="page-title" style={{ fontSize: 26 }}>
          {heading ?? `${mode === "edit" ? "Edit" : "New"} ${labels.title}`}
        </h1>
        <div className="page-actions">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={disabled}
            title={loading ? "Loading clients, items and taxes…" : (saveProblem ?? undefined)}
            onClick={requireClient(() => onSaveDraft(buildPayload()))}
          >
            {busy ? "Saving…" : uploading ? "Uploading…" : (saveLabel ?? "Save")}
          </button>
          {recurringTemplate ? null : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={disabled}
              title={loading ? "Loading clients, items and taxes…" : (saveProblem ?? undefined)}
              onClick={requireClient(() => onSend(buildPayload()))}
            >
              Send To...
            </button>
          )}
        </div>
      </div>

      {/* Layout (two columns, one column on narrow screens) lives in styles.css so media queries apply. */}
      <div className="ui-paper-editor-layout ui-editor-layout" {...lock}>
        {/* Left Column: WYSIWYG Paper Sheet */}
        <div
          className={`ui-paper-sheet is-editor ui-paper-tpl-${templateStyle}`}
          style={
            {
              "--paper-accent": accentColor,
              "--paper-on-accent": inkOnAccent(accentColor),
              fontFamily: fontStack,
            } as React.CSSProperties
          }
        >
          <div className="ui-paper-page">
            <PaperTop
              company={company}
              template={templateStyle}
              onEdit={canEditBusiness ? () => setEditingBusiness(true) : undefined}
            />

            {/* Metadata Row: Client Picker | Dates | Document Number & PO | Amount Due */}
            <div className="ui-paper-meta-grid">
              {/* Billed To / Prepared For Interactive Box */}
              <div style={{ position: "relative", minWidth: 0 }}>
                <div className="ui-paper-label req">{labels.billedTo}</div>
                {selectedClient ? (
                  <div
                    style={{
                      padding: "8px 10px",
                      borderRadius: 6,
                      border: "1px dashed #cbd5e1",
                      background: "#f8fafc",
                      minWidth: 0,
                      boxSizing: "border-box",
                    }}
                  >
                    <div style={{ fontWeight: 700, fontSize: 13.5, color: "var(--accent)" }}>
                      {selectedClient.organization || selectedClient.contactName}
                    </div>
                    {selectedClient.contactName && selectedClient.organization ? (
                      <div style={{ fontSize: 12.5, color: "#334155" }}>
                        {selectedClient.contactName}
                      </div>
                    ) : null}
                    {selectedClient.email ? (
                      <div
                        style={{
                          fontSize: 12,
                          color: "#64748b",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {selectedClient.email}
                      </div>
                    ) : null}
                    {selectedClient.city || selectedClient.country ? (
                      <div style={{ fontSize: 12, color: "#64748b" }}>
                        {[selectedClient.city, selectedClient.province, selectedClient.country]
                          .filter(Boolean)
                          .join(", ")}
                      </div>
                    ) : null}
                    {/* FreshBooks: Change Client, Edit Client and Remove Client on the chosen client. */}
                    <div className="ui-paper-client-actions">
                      <button
                        type="button"
                        aria-expanded={clientPickerOpen}
                        onClick={() => setClientPickerOpen((v) => !v)}
                      >
                        Change Client
                      </button>
                      {onUpdateClient && selectedClient.id ? (
                        <button type="button" onClick={() => setEditingClient(true)}>
                          Edit Client
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => {
                          clientSeeded.current = true;
                          setSelectedClient(undefined);
                          setClientPickerOpen(false);
                          requestAnimationFrame(() => addClientRef.current?.focus());
                        }}
                      >
                        Remove Client
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    ref={addClientRef}
                    aria-invalid={clientError ? true : undefined}
                    aria-describedby={clientError ? "paper-client-error" : undefined}
                    onClick={() => setClientPickerOpen(true)}
                    style={{
                      width: "100%",
                      maxWidth: "100%",
                      minWidth: 0,
                      minHeight: 74,
                      border: "1.5px dashed #93c5fd",
                      borderRadius: 6,
                      background: "#f0f7ff",
                      color: "var(--accent)",
                      fontWeight: 600,
                      fontSize: 13.5,
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 6,
                      boxSizing: "border-box",
                    }}
                  >
                    <span aria-hidden="true">+</span> Add a Client
                  </button>
                )}
                {clientError && !selectedClient ? (
                  <div
                    id="paper-client-error"
                    role="alert"
                    style={{ color: "#b91c1c", fontSize: 12, marginTop: 4 }}
                  >
                    {clientError}
                  </div>
                ) : null}

                {/* Client Picker Popover */}
                {clientPickerOpen ? (
                  <div
                    className="ui-paper-client-picker"
                    style={{
                      position: "absolute",
                      top: "100%",
                      marginTop: 6,
                      width: 310,
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: 8,
                      boxShadow: "0 12px 28px rgba(15, 23, 42, 0.16)",
                      zIndex: 40,
                      padding: 12,
                    }}
                  >
                    {!creatingNewClient ? (
                      <>
                        <input
                          type="text"
                          className="input"
                          placeholder="Search clients..."
                          style={{ width: "100%", boxSizing: "border-box" }}
                          value={clientSearch}
                          onChange={(e) => setClientSearch(e.target.value)}
                          autoFocus
                        />
                        <div
                          style={{
                            maxHeight: 190,
                            overflowY: "auto",
                            marginTop: 8,
                            display: "grid",
                            gap: 2,
                          }}
                        >
                          {filteredClients.map((c, i) => (
                            <button
                              key={c.id ?? i}
                              type="button"
                              onClick={() => {
                                clientSeeded.current = true;
                                setSelectedClient(c);
                                if (c.currencyCode && !currencyLockedReason)
                                  setCurrencyCode(c.currencyCode);
                                setClientPickerOpen(false);
                              }}
                              style={{
                                textAlign: "left",
                                padding: "7px 10px",
                                borderRadius: 5,
                                border: "none",
                                background: "transparent",
                                cursor: "pointer",
                              }}
                              onMouseEnter={(e) => (e.currentTarget.style.background = "#f0f7ff")}
                              onMouseLeave={(e) =>
                                (e.currentTarget.style.background = "transparent")
                              }
                            >
                              <div style={{ fontWeight: 600, fontSize: 13, color: "#1e293b" }}>
                                {c.organization || c.contactName}
                              </div>
                              {c.email ? (
                                <div style={{ fontSize: 11.5, color: "#64748b" }}>{c.email}</div>
                              ) : null}
                            </button>
                          ))}
                        </div>
                        <div
                          style={{
                            borderTop: "1px solid #e2e8f0",
                            marginTop: 8,
                            paddingTop: 8,
                            display: "flex",
                            justifyContent: "space-between",
                          }}
                        >
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ color: "var(--accent)", fontWeight: 600 }}
                            onClick={() => setCreatingNewClient(true)}
                          >
                            + Create New Client
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setClientPickerOpen(false)}
                          >
                            Close
                          </button>
                        </div>
                      </>
                    ) : (
                      <div style={{ display: "grid", gap: 8 }}>
                        <div style={{ fontWeight: 700, fontSize: 13, color: "#1e293b" }}>
                          New Client Details
                        </div>
                        <input
                          className="input"
                          placeholder="Business / Organization Name"
                          value={newClientOrg}
                          onChange={(e) => setNewClientOrg(e.target.value)}
                        />
                        <input
                          className="input"
                          placeholder="Contact Person Name"
                          value={newClientName}
                          onChange={(e) => setNewClientName(e.target.value)}
                        />
                        <input
                          className="input"
                          placeholder="Email Address"
                          value={newClientEmail}
                          onChange={(e) => setNewClientEmail(e.target.value)}
                        />
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                          <input
                            className="input"
                            placeholder="City"
                            value={newClientCity}
                            onChange={(e) => setNewClientCity(e.target.value)}
                          />
                          <input
                            className="input"
                            placeholder="Country"
                            value={newClientCountry}
                            onChange={(e) => setNewClientCountry(e.target.value)}
                          />
                        </div>
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "flex-end",
                            gap: 6,
                            marginTop: 4,
                          }}
                        >
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => setCreatingNewClient(false)}
                          >
                            Back
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={inlineClientSaving}
                            onClick={handleSaveInlineClient}
                          >
                            {inlineClientSaving ? "Adding…" : "Add Client"}
                          </button>
                        </div>
                        {inlineClientError ? (
                          <div
                            role="alert"
                            style={{ color: "#b91c1c", fontSize: 12, marginTop: 4 }}
                          >
                            {inlineClientError}
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>

              {/* Dates (a template's invoices are dated when they're issued) */}
              <div style={{ minWidth: 0, display: recurringTemplate ? "none" : undefined }}>
                <div className="ui-paper-field">
                  <div className="ui-paper-label">{labels.dateLabel}</div>
                  <DatePicker
                    style={{
                      height: 32,
                      paddingLeft: 8,
                      fontSize: 13,
                      boxSizing: "border-box",
                    }}
                    aria-label={labels.dateLabel}
                    value={issueDate}
                    onChange={(v) => setIssueDate(v)}
                  />
                </div>
                <div className="ui-paper-field">
                  <div className="ui-paper-label">{labels.dueLabel}</div>
                  <DatePicker
                    style={{
                      height: 32,
                      paddingLeft: 8,
                      fontSize: 13,
                      boxSizing: "border-box",
                    }}
                    aria-label={labels.dueLabel}
                    value={dueDate}
                    aria-invalid={dueProblem ? true : undefined}
                    aria-describedby={dueProblem ? "paper-due-date-error" : undefined}
                    onChange={(v) => chooseDueDate(v)}
                  />
                  {dueProblem ? (
                    <div
                      id="paper-due-date-error"
                      role="alert"
                      style={{ color: "#b91c1c", fontSize: 12, marginTop: 4 }}
                    >
                      {dueProblem}
                    </div>
                  ) : null}
                </div>
              </div>

              {/* Document Number & PO Number (a template's invoices are numbered when issued) */}
              <div style={{ minWidth: 0 }}>
                {/* Hidden, not left out, on a template: PO Number then comes first. */}
                <div
                  className="ui-paper-field"
                  style={{ display: recurringTemplate ? "none" : undefined }}
                >
                  <div className="ui-paper-label">{labels.numberLabel}</div>
                  <input
                    type="text"
                    className="input"
                    placeholder="Automatic"
                    style={{
                      height: 32,
                      padding: "4px 8px",
                      fontSize: 13,
                      minWidth: 0,
                      width: "100%",
                      maxWidth: "100%",
                      boxSizing: "border-box",
                    }}
                    aria-label={labels.numberLabel}
                    value={shownNumber}
                    onChange={(e) => {
                      setNumberEdited(true);
                      setDocumentNumber(e.target.value);
                    }}
                  />
                </div>
                <div
                  className="ui-paper-field"
                  style={recurringTemplate ? { marginTop: 0 } : undefined}
                >
                  <div className="ui-paper-label">PO Number</div>
                  <input
                    type="text"
                    aria-label="PO Number"
                    className="input"
                    placeholder="Optional"
                    style={{
                      height: 32,
                      padding: "4px 8px",
                      fontSize: 13,
                      minWidth: 0,
                      width: "100%",
                      maxWidth: "100%",
                      boxSizing: "border-box",
                    }}
                    value={poNumber}
                    onChange={(e) => setPoNumber(e.target.value)}
                  />
                </div>
              </div>

              {/* Big Amount Due */}
              <div className="ui-paper-amount-due-box" style={{ minWidth: 0, textAlign: "right" }}>
                <div className="ui-paper-label">{labels.amountHeaderLabel}</div>
                <div
                  className="ui-paper-amount-due-value"
                  style={{
                    ...amountFit(formatMoney(shownDue, currencyCode)),
                    ...(shownDue < 0 ? { color: "#b91c1c" } : {}),
                  }}
                >
                  {formatMoney(shownDue, currencyCode)}
                </div>
              </div>
            </div>

            <div className="ui-paper-body">
              {/* Proposal Rich Sections Editor when docType === 'proposal' */}
              {docType === "proposal" ? (
                <div
                  style={{
                    margin: "0 0 24px",
                    padding: 16,
                    borderRadius: 8,
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    display: "grid",
                    gap: 14,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <span
                      style={{
                        fontSize: 12.5,
                        fontWeight: 700,
                        color: accentColor,
                        textTransform: "uppercase",
                      }}
                    >
                      Proposal Sections (Overview, Scope & Timeline)
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        setProposalSections((prev) => [
                          ...prev,
                          {
                            id: `sec-${Date.now()}`,
                            title: "Additional Section",
                            type: "custom",
                            content: "",
                          },
                        ])
                      }
                    >
                      + Add Section
                    </button>
                  </div>
                  {proposalSections.map((sec, idx) => (
                    <div key={sec.id} style={{ display: "grid", gap: 6 }}>
                      <div style={{ display: "flex", gap: 8 }}>
                        <input
                          className="input"
                          aria-label={`Section ${idx + 1} title`}
                          style={{ fontWeight: 600 }}
                          value={sec.title}
                          onChange={(e) =>
                            setProposalSections((prev) =>
                              prev.map((s, i) => (i === idx ? { ...s, title: e.target.value } : s)),
                            )
                          }
                        />
                        {proposalSections.length > 1 ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            aria-label={`Remove section ${idx + 1}`}
                            onClick={() =>
                              setProposalSections((prev) => prev.filter((_, i) => i !== idx))
                            }
                          >
                            ✕
                          </button>
                        ) : null}
                      </div>
                      <RichTextEditor
                        value={sec.content}
                        ariaLabel={sec.title || "Section"}
                        onUploadingChange={(on) => setImageUploads((n) => n + (on ? 1 : -1))}
                        onChange={(html) =>
                          setProposalSections((prev) =>
                            prev.map((s, i) => (i === idx ? { ...s, content: html } : s)),
                          )
                        }
                      />
                    </div>
                  ))}
                </div>
              ) : null}

              <hr className="ui-paper-divider" />

              {/* Editable Line Items Grid: read-only, with the reason, when the lines are locked (#528). */}
              {linesLockedReason ? (
                <div
                  id="ui-paper-lines-locked"
                  className="notice warn"
                  role="note"
                  style={{ marginBottom: 12 }}
                >
                  {linesLockedReason}
                </div>
              ) : (
                linesNotice
              )}
              <fieldset
                className="ui-paper-lines-fieldset"
                disabled={Boolean(linesLockedReason)}
                title={linesLockedReason}
                aria-describedby={linesLockedReason ? "ui-paper-lines-locked" : undefined}
                style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
              >
                <legend className="sr-only">Lines and totals</legend>
                <div role="status" className="sr-only">
                  {lineMoveNote}
                </div>
                <span id="ui-paper-line-handle-hint" hidden>
                  Press the Up or Down arrow to move the line.
                </span>

                <div
                  style={{ minWidth: 0, width: "100%", maxWidth: "100%", boxSizing: "border-box" }}
                >
                  <div
                    className="ui-paper-line-grid ui-paper-line-head"
                    style={{
                      padding: "6px 0 10px",
                      borderBottom: "1px solid var(--border)",
                      fontSize: 12.5,
                      fontWeight: 500,
                      color: accentColor,
                      minWidth: 0,
                      width: "100%",
                      maxWidth: "100%",
                      boxSizing: "border-box",
                    }}
                  >
                    <div
                      style={{
                        minWidth: 0,
                        width: "100%",
                        maxWidth: "100%",
                        boxSizing: "border-box",
                      }}
                    >
                      Description
                    </div>
                    <div
                      style={{
                        minWidth: 0,
                        width: "100%",
                        maxWidth: "100%",
                        boxSizing: "border-box",
                        textAlign: "right",
                        paddingRight: 8,
                      }}
                    >
                      Rate
                    </div>
                    <div
                      style={{
                        minWidth: 0,
                        width: "100%",
                        maxWidth: "100%",
                        boxSizing: "border-box",
                        textAlign: "right",
                        paddingRight: 8,
                      }}
                    >
                      Qty
                    </div>
                    <div
                      style={{
                        minWidth: 0,
                        width: "100%",
                        maxWidth: "100%",
                        boxSizing: "border-box",
                        paddingLeft: 8,
                      }}
                    >
                      Tax
                    </div>
                    <div
                      style={{
                        minWidth: 0,
                        width: "100%",
                        maxWidth: "100%",
                        boxSizing: "border-box",
                        textAlign: "right",
                      }}
                    >
                      Line Total
                    </div>
                    <div
                      style={{
                        minWidth: 0,
                        width: "100%",
                        maxWidth: "100%",
                        boxSizing: "border-box",
                      }}
                    />
                  </div>

                  {lines.map((line, idx) => {
                    const lineTotal = totals.lineTotals[idx] ?? 0;
                    return (
                      <div
                        key={line.id ?? idx}
                        className={`ui-paper-line-grid${dragLine === idx ? " is-dragging" : ""}${
                          dropLine === idx && dragLine !== null && dragLine !== idx
                            ? " is-drop-target"
                            : ""
                        }`}
                        onDragOver={(e) => {
                          if (dragLine === null) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          if (dropLine !== idx) setDropLine(idx);
                        }}
                        onDrop={(e) => {
                          if (dragLine === null) return;
                          e.preventDefault();
                          moveLine(dragLine, idx);
                          setDragLine(null);
                          setDropLine(null);
                        }}
                        style={{
                          padding: "12px 0",
                          borderBottom: "1px solid var(--border)",
                          minWidth: 0,
                          width: "100%",
                          maxWidth: "100%",
                          boxSizing: "border-box",
                        }}
                      >
                        <div className="ui-paper-line-item">
                          <FreeTextCombobox
                            ariaLabel="Item name"
                            placeholder="Item name"
                            inputStyle={{ fontWeight: 600 }}
                            value={line.name}
                            options={catalogOptions}
                            selectedId={
                              line.itemSourceId
                                ? `item-${line.itemSourceId}`
                                : catalogItems.find(
                                    (c) =>
                                      !c.itemSourceId &&
                                      c.name.toLowerCase() === line.name.trim().toLowerCase(),
                                  )?.id
                            }
                            onPick={(opt) => applyCatalogChoice(idx, line, opt.value, opt.id)}
                            onChange={(val) => applyCatalogChoice(idx, line, val)}
                          />
                          <textarea
                            className="textarea"
                            placeholder="Optional line item description..."
                            style={{
                              fontSize: 12.5,
                              color: "#475569",
                              minHeight: 50,
                              padding: "6px 10px",
                            }}
                            value={line.description ?? ""}
                            onChange={(e) => updateLine(idx, { description: e.target.value })}
                          />
                        </div>
                        <div
                          style={{
                            minWidth: 0,
                            width: "100%",
                            maxWidth: "100%",
                            boxSizing: "border-box",
                          }}
                        >
                          <span className="ui-paper-line-phone-label" aria-hidden="true">
                            Rate
                          </span>
                          <DecimalInput
                            allowNegative
                            maxDecimals={UNIT_COST_DECIMALS}
                            aria-label="Rate"
                            currency={currencyCode}
                            className="input"
                            style={{
                              textAlign: "right",
                              padding: "0 8px",
                              minWidth: 0,
                              width: "100%",
                              maxWidth: "100%",
                              boxSizing: "border-box",
                            }}
                            value={line.rate}
                            onValueChange={(rate) => updateLine(idx, { rate })}
                          />
                        </div>
                        <div
                          style={{
                            minWidth: 0,
                            width: "100%",
                            maxWidth: "100%",
                            boxSizing: "border-box",
                          }}
                        >
                          <span className="ui-paper-line-phone-label" aria-hidden="true">
                            Qty
                          </span>
                          <DecimalInput
                            quantity
                            maxDecimals={QTY_DECIMALS}
                            aria-label="Qty"
                            className="input"
                            style={{
                              textAlign: "right",
                              padding: "0 8px",
                              minWidth: 0,
                              width: "100%",
                              maxWidth: "100%",
                              boxSizing: "border-box",
                            }}
                            value={line.qty}
                            onValueChange={(qty) => updateLine(idx, { qty })}
                          />
                          {(() => {
                            const short = stockShortfall(line);
                            return short ? (
                              <div
                                role="status"
                                className="badge amber"
                                title={`Only ${short.available} in stock. Sending this invoice takes the stock below zero.`}
                                style={{ marginTop: 4, fontSize: 11, whiteSpace: "nowrap" }}
                              >
                                Only {short.available} in stock
                              </div>
                            ) : null;
                          })()}
                        </div>
                        <div
                          style={{
                            minWidth: 0,
                            width: "100%",
                            maxWidth: "100%",
                            boxSizing: "border-box",
                          }}
                        >
                          {([1, 2] as const).map((slot) => {
                            const name = slot === 1 ? line.taxName1 : line.taxName2;
                            const pct = slot === 1 ? line.taxPercent1 : line.taxPercent2;
                            if (slot === 2 && !line.taxName1 && !line.taxName2) return null;
                            // The same tax can't be charged twice on one line: each list leaves out
                            // the tax picked in the other slot.
                            const other = (slot === 1 ? line.taxName2 : line.taxName1)
                              ?.trim()
                              .toLowerCase();
                            const choices = other
                              ? availableTaxes.filter((t) => t.name.trim().toLowerCase() !== other)
                              : availableTaxes;
                            // A long tax name is cut short, never its rate (#269): the select's own
                            // text is hidden and this label shows the name (with an ellipsis) and rate.
                            return (
                              <div
                                key={slot}
                                className="ui-paper-tax-select"
                                style={{ marginTop: slot === 2 ? 4 : 0 }}
                              >
                                <select
                                  className="select"
                                  aria-label={slot === 1 ? "Tax" : "Second tax"}
                                  title={name ? `${name} (${pct ?? 0}%)` : undefined}
                                  data-labelled={name ? "" : undefined}
                                  style={{
                                    fontSize: 12,
                                    padding: "4px 6px",
                                    minWidth: 0,
                                    width: "100%",
                                    maxWidth: "100%",
                                    boxSizing: "border-box",
                                  }}
                                  value={name ? `${name}:${pct ?? 0}` : ""}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    if (val === CREATE_TAX) {
                                      setCreatingTaxFor({ idx, slot });
                                      return;
                                    }
                                    const idxColon = val.lastIndexOf(":");
                                    const tName = val ? val.slice(0, idxColon) : undefined;
                                    const tPct = val ? Number(val.slice(idxColon + 1)) : undefined;
                                    updateLine(
                                      idx,
                                      slot === 1
                                        ? { taxName1: tName, taxPercent1: tPct }
                                        : { taxName2: tName, taxPercent2: tPct },
                                    );
                                  }}
                                >
                                  <option value="">
                                    {slot === 1
                                      ? availableTaxes.length || !loadedTaxes
                                        ? "No Tax"
                                        : "No taxes set up"
                                      : "No 2nd Tax"}
                                  </option>
                                  {name &&
                                  !availableTaxes.some(
                                    (t) => t.name === name && t.percent === pct,
                                  ) ? (
                                    <option value={`${name}:${pct ?? 0}`}>
                                      {name} ({pct ?? 0}%)
                                    </option>
                                  ) : null}
                                  {choices.map((t) => (
                                    <option key={t.id} value={`${t.name}:${t.percent}`}>
                                      {t.name} ({t.percent}%)
                                    </option>
                                  ))}
                                  {onCreateTax ? (
                                    <option value={CREATE_TAX}>+ Create Tax</option>
                                  ) : null}
                                </select>
                                {name ? (
                                  <span className="ui-paper-tax-label" aria-hidden="true">
                                    <span className="ui-paper-tax-name">{name}</span>
                                    <span>({pct ?? 0}%)</span>
                                  </span>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                        <div
                          style={{
                            minWidth: 0,
                            width: "100%",
                            maxWidth: "100%",
                            boxSizing: "border-box",
                            textAlign: "right",
                            paddingTop: 8,
                            fontWeight: 600,
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {formatMoney(lineTotal, currencyCode)}
                        </div>
                        <div
                          style={{
                            minWidth: 0,
                            width: "100%",
                            maxWidth: "100%",
                            boxSizing: "border-box",
                            display: "flex",
                            justifyContent: "center",
                            gap: 4,
                            paddingTop: 6,
                          }}
                        >
                          {lines.length > 1 ? (
                            <button
                              type="button"
                              className="ui-paper-line-action ui-paper-line-handle"
                              ref={(el) => {
                                lineHandles.current[idx] = el;
                              }}
                              draggable={!linesLockedReason}
                              aria-label={`Reorder line ${idx + 1}${line.name.trim() ? ` (${line.name.trim()})` : ""}`}
                              aria-describedby="ui-paper-line-handle-hint"
                              title="Drag to reorder, or press the Up or Down arrow"
                              onKeyDown={(e) => {
                                if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                                  e.preventDefault();
                                  moveLine(idx, idx + (e.key === "ArrowUp" ? -1 : 1), true);
                                }
                              }}
                              onDragStart={(e) => {
                                setDragLine(idx);
                                e.dataTransfer.effectAllowed = "move";
                                e.dataTransfer.setData("text/plain", String(idx));
                                const row = e.currentTarget.closest(".ui-paper-line-grid");
                                if (row) e.dataTransfer.setDragImage(row, 16, 16);
                              }}
                              onDragEnd={() => {
                                setDragLine(null);
                                setDropLine(null);
                              }}
                            >
                              <span aria-hidden="true">☰</span>
                            </button>
                          ) : null}
                          {lines.length > 1 ? (
                            <button
                              type="button"
                              className="ui-paper-line-action"
                              onClick={() => removeLine(idx)}
                              aria-label={`Delete line ${idx + 1}`}
                              title="Delete line"
                            >
                              ✕
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div style={{ marginTop: 12 }}>
                  <button
                    type="button"
                    onClick={addLine}
                    style={{
                      width: "100%",
                      padding: "10px 14px",
                      border: "1.5px dashed #cbd5e1",
                      borderRadius: 6,
                      background: "#f8fafc",
                      color: "var(--accent)",
                      fontWeight: 600,
                      fontSize: 13.5,
                      cursor: "pointer",
                    }}
                  >
                    + Add a Line
                  </button>
                  {docType === "invoice" &&
                    renderUnbilledImport?.({
                      clientId: selectedClient?.id,
                      currencyCode,
                      lines,
                      addLines: (added) => setLines((prev) => appendLines(prev, added)),
                    })}
                </div>

                {/* Totals & Interactive Discount / Deposit Controls */}
                <div className="ui-paper-totals-wrap">
                  <div className="ui-paper-totals">
                    <div className="ui-paper-totals-row">
                      <span className="ui-paper-totals-label">Subtotal</span>
                      <span className="ui-paper-totals-val">
                        {formatMoney(subtotal, currencyCode)}
                      </span>
                    </div>

                    {/* Add a Discount Link / Editor */}
                    <div className="ui-paper-totals-row">
                      {discountEditorOpen || discountPercent > 0 || discountFlatInput > 0 ? (
                        <>
                          <span
                            className="ui-paper-totals-label"
                            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                          >
                            Discount
                            <select
                              className="select"
                              aria-label="Discount type"
                              style={{ minWidth: 54, height: 26, padding: "2px 4px", fontSize: 12 }}
                              value={discountMode}
                              onChange={(e) =>
                                setDiscountMode(e.target.value as "percent" | "amount")
                              }
                            >
                              <option value="percent">%</option>
                              <option value="amount">{currencyCode}</option>
                            </select>
                            {discountMode === "percent" ? (
                              <DecimalInput
                                maxDecimals={4}
                                maxIntegerDigits={3}
                                className="input"
                                aria-label="Discount percent"
                                style={{ width: 64, height: 26, padding: "2px 6px", fontSize: 12 }}
                                value={discountPercentInput}
                                onValueChange={(v) => setDiscountPercent(Math.min(100, v))}
                              />
                            ) : (
                              <DecimalInput
                                className="input"
                                aria-label="Discount amount"
                                currency={currencyCode}
                                style={{ width: 84, height: 26, padding: "2px 6px", fontSize: 12 }}
                                value={discountFlat}
                                onValueChange={(v) => {
                                  setDiscountFlat(v);
                                  setCapNote(null);
                                }}
                                // More than the subtotal is saved as the subtotal: show that here.
                                onBlur={() => {
                                  if (discountFlat > subtotal && subtotal >= 0) {
                                    setDiscountFlat(subtotal);
                                    setCapNote(
                                      `A discount can't be more than the subtotal, so it's ${formatMoney(subtotal, currencyCode)}.`,
                                    );
                                  }
                                }}
                              />
                            )}
                          </span>
                          {/* Minus the discount; a discount on a negative subtotal adds back (#704). */}
                          <span className="ui-paper-totals-val" style={{ color: "#dc2626" }}>
                            {formatMoney(discountAmount === 0 ? 0 : -discountAmount, currencyCode)}
                          </span>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setDiscountEditorOpen(true)}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "var(--accent)",
                            fontSize: 13,
                            fontWeight: 600,
                            cursor: "pointer",
                            padding: 0,
                          }}
                        >
                          Add a Discount
                        </button>
                      )}
                    </div>

                    {computedTaxes.map((tax, i) => (
                      <div key={i} className="ui-paper-totals-row">
                        <span className="ui-paper-totals-label">
                          {tax.name} ({tax.percent}%
                          {tax.registrationNumber ? ` #${tax.registrationNumber}` : ""})
                        </span>
                        <span className="ui-paper-totals-val">
                          {formatMoney(tax.amount, currencyCode)}
                        </span>
                      </div>
                    ))}

                    <div className="ui-paper-totals-row is-total">
                      <span
                        className="ui-paper-totals-label"
                        style={{ fontWeight: 600, color: "#1e293b" }}
                      >
                        Total
                      </span>
                      {/* What the lines add up to, even below zero: the save is refused, not clamped. */}
                      <span
                        className="ui-paper-totals-val"
                        style={signedTotal < 0 ? { color: "#b91c1c" } : undefined}
                      >
                        {formatMoney(signedTotal < 0 ? signedTotal : total, currencyCode)}
                      </span>
                    </div>
                    {totalProblem ? (
                      <div
                        role="alert"
                        style={{ color: "#b91c1c", fontSize: 12, margin: "4px 0 8px" }}
                      >
                        {totalProblem}
                      </div>
                    ) : null}
                    {capNote ? (
                      <div
                        role="status"
                        style={{ color: "#b45309", fontSize: 12, margin: "4px 0 8px" }}
                      >
                        {capNote}
                      </div>
                    ) : null}

                    {/* Only an invoice is paid: no Amount Paid row on an estimate, proposal or recurring template (#704). */}
                    {docType !== "estimate" && docType !== "proposal" && !recurringTemplate ? (
                      <div className="ui-paper-totals-row">
                        <span className="ui-paper-totals-label">Amount Paid</span>
                        <span className="ui-paper-totals-val">
                          {formatMoney(
                            docType === "invoice"
                              ? splitInvoicePayments(amountPaid, total, currencyCode).applied
                              : amountPaid,
                            currencyCode,
                          )}
                        </span>
                      </div>
                    ) : null}

                    <div className="ui-paper-totals-row is-amount-due">
                      <span className="ui-paper-totals-label">{labels.bottomTotalLabel}</span>
                      <span
                        className="ui-paper-totals-val"
                        style={shownDue < 0 ? { color: "#b91c1c" } : undefined}
                      >
                        {formatMoney(shownDue, currencyCode)}
                      </span>
                    </div>

                    {/* Request a Deposit Link / Editor */}
                    {(docType === "invoice" || docType === "estimate" || docType === "proposal") &&
                    !recurringTemplate &&
                    !(docType === "invoice" && schedule) &&
                    // FreshBooks: Request a Deposit goes away once a payment is recorded on the invoice.
                    !(
                      docType === "invoice" &&
                      amountPaid > 0 &&
                      !hasDeposit &&
                      !depositEditorOpen
                    ) ? (
                      <div className="ui-paper-totals-row" style={{ marginTop: 4 }}>
                        {depositEditorOpen || hasDeposit ? (
                          <>
                            <span
                              className="ui-paper-totals-label"
                              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                            >
                              Deposit
                              <select
                                className="select"
                                aria-label="Deposit type"
                                style={{
                                  minWidth: 54,
                                  height: 26,
                                  padding: "2px 4px",
                                  fontSize: 12,
                                }}
                                value={depositMode}
                                onChange={(e) => {
                                  const next = switchDepositMode(
                                    {
                                      mode: depositMode,
                                      percent: depositPercent,
                                      flat: depositFlat,
                                      amount: depositAmount,
                                      base: totals.depositBase,
                                    },
                                    e.target.value as "percent" | "amount",
                                  );
                                  setDepositMode(next.mode);
                                  setDepositPercent(next.percent);
                                  setDepositFlat(next.flat);
                                  // Keep the editor open even while the new value is still 0.
                                  setDepositEditorOpen(true);
                                }}
                              >
                                <option value="percent">%</option>
                                <option value="amount">{currencyCode}</option>
                              </select>
                              {depositMode === "percent" ? (
                                <DecimalInput
                                  maxDecimals={4}
                                  maxIntegerDigits={3}
                                  className="input"
                                  aria-label="Deposit percent"
                                  style={{
                                    width: 64,
                                    height: 26,
                                    padding: "2px 6px",
                                    fontSize: 12,
                                  }}
                                  value={depositPercent}
                                  onValueChange={(v) => setDepositPercent(Math.min(100, v))}
                                />
                              ) : (
                                <DecimalInput
                                  className="input"
                                  aria-label="Deposit amount"
                                  currency={currencyCode}
                                  style={{
                                    width: 84,
                                    height: 26,
                                    padding: "2px 6px",
                                    fontSize: 12,
                                  }}
                                  value={depositFlat}
                                  onValueChange={(v) => {
                                    setDepositFlat(v);
                                    setCapNote(null);
                                  }}
                                  // More than the total without late fees is saved as that: show it here.
                                  onBlur={() => {
                                    const most = totals.depositBase;
                                    if (depositFlat > most && most >= 0) {
                                      setDepositFlat(most);
                                      setCapNote(
                                        `A deposit can't be more than the total${most < total ? " without late fees" : ""}, so it's ${formatMoney(most, currencyCode)}.`,
                                      );
                                    }
                                  }}
                                />
                              )}
                              <button
                                type="button"
                                aria-label="Remove deposit"
                                title="Remove deposit"
                                onClick={() => {
                                  setDepositPercent(0);
                                  setDepositFlat(0);
                                  setDepositEditorOpen(false);
                                }}
                                style={{
                                  border: "none",
                                  background: "transparent",
                                  color: "var(--text-faint)",
                                  cursor: "pointer",
                                  fontSize: 14,
                                  padding: 2,
                                }}
                              >
                                ✕
                              </button>
                            </span>
                            <span className="ui-paper-totals-val" style={{ fontWeight: 600 }}>
                              {formatMoney(depositAmount, currencyCode)}
                            </span>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setDepositEditorOpen(true)}
                            style={{
                              border: "none",
                              background: "transparent",
                              color: "var(--accent)",
                              fontSize: 13,
                              fontWeight: 600,
                              cursor: "pointer",
                              padding: 0,
                            }}
                          >
                            Request a Deposit
                          </button>
                        )}
                      </div>
                    ) : null}

                    {/* Add a Payment Schedule (invoices; not together with a deposit) */}
                    {docType === "invoice" && !recurringTemplate && !schedule && !hasDeposit ? (
                      <div className="ui-paper-totals-row" style={{ marginTop: 4 }}>
                        <button
                          type="button"
                          onClick={() => setSchedule(evenSchedule(2, dueDate || todayIso))}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "var(--accent)",
                            fontSize: 13,
                            fontWeight: 600,
                            cursor: "pointer",
                            padding: 0,
                          }}
                        >
                          Add a Payment Schedule
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </fieldset>

              {docType === "invoice" && schedule ? (
                <div
                  className="ui-paper-schedule-editor"
                  aria-label="Payment schedule"
                  style={{
                    marginTop: 16,
                    padding: 14,
                    border: "1px solid #e2e8f0",
                    borderRadius: 6,
                    background: "#f8fafc",
                    fontSize: 13,
                  }}
                >
                  <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                    <strong style={{ marginRight: "auto" }}>Payment Schedule</strong>
                    <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                      Installments
                      <select
                        className="select"
                        aria-label="Number of installments"
                        style={{ width: 64, height: 28, fontSize: 12 }}
                        value={schedule.installments.length}
                        onChange={(e) => setInstallmentCount(Number(e.target.value))}
                      >
                        {Array.from(
                          { length: MAX_INSTALLMENTS - MIN_INSTALLMENTS + 1 },
                          (_, i) => i + MIN_INSTALLMENTS,
                        ).map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </select>
                    </label>
                    <select
                      className="select"
                      aria-label="Installment type"
                      style={{ minWidth: 64, height: 28, fontSize: 12 }}
                      value={schedule.mode}
                      onChange={(e) => setScheduleMode(e.target.value as "percent" | "amount")}
                    >
                      <option value="percent">%</option>
                      <option value="amount">{currencyCode}</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setSchedule(null)}
                    >
                      Remove
                    </button>
                  </div>
                  <table style={{ width: "100%", marginTop: 10, borderCollapse: "collapse" }}>
                    <thead>
                      <tr style={{ textAlign: "left", color: "#64748b", fontSize: 12 }}>
                        <th style={{ fontWeight: 600 }}>Installment</th>
                        <th style={{ fontWeight: 600 }}>Due date</th>
                        <th style={{ fontWeight: 600 }}>
                          {schedule.mode === "percent" ? "Percent" : "Amount"}
                        </th>
                        <th style={{ fontWeight: 600, textAlign: "right" }}>Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {schedule.installments.map((inst, i) => (
                        <tr key={i}>
                          <td style={{ padding: "4px 0" }}>{i + 1}</td>
                          <td>
                            <DatePicker
                              aria-label={`Installment ${i + 1} due date`}
                              style={{ height: 28, fontSize: 12 }}
                              value={inst.dueDate}
                              onChange={(v) => updateInstallment(i, { dueDate: v })}
                            />
                          </td>
                          <td>
                            <DecimalInput
                              maxIntegerDigits={schedule.mode === "percent" ? 3 : 9}
                              className="input"
                              aria-label={`Installment ${i + 1} ${schedule.mode === "percent" ? "percent" : "amount"}`}
                              currency={schedule.mode === "percent" ? undefined : currencyCode}
                              style={{ width: 96, height: 28, fontSize: 12 }}
                              value={inst.value}
                              onValueChange={(_, value) => updateInstallment(i, { value })}
                            />
                          </td>
                          <td style={{ textAlign: "right" }}>
                            {formatMoney((scheduleAmounts[i] ?? 0) / scaleFactor, currencyCode)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {scheduleError ? (
                    <div role="alert" style={{ color: "#b91c1c", marginTop: 8 }}>
                      {scheduleError}
                    </div>
                  ) : null}
                  <div style={{ color: "#64748b", marginTop: 8, fontSize: 12 }}>
                    Reminders go out for each installment. The schedule doesn't change the invoice's
                    status: set the due date to the last installment so it isn't overdue early.
                    {lastInstallmentDate && lastInstallmentDate !== dueDate ? (
                      <>
                        {" "}
                        <button
                          type="button"
                          onClick={() => chooseDueDate(lastInstallmentDate)}
                          style={{
                            border: "none",
                            background: "transparent",
                            color: "var(--accent)",
                            fontWeight: 600,
                            cursor: "pointer",
                            padding: 0,
                            fontSize: 12,
                          }}
                        >
                          Use {formatDate(lastInstallmentDate)} as the due date
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* Notes & Terms Inputs */}
              <div className="ui-paper-footer">
                <div>
                  <div className="ui-paper-label">Notes</div>
                  <textarea
                    aria-label="Notes"
                    className="textarea"
                    style={{ minHeight: 58, fontSize: 13 }}
                    placeholder={
                      docType === "estimate" || docType === "proposal"
                        ? "Enter notes or project details visible to client..."
                        : docType === "credit_note"
                          ? "Enter notes visible to client..."
                          : "Enter notes or bank transfer details visible to client..."
                    }
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </div>
                <div>
                  <div className="ui-paper-label">Terms</div>
                  <textarea
                    aria-label="Terms"
                    className="textarea"
                    style={{ minHeight: 58, fontSize: 13 }}
                    placeholder={
                      docType === "proposal"
                        ? "Enter proposal terms, deposit or validity period..."
                        : docType === "estimate"
                          ? w("Enter estimate terms, deposit or validity period...")
                          : docType === "credit_note"
                            ? "Enter credit terms or conditions..."
                            : "Enter payment terms or late fee policy..."
                    }
                    value={terms}
                    onChange={(e) => setTerms(e.target.value)}
                  />
                </div>
              </div>

              {attachmentsSlot}

              {/* Attachment names saved on imported documents (the files themselves weren't imported) */}
              {attachments.length > 0 ? (
                <div style={{ marginTop: 24, paddingTop: 16, borderTop: "1px dashed #cbd5e1" }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600, color: "#64748b" }}>
                    Attachments ({attachments.length})
                  </span>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                    {attachments.map((att, idx) => (
                      <span
                        key={idx}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          padding: "4px 10px",
                          borderRadius: 999,
                          background: "#f1f5f9",
                          fontSize: 12,
                          color: "#334155",
                        }}
                      >
                        {att.name} {att.size ? `(${att.size})` : ""}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>

        {/* Right Column: "Settings for this Invoice/Estimate" Panel */}
        <aside className="ui-settings-panel">
          <div className="ui-settings-panel-header">
            {recurringTemplate
              ? "Recurring Template Settings"
              : `Settings for this ${labels.title}`}
          </div>
          {settingsSlot}

          {/* Customize Style (Template Style, Accent Color, Font) */}
          <div>
            <div
              className="ui-settings-item"
              onClick={() => setOpenSettingAccordion((v) => (v === "style" ? null : "style"))}
            >
              <div>
                <div className="ui-settings-item-title">Customize {labels.title} Style</div>
                <div className="ui-settings-item-sub">Change Template, Color and Font</div>
              </div>
              <span
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: "50%",
                  background: accentColor,
                  border: "2px solid var(--surface)",
                  boxShadow: "0 0 0 1px var(--border-strong)",
                }}
              />
            </div>
            {openSettingAccordion === "style" ? (
              <div
                style={{
                  padding: "12px 18px 16px",
                  background: "var(--surface-subtle)",
                  borderBottom: "1px solid var(--border)",
                  display: "grid",
                  gap: 12,
                }}
              >
                <div>
                  <div
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: "var(--text-secondary)",
                      marginBottom: 6,
                    }}
                  >
                    Template Style
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
                    {DOCUMENT_TEMPLATE_OPTIONS.map((tpl) => {
                      const active = templateStyle === tpl.value;
                      return (
                        <button
                          key={tpl.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setTemplateStyle(tpl.value)}
                          style={{
                            padding: "8px 6px",
                            borderRadius: 6,
                            border: active ? "2px solid var(--text)" : "1px solid var(--border)",
                            background: active ? "var(--surface-subtle)" : "var(--surface)",
                            cursor: "pointer",
                            fontWeight: active ? 700 : 500,
                            fontSize: 12,
                            color: "var(--text)",
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "center",
                            gap: 5,
                          }}
                        >
                          <TemplateThumbnail template={tpl.value} accentColor={accentColor} />
                          {tpl.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <div
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: "var(--text-secondary)",
                      marginBottom: 6,
                    }}
                  >
                    Accent Color
                  </div>
                  <div
                    style={{
                      display: "flex",
                      gap: 5,
                      alignItems: "center",
                      flexWrap: "wrap",
                      marginBottom: 8,
                    }}
                  >
                    {DOCUMENT_ACCENT_SWATCHES.map((swatch) => (
                      <button
                        key={swatch}
                        type="button"
                        aria-label={`Use accent color ${swatch}`}
                        onClick={() => {
                          setAccentColor(swatch);
                          setAccentInput(swatch);
                        }}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: "50%",
                          background: swatch,
                          border:
                            accentColor.toLowerCase() === swatch.toLowerCase()
                              ? "2.5px solid var(--text)"
                              : "2px solid var(--surface)",
                          boxShadow: "0 0 0 1px var(--border-strong)",
                          cursor: "pointer",
                        }}
                        title={swatch}
                      />
                    ))}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <input
                      type="color"
                      aria-label="Custom accent color"
                      value={accentColor}
                      onChange={(e) => {
                        setAccentColor(e.target.value);
                        setAccentInput(e.target.value);
                      }}
                      style={{
                        width: 40,
                        height: 32,
                        border: "1px solid var(--border)",
                        borderRadius: 6,
                        padding: 2,
                        background: "var(--surface)",
                        cursor: "pointer",
                      }}
                    />
                    <input
                      type="text"
                      className="input"
                      value={rawAccent}
                      onChange={(e) => {
                        const v = e.target.value.trim();
                        setAccentInput(v);
                        if (isValidHex(v)) setAccentColor(v);
                      }}
                      style={{
                        fontFamily: "monospace",
                        width: 112,
                        height: 32,
                        fontSize: 12.5,
                        borderColor: accentValid ? undefined : "var(--danger)",
                      }}
                      placeholder={DOCUMENT_ACCENT_SWATCHES[0]}
                      aria-label="Accent color hex value"
                      aria-invalid={!accentValid}
                      aria-describedby={accentValid ? undefined : "doc-accent-hex-error"}
                    />
                  </div>
                  {!accentValid ? (
                    <div
                      id="doc-accent-hex-error"
                      role="alert"
                      style={{ fontSize: 12, color: "var(--danger-text)", marginTop: 6 }}
                    >
                      {DOCUMENT_HEX_COLOR_ERROR}
                    </div>
                  ) : null}
                </div>
                <div>
                  <div
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: "var(--text-secondary)",
                      marginBottom: 4,
                    }}
                  >
                    Font
                  </div>
                  <select
                    className="select"
                    aria-label="Font"
                    style={{ width: "100%", height: 32, fontSize: 12.5 }}
                    value={fontFamily}
                    onChange={(e) => setFontFamily(e.target.value as DocumentFont)}
                  >
                    {DOCUMENT_FONT_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ) : null}
          </div>

          {/* Document Type Switcher (Estimate vs Proposal) */}
          {docType === "estimate" || docType === "proposal" ? (
            <div className="ui-settings-item" style={{ cursor: "default" }}>
              <div>
                <label
                  htmlFor="paper-doc-format"
                  className="ui-settings-item-title"
                  style={{ display: "block", cursor: "pointer" }}
                >
                  Document Format
                </label>
                <div className="ui-settings-item-sub">
                  {w("Switch between Estimate & Rich Proposal")}
                </div>
              </div>
              <select
                id="paper-doc-format"
                className="select"
                style={{ height: 30, fontSize: 12, width: 132, flexShrink: 0 }}
                value={docType}
                onChange={(e) => setDocType(e.target.value as "estimate" | "proposal")}
              >
                <option value="estimate">{w("Estimate")}</option>
                <option value="proposal">Rich Proposal</option>
              </select>
            </div>
          ) : null}

          {/* Online payments: this invoice's partial-payment choice (FreshBooks: per-invoice payment options) */}
          {docType === "invoice" && !recurringTemplate ? (
            <div className="ui-settings-item" style={{ cursor: "default" }}>
              <div>
                <div className="ui-settings-item-title">Partial Payments</div>
                <div className="ui-settings-item-sub">Let the client pay part of the balance</div>
              </div>
              <select
                className="select"
                aria-label="Partial payments"
                style={{ height: 30, fontSize: 12, minWidth: 104, flexShrink: 0 }}
                value={
                  allowPartialPayments === null ? "default" : allowPartialPayments ? "on" : "off"
                }
                onChange={(e) =>
                  setAllowPartialPayments(
                    e.target.value === "default" ? null : e.target.value === "on",
                  )
                }
              >
                <option value="default">Default</option>
                <option value="on">Allow</option>
                <option value="off">Don't allow</option>
              </select>
            </div>
          ) : null}

          {/* Online payments for this invoice (FreshBooks: per-invoice online payment options) */}
          {docType === "invoice" ? (
            <label className="ui-settings-item" style={{ cursor: "pointer" }}>
              <div>
                <div className="ui-settings-item-title">Online Payments</div>
                <div className="ui-settings-item-sub">
                  {onlinePaymentsEnabled
                    ? "The client can pay this invoice online"
                    : "No online payment for this invoice"}
                </div>
              </div>
              <input
                type="checkbox"
                className="ui-checkbox"
                aria-label="Accept online payments for this invoice"
                checked={onlinePaymentsEnabled}
                onChange={(e) => setOnlinePaymentsEnabled(e.target.checked)}
              />
            </label>
          ) : null}

          {/* Currency */}
          <div>
            <div
              className="ui-settings-item"
              onClick={() => setOpenSettingAccordion((v) => (v === "currency" ? null : "currency"))}
            >
              <div>
                <div className="ui-settings-item-title">Currency</div>
                <div className="ui-settings-item-sub">{currencyCode}</div>
              </div>
              <span className="ui-settings-badge">{currencyCode} ▾</span>
            </div>
            {openSettingAccordion === "currency" ? (
              <div
                style={{
                  padding: "12px 18px 16px",
                  background: "var(--surface-subtle)",
                  display: "grid",
                  // minmax(0, 1fr): a long currency name must not widen the panel (#12).
                  gridTemplateColumns: "minmax(0, 1fr)",
                  gap: 8,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: "var(--text-secondary)",
                      marginBottom: 4,
                    }}
                  >
                    Currency
                  </div>
                  <select
                    className="select"
                    aria-label="Currency"
                    style={{ height: 32, fontSize: 12.5, width: "100%", maxWidth: "100%" }}
                    value={currencyCode}
                    disabled={Boolean(currencyLockedReason)}
                    aria-describedby={currencyLockedReason ? "ui-paper-currency-locked" : undefined}
                    onChange={(e) => {
                      currencyPicked.current = true;
                      setCurrencyCode(e.target.value);
                    }}
                  >
                    {currencyOptions([currencyCode]).map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  {currencyLockedReason ? (
                    <div
                      id="ui-paper-currency-locked"
                      style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 4 }}
                    >
                      {currencyLockedReason}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {/* Late-payment reminders and late fee for this invoice (src/server/reminders) */}
          {docType === "invoice" && !recurringTemplate ? (
            <>
              <div>
                <div
                  className="ui-settings-item"
                  onClick={() =>
                    setOpenSettingAccordion((v) => (v === "reminders" ? null : "reminders"))
                  }
                >
                  <div>
                    <div className="ui-settings-item-title">Payment Reminders</div>
                    <div className="ui-settings-item-sub">
                      {lateReminders === undefined
                        ? `${lateSource}: ${summarizeReminders(effectiveReminders)}`
                        : summarizeReminders(lateReminders)}
                    </div>
                  </div>
                  <span className="ui-settings-badge">
                    {effectiveReminders?.some((r) => r.enabled) ? "On" : "Off"}
                  </span>
                </div>
                {openSettingAccordion === "reminders" ? (
                  <div style={{ padding: "12px 18px 16px", background: "var(--surface-subtle)" }}>
                    <ReminderRowsEditor
                      showMessages
                      value={effectiveReminders}
                      onChange={(v) => {
                        setLateReminders(v);
                        setLateEdited((e) => ({ ...e, reminders: true }));
                      }}
                    />
                  </div>
                ) : null}
              </div>
              <div>
                <div
                  className="ui-settings-item"
                  onClick={() =>
                    setOpenSettingAccordion((v) => (v === "latefee" ? null : "latefee"))
                  }
                >
                  <div>
                    <div className="ui-settings-item-title">Late Fees</div>
                    <div className="ui-settings-item-sub">
                      {lateFee === undefined
                        ? `${feeSource}: ${summarizeLateFee(effectiveLateFee, currencyCode)}`
                        : summarizeLateFee(lateFee, currencyCode)}
                    </div>
                  </div>
                  <span className="ui-settings-badge">
                    {effectiveLateFee?.enabled && Number(effectiveLateFee.value) > 0 ? "On" : "Off"}
                  </span>
                </div>
                {openSettingAccordion === "latefee" ? (
                  <div style={{ padding: "12px 18px 16px", background: "var(--surface-subtle)" }}>
                    <LateFeeEditor
                      value={effectiveLateFee}
                      currencyCode={currencyCode}
                      onChange={(v) => {
                        setLateFee(v);
                        setLateEdited((e) => ({ ...e, fee: true }));
                      }}
                    />
                    {/* Shown after a change, and on opening when a fee was missed (its date is
                        past the grace period and the invoice has no late fee line). */}
                    {(lateEdited.fee ||
                      (!lines.some((l) => l.lateFee) &&
                        isIsoDate(dueDate) &&
                        lateFeeOn(effectiveLateFee) &&
                        lateFeeDate(dueDate, effectiveLateFee!) <
                          new Date(
                            Date.parse(`${todayIso}T00:00:00Z`) - REMINDER_GRACE_DAYS * 86_400_000,
                          )
                            .toISOString()
                            .slice(0, 10))) &&
                    lateFeeOn(effectiveLateFee) &&
                    isIsoDate(dueDate) &&
                    lateFeeDate(dueDate, effectiveLateFee!) < todayIso ? (
                      // FreshBooks only lets a late fee be changed while its date is still ahead.
                      <div
                        role="alert"
                        style={{ fontSize: 11.5, color: "var(--amber)", marginTop: 8 }}
                      >
                        This late fee's date, {formatDate(lateFeeDate(dueDate, effectiveLateFee!))},
                        has already passed. A fee more than {REMINDER_GRACE_DAYS} days late isn't
                        added: set more days after the due date to charge it on a later day.
                      </div>
                    ) : null}
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 8 }}>
                      Also saved as this client's late fee for their future invoices.
                    </div>
                  </div>
                ) : null}
              </div>
            </>
          ) : null}
        </aside>
      </div>
    </div>
  );
}

/** A client statement's ledger and totals: the same rows and figures as its PDF. */
function StatementLedger({
  statement: st,
  t,
  fmtDate,
  fmtMoney,
  invoiceLink,
}: {
  statement: ClientStatement;
  t: Translate;
  fmtDate: (v: string | null | undefined) => string;
  fmtMoney: (v: number | string | null | undefined, c?: string) => string;
  invoiceLink?: (invoiceSourceId: string, children: ReactNode) => ReactNode;
}) {
  // Minor units of the statement's currency: cents, or fils for KWD (#481).
  const money = (minor: number) => fmtMoney(formatCurrencyMinor(minor, st.currency), st.currency);
  const L = statementLabelsFor(t);
  return (
    <>
      <table className="ui-paper-lines-table ui-paper-statement-table">
        <thead>
          <tr>
            <th style={{ width: "12%" }}>{t("date")}</th>
            <th style={{ width: "20%" }}>{t("document")}</th>
            <th style={{ width: "12%" }}>{t("invoiceDue")}</th>
            <th style={{ width: "17%" }}>{t("description")}</th>
            <th style={{ width: "13%" }}>{t("amount")}</th>
            <th style={{ width: "13%" }}>{t("paymentCredit")}</th>
            <th style={{ width: "13%" }}>{t("balance")}</th>
          </tr>
        </thead>
        <tbody>
          {st.start ? (
            <tr>
              <td>{fmtDate(st.start)}</td>
              <td colSpan={5}>
                <div className="ui-paper-line-title">{t("openingBalance")}</div>
              </td>
              <td>{money(st.openingMinor)}</td>
            </tr>
          ) : null}
          {st.rows.length === 0 ? (
            <tr>
              <td colSpan={7} style={{ color: "var(--text-faint)", padding: "24px 0" }}>
                {t("noActivity")}
              </td>
            </tr>
          ) : (
            st.rows.map((r, i) => {
              const linkPaymentDescription = Boolean(
                (r.kind === "payment" || r.kind === "payment_refund") &&
                !r.description &&
                r.number &&
                r.invoiceSourceId &&
                invoiceLink,
              );
              // Payments with a note (e.g. "Marked as paid") keep the note as plain text and link
              // the Document label to the invoice, matching invoice rows.
              const linkDocumentLabel = Boolean(
                r.invoiceSourceId &&
                invoiceLink &&
                (r.kind === "invoice" || (r.kind === "payment" && !linkPaymentDescription)),
              );
              return (
                <tr key={i}>
                  <td>{fmtDate(r.date)}</td>
                  <td>
                    <div className="ui-paper-line-title">
                      {linkDocumentLabel && r.invoiceSourceId && invoiceLink
                        ? invoiceLink(r.invoiceSourceId, statementRowLabel(r, L))
                        : statementRowLabel(r, L)}
                    </div>
                  </td>
                  <td>{r.dueDate ? fmtDate(r.dueDate) : ""}</td>
                  <td>
                    <div className="ui-paper-line-desc">
                      {linkPaymentDescription && r.invoiceSourceId && invoiceLink
                        ? invoiceLink(r.invoiceSourceId, statementRowDescription(r, L))
                        : statementRowDescription(r, L)}
                    </div>
                  </td>
                  <td>{r.chargeMinor > 0 ? money(r.chargeMinor) : "—"}</td>
                  <td>
                    {r.creditMinor > 0
                      ? money(r.creditMinor)
                      : r.infoMinor > 0
                        ? `(${money(r.infoMinor)})`
                        : "—"}
                  </td>
                  <td style={{ fontWeight: 500 }}>{money(r.balanceMinor)}</td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
      <div className="ui-paper-totals-wrap">
        <div className="ui-paper-totals">
          {st.start ? (
            <div className="ui-paper-totals-row">
              <span className="ui-paper-totals-label">{t("openingBalance")}</span>
              <span className="ui-paper-totals-val">{money(st.openingMinor)}</span>
            </div>
          ) : null}
          <div className="ui-paper-totals-row">
            <span className="ui-paper-totals-label">{t("totalInvoiced")}</span>
            <span className="ui-paper-totals-val">{money(st.invoicedMinor)}</span>
          </div>
          <div className="ui-paper-totals-row">
            <span className="ui-paper-totals-label">{t("totalPaymentsReceived")}</span>
            <span className="ui-paper-totals-val">{money(st.paidMinor)}</span>
          </div>
          {st.refundedMinor !== 0 ? (
            <div className="ui-paper-totals-row">
              <span className="ui-paper-totals-label">{t("totalRefunds")}</span>
              <span className="ui-paper-totals-val">{money(st.refundedMinor)}</span>
            </div>
          ) : null}
          {st.creditedMinor !== 0 ? (
            <div className="ui-paper-totals-row">
              <span className="ui-paper-totals-label">{t("creditsIssued")}</span>
              <span className="ui-paper-totals-val">{money(st.creditedMinor)}</span>
            </div>
          ) : null}
          <div className="ui-paper-totals-row is-amount-due">
            <span className="ui-paper-totals-label">
              {t("balanceDue")} ({st.currency})
            </span>
            <span className="ui-paper-totals-val">{money(st.closingMinor)}</span>
          </div>
          {st.creditBalanceMinor !== 0 ? (
            <div className="ui-paper-totals-row" style={{ marginTop: 4 }}>
              <span className="ui-paper-totals-label">
                {t("creditBalance")} ({st.currency})
              </span>
              <span className="ui-paper-totals-val">{money(st.creditBalanceMinor)}</span>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}
