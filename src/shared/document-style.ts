/**
 * How invoices, estimates and statements look: the business default from Settings → Brand Appearance
 * (template, accent colour, font, show logo) and Settings → Tax (show tax number), overridden per
 * document by the style chosen in the invoice / estimate editor.
 *
 * Used by the in-app document view, the client portal, the printable HTML and the binary PDF, so
 * they all agree.
 */

export type DocumentFont = "sans" | "serif" | "classic" | "mono";
/**
 * FreshBooks' three layouts. "band" is the one people see as Modern: "modern" was the old default,
 * saved whether or not anyone chose it, so it stays readable as today's look (see documentTemplateFrom).
 */
export type DocumentTemplate = "simple" | "band" | "classic";

export interface DocumentBrand {
  accentColor: string;
  template: DocumentTemplate;
  font: DocumentFont;
  showLogo: boolean;
  showTaxNumber: boolean;
}

/** The accent the editor used to save on every document before brand defaults existed. */
export const LEGACY_DEFAULT_ACCENT = "#1e293b";

export const DEFAULT_DOCUMENT_BRAND: DocumentBrand = {
  accentColor: LEGACY_DEFAULT_ACCENT,
  template: "simple",
  font: "sans",
  showLogo: true,
  showTaxNumber: true,
};

/** Accent swatches shared by Settings → Brand Appearance and the document editor style panel. */
export const DOCUMENT_ACCENT_SWATCHES: readonly string[] = [
  DEFAULT_DOCUMENT_BRAND.accentColor,
  "#0075dd",
  "#592888",
  "#18294a",
  "#2b8002",
  "#0f766e",
  "#e11d48",
  "#b45309",
  "#111827",
];

export const DOCUMENT_HEX_COLOR_ERROR = "Use a 6-digit hex color, e.g. #0075dd";

export const DOCUMENT_TEMPLATE_OPTIONS: ReadonlyArray<{
  value: DocumentTemplate;
  label: string;
}> = [
  { value: "simple", label: "Simple" },
  { value: "band", label: "Modern" },
  { value: "classic", label: "Classic" },
];

/**
 * Shared font choices for Settings → Brand Appearance and the document editor style panel.
 * Each label names the actual font family and avoids the old "Classic" collision (where Brand
 * meant Georgia serif and the editor meant Trebuchet MS).
 */
export const DOCUMENT_FONT_OPTIONS: ReadonlyArray<{
  value: DocumentFont;
  label: string;
}> = [
  { value: "sans", label: "Sans (Helvetica / System)" },
  { value: "serif", label: "Serif (Georgia / Times)" },
  { value: "classic", label: "Trebuchet MS (Sans)" },
  { value: "mono", label: "Monospace (Courier / System)" },
];

const HEX = /^#[0-9a-f]{6}$/i;
const FONTS: readonly DocumentFont[] = ["sans", "serif", "classic", "mono"];

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};

/**
 * A font name from either vocabulary: the Brand page's ("Modern", "Classic" = Georgia serif, "Mono")
 * or the editor's ("sans", "serif", "classic" = Trebuchet, "mono"). Null when unknown.
 */
export function documentFontFrom(value: unknown): DocumentFont | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  switch (v) {
    case "Modern":
      return "sans";
    case "Classic":
      return "serif";
    case "Mono":
      return "mono";
  }
  const lower = v.toLowerCase();
  if ((FONTS as readonly string[]).includes(lower)) return lower as DocumentFont;
  if (lower === "modern") return "sans";
  if (lower === "monospace") return "mono";
  return null;
}

/** A saved template. The old default, "modern", had Simple's layout: documents keep the look they had. */
export function documentTemplateFrom(value: unknown): DocumentTemplate | null {
  const lower = String(value ?? "")
    .trim()
    .toLowerCase();
  if (lower === "modern") return "simple";
  return DOCUMENT_TEMPLATE_OPTIONS.find((o) => o.value === lower)?.value ?? null;
}

/** The template's name, as Settings and the editor show it. */
export function documentTemplateLabel(template: DocumentTemplate): string {
  return DOCUMENT_TEMPLATE_OPTIONS.find((o) => o.value === template)!.label;
}

/** Business defaults from the settings sections (as readSettings returns them). */
export function documentBrandFrom(settings: { brand?: unknown; finance?: unknown }): DocumentBrand {
  const brand = rec(settings.brand);
  const finance = rec(settings.finance);
  const accent = String(brand.accentColor ?? brand.themePrimaryColor ?? "").trim();
  return {
    accentColor: HEX.test(accent) ? accent : DEFAULT_DOCUMENT_BRAND.accentColor,
    template: documentTemplateFrom(brand.template) ?? DEFAULT_DOCUMENT_BRAND.template,
    font:
      documentFontFrom(brand.font) ??
      documentFontFrom(brand.themeFontName) ??
      DEFAULT_DOCUMENT_BRAND.font,
    showLogo: brand.showLogo !== false,
    showTaxNumber: finance.showTaxNumberOnInvoices !== false,
  };
}

