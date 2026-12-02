/**
 * Approved-scope digest helpers (#3145).
 *
 * At activation/approval time, record an immutable digest of the human-approved
 * file_scope. PR verification compares the live active xBRIEF against this
 * baseline so same-PR xBRIEF edits cannot self-authorize new paths.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { containedWrite } from "../fs/contained-write.js";

/**
 * Stamp `kind` of an approved-scope record minted under a live TOTP delegation
 * (#7420 B4). Scope-provenance owns the stamp format and does not import authz;
 * the delegation e2e test pins it equal to the authz delegated origin kind.
 */
export const DELEGATED_APPROVAL_STAMP_KIND = "operator-delegated";

/** Stamp `mintedVia` of a delegated approved-scope record (#7420 provenance). */
export const DELEGATED_APPROVAL_STAMP_MINTED_VIA = "delegated-totp";

/** Immutable approved-scope record written under `.deft/approved-scope/`. */
export interface ApprovedScopeRecord {
  readonly schemaVersion: 1;
  /** Repo-relative path of the active xBRIEF at approval time. */
  readonly xbriefRelPath: string;
  readonly planId: string;
  /** ISO-8601 UTC timestamp of approval / activation. */
  readonly approvedAt: string;
  /** Sorted unique file_scope paths frozen at approval. */
  readonly fileScope: readonly string[];
  /** sha256 hex of normalized file_scope lines. */
  readonly fileScopeDigest: string;
  /**
   * Optional human-origin stamp (refs #2944). When present on renewal,
   * re-approval is accepted. Agent-only stamps are ignored by evaluate.
   */
  readonly humanApproval?: {
    readonly kind: string;
    readonly actor: string;
    readonly mintedAt: string;
    readonly mintedVia?: string;
    /** Delegation that minted a delegated stamp (#7420 B4). Absent on human stamps. */
    readonly delegationId?: string;
    /** Expiry of a delegated stamp, never later than its delegation (#7420 B4). */
    readonly expiresAt?: string;
  };
  /**
   * Legacy optional body digest. Wave 1 (#3384 F4) does not write this on new
   * records. Do not treat it as authority (Wave 2 #3385 / R6).
   */
  readonly xbriefBodyDigest?: string;
  /** Checksum of the base-committed `.intent.json` preimage (#3385). */
  readonly intentDigest?: string;
  /** Digest algorithm name; Wave 2 writes `intent-extract-v1`. */
  readonly digestAlgo?: string;
  /**
   * Auth-hash v1 of the brief at mint time (`computeAuthHashV1`, #6273). The
   * one-PR mint level admits a same-PR record only when this equals the head
   * brief's auth-hash. Not authority on its own.
   */
  readonly authHashV1?: string;
}

export const APPROVED_SCOPE_DIR = ".deft/approved-scope";

/** Normalize and sort scope paths for stable digests. */
export function normalizeFileScope(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (typeof p !== "string") continue;
    const n = p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (n.length > 0) out.add(n);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

/** sha256 hex of normalized file_scope (one path per line). */
export function computeFileScopeDigest(paths: readonly string[]): string {
  const normalized = normalizeFileScope(paths);
  const payload = `${normalized.join("\n")}\n`;
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/** sha256 hex of raw UTF-8 text. */
export function computeTextDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Extract plan.metadata.swarm.file_scope from an xBRIEF payload. */
export function extractFileScope(payload: unknown): string[] {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return [];
  }
  const plan = (payload as Record<string, unknown>).plan;
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    return [];
  }
  const metadata = (plan as Record<string, unknown>).metadata;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
    return [];
  }
  const swarm = (metadata as Record<string, unknown>).swarm;
  if (swarm === null || typeof swarm !== "object" || Array.isArray(swarm)) {
    return [];
  }
  const fileScope = (swarm as Record<string, unknown>).file_scope;
  if (!Array.isArray(fileScope)) return [];
  return fileScope.filter((x): x is string => typeof x === "string");
}

/** Extract plan.id from an xBRIEF payload. */
export function extractPlanId(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const plan = (payload as Record<string, unknown>).plan;
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    return null;
  }
  const id = (plan as Record<string, unknown>).id;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
}

