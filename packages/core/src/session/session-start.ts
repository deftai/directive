import { resolve } from "node:path";
import { resolveFrameworkRootForProject, runningInsideDeftRepo } from "../doctor/paths.js";
import { emitSessionEvalReadback } from "../eval/readback.js";
import { bindSessionGeneration } from "../freshness/bind.js";
import { readLiveGeneration } from "../freshness/generation.js";
import { MIGRATE_COMPLETION_NUDGE, shouldEmitMigrateNudge } from "../init-deposit/migrate.js";
import {
  evaluateLifecycleVisible,
  formatLifecycleVisibleSessionLines,
  type LifecycleVisibleResult,
} from "../lifecycle-visible/evaluate.js";
import {
  type HostContentSurfaceSeams,
  hostContentSurfaceToDict,
  maybeFormatHostContentSurfaceLines,
} from "../platform/host-content-surface.js";
import {
  evaluateWslOwnershipGuard,
  ownershipGuardToDict,
} from "../platform/platform-capabilities.js";
import {
  detectEnvironmentContext,
  type EnvironmentContext,
  environmentContextToDict,
  formatEnvironmentContext,
} from "../platform/shell-context.js";
import {
  type CeremonyDialInputs,
  type CeremonyDialSelection,
  ceremonyDialToDict,
  formatCeremonyDialStatusLine,
  mergeCeremonyDialDeferrals,
  type ProvisionalCeremonyEstimateHints,
  resolveCeremonyDial,
  resolveSessionCeremonyDialInputs,
} from "../policy/ceremony-dial.js";
import {
  type CeremonyStartTierProvenance,
  emitCeremonyDialEscalationEvaluation,
  evaluateSessionStartCeremonyDialEscalation,
  formatCeremonyDialPinBypassLine,
  isCeremonyStartTierPinned,
  resolveCeremonyStartTierProvenance,
} from "../policy/ceremony-dial-escalation.js";
import { maybeFormatCoverageCheckResumeDisclosure } from "../policy/coverage-debt.js";
import {
  DEFT_DIRECTIVE_DISABLE_STATUS,
  type DeftDirectiveDisableState,
  detectDeftDirectiveDisable,
  formatDeftDirectiveDisableMessage,
  killRecordProvenanceLine,
} from "../policy/deft-directive-disable.js";
import { resolveDeliveryBranch } from "../policy/delivery-branch.js";
import { disclosureLine } from "../policy/disclosure.js";
import { KILL_SWITCH_RECORD_REL } from "../policy/kill-switch-record.js";
import {
  detectNoDeftDirective,
  NO_DEFT_DIRECTIVE_DISABLED_MESSAGE,
  NO_DEFT_DIRECTIVE_FLAG_NAME,
  NO_DEFT_DIRECTIVE_INCONSISTENT_MESSAGE,
  NO_DEFT_DIRECTIVE_INCONSISTENT_POLICY,
} from "../policy/no-deft-directive.js";
import {
  humanMergeDisclosureLine,
  resolveHumanMergePolicy,
} from "../policy/require-human-merge.js";
import { resolvePolicy } from "../policy/resolve.js";
import { maybeFormatProductSignalConsentPrompt } from "../product-signal/consent-prompt.js";
import { formatFrameworkCommand } from "../render/framework-commands.js";
import { RunSummaryEmitter } from "../run-summary/emit.js";
import type { SessionStartTrigger } from "../run-summary/types.js";
import {
  formatScmReadinessLines,
  type ProbeScmReadinessOptions,
  probeScmReadiness,
  type ScmReadinessReport,
  scmReadinessToDict,
} from "../scm/readiness.js";
import { workClaimSessionScanLines } from "../scm/work-claim.js";
import { maybeRunStalenessTickler } from "../staleness-tickler/run.js";
import {
  countBlockingOwed,
  createFinalizeClaimRunner,
  discoverFinalizeOwed,
  FINALIZE_OWED_COMMAND,
  fetchDeliveryTipPrivate,
  formatFinalizeOwedInventoryLines,
} from "../swarm/finalize-owed.js";
import { parseGitHubRemoteRepo } from "../text/redos-safe.js";
import { runDefaultMode } from "../triage/welcome/default-mode.js";
import { type ResolveUserMdResult, resolveUserMdPath } from "../user-config/resolve-user-md.js";
import { emitSessionValueReadback } from "../value/readback.js";
import { verifyRequiredTools } from "../verify-env/verify-tools.js";
import {
  ceremonyDialEvidenceToDict,
  collectCeremonyDialConsumerEvidence,
  formatCeremonyDialEvidenceLine,
  mergeCeremonyDialInputsWithConsumerEvidence,
} from "./ceremony-dial-evidence.js";
import {
  type DetectHardEffortBudgetInput,
  effortBudgetToDict,
  type HardEffortBudget,
  maybeFormatEffortBudgetLines,
  resolveProductionHostEffortDescriptor,
} from "./effort-budget.js";
import type { GitRunner } from "./git.js";
import { defaultGitRunner, gitHead, gitIsAncestor, samePathIdentity, worktreePath } from "./git.js";
import { isLinkedWorktreePath, mainWorktreeRoot } from "./main-worktree.js";
import {
  type ApplyOccupancyInput,
  applyWorktreeOccupancy,
  evaluateOccupancyCeremonyEligibility,
  formatOccupancyRemediation,
  isPersistTimeAcquisition,
  liveOccupant,
  type OccupancyDecision,
  type OccupancyIdentityProvenance,
  type OccupancyInvocation,
  type PrimaryClaimException,
  resolveOccupancySessionClaim,
  rollbackAcquiredOccupancy,
} from "./occupancy.js";
import {
  type OrientationBundle,
  type RunOrientationOptions,
  resolveSessionCompact,
  resolveSessionVerbose,
  runOrientationCompression,
} from "./orientation-compression.js";

export { ENV_SESSION_VERBOSE, resolveSessionVerbose } from "./orientation-compression.js";

import {
  type AgyHelperRootIdentity,
  readAgyHelperRootIdentity,
} from "../hooks/classify/agy-helper-shape.js";
import { claimAgyHelperStory, readAgyHelperClaim } from "../swarm/agy-helper-record.js";
import {
  clearPersistedSessionPosture,
  persistTrustedSessionPosture,
  REQUIREMENTS_OVERLAY_CLEAR_FAILED_PREFIX,
} from "./posture.js";
import {
  emitSessionStartProcessCost,
  formatSessionStartCeremonyCostLine,
  type ProcessCostStepTiming,
  shouldEmitCeremonyCostLine,
} from "./process-cost.js";
import {
  probeSessionReleaseAvailability,
  type ReleaseAvailabilityProbeOptions,
} from "./release-availability.js";
import {
  newRitualStatePayload,
  type RitualState,
  readRitualState,
  ritualStatePath,
  ritualStep,
  writeRitualState,
} from "./ritual-sentinel.js";
import { resolveSessionRitualStalenessHours } from "./staleness.js";
import { timestampIso } from "./time.js";
import {
  runToolchainPreflight,
  type ToolchainPreflightOptions,
  type ToolchainPreflightResult,
  toolchainPreflightToDict,
} from "./toolchain-preflight.js";
import { inspectSessionRitual } from "./verify-session-ritual.js";

export const SESSION_POSTURES = ["read-only", "mutation", "requirements"] as const;
export type SessionPosture = (typeof SESSION_POSTURES)[number];
export const READ_ONLY_POSTURE: SessionPosture = "read-only";
export const MUTATION_POSTURE: SessionPosture = "mutation";
export const REQUIREMENTS_POSTURE: SessionPosture = "requirements";
export const READ_ONLY_ALIGNMENT_MESSAGE = "Deft Directive active -- AGENTS.md loaded.";
export const READ_ONLY_RESULT_MESSAGE =
  "read-only session posture (alignment only; no ritual-state write)";
export const REQUIREMENTS_RESULT_MESSAGE =
  "requirements session posture (occupancy claimed; gated ritual and story-start skipped)";
export const REQUIREMENTS_POSTURE_EXPORT_LINE =
  "Wrote .deft/session-posture.json for PreToolUse (trusted session:start producer). Set DEFT_SESSION_POSTURE=requirements when the hook process can inherit env.";

/** Cold (full) vs re-arm (clock/HEAD refresh) ceremony tiers (#2992). */
export const SESSION_CEREMONY_TIERS = ["cold", "rearm"] as const;
export type SessionCeremonyTier = (typeof SESSION_CEREMONY_TIERS)[number];
export const COLD_CEREMONY_TIER: SessionCeremonyTier = "cold";
export const REARM_CEREMONY_TIER: SessionCeremonyTier = "rearm";

// verify_tools is mutation readiness recorded on cold path (#3214 / #3156) —
// included so re-arm refuses after a tools-failed cold start.
export const QUICK_STEPS = [
  "alignment",
  "branch_policy",
  "triage_welcome",
  "verify_tools",
] as const;
/** Session / full gated ritual set. Write dispatch uses a per-surface subset (#3738). */
export const GATED_STEPS = ["agent_hooks", "doctor", "cache_fresh"] as const;
export type GatedStepName = (typeof GATED_STEPS)[number];

/**
 * Gated steps a write/spawn mutation must prove from recorded ritual state (#3738).
 * `cache_fresh` is a work-selection precondition, not a write-authorization one.
 */
export const WRITE_GATED_REQUIRED_STEPS = [
  "agent_hooks",
  "doctor",
] as const satisfies readonly GatedStepName[];

/**
 * Gated steps the write path may execute (#3738).
 * Hook readiness is deliberately non-cacheable; doctor and cache_fresh stay
 * session-surface only.
 */
export const WRITE_GATED_EXECUTE_STEPS = [
  "agent_hooks",
] as const satisfies readonly GatedStepName[];

/** Per-clone ignore/index hide of lifecycle roots — warn-only (#3505). */
function pushLifecycleVisibleAdvisory(
  lines: string[],
  projectRoot: string,
  options: SessionStartOptions,
  runGit: GitRunner,
): void {
  try {
    const probe =
      options.probeLifecycleVisible ??
      ((root, git) => evaluateLifecycleVisible({ projectRoot: root, runGit: git }));
    const result = probe(projectRoot, runGit);
    lines.push(...formatLifecycleVisibleSessionLines(result));
  } catch {
    // best-effort — session:start must not abort on a clone-local advisory
  }
}

/** Standing one-liner when coverageDebt/checkResume is non-default (#3314). */
function pushCoverageCheckResumeDisclosure(lines: string[], projectRoot: string): void {
  try {
    const line = maybeFormatCoverageCheckResumeDisclosure(projectRoot);
    if (line !== null) {
      lines.push(line);
    }
  } catch {
    // best-effort — ritual must not abort
  }
}

/** Env opt-in for optional session:start network (release probe + triage cache hydrate) (#2991). */
export const ENV_SESSION_START_NETWORK = "DEFT_SESSION_START_NETWORK";

/** Human-readable skip notice when optional network is off the hot path (#2991). */
export const OPTIONAL_NETWORK_SKIPPED_MESSAGE =
  "[deft session] optional network skipped (release probe, triage cache hydrate/self-heal); " +
  "pass --with-network or set DEFT_SESSION_START_NETWORK=1 to enable.";

/** Re-arm skips fat cold-path work when prior ritual is still structurally valid (#2992). */
export const REARM_SKIPPED_FAT_PATH_MESSAGE =
  "[deft session] re-arm tier: refreshed ritual clock + HEAD/worktree bind; " +
  "skipped verify:tools, triage welcome, release probe, and staleness tickler.";

/** When --rearm is requested but state requires a full cold ceremony (#2992). */
export const REARM_INELIGIBLE_PREFIX = "session re-arm refused — full cold session:start required:";

/** Stable machine-parseable prefix for the primary go-signal (#4966). */
export const SESSION_READY_GO_SIGNAL_PREFIX = "[deft session] ready=";

const DEFAULT_BRANCH_POLICY_ON_PREFIX =
  "[deft policy] Branch-protection policy is ON. Direct commits to the default branch are blocked.";
const DEFAULT_BRANCH_POLICY_FAIL_CLOSED_PREFIX =
  "[deft policy] Branch-protection policy is ON (fail-closed:";

/** Escape data-derived go-signal values so embedded newlines cannot forge a second status line (#4966). */
export function escapeSessionGoSignalValue(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw.length === 0) return "-";
  return raw.replace(/\r\n|\r|\n/g, "\\n");
}

export interface SessionReadyGoSignalInput {
  readonly ready: boolean;
  readonly posture?: string | null;
  readonly branch?: string | null;
  readonly head?: string | null;
  readonly occupancyAction?: string | null;
}

/**
 * Primary trusted-state go-signal (#4966 P1).
 * Mutation: ready + branch/HEAD + occupancy. Read-only/requirements: posture-qualified.
 * Exit 0 alone is never the go-signal — callers must pass structured ready/posture.
 */
export function formatSessionReadyGoSignalLine(input: SessionReadyGoSignalInput): string {
  const ready = input.ready ? "true" : "false";
  const posture = (input.posture ?? "mutation").trim() || "mutation";
  if (posture === READ_ONLY_POSTURE || posture === REQUIREMENTS_POSTURE) {
    const parts = [
      `${SESSION_READY_GO_SIGNAL_PREFIX}${ready}`,
      `posture=${escapeSessionGoSignalValue(posture)}`,
    ];
    if (posture === REQUIREMENTS_POSTURE) {
      parts.push(`occupancy=${escapeSessionGoSignalValue(input.occupancyAction ?? "-")}`);
    }
    return parts.join(" ");
  }
  return (
    `${SESSION_READY_GO_SIGNAL_PREFIX}${ready}` +
    ` branch=${escapeSessionGoSignalValue(input.branch)}` +
    ` head=${escapeSessionGoSignalValue(input.head)}` +
    ` occupancy=${escapeSessionGoSignalValue(input.occupancyAction)}`
  );
}

/**
 * Non-exhaustive always-on classifier for quiet success human stdout (#4966 P3).
 * Classify by source semantics (prefix / known emitters), not the word "warning".
 */
export function isSessionStartAlwaysOnLine(line: string): boolean {
  if (line.startsWith(SESSION_READY_GO_SIGNAL_PREFIX)) return false;

  if (line.startsWith("[deft policy]")) {
    if (line.startsWith(DEFAULT_BRANCH_POLICY_ON_PREFIX)) return false;
    if (line.startsWith(DEFAULT_BRANCH_POLICY_FAIL_CLOSED_PREFIX)) return false;
    return true;
  }

  if (line.startsWith("finalize owed deferred:")) return true;
  if (line === "finalize owed: unknown") return true;
  if (line.startsWith("finalize owed: repo required")) return true;
  if (line.startsWith("finalize owed blocks mutation:")) return true;
  if (line.startsWith(FINALIZE_OWED_REPORT_PREFIX)) return true;

  if (line.startsWith("[deft branch]") && !line.startsWith("[deft branch] checkout=")) {
    return true;
  }

  if (line.startsWith("[deft ownership]")) return true;
  if (line.startsWith("[deft lifecycle-visible]")) return true;

  if (line.startsWith("[deft work-claim]")) {
    return !/\bnone tagged\b/i.test(line);
  }

  if (line.startsWith("[deft freshness]")) {
    return line.includes("session bind deferred") || line.includes("set DEFT_SESSION_ID=");
  }

  // #6185: a runtime linked in from another checkout must stay visible on the quiet path.
  if (line.startsWith("[deft doctor] foreign-runtime-link:")) return true;

  // Bound P3 actionable zero-exit exceptions: keep repair detail on quiet path.
  if (
    line.startsWith("[deft orientation] preflight: degraded") ||
    line.startsWith("[deft orientation] preflight: error") ||
    line === "preflight=degraded" ||
    line === "preflight=error" ||
    (line.startsWith("[deft preflight]") &&
      (/\bdegraded\b/i.test(line) || /\bMISSING\b/.test(line)))
  ) {
    return true;
  }

  if (
    line.startsWith("[deft orientation] cache_fresh: dirty") ||
    line.startsWith("[deft orientation] cache_fresh: error") ||
    line === "cache_fresh=dirty" ||
    line === "cache_fresh=error" ||
    line.startsWith("❌ deft cache-fresh:") ||
    line.startsWith("⚠ deft cache-fresh:")
  ) {
    return true;
  }

  if (line.startsWith("[deft scm]") && !/\bSCM ready\b/i.test(line)) {
    return true;
  }

  if (line.startsWith("[deft] applying-host publish deferred:")) return true;
  if (line.startsWith("[deft] applying-host publish failed:")) return true;

  return false;
}

