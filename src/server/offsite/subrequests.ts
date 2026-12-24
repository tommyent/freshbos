/**
 * Keeps one off-site backup alarm run under the Worker's subrequest limit (#1369).
 *
 * Workers Free allows 50 external subrequests (`fetch()` calls) per invocation. R2 calls count
 * against a separate limit of 1,000, so only the destination's traffic matters here: the Google
 * Drive or S3-compatible API, the Google OAuth token endpoint and the DNS-over-HTTPS lookups that
 * check each host. The alarm that runs a backup also runs other steps that may fetch (an import
 * page, an email), so a backup run keeps to OFFSITE_SUBREQUEST_BUDGET and leaves the rest.
 *
 * The run counts every request it actually makes. Before each file copy, retention delete,
 * manifest read or prune delete it adds that step's worst case (below) and stops, to carry on at
 * the next alarm, when the total would pass the budget.
 *
 * What one step costs (worst case):
 *
 * | Step                           | Google Drive                                                | S3-compatible                   |
 * | ------------------------------ | ----------------------------------------------------------- | ------------------------------- |
 * | First request to a host        | + 2 DNS lookups (A and AAAA)                                | + 2 DNS lookups                 |
 * | Access token                   | 1 POST (+ 2 DNS for oauth2.googleapis.com), once a run      | none                            |
 * | Copy a file of c upload chunks | 2 per folder not yet seen this run (find + create), 1 find   | 1 PUT, or c + 2 when multipart  |
 * |                                | file, 1 start session, c chunk PUTs                         |                                 |
 * | List the backup folders        | 1 per folder level not yet seen + 1                         | 1                               |
 * | Delete an old backup folder    | 1                                                           | 1 list + its objects (2): 3     |
 * | Read a kept backup's manifest  | 1 find file + 1 GET (+ 1 per folder level not yet seen)     | 1                               |
 * | Prune a copied file            | 1 per folder level not yet seen + 1 find file + 1 DELETE    | 1                               |
 *
 * Drive also keeps DRIVE_RETRY_RESERVE free: an access token can be refused once mid-run (401),
 * which costs a new token (1 POST + 2 DNS) and the retried request.
 *
 * A file is at most 10 MiB (MAX_UPLOAD_BYTES), so with 8 MiB parts c is 1 or 2. A run that copies
 * FILES_PER_RUN small files whose folders it has already seen, on Drive, spends
 *   2 DNS for www.googleapis.com + 3 for the token = 5,
 *   10 files × (find + session + 1 chunk) = 30,
 * 35 in all, plus the 4 reserve = 39, under the budget of 40, which leaves 10 of Workers Free's 50
 * for the alarm's other steps. A run that also uploads the database, creates new folders or copies
 * bigger files stops sooner on the count; the finish (retention and pruning) runs in the same
 * invocation only when it fits, and otherwise at the next alarm.
 */
import type { Fetch } from "./s3-client";
import type { HostResolver } from "../webhooks/destination";

/** External subrequests one off-site backup run may make (Workers Free allows 50 per invocation). */
export const OFFSITE_SUBREQUEST_BUDGET = 40;
/** Files copied in one alarm run at most; the rest carry on at the next alarm. */
export const FILES_PER_RUN = 10;
/** Kept free on Google Drive for one refused access token: a new token (1 + 2 DNS) and the retry. */
export const DRIVE_RETRY_RESERVE = 4;
/** DNS-over-HTTPS lookups one host check makes (A and AAAA: see dohResolver). */
const DNS_LOOKUPS_PER_HOST = 2;
/** Encryption adds a header and a tag per 1 MiB chunk: well under this per MiB. */
const ENCRYPTION_OVERHEAD_PER_MIB = 64;

export type OffsiteProvider = "s3" | "google_drive";

export class SubrequestBudget {
  /** Requests made so far in this run. */
  used = 0;
  private readonly seenFolders = new Set<string>();

  constructor(
    readonly provider: OffsiteProvider,
    readonly limit = OFFSITE_SUBREQUEST_BUDGET,
  ) {}

  /** `fetchImpl`, counting each call. */
  countFetch(fetchImpl: Fetch): Fetch {
    return (input, init) => {
      this.used++;
      return fetchImpl(input, init);
    };
  }

  /** `resolve`, counting the DNS-over-HTTPS requests each lookup makes. */
  countResolve(resolve: HostResolver | undefined): HostResolver | undefined {
    if (!resolve) return undefined;
    return (host) => {
      this.used += DNS_LOOKUPS_PER_HOST;
      return resolve(host);
    };
  }

  /**
   * Whether a step costing `cost` fits. The first step of a run always may go ahead, so a run
   * always makes progress (one too big for the budget fails loudly rather than waiting forever).
   */
  allows(cost: number): boolean {
    if (this.used === 0) return true;
    const reserve = this.provider === "google_drive" ? DRIVE_RETRY_RESERVE : 0;
    return this.used + cost + reserve <= this.limit;
  }

  /**
   * Drive looks up (and for an upload, creates) each folder on a path once per run. Returns what the
   * folders of `key` not seen yet cost, and marks them seen. Free on S3, which has no folders.
   */
  folderCost(key: string, create: boolean): number {
    if (this.provider !== "google_drive") return 0;
    const parts = key.split("/").filter(Boolean);
    let cost = 0;
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join("/");
      if (this.seenFolders.has(folder)) continue;
      this.seenFolders.add(folder);
      cost += create ? 2 : 1;
    }
    return cost;
  }

  /** Worst case for copying a `size`-byte file to `key` in `partBytes` parts. */
  copyCost(key: string, size: number, partBytes: number): number {
    const encrypted = size + Math.ceil(size / (1024 * 1024) + 1) * ENCRYPTION_OVERHEAD_PER_MIB;
    const chunks = Math.max(1, Math.ceil(encrypted / partBytes));
    if (this.provider === "google_drive") return this.folderCost(key, true) + 2 + chunks;
    return chunks === 1 ? 1 : chunks + 2;
  }

  /** Worst case for listing the backup folders under `folder` (e.g. `prefix/backups/`). */
  listCost(folder: string): number {
    return this.folderCost(`${folder}x`, false) + 1;
  }

  /** Worst case for deleting one old backup folder. */
  deleteFolderCost(): number {
    return this.provider === "google_drive" ? 1 : 3;
  }

  /** Worst case for reading one object (a kept backup's manifest). */
  readCost(key: string): number {
    return this.provider === "google_drive" ? this.folderCost(key, false) + 2 : 1;
  }

  /** Worst case for deleting one object (a copied file no backup needs). */
  deleteCost(key: string): number {
    return this.provider === "google_drive" ? this.folderCost(key, false) + 2 : 1;
  }
}
