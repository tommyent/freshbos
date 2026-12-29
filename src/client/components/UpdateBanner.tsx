/**
 * "A new BosBooks release is out" banner for owners and admins (the people who can update).
 * The server checks GitHub at most every 12 hours (GET /api/system/update); dismissing hides
 * the banner until the next release. Update opens a panel with the two steps on GitHub (the Worker
 * holds no GitHub token: docs/updating.md), or the How to update page when the repository isn't known.
 *
 * Just after a deploy the server can still run the previous version (#1212): the banner then says the
 * update is finishing, and never offers the version that's already installed.
 */
import { useState } from "react";
import { ArrowUpCircle, ExternalLink, RefreshCw, ShieldAlert, X } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { APP_VERSION, compareVersions, versionSkew } from "../../shared/version";
import { useUpdateInfo } from "../lib/update-info";
import { Modal } from "./form-bits";
import { UpdateStepList } from "./UpdateSteps";

const DISMISS_KEY = "bosbooks:update-dismissed";

export function UpdateBanner({ role }: { role: string | undefined }) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const data = useUpdateInfo(role);
  const skew = versionSkew(APP_VERSION, data?.current.version);
  if (skew)
    return (
      <div className="update-banner" role="status">
        <RefreshCw size={16} aria-hidden="true" />
        {skew === "server-updating" ? (
          <span>
            <strong>
              {APP_NAME} {APP_VERSION}
            </strong>{" "}
            is installed and finishing its update. This can take up to 5 minutes. If it takes
            longer, reload the page.
          </span>
        ) : (
          <>
            <span>
              <strong>
                {APP_NAME} {data?.current.version}
              </strong>{" "}
              is installed. Reload the page to use it.
            </span>
            <button
              type="button"
              className="btn primary sm"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
          </>
        )}
      </div>
    );
  if (!data?.updateAvailable || !data.latest || dismissed === data.latest.version) return null;
  const latest = data.latest;
  const links = data.updateLinks;
  // The installed ones are in the banner of ./UpdateSteps.tsx.
  const coming = (data.steps ?? []).filter((s) => compareVersions(s.version, APP_VERSION) > 0);
  const dismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEY, latest.version);
    } catch {
      // private mode: dismiss for this page view only
    }
    setDismissed(latest.version);
  };
  return (
    <>
      <div
        className={data.security ? "update-banner update-banner-security" : "update-banner"}
        role="status"
      >
        {data.security ? (
          <ShieldAlert size={16} aria-hidden="true" />
        ) : (
          <ArrowUpCircle size={16} aria-hidden="true" />
        )}
        <span>
          {data.security ? <strong>Security update: </strong> : null}
          <strong>
            {APP_NAME} {latest.version}
          </strong>{" "}
          is ready.
        </span>
        {links ? (
          <button
            type="button"
            className="btn primary sm"
            aria-haspopup="dialog"
            onClick={() => setPanelOpen(true)}
          >
            Update
          </button>
        ) : data.howToUpdateUrl ? (
          <a
            className="btn primary sm"
            href={data.howToUpdateUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Update
          </a>
        ) : null}
        <a
          className="update-banner-quiet"
          href={latest.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          What&apos;s new
        </a>
        <button
          type="button"
          className="update-banner-close"
          onClick={dismiss}
          aria-label="Dismiss until the next release"
        >
          <X size={14} />
        </button>
      </div>
      {panelOpen && links ? (
        <Modal
          title={`Update ${APP_NAME}`}
          onClose={() => setPanelOpen(false)}
          footer={
            <>
              {/* For a copy deployed from the command line, where merging doesn't deploy. */}
              {data.howToUpdateUrl ? (
                <a
                  className="update-panel-help"
                  href={data.howToUpdateUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  How to update
                </a>
              ) : null}
              <button type="button" className="btn" onClick={() => setPanelOpen(false)}>
                Close
              </button>
            </>
          }
        >
          <p className="update-panel-versions">
            You have {data.current.version}. The new version is {latest.version}.
          </p>
          <ol className="update-steps">
            <li>
              <a className="btn" href={links.runWorkflow} target="_blank" rel="noopener noreferrer">
                Get the update ready <ExternalLink size={14} aria-hidden="true" />
              </a>
              <p>
                On GitHub, click <strong>Run workflow</strong>, then <strong>Run workflow</strong>{" "}
                again. It takes about a minute.
              </p>
            </li>
            <li>
              <a className="btn" href={links.pullRequest} target="_blank" rel="noopener noreferrer">
                Install it <ExternalLink size={14} aria-hidden="true" />
              </a>
              <p>
                Open the {APP_NAME} update, verify it comes from your repository&apos;s{" "}
                <code>freshbos-update</code> branch, and click the green{" "}
                <strong>Merge pull request</strong> button. Cloudflare installs it in a minute or
                two, and your data updates itself.
              </p>
              {links.compare ? (
                <p className="muted">
                  If GitHub Actions isn&apos;t allowed to open pull requests, open one from{" "}
                  <a href={links.compare} target="_blank" rel="noopener noreferrer">
                    your repository&apos;s update branch
                  </a>{" "}
                  instead.
                </p>
              ) : null}
            </li>
            {coming.length > 0 ? (
              <li>
                <strong>Do {coming.length === 1 ? "this" : "these"} by hand</strong>
                <p>{APP_NAME} can&apos;t do this part. It reminds you after the update.</p>
                <UpdateStepList steps={coming} />
              </li>
            ) : null}
          </ol>
          <p className="muted update-panel-note">
            You can undo an update that changed your data in Settings → Backups.
          </p>
        </Modal>
      ) : null}
    </>
  );
}
