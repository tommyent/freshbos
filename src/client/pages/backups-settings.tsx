/**
 * Settings → Backups (`/settings/backups`), for the owner only.
 *
 * - Go back: undo the last update, undo the last restore, or any date and time in the last 30 days
 *   (Cloudflare point-in-time recovery). Afterwards, the list of what was entered since.
 * - Download backup: this business's database as database.sql (the same file as `pnpm run backup`).
 * - Restore from backup: upload a database.sql; it replaces every record of this business.
 * - Off-site backups (#911): scheduled, encrypted copies in an S3-compatible bucket
 *   (./offsite-backups-section.tsx).
 *
 * Each asks for the owner's password again (and the two-factor code when it's on). Server:
 * src/server/ops/backups.ts. Files in R2 aren't in the backup file (docs/deploy-cloudflare.md).
 */
import { useRef, useState } from "react";
import { tabUrl } from "../lib/tab-business";
import type { FormEvent, ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Download, History, RotateCcw, Upload } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { parseBackupSql, restoreBackup } from "../../scripts/lib/backup-file";
import { ApiError, apiGet, apiSend, errorMessage } from "../lib/api";
import { exportCsv } from "../lib/csv";
import { formatDate, money } from "../lib/format";
import { Loading } from "../components/ui";
import { Modal } from "../components/form-bits";
import { useToast } from "../components/toast";
import { useSession } from "../lib/session";
import { OffsiteBackupsSection } from "./offsite-backups-section";
import { SettingsPageFrame } from "./settings/settings-nav";
import { formatWhen, WouldLose } from "./what-a-restore-loses";
import type { LostRecord } from "./what-a-restore-loses";

type RestorePoint = {
  id: number;
  kind: "update" | "before_restore" | "undo";
  schemaFrom: number | null;
  schemaTo: number | null;
  appVersion: string | null;
  note: string | null;
  createdAt: string;
  restorable: boolean;
};

type BackupsStatus = {
  pitrAvailable: boolean;
  momentWindow?: { earliest: string };
  restorePoints: RestorePoint[];
  undoPointId: number | null;
  updatePointId: number | null;
  lastRestore: { at: string; restoredTo: string; lost: LostRecord[]; more: boolean } | null;
  books: string | null;
  billingWaits: boolean;
  twoFactorRequired: boolean;
  appVersion: string;
  docsUrl: string;
};

const STATUS_KEY = ["backups-status"] as const;

const CHANGE = { new: "", changed: ", changed", deleted: ", deleted", restored: ", brought back" };

const describeLost = (r: LostRecord) => `${r.kind}${CHANGE[r.change]}`;

/** `Date` as the value of an `<input type="datetime-local">` (local time, to the minute). */
function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** What the confirmation dialog is for. */
type Pending =
  | { kind: "restorePoint"; point: RestorePoint }
  | { kind: "moment"; at: string }
  | { kind: "download" }
  /** `chosenAt` tells one file from the next: in a query key every File is `{}`. */
  | { kind: "upload"; file: File; chosenAt: number };