export interface SelectSessionStartHumanLinesInput {
  readonly code: number;
  readonly payload: Record<string, unknown>;
  readonly lines: readonly string[];
  readonly verbose?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly branch?: string | null;
  readonly head?: string | null;
}

/**
 * Final human-output selection (#4966): quiet success default is primary go-signal
 * plus non-exhaustive always-on allowlist; `--verbose` / DEFT_SESSION_VERBOSE dumps
 * ceremony. Fail/deny/steal/non-zero and disabled stay loud. --json is independent.
 */
export function selectSessionStartHumanLines(input: SelectSessionStartHumanLinesInput): string[] {
  const verbose = resolveSessionVerbose({ verbose: input.verbose, env: input.env });
  if (verbose || input.code !== 0) {
    return [...input.lines];
  }
  if (input.payload.disabled === true) {
    return [...input.lines];
  }

  const ready = input.payload.ready === true;
  const posture =
    typeof input.payload.posture === "string" && input.payload.posture.length > 0
      ? input.payload.posture
      : MUTATION_POSTURE;
  const occupancy =
    typeof input.payload.occupancy === "object" &&
    input.payload.occupancy !== null &&
    typeof (input.payload.occupancy as { action?: unknown }).action === "string"
      ? String((input.payload.occupancy as { action: string }).action)
      : null;
  const sessionRef =
    typeof input.payload.session_ref === "object" && input.payload.session_ref !== null
      ? (input.payload.session_ref as { branch?: unknown; head?: unknown })
      : null;
  const branch =
    input.branch ?? (typeof sessionRef?.branch === "string" ? sessionRef.branch : null);
  const head = input.head ?? (typeof sessionRef?.head === "string" ? sessionRef.head : null);

  const primary = formatSessionReadyGoSignalLine({
    ready,
    posture,
    branch,
    head,
    occupancyAction: occupancy,
  });
  const alwaysOn = input.lines.filter(isSessionStartAlwaysOnLine);
  return [primary, ...alwaysOn.filter((line) => line !== primary)];
}

/**
 * Ceremony step timing (#2994 / #5375).
 * Honesty sum is exclusive leaves only: steps without `parent` (#5375 Bound 1).
 * Orientation section children set `parent: "orientation"` so the wrap is not double-counted.
 */
export interface SessionStartStepTiming {
  readonly name: string;
  readonly duration_ms: number;
  readonly skipped?: boolean;
  /** Inventory ran; only the blocking decision was deferred (#5171 / #5375). */
  readonly deferred_decision?: boolean;
  readonly parent?: string;
  readonly skip_reason?: string;
}

function asProcessCostSteps(steps: readonly SessionStartStepTiming[]): ProcessCostStepTiming[] {
  return steps.map((step) => ({
    name: step.name,
    duration_ms: step.duration_ms,
    ...(step.skipped === true ? { skipped: true as const } : {}),
    ...(step.deferred_decision === true ? { deferred_decision: true as const } : {}),
    ...(step.parent !== undefined ? { parent: step.parent } : {}),
    ...(step.skip_reason !== undefined ? { skip_reason: step.skip_reason } : {}),
  }));
}

function pushExclusiveStep(
  steps: SessionStartStepTiming[],
  name: string,
  started: number,
  extras?: {
    skipped?: boolean;
    deferred_decision?: boolean;
    skip_reason?: string | null;
    parent?: string;
  },
): void {
  const entry: SessionStartStepTiming = {
    name,
    duration_ms: elapsedMs(started),
    ...(extras?.skipped === true ? { skipped: true as const } : {}),
    ...(extras?.deferred_decision === true ? { deferred_decision: true as const } : {}),
    ...(extras?.parent !== undefined ? { parent: extras.parent } : {}),
    ...(extras?.skip_reason !== undefined &&
    extras.skip_reason !== null &&
    extras.skip_reason.length > 0
      ? { skip_reason: extras.skip_reason }
      : {}),
  };
  steps.push(entry);
}

const STEP_ALIASES: Record<string, string> = {
  branch: "branch_policy",
  "branch-policy": "branch_policy",
  cache: "cache_fresh",
  "cache-fresh": "cache_fresh",
  triage: "triage_welcome",
  "triage-welcome": "triage_welcome",
};

export interface DefaultBranchSync {
  readonly branch: string | null;
  readonly upstream: string | null;
  readonly ahead: number | null;
  readonly behind: number | null;
  readonly warning: string | null;
  /** Pretty HEAD name (git rev-parse --abbrev-ref HEAD); not the default branch. */
  readonly head: string | null;
  /** Always-printed mutation orientation: checkout, HEAD, ahead/behind vs default upstream. */
  readonly orientation: string;
}

export interface SessionStartResult {
  readonly code: number;
  readonly payload: Record<string, unknown>;
  readonly lines: readonly string[];
}

export interface SessionStartOptions {
  /** #2176: read-only records alignment only; mutation runs the full quick tier. */
  readonly posture?: SessionPosture;
  /** #7609: identify an agy helper worktree from its root path (test seam). */
  readonly agyHelperIdentity?: (projectRoot: string) => AgyHelperRootIdentity | null;
  /** #7609: the helper's claim of one admitted story (test seam). */
  readonly claimAgyHelper?: typeof claimAgyHelperStory;
  /** #7609: the helper's own ritual is already ready (test seam). */
  readonly agyHelperRitualReady?: (projectRoot: string, sessionId: string) => boolean;
  /**
   * #2992: `rearm` refreshes ritual clock/HEAD/worktree without fat cold path
   * (no verify:tools, triage welcome, release probe, tickler). Default `cold`.
   * CLI: `--rearm` or `--tier=rearm`.
   */
  readonly ceremonyTier?: SessionCeremonyTier;
  readonly deferrals?: Readonly<Record<string, string>>;
  readonly now?: Date;
  readonly writeHistory?: boolean;
  readonly runGit?: GitRunner;
  /** Test seam for deterministic ritual persistence failures. */
  readonly writeRitualState?: typeof writeRitualState;
  /** Explicit lifecycle owner resolved by the host/session bridge (#3611). */
  readonly sessionId?: string;
  readonly newSessionId?: () => string;
  /** Invoked verb and argv, used only to print the full re-run command (#6647). */
  readonly invocation?: OccupancyInvocation;
  /** #3433: steal the worktree occupancy lease. Requires confirm + occupant. */
  readonly steal?: boolean;
  readonly confirm?: boolean;
  readonly occupant?: string;
  /**
   * Trusted primary-claim exception from session:start CLI argv (#4266).
   * Closed enum. Spawn JSON cannot name this field.
   */
  readonly primaryClaimException?: PrimaryClaimException;
  readonly occupancyIntent?: ApplyOccupancyInput["intent"];
  /** Claim-time occupancy identity provenance (#4431). */
  readonly identityProvenance?: OccupancyIdentityProvenance;
  readonly applyOccupancy?: (projectRoot: string, input: ApplyOccupancyInput) => OccupancyDecision;
  readonly persistSessionPosture?: typeof persistTrustedSessionPosture;
  readonly clearSessionPosture?: typeof clearPersistedSessionPosture;
  /** #3906 / #4444: compare-and-delete persist-time claimed|stolen only. */
  readonly rollbackAcquiredOccupancy?: typeof rollbackAcquiredOccupancy;
  readonly runTriageWelcome?: (
    projectRoot: string,
    options: { writeHistory: boolean; now: Date; output: (line: string) => void },
  ) => { exitCode: number };
  readonly verifyTools?: (output: (line: string) => void) => { exitCode: number };
  readonly resolveUserMd?: (projectRoot: string) => ResolveUserMdResult;
  readonly probeEnvironment?: () => EnvironmentContext;
  /**
   * #3162: host content-surface class + managed-section drift seams (tests inject).
   * Fail-open advisory only — never blocks session:start.
   */
  readonly hostContentSurfaceSeams?: HostContentSurfaceSeams;
  /**
   * #3266: hard effort-budget detection seams (env / host descriptor).
   * Fail-open advisory only — never blocks session:start.
   */
  readonly effortBudgetSeams?: DetectHardEffortBudgetInput;
  readonly probeReleaseAvailability?: (
    projectRoot: string,
    options: ReleaseAvailabilityProbeOptions,
  ) => { lines: readonly string[] };
  readonly runStalenessTickler?: (
    projectRoot: string,
    options: { now?: Date },
  ) => { lines: readonly string[]; prompted: boolean };
  /**
   * #2991: when true, run optional network (npm release probe + triage cache
   * empty-hydrate / self-heal) before ritual-state write. Default false so the
   * mutation hot path does not block on GitHub/npm. CLI: `--with-network`;
   * env: `DEFT_SESSION_START_NETWORK=1`.
   * Ignored on re-arm tier (always skips optional network).
   */
  readonly allowOptionalNetwork?: boolean;
  /**
   * #4919: recorded deferral for finalize-owed gate (`--defer-owed <reason>`).
   * Owed inventory rows never refuse mutation (#6409); the deferral now only
   * clears the repository-not-resolved refusal and is still recorded.
   */
  readonly deferOwedReason?: string | null;
  /**
   * #5145: test seam for linked-worktree dest-default defer. Production uses
   * `isLinkedWorktreePath`; linked dest leaves Prefer-A without a CLI flag.
   */
  readonly isLinkedWorktree?: (projectRoot: string) => boolean;
  /**
   * #4919: test/prod seam for owed inventory. Default runs private tip fetch + discover.
   * Read-only / requirements postures never call this. `blocks` means the
   * inventory has rows with `blocks` true (reported, not refused, #6409);
   * `owedCount` is their number (default: inventory lines tagged `[blocks]`);
   * `repoRequired` stands in for the repository-not-resolved branch.
   */
  readonly probeFinalizeOwed?: (projectRoot: string) => {
    readonly lines: readonly string[];
    readonly blocks: boolean;
    readonly unknown: boolean;
    readonly owedCount?: number;
    readonly repoRequired?: boolean;
  };
  /** Process env for network opt-in resolution (tests inject). */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * #2275: SCM tooling + auth readiness probe for mismatched/headless envs.
   * Defaults to probeScmReadiness; shallow on hot path, deep when optional
   * network is enabled. Inject in tests.
   */
  readonly probeScm?: (options: ProbeScmReadinessOptions) => ScmReadinessReport;
  /**
   * #3505: per-clone lifecycle-root visibility (ignore / skip-worktree).
   * Warn-only; never blocks session:start. Inject in tests.
   */
  readonly probeLifecycleVisible?: (
    projectRoot: string,
    runGit: GitRunner,
  ) => LifecycleVisibleResult;
  /**
   * #3214: ceremony dial inputs (task size × model tier × project shape).
   * Missing fields are filled by the headless provisional classifier
   * (env / verb / file-scope / deposit layout) — no plan-item effort (#1581).
   */
  readonly ceremonyDialInputs?: CeremonyDialInputs;
  /**
   * #3214: optional intake hints for provisional size (prompt/verb/files).
   * Vanilla deposit session:start runs provisional fill without policy opt-in.
   */
  readonly ceremonyDialHints?: Omit<ProvisionalCeremonyEstimateHints, "projectRoot" | "env">;
  /**
   * #3214: optional pre-resolved dial (tests). When omitted, resolveCeremonyDial
   * loads plan.policy.ceremonyDial and applies inputs (after provisional fill).
   */
  readonly ceremonyDial?: CeremonyDialSelection;
  /**
   * #3319: start-tier provenance hint. CLI `--ceremony-depth` / harness pin
   * should pass `external-pin`. Policy override is inferred as `operator`.
   */
  readonly ceremonyDialStartTierProvenance?: CeremonyStartTierProvenance;
  /**
   * #3282: done-gate toolchain preflight seams (tests inject result or probe).
   * When omitted, runs live preflight after verify_tools on cold path.
   * #3286: preflight is composed into orientation sections with doctor +
   * deposit-sha fast-paths for agents:refresh / cache-fresh.
   */
  readonly toolchainPreflight?: ToolchainPreflightResult | null;
  readonly toolchainPreflightOptions?: ToolchainPreflightOptions;
  /** #3282: disable run-summary emission (tests). */
  readonly emitRunSummary?: boolean;
  /** #3282: framework root for CLI dist probe (defaults to projectRoot). */
  readonly frameworkRoot?: string;
  /**
   * #3286: compact orientation *section* formatting (terse machine lines).
   * #4966: deprecated as whole-stdout volume gate — use `verbose` /
   * `DEFT_SESSION_VERBOSE` for ceremony dump. CLI `--compact` remains parsed
   * as a no-op for human stdout selection.
   */
  readonly compact?: boolean;
  /**
   * #4966: restore full ceremony human stdout (quiet success is the default).
   * CLI: `--verbose`; env: `DEFT_SESSION_VERBOSE=1`.
   */
  readonly verbose?: boolean;
  /**
   * #3286: orientation compression seams (tests inject full bundle or partial
   * section overrides). When `orientation === null`, skip composition entirely.
   */
  readonly orientation?: OrientationBundle | null;
  readonly orientationOptions?: Partial<RunOrientationOptions>;
  /**
   * #4200: MUST scan origin issues for status:claimed. Warn is success.
   * Inject in tests; default walks lifecycle xBRIEFs and GETs labels.
   */
  readonly scanWorkClaims?: (projectRoot: string) => readonly string[];
}

function pushWorkClaimScan(
  lines: string[],
  projectRoot: string,
  options: SessionStartOptions,
): void {
  lines.push(...workClaimSessionScanLines(projectRoot, options.scanWorkClaims));
}