export function approvedScopeDir(projectRoot: string): string {
  return join(resolve(projectRoot), ...APPROVED_SCOPE_DIR.split("/"));
}

export function approvedScopeSafePlanId(planId: string): string {
  return planId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function approvedScopeRecordPath(projectRoot: string, planId: string): string {
  return join(approvedScopeDir(projectRoot), `${approvedScopeSafePlanId(planId)}.json`);
}

/** Repo-relative preimage path. */
export function approvedScopeIntentRel(planId: string): string {
  return `.deft/approved-scope/${approvedScopeSafePlanId(planId)}.intent.json`;
}

export function approvedScopeIntentPath(projectRoot: string, planId: string): string {
  return join(approvedScopeDir(projectRoot), `${approvedScopeSafePlanId(planId)}.intent.json`);
}

/** Build an ApprovedScopeRecord from xBRIEF payload + metadata. */
export function buildApprovedScopeRecord(input: {
  readonly xbriefRelPath: string;
  readonly payload: unknown;
  readonly approvedAt?: string;
  readonly humanApproval?: ApprovedScopeRecord["humanApproval"];
  /**
   * Ignored. Wave 1 (#3384 F4) no longer writes `xbriefBodyDigest` on new records.
   * Kept so existing callers do not have to drop the field in the same change.
   */
  readonly xbriefRawText?: string;
  readonly intentDigest?: string;
  readonly digestAlgo?: string;
}): ApprovedScopeRecord {
  const planId = extractPlanId(input.payload) ?? basename(input.xbriefRelPath, ".xbrief.json");
  const fileScope = normalizeFileScope(extractFileScope(input.payload));
  const fileScopeDigest = computeFileScopeDigest(fileScope);
  const approvedAt = input.approvedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const record: ApprovedScopeRecord = {
    schemaVersion: 1,
    xbriefRelPath: input.xbriefRelPath.replace(/\\/g, "/"),
    planId,
    approvedAt,
    fileScope,
    fileScopeDigest,
  };
  const withIntent =
    input.intentDigest !== undefined
      ? { ...record, intentDigest: input.intentDigest, digestAlgo: input.digestAlgo }
      : record;
  if (input.humanApproval !== undefined) {
    return { ...withIntent, humanApproval: input.humanApproval };
  }
  return withIntent;
}

/** Persist approved-scope record (activation / renewed human approval). */
export function writeApprovedScopeRecord(projectRoot: string, record: ApprovedScopeRecord): string {
  const dir = approvedScopeDir(projectRoot);
  mkdirSync(dir, { recursive: true });
  const path = approvedScopeRecordPath(projectRoot, record.planId);
  containedWrite({
    root: resolve(projectRoot),
    target: path,
    data: `${JSON.stringify(record, null, 2)}\n`,
    mode: "replace",
  });
  return path;
}

/** Load one approved-scope record by plan id, or null if missing. */
export function readApprovedScopeRecord(
  projectRoot: string,
  planId: string,
): ApprovedScopeRecord | null {
  const path = approvedScopeRecordPath(projectRoot, planId);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.fileScopeDigest !== "string" || !Array.isArray(rec.fileScope)) return null;
    return raw as ApprovedScopeRecord;
  } catch {
    return null;
  }
}

/** Load all approved-scope records under `.deft/approved-scope/`. */
export function listApprovedScopeRecords(projectRoot: string): ApprovedScopeRecord[] {
  const dir = approvedScopeDir(projectRoot);
  if (!existsSync(dir)) return [];
  const out: ApprovedScopeRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown;
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        const rec = raw as ApprovedScopeRecord;
        if (typeof rec.fileScopeDigest === "string") out.push(rec);
      }
    } catch {
      // skip malformed
    }
  }
  return out;
}

/**
 * Paths present in `current` but not in `approved` (normalized).
 * These are the expansion set that cannot self-authorize.
 */
export function scopeExpansion(approved: readonly string[], current: readonly string[]): string[] {
  const base = new Set(normalizeFileScope(approved));
  return normalizeFileScope(current).filter((p) => !base.has(p));
}

