import { NEW_ISSUE_URL } from "../../shared/app-info";
import { scrubText, scrubUrl } from "../../shared/error-scrub";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";

export const BUG_REPORT_TEMPLATE = "bug_report.yml";
export const FEATURE_REQUEST_TEMPLATE = "feature_request.yml";
export const FEATURE_REQUEST_URL = `${NEW_ISSUE_URL}?template=${FEATURE_REQUEST_TEMPLATE}`;

export const MAX_PAGE_LENGTH = 200;
export const MAX_BROWSER_LENGTH = 300;
export const MAX_ERROR_LENGTH = 500;

export interface FeedbackInput {
  /** Page URL or pathname. Only the scrubbed path is kept (never domain, query, hash, or ids). */
  path: string;
  /** Browser user agent string. */
  userAgent: string;
  /** Window inner size in CSS pixels. */
  viewport: { width: number; height: number };
  /** Optional error message from the error screen. */
  error?: string;
}

export interface FeedbackDetails {
  page: string;
  version: string;
  browser: string;
  window: string;
  error?: string;
}

const ORIGIN_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/]*|\/\/[^/]*)(.*)$/i;
const INLINE_URL_RE = /https?:\/\/[^\s"'<>)]+/gi;

function truncateCodePoints(text: string, maxLength: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  return `${chars
    .slice(0, maxLength - 1)
    .join("")
    .trimEnd()}…`;
}

/** Keeps only the scrubbed path: no domain, query string, hash, record id, or token. */
export function scrubFeedbackPath(urlOrPath: string): string {
  const withoutQuery = (urlOrPath || "").split(/[?#]/, 1)[0] ?? "";
  const match = ORIGIN_RE.exec(withoutQuery);
  const rawPath = match ? match[1] || "/" : withoutQuery || "/";
  const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return truncateCodePoints(scrubUrl(normalized) || "/", MAX_PAGE_LENGTH);
}

/** Scrubs an error message and caps its length for display, copy, and URL links. */
export function scrubFeedbackError(raw: string): string {
  const normalized = raw.replaceAll(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const withoutOrigins = normalized.replaceAll(INLINE_URL_RE, (match) => scrubFeedbackPath(match));
  return truncateCodePoints(scrubText(withoutOrigins), MAX_ERROR_LENGTH);
}

/** Readable "Browser Version on OS", falling back to the raw user agent (capped) when unrecognized. */
export function describeBrowser(userAgent: string): string {
  const ua = userAgent.trim();
  if (!ua) return "Unknown";

  let browser: string | null = null;
  let m: RegExpExecArray | null;
  if ((m = /\b(?:Edg|EdgiOS|EdgA)\/(\d+)/.exec(ua))) {
    browser = `Edge ${m[1]}`;
  } else if ((m = /\b(?:OPR|Opera)\/(\d+)/.exec(ua))) {
    browser = `Opera ${m[1]}`;
  } else if ((m = /\bSamsungBrowser\/(\d+)/.exec(ua))) {
    browser = `Samsung Internet ${m[1]}`;
  } else if ((m = /\b(?:Firefox|FxiOS)\/(\d+)/.exec(ua))) {
    browser = `Firefox ${m[1]}`;
  } else if ((m = /\bChromium\/(\d+)/.exec(ua))) {
    browser = `Chromium ${m[1]}`;
  } else if ((m = /\b(?:Chrome|CriOS)\/(\d+)/.exec(ua))) {
    browser = `Chrome ${m[1]}`;
  } else if (/\bSafari\//.test(ua) && (m = /\bVersion\/(\d+(?:\.\d+)?)/.exec(ua))) {
    browser = `Safari ${m[1]}`;
  }

  let os: string | null = null;
  if (/\biPad\b/i.test(ua)) {
    os = "iPadOS";
  } else if (/\b(?:iPhone|iPod)\b/i.test(ua)) {
    os = "iOS";
  } else if (/\bAndroid\b/i.test(ua)) {
    os = "Android";
  } else if (/\bCrOS\b/.test(ua)) {
    os = "ChromeOS";
  } else if (/\bWindows\b/i.test(ua)) {
    os = "Windows";
  } else if (/\b(?:Mac OS X|Macintosh)\b/i.test(ua)) {
    os = "macOS";
  } else if (/\bLinux\b/i.test(ua)) {
    os = "Linux";
  }

  if (browser && os) return `${browser} on ${os}`;
  return truncateCodePoints(ua, MAX_BROWSER_LENGTH);
}

export function formatAppVersion(): string {
  const v = APP_VERSION.trim();
  const c = APP_COMMIT.trim();
  return c ? `${v} (${c})` : v;
}

export function buildFeedbackDetails(input: FeedbackInput): FeedbackDetails {
  const width = Math.max(0, Math.round(input.viewport.width));
  const height = Math.max(0, Math.round(input.viewport.height));
  const error = input.error ? scrubFeedbackError(input.error) : "";
  return {
    page: scrubFeedbackPath(input.path),
    version: formatAppVersion(),
    browser: describeBrowser(input.userAgent),
    window: `${width} × ${height}`,
    ...(error ? { error } : {}),
  };
}

/** Collects non-personal details from the current browser window. Safe outside the browser. */
export function collectFeedbackDetails(error?: string): FeedbackDetails {
  if (typeof window === "undefined") {
    return buildFeedbackDetails({
      path: "/",
      userAgent: "",
      viewport: { width: 0, height: 0 },
      error,
    });
  }
  return buildFeedbackDetails({
    path: window.location.pathname,
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    error,
  });
}

/** Plain text for display/copy (`includeVersion = true`) or the bug form's `details` field (`false`). */
export function formatFeedbackText(details: FeedbackDetails, includeVersion = true): string {
  const lines = [`Page: ${details.page}`];
  if (includeVersion) lines.push(`Version: ${details.version}`);
  lines.push(`Browser: ${details.browser}`, `Window: ${details.window}`);
  if (details.error) lines.push(`Error: ${details.error}`);
  return lines.join("\n");
}

/** Builds the pre-filled GitHub bug-report URL (version goes in the form's `version` field). */
export function buildBugReportUrl(details: FeedbackDetails): string {
  const params = new URLSearchParams({
    template: BUG_REPORT_TEMPLATE,
    version: details.version,
    details: formatFeedbackText(details, false),
  });
  return `${NEW_ISSUE_URL}?${params.toString()}`;
}
