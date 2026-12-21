import { useEffect, useMemo, useRef, useState } from "react";
import { Bug, Check, Copy, ExternalLink, Lightbulb } from "lucide-react";
import {
  FEATURE_REQUEST_URL,
  buildBugReportUrl,
  collectFeedbackDetails,
  formatFeedbackText,
} from "../lib/feedback";
import { Modal } from "./form-bits";

type CopyState = "idle" | "copied" | "failed";

/**
 * Self-contained feedback dialog: needs no app data, query client, toast provider or router, so it
 * still works from the error screen when the rest of the app is broken.
 */
export function FeedbackModal({ onClose, error }: { onClose: () => void; error?: string }) {
  const details = useMemo(() => collectFeedbackDetails(error), [error]);
  const text = useMemo(() => formatFeedbackText(details), [details]);
  const bugReportUrl = useMemo(() => buildBugReportUrl(details), [details]);
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState("copied");
    } catch {
      // Fallback for contexts where Clipboard API is unavailable or denied.
      const focused = document.activeElement;
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      } finally {
        area.remove();
        // Selecting the text area took focus out of the dialog, where Escape and Tab are handled.
        if (focused instanceof HTMLElement) focused.focus();
      }
      setCopyState(ok ? "copied" : "failed");
    }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopyState("idle"), 2500);
  };

  return (
    <Modal
      title="Send feedback"
      onClose={onClose}
      footer={
        <div className="feedback-footer">
          <div className="feedback-footer-status" role="status" aria-live="polite">
            {copyState === "copied"
              ? "Details copied."
              : copyState === "failed"
                ? "Couldn't copy automatically — select the text above."
                : ""}
          </div>
          <div className="feedback-footer-actions">
            <button type="button" className="btn" onClick={() => void handleCopy()}>
              {copyState === "copied" ? (
                <>
                  <Check size={15} aria-hidden="true" /> Copied
                </>
              ) : (
                <>
                  <Copy size={15} aria-hidden="true" /> Copy details
                </>
              )}
            </button>
            <button type="button" className="btn ghost" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      }
    >
      <p className="muted feedback-intro">
        This opens GitHub in a new tab. Nothing is sent from Freshbos.
      </p>

      <div className="feedback-choices">
        <a
          className="btn primary feedback-choice"
          href={bugReportUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Bug size={16} aria-hidden="true" />
          <span>Something's broken</span>
          <ExternalLink size={14} aria-hidden="true" className="feedback-choice-ext" />
        </a>
        <a
          className="btn feedback-choice"
          href={FEATURE_REQUEST_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Lightbulb size={16} aria-hidden="true" />
          <span>I have an idea</span>
          <ExternalLink size={14} aria-hidden="true" className="feedback-choice-ext" />
        </a>
      </div>

      <div className="feedback-details-box">
        <div className="feedback-details-label">Details included with a bug report</div>
        <dl className="feedback-details-list">
          <div>
            <dt>Page</dt>
            <dd>{details.page}</dd>
          </div>
          <div>
            <dt>Version</dt>
            <dd>{details.version}</dd>
          </div>
          <div>
            <dt>Browser</dt>
            <dd>{details.browser}</dd>
          </div>
          <div>
            <dt>Window</dt>
            <dd>{details.window}</dd>
          </div>
          {details.error ? (
            <div>
              <dt>Error</dt>
              <dd>{details.error}</dd>
            </div>
          ) : null}
        </dl>
      </div>

      <p className="muted feedback-note">
        Reports on GitHub are public. You can delete anything before you send it.
      </p>
      <p className="muted feedback-note">
        No GitHub account? Copy these details and send them to whoever looks after your Freshbos.
      </p>
    </Modal>
  );
}