function ritualPersistenceTransitionError(cause: unknown, sessionId: string): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Occupancy is now held by session ${sessionId}, but ritual-state persistence failed: ${detail}. ` +
      "Direct writes remain fail-closed until both owners align. Re-run " +
      "`deft session:start --rearm --session-id=<same-session-id>` when re-arm is eligible; " +
      "otherwise run `deft session:start --session-id=<same-session-id>` for a cold ceremony.",
  );
}

/** Format preferred `session:start` recovery command for cold vs re-arm (#2992). */
export function formatSessionStartRecoveryCommand(tier: SessionCeremonyTier = "cold"): string {
  if (tier === "rearm") {
    return formatFrameworkCommand(["session:start", "--rearm"]);
  }
  return formatFrameworkCommand(["session:start"]);
}

function stepPassesForRearm(step: Record<string, unknown> | undefined): boolean {
  if (!step || typeof step !== "object") return false;
  if (step.deferred_reason) return true;
  return step.ok === true;
}

export type RearmEligibility =
  | {
      eligible: true;
      state: RitualState;
      currentHead: string;
      currentWorktree: string;
    }
  | { eligible: false; reason: string };

/**
 * Live occupancy already admits this ritual session as owner (#3884).
 * Absent / residue / foreign / member cases stay false — only live-same-owner.
 */
export function liveSameOwnerOccupancyAdmits(
  projectRoot: string,
  sessionId: string | undefined,
  input: Omit<ApplyOccupancyInput, "sessionId"> = {},
): boolean {
  if (sessionId === undefined || sessionId.trim().length === 0) return false;
  const eligibility = evaluateOccupancyCeremonyEligibility(projectRoot, {
    ...input,
    sessionId,
  });
  return eligibility.occupancyCase === "live-same-owner";
}

/**
 * Same-owner discontinuous HEAD continuity for rebase tip moves (#3884 / #2782).
 * Live-same-owner alone is not enough: branch-switch, amend, and soft/hard reset
 * to unrelated history stay fail-closed. Admit only a same-branch rebase tip
 * rewrite: walking the current branch reflog from tip back to the ritual SHA
 * must see a rebase subject and must not see reset/checkout/amend before the
 * ritual. Mere reflog membership is not enough (soft-reset keeps the old SHA
 * in the reflog). Amend after rebase must not skip past the amend to an earlier
 * rebase subject. Backup branches that still contain the old SHA must not
 * block; dangling ritual on an unrelated checkout must not admit. FF continuity
 * is handled by the caller via ancestor checks before this helper runs.
 */
export function sameOwnerRebaseHeadContinuity(
  projectRoot: string,
  sessionId: string | undefined,
  ritualHead: string,
  currentHead: string,
  input: { now?: Date; runGit?: GitRunner } = {},
): boolean {
  if (!liveSameOwnerOccupancyAdmits(projectRoot, sessionId, { now: input.now })) {
    return false;
  }
  const runGit = input.runGit ?? defaultGitRunner;
  const branch = runGit(projectRoot, ["symbolic-ref", "--short", "HEAD"]);
  if (branch.code !== 0) return false;
  const branchName = branch.stdout.trim();
  if (branchName.length === 0) return false;
  // Same-branch rebase path only — ignores backup branches; rejects switches /
  // reset-to-unrelated / amend-after-rebase that still leave ritual SHA in the
  // reflog.
  const reflog = runGit(projectRoot, ["reflog", "show", branchName, "--format=%H %gs"]);
  if (reflog.code !== 0) return false;
  let seenRebase = false;
  let foundRitual = false;
  for (const raw of reflog.stdout.split(/[\r\n]+/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const sp = line.indexOf(" ");
    const sha = sp === -1 ? line : line.slice(0, sp);
    const subject = sp === -1 ? "" : line.slice(sp + 1);
    // Amend after rebase must fail closed — do not walk past amend to an
    // earlier rebase subject (#3884 Greptile residual). Branch creation at the
    // ritual tip (`branch: Created from …`) is a switch, not same-branch rebase
    // (#1617 / PR #5217 Greptile outside-diff). Check before ritual-SHA match:
    // the create subject often sits on the ritual line itself.
    if (/^(reset|checkout|branch)(:|\s)/i.test(subject) || /^commit \(amend\)/i.test(subject)) {
      return false;
    }
    if (sha === ritualHead) {
      foundRitual = true;
      break;
    }
    if (/rebase/i.test(subject)) seenRebase = true;
  }
  if (!foundRitual || !seenRebase) return false;
  const ritualParent = runGit(projectRoot, ["rev-parse", "--verify", `${ritualHead}^`]);
  const currentParent = runGit(projectRoot, ["rev-parse", "--verify", `${currentHead}^`]);
  // Fail closed when parents cannot be resolved (root / error).
  if (ritualParent.code !== 0 || currentParent.code !== 0) return false;
  // Amend keeps the same first parent; rebase onto a moved base does not.
  if (ritualParent.stdout.trim() === currentParent.stdout.trim()) return false;
  return true;
}

/**
 * Whether a prior ritual can be re-armed without a full cold ceremony (#2992).
 * Requires valid state, same worktree, continuous (or identical) HEAD — or
 * same-owner rebase tip rewrite under a live lease (#3884) — and
 * previously-passing quick steps. Branch-switch / amend stay fail-closed (#2782).
 */
export function assessRearmEligibility(
  projectRoot: string,
  options: { runGit?: GitRunner; now?: Date } = {},
): RearmEligibility {
  const runGit = options.runGit ?? defaultGitRunner;
  const [state, err] = readRitualState(projectRoot);
  if (state === null) {
    return {
      eligible: false,
      reason: err ?? "ritual state missing (first install / cold path required)",
    };
  }
  const { head: currentHead, error: headError } = gitHead(projectRoot, runGit);
  if (currentHead === null) {
    return { eligible: false, reason: headError ?? "could not resolve git HEAD" };
  }
  const currentWorktree = worktreePath(projectRoot, runGit);
  if (!samePathIdentity(state.worktreePath, currentWorktree)) {
    return {
      eligible: false,
      reason: `ritual state belongs to a different worktree (${state.worktreePath})`,
    };
  }
  if (state.gitHead !== currentHead) {
    const forward = gitIsAncestor(projectRoot, state.gitHead, currentHead, runGit);
    if (forward === null) {
      return { eligible: false, reason: "could not verify git history for session re-arm" };
    }
    if (
      !forward &&
      !sameOwnerRebaseHeadContinuity(projectRoot, state.sessionId, state.gitHead, currentHead, {
        now: options.now,
        runGit,
      })
    ) {
      return {
        eligible: false,
        reason: "git HEAD changed discontinuously (full cold session:start required)",
      };
    }
  }
  for (const stepName of QUICK_STEPS) {
    const step = state.quickSteps[stepName];
    // Legacy ritual-state (pre-#3214 tools persistence) omits verify_tools —
    // treat missing as pass; explicit failure still refuses re-arm.
    if (stepName === "verify_tools" && (step === undefined || step === null)) {
      continue;
    }
    if (!stepPassesForRearm(step)) {
      return {
        eligible: false,
        reason: `quick step '${stepName}' is missing or failed (full cold session:start required)`,
      };
    }
  }
  return { eligible: true, state, currentHead, currentWorktree };
}

function restampSteps(
  steps: Record<string, Record<string, unknown>>,
  now: Date,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, step] of Object.entries(steps)) {
    out[name] = {
      ...step,
      ts: ritualStep({ ok: step.ok === true, ts: now }).ts,
    };
  }
  return out;
}

/** #6409: always-on prefix of the owed-completions report line. */
export const FINALIZE_OWED_REPORT_PREFIX = "finalize owed report:";

/**
 * #6409: one report line for rows with `blocks` true. They do not refuse the
 * session; the line names the cleanup entry point (one run need not clear
 * every row: unknown / stale-unverified rows are skipped by the finalizer).
 */
export function formatFinalizeOwedReportLine(owedCount: number): string {
  return (
    `${FINALIZE_OWED_REPORT_PREFIX} ${String(owedCount)} owed item(s) do not stop this session;` +
    ` clear with \`${FINALIZE_OWED_COMMAND}\``
  );
}

/**
 * Finalize-owed session gate (#4919 Recut item 7; report-only since #6409).
 * Private tip fetch (not allowOptionalNetwork). Prints full inventory on any
 * non-backlog hit and one always-on report line with the count of rows with
 * `blocks` true. Owed rows never refuse mutation; the only refusal left is the
 * repository-not-resolved case, unless deferred.
 */
function resolveFinalizeOwedRepo(
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  runGit: GitRunner,
): string {
  const fromEnv = (env.GH_REPO ?? env.GITHUB_REPOSITORY ?? "").trim();
  if (fromEnv.length > 0) {
    return fromEnv;
  }
  const remote = runGit(projectRoot, ["remote", "get-url", "origin"]);
  if (remote.code !== 0 || remote.stdout.trim().length === 0) {
    return "";
  }
  return parseGitHubRemoteRepo(remote.stdout.trim()) ?? "";
}

/** #5145/#5171: defer reason when dest inherits a primary finalize-owed record (block-suppress only). */
export const PRIMARY_INHERITED_DEFER_OWED_REASON = "primary-finalize-owed";

function inheritDeferOwedFromPrimary(
  projectRoot: string,
  options: Pick<SessionStartOptions, "runGit" | "isLinkedWorktree">,
): string | null {
  const linkedProbe = options.isLinkedWorktree ?? isLinkedWorktreePath;
  if (!linkedProbe(projectRoot)) {
    return null;
  }
  const primary = mainWorktreeRoot(projectRoot, options.runGit ?? undefined);
  if (primary === null) {
    return null;
  }
  try {
    if (resolve(primary) === resolve(projectRoot)) {
      return null;
    }
  } catch {
    return null;
  }
  const [state] = readRitualState(primary);
  if (state === null) {
    return null;
  }
  // Refuse stale primary ritual: HEAD drift or age beyond sessionRitualStalenessHours.
  const runGit = options.runGit ?? defaultGitRunner;
  const headResult = gitHead(primary, runGit);
  const primaryHead = (headResult.head ?? "").trim();
  if (primaryHead.length === 0 || state.gitHead !== primaryHead) {
    return null;
  }
  const staleness = resolveSessionRitualStalenessHours(primary);
  // Invalid sessionRitualStalenessHours must not soft-fallback into Prefer-A inherit.
  if (staleness.source === "default-on-error") {
    return null;
  }
  const { hours } = staleness;
  const ageMs = Date.now() - state.startedAt.getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > hours * 60 * 60 * 1000) {
    return null;
  }
  // session:start writes finalize_owed at ritual-state top level (not gated_steps).
  const step = state.raw.finalize_owed;
  if (step === undefined || step === null || typeof step !== "object" || Array.isArray(step)) {
    return null;
  }
  const rec = step as Record<string, unknown>;
  const deferred = rec.deferred_reason;
  if (typeof deferred === "string" && deferred.trim().length > 0) {
    return `primary:${deferred.trim()}`;
  }
  if (rec.ok === true) {
    return PRIMARY_INHERITED_DEFER_OWED_REASON;
  }
  return null;
}

function resolveEffectiveDeferOwedReason(
  projectRoot: string,
  options: Pick<SessionStartOptions, "deferOwedReason" | "isLinkedWorktree" | "runGit">,
): string | null {
  if (typeof options.deferOwedReason === "string" && options.deferOwedReason.trim().length > 0) {
    return options.deferOwedReason.trim();
  }
  // Dest may inherit defer reason from primary finalize_owed (deferred or ok).
  // Inheritance suppresses blocks only; inventory still runs (#5171).
  return inheritDeferOwedFromPrimary(projectRoot, options);
}

export interface FinalizeOwedSessionGateResult {
  lines: string[];
  /** True only for the repository-not-resolved refusal (#6409: owed rows never refuse). */
  blocks: boolean;
  unknown: boolean;
  deferred: boolean;
  deferReason: string | null;
  /** Number of inventory rows with `blocks` true (#6409 report + `--json`). */
  owedCount: number;
}

/** Repository-not-resolved branch: unchanged by #6409 (fail closed unless deferred, #4919). */
function finalizeOwedRepoRequiredResult(
  deferred: boolean,
  deferReason: string | null,
): FinalizeOwedSessionGateResult {
  const repoLine =
    "finalize owed: repo required (set GH_REPO / GITHUB_REPOSITORY or configure origin)";
  if (deferred && deferReason !== null) {
    return {
      lines: [repoLine, `finalize owed deferred: ${deferReason}`],
      blocks: false,
      unknown: true,
      deferred: true,
      deferReason,
      owedCount: 0,
    };
  }
  return {
    lines: [
      repoLine,
      "finalize owed blocks mutation: run `task swarm:finalize-owed` or pass --defer-owed <reason>",
    ],
    blocks: true,
    unknown: true,
    deferred: false,
    deferReason: null,
    owedCount: 0,
  };
}

/**
 * #6409: owed inventory rows are reported, never refused. The deferred line is
 * kept as today when blocking rows exist and a deferral applies.
 */
function finalizeOwedReportResult(input: {
  readonly lines: readonly string[];
  readonly owedCount: number;
  readonly unknown: boolean;
  readonly deferred: boolean;
  readonly deferReason: string | null;
}): FinalizeOwedSessionGateResult {
  const lines = [...input.lines];
  if (input.owedCount > 0) {
    if (input.deferred && input.deferReason !== null) {
      lines.push(`finalize owed deferred: ${input.deferReason}`);
    }
    lines.push(formatFinalizeOwedReportLine(input.owedCount));
  }
  return {
    lines,
    blocks: false,
    unknown: input.unknown,
    deferred: input.deferred,
    deferReason: input.deferred ? input.deferReason : null,
    owedCount: input.owedCount,
  };
}

function countBlocksTaggedLines(lines: readonly string[]): number {
  return lines.filter((line) => line.includes("[blocks]")).length;
}

export function evaluateFinalizeOwedSessionGate(
  projectRoot: string,
  options: Pick<
    SessionStartOptions,
    "probeFinalizeOwed" | "runGit" | "env" | "deferOwedReason" | "isLinkedWorktree"
  >,
): FinalizeOwedSessionGateResult {
  const deferReason = resolveEffectiveDeferOwedReason(projectRoot, options);
  const deferred = deferReason !== null;
  // #5171: inventory stays on every mutation session:start / --rearm; no
  // first-ship day-cache. #6409: rows with `blocks` true are reported, not refused.
  if (options.probeFinalizeOwed !== undefined) {
    const probed = options.probeFinalizeOwed(projectRoot);
    if (probed.repoRequired === true) {
      return finalizeOwedRepoRequiredResult(deferred, deferReason);
    }
    const tagged = countBlocksTaggedLines(probed.lines);
    const owedCount = probed.owedCount ?? (probed.blocks ? Math.max(1, tagged) : 0);
    return finalizeOwedReportResult({
      lines: probed.lines,
      owedCount,
      unknown: probed.unknown,
      deferred,
      deferReason,
    });
  }
  const runGit = options.runGit ?? defaultGitRunner;
  const env = options.env ?? process.env;
  const delivery = resolveDeliveryBranch(projectRoot, runGit).branch;
  const fetched = fetchDeliveryTipPrivate(projectRoot, delivery, runGit);
  if (fetched.tip === null) {
    // Preserve operator deferral so linked dests can inherit it (#5172 P1 / #5171).
    const lines = ["finalize owed: unknown"];
    if (deferred && deferReason !== null) {
      lines.push(`finalize owed deferred: ${deferReason}`);
    }
    return {
      lines,
      blocks: false,
      unknown: true,
      deferred,
      deferReason: deferred ? deferReason : null,
      owedCount: 0,
    };
  }
  const repo = resolveFinalizeOwedRepo(projectRoot, env, runGit);
  if (repo.length === 0) {
    // Fail closed: tip is known but mutation cannot inventory owed without a repo (#4919).
    return finalizeOwedRepoRequiredResult(deferred, deferReason);
  }
  const claimRunner = createFinalizeClaimRunner();
  const inventory = discoverFinalizeOwed(projectRoot, {
    repo,
    deliveryBranch: delivery,
    tip: fetched.tip,
    runGit,
    claimRunner,
  });
  return finalizeOwedReportResult({
    lines: formatFinalizeOwedInventoryLines(inventory),
    owedCount: countBlockingOwed(inventory),
    unknown: inventory.stories.some((s) => s.state === "unknown"),
    deferred,
    deferReason,
  });
}