/** True when actor/kind look like human provenance (mirrors authz subset). */
export function isHumanApprovalStamp(
  stamp: ApprovedScopeRecord["humanApproval"] | null | undefined,
): boolean {
  if (stamp === null || stamp === undefined) return false;
  const kind = (stamp.kind ?? "").trim().toLowerCase();
  const actor = (stamp.actor ?? "").trim().toLowerCase();
  if (kind.length === 0 || actor.length === 0) return false;
  if (actor === "agent" || actor.startsWith("agent:") || actor === "self") return false;
  if (kind === "agent" || kind === "self" || kind === "xbrief" || kind === "dispatch") return false;
  // A delegated stamp is never human approval (#7420 B4); only the fence accepts it.
  if (kind === DELEGATED_APPROVAL_STAMP_KIND) return false;
  // Accept common human kinds from #2944 surface
  const humanKinds = new Set([
    "cli",
    "operator",
    "human",
    "user",
    "github-user",
    "interactive",
    "renewed-approval",
  ]);
  return humanKinds.has(kind) || kind.startsWith("human");
}

/**
 * Structural check for an approved-scope stamp minted under a TOTP delegation
 * (#7420 B4): kind `operator-delegated`, `mintedVia` `delegated-totp`, a
 * delegation id, a parseable expiry and a non-agent actor. Not human approval:
 * {@link isHumanApprovalStamp} refuses it. Only the scope-provenance fence
 * ({@link fenceAdmitsApprovalStamp}) accepts it (#7480).
 */
export function isDelegatedApprovalStamp(
  stamp: ApprovedScopeRecord["humanApproval"] | null | undefined,
): boolean {
  if (stamp === null || stamp === undefined) return false;
  if ((stamp.kind ?? "").trim().toLowerCase() !== DELEGATED_APPROVAL_STAMP_KIND) return false;
  if (stamp.mintedVia !== DELEGATED_APPROVAL_STAMP_MINTED_VIA) return false;
  if (typeof stamp.delegationId !== "string" || stamp.delegationId.trim().length === 0) {
    return false;
  }
  if (typeof stamp.expiresAt !== "string" || Number.isNaN(Date.parse(stamp.expiresAt))) {
    return false;
  }
  const actor = (stamp.actor ?? "").trim().toLowerCase();
  if (actor.length === 0) return false;
  if (actor === "agent" || actor.startsWith("agent:") || actor === "self") return false;
  return true;
}

/**
 * Max delegated approved-scope stamp window in hours, pinned equal to the #7420
 * delegation max TTL (#7480).
 */
export const DELEGATED_STAMP_MAX_WINDOW_HOURS = 72;
const DELEGATED_STAMP_MS_PER_HOUR = 3600000;

/**
 * Explicit CI-parity residual stated on docs and delegated-stamp fence refusals (#7480).
 */
export const DELEGATED_STAMP_CI_RESIDUAL_NOTE =
  "CI-verifiable parity residual (#7480): CI verifies stamp shape plus the merge path " +
  "(equal to an undelegated stamp; an agent holding the local store or bypassing the " +
  "protected-path hook can forge delegated fields including backdated mintedAt, and " +
  "early local ends are invisible to CI). Stronger CI proof requires the #6945 " +
  "approved-scope signed level plus a forge-time clock.";

export type FenceApprovalStampVerdict =
  | { readonly admitted: true; readonly kind: "human" | "delegated" }
  | { readonly admitted: false; readonly cause: string };

/**
 * Single fence-only stamp admission predicate (#7480).
 *
 * Admits a human stamp exactly as {@link isHumanApprovalStamp} does, or a
 * delegated stamp when {@link isDelegatedApprovalStamp} holds, `mintedAt`
 * parses, `mintedAt < expiresAt`, and `expiresAt <= mintedAt + 72h`.
 * Performs no store read, no wall-clock comparison, and no signature check.
 * Refuses any malformed delegated-kind stamp with a named cause.
 *
 * Every reader outside the scope-provenance fence keeps calling
 * {@link isHumanApprovalStamp} and refuses delegated stamps.
 */
