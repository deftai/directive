/**
 * Worktree occupancy lease (#3433).
 *
 * Ritual-state is "this session completed ceremony." Occupancy is "who may
 * mutate this tree right now." Those lifetimes differ; do not overload
 * ritual-state.json. Ordinary end is occupancy:release / session:end (#3604).
 *
 * Fidelity (#3729 Prefer-A / decision record host-payload identity): this is
 * advisory coordination for accidental same-machine collision, not same-user
 * authorization. Text that implies protection against a determined same-user
 * actor is wrong. Non-goals for #3729: do not convert occupancy into
 * presented-host-key / same-user auth; do not fail-close every product write
 * without a migration posture (#3156); do not claim #4625/#4624/#4667/#4993 as
 * AC discharge.
 *
 * What this boundary is (#3755): a cooperative bearer-id boundary, not a
 * lineage. The lease admits whoever presents an id the record itself names —
 * the occupant's id, or a child id the occupant granted — so possession of a
 * string is the whole credential. Nothing here observes parentage, so a
 * dispatched child is admitted because a grant records it, never because it
 * inherited the holder's rights. Membership is explicit, attributable and
 * expiring (`grantOccupancyMembership`), and it admits writes only: release,
 * steal, heartbeat and cohort close-out stay owner-only, so a grant cannot be
 * spent on the lease itself. Child-initiated join queuing stays out of scope —
 * the owner issues membership; the child does not request it. Ritual state is
 * still single-owner, so a member writes under the occupant's ceremony: the
 * composite hook write gate measures the tree's verified ritual owner against
 * the occupant that issued the grant, not against the writer.
 *
 * Parent and child, answered per identity-source kind (#3954, and it does not
 * have one answer). On a `host-env` host the parent and its dispatched children
 * are different actors, because the host publishes a different id into each
 * agent session. The answer there is identity, not automatic membership: each
 * side resolves its own owner through the shared lookup chain below and claims
 * its own worktree, which is where the dispatch envelope already puts it.
 * After an implement-class Grok child claims dest and the parent tool returns,
 * dest occupancy.json can still be live under the child host-env id (#4782).
 * spawn_subagent persist is dest-lock plus a parent-owner dispatch record; this
 * file is the child later claim. Swarm close-out stays launcher occupancy
 * only. Dest-linger close-out is leftover #4792.
 * Membership stays explicit and owner-issued for the deliberate same-tree case,
 * and it stays affordable only that way -- 32 grants at a four-hour TTL against
 * a twenty-minute lease means granting on every dispatch exhausts a busy
 * parent's lease inside a day. The revocation trigger is therefore the owner's
 * own `occupancy:grant --revoke`, or expiry; releasing a child's lease on its
 * terminal event is dispatcher lifecycle in `child-occupancy.ts` (#3999).
 * On a `payload` host parent and subagents share one id, so there is no foreign
 * child lease to admit and nothing to grant -- and the live consequence is the
 * inverse one: `owns` is true for both, so a parent's `occupancy:release`
 * removes a working child's lease mid-flight with no denial. That is a property
 * of shared host identity, not of this module; a bearer boundary cannot
 * distinguish two processes presenting one string.
 *
 * Concurrency model:
 * - Assumptions: local filesystem; cooperating processes on one machine.
 * - Guarantees: mutual exclusion under crash-free operation; detect-and-abort
 *   if the sidecar lock is compromised (fence before rename/unlink).
 * - Non-goals: network filesystems; Byzantine processes; perfect off-Linux
 *   PID-reuse detection (hard age cap — `OCCUPANCY_MAX_LEASE_MS` — plus fence
 *   instead).
 * - Residual: the write gate authorizes a write it does not itself perform, so
 *   no verdict is atomic with the write. A takeover that publishes after the
 *   allow — including one already holding the lock but not yet written — is
 *   outside what this gate can see. Closing that would mean denying every
 *   owner whose lease file is momentarily locked, which is the load-shedding
 *   regression #3736 fixed. The bound is the TTL, not the gate.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  enforceConsumerHeaderPlaceholderAtCompletionChokepoint,
  enforceConsumerHeaderPlaceholderWhenProductEvidence,
} from "../check/consumer-header-placeholder.js";
import { productMutationCompletionMarkerPath } from "../check/product-mutation-completion.js";
import { containedRemove, containedWrite } from "../fs/contained-write.js";
import { assertWriteTargetSafe } from "../fs/projection-containment.js";
import { assertAppendLockOwned, type LockDeps, withAppendLock } from "../slice/lock.js";
import { SWARM_WORKER_ROLES, type SwarmWorkerRole } from "../swarm/routing.js";
import { recordChildOccupancyLease } from "./child-occupancy.js";
import { canonicalPathIdentity, worktreePathOrNull } from "./git.js";
import {
  ambientHostSessionOwner,
  canonicalHostSessionId,
  claimsHostSessionIdShape,
  detectDeclaredIdentityHosts,
  HOST_IDENTITY_PROVIDERS,
  type HookHostIdentityProvider,
  isUsableHostSessionId,
  parseCanonicalHostSessionId,
  printCompanionHostOwner,
} from "./host-session-owner.js";
import { stableJson } from "./json.js";
import {
  isLinkedWorktreePath,
  isMainWorktreePath,
  listLinkedWorktreeCheckouts,
  mainWorktreeRoot,
} from "./main-worktree.js";
import { readRitualState } from "./ritual-sentinel.js";
import { parseTimestamp, timestampIso } from "./time.js";

export const OCCUPANCY_SCHEMA_VERSION = 1;
export const OCCUPANCY_RELPATH = [".deft", "occupancy.json"] as const;
/**
 * Harbor / cell bootstrap signal (#5544 Prefer-A): a declared agent host will
 * attach to this tree. Claimer surface is Harbor ritual applying
 * `applyWorktreeOccupancy`. When set, last-resort UUID mint is refused so the
 * later host can self-claim.
 */
export const DEFT_EXPECTED_DECLARED_HOST_ATTACH = "DEFT_EXPECTED_DECLARED_HOST_ATTACH";
/** Worktree applying-host record for multi-host PreToolUse deposits (#5676). */
export const APPLYING_HOST_RELPATH = [".deft", "applying-host.json"] as const;
export const APPLYING_HOST_SCHEMA = "deft.applying-host.v1" as const;
/**
 * Applying-host staleness floor (#5676). Mirrors tip ritual staleness (8h) so a
 * reconnect SessionStart / read-only session:start republish stays in the same
 * recovery window as ceremony re-arm; UUID residual stays under #5544.
 */
export const APPLYING_HOST_STALE_MS = Number("8") * 60 * 60 * 1000;
/** Crash recovery TTL: 20 minutes without heartbeat (15–30 window). */
export const OCCUPANCY_TTL_MS = 20 * 60 * 1000;
/**
 * Owner-allow re-stamp floor (#3599). The write gate runs on every gated write,
 * so refreshing unconditionally would rewrite the lease file per keystroke-scale
 * event. A quarter of the TTL bounds that without shortening the safe window:
 * a write at any age past this floor resets the clock, so an owner that writes
 * at least once per TTL never expires.
 */
export const OCCUPANCY_REFRESH_AFTER_MS = OCCUPANCY_TTL_MS / 4;
/** Owner-allow staleness warning floor: three quarters of the TTL (#3599). */
export const OCCUPANCY_STALE_WARN_MS = (OCCUPANCY_TTL_MS * 3) / 4;
/**
 * Absolute lease age cap, keyed on `claimedAt` and independent of refresh
 * (#3599 / #5413). Occupancy admits whoever presents the occupant's session id,
 * so "the owner is still writing" only proves that some process holds that
 * string. Without a bound on claim age, refresh would turn the heartbeat TTL —
 * the sole mechanism that reclaims a worktree from a dead session — into
 * something a writer can extend forever.
 *
 * Seventy-two TTLs is twenty-four hours, sized for the common evening→next-
 * afternoon gap (16–20h) rather than only a 23:00→09:00 handoff. Refresh keys
 * on writes (and #3987 non-write heartbeat), so an agent that finishes overnight
 * and waits for its operator is alive, correct, and silent — it stops refreshing
 * while staying entirely legitimate. Twenty-four hours still bounds reclaim
 * inside a day. Reaching the cap costs the owner one re-claim, not its work.
 *
 * Known limitation: a pure time cap cannot tell a stalled-but-live owner from a
 * dead one when the only signal on this path is a write. Owner-liveness (#3987)
 * already refreshes `heartbeat_at` on non-write activity without moving
 * `claimed_at`; extending that signal to reset `claimed_at` would dissolve the
 * unbounded-lease bound the cap exists for (PID-reuse defense) and needs its
 * own migration — not a still-larger number here. #5413 raises the default for
 * overnight idle; same-session primary residue reclaim covers reclaim after the
 * cap or heartbeat-stale without an operator exception.
 */
export const OCCUPANCY_MAX_LEASE_MS = OCCUPANCY_TTL_MS * 72;

/**
 * Lease-versus-ritual lifetime pin (#3729 Prefer-A Bound AC1).
 *
 * Tip remeasure: `OCCUPANCY_TTL_MS` is 20 minutes; policy default
 * `DEFAULT_SESSION_RITUAL_STALENESS_HOURS` is 8 hours → 24:1. Prefer-A does not
 * restate the Recut body 4h / 12:1 figures. Ritual outlives the lease so
 * ceremony can span idle gaps; occupancy TTL stays short so a dead holder frees
 * the tree. Heartbeat refresh (#3599) renews live owners on the hook path; the
 * absolute age cap bounds the far end. The residual gap is deliberate under
 * advisory coordination — closing it by fail-closing every product write needs
 * a migration posture (#3156), which this Bound does not select.
 *
 * Authoritative ritual-hours resolver remains `DEFAULT_SESSION_RITUAL_STALENESS_HOURS`
 * in `policy/index.ts`; this pin mirrors that tip default. `Number("8")` avoids a
 * new numeric-const fact (#4541) and avoids importing the policy barrel (cycle).
 */
export const OCCUPANCY_PINNED_RITUAL_STALENESS_HOURS = Number("8");
export const OCCUPANCY_VS_RITUAL_TTL_RATIO =
  (OCCUPANCY_PINNED_RITUAL_STALENESS_HOURS * 60 * 60 * 1000) / OCCUPANCY_TTL_MS;
export const OCCUPANCY_VS_RITUAL_LIFETIME_RATIONALE =
  "Occupancy TTL (20m) detects abandonment; ritual staleness (8h tip default) spans " +
  "idle ceremony. 24:1 is intentional under advisory coordination (#3729 Prefer-A). " +
  "Do not raise TTL to close the gap; do not fail-close every product write without " +
  "a migration posture (#3156).";

/**
 * Two-axis unknown-actor policy (#3729 Prefer-A Bound AC3).
 *
 * - Unknown lease (absent or not live): fail open. A free tree admits writers
 *   under advisory coordination; requiring a held lease would convert every
 *   owner whose TTL lapsed while ritual remains valid into a universal deadlock.
 * - Unknown identity (live lease, stranger presenter): fail closed. Exclusion
 *   against a named foreign occupant is the whole point of the lease.
 *
 * Deny / warn / auto-claim selection: Prefer-A leaves fail-open as the
 * coordination contract (option b). Auto-claim stays a later posture change
 * with its own migration; this Bound does not select it. Retires the #4625
 * "write-gate fail-open leftover stays #3729" park by documenting the choice.
 */
export const OCCUPANCY_UNKNOWN_LEASE_POLICY = "fail-open" as const;
export const OCCUPANCY_UNKNOWN_IDENTITY_POLICY = "fail-closed" as const;
export const OCCUPANCY_FREE_TREE_SELECTION = "documented-fail-open" as const;
export const OCCUPANCY_TWO_AXIS_POLICY_RATIONALE =
  "Advisory coordination: unknown lease fails open so idle owners are not " +
  "universal deadlocks; unknown identity fails closed so a live named occupant " +
  "still excludes strangers. Prefer-A selects documented fail-open over auto-claim.";

/**
 * Mutation-surface matrix (#3729 Prefer-A Bound AC2).
 *
 * Occupancy is not universal on every mutation path. A change confined to
 * `evaluateOccupancyWriteGate` alone does not discharge this limb — tip call
 * sites in the dispatcher / spawn seam must match these rows.
 */
export type OccupancyMutationSurface =
  | "hook-gated-tool-writes"
  | "spawn-tools"
  | "shell-dest-forms"
  | "push-merge-runtime-authority";

export type OccupancyMutationConsult =
  | "write-gate"
  | "dest-consult-or-hard-coded-allow"
  | "opt-in-shellDestForms-enforce"
  | "not-consulted";

export interface OccupancyMutationSurfaceRow {
  readonly surface: OccupancyMutationSurface;
  readonly consult: OccupancyMutationConsult;
  /** Repo-relative path whose tip source the assertion test reads. */
  readonly tipRelpath: string;
  /** Substrings that must appear in that tip source. */
  readonly tipMarkers: readonly string[];
  readonly note: string;
}

export const OCCUPANCY_MUTATION_SURFACE_MATRIX: readonly OccupancyMutationSurfaceRow[] = [
  {
    surface: "hook-gated-tool-writes",
    consult: "write-gate",
    tipRelpath: "packages/core/src/hooks/dispatcher.ts",
    tipMarkers: ["evaluateOccupancyWriteGate(effectiveRoot,"],
    note: "Edit/Write and other inspectMutationGates direct writes consult evaluateOccupancyWriteGate.",
  },
  {
    surface: "spawn-tools",
    consult: "dest-consult-or-hard-coded-allow",
    tipRelpath: "packages/core/src/hooks/dispatcher.ts",
    tipMarkers: ["consultImplementSpawnOccupancy(", "const occupancyGate = isSpawnTool(toolName)"],
    note:
      "SPAWN_TOOL_NAMES hard-code allow on the parent-tree write gate inside inspectMutationGates; " +
      "implement-class spawn consults destination occupancy via consultImplementSpawnOccupancy. " +
      "Process-only critic skips dest occupancy.",
  },
  {
    surface: "shell-dest-forms",
    consult: "opt-in-shellDestForms-enforce",
    tipRelpath: "packages/core/src/hooks/dispatcher.ts",
    tipMarkers: ["decideShellDestFormsThenRuntimeAuthority", 'shellDestForms === "enforce"'],
    note:
      "Recognized Shell dest-forms reach inspectMutationGates only when " +
      "plan.policy.runtimeAuthority.shellDestForms is enforce (default off).",
  },
  {
    surface: "push-merge-runtime-authority",
    consult: "not-consulted",
    tipRelpath: "packages/core/src/hooks/dispatcher.ts",
    tipMarkers: [
      "decideShellOrMcpRuntimeAuthority",
      "return decideShellOrMcpRuntimeAuthority(input, toolName, seams);",
    ],
    note: "Classifiable push/merge route to runtimeAuthority (#2711); occupancy is not consulted.",
  },
];

export const OCCUPANCY_INTENTS = ["mutation", "swarm", "review"] as const;
export type OccupancyIntent = (typeof OCCUPANCY_INTENTS)[number];
/** Trusted primary-checkout claim exceptions (#4066). `--read-only` never claims. */
export const PRIMARY_CLAIM_EXCEPTIONS = [
  "release-cut",
  "policy-restore",
  "operator-default-branch",
] as const;
export type PrimaryClaimException = (typeof PRIMARY_CLAIM_EXCEPTIONS)[number];
export function isPrimaryClaimException(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return false;
  return (PRIMARY_CLAIM_EXCEPTIONS as readonly string[]).includes(value.trim());
}
export const OCCUPANCY_JOIN_PROTOCOLS = ["none", "heartbeat-file", "parent-message"] as const;
export type OccupancyJoinProtocol = (typeof OCCUPANCY_JOIN_PROTOCOLS)[number];
/**
 * Default life of a grant (#3755), sized by one dispatched unit of work:
 * implement, open the PR, run the review cycle. Four hours is a third of the
 * absolute lease cap, so a grant that outlives its child still dies well inside
 * the lease that issued it, and re-granting costs the owner one command.
 */
export const OCCUPANCY_GRANT_TTL_MS = 4 * 60 * 60 * 1000;
/**
 * Grants a single lease may carry (#3755). Bounded because the list is rewritten
 * into the lease file on every touch and the topology it serves is a nuclear
 * family (#3155), not a mesh — a lease needing more than this is a design
 * problem, not a capacity one.
 */
export const OCCUPANCY_MAX_GRANTS = 32;

/**
 * A child admitted to the owner's lease (#3755). The five recorded fields are
 * the point: possession of a session string proves nothing about who is behind
 * it, so admission has to name the owner that issued it, the child it admits,
 * the tree it covers, the role it was dispatched for, and when it stops being
 * true. A grant admits writes; it never admits administration.
 *
 * `worktreePath` is recorded rather than assumed. Spawned mutating children
 * take a reserved linked worktree (#4066); same-tree membership stays reachable
 * only as the documented primary-path exception, not as the default.
 */
export interface OccupancyGrant {
  readonly ownerSessionId: string;
  readonly childSessionId: string;
  readonly worktreePath: string;
  readonly role: SwarmWorkerRole;
  readonly expiresAt: Date;
  /** Per-actor host of the granted child, mirroring the occupant's own field. */
  readonly host: string;
  /** Per-actor address of the granted child, mirroring the occupant's own field. */
  readonly address: string;
  /** How this child reports back, from the parked join vocabulary. */
  readonly joinProtocol: OccupancyJoinProtocol;
}

/**
 * Who the presented id is to this lease (#3755). `member` is the only thing a
 * grant buys, and it buys it for writes alone.
 */
export type OccupancyAdmission = "owner" | "member" | "stranger";

export interface OccupancyRecord {
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly worktreePath: string;
  readonly intent: OccupancyIntent;
  readonly claimedAt: Date;
  readonly heartbeatAt: Date;
  /**
   * Last gated product write under this lease — by the owner or by a granted
   * member (#3599 / #3755) — or null when none is recorded. Distinct from
   * `heartbeatAt`, which any lease touch advances.
   * Coarse to `OCCUPANCY_REFRESH_AFTER_MS`: a write inside that floor does not
   * re-stamp, so the recorded time can trail the true last write by up to the
   * refresh interval.
   */
  readonly lastWriteAt: Date | null;
  /**
   * How the occupant was bound at claim time (#4431). Absent on pre-#4431
   * records. Denial text keys on this rather than on write history: a live
   * peer that has claimed and not yet written is not a minted phantom.
   */
  readonly identityProvenance: OccupancyIdentityProvenance | null;
  readonly host: string;
  readonly address: string;
  readonly retainCapable: boolean;
  readonly joinProtocol: OccupancyJoinProtocol;
  /** Children the occupant admitted to this lease for writes (#3755). */
  readonly grants: readonly OccupancyGrant[];
  readonly raw: Record<string, unknown>;
}

export type OccupancyAction =
  | "claimed"
  | "heartbeat"
  | "stolen"
  | "denied"
  | "released"
  | "granted"
  | "revoked";

export interface OccupancyDecision {
  readonly action: OccupancyAction;
  readonly sessionId: string;
  readonly record: OccupancyRecord | null;
  readonly path: string;
  readonly message: string;
  readonly code: number;
}

/** The verb and arguments a caller invoked, for a copy-paste re-run line (#6647). */
export interface OccupancyInvocation {
  readonly verb: string;
  readonly args: readonly string[];
}

export interface ApplyOccupancyInput {
  readonly sessionId?: string;
  /** Checkout root inspected for conditional host deposits such as `.pi/` (#7772). */
  readonly projectRoot?: string;
  /** Invoked verb and argv, used only to print the full re-run command (#6647). */
  readonly invocation?: OccupancyInvocation;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  readonly intent?: OccupancyIntent;
  readonly newSessionId?: () => string;
  readonly steal?: boolean;
  readonly confirm?: boolean;
  readonly occupant?: string;
  readonly host?: string;
  readonly address?: string;
  readonly retainCapable?: boolean;
  readonly joinProtocol?: OccupancyJoinProtocol;
  /** Record this touch as a product write, not only a heartbeat (#3599). */
  readonly markWrite?: boolean;
  /**
   * When false, evaluate only (including confirmed steal) without writing.
   * #4624: a process that will not present the later hook owner skip-claims
   * this way (`session:start --read-only`) instead of persisting a minted lease.
   */
  readonly write?: boolean;
  /** Test seam for lock wait / timeout. */
  readonly lockDeps?: LockDeps;
  /**
   * Closed exception enum for claiming the primary checkout (#4066). Trusted
   * producer: session:start CLI argv (`--primary-claim-exception`). Spawn JSON
   * cannot name this field; inspectSpawnDestination and consult must not read
   * an exception key.
   */
  readonly primaryClaimException?: PrimaryClaimException | string;
  /** Claim-time identity provenance to persist on a fresh lease (#4431). */
  readonly identityProvenance?: OccupancyIdentityProvenance | null;
  /**
   * #5544 Prefer-A: Harbor/bootstrap expects a declared agent host to attach.
   * Forbids last-resort mint on this tree. Exact later host `--session-id` bind
   * remains the only pre-attach mutation exception (not a host-family namespace).
   */
  readonly expectedDeclaredHostAttach?: boolean;
}

