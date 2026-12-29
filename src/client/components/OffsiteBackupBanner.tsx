/**
 * The owner's warning when automatic billing waits for them after a restore
 * (src/server/backups/sending-log.ts), or the last good off-site backup is overdue (#911): older than its
 * schedule plus a margin (a day for daily backups), which also catches a backup that never ran.
 * Checked once per page load (each sign-in); the check itself tries the backup again. Server:
 * src/server/ops/offsite-backups.ts (`health`).
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CloudAlert, X } from "lucide-react";
import { apiGet } from "../lib/api";

type Health = {
  billingWaits?: boolean;
  stale: boolean;
  reconnectRequired?: boolean;
  lastSuccessAt: string | null;
  lastFailureMessage: string | null;
};

export function OffsiteBackupBanner({ role }: { role: string | undefined }) {
  const [hidden, setHidden] = useState(false);
  const { data } = useQuery({
    queryKey: ["backups-offsite-health"],
    queryFn: () => apiGet<Health>("/api/backups/offsite/health"),
    enabled: role === "owner",
    staleTime: Infinity,
    retry: false,
  });
  if (role !== "owner" || hidden) return null;
  if (!data?.billingWaits && !data?.stale && !data?.reconnectRequired) return null;
  const last = data.lastSuccessAt ? new Date(data.lastSuccessAt).toLocaleDateString() : null;
  return (
    <div className="update-banner" role="alert">
      <CloudAlert size={16} aria-hidden="true" />
      <span>
        {data.billingWaits ? (
          <>
            <strong>Automatic billing is waiting for you.</strong> A backup was restored, so nothing
            is sent or charged by itself. <Link to="/settings/backups">Turn it on in Backups</Link>
          </>
        ) : data.reconnectRequired ? (
          <>
            <strong>Google Drive backups need to be reconnected.</strong> Access expired or was
            revoked. <Link to="/settings/backups">Reconnect in Backups</Link>
          </>
        ) : (
          <>
            <strong>Your off-site backup is overdue.</strong>{" "}
            {last ? `The last good one was on ${last}.` : "None has finished yet."}{" "}
            {data.lastFailureMessage ? `Last error: ${data.lastFailureMessage} ` : ""}
            It's being tried again now. <Link to="/settings/backups">Check Backups</Link>
          </>
        )}
      </span>
      <button
        type="button"
        className="update-banner-close"
        aria-label="Dismiss"
        onClick={() => setHidden(true)}
      >
        <X size={14} />
      </button>
    </div>
  );
}
