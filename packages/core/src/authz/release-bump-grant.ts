/**
 * Release-bump grant (#6235): a human-minted, single-use grant that lets an
 * agent run `deft release:bump` and commit its exact output.
 *
 * Sole mint path: {@link mintHumanOriginGrant} (operator-cli) through
 * `authz:grant --template release-bump`. The grant names the target version as
 * its surface, plus the worktree and the branch; all three are required, there
 * is no path list, and globs are refused. A sidecar next to the grant
 * (`.deft/authz/release-bump/<grant id>.json`) holds the verb's use record, the
 * admission reservation and the spend (commit sha). One matching rule
 * (`../release-bump/match.ts`) decides admission and spend.
 *
 * The store is the main clone root (the same store as the acceptance-disposition
 * grant), so a grant minted in the primary checkout is read from any linked
 * worktree. No function here throws; each returns a result object.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { defaultGitRunner, type GitRunner, sameWorktreePath } from "../session/git.js";
import { mainWorktreeRoot } from "../session/main-worktree.js";
import { mintHumanOriginGrant } from "./actions.js";
import { isHumanOrigin } from "./origin.js";
import { authzDir } from "./paths.js";
import {
  appendAuthzAudit,
  listActiveHumanGrants,
  listGrants,
  loadGrant,
  saveGrantUnderStoreLock,
  utcIso,
  withAuthzStoreWriteLock,
  writeJsonContained,
} from "./store.js";
import { assertNoIndependentSessionAuthMint } from "./templates.js";
import type { AuthzAuditRecord, HumanOriginGrant } from "./types.js";

export const RELEASE_BUMP_TEMPLATE_NAME = "release-bump" as const;

/** Surface prefix that carries the target version; the only surface a grant has. */
export const RELEASE_BUMP_VERSION_PREFIX = "release-bump:version:";

/** Sidecar directory under `.deft/authz/`. */
export const RELEASE_BUMP_STATE_DIR = "release-bump";

// Strict semver 2.0: no leading zeros in numeric parts, no empty prerelease or build identifiers.
const SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const GLOB_CHARS_RE = /[*?[\]{}!]/;

export function isReleaseBumpTemplateName(name: string): boolean {
  return name.trim().toLowerCase() === RELEASE_BUMP_TEMPLATE_NAME;
}

export interface ReleaseBumpBinding {
  readonly version: string;
  readonly worktree: string;
  readonly branch: string;
}

/**
 * Binding of a release-bump grant, or null when the grant is not one. A grant
 * counts only when it is operator-cli origin (the mint is a terminal act),
 * single-use, carries exactly the one operation and exactly the one version
 * surface, and names a worktree and a branch without glob characters.
 * Delegated and session origins never count (the `delegate` slice is separate).
 */
export function parseReleaseBumpBinding(grant: HumanOriginGrant): ReleaseBumpBinding | null {
  if (!isHumanOrigin(grant.origin)) return null;
  if (grant.origin.kind.trim().toLowerCase() !== "operator-cli") return null;
  if (!grant.semantics.singleUse) return null;
  const ops = grant.scope.operations;
  if (ops.length !== 1 || ops[0] !== "release-bump") return null;
  const surfaces = grant.scope.surfaces;
  if (surfaces.length !== 1) return null;
  const surface = surfaces[0] as string;
  if (!surface.startsWith(RELEASE_BUMP_VERSION_PREFIX)) return null;
  const version = surface.slice(RELEASE_BUMP_VERSION_PREFIX.length);
  const worktree = grant.scope.worktree ?? "";
  const branch = grant.scope.branch ?? "";
  if (!SEMVER_RE.test(version)) return null;
  if (worktree.trim().length === 0 || branch.trim().length === 0) return null;
  if (GLOB_CHARS_RE.test(worktree) || GLOB_CHARS_RE.test(branch)) return null;
  return { version, worktree, branch };
}

/** The one grant store: the main clone root. */
export function resolveReleaseBumpStore(
  projectRoot: string,
  runGit: GitRunner = defaultGitRunner,
): { readonly ok: true; readonly root: string } | { readonly ok: false; readonly reason: string } {
  const root = mainWorktreeRoot(projectRoot, runGit);
  if (root === null) {
    return {
      ok: false,
      reason:
        `release-bump grant store cannot be resolved: no main clone ` +
        `(git rev-parse --git-common-dir) from ${projectRoot}`,
    };
  }
  return { ok: true, root };
}