export function evaluateFenceApprovalStamp(
  stamp: ApprovedScopeRecord["humanApproval"] | null | undefined,
): FenceApprovalStampVerdict {
  if (isHumanApprovalStamp(stamp)) {
    return { admitted: true, kind: "human" };
  }
  if (stamp === null || stamp === undefined) {
    return { admitted: false, cause: "lacks human stamp" };
  }
  const kind = (stamp.kind ?? "").trim().toLowerCase();
  if (kind !== DELEGATED_APPROVAL_STAMP_KIND) {
    return { admitted: false, cause: "lacks human stamp" };
  }
  if (stamp.mintedVia !== DELEGATED_APPROVAL_STAMP_MINTED_VIA) {
    return {
      admitted: false,
      cause: `delegated stamp has wrong mintedVia (${String(stamp.mintedVia ?? "")}; expected ${DELEGATED_APPROVAL_STAMP_MINTED_VIA}); ${DELEGATED_STAMP_CI_RESIDUAL_NOTE}`,
    };
  }
  if (typeof stamp.delegationId !== "string" || stamp.delegationId.trim().length === 0) {
    return {
      admitted: false,
      cause: `delegated stamp missing delegationId; ${DELEGATED_STAMP_CI_RESIDUAL_NOTE}`,
    };
  }
  const actor = (stamp.actor ?? "").trim().toLowerCase();
  if (actor.length === 0 || actor === "agent" || actor.startsWith("agent:") || actor === "self") {
    return {
      admitted: false,
      cause: `delegated stamp has blank or agent actor; ${DELEGATED_STAMP_CI_RESIDUAL_NOTE}`,
    };
  }
  const mintedMs = typeof stamp.mintedAt === "string" ? Date.parse(stamp.mintedAt) : Number.NaN;
  if (Number.isNaN(mintedMs)) {
    return {
      admitted: false,
      cause: `delegated stamp has unparseable mintedAt; ${DELEGATED_STAMP_CI_RESIDUAL_NOTE}`,
    };
  }
  const expiresMs = typeof stamp.expiresAt === "string" ? Date.parse(stamp.expiresAt) : Number.NaN;
  if (Number.isNaN(expiresMs)) {
    return {
      admitted: false,
      cause: `delegated stamp has unparseable expiresAt; ${DELEGATED_STAMP_CI_RESIDUAL_NOTE}`,
    };
  }
  if (mintedMs >= expiresMs) {
    return {
      admitted: false,
      cause: `delegated stamp mintedAt is not before expiresAt; ${DELEGATED_STAMP_CI_RESIDUAL_NOTE}`,
    };
  }
  const maxWindowMs = DELEGATED_STAMP_MAX_WINDOW_HOURS * DELEGATED_STAMP_MS_PER_HOUR;
  if (expiresMs - mintedMs > maxWindowMs) {
    return {
      admitted: false,
      cause: `delegated stamp window exceeds ${String(DELEGATED_STAMP_MAX_WINDOW_HOURS)}h max; ${DELEGATED_STAMP_CI_RESIDUAL_NOTE}`,
    };
  }
  if (!isDelegatedApprovalStamp(stamp)) {
    return {
      admitted: false,
      cause: `delegated stamp failed structural validation; ${DELEGATED_STAMP_CI_RESIDUAL_NOTE}`,
    };
  }
  return { admitted: true, kind: "delegated" };
}

/**
 * Boolean wrapper around {@link evaluateFenceApprovalStamp} for scope-provenance
 * fence admission (#7480). Optional legacy `delegation`/`now` arguments are
 * ignored: CI-verifiable fence admission performs no store read and no
 * wall-clock check.
 */
export function fenceAdmitsApprovalStamp(
  stamp: ApprovedScopeRecord["humanApproval"] | null | undefined,
  _delegation?: unknown,
  _now?: Date,
): boolean {
  void _delegation;
  void _now;
  return evaluateFenceApprovalStamp(stamp).admitted;
}

/** Build the delegated stamp written by `scope:record-approved-scope` under delegation. */
export function buildDelegatedApprovalStamp(input: {
  readonly actor: string;
  readonly delegationId: string;
  readonly expiresAt: string;
  readonly mintedAt: string;
}): NonNullable<ApprovedScopeRecord["humanApproval"]> {
  return {
    kind: DELEGATED_APPROVAL_STAMP_KIND,
    actor: input.actor.trim().length > 0 ? input.actor.trim() : "operator",
    mintedAt: input.mintedAt,
    mintedVia: DELEGATED_APPROVAL_STAMP_MINTED_VIA,
    delegationId: input.delegationId,
    expiresAt: input.expiresAt,
  };
}
