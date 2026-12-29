/**
 * Settings → Backups: what a restore would lose, before the owner confirms it. Server:
 * src/server/backups/lost-records.ts.
 */
import { useQuery } from "@tanstack/react-query";
import { APP_NAME } from "../../shared/app-info";
import { apiGet, errorMessage } from "../lib/api";
import { defaultCurrency, money } from "../lib/format";
import { totalsByCurrency } from "./documents/locale";

/** src/server/backups/lost-records.ts */
export type LostRecord = {
  sourceId: string;
  change: "new" | "changed" | "deleted" | "restored";
  at: string;
  kind: string;
  name: string;
  date: string | null;
  amount: string | null;
  currency: string | null;
};

export function formatWhen(iso: string): string {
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

/** "12 invoices, $4,150.00", "1 expense, $24.00", ... and the changes to older records. */
export function lostInNumbers(lost: LostRecord[]): string[] {
  const count = (n: number, kind: string) => {
    const word = kind.startsWith("FreshBooks") ? kind : kind[0]!.toLowerCase() + kind.slice(1);
    return `${n} ${n === 1 || word === "other income" ? word : word.endsWith("y") ? `${word.slice(0, -1)}ies` : `${word}s`}`;
  };
  const made = lost.filter((r) => r.change === "new");
  const older = lost.length - made.length;
  return [
    ...[...new Set(made.map((r) => r.kind))].map((kind) => {
      const those = made.filter((r) => r.kind === kind);
      const totals = totalsByCurrency(
        those.filter((r) => r.amount !== null),
        (r) => r.currency ?? defaultCurrency(),
        (r) => Number(r.amount),
        defaultCurrency(),
      );
      return [count(those.length, kind), ...totals.map(([code, sum]) => money(sum, code))].join(
        ", ",
      );
    }),
    ...(older ? [`${older} ${older === 1 ? "change" : "changes"} to older records`] : []),
  ];
}

/** What going back loses, in numbers, and that clients aren't billed twice. */
export function WouldLose({
  since,
  file,
  foreign = false,
}: {
  /** The moment the books go back to (ISO 8601), once it's known. */
  since: string | null;
  /** It's a backup file. */
  file: boolean;
  /** The file isn't from these books. */
  foreign?: boolean;
}) {
  const { data, error } = useQuery({
    queryKey: ["backups-lost", since],
    enabled: since !== null && !foreign,
    queryFn: () =>
      apiGet<{ lost: LostRecord[] }>(`/api/backups/lost?since=${encodeURIComponent(since!)}`),
    gcTime: 0,
  });
  if (foreign)
    return (
      <div className="notice warn">
        <strong>This file isn't from these books.</strong> It's from another business or another
        install, and replaces everything in here. Nothing goes out to clients by itself until you
        turn it on.
      </div>
    );
  if (!since) return null;
  const numbers = data && lostInNumbers(data.lost);
  return (
    <>
      {error ? (
        <div className="notice warn">
          What you would lose couldn't be counted: {errorMessage(error, "try again later")}
        </div>
      ) : !numbers ? (
        <p className="muted" style={{ margin: 0 }}>
          Counting what was entered since then…
        </p>
      ) : numbers.length ? (
        <div>
          <strong style={{ color: "var(--danger-text)" }}>
            You would lose what was entered since {file ? formatWhen(since) : "then"}:
          </strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 20 }}>
            {numbers.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : (
        <p style={{ margin: 0 }}>Nothing was entered since {file ? formatWhen(since) : "then"}.</p>
      )}
      <div className="notice">
        <strong>Clients won't be billed twice.</strong> {APP_NAME} remembers the invoices, reminders
        and card charges that already went out.
        {file ? " After a file from another install, nothing goes out until you turn it on." : ""}
      </div>
    </>
  );
}