export function BackupsSettingsPage() {
  const session = useSession();
  const isOwner = session.state?.permissions.role === "owner";
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => apiGet<BackupsStatus>("/api/backups"),
    enabled: isOwner,
  });
  const [pending, setPending] = useState<Pending | null>(null);
  const [moment, setMoment] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const description =
    "Go back to earlier books, and keep a copy of this business's books somewhere safe.";

  if (!isOwner) {
    return (
      <SettingsPageFrame section="backups" title="Backups" description={description}>
        <div className="card pad">Only the account owner can back up and restore {APP_NAME}.</div>
      </SettingsPageFrame>
    );
  }
  if (isLoading)
    return (
      <SettingsPageFrame section="backups" title="Backups" description={description}>
        <Loading />
      </SettingsPageFrame>
    );

  const pointOf = (id: number | null | undefined) => data?.restorePoints.find((p) => p.id === id);
  const undoPoint = pointOf(data?.undoPointId);
  const updatePoint = pointOf(data?.updatePointId);
  const momentDate = moment ? new Date(moment) : null;
  const earliest = data?.momentWindow ? new Date(data.momentWindow.earliest) : null;
  const momentProblem = !momentDate
    ? null
    : Number.isNaN(momentDate.getTime())
      ? "Pick a date and time."
      : momentDate.getTime() > Date.now()
        ? "Pick a moment in the past."
        : earliest && momentDate.getTime() < earliest.getTime() + 5 * 60 * 1000
          ? "Cloudflare keeps 30 days of history: pick a later moment."
          : null;
  const docsUrl = data?.docsUrl;

  return (
    <SettingsPageFrame section="backups" title="Backups" description={description}>
      {error ? (
        <div className="notice warn" role="alert">
          {errorMessage(error, "Couldn't load backups.")}
        </div>
      ) : null}

      {data?.billingWaits ? <BillingWaits onDone={refetch} /> : null}
      {data?.lastRestore ? <LostList {...data.lastRestore} onDone={refetch} /> : null}

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <h2 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <History size={16} /> Go back to earlier books
        </h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Puts this business's books back to how they were, up to 30 days ago. What was entered
          since is lost: you see how much before you decide, and get a list of it afterwards. You
          can undo it.
        </p>
        {data && !data.pitrAvailable ? (
          <div className="notice warn">
            Going back needs Cloudflare's point-in-time recovery. It isn't available in local
            development.
          </div>
        ) : null}
        {data?.pitrAvailable ? (
          <div style={{ display: "grid", gap: 8 }}>
            {undoPoint ? (
              <GoBack
                title="Undo the last restore"
                text={`To right before it, ${formatWhen(undoPoint.createdAt)}.`}
              >
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setPending({ kind: "restorePoint", point: undoPoint })}
                >
                  <RotateCcw size={14} /> Undo the last restore
                </button>
              </GoBack>
            ) : null}
            {updatePoint ? (
              <GoBack
                title="Undo the last update"
                text={`To right before the update to ${APP_NAME} ${updatePoint.appVersion}, ${formatWhen(updatePoint.createdAt)}. Roll the Worker back to the version before it first (Cloudflare dashboard → your Worker → Deployments), or the update runs again.`}
              >
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setPending({ kind: "restorePoint", point: updatePoint })}
                >
                  <RotateCcw size={14} /> Undo the last update
                </button>
              </GoBack>
            ) : null}
            <GoBack
              title="Restore to a moment"
              text="Any date and time in the last 30 days, for example just before records were deleted or imported by mistake."
            >
              <input
                className="input"
                type="datetime-local"
                aria-label="Date and time to restore to"
                value={moment}
                min={
                  earliest ? toLocalInput(new Date(earliest.getTime() + 5 * 60 * 1000)) : undefined
                }
                max={toLocalInput(new Date())}
                onChange={(e) => setMoment(e.target.value)}
                style={{ width: "auto" }}
              />
              <button
                type="button"
                className="btn btn-secondary"
                disabled={!momentDate || Boolean(momentProblem)}
                onClick={() =>
                  momentDate && setPending({ kind: "moment", at: momentDate.toISOString() })
                }
              >
                Restore to this moment
              </button>
              {momentProblem ? (
                <span style={{ fontSize: 12.5, color: "var(--danger-text)" }}>{momentProblem}</span>
              ) : null}
            </GoBack>
          </div>
        ) : null}
      </section>

      <OffsiteBackupsSection twoFactorRequired={data?.twoFactorRequired ?? false} />

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <h2 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <Download size={16} /> Download backup
        </h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          This business's books as one file (<code>database.sql</code>), the same as{" "}
          <code>pnpm run backup</code> makes. It holds password hashes, bank connection credentials
          and the secrets saved in Settings: keep it somewhere private.
        </p>
        <R2Note docsUrl={docsUrl} />
        <div>
          <button
            type="button"
            className="btn primary"
            onClick={() => setPending({ kind: "download" })}
          >
            <Download size={14} /> Download backup
          </button>
        </div>
      </section>

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <h2 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <Upload size={16} /> Restore from backup
        </h2>
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Replaces <strong>every</strong> record of this business with the backup's. People who sign
          in to this business only are signed out and get their passwords, two-factor and access
          tokens back from the backup; anyone who also belongs to another business keeps their
          sign-in as it is. You can undo it above. The backup must come from this version of{" "}
          {APP_NAME} or an older one.
        </p>
        <R2Note docsUrl={docsUrl} />
        <input
          ref={fileRef}
          type="file"
          accept=".sql,application/sql,text/plain"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) setPending({ kind: "upload", file, chosenAt: Date.now() });
          }}
        />
        <div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => fileRef.current?.click()}
          >
            <Upload size={14} /> Choose a backup file…
          </button>
        </div>
      </section>

      {pending ? (
        <ConfirmDialog
          pending={pending}
          books={data?.books ?? null}
          twoFactorRequired={data?.twoFactorRequired ?? false}
          onClose={() => setPending(null)}
          onDone={() => {
            setPending(null);
            void refetch();
          }}
        />
      ) : null}
    </SettingsPageFrame>
  );
}

function R2Note({ docsUrl }: { docsUrl: string | undefined }) {
  return (
    <p style={{ margin: 0, fontSize: 13, color: "var(--amber)" }}>
      Uploaded files kept in your R2 bucket (receipts, attachments, logos) aren't in this file
      (off-site backups and <code>pnpm run backup</code> copy them).{" "}
      {docsUrl ? (
        <a className="text-link" href={docsUrl} target="_blank" rel="noopener noreferrer">
          How to back them up
        </a>
      ) : null}
    </p>
  );
}

