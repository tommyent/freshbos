import { and, eq, sql } from "drizzle-orm";
import type { createDatabase } from "../../db/client";
import { businessSettings, businesses, memberships, permissions, users } from "../../db/schema";
import {
  ALL_CAPABILITY_KEYS,
  ALL_MODULE_KEYS,
  NOT_INVITED_KEY,
  ROLE_DEFINITIONS,
  parseRoleName,
} from "../../shared/roles";
import type { CapabilityKey, ModuleKey, RoleName } from "../../shared/roles";
import {
  defaultClientAccess,
  intersectClientAccess,
  normalizeClientAccess,
  restrictsClients,
} from "../../shared/client-access";
import { readSettings } from "../settings-store";
import { checkedHourlyRate } from "../../shared/money";
import type { ClientAccess } from "../../shared/client-access";

export type AppDatabase = ReturnType<typeof createDatabase>["db"];

export {
  ALL_CAPABILITY_KEYS,
  ALL_MODULE_KEYS,
  type CapabilityKey,
  type ModuleKey,
  ROLE_DEFINITIONS,
  type RoleName,
  parseRoleName,
  type RolePermissionSet,
} from "../../shared/roles";

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The role a stored value stands for; anything unrecognised is treated as an employee. */
export function normalizeRoleName(input: unknown): RoleName {
  return parseRoleName(input) ?? "employee";
}

