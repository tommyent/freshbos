/**
 * Settings → Backups → Off-site backups (#911, #939): a copy of the books, and the uploaded files,
 * in storage the owner controls outside this Cloudflare account — either an S3-compatible bucket
 * (Cloudflare R2 in another account, Backblaze B2, AWS S3, Wasabi, MinIO) or Google Drive — daily
 * or weekly, encrypted with a passphrase only the owner knows.
 *
 * Saving and connecting/disconnecting Google Drive ask for the owner's password again: they decide
 * where a copy of the whole database goes.
 * Server: src/server/ops/offsite-backups.ts and src/server/offsite/.
 */
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudUpload, RefreshCw, RotateCcw } from "lucide-react";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { ApiError, apiGet, apiSend, errorMessage } from "../lib/api";
import { changedFields } from "../lib/changed-fields";
import { writeQueryData } from "../lib/query-cache";
import { DecimalInput } from "../components/decimal-input";
import { Modal } from "../components/form-bits";
import { useToast } from "../components/toast";
import { LoadError, Loading } from "../components/ui";
import { WouldLose } from "./what-a-restore-loses";

export const OFFSITE_KEY = ["backups-offsite"] as const;
const OFFSITE_LIST_KEY = ["backups-offsite-list"] as const;
const DOCS_URL = `${REPO_URL}/blob/main/docs/offsite-backups.md`;
const GOOGLE_DOCS_URL = `${DOCS_URL}#google-drive`;

type OffsiteProvider = "s3" | "google_drive";

type OffsiteRestoreStatus = {
  status: "running" | "completed" | "failed";
  folder: string | null;
  totalFiles: number;
  restoredFiles: number;
  missingFiles: number;
  failedFiles: number;
  bytesRestored: number;
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  lastError: string | null;
};

type OffsiteBackupItem = {
  folder: string;
  createdAt: string | null;
};

type OffsiteStatus = {
  config: {
    enabled: boolean;
    provider: OffsiteProvider;
    endpoint: string;
    region: string;
    bucket: string;
    pathPrefix: string;
    accessKeyId: string;
    secretAccessKeySet: boolean;
    googleRefreshTokenSet: boolean;
    googleFolderId: string;
    googleFolderName: string;
    googleAccountEmail: string;
    googleConnected: boolean;
    googleRefreshTokenReadable: boolean;
    googleNeedsReconnect: boolean;
    passphraseSet: boolean;
    secretAccessKeyReadable: boolean;
    passphraseReadable: boolean;
    schedule: "daily" | "weekly";
    keepCopies: number;
    updatedAt: string | null;
  } | null;
  configured: boolean;
  googleOAuthConfigured: boolean;
  googleRedirectUri: string;
  googleEncryptionReady: boolean;
  lastSuccess: {
    at: string;
    folder: string | null;
    bytes: number | null;
    files: number | null;
  } | null;
  lastFailure: {
    at: string;
    message: string | null;
    code: string | null;
    consecutive: number;
  } | null;
  running: { since: string | null; files: number } | null;
  nextRunAt: string | null;
  staleSince: string | null;
  restore: OffsiteRestoreStatus | null;
  minPassphraseLength: number;
};

type Form = {
  provider: OffsiteProvider;
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  pathPrefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  googleFolderName: string;
  passphrase: string;
  passphraseAgain: string;
  schedule: "daily" | "weekly";
  keepCopies: number;
};

/** Default folder prefix for a new S3/R2 destination. A saved destination keeps its own prefix. */
const DEFAULT_PATH_PREFIX = "bosbooks";

const EMPTY: Form = {
  provider: "s3",
  enabled: true,
  endpoint: "",
  region: "auto",
  bucket: "",
  pathPrefix: DEFAULT_PATH_PREFIX,
  accessKeyId: "",
  secretAccessKey: "",
  googleFolderName: "BosBooks Backups",
  passphrase: "",
  passphraseAgain: "",
  schedule: "daily",
  keepCopies: 14,
};

/** The form for the saved settings, without the secrets (the server never sends them). */
const formOf = (c: NonNullable<OffsiteStatus["config"]>): Form => ({
  ...EMPTY,
  provider: c.provider,
  enabled: c.enabled,
  endpoint: c.endpoint,
  region: c.region,
  bucket: c.bucket,
  pathPrefix: c.pathPrefix.replace(/\/$/, ""),
  accessKeyId: c.accessKeyId,
  googleFolderName: c.googleFolderName || "BosBooks Backups",
  schedule: c.schedule,
  keepCopies: c.keepCopies,
});