export function occupancyPath(projectRoot: string): string {
  return join(resolve(projectRoot), ...OCCUPANCY_RELPATH);
}

export function applyingHostPath(projectRoot: string): string {
  return join(resolve(projectRoot), ...APPLYING_HOST_RELPATH);
}

/**
 * How the applying host published its id (#5676 Prefer-A / #4708).
 *
 * `native` is a payload or host-env owner without GROK_HOOK_EVENT.
 * `grok-hook-event` is Claude→grok vendor-compat when GROK_HOOK_EVENT is set.
 * Leftover GROK_SESSION_ID alone must not flip a native Cursor record to Claude.
 */
export type ApplyingHostTransport = "native" | "grok-hook-event";

export interface ApplyingHostRecord {
  readonly schema: typeof APPLYING_HOST_SCHEMA;
  readonly provider: HookHostIdentityProvider;
  readonly rawSessionId: string;
  readonly applyingHostSessionId: string;
  readonly claimed_at: string;
  readonly transport: ApplyingHostTransport;
}

export type ApplyingHostRead =
  | { readonly status: "missing"; readonly record: null }
  | { readonly status: "invalid"; readonly record: null; readonly message: string }
  | { readonly status: "ok"; readonly record: ApplyingHostRecord }
  | { readonly status: "stale"; readonly record: ApplyingHostRecord; readonly message: string };

export type ApplyingHostLifecycleAdmission =
  | {
      readonly kind: "enforce";
      readonly record: ApplyingHostRecord;
      readonly matchingDeposit: boolean;
    }
  | {
      readonly kind: "soft-pass";
      readonly record: ApplyingHostRecord;
      readonly reason: "non-matching-deposit-names-applying-host";
    }
  | {
      /** Deposit equals live lease holder; map onto dispatcher liveOwnerBypass (#6101). */
      readonly kind: "live-owner-cleanup";
      readonly record: ApplyingHostRecord;
    }
  | {
      /**
       * No-lease fresh applying-host is advisory (#6143). Other-provider bare
       * lifecycle may proceed and republish; never bind as foreign-owner.
       */
      readonly kind: "advisory-takeover";
      readonly record: ApplyingHostRecord;
      readonly callerSessionId: string | null;
    }
  | {
      readonly kind: "foreign-owner";
      readonly record: ApplyingHostRecord;
      readonly namedSessionId: string | null;
      readonly message: string;
    }
  | {
      readonly kind: "repair";
      readonly record: ApplyingHostRecord | null;
      readonly message: string;
    }
  | { readonly kind: "absent"; readonly record: null };

/** Discriminated publish outcome (#6101 Prefer-A Recut-2 / #6143); distinct from non-canonical null. */
export type PublishApplyingHostResult =
  | { readonly status: "published"; readonly record: ApplyingHostRecord }
  | {
      readonly status: "deferred";
      readonly reason: "live-foreign-occupant" | "foreign-fresh-claim";
      readonly liveSessionId: string;
      readonly attemptedSessionId: string;
    };

/**
 * Canonical-id publish surface for session:start (#6143).
 * Collapses foreign-fresh-claim into live-foreign-occupant so callers that only
 * model lease deferral still typecheck; direct publishApplyingHost keeps the
 * foreign-fresh discriminator.
 */
export type PublishApplyingHostFromCanonicalResult =
  | { readonly status: "published"; readonly record: ApplyingHostRecord }
  | {
      readonly status: "deferred";
      readonly reason: "live-foreign-occupant";
      readonly liveSessionId: string;
      readonly attemptedSessionId: string;
    };

export type ClearApplyingHostResult =
  | { readonly status: "cleared"; readonly previousSessionId: string }
  | { readonly status: "missing" }
  | { readonly status: "denied"; readonly message: string; readonly record: ApplyingHostRecord };

function isHookHostIdentityProvider(value: string): value is HookHostIdentityProvider {
  return (HOST_IDENTITY_PROVIDERS as readonly string[]).includes(value);
}

function parseApplyingHostPayload(payload: unknown): ApplyingHostRecord | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const row = payload as Record<string, unknown>;
  if (row.schema !== APPLYING_HOST_SCHEMA) return null;
  if (typeof row.provider !== "string" || !isHookHostIdentityProvider(row.provider)) return null;
  if (typeof row.rawSessionId !== "string" || !isUsableHostSessionId(row.rawSessionId)) return null;
  if (typeof row.applyingHostSessionId !== "string") return null;
  if (typeof row.claimed_at !== "string" || parseTimestamp(row.claimed_at) === null) return null;
  const transport: ApplyingHostTransport =
    row.transport === "grok-hook-event" ? "grok-hook-event" : "native";
  const expected = canonicalHostSessionId(row.provider, row.rawSessionId);
  if (row.applyingHostSessionId !== expected) return null;
  return {
    schema: APPLYING_HOST_SCHEMA,
    provider: row.provider,
    rawSessionId: row.rawSessionId,
    applyingHostSessionId: expected,
    claimed_at: row.claimed_at,
    transport,
  };
}

/** Read the worktree applying-host record (#5676). */
export function readApplyingHost(projectRoot: string, now: Date = new Date()): ApplyingHostRead {
  const path = applyingHostPath(projectRoot);
  try {
    if (!existsSync(path)) return { status: "missing", record: null };
  } catch {
    return { status: "missing", record: null };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, { encoding: "utf8" }));
  } catch {
    return {
      status: "invalid",
      record: null,
      message:
        "applying-host record is unreadable; republish via SessionStart or read-only session:start",
    };
  }
  const record = parseApplyingHostPayload(payload);
  if (record === null) {
    return {
      status: "invalid",
      record: null,
      message:
        "applying-host record is malformed; republish via SessionStart or read-only session:start",
    };
  }
  const claimedAt = parseTimestamp(record.claimed_at);
  if (claimedAt === null) {
    return {
      status: "invalid",
      record: null,
      message:
        "applying-host record has invalid claimed_at; republish via SessionStart or read-only session:start",
    };
  }
  if (now.getTime() - claimedAt.getTime() > APPLYING_HOST_STALE_MS) {
    return {
      status: "stale",
      record,
      message: formatApplyingHostRepairDiagnostic("stale"),
    };
  }
  return { status: "ok", record };
}

/**
 * Supported repair when the applying-host record is missing, stale, or
 * conflicting (#5676 Prefer-A Recut-5). Mutation session:start is reinforcement
 * only — first publication is SessionStart or read-only session:start.
 *
 * When a live foreign occupant holds the lease (#6101), do not prescribe another
 * owner's session-id republish recipe — name the incumbent and supported exits.
 */
export function formatApplyingHostRepairDiagnostic(
  reason: "missing" | "stale" | "conflicting" | "invalid" = "missing",
  opts: {
    readonly liveSessionId?: string | null;
    readonly callerSessionId?: string | null;
  } = {},
): string {
  const subject =
    reason === "missing"
      ? "Applying-host record is missing"
      : reason === "stale"
        ? "Applying-host record is stale"
        : reason === "conflicting"
          ? "Applying-host record conflicts with this host session"
          : "Applying-host record is invalid";
  const live = opts.liveSessionId?.trim() || null;
  const caller = opts.callerSessionId?.trim() || null;
  if (live !== null && live !== caller) {
    return (
      `${subject}. Live occupant ${live} still holds this worktree. ` +
      "Supported exits: that owner runs occupancy:release / session:end, or wait for lease TTL. " +
      "Do not republish applying-host with another owner's session-id."
    );
  }
  // #7579: never print the record's id or a placeholder; name only the caller's
  // own id and the supported release exit.
  const own = caller ?? "your own host session id";
  return (
    `${subject}. Republish via host SessionStart reconnect and/or ` +
    `\`deft session:start --read-only --session-id=${own}\` ` +
    "before retrying mutation lifecycle, or clear the claim with `deft applying-host:release`. " +
    "Use only your own session id; do not use another session's id. " +
    "UUID / Harbor residuals stay under #5544."
  );
}

export interface PublishApplyingHostInput {
  readonly provider: HookHostIdentityProvider;
  readonly rawSessionId: string;
  readonly claimedAt?: Date;
  readonly transport?: ApplyingHostTransport;
  /**
   * SessionStart soft-claim / lease-backed takeover may replace a different
   * provider's fresh no-lease record (#6143). Read-only bootstrap must omit this
   * so it cannot displace that soft claim.
   */
  readonly allowForeignTakeover?: boolean;
}

/**
 * Write/replace the worktree applying-host record (#5676 / #6101 / #6143).
 *
 * Under the occupancy writer lock, skip when a live foreign occupant holds the
 * lease — keyed to the canonical session id being written. Without
 * `allowForeignTakeover`, also skip replacing a different provider's fresh
 * no-lease claim (RO SessionStart must not displace). No unlocked write
 * fallback. Deferred is distinct from non-canonical null on the FromCanonical path.
 */
export function publishApplyingHost(
  projectRoot: string,
  input: PublishApplyingHostInput,
): PublishApplyingHostResult {
  if (!isUsableHostSessionId(input.rawSessionId)) {
    throw new Error("publishApplyingHost: rawSessionId is not a usable host session id");
  }
  const root = resolve(projectRoot);
  const claimedAt = input.claimedAt ?? new Date();
  const record: ApplyingHostRecord = {
    schema: APPLYING_HOST_SCHEMA,
    provider: input.provider,
    rawSessionId: input.rawSessionId,
    applyingHostSessionId: canonicalHostSessionId(input.provider, input.rawSessionId),
    claimed_at: timestampIso(claimedAt),
    transport: input.transport ?? "native",
  };
  return withOccupancyLock(root, (fence) => {
    const live = liveOccupant(root, claimedAt);
    if (live !== null && live.sessionId !== record.applyingHostSessionId) {
      return {
        status: "deferred" as const,
        reason: "live-foreign-occupant" as const,
        liveSessionId: live.sessionId,
        attemptedSessionId: record.applyingHostSessionId,
      };
    }
    const existing = readApplyingHost(root, claimedAt);
    if (
      existing.status === "ok" &&
      existing.record.provider !== record.provider &&
      live?.sessionId !== record.applyingHostSessionId &&
      input.allowForeignTakeover !== true
    ) {
      return {
        status: "deferred" as const,
        reason: "foreign-fresh-claim" as const,
        liveSessionId: existing.record.applyingHostSessionId,
        attemptedSessionId: record.applyingHostSessionId,
      };
    }
    fence();
    const target = applyingHostPath(root);
    assertWriteTargetSafe(root, target);
    const dir = dirname(target);
    const tmpName = join(dir, `.applying-host.${process.pid}.json.tmp`);
    const text = `${stableJson(record, 2)}\n`;
    try {
      containedWrite({ root, target: tmpName, data: text, mode: "create" });
      renameSync(tmpName, target);
    } finally {
      try {
        rmSync(tmpName, { force: true });
      } catch {
        /* best-effort cleanup of tmp only */
      }
    }
    return { status: "published" as const, record };
  });
}

/**
 * Publish from a canonical `host:<provider>:v1:<base64url>` owner (#5676 / #6101 / #6143).
 * Returns null when the id is not canonical (opaque UUID leftovers stay #5544).
 * Deferred live-foreign / foreign-fresh skip is a discriminated result, never collapsed into null.
 */
export function publishApplyingHostFromCanonicalSessionId(
  projectRoot: string,
  sessionId: string,
  opts: {
    readonly claimedAt?: Date;
    readonly transport?: ApplyingHostTransport;
    readonly allowForeignTakeover?: boolean;
  } = {},
): PublishApplyingHostFromCanonicalResult | null {
  const parsed = parseCanonicalHostSessionId(sessionId.trim());
  if (parsed === null) return null;
  const result = publishApplyingHost(projectRoot, {
    provider: parsed.provider,
    rawSessionId: parsed.rawSessionId,
    claimedAt: opts.claimedAt,
    transport: opts.transport,
    allowForeignTakeover: opts.allowForeignTakeover,
  });
  if (result.status === "published") {
    return result;
  }
  // Collapse foreign-fresh-claim for session:start's narrower deferred report.
  return {
    status: "deferred",
    reason: "live-foreign-occupant",
    liveSessionId: result.liveSessionId,
    attemptedSessionId: result.attemptedSessionId,
  };
}

/**
 * Clear the worktree applying-host record (#6143).
 *
 * Owner match always clears. With no live foreign occupant, any presented caller
 * may clear an abandoned no-lease soft claim. Live foreign lease keeps the
 * record (#5913 / #6101 keep-outs).
 */
export function clearApplyingHost(
  projectRoot: string,
  input: {
    readonly sessionId?: string | null;
    readonly now?: Date;
    readonly lockDeps?: LockDeps;
  } = {},
): ClearApplyingHostResult {
  const root = resolve(projectRoot);
  const now = input.now ?? new Date();
  const caller = input.sessionId?.trim() || null;
  return withOccupancyLock(
    root,
    (fence) => {
      const read = readApplyingHost(root, now);
      if (read.status === "missing") {
        return { status: "missing" as const };
      }
      if (read.status === "invalid" || read.record === null) {
        fence();
        containedRemove({ root, target: applyingHostPath(root) });
        return { status: "cleared" as const, previousSessionId: "<invalid>" };
      }
      const record = read.record;
      const live = liveOccupant(root, now);
      const liveId = live?.sessionId ?? null;
      const owns = caller !== null && caller === record.applyingHostSessionId;
      if (!owns && liveId !== null && liveId !== caller) {
        return {
          status: "denied" as const,
          record,
          message:
            `Directive refused applying-host:release for caller ${caller ?? "<missing>"}. ` +
            `Live occupant ${liveId} still holds this worktree. Wait for that owner to ` +
            "run occupancy:release / session:end, or occupancy:steal --confirm.",
        };
      }
      if (!owns && liveId !== null && liveId === caller) {
        // Live lease holder may clear a replaced applying-host soft claim.
      } else if (!owns && liveId === null) {
        // Abandoned no-lease soft claim — clearable without impersonating owner.
      } else if (!owns) {
        return {
          status: "denied" as const,
          record,
          message:
            `Directive refused applying-host:release for caller ${caller ?? "<missing>"}. ` +
            `Recorded applying-host is ${record.applyingHostSessionId}. Re-run as that owner, ` +
            "or clear after the lease is gone.",
        };
      }
      fence();
      containedRemove({ root, target: applyingHostPath(root) });
      return {
        status: "cleared" as const,
        previousSessionId: record.applyingHostSessionId,
      };
    },
    input.lockDeps,
  );
}

/** Foreign-owner deny names the caller and takeover/wait path — never the owner's id (#6143 P2). */
export function formatApplyingHostForeignOwnerDeny(input: {
  readonly callerSessionId: string | null;
  readonly liveSessionId: string | null;
  readonly namedSessionId?: string | null;
}): string {
  const caller = input.callerSessionId?.trim() || null;
  const live = input.liveSessionId?.trim() || null;
  const callerLabel = caller ?? "<unresolved-caller>";
  if (live !== null) {
    return (
      `Directive refused foreign lifecycle for caller ${callerLabel}. ` +
      `Live occupant ${live} still holds this worktree. Take over with ` +
      "`occupancy:steal --confirm`, wait for occupancy:release / session:end, or " +
      "`applying-host:release` from the owner. Do not re-run with another owner's --session-id."
    );
  }
  return (
    `Directive refused foreign lifecycle for caller ${callerLabel}. ` +
    "Applying-host soft claim has no live lease for this caller path; use " +
    "`applying-host:release`, wait for SessionStart soft-claim takeover, or " +
    "retry bare lifecycle after the claim is cleared. Do not re-run with another owner's --session-id."
  );
}

/**
 * Lifecycle admission against the applying-host record (#5676).
 *
 * Matching deposits enforce `applyingHostSessionId`. Non-matching deposits
 * soft-pass only when the command already names that id. Missing/stale/
 * conflicting records name SessionStart / read-only repair. Absent record with
 * no flip-flop shape returns `absent` so single-host flows keep prior behavior.
 */
export function evaluateApplyingHostLifecycleAdmission(input: {
  readonly projectRoot: string;
  readonly depositHost: string;
  readonly depositSessionId: string | null;
  readonly namedSessionId: string | null;
  readonly now?: Date;
}): ApplyingHostLifecycleAdmission {
  const now = input.now ?? new Date();
  const deposit = input.depositSessionId?.trim() || null;
  const named = input.namedSessionId?.trim() || null;
  const read = readApplyingHost(input.projectRoot, now);
  if (read.status === "invalid") {
    return {
      kind: "repair",
      record: null,
      message: read.message,
    };
  }
  if (read.status === "stale") {
    // Deposit-keyed live-owner cleanup (#6101 Prefer-A Recut-2): key solely on
    // depositSessionId === liveId with no applyingHostSessionId relation conjunct.
    // Maps onto dispatcher liveOwnerBypass so bare keeps rewrite injection.
    const staleLive = liveOccupant(input.projectRoot, now);
    const staleLiveId = staleLive?.sessionId ?? null;
    if (staleLiveId !== null && deposit === staleLiveId) {
      return {
        kind: "live-owner-cleanup",
        record: read.record,
      };
    }
    return {
      kind: "repair",
      record: read.record,
      message: formatApplyingHostRepairDiagnostic("stale", {
        liveSessionId: staleLiveId,
        callerSessionId: deposit ?? named,
      }),
    };
  }
  if (read.status === "missing" || read.record === null) {
    const missingLive = liveOccupant(input.projectRoot, now);
    if (named !== null && deposit !== null && named !== deposit) {
      const namedParts = parseCanonicalHostSessionId(named);
      const depositParts = parseCanonicalHostSessionId(deposit);
      if (
        namedParts !== null &&
        depositParts !== null &&
        namedParts.rawSessionId === depositParts.rawSessionId &&
        namedParts.provider !== depositParts.provider
      ) {
        return {
          kind: "repair",
          record: null,
          message: formatApplyingHostRepairDiagnostic("missing", {
            liveSessionId: missingLive?.sessionId ?? null,
            callerSessionId: deposit,
          }),
        };
      }
    }
    return { kind: "absent", record: null };
  }
  const record = read.record;
  // Deposit-keyed live-owner cleanup when applying-host was replaced (#6101).
  // Delete dead ok-branch soft-pass; map onto liveOwnerBypass via new kind so
  // bare commands still take the rewrite path (do not skip --session-id injection).
  const live = liveOccupant(input.projectRoot, now);
  const liveId = live?.sessionId ?? null;
  if (liveId !== null && deposit === liveId && record.applyingHostSessionId !== liveId) {
    return {
      kind: "live-owner-cleanup",
      record,
    };
  }
  if (
    isHookHostIdentityProvider(input.depositHost) &&
    input.depositHost === record.provider &&
    input.depositSessionId !== null &&
    input.depositSessionId !== record.applyingHostSessionId
  ) {
    const depositParts = parseCanonicalHostSessionId(input.depositSessionId);
    if (depositParts === null || depositParts.rawSessionId !== record.rawSessionId) {
      // #7579: same-provider fresh record with no live lease is advisory, as in
      // #6143. A live lease keeps the repair deny (#5913 / #6101), and an argv id
      // that is neither the caller nor the record stays foreign-owner.
      if (liveId === null) {
        if (named !== null && named !== deposit && named !== record.applyingHostSessionId) {
          return {
            kind: "foreign-owner",
            record,
            namedSessionId: named,
            message: formatApplyingHostForeignOwnerDeny({
              callerSessionId: deposit,
              liveSessionId: null,
              namedSessionId: named,
            }),
          };
        }
        if (named === null || named === deposit) {
          return {
            kind: "advisory-takeover",
            record,
            callerSessionId: deposit,
          };
        }
      }
      return {
        kind: "repair",
        record,
        message: formatApplyingHostRepairDiagnostic("conflicting", {
          liveSessionId: liveId,
          callerSessionId: deposit ?? named,
        }),
      };
    }
  }
  const matchingDeposit = input.depositHost === record.provider;
  if (!matchingDeposit) {
    // Soft-pass only when argv already names applyingHostSessionId (#5676).
    // Bare commands must not skip the owner rewrite / explicit-owner gate.
    if (named === record.applyingHostSessionId) {
      return {
        kind: "soft-pass",
        record,
        reason: "non-matching-deposit-names-applying-host",
      };
    }
    // #6143 P1: no-lease fresh claim is advisory — other-provider bare lifecycle
    // may take over (republish). Keep-outs #5913/#6101 still bind when a live
    // lease exists.
    if (liveId === null) {
      return {
        kind: "advisory-takeover",
        record,
        callerSessionId: deposit,
      };
    }
    return {
      kind: "foreign-owner",
      record,
      namedSessionId: named,
      message: formatApplyingHostForeignOwnerDeny({
        callerSessionId: deposit,
        liveSessionId: liveId,
        namedSessionId: named,
      }),
    };
  }
  if (named !== null && named !== record.applyingHostSessionId) {
    // Same-provider wrong named id: still foreign, but deny names the caller
    // (#6143 P2) and never tells the caller to impersonate applying-host.
    return {
      kind: "foreign-owner",
      record,
      namedSessionId: named,
      message: formatApplyingHostForeignOwnerDeny({
        callerSessionId: deposit,
        liveSessionId: liveId,
        namedSessionId: named,
      }),
    };
  }
  return {
    kind: "enforce",
    record,
    matchingDeposit: true,
  };
}