/** Resolve whether optional session:start network work is enabled (#2991). */
export function resolveSessionStartOptionalNetwork(
  options: Pick<SessionStartOptions, "allowOptionalNetwork" | "env"> = {},
): boolean {
  if (options.allowOptionalNetwork === true) return true;
  if (options.allowOptionalNetwork === false) return false;
  const env = options.env ?? process.env;
  return env[ENV_SESSION_START_NETWORK] === "1";
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

function normaliseStepName(name: string): string {
  return STEP_ALIASES[name] ?? name;
}

export function parseDeferrals(rawValues: readonly string[]): {
  deferrals: Record<string, string>;
  errors: string[];
} {
  const allowed = new Set<string>([...QUICK_STEPS, ...GATED_STEPS]);
  const deferrals: Record<string, string> = {};
  const errors: string[] = [];
  for (const raw of rawValues) {
    const eq = raw.indexOf("=");
    if (eq < 0) {
      errors.push(`--defer expects step=reason, got ${JSON.stringify(raw)}`);
      continue;
    }
    const name = raw.slice(0, eq);
    const reason = raw.slice(eq + 1);
    const stepName = normaliseStepName(name.trim());
    if (stepName === "agent_hooks") {
      errors.push('ritual step "agent_hooks" is not deferrable');
      continue;
    }
    if (!allowed.has(stepName)) {
      errors.push(
        `unknown ritual step ${JSON.stringify(name)}; expected one of ${JSON.stringify([...allowed].sort())}`,
      );
      continue;
    }
    if (reason.trim().length === 0) {
      errors.push(`--defer ${name}=... requires a non-empty reason`);
      continue;
    }
    deferrals[stepName] = reason.trim();
  }
  return { deferrals, errors };
}

function recordDeferredSteps(
  steps: readonly string[],
  deferrals: Readonly<Record<string, string>>,
  now: Date,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const name of steps) {
    const reason = deferrals[name];
    if (reason) {
      out[name] = ritualStep({ ok: true, ts: now, deferredReason: reason });
    }
  }
  return out;
}

function defaultBranchCandidates(projectRoot: string, runGit: GitRunner): string[] {
  const sym = runGit(projectRoot, ["symbolic-ref", "refs/remotes/origin/HEAD", "--short"]);
  if (sym.code === 0 && sym.stdout) {
    const parts = sym.stdout.split("/");
    return [(parts.slice(1).join("/") || parts[0]) ?? ""];
  }
  const candidates: string[] = [];
  for (const branch of ["main", "master"]) {
    const check = runGit(projectRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${branch}`,
    ]);
    if (check.code === 0) {
      candidates.push(branch);
    }
  }
  return candidates;
}

function checkoutOrientationLine(
  checkout: string,
  head: string | null,
  ahead: number | null,
  behind: number | null,
  upstream: string | null,
): string {
  const aheadText = ahead === null ? "unknown" : String(ahead);
  const behindText = behind === null ? "unknown" : String(behind);
  const headText = head ?? "unknown";
  const upstreamText = upstream ?? "unresolved";
  return (
    "[deft branch] checkout=" +
    checkout +
    " HEAD=" +
    headText +
    " ahead=" +
    aheadText +
    " behind=" +
    behindText +
    " vs " +
    upstreamText
  );
}

function packDefaultBranchSync(
  projectRoot: string,
  head: string | null,
  fields: {
    branch: string | null;
    upstream: string | null;
    ahead: number | null;
    behind: number | null;
    warning: string | null;
  },
): DefaultBranchSync {
  return {
    ...fields,
    head,
    orientation: checkoutOrientationLine(
      projectRoot,
      head,
      fields.ahead,
      fields.behind,
      fields.upstream,
    ),
  };
}

/** #4291: retarget at HEAD vs the default upstream. Warn when behind, diverged, or 0-ahead/N-behind. Do not refuse on the body's "merged and finished" predicate. Do not add a second ahead/behind helper. */
export function defaultBranchSync(
  projectRoot: string,
  runGit: GitRunner = defaultGitRunner,
): DefaultBranchSync {
  const headResult = runGit(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const head =
    headResult.code === 0 && headResult.stdout.trim() !== "" ? headResult.stdout.trim() : null;
  const pack = (fields: {
    branch: string | null;
    upstream: string | null;
    ahead: number | null;
    behind: number | null;
    warning: string | null;
  }): DefaultBranchSync => packDefaultBranchSync(projectRoot, head, fields);
  const candidates = defaultBranchCandidates(projectRoot, runGit);
  if (candidates.length === 0) {
    return pack({
      branch: null,
      upstream: null,
      ahead: null,
      behind: null,
      warning: "[deft branch] Could not resolve a local default branch (`main` or `master`).",
    });
  }
  const branch = candidates[0] ?? null;
  if (!branch) {
    return pack({
      branch: null,
      upstream: null,
      ahead: null,
      behind: null,
      warning: "[deft branch] Could not resolve a local default branch (`main` or `master`).",
    });
  }
  const upstreamResult = runGit(projectRoot, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]);
  if (upstreamResult.code !== 0 || !upstreamResult.stdout) {
    return pack({
      branch,
      upstream: null,
      ahead: null,
      behind: null,
      warning: `[deft branch] Local ${branch} has no upstream tracking branch.`,
    });
  }
  const upstream = upstreamResult.stdout;
  const slash = upstream.indexOf("/");
  const remote = slash >= 0 ? upstream.slice(0, slash) : "origin";
  const remoteBranch = slash >= 0 ? upstream.slice(slash + 1) : upstream;
  const fetch = runGit(projectRoot, ["fetch", "--quiet", remote, remoteBranch]);
  if (fetch.code !== 0) {
    const detail = fetch.stderr || "remote refresh failed";
    return pack({
      branch,
      upstream,
      ahead: null,
      behind: null,
      warning: `[deft branch] Could not refresh ${upstream} for HEAD: ${detail}`,
    });
  }
  const counts = runGit(projectRoot, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`]);
  if (counts.code !== 0 || !counts.stdout) {
    const detail = counts.stderr || "ahead/behind count failed";
    return pack({
      branch,
      upstream,
      ahead: null,
      behind: null,
      warning: `[deft branch] Could not compare HEAD with ${upstream}: ${detail}`,
    });
  }
  const parts = counts.stdout.trim().split(/\s+/);
  if (parts.length !== 2) {
    return pack({
      branch,
      upstream,
      ahead: null,
      behind: null,
      warning:
        `[deft branch] Could not parse branch sync counts for HEAD ` +
        `and ${upstream}: ${counts.stdout}`,
    });
  }
  const ahead = Number.parseInt(parts[0] ?? "", 10);
  const behind = Number.parseInt(parts[1] ?? "", 10);
  if (Number.isNaN(ahead) || Number.isNaN(behind)) {
    return pack({
      branch,
      upstream,
      ahead: null,
      behind: null,
      warning:
        `[deft branch] Could not parse branch sync counts for HEAD ` +
        `and ${upstream}: ${counts.stdout}`,
    });
  }
  const headName = head ?? "HEAD";
  if (ahead === 0 && behind === 0) {
    return pack({ branch, upstream, ahead, behind, warning: null });
  }
  let warning: string;
  if (ahead > 0 && behind > 0) {
    warning =
      `[deft branch] HEAD ${headName} has diverged from ${upstream} ` +
      `(${ahead} ahead, ${behind} behind).`;
  } else if (ahead === 0 && behind > 0) {
    const plural = behind === 1 ? "commit" : "commits";
    warning = `[deft branch] HEAD ${headName} is 0 ahead and ${behind} ${plural} behind ${upstream}.`;
  } else {
    const plural = ahead === 1 ? "commit" : "commits";
    warning = `[deft branch] HEAD ${headName} is ahead of ${upstream} by ${ahead} ${plural}.`;
  }
  return pack({ branch, upstream, ahead, behind, warning });
}

/**
 * Resolve SCM readiness for session orientation (#2275).
 * Shallow by default (PATH + auth status); deep when optional network is on.
 * Never throws — session:start must not hard-block on SCM absence.
 */
function resolveSessionScmReadiness(
  options: SessionStartOptions,
  allowOptionalNetwork: boolean,
): ScmReadinessReport {
  const probe = options.probeScm ?? probeScmReadiness;
  try {
    return probe({
      depth: allowOptionalNetwork ? "deep" : "shallow",
      env: options.env,
    });
  } catch {
    return {
      ready: false,
      binary: null,
      binaryPath: null,
      authState: "unknown",
      githubAuthMode: "host-gh",
      runtimeMode: "local-unsandboxed",
      runtimeModeReason: null,
      injectedTokenPresent: false,
      depth: allowOptionalNetwork ? "deep" : "shallow",
      detail: "SCM readiness probe failed unexpectedly; treating SCM-dependent gates as skipped",
      remediation: null,
      skippedGates: [
        "triage:queue",
        "issue:ingest",
        "pr:*",
        "reconcile:issues",
        "cache:fetch-all",
        "scm:*",
      ],
      login: null,
      failureKind: "probe_error",
    };
  }
}

function resolveHostContentSurface(
  projectRoot: string,
  options: SessionStartOptions,
  runtimeMode?: string | null,
): { report: ReturnType<typeof maybeFormatHostContentSurfaceLines>["report"]; lines: string[] } {
  try {
    const seams = options.hostContentSurfaceSeams ?? {};
    return maybeFormatHostContentSurfaceLines(projectRoot, {
      ...seams,
      environ: seams.environ ?? options.env,
      runtimeMode: seams.runtimeMode ?? runtimeMode ?? null,
    });
  } catch {
    // best-effort — session start must not abort on host-surface probe failures (#3162)
    return {
      report: {
        contentClass: "unknown",
        classSource: "probe-error",
        signals: [],
        managedSection: {
          state: "unknown",
          embeddedSha: null,
          bodyHash: null,
          path: `${projectRoot}/AGENTS.md`,
        },
        runtimeMode: null,
      },
      lines: [],
    };
  }
}

function resolveEffortBudget(options: SessionStartOptions): {
  budget: HardEffortBudget;
  lines: string[];
} {
  try {
    const seams = options.effortBudgetSeams ?? {};
    const environ = seams.environ ?? options.env ?? process.env;
    // Production host adapter (#3266 / #1461): always resolve a descriptor from env
    // (and CLI-forwarded seams) so host-native max-turns/budget signals are not lost.
    const productionHost = resolveProductionHostEffortDescriptor(environ);
    const hostDescriptor =
      seams.hostDescriptor !== undefined && seams.hostDescriptor !== null
        ? { ...productionHost, ...seams.hostDescriptor }
        : productionHost;
    return maybeFormatEffortBudgetLines({
      environ,
      hostDescriptor,
    });
  } catch {
    // best-effort — session start must not abort on effort-budget probe failures (#3266)
    return {
      budget: {
        detected: false,
        posture: "unbounded",
        kind: "none",
        maxTurns: null,
        maxBudget: null,
        remainingTurns: null,
        remainingBudget: null,
        sources: [],
      },
      lines: [],
    };
  }
}

function occupancyInput(
  options: SessionStartOptions,
  sessionId: string,
  now: Date,
  write: boolean,
  identityProvenance?: OccupancyIdentityProvenance,
): ApplyOccupancyInput {
  return {
    sessionId,
    env: options.env,
    now,
    steal: options.steal,
    confirm: options.confirm,
    occupant: options.occupant,
    intent: options.occupancyIntent ?? "mutation",
    write,
    primaryClaimException: options.primaryClaimException,
    identityProvenance: identityProvenance ?? options.identityProvenance,
  };
}

function runOccupancy(
  projectRoot: string,
  options: SessionStartOptions,
  sessionId: string,
  now: Date,
  write: boolean,
  identityProvenance?: OccupancyIdentityProvenance,
): OccupancyDecision {
  const apply = options.applyOccupancy ?? applyWorktreeOccupancy;
  return apply(projectRoot, occupancyInput(options, sessionId, now, write, identityProvenance));
}

function occupancyReport(occupancy: OccupancyDecision): {
  action: OccupancyDecision["action"];
  session_id: string;
  occupant_id: string | null;
} {
  return {
    action: occupancy.action,
    session_id: occupancy.sessionId,
    occupant_id: occupancy.record?.sessionId ?? occupancy.sessionId,
  };
}

function priorRitualSessionId(prior: RitualState | null | undefined): string | null {
  if (prior == null) return null;
  if (typeof prior.sessionId === "string" && prior.sessionId.length > 0) {
    return prior.sessionId;
  }
  const rawId = prior.raw?.session_id;
  return typeof rawId === "string" && rawId.length > 0 ? rawId : null;
}

function priorRitualBelongsToAdmittedSession(
  prior: RitualState | null | undefined,
  sessionId: string | undefined,
): boolean {
  if (typeof sessionId !== "string" || sessionId.length === 0) return false;
  const priorId = priorRitualSessionId(prior);
  return priorId !== null && priorId === sessionId;
}

/**
 * Closed `trigger` for a cold `session_start` JSONL line (#3921).
 * Resolve from occupancy + the ritual that existed *before* writeRitualState
 * (the write clears compact_resume_at). Orthogonal to ceremony_tier.
 * Compact / re-arm markers apply only when that prior ritual belongs to the
 * admitted sessionId; a leftover marker after lease expiry is `cold`.
 */
export function resolveSessionStartTrigger(input: {
  readonly occupancyAction?: OccupancyDecision["action"];
  readonly priorRitual?: RitualState | null;
  readonly sessionId?: string;
}): SessionStartTrigger {
  if (input.occupancyAction === "stolen") return "steal-recover";
  const raw = input.priorRitual?.raw;
  const sameSession = priorRitualBelongsToAdmittedSession(input.priorRitual, input.sessionId);
  if (sameSession && typeof raw?.compact_resume_at === "string") return "post-compact";
  if (input.occupancyAction === "heartbeat" && input.priorRitual != null) {
    return "mutation-intent";
  }
  if (sameSession && raw?.rearm_needed === true) return "rearm-forced-cold";
  return "cold";
}

function occupancyDeniedResult(
  occupancy: OccupancyDecision,
  environment: EnvironmentContext,
): SessionStartResult {
  return {
    code: occupancy.code,
    payload: {
      ready: false,
      exit_code: occupancy.code,
      posture: MUTATION_POSTURE,
      occupancy: {
        action: occupancy.action,
        session_id: occupancy.sessionId,
        occupant_id: occupancy.record?.sessionId ?? null,
      },
      environment: environmentContextToDict(environment),
      message: occupancy.message,
    },
    lines: occupancy.message.split("\n"),
  };
}

function persistOccupancyOrDeny(
  projectRoot: string,
  options: SessionStartOptions,
  sessionId: string,
  now: Date,
  environment: EnvironmentContext,
): OccupancyDecision | SessionStartResult {
  const occupancy = runOccupancy(projectRoot, options, sessionId, now, true);
  if (occupancy.code !== 0) return occupancyDeniedResult(occupancy, environment);
  return occupancy;
}

function persistTimeAcquisition(occupancy: OccupancyDecision): OccupancyDecision | null {
  return isPersistTimeAcquisition(occupancy.action) ? occupancy : null;
}