const destinationOf = (form: Form) =>
  form.provider === "google_drive"
    ? {
        provider: "google_drive" as const,
        pathPrefix: form.pathPrefix.trim(),
      }
    : {
        provider: "s3" as const,
        endpoint: form.endpoint.trim(),
        region: form.region.trim() || "auto",
        bucket: form.bucket.trim(),
        pathPrefix: form.pathPrefix.trim(),
        accessKeyId: form.accessKeyId.trim(),
        secretAccessKey: form.secretAccessKey,
      };

/** What a save sets. The destination is one value: a bucket goes with its endpoint and keys. */
const settingsOf = (form: Form) => ({
  destination: destinationOf(form),
  enabled: form.enabled,
  passphrase: form.passphrase,
  schedule: form.schedule,
  keepCopies: form.keepCopies,
});

/** The save replaces every setting: what wasn't changed on the form goes back as it is now. */
function configToSave(form: Form, opened: OffsiteStatus["config"], now: OffsiteStatus["config"]) {
  const { destination, ...rest } = {
    ...settingsOf(now ? formOf(now) : form),
    ...changedFields(settingsOf(opened ? formOf(opened) : EMPTY), settingsOf(form)),
  };
  return { ...destination, ...rest };
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}

function size(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function OffsiteBackupsSection({ twoFactorRequired }: { twoFactorRequired: boolean }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data, error, refetch } = useQuery({
    queryKey: OFFSITE_KEY,
    queryFn: () => apiGet<OffsiteStatus>("/api/backups/offsite"),
    // While a backup or file restore runs, check on it.
    refetchInterval: (q) =>
      q.state.data?.restore?.status === "running" ? 5_000 : q.state.data?.running ? 10_000 : false,
  });
  const canListBackups = Boolean(
    data?.config &&
    (data.config.provider === "google_drive"
      ? data.config.googleConnected &&
        data.config.googleRefreshTokenReadable &&
        !data.config.googleNeedsReconnect &&
        data.googleOAuthConfigured
      : data.config.endpoint &&
        data.config.bucket &&
        data.config.accessKeyId &&
        data.config.secretAccessKeySet &&
        data.config.secretAccessKeyReadable),
  );
  const backupsList = useQuery({
    queryKey: [...OFFSITE_LIST_KEY, data?.config?.updatedAt ?? null],
    queryFn: () => apiGet<{ backups: OffsiteBackupItem[] }>("/api/backups/offsite/list"),
    enabled: canListBackups,
  });
  const [form, setForm] = useState<Form>(EMPTY);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [googleAction, setGoogleAction] = useState<"connect" | "disconnect" | null>(null);
  const [googleNotice, setGoogleNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [running, setRunning] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<OffsiteBackupItem | null>(null);

  // Surface the result of the Google Drive OAuth callback redirect (?google=connected / ?google_error=...).
  useEffect(() => {
    const url = new URL(window.location.href);
    const connected = url.searchParams.get("google");
    const errMsg = url.searchParams.get("google_error");
    if (!connected && !errMsg) return;
    if (connected === "connected") {
      setGoogleNotice({
        ok: true,
        message:
          "Google Drive is connected. Choose a backup passphrase and save to turn on automatic backups.",
      });
      toast("Google Drive connected.", "success");
      void queryClient.invalidateQueries({ queryKey: OFFSITE_KEY });
      void queryClient.invalidateQueries({ queryKey: OFFSITE_LIST_KEY });
      void queryClient.invalidateQueries({ queryKey: ["backups-offsite-health"] });
    } else if (errMsg) {
      setGoogleNotice({ ok: false, message: errMsg });
    }
    url.searchParams.delete("google");
    url.searchParams.delete("google_error");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
  }, [queryClient, toast]);

  // Filled from the saved settings when they load or are saved (not at every refresh).
  const savedAt = data?.config?.updatedAt ?? null;
  useEffect(() => {
    const c = data?.config;
    if (!c) return;
    setForm({
      ...formOf(c),
      // Connecting Drive saves it as off until there's a passphrase: the first save turns it on.
      enabled:
        c.enabled || (c.provider === "google_drive" && c.googleConnected && !c.passphraseSet),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedAt]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  const switchProvider = (next: OffsiteProvider) => {
    setTestResult(null);
    setForm((f) => ({
      ...f,
      provider: next,
      pathPrefix:
        next === "google_drive" && f.pathPrefix === DEFAULT_PATH_PREFIX
          ? ""
          : next === "s3" && !f.pathPrefix
            ? DEFAULT_PATH_PREFIX
            : f.pathPrefix,
    }));
  };
  const minLength = data?.minPassphraseLength ?? 12;
  const passphraseProblem = form.passphrase
    ? form.passphrase.length < minLength
      ? `At least ${minLength} characters.`
      : form.passphrase !== form.passphraseAgain
        ? "The two passphrases don't match."
        : null
    : data?.config?.passphraseSet
      ? null
      : "Choose a passphrase.";
  const isGoogle = form.provider === "google_drive";
  const canSave = isGoogle
    ? Boolean(data?.config?.googleConnected && !passphraseProblem)
    : Boolean(
        form.endpoint.trim() &&
        form.bucket.trim() &&
        form.accessKeyId.trim() &&
        (form.secretAccessKey || data?.config?.secretAccessKeySet) &&
        !passphraseProblem,
      );

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await apiSend<{ connected: boolean; error: string | null }>(
        "/api/backups/offsite/test",
        "POST",
        destinationOf(form),
      );
      setTestResult(
        res.connected
          ? { ok: true, message: `Connected: ${APP_NAME} can write, list and delete there.` }
          : { ok: false, message: res.error ?? "Couldn't connect." },
      );
    } catch (err) {
      setTestResult({ ok: false, message: errorMessage(err, "Couldn't test the connection.") });
    } finally {
      setTesting(false);
    }
  };

  const backUpNow = async () => {
    setRunning(true);
    try {
      await writeQueryData(
        queryClient,
        OFFSITE_KEY,
        await apiSend("/api/backups/offsite/run", "POST"),
      );
      toast("Backing up now. This page shows when it's done.", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't start the backup."), "error");
    } finally {
      setRunning(false);
    }
  };

  const c = data?.config;
  return (
    <section
      className="card"
      style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
    >
      <h2 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
        <CloudUpload size={16} /> Off-site backups
      </h2>
      <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
        A copy of this business's books and uploaded files, made automatically in storage you
        control outside this Cloudflare account: Google Drive, Cloudflare R2 in another account,
        Backblaze B2, AWS S3 or any S3-compatible bucket. Everything is encrypted with your backup
        passphrase before it leaves, so the storage provider can't read it.{" "}
        <a className="text-link" href={DOCS_URL} target="_blank" rel="noopener noreferrer">
          How to set it up and restore
        </a>
      </p>
      {error && data ? (
        <div className="notice warn" role="alert">
          {errorMessage(error, "Couldn't load off-site backups.")}
        </div>
      ) : null}
      {googleNotice ? (
        <div className={googleNotice.ok ? "notice" : "notice warn"} role="status">
          {googleNotice.message}
        </div>
      ) : null}

      {data?.restore ? <RestoreProgressBanner restore={data.restore} /> : null}

      {c?.googleNeedsReconnect ? (
        <div className="notice warn" role="alert" style={{ display: "grid", gap: 8 }}>
          <div>
            <strong>Google Drive needs to be reconnected.</strong> Access expired or was revoked, so
            scheduled backups can't upload until you sign in with Google again.
          </div>
          {data?.googleOAuthConfigured ? (
            <div>
              <button
                type="button"
                className="btn btn-secondary sm"
                onClick={() => setGoogleAction("connect")}
              >
                Reconnect Google Drive
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {!data ? (
        error ? (
          <LoadError what="off-site backups" onRetry={() => void refetch()} />
        ) : (
          <Loading />
        )
      ) : c ? (
        <div
          style={{
            display: "grid",
            gap: 4,
            padding: 12,
            border: "1px solid var(--border)",
            borderRadius: 8,
            fontSize: 13.5,
          }}
        >
          <div>
            <strong>Destination: </strong>
            {c.provider === "google_drive"
              ? `Google Drive${c.googleFolderName ? ` (${c.googleFolderName})` : ""}${c.googleAccountEmail ? ` · ${c.googleAccountEmail}` : ""}`
              : c.bucket
                ? `S3-compatible (${c.bucket})`
                : "Not configured"}
          </div>
          <div>
            <strong>Last backup: </strong>
            {data.lastSuccess
              ? `${when(data.lastSuccess.at)}${data.lastSuccess.bytes !== null ? ` · ${size(data.lastSuccess.bytes)} uploaded` : ""}${data.lastSuccess.files ? ` · ${data.lastSuccess.files} new files` : ""}`
              : "none yet"}
          </div>
          {data.running ? (
            <div className="muted">
              Backing up now{data.running.files ? ` (${data.running.files} files copied)` : ""}…
            </div>
          ) : null}
          {data.lastFailure && (!data.lastSuccess || data.lastFailure.at > data.lastSuccess.at) ? (
            <div style={{ color: "var(--danger-text)" }}>
              <strong>Last attempt failed</strong> ({when(data.lastFailure.at)}):{" "}
              {data.lastFailure.message}
            </div>
          ) : null}
          {data.staleSince ? (
            <div style={{ color: "var(--amber)" }}>
              The last good backup is older than the schedule allows. It's being tried again.
            </div>
          ) : null}
          {c.enabled && data.nextRunAt && !data.running ? (
            <div className="muted">Next backup: {when(data.nextRunAt)}</div>
          ) : null}
          {!c.enabled ? <div className="muted">Off-site backups are off.</div> : null}
          {c.provider === "s3" && !c.secretAccessKeyReadable ? (
            <div style={{ color: "var(--danger-text)" }}>
              The saved secret access key can't be read (was SETTINGS_ENCRYPTION_KEY changed?).
              Enter it again and save.
            </div>
          ) : null}
          {c.provider === "google_drive" && !c.googleRefreshTokenReadable ? (
            <div style={{ color: "var(--danger-text)" }}>
              The saved Google Drive connection can't be read (was SETTINGS_ENCRYPTION_KEY
              changed?). Reconnect Google Drive.
            </div>
          ) : null}
          {!c.passphraseReadable ? (
            <div style={{ color: "var(--danger-text)" }}>
              The saved passphrase can't be read (was SETTINGS_ENCRYPTION_KEY changed?). Enter it
              again and save.
            </div>
          ) : null}
          {c.enabled && data.configured ? (
            <div style={{ marginTop: 6 }}>
              <button
                type="button"
                className="btn btn-secondary sm"
                disabled={running || Boolean(data.running)}
                onClick={() => void backUpNow()}
              >
                Back up now
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="notice">
          Off-site backups aren't set up. Nothing is copied off-site yet.
        </div>
      )}

      {/* Hidden until the settings load: empty, it would say S3, or that Drive isn't connected. */}
      <div
        className="offsite-provider-group"
        style={{ display: data ? undefined : "none" }}
        role="radiogroup"
        aria-label="Backup destination"
      >
        <button
          type="button"
          role="radio"
          aria-checked={!isGoogle}
          className={!isGoogle ? "btn primary sm" : "btn btn-secondary sm"}
          onClick={() => switchProvider("s3")}
        >
          S3-compatible bucket
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={isGoogle}
          className={isGoogle ? "btn primary sm" : "btn btn-secondary sm"}
          onClick={() => switchProvider("google_drive")}
        >
          Google Drive
        </button>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) setConfirming(true);
        }}
        style={{ display: data ? "grid" : "none", gap: 10, fontSize: 13.5 }}
      >
        {isGoogle ? (
          <div style={{ display: "grid", gap: 10 }}>
            {data && !data.googleOAuthConfigured ? (
              <div className="notice" style={{ display: "grid", gap: 6, fontSize: 13 }}>
                <div>
                  <strong>Google Drive OAuth isn't set up on this install yet.</strong>
                </div>
                <div>
                  Create a Google Cloud OAuth 2.0 Web client with the <code>drive.file</code> scope,
                  add this authorized redirect URI:
                </div>
                <div>
                  <code style={{ wordBreak: "break-all" }}>{data.googleRedirectUri}</code>
                </div>
                <div>
                  Then set the <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code>{" "}
                  secrets on your Worker and reload this page.{" "}
                  <a
                    className="text-link"
                    href={GOOGLE_DOCS_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Step-by-step setup guide
                  </a>
                </div>
              </div>
            ) : data && !data.googleEncryptionReady ? (
              <div className="notice warn" role="alert">
                Set <code>SETTINGS_ENCRYPTION_KEY</code> before connecting Google Drive: the refresh
                token is only stored encrypted.
              </div>
            ) : c?.googleConnected ? (
              <div
                style={{
                  display: "grid",
                  gap: 8,
                  padding: 12,
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                }}
              >
                <div>
                  <strong>Connected to Google Drive</strong>
                  {c.googleAccountEmail ? ` (${c.googleAccountEmail})` : ""}
                </div>
                <div className="muted" style={{ fontSize: 13 }}>
                  Backup folder: <strong>{c.googleFolderName || "BosBooks Backups"}</strong> —{" "}
                  {APP_NAME} only sees the folder and encrypted backup files it creates (
                  <code>drive.file</code> scope).
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                  <button
                    type="button"
                    className="btn btn-secondary sm"
                    disabled={testing || !c.googleRefreshTokenReadable}
                    onClick={() => void test()}
                  >
                    {testing ? "Testing…" : "Test connection"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary sm"
                    onClick={() => setGoogleAction("connect")}
                  >
                    Reconnect Google Drive
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary sm"
                    onClick={() => setGoogleAction("disconnect")}
                  >
                    Disconnect
                  </button>
                  {testResult ? (
                    <span
                      role="status"
                      style={{
                        color: testResult.ok
                          ? "var(--success-text, inherit)"
                          : "var(--danger-text)",
                      }}
                    >
                      {testResult.message}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : (
              <div
                style={{
                  display: "grid",
                  gap: 10,
                  padding: 12,
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                }}
              >
                <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                  Sign in with Google to create a private backup folder in your Google Drive.{" "}
                  {APP_NAME} requests only the <code>drive.file</code> scope, so it can't read any
                  other files in your Drive.
                </p>
                <label style={{ display: "grid", gap: 4, maxWidth: 320 }}>
                  <span>Google Drive folder name</span>
                  <input
                    className="input"
                    placeholder="BosBooks Backups"
                    value={form.googleFolderName}
                    onChange={(e) => set("googleFolderName", e.target.value)}
                  />
                </label>
                <div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setGoogleAction("connect")}
                  >
                    Connect Google Drive
                  </button>
                </div>
              </div>
            )}
            {c?.googleConnected ? (
              <label style={{ display: "grid", gap: 4, maxWidth: 320 }}>
                <span>Subfolder inside {c.googleFolderName || "BosBooks Backups"} (optional)</span>
                <input
                  className="input"
                  placeholder="(none)"
                  value={form.pathPrefix}
                  onChange={(e) => set("pathPrefix", e.target.value)}
                />
              </label>
            ) : null}
          </div>
        ) : (
          <>
            <label style={{ display: "grid", gap: 4 }}>
              <span>Endpoint</span>
              <input
                className="input"
                placeholder="https://<account id>.r2.cloudflarestorage.com"
                value={form.endpoint}
                onChange={(e) => set("endpoint", e.target.value)}
              />
            </label>
            <div
              style={{
                display: "grid",
                gap: 10,
                gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              }}
            >
              <label style={{ display: "grid", gap: 4 }}>
                <span>Bucket</span>
                <input
                  className="input"
                  value={form.bucket}
                  onChange={(e) => set("bucket", e.target.value)}
                />
              </label>
              <label style={{ display: "grid", gap: 4 }}>
                <span>Region</span>
                <input
                  className="input"
                  placeholder="auto"
                  value={form.region}
                  onChange={(e) => set("region", e.target.value)}
                />
              </label>
              <label style={{ display: "grid", gap: 4 }}>
                <span>Folder in the bucket</span>
                <input
                  className="input"
                  placeholder={DEFAULT_PATH_PREFIX}
                  value={form.pathPrefix}
                  onChange={(e) => set("pathPrefix", e.target.value)}
                />
              </label>
            </div>
            <div
              style={{
                display: "grid",
                gap: 10,
                gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
              }}
            >
              <label style={{ display: "grid", gap: 4 }}>
                <span>Access key ID</span>
                <input
                  className="input"
                  autoComplete="off"
                  value={form.accessKeyId}
                  onChange={(e) => set("accessKeyId", e.target.value)}
                />
              </label>
              <label style={{ display: "grid", gap: 4 }}>
                <span>Secret access key</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  placeholder={c?.secretAccessKeySet ? "Saved (leave blank to keep it)" : ""}
                  value={form.secretAccessKey}
                  onChange={(e) => set("secretAccessKey", e.target.value)}
                />
              </label>
            </div>
            <div>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={
                  testing ||
                  !form.endpoint.trim() ||
                  !form.bucket.trim() ||
                  !form.accessKeyId.trim() ||
                  !(form.secretAccessKey || c?.secretAccessKeySet)
                }
                onClick={() => void test()}
              >
                {testing ? "Testing…" : "Test connection"}
              </button>
              {testResult ? (
                <span
                  role="status"
                  style={{
                    marginLeft: 10,
                    color: testResult.ok ? "var(--success-text, inherit)" : "var(--danger-text)",
                  }}
                >
                  {testResult.message}
                </span>
              ) : null}
            </div>
          </>
        )}

        <div
          style={{
            display: "grid",
            gap: 10,
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          }}
        >
          <label style={{ display: "grid", gap: 4 }}>
            <span>{c?.passphraseSet ? "New backup passphrase" : "Backup passphrase"}</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              placeholder={
                c?.passphraseSet ? "Saved (leave blank to keep it)" : `${minLength}+ characters`
              }
              value={form.passphrase}
              onChange={(e) => set("passphrase", e.target.value)}
            />
          </label>
          <label style={{ display: "grid", gap: 4 }}>
            <span>Passphrase again</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              value={form.passphraseAgain}
              onChange={(e) => set("passphraseAgain", e.target.value)}
            />
          </label>
        </div>
        <p style={{ margin: 0, fontSize: 13, color: "var(--amber)" }}>
          Write the passphrase down somewhere other than {APP_NAME}. Without it, nobody can restore
          the off-site copies: not you, and not {APP_NAME}. Changing it applies to new copies only;
          older ones still need the old passphrase.
        </p>
        {form.passphrase && passphraseProblem ? (
          <span style={{ fontSize: 12.5, color: "var(--danger-text)" }}>{passphraseProblem}</span>
        ) : null}

        <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "end" }}>
          <label style={{ display: "grid", gap: 4 }}>
            <span>How often</span>
            <select
              className="input"
              value={form.schedule}
              onChange={(e) => set("schedule", e.target.value as Form["schedule"])}
            >
              <option value="daily">Every day</option>
              <option value="weekly">Every week</option>
            </select>
          </label>
          <label style={{ display: "grid", gap: 4 }}>
            <span>Copies to keep</span>
            <DecimalInput
              className="input"
              maxDecimals={0}
              maxIntegerDigits={3}
              value={form.keepCopies}
              onValueChange={(n) =>
                set("keepCopies", Math.max(1, Math.min(365, Math.round(n) || 1)))
              }
              style={{ width: 100 }}
            />
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center", paddingBottom: 8 }}>
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => set("enabled", e.target.checked)}
            />
            <span>Back up automatically</span>
          </label>
        </div>
        <div>
          <button type="submit" className="btn primary" disabled={!canSave}>
            Save off-site backups
          </button>
        </div>
      </form>

      {canListBackups ? (
        <div
          style={{
            display: "grid",
            gap: 10,
            paddingTop: 12,
            borderTop: "1px solid var(--border)",
            fontSize: 13.5,
          }}
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <div>
              <strong>
                {c?.provider === "google_drive"
                  ? "Copies in Google Drive"
                  : "Copies in this bucket"}
              </strong>
              <p className="muted" style={{ margin: "2px 0 0", fontSize: 12.5 }}>
                Restore any off-site copy directly from here, without the command line.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary sm"
              disabled={backupsList.isFetching}
              onClick={() => void backupsList.refetch()}
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              <RefreshCw size={13} /> {backupsList.isFetching ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          {backupsList.error ? (
            <div className="notice warn" role="alert">
              {errorMessage(backupsList.error, "Couldn't list off-site backups.")}
            </div>
          ) : backupsList.isLoading ? (
            <p className="muted" style={{ margin: 0 }}>
              Loading backups from storage…
            </p>
          ) : (backupsList.data?.backups.length ?? 0) === 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              {c?.provider === "google_drive"
                ? "No off-site backups found in Google Drive yet."
                : "No off-site backups found in this bucket yet."}
            </p>
          ) : (
            <div style={{ display: "grid", gap: 8 }}>
              {backupsList.data!.backups.map((b) => (
                <div
                  key={b.folder}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    padding: "10px 12px",
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                  }}
                >
                  <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                    <strong>{b.createdAt ? when(b.createdAt) : b.folder}</strong>
                    <span className="muted" style={{ fontSize: 12.5, wordBreak: "break-all" }}>
                      {b.folder}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={data?.restore?.status === "running"}
                    onClick={() => setRestoreTarget(b)}
                    style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                  >
                    <RotateCcw size={13} /> Restore
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {confirming ? (
        <SaveDialog
          twoFactorRequired={twoFactorRequired}
          configFor={(now) => configToSave(form, data?.config ?? null, now)}
          onClose={() => setConfirming(false)}
          onSaved={(status) => {
            queryClient.setQueryData(OFFSITE_KEY, status);
            void queryClient.invalidateQueries({ queryKey: ["backups-offsite-health"] });
            void queryClient.invalidateQueries({ queryKey: OFFSITE_LIST_KEY });
            setConfirming(false);
            toast(
              form.enabled ? "Saved. The first backup starts in a moment." : "Saved.",
              "success",
            );
          }}
        />
      ) : null}

      {googleAction ? (
        <GoogleAuthDialog
          mode={googleAction}
          folderName={form.googleFolderName}
          twoFactorRequired={twoFactorRequired}
          onClose={() => setGoogleAction(null)}
          onDisconnected={(status) => {
            queryClient.setQueryData(OFFSITE_KEY, status);
            void queryClient.invalidateQueries({ queryKey: ["backups-offsite-health"] });
            void queryClient.invalidateQueries({ queryKey: OFFSITE_LIST_KEY });
            setGoogleAction(null);
            setTestResult(null);
            toast("Google Drive disconnected.", "success");
          }}
        />
      ) : null}

      {restoreTarget ? (
        <RestoreOffsiteDialog
          backup={restoreTarget}
          twoFactorRequired={twoFactorRequired}
          onClose={() => setRestoreTarget(null)}
        />
      ) : null}
    </section>
  );
}

function RestoreProgressBanner({ restore }: { restore: OffsiteRestoreStatus }) {
  const handled = restore.restoredFiles + restore.missingFiles + restore.failedFiles;
  if (restore.status === "running") {
    return (
      <div className="notice" role="status" style={{ fontSize: 13.5 }}>
        <strong>
          Restoring files{restore.folder ? ` (${restore.folder})` : ""}: {handled} /{" "}
          {restore.totalFiles}
        </strong>
        {restore.bytesRestored > 0 ? ` · ${size(restore.bytesRestored)} copied` : ""}
        {restore.missingFiles > 0 ? ` · ${restore.missingFiles} missing` : ""}
        {restore.failedFiles > 0 ? ` · ${restore.failedFiles} failed` : ""}
      </div>
    );
  }
  if (restore.status === "failed") {
    return (
      <div className="notice warn" role="alert" style={{ fontSize: 13.5 }}>
        <strong>File restore failed</strong>
        {restore.folder ? ` (${restore.folder})` : ""}:{" "}
        {restore.lastError ??
          `${restore.failedFiles} of ${restore.totalFiles} files couldn't be copied.`}
      </div>
    );
  }
  if (restore.totalFiles === 0) return null;
  const extras = [
    restore.bytesRestored > 0 ? size(restore.bytesRestored) : "",
    restore.missingFiles > 0 ? `${restore.missingFiles} missing in storage` : "",
    restore.failedFiles > 0 ? `${restore.failedFiles} failed` : "",
  ].filter(Boolean);
  return (
    <div
      className={restore.failedFiles > 0 || restore.missingFiles > 0 ? "notice warn" : "notice"}
      role="status"
      style={{ fontSize: 13.5 }}
    >
      Restored {restore.restoredFiles} of {restore.totalFiles} files
      {restore.folder ? ` from ${restore.folder}` : ""}
      {extras.length ? ` (${extras.join(" · ")})` : ""}.
    </div>
  );
}

function RestoreOffsiteDialog({
  backup,
  twoFactorRequired,
  onClose,
}: {
  backup: OffsiteBackupItem;
  twoFactorRequired: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const [passphrase, setPassphrase] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(twoFactorRequired);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await apiSend<{ rows: number; queuedFiles: number }>(
        "/api/backups/offsite/restore",
        "POST",
        {
          folder: backup.folder,
          passphrase,
          password,
          ...(needsCode && code ? { code: code.trim() } : {}),
        },
      );
      toast(
        result.queuedFiles > 0
          ? `Restored ${result.rows} rows (${result.queuedFiles} files restoring in the background). Sign in again.`
          : `Restored ${result.rows} rows. Sign in again.`,
        "success",
      );
      window.setTimeout(() => window.location.assign("/settings/backups"), 1500);
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(errorMessage(err, "Couldn't restore the backup."));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Restore from off-site backup"
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="offsite-restore-confirm"
            className="btn primary"
            disabled={
              busy || !understood || !passphrase || !password || (needsCode && !code.trim())
            }
          >
            {busy ? "Restoring…" : "Restore backup"}
          </button>
        </>
      }
    >
      <form
        id="offsite-restore-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        <p style={{ margin: 0, color: "var(--danger-text)" }}>
          Every record of this business is replaced with{" "}
          <strong>{backup.createdAt ? when(backup.createdAt) : backup.folder}</strong> (
          <code>{backup.folder}</code>). People who sign in to this business only are signed out and
          get their passwords, two-factor and access tokens from the backup; anyone who also belongs
          to another business keeps their sign-in as it is. Your off-site backup settings stay as
          they are, and uploaded files are copied back in the background. You can undo it
          afterwards.
        </p>
        <WouldLose since={backup.createdAt} file />
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
          <input
            type="checkbox"
            checked={understood}
            onChange={(e) => setUnderstood(e.target.checked)}
            disabled={busy}
          />
          <span>I understand this replaces the data in {APP_NAME}.</span>
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Backup passphrase</span>
          <input
            className="input"
            type="password"
            autoComplete="off"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            disabled={busy}
          />
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Your password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
        </label>
        {needsCode ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Code from your authenticator app, or a backup code</span>
            <input
              className="input"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
            />
          </label>
        ) : null}
        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

function SaveDialog({
  twoFactorRequired,
  configFor,
  onClose,
  onSaved,
}: {
  twoFactorRequired: boolean;
  /** What to save over the settings as they are now. */
  configFor: (now: OffsiteStatus["config"]) => Record<string, unknown>;
  onClose: () => void;
  onSaved: (status: OffsiteStatus) => void;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(twoFactorRequired);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const now = await apiGet<OffsiteStatus>("/api/backups/offsite");
      onSaved(
        await apiSend<OffsiteStatus>("/api/backups/offsite", "PUT", {
          password,
          ...(needsCode && code ? { code: code.trim() } : {}),
          config: configFor(now.config),
        }),
      );
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(errorMessage(err, "Couldn't save."));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Save off-site backups"
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="offsite-confirm"
            className="btn primary"
            disabled={busy || !password || (needsCode && !code.trim())}
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <form
        id="offsite-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        <p style={{ margin: 0 }}>
          Off-site backups send a copy of all of this business's books to this destination. Confirm
          it's you.
        </p>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Your password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
        </label>
        {needsCode ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Code from your authenticator app, or a backup code</span>
            <input
              className="input"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
            />
          </label>
        ) : null}
        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

function GoogleAuthDialog({
  mode,
  folderName,
  twoFactorRequired,
  onClose,
  onDisconnected,
}: {
  mode: "connect" | "disconnect";
  folderName: string;
  twoFactorRequired: boolean;
  onClose: () => void;
  onDisconnected: (status: OffsiteStatus) => void;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(twoFactorRequired);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const auth = {
        password,
        ...(needsCode && code ? { code: code.trim() } : {}),
      };
      if (mode === "connect") {
        const res = await apiSend<{ authorizeUrl: string }>(
          "/api/backups/offsite/google/connect",
          "POST",
          {
            ...auth,
            folderName: folderName.trim() || "BosBooks Backups",
          },
        );
        window.location.assign(res.authorizeUrl);
      } else {
        const status = await apiSend<OffsiteStatus>(
          "/api/backups/offsite/google/disconnect",
          "POST",
          auth,
        );
        onDisconnected(status);
      }
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(
        errorMessage(
          err,
          mode === "connect"
            ? "Couldn't start Google sign-in."
            : "Couldn't disconnect Google Drive.",
        ),
      );
      setBusy(false);
    }
  };

  return (
    <Modal
      title={mode === "connect" ? "Connect Google Drive" : "Disconnect Google Drive"}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="offsite-google-confirm"
            className="btn primary"
            disabled={busy || !password || (needsCode && !code.trim())}
          >
            {busy
              ? mode === "connect"
                ? "Continuing…"
                : "Disconnecting…"
              : mode === "connect"
                ? "Continue to Google"
                : "Disconnect"}
          </button>
        </>
      }
    >
      <form
        id="offsite-google-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        <p style={{ margin: 0 }}>
          {mode === "connect"
            ? "Connecting Google Drive lets this business upload encrypted backups to your Google Drive. Confirm it's you before continuing to Google."
            : "Disconnecting removes the saved Google Drive token and pauses automatic Google Drive backups. Existing copies already in Google Drive are not deleted."}
        </p>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Your password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
        </label>
        {needsCode ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Code from your authenticator app, or a backup code</span>
            <input
              className="input"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
            />
          </label>
        ) : null}
        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