// ---------------------------------------------------------------------------
// Audit

export type ReleaseBumpAuditOp = "mint" | "run" | "admit" | "spend";

/** One line on the existing authz audit trail. A deny line spends nothing. */
export function auditReleaseBump(
  storeRoot: string,
  input: {
    readonly op: ReleaseBumpAuditOp;
    readonly result: "allow" | "deny";
    readonly grant: HumanOriginGrant | null;
    readonly message: string;
    readonly path?: string | null;
    readonly now?: Date;
  },
): void {
  const record: AuthzAuditRecord = {
    schemaVersion: 1,
    ts: utcIso(input.now),
    humanApprovalRef: input.grant?.id ?? null,
    approvedScope: input.grant?.scope ?? null,
    attemptedOp: `release-bump:${input.op}`,
    path: input.path ?? null,
    result: input.result,
    code: input.result === "allow" ? "authz-allow" : "authz-grant-scope-deny",
    message: input.message,
    campaignId: null,
  };
  try {
    appendAuthzAudit(storeRoot, record);
  } catch {
    // The audit line is best effort; a failed append never changes the decision.
  }
}

// ---------------------------------------------------------------------------
// Mint

export interface MintReleaseBumpInput {
  readonly projectRoot: string;
  /** Target version the grant names. */
  readonly target: string;
  readonly worktree: string;
  readonly branch: string;
  readonly actor?: string;
  readonly expiresAt?: string | null;
  readonly now?: Date;
  readonly runGit?: GitRunner;
}

export type MintReleaseBumpResult =
  | { readonly ok: true; readonly grant: HumanOriginGrant; readonly storeRoot: string }
  | { readonly ok: false; readonly reason: string };

function refuse(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason: `release-bump: ${reason}` };
}

export function mintReleaseBumpTemplateGrant(input: MintReleaseBumpInput): MintReleaseBumpResult {
  const dualMint = assertNoIndependentSessionAuthMint();
  if (dualMint.sessionAuthIsAuthority || dualMint.mintPath !== "mintHumanOriginGrant") {
    return refuse("dual authorization SoT is forbidden (#1095)");
  }
  const target = input.target.trim();
  if (target.length === 0) return refuse("template requires --target <version>");
  if (!SEMVER_RE.test(target)) {
    return refuse(
      `--target ${JSON.stringify(target)} must be one release version (no globs or ranges)`,
    );
  }
  const worktreeRaw = input.worktree.trim();
  if (worktreeRaw.length === 0) return refuse("template requires --worktree <absolute path>");
  if (GLOB_CHARS_RE.test(worktreeRaw)) return refuse("--worktree must not contain glob characters");
  if (!isAbsolute(worktreeRaw)) return refuse("--worktree must be an absolute path");
  const worktree = resolve(worktreeRaw);
  let isDir = false;
  try {
    isDir = existsSync(worktree) && statSync(worktree).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return refuse(`--worktree ${worktree} is not an existing directory`);
  const branch = input.branch.trim();
  if (branch.length === 0) return refuse("template requires --branch <name>");
  if (GLOB_CHARS_RE.test(branch) || /\s/.test(branch)) {
    return refuse("--branch must be one branch name without globs or whitespace");
  }
  const now = input.now ?? new Date();
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt !== null) {
    const when = Date.parse(expiresAt);
    if (Number.isNaN(when))
      return refuse(`--expires ${JSON.stringify(expiresAt)} is not a readable date`);
    if (when <= now.getTime())
      return refuse(`--expires ${JSON.stringify(expiresAt)} is not in the future`);
  }
  const store = resolveReleaseBumpStore(input.projectRoot, input.runGit ?? defaultGitRunner);
  if (!store.ok) return refuse(store.reason);
  const minted = mintHumanOriginGrant({
    projectRoot: store.root,
    actor: input.actor ?? "operator",
    operations: ["release-bump"],
    surfaces: [`${RELEASE_BUMP_VERSION_PREFIX}${target}`],
    branch,
    worktree,
    expiresAt,
    singleUse: true,
    eventRef: `template:${RELEASE_BUMP_TEMPLATE_NAME}`,
    now,
  });
  if (!minted.ok) return refuse(minted.reason);
  auditReleaseBump(store.root, {
    op: "mint",
    result: "allow",
    grant: minted.grant,
    message: `release-bump grant minted for ${target} on ${branch} at ${worktree}`,
    now,
  });
  return { ok: true, grant: minted.grant, storeRoot: store.root };
}