/** Reads the session token from the `bosbooks_session` cookie (or the older `freshbos_session`) or an `Authorization: Bearer` header. */
export function parseSessionTokenFromHeaders(headers: {
  authorization?: string | undefined;
  cookie?: string | undefined;
}): string | null {
  if (headers.authorization) {
    const auth = headers.authorization.trim();
    if (auth.toLowerCase().startsWith("bearer ")) {
      const token = auth.slice(7).trim();
      if (token) return token;
    }
  }
  if (headers.cookie) {
    const match =
      headers.cookie.match(/(?:^|;\s*)bosbooks_session=([^;]+)/) ??
      headers.cookie.match(/(?:^|;\s*)freshbos_session=([^;]+)/);
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1].trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export interface ResolvedPermissions {
  role: RoleName;
  roleLabel: string;
  level: number;
  description: string;
  modules: Record<ModuleKey, boolean>;
  capabilities: Record<CapabilityKey, boolean>;
  // Top-level convenience flags for backwards compatibility
  canManageMultipleBusinesses: boolean;
  canCreateBusiness: boolean;
  canInviteTeamMembers: boolean;
  canEditTeamRoles: boolean;
  canDeleteTeamMembers: boolean;
  canManageBilling: boolean;
  canManageBankConnections: boolean;
  canViewAllReports: boolean;
  canPostJournalEntries: boolean;
  canApproveTimeAndExpenses: boolean;
  canViewAllTimeEntries: boolean;
  canCreateInvoices: boolean;
  canDeleteRecords: boolean;
}

export type CustomPermissions = {
  modules?: Partial<Record<ModuleKey, boolean>>;
  capabilities?: Partial<Record<CapabilityKey, boolean>>;
};

/**
 * Normalises custom permission overrides to `{ modules, capabilities }` with boolean values only.
 * Anything else (notably `level`) is dropped: the level always comes from the role.
 * When `ceiling` is given, grants the editor does not hold themselves are dropped.
 */
export function sanitizeCustomPermissions(
  input: unknown,
  ceiling?: ResolvedPermissions | null,
): CustomPermissions | null {
  if (!isRecord(input)) return null;
  const modulesSrc = isRecord(input.modules) ? input.modules : input;
  const capsSrc = isRecord(input.capabilities) ? input.capabilities : input;
  const modules: Partial<Record<ModuleKey, boolean>> = {};
  const capabilities: Partial<Record<CapabilityKey, boolean>> = {};
  for (const k of ALL_MODULE_KEYS) {
    if (typeof modulesSrc[k] !== "boolean") continue;
    if (modulesSrc[k] && ceiling && !ceiling.modules[k]) continue;
    modules[k] = modulesSrc[k];
  }
  for (const k of ALL_CAPABILITY_KEYS) {
    if (typeof capsSrc[k] !== "boolean") continue;
    if (capsSrc[k] && ceiling && !ceiling.capabilities[k]) continue;
    capabilities[k] = capsSrc[k];
  }
  if (Object.keys(modules).length === 0 && Object.keys(capabilities).length === 0) return null;
  return { modules, capabilities };
}

export function resolveMemberPermissions(
  roleInput: unknown,
  customOverrides?: unknown,
): ResolvedPermissions {
  const role = normalizeRoleName(roleInput);
  const base = ROLE_DEFINITIONS[role];
  const modules: Record<ModuleKey, boolean> = { ...base.modules };
  const capabilities: Record<CapabilityKey, boolean> = { ...base.capabilities };

  const custom = sanitizeCustomPermissions(customOverrides);
  if (custom) {
    for (const [k, v] of Object.entries(custom.modules ?? {})) modules[k as ModuleKey] = Boolean(v);
    for (const [k, v] of Object.entries(custom.capabilities ?? {}))
      capabilities[k as CapabilityKey] = Boolean(v);
  }

  // Owners always keep full access so they can never lock themselves out.
  if (role === "owner") {
    for (const k of ALL_MODULE_KEYS) modules[k] = true;
    for (const k of ALL_CAPABILITY_KEYS) capabilities[k] = true;
  }

  return {
    role,
    roleLabel: base.label,
    // The level is always derived from the role. Custom overrides can never raise it.
    level: base.level,
    description: base.description,
    modules,
    capabilities,
    ...capabilities,
  };
}

export interface TeamMemberRecord {
  sourceId: string;
  userSourceId: string;
  membershipId: number | null;
  businessSourceId: string;
  username: string;
  firstName: string;
  lastName: string;
  fullName: string;
  email: string;
  phone: string;
  /** Home address (FreshBooks: team member profile → Home Address), free text. */
  address: string;
  jobTitle: string;
  role: RoleName;
  roleLabel: string;
  level: number;
  billableRate: number;
  /**
   * What the member costs per hour (FreshBooks: Cost Rate, "how much you pay your team members"),
   * subtracted as labour cost in Project Profitability (#560). Only owners and admins see it.
   */
  costRate: number;
  /** Hours a week the member can work (FreshBooks: Capacity), for Team Utilization (#560). */
  capacityHours: number;
  currencyCode: string;
  status: "Active" | "Invited" | "Suspended" | "Archived" | "Deleted";
  visibilityState: number;
  active: boolean;
  assignedProjectIds: string[];
  /** Team → member → Client Access (src/shared/client-access.ts). Owners always see every client. */
  clientAccess: ClientAccess;
  permissions: ResolvedPermissions;
  customPermissions: CustomPermissions | null;
  lastLoginAt: string | null;
  hasPassword: boolean;
}

/** The single business this install manages (first configured business), or null on a fresh install. */
export function getPrimaryBusiness(
  db: AppDatabase,
): { sourceId: string; accountId: string | null; name: string | null } | null {
  const bs = db.select().from(businessSettings).get();
  if (bs?.businessSourceId) {
    const biz = db
      .select()
      .from(businesses)
      .where(eq(businesses.sourceId, bs.businessSourceId))
      .get();
    return {
      sourceId: bs.businessSourceId,
      accountId: biz?.accountId ?? null,
      name: bs.companyName ?? biz?.name ?? null,
    };
  }
  const biz = db.select().from(businesses).get();
  if (biz)
    return { sourceId: biz.sourceId, accountId: biz.accountId ?? null, name: biz.name ?? null };
  return null;
}

function statusFrom(vis: number, rawStatus: string): TeamMemberRecord["status"] {
  const s = rawStatus.toLowerCase();
  if (vis === 2 || s === "deleted") return "Deleted";
  if (vis === 1 || s === "archived") return "Archived";
  if (s === "suspended" || s === "deactivated") return "Suspended";
  if (s === "invited") return "Invited";
  return "Active";
}

function slugUsername(email: string): string {
  return (email.split("@")[0] ?? "").toLowerCase().replaceAll(/[^a-z0-9._-]/g, "");
}

type UserRow = typeof users.$inferSelect;
type MembershipRow = typeof memberships.$inferSelect;
type PermissionRow = typeof permissions.$inferSelect;

function buildMemberRecord(
  linkedUser: UserRow | undefined,
  m: MembershipRow | null,
  permRows: PermissionRow[],
  fallbackBusinessSourceId: string,
): TeamMemberRecord {
  const mRaw = isRecord(m?.rawJson) ? m!.rawJson : {};
  const uRaw = isRecord(linkedUser?.rawJson) ? linkedUser!.rawJson : {};
  const userSourceId = linkedUser?.sourceId ?? m?.userSourceId ?? "";
  const sourceId = m ? String(mRaw.sourceId ?? mRaw.id ?? `mem-${m.id}`) : `team-${userSourceId}`;

  const firstName = String(
    linkedUser?.firstName ?? mRaw.firstName ?? mRaw.first_name ?? uRaw.first_name ?? "",
  );
  const lastName = String(
    linkedUser?.lastName ?? mRaw.lastName ?? mRaw.last_name ?? uRaw.last_name ?? "",
  );
  const email = String(linkedUser?.email ?? mRaw.email ?? uRaw.email ?? "");
  const fullName =
    [firstName, lastName].filter(Boolean).join(" ") || String(mRaw.name ?? "") || email;
  const username = String(uRaw.username ?? mRaw.username ?? slugUsername(email));
  const role = normalizeRoleName(m?.role ?? mRaw.role ?? uRaw.role ?? "employee");

  const permRow = permRows.find(
    (p) => p.key === `member:${sourceId}` || p.key === `user:${userSourceId}`,
  );
  const customOverrides = sanitizeCustomPermissions(
    isRecord(permRow?.valueJson)
      ? permRow!.valueJson
      : (mRaw.customPermissions ?? uRaw.customPermissions ?? null),
  );
  const resolvedPerms = resolveMemberPermissions(role, customOverrides);
  const vis =
    Number(
      mRaw.visibilityState ??
        mRaw.vis_state ??
        uRaw.visibilityState ??
        uRaw.vis_state ??
        (m && m.active === false ? 1 : 0),
    ) || 0;
  const status = statusFrom(vis, String(mRaw.status ?? uRaw.status ?? ""));

  return {
    sourceId,
    userSourceId,
    membershipId: m?.id ?? null,
    businessSourceId: m?.businessSourceId || fallbackBusinessSourceId,
    username,
    firstName,
    lastName,
    fullName,
    email,
    phone: String(uRaw.phone ?? mRaw.phone ?? ""),
    address: String(uRaw.address ?? mRaw.address ?? ""),
    jobTitle: String(mRaw.jobTitle ?? mRaw.job_title ?? uRaw.jobTitle ?? resolvedPerms.roleLabel),
    role,
    roleLabel: resolvedPerms.roleLabel,
    level: resolvedPerms.level,
    billableRate: Number(mRaw.billableRate ?? mRaw.rate ?? uRaw.billableRate ?? 0) || 0,
    costRate: Number(mRaw.costRate ?? uRaw.costRate ?? 0) || 0,
    capacityHours: Number(mRaw.capacityHours ?? uRaw.capacityHours ?? 0) || 0,
    currencyCode: String(mRaw.currencyCode ?? ""),
    status,
    visibilityState: vis,
    active: status === "Active" || status === "Invited",
    assignedProjectIds: Array.isArray(mRaw.assignedProjectIds)
      ? mRaw.assignedProjectIds.map(String)
      : Array.isArray(uRaw.assignedProjectIds)
        ? uRaw.assignedProjectIds.map(String)
        : [],
    clientAccess:
      role === "owner"
        ? normalizeClientAccess(null)
        : normalizeClientAccess(mRaw.clientAccess ?? uRaw.clientAccess),
    permissions: resolvedPerms,
    customPermissions: customOverrides,
    lastLoginAt: typeof uRaw.lastLoginAt === "string" ? uRaw.lastLoginAt : null,
    hasPassword: uRaw.hasPassword === true,
  };
}

export function listTeamMembers(db: AppDatabase): TeamMemberRecord[] {
  const businessSourceId = getPrimaryBusiness(db)?.sourceId ?? "";
  const allUsers = db.select().from(users).all();
  const allMemberships = db.select().from(memberships).all();
  const allPerms = db.select().from(permissions).all();

  const userById = new Map(allUsers.map((u) => [u.sourceId, u]));
  const results = new Map<string, TeamMemberRecord>();

  for (const m of allMemberships) {
    const linkedUser = userById.get(m.userSourceId);
    if (!linkedUser) continue;
    const rec = buildMemberRecord(linkedUser, m, allPerms, businessSourceId);
    // Prefer the membership for the primary business when a user has several.
    if (!results.has(rec.userSourceId) || m.businessSourceId === businessSourceId) {
      results.set(rec.userSourceId, rec);
    }
  }

  for (const u of allUsers) {
    if (results.has(u.sourceId)) continue;
    const uRaw = isRecord(u.rawJson) ? u.rawJson : {};
    if (uRaw.deleted === true || uRaw.vis_state === 2) continue;
    results.set(u.sourceId, buildMemberRecord(u, null, allPerms, businessSourceId));
  }

  return Array.from(results.values()).sort(
    (a, b) => b.level - a.level || a.fullName.localeCompare(b.fullName),
  );
}

/** Looks a single member up by user id with indexed queries (used on every authenticated request). */
export function getTeamMemberByUserId(
  db: AppDatabase,
  userSourceId: string,
): TeamMemberRecord | null {
  const user = db.select().from(users).where(eq(users.sourceId, userSourceId)).get();
  if (!user) return null;
  const businessSourceId = getPrimaryBusiness(db)?.sourceId ?? "";
  const mems = db
    .select()
    .from(memberships)
    .where(eq(memberships.userSourceId, userSourceId))
    .all();
  const m = mems.find((row) => row.businessSourceId === businessSourceId) ?? mems[0] ?? null;
  const permRows = db
    .select()
    .from(permissions)
    .all()
    .filter((p) => p.key.startsWith("member:") || p.key.startsWith("user:"));
  return buildMemberRecord(user, m, permRows, businessSourceId);
}

/**
 * Finds a member by user id, membership id, username or email (case-insensitive). An id always wins
 * over a username or email, whatever order the team sorts in: a username is chosen by its member,
 * so it must never pick out someone else.
 */
export function findTeamMemberByIdentifier(
  db: AppDatabase,
  identifier: string,
): { member: TeamMemberRecord; userRow: typeof users.$inferSelect } | null {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return null;
  const members = listTeamMembers(db);
  const matchedMember =
    members.find((m) => m.userSourceId.toLowerCase() === clean) ??
    members.find((m) => m.sourceId.toLowerCase() === clean) ??
    members.find((m) => m.username.toLowerCase() === clean) ??
    members.find((m) => Boolean(m.email) && m.email.toLowerCase() === clean);
  return withUserRow(db, matchedMember);
}

/** The member with exactly this user id (no username or email matching): every write uses it. */
function findTeamMemberByUserId(
  db: AppDatabase,
  userSourceId: string,
): { member: TeamMemberRecord; userRow: typeof users.$inferSelect } | null {
  return withUserRow(
    db,
    listTeamMembers(db).find((m) => m.userSourceId === userSourceId),
  );
}

function withUserRow(
  db: AppDatabase,
  matchedMember: TeamMemberRecord | undefined,
): { member: TeamMemberRecord; userRow: typeof users.$inferSelect } | null {
  if (!matchedMember) return null;
  const userRow = db
    .select()
    .from(users)
    .where(eq(users.sourceId, matchedMember.userSourceId))
    .get();
  if (!userRow) return null;
  return { member: matchedMember, userRow };
}

/**
 * A username someone picks (My Account, or a new member's) can't be another member's username, or
 * anyone's user or membership id: team lookups take ids too (findTeamMemberByIdentifier).
 */
function assertUsernameAvailable(
  db: AppDatabase,
  username: string,
  ownUserSourceId: string | null,
): void {
  const taken = (value: string | null | undefined) => (value ?? "").toLowerCase() === username;
  for (const m of listTeamMembers(db)) {
    if (m.userSourceId !== ownUserSourceId && (taken(m.userSourceId) || taken(m.sourceId)))
      throw new TeamMemberError("That username is not available");
    if (m.userSourceId !== ownUserSourceId && taken(m.username))
      throw new TeamMemberError("Another team member already uses that username");
  }
  const user = db
    .select({ sourceId: users.sourceId })
    .from(users)
    .where(sql`lower(${users.sourceId}) = ${username}`)
    .get();
  if (user && user.sourceId !== ownUserSourceId)
    throw new TeamMemberError("That username is not available");
}

/** Finds the account for a login identifier: email or username only, case-insensitive. */
export function findLoginMember(db: AppDatabase, identifier: string): TeamMemberRecord | null {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return null;
  const members = listTeamMembers(db);
  const byEmail = members.filter((m) => m.email && m.email.toLowerCase() === clean);
  if (byEmail.length) return single(byEmail);
  return single(members.filter((m) => m.username && m.username.toLowerCase() === clean));
}

/**
 * One member, or null when there are none or it's ambiguous. An import can leave a password-less
 * copy of a member (same email as the owner, say); prefer the one that can actually sign in, and
 * still refuse to guess when several can.
 */
function single(matches: TeamMemberRecord[]): TeamMemberRecord | null {
  if (matches.length === 1) return matches[0];
  const withPassword = matches.filter((m) => m.hasPassword);
  return withPassword.length === 1 ? withPassword[0] : null;
}

export function countActiveOwners(db: AppDatabase): number {
  return listTeamMembers(db).filter((m) => m.role === "owner" && m.status === "Active").length;
}

/**
 * True when `member` is an active owner and no other active owner exists. Invited (never signed in),
 * suspended or archived owners can always be removed: they aren't what keeps the business reachable.
 */
export function isLastActiveOwner(
  db: AppDatabase,
  member: Pick<TeamMemberRecord, "role" | "status">,
): boolean {
  return member.role === "owner" && member.status === "Active" && countActiveOwners(db) <= 1;
}

export {
  BLOCKED_GENERIC_RESOURCES,
  checkApiEndpointPermission,
  type PermissionCheck,
} from "../../shared/api-permissions";

// ---------------------------------------------------------------------------
// Team member writes
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

export function isValidEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && EMAIL_RE.test(value.trim());
}