/**
 * Resolve the lease root CLI and hooks share for the same worktree (#5544 P2).
 *
 * Uses the Git worktree toplevel when available (same tree hooks select when
 * payload alone gates, or when writes stay inside that worktree). Linked
 * worktrees keep their own toplevel — never collapsed into the main checkout.
 */
const occupancyLeaseRootCache = new Map<string, string>();

/**
 * Process-local cache so Write-hook double probes (preview + refresh) and
 * nested readOccupancy calls do not re-shell `git rev-parse` for the same path.
 */
export function resolveOccupancyLeaseRoot(projectRoot: string): string {
  const absolute = resolve(projectRoot);
  const cached = occupancyLeaseRootCache.get(absolute);
  if (cached !== undefined) return cached;
  const toplevel = worktreePathOrNull(absolute);
  const root = toplevel ?? absolute;
  occupancyLeaseRootCache.set(absolute, root);
  occupancyLeaseRootCache.set(root, root);
  return root;
}

/** Print the occupancy file (and optional Write-gate effectiveRoot) (#5544 P2). */
export function formatOccupancyLeaseViewNote(
  occupancyFilePath: string,
  options: { readonly effectiveRoot?: string } = {},
): string {
  const parts = [`occupancyFile=${occupancyFilePath}`];
  if (options.effectiveRoot !== undefined && options.effectiveRoot.length > 0) {
    parts.push(`effectiveRoot=${options.effectiveRoot}`);
  }
  return parts.join(" ");
}

export function formatOccupancyAlreadyFree(
  occupancyFilePath: string,
  options: { readonly effectiveRoot?: string } = {},
): string {
  return `occupancy already free (${formatOccupancyLeaseViewNote(occupancyFilePath, options)})`;
}

export function expectedDeclaredHostAttachSignaled(
  input: Pick<ApplyOccupancyInput, "expectedDeclaredHostAttach" | "env"> = {},
): boolean {
  if (input.expectedDeclaredHostAttach === true) return true;
  const raw = (input.env ?? process.env)[DEFT_EXPECTED_DECLARED_HOST_ATTACH]?.trim() ?? "";
  if (raw.length === 0) return false;
  return raw === "1" || raw.toLowerCase() === "true" || raw.toLowerCase() === "yes";
}

export function formatOccupancyExpectedHostMintRefusal(): string {
  return (
    "occupancy refuses last-resort mint: Harbor/bootstrap signaled a declared agent host will attach " +
    `(${DEFT_EXPECTED_DECLARED_HOST_ATTACH}=1 or expectedDeclaredHostAttach). ` +
    "Claimer surface: Harbor ritual applying applyWorktreeOccupancy. " +
    "Default is host-self-claim after attach. Stay read-only (`session:start --read-only`) or skip mutation session:start. " +
    "If a pre-attach mutation lease is required, bind the exact later host session id " +
    "(`session:start --session-id=<host:provider:v1:...>`) and release successfully before agent launch — " +
    "failed cleanup blocks launch (assertOccupancyFreeForHostLaunch)."
  );
}

/**
 * Harbor launch gate (#5544 Prefer-A): failed pre-attach occupancy cleanup
 * blocks agent launch. Exit 0 only when this lease root is free.
 */
export function assertOccupancyFreeForHostLaunch(
  projectRoot: string,
  input: { readonly now?: Date } = {},
): OccupancyDecision {
  const root = resolveOccupancyLeaseRoot(projectRoot);
  const path = occupancyPath(root);
  const live = liveOccupant(root, input.now ?? new Date());
  if (live === null) {
    return {
      action: "released",
      sessionId: "",
      record: null,
      path,
      message: formatOccupancyAlreadyFree(path),
      code: 0,
    };
  }
  const occupantArg = commandSessionId(live.sessionId, "<reported-session-id>");
  return {
    action: "denied",
    sessionId: "",
    record: live,
    path,
    message:
      `Harbor launch blocked: live occupancy lease still holds (${formatOccupancyLeaseViewNote(path)}). ` +
      `session=${live.sessionId}. Failed pre-attach cleanup blocks launch. ` +
      `Release with \`occupancy:release --session-id=${occupantArg} --project-root=${root}\` before attaching the agent host.`,
    code: 1,
  };
}

/**
 * Narrow #5544 Prefer-A P3 gate: live minted lease + canonical host-shaped
 * presenter may steal under confirm. Does not broaden steal defaults.
 */
export function occupancyMintedDeclaredHostStealAdmitted(
  record: OccupancyRecord,
  presented: string | undefined,
): boolean {
  if (record.identityProvenance !== "minted") return false;
  const actor = presented?.trim() ?? "";
  if (actor.length === 0) return false;
  return parseCanonicalHostSessionId(actor) !== null;
}

export function formatOccupancyMintedDeclaredHostStealRemediation(
  record: OccupancyRecord,
  presented: string,
  projectRoot?: string,
): string {
  const root = projectRoot !== undefined ? resolveOccupancyLeaseRoot(projectRoot) : undefined;
  const path = root !== undefined ? occupancyPath(root) : undefined;
  const occupantArg = commandSessionId(record.sessionId, "<reported-session-id>");
  const hostArg = commandSessionId(presented, "<host-published-id>");
  const rootFlag = root !== undefined ? ` --project-root=${JSON.stringify(root)}` : "";
  const view = path !== undefined ? ` Lease view: ${formatOccupancyLeaseViewNote(path)}.` : "";
  const rootNote = root !== undefined ? ` Target root: ${root}.` : "";
  return (
    `Closed recovery for a minted lease while host-shaped presenter ${presented} is already on this tree:${view}${rootNote} ` +
    `Run \`occupancy:steal --occupant=${occupantArg} --session-id=${hostArg} --confirm${rootFlag}\`` +
    `. That is the permitted lease operation under the minted+declared-host gate (not a broad steal default). ` +
    "Steal changes the lease only; then restore ceremony as the same presenter: " +
    `\`session:start --rearm --session-id=${hostArg}${rootFlag}\` when re-arm is eligible, otherwise ` +
    `\`session:start --session-id=${hostArg}${rootFlag}\` for a cold ceremony. ` +
    "Owner-only UUID release then host re-claim remains available but is not the primary agent path."
  );
}

/**
 * Whether a stored lease names this worktree (#3926).
 *
 * Occupancy is per working tree. A copied `.deft/occupancy.json` from another
 * checkout, image, or deposit still reads as a live foreign occupant if we
 * ignore `worktree_path`, so a fresh single-session container reports occupied
 * before anyone has claimed *this* tree. Path mismatch is residue, not a
 * holder. Same-tree two-session conflict still fails closed.
 */
export function occupancyWorktreeMatches(recordedPath: string, projectRoot: string): boolean {
  const recorded = occupancyCanonicalPath(recordedPath);
  const tree = occupancyCanonicalPath(projectRoot);
  if (recorded === tree) return true;
  if (process.platform === "win32") return recorded.toLowerCase() === tree.toLowerCase();
  return false;
}