// ---------------------------------------------------------------------------
// Sidecar state: use record, reservation, spend

/** One path the verb wrote, as recorded on the grant's use record. */
export interface RecordedBumpPath {
  /** Project-relative POSIX path. */
  readonly path: string;
  /** Git blob id of the written bytes. */
  readonly blob: string;
  /** Git file mode, for example `100644`. */
  readonly mode: string;
}

export interface ReleaseBumpUseRecord {
  readonly baseSha: string;
  readonly mode: "version" | "pin";
  readonly oldVersion: string;
  readonly newVersion: string;
  readonly paths: readonly RecordedBumpPath[];
  readonly recordedAt: string;
}

export interface ReleaseBumpReservation {
  readonly baseSha: string;
  /** Full admitted set, including any changelog entry. */
  readonly paths: readonly string[];
  readonly reservedAt: string;
}

export interface ReleaseBumpSpend {
  readonly commit: string;
  readonly at: string;
}

export interface ReleaseBumpState {
  readonly schemaVersion: 1;
  readonly grantId: string;
  readonly record: ReleaseBumpUseRecord | null;
  readonly reservation: ReleaseBumpReservation | null;
  readonly spent: ReleaseBumpSpend | null;
}

function emptyState(grantId: string): ReleaseBumpState {
  return { schemaVersion: 1, grantId, record: null, reservation: null, spent: null };
}

function stateDir(storeRoot: string): string {
  return join(authzDir(storeRoot), RELEASE_BUMP_STATE_DIR);
}