function GoBack({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <div
      style={{
        display: "grid",
        gap: 8,
        padding: "12px",
        border: "1px solid var(--border)",
        borderRadius: 8,
      }}
    >
      <strong>{title}</strong>
      <span className="muted" style={{ fontSize: 12.5 }}>
        {text}
      </span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        {children}
      </div>
    </div>
  );
}

/** Sends `path`, then `onDone`. */
function usePost(path: string, onDone: () => unknown) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const post = async () => {
    setBusy(true);
    try {
      await apiSend(path, "POST", {});
      await onDone();
    } catch (err) {
      toast(errorMessage(err, "That didn't work."), "error");
    } finally {
      setBusy(false);
    }
  };
  return { busy, post };
}

/** A backup from elsewhere was restored: nobody here knows what went out after it was made. */
function BillingWaits({ onDone }: { onDone: () => unknown }) {
  const qc = useQueryClient();
  const { busy, post } = usePost("/api/backups/start-billing", async () => {
    await onDone();
    await qc.invalidateQueries({ queryKey: ["backups-offsite-health"] });
  });
  return (
    <section className="notice warn" style={{ display: "grid", gap: 10, fontSize: 13.5 }}>
      <span>
        <strong>Automatic billing is waiting for you.</strong> {APP_NAME} can't tell which invoices,
        reminders and card charges went out after this backup was made, so nothing goes out by
        itself. Before you turn it on, enter the payments you got since, and stop {APP_NAME} where
        these books were before. What came due until now isn't sent or charged any more; the next
        ones are.
      </span>
      <div>
        <button type="button" className="btn primary" onClick={post} disabled={busy}>
          Turn on automatic billing
        </button>
      </div>
    </section>
  );
}

const SHOWN = 10;

/** What the last restore took away, for the owner to enter again. */