/** Resolve, then follow symlinks when the path exists so aliases of one checkout match. */
function occupancyCanonicalPath(p: string): string {
  // win32: native spelling, so an 8.3 alias matches the long path (#7200).
  if (process.platform === "win32") {
    const identity = canonicalPathIdentity(p);
    if (identity !== null) return identity;
  }
  const absolute = resolve(p);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/**
 * Live occupant of *this* tree, or null (#3926). Expired, age-capped, and
 * other-tree records are all residue: claim-over-expired already frees those
 * without a steal. A live minted lease with `lastWriteAt === null` is not
 * residue (#4624): auto-releasing it is steal.
 */
export function liveOccupancyOnTree(
  projectRoot: string,
  record: OccupancyRecord | null,
  now: Date = new Date(),
  ttlMs: number = OCCUPANCY_TTL_MS,
  maxLeaseMs: number = OCCUPANCY_MAX_LEASE_MS,
): OccupancyRecord | null {
  if (record === null) return null;
  if (!occupancyWorktreeMatches(record.worktreePath, projectRoot)) return null;
  if (isOccupancyExpired(record, now, ttlMs, maxLeaseMs)) return null;
  return record;
}

export function heartbeatAgeSeconds(record: OccupancyRecord, now: Date = new Date()): number {
  return Math.max(0, Math.round((now.getTime() - record.heartbeatAt.getTime()) / 1000));
}

/** Age of the occupant's last recorded product write, or null when none (#3599). */
export function lastWriteAgeSeconds(
  record: OccupancyRecord,
  now: Date = new Date(),
): number | null {
  if (record.lastWriteAt === null) return null;
  return Math.max(0, Math.round((now.getTime() - record.lastWriteAt.getTime()) / 1000));
}

/**
 * Human phrase for how recently the occupant wrote (#3599). Heartbeat age alone
 * cannot distinguish an occupant mid-edit from one that merely claimed and left.
 */
export function formatLastWritePhrase(record: OccupancyRecord, now: Date = new Date()): string {
  const age = lastWriteAgeSeconds(record, now);
  return age === null ? "no recorded write" : `last write ${age}s ago`;
}

/** Age of the lease itself, measured from the claim that opened it (#3599). */
export function leaseAgeSeconds(record: OccupancyRecord, now: Date = new Date()): number {
  return Math.max(0, Math.round((now.getTime() - record.claimedAt.getTime()) / 1000));
}

/**
 * Why a lease is or is not live (#3599). The two dead states are not the same
 * operator problem: `heartbeat-stale` says nobody has touched the lease, while
 * `age-capped` says the holder may well be active but has held the tree past
 * the bound that keeps crash recovery possible.
 */
export type OccupancyLiveness = "live" | "heartbeat-stale" | "age-capped";

export function occupancyLiveness(
  record: OccupancyRecord,
  now: Date = new Date(),
  ttlMs: number = OCCUPANCY_TTL_MS,
  maxLeaseMs: number = OCCUPANCY_MAX_LEASE_MS,
): OccupancyLiveness {
  // The cap is checked first because it is the answer that survives (#3599).
  // A lease can be both, and then the stale reading is actively misleading:
  // it sends the holder to refresh, which a capped lease cannot accept. Order
  // also decides the write gate — the capped-holder refusal below keys on this
  // value, so reading a doubly-dead lease as merely stale would give the more
  // dead lease the more permissive answer.
  if (now.getTime() - record.claimedAt.getTime() > maxLeaseMs) return "age-capped";
  if (now.getTime() - record.heartbeatAt.getTime() > ttlMs) return "heartbeat-stale";
  return "live";
}

export function isOccupancyExpired(
  record: OccupancyRecord,
  now: Date = new Date(),
  ttlMs: number = OCCUPANCY_TTL_MS,
  maxLeaseMs: number = OCCUPANCY_MAX_LEASE_MS,
): boolean {
  return occupancyLiveness(record, now, ttlMs, maxLeaseMs) !== "live";
}

/** Grants that still admit somebody (#3755). An expired grant admits nobody. */
export function liveOccupancyGrants(
  record: OccupancyRecord,
  now: Date = new Date(),
): readonly OccupancyGrant[] {
  return record.grants.filter((grant) => grant.expiresAt.getTime() > now.getTime());
}

/**
 * The grant admitting `sessionId`, or null (#3755). Expiry is refused here, on
 * read, rather than trusted to a sweep: nothing guarantees a lease is ever
 * touched again after the grant is written, so a grant that outlived its clock
 * must stop admitting the moment it is read, not the next time it is rewritten.
 */
export function occupancyGrantFor(
  record: OccupancyRecord,
  sessionId: string,
  now: Date = new Date(),
): OccupancyGrant | null {
  const presented = sessionId.trim();
  if (presented.length === 0) return null;
  // The owner holds the lease outright; a grant naming it would add nothing.
  if (presented === record.sessionId) return null;
  return (
    liveOccupancyGrants(record, now).find((grant) => grant.childSessionId === presented) ?? null
  );
}

/**
 * What the presented id is to this lease (#3755). Deliberately not a liveness
 * question: it answers who, and callers pair it with `occupancyLiveness` to
 * answer whether the lease is still worth anything.
 */
export function occupancyAdmission(
  record: OccupancyRecord,
  sessionId: string,
  now: Date = new Date(),
): OccupancyAdmission {
  const presented = sessionId.trim();
  if (presented.length === 0) return "stranger";
  if (presented === record.sessionId) return "owner";
  return occupancyGrantFor(record, presented, now) === null ? "stranger" : "member";
}

// Session ids reach remediation text from operator flags, host environments and
// whatever a peer wrote into the lease, so a value can carry whitespace or shell
// metacharacters. Only a value a shell would take as one bare token is inlined
// into a printed command; anything else keeps its placeholder, because the right
// quoting differs per shell and a mis-parsed copyable command is worse than one
// the reader has to fill in. The id itself is still named in the prose above.
// A leading dash is excluded as well: every CLI parser here reads such a value
// as another option, so `--occupant --weird-id` fails argument parsing even
// though the shell itself would have passed the token through intact.
const SHELL_SAFE_SESSION_ID = /^(?!-)[A-Za-z0-9_.:+=,/-]+$/;

function commandSessionId(sessionId: string, placeholder: string): string {
  return SHELL_SAFE_SESSION_ID.test(sessionId) ? sessionId : placeholder;
}

/** One-line, bounded echo of a caller-supplied id (#4066 F6). */
function renderEchoedSessionId(id: string): string {
  if (isUsableHostSessionId(id)) return id;
  return "<unusable-child-id>";
}

/** Copy-paste grant: owner id and role enum already in scope (#4412). */
function occupancyGrantCommand(occupantArg: string, childArg: string): string {
  return (
    `occupancy:grant --session-id=${occupantArg} --child-session-id=${childArg} ` +
    `--role <${SWARM_WORKER_ROLES.join("|")}>`
  );
}

function occupancyClockLine(record: OccupancyRecord): string {
  const lastWrite =
    record.lastWriteAt === null ? "" : ` last_write_at=${timestampIso(record.lastWriteAt)}`;
  return `claimed_at=${timestampIso(record.claimedAt)} heartbeat_at=${timestampIso(record.heartbeatAt)}${lastWrite}`;
}

/**
 * Warn the holder that its own lease is inside the staleness window (#3599).
 * Without this the owner learns it went stale only when a peer steals the lease.
 */
export function formatOccupancyStaleWarning(
  record: OccupancyRecord,
  now: Date = new Date(),
  ttlMs: number = OCCUPANCY_TTL_MS,
): string {
  const age = heartbeatAgeSeconds(record, now);
  return (
    `Occupancy lease for session ${record.sessionId} has not beaten for ${age}s of its ` +
    `${Math.round(ttlMs / 1000)}s window; another session may read it as abandoned. ` +
    `Refresh it with \`deft occupancy:heartbeat --session-id=${commandSessionId(record.sessionId, "<your-session-id>")}\`.`
  );
}

/**
 * Optional eligibility hint for age-cap remediation (#5413). Callers that already
 * know primary / matching-residue state thread it in; the formatter stays free
 * of filesystem reads.
 */
export type OccupancyAgeCapRemediationContext = {
  /**
   * Same-session matching residue reclaim is available (Prefer-A Approach D).
   * Defaults true for same-session call sites. When false on a primary that
   * remains blocked, print linked-worktree / trusted-producer recovery instead.
   */
  readonly matchingResidueReclaimAdmitted?: boolean;
  /** True when the denied tree is the primary checkout. */
  readonly primaryCheckout?: boolean;
};

/**
 * Tell the holder its lease aged out of the absolute cap (#3599 / #5413).
 * Distinct remediation from a stale heartbeat: beating harder cannot help,
 * because the lease is gone rather than merely quiet, so the answer is to
 * re-claim — except on a still-blocked primary for a non-matching caller.
 */
export function formatOccupancyAgeCapRemediation(
  record: OccupancyRecord,
  now: Date = new Date(),
  maxLeaseMs: number = OCCUPANCY_MAX_LEASE_MS,
  context: OccupancyAgeCapRemediationContext = {},
): string {
  const hours = Math.round(maxLeaseMs / (60 * 60 * 1000));
  const sessionFlag = commandSessionId(record.sessionId, "<your-session-id>");
  const base =
    `Occupancy lease for session ${record.sessionId} passed its ${hours}h absolute age cap ` +
    `(claimed ${leaseAgeSeconds(record, now)}s ago, ${occupancyClockLine(record)}), so this ` +
    "worktree is no longer held and a peer may claim it at any moment. Heartbeats cannot " +
    "extend a capped lease";
  const matchingAdmitted = context.matchingResidueReclaimAdmitted !== false;
  if (context.primaryCheckout === true && matchingAdmitted === false) {
    return (
      `${base}. Same-session reclaim is not available for this caller on the primary checkout. ` +
      "Use a linked worktree and claim that tree, or run " +
      `\`deft session:start --primary-claim-exception=operator-default-branch --session-id=${sessionFlag}\` ` +
      "from a trusted producer (CLI argv). Lease reclaim alone does not satisfy ritual readiness."
    );
  }
  return (
    `${base} — re-claim the worktree with ` +
    `\`deft session:start --session-id=${sessionFlag}\` before writing again. ` +
    "Lease reclaim alone does not satisfy ritual readiness."
  );
}

/**
 * Tell a refused caller who holds the lease and what it can actually run.
 *
 * `presented` is the id the refused caller offered (#3873). Without it the
 * message can only print `<your-session-id>` placeholders, which is fine for a
 * CLI caller that passed its own `--session-id` and useless to a hook process,
 * which does not know what identity it presented. Passing it also keeps the
 * message honest when there is none: a grant cannot name an empty child --
 * `occupancy:grant --child-session-id=` is refused at parse and at membership --
 * so that remediation is not printed to a caller who could never run it.
 */
function isOwnInheritedPresentation(occupantId: string, presented: string): boolean {
  if (presented === occupantId) return false;
  const presentedParts = parseCanonicalHostSessionId(presented);
  const occupantParts = parseCanonicalHostSessionId(occupantId);
  if (
    presentedParts !== null &&
    occupantParts !== null &&
    presentedParts.rawSessionId === occupantParts.rawSessionId
  ) {
    return true;
  }
  if (presentedParts !== null && presentedParts.rawSessionId === occupantId) return true;
  if (occupantParts !== null && occupantParts.rawSessionId === presented) return true;
  return false;
}

/** Advisory coordination preface for occupancy denials (#3729 Prefer-A AC4). */
export const OCCUPANCY_ADVISORY_COORDINATION_PREFACE =
  "Occupancy is advisory coordination for accidental same-machine collision, not same-user authorization.";

export function formatOccupancyRemediation(
  record: OccupancyRecord,
  now: Date = new Date(),
  presented?: string,
  env?: NodeJS.ProcessEnv,
  projectRoot?: string,
): string {
  const age = heartbeatAgeSeconds(record, now);
  const header =
    `${OCCUPANCY_ADVISORY_COORDINATION_PREFACE}\n` +
    `Worktree occupied by session ${record.sessionId} (intent=${record.intent}, heartbeat ${age}s ago, ` +
    `${formatLastWritePhrase(record, now)}, ${occupancyClockLine(record)}).\n`;
  const tail = "\nThe occupant may release (`occupancy:release` / `session:end`).";
  const worktreeFirst = "Use another worktree.";
  const occupantArg = commandSessionId(record.sessionId, "<reported-session-id>");
  if (record.identityProvenance === "minted") {
    // #5544 Prefer-A P3: when a canonical host-shaped id is already presenting,
    // replace "Do not steal" with the closed steal-then-ceremony path.
    const hostPresenter = presented?.trim() ?? "";
    if (occupancyMintedDeclaredHostStealAdmitted(record, hostPresenter)) {
      return (
        `${header}This lease was claimed under a minted owner. No later hook process can present that id.\n` +
        `${formatOccupancyMintedDeclaredHostStealRemediation(record, hostPresenter, projectRoot)}`
      );
    }
    const hosts = detectDeclaredIdentityHosts(env ?? process.env, { projectRoot });
    const suggested = uniquePrintCompanion(hosts, env ?? process.env);
    const named =
      suggested === null
        ? "<host-published-id>"
        : commandSessionId(suggested, "<host-published-id>");
    return (
      `${header}This lease was claimed under a minted owner. No later hook process can present that id.\n` +
      `${formatOccupancySkipMutationClaimWhenMinted()}\n` +
      `${worktreeFirst} Do not steal this lease unless a declared host-shaped id is already presenting ` +
      `(then use the minted+declared-host \`occupancy:steal\` gate). Stay read-only (\`session:start --read-only\`), or ` +
      `release it (\`occupancy:release --session-id=${occupantArg}\` / \`session:end\`) and re-claim ` +
      `with the host-published owner (\`session:start --session-id=${named}\`).${tail}`
    );
  }

  if (presented === undefined) {
    return (
      `${header}${worktreeFirst} Stay read-only (\`session:start --read-only\`).\n` +
      `Ask the occupant for a write grant (\`${occupancyGrantCommand(occupantArg, "<your-session-id>")}\`, ` +
      `run by the occupant).${tail}`
    );
  }

  const actor = presented.trim();
  if (actor.length === 0) {
    return (
      `${header}This process presented no session identity, so a write grant cannot name it ` +
      "and an owner transition would not be recognised on its next write.\n" +
      `${worktreeFirst} Stay read-only (\`session:start --read-only\`), or ask the occupant ` +
      `to release the lease (\`occupancy:release --session-id=${occupantArg}\` / \`session:end\`).${tail}`
    );
  }
  if (isOwnInheritedPresentation(record.sessionId, actor)) {
    return (
      `${header}This process presented session ${actor}, which is this occupant's own host ` +
      "session under a second identity -- not a stranger.\n" +
      `${worktreeFirst} Do not steal this lease from yourself. Stay read-only ` +
      `(\`session:start --read-only\`) or isolate in a linked worktree and claim that tree.${tail}`
    );
  }
  const actorArg = commandSessionId(actor, "<your-session-id>");
  return (
    `${header}This process presented session ${actor}, which neither holds that lease nor has a ` +
    "write grant on it.\n" +
    `${worktreeFirst} Stay read-only (\`session:start --read-only\`).\n` +
    `Ask the occupant for a write grant (\`${occupancyGrantCommand(occupantArg, actorArg)}\`, ` +
    `run by the occupant).${tail}`
  );
}

/**
 * Refuse an administrative verb to a granted child (#3755). Named apart from
 * the stranger refusal because the answer differs: this caller is admitted, and
 * telling it to steal or wait would send it to take the very lease its grant
 * derives from. A grant admits writes; the lease has one owner.
 */
export function formatOccupancyMemberAdministrationRefusal(
  record: OccupancyRecord,
  grant: OccupancyGrant,
  verb: string,
): string {
  return (
    `${verb} is owner-only. Session ${grant.childSessionId} holds a write grant on this lease ` +
    `(role=${grant.role}, expires ${timestampIso(grant.expiresAt)}), not the lease itself, and a ` +
    "grant never escalates into administration.\n" +
    `Ask the occupant (session ${record.sessionId}) to run it, or wait for the grant to expire.`
  );
}

/** Which step of the shared lookup chain produced the actor (#3954). */
export type PresentedIdentitySource = "explicit" | "environment" | "host" | "none";

/** How a lease owner was bound (#4431). `minted` is last-resort only. */
export const OCCUPANCY_IDENTITY_PROVENANCES = [
  "explicit",
  "environment",
  "host",
  "minted",
] as const;
export type OccupancyIdentityProvenance = (typeof OCCUPANCY_IDENTITY_PROVENANCES)[number];

/** How a claimer id was chosen (#4412). Mint is the only unbindable terminal. */
export type OccupancyClaimSource = "explicit" | "environment" | "host" | "mint";

export type OccupancySessionClaim =
  | {
      readonly status: "ok";
      readonly sessionId: string;
      readonly provenance: OccupancyIdentityProvenance;
      readonly source: OccupancyClaimSource;
    }
  | {
      readonly status: "refuse-mint";
      readonly sessionId: "";
      readonly provenance: null;
      readonly source: "mint";
      readonly hosts: readonly HookHostIdentityProvider[];
      readonly suggestedSessionId: string | null;
      readonly message: string;
    };

function occupancyClaimSource(provenance: OccupancyIdentityProvenance): OccupancyClaimSource {
  return provenance === "minted" ? "mint" : provenance;
}

export class OccupancyMintRefusedError extends Error {
  readonly hosts: readonly HookHostIdentityProvider[];
  readonly suggestedSessionId: string | null;
  constructor(message: string, claim: Extract<OccupancySessionClaim, { status: "refuse-mint" }>) {
    super(message);
    this.name = "OccupancyMintRefusedError";
    this.hosts = claim.hosts;
    this.suggestedSessionId = claim.suggestedSessionId;
  }
}

function uniquePrintCompanion(
  hosts: readonly HookHostIdentityProvider[],
  env: NodeJS.ProcessEnv,
): string | null {
  // #4565: grok is a declared identity host with no print companion. The
  // unique-one rule treated Claude as unopposed on [claude, grok] and steered
  // refuse-mint to host:claude:v1. Keep Claude declared; do not suggest it.
  if (hosts.includes("grok")) {
    return printCompanionHostOwner("grok", env);
  }
  const printed = hosts
    .map((host) => printCompanionHostOwner(host, env))
    .filter((value): value is string => value !== null);
  return printed.length === 1 ? (printed[0] as string) : null;
}

/** Quote one argument for the detected shell (#6647). Safe tokens stay bare. */
export function quoteShellArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(arg)) return arg;
  if (platform === "win32") {
    // Windows argv rules: a backslash run before a quote (or the closing quote) doubles.
    // One linear pass (no backtracking regex): count a backslash run, double it when a
    // quote or the end of the string follows.
    let escaped = "";
    let run = 0;
    for (const ch of arg) {
      if (ch === "\\") {
        run += 1;
        continue;
      }
      escaped += ch === '"' ? `${"\\".repeat(run * 2)}\\"` : `${"\\".repeat(run)}${ch}`;
      run = 0;
    }
    return `"${escaped}${"\\".repeat(run * 2)}"`;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * One full copy-paste command: `deft <verb> <args minus --session-id> --session-id=<id>`
 * with every argument quoted for the shell (#6647). The id is not quoted: it is either
 * shell-safe or a marked `<template>`.
 */
export function formatRerunCommand(
  invocation: OccupancyInvocation,
  sessionIdArg: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const kept: string[] = [];
  for (let i = 0; i < invocation.args.length; i += 1) {
    const arg = invocation.args[i] as string;
    if (arg === "--session-id") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--session-id=")) continue;
    kept.push(quoteShellArg(arg, platform));
  }
  return ["deft", invocation.verb, ...kept, `--session-id=${sessionIdArg}`].join(" ");
}

/**
 * #6647: the exact release command for the CALLER's own session. The id is the caller's
 * presented id, or the marked `<your-session-id>` template when none was presented; the
 * lease file's session id is never filled in (#3954). Only the owner's id releases a lease.
 */
export function formatReleaseRerunLine(caller: string): string {
  const arg = commandSessionId(caller, "<your-session-id>");
  const command = `deft occupancy:release --session-id=${arg}`;
  return arg === "<your-session-id>"
    ? `\nRelease command (template: no session id was presented; replace <your-session-id> with your own, only the lease owner can release): \`${command}\``
    : `\nRelease command for your session (only the lease owner can release): \`${command}\``;
}

export function formatOccupancyMintRefusal(input: {
  readonly hosts: readonly HookHostIdentityProvider[];
  readonly suggestedSessionId: string | null;
  readonly invocation?: OccupancyInvocation;
}): string {
  const hostList = input.hosts.join(", ");
  const named =
    input.suggestedSessionId === null
      ? null
      : commandSessionId(input.suggestedSessionId, "<host-published-id>");
  let reRun =
    named === null
      ? "Re-run with `--session-id=<host-published-id>` from a session that has a Directive hook registered."
      : `Re-run with \`--session-id=${named}\`.`;
  if (input.invocation !== undefined) {
    const known = named !== null && named !== "<host-published-id>";
    const command = formatRerunCommand(input.invocation, known ? named : "<host-published-id>");
    reRun = known
      ? `Re-run: \`${command}\``
      : `Re-run (template: no host-published id is known; replace <host-published-id> with the id from a session that has a Directive hook registered): \`${command}\``;
  }
  return (
    `occupancy refuses to mint an owner on host ${hostList}: this host has a declared ` +
    "identity contract, and minting binds the lease to an id no later hook can present. " +
    reRun
  );
}

/**
 * #4624: minted provenance cannot be presented by a later hook process.
 * Mutation-claim under that id deadlocks the later session:start. Last-resort
 * mint remains identity resolution when no declared host is visible; this is
 * the skip-claim predicate, not a new refuse-mint terminal.
 */
export function occupancyMintedMutationClaimDeadlocksLaterHook(
  claim: OccupancySessionClaim,
): boolean {
  return claim.status === "ok" && claim.provenance === "minted";
}

/** Skip-claim guidance for a process that would mint (#4624). */
export function formatOccupancySkipMutationClaimWhenMinted(): string {
  return (
    "The process that will not present the later hook owner must not mutation-claim this tree. " +
    "Stay read-only (`session:start --read-only`), or skip mutation `session:start`. " +
    "`--session-id` stays the bind when this process is the later presenter. " +
    "Do not auto-release a live minted no-write lease. Heartbeat on long verbs is not a remedy."
  );
}

export interface PresentedIdentity {
  /** The id this surface acts under; empty when nothing was presented. */
  readonly sessionId: string;
  readonly source: PresentedIdentitySource;
  /**
   * The owner the running host published, when it names a different session
   * than `sessionId` does; otherwise null. This is the claimer-versus-presenter
   * split itself: the id a session claims under and the id its hook process
   * presents are two different sessions (#3954).
   */
  readonly disagreeingHostOwner: string | null;
}

/**
 * The one lookup order every occupancy surface shares (#3954): an explicit
 * `--session-id`, then `DEFT_SESSION_ID`, then the owner the running host
 * published.
 *
 * The terminal is the caller's, not this function's. Claim mints, because
 * claiming establishes an identity where none exists. Release, heartbeat and
 * grant/revoke are proving one, so they take the empty string and keep the
 * diagnosis written for it -- a shared mint would replace "you presented
 * nothing" with a plausible id no later hook will ever present, on every host
 * that publishes no owner of its own.
 *
 * Disagreement is reported, not resolved. The order stands, so an explicit id
 * beats the environment and the environment beats the host; what changes is
 * that a refused caller is told the host names someone else, which is the state
 * a stale inherited `DEFT_SESSION_ID` produces and the one an operator cannot
 * otherwise see.
 */
export function resolvePresentedIdentity(
  input: { readonly sessionId?: string; readonly env?: NodeJS.ProcessEnv } = {},
): PresentedIdentity {
  const env = input.env ?? process.env;
  const hostOwner = ambientHostSessionOwner(env);
  const disagreement = (chosen: string): string | null =>
    hostOwner !== null && hostOwner !== chosen ? hostOwner : null;
  const explicit = input.sessionId?.trim();
  if (explicit) {
    return {
      sessionId: explicit,
      source: "explicit",
      disagreeingHostOwner: disagreement(explicit),
    };
  }
  const envId = env.DEFT_SESSION_ID?.trim();
  if (envId) {
    return { sessionId: envId, source: "environment", disagreeingHostOwner: disagreement(envId) };
  }
  if (hostOwner !== null) {
    return { sessionId: hostOwner, source: "host", disagreeingHostOwner: null };
  }
  return { sessionId: "", source: "none", disagreeingHostOwner: null };
}

/**
 * Name a claimer-versus-presenter split on a refusal, or return "" (#3954).
 *
 * Appended only to denials: while the caller is admitted the split costs it
 * nothing, and on a refusal it is the one fact that explains why an id the
 * operator believes is theirs is being treated as a stranger's.
 */
export function formatPresentedIdentityDisagreement(identity: PresentedIdentity): string {
  const other = identity.disagreeingHostOwner;
  if (other === null) return "";
  const named =
    identity.source === "explicit" ? "The id passed on the command line" : "DEFT_SESSION_ID";
  return (
    `\n${named} names session ${identity.sessionId}, but this host published ` +
    `${other}. Those are different sessions: re-run with ` +
    `\`--session-id=${commandSessionId(other, "<host-published-id>")}\` to act as the host owner.`
  );
}

/**
 * The owner a claim is made under, plus whether that owner was resolved or minted.
 *
 * The host step is what makes an identified host's claim reachable (#3873).
 * Minting instead binds the lease to an id no later hook process can present,
 * so the session that claimed the worktree is refused by its own lease. The
 * mint stays as the last resort for hosts that publish nothing, and it is the
 * one terminal the prove-surfaces deliberately do not share (#3954).
 *
 * #4431: a host with a declared identity contract must not mint. That control
 * holds whether or not the lifecycle rewrite could inspect the invocation.
 *
 * #4624: a minted owner cannot be presented by a later hook process.
 * Mutation-claim under that id deadlocks the later session:start. Last-resort
 * mint stays identity resolution when no declared host is visible; the process
 * that will not present the later owner must not mutation-claim this tree
 * (session:start --read-only, or skip mutation session:start). --session-id
 * stays the bind when that process is the later presenter. Heartbeat on long
 * verbs is not a remedy. Auto-release of a live minted no-write lease is steal.
 */
export function resolveOccupancySessionClaim(
  input: ApplyOccupancyInput = {},
): OccupancySessionClaim {
  const identity = resolvePresentedIdentity(input);
  // #5544 Prefer-A: when Harbor signals expected declared-host attach, the only
  // pre-attach mutation exception is an explicit argv --session-id that is
  // already host-shaped. Inherited DEFT_SESSION_ID (even host-shaped) and
  // opaque ids are refused so the later host is not locked out.
  if (expectedDeclaredHostAttachSignaled(input)) {
    const explicitHostBind =
      identity.source === "explicit" &&
      identity.sessionId.length > 0 &&
      parseCanonicalHostSessionId(identity.sessionId) !== null;
    if (explicitHostBind) {
      return {
        status: "ok",
        sessionId: identity.sessionId,
        provenance: "explicit",
        source: "explicit",
      };
    }
    if (identity.sessionId.length > 0 || identity.disagreeingHostOwner !== null) {
      return {
        status: "refuse-mint",
        sessionId: "",
        provenance: null,
        source: "mint",
        hosts: [],
        suggestedSessionId: null,
        message: formatOccupancyExpectedHostMintRefusal(),
      };
    }
    // No presented identity yet — fall through to declared-host / empty-mint refuse.
  }
  // #4066: host-authoritative claim. Inherited DEFT_SESSION_ID must not beat the
  // host-published owner -- that split is the measured steal-from-self loop.
  if (identity.source === "environment" && identity.disagreeingHostOwner !== null) {
    return {
      status: "ok",
      sessionId: identity.disagreeingHostOwner,
      provenance: "host",
      source: "host",
    };
  }
  if (identity.sessionId.length > 0) {
    const provenance: OccupancyIdentityProvenance =
      identity.source === "none" ? "minted" : identity.source;
    return {
      status: "ok",
      sessionId: identity.sessionId,
      provenance,
      source: occupancyClaimSource(provenance),
    };
  }
  const env = input.env ?? process.env;
  const hosts = detectDeclaredIdentityHosts(env, { projectRoot: input.projectRoot });
  if (hosts.length > 0) {
    const suggested = uniquePrintCompanion(hosts, env);
    const message = formatOccupancyMintRefusal({
      hosts,
      suggestedSessionId: suggested,
      invocation: input.invocation,
    });
    return {
      status: "refuse-mint",
      sessionId: "",
      provenance: null,
      source: "mint",
      hosts,
      suggestedSessionId: suggested,
      message,
    };
  }
  // #5544 Prefer-A P1: Harbor pre-attach empty-hosts mint window. Signal closes
  // last-resort mint before the declared host attaches; exact --session-id bind
  // is the only pre-attach mutation exception (already returned above when set).
  if (expectedDeclaredHostAttachSignaled(input)) {
    return {
      status: "refuse-mint",
      sessionId: "",
      provenance: null,
      source: "mint",
      hosts: [],
      suggestedSessionId: null,
      message: formatOccupancyExpectedHostMintRefusal(),
    };
  }
  return {
    status: "ok",
    sessionId: (input.newSessionId ?? randomUUID)(),
    provenance: "minted",
    source: "mint",
  };
}

export function resolveOccupancySessionId(input: ApplyOccupancyInput = {}): string {
  const claim = resolveOccupancySessionClaim(input);
  if (claim.status === "refuse-mint") {
    throw new OccupancyMintRefusedError(claim.message, claim);
  }
  return claim.sessionId;
}

/** session:ready claim-time mint versus resolve (#4412). */
export function formatOccupancyClaimProvenance(claim: {
  readonly sessionId: string;
  readonly source: OccupancyClaimSource;
}): string {
  if (claim.source === "mint") {
    return (
      `session:ready minted occupancy owner ${claim.sessionId}. ` +
      "That id is not a host-resolved owner; later hook writes present the host identity, not this mint."
    );
  }
  const from =
    claim.source === "host"
      ? "the host-published owner"
      : claim.source === "explicit"
        ? "explicit --session-id"
        : "DEFT_SESSION_ID";
  return `session:ready resolved occupancy owner ${claim.sessionId} from ${from}.`;
}

function occupancyMintRefusalDecision(
  projectRoot: string,
  claim: Extract<OccupancySessionClaim, { status: "refuse-mint" }>,
): OccupancyDecision {
  return {
    action: "denied",
    sessionId: "",
    record: readOccupancy(projectRoot),
    path: occupancyPath(projectRoot),
    message: claim.message,
    code: 1,
  };
}

export function readOccupancy(projectRoot: string): OccupancyRecord | null {
  // #5544: reads share the claim/release lease-root view.
  projectRoot = resolveOccupancyLeaseRoot(projectRoot);
  const path = occupancyPath(projectRoot);
  try {
    if (!existsSync(path)) return null;
  } catch {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, { encoding: "utf8" }));
  } catch {
    return null;
  }
  return parseOccupancy(payload, resolve(projectRoot));
}

export function liveOccupant(
  projectRoot: string,
  now: Date = new Date(),
  ttlMs: number = OCCUPANCY_TTL_MS,
  maxLeaseMs: number = OCCUPANCY_MAX_LEASE_MS,
): OccupancyRecord | null {
  return liveOccupancyOnTree(projectRoot, readOccupancy(projectRoot), now, ttlMs, maxLeaseMs);
}

function primaryCheckoutHasLiveSiblingLease(projectRoot: string, now: Date): boolean {
  if (!isMainWorktreePath(projectRoot)) return false;
  return listLinkedWorktreeCheckouts(projectRoot).some(
    (checkout) =>
      !occupancyWorktreeMatches(checkout, projectRoot) && liveOccupant(checkout, now) !== null,
  );
}

/**
 * Matching tree residue that still names `incoming` and is no longer live
 * (#5413). Extends the live same-owner escape across age-capped and
 * heartbeat-stale residue; member / inherited / peer / stranger ids do not
 * qualify as owner equality.
 */
function matchingOwnerExpiredResidue(
  projectRoot: string,
  incoming: string,
  now: Date,
  stored: OccupancyRecord | null,
): boolean {
  if (stored === null) return false;
  if (!occupancyWorktreeMatches(stored.worktreePath, projectRoot)) return false;
  if (stored.sessionId !== incoming) return false;
  const liveness = occupancyLiveness(stored, now);
  return liveness === "age-capped" || liveness === "heartbeat-stale";
}