export interface ResolvedDocumentStyle {
  accentColor: string;
  fontFamily: DocumentFont;
  templateStyle: DocumentTemplate;
  showLogo: boolean;
  showTaxNumber: boolean;
}

/**
 * The style a document is shown with. The document's own accent colour and font (saved by the
 * editor) win over the business default. Documents saved before brand defaults existed carry the old
 * editor defaults (#1e293b, sans, modern) without `styleOverride`: those follow the business default.
 */
export function resolveDocumentStyle(
  docRaw: unknown,
  brand: DocumentBrand = DEFAULT_DOCUMENT_BRAND,
): ResolvedDocumentStyle {
  const raw = rec(docRaw);
  const explicit = raw.styleOverride === true;
  const accent = String(raw.accentColor ?? "").trim();
  const font = documentFontFrom(raw.fontFamily);
  const template = documentTemplateFrom(raw.templateStyle);
  const accentOverride =
    HEX.test(accent) && (explicit || accent.toLowerCase() !== LEGACY_DEFAULT_ACCENT);
  const fontOverride = font !== null && (explicit || font !== "sans");
  return {
    accentColor: accentOverride ? accent : brand.accentColor,
    fontFamily: fontOverride ? font! : brand.font,
    templateStyle: explicit && template ? template : brand.template,
    showLogo: brand.showLogo,
    showTaxNumber: brand.showTaxNumber,
  };
}

/**
 * Merges a document style update into an existing rawJson object. When a legacy document without
 * `styleOverride` is first given an explicit override (such as changing only Template Style),
 * drop the old ignored editor defaults (#1e293b, "sans", templateStyle) so setting
 * `styleOverride: true` does not freeze fields the user did not change.
 */
export function documentStyleForUpdate(
  prevRaw: Record<string, unknown>,
  style: {
    accentColor?: string;
    fontFamily?: string;
    templateStyle?: string;
    styleOverride?: boolean;
  },
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...prevRaw };
  if (style.styleOverride === true && prevRaw.styleOverride !== true) {
    const prevAccent = String(prevRaw.accentColor ?? "").trim();
    if (!style.accentColor && prevAccent.toLowerCase() === LEGACY_DEFAULT_ACCENT) {
      delete next.accentColor;
    }
    const prevFont = documentFontFrom(prevRaw.fontFamily);
    if (!style.fontFamily && prevFont === "sans") {
      delete next.fontFamily;
    }
    if (!style.templateStyle) {
      delete next.templateStyle;
    }
  }
  return { ...next, ...style };
}

/** Text colour on a fill of the accent colour (Modern's band): white or near black, whichever reads better. */
export function inkOnAccent(accent: string): "#ffffff" | "#111827" {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(accent.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  // Above this luminance, near black has the higher contrast (WCAG 2).
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.199 ? "#111827" : "#ffffff";
}

/** CSS font stack for a document font. */
export function documentFontStack(font: DocumentFont | undefined): string {
  switch (font) {
    case "serif":
      return "Georgia, 'Times New Roman', serif";
    case "classic":
      return "'Trebuchet MS', 'Helvetica Neue', sans-serif";
    case "mono":
      return "'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace";
    default:
      return "var(--font-sans, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif)";
  }
}

/**
 * Each tax's registration number by tax name, from the user's tax records, for printing beside the
 * tax on documents ("GST (5% #123456789)"), as FreshBooks does. Empty when Settings → Tax → Show
 * Tax Number on Invoices is off.
 */
export function taxRegistrationNumbers(
  taxes: ReadonlyArray<{ name?: string | null; number?: string | null }>,
  show: boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!show) return out;
  for (const t of taxes) {
    const name = t.name?.trim();
    const number = t.number?.trim();
    if (name && number && !out[name]) out[name] = number;
  }
  return out;
}

/** A tax's label on a document: name, then its percent and registration number in brackets. */
export function taxLabel(name: string, percent?: number | null, number?: string | null): string {
  const inner = [percent ? `${percent}%` : "", number ? `#${number}` : ""]
    .filter(Boolean)
    .join(" ");
  return inner ? `${name} (${inner})` : name;
}

/** The shape of Modern's banner picture, under the band: a page wide and this many times as wide as high. */
export const BANNER_RATIO = 816 / 190;