function rollbackUnalignedAcquisition(
  projectRoot: string,
  options: SessionStartOptions,
  acquired: OccupancyDecision | null,
): string | null {
  if (acquired === null) return null;
  try {
    const rolled = (options.rollbackAcquiredOccupancy ?? rollbackAcquiredOccupancy)(
      projectRoot,
      acquired,
    );
    return rolled.code !== 0 ? rolled.message : null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function returnAfterUnalignedAcquisition(
  projectRoot: string,
  options: SessionStartOptions,
  acquired: OccupancyDecision | null,
  result: SessionStartResult,
): SessionStartResult {
  const rollbackFailure = rollbackUnalignedAcquisition(projectRoot, options, acquired);
  if (rollbackFailure === null) return result;
  const recovery = `${String(result.payload.message)}; occupancy rollback failed: ${rollbackFailure}`;
  return {
    ...result,
    payload: { ...result.payload, message: recovery },
    lines: [...result.lines, recovery],
  };
}

/**
 * Persist-first stays; re-read occupancy immediately before ritual write so a
 * confirmed steal mid-ceremony cannot overwrite the new owner's ritual (#3906).
 */
function refuseRitualWriteIfOccupancyLost(
  projectRoot: string,
  options: SessionStartOptions,
  sessionId: string,
  now: Date,
  acquired: OccupancyDecision | null,
  persisted: OccupancyDecision,
  environment: EnvironmentContext,
  context: {
    ceremonyTier: SessionCeremonyTier;
    overallStarted: number;
    stepTimings: SessionStartStepTiming[];
    allowOptionalNetwork: boolean;
    lines: string[];
  },
): SessionStartResult | null {
  // Injected applyOccupancy with no durable record is the unit-test seam.
  // Production CLI does not inject it; steal coverage uses real occupancy.
  if (options.applyOccupancy !== undefined && persisted.record === null) {
    return null;
  }
  const live = liveOccupant(projectRoot, now);
  if (live !== null && live.sessionId === sessionId) {
    return null;
  }
  const occupantId = live?.sessionId ?? null;
  const message =
    `session:start refused to write ritual: occupancy is no longer owned by session ${sessionId}` +
    ` (live occupant ${occupantId ?? "none"}). A confirmed steal during ceremony must not overwrite the new owner.` +
    (live !== null
      ? `\n${formatOccupancyRemediation(live, now, sessionId, options.env, projectRoot)}`
      : "");
  context.lines.push(message);
  emitSessionStartProcessCost(
    {
      ceremonyTier: context.ceremonyTier,
      durationMs: elapsedMs(context.overallStarted),
      exitCode: 1,
      ready: false,
      optionalNetwork: context.allowOptionalNetwork,
      steps: asProcessCostSteps(context.stepTimings),
    },
    { projectRoot },
  );
  return returnAfterUnalignedAcquisition(projectRoot, options, acquired, {
    code: 1,
    payload: {
      ready: false,
      exit_code: 1,
      ceremony_tier: context.ceremonyTier,
      occupancy: {
        action: "denied",
        session_id: sessionId,
        occupant_id: occupantId,
      },
      environment: environmentContextToDict(environment),
      message,
      steps: context.stepTimings,
      duration_ms: elapsedMs(context.overallStarted),
    },
    lines: context.lines,
  });
}

function runReadOnlySessionStart(
  projectRoot: string,
  options: SessionStartOptions,
  instant: Date,
  environment: EnvironmentContext,
): SessionStartResult {
  const lines: string[] = [];
  const resolveUserMd =
    options.resolveUserMd ?? ((root) => resolveUserMdPath({ projectRoot: root }));
  const userMd = resolveUserMd(projectRoot);
  const safePath = userMd.path.replace(/\r?\n/g, " ");
  const safeDiagnostic = userMd.diagnostic.replace(/\r?\n/g, " ");
  const userMdLine = userMd.found
    ? `USER.md resolved (${userMd.rung}): ${safePath}`
    : safeDiagnostic;
  // #2275: report SCM availability even on read-only alignment (shallow; no network).
  const scm = resolveSessionScmReadiness(options, false);
  // #3162: host content-surface class + managed drift (advisory).
  const hostSurface = resolveHostContentSurface(projectRoot, options, scm.runtimeMode);
  // #3266: hard effort-budget detection (advisory; bank-the-pass guidance).
  const effortBudget = resolveEffortBudget(options);
  lines.push(READ_ONLY_ALIGNMENT_MESSAGE);
  lines.push(userMdLine);
  lines.push(formatEnvironmentContext(environment));
  const readOnlyOwnership = evaluateWslOwnershipGuard({ projectRoot });
  lines.push(...readOnlyOwnership.sessionWarnLines);
  lines.push(...formatScmReadinessLines(scm));
  lines.push(...hostSurface.lines);
  lines.push(...effortBudget.lines);
  const runGit = options.runGit ?? defaultGitRunner;
  pushLifecycleVisibleAdvisory(lines, projectRoot, options, runGit);
  pushWorkClaimScan(lines, projectRoot, options);
  const resultPayload = {
    ready: true,
    exit_code: 0,
    posture: READ_ONLY_POSTURE,
    state_path: null,
    quick_steps: {
      alignment: ritualStep({
        ok: true,
        ts: instant,
        message: `${READ_ONLY_ALIGNMENT_MESSAGE} ${userMdLine}`,
      }),
    },
    gated_steps: {},
    user_md: {
      path: userMd.path,
      rung: userMd.rung,
      found: userMd.found,
      diagnostic: userMd.diagnostic,
    },
    environment: environmentContextToDict(environment),
    wsl_ownership_guard: ownershipGuardToDict(readOnlyOwnership),
    scm: scmReadinessToDict(scm),
    host_content_surface: hostContentSurfaceToDict(hostSurface.report),
    effort_budget: effortBudgetToDict(effortBudget.budget),
    message: READ_ONLY_RESULT_MESSAGE,
  };
  return { code: 0, payload: resultPayload, lines };
}

function clearRequirementsOverlayAfterReady(
  projectRoot: string,
  options: SessionStartOptions,
): string | null {
  try {
    (options.clearSessionPosture ?? clearPersistedSessionPosture)(projectRoot);
    return null;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return REQUIREMENTS_OVERLAY_CLEAR_FAILED_PREFIX + ": " + detail;
  }
}

function runRequirementsSessionStart(
  projectRoot: string,
  options: SessionStartOptions,
  instant: Date,
  environment: EnvironmentContext,
): SessionStartResult {
  const claim = resolveOccupancySessionClaim({
    sessionId: options.sessionId,
    env: options.env,
    newSessionId: options.newSessionId,
    invocation: options.invocation,
  });
  if (claim.status === "refuse-mint") {
    return {
      code: 1,
      payload: {
        ready: false,
        exit_code: 1,
        posture: REQUIREMENTS_POSTURE,
        environment: environmentContextToDict(environment),
        message: claim.message,
      },
      lines: claim.message.split("\n"),
    };
  }
  options = { ...options, identityProvenance: claim.provenance };
  const persisted = persistOccupancyOrDeny(
    projectRoot,
    options,
    claim.sessionId,
    instant,
    environment,
  );
  if ("payload" in persisted) {
    return { ...persisted, payload: { ...persisted.payload, posture: REQUIREMENTS_POSTURE } };
  }
  const base = runReadOnlySessionStart(projectRoot, options, instant, environment);
  try {
    (options.persistSessionPosture ?? persistTrustedSessionPosture)(
      projectRoot,
      REQUIREMENTS_POSTURE,
      persisted.sessionId,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    let recovery = message;
    if (isPersistTimeAcquisition(persisted.action)) {
      try {
        const released = (options.rollbackAcquiredOccupancy ?? rollbackAcquiredOccupancy)(
          projectRoot,
          persisted,
        );
        if (released.code !== 0) {
          recovery = `${message}; occupancy rollback failed: ${released.message}`;
        }
      } catch (releaseErr) {
        const detail = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
        recovery = `${message}; occupancy rollback failed: ${detail}`;
      }
    }
    return {
      code: 1,
      payload: {
        ready: false,
        exit_code: 1,
        posture: REQUIREMENTS_POSTURE,
        environment: environmentContextToDict(environment),
        message: recovery,
      },
      lines: [recovery],
    };
  }
  const lines = [...base.lines, persisted.message, REQUIREMENTS_POSTURE_EXPORT_LINE];
  return {
    code: persisted.code === 0 ? 0 : persisted.code,
    payload: {
      ...base.payload,
      posture: REQUIREMENTS_POSTURE,
      occupancy: occupancyReport(persisted),
      message: REQUIREMENTS_RESULT_MESSAGE,
    },
    lines,
  };
}

function runSessionRearm(
  projectRoot: string,
  options: SessionStartOptions,
  sessionId: string,
  instant: Date,
  environment: EnvironmentContext,
): SessionStartResult {
  const overallStarted = performance.now();
  const stepTimings: SessionStartStepTiming[] = [];
  const runGit = options.runGit ?? defaultGitRunner;
  const gitHeadStarted = performance.now();
  const eligibility = assessRearmEligibility(projectRoot, { runGit });
  pushExclusiveStep(stepTimings, "git_head", gitHeadStarted);
  if (!eligibility.eligible) {
    const coldCmd = formatSessionStartRecoveryCommand("cold");
    const message = `${REARM_INELIGIBLE_PREFIX} ${eligibility.reason}. Run \`${coldCmd}\`.`;
    // #2994: still record failed attempt duration for process-cost rollups.
    emitSessionStartProcessCost(
      {
        ceremonyTier: REARM_CEREMONY_TIER,
        durationMs: elapsedMs(overallStarted),
        exitCode: 1,
        ready: false,
        optionalNetwork: false,
        steps: asProcessCostSteps(stepTimings),
      },
      { projectRoot },
    );
    return {
      code: 1,
      payload: {
        ready: false,
        exit_code: 1,
        ceremony_tier: REARM_CEREMONY_TIER,
        rearm_eligible: false,
        environment: environmentContextToDict(environment),
        message,
        steps: stepTimings,
        duration_ms: elapsedMs(overallStarted),
      },
      lines: [formatEnvironmentContext(environment), message],
    };
  }

  const occupancyStarted = performance.now();
  const persistedOccupancy = persistOccupancyOrDeny(
    projectRoot,
    options,
    sessionId,
    instant,
    environment,
  );
  pushExclusiveStep(stepTimings, "occupancy_plan", occupancyStarted);
  if ("payload" in persistedOccupancy) {
    return persistedOccupancy;
  }
  const acquired = persistTimeAcquisition(persistedOccupancy);

  const resolveUserMd =
    options.resolveUserMd ?? ((root) => resolveUserMdPath({ projectRoot: root }));
  const userMdStarted = performance.now();
  const userMd = resolveUserMd(projectRoot);
  pushExclusiveStep(stepTimings, "user_md_resolve", userMdStarted);
  const alignmentStarted = performance.now();
  const safePath = userMd.path.replace(/\r?\n/g, " ");
  const safeDiagnostic = userMd.diagnostic.replace(/\r?\n/g, " ");
  const userMdLine = userMd.found
    ? `USER.md resolved (${userMd.rung}): ${safePath}`
    : safeDiagnostic;
  const alignmentMessage = `${READ_ONLY_ALIGNMENT_MESSAGE} ${userMdLine}`;
  pushExclusiveStep(stepTimings, "alignment", alignmentStarted);
  // #2275: re-arm still reports SCM state (shallow; no network).
  const scm = resolveSessionScmReadiness(options, false);
  // #3162: host content-surface class + managed drift (advisory).
  const hostSurface = resolveHostContentSurface(projectRoot, options, scm.runtimeMode);
  // #3266: hard effort-budget detection (advisory).
  const effortBudget = resolveEffortBudget(options);

  const lines: string[] = [
    READ_ONLY_ALIGNMENT_MESSAGE,
    userMdLine,
    formatEnvironmentContext(environment),
    ...formatScmReadinessLines(scm),
    ...hostSurface.lines,
    ...effortBudget.lines,
    REARM_SKIPPED_FAT_PATH_MESSAGE,
  ];
  pushLifecycleVisibleAdvisory(lines, projectRoot, options, runGit);

  // #4919 / #5375 Bound 5: re-arm finalize-owed is a named exclusive step.
  // Inventory always runs (#5171). Owed rows are reported, not refused (#6409);
  // `blocks` is only the repository-not-resolved case.
  const finalizeStarted = performance.now();
  const owedGate = evaluateFinalizeOwedSessionGate(projectRoot, options);
  pushExclusiveStep(stepTimings, "finalize_owed", finalizeStarted, {
    deferred_decision: owedGate.deferred,
    skip_reason: owedGate.deferReason,
  });
  lines.push(...owedGate.lines);
  if (owedGate.blocks) {
    emitSessionStartProcessCost(
      {
        ceremonyTier: REARM_CEREMONY_TIER,
        durationMs: elapsedMs(overallStarted),
        exitCode: 1,
        ready: false,
        optionalNetwork: false,
        steps: asProcessCostSteps(stepTimings),
      },
      { projectRoot },
    );
    return returnAfterUnalignedAcquisition(projectRoot, options, acquired, {
      code: 1,
      payload: {
        ready: false,
        exit_code: 1,
        ceremony_tier: REARM_CEREMONY_TIER,
        environment: environmentContextToDict(environment),
        finalize_owed_blocked: true,
        message: "finalize owed blocks mutation",
        steps: stepTimings,
        duration_ms: elapsedMs(overallStarted),
      },
      lines,
    });
  }

  // Light branch-policy disclosure (local only) so re-arm still surfaces policy state.
  const branchPolicyStarted = performance.now();
  const policyResult = resolvePolicy(projectRoot);
  const policyMessage = disclosureLine(policyResult);
  lines.push(policyMessage);
  const humanMerge = resolveHumanMergePolicy(projectRoot);
  const humanMergeLine = humanMergeDisclosureLine(humanMerge);
  if (humanMergeLine !== null) {
    lines.push(humanMergeLine);
  }
  pushCoverageCheckResumeDisclosure(lines, projectRoot);
  pushExclusiveStep(stepTimings, "branch_policy", branchPolicyStarted);

  const priorQuick = eligibility.state.quickSteps;
  const priorTriage = priorQuick.triage_welcome ?? ritualStep({ ok: true, ts: instant });
  // Greptile P1: legacy ritual-state without verify_tools must re-run tools —
  // never invent ok:true. When prior exists, preserve without re-run (#2992).
  let toolsStep: Record<string, unknown>;
  const toolsStarted = performance.now();
  if (priorQuick.verify_tools && typeof priorQuick.verify_tools === "object") {
    const priorTools = priorQuick.verify_tools as Record<string, unknown>;
    toolsStep = {
      ...priorTools,
      ts: ritualStep({ ok: priorTools.ok === true, ts: instant }).ts,
      message:
        typeof priorTools.message === "string"
          ? priorTools.message
          : "verify:tools preserved on re-arm",
    };
    pushExclusiveStep(stepTimings, "verify_tools", toolsStarted, {
      skipped: true,
      skip_reason: "preserved",
    });
  } else {
    const verifyToolsFn =
      options.verifyTools ??
      ((output) => {
        const toolLines: string[] = [];
        const result = verifyRequiredTools({ outputFn: (line) => toolLines.push(line) });
        for (const line of toolLines) {
          output(line);
        }
        return { exitCode: result.exitCode };
      });
    const toolsOutcome = verifyToolsFn((line) => lines.push(line));
    const toolsOk = toolsOutcome.exitCode === 0;
    const toolsDurationMs = elapsedMs(toolsStarted);
    toolsStep = ritualStep({
      ok: toolsOk,
      ts: instant,
      message: toolsOk
        ? "verify:tools re-run on re-arm (legacy ritual lacked tools step)"
        : `verify:tools failed on re-arm (exit ${toolsOutcome.exitCode})`,
      exitCode: toolsOutcome.exitCode,
      durationMs: toolsDurationMs,
    });
    pushExclusiveStep(stepTimings, "verify_tools", toolsStarted);
  }
  pushExclusiveStep(stepTimings, "triage_welcome", performance.now(), {
    skipped: true,
    skip_reason: "rearm",
  });
  pushExclusiveStep(stepTimings, "release_probe", performance.now(), {
    skipped: true,
    skip_reason: "rearm",
  });
  const policyOk = policyResult.error === null || policyResult.source === "default-fail-closed";
  const quickSteps: Record<string, Record<string, unknown>> = {
    alignment: ritualStep({
      ok: true,
      ts: instant,
      message: alignmentMessage,
      durationMs: stepTimings.find((s) => s.name === "alignment")?.duration_ms ?? 0,
    }),
    branch_policy: ritualStep({
      ok: policyOk,
      ts: instant,
      message: policyMessage,
      exitCode: policyOk ? 0 : 2,
      durationMs: stepTimings.find((s) => s.name === "branch_policy")?.duration_ms ?? 0,
    }),
    verify_tools: toolsStep,
    // Preserve prior triage outcome; do not re-run welcome / self-heal on re-arm.
    triage_welcome: {
      ...priorTriage,
      ts: ritualStep({ ok: priorTriage.ok === true, ts: instant }).ts,
      message:
        typeof priorTriage.message === "string"
          ? priorTriage.message
          : "triage welcome preserved on re-arm",
    },
  };
  const gatedSteps = restampSteps(eligibility.state.gatedSteps, instant);

  const writeStarted = performance.now();
  // #3433: keep DEFT_SESSION_ID / occupant id. Do not mint a new UUID on re-arm.
  const rearmSessionId = persistedOccupancy.sessionId;
  lines.push(persistedOccupancy.message);
  pushWorkClaimScan(lines, projectRoot, options);
  const lostRearm = refuseRitualWriteIfOccupancyLost(
    projectRoot,
    options,
    rearmSessionId,
    instant,
    acquired,
    persistedOccupancy,
    environment,
    {
      ceremonyTier: REARM_CEREMONY_TIER,
      overallStarted,
      stepTimings,
      allowOptionalNetwork: false,
      lines,
    },
  );
  if (lostRearm !== null) return lostRearm;
  // Fresh payload (no rearm_needed / compact_resume_at) clears compact markers (#2992).
  const writePayload: Record<string, unknown> = {
    ...newRitualStatePayload({
      sessionId: rearmSessionId,
      gitHead: eligibility.currentHead,
      worktreePath: eligibility.currentWorktree,
      startedAt: instant,
      quickSteps,
      gatedSteps,
    }),
    ceremony_tier: REARM_CEREMONY_TIER,
    ...(owedGate.deferReason !== null
      ? {
          finalize_owed: ritualStep({
            ok: true,
            deferredReason: owedGate.deferReason,
            message: `finalize owed deferred: ${owedGate.deferReason}`,
          }),
        }
      : {}),
  };
  let statePath: string;
  try {
    statePath = (options.writeRitualState ?? writeRitualState)(projectRoot, writePayload);
  } catch (cause) {
    // #2994: still record failed attempt when ritual-state write throws.
    pushExclusiveStep(stepTimings, "ritual_write", writeStarted);
    emitSessionStartProcessCost(
      {
        ceremonyTier: REARM_CEREMONY_TIER,
        durationMs: elapsedMs(overallStarted),
        exitCode: 2,
        ready: false,
        optionalNetwork: false,
        steps: asProcessCostSteps(stepTimings),
      },
      { projectRoot },
    );
    throw ritualPersistenceTransitionError(cause, rearmSessionId);
  }
  pushExclusiveStep(stepTimings, "ritual_write", writeStarted);
  const failed = Object.entries(quickSteps)
    .filter(([, step]) => !step.ok && !step.deferred_reason)
    .map(([name]) => name);
  let code = failed.length > 0 ? 1 : 0;
  if (code === 0) {
    // Clear only after mutation readiness. A failed upgrade must not revoke
    // the occupant's live requirements overlay. A failed clear must not
    // report ready while the overlay remains.
    const overlayErr = clearRequirementsOverlayAfterReady(projectRoot, options);
    if (overlayErr !== null) {
      code = 2;
      lines.push(overlayErr);
    }
  }

  // #3117: bind live deposit generation into session context on re-arm (host-agnostic).
  const freshnessStarted = performance.now();
  let freshnessBind: Record<string, unknown> | null = null;
  try {
    const bound = bindSessionGeneration(projectRoot, {
      sessionId: rearmSessionId,
      nowIso: timestampIso(instant),
      payloadLoaded: true,
    });
    freshnessBind = {
      bound_generation: bound.bound.boundGeneration,
      live_generation: bound.live.generation,
      content_version: bound.live.contentVersion,
      path: bound.path,
    };
    lines.push(
      `[deft freshness] bound generation ${bound.bound.boundGeneration} ` +
        `(live deposit v${bound.live.contentVersion})`,
    );
    lines.push(
      `[deft freshness] set DEFT_SESSION_ID=${rearmSessionId} for bare freshness:report/bind ` +
        `(or pass --session-id; required for multi-agent trusted readiness)`,
    );
  } catch {
    const live = readLiveGeneration(projectRoot);
    if (live !== null) {
      lines.push(
        `[deft freshness] live generation ${live.generation} present; session bind deferred ` +
          `(run \`deft freshness:bind\` after loading payload surfaces)`,
      );
    }
  }
  pushExclusiveStep(stepTimings, "freshness_bind", freshnessStarted);

  // #5375 Bound 2: close measurement interval immediately before process-cost emit.
  const totalMs = elapsedMs(overallStarted);
  const processSteps = asProcessCostSteps(stepTimings);

  // #2994: local process-cost event (best-effort; never blocks ceremony).
  emitSessionStartProcessCost(
    {
      ceremonyTier: REARM_CEREMONY_TIER,
      durationMs: totalMs,
      exitCode: code,
      ready: code === 0,
      optionalNetwork: false,
      steps: processSteps,
    },
    { projectRoot },
  );
  // #3508 / #5375 Bound 3: operator-visible exclusive phases + residual.
  const compact = resolveSessionCompact({ compact: options.compact, env: options.env });
  if (
    shouldEmitCeremonyCostLine({
      compact,
      durationMs: totalMs,
      steps: processSteps,
    })
  ) {
    lines.push(formatSessionStartCeremonyCostLine(REARM_CEREMONY_TIER, totalMs, processSteps));
  }
  return {
    code,
    payload: {
      ready: code === 0,
      exit_code: code,
      posture: MUTATION_POSTURE,
      ceremony_tier: REARM_CEREMONY_TIER,
      rearm_eligible: true,
      // #6409: rows with `blocks` true, reported (not refused).
      finalize_owed_count: owedGate.owedCount,
      state_path: statePath,
      ...(freshnessBind ? { freshness: freshnessBind } : {}),
      // #4966: structured checkout fields for quiet-default go-signal (additive).
      session_ref: {
        branch: (() => {
          const ref = runGit(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
          const name = ref.stdout.trim();
          return ref.code === 0 && name.length > 0 && name !== "HEAD" ? name : null;
        })(),
        head: eligibility.currentHead,
      },
      quick_steps: quickSteps,
      gated_steps: gatedSteps,
      steps: stepTimings,
      duration_ms: totalMs,
      optional_network: false,
      user_md: {
        path: userMd.path,
        rung: userMd.rung,
        found: userMd.found,
        diagnostic: userMd.diagnostic,
      },
      environment: environmentContextToDict(environment),
      scm: scmReadinessToDict(scm),
      host_content_surface: hostContentSurfaceToDict(hostSurface.report),
      effort_budget: effortBudgetToDict(effortBudget.budget),
      occupancy: occupancyReport(persistedOccupancy),
      message: code === 0 ? "session ritual re-armed" : "session ritual re-arm failed",
    },
    lines,
  };
}

export function runSessionStart(
  projectRoot: string,
  options: SessionStartOptions = {},
): SessionStartResult {
  // #6740: one kill-switch read per run. A valid record stands down below; a
  // bare flag or an invalid record keeps the ritual and prints one warning.
  const killSwitch = detectDeftDirectiveDisable(projectRoot);
  const result = runSessionStartWithKillSwitch(projectRoot, options, killSwitch);
  if (killSwitch.active || killSwitch.warning === null) return result;
  return {
    ...result,
    payload: { ...result.payload, kill_switch_warning: killSwitch.warning },
    lines: [killSwitch.warning, ...result.lines],
  };
}

function runSessionStartWithKillSwitch(
  projectRoot: string,
  options: SessionStartOptions,
  killSwitch: DeftDirectiveDisableState,
): SessionStartResult {
  // Keep ritual/session directory at the supplied projectRoot. Occupancy
  // claim/read/rollback resolve the lease root internally (#5544) so
  // verify:session-ritual still finds ritual-state beside this path.
  const posture = options.posture ?? MUTATION_POSTURE;
  const instant = options.now ?? new Date();
  const deferrals = options.deferrals ?? {};
  const runGit = options.runGit ?? defaultGitRunner;
  const environment = (options.probeEnvironment ?? detectEnvironmentContext)();
  const ceremonyTier = options.ceremonyTier ?? COLD_CEREMONY_TIER;

  // #3039 / #6740: a valid kill record skips the ritual write; deposit may
  // remain. Recovery is `kill-switch:off --confirm` + new session. A bare
  // flag never short-circuits.
  if (killSwitch.active) {
    const optOutAlso = detectNoDeftDirective(projectRoot);
    const provenance = killRecordProvenanceLine(killSwitch);
    const message = [
      formatDeftDirectiveDisableMessage({
        permanentOptOutAlsoPresent: optOutAlso.present,
        trackedByGit: false,
      }),
      ...(provenance !== null ? [provenance] : []),
    ].join("\n");
    const lines = message.split("\n");
    return {
      code: 0,
      payload: {
        ready: false,
        exit_code: 0,
        disabled: true,
        disabled_via: KILL_SWITCH_RECORD_REL,
        status: DEFT_DIRECTIVE_DISABLE_STATUS,
        kill_switch: true,
        inconsistent: false,
        deposit_present: killSwitch.depositPresent,
        tracked_by_git: false,
        permanent_opt_out_also_present: optOutAlso.present,
        posture,
        environment: environmentContextToDict(environment),
        message,
      },
      lines,
    };
  }

  // #2926: official root opt-out wins locally — skip Directive session ritual.
  // disabled = skip ritual (exit 0 clean / 1 inconsistent). ready stays false so
  // automation does not treat opt-out as "session fully initialized for work".
  const optOut = detectNoDeftDirective(projectRoot);
  if (optOut.present) {
    const lines = [NO_DEFT_DIRECTIVE_DISABLED_MESSAGE];
    if (optOut.inconsistent) {
      lines.push(NO_DEFT_DIRECTIVE_INCONSISTENT_MESSAGE);
    }
    const code = optOut.inconsistent ? 1 : 0;
    return {
      code,
      payload: {
        ready: false,
        exit_code: code,
        disabled: true,
        disabled_via: NO_DEFT_DIRECTIVE_FLAG_NAME,
        inconsistent: optOut.inconsistent,
        inconsistent_policy: optOut.inconsistent
          ? NO_DEFT_DIRECTIVE_INCONSISTENT_POLICY
          : undefined,
        deposit_present: optOut.depositPresent,
        posture,
        environment: environmentContextToDict(environment),
        message: NO_DEFT_DIRECTIVE_DISABLED_MESSAGE,
      },
      lines,
    };
  }

  if (posture === READ_ONLY_POSTURE) {
    return runReadOnlySessionStart(projectRoot, options, instant, environment);
  }
  if (posture === REQUIREMENTS_POSTURE) {
    return runRequirementsSessionStart(projectRoot, options, instant, environment);
  }

  // #3611: resolve once per mutation invocation. Every occupancy evaluation,
  // persistence write, and ritual-state payload below receives this exact ID.
  const claim = resolveOccupancySessionClaim({
    sessionId: options.sessionId,
    env: options.env,
    newSessionId: options.newSessionId,
    invocation: options.invocation,
  });
  if (claim.status === "refuse-mint") {
    return {
      code: 1,
      payload: {
        ready: false,
        exit_code: 1,
        posture: MUTATION_POSTURE,
        environment: environmentContextToDict(environment),
        message: claim.message,
      },
      lines: claim.message.split("\n"),
    };
  }
  const sessionId = claim.sessionId;
  options = { ...options, identityProvenance: claim.provenance };

  // #2992: re-arm path refreshes clock/bind without fat cold ceremony.
  if (ceremonyTier === REARM_CEREMONY_TIER) {
    return runSessionRearm(projectRoot, options, sessionId, instant, environment);
  }

  const overallStarted = performance.now();
  const stepTimings: SessionStartStepTiming[] = [];
  const allowOptionalNetwork = resolveSessionStartOptionalNetwork(options);

  // #3214 / #3156: select ritual (ceremony) depth before building deferral maps.
  // Rapid/minimal auto-defer informational cold steps only; mutation readiness
  // (doctor, cache_fresh, agent_hooks, verify_tools) stays constant.
  // Fill site (#3358 / #4783): collectCeremonyDialConsumerEvidence after
  // explicit CLI, before provisional env. Do not edit
  // estimateProvisionalCeremonyInputs as if it scanned pending. Leftover-pending
  // size remainder is #4795.
  // Two-stage + provisional intake (#3214 / #3263 / #1581 ordering): fill
  // remaining size/tier/shape from env/verb/files/deposit AFTER that merge —
  // never block on plan-item effort (post-planning only). Cold incomplete size
  // is tier-conditional (#3263): mid/low → standard; frontier/unknown → rapid.
  // ⊗ Change rapid default when no evidence exists.
  // #5375 Bound 1: exclusive named phases for previously unlabeled cold prefix.
  const dialEvidenceStarted = performance.now();
  const consumerDialEvidence = collectCeremonyDialConsumerEvidence(projectRoot, {
    env: options.env,
  });
  pushExclusiveStep(stepTimings, "ceremony_dial_evidence", dialEvidenceStarted);
  const dialResolveStarted = performance.now();
  const dialInputsWithEvidence =
    options.ceremonyDial === undefined
      ? mergeCeremonyDialInputsWithConsumerEvidence(
          options.ceremonyDialInputs,
          consumerDialEvidence,
        )
      : (options.ceremonyDialInputs ?? {});
  const { inputs: resolvedDialInputs, provisional: provisionalDial } =
    resolveSessionCeremonyDialInputs(projectRoot, dialInputsWithEvidence, {
      ...options.ceremonyDialHints,
      env: options.env,
    });
  const ceremonyDialSelection: CeremonyDialSelection =
    options.ceremonyDial ?? resolveCeremonyDial(projectRoot, { inputs: resolvedDialInputs });
  const startTierProvenance = resolveCeremonyStartTierProvenance({
    selection: ceremonyDialSelection,
    injectedSelection: options.ceremonyDial !== undefined,
    hint: options.ceremonyDialStartTierProvenance,
  });
  const effectiveDeferrals = mergeCeremonyDialDeferrals(deferrals, ceremonyDialSelection);
  const skipFatPath = ceremonyDialSelection.profile.skipFatPath;
  pushExclusiveStep(stepTimings, "ceremony_dial_resolve", dialResolveStarted);

  const gitHeadStarted = performance.now();
  const { head: gitHeadValue, error: gitError } = gitHead(projectRoot, runGit);
  pushExclusiveStep(stepTimings, "git_head", gitHeadStarted);
  if (gitHeadValue === null) {
    const payload = {
      ready: false,
      exit_code: 2,
      ceremony_tier: COLD_CEREMONY_TIER,
      ceremony_dial: ceremonyDialToDict(ceremonyDialSelection),
      environment: environmentContextToDict(environment),
      message: gitError ?? "could not resolve git HEAD",
      steps: stepTimings,
      duration_ms: elapsedMs(overallStarted),
    };
    // #2994: still record failed attempt duration for process-cost rollups.
    emitSessionStartProcessCost(
      {
        ceremonyTier: COLD_CEREMONY_TIER,
        durationMs: elapsedMs(overallStarted),
        exitCode: 2,
        ready: false,
        optionalNetwork: allowOptionalNetwork,
        steps: asProcessCostSteps(stepTimings),
      },
      { projectRoot },
    );
    return {
      code: 2,
      payload,
      lines: [formatEnvironmentContext(environment), payload.message as string],
    };
  }

  // #7609: an agy helper worktree claims exactly one admitted story at its first
  // session:start, before any other state is written. The claim writes only its two
  // claim files and the helper's own story binding in the git common dir; the ritual,
  // lease and applying-host record below are written in this worktree only.
  let helperClaimLine: string | null = null;
  const helperIdentity = (options.agyHelperIdentity ?? readAgyHelperRootIdentity)(projectRoot);
  if (helperIdentity !== null) {
    // A helper that is already ready with no claim never claims later: the claim is
    // the first session:start's. A ritual copied from the parent names the parent's id,
    // so it does not count as ready here.
    const alreadyReady =
      sessionId !== undefined &&
      (
        options.agyHelperRitualReady ??
        ((root: string, id: string) => {
          const r = inspectSessionRitual(root, { tier: "gated", posture: "mutation", runGit });
          return r.code === 0 && r.boundSessionId === id;
        })
      )(projectRoot, sessionId);
    if (
      alreadyReady &&
      readAgyHelperClaim({
        commonDir: helperIdentity.commonDir,
        parentId: helperIdentity.conversationId,
        helperRoot: helperIdentity.root,
        helperLeaf: helperIdentity.leaf,
      }) === null
    ) {
      const message =
        "Directive refused agy helper session:start: the helper's ritual is already ready " +
        "and it holds no claim; a claim is made only at the first session:start.";
      return {
        code: 2,
        payload: { ready: false, exit_code: 2, message, steps: stepTimings },
        lines: [message],
      };
    }
    const claimed = (options.claimAgyHelper ?? claimAgyHelperStory)({
      commonDir: helperIdentity.commonDir,
      parentId: helperIdentity.conversationId,
      helperRoot: helperIdentity.root,
      helperLeaf: helperIdentity.leaf,
    });
    if (!claimed.ok) {
      const message =
        `Directive refused agy helper session:start: ${claimed.reason}. ` +
        "The parent admits stories with `deft agy:admit-story`; a helper claims exactly one.";
      return {
        code: 2,
        payload: {
          ready: false,
          exit_code: 2,
          ceremony_tier: COLD_CEREMONY_TIER,
          message,
          steps: stepTimings,
          duration_ms: elapsedMs(overallStarted),
        },
        lines: [message],
      };
    }
    helperClaimLine =
      `[deft agy-helper] ${claimed.alreadyClaimed ? "holds" : "claimed"} story ` +
      `${claimed.claim.storyId} (branch ${claimed.claim.branch}). Deliver: ` +
      `git branch -m ${claimed.claim.branch} (refuses an existing name), push it, open the PR ` +
      "with deft-story: <issue number> in the body, and drive it to merge-ready.";
  }

  const occupancyStarted = performance.now();
  const persistedOccupancy = persistOccupancyOrDeny(
    projectRoot,
    options,
    sessionId,
    instant,
    environment,
  );
  pushExclusiveStep(stepTimings, "occupancy_plan", occupancyStarted);
  if ("payload" in persistedOccupancy) {
    return persistedOccupancy;
  }
  const acquired = persistTimeAcquisition(persistedOccupancy);

  const quickSteps: Record<string, Record<string, unknown>> = recordDeferredSteps(
    QUICK_STEPS,
    effectiveDeferrals,
    instant,
  );
  const gatedSteps: Record<string, Record<string, unknown>> = recordDeferredSteps(
    GATED_STEPS,
    effectiveDeferrals,
    instant,
  );
  const lines: string[] = [];
  if (helperClaimLine !== null) lines.push(helperClaimLine);
  lines.push(
    formatCeremonyDialStatusLine(ceremonyDialSelection, {
      startTierProvenance,
      frameworkRoot: options.frameworkRoot ?? resolveFrameworkRootForProject(projectRoot),
    }),
  );
  const pinBypassLine = formatCeremonyDialPinBypassLine(startTierProvenance);
  if (pinBypassLine !== null) {
    lines.push(pinBypassLine);
  }
  if (provisionalDial.reasons.length > 0 && options.ceremonyDial === undefined) {
    lines.push(`[deft ceremony-dial] provisional: ${provisionalDial.reasons.join("; ")}`);
  }
  const evidenceLine = formatCeremonyDialEvidenceLine(consumerDialEvidence);
  if (evidenceLine !== null && options.ceremonyDial === undefined) {
    lines.push(evidenceLine);
  }

  // Resolve USER.md via the shared first-hit-wins resolver so the alignment
  // step finds preferences automatically in mismatched / headless sandboxes
  // with zero manual DEFT_USER_PATH (#2271 / #2124). Never throws: an absent
  // USER.md degrades to a clear diagnostic below.
  // #5375 Bound 1: name user_md_resolve exclusive of alignment message assembly.
  const resolveUserMd =
    options.resolveUserMd ?? ((root) => resolveUserMdPath({ projectRoot: root }));
  const userMdStarted = performance.now();
  const userMd = resolveUserMd(projectRoot);
  pushExclusiveStep(stepTimings, "user_md_resolve", userMdStarted);

  if (!quickSteps.alignment) {
    const stepStarted = performance.now();
    const message = "Deft Directive active -- AGENTS.md loaded.";
    // Sanitize newlines on the data-derived path/diagnostic before they land in
    // the ritual-step message / terminal output (matches doctor's CWE-116
    // handling); DEFT_USER_PATH is only trimmed, so an embedded newline could
    // otherwise survive into multi-line output.
    const safePath = userMd.path.replace(/\r?\n/g, " ");
    const safeDiagnostic = userMd.diagnostic.replace(/\r?\n/g, " ");
    const userMdLine = userMd.found
      ? `USER.md resolved (${userMd.rung}): ${safePath}`
      : safeDiagnostic;
    const durationMs = elapsedMs(stepStarted);
    quickSteps.alignment = ritualStep({
      ok: true,
      ts: instant,
      message: `${message} ${userMdLine}`,
      durationMs,
    });
    stepTimings.push({ name: "alignment", duration_ms: durationMs });
    lines.push(message);
    lines.push(userMdLine);
  } else {
    stepTimings.push({ name: "alignment", duration_ms: 0, skipped: true });
  }
  lines.push(formatEnvironmentContext(environment));

  // #1617: WSL root-runtime ownership soft warn (never blocks session:start).
  // Emits resolved intended filesystem project-owner (uid:gid + account).
  const ownershipStepStarted = performance.now();
  const ownershipVerdict = evaluateWslOwnershipGuard({ projectRoot });
  lines.push(...ownershipVerdict.sessionWarnLines);
  stepTimings.push({
    name: "wsl_ownership_guard",
    duration_ms: elapsedMs(ownershipStepStarted),
  });

  // #2275: SCM tooling + auth readiness — shallow on hot path, deep with --with-network.
  // Never fails session:start; reports which SCM-dependent gates are skipped.
  const scmStepStarted = performance.now();
  const scm = resolveSessionScmReadiness(options, allowOptionalNetwork);
  lines.push(...formatScmReadinessLines(scm));
  stepTimings.push({ name: "scm_readiness", duration_ms: elapsedMs(scmStepStarted) });

  // #3162: host content-surface class + managed AGENTS drift (advisory; never blocks).
  const hostSurfaceStepStarted = performance.now();
  const hostSurface = resolveHostContentSurface(projectRoot, options, scm.runtimeMode);
  lines.push(...hostSurface.lines);
  stepTimings.push({
    name: "host_content_surface",
    duration_ms: elapsedMs(hostSurfaceStepStarted),
  });

  // #3266: hard effort-budget detection (advisory; bank-the-pass guidance).
  const effortBudgetStepStarted = performance.now();
  const effortBudget = resolveEffortBudget(options);
  lines.push(...effortBudget.lines);
  stepTimings.push({
    name: "effort_budget",
    duration_ms: elapsedMs(effortBudgetStepStarted),
  });

  const lifecycleVisibleStarted = performance.now();
  pushLifecycleVisibleAdvisory(lines, projectRoot, options, runGit);
  stepTimings.push({
    name: "lifecycle_visible",
    duration_ms: elapsedMs(lifecycleVisibleStarted),
  });

  if (!quickSteps.branch_policy) {
    const stepStarted = performance.now();
    const result = resolvePolicy(projectRoot);
    const message = disclosureLine(result);
    const ok = result.error === null || result.source === "default-fail-closed";
    lines.push(message);
    // Human merge gate disclosure (#1193) — surface when ON (or env bypass active).
    const humanMerge = resolveHumanMergePolicy(projectRoot);
    const humanMergeLine = humanMergeDisclosureLine(humanMerge);
    if (humanMergeLine !== null) {
      lines.push(humanMergeLine);
    }
    const durationMs = elapsedMs(stepStarted);
    quickSteps.branch_policy = ritualStep({
      ok,
      ts: instant,
      message,
      exitCode: ok ? 0 : 2,
      durationMs,
    });
    stepTimings.push({ name: "branch_policy", duration_ms: durationMs });
  } else {
    stepTimings.push({ name: "branch_policy", duration_ms: 0, skipped: true });
  }
  // Orientation is independent of branch_policy deferral (#4291 / Greptile).
  // #5375 Bound 1: branch_sync is an exclusive named phase (not folded).
  const branchSyncStarted = performance.now();
  const branchSync = defaultBranchSync(projectRoot, runGit);
  lines.push(branchSync.orientation);
  if (branchSync.warning) {
    lines.push(branchSync.warning);
  }
  // Standing disclosure is independent of branch_policy deferral (#3314 / Greptile).
  pushCoverageCheckResumeDisclosure(lines, projectRoot);
  pushExclusiveStep(stepTimings, "branch_sync", branchSyncStarted);

  // #3214 / #3156: verify_tools is mutation readiness — always run, even under
  // rapid/minimal. Dial skipFatPath only lightens *ceremony* (triage welcome,
  // optional network, staleness tickler), never readiness gates.
  // Persist outcome into quick_steps so ritual-state records failure (not only
  // process exit) — re-arm / later readers must not see a green cold start.
  {
    const stepStarted = performance.now();
    const verifyToolsFn =
      options.verifyTools ??
      ((output) => {
        const toolLines: string[] = [];
        const result = verifyRequiredTools({ outputFn: (line) => toolLines.push(line) });
        for (const line of toolLines) {
          output(line);
        }
        return { exitCode: result.exitCode };
      });
    const toolsOutcome = verifyToolsFn((line) => lines.push(line));
    const durationMs = elapsedMs(stepStarted);
    const toolsOk = toolsOutcome.exitCode === 0;
    const toolsMessage = toolsOk
      ? "verify:tools ok"
      : `verify:tools failed (exit ${toolsOutcome.exitCode}); session not ready.`;
    if (!toolsOk) {
      lines.push(`[deft session] ${toolsMessage}`);
    }
    // Record on quick_steps (durable ritual-state) in addition to step timings.
    quickSteps.verify_tools = ritualStep({
      ok: toolsOk,
      ts: instant,
      message: toolsMessage,
      exitCode: toolsOutcome.exitCode,
      command: ["verify:tools"],
      durationMs,
    });
    stepTimings.push({ name: "verify_tools", duration_ms: durationMs });
  }

  // #3282 / #3286: orientation compression — compose doctor + toolchain preflight
  // (+ agents:refresh / cache-fresh deposit-sha fast-paths) as inline sections with
  // per-section status lines. Composition of existing steps, not a new monolith.
  // Read-only posture never reaches here (#2176). Dual-path Later (`deft orient`)
  // remains open — see orientation bundle.later.
  let toolchainPreflightResult: ToolchainPreflightResult | null = null;
  let orientationBundle: OrientationBundle | null = null;
  {
    const stepStarted = performance.now();
    if (options.orientation === null) {
      // Explicit skip (tests): still honour legacy preflight-only path when set.
      if (options.toolchainPreflight === null) {
        stepTimings.push({ name: "orientation", duration_ms: 0, skipped: true });
        stepTimings.push({ name: "toolchain_preflight", duration_ms: 0, skipped: true });
      } else if (options.toolchainPreflight !== undefined) {
        toolchainPreflightResult = options.toolchainPreflight;
        lines.push(...toolchainPreflightResult.lines);
        stepTimings.push({
          name: "toolchain_preflight",
          duration_ms: elapsedMs(stepStarted),
        });
      } else {
        stepTimings.push({ name: "orientation", duration_ms: 0, skipped: true });
      }
    } else if (options.orientation !== undefined) {
      orientationBundle = options.orientation;
      toolchainPreflightResult = orientationBundle.preflight;
      lines.push(...orientationBundle.lines);
      for (const section of orientationBundle.sections) {
        // #5375 Bound 1: section leaves carry parent so honesty sum is exclusive.
        stepTimings.push({
          name: section.name,
          duration_ms: section.durationMs,
          parent: "orientation",
          ...(section.status === "skipped" ? { skipped: true } : {}),
        });
        // Record gated ritual steps so verify:session-ritual can skip re-runs.
        // Do not overwrite explicit --defer (deferred_reason) records.
        if (
          (section.name === "doctor" || section.name === "cache_fresh") &&
          !gatedSteps[section.name]?.deferred_reason
        ) {
          gatedSteps[section.name] = ritualStep({
            ok: section.ok,
            ts: instant,
            message: section.lines[0] ?? section.status,
            exitCode: section.exitCode,
            durationMs: section.durationMs,
            command: section.name === "doctor" ? ["doctor"] : ["verify:cache-fresh"],
          });
        }
      }
      stepTimings.push({ name: "orientation", duration_ms: elapsedMs(stepStarted) });
    } else {
      try {
        // Skip composed doctor/cache_fresh work when those gated steps are deferred.
        const doctorDeferred = Boolean(gatedSteps.doctor?.deferred_reason);
        const cacheDeferred = Boolean(gatedSteps.cache_fresh?.deferred_reason);
        orientationBundle = runOrientationCompression({
          projectRoot,
          frameworkRoot: options.frameworkRoot ?? projectRoot,
          compact: options.compact,
          env: options.env,
          now: instant,
          toolchainPreflight: options.toolchainPreflight,
          toolchainPreflightOptions: options.toolchainPreflightOptions,
          includeDoctor: !doctorDeferred,
          includeCacheFresh: !cacheDeferred,
          ...options.orientationOptions,
        });
        toolchainPreflightResult = orientationBundle.preflight;
        lines.push(...orientationBundle.lines);
        for (const section of orientationBundle.sections) {
          stepTimings.push({
            name: section.name,
            duration_ms: section.durationMs,
            parent: "orientation",
            ...(section.status === "skipped" ? { skipped: true } : {}),
          });
          if (
            (section.name === "doctor" || section.name === "cache_fresh") &&
            !gatedSteps[section.name]?.deferred_reason
          ) {
            gatedSteps[section.name] = ritualStep({
              ok: section.ok,
              ts: instant,
              message: section.lines[0] ?? section.status,
              exitCode: section.exitCode,
              durationMs: section.durationMs,
              command: section.name === "doctor" ? ["doctor"] : ["verify:cache-fresh"],
            });
          }
        }
        stepTimings.push({ name: "orientation", duration_ms: elapsedMs(stepStarted) });
      } catch {
        // fail-open: orientation composition must not abort session:start —
        // fall back to preflight-only (#3282).
        try {
          if (options.toolchainPreflight !== null) {
            toolchainPreflightResult =
              options.toolchainPreflight ??
              runToolchainPreflight({
                projectRoot,
                frameworkRoot: options.frameworkRoot ?? projectRoot,
                ...options.toolchainPreflightOptions,
              });
            lines.push(...toolchainPreflightResult.lines);
          }
        } catch {
          // ignore
        }
        stepTimings.push({ name: "orientation", duration_ms: elapsedMs(stepStarted) });
      }
    }
  }

  // #3214: rapid/minimal skip informational cold-path ceremony only.
  if (!quickSteps.triage_welcome && !skipFatPath) {
    const stepStarted = performance.now();
    const captured: string[] = [];
    const triageCommand = ["triage_welcome.run_default_mode", "--project-root", projectRoot];
    try {
      const runWelcome =
        options.runTriageWelcome ??
        ((root, welcomeOpts) => {
          const outcome = runDefaultMode(root, {
            output: welcomeOpts.output,
            writeHistory: welcomeOpts.writeHistory,
            now: welcomeOpts.now,
            // #2991: default hot path skips ensureTriageCacheHydrated / maybeSelfHealCache.
            selfHealFn: allowOptionalNetwork
              ? undefined
              : () => {
                  /* no network cache work on hot path */
                },
          });
          return { exitCode: outcome.exitCode };
        });
      const outcome = runWelcome(projectRoot, {
        writeHistory: options.writeHistory !== false,
        now: instant,
        output: (line) => captured.push(line),
      });
      const ok = outcome.exitCode === 0;
      const message = captured.join("\n").trim() || "triage welcome completed";
      const durationMs = elapsedMs(stepStarted);
      quickSteps.triage_welcome = ritualStep({
        ok,
        ts: instant,
        message,
        exitCode: outcome.exitCode,
        command: triageCommand,
        durationMs,
      });
      stepTimings.push({ name: "triage_welcome", duration_ms: durationMs });
      lines.push(...captured);
    } catch (exc) {
      const message = `triage welcome failed: ${String(exc)}`;
      const durationMs = elapsedMs(stepStarted);
      quickSteps.triage_welcome = ritualStep({
        ok: false,
        ts: instant,
        message,
        exitCode: 2,
        command: triageCommand,
        durationMs,
      });
      stepTimings.push({ name: "triage_welcome", duration_ms: durationMs });
      lines.push(message);
    }
  } else {
    stepTimings.push({ name: "triage_welcome", duration_ms: 0, skipped: true });
  }

  // #2991: npm release probe is optional network — off by default so ritual write is not blocked.
  // #3214: also skipped under rapid/minimal dial (lifecycleWrites light/minimal).
  if (allowOptionalNetwork && !skipFatPath) {
    const stepStarted = performance.now();
    try {
      const releaseAvailability = (
        options.probeReleaseAvailability ?? probeSessionReleaseAvailability
      )(projectRoot, { now: instant });
      lines.push(...releaseAvailability.lines);
    } catch {
      // Release availability is a best-effort operator advisory, never a session blocker.
    }
    stepTimings.push({ name: "release_probe", duration_ms: elapsedMs(stepStarted) });
  } else {
    stepTimings.push({ name: "release_probe", duration_ms: 0, skipped: true });
    if (!skipFatPath) {
      lines.push(OPTIONAL_NETWORK_SKIPPED_MESSAGE);
    }
  }

  // #5375 Bound 1: name previously unlabeled mid-ceremony phases.
  const stalenessStarted = performance.now();
  if (!skipFatPath) {
    try {
      const tickler = (options.runStalenessTickler ?? maybeRunStalenessTickler)(projectRoot, {
        now: instant,
      });
      lines.push(...tickler.lines);
    } catch {
      // Staleness tickler is best-effort and must never block session start.
    }
    pushExclusiveStep(stepTimings, "staleness_tickler", stalenessStarted);
  } else {
    pushExclusiveStep(stepTimings, "staleness_tickler", stalenessStarted, {
      skipped: true,
      skip_reason: "skipFatPath",
    });
  }

  if (!runningInsideDeftRepo(projectRoot) && shouldEmitMigrateNudge(projectRoot)) {
    lines.push(MIGRATE_COMPLETION_NUDGE);
  }

  const valueReadbackStarted = performance.now();
  try {
    emitSessionValueReadback(projectRoot, {
      output: (line) => lines.push(line),
      writeHistory: options.writeHistory !== false,
    });
  } catch {
    // observability only — session start must not abort on transient readback I/O
  }
  pushExclusiveStep(stepTimings, "value_readback", valueReadbackStarted);

  const evalReadbackStarted = performance.now();
  try {
    emitSessionEvalReadback(projectRoot, {
      output: (line) => lines.push(line),
      writeHistory: options.writeHistory !== false,
    });
  } catch {
    // observability only — session start must not abort on transient eval readback I/O
  }
  pushExclusiveStep(stepTimings, "eval_readback", evalReadbackStarted);

  const consentStarted = performance.now();
  const consentPrompt = maybeFormatProductSignalConsentPrompt({ projectRoot });
  if (consentPrompt.length > 0) {
    lines.push(consentPrompt.trimEnd());
  }
  pushExclusiveStep(stepTimings, "product_signal_consent", consentStarted);

  // #4919 / #5375 Bound 5: finalize-owed is a named exclusive step.
  // Inventory always runs (#5171). Owed rows are reported, not refused (#6409);
  // `blocks` is only the repository-not-resolved case.
  const finalizeStarted = performance.now();
  const owedGate = evaluateFinalizeOwedSessionGate(projectRoot, options);
  pushExclusiveStep(stepTimings, "finalize_owed", finalizeStarted, {
    deferred_decision: owedGate.deferred,
    skip_reason: owedGate.deferReason,
  });
  lines.push(...owedGate.lines);
  if (owedGate.blocks) {
    emitSessionStartProcessCost(
      {
        ceremonyTier: COLD_CEREMONY_TIER,
        durationMs: elapsedMs(overallStarted),
        exitCode: 1,
        ready: false,
        optionalNetwork: allowOptionalNetwork,
        steps: asProcessCostSteps(stepTimings),
      },
      { projectRoot },
    );
    return returnAfterUnalignedAcquisition(projectRoot, options, acquired, {
      code: 1,
      payload: {
        ready: false,
        exit_code: 1,
        posture: MUTATION_POSTURE,
        ceremony_tier: COLD_CEREMONY_TIER,
        environment: environmentContextToDict(environment),
        finalize_owed_blocked: true,
        message: "finalize owed blocks mutation",
        steps: stepTimings,
        duration_ms: elapsedMs(overallStarted),
      },
      lines,
    });
  }

  const writeStarted = performance.now();
  const coldSessionId = persistedOccupancy.sessionId;
  lines.push(persistedOccupancy.message);
  pushWorkClaimScan(lines, projectRoot, options);
  const lostCold = refuseRitualWriteIfOccupancyLost(
    projectRoot,
    options,
    coldSessionId,
    instant,
    acquired,
    persistedOccupancy,
    environment,
    {
      ceremonyTier: COLD_CEREMONY_TIER,
      overallStarted,
      stepTimings,
      allowOptionalNetwork,
      lines,
    },
  );
  if (lostCold !== null) return lostCold;
  const dialDict = {
    ...ceremonyDialToDict(ceremonyDialSelection),
    start_tier: ceremonyDialSelection.depth,
    start_tier_provenance: startTierProvenance,
    provisional: {
      taskSize: provisionalDial.taskSize,
      modelTier: provisionalDial.modelTier,
      projectShape: provisionalDial.projectShape,
      reasons: [...provisionalDial.reasons],
    },
    consumer_evidence: ceremonyDialEvidenceToDict(consumerDialEvidence),
  };
  const preflightDict =
    toolchainPreflightResult !== null ? toolchainPreflightToDict(toolchainPreflightResult) : null;
  const payload: Record<string, unknown> = {
    ...newRitualStatePayload({
      sessionId: coldSessionId,
      gitHead: gitHeadValue,
      worktreePath: worktreePath(projectRoot, runGit),
      startedAt: instant,
      quickSteps,
      gatedSteps,
    }),
    // #3214: record dial choice on ritual-state for audit / later re-arm context.
    ceremony_dial: dialDict,
    // #3282: durable preflight snapshot for harness / later check degraded mode.
    ...(preflightDict !== null ? { toolchain_preflight: preflightDict } : {}),
    ...(owedGate.deferReason !== null
      ? {
          finalize_owed: ritualStep({
            ok: true,
            deferredReason: owedGate.deferReason,
            message: `finalize owed deferred: ${owedGate.deferReason}`,
          }),
        }
      : {}),
  };
  // Capture prior ritual before writeRitualState clears compact_resume_at (#3921).
  const [priorRitual] = readRitualState(projectRoot);
  let statePath: string;
  try {
    statePath = (options.writeRitualState ?? writeRitualState)(projectRoot, payload);
  } catch (cause) {
    // #2994: still record failed attempt when ritual-state write throws.
    stepTimings.push({ name: "ritual_write", duration_ms: elapsedMs(writeStarted) });
    emitSessionStartProcessCost(
      {
        ceremonyTier: COLD_CEREMONY_TIER,
        durationMs: elapsedMs(overallStarted),
        exitCode: 2,
        ready: false,
        optionalNetwork: allowOptionalNetwork,
        steps: asProcessCostSteps(stepTimings),
      },
      { projectRoot },
    );
    throw ritualPersistenceTransitionError(cause, coldSessionId);
  }
  stepTimings.push({ name: "ritual_write", duration_ms: elapsedMs(writeStarted) });

  const failed = Object.entries(quickSteps)
    .filter(([, step]) => !step.ok && !step.deferred_reason)
    .map(([name]) => name);
  // verify_tools is recorded on quick_steps; failure makes ready=false.
  // #3282: toolchain preflight degraded mode does NOT flip ready=false by itself —
  // agents still proceed with a named skip report at check time.
  let code = failed.length > 0 ? 1 : 0;
  if (code === 0) {
    // Clear only after mutation readiness. A failed upgrade must not revoke
    // the occupant's live requirements overlay. A failed clear must not
    // report ready while the overlay remains.
    const overlayErr = clearRequirementsOverlayAfterReady(projectRoot, options);
    if (overlayErr !== null) {
      code = 2;
      lines.push(overlayErr);
    }
  }

  // #3282 / #3286: event-driven run-summary (dial + preflight + orientation call
  // count for dual-path Later graduation trigger) — fail-open, silent when unset.
  // #5375 Bound 1/2: keep run_summary inside the measurement wall.
  const runSummaryStarted = performance.now();
  if (options.emitRunSummary !== false) {
    try {
      const emitter = new RunSummaryEmitter({
        projectRoot,
        sessionId: coldSessionId,
        env: options.env,
      });
      emitter.emitSessionStart({
        trigger: resolveSessionStartTrigger({
          occupancyAction: persistedOccupancy.action,
          priorRitual,
          sessionId: coldSessionId,
        }),
        ceremony_dial: dialDict,
        preflight: preflightDict ?? undefined,
        ceremony_tier: COLD_CEREMONY_TIER,
        ready: code === 0,
        exit_code: code,
        ...(orientationBundle !== null
          ? {
              orientation_call_count: orientationBundle.orientationCallCount,
              orientation_compact: orientationBundle.compact,
              deposit_sha: orientationBundle.depositSha,
              orientation_later_status: orientationBundle.later.status,
              orientation_sections: orientationBundle.sections.map((s) => ({
                name: s.name,
                status: s.status,
                ok: s.ok,
                sha_match: s.shaMatch,
              })),
            }
          : {}),
      });
      // #3399 / #3928: one sourced denominator per session_id at session start.
      // Prefer DEFT_TOTAL_TOOL_TURNS (harness_actual), then DEFT_MAX_TURNS /
      // host maxTurns (host_planned). Unset → no event; share is unevaluable.
      emitter.emitSessionToolTurnDenominator(effortBudget.budget.maxTurns);
      // #3319: evaluate escalate-on-evidence only when #3274 is live. A pin
      // emits nothing so never-evaluated stays distinguishable from declined.
      if (!isCeremonyStartTierPinned(startTierProvenance)) {
        emitCeremonyDialEscalationEvaluation({
          projectRoot,
          sessionId: coldSessionId,
          env: options.env,
          evaluation: evaluateSessionStartCeremonyDialEscalation({
            selection: ceremonyDialSelection,
          }),
        });
      }
    } catch {
      // fail-open
    }
    pushExclusiveStep(stepTimings, "run_summary", runSummaryStarted);
  } else {
    pushExclusiveStep(stepTimings, "run_summary", runSummaryStarted, {
      skipped: true,
      skip_reason: "disabled",
    });
  }

  // #3117: bind live deposit generation when payload surfaces load (cold path).
  const freshnessStarted = performance.now();
  let freshnessBind: Record<string, unknown> | null = null;
  try {
    const bound = bindSessionGeneration(projectRoot, {
      sessionId: coldSessionId,
      nowIso: timestampIso(instant),
      payloadLoaded: true,
    });
    freshnessBind = {
      bound_generation: bound.bound.boundGeneration,
      live_generation: bound.live.generation,
      content_version: bound.live.contentVersion,
      path: bound.path,
    };
    lines.push(
      `[deft freshness] bound generation ${bound.bound.boundGeneration} ` +
        `(live deposit v${bound.live.contentVersion})`,
    );
    lines.push(
      `[deft freshness] set DEFT_SESSION_ID=${coldSessionId} for bare freshness:report/bind ` +
        `(or pass --session-id; required for multi-agent trusted readiness)`,
    );
  } catch {
    const live = readLiveGeneration(projectRoot);
    if (live !== null) {
      lines.push(
        `[deft freshness] live generation ${live.generation} present; session bind deferred ` +
          `(run \`deft freshness:bind\` after loading payload surfaces)`,
      );
    }
  }
  pushExclusiveStep(stepTimings, "freshness_bind", freshnessStarted);

  // #5375 Bound 2: close measurement interval at the last statement before emit.
  // Intentional exclusions (prelude before overallStarted): env detect, kill-switch,
  // opt-out, occupancy claim mint, and external CLI/process boot
  // (exclusion_token: pre_overall_started_prelude).
  const totalMs = elapsedMs(overallStarted);
  const processSteps = asProcessCostSteps(stepTimings);

  const resultPayload = {
    ready: code === 0,
    exit_code: code,
    posture: MUTATION_POSTURE,
    ceremony_tier: COLD_CEREMONY_TIER,
    ceremony_dial: dialDict,
    // #6409: rows with `blocks` true, reported (not refused).
    finalize_owed_count: owedGate.owedCount,
    ...(preflightDict !== null ? { toolchain_preflight: preflightDict } : {}),
    ...(orientationBundle !== null
      ? {
          orientation: {
            deposit_sha: orientationBundle.depositSha,
            compact: orientationBundle.compact,
            call_count: orientationBundle.orientationCallCount,
            later: orientationBundle.later,
            sections: orientationBundle.sections.map((s) => ({
              name: s.name,
              status: s.status,
              ok: s.ok,
              sha_match: s.shaMatch,
              exit_code: s.exitCode,
            })),
          },
        }
      : {}),
    state_path: statePath,
    ...(freshnessBind ? { freshness: freshnessBind } : {}),
    // #4966: structured checkout fields for quiet-default go-signal (additive).
    session_ref: {
      branch: branchSync.head,
      head: gitHeadValue,
    },
    quick_steps: quickSteps,
    gated_steps: gatedSteps,
    steps: stepTimings,
    duration_ms: totalMs,
    optional_network: allowOptionalNetwork && !skipFatPath,
    user_md: {
      path: userMd.path,
      rung: userMd.rung,
      found: userMd.found,
      diagnostic: userMd.diagnostic,
    },
    environment: environmentContextToDict(environment),
    wsl_ownership_guard: ownershipGuardToDict(ownershipVerdict),
    scm: scmReadinessToDict(scm),
    host_content_surface: hostContentSurfaceToDict(hostSurface.report),
    effort_budget: effortBudgetToDict(effortBudget.budget),
    occupancy: occupancyReport(persistedOccupancy),
    message: code === 0 ? "session ritual recorded" : "session ritual failed",
  };
  // #2994: local process-cost event (best-effort; never blocks ceremony).
  emitSessionStartProcessCost(
    {
      ceremonyTier: COLD_CEREMONY_TIER,
      durationMs: totalMs,
      exitCode: code,
      ready: code === 0,
      optionalNetwork: allowOptionalNetwork,
      steps: processSteps,
    },
    { projectRoot },
  );
  // #3508 / #5375 Bound 3: exclusive phases + residual; compact must not hide large residual.
  const compact = resolveSessionCompact({ compact: options.compact, env: options.env });
  if (
    shouldEmitCeremonyCostLine({
      compact,
      durationMs: totalMs,
      steps: processSteps,
    })
  ) {
    lines.push(formatSessionStartCeremonyCostLine(COLD_CEREMONY_TIER, totalMs, processSteps));
  }
  return { code, payload: resultPayload, lines };
}

export { ritualStatePath };