/**
 * Whether an ordinary mutation claim on this tree would hit the #4445 sibling
 * fence. Same-owner heartbeat, matching same-owner expired residue (#5413), and
 * the trusted argv exception still admit. Preview (`write: false`) uses this
 * same predicate so it cannot report success for an operation persist would
 * refuse (#4290).
 */
function primaryCheckoutClaimBlocked(
  projectRoot: string,
  incoming: string,
  now: Date,
  exception: string | undefined,
  live: OccupancyRecord | null,
  stored: OccupancyRecord | null = null,
): boolean {
  if (isPrimaryClaimException(exception)) return false;
  if (live !== null && live.sessionId === incoming) return false;
  if (matchingOwnerExpiredResidue(projectRoot, incoming, now, stored)) return false;
  return primaryCheckoutHasLiveSiblingLease(projectRoot, now);
}

export function formatPrimaryClaimRefusalMessage(incoming: string): string {
  const presented =
    incoming.trim().length > 0
      ? ` This process presented session ${incoming}. Tree/HEAD continuity does not establish operator identity.`
      : " Tree/HEAD continuity does not establish operator identity.";
  const exceptionCmd = commandSessionId(incoming, "<same-session-id>");
  const sessionFlag =
    incoming.trim().length > 0 && SHELL_SAFE_SESSION_ID.test(incoming)
      ? ` --session-id=${exceptionCmd}`
      : " --session-id=<same-session-id>";
  return (
    "occupancy refuses a mutation claim on the primary checkout. Spawned mutating work " +
    "takes a linked worktree. Primary occupancy is the exception " +
    `(${PRIMARY_CLAIM_EXCEPTIONS.join(", ")}) from a trusted producer.` +
    presented +
    ` Run \`deft session:start --primary-claim-exception=operator-default-branch${sessionFlag}\` ` +
    "from a trusted producer (CLI argv). Use another worktree and claim that tree with the " +
    "same actor identity. `--read-only` never claims."
  );
}

function primaryClaimRefusal(
  projectRoot: string,
  incoming: string,
  path: string,
): OccupancyDecision {
  return {
    action: "denied",
    sessionId: incoming,
    record: readOccupancy(projectRoot),
    path,
    message: formatPrimaryClaimRefusalMessage(incoming),
    code: 1,
  };
}

/** Occupancy relation the stale-ritual recovery must name (#4290). */
export const OCCUPANCY_CEREMONY_CASES = [
  "absent",
  "live-same-owner",
  "heartbeat-expired-residue",
  "age-capped-residue",
  "live-foreign-owner",
  "granted-member",
  "inherited-child",
  "restricted-primary",
  "refuse-mint",
] as const;
export type OccupancyCeremonyCase = (typeof OCCUPANCY_CEREMONY_CASES)[number];

export interface OccupancyCeremonyEligibility {
  readonly admitCeremony: boolean;
  readonly occupancyCase: OccupancyCeremonyCase;
  readonly sessionId: string;
  readonly occupantId: string | null;
  readonly restrictedPrimary: boolean;
  readonly denialMessage: string | null;
}

/**
 * Side-effect-free eligibility for the occupancy step of session:start /
 * session:ready. Matches persist, including the sibling-lease primary fence.
 */
export function evaluateOccupancyCeremonyEligibility(
  projectRoot: string,
  input: ApplyOccupancyInput = {},
): OccupancyCeremonyEligibility {
  // #5544: same lease-root view as claim / release / Write-gate.
  projectRoot = resolveOccupancyLeaseRoot(projectRoot);
  const now = input.now ?? new Date();
  const claim = resolveOccupancySessionClaim({
    ...input,
    projectRoot: input.projectRoot ?? projectRoot,
  });
  if (claim.status === "refuse-mint") {
    return {
      admitCeremony: false,
      occupancyCase: "refuse-mint",
      sessionId: "",
      occupantId: readOccupancy(projectRoot)?.sessionId ?? null,
      restrictedPrimary: false,
      denialMessage: claim.message,
    };
  }
  const incoming = claim.sessionId;
  const existing = readOccupancy(projectRoot);
  const stored =
    existing !== null && occupancyWorktreeMatches(existing.worktreePath, projectRoot)
      ? existing
      : null;
  const live = liveOccupancyOnTree(projectRoot, existing, now);
  const restrictedPrimary = primaryCheckoutClaimBlocked(
    projectRoot,
    incoming,
    now,
    input.primaryClaimException,
    live,
    stored,
  );
  if (live !== null && isOwnInheritedPresentation(live.sessionId, incoming)) {
    return {
      admitCeremony: false,
      occupancyCase: "inherited-child",
      sessionId: incoming,
      occupantId: live.sessionId,
      restrictedPrimary,
      denialMessage: formatOccupancyRemediation(live, now, incoming, input.env, projectRoot),
    };
  }
  if (live !== null) {
    const admission = occupancyAdmission(live, incoming, now);
    if (admission === "member") {
      const grant = occupancyGrantFor(live, incoming, now);
      const memberText =
        grant === null
          ? formatOccupancyRemediation(live, now, incoming, input.env, projectRoot)
          : formatOccupancyMemberAdministrationRefusal(live, grant, "session:start");
      return {
        admitCeremony: false,
        occupancyCase: "granted-member",
        sessionId: incoming,
        occupantId: live.sessionId,
        restrictedPrimary,
        denialMessage: `${memberText} A member's write permission does not authorize an owner claim.`,
      };
    }
    if (live.sessionId !== incoming) {
      return {
        admitCeremony: false,
        occupancyCase: "live-foreign-owner",
        sessionId: incoming,
        occupantId: live.sessionId,
        restrictedPrimary,
        denialMessage: formatOccupancyRemediation(live, now, incoming, input.env, projectRoot),
      };
    }
    return {
      admitCeremony: true,
      occupancyCase: "live-same-owner",
      sessionId: incoming,
      occupantId: live.sessionId,
      restrictedPrimary: false,
      denialMessage: null,
    };
  }
  if (restrictedPrimary) {
    return {
      admitCeremony: false,
      occupancyCase: "restricted-primary",
      sessionId: incoming,
      occupantId: stored?.sessionId ?? null,
      restrictedPrimary: true,
      denialMessage: formatPrimaryClaimRefusalMessage(incoming),
    };
  }
  if (stored !== null) {
    const liveness = occupancyLiveness(stored, now);
    if (liveness === "age-capped") {
      return {
        admitCeremony: true,
        occupancyCase: "age-capped-residue",
        sessionId: incoming,
        occupantId: stored.sessionId,
        restrictedPrimary: false,
        denialMessage: null,
      };
    }
    if (liveness === "heartbeat-stale") {
      return {
        admitCeremony: true,
        occupancyCase: "heartbeat-expired-residue",
        sessionId: incoming,
        occupantId: stored.sessionId,
        restrictedPrimary: false,
        denialMessage: null,
      };
    }
  }
  return {
    admitCeremony: true,
    occupancyCase: "absent",
    sessionId: incoming,
    occupantId: null,
    restrictedPrimary: false,
    denialMessage: null,
  };
}

export function applyWorktreeOccupancy(
  projectRoot: string,
  input: ApplyOccupancyInput = {},
): OccupancyDecision {
  // #5544: claim/read/release share one lease-root view (git worktree toplevel).
  projectRoot = resolveOccupancyLeaseRoot(projectRoot);
  const now = input.now ?? new Date();
  const path = occupancyPath(projectRoot);
  const claim = resolveOccupancySessionClaim({
    ...input,
    projectRoot: input.projectRoot ?? projectRoot,
  });
  if (claim.status === "refuse-mint") return occupancyMintRefusalDecision(projectRoot, claim);
  // #4624: last-resort mint may still persist when no declared host is visible.
  // A process that will not present the later hook owner must not take this
  // mutation-claim path (session:start --read-only, or skip mutation session:start).
  const incoming = claim.sessionId;
  const existing = readOccupancy(projectRoot);
  const live = liveOccupancyOnTree(projectRoot, existing, now);
  const stored =
    existing !== null && occupancyWorktreeMatches(existing.worktreePath, projectRoot)
      ? existing
      : null;
  const primaryBlocked = primaryCheckoutClaimBlocked(
    projectRoot,
    incoming,
    now,
    input.primaryClaimException,
    live,
    stored,
  );

  if (input.steal === true) {
    if (primaryBlocked) return primaryClaimRefusal(projectRoot, incoming, path);
    // Injected sessionId makes presented source look explicit; forward minted
    // provenance so stealOccupancy can refuse mint-on-steal (#3921).
    return stealOccupancy(projectRoot, {
      ...input,
      sessionId: incoming,
      now,
      identityProvenance: input.identityProvenance ?? claim.provenance,
    });
  }

  if (primaryBlocked) {
    return primaryClaimRefusal(projectRoot, incoming, path);
  }

  if (live !== null && live.sessionId !== incoming) {
    return {
      action: "denied",
      sessionId: incoming,
      record: live,
      path,
      // A granted child reads the member refusal rather than an offer of the
      // write grant it already holds (#3954 item 5): membership admits writes,
      // and claiming the lease stays owner-only.
      message: membershipOwnerDenial(live, incoming, now, "session:start", projectRoot),
      code: 1,
    };
  }

  if (input.write === false) {
    return {
      action: live !== null ? "heartbeat" : "claimed",
      sessionId: incoming,
      record: live,
      path,
      message:
        live !== null
          ? `occupancy heartbeat session ${incoming} (intent=${live.intent})`
          : `occupancy claimed session ${incoming} (intent=${input.intent ?? "mutation"})`,
      code: 0,
    };
  }

  return withOccupancyLock(
    projectRoot,
    (fence) => {
      const existingLocked = readOccupancy(projectRoot);
      const liveLocked = liveOccupancyOnTree(projectRoot, existingLocked, now);
      const storedLocked =
        existingLocked !== null &&
        occupancyWorktreeMatches(existingLocked.worktreePath, projectRoot)
          ? existingLocked
          : null;
      // Linked persist holds this same primary lock (occupancyLockProjectRoot),
      // so a sibling cannot land between this scan and writeOccupancyRecord.
      if (
        primaryCheckoutClaimBlocked(
          projectRoot,
          incoming,
          now,
          input.primaryClaimException,
          liveLocked,
          storedLocked,
        )
      ) {
        return primaryClaimRefusal(projectRoot, incoming, path);
      }
      if (liveLocked !== null && liveLocked.sessionId !== incoming) {
        return {
          action: "denied" as const,
          sessionId: incoming,
          record: liveLocked,
          path,
          message: membershipOwnerDenial(liveLocked, incoming, now, "session:start", projectRoot),
          code: 1,
        };
      }
      const markWrite = input.markWrite === true;
      const written = writeOccupancyRecord(
        projectRoot,
        {
          sessionId: incoming,
          worktreePath: resolve(projectRoot),
          intent: input.intent ?? liveLocked?.intent ?? "mutation",
          claimedAt: liveLocked?.claimedAt ?? now,
          heartbeatAt: now,
          lastWriteAt: markWrite ? now : (liveLocked?.lastWriteAt ?? null),
          identityProvenance:
            liveLocked?.identityProvenance ?? input.identityProvenance ?? claim.provenance,
          host: input.host ?? liveLocked?.host ?? occupancyHost(input.env),
          address: input.address ?? liveLocked?.address ?? occupancyAddress(input.env),
          retainCapable: input.retainCapable ?? liveLocked?.retainCapable ?? false,
          joinProtocol: input.joinProtocol ?? liveLocked?.joinProtocol ?? "none",
          // Grants belong to the lease that issued them (#3755): the same owner
          // keeps its members across a heartbeat, and a fresh claim over expired
          // residue starts with none.
          grants: liveLocked === null ? [] : liveOccupancyGrants(liveLocked, now),
        },
        fence,
        { persistProductMutationMarker: markWrite },
      );
      if (!written.ok) {
        return {
          action: "denied" as const,
          sessionId: incoming,
          record: liveLocked,
          path,
          message:
            "occupancy product-mutation completion marker write failed: " +
            `${written.error}. Retry the gated write; Process-only check ` +
            "must not treat a lost Prefer-A stamp as success (#5176 / #4544).",
          code: 1,
        };
      }
      const record = written.record;
      const action: OccupancyAction = liveLocked !== null ? "heartbeat" : "claimed";
      if (action === "claimed") {
        maybeRecordChildOccupancyOnClaim(projectRoot, incoming, input.env);
      }
      return {
        action,
        sessionId: record.sessionId,
        record,
        path,
        message:
          action === "heartbeat"
            ? `occupancy heartbeat session ${record.sessionId} (intent=${record.intent})`
            : `occupancy claimed session ${record.sessionId} (intent=${record.intent})`,
        code: 0,
      };
    },
    input.lockDeps,
  );
}

/**
 * Stamp the dispatch-recorded child occupancy store at claim time (#3999).
 * Pre-dispatch / worktree mkdir cannot know a host-env child's occupancy
 * owner; the claiming process does. Heartbeat `agent_id` on this host is the
 * raw GROK_SESSION_ID, so that is the store key the terminal monitor looks up.
 *
 * This is a second, claim-provenance row. spawn_subagent persist is dest-lock
 * plus a parent-owner dispatch record; dest occupancy.json is this child later
 * claim. After the parent tool returns, occupancy.json can still be live under
 * the child host-env id (#4782). That linger is leftover #4792 -- this stamp is
 * not dispatcher close-out.
 */
function maybeRecordChildOccupancyOnClaim(
  projectRoot: string,
  occupancyOwner: string,
  env: NodeJS.ProcessEnv | undefined,
): void {
  const resolved = env ?? process.env;
  const grokRaw = resolved.GROK_SESSION_ID?.trim() ?? "";
  const agentId = grokRaw.length > 0 ? grokRaw : occupancyHost(env);
  if (agentId.length === 0 || agentId === "none") return;
  const parentId = occupancyAddress(env);
  try {
    recordChildOccupancyLease(projectRoot, {
      agentId,
      parentId,
      occupancyOwner,
      worktreePath: resolve(projectRoot),
      identitySourceKind: grokRaw.length > 0 ? "host-env" : "payload",
      provenance: "claim",
    });
  } catch {
    // Claim already succeeded; a missing dispatch record is a no-op on terminal.
  }
}

/** #3921: steal must not mint a writer id the calling shell does not hold. */
export const OCCUPANCY_STEAL_REFUSES_MINT_MESSAGE =
  "occupancy:steal refuses to mint a writer identity. Pass --session-id or DEFT_SESSION_ID so the calling shell already holds the post-steal owner. A minted steal binds the lease to an id the caller does not present, which yields a second cold session_start (#3921).";

function occupancyStealUsesMintedWriter(
  input: ApplyOccupancyInput,
  claim: OccupancySessionClaim,
): boolean {
  if (input.identityProvenance === "minted") return true;
  return claim.status === "ok" && (claim.provenance === "minted" || claim.source === "mint");
}

export function stealOccupancy(
  projectRoot: string,
  input: ApplyOccupancyInput = {},
): OccupancyDecision {
  // #5544: steal uses the same lease-root view as claim/release.
  projectRoot = resolveOccupancyLeaseRoot(projectRoot);
  const now = input.now ?? new Date();
  const path = occupancyPath(projectRoot);
  const claim = resolveOccupancySessionClaim({
    ...input,
    projectRoot: input.projectRoot ?? projectRoot,
  });
  if (claim.status === "refuse-mint") return occupancyMintRefusalDecision(projectRoot, claim);
  const incoming = claim.sessionId;
  if (occupancyStealUsesMintedWriter(input, claim)) {
    return {
      action: "denied",
      sessionId: incoming,
      record: readOccupancy(projectRoot),
      path,
      message: OCCUPANCY_STEAL_REFUSES_MINT_MESSAGE,
      code: 1,
    };
  }
  {
    const existingForFence = readOccupancy(projectRoot);
    const storedForFence =
      existingForFence !== null &&
      occupancyWorktreeMatches(existingForFence.worktreePath, projectRoot)
        ? existingForFence
        : null;
    if (
      primaryCheckoutClaimBlocked(
        projectRoot,
        incoming,
        now,
        input.primaryClaimException,
        liveOccupancyOnTree(projectRoot, existingForFence, now),
        storedForFence,
      )
    ) {
      return primaryClaimRefusal(projectRoot, incoming, path);
    }
  }
  if (input.confirm !== true) {
    const current = readOccupancy(projectRoot);
    // Show the occupant's write recency before the steal, not only after it
    // (#3599): heartbeat age alone hides an occupant that is mid-edit.
    const liveCurrent = liveOccupancyOnTree(projectRoot, current, now);
    const occupantDetail =
      liveCurrent !== null
        ? `\n${formatOccupancyRemediation(liveCurrent, now, undefined, undefined, projectRoot)}`
        : "";
    return {
      action: "denied",
      sessionId: incoming,
      record: current,
      path,
      message: `occupancy:steal requires --confirm after naming the occupant.${occupantDetail}`,
      code: 2,
    };
  }
  const named = input.occupant?.trim() ?? "";
  if (named.length === 0) {
    return {
      action: "denied",
      sessionId: incoming,
      record: readOccupancy(projectRoot),
      path,
      message: "occupancy:steal requires --occupant <session-id> to name the current occupant.",
      code: 2,
    };
  }
  const existing = readOccupancy(projectRoot);
  const live = liveOccupancyOnTree(projectRoot, existing, now);
  // A grant admits writes, never the lease itself (#3755). Letting a child steal
  // from the owner that admitted it would turn delegated write access into a
  // path to replace the delegator — the escalation explicit membership exists to
  // remove. Cooperative, like the rest of this file: a caller can present some
  // other id, and then it is a stranger doing a confirmed steal, on the record.
  const stealerGrant = live === null ? null : occupancyGrantFor(live, incoming, now);
  if (live !== null && stealerGrant !== null) {
    return {
      action: "denied",
      sessionId: incoming,
      record: live,
      path,
      message: formatOccupancyMemberAdministrationRefusal(live, stealerGrant, "occupancy:steal"),
      code: 1,
    };
  }
  if (live !== null && live.sessionId !== named) {
    return {
      action: "denied",
      sessionId: incoming,
      record: live,
      path,
      message:
        `occupancy:steal named occupant ${named} does not match live occupant ${live.sessionId}.\n` +
        formatOccupancyRemediation(live, now, undefined, undefined, projectRoot),
      code: 1,
    };
  }
  if (input.write === false) {
    return {
      action: "stolen",
      sessionId: incoming,
      record: live,
      path,
      message:
        live === null
          ? `occupancy steal preview: writer would be session ${incoming}`
          : `occupancy steal preview: ${live.sessionId} would be replaced by session ${incoming}`,
      code: 0,
    };
  }
  return withOccupancyLock(
    projectRoot,
    (fence) => {
      const existingLocked = readOccupancy(projectRoot);
      const liveLocked = liveOccupancyOnTree(projectRoot, existingLocked, now);
      const storedLocked =
        existingLocked !== null &&
        occupancyWorktreeMatches(existingLocked.worktreePath, projectRoot)
          ? existingLocked
          : null;
      if (
        primaryCheckoutClaimBlocked(
          projectRoot,
          incoming,
          now,
          input.primaryClaimException,
          liveLocked,
          storedLocked,
        )
      ) {
        return primaryClaimRefusal(projectRoot, incoming, path);
      }
      const lockedStealerGrant =
        liveLocked === null ? null : occupancyGrantFor(liveLocked, incoming, now);
      if (liveLocked !== null && lockedStealerGrant !== null) {
        return {
          action: "denied" as const,
          sessionId: incoming,
          record: liveLocked,
          path,
          message: formatOccupancyMemberAdministrationRefusal(
            liveLocked,
            lockedStealerGrant,
            "occupancy:steal",
          ),
          code: 1,
        };
      }
      if (liveLocked !== null && liveLocked.sessionId !== named) {
        return {
          action: "denied" as const,
          sessionId: incoming,
          record: liveLocked,
          path,
          message:
            `occupancy:steal named occupant ${named} does not match live occupant ${liveLocked.sessionId}.\n` +
            formatOccupancyRemediation(liveLocked, now, undefined, undefined, projectRoot),
          code: 1,
        };
      }
      const priorClock =
        existingLocked !== null
          ? ` (${formatLastWritePhrase(existingLocked, now)}, ${occupancyClockLine(existingLocked)})`
          : "";
      const written = writeOccupancyRecord(
        projectRoot,
        {
          sessionId: incoming,
          worktreePath: resolve(projectRoot),
          intent: input.intent ?? "mutation",
          claimedAt: now,
          heartbeatAt: now,
          lastWriteAt: null,
          identityProvenance: input.identityProvenance ?? claim.provenance,
          host: input.host ?? occupancyHost(input.env),
          address: input.address ?? occupancyAddress(input.env),
          retainCapable: input.retainCapable ?? false,
          joinProtocol: input.joinProtocol ?? "none",
          // A steal replaces the owner, and grants are that owner's word about
          // who may write. The new owner never said it, so it does not inherit
          // the members either (#3755).
          grants: [],
        },
        fence,
      );
      if (!written.ok) {
        return {
          action: "denied" as const,
          sessionId: incoming,
          record: liveLocked,
          path,
          message: `occupancy persist failed: ${written.error}`,
          code: 1,
        };
      }
      const record = written.record;
      const root = resolve(projectRoot);
      return {
        action: "stolen" as const,
        sessionId: record.sessionId,
        record,
        path,
        message:
          `occupancy stolen from ${named}${priorClock}; writer is now session ${record.sessionId}. ` +
          `Lease view: ${formatOccupancyLeaseViewNote(path)}. Target root: ${root}. ` +
          `Presenter/writer: ${record.sessionId}. Permitted lease operation completed: occupancy:steal. ` +
          "This command changes the lease only; direct writes remain denied unless ritual state already names the same owner. " +
          "Required ceremony: run " +
          "`deft session:start --rearm --session-id=<same-session-id>` when re-arm is eligible; otherwise run " +
          "`deft session:start --session-id=<same-session-id>` for a cold ceremony, using the writer ID above.",
        code: 0,
      };
    },
    input.lockDeps,
  );
}