export function releaseBumpStatePath(storeRoot: string, grantId: string): string {
  return join(stateDir(storeRoot), `${grantId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(rec: Record<string, unknown>, key: string): string | null {
  const v = rec[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

function parseUseRecord(value: unknown): ReleaseBumpUseRecord | null {
  const rec = asObject(value);
  if (rec === null) return null;
  const baseSha = str(rec, "baseSha");
  const oldVersion = str(rec, "oldVersion");
  const newVersion = str(rec, "newVersion");
  const recordedAt = str(rec, "recordedAt");
  const mode = rec.mode;
  if (baseSha === null || oldVersion === null || newVersion === null || recordedAt === null)
    return null;
  if (mode !== "version" && mode !== "pin") return null;
  if (!Array.isArray(rec.paths) || rec.paths.length === 0) return null;
  const paths: RecordedBumpPath[] = [];
  for (const raw of rec.paths) {
    const p = asObject(raw);
    const path = p === null ? null : str(p, "path");
    const blob = p === null ? null : str(p, "blob");
    const pmode = p === null ? null : str(p, "mode");
    if (path === null || blob === null || pmode === null) return null;
    paths.push({ path, blob, mode: pmode });
  }
  return { baseSha, mode, oldVersion, newVersion, paths, recordedAt };
}

function parseReservation(value: unknown): ReleaseBumpReservation | null {
  const rec = asObject(value);
  if (rec === null) return null;
  const baseSha = str(rec, "baseSha");
  const reservedAt = str(rec, "reservedAt");
  if (baseSha === null || reservedAt === null || !Array.isArray(rec.paths)) return null;
  const paths = rec.paths.filter((p): p is string => typeof p === "string");
  return paths.length === rec.paths.length ? { baseSha, paths, reservedAt } : null;
}

function parseSpend(value: unknown): ReleaseBumpSpend | null {
  const rec = asObject(value);
  if (rec === null) return null;
  const commit = str(rec, "commit");
  const at = str(rec, "at");
  return commit === null || at === null ? null : { commit, at };
}

/** Sidecar state of a grant; an absent file is the empty state, an unreadable one is null. */
export function readReleaseBumpState(storeRoot: string, grantId: string): ReleaseBumpState | null {
  const path = releaseBumpStatePath(storeRoot, grantId);
  if (!existsSync(path)) return emptyState(grantId);
  try {
    const rec = asObject(JSON.parse(readFileSync(path, "utf8")) as unknown);
    if (rec === null || rec.schemaVersion !== 1 || rec.grantId !== grantId) return null;
    const record = rec.record === null ? null : parseUseRecord(rec.record);
    const reservation = rec.reservation === null ? null : parseReservation(rec.reservation);
    const spent = rec.spent === null ? null : parseSpend(rec.spent);
    if (rec.record !== null && record === null) return null;
    if (rec.reservation !== null && reservation === null) return null;
    if (rec.spent !== null && spent === null) return null;
    return { schemaVersion: 1, grantId, record, reservation, spent };
  } catch {
    return null;
  }
}

export type MutateStateResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

/**
 * Read-modify-write of a grant's sidecar under the authz store write lock. The
 * callback gets the grant as it is on disk under the lock and returns the next
 * state (or a refusal). The same lock serializes concurrent admissions.
 */
export function mutateReleaseBumpState<T>(
  storeRoot: string,
  grantId: string,
  fn: (
    grant: HumanOriginGrant,
    state: ReleaseBumpState,
  ) => { readonly state: ReleaseBumpState; readonly value: T } | { readonly refuse: string },
  seams: { readonly saveGrantToo?: (grant: HumanOriginGrant) => HumanOriginGrant } = {},
): MutateStateResult<T> {
  const locked = withAuthzStoreWriteLock(storeRoot, (): MutateStateResult<T> => {
    const grant = loadGrant(storeRoot, grantId);
    if (grant === null) return { ok: false, reason: `grant ${grantId} is missing` };
    const state = readReleaseBumpState(storeRoot, grantId);
    if (state === null)
      return { ok: false, reason: `release-bump state of ${grantId} is unreadable` };
    const next = fn(grant, state);
    if ("refuse" in next) return { ok: false, reason: next.refuse };
    // Sidecar first: a failed sidecar write leaves the grant unspent and untouched. A
    // failed grant save after it leaves the sidecar spent, which every consumer reads
    // as spent (fail closed), and the next settle repeats the grant save.
    try {
      writeJsonContained(storeRoot, releaseBumpStatePath(storeRoot, grantId), next.state);
    } catch (err) {
      return {
        ok: false,
        reason: `release-bump state write failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (seams.saveGrantToo !== undefined) {
      const updated = seams.saveGrantToo(grant);
      const saved = saveGrantUnderStoreLock(storeRoot, updated);
      if (!saved.ok) return { ok: false, reason: saved.reason };
    }
    return { ok: true, value: next.value };
  });
  if ("ok" in locked && typeof locked.ok === "boolean") {
    return locked as MutateStateResult<T>;
  }
  return { ok: false, reason: "release-bump state lock was not acquired" };
}

// ---------------------------------------------------------------------------
// Grant selection

export type ReleaseBumpGrantRefusalCode =
  | "no-grant"
  | "wrong-binding"
  | "wrong-version"
  | "spent"
  | "expired"
  | "revoked"
  | "not-active";

export type SelectReleaseBumpGrantResult =
  | {
      readonly ok: true;
      readonly grant: HumanOriginGrant;
      readonly binding: ReleaseBumpBinding;
    }
  | {
      readonly ok: false;
      readonly code: ReleaseBumpGrantRefusalCode;
      readonly reason: string;
    };

/**
 * The live, unspent release-bump grant for this worktree and branch. With
 * `version` the grant must name it; without, any live grant of the binding
 * is returned (the admission names no version). A refusal names the one
 * reason that is closest to a match.
 */