function LostList({
  restoredTo,
  lost,
  more,
  onDone,
}: {
  restoredTo: string;
  lost: LostRecord[];
  /** There was more than the books keep. */
  more: boolean;
  onDone: () => unknown;
}) {
  const [showAll, setShowAll] = useState(false);
  const { busy, post } = usePost("/api/backups/list-done", onDone);
  const shown = showAll ? lost : lost.slice(0, SHOWN);
  return (
    <section
      className="card"
      style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
    >
      <h2 style={{ margin: 0, fontSize: 16 }}>
        What was entered since {formatDate(toLocalInput(new Date(restoredTo)))}
      </h2>
      <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
        The books went back to about {formatWhen(restoredTo)}, so these aren't in them any more.
        Enter again what you need. Clients aren't sent or charged again what already went out.
        {more ? " There was more: these are the newest." : ""}
      </p>
      <div style={{ overflowX: "auto" }}>
        <table className="table" style={{ width: "100%" }}>
          <tbody>
            {shown.map((r) => (
              <tr key={`${r.kind} ${r.sourceId} ${r.at}`}>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>
                  {formatDate(r.date ?? toLocalInput(new Date(r.at)))}
                </td>
                <td>{describeLost(r)}</td>
                <td>{r.name}</td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  {r.amount === null ? "" : money(r.amount, r.currency ?? undefined)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {lost.length > shown.length ? (
          <button type="button" className="btn btn-secondary" onClick={() => setShowAll(true)}>
            Show all {lost.length}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() =>
            exportCsv(
              `entered-since-${restoredTo.slice(0, 10)}`,
              lost.map((r) => ({
                Date: r.date ?? r.at.slice(0, 10),
                What: describeLost(r),
                Name: r.name,
                Amount: r.amount ?? "",
                Currency: r.currency ?? "",
              })),
            )
          }
        >
          <Download size={14} /> Download
        </button>
        <button type="button" className="btn btn-secondary" onClick={post} disabled={busy}>
          <Check size={14} /> Done with this list
        </button>
      </div>
    </section>
  );
}

/** The newest thing in a backup file (ISO): the moment its books are from. */
function newestIn(tables: ReturnType<typeof parseBackupSql>["tables"]): string | null {
  const at = tables.find((t) => t.name === "app_events")?.rows.map((r) => String(r.received_at));
  return at?.length ? at.reduce((a, b) => (b > a ? b : a)) : null;
}

/** Whose books a backup file says it has. Older files don't say. */
const booksIn = (tables: ReturnType<typeof parseBackupSql>["tables"]) =>
  tables.find((t) => t.name === "app_meta")?.rows.find((r) => r.key === "books_of")?.value;

/** Asks for the password (and two-factor code), then does what `pending` says. */
function ConfirmDialog({
  pending,
  books,
  twoFactorRequired,
  onClose,
  onDone,
}: {
  pending: Pending;
  /** Whose books these are. */
  books: string | null;
  twoFactorRequired: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(twoFactorRequired);
  const [understood, setUnderstood] = useState(pending.kind === "download");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const auth = () => ({ password, ...(needsCode && code ? { code: code.trim() } : {}) });

  const file = useQuery({
    queryKey: ["backup-file", pending],
    enabled: pending.kind === "upload",
    queryFn: async () => parseBackupSql(await (pending as { file: File }).file.text()),
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
  });
  const backTo =
    pending.kind === "moment"
      ? pending.at
      : pending.kind === "restorePoint"
        ? pending.point.createdAt
        : file.data
          ? newestIn(file.data.tables)
          : null;
  const undo = pending.kind === "restorePoint" && pending.point.kind !== "update";
  const from = file.data && booksIn(file.data.tables);

  const title =
    pending.kind === "download"
      ? "Download backup"
      : pending.kind === "upload"
        ? "Restore from backup"
        : pending.kind === "moment"
          ? "Restore to this moment"
          : undo
            ? "Undo the last restore"
            : "Undo the last update";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (pending.kind === "moment") {
        await apiSend("/api/backups/restore-moment", "POST", { at: pending.at, ...auth() });
        toast("Restored. Reloading…", "success");
        window.setTimeout(() => window.location.reload(), 1500);
        return;
      }
      if (pending.kind === "restorePoint") {
        await apiSend("/api/backups/restore-points/restore", "POST", {
          id: pending.point.id,
          ...auth(),
        });
        toast("Restored. Reloading…", "success");
        window.setTimeout(() => window.location.reload(), 1500);
        return;
      }
      const { grant } = await apiSend<{ grant: string }>("/api/backups/authorize", "POST", {
        purpose: pending.kind === "download" ? "download" : "restore",
        ...auth(),
      });
      if (pending.kind === "download") {
        // A plain navigation: the browser streams the file to disk.
        window.location.href = tabUrl(`/api/backups/download?grant=${encodeURIComponent(grant)}`);
        toast("Your backup is downloading.", "success");
        onDone();
        return;
      }
      setProgress("Reading the file…");
      const { data: parsed, error: unreadable } = file.data ? file : await file.refetch();
      if (!parsed) throw unreadable;
      const result = await restoreBackup(
        parsed,
        (body) => apiSend("/api/backups/restore", "POST", { grant, restore: body }),
        (rows, total) => setProgress(`Uploading… ${rows} of ${total} rows`),
      );
      toast(`Restored ${result.rows} rows. Sign in again.`, "success");
      window.setTimeout(() => window.location.assign("/settings/backups"), 1500);
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(errorMessage(err, "That didn't work."));
      setProgress(null);
      setBusy(false);
    }
  };

  return (
    <Modal
      title={title}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="backup-confirm"
            className="btn primary"
            disabled={busy || !password || !understood || (needsCode && !code.trim())}
          >
            {busy ? "Working…" : title}
          </button>
        </>
      }
    >
      <form
        id="backup-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        {pending.kind === "restorePoint" || pending.kind === "moment" ? (
          <p style={{ margin: 0 }}>
            This business's books go back to {pending.kind === "moment" ? "about " : ""}
            <strong>{formatWhen(backTo!)}</strong>. You can undo it afterwards. {APP_NAME} restarts;
            you may need to sign in again.
            {pending.kind === "moment"
              ? ` Cloudflare can go back a few minutes further: the list you get afterwards has what was entered then too. If ${APP_NAME} was updated since, the update runs again on the restored data.`
              : undo
                ? ""
                : " Roll the Worker back to the version before the update first, or the update runs again."}
          </p>
        ) : null}
        {pending.kind === "upload" ? (
          <p style={{ margin: 0, color: "var(--danger-text)" }}>
            Every record of this business is replaced with the contents of{" "}
            <strong>{pending.file.name}</strong>. People who sign in to this business only are
            signed out and get their passwords, two-factor and access tokens from the backup; anyone
            who also belongs to another business keeps their sign-in as it is. You can undo it
            afterwards.
          </p>
        ) : null}
        {pending.kind !== "download" ? (
          <WouldLose
            since={backTo}
            file={pending.kind === "upload"}
            foreign={Boolean(from && from !== books)}
          />
        ) : null}
        {pending.kind !== "download" ? (
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <input
              type="checkbox"
              checked={understood}
              onChange={(e) => setUnderstood(e.target.checked)}
            />
            <span>I understand this replaces the data in {APP_NAME}.</span>
          </label>
        ) : null}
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
        {progress ? (
          <p className="muted" style={{ margin: 0 }}>
            {progress}
          </p>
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