/** The identity a manual `occupancy:release` / `session:end` presents (#6679). */
export interface ReleasePresentedIdentity {
  /** The id this release acts under; empty when nothing was presented. */
  readonly sessionId: string;
  readonly source: "explicit" | "host" | "none";
  /** Identity-contract hosts declared in the environment. */
  readonly declaredHosts: readonly HookHostIdentityProvider[];
  /** True when a bare release found `DEFT_SESSION_ID` set and did not use it. */
  readonly ignoredEnvironmentId: boolean;
  /** Canonical id `GROK_SESSION_ID` maps to, when a bare release did not use it. */
  readonly unusedGrokOwner: string | null;
}

/**
 * Release identity (#6679). An explicit `--session-id` is used as given. A bare
 * release does not read `DEFT_SESSION_ID`: a child process inherits it, so it
 * would present the parent. It uses the Grok host owner only when Grok is the
 * only declared host, because Grok's hook never rewrites lifecycle commands and
 * `GROK_SESSION_ID` is how a Grok session presents itself. Otherwise it presents
 * no identity. Claim, heartbeat, grant and swarm close-out keep
 * `resolvePresentedIdentity`.
 */
export function resolveReleasePresentedIdentity(
  input: { readonly sessionId?: string; readonly env?: NodeJS.ProcessEnv } = {},
): ReleasePresentedIdentity {
  const env = input.env ?? process.env;
  const declaredHosts = detectDeclaredIdentityHosts(env);
  const hostOwner = ambientHostSessionOwner(env);
  const explicit = input.sessionId?.trim();
  if (explicit) {
    return {
      sessionId: explicit,
      source: "explicit",
      declaredHosts,
      ignoredEnvironmentId: false,
      unusedGrokOwner: null,
    };
  }
  const ignoredEnvironmentId = (env.DEFT_SESSION_ID?.trim() ?? "").length > 0;
  const grokAlone = declaredHosts.length === 1 && declaredHosts[0] === "grok";
  if (grokAlone && hostOwner !== null) {
    return {
      sessionId: hostOwner,
      source: "host",
      declaredHosts,
      ignoredEnvironmentId,
      unusedGrokOwner: null,
    };
  }
  return {
    sessionId: "",
    source: "none",
    declaredHosts,
    ignoredEnvironmentId,
    unusedGrokOwner: hostOwner,
  };
}

/**
 * Refusal for a release by a caller that does not own the lease (#6679).
 *
 * It names the owner and the lease's liveness and tells the caller to leave the
 * lease in place. It prints no `occupancy:steal` command and no command filled
 * with the owner's id: on the primary checkout steal and claim-over both refuse
 * a caller beside live sibling leases, and a quiet lease blocks no write and is
 * its owner's re-claim token (#5413).
 */
export function formatOccupancyReleaseRefusal(
  record: OccupancyRecord,
  now: Date,
  identity: ReleasePresentedIdentity,
): string {
  const owner = record.sessionId;
  const caller = identity.sessionId;
  const liveness = occupancyLiveness(record, now);
  const presented =
    caller.length > 0 ? `presented session ${caller}` : "presented no session identity";
  const lines = [
    OCCUPANCY_ADVISORY_COORDINATION_PREFACE,
    `occupancy:release refused: this lease belongs to session ${owner} (liveness=${liveness}, ` +
      `intent=${record.intent}, heartbeat ${heartbeatAgeSeconds(record, now)}s ago, ` +
      `${occupancyClockLine(record)}), and this process ${presented}. Only session ${owner} ` +
      "may present that id to release it. Never copy a lease's session_id into a release command.",
  ];
  lines.push(
    liveness === "live"
      ? "Leave this lease in place: stay read-only (`session:start --read-only`) or work in your " +
          "own worktree. Its owner releases it with its own `occupancy:release` / `session:end`."
      : `This lease is ${liveness}: it blocks no write, and its owner can re-claim it. Leave it in ` +
          "place: stay read-only (`session:start --read-only`) or work in your own worktree.",
  );
  if (caller.length === 0) {
    lines.push(
      "A bare release does not use DEFT_SESSION_ID, because child processes inherit it. It uses " +
        "the Grok host owner only when Grok is the only declared host.",
    );
    if (identity.declaredHosts.length > 1) {
      lines.push(
        `More than one identity host is declared in this environment ` +
          `(${identity.declaredHosts.join(", ")}), so this bare release presents no host owner.`,
      );
    }
    if (identity.unusedGrokOwner !== null) {
      lines.push(
        `Note: GROK_SESSION_ID in this environment maps to ${identity.unusedGrokOwner}. Child ` +
          "processes inherit that variable; present that id only if this session is that Grok session.",
      );
    }
  }
  return lines.join("\n");
}

/**
 * Release the caller's own lease.
 *
 * Owner-only, live or not (#6679). A lease recorded for this checkout is freed
 * only when the presented id equals its owner, whether the lease is live,
 * heartbeat-stale or age-capped. This extends the #6274 rule of
 * `releaseOwnedOccupancyOnSessionEnd` to the manual verb. A quiet lease blocks
 * no write and is its owner's re-claim token (#5413), so a non-owner has no
 * reason to delete it. A record that names a different checkout is residue and
 * stays clearable by any caller.
 *
 * Identity comes from `resolveReleasePresentedIdentity`, not the shared lookup:
 * a bare release does not read the inherited `DEFT_SESSION_ID` (#6679). Letting
 * an unidentified caller release the occupant the lease file records would make
 * possession of that file path into authority to delete it (#3954).
 */
export function releaseOccupancy(
  projectRoot: string,
  input: {
    readonly sessionId?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: Date;
    readonly swarmCloseout?: boolean;
    readonly lockDeps?: LockDeps;
  } = {},
): OccupancyDecision {
  const now = input.now ?? new Date();
  // #5544 P2: share the lease-root view CLI and Write hooks use for this tree.
  const root = resolveOccupancyLeaseRoot(projectRoot);
  const path = occupancyPath(root);
  const identity = resolveReleasePresentedIdentity(input);
  const caller = identity.sessionId;
  const leaseNote = ` ${formatOccupancyLeaseViewNote(path)}`;
  const refusal = (record: OccupancyRecord, rerun: string): string => {
    const grant = caller.length > 0 ? occupancyGrantFor(record, caller, now) : null;
    return (
      (grant === null
        ? formatOccupancyReleaseRefusal(record, now, identity)
        : formatOccupancyMemberAdministrationRefusal(record, grant, "occupancy:release")) +
      leaseNote +
      rerun
    );
  };
  return withOccupancyLock(
    root,
    (fence) => {
      const existing = readOccupancy(root);
      if (existing === null) {
        // #6143: release with no lease still clears an abandoned applying-host soft claim.
        try {
          fence();
          containedRemove({ root, target: applyingHostPath(root) });
        } catch {
          /* best-effort */
        }
        return {
          action: "released" as const,
          sessionId: caller,
          record: null,
          path,
          message: formatOccupancyAlreadyFree(path),
          code: 0,
        };
      }
      // #6679: owner-only on this checkout, live or not; an other-checkout record is residue.
      const onThisTree = occupancyWorktreeMatches(existing.worktreePath, root);
      const owns = caller.length > 0 && caller === existing.sessionId;
      if (onThisTree && !owns) {
        return {
          action: "denied" as const,
          sessionId: caller,
          record: existing,
          path,
          message: refusal(existing, formatReleaseRerunLine(caller)),
          code: 1,
        };
      }
      // #4544 residual after #5253: only after ownership/expiry admits release —
      // never stamp Prefer-A marker / rewrite AGENTS.md for a denied caller (#4544 P1).
      // Session exit with this-session untracked product evidence must still reach
      // enforce when markWrite persist never ran (Shell-bypass / hookless).
      // Prefer-A #5544 residual / babysit P1: header check uses the supplied project
      // root (consumer AGENTS.md), not the git lease root (which may be a parent repo).
      const evidenceGate = enforceConsumerHeaderPlaceholderWhenProductEvidence(projectRoot);
      if (!evidenceGate.ok) {
        return {
          action: "denied" as const,
          sessionId: caller,
          record: existing,
          path,
          message: evidenceGate.message + leaseNote,
          code: 1,
        };
      }
      fence();
      const still = readOccupancy(root);
      if (still === null) {
        return {
          action: "released" as const,
          sessionId: caller,
          record: null,
          path,
          message: formatOccupancyAlreadyFree(path),
          code: 0,
        };
      }
      if (still.sessionId !== existing.sessionId) {
        throw new Error("lock compromised: occupancy session changed before release");
      }
      if (onThisTree && caller !== still.sessionId) {
        return {
          action: "denied" as const,
          sessionId: caller,
          record: still,
          path,
          message: refusal(still, ""),
          code: 1,
        };
      }
      removeOccupancyFile(root, fence);
      // #6143 P3: session:end / occupancy:release clear applying-host with the lease.
      try {
        containedRemove({ root, target: applyingHostPath(root) });
      } catch {
        /* best-effort; lease release already succeeded */
      }
      return {
        action: "released" as const,
        sessionId: still.sessionId,
        record: null,
        path,
        message: `occupancy released session ${still.sessionId} (${formatOccupancyLeaseViewNote(path)})`,
        code: 0,
      };
    },
    input.lockDeps,
  );
}

/** Outcome of the host session-end owner release (#6274). */
export type SessionEndReleaseOutcome = "released" | "no-identity" | "no-lease" | "foreign-owner";

export interface SessionEndReleaseResult {
  readonly outcome: SessionEndReleaseOutcome;
  /** Owner id derived from the ending session's payload, or null when absent. */
  readonly ownerSessionId: string | null;
  /** Session recorded on the lease that was read, or null when none. */
  readonly leaseSessionId: string | null;
  readonly path: string;
  /** True only when the applying-host record belonged to the ending session. */
  readonly applyingHostRemoved: boolean;
  readonly message: string;
}

/**
 * Strict owner release for a host SessionEnd hook (#6274 Prefer-A Bound limb 3).
 *
 * Removes the lease only when `ownerSessionId` (derived by the caller from the
 * hook payload, never ambient identity) equals the recorded owner, live or
 * expired. There is no header enforcement and no project write: shutdown must
 * not edit consumer content (#6274 F2). No id, no lease or another owner
 * leaves every file untouched, applying-host included (#6274 F1). On its own
 * release it removes applying-host only when that record names the same
 * session. The manual `occupancy:release` / `session:end` path applies the same
 * owner-only rule since #6679 (`releaseOccupancy`).
 */
export function releaseOwnedOccupancyOnSessionEnd(
  projectRoot: string,
  input: { readonly ownerSessionId: string | null | undefined; readonly lockDeps?: LockDeps },
): SessionEndReleaseResult {
  const root = resolveOccupancyLeaseRoot(projectRoot);
  const path = occupancyPath(root);
  const owner = input.ownerSessionId?.trim() ?? "";
  const untouched = (
    outcome: Exclude<SessionEndReleaseOutcome, "released">,
    leaseSessionId: string | null,
  ): SessionEndReleaseResult => ({
    outcome,
    ownerSessionId: owner.length > 0 ? owner : null,
    leaseSessionId,
    path,
    applyingHostRemoved: false,
    message:
      outcome === "no-identity"
        ? "session end: no payload session id; occupancy left unchanged"
        : outcome === "no-lease"
          ? "session end: no occupancy lease; nothing released"
          : `session end: lease belongs to ${leaseSessionId ?? "<unknown>"}; occupancy left unchanged`,
  });
  if (owner.length === 0) return untouched("no-identity", null);
  // Unlocked pre-check keeps the common no-op paths free of lock-file churn.
  const peek = readOccupancy(root);
  if (peek === null) return untouched("no-lease", null);
  if (peek.sessionId !== owner) return untouched("foreign-owner", peek.sessionId);
  return withOccupancyLock(
    root,
    (fence) => {
      const existing = readOccupancy(root);
      if (existing === null) return untouched("no-lease", null);
      if (existing.sessionId !== owner) return untouched("foreign-owner", existing.sessionId);
      removeOccupancyFile(root, fence);
      let applyingHostRemoved = false;
      let cleanupNote = "";
      const applying = readApplyingHost(root);
      if (
        (applying.status === "ok" || applying.status === "stale") &&
        applying.record.applyingHostSessionId === owner
      ) {
        try {
          fence();
          containedRemove({ root, target: applyingHostPath(root) });
          applyingHostRemoved = true;
        } catch (cause) {
          // Best-effort: the lease release already succeeded; say so in the one diagnostic.
          cleanupNote = `; own applying-host record not removed: ${String(cause)}`;
        }
      }
      return {
        outcome: "released" as const,
        ownerSessionId: owner,
        leaseSessionId: existing.sessionId,
        path,
        applyingHostRemoved,
        message: `session end: occupancy released session ${owner}${cleanupNote}`,
      };
    },
    input.lockDeps,
  );
}

/**
 * Steal claim-first rollback is release-to-empty, not restore-previous (#3906).
 * Compare-and-delete removes the persist-time stolen record; it does not
 * rewrite the previous occupant.
 */
export const OCCUPANCY_STEAL_CLAIM_FIRST_ROLLBACK = "release-to-empty" as const;

export function isPersistTimeAcquisition(action: OccupancyAction): boolean {
  return action === "claimed" || action === "stolen";
}

function acquiredRecordStillCurrent(
  existing: OccupancyRecord,
  acquired: OccupancyDecision,
): boolean {
  if (existing.sessionId !== acquired.sessionId) return false;
  const rec = acquired.record;
  if (rec === null) return true;
  if (existing.claimedAt.getTime() !== rec.claimedAt.getTime()) return false;
  if (existing.heartbeatAt.getTime() !== rec.heartbeatAt.getTime()) return false;
  const existingWrite = existing.lastWriteAt?.getTime() ?? null;
  const acquiredWrite = rec.lastWriteAt?.getTime() ?? null;
  return existingWrite === acquiredWrite;
}

function ritualAlignedAfterAcquisition(projectRoot: string, acquired: OccupancyDecision): boolean {
  const rec = acquired.record;
  if (rec === null) return false;
  const [state] = readRitualState(projectRoot);
  if (state === null || state.sessionId !== acquired.sessionId) return false;
  return state.startedAt.getTime() > rec.heartbeatAt.getTime();
}

/**
 * Compare-and-delete a persist-time claimed or stolen lease this invocation
 * wrote (#3906 / #4444). Does not release heartbeat. Does not restore a
 * stolen-from occupant (`OCCUPANCY_STEAL_CLAIM_FIRST_ROLLBACK`). Does not
 * run `releaseOccupancy` consumer-header enforcement. Skips delete when a
 * later same-id heartbeat/write advanced the lease or ritual aligned after
 * this persist.
 */
export function rollbackAcquiredOccupancy(
  projectRoot: string,
  acquired: OccupancyDecision,
  input: { readonly lockDeps?: LockDeps } = {},
): OccupancyDecision {
  // #5544: rollback must target the same lease root claim wrote.
  projectRoot = resolveOccupancyLeaseRoot(projectRoot);
  const path = occupancyPath(projectRoot);
  if (!isPersistTimeAcquisition(acquired.action)) {
    return {
      action: acquired.action,
      sessionId: acquired.sessionId,
      record: readOccupancy(projectRoot),
      path,
      message: `occupancy rollback skipped: persist-time action ${acquired.action} is not claimed or stolen`,
      code: 0,
    };
  }
  return withOccupancyLock(
    projectRoot,
    (fence) => {
      const existing = readOccupancy(projectRoot);
      if (existing === null) {
        return {
          action: "released" as const,
          sessionId: acquired.sessionId,
          record: null,
          path,
          message: formatOccupancyAlreadyFree(path),
          code: 0,
        };
      }
      if (!acquiredRecordStillCurrent(existing, acquired)) {
        return {
          action: "denied" as const,
          sessionId: acquired.sessionId,
          record: existing,
          path,
          message: "occupancy rollback skipped: acquired record is no longer current",
          code: 0,
        };
      }
      if (ritualAlignedAfterAcquisition(projectRoot, acquired)) {
        return {
          action: "denied" as const,
          sessionId: acquired.sessionId,
          record: existing,
          path,
          message:
            "occupancy rollback skipped: ritual has aligned for this session since acquisition",
          code: 0,
        };
      }
      fence();
      const still = readOccupancy(projectRoot);
      if (still === null) {
        return {
          action: "released" as const,
          sessionId: acquired.sessionId,
          record: null,
          path,
          message: formatOccupancyAlreadyFree(path),
          code: 0,
        };
      }
      if (!acquiredRecordStillCurrent(still, acquired)) {
        return {
          action: "denied" as const,
          sessionId: acquired.sessionId,
          record: still,
          path,
          message: "occupancy rollback skipped: acquired record is no longer current",
          code: 0,
        };
      }
      if (ritualAlignedAfterAcquisition(projectRoot, acquired)) {
        return {
          action: "denied" as const,
          sessionId: acquired.sessionId,
          record: still,
          path,
          message:
            "occupancy rollback skipped: ritual has aligned for this session since acquisition",
          code: 0,
        };
      }
      removeOccupancyFile(projectRoot, fence);
      return {
        action: "released" as const,
        sessionId: still.sessionId,
        record: null,
        path,
        message:
          acquired.action === "stolen"
            ? `occupancy rolled back session ${still.sessionId} (${OCCUPANCY_STEAL_CLAIM_FIRST_ROLLBACK})`
            : `occupancy rolled back session ${still.sessionId}`,
        code: 0,
      };
    },
    input.lockDeps,
  );
}

export interface OccupancyMembershipInput {
  /** The owner issuing or withdrawing the grant; never the child. */
  readonly sessionId?: string;
  readonly childSessionId?: string;
  readonly role?: string;
  readonly worktreePath?: string;
  /** Explicit end of the grant; clamped to the owner's own lease cap. */
  readonly expiresAt?: Date;
  readonly ttlMs?: number;
  readonly host?: string;
  readonly address?: string;
  readonly joinProtocol?: OccupancyJoinProtocol;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  readonly lockDeps?: LockDeps;
}

/**
 * Refuse an owner-only verb, saying which of the three the caller is.
 *
 * The caller is passed to `formatOccupancyRemediation` as the presented id
 * (#3954): every one of these surfaces now resolves an actor the caller may not
 * have chosen explicitly, so a refusal that does not name what was presented
 * leaves it guessing which identity it was refused under.
 */
function membershipOwnerDenial(
  live: OccupancyRecord,
  caller: string,
  now: Date,
  verb: string,
  projectRoot?: string,
): string {
  const grant = occupancyGrantFor(live, caller, now);
  return grant === null
    ? formatOccupancyRemediation(live, now, caller, undefined, projectRoot)
    : formatOccupancyMemberAdministrationRefusal(live, grant, verb);
}

/**
 * Admit a dispatched child to this lease for writes (#3755).
 *
 * Owner-only, and the record is the point: a child that writes here is named
 * on the lease it writes under, so an unexpected edit resolves to a session, a
 * role and a tree instead of to "somebody who had the string". The grant cannot
 * outlive the lease that issued it — expiry is clamped to the absolute lease
 * cap — and it buys writes alone.
 */