export function selectReleaseBumpGrant(input: {
  readonly storeRoot: string;
  readonly worktree: string;
  readonly branch: string;
  readonly version?: string;
  readonly now?: Date;
}): SelectReleaseBumpGrantResult {
  const now = input.now ?? new Date();
  const all = listGrants(input.storeRoot)
    .map((grant) => ({ grant, binding: parseReleaseBumpBinding(grant) }))
    .filter(
      (x): x is { grant: HumanOriginGrant; binding: ReleaseBumpBinding } => x.binding !== null,
    );
  if (all.length === 0) {
    return {
      ok: false,
      code: "no-grant",
      reason: "no release-bump grant exists in the grant store",
    };
  }
  const here = all.filter(
    (x) =>
      sameWorktreePath(x.binding.worktree, input.worktree) && x.binding.branch === input.branch,
  );
  if (here.length === 0) {
    return {
      ok: false,
      code: "wrong-binding",
      reason: `no release-bump grant names worktree ${input.worktree} and branch ${input.branch}`,
    };
  }
  const named =
    input.version === undefined ? here : here.filter((x) => x.binding.version === input.version);
  if (named.length === 0) {
    return {
      ok: false,
      code: "wrong-version",
      reason: `the release-bump grant for this worktree and branch names ${here
        .map((x) => x.binding.version)
        .join(", ")}, not ${input.version}`,
    };
  }
  const active = new Set(listActiveHumanGrants(input.storeRoot, undefined, now).map((g) => g.id));
  // A sidecar that records a spend (or cannot be read) beats the grant file: a spend
  // whose grant save did not land yet is still spent. Fail closed.
  const sidecarSpent = named.filter((x) => {
    if (!active.has(x.grant.id)) return false;
    const state = readReleaseBumpState(input.storeRoot, x.grant.id);
    return state === null || state.spent !== null;
  });
  const live = named.filter(
    (x) => active.has(x.grant.id) && !sidecarSpent.some((s) => s.grant.id === x.grant.id),
  );
  if (live.length === 0 && sidecarSpent.length > 0) {
    const id = (sidecarSpent[0] as { grant: HumanOriginGrant }).grant.id;
    return {
      ok: false,
      code: "spent",
      reason: `release-bump grant ${id} is spent (or its state is unreadable)`,
    };
  }
  if (live.length > 0) {
    live.sort((a, b) => b.grant.origin.mintedAt.localeCompare(a.grant.origin.mintedAt));
    const first = live[0] as { grant: HumanOriginGrant; binding: ReleaseBumpBinding };
    return { ok: true, grant: first.grant, binding: first.binding };
  }
  const probe = named[0] as { grant: HumanOriginGrant; binding: ReleaseBumpBinding };
  const sem = probe.grant.semantics;
  if (sem.revokedAt !== null) {
    return {
      ok: false,
      code: "revoked",
      reason: `release-bump grant ${probe.grant.id} was revoked`,
    };
  }
  if (sem.usedAt !== null) {
    return {
      ok: false,
      code: "spent",
      reason: `release-bump grant ${probe.grant.id} is spent (used ${sem.usedAt})`,
    };
  }
  if (sem.expiresAt !== null && Date.parse(sem.expiresAt) <= now.getTime()) {
    return {
      ok: false,
      code: "expired",
      reason: `release-bump grant ${probe.grant.id} expired ${sem.expiresAt}`,
    };
  }
  return {
    ok: false,
    code: "not-active",
    reason: `release-bump grant ${probe.grant.id} is not active (pinned out or under a UAT lease)`,
  };
}

// ---------------------------------------------------------------------------
// Spend

/** Mark the grant spent with the commit sha, under the store lock. Idempotent. */
export function markReleaseBumpSpent(input: {
  readonly storeRoot: string;
  readonly grantId: string;
  readonly commit: string;
  readonly now?: Date;
}): MutateStateResult<{ readonly grant: HumanOriginGrant; readonly already: boolean }> {
  const at = utcIso(input.now);
  return mutateReleaseBumpState<{ readonly grant: HumanOriginGrant; readonly already: boolean }>(
    input.storeRoot,
    input.grantId,
    (grant, state) => {
      if (state.spent !== null) return { state, value: { grant, already: true } };
      const used: HumanOriginGrant = {
        ...grant,
        semantics: { ...grant.semantics, usedAt: grant.semantics.usedAt ?? at },
      };
      return {
        state: {
          ...state,
          reservation: null,
          spent: { commit: input.commit, at },
        },
        value: { grant: used, already: false },
      };
    },
    {
      saveGrantToo: (grant) =>
        grant.semantics.usedAt !== null
          ? grant
          : { ...grant, semantics: { ...grant.semantics, usedAt: at } },
    },
  );
}