function cleanString(value: unknown, max = 200): string {
  return String(value ?? "")
    .trim()
    .slice(0, max);
}

/**
 * A team-member change the caller got wrong (bad email, duplicate, last owner). Its message is
 * safe to show; ops turn it into a 4xx. Any other error from these functions is unexpected and
 * goes through errorToResult (logged, "Internal server error" in production).
 */
export class TeamMemberError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400,
  ) {
    super(message);
    this.name = "TeamMemberError";
  }
}

/**
 * Creates a team member. New members have no password: they set one through a single-use invite link.
 * Owners are created only through first-run setup or `createOwnerAccount`.
 */
export function createTeamMemberRecord(
  db: AppDatabase,
  body: Record<string, any>,
  options: {
    status?: "Active" | "Invited";
    allowOwner?: boolean;
    ceiling?: ResolvedPermissions | null;
    /** The person's id when they already have a login (another business, #290): one login, one id. */
    userSourceId?: string;
    /**
     * The inviter's own Client Access when it's limited: an invite that leaves Client Access to the
     * team default gets the default within this, when it's accepted (no one grants more than they see).
     */
    clientAccessCap?: ClientAccess | null;
  } = {},
): TeamMemberRecord {
  const email = cleanString(body.email, 254).toLowerCase();
  if (!isValidEmail(email)) throw new TeamMemberError("A valid email address is required");
  const firstName = cleanString(body.firstName ?? body.first_name, 100);
  const lastName = cleanString(body.lastName ?? body.last_name, 100);
  if (!firstName) throw new TeamMemberError("First name is required");

  const existing = listTeamMembers(db).find((m) => m.email.toLowerCase() === email);
  if (existing) throw new TeamMemberError("A team member with that email already exists");

  const chosenUsername = cleanString(body.username, 64)
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]/g, "");
  if (chosenUsername) assertUsernameAvailable(db, chosenUsername, null);
  const username = chosenUsername || slugUsername(email);
  let role = normalizeRoleName(body.role ?? body.type ?? "employee");
  if (role === "owner" && !options.allowOwner) role = "admin";

  const customPermissions = sanitizeCustomPermissions(
    body.customPermissions ?? body.permissions,
    options.ceiling,
  );
  const resolved = resolveMemberPermissions(role, customPermissions);
  const billableRate = memberRate(body.billableRate ?? body.rate, "the billable rate");
  const costRate = memberRate(body.costRate, "the cost rate");
  const capacityHours = normalizeCapacityHours(body.capacityHours);
  const jobTitle = cleanString(body.jobTitle ?? body.job_title, 120) || resolved.roleLabel;
  const status = options.status ?? "Invited";
  const assignedProjectIds = Array.isArray(body.assignedProjectIds)
    ? body.assignedProjectIds.map(String).slice(0, 500)
    : [];
  const clientAccess = normalizeClientAccess(body.clientAccess);
  // An invite that doesn't set Client Access gets the team default when it's accepted
  // (Settings → Team → Default Client Access, read then, as in FreshBooks).
  const clientAccessPending = status === "Invited" && body.clientAccess === undefined;
  const clientAccessCap = clientAccessPending ? (options.clientAccessCap ?? null) : null;
  const phone = cleanString(body.phone, 40);
  const address = cleanString(body.address, 500);

  const business = getPrimaryBusiness(db);
  const businessSourceId = business?.sourceId ?? "";
  const accountSourceId = business?.accountId ?? null;
  const userSourceId = options.userSourceId ?? `user-${crypto.randomUUID()}`;
  const membershipSourceId = `team-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  db.insert(users)
    .values({
      sourceId: userSourceId,
      identityUuid: crypto.randomUUID(),
      firstName,
      lastName,
      email,
      language: cleanString(body.language, 10) || null,
      timezone: cleanString(body.timezone, 64) || null,
      setupComplete: true,
      rawJson: {
        id: userSourceId,
        username,
        first_name: firstName,
        last_name: lastName,
        email,
        phone,
        address,
        role,
        jobTitle,
        billableRate,
        costRate,
        capacityHours,
        status,
        vis_state: 0,
        assignedProjectIds,
        clientAccess,
        clientAccessPending,
        clientAccessCap,
        hasPassword: false,
        createdAt: now,
        ...(status === "Active" ? { joinedAt: now } : {}),
      },
    })
    .run();

  db.insert(memberships)
    .values({
      userSourceId,
      businessSourceId,
      accountSourceId,
      role,
      active: true,
      rawJson: {
        id: membershipSourceId,
        sourceId: membershipSourceId,
        user_source_id: userSourceId,
        business_source_id: businessSourceId,
        username,
        firstName,
        lastName,
        name: [firstName, lastName].filter(Boolean).join(" "),
        email,
        phone,
        address,
        jobTitle,
        role: resolved.roleLabel,
        billableRate,
        costRate,
        capacityHours,
        status,
        vis_state: 0,
        visibilityState: 0,
        active: true,
        assignedProjectIds,
        clientAccess,
        clientAccessPending,
        clientAccessCap,
        customPermissions,
      },
    })
    .run();

  if (customPermissions) {
    db.insert(permissions)
      .values({
        accountId: accountSourceId ?? "local",
        key: `member:${membershipSourceId}`,
        valueJson: customPermissions,
      })
      .run();
  }

  return getTeamMemberByUserId(db, userSourceId)!;
}

/**
 * A member's billable or cost rate from a create/update body: blank or 0 is no rate; anything
 * else must be a plain, non-negative number of at most 2 decimals and 999,999,999.99 (#602 review).
 */
function memberRate(value: unknown, label: string, stored?: number): number {
  // The member's saved rate is accepted unchanged, even with 3 decimals from before v0.7.2 (#680).
  const checked = checkedHourlyRate(value, label, { stored });
  if ("error" in checked) throw new TeamMemberError(checked.error);
  return checked.rate ?? 0;
}

/** Weekly capacity in hours: 0 to 168, to two decimals (blank or invalid = 0, not set). */
export function normalizeCapacityHours(value: unknown): number {
  const n =
    typeof value === "string" ? Number(value.trim()) : typeof value === "number" ? value : 0;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(n, 168) * 100) / 100;
}

export type TeamMemberEditor = { member: TeamMemberRecord };

const TEAM_MEMBER_STATUSES = ["Active", "Invited", "Suspended", "Archived", "Deleted"] as const;
type TeamMemberStatus = TeamMemberRecord["status"];

const TEAM_STATUS_VISIBILITY: Record<TeamMemberStatus, 0 | 1 | 2> = {
  Active: 0,
  Invited: 0,
  Suspended: 0,
  Archived: 1,
  Deleted: 2,
};

function parseTeamVisibilityState(value: unknown): 0 | 1 | 2 {
  if (value === 0 || value === "0") return 0;
  if (value === 1 || value === "1") return 1;
  if (value === 2 || value === "2") return 2;
  throw new TeamMemberError("visibilityState must be 0, 1, or 2");
}

/**
 * Computes the effective `status` and `visibilityState` an update body will save for `existing`.
 * Shared by `authorizeTeamMemberChange` and `updateTeamMemberRecord` so authorization checks and
 * persistence evaluate the exact same next status.
 */
export function resolveNextTeamMemberStatus(
  existing: Pick<TeamMemberRecord, "status" | "visibilityState">,
  body: Record<string, unknown>,
): { status: TeamMemberStatus; visibilityState: 0 | 1 | 2 } {
  let requestedVis: 0 | 1 | 2 | undefined;
  for (const key of ["visibilityState", "visibility_state", "vis_state"] as const) {
    if (body[key] === undefined) continue;
    const parsed = parseTeamVisibilityState(body[key]);
    if (requestedVis !== undefined && requestedVis !== parsed) {
      throw new TeamMemberError("visibilityState, visibility_state, and vis_state must match");
    }
    requestedVis = parsed;
  }

  let requestedStatus: TeamMemberStatus | undefined;
  if (body.status !== undefined) {
    if (
      typeof body.status !== "string" ||
      !(TEAM_MEMBER_STATUSES as readonly string[]).includes(body.status)
    ) {
      throw new TeamMemberError(`status must be one of: ${TEAM_MEMBER_STATUSES.join(", ")}`);
    }
    requestedStatus = body.status as TeamMemberStatus;
  }

  if (requestedStatus !== undefined && requestedVis !== undefined) {
    if (TEAM_STATUS_VISIBILITY[requestedStatus] !== requestedVis) {
      throw new TeamMemberError(
        `status '${requestedStatus}' conflicts with visibilityState ${requestedVis}`,
      );
    }
    return { status: requestedStatus, visibilityState: requestedVis };
  }

  if (requestedStatus !== undefined) {
    return { status: requestedStatus, visibilityState: TEAM_STATUS_VISIBILITY[requestedStatus] };
  }

  if (requestedVis !== undefined) {
    const status: TeamMemberStatus =
      requestedVis === 2
        ? "Deleted"
        : requestedVis === 1
          ? "Archived"
          : existing.status === "Deleted" || existing.status === "Archived"
            ? "Active"
            : existing.status;
    return { status, visibilityState: requestedVis };
  }

  const currentVis: 0 | 1 | 2 =
    existing.visibilityState === 2 ? 2 : existing.visibilityState === 1 ? 1 : 0;
  return { status: existing.status, visibilityState: currentVis };
}

/**
 * Whether `nextPerms` includes any module or capability that `editor` lacks and that `prevPerms`
 * did not already hold. Owners may grant anything.
 */
export function permissionsExceedEditor(
  editor: Pick<TeamMemberRecord, "role" | "permissions">,
  nextPerms: ResolvedPermissions,
  prevPerms?: ResolvedPermissions | null,
): boolean {
  if (editor.role === "owner") return false;
  for (const k of ALL_MODULE_KEYS) {
    if (nextPerms.modules[k] && !editor.permissions.modules[k] && !prevPerms?.modules[k])
      return true;
  }
  for (const k of ALL_CAPABILITY_KEYS) {
    if (
      nextPerms.capabilities[k] &&
      !editor.permissions.capabilities[k] &&
      !prevPerms?.capabilities[k]
    )
      return true;
  }
  return false;
}

/**
 * Decides whether `editor` may apply `body` to `target`. Returns an error message, or null when allowed.
 * Rules:
 * - Only owners can change, demote, suspend or delete owners, and only owners can grant the owner role.
 * - Nobody can change their own role, permissions or client access; owners always see every client,
 *   and only members who see every client themselves can set someone's client access.
 * - Passwords are never set by someone else (send a reset/invite link instead).
 * - Emails of members who already have a password can only be changed by the member themselves.
 * - At least one active owner must always remain.
 */
export function authorizeTeamMemberChange(
  db: AppDatabase,
  editor: TeamMemberRecord,
  target: TeamMemberRecord,
  body: Record<string, any>,
  action: "update" | "delete" = "update",
): string | null {
  const isSelf = editor.userSourceId === target.userSourceId;
  const editorIsOwner = editor.role === "owner";
  if (target.role === "owner" && !editorIsOwner) return "Only an owner can modify another owner";

  if (action === "delete") {
    if (isSelf) return "You cannot delete your own account";
    if (!editorIsOwner && target.level > editor.level)
      return "You cannot delete a member with a higher role than yours";
    if (isLastActiveOwner(db, target)) return "Cannot delete the last owner";
    return null;
  }

  const nextRole = body.role !== undefined ? normalizeRoleName(body.role) : target.role;
  if (nextRole === "owner" && target.role !== "owner" && !editorIsOwner)
    return "Only an owner can assign the Owner role";
  // Non-owners (e.g. a manager given team-editing rights through custom permissions) can't manage
  // anyone above their own level, or hand out a role above it.
  if (!editorIsOwner && !isSelf) {
    if (target.level > editor.level)
      return "You cannot modify a member with a higher role than yours";
    if (ROLE_DEFINITIONS[nextRole].level > editor.level)
      return "You cannot assign a role higher than your own";
  }
  if (
    isSelf &&
    (nextRole !== target.role ||
      body.customPermissions !== undefined ||
      body.permissions !== undefined)
  ) {
    return "You cannot change your own role or permissions";
  }
  if (body.clientAccess !== undefined) {
    if (isSelf) return "You cannot change your own client access";
    if (nextRole === "owner") return "Owners always see every client";
    if (!editorIsOwner && restrictsClients(editor.clientAccess))
      return "Only members who see every client can change client access";
  }
  const { status: nextStatus } = resolveNextTeamMemberStatus(target, body);
  if (!editorIsOwner && !isSelf) {
    const nextCustom =
      body.customPermissions !== undefined
        ? sanitizeCustomPermissions(body.customPermissions)
        : body.permissions !== undefined
          ? sanitizeCustomPermissions(body.permissions)
          : target.customPermissions;
    const nextPerms = resolveMemberPermissions(nextRole, nextCustom);
    const prevPerms =
      target.status === "Deleted" && nextStatus !== "Deleted" ? null : target.permissions;
    if (permissionsExceedEditor(editor, nextPerms, prevPerms)) {
      return "You cannot grant access to modules or permissions you do not have yourself";
    }
  }
  if (
    isSelf &&
    nextStatus !== target.status &&
    ["Suspended", "Archived", "Deleted"].includes(nextStatus)
  ) {
    return "You cannot archive or suspend your own account";
  }
  const demotingOwner =
    target.role === "owner" &&
    (nextRole !== "owner" || !["Active", "Invited"].includes(nextStatus));
  if (demotingOwner && isLastActiveOwner(db, target)) {
    return "At least one active owner is required";
  }
  if (body.password !== undefined || body.newPassword !== undefined) {
    return "Passwords cannot be set for other members. Send them a password reset link instead.";
  }
  if (
    body.email !== undefined &&
    String(body.email).trim().toLowerCase() !== target.email.toLowerCase()
  ) {
    if (!isSelf && target.hasPassword) {
      return "Only the member can change the email of an account that is already set up";
    }
  }
  return null;
}

export function updateTeamMemberRecord(
  db: AppDatabase,
  /** Exactly the member's user id: a write never goes by username or email. */
  userSourceId: string,
  body: Record<string, any>,
  options: {
    ceiling?: ResolvedPermissions | null;
    /**
     * Invited again without a Client Access: they get the team default when they accept, within the
     * inviter's own when that's limited (`cap`), as on a new invite (createTeamMemberRecord).
     */
    pendingClientAccess?: { cap: ClientAccess | null };
  } = {},
): TeamMemberRecord {
  const found = findTeamMemberByUserId(db, userSourceId);
  if (!found) throw new TeamMemberError("Team member not found", 404);
  const { member, userRow } = found;

  const uRaw = isRecord(userRow.rawJson) ? { ...userRow.rawJson } : {};
  const firstName =
    body.firstName !== undefined || body.first_name !== undefined
      ? cleanString(body.firstName ?? body.first_name, 100)
      : member.firstName;
  const lastName =
    body.lastName !== undefined || body.last_name !== undefined
      ? cleanString(body.lastName ?? body.last_name, 100)
      : member.lastName;
  const fullName = [firstName, lastName].filter(Boolean).join(" ") || member.fullName;
  let email = member.email;
  if (body.email !== undefined) {
    const next = cleanString(body.email, 254).toLowerCase();
    if (!isValidEmail(next)) throw new TeamMemberError("A valid email address is required");
    const clash = listTeamMembers(db).find(
      (m) => m.email.toLowerCase() === next && m.userSourceId !== member.userSourceId,
    );
    if (clash) throw new TeamMemberError("Another team member already uses that email");
    email = next;
  }
  const username =
    body.username !== undefined
      ? cleanString(body.username, 64)
          .toLowerCase()
          .replaceAll(/[^a-z0-9._-]/g, "") || member.username
      : member.username;
  if (username !== member.username.toLowerCase())
    assertUsernameAvailable(db, username, member.userSourceId);
  const role = body.role !== undefined ? normalizeRoleName(body.role) : member.role;
  const jobTitle =
    body.jobTitle !== undefined || body.job_title !== undefined
      ? cleanString(body.jobTitle ?? body.job_title, 120)
      : member.jobTitle;
  const billableRate =
    body.billableRate !== undefined || body.rate !== undefined
      ? memberRate(body.billableRate ?? body.rate, "the billable rate", member.billableRate)
      : member.billableRate;
  const costRate =
    body.costRate !== undefined
      ? memberRate(body.costRate, "the cost rate", member.costRate)
      : member.costRate;
  const capacityHours =
    body.capacityHours !== undefined
      ? normalizeCapacityHours(body.capacityHours)
      : member.capacityHours;
  const phone = body.phone !== undefined ? cleanString(body.phone, 40) : member.phone;
  const address = body.address !== undefined ? cleanString(body.address, 500) : member.address;

  const customPermissions =
    body.customPermissions !== undefined
      ? sanitizeCustomPermissions(body.customPermissions, options.ceiling)
      : body.permissions !== undefined
        ? sanitizeCustomPermissions(body.permissions, options.ceiling)
        : member.customPermissions;

  const resolvedStatus = resolveNextTeamMemberStatus(member, body);
  const nextVis = resolvedStatus.visibilityState;
  let status: TeamMemberStatus = resolvedStatus.status;
  // Deleting removed the member's password, so an undeleted member who hasn't set a new one is
  // Invited (they sign in again through a fresh invite link), not Active.
  if (member.status === "Deleted" && status === "Active" && !member.hasPassword) status = "Invited";
  // An invite archived or suspended before it was accepted comes back as Invited, so accepting it
  // still applies what acceptance does (the team's Default Client Access). Older records without
  // the note count as never accepted when they have no password and never signed in.
  const pausedStatuses = ["Archived", "Suspended"];
  const neverAccepted =
    member.status === "Invited" ||
    (pausedStatuses.includes(member.status) &&
      (uRaw.restoreAsInvited === true ||
        (uRaw.restoreAsInvited === undefined && !member.hasPassword && !member.lastLoginAt)));
  if (pausedStatuses.includes(member.status) && status === "Active" && neverAccepted)
    status = "Invited";
  const restoreAsInvited = pausedStatuses.includes(status) ? neverAccepted : false;

  const assignedProjectIds = Array.isArray(body.assignedProjectIds)
    ? body.assignedProjectIds.map(String).slice(0, 500)
    : member.assignedProjectIds;
  // An invite that becomes Active by any path gets the Client Access it was waiting for (the team
  // default, within the inviter's own), never "every client" by default.
  const joining = member.status === "Invited" && status === "Active";
  const pendingOnJoin =
    joining && body.clientAccess === undefined && role !== "owner"
      ? pendingClientAccessOf(db, member.userSourceId)
      : null;
  const clientAccess =
    body.clientAccess !== undefined
      ? normalizeClientAccess(body.clientAccess)
      : (pendingOnJoin ?? member.clientAccess);
  const pendingAccess = options.pendingClientAccess
    ? { clientAccessPending: true, clientAccessCap: options.pendingClientAccess.cap }
    : body.clientAccess !== undefined || pendingOnJoin
      ? { clientAccessPending: false }
      : {};

  const joinedAt =
    typeof uRaw.joinedAt === "string" && uRaw.joinedAt
      ? uRaw.joinedAt
      : member.status === "Invited" && status === "Active"
        ? new Date().toISOString()
        : undefined;

  const nextUserRaw = {
    ...uRaw,
    username,
    first_name: firstName,
    last_name: lastName,
    email,
    phone,
    address,
    role,
    jobTitle,
    billableRate,
    costRate,
    capacityHours,
    status,
    vis_state: nextVis,
    visibilityState: nextVis,
    assignedProjectIds,
    clientAccess,
    ...pendingAccess,
    customPermissions,
    restoreAsInvited,
    ...(joinedAt ? { joinedAt } : {}),
  };
  delete (nextUserRaw as Record<string, unknown>).level;
  // Joined (or made Active by setup): no longer an imported member waiting for an invite.
  if (status === "Active") delete (nextUserRaw as Record<string, unknown>)[NOT_INVITED_KEY];

  db.update(users)
    .set({
      firstName,
      lastName,
      email,
      ...(body.timezone !== undefined ? { timezone: cleanString(body.timezone, 64) || null } : {}),
      ...(body.language !== undefined ? { language: cleanString(body.language, 10) || null } : {}),
      rawJson: nextUserRaw,
    })
    .where(eq(users.sourceId, userRow.sourceId))
    .run();

  const resolved = resolveMemberPermissions(role, customPermissions);
  const active = status === "Active" || status === "Invited";
  if (member.membershipId !== null) {
    const memRow = db
      .select()
      .from(memberships)
      .where(eq(memberships.id, member.membershipId))
      .get();
    const mRaw = isRecord(memRow?.rawJson) ? { ...memRow!.rawJson } : {};
    delete mRaw.level;
    delete mRaw.permissions;
    if (status === "Active") delete mRaw[NOT_INVITED_KEY];
    db.update(memberships)
      .set({
        role,
        active,
        rawJson: {
          ...mRaw,
          sourceId: member.sourceId,
          username,
          firstName,
          lastName,
          name: fullName,
          email,
          phone,
          address,
          jobTitle,
          role: resolved.roleLabel,
          billableRate,
          costRate,
          capacityHours,
          status,
          vis_state: nextVis,
          visibilityState: nextVis,
          active,
          assignedProjectIds,
          clientAccess,
          ...pendingAccess,
          customPermissions,
        },
      })
      .where(eq(memberships.id, member.membershipId))
      .run();
  } else {
    const business = getPrimaryBusiness(db);
    db.insert(memberships)
      .values({
        userSourceId: userRow.sourceId,
        businessSourceId: business?.sourceId ?? "",
        accountSourceId: business?.accountId ?? null,
        role,
        active,
        rawJson: { sourceId: member.sourceId, status, customPermissions, clientAccess },
      })
      .run();
  }

  const permKey = `member:${member.sourceId}`;
  const existingPerm = db.select().from(permissions).where(eq(permissions.key, permKey)).get();
  if (customPermissions) {
    if (existingPerm) {
      db.update(permissions)
        .set({ valueJson: customPermissions })
        .where(eq(permissions.id, existingPerm.id))
        .run();
    } else {
      db.insert(permissions)
        .values({
          accountId: getPrimaryBusiness(db)?.accountId ?? "local",
          key: permKey,
          valueJson: customPermissions,
        })
        .run();
    }
  } else if (existingPerm) {
    db.delete(permissions).where(eq(permissions.id, existingPerm.id)).run();
  }
  db.delete(permissions)
    .where(and(eq(permissions.key, `user:${userRow.sourceId}`)))
    .run();

  if (status === "Active") markInvited(db, userRow.sourceId);
  return getTeamMemberByUserId(db, userRow.sourceId)!;
}

/**
 * Deletes a member from the team, as FreshBooks does: they can't sign in and leave the active list,
 * but the member record stays (status Deleted, visibilityState 2) so their name stays on their time,
 * reports and the audit log, their billable rate keeps valuing their unbilled time, and they can be
 * undeleted from the deleted view. The caller removes their password, sessions and tokens
 * (deleteUserAuthData).
 */
export function deleteTeamMemberRecord(db: AppDatabase, userSourceId: string): TeamMemberRecord {
  const found = findTeamMemberByUserId(db, userSourceId);
  if (!found) throw new TeamMemberError("Team member not found", 404);
  const { member, userRow } = found;
  if (isLastActiveOwner(db, member)) {
    throw new TeamMemberError("Cannot delete the last owner");
  }
  updateTeamMemberRecord(db, userRow.sourceId, { status: "Deleted", visibilityState: 2 });
  const fresh = db.select().from(users).where(eq(users.sourceId, userRow.sourceId)).get();
  const raw = isRecord(fresh?.rawJson) ? { ...fresh!.rawJson } : {};
  raw.hasPassword = false;
  raw.deletedAt = new Date().toISOString();
  db.update(users).set({ rawJson: raw }).where(eq(users.sourceId, userRow.sourceId)).run();
  return getTeamMemberByUserId(db, userRow.sourceId) ?? member;
}

/**
 * The books went back to before this member was deleted, but their login is gone: they're Invited,
 * as when they're undeleted. Someone suspended or archived is once they're let in again.
 */
export function inviteAgain(db: AppDatabase, userSourceId: string): void {
  const found = findTeamMemberByUserId(db, userSourceId);
  if (!found || found.member.status === "Invited") return;
  const raw = { ...(isRecord(found.userRow.rawJson) ? found.userRow.rawJson : {}) };
  Object.assign(raw, { hasPassword: false, restoreAsInvited: true });
  db.update(users).set({ rawJson: raw }).where(eq(users.sourceId, userSourceId)).run();
  if (found.member.status === "Active" && !isLastActiveOwner(db, found.member))
    updateTeamMemberRecord(db, userSourceId, { status: "Invited" });
}

/** Updates `lastLoginAt` on the user (non-secret metadata). */
export function touchLastLogin(db: AppDatabase, userSourceId: string): void {
  const row = db.select().from(users).where(eq(users.sourceId, userSourceId)).get();
  if (!row) return;
  const raw = isRecord(row.rawJson) ? { ...row.rawJson } : {};
  raw.lastLoginAt = new Date().toISOString();
  if (raw.status === "Invited") {
    raw.status = "Active";
    if (typeof raw.joinedAt !== "string" || !raw.joinedAt) raw.joinedAt = raw.lastLoginAt;
  }
  db.update(users).set({ rawJson: raw }).where(eq(users.sourceId, userSourceId)).run();
}

/**
 * Marks an invited member as Active (after they accept the invite and set a password). A member
 * invited without a Client Access of their own gets the team default as it is now
 * (Settings → Team, src/shared/client-access.ts).
 */
export function activateInvitedMember(db: AppDatabase, userSourceId: string): void {
  const member = getTeamMemberByUserId(db, userSourceId);
  if (member && member.status === "Invited") {
    const pending = member.role !== "owner" && pendingClientAccessOf(db, userSourceId);
    updateTeamMemberRecord(db, userSourceId, {
      status: "Active",
      ...(pending ? { clientAccess: pending } : {}),
    });
  }
}

/**
 * True for a member the FreshBooks import added who hasn't been sent an invite yet (NOT_INVITED_KEY,
 * src/importers/journal-and-team.ts): no invite link, password reset or sign-in lets them in until
 * someone who may invite them sends an invite from Team Members (team.ts `invite`).
 */
export function isNotYetInvited(db: AppDatabase, userSourceId: string): boolean {
  const user = db.select().from(users).where(eq(users.sourceId, userSourceId)).get();
  if (!user) return false;
  if (isRecord(user.rawJson) && user.rawJson[NOT_INVITED_KEY] === true) return true;
  return db
    .select()
    .from(memberships)
    .where(eq(memberships.userSourceId, userSourceId))
    .all()
    .some((m) => isRecord(m.rawJson) && m.rawJson[NOT_INVITED_KEY] === true);
}

/** Sending an invite: the member may now accept it (isNotYetInvited is false from here). */
export function markInvited(db: AppDatabase, userSourceId: string): void {
  const user = db.select().from(users).where(eq(users.sourceId, userSourceId)).get();
  if (user && isRecord(user.rawJson) && NOT_INVITED_KEY in user.rawJson) {
    const raw = { ...user.rawJson };
    delete raw[NOT_INVITED_KEY];
    db.update(users).set({ rawJson: raw }).where(eq(users.sourceId, userSourceId)).run();
  }
  for (const m of db
    .select()
    .from(memberships)
    .where(eq(memberships.userSourceId, userSourceId))
    .all()) {
    if (!isRecord(m.rawJson) || !(NOT_INVITED_KEY in m.rawJson)) continue;
    const raw = { ...m.rawJson };
    delete raw[NOT_INVITED_KEY];
    db.update(memberships).set({ rawJson: raw }).where(eq(memberships.id, m.id)).run();
  }
}

/**
 * The Client Access a member invited without one of their own gets when they accept: the team
 * default now, within the inviter's own access when that was limited. Null when the invite set
 * Client Access itself (or it's been set since).
 */
export function pendingClientAccessOf(db: AppDatabase, userSourceId: string): ClientAccess | null {
  const user = db.select().from(users).where(eq(users.sourceId, userSourceId)).get();
  const membership = db
    .select()
    .from(memberships)
    .where(eq(memberships.userSourceId, userSourceId))
    .get();
  const read = (key: string) => {
    const fromMembership = isRecord(membership?.rawJson) ? membership.rawJson[key] : undefined;
    return fromMembership ?? (isRecord(user?.rawJson) ? user.rawJson[key] : undefined);
  };
  if (read("clientAccessPending") !== true) return null;
  const fallback = defaultClientAccess(readSettings(db));
  const cap = read("clientAccessCap");
  return isRecord(cap) ? intersectClientAccess(fallback, normalizeClientAccess(cap)) : fallback;
}

/** The Client Access a member has, or will get when they accept their invite. */
export function effectiveClientAccess(db: AppDatabase, member: TeamMemberRecord): ClientAccess {
  if (member.role === "owner") return normalizeClientAccess(null);
  return (
    (member.status === "Invited" || !member.hasPassword
      ? pendingClientAccessOf(db, member.userSourceId)
      : null) ?? member.clientAccess
  );
}