export function grantOccupancyMembership(
  projectRoot: string,
  input: OccupancyMembershipInput = {},
): OccupancyDecision {
  // #5544: membership verbs share claim/release lease-root view.
  projectRoot = resolveOccupancyLeaseRoot(projectRoot);
  const now = input.now ?? new Date();
  const path = occupancyPath(projectRoot);
  const identity = resolvePresentedIdentity(input);
  const owner = identity.sessionId;
  const split = formatPresentedIdentityDisagreement(identity);
  const child = input.childSessionId?.trim() ?? "";
  const role = input.role?.trim() ?? "";
  if (owner.length === 0) {
    return {
      action: "denied",
      sessionId: "",
      record: readOccupancy(projectRoot),
      path,
      message:
        "occupancy:grant needs the owner id: pass --session-id <your-session-id> or set " +
        "DEFT_SESSION_ID. Only the occupant may admit a child to its lease.",
      code: 2,
    };
  }
  if (child.length === 0) {
    return {
      action: "denied",
      sessionId: owner,
      record: readOccupancy(projectRoot),
      path,
      message:
        "occupancy:grant needs --child-session-id <session-id>: the id the dispatched child " +
        "will present on its own writes.",
      code: 2,
    };
  }
  if (child === owner) {
    return {
      action: "denied",
      sessionId: owner,
      record: readOccupancy(projectRoot),
      path,
      message:
        "occupancy:grant refuses a self-grant: the lease already admits its owner, so a grant " +
        "naming the same id records nothing and would only blur who wrote what.",
      code: 2,
    };
  }
  // #3954 item 3. A child id under the reserved `host:` prefix must be a
  // well-formed canonical owner: measured, `host:nosuchhost:v9:zzzz` and
  // `host:grok:v1:!!!not-base64url!!!` were granted and then admitted as
  // `member` by the write gate, so the lease read as membership while admitting
  // nobody. An id outside that prefix is still accepted, because a child on a
  // host with no identity contract presents whatever `DEFT_SESSION_ID` holds
  // and refusing that would deny a grant nothing has measured wrong.
  if (claimsHostSessionIdShape(child) && parseCanonicalHostSessionId(child) === null) {
    return {
      action: "denied",
      sessionId: owner,
      record: readOccupancy(projectRoot),
      path,
      message:
        `occupancy:grant refuses the child id ${renderEchoedSessionId(child)}: the \`host:\` prefix is reserved for ` +
        "host-published identity, and this is not a well-formed owner " +
        "(`host:<provider>:v1:<base64url>`), so no session could ever present it. Pass the id " +
        "the child's own host publishes, or an opaque id the child sets as DEFT_SESSION_ID.",
      code: 2,
    };
  }
  // Same defect one step subtler: re-prefixing the owner's own payload under a
  // second provider passes the shape check and is a self-grant in disguise --
  // no session on that other host would present it, and the owner already holds
  // the lease outright.
  const childParts = parseCanonicalHostSessionId(child);
  const ownerParts = parseCanonicalHostSessionId(owner);
  if (
    childParts !== null &&
    ownerParts !== null &&
    childParts.rawSessionId === ownerParts.rawSessionId
  ) {
    return {
      action: "denied",
      sessionId: owner,
      record: readOccupancy(projectRoot),
      path,
      message:
        `occupancy:grant refuses the child id ${renderEchoedSessionId(child)}: it carries this lease owner's own host ` +
        `session (${ownerParts.rawSessionId}) under provider ${childParts.provider}. That is a ` +
        "self-grant across a provider prefix, and the child it names cannot exist.",
      code: 2,
    };
  }
  if (!(SWARM_WORKER_ROLES as readonly string[]).includes(role)) {
    return {
      action: "denied",
      sessionId: owner,
      record: readOccupancy(projectRoot),
      path,
      message:
        `occupancy:grant needs --role from ${SWARM_WORKER_ROLES.join(", ")}. The role is what the ` +
        "grant is for; an unnamed role makes the record unreadable after the fact.",
      code: 2,
    };
  }
  const ttlMs = input.ttlMs ?? OCCUPANCY_GRANT_TTL_MS;
  return withOccupancyLock(
    projectRoot,
    (fence) => {
      const current = readOccupancy(projectRoot);
      const live = liveOccupancyOnTree(projectRoot, current, now);
      if (live === null) {
        const capped =
          current !== null &&
          occupancyWorktreeMatches(current.worktreePath, projectRoot) &&
          current.sessionId === owner &&
          occupancyLiveness(current, now) === "age-capped";
        return {
          action: "denied" as const,
          sessionId: owner,
          record: capped ? current : null,
          path,
          message:
            capped && current !== null
              ? formatOccupancyAgeCapRemediation(current, now)
              : "occupancy:grant found no live lease to grant on. A grant is derived authority, " +
                `so claim the worktree first with \`deft session:start --session-id=${commandSessionId(owner, "<your-session-id>")}\`.`,
          code: 1,
        };
      }
      if (live.sessionId !== owner) {
        return {
          action: "denied" as const,
          sessionId: owner,
          record: live,
          path,
          message: membershipOwnerDenial(live, owner, now, "occupancy:grant", projectRoot) + split,
          code: 1,
        };
      }
      const requested = input.expiresAt ?? new Date(now.getTime() + ttlMs);
      if (requested.getTime() <= now.getTime()) {
        return {
          action: "denied" as const,
          sessionId: owner,
          record: live,
          path,
          message:
            "occupancy:grant refuses an expiry that is already past: a grant that admits nobody " +
            "is indistinguishable from no grant, and recording one would only mislead.",
          code: 2,
        };
      }
      // A grant is derived authority, so it dies with the lease it derives from
      // (#3755). Without this clamp a chain of grants would outlast the absolute
      // cap that keeps a worktree reclaimable.
      const leaseEnds = live.claimedAt.getTime() + OCCUPANCY_MAX_LEASE_MS;
      const expiresAt = requested.getTime() > leaseEnds ? new Date(leaseEnds) : requested;
      const clamped = expiresAt.getTime() !== requested.getTime();
      const kept = liveOccupancyGrants(live, now).filter(
        (existing) => existing.childSessionId !== child,
      );
      if (kept.length >= OCCUPANCY_MAX_GRANTS) {
        return {
          action: "denied" as const,
          sessionId: owner,
          record: live,
          path,
          message:
            `occupancy:grant refuses a ${OCCUPANCY_MAX_GRANTS + 1}th live grant on one lease. ` +
            "Revoke a finished child (`occupancy:grant --revoke --child-session-id=<id>`) or let " +
            "its grant expire.",
          code: 1,
        };
      }
      const grant: OccupancyGrant = {
        ownerSessionId: owner,
        childSessionId: child,
        worktreePath: input.worktreePath?.trim() || live.worktreePath,
        role: role as SwarmWorkerRole,
        expiresAt,
        host: input.host?.trim() || "none",
        address: input.address?.trim() || "none",
        joinProtocol: input.joinProtocol ?? "parent-message",
      };
      const written = writeOccupancyRecord(
        projectRoot,
        {
          sessionId: live.sessionId,
          worktreePath: live.worktreePath,
          intent: live.intent,
          claimedAt: live.claimedAt,
          // Issuing a grant is the owner touching its own lease, which is what
          // heartbeat_at records; claimed_at is untouched, so the cap holds.
          heartbeatAt: now,
          lastWriteAt: live.lastWriteAt,
          identityProvenance: live.identityProvenance,
          host: live.host,
          address: live.address,
          retainCapable: live.retainCapable,
          joinProtocol: live.joinProtocol,
          grants: [...kept, grant],
        },
        fence,
      );
      if (!written.ok) {
        return {
          action: "denied" as const,
          sessionId: owner,
          record: live,
          path,
          message: `occupancy persist failed: ${written.error}`,
          code: 1,
        };
      }
      const record = written.record;
      return {
        action: "granted" as const,
        sessionId: owner,
        record,
        path,
        message:
          `occupancy grant issued to session ${child} (role=${grant.role}, ` +
          `worktree=${grant.worktreePath}, expires ${timestampIso(expiresAt)}` +
          `${clamped ? ", clamped to this lease's absolute age cap" : ""}). ` +
          "It admits writes only; release, steal, heartbeat and cohort close-out stay yours.",
        code: 0,
      };
    },
    input.lockDeps,
  );
}

/**
 * Withdraw a child's grant early (#3755). Expiry already bounds every grant, so
 * this exists for the case expiry cannot serve: the child finished, or should
 * never have been admitted, and the owner wants that true now.
 */
export function revokeOccupancyMembership(
  projectRoot: string,
  input: OccupancyMembershipInput = {},
): OccupancyDecision {
  // #5544: membership verbs share claim/release lease-root view.
  projectRoot = resolveOccupancyLeaseRoot(projectRoot);
  const now = input.now ?? new Date();
  const path = occupancyPath(projectRoot);
  const identity = resolvePresentedIdentity(input);
  const owner = identity.sessionId;
  const split = formatPresentedIdentityDisagreement(identity);
  // Revoke deliberately skips the grant-time child-id checks: a malformed grant
  // written before those checks existed must stay withdrawable (#3954 item 3).
  const child = input.childSessionId?.trim() ?? "";
  if (owner.length === 0 || child.length === 0) {
    return {
      action: "denied",
      sessionId: owner,
      record: readOccupancy(projectRoot),
      path,
      message:
        "occupancy:grant --revoke needs both the owner id (--session-id or DEFT_SESSION_ID) and " +
        "--child-session-id <session-id>.",
      code: 2,
    };
  }
  return withOccupancyLock(
    projectRoot,
    (fence) => {
      const current = readOccupancy(projectRoot);
      const live = liveOccupancyOnTree(projectRoot, current, now);
      if (live === null) {
        return {
          action: "revoked" as const,
          sessionId: owner,
          record: null,
          path,
          message:
            "occupancy:grant --revoke found no live lease, so no grant survives it either: " +
            "grants die with the lease that issued them.",
          code: 0,
        };
      }
      if (live.sessionId !== owner) {
        return {
          action: "denied" as const,
          sessionId: owner,
          record: live,
          path,
          message:
            membershipOwnerDenial(live, owner, now, "occupancy:grant --revoke", projectRoot) +
            split,
          code: 1,
        };
      }
      const before = liveOccupancyGrants(live, now);
      const remaining = before.filter((existing) => existing.childSessionId !== child);
      if (remaining.length === before.length) {
        return {
          action: "revoked" as const,
          sessionId: owner,
          record: live,
          path,
          message: `occupancy has no live grant for session ${child}; nothing to revoke.`,
          code: 0,
        };
      }
      const written = writeOccupancyRecord(
        projectRoot,
        {
          sessionId: live.sessionId,
          worktreePath: live.worktreePath,
          intent: live.intent,
          claimedAt: live.claimedAt,
          heartbeatAt: now,
          lastWriteAt: live.lastWriteAt,
          identityProvenance: live.identityProvenance,
          host: live.host,
          address: live.address,
          retainCapable: live.retainCapable,
          joinProtocol: live.joinProtocol,
          grants: remaining,
        },
        fence,
      );
      if (!written.ok) {
        return {
          action: "denied" as const,
          sessionId: owner,
          record: live,
          path,
          message: `occupancy persist failed: ${written.error}`,
          code: 1,
        };
      }
      const record = written.record;
      return {
        action: "revoked" as const,
        sessionId: owner,
        record,
        path,
        message: `occupancy grant revoked for session ${child}; its writes are refused from now on.`,
        code: 0,
      };
    },
    input.lockDeps,
  );
}

export interface OccupancyWriteGateResult {
  readonly allow: boolean;
  readonly message: string | null;
  readonly occupant: OccupancyRecord | null;
  /** True when this call re-stamped the owner's lease (#3599). */
  readonly refreshed: boolean;
  /** Set when the owner's own lease was inside the staleness window (#3599). */
  readonly warning: string | null;
  /** Why the write was admitted, or null on a refusal (#3755). */
  readonly admitted: Exclude<OccupancyAdmission, "stranger"> | null;
  /** The grant that admitted a member, or null (#3755). */
  readonly grant: OccupancyGrant | null;
}

export interface OccupancyWriteGateInput {
  readonly sessionId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  /**
   * Re-stamp the owner's lease on the same-session allow (#3599). Off by
   * default so the gate stays a pure read for callers that only probe; the
   * dispatcher turns it on for the evaluation that immediately precedes an
   * allowed write, so the stamp records a write that actually happened.
   */
  readonly refresh?: boolean;
  /**
   * Prefer-A durable product-mutation marker on refresh (#5176 / #4544).
   * Product-write allows opt in; Process-only / proposed-lifecycle exempt
   * must leave this false so planning writes cannot arm first-ship refuse.
   */
  readonly persistProductMutationMarker?: boolean;
  readonly lockDeps?: LockDeps;
  /**
   * Preferred base path for lease resolution (Write-hook `effectiveRoot`).
   * Still passed through `resolveOccupancyLeaseRoot` so subdirectory hooks
   * match the same lease file as claim/release (process cache avoids repeat git).
   */
  readonly leaseRoot?: string;
}

/**
 * Decide whether the presented session may write, and — on the owner-allow
 * path — keep the owner's lease alive (#3599).
 *
 * Before this, the gate was read-only on owner-allow, so the one event that
 * proves the owner is alive did not extend its lease: the live window was
 * twenty minutes from claim, once, regardless of how long the session worked.
 */
export function evaluateOccupancyWriteGate(
  projectRoot: string,
  input: OccupancyWriteGateInput = {},
): OccupancyWriteGateResult {
  const now = input.now ?? new Date();
  // #5544: lease identity is always the git worktree toplevel. leaseRoot is only
  // a preferred base path (hook effectiveRoot may be a subdirectory when writes
  // leave the git tree); never skip resolve, or read/match disagree (#5544 P1).
  projectRoot = resolveOccupancyLeaseRoot(input.leaseRoot ?? projectRoot);
  const incoming =
    input.sessionId?.trim() || (input.env ?? process.env).DEFT_SESSION_ID?.trim() || "";
  const stored = readOccupancy(projectRoot);
  const record =
    stored !== null && occupancyWorktreeMatches(stored.worktreePath, projectRoot) ? stored : null;
  const liveness = record === null ? null : occupancyLiveness(record, now);
  const admission = record === null ? "stranger" : occupancyAdmission(record, incoming, now);
  if (record !== null && liveness === "age-capped" && admission !== "stranger") {
    // Refuse the capped holder rather than warn it (#3599). Its tree is now
    // unheld, so allowing the write would let the very bearer the cap exists to
    // bound keep mutating a worktree a peer may claim between this allow and
    // the write itself. On gated writes the identity comes from the host
    // payload, so the holder cannot present a stranger's id to dodge this.
    //
    // A granted child is refused on the same footing (#3755). Its grant is
    // derived from this lease, so once the lease is gone the grant authorizes
    // writes to a tree nobody holds — the exact bypass the cap exists to close,
    // one hop removed.
    //
    // #5413: thread primary / matching-reclaim context so a non-matching
    // caller on the primary checkout gets the blocked-primary recovery text
    // instead of a session:start re-claim that primary would still refuse.
    const matchingReclaim =
      admission === "owner" && matchingOwnerExpiredResidue(projectRoot, incoming, now, record);
    return {
      allow: false,
      message: formatOccupancyAgeCapRemediation(record, now, OCCUPANCY_MAX_LEASE_MS, {
        primaryCheckout: isMainWorktreePath(projectRoot),
        matchingResidueReclaimAdmitted: matchingReclaim,
      }),
      occupant: null,
      refreshed: false,
      warning: null,
      admitted: null,
      grant: null,
    };
  }
  // Two-axis unknown-lease axis (#3729 Prefer-A): absent or not-live → fail open
  // (OCCUPANCY_UNKNOWN_LEASE_POLICY / OCCUPANCY_FREE_TREE_SELECTION). This is the
  // documented coordination contract, not an unfinished auto-claim.
  if (record === null || liveness !== "live") {
    return {
      allow: true,
      message: null,
      occupant: null,
      refreshed: false,
      warning: null,
      admitted: null,
      grant: null,
    };
  }
  const live = record;
  if (admission === "stranger") {
    // Two-axis unknown-identity axis (#3729 Prefer-A): live lease + stranger →
    // fail closed (OCCUPANCY_UNKNOWN_IDENTITY_POLICY). Advisory coordination,
    // not authorization — prefer another worktree / grant over steal-as-primary.
    // #5544 P2: name the occupancy file (and effectiveRoot when the Write gate
    // supplies this projectRoot) so CLI/hook split-brain is diagnosable.
    const path = occupancyPath(projectRoot);
    return {
      allow: false,
      // The refused caller is told what identity it actually presented (#3873).
      // A hook process cannot otherwise know, and the grant this message offers
      // is only runnable when the occupant can name a non-empty child.
      message:
        `${formatOccupancyRemediation(live, now, incoming, input.env, projectRoot)} ` +
        formatOccupancyLeaseViewNote(path, { effectiveRoot: projectRoot }),
      occupant: live,
      refreshed: false,
      warning: null,
      admitted: null,
      grant: null,
    };
  }
  if (admission === "member") {
    // A member's write keeps the lease alive (#3755). The lease answers "who may
    // mutate this tree right now", and a tree a granted child is actively
    // writing is in use — letting it lapse would hand the worktree to a peer
    // mid-edit, which is the loss the TTL exists to prevent, not the abandonment
    // it exists to detect. Two bounds still hold: `claimedAt` is untouched, so
    // the absolute age cap is unmoved, and the grant expires on its own clock.
    const memberAgeMs = now.getTime() - live.heartbeatAt.getTime();
    const memberWarning =
      memberAgeMs >= OCCUPANCY_STALE_WARN_MS ? formatOccupancyStaleWarning(live, now) : null;
    if (input.refresh !== true || memberAgeMs < OCCUPANCY_REFRESH_AFTER_MS) {
      return {
        allow: true,
        message: null,
        occupant: live,
        refreshed: false,
        warning: memberWarning,
        admitted: "member",
        grant: occupancyGrantFor(live, incoming, now),
      };
    }
    const memberOutcome = restampOccupancyHeartbeat(
      projectRoot,
      live.sessionId,
      now,
      true,
      input.lockDeps,
      incoming,
      input.persistProductMutationMarker === true,
    );
    if (memberOutcome.status === "marker-failed") {
      return {
        allow: false,
        message:
          "occupancy product-mutation completion marker write failed: " +
          `${memberOutcome.error}. Retry the gated write; Process-only check ` +
          "must not treat a lost Prefer-A stamp as success (#5176 / #4544).",
        occupant: live,
        refreshed: false,
        warning: memberWarning,
        admitted: null,
        grant: null,
      };
    }
    if (memberOutcome.status !== "refreshed") {
      // Same re-decide as the owner path: contention says nothing about who
      // holds the lease now, so ask the file rather than the pre-lock snapshot.
      return evaluateOccupancyWriteGate(projectRoot, { ...input, now, refresh: false });
    }
    return {
      allow: true,
      message: null,
      occupant: memberOutcome.record,
      refreshed: true,
      warning: null,
      admitted: "member",
      grant: occupancyGrantFor(memberOutcome.record, incoming, now),
    };
  }

  const ageMs = now.getTime() - live.heartbeatAt.getTime();
  const warning = ageMs >= OCCUPANCY_STALE_WARN_MS ? formatOccupancyStaleWarning(live, now) : null;
  if (input.refresh !== true || ageMs < OCCUPANCY_REFRESH_AFTER_MS) {
    // #6973: every product write on a fresh lease evaluates the header gate, and
    // records the Prefer-A marker when it is absent, so product files committed
    // before the next re-stamp still count as product work and a retried write
    // after a refusal is refused again. Never writes AGENTS.md.
    if (input.refresh === true && input.persistProductMutationMarker === true) {
      const markerPresent = existsSync(productMutationCompletionMarkerPath(projectRoot));
      const chokepoint = enforceConsumerHeaderPlaceholderAtCompletionChokepoint(projectRoot, {
        recordedAt: now,
        skipMarkerStamp: markerPresent,
      });
      if (!chokepoint.ok) {
        return {
          allow: false,
          message: chokepoint.message,
          occupant: live,
          refreshed: false,
          warning,
          admitted: null,
          grant: null,
        };
      }
    }
    return {
      allow: true,
      message: null,
      occupant: live,
      refreshed: false,
      warning,
      admitted: "owner",
      grant: null,
    };
  }
  const outcome = restampOccupancyHeartbeat(
    projectRoot,
    live.sessionId,
    now,
    true,
    input.lockDeps,
    undefined,
    input.persistProductMutationMarker === true,
  );
  if (outcome.status === "marker-failed") {
    return {
      allow: false,
      message:
        "occupancy product-mutation completion marker write failed: " +
        `${outcome.error}. Retry the gated write; Process-only check must not ` +
        "treat a lost Prefer-A stamp as success (#5176 / #4544).",
      occupant: live,
      refreshed: false,
      warning,
      admitted: null,
      grant: null,
    };
  }
  if (outcome.status !== "refreshed") {
    // Neither failure leaves the pre-lock record usable. `lost` says the lease
    // changed hands outright. `unavailable` says only that the lock could not
    // be taken — but a peer takeover is one of the things that holds it, so a
    // re-stamp that blocks until timeout hides the same handover. Decide
    // against what is on disk now instead of the snapshot read at 598: a lease
    // still ours under contention re-allows exactly as before (#3736), while a
    // replacement owner wins (#3599). Re-entry cannot recurse — refresh is off.
    return evaluateOccupancyWriteGate(projectRoot, { ...input, now, refresh: false });
  }
  return {
    allow: true,
    message: null,
    occupant: outcome.record,
    refreshed: true,
    // `warning` was measured against the pre-refresh heartbeat. Returning it
    // beside a successful re-stamp would tell the owner its lease is going
    // stale on the very write that renewed it.
    warning: null,
    admitted: "owner",
    grant: null,
  };
}

/**
 * Outcome of a re-stamp attempt (#3599). `lost` and `unavailable` are kept
 * apart because they are different facts: the lease is provably not the
 * caller's any more, versus nothing about ownership was observed because the
 * file could not be touched. Collapsing them to one null loses the only
 * evidence a caller has for telling a takeover from a busy lock.
 */
type RestampOutcome =
  | { readonly status: "refreshed"; readonly record: OccupancyRecord }
  | { readonly status: "lost" }
  | { readonly status: "unavailable" }
  /** Prefer-A durable marker could not be written; product-write evidence lost. */
  | { readonly status: "marker-failed"; readonly error: string };

/**
 * Re-stamp an existing live lease held by `sessionId`. Reports `lost` when the
 * lease is gone, expired, or now held by someone else — refresh must never
 * claim or resurrect a lease, only extend one the caller already holds.
 *
 * Lock contention and IO errors report `unavailable` rather than `lost`: they
 * observed no owner at all, so they are not evidence of replacement. `heartbeat`
 * says so and leaves the lease alone; the write gate re-reads the file rather
 * than trusting either its own stale snapshot or a denial the lock never earned.
 */
function restampOccupancyHeartbeat(
  projectRoot: string,
  sessionId: string,
  now: Date,
  markWrite: boolean,
  lockDeps?: LockDeps,
  /** Refresh on behalf of this granted member rather than the owner (#3755). */
  memberSessionId?: string,
  /**
   * Prefer-A durable marker (#5176 / #4544). Independent of `markWrite` so
   * Process-only write-gate refresh can renew lastWriteAt without arming
   * first-ship refuse; product allows pass true.
   */
  persistProductMutationMarker = false,
): RestampOutcome {
  try {
    return withOccupancyLock<RestampOutcome>(
      projectRoot,
      (fence) => {
        const current = readOccupancy(projectRoot);
        if (current === null || current.sessionId !== sessionId) return { status: "lost" };
        if (liveOccupancyOnTree(projectRoot, current, now) === null) return { status: "lost" };
        // Re-check membership under the lock: the grant read before the wait may
        // have been revoked or expired while it ran (#3755).
        if (
          memberSessionId !== undefined &&
          occupancyGrantFor(current, memberSessionId, now) === null
        ) {
          return { status: "lost" };
        }
        const written = writeOccupancyRecord(
          projectRoot,
          {
            sessionId: current.sessionId,
            worktreePath: current.worktreePath,
            intent: current.intent,
            claimedAt: current.claimedAt,
            heartbeatAt: now,
            lastWriteAt: markWrite ? now : current.lastWriteAt,
            identityProvenance: current.identityProvenance,
            host: current.host,
            address: current.address,
            retainCapable: current.retainCapable,
            joinProtocol: current.joinProtocol,
            // Refresh extends the lease, so it also prunes the grants that died
            // while it ran; expiry is already refused on read (#3755).
            grants: liveOccupancyGrants(current, now),
          },
          fence,
          // Prefer-A marker only when the caller opts in (product-write allow) —
          // not on heartbeat/grant or Process-only write-gate refresh (#5176 / #4544).
          { persistProductMutationMarker },
        );
        if (!written.ok) {
          return { status: "marker-failed", error: written.error };
        }
        return { status: "refreshed", record: written.record };
      },
      lockDeps,
    );
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * Refresh the caller's own live lease (#3599). Discoverable counterpart to the
 * automatic write-gate refresh, for sessions whose work is long and quiet:
 * reading, building, or waiting produces no gated write to ride on.
 *
 * Never claims and never mints an owner — an unheld or foreign lease is denied.
 * #4624: not a remedy for a minted owner a later hook cannot present. Wiring
 * heartbeat into long verbs cannot close that deadlock: this verb is owner-only.
 */
export function heartbeatOccupancy(
  projectRoot: string,
  input: ApplyOccupancyInput = {},
): OccupancyDecision {
  // #5544: heartbeat shares claim/release lease-root view.
  projectRoot = resolveOccupancyLeaseRoot(projectRoot);
  const now = input.now ?? new Date();
  const path = occupancyPath(projectRoot);
  const identity = resolvePresentedIdentity(input);
  const caller = identity.sessionId;
  const split = formatPresentedIdentityDisagreement(identity);
  if (caller.length === 0) {
    return {
      action: "denied",
      sessionId: "",
      record: readOccupancy(projectRoot),
      path,
      message:
        "occupancy:heartbeat needs the owner id: pass --session-id <your-session-id> or set " +
        "DEFT_SESSION_ID. Refresh extends an existing lease and never mints an owner.",
      code: 2,
    };
  }
  const existing = readOccupancy(projectRoot);
  const live = liveOccupancyOnTree(projectRoot, existing, now);
  if (live === null) {
    const capped =
      existing !== null &&
      occupancyWorktreeMatches(existing.worktreePath, projectRoot) &&
      existing.sessionId === caller &&
      occupancyLiveness(existing, now) === "age-capped";
    return {
      action: "denied",
      sessionId: caller,
      record: capped ? existing : null,
      path,
      message:
        capped && existing !== null
          ? formatOccupancyAgeCapRemediation(existing, now)
          : "occupancy:heartbeat found no live lease to refresh. Claim one with " +
            `\`deft session:start --session-id=${commandSessionId(caller, "<your-session-id>")}\`.`,
      code: 1,
    };
  }
  if (live.sessionId !== caller) {
    return {
      action: "denied",
      sessionId: caller,
      record: live,
      path,
      message: membershipOwnerDenial(live, caller, now, "occupancy:heartbeat", projectRoot) + split,
      code: 1,
    };
  }
  const outcome = restampOccupancyHeartbeat(projectRoot, caller, now, false, input.lockDeps);
  if (outcome.status !== "refreshed") {
    return {
      action: "denied",
      sessionId: caller,
      record: readOccupancy(projectRoot),
      path,
      message:
        outcome.status === "lost"
          ? "occupancy:heartbeat could not refresh the lease: it expired or changed owner " +
            "while the refresh was running."
          : outcome.status === "marker-failed"
            ? "occupancy:heartbeat could not write the Prefer-A product-mutation " +
              `completion marker: ${outcome.error}. Retry; do not treat a lost stamp as Process-only (#5176 / #4544).`
            : "occupancy:heartbeat could not take the occupancy lock, so the lease is " +
              "unchanged and still yours. Retry in a moment.",
      code: 1,
    };
  }
  const record = outcome.record;
  return {
    action: "heartbeat",
    sessionId: record.sessionId,
    record,
    path,
    message:
      `occupancy heartbeat session ${record.sessionId} (intent=${record.intent}, ` +
      `${occupancyClockLine(record)})`,
    code: 0,
  };
}

/**
 * Close-out identity comes from the launch manifest, `DEFT_SESSION_ID`, or the
 * owner the running host published — never occupancy.json (#3954).
 *
 * Reading the lease for identity would be the anonymous recorded-occupant
 * release refused in `releaseOccupancy`; the host step is the same shared
 * lookup chain every other occupancy surface uses, so a cohort launched on a
 * host that publishes an owner can close out without an explicit id.
 */
export function releaseSwarmOccupancy(
  projectRoot: string,
  input: {
    readonly sessionId?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly now?: Date;
    readonly lockDeps?: LockDeps;
  } = {},
): OccupancyDecision {
  const env = input.env ?? process.env;
  const sessionId = resolvePresentedIdentity({ sessionId: input.sessionId, env }).sessionId;
  if (sessionId.length === 0) {
    const occupant = readOccupancy(projectRoot);
    return {
      action: "denied",
      sessionId: "",
      record: occupant,
      path: occupancyPath(projectRoot),
      message:
        "swarm close-out has no occupancy_session_id (manifest missing or predates the field), " +
        "DEFT_SESSION_ID is unset, and this host published no owner. The occupant may release " +
        "(`occupancy:release` / `session:end`). Isolate in another worktree rather than taking a live lease.",
      code: 1,
    };
  }
  return releaseOccupancy(projectRoot, {
    env,
    now: input.now,
    lockDeps: input.lockDeps,
    sessionId,
  });
}

export function runOccupancySteal(
  projectRoot: string,
  input: ApplyOccupancyInput = {},
): OccupancyDecision {
  return stealOccupancy(projectRoot, { ...input, steal: true });
}

function occupancyHost(env: NodeJS.ProcessEnv | undefined): string {
  const value = (env ?? process.env).DEFT_AGENT_ID?.trim();
  return value && value.length > 0 ? value : "none";
}

function occupancyAddress(env: NodeJS.ProcessEnv | undefined): string {
  const value = (env ?? process.env).DEFT_SESSION_NAME?.trim();
  return value && value.length > 0 ? value : "none";
}

function parseOccupancy(payload: unknown, fallbackWorktree: string): OccupancyRecord | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  const sessionId = typeof obj.session_id === "string" ? obj.session_id.trim() : "";
  if (sessionId.length === 0) return null;
  const intentRaw = typeof obj.intent === "string" ? obj.intent : "mutation";
  const intent = (OCCUPANCY_INTENTS as readonly string[]).includes(intentRaw)
    ? (intentRaw as OccupancyIntent)
    : "mutation";
  const claimedAt = parseTimestamp(obj.claimed_at) ?? parseTimestamp(obj.heartbeat_at);
  const heartbeatAt = parseTimestamp(obj.heartbeat_at) ?? claimedAt;
  if (claimedAt === null || heartbeatAt === null) return null;
  // Additive and optional (#3599): records written before the field exists,
  // and by older CLIs, stay readable — absence means "no recorded write".
  const lastWriteAt = parseTimestamp(obj.last_write_at);
  const provenanceRaw = typeof obj.identity_provenance === "string" ? obj.identity_provenance : "";
  const identityProvenance = (OCCUPANCY_IDENTITY_PROVENANCES as readonly string[]).includes(
    provenanceRaw,
  )
    ? (provenanceRaw as OccupancyIdentityProvenance)
    : null;
  const joinRaw = typeof obj.join_protocol === "string" ? obj.join_protocol : "none";
  const joinProtocol = (OCCUPANCY_JOIN_PROTOCOLS as readonly string[]).includes(joinRaw)
    ? (joinRaw as OccupancyJoinProtocol)
    : "none";
  const worktreePath =
    typeof obj.worktree_path === "string" && obj.worktree_path.trim().length > 0
      ? obj.worktree_path
      : fallbackWorktree;
  return {
    schemaVersion:
      typeof obj.schemaVersion === "number" ? obj.schemaVersion : OCCUPANCY_SCHEMA_VERSION,
    sessionId,
    worktreePath,
    intent,
    claimedAt,
    heartbeatAt,
    lastWriteAt,
    identityProvenance,
    host: typeof obj.host === "string" && obj.host.length > 0 ? obj.host : "none",
    address: typeof obj.address === "string" && obj.address.length > 0 ? obj.address : "none",
    retainCapable: obj.retain_capable === true,
    joinProtocol,
    grants: parseOccupancyGrants(obj.grants, sessionId, worktreePath),
    raw: { ...obj },
  };
}

/**
 * Read the grant list (#3755). A malformed entry is dropped rather than failing
 * the whole record: the lease still has an owner, and losing one grant denies a
 * child a write it can ask for again, while losing the record would strand the
 * tree. Expiry is parsed but not judged here — `occupancyGrantFor` decides that
 * against a clock, so an expired grant stays visible to the owner reading its
 * own lease and is still refused on admission.
 */
function parseOccupancyGrants(
  payload: unknown,
  ownerSessionId: string,
  fallbackWorktree: string,
): readonly OccupancyGrant[] {
  if (!Array.isArray(payload)) return [];
  const grants: OccupancyGrant[] = [];
  for (const entry of payload.slice(0, OCCUPANCY_MAX_GRANTS)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const childSessionId =
      typeof obj.child_session_id === "string" ? obj.child_session_id.trim() : "";
    if (childSessionId.length === 0) continue;
    const owner = typeof obj.owner_session_id === "string" ? obj.owner_session_id.trim() : "";
    // A grant naming a different owner is residue from a lease that has since
    // changed hands; the current occupant never issued it, so it admits nobody.
    if (owner.length === 0 || owner !== ownerSessionId) continue;
    const expiresAt = parseTimestamp(obj.expires_at);
    if (expiresAt === null) continue;
    const roleRaw = typeof obj.role === "string" ? obj.role : "";
    if (!(SWARM_WORKER_ROLES as readonly string[]).includes(roleRaw)) continue;
    const joinRaw = typeof obj.join_protocol === "string" ? obj.join_protocol : "none";
    grants.push({
      ownerSessionId: owner,
      childSessionId,
      worktreePath:
        typeof obj.worktree_path === "string" && obj.worktree_path.trim().length > 0
          ? obj.worktree_path
          : fallbackWorktree,
      role: roleRaw as SwarmWorkerRole,
      expiresAt,
      host: typeof obj.host === "string" && obj.host.length > 0 ? obj.host : "none",
      address: typeof obj.address === "string" && obj.address.length > 0 ? obj.address : "none",
      joinProtocol: (OCCUPANCY_JOIN_PROTOCOLS as readonly string[]).includes(joinRaw)
        ? (joinRaw as OccupancyJoinProtocol)
        : "none",
    });
  }
  return grants;
}

interface OccupancyWriteFields {
  readonly sessionId: string;
  readonly worktreePath: string;
  readonly intent: OccupancyIntent;
  readonly claimedAt: Date;
  readonly heartbeatAt: Date;
  readonly lastWriteAt: Date | null;
  readonly identityProvenance: OccupancyIdentityProvenance | null;
  readonly host: string;
  readonly address: string;
  readonly retainCapable: boolean;
  readonly joinProtocol: OccupancyJoinProtocol;
  readonly grants: readonly OccupancyGrant[];
}

function occupancyPayload(record: OccupancyWriteFields): Record<string, unknown> {
  return {
    schemaVersion: OCCUPANCY_SCHEMA_VERSION,
    session_id: record.sessionId,
    worktree_path: record.worktreePath,
    intent: record.intent,
    claimed_at: timestampIso(record.claimedAt),
    heartbeat_at: timestampIso(record.heartbeatAt),
    ...(record.lastWriteAt === null ? {} : { last_write_at: timestampIso(record.lastWriteAt) }),
    ...(record.identityProvenance === null
      ? {}
      : { identity_provenance: record.identityProvenance }),
    host: record.host,
    address: record.address,
    retain_capable: record.retainCapable,
    join_protocol: record.joinProtocol,
    // Additive (#3755): absent on records written before membership existed,
    // and omitted again when empty so an ungranted lease keeps its old shape.
    ...(record.grants.length === 0
      ? {}
      : { grants: record.grants.map((grant) => occupancyGrantPayload(grant)) }),
  };
}

function occupancyGrantPayload(grant: OccupancyGrant): Record<string, unknown> {
  return {
    owner_session_id: grant.ownerSessionId,
    child_session_id: grant.childSessionId,
    worktree_path: grant.worktreePath,
    role: grant.role,
    expires_at: timestampIso(grant.expiresAt),
    host: grant.host,
    address: grant.address,
    join_protocol: grant.joinProtocol,
  };
}

/**
 * Prefer-A returned failure for marker persist (#5176 / #4544). Intentional
 * product-write stays fail-closed without throw/reject/abort control flow.
 */
type WriteOccupancyRecordResult =
  | { readonly ok: true; readonly record: OccupancyRecord }
  | { readonly ok: false; readonly error: string };

/**
 * Persist occupancy.json. Prefer-A durable marker is written only on intentional
 * product-write (`persistProductMutationMarker`), not when heartbeat/grant/revoke
 * merely carry an existing lastWriteAt (#5176 / #4544 Class A residual).
 */
function writeOccupancyRecord(
  projectRoot: string,
  record: OccupancyWriteFields,
  fence: () => void,
  opts: { readonly persistProductMutationMarker?: boolean } = {},
): WriteOccupancyRecordResult {
  const root = resolve(projectRoot);
  const target = occupancyPath(root);
  assertWriteTargetSafe(root, target);
  const dir = dirname(target);
  const tmpName = join(dir, `.occupancy.${process.pid}.occupancy.json.tmp`);
  const payload = occupancyPayload(record);
  const text = `${stableJson(payload, 2)}\n`;
  let markerWrittenPath: string | null = null;
  let markerExistedBefore = false;
  // #5176 / #4544 Prefer-A: durable marker before lease publish on markWrite only
  // so a marker miss cannot leave product-write without completion proof.
  // Residual after #5178: completion chokepoint remediates/refuses scaffold
  // edit-me so Prefer-A refuse is reached without a separate check invoke.
  // Heartbeat / grant refresh must not require a fresh marker rewrite.
  if (opts.persistProductMutationMarker === true) {
    const at = record.lastWriteAt ?? new Date();
    markerExistedBefore = existsSync(productMutationCompletionMarkerPath(root));
    const chokepoint = enforceConsumerHeaderPlaceholderAtCompletionChokepoint(root, {
      recordedAt: at,
    });
    if (!chokepoint.ok) {
      // Keep any Prefer-A stamp the chokepoint already wrote. Erasing it on
      // refuse lets later verify:consumer-header-placeholder treat the still-
      // placeholder header as Process-only and pass (#4544 Greptile P1).
      return { ok: false, error: chokepoint.message };
    }
    if (chokepoint.marker.ok && "path" in chokepoint.marker) {
      markerWrittenPath = chokepoint.marker.path;
    } else {
      markerWrittenPath = productMutationCompletionMarkerPath(root);
    }
  }
  try {
    containedWrite({ root, target: tmpName, data: text, mode: "create" });
    fence();
    renameSync(tmpName, target);
  } catch (err) {
    try {
      rmSync(tmpName, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    // Orphan Prefer-A marker from this call only (do not erase a prior stamp).
    if (markerWrittenPath !== null && !markerExistedBefore) {
      try {
        containedRemove({ root, target: markerWrittenPath });
      } catch {
        /* best-effort cleanup */
      }
    }
    throw err;
  }
  const parsed = parseOccupancy(payload, record.worktreePath);
  if (parsed === null) {
    throw new Error("occupancy write produced an unreadable record");
  }
  return { ok: true, record: parsed };
}

function removeOccupancyFile(projectRoot: string, fence: () => void): void {
  const root = resolve(projectRoot);
  fence();
  containedRemove({ root, target: occupancyPath(root) });
}

/**
 * Sidecar lock root for occupancy persist. Linked worktree claims take the
 * primary occupancy lock so a sibling cannot persist between the primary's
 * sibling scan and its lease write (#4290 / #4445).
 */
function occupancyLockProjectRoot(projectRoot: string): string {
  const resolved = resolve(projectRoot);
  if (!isLinkedWorktreePath(resolved)) return resolved;
  return mainWorktreeRoot(resolved) ?? resolved;
}

function withOccupancyLock<T>(
  projectRoot: string,
  fn: (fence: () => void) => T,
  deps: LockDeps = {},
): T {
  const lockRoot = occupancyLockProjectRoot(projectRoot);
  const lockDeps =
    deps.containmentRoot !== undefined ? { ...deps, containmentRoot: lockRoot } : deps;
  return withAppendLock(
    occupancyPath(lockRoot),
    (held) => {
      const fence = (): void => {
        assertAppendLockOwned(held);
      };
      return fn(fence);
    },
    lockDeps,
  );
}
