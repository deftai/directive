import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type AuthzDecision,
  type AuthzState,
  appendAuthzAudit,
  classifyHookAuthzOps,
  evaluateAuthzMutation,
  evidenceSatisfiesImplementationApproval,
  type HumanOriginGrant,
  hasKillSwitchShellWrite,
  isKillSwitchPlantPath,
  listActiveHumanGrants,
  loadAuthzStateResult,
  markGrantUsed,
  shouldConsumeSingleUseGrant,
  utcIso,
} from "../authz/index.js";
import { shellCommandHasPayloadRootProtectedDestAfterRealpath } from "../authz/protected-dest-realpath.js";
import { isChangelogEntryPath } from "../changelog/entry-path.js";
import { prepareGithubOnlyDest } from "../design-critique/run-posture.js";
import { runningInsideDeftRepo } from "../doctor/paths.js";
import {
  formatOperatorCommand,
  type OperatorStopInput,
  recordOperatorStop,
} from "../escalation/operator-stop.js";
import { assertWriteTargetSafe, ProjectionContainmentError } from "../fs/projection-containment.js";
import { checkCheapInSync } from "../install-health/cheap.js";
import type { CheapInSyncResult } from "../install-health/types.js";
import { hasArtifactSuffix } from "../layout/resolve.js";
import { matchAny } from "../orchestration/pathspec.js";
import {
  defaultKillAttestationDir,
  evaluateKillAttestation,
  type KillHostStatus,
} from "../orchestration/subagent-kill-attestation.js";
import {
  isEligibleContinueCheckpointTarget,
  payloadHasPaddedCheckpointPath,
} from "../policy/continue-checkpoint-path.js";
import {
  detectDeftDirectiveDisable,
  formatDeftDirectiveDisableMessage,
} from "../policy/deft-directive-disable.js";
import {
  type HookEnforcementResolved,
  resolveHookEnforcement,
} from "../policy/hook-enforcement.js";
import { evaluateIntentCeilingFromEnv, type IntentCeilingOp } from "../policy/intent-ceiling.js";
import {
  detectNoDeftDirective,
  NO_DEFT_DIRECTIVE_DISABLED_MESSAGE,
  NO_DEFT_DIRECTIVE_INCONSISTENT_MESSAGE,
} from "../policy/no-deft-directive.js";
import {
  classifyMcpTool,
  DEFAULT_RUNTIME_AUTHORITY_POLICY,
  evaluateRuntimeAuthorityDirectWrite,
  evaluateRuntimeAuthorityPath,
  evaluateRuntimeAuthorityShellOp,
  listShellOps,
  loadRuntimeAuthorityFromProject,
  type RuntimeAuthorityPolicy,
  type RuntimeAuthorityShellOp,
} from "../policy/runtime-authority.js";
import {
  formatStoryWriteFenceBaseNote,
  hasPositiveGoverningStoryAllow,
  isStoryWriteFenceUnreadable,
  loadStoryWriteFenceFromMergeBase,
  resolveWriteFence,
  type StoryWriteFenceView,
} from "../policy/write-fence.js";
import { resolveStoryWriteAllow } from "../policy/write-fence-budget.js";
import type { RunGhFn } from "../pr-merge-readiness/types.js";
import { evaluateReleaseBumpAdmission } from "../release-bump/admission.js";
import { HOOK_COMPACT_HEAL_TRIGGER } from "../run-summary/types.js";
import { SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE } from "../scope/transition-hint.js";
import {
  appendSoftAgentsRebindToMessage,
  decisionCarriesSoftAgentsRebind,
  formatSoftAgentsRebindChecklist,
} from "../session/compact-ritual.js";
import {
  defaultGitRunner,
  detectBranch,
  existingAncestorDir,
  type GitRunner,
  gitCommonDir,
  memoizeGitRunner,
  samePathIdentity,
  worktreePathOrNull,
} from "../session/git.js";
import { isLinkedWorktreePath } from "../session/main-worktree.js";
import {
  type ApplyingHostTransport,
  evaluateApplyingHostLifecycleAdmission,
  evaluateOccupancyCeremonyEligibility,
  evaluateOccupancyWriteGate,
  formatOccupancyLeaseViewNote,
  liveOccupant,
  occupancyPath,
  publishApplyingHost,
  publishApplyingHostFromCanonicalSessionId,
  releaseOwnedOccupancyOnSessionEnd,
  resolveOccupancyLeaseRoot,
  type SessionEndReleaseResult,
} from "../session/occupancy.js";
import {
  fillRecoveryCommandSessionId,
  occupancyAwareDenialMessage,
} from "../session/occupancy-recovery.js";
import {
  ENV_SESSION_POSTURE,
  isRequirementsPosture,
  overlayTrustedSessionPosture,
  parseSessionPostureToken,
  REQUIREMENTS_DEFAULT_ALLOW_PATHS,
  REQUIREMENTS_DEFAULT_DENY_PATHS,
  REQUIREMENTS_UPGRADE_PATH,
} from "../session/posture.js";
import { emitSessionRitualBlockedProcessCost } from "../session/process-cost.js";
import { markRitualStaleAfterCompact } from "../session/ritual-sentinel.js";
import { formatSessionStartRecoveryCommand } from "../session/session-start.js";
import { runSessionStartHookWrite } from "../session/session-start-hook.js";
import {
  AGY_HELPER_DESTINATION_KIND,
  allocatedWorktreeMatches,
  applyCursorNurseryOccupancy,
  consultImplementSpawnOccupancy,
  GROK_CRITIC_SPAWN_NOT_READY_RECOVERY,
  mintImplementSpawnReservation,
  persistSpawnReservation,
  releaseLeftoverSpawnReservation,
  rerootMissingDestImperative,
  type SpawnOccupancyConsultAllow,
} from "../session/spawn-occupancy.js";
import {
  type MatchSpawnSeatResult,
  matchSpawnSeat,
  pathIsInsideSpawnSeatStore,
} from "../session/spawn-seat.js";
import {
  type DetectWorkSelection,
  healCompactMarkForOwnerWrite,
  inspectSessionRitual,
  type RitualRunner,
  type VerifyResult,
  verifySessionRitual,
  WRITE_GATED_REQUIRED_STEPS,
  writeGateRitualOptions,
} from "../session/verify-session-ritual.js";
import { hasUnclaimedAdmittedStory } from "../swarm/agy-helper-record.js";
import {
  countModelFlagsInLauncherArgv,
  evaluateSpawnRoutingHonor,
  extractModelFromLauncherArgv,
  extractRequestedModelFromPayload,
  extractStructuralWorkerRole,
  type RoutingHonorSurface,
  type RoutingSpawnClass,
} from "../swarm/routing-honor.js";
import type { ReadWorkerAuthAssignmentResult } from "../swarm/worker-auth-assignment.js";
import {
  type AgyHelperRecognised,
  type AgyHelperSpawnAdmissionInput,
  type AgyHelperState,
  agyHelperFenceDenialMessage,
  evaluateAgyHelperFence,
  evaluateAgyHelperSpawnAdmission,
  readAgyHelperState,
} from "./classify/agy-helper-fences.js";
import {
  agyHelperDirDenial,
  agyToolIsGated,
  readAgyHelperShape,
} from "./classify/agy-helper-shape.js";
import {
  agyNativeSpawnAdvisoryMessage,
  isAgyHelperSpawnPair,
  isAgyResearchSubagent,
  isAgyUnsupportedSpawnTool,
  normalizeAgyHookPayload,
  renderAgyHostDecision,
} from "./classify/agy-wire.js";
import {
  formatLauncherCorrectLifecycleRecovery,
  UNRESOLVED_HOST_OWNER,
  uninspectableLifecycleDenyMessage,
} from "./classify/host-session-identity.js";
import {
  applyPatchHarvestedInputUnclassified,
  fieldString,
  firstString,
  type HookPayloadContext,
  hintUninspectableLifecycleCommand,
  hookApplyPatchBodyPaths,
  hookApplyPatchBodyText,
  hookMcpArgsText,
  hookMutationTargetPaths,
  hookShellCommand,
  hookToolName,
  hookWriteTargetPath,
  hostIdentityFallsBackToExplicitOwner,
  inspectExactLifecycleCommand,
  inspectHintedLifecycleSessionId,
  landProcessOnlyFlagOnToolInput,
  missingToolNameMessage,
  normalizeMutationTargetPaths,
  record,
  resolveHookHostIdentity,
  rewriteExactLifecycleCommand,
  toolInputRecord,
} from "./classify/index.js";
import { GROK_SPAWN_WRITING_SKIP_CLASS_FIELD, PROCESS_ONLY_FLAG_KEYS } from "./classify/payload.js";
import { normalizePiHookPayload, renderPiHostDecision } from "./classify/pi-wire.js";
import {
  COMMIT_TARGET_ACCEPTED_FORMS,
  findGitCommitIndexMutatingWord,
  resolveCommitTarget,
} from "./commit-target.js";
import {
  type CursorPlanChoiceDeps,
  defaultCursorPlanChoiceDeps,
  isCursorPlanChoiceManagedPath,
  storeDenyMessage,
} from "./cursor-plan-choice/index.js";
import {
  classifyGitDestructive,
  classifyProductDestForms,
  type GitDestructiveForm,
  payloadWithInjectedWriteTarget,
} from "./dest-form.js";
import {
  type BlobReader,
  type DirectiveOnlyPartition,
  formatDirectiveOnlyRefusalNote,
  type HeadTreeReader,
  normalizeStagedPath,
  partitionDirectiveOnlyEntries,
} from "./directive-only-drop.js";
import {
  decidePlanChoiceWithHatch,
  decideQuestionHatchGate,
  decideQuestionHatchPauseGate,
  decideSpendRecommendGate,
} from "./dispatcher-plan-choice.js";
import { appendGitDestructiveRecord, GIT_DESTRUCTIVE_LOG_ENV } from "./git-destructive-log.js";
import { HOOK_HOSTS, type HookHost } from "./hook-hosts.js";
import { classifyLauncherFamilyArgv, type LauncherArgvClass } from "./launcher-argv.js";
import { excuseMergeArrivals } from "./merge-commit-excuse.js";
import {
  createMergeGateSignal,
  type MergeGateSignal,
  mergeGateWarningLine,
  withMergeGateWarnings,
} from "./merge-gate-signal.js";
import {
  agyConversationSeam,
  classifyOutsideEveryCheckoutTargets,
  OUTSIDE_EVERY_CHECKOUT_AGENT_MEMORY_READY_CODE,
  OUTSIDE_EVERY_CHECKOUT_READY_CODE,
  type OutsideEveryCheckoutSeams,
  targetsKeepOriginalSpelling,
} from "./outside-every-checkout.js";
import {
  isLexicalOutsideProjectRoot,
  isOutsideProjectRootWrite,
  win32PhysicalRelative,
} from "./outside-project-root.js";
import {
  type OwnerLivenessInput,
  type OwnerLivenessOutcome,
  restampOwnerLivenessOnHookEvent,
} from "./owner-liveness.js";
import {
  classifyPlanningPublicationSet,
  type ListStagedIndexEntriesResult,
  listStagedIndexEntries,
  readStagedBlob,
  type StagedIndexEntry,
  stagedRelPathsFromEntries,
} from "./planning-publication.js";
import {
  appliesGrokSpawnDestContract,
  isAssistPosture,
  isEphemeralSpawn,
  isExploreSpawn,
  isGrokSpawnToolName,
  isProcessOnlyCriticSpawn,
  isReadOnlyHookContext,
  processOnlyCriticRequiresDest,
  SPAWN_CLASS_RECOVERY,
  SPAWN_READ_ONLY_RECOVERY,
} from "./readonly.js";
import {
  ACTIVE_SCOPE_PIN_ENV,
  type ActiveScopeInspection,
  formatPositiveGoverningAllowDeny,
  type InspectActiveScopeOptions,
  inPrCompletionScopeMessage,
  inspectActiveScope,
  resolveWorktreeStoryBinding,
  type WorktreeStoryBinding,
} from "./scope.js";
import {
  classifyShellWriteTargets,
  isInRepoShellWritePath,
  isKillSwitchShellWriteBasename,
} from "./shell-write-targets.js";
import {
  effectiveHookArgumentView,
  effectiveHookToolName,
  expectsLocalMutationDest,
  isApplyPatchTool,
  isDirectWriteTool,
  isKillTool,
  isMcpProxyWrapper,
  isMcpTool,
  isMcpWriteShaped,
  isShellTool,
  isSpawnTool,
  proxyWrapperCommandsDisagree,
} from "./tools.js";

// Pure parse/classify helpers are defined in ./classify/ and re-exported from
// ./index.ts (#2950). Dispatcher is orchestration: classify → policy → decision.

export {
  ASSIST_SESSION_POSTURE_ENV,
  appliesGrokSpawnDestContract,
  hookReadOnlyFromPayload,
  isAssistPosture,
  isEphemeralSpawn,
  isExploreSpawn,
  isGrokHookProcess,
  isGrokSpawnToolName,
  isProcessOnlyCriticSpawn,
  isReadOnlyHookContext,
} from "./readonly.js";
export {
  DIRECT_WRITE_HOOK_MATCHER,
  DIRECT_WRITE_TOOL_NAMES,
  effectiveHookArgumentView,
  effectiveHookToolName,
  expectsLocalMutationDest,
  GROK_MUTATION_TOOL_CATALOG,
  GROK_NON_MUTATION_TOOLS,
  HOST_TOOL_SURFACE_AUDIT,
  type HostMutationToolCatalog,
  type HostToolSurfaceAudit,
  isApplyPatchTool,
  isDirectWriteTool,
  isKillTool,
  isMcpProxyWrapper,
  isMcpTool,
  isMcpWriteShaped,
  isShellTool,
  isSpawnTool,
  KILL_HOOK_MATCHER,
  KILL_TOOL_NAMES,
  MCP_HOOK_MATCHER,
  MCP_PUSH_MERGE_BARE_NAMES,
  matcherHasLiteralToken,
  READ_ONLY_HOOK_ENV,
  SHELL_HOOK_MATCHER,
  SHELL_TOOL_NAMES,
  SPAWN_HOOK_MATCHER,
  SPAWN_TOOL_NAMES,
} from "./tools.js";

// Leaf module so the dispatcher's own imports can name the hosts (#5771).
export { HOOK_HOSTS, type HookHost };

export const HOOK_EVENTS = [
  "session.start",
  "session.compact",
  "session.end",
  "tool.before",
  "prompt.submit",
  "agent.response",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** Hosts that receive compact/resume hook deposits via init/update (#2113). */
export const COMPACT_HOOK_HOSTS = ["claude", "grok", "cursor"] as const;
export type CompactHookHost = (typeof COMPACT_HOOK_HOSTS)[number];

/** Hosts without a native compact hook surface — deposit skips cleanly (#2113). */
export const COMPACT_HOOK_SKIP_HOSTS = ["codex"] as const;

/**
 * Hosts that receive a session-end hook deposit (#6274). Claude Code only in
 * this cut: a conservative initial scope, not evidence other hosts lack it.
 */
export const SESSION_END_HOOK_HOSTS = ["claude"] as const;
export type SessionEndHookHost = (typeof SESSION_END_HOOK_HOSTS)[number];

/** Hosts that get no session-end deposit in this cut (#6274). */
export const SESSION_END_HOOK_SKIP_HOSTS = ["grok", "cursor", "codex"] as const;

export type HookVerdict = "allow" | "deny";
export type HookDecisionCode =
  | "session-start"
  | "session-start-disabled"
  | "session-start-degraded"
  /** Enforcement skipped: root `.deft-directive-disable` test kill-switch (#3039). */
  | "directive-disabled"
  | "session-compact-rearm"
  | "session-compact-rearm-degraded"
  | "session-compact-noop"
  /** session.end never routes through decideHook; runSessionEndHook owns it (#6274). */
  | "session-end-noop"
  | "not-direct-write"
  | "invalid-input"
  /**
   * Hook installation identity fail-closed (AC9.4 / AC9.5 / AC14.8): payload root
   * ≠ launching checkout, or pin≠installed. No policy / no automatic setup.
   */
  | "installation-identity-deny"
  /** Host closed stdin with zero bytes — integration failure, not a policy gate (#2864). */
  | "stdin-empty"
  | "ritual-not-ready"
  /** Product-path write while another live session occupies this worktree (#3433). */
  | "occupancy-occupied"
  /** A supported host omitted or malformed its cooperative payload owner (#3611). */
  | "occupancy-identity-unavailable"
  /** Host payload identity conflicts with explicit/environment identity (#3611). */
  | "occupancy-identity-conflict"
  /** Live lease and exact verified ritual state name different owners (#3611). */
  | "occupancy-ritual-mismatch"
  /** Write target resolved to a Git repository that does not share git-common-dir (#3794). */
  | "foreign-repository-deny"
  | "scope-not-ready"
  | "write-propose-ready"
  /** Completed-record correction under the proposed/ all-targets exemption (#4422). */
  | "write-completed-ready"
  /** Write whose every target is an eligible continue checkpoint path (#6914). */
  | "write-checkpoint-ready"
  /** Allowlisted assist/scratch write without active xBRIEF (#1802). */
  | "write-assist-scratch-ready"
  /** Direct write whose every target is outside every checkout (#6376). */
  | "write-outside-every-checkout-ready"
  | "write-outside-every-checkout-agent-memory-ready"
  /** Tracked docs/specs after occupancy under requirements posture (#4444). */
  | "write-requirements-ready"
  | "write-requirements-out-of-class"
  | "unknown-session-posture"
  | "write-ready"
  | "read-only-deny"
  | "spawn-explore-ready"
  /** Non-lifecycle assist/docs spawn allowed without active xBRIEF (#3080). */
  | "spawn-ephemeral-ready"
  /** Process-only critic/review-monitor/validation spawn (`plan` or `process_only`) skips dest occupancy. */
  | "spawn-process-only-ready"
  | "spawn-ready"
  | "spawn-not-ready"
  | "runtime-policy-deny-path"
  | "runtime-policy-deny-scope"
  /** Direct write/edit targeting Directive's managed `.pi/` hook deposit (#7772). */
  | "pi-hook-self-protect-denied"
  /** Shell/MCP classifiable push/merge allowed under runtimeAuthority (#2711). */
  | "shell-op-ready"
  /** Shell/MCP tool seen but command/tool not classifiable as push/merge — fail open (#2711). */
  | "shell-op-unclassifiable"
  /** UAT lease / human-origin grant denial (#2944). */
  | "authz-uat-deny"
  | "authz-grant-missing"
  | "authz-grant-origin-reject"
  | "authz-grant-scope-deny"
  | "authz-grant-expired"
  | "authz-grant-revoked"
  | "authz-grant-single-use-spent"
  /** Slash-command intent ceiling denial (#1193). */
  | "intent-ceiling-deny"
  /** Tree-wide destructive git aimed at this checkout (#3917). */
  | "git-destructive-deny"
  /** Tree-wide destructive git aimed at an absolute out-of-root fixture. Tracking #3917. */
  | "git-destructive-fixture"
  /** Shell git commit staged paths outside governing file_scope (#5656 limb 3). */
  | "prospective-scope-cover-deny"
  | "plan-choice-allow-non-plan"
  | "plan-choice-question"
  | "plan-choice-selected-receipt"
  | "plan-choice-idempotent-receipt"
  | "plan-choice-discuss"
  | "plan-choice-back"
  | "plan-choice-handoff-required"
  | "plan-choice-allow-host-only"
  | "plan-choice-allow-interview"
  | "plan-choice-allow-followup"
  | "plan-choice-unsupported-surface"
  | "plan-choice-identity-invalid"
  | "plan-choice-malformed"
  | "plan-choice-unknown-mode"
  | "plan-choice-storage-failure"
  | "plan-choice-lock-busy"
  | "plan-choice-lock-ambiguous"
  | "plan-choice-ack-observed"
  | "plan-choice-ack-ignored"
  | "plan-choice-opt-out"
  | "plan-choice-store-deny"
  /** Structured-question hatch present (#5373). */
  | "question-hatch-ready"
  /** Structured-question missing Discuss then Back (#5373). */
  | "question-hatch-missing"
  /** Structured-question hatch present but wrong order/label (#5373). */
  | "question-hatch-order"
  /** Discuss-pause latch blocking tools until explicit resume (#5373). */
  | "question-hatch-pause-active"
  | "question-hatch-pause-storage-failure"
  | "question-hatch-pause-lock-busy"
  | "question-hatch-pause-resumed"
  /** Arc in-flight without spend-recommend — deny structured asks (#5466). */
  | "spend-recommend-required"
  /** Still-running / status-unknown host kill without green attestation (#5281). */
  | "kill-attestation-deny"
  /** Green pre-cancel or equivalent kill attestation allowed host kill (#5281). */
  | "kill-attestation-ready"
  /** Explicit force + non-empty printed reason allowed host kill (#5281). */
  | "kill-force-ready"
  /** Host task status terminal — kill allowed without attestation (#5281). */
  | "kill-terminal-ready";

export interface HookDecision {
  readonly verdict: HookVerdict;
  readonly code: HookDecisionCode;
  readonly event: HookEvent;
  readonly host: HookHost;
  readonly toolName: string | null;
  readonly projectRoot: string;
  readonly message: string;
  readonly scopePath: string | null;
  /** Complete host tool input replacement for an exact lifecycle command (#3611). */
  readonly updatedInput?: Readonly<Record<string, unknown>>;
  /** Active human-origin grant id that admitted an agent-memory write (#6413 / #7431). */
  readonly grantId?: string;
  /** Admitted host-owned location (`memory` or `notes`) when `grantId` applies (#7431). */
  readonly location?: "memory" | "notes";
}

/**
 * Cursor Task dest-missing recovery (#4321 / #4362). Dest-placing is payload-root
 * (host-cursor.md Step 2e). Do not advertise Task dest keys: that route is
 * forbidden. Overlay also strips rerootMissingDestImperative for this host/tool.
 * Parent continues first, exclusive of a live nursery grant on the same tree.
 */
/** #5770: recovery pointer to the published Multitask spawn matrix (host-cursor.md). */
export const CURSOR_TASK_SPAWN_MATRIX_POINTER =
  "See host-cursor.md Multitask spawn matrix (#5770).";

export const CURSOR_TASK_SPAWN_CLASS_RECOVERY =
  "Continue in the parent when the parent will do the writes -- exclusive of a live " +
  "nursery occupancy grant on the same tree. Dest-placing is payload-root: Composer " +
  "already on the reserved linked worktree (consult mints the reservation; do not " +
  "pre-mint then Task), or dest-rooted @cursor/sdk Agent.create({ local: { cwd } }) " +
  "after cursor-sdk-auth / CURSOR_API_KEY. A live nursery grant fences parent product " +
  "writes in that tree. " +
  CURSOR_TASK_SPAWN_MATRIX_POINTER +
  " Spawn with assist / ephemeral markers for scratch. " +
  "Use subagent_type explore when the spawn is actually a read-only spawn. " +
  "Do not retry subagent_type plan on Cursor Task -- that skip is Grok spawn_subagent only.";

/**
 * Cursor Task already-read-only spawn deny (#4321). Explore first; plan is not
 * a Cursor Task recovery.
 */
export const CURSOR_TASK_SPAWN_READ_ONLY_RECOVERY =
  "Use subagent_type explore for this read-only spawn. Continue in the parent only when " +
  "the remaining work stays read-only. Do not retry subagent_type plan on Cursor Task -- " +
  "that skip is Grok spawn_subagent only.";

function isCursorTaskSpawn(host: HookHost, toolName: string): boolean {
  return host === "cursor" && toolName.toLowerCase() === "task";
}

function spawnReadOnlyRecoveryFor(host: HookHost, toolName: string): string {
  return isCursorTaskSpawn(host, toolName)
    ? CURSOR_TASK_SPAWN_READ_ONLY_RECOVERY
    : SPAWN_READ_ONLY_RECOVERY;
}

function isLauncherFamilySpawnNotReady(input: HookDispatchInput, toolName: string): boolean {
  if (!isShellTool(toolName)) return false;
  const command = hookShellCommand(input.payload);
  if (command === null) return false;
  const launcher = classifyLauncherFamilyArgv(command, {
    payloadCwd: hookExecutionCwd(input.payload, input.projectRoot, realpathSync, process.platform),
  });
  return launcher.kind === "launcher" || launcher.kind === "compound";
}

function recordPayload4781(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function fieldString4781(input: Record<string, unknown>, key: string): string | null {
  const value = input[key];
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  return null;
}

function toolInput4781(payload: Record<string, unknown>): Record<string, unknown> {
  return (
    recordPayload4781(payload.tool_input) ??
    recordPayload4781(payload.toolInput) ??
    recordPayload4781(payload.input) ??
    recordPayload4781(payload.arguments) ??
    payload
  );
}

function fieldTruthy4781(input: Record<string, unknown>, key: string): boolean {
  const value = input[key];
  if (value === true) return true;
  if (typeof value === "number") return value === 1;
  if (typeof value === "string") {
    const t = value.trim().toLowerCase();
    return t === "1" || t === "true" || t === "yes" || t === "on";
  }
  return false;
}

/** Prefer-A #4781: process_only/plan marker present before implement-conflict gate. */
function hasProcessOnlySkipMarker4781(payload: unknown, seatAdmitted = false): boolean {
  // #7411: a seat match is the same skip class (marker is on the dispatch input).
  if (seatAdmitted) return true;
  const input = recordPayload4781(payload);
  if (input === null) return false;
  const toolInput = toolInput4781(input);
  const subagentType =
    fieldString4781(toolInput, "subagent_type") ??
    fieldString4781(toolInput, "subagentType") ??
    fieldString4781(input, "subagent_type") ??
    fieldString4781(input, "subagentType");
  if (subagentType?.toLowerCase() === "plan") return true;
  if (GROK_SPAWN_WRITING_SKIP_CLASS_FIELD !== "process_only") return false;
  return PROCESS_ONLY_FLAG_KEYS.some(
    (key) => fieldTruthy4781(toolInput, key) || fieldTruthy4781(input, key),
  );
}

/** Prefer-A #4781: name suppressing implement field when present. */
function namedImplementConflictSuppressor4781(payload: unknown): string | null {
  const input = recordPayload4781(payload);
  if (input === null) return null;
  const toolInput = toolInput4781(input);
  const driveTo =
    fieldString4781(toolInput, "drive_to") ??
    fieldString4781(toolInput, "driveTo") ??
    fieldString4781(toolInput, "drive-to") ??
    fieldString4781(input, "drive_to") ??
    fieldString4781(input, "driveTo") ??
    fieldString4781(input, "drive-to");
  if (driveTo !== null) {
    const normalized = driveTo.toLowerCase().replace(/[_\s]/g, "-");
    if (
      normalized === "merge-ready" ||
      normalized === "merge" ||
      normalized.startsWith("merge-") ||
      normalized.includes("implement")
    ) {
      return "drive_to";
    }
  }
  const workerRole =
    fieldString4781(toolInput, "worker_role") ??
    fieldString4781(toolInput, "workerRole") ??
    fieldString4781(input, "worker_role") ??
    fieldString4781(input, "workerRole");
  if (workerRole !== null) {
    const role = workerRole.toLowerCase().replace(/[_\s]/g, "-");
    if (
      role === "leaf-implementation" ||
      role === "implementation" ||
      role === "implement" ||
      role.includes("implement")
    ) {
      return "worker_role";
    }
  }
  const dispatchKind =
    fieldString4781(toolInput, "dispatch_kind") ??
    fieldString4781(toolInput, "dispatchKind") ??
    fieldString4781(input, "dispatch_kind") ??
    fieldString4781(input, "dispatchKind");
  if (dispatchKind !== null) {
    const kind = dispatchKind.toLowerCase().replace(/[_\s]/g, "-");
    if (kind === "swarm-cohort" || kind === "swarm-leaf" || kind.includes("implement")) {
      return "dispatch_kind";
    }
  }
  return null;
}

function processOnlyImplementConflictSuppressor4781(
  payload: unknown,
  seatAdmitted = false,
): string | null {
  if (!hasProcessOnlySkipMarker4781(payload, seatAdmitted)) return null;
  return namedImplementConflictSuppressor4781(payload);
}

/** Prefer-A #4781: name implement-conflict suppressor when process_only is present but blocked. */
function overlayProcessOnlyImplementConflictSuppressor(
  input: HookDispatchInput,
  decision: HookDecision,
): HookDecision {
  if (decision.verdict !== "deny") return decision;
  const field = processOnlyImplementConflictSuppressor4781(
    input.payload,
    typeof input.spawnSeatId === "string" && input.spawnSeatId.length > 0,
  );
  if (field === null) return decision;
  const note = `process_only was suppressed by ${field} (implement conflict wins; not bare #2885).`;
  if (decision.message.includes(note)) return decision;
  return { ...decision, message: `${note} ${decision.message}` };
}

function overlayGrokCriticSpawnNotReadyRecovery(
  input: HookDispatchInput,
  toolName: string,
  decision: HookDecision,
): HookDecision {
  decision = overlayProcessOnlyImplementConflictSuppressor(input, decision);
  if (decision.verdict !== "deny" || decision.code !== "spawn-not-ready") return decision;
  if (
    !appliesGrokSpawnDestContract({
      host: input.host,
      toolName,
      payload: input.payload,
      environ: input.environ,
    })
  ) {
    return decision;
  }
  if (decision.message.includes(GROK_CRITIC_SPAWN_NOT_READY_RECOVERY)) return decision;
  // Identity of the spawn selects the lead (#4542). Leftover-class dest-cwd
  // unmarked general-purpose keeps dest unique-active / promote-then-activate
  // or unique-basename pin. Dest-form occupancy concatenations
  // (grokMissingDestMessage; isolation=worktree plus cwd) already include the
  // critic string and are leftover for overlay-only first ship.
  const criticClass = isProcessOnlyCriticSpawn(input.payload, {
    host: input.host,
    toolName,
    environ: input.environ,
    spawnSeatId: input.spawnSeatId,
  });
  if (!criticClass && !isLauncherFamilySpawnNotReady(input, toolName)) {
    return decision;
  }
  return {
    ...decision,
    message: `${GROK_CRITIC_SPAWN_NOT_READY_RECOVERY} ${decision.message}`,
  };
}

function overlayCursorTaskSpawnRecovery(
  host: HookHost,
  toolName: string,
  decision: HookDecision,
): HookDecision {
  if (!isCursorTaskSpawn(host, toolName) || decision.verdict !== "deny") {
    return decision;
  }
  let message = decision.message;
  const imperative = rerootMissingDestImperative();
  if (message.includes(imperative)) {
    message = message.replace(imperative, "").replace(/ {2,}/g, " ").trim();
  }
  if (message.includes(SPAWN_CLASS_RECOVERY)) {
    message = message.replace(SPAWN_CLASS_RECOVERY, CURSOR_TASK_SPAWN_CLASS_RECOVERY);
  }
  if (message.includes(SPAWN_READ_ONLY_RECOVERY)) {
    message = message.replace(SPAWN_READ_ONLY_RECOVERY, CURSOR_TASK_SPAWN_READ_ONLY_RECOVERY);
  }
  if (message === decision.message) return decision;
  return { ...decision, message };
}

export interface HookDispatchInput {
  readonly host: HookHost;
  readonly event: HookEvent;
  readonly projectRoot: string;
  readonly payload: unknown;
  readonly payloadContext?: HookPayloadContext;
  /** Injected for tests; defaults to `process.env`. */
  readonly environ?: NodeJS.ProcessEnv;
  /**
   * Internal spawn-seat marker (#7411): set by the dispatcher after a minted seat
   * matched this native spawn. Never read from, or written onto, the host payload,
   * so `applyRoutingConjunct` (which builds `updatedInput` from `payload`) cannot
   * copy it out to the host.
   */
  readonly spawnSeatId?: string | null;
}

export interface HookPolicySeams {
  /** Active mutation-boundary verifier. Defaults to gated verification. */
  readonly verifyRitual?: (projectRoot: string) => VerifyResult;
  /** @deprecated Compatibility seam for existing tests and callers. */
  readonly inspectRitual?: (projectRoot: string) => VerifyResult;
  /**
   * Test seam: ritual runner used by the default write-gate verifier (#3738).
   * Ignored when `verifyRitual` / `inspectRitual` is supplied.
   */
  readonly ritualRunner?: RitualRunner;
  /**
   * Test seam: work-selection detector for the default write-gate verifier (#3738).
   * Ignored when `verifyRitual` / `inspectRitual` is supplied.
   */
  readonly detectWorkSelection?: DetectWorkSelection;
  /**
   * Test seam: git runner for the default write-gate verifier (#3738).
   * Ignored when `verifyRitual` / `inspectRitual` is supplied.
   */
  readonly ritualRunGit?: GitRunner;
  /**
   * Test seam (#6535): gh runner for the merge-gate signal read. Defaults to one
   * budgeted runner shared by the contents read and the required-context read.
   */
  readonly mergeGateRunGh?: RunGhFn;
  /**
   * Internal (#6535): per-checkout signal cache for one `decideHook` call, so every
   * warn site and every target of one shell call shares one read budget. `decideHook`
   * supplies it; callers and tests leave it unset.
   */
  readonly mergeGateSignals?: Map<string, MergeGateSignal>;
  /**
   * agy helper state (#7608): the helper's claim, ritual, branch and protected-branch
   * rule. Default: no claim, so every helper write is denied (slice s4 supplies claims).
   */
  readonly agyHelperState?: (shape: AgyHelperRecognised) => AgyHelperState;
  readonly inspectScope?: (
    projectRoot: string,
    options?: InspectActiveScopeOptions,
  ) => ActiveScopeInspection;
  /**
   * Test seam for the #6233 linked-worktree story binding (worker-auth reader).
   * Defaults to the validated `readWorkerAuthAssignment`.
   */
  readonly readWorkerAuthAssignment?: (cwd: string) => ReadWorkerAuthAssignmentResult;
  readonly sessionStart?: (projectRoot: string) => { code: number; stdout: string; stderr: string };
  /** Test seam for #2926 root opt-out on SessionStart. */
  readonly detectNoDeftDirective?: typeof detectNoDeftDirective;
  /** Test seam for #3039 root test kill-switch (precedence over #2926 for enforcement). */
  readonly detectDeftDirectiveDisable?: typeof detectDeftDirectiveDisable;
  readonly markCompactStale?: (projectRoot: string) => {
    changed: boolean;
    statePath: string;
    message: string;
  };
  readonly loadRuntimeAuthority?: (projectRoot: string) => RuntimeAuthorityPolicy;
  /** Test seam for #7745 plan.policy.hookEnforcement (`"advisory" | "strict"`). */
  readonly resolveHookEnforcement?: (projectRoot: string) => HookEnforcementResolved;
  /**
   * Test seam for #516 / #2443 / #4956 story write fence.
   * Defaults to merge-base brief file_scope (not working-tree head).
   */
  readonly loadStoryWriteFence?: (
    projectRoot: string,
    scopePath: string | null,
  ) => StoryWriteFenceView;
  /** Test seam for the #6221 shared extra-path admission of the story allow layer. */
  readonly resolveStoryWriteAllow?: typeof resolveStoryWriteAllow;
  /** Test seam for #2944 UAT lease + human-origin grants. */
  readonly loadAuthzState?: (projectRoot: string) => AuthzState;
  readonly loadAuthzGrants?: (
    projectRoot: string,
    state: AuthzState,
  ) => readonly HumanOriginGrant[];
  /** When false, skip writing `.deft/authz/audit.jsonl` (tests). Default true. */
  readonly authzAudit?: boolean;
  /** Test seam: operator-stop recorder for `authz-grant-*` denies (#6275). */
  readonly recordOperatorStop?: (input: OperatorStopInput) => void;
  /** Test seam for restricting Task lifecycle rewrites to the Directive source repo. */
  readonly runningInsideDeftRepo?: (projectRoot: string) => boolean;
  /** Test seam for execution-root realpath binding in lifecycle rewrites. */
  readonly realpathLifecycleExecutionRoot?: (path: string) => string;
  /** Test seam for Windows drive-only execution-root payloads (#2787). */
  readonly lifecycleExecutionPlatform?: NodeJS.Platform;
  /** Test seam for the #3987 post-decision owner-liveness re-stamp. */
  readonly restampOwnerLiveness?: (input: OwnerLivenessInput) => OwnerLivenessOutcome;
  /** Test seam for Stop 1 dest prepare on process-only critic spawn (#4296). */
  readonly prepareArcDest?: typeof prepareGithubOnlyDest;
  /** Test seam for Cursor planning-choice store/clock (#4973). */
  readonly cursorPlanChoice?: CursorPlanChoiceDeps;
  /** Test seams for the outside-every-checkout class test (#6376). */
  readonly outsideEveryCheckout?: OutsideEveryCheckoutSeams;
  /**
   * Tip seam for #5278 `evaluatePreCancel` green (#5281 Prefer-A).
   * When absent, equivalent `.deft-scratch/subagent-kill-attestation/` is required.
   */
  readonly evaluatePreCancelGreen?: (input: {
    projectRoot: string;
    agentId: string;
    writerId: string;
  }) => boolean;
  /** Test / host seam for kill still-running oracle (not heartbeat STALE). */
  readonly resolveKillHostStatus?: (input: {
    projectRoot: string;
    agentId: string;
    payload: unknown;
  }) => KillHostStatus;
  /** Test seam for kill attestation directory. */
  readonly killAttestationDir?: (projectRoot: string) => string;
  /** Test seam for killer writer_id (defaults to DEFT_SESSION_ID / occupancy-unknown). */
  readonly resolveKillWriterId?: (input: {
    projectRoot: string;
    payload: unknown;
    environ: NodeJS.ProcessEnv;
  }) => string;
  /**
   * Test seam for #5656 prospective git-commit scope-cover staged paths.
   * Paths only: no planning-publication admission (#5839). Without either
   * staged seam the hook reads `listStagedIndexEntries`.
   */
  readonly listStagedRelPaths?: (projectRoot: string) => readonly string[];
  /**
   * Widened staged seam (#5839): staged index entries with change kind, mode
   * and blob. Wins over `listStagedRelPaths`; defaults to
   * `listStagedIndexEntries` when neither seam is set.
   */
  readonly listStagedIndexEntries?: (projectRoot: string) => ListStagedIndexEntriesResult;
  /** Index blob reader for the planning-publication plan-sequence check (#5839). */
  readonly readStagedBlob?: (projectRoot: string, blob: string) => string | null;
  /** HEAD tree reader for the Directive-only drop (#5771); defaults to git. */
  readonly readHeadTree?: HeadTreeReader;
  /** HEAD blob reader by object id for the Directive-only drop (#5771); defaults to git. */
  readonly readHeadBlob?: BlobReader;
}

/** POSIX-ish project-relative path for lifecycle matching. */
export function toProjectRelativePosix(projectRoot: string, targetPath: string): string {
  const abs = resolve(projectRoot, targetPath.replace(/\\/g, "/"));
  const rel = relative(resolve(projectRoot), abs).split(sep).join("/").replace(/\\/g, "/");
  if (!isLexicalOutsideProjectRoot(rel)) return rel;
  // win32 (#7200): an 8.3, case or junction spelling of a path inside the root
  // relativizes from the native forms, so file_scope and denyPaths still match.
  return win32PhysicalRelative(resolve(projectRoot), abs) ?? rel;
}

export { isLexicalOutsideProjectRoot, isOutsideProjectRootWrite };

function isLifecycleFolderWrite(
  projectRoot: string,
  targetPath: string | null,
  folder: "proposed" | "completed",
): boolean {
  if (targetPath === null || targetPath.trim().length === 0) return false;
  const posix = toProjectRelativePosix(projectRoot, targetPath);
  // resolve()+relative() collapses mid-path `..`; only outside-root `..` remains.
  if (posix.startsWith("..")) return false;
  const base = posix.includes("/") ? posix.slice(posix.lastIndexOf("/") + 1) : posix;
  if (!hasArtifactSuffix(base)) return false;
  return posix.startsWith(`xbrief/${folder}/`) || posix.startsWith(`vbrief/${folder}/`);
}

/**
 * Proposing a scope under xbrief/proposed/ (or legacy vbrief/proposed/) is
 * planning, not implementation dispatch — exempt from the active-scope gate (#2625).
 */
export function isProposedLifecycleWrite(projectRoot: string, targetPath: string | null): boolean {
  return isLifecycleFolderWrite(projectRoot, targetPath, "proposed");
}

/**
 * Correcting a completed record under xbrief/completed/ (or legacy vbrief/completed/)
 * reuses the proposed/ exemption: all mutation targets, not the declared path (#4422).
 */
export function isCompletedLifecycleWrite(projectRoot: string, targetPath: string | null): boolean {
  return isLifecycleFolderWrite(projectRoot, targetPath, "completed");
}

/**
 * ApplyPatch body present but no mutation header could be classified.
 * Fail closed rather than authorizing the declared path alone (#3614).
 */
function applyPatchBodyUnclassified(payload: unknown): boolean {
  const text = hookApplyPatchBodyText(payload);
  return text !== null && hookApplyPatchBodyPaths(payload).length === 0;
}

/**
 * True only when the harvest is non-empty, fully classified, and every target
 * is outside fenceRoot (#6189 limb 5). Empty, unclassified, or unsupported-URI
 * harvests return false so the #5656 positive-allow check stays fail-closed.
 */
function allMutationTargetsOutsideFenceRoot(payload: unknown, effectiveRoot: string): boolean {
  if (applyPatchBodyUnclassified(payload)) return false;
  const normalized = normalizeMutationTargetPaths(hookMutationTargetPaths(payload));
  if (!normalized.ok || normalized.paths.length === 0) return false;
  const fenceRoot = resolve(effectiveRoot);
  return normalized.paths.every((target) => isOutsideProjectRootWrite(fenceRoot, target));
}

const APPLY_PATCH_UNCLASSIFIED_BODY_MESSAGE =
  "Directive denied this direct write: apply_patch body named no classifiable mutation target, so the write fence cannot authorize it.";

/** Write-shaped empty dest harvest — parallel ApplyPatch unclassified-body deny (#5366). */
const WRITE_SHAPED_EMPTY_HARVEST_MESSAGE =
  "Directive denied this direct write: write-shaped tool named no classifiable mutation target, so the write fence cannot authorize it.";

const ACTIVE_FENCE_UNCLASSIFIED_TARGET_MESSAGE =
  "Directive denied this direct write: write fence is active but no classifiable write target was harvested.";

const UNSUPPORTED_MUTATION_URI_MESSAGE =
  "Directive denied this direct write: mutation target URI is not a local file path.";

/**
 * Lifecycle exemption is universally quantified over every mutated path, not
 * the declared write target alone (#3614 / #4422).
 */
function allMutationTargetsMatch(
  projectRoot: string,
  payload: unknown,
  match: (root: string, target: string) => boolean,
): boolean {
  if (applyPatchBodyUnclassified(payload)) return false;
  const harvested = hookMutationTargetPaths(payload);
  const normalized = normalizeMutationTargetPaths(harvested);
  if (!normalized.ok || normalized.paths.length === 0) return false;
  return normalized.paths.every((target) => match(projectRoot, target));
}

function allMutationTargetsAreProposedLifecycleWrites(
  projectRoot: string,
  payload: unknown,
): boolean {
  return allMutationTargetsMatch(projectRoot, payload, isProposedLifecycleWrite);
}

function allMutationTargetsAreCompletedLifecycleWrites(
  projectRoot: string,
  payload: unknown,
): boolean {
  return allMutationTargetsMatch(projectRoot, payload, isCompletedLifecycleWrite);
}

/** Changelog entry path (#6314) for Prefer-A #5890 retirement-shaped harvest. */
function isChangelogRelPath(relPosix: string): boolean {
  const p = relPosix.replace(/\\/g, "/").replace(/^\.\//, "");
  return isChangelogEntryPath(p);
}

/**
 * Prefer-A #5890 retirement-shaped harvest: every target is completed/ lifecycle
 * or a changelog entry path, and at least one is a changelog entry path
 * (`CHANGELOG.md` or `changelog.d/<name>.md`, #6314). Pure completed/ is exempt
 * upstream (#4422) before inspectActiveScope; cancelled/ and product paths stay
 * on the ungated zero-eligible arm.
 */
function isRetirementShapedMutationTargets(projectRoot: string, payload: unknown): boolean {
  if (applyPatchBodyUnclassified(payload)) return false;
  const harvested = hookMutationTargetPaths(payload);
  const normalized = normalizeMutationTargetPaths(harvested);
  if (!normalized.ok || normalized.paths.length === 0) return false;
  let sawChangelog = false;
  for (const target of normalized.paths) {
    const rel = toProjectRelativePosix(projectRoot, target);
    if (rel.startsWith("..")) return false;
    if (isChangelogRelPath(rel)) {
      sawChangelog = true;
      continue;
    }
    if (!isCompletedLifecycleWrite(projectRoot, target)) return false;
  }
  return sawChangelog;
}

/**
 * Prefer-A #5890 P3 gated zero-eligible lead. Names leftover-land / scope:complete
 * for brief-only completed/; CHANGELOG staging stays a ready-scope residual.
 * Do not emit LEFTOVER_LAND_PR_REMEDIATION (lifecycle-write.ts) verbatim here —
 * that constant still claims optional CHANGELOG as lifecycle-only (#6061).
 */
const ZERO_ELIGIBLE_RETIREMENT_SHAPED_RECOVERY =
  " Recovery: leftover-land / `deft scope:complete` owns the reachable brief-only " +
  "completed/ sequence (active→completed retirement and already-completed restamp). " +
  "Staging CHANGELOG.md alongside still requires a ready scope and remains a named residual. " +
  "Do not select an unrelated active brief for this work.";

function authzForMutationTargets(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
  options: {
    isDirectWrite: boolean;
    scopePath: string | null;
    runGit?: GitRunner;
    projectRoot: string;
    /**
     * When true, permission checks run but single-use grants are not spent yet.
     * Caller must {@link consumePendingSingleUseGrants} after later write gates pass
     * (#5656 Greptile: denied writes must not spend approvals).
     */
    deferGrantConsume?: boolean;
    /** Out-bag for deferred grant refs when `deferGrantConsume` is set. */
    pendingConsumeOut?: string[];
  },
): HookDecision | null {
  // Decode file: URIs before approval / protected-store checks (#5366 Greptile P1).
  // Admission already normalized; authz must not re-check raw percent-encoded text.
  const harvested = hookMutationTargetPaths(input.payload);
  const normalized = normalizeMutationTargetPaths(harvested);
  if (!normalized.ok) {
    return deny(
      input,
      "runtime-policy-deny-path",
      toolName,
      `${UNSUPPORTED_MUTATION_URI_MESSAGE} (${normalized.detail}).`,
      options.scopePath,
    );
  }
  const targets = normalized.paths;
  // #7411: the spawn-seat store sits under the main worktree root, so a linked
  // worktree's absolute target reaches it without a payload-root-relative path.
  // Direct writes into it are denied here, ahead of the assist-scratch allow.
  if (options.isDirectWrite) {
    for (const target of targets) {
      let inside = false;
      try {
        inside = pathIsInsideSpawnSeatStore(options.projectRoot, target);
      } catch {
        inside = false;
      }
      if (inside) {
        return deny(
          input,
          "authz-uat-deny",
          toolName,
          `Directive denied ${toolName}: ${target} is inside the spawn-seat store ` +
            "(`.deft/spawn-seats/`). Seat records are hook-trusted state; only " +
            "`deft spawn-seat:mint` writes them.",
          options.scopePath,
        );
      }
    }
  }
  const paths: readonly (string | null)[] = targets.length > 0 ? targets : [null];
  const pendingConsume: string[] = [];
  for (const target of paths) {
    const relPath = target !== null ? toProjectRelativePosix(options.projectRoot, target) : null;
    const denied = authzForMutation(input, toolName, seams, {
      isDirectWrite: options.isDirectWrite,
      relPath,
      scopePath: options.scopePath,
      runGit: options.runGit,
      consumeSingleUse: false,
      pendingConsume,
    });
    if (denied !== null) return denied;
  }
  if (options.deferGrantConsume) {
    if (options.pendingConsumeOut !== undefined) {
      for (const ref of pendingConsume) options.pendingConsumeOut.push(ref);
    }
    return null;
  }
  consumePendingSingleUseGrants(options.projectRoot, pendingConsume);
  return null;
}

/** Persist single-use grant spend after remaining write gates have passed. */
function consumePendingSingleUseGrants(projectRoot: string, refs: readonly string[]): void {
  const seen = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    try {
      markGrantUsed(projectRoot, ref);
    } catch {
      // Persistence failure must not flip allow after a successful check.
    }
  }
}

function requirementsFencePolicy(): RuntimeAuthorityPolicy {
  return {
    ...DEFAULT_RUNTIME_AUTHORITY_POLICY,
    enabled: true,
    allowPaths: [...REQUIREMENTS_DEFAULT_ALLOW_PATHS],
    denyPaths: [...REQUIREMENTS_DEFAULT_DENY_PATHS],
  };
}

function requirementsPathAllowed(projectRoot: string, target: string): boolean {
  const rel = toProjectRelativePosix(projectRoot, target);
  const policy = requirementsFencePolicy();
  if (evaluateRuntimeAuthorityPath(policy, rel) !== "allow") {
    return false;
  }
  const projectAbs = resolve(projectRoot);
  try {
    realpathSync(projectAbs);
  } catch {
    // Unit fixtures / missing project dir -- lexical classification wins.
    return true;
  }
  const targetAbs = resolve(projectAbs, rel);
  try {
    assertWriteTargetSafe(projectAbs, targetAbs);
  } catch {
    return false;
  }
  let resolvedRel = rel;
  try {
    resolvedRel = toProjectRelativePosix(projectAbs, realpathSync(targetAbs));
  } catch {
    // New file: parent walk in assertWriteTargetSafe already refused symlinks.
  }
  return evaluateRuntimeAuthorityPath(policy, resolvedRel) === "allow";
}

function allMutationTargetsAreRequirementsClass(projectRoot: string, payload: unknown): boolean {
  if (applyPatchBodyUnclassified(payload)) return false;
  const harvested = hookMutationTargetPaths(payload);
  const normalized = normalizeMutationTargetPaths(harvested);
  if (!normalized.ok) return false;
  if (normalized.paths.length === 0) {
    const one = hookWriteTargetPath(payload);
    if (one === null) return false;
    const decoded = normalizeMutationTargetPaths([one]);
    const only = decoded.ok ? decoded.paths[0] : undefined;
    return only !== undefined && requirementsPathAllowed(projectRoot, only);
  }
  return normalized.paths.every((target) => requirementsPathAllowed(projectRoot, target));
}

function allMutationTargetsAreAssistScratch(
  projectRoot: string,
  payload: unknown,
  environ: NodeJS.ProcessEnv,
): boolean {
  if (applyPatchBodyUnclassified(payload)) return false;
  const harvested = hookMutationTargetPaths(payload);
  const normalized = normalizeMutationTargetPaths(harvested);
  if (!normalized.ok) return false;
  if (normalized.paths.length === 0) {
    const one = hookWriteTargetPath(payload);
    if (one === null) return false;
    const decoded = normalizeMutationTargetPaths([one]);
    const only = decoded.ok ? decoded.paths[0] : undefined;
    return only !== undefined && isAssistScratchWrite(projectRoot, only, payload, environ);
  }
  return normalized.paths.every((target) =>
    isAssistScratchWrite(projectRoot, target, payload, environ),
  );
}

/**
 * Canonical + gitignored assist scratch roots for low-ceremony disposable notes (#1802).
 * Path fence only — not free-text "for Obsidian" NLP. Tracked trees (src/, packages/, …)
 * are never listed here.
 */
export const ASSIST_SCRATCH_ROOT_PREFIXES = [".deft-scratch/", "temp/"] as const;

/**
 * True when the write target is under an allowlisted disposable scratch root (#1802).
 * Fail closed on null/empty/unparseable targets and on path escape (`..`).
 * Does not authorize tracked product paths even under assist posture.
 *
 * #3186 / #3953: after lexical allowlist match, walk every existing component
 * from project root to the concrete leaf via {@link assertWriteTargetSafe}.
 * Refuse when the target or any parent between root and leaf is a symlink,
 * including in-tree, before `write-assist-scratch-ready`. Ordinary real files
 * under the scratch roots stay assist-ready.
 *
 * Residual (named, #3953): this is a PreToolUse classification check, not
 * atomic containment of the later host Write. A check/use race remains;
 * do not describe classification-time checking as atomic containment.
 *
 * When the project root cannot be realpath'd (unit fixtures), lexical classification wins.
 */
export function isAllowlistedAssistScratchPath(
  projectRoot: string,
  targetPath: string | null,
): boolean {
  if (targetPath === null || targetPath.trim().length === 0) return false;
  const posix = toProjectRelativePosix(projectRoot, targetPath);
  // resolve()+relative() collapses mid-path `..`; only outside-root `..` remains.
  if (posix === ".." || posix.startsWith("../") || isAbsolute(posix)) return false;
  if (isLexicalOutsideProjectRoot(posix)) return false;
  let matchedPrefix: string | null = null;
  for (const prefix of ASSIST_SCRATCH_ROOT_PREFIXES) {
    if (posix === prefix.slice(0, -1) || posix.startsWith(prefix)) {
      matchedPrefix = prefix;
      break;
    }
  }
  if (matchedPrefix === null) return false;

  const projectAbs = resolve(projectRoot);
  try {
    realpathSync(projectAbs);
  } catch {
    // Unit fixtures / missing project dir — lexical allowlist only.
    return true;
  }

  const targetAbs = resolve(projectAbs, posix);
  try {
    assertWriteTargetSafe(projectAbs, targetAbs);
  } catch (err) {
    if (err instanceof ProjectionContainmentError) return false;
    return false;
  }

  return true;
}

/**
 * Assist/ephemeral classification for scratch-write carve-out (#1802).
 * Requires allowlisted path AND (assist posture markers OR ephemeral spawn markers).
 * Path alone without posture markers fails closed to the mutation gate stack.
 */
export function isAssistScratchWrite(
  projectRoot: string,
  targetPath: string | null,
  payload: unknown,
  environ: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isAllowlistedAssistScratchPath(projectRoot, targetPath)) return false;
  // Structural classification only — compose with #3080 / #3259 ephemeral markers.
  if (isAssistPosture(payload, environ)) return true;
  if (isEphemeralSpawn(payload, environ)) return true;
  return false;
}

function isWindowsDriveOnlyRoot(
  value: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && /^[A-Za-z]:[/\\]?$/.test(value.trim());
}

function hookPayloadRootCandidates(input: Record<string, unknown>): string[] {
  const candidates: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string" && value.trim().length > 0) {
      candidates.push(value.trim());
    }
  };
  push(input.workspaceRoot);
  push(input.workspace_root);
  const workspaceRoots = input.workspace_roots;
  if (Array.isArray(workspaceRoots)) {
    for (const entry of workspaceRoots) push(entry);
  }
  push(input.cwd);
  return candidates;
}

/** Collapse join('C:', 'c:\\...') doubled drive prefix on Windows (#2787). */
function collapseDoubledWindowsDrivePrefix(path: string): string {
  return path.replace(/^([A-Za-z]:\\)(?=[A-Za-z]:\\)/i, "");
}

function msysPathToWin32(path: string): string | null {
  const match = /^\/([a-zA-Z])\/(.*)$/.exec(path.trim());
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, "\\")}`;
}

/** Normalize hook project-root resolution on Windows (doubled drive + MSYS `/c/...`). */
export function normalizeHookProjectRoot(path: string): string {
  if (process.platform !== "win32") return resolve(path);
  const trimmed = path.trim();
  const msys = msysPathToWin32(trimmed);
  let resolved = resolve(msys ?? trimmed);
  const collapsed = collapseDoubledWindowsDrivePrefix(resolved);
  if (collapsed !== resolved) {
    resolved = resolve(collapsed);
  }
  if (/^[a-z]:\\/.test(resolved)) {
    resolved = `${resolved.charAt(0).toUpperCase()}${resolved.slice(1)}`;
  }
  return resolved;
}

/**
 * Top of the Git checkout that contains `dir`: the nearest folder holding `.git`
 * (a directory, or a linked worktree's `.git` file), never the nearest
 * `package.json` (AC9.4 v261119). Unchanged when no checkout contains it.
 */
export function gitCheckoutTop(dir: string): string {
  for (let current = dir; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return current;
    if (dirname(current) === current) return dir;
  }
}

export function projectRootFromHookPayload(payload: unknown, fallback: string): string {
  const fallbackResolved = gitCheckoutTop(normalizeHookProjectRoot(fallback));
  const input = record(payload);
  if (input === null) return fallbackResolved;
  const usable = hookPayloadRootCandidates(input).find(
    (candidate) => !isWindowsDriveOnlyRoot(candidate),
  );
  if (usable !== undefined) {
    return gitCheckoutTop(normalizeHookProjectRoot(usable));
  }
  return fallbackResolved;
}

/** Interpolate both roots so a deny names the tree that was judged (#3794). */
export function formatHookRootNote(payloadRoot: string, effectiveRoot: string): string {
  return `payloadRoot=${payloadRoot} effectiveRoot=${effectiveRoot}`;
}

/**
 * A path as one literal shell argument (#6376), or null when no spelling is
 * literal in both POSIX shells and PowerShell. Plain paths print bare; other
 * paths are single-quoted, which neither shell expands (`$`, backticks, `"`).
 * A path holding a single quote or a control character gets no command.
 */
function printedPathArg(path: string): string | null {
  if (/^[A-Za-z0-9_.:\\/+-]+$/.test(path)) return path;
  for (const ch of path) {
    const code = ch.charCodeAt(0);
    if (ch === "'" || code < 0x20 || code === 0x7f) return null;
  }
  return `'${path}'`;
}

/**
 * Ritual denial recovery that names the judged checkout (#6376). Appends the
 * checkout and one `session:start` command carrying `--project-root` for it, so
 * the command runs as printed from any directory. When occupancy does not admit
 * the ceremony for this actor (#4290), only the checkout is named: a command
 * the occupancy gate would refuse is never printed.
 */
export function formatJudgedCheckoutRecovery(
  text: string,
  judgedRoot: string,
  tier: "rearm" | "cold",
  sessionId: string | null | undefined,
  admitCeremony: boolean,
): string {
  const named = `Judged checkout: ${judgedRoot}.`;
  if (!admitCeremony) return `${text} ${named}`;
  const rootArg = printedPathArg(judgedRoot);
  if (rootArg === null) {
    return `${text} ${named} Run the recovery from that checkout; its path cannot be printed as a literal shell argument.`;
  }
  const command =
    `${fillRecoveryCommandSessionId(formatSessionStartRecoveryCommand(tier), sessionId)} ` +
    `--project-root=${rootArg}`;
  return (
    `${text} ${named} Recovery for that checkout (runs as printed from any directory; ` +
    `the commands above act on the current directory): \`${command}\`.`
  );
}

/** Why a mutation target was refused, so the deny message can be specific (#3794). */
export type EffectiveHookRootRefusal =
  /** Both common-dirs resolved and differ: a proven separate repository. */
  | "foreign-repository"
  /** `payloadRoot` is a repository but the target's identity could not be read. */
  | "unproven-identity"
  /** Members of one mutation resolved to two admitted worktrees. */
  | "worktree-span";

export interface EffectiveHookRootAdmission {
  readonly root: string;
  /** True when the target was refused and the dispatcher must deny (#3794). */
  readonly foreign: boolean;
  readonly candidate: string | null;
  readonly refusal: EffectiveHookRootRefusal | null;
}

function admitPayload(payload: string, candidate: string | null): EffectiveHookRootAdmission {
  return { root: payload, foreign: false, candidate, refusal: null };
}

/**
 * Admit the Git toplevel of the write target only when it shares
 * `--git-common-dir` with `payloadRoot`.
 *
 * Identity resolves to one of three outcomes, not two. A `payloadRoot` that is
 * not a Git repository never posed a containment question, so it keeps today's
 * payloadRoot gating. A `payloadRoot` that *is* a repository, paired with a
 * target that resolved to some other toplevel whose identity cannot be read, is
 * a question asked and left unanswered — that fails closed rather than
 * inheriting payloadRoot's occupancy and ritual state (#3794).
 *
 * The `candidateRaw === null` fallback below — a target whose nearest existing
 * ancestor has no Git toplevel at all (OS temp, a home file, anything outside
 * every checkout) — is the third case and is deliberate, not a gap (#4013).
 * `effectiveRoot` selects occupancy, ritual, active scope, the write fence and
 * assist-scratch, so returning no root would drop all of them for an
 * out-of-tree write, not just the lease; occupancy and ritual are cross-checked
 * and the allow path re-stamps the lease, so exempting the lease alone is not a
 * complete state transition; and `admitMutationTargetSet` demands one unique
 * root, so a member contributing none has no defined combining rule and an
 * untrusted patch path would become an authority-selection input. Gate-by-gate
 * disposition, the three-surface matrix and the relative-target
 * canonicalization limitation (#4023): content/docs/hook-root-admission.md.
 */
export function admitEffectiveHookRoot(
  payloadRoot: string,
  writeTarget: string | null,
  runGit: GitRunner,
): EffectiveHookRootAdmission {
  const payload = normalizeHookProjectRoot(payloadRoot);
  if (writeTarget === null) return admitPayload(payload, null);
  const ancestor = existingAncestorDir(writeTarget);
  if (ancestor === null) return admitPayload(payload, null);
  const candidateRaw = worktreePathOrNull(ancestor, runGit);
  if (candidateRaw === null) return admitPayload(payload, null);
  const candidate = normalizeHookProjectRoot(candidateRaw);
  if (candidate === payload) return admitPayload(payload, candidate);
  // win32: an 8.3, case or junction spelling of the same checkout is that
  // checkout; the effective root is git's spelling, the candidate (#7200).
  if (samePathIdentity(candidate, payload)) return admitPayload(candidate, candidate);
  const payloadCommon = gitCommonDir(payload, runGit);
  if (payloadCommon === null) {
    // No containment question exists: payloadRoot is not a repository, so there
    // is no boundary for the target to be inside or outside of. Denying here
    // would invent a class this defect never had.
    return admitPayload(payload, candidate);
  }
  const candidateCommon = gitCommonDir(candidate, runGit);
  if (candidateCommon === null) {
    return { root: payload, foreign: true, candidate, refusal: "unproven-identity" };
  }
  if (
    samePathIdentity(
      normalizeHookProjectRoot(payloadCommon),
      normalizeHookProjectRoot(candidateCommon),
    )
  ) {
    return { root: candidate, foreign: false, candidate, refusal: null };
  }
  return { root: payload, foreign: true, candidate, refusal: "foreign-repository" };
}

/**
 * Admit every mutation target and require one effectiveRoot. A refused member
 * short-circuits; a span of two admitted worktrees is also refused so
 * occupancy/ritual cannot follow only the declared ApplyPatch path (#3794).
 */
export function admitMutationTargetSet(
  payloadRoot: string,
  targets: readonly string[],
  runGit: GitRunner,
): EffectiveHookRootAdmission {
  const payload = normalizeHookProjectRoot(payloadRoot);
  if (targets.length === 0) return admitPayload(payload, null);
  const admitted: EffectiveHookRootAdmission[] = [];
  for (const target of targets) {
    const next = admitEffectiveHookRoot(payload, target, runGit);
    if (next.foreign) return next;
    admitted.push(next);
  }
  const roots: string[] = [];
  for (const item of admitted) {
    if (!roots.some((root) => samePathIdentity(root, item.root))) roots.push(item.root);
  }
  if (roots.length > 1) {
    return {
      root: payload,
      foreign: true,
      candidate: roots.join(" | "),
      refusal: "worktree-span",
    };
  }
  return admitted[0] ?? admitPayload(payload, null);
}

export function isHookHost(value: string): value is HookHost {
  return (HOOK_HOSTS as readonly string[]).includes(value);
}

export function isHookEvent(value: string): value is HookEvent {
  return (HOOK_EVENTS as readonly string[]).includes(value);
}

/**
 * Coverage sentence appended to a scope-not-ready deny.
 *
 * #3828: this used to claim Shell dest-form coverage unconditionally. Coverage
 * is opt-in (`plan.policy.runtimeAuthority.shellDestForms: "enforce"`) and the
 * default is `off`, so on a default-policy repository the sentence advertised a
 * fence that was not there and, by naming `python -c` as the exception, implied
 * the gap was a sliver rather than the whole Shell surface. State the coverage
 * actually in force.
 */
function scopeNotReadyCoverageHint(toolName: string, shellDestFormsEnforced: boolean): string {
  if (isSpawnTool(toolName)) return "";
  if (isShellTool(toolName)) {
    return (
      " This deny is the active-scope write gate on a recognized Shell dest-form " +
      "(git checkout --, git restore, rm/rmdir of in-repo paths)."
    );
  }
  if (shellDestFormsEnforced) {
    return (
      " This gate covers direct-write tools (Edit/Write), implementation spawn, and " +
      "recognized Shell dest-forms (git checkout --, git restore, rm/rmdir), because " +
      "plan.policy.runtimeAuthority.shellDestForms is enforce. Shell whose target " +
      "cannot be resolved to a product path stays outside this deny."
    );
  }
  return (
    " This gate covers direct-write tools (Edit/Write) and implementation spawn. " +
    "plan.policy.runtimeAuthority.shellDestForms is off (the default), so no Shell " +
    "command is covered by this deny -- reaching for one to get around it defeats " +
    "the gate rather than satisfying it."
  );
}

function deny(
  input: HookDispatchInput,
  code: HookDecisionCode,
  toolName: string | null,
  message: string,
  scopePath: string | null = null,
): HookDecision {
  return {
    verdict: "deny",
    code,
    event: input.event,
    host: input.host,
    toolName,
    projectRoot: resolve(input.projectRoot),
    message,
    scopePath,
  };
}

/**
 * Per-hook-call collector for the warn-only sites (#6535). `warn` reads the live
 * merge-gate signal once (lazily, memoized) and, only when it is live, records
 * `refusal` as a warning line and returns true so the caller continues instead
 * of returning its refusal. When it returns false the caller refuses as today.
 */
interface MergeGateWarner {
  readonly lines: string[];
  warn(refusal: string): boolean;
  /** Record a declared warn-mode line (#6281); no signal read, always recorded. */
  note(line: string): void;
}

function createMergeGateWarner(
  root: string,
  seams: HookPolicySeams,
  runGit: GitRunner,
  sink?: string[],
): MergeGateWarner {
  // One signal (and one read budget) per checkout for the whole dispatch: a shell
  // call that checks several targets must not buy a new budget for each (#6535).
  let signal: MergeGateSignal | undefined = seams.mergeGateSignals?.get(root);
  if (signal === undefined) {
    signal = createMergeGateSignal({
      root,
      runGit,
      ...(seams.mergeGateRunGh !== undefined ? { runGh: seams.mergeGateRunGh } : {}),
    });
    seams.mergeGateSignals?.set(root, signal);
  }
  const live: MergeGateSignal = signal;
  const lines: string[] = sink ?? [];
  return {
    lines,
    warn(refusal: string): boolean {
      const result = live.evaluate();
      if (!result.live) return false;
      const line = mergeGateWarningLine(refusal, result);
      if (!lines.includes(line)) lines.push(line);
      return true;
    },
    note(line: string): void {
      if (!lines.includes(line)) lines.push(line);
    },
  };
}

interface MutationActorResolution {
  readonly sessionId: string | undefined;
  readonly issue: "unavailable" | "conflict" | null;
  readonly message: string | null;
  readonly hostAuthoritative: boolean;
}

/**
 * The child argv `--host` that produced this hook identity (#4409).
 *
 * Occupancy owner is derived from that flag plus the host's identity source.
 * Inherited `CLAUDE_*` is not an owner producer. Naming the flag on identity
 * denials is the repro surface; it is not a blanket `DEFT_SESSION_ID` override.
 */
export function formatHookHostArgv(host: string): string {
  return `hook --host ${host}`;
}

function withHookHostArgv(host: string, detail: string): string {
  return `${formatHookHostArgv(host)}: ${detail}`;
}

/**
 * Resolve the cooperative actor presented to the occupancy gate.
 * A resolved host identity is authoritative; ambient identity may only
 * corroborate. Hosts whose identity source is the hook environment fall back to
 * the explicit owner flow when that variable is absent (#3873).
 */
function resolveMutationActor(
  input: HookDispatchInput,
  environ: NodeJS.ProcessEnv,
): MutationActorResolution {
  const hostIdentity = resolveHookHostIdentity(input.host, input.payload, environ);
  const environmentId = environ.DEFT_SESSION_ID?.trim() || undefined;
  if (
    hostIdentity.status === "unsupported" ||
    hostIdentityFallsBackToExplicitOwner(input.host, hostIdentity)
  ) {
    return {
      sessionId: environmentId,
      issue: null,
      message: null,
      hostAuthoritative: false,
    };
  }
  if (hostIdentity.status === "ok" && hostIdentity.sessionId !== null) {
    if (environmentId !== undefined && environmentId !== hostIdentity.sessionId) {
      return {
        sessionId: hostIdentity.sessionId,
        issue: "conflict",
        message: withHookHostArgv(
          input.host,
          `Host owner ${hostIdentity.sessionId} conflicts with ` +
            `DEFT_SESSION_ID ${environmentId}.`,
        ),
        hostAuthoritative: true,
      };
    }
    return {
      sessionId: hostIdentity.sessionId,
      issue: null,
      message: null,
      hostAuthoritative: true,
    };
  }
  return {
    sessionId: undefined,
    issue: hostIdentity.status === "conflict" ? "conflict" : "unavailable",
    message:
      hostIdentity.message === null ? null : withHookHostArgv(input.host, hostIdentity.message),
    hostAuthoritative: true,
  };
}

function runtimeAuthorityForDirectWrite(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
  scopePath: string | null,
  effectiveRoot: string,
  warner?: MergeGateWarner,
): HookDecision | null {
  // #3794 commit 2: the project runtimeAuthority layer is project-level
  // authorization config and stays on payloadRoot, alongside authz. Only the
  // story fence and the path it is matched against follow the tree the write
  // lands in, so a story `file_scope` of `packages/**` still matches a write
  // inside a linked worktree rather than `.deft-scratch/worktrees/<x>/packages/`.
  const projectRoot = resolve(input.projectRoot);
  const fenceRoot = resolve(effectiveRoot);
  // Project policy load failure: treat as disabled project layer, still apply
  // independent story file_scope when present (#516 / #2443 Greptile P1).
  let basePolicy: RuntimeAuthorityPolicy = DEFAULT_RUNTIME_AUTHORITY_POLICY;
  try {
    basePolicy = (seams.loadRuntimeAuthority ?? loadRuntimeAuthorityFromProject)(projectRoot);
  } catch {
    basePolicy = DEFAULT_RUNTIME_AUTHORITY_POLICY;
  }
  // Wave 3 unified write fence: intersect project runtimeAuthority with active
  // story file_scope (#516 / #2443 / #2948). Single evaluation SoT via
  // evaluateRuntimeAuthorityDirectWrite — no parallel writeScope engine.
  let storyFence: StoryWriteFenceView;
  try {
    storyFence = seams.loadStoryWriteFence
      ? seams.loadStoryWriteFence(fenceRoot, scopePath)
      : loadStoryWriteFenceFromMergeBase(fenceRoot, scopePath);
  } catch (err) {
    // #4956: unreadable story brief fails closed (do not empty-allow).
    const detail = err instanceof Error ? err.message : String(err);
    return deny(
      input,
      "runtime-policy-deny-path",
      toolName,
      "Directive denied this direct write: story write fence could not be read " +
        `(${detail}). Fail closed (#4956).`,
      scopePath,
    );
  }
  if (isStoryWriteFenceUnreadable(storyFence)) {
    return deny(
      input,
      "runtime-policy-deny-path",
      toolName,
      "Directive denied this direct write: story write fence could not be read " +
        `(${storyFence.unreadableDetail}). Fail closed (#4956).`,
      scopePath,
    );
  }
  const fence = resolveWriteFence(basePolicy, storyFence.fileScope, {
    storyDenyPaths: storyFence.denyPaths,
  });
  // Neither layer active → allow (same as disabled runtimeAuthority historically).
  if (!fence.fenceActive) return null;
  // #3794: relPath is now measured from the tree the write lands in. When that
  // differs from the payload root, a bare "outside file_scope" reason does not
  // say which tree the fence was relativised against.
  const fenceRootNote =
    fenceRoot === projectRoot ? "" : ` ${formatHookRootNote(projectRoot, fenceRoot)}`;
  if (applyPatchBodyUnclassified(input.payload)) {
    return deny(
      input,
      "runtime-policy-deny-path",
      toolName,
      APPLY_PATCH_UNCLASSIFIED_BODY_MESSAGE + fenceRootNote,
      scopePath,
    );
  }
  const harvested = hookMutationTargetPaths(input.payload);
  const normalized = normalizeMutationTargetPaths(harvested);
  if (!normalized.ok) {
    return deny(
      input,
      "runtime-policy-deny-path",
      toolName,
      `${UNSUPPORTED_MUTATION_URI_MESSAGE} (${normalized.detail}).${fenceRootNote}`,
      scopePath,
    );
  }
  // Active fence: empty or unclassified null must not pass (#5366 Prefer-A P4).
  // Library evaluateRuntimeAuthorityDirectWrite still null-allows; deny here.
  if (normalized.paths.length === 0) {
    return deny(
      input,
      "runtime-policy-deny-path",
      toolName,
      ACTIVE_FENCE_UNCLASSIFIED_TARGET_MESSAGE + fenceRootNote,
      scopePath,
    );
  }
  // #6189 Prefer-A Bound limbs 1 + 4: the story fence and project path globs
  // govern the repository, not host memory or temp scratch. A target outside
  // fenceRoot (the same root this loop relativises against; the #2885
  // carve-out stays on payloadRoot) skips the path layer only. A null relPath
  // still runs the non-path checks, so project scopes.edits=false keeps
  // denying. The unclassified-target deny above stays ahead of this skip.
  const relTargets = normalized.paths.map((target) =>
    isOutsideProjectRootWrite(fenceRoot, target) ? null : toProjectRelativePosix(fenceRoot, target),
  );
  // #6221: the story allow layer follows the shared extra-path rule (same
  // authority and budget as membership and verify:scope-provenance), for all
  // targets of this operation together. Only the story allow layer changes;
  // project allow/deny, story deny and the protected checks still apply.
  const storyAllow = (seams.resolveStoryWriteAllow ?? resolveStoryWriteAllow)({
    projectRoot: fenceRoot,
    fence: storyFence,
    targets: relTargets,
  });
  // #6535 site (e): a purely story-scope refusal (path not admitted, allowance
  // spent) warns under a live merge gate and the write continues. A read failure
  // or invalid approval record stays a hard deny, and project allow/deny paths
  // and story deny paths still apply below.
  let warnedStoryAllow: readonly string[] | null = null;
  // #6221 / #6281: a budget refusal in `warn` mode is admitted with its declared line.
  if (storyAllow.kind === "scope") {
    for (const line of storyAllow.warnings ?? []) warner?.note(line);
  }
  if (storyAllow.kind === "refuse") {
    const refusal = `Directive denied this direct write: ${storyAllow.reason}${fenceRootNote}`;
    if (storyAllow.scopeOnly === true && warner?.warn(refusal) === true) {
      warnedStoryAllow = [
        ...storyAllow.storyAllow,
        ...relTargets.filter((t): t is string => t !== null),
      ];
    } else {
      return deny(input, "runtime-policy-deny-path", toolName, refusal, scopePath);
    }
  }
  // An empty story allow would switch the story layer off; keep today's fence
  // then (only reachable when no target is inside the tree).
  const effectiveAllow =
    warnedStoryAllow ?? (storyAllow.kind === "scope" ? storyAllow.storyAllow : []);
  const effectiveFence =
    effectiveAllow.length > 0
      ? resolveWriteFence(basePolicy, effectiveAllow, {
          storyDenyPaths: storyFence.denyPaths,
        })
      : fence;
  for (const relPath of relTargets) {
    const verdict = evaluateRuntimeAuthorityDirectWrite({
      policy: effectiveFence.policy,
      relPathPosix: relPath,
    });
    if (!verdict.allowed) {
      const refusal =
        (verdict.reason ?? "Directive denied this direct write under write fence policy.") +
        fenceRootNote;
      // #6535 site (e): only the story file_scope verdict can warn; project
      // denyPaths / allowPaths and every other verdict keep refusing.
      if (verdict.storyScopeOnly === true && warner?.warn(refusal) === true) continue;
      return deny(input, verdict.code ?? "runtime-policy-deny-path", toolName, refusal, scopePath);
    }
  }
  return null;
}

function loadAuthzContext(
  projectRoot: string,
  seams: HookPolicySeams,
): {
  state: AuthzState;
  grants: readonly HumanOriginGrant[];
  corrupt: boolean;
  corruptReason: string | null;
} {
  if (seams.loadAuthzState !== undefined) {
    const state = seams.loadAuthzState(projectRoot);
    const raw = (seams.loadAuthzGrants ?? listActiveHumanGrants)(projectRoot, state);
    // Production filter: self-authored grants never enter the implement gate (#2944).
    const grants = raw.filter((g) => evidenceSatisfiesImplementationApproval({ grant: g }));
    return { state, grants, corrupt: false, corruptReason: null };
  }
  const loaded = loadAuthzStateResult(projectRoot);
  const raw = (seams.loadAuthzGrants ?? listActiveHumanGrants)(projectRoot, loaded.state);
  const grants = raw.filter((g) => evidenceSatisfiesImplementationApproval({ grant: g }));
  return {
    state: loaded.state,
    grants,
    corrupt: loaded.corrupt,
    corruptReason: loaded.ok ? null : loaded.reason,
  };
}

function authzCodeToHook(code: AuthzDecision["code"]): HookDecisionCode {
  // Map authz decision codes onto HookDecisionCode (same string values for denials).
  if (
    code === "authz-uat-deny" ||
    code === "authz-grant-missing" ||
    code === "authz-grant-origin-reject" ||
    code === "authz-grant-scope-deny" ||
    code === "authz-grant-expired" ||
    code === "authz-grant-revoked" ||
    code === "authz-grant-single-use-spent"
  ) {
    return code;
  }
  return "authz-uat-deny";
}

function recordAuthzAudit(
  projectRoot: string,
  decision: AuthzDecision,
  state: AuthzState,
  seams: HookPolicySeams,
): void {
  if (seams.authzAudit === false) return;
  // Only audit when UAT is active or a deny occurred under an authz code.
  const uatActive = state.uat?.active === true;
  if (!uatActive && decision.allowed) return;
  try {
    appendAuthzAudit(projectRoot, {
      schemaVersion: 1,
      ts: utcIso(),
      humanApprovalRef: decision.humanApprovalRef,
      approvedScope: decision.approvedScope,
      attemptedOp: String(decision.attemptedOp),
      path: decision.path,
      result: decision.allowed ? "allow" : "deny",
      code: decision.code,
      message: decision.reason,
      campaignId: state.uat?.campaignId ?? null,
    });
  } catch {
    // Audit write must not crash the host tool gate.
  }
}

/** Grant-deny codes whose remedy is an operator `deft authz:grant` mint (#6275). */
const OPERATOR_REMEDY_GRANT_CODES: ReadonlySet<string> = new Set([
  "authz-grant-missing",
  "authz-grant-origin-reject",
  "authz-grant-scope-deny",
  "authz-grant-expired",
  "authz-grant-revoked",
  "authz-grant-single-use-spent",
]);

/** Ops that `authz:grant --operations` cannot name. */
const NON_GRANTABLE_OPS: ReadonlySet<string> = new Set([
  "test",
  "evidence",
  "unknown",
  "protected_store",
]);

/**
 * Record an `authz-grant-*` deny as an operator-only stop with the exact mint
 * command (#6275). Writes nothing while the notifier is off; never changes the
 * verdict and never throws.
 */
/** Placeholder for the fix-cohort name the operator chooses (the grant check requires one). */
const OPERATOR_COHORT_PLACEHOLDER = "<fix-cohort>";

/**
 * Operator steps for an `authz-grant-*` deny. `authz:grant` refuses while a UAT
 * lease is active, so under UAT the steps suspend the lease, mint the grant
 * with a named fix cohort (the operator's choice), then restart the campaign.
 */
export function authzGrantRemedyCommands(input: {
  readonly projectRoot: string;
  readonly op: string;
  readonly path: string | null;
  readonly uatCampaignId: string | null;
}): string[] {
  const { projectRoot } = input;
  const grantArgs = ["--operations", input.op];
  if (input.path !== null && input.path.length > 0) grantArgs.push("--surfaces", input.path);
  grantArgs.push("--cohort", OPERATOR_COHORT_PLACEHOLDER);
  const grant = formatOperatorCommand({
    projectRoot,
    verb: "authz:grant",
    args: grantArgs,
    confirm: true,
  });
  if (input.uatCampaignId === null) return [grant];
  return [
    formatOperatorCommand({ projectRoot, verb: "authz:uat-suspend", args: [], confirm: true }),
    grant,
    formatOperatorCommand({
      projectRoot,
      verb: "authz:uat-start",
      args: ["--campaign", input.uatCampaignId],
      confirm: true,
    }),
  ];
}

function recordAuthzOperatorStop(
  input: HookDispatchInput,
  projectRoot: string,
  decision: AuthzDecision,
  state: AuthzState,
  seams: HookPolicySeams,
): void {
  // Called only on a deny; the code decides whether a mint is the remedy.
  if (!OPERATOR_REMEDY_GRANT_CODES.has(decision.code)) return;
  const op = String(decision.attemptedOp);
  if (NON_GRANTABLE_OPS.has(op)) return;
  try {
    const uatCampaignId = state.uat?.active === true ? state.uat.campaignId : null;
    const record =
      seams.recordOperatorStop ??
      ((stop: OperatorStopInput) => {
        recordOperatorStop(stop);
      });
    record({
      projectRoot,
      kind: "mint",
      code: decision.code,
      target: `${op}:${decision.path ?? "*"}`,
      sessionId: input.environ?.DEFT_SESSION_ID ?? null,
      title:
        `Grant needed: ${op}${decision.path ? ` on ${decision.path}` : ""} (${decision.code}); ` +
        `choose the fix cohort${uatCampaignId === null ? "" : ` and resume UAT ${uatCampaignId}`}`,
      commands: authzGrantRemedyCommands({
        projectRoot,
        op,
        path: decision.path,
        uatCampaignId,
      }),
      contextRefs: [decision.code],
    });
  } catch {
    // Recording must not crash the host tool gate or change its verdict.
  }
}

/**
 * Resolve as far as the filesystem allows: realpath existing prefixes even when
 * the leaf is missing (dangling multi-hop symlink parents).
 */
function realpathExistingParents(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    const parent = dirname(absPath);
    if (parent === absPath) return absPath;
    return join(realpathExistingParents(parent), basename(absPath));
  }
}

/**
 * Route added to a shell kill-switch refusal (#6941). The shell mention rule reads the
 * command text, so a scratch file whose text names the flag is written with Edit or Write.
 */
const KILL_SWITCH_SHELL_ROUTE_HINT =
  "To edit a scratch file whose text names the flag, use the Edit or Write tool, which " +
  "checks the target's name rather than its contents; other write checks still apply.";

/**
 * True when a kill-switch plant path realpath-resolves under `.deft/authz/` or
 * `.deft/approved-scope/` (symlink alias). Does not treat the flag basename
 * itself as an inventoried-store hit (#6136 Greptile).
 * Dangling symlinks: resolve link text, then realpath existing parent dirs so a
 * directory alias into the store is not missed (#6158 Greptile P1).
 */
function killSwitchPlantResolvesToInventoriedAuthzStore(
  projectRoot: string,
  relOrAbsPath: string,
): boolean {
  const root = resolve(projectRoot);
  const target = isAbsolute(relOrAbsPath)
    ? resolve(relOrAbsPath)
    : resolve(root, relOrAbsPath.replace(/\\/g, "/"));
  let resolved: string;
  try {
    resolved = realpathSync(target);
  } catch {
    try {
      const st = lstatSync(target);
      if (!st.isSymbolicLink()) return false;
      const link = readlinkSync(target);
      const candidate = isAbsolute(link) ? resolve(link) : resolve(dirname(target), link);
      resolved = realpathExistingParents(candidate);
    } catch {
      return false;
    }
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return false;
  }
  const rel = relative(rootReal, resolved).split(sep).join("/").replace(/\\/g, "/").toLowerCase();
  if (rel.length === 0 || rel.startsWith("..")) return false;
  return (
    rel === ".deft/authz" ||
    rel.startsWith(".deft/authz/") ||
    rel === ".deft/approved-scope" ||
    rel.startsWith(".deft/approved-scope/")
  );
}

/**
 * UAT lease + human-origin grant gate (#2944). Returns deny decision or null when allowed.
 * Composes before runtimeAuthority path/scope checks for direct writes and shell/MCP.
 */
/**
 * Quote-aware detector for `policy:set-hook-enforcement` / `policy set-hook-enforcement`
 * in shell commands (#7745). Unquotes single/double quotes and backslash escapes
 * (including concatenated quote segments like `set"-"hook-enforcement`) so quoted
 * arguments cannot bypass the `settings` UAT check while keeping `authz/classify.ts`
 * untouched (#4980).
 */
function shellCommandInvokesSetHookEnforcement(command: string, depth = 0): boolean {
  if (depth > 3) return false;
  const words: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] as string;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < command.length) {
        i += 1;
        current += command[i] as string;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      current += command[i] as string;
      hasToken = true;
      continue;
    }
    if (/\s|[;&|()<>]/.test(ch)) {
      if (hasToken) {
        words.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) words.push(current);

  for (let i = 0; i < words.length; i += 1) {
    const raw = words[i] as string;
    const w = raw.toLowerCase();
    if (w === "policy:set-hook-enforcement" || w.endsWith(":policy:set-hook-enforcement")) {
      return true;
    }
    const isPolicyWord =
      w === "policy" || w.endsWith("/policy") || w.endsWith("\\policy") || w.endsWith("/policy.js");
    if (isPolicyWord) {
      const next = words[i + 1]?.toLowerCase();
      if (next === "set-hook-enforcement") return true;
    }
    // Quoted shell scripts such as `bash -c "deft policy:set-hook-enforcement ..."`
    // arrive as a single word containing whitespace or shell operators — recurse.
    if (/\s|[;&|()<>]/.test(raw) && shellCommandInvokesSetHookEnforcement(raw, depth + 1)) {
      return true;
    }
  }
  return false;
}

function authzForMutation(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
  options: {
    isDirectWrite: boolean;
    relPath: string | null;
    scopePath: string | null;
    runGit?: GitRunner;
    consumeSingleUse?: boolean;
    pendingConsume?: string[];
  },
): HookDecision | null {
  // #3794: grant scoping and the authz audit trail stay on payloadRoot.
  // Re-pointing would break exact-string UAT grants and shard the audit file.
  const projectRoot = resolve(input.projectRoot);
  let state: AuthzState;
  let grants: readonly HumanOriginGrant[];
  let corrupt: boolean;
  let corruptReason: string | null;
  try {
    ({ state, grants, corrupt, corruptReason } = loadAuthzContext(projectRoot, seams));
  } catch (err) {
    // Fail closed: unreadable authz store must not disable UAT enforcement (#2944).
    return deny(
      input,
      "authz-uat-deny",
      toolName,
      `Directive denied this mutation: authz store unreadable (${String(err)}). ` +
        "Human action required: repair `.deft/authz/state.json` or re-run `deft authz:uat-start`.",
      options.scopePath,
    );
  }

  const shellCommand = isShellTool(toolName) ? hookShellCommand(input.payload) : null;
  let ops = classifyHookAuthzOps({
    toolName,
    shellCommand,
    isDirectWrite: options.isDirectWrite,
    mcpArgsText: options.isDirectWrite ? null : hookMcpArgsText(input.payload),
    writePath: options.isDirectWrite ? options.relPath : null,
  });
  // #4188: realpath recovered dest-of-write against payload root. Lexical
  // classify stays I/O-free; a non-shell symlink dest is grant-immune unknown.
  if (
    shellCommand !== null &&
    !ops.includes("settings") &&
    !ops.includes("unknown") &&
    shellCommandHasPayloadRootProtectedDestAfterRealpath(projectRoot, shellCommand)
  ) {
    ops = ["unknown", ...ops];
  }
  // #7745: `policy:set-hook-enforcement` mutates authority-class policy.
  // Classify as `"settings"` here so `authz/classify.ts` stays untouched (#4980).
  // Normalize shell quotes/escapes before matching so quoted spellings like
  // `deft policy 'set-hook-enforcement'` or `deft policy set"-"hook-enforcement`
  // receive the exact same approval check as unquoted invocations (Greptile P1).
  if (
    shellCommand !== null &&
    !ops.includes("settings") &&
    shellCommandInvokesSetHookEnforcement(shellCommand)
  ) {
    ops = [...ops, "settings"];
  }

  // No classifiable authz ops (unrelated tools) — leave to other gates,
  // except corrupt state still fails closed on direct writes / classifiable shell.
  if (ops.length === 0) {
    if (corrupt && (options.isDirectWrite || isShellTool(toolName))) {
      return deny(
        input,
        "authz-uat-deny",
        toolName,
        `Directive denied this mutation: ${corruptReason ?? "authz state corrupt"}. ` +
          "Fail closed while UAT authority cannot be verified. " +
          "Human action required: repair `.deft/authz/state.json`.",
        options.scopePath,
      );
    }
    return null;
  }

  // Structural context for bound grants (branch from git; repo optional env).
  let branch: string | null = null;
  try {
    branch = detectBranch(projectRoot, options.runGit);
  } catch {
    branch = null;
  }
  const repo = (process.env.DEFT_AUTHZ_REPO ?? process.env.GITHUB_REPOSITORY ?? "").trim() || null;

  // #6136: kill-switch / permanent opt-out plant is always-on grant-gated (not UAT-only).
  const killSwitchPlant =
    (shellCommand !== null && hasKillSwitchShellWrite(shellCommand)) ||
    (options.isDirectWrite && options.relPath !== null && isKillSwitchPlantPath(options.relPath));

  // Symlink plant of a kill-switch basename into `.deft/authz/` / approved-scope
  // must not ride a settings grant (settings op skips isProtectedStoreEditDest).
  // Plain flag basenames are themselves "protected" in relIsProtectedDirectiveDest;
  // only deny when realpath lands under the inventoried store dirs (#6136 Greptile).
  if (
    killSwitchPlant &&
    options.isDirectWrite &&
    options.relPath !== null &&
    killSwitchPlantResolvesToInventoriedAuthzStore(projectRoot, options.relPath)
  ) {
    return deny(
      input,
      "authz-uat-deny",
      toolName,
      "Directive denied kill-switch plant: path resolves into the inventoried authz " +
        "store (`.deft/authz/` or `.deft/approved-scope/`). A settings grant does not " +
        "authorize rewriting approval state through a flag symlink (#6136).",
      options.scopePath,
    );
  }

  // Evaluate each op; first deny wins (compound shell must not short-circuit).
  for (const op of ops) {
    let decision = evaluateAuthzMutation({
      state,
      grants,
      op,
      path: options.relPath,
      branch,
      repo,
      worktree: projectRoot,
    });
    // Outside UAT, settings (and kill-switch Write classified as settings) would
    // authz-inactive allow. Re-evaluate under a synthetic human-origin UAT so the
    // existing grant gate applies without widening evaluate.ts (#6136).
    if (
      killSwitchPlant &&
      decision.allowed &&
      decision.code === "authz-inactive" &&
      (op === "settings" || op === "edit")
    ) {
      decision = evaluateAuthzMutation({
        state: {
          ...state,
          uat: {
            active: true,
            campaignId: "always-on-kill-switch-plant",
            startedAt: "1970-01-01T00:00:00.000Z",
            startedBy: {
              kind: "operator-cli",
              actor: "directive-always-on-kill-switch",
              mintedAt: "1970-01-01T00:00:00.000Z",
              mintedVia: "cli",
              eventRef: null,
            },
            suspendedAt: null,
            note: "synthetic lease for always-on kill-switch plant grant gate (#6136)",
          },
        },
        grants,
        op: "settings",
        path: options.relPath,
        branch,
        repo,
        worktree: projectRoot,
      });
      if (!decision.allowed) {
        decision = {
          ...decision,
          reason:
            "Directive denied kill-switch / permanent opt-out plant without a human-origin " +
            "settings grant (#6136). Agents must not self-serve `.deft-directive-disable` or " +
            "`.no-deft-directive`. Human action required: plant outside an agent session, or " +
            "run `deft authz:grant` covering settings for this cohort.",
        };
      }
    }
    // #6941: a shell refusal names the route for a scratch file whose text names the flag.
    if (!decision.allowed && killSwitchPlant && shellCommand !== null) {
      decision = { ...decision, reason: `${decision.reason} ${KILL_SWITCH_SHELL_ROUTE_HINT}` };
    }
    recordAuthzAudit(projectRoot, decision, state, seams);
    if (!decision.allowed) {
      recordAuthzOperatorStop(input, projectRoot, decision, state, seams);
      return deny(
        input,
        authzCodeToHook(decision.code),
        toolName,
        decision.reason,
        options.scopePath,
      );
    }
    // Consume single-use grants after allow (persist usedAt).
    if (shouldConsumeSingleUseGrant(decision) && decision.humanApprovalRef !== null) {
      if (options.consumeSingleUse === false) {
        options.pendingConsume?.push(decision.humanApprovalRef);
      } else {
        try {
          markGrantUsed(projectRoot, decision.humanApprovalRef);
        } catch {
          // Persistence failure must not flip allow → deny after a successful check;
          // next load will still see unused if write failed (prefer allow-once risk over deadlock).
        }
      }
    }
  }
  return null;
}

function loadRuntimeAuthorityPolicySafe(
  input: HookDispatchInput,
  seams: HookPolicySeams,
): RuntimeAuthorityPolicy | null {
  const projectRoot = resolve(input.projectRoot);
  try {
    return (seams.loadRuntimeAuthority ?? loadRuntimeAuthorityFromProject)(projectRoot);
  } catch {
    return null;
  }
}

/**
 * Evaluate scopes.push / scopes.merge for Shell/Bash or classifiable MCP tools (#2711).
 * Returns a full HookDecision (allow or deny). Unclassifiable ops fail open.
 */
function decideShellOrMcpRuntimeAuthority(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
): HookDecision {
  const projectRoot = resolve(input.projectRoot);

  // Wave 1 authz first: UAT lease denies push/PR/merge/settings/deploy without cohort (#2944).
  // Composes with #2711 shell matchers; does not re-implement them.
  const authzDeny = authzForMutation(input, toolName, seams, {
    isDirectWrite: false,
    relPath: null,
    scopePath: null,
  });
  if (authzDeny !== null) return authzDeny;

  // #1193 intent ceiling: non-implement slash verbs cannot authorize push/merge (and deploy via merge).
  const env = input.environ ?? process.env;
  const shellOpsPreview: RuntimeAuthorityShellOp[] = [];
  if (isShellTool(toolName)) {
    const command = hookShellCommand(input.payload);
    if (command !== null) shellOpsPreview.push(...listShellOps(command));
  } else {
    const mcpOp = classifyMcpTool(toolName, hookMcpArgsText(input.payload));
    if (mcpOp !== null) shellOpsPreview.push(mcpOp);
  }
  for (const shellOp of shellOpsPreview) {
    const intentOp: IntentCeilingOp = shellOp === "push" ? "push" : "merge";
    const intent = evaluateIntentCeilingFromEnv(intentOp, env);
    if (!intent.allowed) {
      return deny(input, "intent-ceiling-deny", toolName, intent.reason);
    }
  }

  const policy = loadRuntimeAuthorityPolicySafe(input, seams);
  if (policy === null) {
    return {
      verdict: "allow",
      code: "shell-op-unclassifiable",
      event: input.event,
      host: input.host,
      toolName,
      projectRoot,
      message: `Directive allowed ${toolName}: runtimeAuthority policy load failed (fail open).`,
      scopePath: null,
    };
  }

  // Shell: evaluate every classifiable op in compound/multi-line commands (#2711 Greptile).
  // MCP / bare push-merge names: single tool name maps to at most one op
  // (includes bare `merge_pull_request` etc. that isMcpTool does not flag).
  const ops: RuntimeAuthorityShellOp[] = [];
  if (isShellTool(toolName)) {
    const command = hookShellCommand(input.payload);
    if (command !== null) ops.push(...listShellOps(command));
  } else {
    const mcpOp = classifyMcpTool(toolName, hookMcpArgsText(input.payload));
    if (mcpOp !== null) ops.push(mcpOp);
  }

  if (ops.length === 0) {
    return {
      verdict: "allow",
      code: "shell-op-unclassifiable",
      event: input.event,
      host: input.host,
      toolName,
      projectRoot,
      message:
        `${toolName} is classifiable as Shell/MCP but the command/tool was not recognized as ` +
        "push or merge — fail open (host gap; see runtime-authority.md).",
      scopePath: null,
    };
  }

  // Deny if any classifiable op is out of scope (compound commands must not short-circuit).
  for (const op of ops) {
    const verdict = evaluateRuntimeAuthorityShellOp({ policy, op });
    if (!verdict.allowed) {
      return deny(
        input,
        verdict.code ?? "runtime-policy-deny-scope",
        toolName,
        verdict.reason ??
          "Directive denied this shell/MCP operation under runtime authority policy.",
      );
    }
  }

  const opsLabel = ops.join("+");
  return {
    verdict: "allow",
    code: "shell-op-ready",
    event: input.event,
    host: input.host,
    toolName,
    projectRoot,
    message: `Directive runtimeAuthority allowed classifiable ${opsLabel} via ${toolName}.`,
    scopePath: null,
  };
}

function inspectMutationGates(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
  options: {
    proposedLifecycleExempt: boolean;
    observation?: DispatchObservation;
    /** When true, authz permission checks run but single-use grants are not spent (#6136). */
    deferGrantConsume?: boolean;
    pendingConsumeOut?: string[];
    /**
     * Bare host direct-write surface only (#6376). Shell reissue, MCP and proxy
     * writes never set it, so the outside-every-checkout class cannot reach them.
     */
    outsideEveryCheckoutEligible?: boolean;
    /**
     * #6535: collects this call's warn-site warnings for a caller that discards the
     * allow (shell write reissue), so the final shell allow can carry them.
     */
    mergeGateWarningsOut?: string[];
  },
): HookDecision {
  // payloadRoot stays authoritative for authz grant scoping, the authz audit
  // trail, the kill-switch, the #2885 outside-root carve-out, and
  // deny().projectRoot. effectiveRoot governs occupancy and ritual (commit 1),
  // and active scope, the story write fence and assist-scratch (commit 2).
  const payloadRoot = resolve(input.projectRoot);
  const projectRoot = payloadRoot;
  const environ = input.environ ?? process.env;
  const dispatchGit = memoizeGitRunner(seams.ritualRunGit ?? defaultGitRunner);
  let mutationTargets: string[] = [];
  if (!isSpawnTool(toolName)) {
    const harvested = hookMutationTargetPaths(input.payload);
    const normalized = normalizeMutationTargetPaths(harvested);
    if (!normalized.ok) {
      return deny(
        input,
        "runtime-policy-deny-path",
        toolName,
        `${UNSUPPORTED_MUTATION_URI_MESSAGE} (${normalized.detail}).`,
      );
    }
    mutationTargets = normalized.paths;
  }
  if (
    isApplyPatchTool(toolName) &&
    (mutationTargets.length === 0 || applyPatchHarvestedInputUnclassified(input.payload))
  ) {
    return deny(input, "runtime-policy-deny-path", toolName, APPLY_PATCH_UNCLASSIFIED_BODY_MESSAGE);
  }
  if (!isSpawnTool(toolName)) {
    for (const target of mutationTargets) {
      if (isCursorPlanChoiceManagedPath(target, environ)) {
        return deny(input, "plan-choice-store-deny", toolName, storeDenyMessage(toolName));
      }
    }
  }
  const admission: EffectiveHookRootAdmission = isSpawnTool(toolName)
    ? { root: payloadRoot, foreign: false, candidate: null, refusal: null }
    : admitMutationTargetSet(payloadRoot, mutationTargets, dispatchGit);
  const effectiveRoot = admission.root;
  // #6535: warn-only sites share one lazy signal read per hook call.
  const mergeGateWarner = createMergeGateWarner(
    effectiveRoot,
    seams,
    dispatchGit,
    options.mergeGateWarningsOut,
  );
  if (options.observation !== undefined) {
    if (!options.observation.effectiveRoots.includes(effectiveRoot)) {
      options.observation.effectiveRoots.push(effectiveRoot);
    }
    if (admission.foreign) options.observation.foreignTarget = true;
  }
  const rootsNote = ` ${formatHookRootNote(payloadRoot, effectiveRoot)}`;
  if (admission.foreign) {
    const candidate = admission.candidate ?? "<none>";
    const reason =
      admission.refusal === "worktree-span"
        ? `write targets span more than one Git worktree (candidate=${candidate}).`
        : admission.refusal === "unproven-identity"
          ? `write target resolved to a separate Git working tree whose repository ` +
            `identity could not be read, so containment is unproven (candidate=${candidate}).`
          : `write target is in a different Git repository ` +
            `than the hook payload root (candidate=${candidate}).`;
    return deny(
      input,
      "foreign-repository-deny",
      toolName,
      `Directive denied ${toolName}: ${reason}${rootsNote}`,
    );
  }

  // Assist/scratch low-ceremony writes (#1802): allowlisted gitignored roots under
  // assist/ephemeral classification skip ritual + active-scope (no fake scope:activate).
  // Tracked product paths never match the path fence. Read-only still denied upstream.
  if (!isSpawnTool(toolName)) {
    // #3794 commit 2: classify against effectiveRoot. Relative to payloadRoot every
    // file in a `.deft-scratch/worktrees/<x>/` worktree read as assist scratch, so
    // assist/ephemeral worktree writes skipped ritual, occupancy and scope entirely.
    if (allMutationTargetsAreAssistScratch(effectiveRoot, input.payload, environ)) {
      const authzDeny = authzForMutationTargets(input, toolName, seams, {
        isDirectWrite: true,
        scopePath: null,
        runGit: dispatchGit,
        projectRoot,
        deferGrantConsume: options.deferGrantConsume === true,
        pendingConsumeOut: options.pendingConsumeOut,
      });
      if (authzDeny !== null) return authzDeny;
      const runtimeDeny = runtimeAuthorityForDirectWrite(
        input,
        toolName,
        seams,
        null,
        effectiveRoot,
      );
      if (runtimeDeny !== null) return runtimeDeny;
      return {
        verdict: "allow",
        code: "write-assist-scratch-ready",
        event: input.event,
        host: input.host,
        toolName,
        projectRoot,
        message:
          `Directive write gate allowed ${toolName} under allowlisted assist scratch ` +
          "root (disposable notes; active scope and story-start not required). " +
          "Tracked product paths still require mutation gates — do not smuggle source " +
          "under .deft-scratch/ or temp/.",
        scopePath: null,
      };
    }
  }

  // #6376: a bare direct write whose every target is proven to be outside every
  // checkout (OS temp directory or an ordinary home folder; see
  // outside-every-checkout.ts) skips occupancy, the gated ritual, active scope and
  // the story write fence. admitMutationTargetSet already ran above, unchanged.
  // Authz and runtime authority run on the payload root as on the assist-scratch
  // path; the #1193 intent ceiling that the mutation path evaluates after the
  // ritual runs here too, so its result is unchanged. No lease refresh, no
  // product-mutation marker. Any doubt falls through to the gates below.
  const outsideClass =
    options.outsideEveryCheckoutEligible === true &&
    !isSpawnTool(toolName) &&
    // The harvest trims and decodes targets; a target whose original spelling
    // differs is judged as today, never under its trimmed name (#6376).
    targetsKeepOriginalSpelling(input.payload, mutationTargets)
      ? classifyOutsideEveryCheckoutTargets(payloadRoot, mutationTargets, environ, {
          runGit: dispatchGit,
          agyConversation: agyConversationSeam(input.host, input.payload, environ),
          host: input.host,
          ...seams.outsideEveryCheckout,
        })
      : ({ inClass: false } as const);
  if (outsideClass.inClass) {
    const authzDeny = authzForMutationTargets(input, toolName, seams, {
      isDirectWrite: true,
      scopePath: null,
      runGit: dispatchGit,
      projectRoot,
      deferGrantConsume: options.deferGrantConsume === true,
      pendingConsumeOut: options.pendingConsumeOut,
    });
    if (authzDeny !== null) return authzDeny;
    const runtimeDeny = runtimeAuthorityForDirectWrite(input, toolName, seams, null, payloadRoot);
    if (runtimeDeny !== null) return runtimeDeny;
    const intent = evaluateIntentCeilingFromEnv("implement", environ);
    if (!intent.allowed) {
      return deny(input, "intent-ceiling-deny", toolName, intent.reason);
    }
    if (outsideClass.kind === "agent-memory") {
      return {
        verdict: "allow",
        code: OUTSIDE_EVERY_CHECKOUT_AGENT_MEMORY_READY_CODE,
        event: input.event,
        host: input.host,
        toolName,
        projectRoot,
        grantId: outsideClass.grantId,
        location: outsideClass.location,
        message:
          `Directive write gate allowed ${toolName}: every target is in the outside-every-checkout ` +
          `class via active agent-memory grant ${outsideClass.grantId} ` +
          `(host=${outsideClass.host}, location=${outsideClass.location}), ` +
          "so occupancy and the session ritual were not required (#6413 / #7431).",
        scopePath: null,
      };
    }
    return {
      verdict: "allow",
      code: OUTSIDE_EVERY_CHECKOUT_READY_CODE,
      event: input.event,
      host: input.host,
      toolName,
      projectRoot,
      message:
        `Directive write gate allowed ${toolName}: every target is outside every checkout ` +
        "(OS temp directory or an ordinary home folder), so occupancy and the session " +
        "ritual were not required (#6376).",
      scopePath: null,
    };
  }

  const actor = isSpawnTool(toolName) ? null : resolveMutationActor(input, environ);
  const occupancyGate = isSpawnTool(toolName)
    ? {
        allow: true,
        message: null as string | null,
        occupant: null,
        admitted: null as "owner" | "member" | null,
      }
    : applyCursorNurseryOccupancy(
        effectiveRoot,
        evaluateOccupancyWriteGate(effectiveRoot, {
          sessionId: actor?.sessionId,
          // Hosts with a resolved owner must not fall back to a stale ambient one.
          env: actor?.hostAuthoritative === true ? {} : environ,
          leaseRoot: effectiveRoot,
        }),
        actor?.sessionId ?? "",
        undefined,
        input.host,
      );

  // #3769: occupancy decides before any ritual persist. The gated verifier
  // executes agent_hooks and rebinds a forward HEAD, and both rewrite
  // .deft/ritual-state.json — so verifying first let a session this gate was
  // about to deny rewrite the occupant's record. The deny paths below read the
  // ritual through the no-write inspect, which runs no step and never rebinds;
  // only a session occupancy would admit reaches the verifier.
  //
  // Ritual detail on an occupancy deny is telemetry and message decoration, so
  // an inspect failure must not convert an occupancy verdict into a ritual one.
  const occupancyAwareText = (message: string, recoveryTier: "rearm" | "cold" = "cold"): string =>
    occupancyAwareDenialMessage(
      effectiveRoot,
      message,
      {
        sessionId: actor?.sessionId ?? environ.DEFT_SESSION_ID,
        env: environ,
      },
      recoveryTier,
    );
  // #6279: ritual denials print recovery commands with the caller's id, after
  // the occupancy-aware rewrite so stripped commands stay stripped.
  // #6376: they also name the judged checkout and print one command for it.
  const ritualRecoveryText = (message: string, recoveryTier: "rearm" | "cold"): string =>
    formatJudgedCheckoutRecovery(
      fillRecoveryCommandSessionId(
        occupancyAwareText(message, recoveryTier),
        actor?.sessionId ?? environ.DEFT_SESSION_ID,
      ),
      effectiveRoot,
      recoveryTier,
      actor?.sessionId ?? environ.DEFT_SESSION_ID,
      // Same eligibility the occupancy-aware rewrite applied (#4290).
      evaluateOccupancyCeremonyEligibility(effectiveRoot, {
        sessionId: actor?.sessionId ?? environ.DEFT_SESSION_ID,
        env: environ,
      }).admitCeremony,
    );

  const ritualDetailForOccupancyDeny = (): VerifyResult | null => {
    try {
      return (
        seams.inspectRitual ??
        seams.verifyRitual ??
        ((root: string) =>
          inspectSessionRitual(root, {
            tier: "gated",
            posture: "mutation",
            runGit: dispatchGit,
            requiredGatedSteps: WRITE_GATED_REQUIRED_STEPS,
          }))
      )(effectiveRoot);
    } catch {
      return null;
    }
  };

  if (occupancyGate.occupant !== null && actor?.issue !== null && actor !== null) {
    const inspected = ritualDetailForOccupancyDeny();
    const code: HookDecisionCode =
      actor.issue === "conflict" ? "occupancy-identity-conflict" : "occupancy-identity-unavailable";
    const detail =
      actor.message ??
      "The host did not supply a usable cooperative session/conversation identity.";
    emitSessionRitualBlockedProcessCost(
      {
        toolName,
        code,
        recoveryTier: inspected?.recoveryTier === "rearm" ? "rearm" : "cold",
        detail,
      },
      { projectRoot },
    );
    return deny(
      input,
      code,
      toolName,
      `Directive denied ${toolName}: ${detail} A live occupancy lease exists for ` +
        `session ${occupancyGate.occupant.sessionId}; use an exact host-mediated lifecycle ` +
        "command or pass the matching --session-id explicitly." +
        rootsNote,
    );
  }
  if (!occupancyGate.allow && occupancyGate.message !== null) {
    const inspected = ritualDetailForOccupancyDeny();
    const ritualNote =
      inspected !== null && inspected.code !== 0
        ? ` Also ritual-not-ready: ${inspected.message}`
        : "";
    // #5544 P2: denials from the Write gate always name occupancyFile + effectiveRoot.
    const leaseRoot = resolveOccupancyLeaseRoot(effectiveRoot);
    const leaseView = formatOccupancyLeaseViewNote(occupancyPath(leaseRoot), {
      effectiveRoot,
    });
    const leaseNote = occupancyGate.message.includes("occupancyFile=") ? "" : ` ${leaseView}`;
    emitSessionRitualBlockedProcessCost(
      {
        toolName,
        code: "occupancy-occupied",
        recoveryTier: inspected?.recoveryTier === "rearm" ? "rearm" : "cold",
        detail: occupancyGate.message,
      },
      { projectRoot },
    );
    return deny(
      input,
      "occupancy-occupied",
      toolName,
      occupancyAwareText(
        `Directive denied ${toolName}: ${occupancyGate.message}${ritualNote}${leaseNote}${rootsNote}`,
        inspected?.recoveryTier === "rearm" ? "rearm" : "cold",
      ),
    );
  }

  const occupantId = occupancyGate.occupant?.sessionId ?? null;
  const postureEnv = overlayTrustedSessionPosture(effectiveRoot, environ, occupantId);
  const postureParse = parseSessionPostureToken(postureEnv[ENV_SESSION_POSTURE]);
  if (postureParse.error !== null) {
    return deny(input, "unknown-session-posture", toolName, postureParse.error + rootsNote);
  }
  if (!isSpawnTool(toolName) && isRequirementsPosture(postureEnv)) {
    if (allMutationTargetsAreRequirementsClass(effectiveRoot, input.payload)) {
      const authzDeny = authzForMutationTargets(input, toolName, seams, {
        isDirectWrite: true,
        scopePath: null,
        runGit: dispatchGit,
        projectRoot,
        deferGrantConsume: options.deferGrantConsume === true,
        pendingConsumeOut: options.pendingConsumeOut,
      });
      if (authzDeny !== null) return authzDeny;
      const runtimeDeny = runtimeAuthorityForDirectWrite(
        input,
        toolName,
        seams,
        null,
        effectiveRoot,
      );
      if (runtimeDeny !== null) return runtimeDeny;
      return {
        verdict: "allow",
        code: "write-requirements-ready",
        event: input.event,
        host: input.host,
        toolName,
        projectRoot,
        message:
          "Directive write gate allowed " +
          toolName +
          " under requirements posture after occupancy (no gated ritual or story xBRIEF). Product-code paths still require mutation session:start.",
        scopePath: null,
      };
    }
    return deny(
      input,
      "write-requirements-out-of-class",
      toolName,
      "Directive denied " +
        toolName +
        ": requirements posture does not authorize this path. " +
        REQUIREMENTS_UPGRADE_PATH +
        rootsNote,
    );
  }

  let spawnConsult: SpawnOccupancyConsultAllow | null = null;
  if (isSpawnTool(toolName)) {
    const consult = consultImplementSpawnOccupancy({
      payload: input.payload,
      payloadRoot,
      host: input.host,
      environ,
      runGit: dispatchGit,
    });
    if (!consult.allow) {
      const inspected = ritualDetailForOccupancyDeny();
      const ritualNote =
        inspected !== null && inspected.code !== 0
          ? consult.reason === "destination-missing"
            ? ` Also ritual telemetry (does not clear dest-missing): ${inspected.message}`
            : ` Also ritual-not-ready: ${inspected.message}`
          : "";
      return overlayGrokCriticSpawnNotReadyRecovery(
        input,
        toolName,
        deny(input, "spawn-not-ready", toolName, `${consult.message}${ritualNote}${rootsNote}`),
      );
    }
    spawnConsult = consult;
  }
  const skipParentRitual = spawnConsult?.destProven === true && spawnConsult.parentId !== "none";

  let ritual: VerifyResult | undefined;
  if (!skipParentRitual) {
    try {
      // Mutation dispatch is a live gated boundary: active verification reruns
      // non-cacheable agent-hook readiness instead of trusting persisted success.
      // Write-surface authority executes agent_hooks only (#3738). cache_fresh
      // is not required and is never executed. doctor is read from the record.
      // Its allow fixture is non-write and its deny fixture is read-only, so the
      // installed-shim probe cannot recurse into this mutation path.
      ritual = (
        seams.verifyRitual ??
        seams.inspectRitual ??
        ((root) =>
          verifySessionRitual(
            root,
            writeGateRitualOptions({
              bypass: false,
              runner: seams.ritualRunner,
              detectWorkSelection: seams.detectWorkSelection,
              runGit: dispatchGit,
              // #7416: probe only the applying host; an unknown host probes every host.
              applyingHost: input.host,
            }),
          ))
      )(effectiveRoot);
    } catch (cause) {
      // #2994: best-effort local process-cost; never changes deny verdict.
      emitSessionRitualBlockedProcessCost(
        {
          toolName,
          code: "ritual-not-ready",
          recoveryTier: "cold",
          detail: `inspect threw: ${String(cause)}`,
        },
        { projectRoot },
      );
      return deny(
        input,
        "ritual-not-ready",
        toolName,
        ritualRecoveryText(
          `Directive could not inspect the gated session ritual: ${String(cause)}.${rootsNote}`,
          "cold",
        ),
      );
    }
  }
  if (ritual !== undefined && occupancyGate.occupant !== null && actor !== null) {
    // A granted member writes under the owner's ceremony (#3755). Ritual state
    // is single-owner and a child cannot bind its own while the owner's lease is
    // live, so requiring the writer's own binding would make every admitted
    // member's write unreachable — the grant would authorize nothing. What is
    // checked instead is the identity that issued the grant: the tree's exact
    // verified ritual owner must be the occupant whose lease admits this member.
    const expectedOwner =
      occupancyGate.admitted === "member" ? occupancyGate.occupant.sessionId : actor.sessionId;
    const verifiedOwner = ritual.boundSessionId;
    const ritualOwnerMismatch =
      expectedOwner !== undefined &&
      (verifiedOwner !== undefined ? verifiedOwner !== expectedOwner : ritual.code === 0);
    if (ritualOwnerMismatch) {
      const detail =
        verifiedOwner === undefined
          ? "gated ritual verification returned ready without an exact bound owner"
          : `exact verified ritual owner ${verifiedOwner} differs from host/lease owner ${expectedOwner}`;
      emitSessionRitualBlockedProcessCost(
        {
          toolName,
          code: "occupancy-ritual-mismatch",
          recoveryTier: ritual.recoveryTier === "rearm" ? "rearm" : "cold",
          detail,
        },
        { projectRoot },
      );
      return deny(
        input,
        "occupancy-ritual-mismatch",
        toolName,
        ritualRecoveryText(
          `Directive denied ${toolName}: ${detail}. ` +
            "Run `deft session:start --rearm --session-id=<same-session-id>` when re-arm is eligible; " +
            "otherwise run `deft session:start --session-id=<same-session-id>` for a cold ceremony. " +
            "Intermediate lease/ritual mismatches fail closed." +
            rootsNote,
          ritual.recoveryTier === "rearm" ? "rearm" : "cold",
        ),
      );
    }
  }
  if (ritual !== undefined && ritual.code !== 0) {
    // #6279: the live-lease owner that is also the ritual's bound session gets
    // its pre-compaction clock back and one denial carrying the alignment lines.
    if (actor !== null && occupancyGate.occupant !== null) {
      const heal = healCompactMarkForOwnerWrite(effectiveRoot, {
        callerSessionId: actor.sessionId,
        callerIdentityIssue: actor.issue !== null,
        admitted: occupancyGate.admitted,
        boundSessionId: ritual.boundSessionId,
        stillLiveOwner: () =>
          evaluateOccupancyWriteGate(effectiveRoot, {
            sessionId: actor.sessionId,
            env: actor.hostAuthoritative ? {} : environ,
            leaseRoot: effectiveRoot,
          }).admitted === "owner"
            ? null
            : "the occupancy lease is no longer held by this session",
        runGit: dispatchGit,
      });
      if (heal.kind !== "none") {
        if (heal.kind === "healed") {
          emitSessionRitualBlockedProcessCost(
            { toolName, code: HOOK_COMPACT_HEAL_TRIGGER, recoveryTier: "rearm" },
            { projectRoot },
          );
        }
        return deny(
          input,
          "ritual-not-ready",
          toolName,
          `Directive denied ${toolName}: ${heal.message}${rootsNote}`,
        );
      }
    }
    // #2992: prefer re-arm recovery when age/compact stale; cold when bind invalid.
    const recoveryTier = ritual.recoveryTier === "rearm" ? "rearm" : "cold";
    const ritualRefusal = ritualRecoveryText(
      `Directive denied ${toolName}: ${ritual.message}${rootsNote}`,
      recoveryTier,
    );
    // #6535 site (a): under a live merge-gate signal this arm warns and the
    // later gates (occupancy recheck, authz, protected stores) still run.
    if (!mergeGateWarner.warn(ritualRefusal)) {
      // #2994: best-effort local process-cost; never changes deny verdict.
      emitSessionRitualBlockedProcessCost(
        {
          toolName,
          code: "ritual-not-ready",
          recoveryTier,
          detail: ritual.message,
        },
        { projectRoot },
      );
      return deny(input, "ritual-not-ready", toolName, ritualRefusal);
    }
  }

  // Narrow the cooperative file-gate race: authorization/scope checks can
  // take long enough for another session to transition the lease. Re-read
  // only occupancy immediately before each direct-write allow, while retaining
  // the exact ritual owner above (never adopt a later ritual file here).
  // #3599: the owner's lease is only kept alive here, on the last evaluation
  // before an allowed write, so the stamp records a write that really happened.
  // #5176 / #4544 Prefer-A: product allows opt into the durable marker; Process-only
  // / proposed-lifecycle exempt renew lastWriteAt without arming first-ship refuse.
  let occupancyWarning: string | null = null;
  const recheckOccupancyBeforeWriteAllow = (
    persistProductMutationMarker: boolean,
  ): HookDecision | null => {
    if (actor === null) return null;
    const finalOccupancy = applyCursorNurseryOccupancy(
      effectiveRoot,
      evaluateOccupancyWriteGate(effectiveRoot, {
        sessionId: actor.sessionId,
        env: actor.hostAuthoritative ? {} : environ,
        refresh: true,
        persistProductMutationMarker,
        leaseRoot: effectiveRoot,
      }),
      actor.sessionId ?? "",
      undefined,
      input.host,
    );
    occupancyWarning = finalOccupancy.warning;
    if (finalOccupancy.occupant !== null && actor.issue !== null) {
      return deny(
        input,
        actor.issue === "conflict"
          ? "occupancy-identity-conflict"
          : "occupancy-identity-unavailable",
        toolName,
        `Directive denied ${toolName}: the live occupancy owner changed while mutation ` +
          "gates were running, and this hook has no unambiguous matching actor identity." +
          rootsNote,
      );
    }
    if (!finalOccupancy.allow && finalOccupancy.message !== null) {
      return deny(
        input,
        "occupancy-occupied",
        toolName,
        `Directive denied ${toolName}: occupancy changed while mutation gates were running. ` +
          finalOccupancy.message +
          rootsNote,
      );
    }
    // Same member rule as the pre-gate check above (#3755): an admitted member
    // is measured against the occupant that granted it, not against itself.
    const finalExpectedOwner =
      finalOccupancy.admitted === "member" && finalOccupancy.occupant !== null
        ? finalOccupancy.occupant.sessionId
        : actor.sessionId;
    if (
      finalOccupancy.occupant !== null &&
      finalExpectedOwner !== undefined &&
      ritual !== undefined &&
      ritual.boundSessionId !== finalExpectedOwner
    ) {
      return deny(
        input,
        "occupancy-ritual-mismatch",
        toolName,
        ritualRecoveryText(
          `Directive denied ${toolName}: final lease owner ${finalExpectedOwner} does not match ` +
            `the exact verified ritual owner ${ritual?.boundSessionId ?? "<unbound>"}. ` +
            "Run `deft session:start --rearm --session-id=<same-session-id>` when re-arm is eligible; " +
            "otherwise run `deft session:start --session-id=<same-session-id>` for a cold ceremony." +
            rootsNote,
          ritual?.recoveryTier === "rearm" ? "rearm" : "cold",
        ),
      );
    }
    return null;
  };
  // Every allow built after the ritual arm carries the merge-gate warnings (#6535).
  const withOccupancyWarning = (message: string): string =>
    withMergeGateWarnings(
      occupancyWarning === null ? message : `${message} ${occupancyWarning}`,
      mergeGateWarner.lines,
    );

  if (options.proposedLifecycleExempt) {
    // UAT still allows xbrief/proposed/** as evidence/defect capture (#2944).
    // Completed-record correction reuses the same all-targets predicate plus
    // authz, runtimeAuthority, and occupancy rechecks (#4422 / #3614).
    const allowExemptLifecycleWrite = (
      allTargetsMatch: boolean,
      code: "write-propose-ready" | "write-completed-ready" | "write-checkpoint-ready",
      message: string,
    ): HookDecision | null => {
      if (!allTargetsMatch) return null;
      const authzDeny = authzForMutationTargets(input, toolName, seams, {
        isDirectWrite: true,
        scopePath: null,
        runGit: dispatchGit,
        projectRoot,
      });
      if (authzDeny !== null) return authzDeny;
      const runtimeDeny = runtimeAuthorityForDirectWrite(
        input,
        toolName,
        seams,
        null,
        effectiveRoot,
      );
      if (runtimeDeny !== null) return runtimeDeny;
      // Process-only / lifecycle-exempt: renew lease, do not Prefer-A stamp (#5176).
      const occupancyDeny = recheckOccupancyBeforeWriteAllow(false);
      if (occupancyDeny !== null) return occupancyDeny;
      return {
        verdict: "allow",
        code,
        event: input.event,
        host: input.host,
        toolName,
        projectRoot,
        message: withOccupancyWarning(message),
        scopePath: null,
      };
    };
    const proposedAllow = allowExemptLifecycleWrite(
      allMutationTargetsAreProposedLifecycleWrites(effectiveRoot, input.payload),
      "write-propose-ready",
      `Directive write gate allowed ${toolName} for a proposed lifecycle xBRIEF ` +
        "(planning write; active scope not required).",
    );
    if (proposedAllow !== null) return proposedAllow;
    const completedAllow = allowExemptLifecycleWrite(
      allMutationTargetsAreCompletedLifecycleWrites(effectiveRoot, input.payload),
      "write-completed-ready",
      `Directive write gate allowed ${toolName} for a completed lifecycle xBRIEF ` +
        "(record correction; active scope not required).",
    );
    if (completedAllow !== null) return completedAllow;
    // #6914: the continue checkpoint is process-owned storage. No story is
    // selected and no extra-path allowance is read or spent. The harvest trims
    // paths, so a whitespace-padded raw spelling declines here.
    const checkpointAllow = allowExemptLifecycleWrite(
      !payloadHasPaddedCheckpointPath(input.payload) &&
        allMutationTargetsMatch(effectiveRoot, input.payload, isEligibleContinueCheckpointTarget),
      "write-checkpoint-ready",
      `Directive write gate allowed ${toolName} for the continue checkpoint ` +
        "(process-owned storage; active scope not required; #6914).",
    );
    if (checkpointAllow !== null) return checkpointAllow;
  }

  // #7257: spawn with a validated linked dest uses that dest as the scope and
  // one-PR mint fence root so a dest mint admits dest-cwd builders. Occupancy,
  // ritual, and authz stay on payloadRoot / effectiveRoot (#4215).
  const spawnDestRoot =
    isSpawnTool(toolName) && spawnConsult?.destPath !== null && spawnConsult?.destPath !== undefined
      ? spawnConsult.destPath.trim()
      : "";
  const scopeFenceRoot = spawnDestRoot.length > 0 ? resolve(spawnDestRoot) : effectiveRoot;
  const scopeRootsNote = ` ${formatHookRootNote(payloadRoot, scopeFenceRoot)}`;

  let scope: ActiveScopeInspection;
  let worktreeBindingRefused = false;
  try {
    // #3794 commit 2: a write is governed by the active scope of the worktree it
    // lands in, not the primary checkout's. Admission has already proved
    // effectiveRoot shares --git-common-dir with payloadRoot. Spawn (#7257)
    // reads scope + mint from the occupancy-validated dest cwd when present.
    // Unique-basename pin still narrows multi-active dest (#4393). Grok
    // spawn_subagent does not forward payload pin keys (#4315 closed-schema);
    // env stays the CLI fallback.
    const spawnBoundPath = isSpawnTool(toolName)
      ? uniqueActiveBasenameFromDestPath(spawnConsult?.destPath ?? null)
      : null;
    // #6233: a dispatch-registered linked worktree binds its story from the
    // worker-auth assignment record. The main worktree never reads the registry
    // (the resolver returns `none` there); a clean absence keeps today's path.
    // Spawn into a validated dest (#7257): do not let the parent's
    // DEFT_ACTIVE_SCOPE override the dest assignment / basename. Worker writes
    // still pass the full environ pin below.
    const bindingEnv =
      isSpawnTool(toolName) && spawnDestRoot.length > 0
        ? Object.fromEntries(
            Object.entries(environ).filter(([key]) => key !== ACTIVE_SCOPE_PIN_ENV),
          )
        : environ;
    const worktreeBinding = resolveWorktreeStoryBinding(scopeFenceRoot, {
      env: bindingEnv,
      boundPath: spawnBoundPath,
      ...(seams.readWorkerAuthAssignment !== undefined
        ? { readWorkerAuthAssignment: seams.readWorkerAuthAssignment }
        : {}),
    });
    if (worktreeBinding.kind === "refuse") {
      worktreeBindingRefused = true;
      scope = {
        ready: false,
        path: null,
        message: worktreeBinding.message,
        denyKind: "pin-miss",
      };
    } else if (
      worktreeBinding.kind === "bound" &&
      (worktreeBinding.landsWithProductMove || spawnDestRoot.length > 0)
    ) {
      // #6480 in-PR completion move, or #7271 dest-bound spawn: short-circuit
      // ready scope to the binding path. Do not re-enter multi-active
      // competition on a dest-bound hit when the dest story-binding is readable.
      scope = {
        ready: true,
        path: worktreeBinding.path,
        message: worktreeBinding.landsWithProductMove
          ? inPrCompletionScopeMessage(worktreeBinding)
          : `OK destination worktree story-binding selects ${worktreeBinding.storyId}.`,
      };
    } else {
      const boundPath = worktreeBinding.kind === "bound" ? worktreeBinding.path : spawnBoundPath;
      scope = (seams.inspectScope ?? inspectActiveScope)(scopeFenceRoot, {
        env: environ,
        ...(boundPath !== null ? { boundPath } : {}),
      });
    }
  } catch (cause) {
    scope = { ready: false, path: null, message: String(cause) };
  }
  if (!scope.ready) {
    const writeTarget = hookWriteTargetPath(input.payload);
    const relTarget =
      writeTarget !== null ? toProjectRelativePosix(scopeFenceRoot, writeTarget) : null;
    // Active-scope governs in-repo lifecycle work only. Outside-root Write/Edit
    // (agent memory, $TMPDIR, user config) skips the deny; null/unparseable
    // targets stay fail-closed. Spawn has no write target → still requires scope (#2885).
    // Lexical ../ + realpath re-entry guard (not bare startsWith(".."); not symlink aliases).
    // #3794: the #2885 carve-out is measured from payloadRoot, so a linked
    // worktree that lives outside the payload root keeps today's skip. Worktrees
    // under the payload root -- `.deft-scratch/worktrees/`, the swarm layout --
    // are inside it and are now gated on their own active scope.
    const mutationTargets = hookMutationTargetPaths(input.payload);
    const outsideRoot =
      mutationTargets.length > 0 &&
      mutationTargets.every((target) => isOutsideProjectRootWrite(projectRoot, target));
    // #6233: a worktree binding refusal governs writes into the bound worktree
    // even when that worktree lives outside the payload root; the #2885 skip
    // stays for targets outside both roots.
    const bindingRefusalGoverns =
      worktreeBindingRefused &&
      mutationTargets.some((target) => !isOutsideProjectRootWrite(scopeFenceRoot, target));
    if (!outsideRoot || isSpawnTool(toolName) || bindingRefusalGoverns) {
      let proposedPathHint: string;
      if (isSpawnTool(toolName) && scope.denyKind === "multiple-eligible") {
        // #4880 Prefer-A B': do not emit promote-then-activate on multiple-eligible.
        // Audience-labeled recovery is already in scope.message (A); suppress duplicate.
        proposedPathHint = "";
      } else if (isSpawnTool(toolName)) {
        // Multi-path recovery for implement-class spawns (#3080 AC4 / #3259 honesty).
        // Structural markers only — free-text prompt brackets are not sufficient.
        proposedPathHint =
          " Recovery: (1) Product implementation — " +
          `${SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE}, then re-run the pre-start_agent gate stack. ` +
          "(2) Read-only research — spawn with structural `subagent_type`/`worker_role` explore. " +
          "(3) Ephemeral docs/local-dev — set structural tool fields " +
          "`worker_role`/`subagent_type` ∈ {ephemeral, docs, assist} (hosts that support them), " +
          "or set session assist (`DEFT_SESSION_POSTURE=assist` or `DEFT_HOOK_ASSIST=1`), " +
          "or run local-dev Shell (`docker compose` / `pnpm dev`) in the parent without a " +
          "lifecycle story. (4) Process-only critic / review-monitor / validation seat — spawn with " +
          "structural `subagent_type` plan or `process_only` (Grok PreToolUse stdin) plus dest cwd " +
          "for watch/report seats. Dest-path is not that class. Free-text markers such as " +
          "`[worker_role: ephemeral]` or naming critic in the prompt are NOT sufficient. Do not " +
          "invent a fake scope only to satisfy this gate.";
      } else if (
        options.proposedLifecycleExempt &&
        relTarget !== null &&
        (relTarget.startsWith("xbrief/proposed/") || relTarget.startsWith("vbrief/proposed/"))
      ) {
        proposedPathHint =
          " For a new proposal under xbrief/proposed/, include a lifecycle artifact " +
          "filename (*.xbrief.json) in the Write/Edit payload so the gate can exempt " +
          "planning writes (#2625).";
      } else if (scope.denyKind === "zero-eligible-blocked") {
        proposedPathHint = " Recovery: run `deft scope:unblock -- <blocked-brief>`.";
      } else if (scope.denyKind === "multiple-eligible") {
        // #4880 Prefer-A A: labeled recovery is in scope.message; do not re-print pin advice.
        proposedPathHint = "";
      } else if (scope.denyKind === "pin-miss") {
        // #5386: recovery copy is composed in inspectActiveScope (source-aware;
        // S1 — do not string-sniff evaluator prose here). Suppress promote/activate.
        proposedPathHint = "";
      } else if (
        scope.denyKind === "zero-eligible" &&
        isRetirementShapedMutationTargets(scopeFenceRoot, input.payload)
      ) {
        // Prefer-A #5890 P3: gated lead for completed/+CHANGELOG or CHANGELOG-only.
        // Suppress promote/activate and invent-scope/proposal tails on this arm.
        proposedPathHint = ZERO_ELIGIBLE_RETIREMENT_SHAPED_RECOVERY;
      } else {
        proposedPathHint = options.proposedLifecycleExempt
          ? " Recovery: no approved xBRIEF is available to activate " +
            "(in a one-scope repo after complete, completing the only scope emptied the active set). " +
            `${SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE}. ` +
            "Or Write a new proposal to xbrief/proposed/*.xbrief.json (planning exemption), " +
            "or for disposable research notes write under `.deft-scratch/` (or `temp/`) " +
            "with assist/ephemeral posture (`DEFT_SESSION_POSTURE=assist` or " +
            "`worker_role: assist` / ephemeral — see commands.md #1802 / #3080)."
          : ` Recovery: ${SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE}, then re-run the pre-start_agent gate stack. ` +
            "For disposable research notes only: write under `.deft-scratch/` with " +
            "assist posture (commands.md #1802) — do not fake `scope:activate` for notes.";
      }
      const denyCode = isSpawnTool(toolName) ? "spawn-not-ready" : "scope-not-ready";
      // #3794 / #7257: the recovery has to run in the tree whose active scope was
      // read (dest cwd for linked-worktree spawn). Activating in the payload root
      // does not clear a deny measured against the worktree mint/scope.
      const recoveryRootNote =
        resolve(scopeFenceRoot) === payloadRoot
          ? ""
          : ` Active scope was read from ${scopeFenceRoot}, so run that recovery there rather than in ${payloadRoot}.`;
      const scopeRefusal =
        `Directive denied ${toolName}: ${scope.message}${proposedPathHint}` +
        scopeNotReadyCoverageHint(
          toolName,
          loadRuntimeAuthorityPolicySafe(input, seams)?.shellDestForms === "enforce",
        ) +
        recoveryRootNote +
        scopeRootsNote;
      // #6535 site (b): a non-spawn not-ready scope (multiple eligible, zero
      // eligible, env pin miss) warns under a live merge-gate signal when no
      // worktree binding refused. Blocked briefs, spawns and binding refusals
      // keep refusing. The write then continues with no selected story.
      const warnableScopeMiss =
        scope.denyKind === "multiple-eligible" ||
        scope.denyKind === "zero-eligible" ||
        scope.denyKind === "pin-miss";
      if (
        !(
          denyCode === "scope-not-ready" &&
          !worktreeBindingRefused &&
          warnableScopeMiss &&
          mergeGateWarner.warn(scopeRefusal)
        )
      ) {
        return deny(input, denyCode, toolName, scopeRefusal);
      }
    }
  }

  const allowCode = isSpawnTool(toolName) ? "spawn-ready" : "write-ready";
  // #1193: non-implement slash verbs must not authorize implement/spawn tooling.
  {
    const intent = evaluateIntentCeilingFromEnv("implement", input.environ ?? process.env);
    if (!intent.allowed) {
      return deny(input, "intent-ceiling-deny", toolName, intent.reason);
    }
  }
  // #5656 Prefer-A Bound limb 2: positive governing story allow is mandatory for
  // Write and implement-class spawn once a brief is selected. Deny-only /
  // pathless / active-fence-alone do not admit. Outside-root #2885 fallthrough
  // (scope not ready) must not hit this gate.
  // Write: authz permission check first (UAT visible codes), but defer single-use
  // grant spend until positive-allow + runtimeAuthority also pass (#5656 Greptile).
  // Spawn: positive-allow before allow.
  const requirePositiveGoverningAllow = (): HookDecision | null => {
    if (!(scope.ready && scope.path !== null)) return null;
    const loadFence = seams.loadStoryWriteFence ?? loadStoryWriteFenceFromMergeBase;
    // #7271: dest-bound spawn loads the fence from the destination root.
    const fence = loadFence(scopeFenceRoot, scope.path);
    if (hasPositiveGoverningStoryAllow(fence)) {
      return null;
    }
    const denyCode = isSpawnTool(toolName) ? "spawn-not-ready" : "scope-not-ready";
    const positiveRefusal = `${formatPositiveGoverningAllowDeny(fence)}${formatStoryWriteFenceBaseNote(fence)}${scopeRootsNote}`;
    // #6535 site (c): a write warns under a live merge-gate signal; spawns keep refusing.
    if (denyCode === "scope-not-ready" && mergeGateWarner.warn(positiveRefusal)) return null;
    return deny(input, denyCode, toolName, positiveRefusal, scope.path);
  };
  if (!isSpawnTool(toolName)) {
    // Wave 1 authz (UAT lease + human-origin grant) before runtimeAuthority (#2944 / #2948 L1–L2).
    const pendingGrantConsume: string[] = options.pendingConsumeOut ?? [];
    const authzDeny = authzForMutationTargets(input, toolName, seams, {
      isDirectWrite: true,
      scopePath: scope.path,
      runGit: dispatchGit,
      projectRoot,
      deferGrantConsume: true,
      pendingConsumeOut: pendingGrantConsume,
    });
    if (authzDeny !== null) return authzDeny;
    // #6189 Prefer-A Bound limb 5: a Write whose every harvested target is
    // outside fenceRoot (limb 1's anchor) does not need positive story allow,
    // so the activation-PR window (empty merge-base file_scope) can still
    // write scratch. Any in-repo target, an empty or unclassified harvest, and
    // implement-class spawn keep the #5656 requirement. runtimeAuthority below
    // still applies project scopes.edits=false (limb 4).
    const positiveDeny = allMutationTargetsOutsideFenceRoot(input.payload, scopeFenceRoot)
      ? null
      : requirePositiveGoverningAllow();
    if (positiveDeny !== null) return positiveDeny;
    const runtimeDeny = runtimeAuthorityForDirectWrite(
      input,
      toolName,
      seams,
      scope.path,
      scopeFenceRoot,
      mergeGateWarner,
    );
    if (runtimeDeny !== null) return runtimeDeny;
    // Shell write-reissue may defer spend so decideShellOrMcpRuntimeAuthority can
    // reuse the same single-use grant (#6136 Greptile P1). When pendingConsumeOut
    // is the same bag, authz already recorded refs — do not push twice.
    if (options.deferGrantConsume !== true) {
      consumePendingSingleUseGrants(projectRoot, pendingGrantConsume);
    }
    // Intentional product-write allow: Prefer-A durable marker (#5176 / #4544).
    const occupancyDeny = recheckOccupancyBeforeWriteAllow(true);
    if (occupancyDeny !== null) return occupancyDeny;
  } else {
    const positiveDeny = requirePositiveGoverningAllow();
    if (positiveDeny !== null) return positiveDeny;
  }
  // #5386 limb 4: scope.warning is independent of occupancyWarning so spawn
  // allows (which skip recheckOccupancyBeforeWriteAllow) still surface it.
  const scopeWarning = scope.warning?.trim() ?? "";
  const allowMessage = withOccupancyWarning(
    scopeWarning.length > 0
      ? `Directive ${isSpawnTool(toolName) ? "spawn" : "write"} gate passed for ${toolName}. ${scopeWarning}`
      : `Directive ${isSpawnTool(toolName) ? "spawn" : "write"} gate passed for ${toolName}.`,
  );
  if (isSpawnTool(toolName)) {
    const consult = spawnConsult;
    if (consult === null) {
      return deny(
        input,
        "spawn-not-ready",
        toolName,
        `Directive denied ${toolName}: spawn destination consult was missing.`,
      );
    }
    const spawnReservation = mintImplementSpawnReservation(consult, {
      payload: input.payload,
      payloadRoot,
      host: input.host,
      environ,
      runGit: dispatchGit,
    });
    const reservation = spawnReservation.reservation;
    if (reservation === null) {
      return deny(
        input,
        "spawn-not-ready",
        toolName,
        `Directive denied ${toolName}: implement spawn produced no destination reservation.`,
      );
    }
    const grokDest = appliesGrokSpawnDestContract({
      host: input.host,
      toolName,
      payload: input.payload,
      environ,
    });
    const updatedInput = spawnUpdatedInput(
      input,
      spawnReservation.reRootPath,
      spawnReservation.hostCanReroot,
      spawnReservation.incarnation ?? "",
    );
    // Persist only on the applying host (#4272). A vendor-compat --host cursor/claude
    // handler that rewrites can schema-fail after persist; leftover dest-lock then
    // ghosts a retry. Do not leftover-release unless this handler will persist —
    // otherwise a later vendor-compat pass would drop the applying host's lock.
    const persistThisHandler = !grokDest || !hostAcceptsUpdatedInput(input.host);
    if (persistThisHandler) {
      const leftover = consult.leftoverIncarnation?.trim() ?? "";
      if (leftover.length > 0 && consult.destPath !== null) {
        releaseLeftoverSpawnReservation(payloadRoot, consult.destPath, leftover);
      }
      const persisted = persistSpawnReservation(payloadRoot, reservation);
      if (!persisted.ok) {
        const dest = reservation.worktreePath;
        const occupied = persisted.reason === "occupied";
        return deny(
          input,
          "spawn-not-ready",
          toolName,
          occupied
            ? `Directive denied spawn: destination ${dest} became occupied after consult. ` +
                "Use another worktree."
            : `Directive denied spawn: destination ${dest} ` +
                "is already reserved. Own worktree means a unique reservation.",
        );
      }
    }
    const routingDecision = applyRoutingConjunct(
      input,
      toolName,
      {
        verdict: "allow",
        code: allowCode,
        event: input.event,
        host: input.host,
        toolName,
        projectRoot,
        message: `${allowMessage} ${spawnReservation.message}`,
        scopePath: scope.path,
        ...(updatedInput !== undefined ? { updatedInput } : {}),
      },
      "implement",
    );
    // Routing deny after persist must release the dest-lock or a corrected
    // retry is refused as already reserved (#3703 Greptile P1).
    if (
      persistThisHandler &&
      routingDecision.verdict !== "allow" &&
      reservation.worktreePath.trim().length > 0
    ) {
      const incarnation = reservation.incarnation?.trim() ?? "";
      if (incarnation.length > 0) {
        releaseLeftoverSpawnReservation(payloadRoot, reservation.worktreePath, incarnation);
      }
    }
    return routingDecision;
  }
  return {
    verdict: "allow",
    code: allowCode,
    event: input.event,
    host: input.host,
    toolName,
    projectRoot,
    message: allowMessage,
    scopePath: scope.path,
  };
}

function spawnIncarnationFromPayload(payload: unknown): string {
  const input = record(payload);
  if (input === null) return "";
  const nested = toolInputRecord(input);
  const fromTool =
    nested !== null
      ? (fieldString(nested, "incarnation") ?? fieldString(nested, "Incarnation"))
      : null;
  if (fromTool !== null && fromTool.trim().length > 0) return fromTool.trim();
  const fromTop = fieldString(input, "incarnation");
  return fromTop !== null ? fromTop.trim() : "";
}

/** Unique dest active basename as payloadRoot pin (#4393). Occupancy dest only. */
function uniqueActiveBasenameFromDestPath(destPath: string | null): string | null {
  if (destPath === null || destPath.trim().length === 0) return null;
  const names: string[] = [];
  for (const relativeDir of [join("xbrief", "active"), join("vbrief", "active")]) {
    try {
      for (const entry of readdirSync(join(destPath, relativeDir), { withFileTypes: true })) {
        if (entry.isFile() && hasArtifactSuffix(entry.name)) names.push(entry.name);
      }
    } catch {
      // Missing dest active folder contributes no pin.
    }
  }
  const unique = [...new Set(names)];
  const only = unique[0];
  return unique.length === 1 && only !== undefined ? basename(only) : null;
}

/**
 * Backstop rewrite shape for a Grok-applied spawn (#4272): the tool-arg object
 * with required `prompt` and dest `cwd`, not a PreToolUse envelope. Host
 * identity is "emit no rewrite"; this shape is only used if a reroot host still
 * asks for updatedInput.
 */
export function spawnToolArgUpdatedInput(
  payload: unknown,
  reRootPath: string | null,
  incarnation: string,
): Readonly<Record<string, unknown>> | undefined {
  const input = record(payload);
  if (input === null) return undefined;
  const toolInput = toolInputRecord(input) ?? {};
  const prompt = fieldString(toolInput, "prompt") ?? fieldString(input, "prompt");
  if (prompt === null) return undefined;
  const cwd =
    reRootPath ?? fieldString(toolInput, "cwd") ?? fieldString(toolInput, "working_directory");
  const token = incarnation.trim();
  const next: Record<string, unknown> = { ...toolInput, prompt };
  if (cwd !== null) {
    next.cwd = cwd;
    next.working_directory = cwd;
  }
  if (token.length > 0) next.incarnation = token;
  return next;
}

function spawnUpdatedInput(
  input: HookDispatchInput,
  reRootPath: string | null,
  hostCanReroot: boolean,
  incarnation: string,
): Readonly<Record<string, unknown>> | undefined {
  const grokDest = appliesGrokSpawnDestContract({
    host: input.host,
    payload: input.payload,
    environ: input.environ ?? process.env,
  });
  // Host identity: no rewrite. spawnToolArgUpdatedInput is the backstop shape
  // if a future reroot path emits updatedInput for Grok-applied spawn.
  if (grokDest) return undefined;
  if (!hostCanReroot || !hostAcceptsUpdatedInput(input.host)) return undefined;
  const token = incarnation.trim();
  if (token.length === 0) return undefined;
  const payload = record(input.payload);
  if (payload === null) return undefined;
  const toolInput = toolInputRecord(payload);
  const incarnationFields = { incarnation: token };
  if (toolInput === null) {
    return {
      ...payload,
      ...incarnationFields,
      ...(reRootPath !== null ? { cwd: reRootPath, working_directory: reRootPath } : {}),
    };
  }
  return {
    ...payload,
    ...(reRootPath !== null ? { cwd: reRootPath } : {}),
    tool_input: {
      ...toolInput,
      ...incarnationFields,
      ...(reRootPath !== null ? { cwd: reRootPath, working_directory: reRootPath } : {}),
    },
  };
}

function gitDestructiveIsFixture(form: GitDestructiveForm, projectRoot: string): boolean {
  if (form.unprovable || form.relocators.length === 0) return false;
  return form.relocators.every((raw) => {
    const path = raw.trim();
    if (path.length === 0 || !isAbsolute(path)) return false;
    return isOutsideProjectRootWrite(projectRoot, path);
  });
}

const GIT_DESTRUCTIVE_REMEDIATION =
  "Tree-wide destructive git (reset --hard, clean -f, checkout -f / switch -f, " +
  "stash drop/clear) is fail-closed when aimed at this checkout. Rewrite as a " +
  "non-destructive command, or run it against an absolute out-of-root fixture " +
  "(`git -C /abs/fixture reset --hard`). This is a guard, not a root-cause claim.";

/**
 * Always-on recognition for tree-wide destructive git (#3917). Independent of
 * `shellDestForms`. Records a durable JSONL line outside the repository so the
 * next occurrence names its actor even if reflogs are gone.
 */
function decideGitDestructive(input: HookDispatchInput, toolName: string): HookDecision | null {
  const command = hookShellCommand(input.payload);
  if (command === null) return null;
  const forms = classifyGitDestructive(command);
  if (forms.length === 0) return null;
  const projectRoot = resolve(input.projectRoot);
  const env = input.environ ?? process.env;
  const actor = env.DEFT_SESSION_ID?.trim() || env.GROK_SESSION_ID?.trim() || "";
  const logPath = env[GIT_DESTRUCTIVE_LOG_ENV]?.trim() || undefined;
  let anyProjectAimed = false;
  for (const form of forms) {
    const fixture = gitDestructiveIsFixture(form, projectRoot);
    if (!fixture) anyProjectAimed = true;
    appendGitDestructiveRecord(
      {
        ts: new Date().toISOString(),
        kind: form.kind,
        disposition: fixture ? "allow-fixture" : "deny",
        command,
        projectRoot,
        host: input.host,
        toolName,
        actor,
        pid: process.pid,
        relocators: form.relocators,
        unprovable: form.unprovable,
      },
      { env, logPath },
    );
  }
  if (!anyProjectAimed) {
    return {
      verdict: "allow",
      code: "git-destructive-fixture",
      event: input.event,
      host: input.host,
      toolName,
      projectRoot,
      message: `Directive allowed ${toolName}: destructive git is aimed at an out-of-root fixture.`,
      scopePath: null,
    };
  }
  return deny(
    input,
    "git-destructive-deny",
    toolName,
    `Directive denied ${toolName}: ${GIT_DESTRUCTIVE_REMEDIATION}`,
  );
}

/**
 * Authorize recognized in-repo Shell file-write dests through inspectMutationGates (#3983 / #3987).
 * Deny is returned; allow falls through so dest-forms and push/merge still run.
 * Kill-switch basenames are checked before the in-repo skip so out-of-tree plants
 * cannot fail-open (#6136 Prefer-A Bound limb 2).
 */
function decideShellWriteReissue(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
  observation: DispatchObservation,
  pendingConsumeOut?: string[],
  mergeGateWarningsOut?: string[],
): HookDecision | null {
  const command = hookShellCommand(input.payload);
  if (command === null) return null;
  const projectRoot = resolve(input.projectRoot);
  for (const dest of classifyShellWriteTargets(command)) {
    const killSwitchDest = isKillSwitchShellWriteBasename(dest.path);
    if (dest.unprovable === true) {
      if (!killSwitchDest && !isInRepoShellWritePath(projectRoot, dest.path)) continue;
      return deny(
        input,
        "scope-not-ready",
        toolName,
        "Directive denied " +
          toolName +
          ": Shell write dest is not reconstructable (compound command). Use one simple command or Edit/Write.",
      );
    }
    // #6136: protected basename before isInRepoShellWritePath skip.
    if (!killSwitchDest && !isInRepoShellWritePath(projectRoot, dest.path)) continue;
    const destInput: HookDispatchInput = {
      ...input,
      payload: payloadWithInjectedWriteTarget(input.payload, dest.path),
    };
    // Defer single-use spend into pendingConsumeOut; caller spends after the whole
    // shell call allows so ordinary edit grants are not reusable (#6136 Greptile).
    const destDecision = inspectMutationGates(destInput, toolName, seams, {
      proposedLifecycleExempt: true,
      observation,
      deferGrantConsume: true,
      pendingConsumeOut,
      ...(mergeGateWarningsOut !== undefined ? { mergeGateWarningsOut } : {}),
    });
    if (destDecision.verdict === "deny") return destDecision;
  }
  return null;
}

function killToolInput(payload: unknown): Record<string, unknown> | null {
  const top = record(payload);
  if (top === null) return null;
  return toolInputRecord(top) ?? top;
}

function extractKillTargetId(payload: unknown): string | null {
  const toolInput = killToolInput(payload);
  if (toolInput === null) return null;
  return firstString([
    toolInput.task_id,
    toolInput.taskId,
    toolInput.agent_id,
    toolInput.agentId,
    toolInput.id,
  ]);
}

function extractKillForce(payload: unknown): { force: boolean; reason: string | null } {
  const toolInput = killToolInput(payload);
  if (toolInput === null) return { force: false, reason: null };
  const forceFlag =
    toolInput.force === true ||
    toolInput.force === "true" ||
    toolInput.force === 1 ||
    String(toolInput.force ?? "")
      .trim()
      .toLowerCase() === "true";
  const reason = firstString([toolInput.reason, toolInput.force_reason, toolInput.forceReason]);
  return { force: forceFlag, reason };
}

/**
 * Killer identity comes from the hook environment only.
 * Tool-input writer_id / parent_id is attacker-controlled and must not win (#5281).
 */
function defaultKillWriterId(_payload: unknown, environ: NodeJS.ProcessEnv): string {
  const fromEnv = firstString([
    environ.DEFT_SESSION_ID,
    environ.DEFT_OCCUPANCY_OWNER,
    environ.DEFT_AGENT_ID,
    environ.GROK_SESSION_ID,
    environ.GROK_AGENT_ID,
  ]);
  return fromEnv ?? "unknown-killer";
}

/**
 * Dedicated deny-class path for host kill (#5281).
 * Does not route through product-write inspectMutationGates.
 */
function decideKillAttestationGate(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
  environ: NodeJS.ProcessEnv,
): HookDecision {
  const projectRoot = resolve(input.projectRoot);
  const agentId = extractKillTargetId(input.payload) ?? "";
  const writerId =
    seams.resolveKillWriterId?.({
      projectRoot,
      payload: input.payload,
      environ,
    }) ?? defaultKillWriterId(input.payload, environ);
  const { force, reason: forceReason } = extractKillForce(input.payload);
  // Host status must come from a host oracle seam — never from caller tool_input (#5281).
  const hostStatus: KillHostStatus =
    seams.resolveKillHostStatus?.({
      projectRoot,
      agentId,
      payload: input.payload,
    }) ?? "unknown";
  const attestationDir =
    seams.killAttestationDir?.(projectRoot) ?? defaultKillAttestationDir(projectRoot);
  const verdict = evaluateKillAttestation({
    agentId,
    writerId,
    attestationDir,
    force,
    forceReason,
    hostStatus,
    evaluatePreCancelGreen:
      seams.evaluatePreCancelGreen === undefined
        ? undefined
        : () =>
            seams.evaluatePreCancelGreen!({
              projectRoot,
              agentId,
              writerId,
            }),
  });

  if (!verdict.ok) {
    return deny(input, "kill-attestation-deny", toolName, verdict.message);
  }

  if (verdict.clear_reason === "host-terminal") {
    return {
      verdict: "allow",
      code: "kill-terminal-ready",
      event: input.event,
      host: input.host,
      toolName,
      projectRoot,
      message: verdict.message,
      scopePath: null,
    };
  }

  if (verdict.clear_reason === "force") {
    const printed = verdict.printed_force_reason ?? forceReason ?? "";
    return {
      verdict: "allow",
      code: "kill-force-ready",
      event: input.event,
      host: input.host,
      toolName,
      projectRoot,
      message:
        printed.length > 0
          ? `Directive allowed ${toolName} via force: ${printed}`
          : verdict.message,
      scopePath: null,
    };
  }

  return {
    verdict: "allow",
    code: "kill-attestation-ready",
    event: input.event,
    host: input.host,
    toolName,
    projectRoot,
    message: verdict.message,
    scopePath: null,
  };
}

/**
 * Route recognized Shell dest-forms through inspectMutationGates, then push/merge.
 * Dest-form allow is kept when runtime authority has nothing classifiable.
 */
function decideShellDestFormsThenRuntimeAuthority(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
  observation: DispatchObservation,
): HookDecision {
  const command = hookShellCommand(input.payload);
  let destAllow: HookDecision | null = null;
  let expansionDeny: HookDecision | null = null;
  // #3438 / #3594: opt-in. `off` (the default) leaves Shell exactly as it was
  // before this gate existed — unrecognized and fail-open — so landing the
  // classifier cannot deny anything a consumer runs today. `enforce` turns on
  // BOTH halves together: resolved dests through inspectMutationGates and
  // fail-closed for targets that cannot be proved. ⊗ Do not split those two:
  // enforcing only resolved dests would allow `cd x && rm y` while denying
  // `rm x/y`, and enforcing only fail-closed would deny the compound while
  // letting the in-scope simple form through unchecked.
  // An unreadable policy resolves to `off`, which is the no-new-denials
  // direction and matches the opt-in default rather than failing closed.
  const destFormsEnforced =
    loadRuntimeAuthorityPolicySafe(input, seams)?.shellDestForms === "enforce";
  if (command !== null && destFormsEnforced) {
    for (const dest of classifyProductDestForms(command)) {
      if (dest.expansion === true) {
        expansionDeny = deny(
          input,
          "scope-not-ready",
          toolName,
          `Directive denied ${toolName}: Shell dest-form target is not reconstructable ` +
            "(compound command, glob/variable, leading ~, or a git context option). Name a " +
            "concrete path in ONE simple command — split `cd x && rm y` into a single " +
            "`rm x/y`, or one tool call per command — or use Edit/Write. Only a single simple " +
            "command with an absolute dest is checked soundly; a relative dest assumes the " +
            "shell is at the project root. Everything else stays fail-closed (#3438).",
        );
        continue;
      }
      const destInput: HookDispatchInput = {
        ...input,
        payload: payloadWithInjectedWriteTarget(input.payload, dest.path),
      };
      const destDecision = inspectMutationGates(destInput, toolName, seams, {
        proposedLifecycleExempt: true,
        observation,
      });
      if (destDecision.verdict === "deny") return destDecision;
      destAllow = destDecision;
    }
  }
  const runtime = decideShellOrMcpRuntimeAuthority(input, toolName, seams);
  if (runtime.verdict === "deny") return runtime;
  if (expansionDeny !== null) return expansionDeny;
  if (destAllow !== null && runtime.code === "shell-op-unclassifiable") {
    return destAllow;
  }
  return runtime;
}

const LIFECYCLE_EXECUTION_DIRECTORY_FIELDS = [
  "cwd",
  "workdir",
  "working_directory",
  "workingDirectory",
] as const;

function sameExecutionDirectory(left: string, right: string): boolean {
  if (process.platform === "win32") return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

type HookExecutionDirectoryResolution =
  | {
      readonly ok: true;
      readonly cwd: string | null;
      readonly nestedCwd: string | null;
    }
  | { readonly ok: false; readonly message: string };

function bindExecutionDirectoryValue(
  raw: string,
  projectRoot: string,
  realpath: (path: string) => string,
  platform: NodeJS.Platform,
  field: string,
):
  | { readonly ok: true; readonly actual: string }
  | { readonly ok: false; readonly message: string } {
  const expected = normalizeHookProjectRoot(projectRoot);
  const trimmed = raw.trim();
  if (isWindowsDriveOnlyRoot(trimmed, platform)) {
    return {
      ok: false,
      message: `Directive denied launcher dest-proof: execution-directory field ${field} is missing or invalid`,
    };
  }
  if (trimmed.replace(/\\/g, "/").split("/").includes("..")) {
    return {
      ok: false,
      message: `Directive denied launcher dest-proof: execution-directory field ${field} contains parent traversal`,
    };
  }
  const candidate = isAbsolute(trimmed) ? trimmed : `${expected}${sep}${trimmed}`;
  try {
    return { ok: true, actual: normalizeHookProjectRoot(realpath(candidate)) };
  } catch (cause) {
    return {
      ok: false,
      message:
        `Directive denied launcher dest-proof: execution-directory field ${field} could not be ` +
        `realpath-bound: ${String(cause)}`,
    };
  }
}

function collectPresentExecutionDirectories(source: Record<string, unknown>):
  | { readonly kind: "invalid"; readonly field: string }
  | {
      readonly kind: "values";
      readonly values: ReadonlyArray<{ readonly field: string; readonly value: string }>;
    } {
  const values: { field: string; value: string }[] = [];
  for (const field of LIFECYCLE_EXECUTION_DIRECTORY_FIELDS) {
    if (!(field in source)) continue;
    const raw = source[field];
    if (typeof raw !== "string" || raw.trim().length === 0) {
      return { kind: "invalid", field };
    }
    values.push({ field, value: raw.trim() });
  }
  return { kind: "values", values };
}

function bindSameNestedExecutionDirectory(
  values: ReadonlyArray<{ readonly field: string; readonly value: string }>,
  projectRoot: string,
  realpath: (path: string) => string,
  platform: NodeJS.Platform,
): HookExecutionDirectoryResolution {
  let expectedActual: string | null = null;
  let firstRaw: string | null = null;
  for (const { field, value } of values) {
    const bound = bindExecutionDirectoryValue(value, projectRoot, realpath, platform, field);
    if (!bound.ok) return bound;
    if (expectedActual === null) {
      expectedActual = bound.actual;
      firstRaw = value;
      continue;
    }
    if (!sameExecutionDirectory(bound.actual, expectedActual)) {
      return {
        ok: false,
        message:
          `Directive denied launcher dest-proof: nested execution-directory fields are not the ` +
          `same directory after realpath (${firstRaw} vs ${value}).`,
      };
    }
  }
  return { ok: true, cwd: firstRaw, nestedCwd: firstRaw };
}

/**
 * Nested-first dest-proof cwd (#4998). Present empty or non-string nested
 * execution-directory fields deny. Outer payload cwd/workdir is fallback only
 * when nested dest fields are absent.
 */
function resolveHookExecutionDirectory(
  payload: unknown,
  projectRoot: string,
  realpath: (path: string) => string,
  platform: NodeJS.Platform,
): HookExecutionDirectoryResolution {
  const input = record(payload);
  if (input === null) return { ok: true, cwd: null, nestedCwd: null };
  const nested = toolInputRecord(input);
  const nestedSource = nested !== null && nested !== input ? nested : null;
  if (nestedSource !== null) {
    const collected = collectPresentExecutionDirectories(nestedSource);
    if (collected.kind === "invalid") {
      return {
        ok: false,
        message:
          `Directive denied launcher dest-proof: nested execution-directory field ` +
          `${collected.field} is missing or invalid`,
      };
    }
    if (collected.values.length > 0) {
      return bindSameNestedExecutionDirectory(collected.values, projectRoot, realpath, platform);
    }
  }
  const outerCwd =
    fieldString(input, "cwd") ??
    fieldString(input, "workdir") ??
    fieldString(input, "working_directory") ??
    fieldString(input, "workingDirectory");
  return { ok: true, cwd: outerCwd, nestedCwd: null };
}

function launcherArgvNestedDestConflict(
  command: string,
  classified: Extract<LauncherArgvClass, { kind: "launcher" }>,
  nestedCwd: string,
  projectRoot: string,
  realpath: (path: string) => string,
  platform: NodeJS.Platform,
): string | null {
  if (classified.family === "codex" || classified.family === "grok") return null;
  const argvOnly = classifyLauncherFamilyArgv(command, { payloadCwd: null });
  if (argvOnly.kind !== "launcher" || argvOnly.dest === null) return null;
  const argvBound = bindExecutionDirectoryValue(
    argvOnly.dest,
    projectRoot,
    realpath,
    platform,
    "argv --cwd",
  );
  const nestedBound = bindExecutionDirectoryValue(
    nestedCwd,
    projectRoot,
    realpath,
    platform,
    "nested dest",
  );
  if (!argvBound.ok) return argvBound.message;
  if (!nestedBound.ok) return nestedBound.message;
  if (!sameExecutionDirectory(argvBound.actual, nestedBound.actual)) {
    return (
      `Directive denied launcher dest-proof: argv --cwd and nested execution-directory fields ` +
      `resolve to different directories after realpath (${argvBound.actual} vs ${nestedBound.actual}).`
    );
  }
  return null;
}

function lifecycleExecutionRootCheck(
  payload: unknown,
  projectRoot: string,
  realpath: (path: string) => string,
  platform: NodeJS.Platform,
  parentId: string,
): { readonly aligned: boolean; readonly message: string } {
  const input = record(payload);
  if (input === null) {
    return { aligned: false, message: "the hook payload has no inspectable execution root" };
  }
  const expected = normalizeHookProjectRoot(projectRoot);
  const toolInput = toolInputRecord(input);
  const records = toolInput === null || toolInput === input ? [input] : [input, toolInput];
  for (const source of records) {
    for (const field of LIFECYCLE_EXECUTION_DIRECTORY_FIELDS) {
      if (!(field in source)) continue;
      const raw = source[field];
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return {
          aligned: false,
          message: `execution-directory field ${field} is missing or invalid`,
        };
      }
      const trimmed = raw.trim();
      // Cursor can report a drive-only cwd (for example `C:`) while the
      // explicit/workspace-derived project root remains usable (#2787). Keep
      // this fence aligned with projectRootFromHookPayload: a drive-only value
      // is not a concrete execution directory and must not override that root.
      if (isWindowsDriveOnlyRoot(trimmed, platform)) continue;
      if (trimmed.replace(/\\/g, "/").split("/").includes("..")) {
        return {
          aligned: false,
          message: `execution-directory field ${field} contains parent traversal`,
        };
      }
      const candidate = isAbsolute(trimmed) ? trimmed : `${expected}${sep}${trimmed}`;
      let actual: string;
      let expectedReal: string;
      try {
        // Keep relative `..` segments intact until realpath resolution. Lexical
        // path.resolve would collapse `link/..` before observing that `link`
        // can be a symlink to a foreign tree.
        expectedReal = normalizeHookProjectRoot(realpath(expected));
        actual = normalizeHookProjectRoot(realpath(candidate));
      } catch (cause) {
        return {
          aligned: false,
          message: `execution-directory field ${field} could not be realpath-bound: ${String(cause)}`,
        };
      }
      if (!sameExecutionDirectory(actual, expectedReal)) {
        if (
          allocatedWorktreeMatches(expected, actual, {
            parentId,
            incarnation: spawnIncarnationFromPayload(payload) || undefined,
          })
        ) {
          continue;
        }
        return {
          aligned: false,
          message:
            `execution-directory field ${field} resolves to ${actual}, not the hook project ` +
            `root ${expectedReal}. Isolate in the allocated child worktree; do not claim the ` +
            "primary checkout. Hosts that cannot re-root PreToolUse (Grok) must start the child " +
            "in that worktree.",
        };
      }
    }
  }
  return { aligned: true, message: "execution directory is project-root aligned" };
}

/**
 * Hosts whose PreToolUse wire format can carry a rewritten tool input.
 *
 * `renderHostDecision` reads the same list, so the bridge cannot offer -- or
 * deny on behalf of -- a delivery channel a host does not have (#3873). A host
 * outside it binds its claim in the CLI instead: `resolveOccupancySessionId`
 * resolves the same ambient host owner the write gate will present.
 */
const UPDATED_INPUT_WIRE_HOSTS = ["codex", "claude", "cursor", "agy"] as const;

function hostAcceptsUpdatedInput(host: HookHost): boolean {
  return (UPDATED_INPUT_WIRE_HOSTS as readonly string[]).includes(host);
}

/** Stamp tool_name/toolName so exact-lifecycle inspection sees a shell spelling. */
function stampHookToolName(payload: unknown, toolName: string): unknown {
  const input = record(payload);
  if (input === null) return payload;
  return { ...input, tool_name: toolName, toolName };
}

/**
 * After proxy-shell inspection, restore the outer CallMcpTool/use_tool name on
 * any rewritten updatedInput while keeping the unwrapped command rewrite.
 */
function remapProxyShellUpdatedInput(
  outerPayload: unknown,
  outerToolName: string,
  shellProxyUnwrap: boolean,
  decision: HookDecision,
): HookDecision {
  if (!shellProxyUnwrap || decision.updatedInput === undefined) return decision;
  const outer = record(outerPayload);
  const rewritten = record(decision.updatedInput);
  if (outer === null || rewritten === null) return decision;
  const outerToolInput = toolInputRecord(outer);
  const rewrittenToolInput = toolInputRecord(rewritten);
  const command =
    rewrittenToolInput !== null && typeof rewrittenToolInput.command === "string"
      ? rewrittenToolInput.command
      : typeof rewritten.command === "string"
        ? rewritten.command
        : null;
  if (command === null || outerToolInput === null) {
    const stamped = record(stampHookToolName(decision.updatedInput, outerToolName));
    return stamped === null ? decision : { ...decision, updatedInput: stamped };
  }
  const nestedKey =
    record(outerToolInput.arguments) !== null
      ? "arguments"
      : record(outerToolInput.tool_input) !== null
        ? "tool_input"
        : record(outerToolInput.params) !== null
          ? "params"
          : null;
  const nextToolInput =
    nestedKey === null
      ? { ...outerToolInput, command }
      : {
          ...outerToolInput,
          [nestedKey]: {
            ...(record(outerToolInput[nestedKey]) ?? {}),
            command,
          },
        };
  // Hosts replace the proxy tool_input/arguments object, not the whole payload
  // (#5366 Greptile P1). nextToolInput keeps the inner tool name + rewritten command.
  return { ...decision, updatedInput: nextToolInput };
}

/**
 * Publish the worktree applying-host record from SessionStart (#5676).
 *
 * Best-effort and non-blocking: a publish miss must not deny SessionStart.
 * Leftover GROK_SESSION_ID alone never selects provider; only GROK_HOOK_EVENT
 * marks Claude→grok vendor-compat transport.
 */
function tryPublishApplyingHostFromSessionStart(
  input: HookDispatchInput,
  projectRoot: string,
): void {
  try {
    const environ = input.environ ?? process.env;
    const identity = resolveHookHostIdentity(input.host, input.payload, environ);
    if (identity.status !== "ok" || identity.sessionId === null) return;
    // Do not replace applying-host while another session holds the live occupancy
    // lease — keeps the incumbent owner's heartbeat/release/session:end usable
    // (#5676 Greptile P1). Matching owner may republish as reinforcement.
    const live = liveOccupant(projectRoot);
    if (live !== null && live.sessionId !== identity.sessionId) {
      return;
    }
    const transport: ApplyingHostTransport =
      identity.provider === "grok" && environ.GROK_HOOK_EVENT?.trim()
        ? "grok-hook-event"
        : "native";
    // SessionStart soft claim may take over a no-lease different-provider record
    // (#6143 P1/P4); RO CLI path must omit allowForeignTakeover.
    // Native Cursor SessionStart must stay cursor even when GROK_SESSION_ID lingers.
    if (input.host === "cursor" && transport === "native") {
      publishApplyingHost(projectRoot, {
        provider: "cursor",
        rawSessionId: identity.rawSessionId,
        transport: "native",
        allowForeignTakeover: true,
      });
      return;
    }
    publishApplyingHost(projectRoot, {
      provider: identity.provider,
      rawSessionId: identity.rawSessionId,
      transport,
      allowForeignTakeover: true,
    });
  } catch {
    /* SessionStart stays non-blocking */
  }
}

/**
 * Add the claim-time owner only after the existing shell decision allowed the
 * command. The host wire format must emit `allow` with updated input, so this
 * path is intentionally restricted by rewriteExactLifecycleCommand.
 */
function attachLifecycleIdentityRewrite(
  input: HookDispatchInput,
  toolName: string,
  decision: HookDecision,
  seams: HookPolicySeams,
): HookDecision {
  if (decision.verdict !== "allow") return decision;
  if (!hostAcceptsUpdatedInput(input.host)) return decision;
  if (input.host === "cursor" && (input.environ ?? process.env).GROK_HOOK_EVENT?.trim()) {
    return decision;
  }
  const lifecycle = inspectExactLifecycleCommand(input.payload);
  if (lifecycle === null) {
    const hinted = hintUninspectableLifecycleCommand(input.payload);
    if (hinted === null) return decision;
    const identity = resolveHookHostIdentity(
      input.host,
      input.payload,
      input.environ ?? process.env,
    );
    const named =
      identity.status === "ok" && identity.sessionId !== null
        ? identity.sessionId
        : UNRESOLVED_HOST_OWNER;
    const hintedSession = inspectHintedLifecycleSessionId(input.payload);
    if (
      hintedSession.status === "present" &&
      identity.status === "ok" &&
      identity.sessionId !== null &&
      hintedSession.sessionId === identity.sessionId
    ) {
      return decision;
    }
    if (
      hintedSession.status === "present" &&
      identity.status === "ok" &&
      identity.sessionId !== null &&
      hintedSession.sessionId !== identity.sessionId
    ) {
      const admission = evaluateApplyingHostLifecycleAdmission({
        projectRoot: resolve(input.projectRoot),
        // Resolved provider (e.g. Claude+GROK_HOOK_EVENT → grok), not wire host.
        depositHost: identity.provider,
        depositSessionId: identity.sessionId,
        namedSessionId: hintedSession.sessionId,
      });
      if (admission.kind === "soft-pass") return decision;
      if (admission.kind === "repair") {
        return deny(
          input,
          "occupancy-identity-conflict",
          toolName,
          withHookHostArgv(input.host, admission.message),
        );
      }
      if (admission.kind === "foreign-owner") {
        return deny(
          input,
          "occupancy-identity-conflict",
          toolName,
          withHookHostArgv(input.host, admission.message),
        );
      }
      const mismatchCommand = hookShellCommand(input.payload) ?? "";
      const mismatchExample = formatLauncherCorrectLifecycleRecovery(
        hinted,
        identity.sessionId,
        mismatchCommand,
      );
      return deny(
        input,
        "occupancy-identity-conflict",
        toolName,
        `Directive denied ${toolName}: lifecycle command ${hinted} names ` +
          `${hintedSession.sessionId ?? "<missing>"}, but the host owner is ` +
          `${identity.sessionId}. Re-run as a simple command. Example: ${mismatchExample}.`,
      );
    }
    if (hintedSession.status === "invalid") {
      return deny(
        input,
        "occupancy-identity-conflict",
        toolName,
        `Directive denied lifecycle command ${hinted}: --session-id is empty, ` +
          "duplicated, or otherwise ambiguous.",
      );
    }
    return deny(
      input,
      "occupancy-identity-unavailable",
      toolName,
      uninspectableLifecycleDenyMessage(hinted, named, input.payload),
    );
  }
  // #4660: non-claiming read-only session:start keeps the prior allow, and may
  // publish/repair the applying-host record without requiring a prior record (#5676).
  // Skip when --project-root (rewriteUnsafe) is present so this hook does not
  // overwrite a different worktree; the CLI publishes the command target.
  if (!lifecycle.requiresOwner) {
    if (
      lifecycle.rewriteSafe &&
      lifecycle.sessionIdStatus === "present" &&
      lifecycle.sessionId !== null
    ) {
      try {
        const root = resolve(input.projectRoot);
        // Same live-lease guard as SessionStart (#5676 Greptile P1): read-only
        // session:start must not replace applying-host for a foreign live owner.
        const live = liveOccupant(root);
        if (live === null || live.sessionId === lifecycle.sessionId) {
          const environ = input.environ ?? process.env;
          const transport: ApplyingHostTransport = environ.GROK_HOOK_EVENT?.trim()
            ? "grok-hook-event"
            : "native";
          // Prefer deposit identity when it matches the named canonical owner.
          const identity = resolveHookHostIdentity(input.host, input.payload, environ);
          // #6143 P4: RO SessionStart must not displace a different-provider fresh
          // record (omit allowForeignTakeover; publish defers foreign-fresh-claim).
          if (
            identity.status === "ok" &&
            identity.sessionId === lifecycle.sessionId &&
            // Leftover GROK_SESSION_ID alone must not publish Cursor as Claude/grok.
            !(input.host === "cursor" && transport === "grok-hook-event")
          ) {
            publishApplyingHost(root, {
              provider: identity.provider,
              rawSessionId: identity.rawSessionId,
              transport: input.host === "cursor" ? "native" : transport,
            });
          } else {
            publishApplyingHostFromCanonicalSessionId(root, lifecycle.sessionId, {
              transport: input.host === "cursor" ? "native" : transport,
            });
          }
        }
      } catch {
        /* read-only path stays non-blocking */
      }
    }
    return decision;
  }
  type LifecycleIdentityCode = Extract<
    HookDecisionCode,
    "occupancy-identity-conflict" | "occupancy-identity-unavailable"
  >;
  const denyIdentity = (code: LifecycleIdentityCode, detail: string): HookDecision =>
    deny(input, code, toolName, withHookHostArgv(input.host, detail));
  if (lifecycle.sessionIdStatus === "invalid") {
    return denyIdentity(
      "occupancy-identity-conflict",
      `Directive denied exact lifecycle command ${lifecycle.verb}: ` +
        "--session-id is empty, duplicated, or otherwise ambiguous.",
    );
  }
  const identity = resolveHookHostIdentity(input.host, input.payload, input.environ ?? process.env);
  // #3873: an absent host-env variable is the pre-#3873 explicit-owner flow, not
  // a broken contract. Claim binding is skipped, the command keeps ordinary host
  // permission handling, and any owner it carries is still its own.
  if (
    identity.status === "unsupported" ||
    hostIdentityFallsBackToExplicitOwner(input.host, identity)
  ) {
    return decision;
  }
  if (identity.status !== "ok" || identity.sessionId === null) {
    const code =
      identity.status === "conflict"
        ? ("occupancy-identity-conflict" as const)
        : ("occupancy-identity-unavailable" as const);
    return denyIdentity(
      code,
      `Directive denied exact lifecycle command ${lifecycle.verb}: ` +
        `${identity.message ?? "host session identity is unavailable"}. ` +
        "Directive cannot bind the occupancy claim without a stable host owner; " +
        "manual callers must pass --session-id explicitly outside the host rewrite path.",
    );
  }
  const applyingAdmission = evaluateApplyingHostLifecycleAdmission({
    projectRoot: resolve(input.projectRoot),
    // Resolved provider (e.g. Claude+GROK_HOOK_EVENT → grok), not wire host.
    depositHost: identity.provider,
    depositSessionId: identity.sessionId,
    namedSessionId: lifecycle.sessionIdStatus === "present" ? (lifecycle.sessionId ?? null) : null,
  });
  // Confirmed occupancy:steal must reach stealOccupancy under the thief's
  // verified identity; applying-host still naming the incumbent must not block
  // that supported takeover (#5676 Greptile P1).
  const stealConfirmBypass =
    lifecycle.verb === "occupancy:steal" &&
    (hookShellCommand(input.payload) ?? "").split(/\s+/).includes("--confirm");
  if (applyingAdmission.kind === "repair" && !stealConfirmBypass) {
    return denyIdentity("occupancy-identity-conflict", applyingAdmission.message);
  }
  let liveOwnerBypass = false;
  if (applyingAdmission.kind === "live-owner-cleanup") {
    // Deposit equals live lease holder (#6101 Prefer-A): effectiveOwner is the
    // live deposit identity; bare stays on the rewrite path (not soft-pass).
    liveOwnerBypass = true;
  } else if (applyingAdmission.kind === "advisory-takeover") {
    // #6143 P1: no-lease fresh applying-host is advisory; caller keeps identity
    // and may republish after lifecycle succeeds.
    liveOwnerBypass = true;
  } else if (applyingAdmission.kind === "foreign-owner") {
    const live = liveOccupant(resolve(input.projectRoot));
    if (live !== null && live.sessionId === identity.sessionId) {
      // Applying-host was replaced by another SessionStart; keep live lease owner
      // on the rewrite path for heartbeat/release/session:end (#5676).
      liveOwnerBypass = true;
    } else if (!stealConfirmBypass) {
      return denyIdentity("occupancy-identity-conflict", applyingAdmission.message);
    }
  }
  // Confirmed steal: thief is always the verified host identity. Never promote
  // applying-host (incumbent) or an unrelated --session-id into the lease
  // (#5676 Greptile P1 "Takeovers trust the wrong owner").
  const effectiveOwner =
    stealConfirmBypass || liveOwnerBypass
      ? identity.sessionId
      : applyingAdmission.kind === "soft-pass" || applyingAdmission.kind === "enforce"
        ? applyingAdmission.record.applyingHostSessionId
        : identity.sessionId;
  const environmentId = (input.environ ?? process.env).DEFT_SESSION_ID?.trim();
  if (environmentId !== undefined && environmentId.length > 0 && environmentId !== effectiveOwner) {
    return denyIdentity(
      "occupancy-identity-conflict",
      `Directive denied ${toolName}: host owner ${effectiveOwner} conflicts with ` +
        `DEFT_SESSION_ID ${environmentId}; refusing an auto-approved lifecycle rewrite.`,
    );
  }
  if (lifecycle.sessionIdStatus === "present" && lifecycle.sessionId !== effectiveOwner) {
    return denyIdentity(
      "occupancy-identity-conflict",
      `Directive denied ${toolName}: lifecycle command ${lifecycle.verb} names ` +
        `${lifecycle.sessionId ?? "<missing>"}, but the host owner is ` +
        `${effectiveOwner}.`,
    );
  }
  const sourceTask =
    !lifecycle.task ||
    (seams.runningInsideDeftRepo ?? runningInsideDeftRepo)(resolve(input.projectRoot));
  const executionRoot = lifecycleExecutionRootCheck(
    input.payload,
    input.projectRoot,
    seams.realpathLifecycleExecutionRoot ?? realpathSync,
    seams.lifecycleExecutionPlatform ?? process.platform,
    effectiveOwner,
  );
  if (!executionRoot.aligned) {
    return denyIdentity(
      "occupancy-identity-conflict",
      `Directive denied exact lifecycle command ${lifecycle.verb}: ${executionRoot.message}. ` +
        `Run the lifecycle command from ${normalizeHookProjectRoot(resolve(input.projectRoot))} ` +
        "so policy, lease, and ritual state target the same worktree.",
    );
  }
  // Soft-pass still requires same-worktree execution before skipping rewrite (#5676).
  if (applyingAdmission.kind === "soft-pass") {
    return decision;
  }
  const rewriteAllowed = lifecycle.rewriteSafe && sourceTask;
  if (lifecycle.sessionIdStatus === "absent" && !rewriteAllowed) {
    let reason: string;
    if (lifecycle.task && !sourceTask) {
      reason = "Task lifecycle rewrites are only trusted in the Directive source repository";
    } else {
      reason = "this argument shape is outside the narrowly auto-approved rewrite surface";
    }
    return denyIdentity(
      "occupancy-identity-unavailable",
      `Directive denied exact lifecycle command ${lifecycle.verb}: ${reason}. ` +
        `Re-run the command with --session-id=${effectiveOwner}; Directive will verify ` +
        "that explicit owner without auto-approving or replacing the command.",
    );
  }
  const rewrite = rewriteExactLifecycleCommand(input.payload, effectiveOwner);
  if (rewrite === null) return decision;
  if (rewrite.kind === "conflict") {
    return denyIdentity(
      "occupancy-identity-conflict",
      `Directive denied ${toolName}: ${rewrite.message} Host payload owner is ` +
        `${effectiveOwner}, but the command names ${rewrite.existingSessionId}.`,
    );
  }
  return { ...decision, updatedInput: rewrite.updatedInput };
}

/**
 * What the mutation gates observed while deciding, for the post-decision
 * liveness re-stamp (#3987).
 *
 * Roots are recorded rather than re-derived. The gates already resolve the tree
 * a write lands in — a linked worktree under `.deft-scratch/` is not the payload
 * root — and occupancy is authorized against that tree. Recomputing it beside
 * them would be a second resolver free to drift, and the drift would renew the
 * wrong lease while the tree actually in use expires.
 *
 * A list, not one slot: a multi-destination shell command is admitted once per
 * destination, so two destinations in two worktrees produce two authorized
 * trees. Keeping only the last would renew one lease and let the other expire
 * under an owner that is demonstrably working in both.
 */
interface DispatchObservation {
  /** Trees the gates authorized against, in observation order, deduplicated. */
  readonly effectiveRoots: string[];
  /** Target admission refused: no tree is proven, so renew nothing. */
  foreignTarget: boolean;
}

/**
 * Renew the owner's occupancy lease from a hook event that already proved the
 * owner is present (#3987).
 *
 * Deliberately runs AFTER the decision and never feeds it. Two reasons: a
 * liveness re-stamp must not be able to change a verdict, and re-stamping first
 * would reset the shared age floor and so suppress the mutation gate's own
 * `markWrite = true` refresh — leaving an actively-writing owner recorded as
 * having no recorded write. Failure is swallowed: liveness is bookkeeping, and
 * a lease that cannot be renewed simply ages out as it did before.
 */
function restampOwnerLiveness(
  input: HookDispatchInput,
  seams: HookPolicySeams,
  observation: DispatchObservation,
): void {
  if (input.event !== "tool.before") return;
  // A refused admission proves no tree at all, so there is nothing to renew.
  if (observation.foreignTarget) return;
  try {
    const actor = resolveMutationActor(input, input.environ ?? process.env);
    const restamp = seams.restampOwnerLiveness ?? restampOwnerLivenessOnHookEvent;
    // The trees occupancy was authorized against, not the payload root. Each
    // was admitted on its own, so each is renewed on its own.
    const roots =
      observation.effectiveRoots.length > 0
        ? observation.effectiveRoots
        : [resolve(input.projectRoot)];
    for (const projectRoot of roots) {
      restamp({
        projectRoot,
        ownerSessionId: actor.sessionId,
        hostAuthoritative: actor.hostAuthoritative && actor.issue === null,
      });
    }
  } catch {
    /* liveness is best-effort bookkeeping; never let it affect a verdict */
  }
}

function hookExecutionCwd(
  payload: unknown,
  projectRoot: string,
  realpath: (path: string) => string,
  platform: NodeJS.Platform,
): string | null {
  const resolved = resolveHookExecutionDirectory(payload, projectRoot, realpath, platform);
  if (!resolved.ok) return null;
  return resolved.cwd;
}

function prepareProcessOnlyDestPath(
  destPath: string,
  projectRoot: string,
  seams: HookPolicySeams,
  payload: unknown,
): { ok: true; record: string } | { ok: false; message: string } | null {
  if (!existsSync(destPath) || !isLinkedWorktreePath(destPath)) return null;
  const input = record(payload);
  const toolInput = input !== null ? (toolInputRecord(input) ?? input) : null;
  const against =
    (toolInput !== null
      ? (fieldString(toolInput, "dispatch_sha") ??
        fieldString(toolInput, "against_implementation_sha"))
      : null) ?? undefined;
  try {
    const prepared = (seams.prepareArcDest ?? prepareGithubOnlyDest)({
      repoRoot: projectRoot,
      destPath,
      againstImplementationSha: against,
    });
    // Strict false only: legacy success mocks may omit `ok` and still carry `record` (#6100).
    if (prepared.ok === false) {
      return {
        ok: false,
        message:
          `Directive denied process-only critic spawn: dest prepare failed: ${prepared.code}: ${prepared.message}. ` +
          "Parent must fetch origin and create or verify the dest at origin/<default> before spawn.",
      };
    }
    return { ok: true, record: prepared.record };
  } catch (cause) {
    return {
      ok: false,
      message:
        `Directive denied process-only critic spawn: dest prepare failed: ${String(cause)}. ` +
        "Parent must fetch origin and create or verify the dest at origin/<default> before spawn.",
    };
  }
}

/**
 * #7411: match a native spawn against minted seats. Fail-safe: any unexpected
 * error reads as no seat, so today's verdict stands.
 */
function evaluateNativeSpawnSeat(
  input: HookDispatchInput,
  projectRoot: string,
  environ: NodeJS.ProcessEnv,
): MatchSpawnSeatResult {
  try {
    return matchSpawnSeat({
      projectRoot,
      host: input.host,
      payload: input.payload,
      environ,
    });
  } catch {
    return { kind: "none" };
  }
}

function prepareProcessOnlyCriticDest(
  payload: unknown,
  projectRoot: string,
  seams: HookPolicySeams,
): { ok: true; record: string } | { ok: false; message: string } | null {
  const input = record(payload);
  if (input === null) return null;
  const toolInput = toolInputRecord(input) ?? input;
  const cwd = fieldString(toolInput, "cwd");
  if (cwd === null) return null;
  return prepareProcessOnlyDestPath(cwd, projectRoot, seams, payload);
}

/**
 * #3703 Prefer-A: routing conjunct ahead of every spawn-class allow.
 * Runs honor-at-dispatch against the trusted route snapshot; denied when a
 * gated pinned role would inherit or diverge. Carve-outs (explore /
 * process-only / ephemeral without gated structural role) still pass through
 * this helper so the allow path is never an unchecked early return.
 */
function applyRoutingConjunct(
  input: HookDispatchInput,
  toolName: string,
  allow: HookDecision,
  spawnClass: RoutingSpawnClass,
  options: {
    readonly requestedModel?: string | null;
    readonly surface?: RoutingHonorSurface;
  } = {},
): HookDecision {
  if (allow.verdict !== "allow") return allow;
  const environ = input.environ ?? process.env;
  const surface: RoutingHonorSurface =
    options.surface ?? (hostAcceptsUpdatedInput(input.host) ? "payload-model" : "non-intercept");
  const requestedModel =
    options.requestedModel !== undefined
      ? options.requestedModel
      : extractRequestedModelFromPayload(input.payload);
  const honor = evaluateSpawnRoutingHonor({
    projectRoot: resolve(input.projectRoot),
    environ,
    spawnClass,
    surface,
    structuralWorkerRole: extractStructuralWorkerRole(input.payload),
    requestedModel,
    canRewriteRequest: surface === "payload-model" && hostAcceptsUpdatedInput(input.host),
  });
  if (!honor.ok) {
    return deny(input, "spawn-not-ready", toolName, honor.message);
  }
  let next: HookDecision = {
    ...allow,
    message: `${allow.message} ${honor.message}`,
  };
  if (honor.rewriteRequest && honor.honoredModel !== null && hostAcceptsUpdatedInput(input.host)) {
    const base =
      next.updatedInput !== undefined
        ? { ...next.updatedInput }
        : { ...(record(input.payload) ?? {}) };
    const toolInput = toolInputRecord(base) ?? {};
    next = {
      ...next,
      updatedInput: {
        ...base,
        tool_input: {
          ...toolInput,
          model: honor.honoredModel,
        },
        model: honor.honoredModel,
      },
    };
  }
  return next;
}

/**
 * #7609: admission of the agy write-capable helper spawn (`self` + `share`). Allowed
 * only with the parent's ready gated ritual (bound to its own id), a live occupancy
 * lease it owns, and at least one admitted, unclaimed story. The spawn has its own
 * destination kind; no reservation is minted (agy creates the worktree).
 */
function decideAgyHelperSpawn(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
): HookDecision {
  const environ = input.environ ?? process.env;
  const root = resolve(input.projectRoot);
  const runGit = memoizeGitRunner(seams.ritualRunGit ?? defaultGitRunner);
  const refuse = (why: string): HookDecision =>
    deny(
      input,
      "spawn-not-ready",
      toolName,
      `Directive denied agy ${toolName} (self + share): ${why}.`,
    );
  const consult = consultImplementSpawnOccupancy({
    payload: input.payload,
    payloadRoot: root,
    host: input.host,
    environ,
    runGit,
  });
  if (!consult.allow || consult.destination.kind !== AGY_HELPER_DESTINATION_KIND) {
    return refuse("the spawn destination consult did not name the agy helper kind");
  }
  const intent = evaluateIntentCeilingFromEnv("implement", environ);
  if (!intent.allowed) return deny(input, "intent-ceiling-deny", toolName, intent.reason);
  const actor = resolveMutationActor(input, environ);
  if (actor.issue !== null)
    return refuse(actor.message ?? "the parent session identity is unusable");
  let ritual: VerifyResult;
  try {
    ritual = (
      seams.verifyRitual ??
      seams.inspectRitual ??
      ((r) =>
        verifySessionRitual(
          r,
          writeGateRitualOptions({
            bypass: false,
            runner: seams.ritualRunner,
            detectWorkSelection: seams.detectWorkSelection,
            runGit,
            applyingHost: input.host,
          }),
        ))
    )(root);
  } catch {
    return refuse("the parent's gated ritual could not be inspected");
  }
  const lease = evaluateOccupancyWriteGate(root, {
    sessionId: actor.sessionId,
    env: actor.hostAuthoritative ? {} : environ,
    leaseRoot: root,
  });
  const identity = resolveHookHostIdentity(input.host, input.payload, environ);
  const admission: AgyHelperSpawnAdmissionInput = {
    ritualCode: ritual.code,
    ritualBoundSessionId: ritual.boundSessionId,
    actorSessionId: actor.sessionId ?? null,
    liveLeaseOwner: lease.allow && lease.admitted === "owner" && lease.occupant !== null,
    parentConversationId: identity.status === "ok" ? identity.rawSessionId : null,
    commonDir: gitCommonDir(root, runGit),
  };
  const verdict = evaluateAgyHelperSpawnAdmission(admission, hasUnclaimedAdmittedStory);
  if (!verdict.ok) return refuse(verdict.reason);
  return applyRoutingConjunct(
    input,
    toolName,
    {
      verdict: "allow",
      code: "spawn-ready",
      event: input.event,
      host: input.host,
      toolName,
      projectRoot: root,
      message:
        "Directive admitted the agy helper spawn (self + share): the parent has a ready gated " +
        "ritual, a live lease and an admitted, unclaimed story.",
      scopePath: null,
    },
    "implement",
  );
}

function decideLauncherFamilyArgv(
  input: HookDispatchInput,
  toolName: string,
  classified: Extract<LauncherArgvClass, { kind: "launcher" | "compound" }>,
  seams: HookPolicySeams,
): HookDecision {
  const environ = input.environ ?? process.env;
  const readOnly = isReadOnlyHookContext(input.payload, environ);
  const projectRoot = resolve(input.projectRoot);
  if (classified.kind === "compound") {
    return overlayGrokCriticSpawnNotReadyRecovery(
      input,
      toolName,
      deny(
        input,
        "spawn-not-ready",
        toolName,
        `Directive denied ${toolName}: launcher-family argv (${classified.family}) must be a single ` +
          "simple command. Compound commands and shell substitution fail closed so trailing " +
          "segments or $(...) / backticks cannot bypass destructive git or dest-form gates.",
      ),
    );
  }
  const prepared =
    classified.dest !== null
      ? prepareProcessOnlyDestPath(classified.dest, projectRoot, seams, input.payload)
      : null;
  if (prepared !== null && prepared.ok === true) {
    const command = hookShellCommand(input.payload) ?? "";
    if (countModelFlagsInLauncherArgv(command) > 1) {
      return deny(
        input,
        "spawn-not-ready",
        toolName,
        `Directive denied ${toolName}: launcher argv has duplicate --model flags; ` +
          "honor join cannot pick which slug to compare (#3703).",
      );
    }
    return applyRoutingConjunct(
      input,
      toolName,
      {
        verdict: "allow",
        code: "spawn-process-only-ready",
        event: input.event,
        host: input.host,
        toolName,
        projectRoot,
        message:
          `Directive allowed process-only critic ${toolName} launcher argv (${classified.family}) ` +
          "without dest occupancy or implementation gates (argv-reachable process-only skip). " +
          prepared.record,
        scopePath: null,
      },
      // Critic CLI keep process-only carve-out; bare launcher-argv honors leaf (#3703).
      "process-only",
      {
        surface: "launcher-argv",
        requestedModel: extractModelFromLauncherArgv(command),
      },
    );
  }
  if (prepared !== null && prepared.ok === false) {
    return overlayGrokCriticSpawnNotReadyRecovery(
      input,
      toolName,
      deny(input, "spawn-not-ready", toolName, prepared.message),
    );
  }
  if (readOnly) {
    return deny(
      input,
      "read-only-deny",
      toolName,
      `Directive denied ${toolName}: read-only posture blocks launcher-family argv ` +
        `(${classified.family}) without a dest-proven process-only skip.`,
    );
  }
  return overlayGrokCriticSpawnNotReadyRecovery(
    input,
    toolName,
    deny(
      input,
      "spawn-not-ready",
      toolName,
      `Directive denied ${toolName}: launcher-family argv (${classified.family}) requires a dest ` +
        "worktree. Dest-absent fails closed (#4066). Do not inherit parent cwd.",
    ),
  );
}

/** Decide a normalized event using only the P0 direct-write policy. */
export function decideHook(input: HookDispatchInput, seams: HookPolicySeams = {}): HookDecision {
  // #6535: one merge-gate signal cache per hook call (a shell call may check many targets).
  return decideHookWithSignals(
    input,
    seams.mergeGateSignals === undefined ? { ...seams, mergeGateSignals: new Map() } : seams,
  );
}

/**
 * Irreversible safety rails that stay fail-closed (`verdict: "deny"`) even when
 * `plan.policy.hookEnforcement` is `"advisory"` (#7745). Process and ceremony
 * gates outside this set downgrade to `verdict: "allow"` with a `Warning:`
 * advisory in `"advisory"` mode.
 */
export const HOOK_ENFORCEMENT_SAFETY_RAIL_CODES: ReadonlySet<HookDecisionCode> = new Set([
  "git-destructive-deny",
  "runtime-policy-deny-path",
  "runtime-policy-deny-scope",
  "authz-uat-deny",
  "authz-grant-missing",
  "authz-grant-origin-reject",
  "authz-grant-scope-deny",
  "authz-grant-expired",
  "authz-grant-revoked",
  "authz-grant-single-use-spent",
  "kill-attestation-deny",
  "foreign-repository-deny",
  "read-only-deny",
  "installation-identity-deny",
  "stdin-empty",
  "invalid-input",
]);

/**
 * Evaluate irreversible safety rails (read-only context, UAT/grants/protected
 * stores, and project-level runtimeAuthority path/scope denials) before an
 * earlier process/ceremony refusal (such as `ritual-not-ready` or
 * `scope-not-ready`) is downgraded to advisory allow (#7745).
 *
 * Ensures a missing ritual or active brief never lets a write or shell command
 * bypass UAT grants, protected stores, or `plan.policy.runtimeAuthority`.
 */
function evaluateSafetyRailsBeforeAdvisoryAllow(
  input: HookDispatchInput,
  decision: HookDecision,
  seams: HookPolicySeams,
  observation: DispatchObservation,
): HookDecision | null {
  const environ = input.environ ?? process.env;
  const toolName = decision.toolName ?? hookToolName(input.payload, input.host);
  if (toolName === null) return null;

  if (isReadOnlyHookContext(input.payload, environ)) {
    return deny(
      input,
      "read-only-deny",
      toolName,
      `Directive denied ${toolName}: read-only context forbids mutations.`,
      decision.scopePath,
    );
  }

  const projectRoot = resolve(input.projectRoot);
  // #7745 Greptile P1: evaluate direct-write paths against the admitted
  // linked worktree root (when target admission selected one), while still
  // loading project policy and authz context from payloadRoot.
  const effectiveRoot =
    observation.effectiveRoots.length > 0
      ? resolve(
          observation.effectiveRoots[observation.effectiveRoots.length - 1] ?? decision.projectRoot,
        )
      : resolve(decision.projectRoot);

  if (isDirectWriteTool(toolName)) {
    const pendingConsume: string[] = [];
    const authzDeny = authzForMutationTargets(input, toolName, seams, {
      isDirectWrite: true,
      scopePath: decision.scopePath,
      projectRoot,
      deferGrantConsume: true,
      pendingConsumeOut: pendingConsume,
    });
    if (authzDeny !== null) return authzDeny;

    let basePolicy: RuntimeAuthorityPolicy;
    try {
      basePolicy = (seams.loadRuntimeAuthority ?? loadRuntimeAuthorityFromProject)(projectRoot);
    } catch {
      basePolicy = DEFAULT_RUNTIME_AUTHORITY_POLICY;
    }
    const projectFence = resolveWriteFence(basePolicy, [], {});
    if (projectFence.fenceActive) {
      if (applyPatchBodyUnclassified(input.payload)) {
        return deny(
          input,
          "runtime-policy-deny-path",
          toolName,
          APPLY_PATCH_UNCLASSIFIED_BODY_MESSAGE,
          decision.scopePath,
        );
      }
      const normalized = normalizeMutationTargetPaths(hookMutationTargetPaths(input.payload));
      if (!normalized.ok) {
        return deny(
          input,
          "runtime-policy-deny-path",
          toolName,
          `${UNSUPPORTED_MUTATION_URI_MESSAGE} (${normalized.detail}).`,
          decision.scopePath,
        );
      }
      if (normalized.paths.length === 0) {
        return deny(
          input,
          "runtime-policy-deny-path",
          toolName,
          ACTIVE_FENCE_UNCLASSIFIED_TARGET_MESSAGE,
          decision.scopePath,
        );
      }
      for (const target of normalized.paths) {
        const relPath = isOutsideProjectRootWrite(effectiveRoot, target)
          ? null
          : toProjectRelativePosix(effectiveRoot, target);
        const verdict = evaluateRuntimeAuthorityDirectWrite({
          policy: projectFence.policy,
          relPathPosix: relPath,
        });
        if (!verdict.allowed) {
          return deny(
            input,
            verdict.code ?? "runtime-policy-deny-path",
            toolName,
            verdict.reason ?? "Directive denied this direct write under runtimeAuthority policy.",
            decision.scopePath,
          );
        }
      }
    }
    consumePendingSingleUseGrants(projectRoot, pendingConsume);
    return null;
  }

  const effectiveName = effectiveHookToolName(toolName, input.payload);
  const shellProxyUnwrap =
    isMcpProxyWrapper(toolName) && isShellTool(effectiveName) && !isShellTool(toolName);
  const shellToolName = shellProxyUnwrap ? effectiveName : toolName;
  if (isShellTool(shellToolName) || isMcpTool(toolName)) {
    const shellInput: HookDispatchInput = shellProxyUnwrap
      ? {
          ...input,
          payload: stampHookToolName(
            effectiveHookArgumentView(toolName, input.payload),
            effectiveName,
          ),
        }
      : input;
    // #7745 Greptile P1: compound launcher commands (e.g. `git reset --hard; codex exec ...`)
    // return `spawn-not-ready` before `decideGitDestructive` runs; re-run the
    // destructive-git rail here before converting any refusal to advisory allow.
    if (isShellTool(shellToolName)) {
      const destructive = decideGitDestructive(shellInput, shellToolName);
      if (destructive !== null) return destructive;
    }
    const pendingConsume: string[] = [];
    const authzDeny = authzForMutation(shellInput, shellToolName, seams, {
      isDirectWrite: false,
      relPath: null,
      scopePath: decision.scopePath,
      consumeSingleUse: false,
      pendingConsume,
    });
    if (authzDeny !== null) return authzDeny;

    const policy = loadRuntimeAuthorityPolicySafe(shellInput, seams);
    if (policy?.enabled) {
      const ops: RuntimeAuthorityShellOp[] = [];
      if (isShellTool(shellToolName)) {
        const command = hookShellCommand(shellInput.payload);
        if (command !== null) ops.push(...listShellOps(command));
      } else {
        const mcpOp = classifyMcpTool(toolName, hookMcpArgsText(shellInput.payload));
        if (mcpOp !== null) ops.push(mcpOp);
      }
      for (const op of ops) {
        const verdict = evaluateRuntimeAuthorityShellOp({ policy, op });
        if (!verdict.allowed) {
          return deny(
            shellInput,
            verdict.code ?? "runtime-policy-deny-scope",
            shellToolName,
            verdict.reason ??
              "Directive denied this shell/MCP operation under runtime authority policy.",
            decision.scopePath,
          );
        }
      }
    }
    consumePendingSingleUseGrants(projectRoot, pendingConsume);
  }
  return null;
}

/**
 * Apply `plan.policy.hookEnforcement` at the `tool.before` exit boundary (#7745).
 *
 * - Safety-rail codes in `HOOK_ENFORCEMENT_SAFETY_RAIL_CODES` always stay denied.
 * - In `"strict"` mode (or when `PROJECT-DEFINITION` is absent/unreadable), all
 *   denials stay fail-closed.
 * - In `"advisory"` mode (the consumer default), re-evaluates irreversible safety
 *   rails that an earlier process gate may have short-circuited; only if every
 *   safety rail passes does the process/ceremony denial downgrade to `verdict: "allow"`
 *   with a `Warning:` prefix.
 */
function applyHookEnforcementPolicy(
  decision: HookDecision,
  input: HookDispatchInput,
  seams: HookPolicySeams,
  observation: DispatchObservation,
): HookDecision {
  if (decision.verdict !== "deny" || decision.event !== "tool.before") return decision;
  if (HOOK_ENFORCEMENT_SAFETY_RAIL_CODES.has(decision.code)) return decision;
  const resolved = (seams.resolveHookEnforcement ?? resolveHookEnforcement)(decision.projectRoot);
  if (resolved.mode !== "advisory") return decision;
  const safetyDeny = evaluateSafetyRailsBeforeAdvisoryAllow(input, decision, seams, observation);
  if (safetyDeny !== null) return safetyDeny;
  const trimmed = decision.message.trim();
  const advisoryMessage = /\bWarning:/.test(trimmed)
    ? trimmed
    : `Warning: [advisory hookEnforcement, ${decision.code}] ${trimmed}`;
  return {
    ...decision,
    verdict: "allow",
    message: advisoryMessage,
  };
}

function decideHookWithSignals(input: HookDispatchInput, seams: HookPolicySeams): HookDecision {
  if (input.event === "session.end") {
    // #6274: shutdown must not restamp liveness or run policy; the runtime
    // calls runSessionEndHook instead. A direct decideHook call is a no-op.
    return {
      verdict: "allow",
      code: "session-end-noop",
      event: input.event,
      host: input.host,
      toolName: null,
      projectRoot: resolve(input.projectRoot),
      message: "",
      scopePath: null,
    };
  }
  const observation: DispatchObservation = { effectiveRoots: [], foreignTarget: false };
  const landed: HookDispatchInput = {
    ...input,
    // #7346 / #7772: agy keeps tool args at toolCall.args; Pi keeps them at toolName + input.
    payload: landProcessOnlyFlagOnToolInput(
      input.host === "agy"
        ? normalizeAgyHookPayload(input.payload)
        : input.host === "pi"
          ? normalizePiHookPayload(input.payload)
          : input.payload,
    ),
  };
  const decision = applyHookEnforcementPolicy(
    routeHookDecision(landed, seams, observation),
    landed,
    seams,
    observation,
  );
  // Skipped for the #3039 kill-switch and #2926 opt-out, which short-circuit
  // before any Directive enforcement runs — including this bookkeeping.
  if (decision.code !== "directive-disabled" && decision.code !== "session-start-disabled") {
    restampOwnerLiveness(input, seams, observation);
  }
  return decision;
}

function routeHookDecision(
  input: HookDispatchInput,
  seams: HookPolicySeams,
  observation: DispatchObservation,
): HookDecision {
  const projectRoot = resolve(input.projectRoot);

  // #3039 / #6740: a valid kill record (`.deft/authz/kill-switch.disable`,
  // bound to this checkout's git dir) wins for enforcement short-circuit
  // (SessionStart / compact / PreToolUse). Deposit may remain. A bare root
  // flag file, tracked or not, never bypasses gates; the hook process prints
  // one warning instead.
  // #3794: the kill-switch is pinned to payloadRoot. Linked worktrees have
  // their own record store; re-pointing would silently re-arm.
  {
    // #6740: `active` means a valid kill record; a bare flag never stands down.
    const detectKill = seams.detectDeftDirectiveDisable ?? detectDeftDirectiveDisable;
    const kill = detectKill(projectRoot);
    if (kill.active) {
      const detectOptOut = seams.detectNoDeftDirective ?? detectNoDeftDirective;
      const optOut = detectOptOut(projectRoot);
      const message = formatDeftDirectiveDisableMessage({
        permanentOptOutAlsoPresent: optOut.present,
        trackedByGit: false,
      });
      return {
        verdict: "allow",
        code: input.event === "session.start" ? "session-start-disabled" : "directive-disabled",
        event: input.event,
        host: input.host,
        toolName: null,
        projectRoot,
        message,
        scopePath: null,
      };
    }
  }

  // #7772: self-protection fence for Directive-managed `.pi/` hook deposit paths.
  // Applies after the kill-switch stand-down so an intentionally disabled repo stays unblocked.
  if (input.event === "tool.before") {
    const targetPaths = hookMutationTargetPaths(input.payload);
    for (const rawTarget of targetPaths) {
      const absTarget = resolve(projectRoot, rawTarget);
      const relTarget = relative(projectRoot, absTarget).replace(/\\/g, "/");
      if (isPiManagedHookSelfProtectRelPath(relTarget)) {
        return {
          verdict: "deny",
          code: "pi-hook-self-protect-denied",
          event: input.event,
          host: input.host,
          toolName: hookToolName(input.payload, input.host),
          projectRoot,
          message:
            `Directive denied write to managed Pi hook deposit ${relTarget}. ` +
            "Agents may not edit or delete `.pi/extensions/deft-directive.js` or `.pi/deft-hook*.mjs`. " +
            "Recovery: a person runs `directive install --repair` to restore wiring or " +
            "`directive policy:disable-host-hooks --host pi --confirm` to opt out.",
          scopePath: null,
        };
      }
    }
  }

  if (input.host === "agy" && input.event === "tool.before") {
    // #7346: native agy spawn tools carry no child checkout or process-only class; deny.
    // After the kill-switch stand-down above, so a disabled project is not blocked.
    const agyTool = hookToolName(input.payload, input.host);
    // #7606: under the agy worktrees folder the call is a helper or an unknown shape;
    // every gated write and spawn is denied, never judged as an ordinary session.
    const helperShape = readAgyHelperShape(input.payload);
    // #7608: a recognised helper is judged by the helper fences. A deny is final and
    // returns here, before any warner path; an allow still meets the shared gates below.
    if (helperShape.kind === "helper" && agyToolIsGated(agyTool)) {
      const fence = evaluateAgyHelperFence(
        agyTool,
        input.payload,
        helperShape,
        (
          seams.agyHelperState ??
          ((shape) =>
            readAgyHelperState(shape, input.payload, {
              environ: input.environ ?? process.env,
              runGit: seams.ritualRunGit ?? defaultGitRunner,
              ...(seams.inspectRitual !== undefined ? { inspectRitual: seams.inspectRitual } : {}),
            }))
        )(helperShape),
      );
      if (fence.verdict === "deny") {
        return deny(
          input,
          "spawn-not-ready",
          agyTool,
          agyHelperFenceDenialMessage(agyTool, fence.reason),
        );
      }
    } else {
      const helperDenial = agyHelperDirDenial(agyTool, helperShape);
      if (helperDenial !== null) {
        return deny(input, "spawn-not-ready", agyTool, helperDenial);
      }
    }
    // #7502: one exception, a read-only research child (TypeName "research",
    // Workspace absent or "inherit", #7563). It takes the explore allow and the explore routing conjunct; the
    // child runs its own PreToolUse hooks, so its tool calls stay gated.
    if (agyTool !== null && isAgyResearchSubagent(agyTool, input.payload)) {
      return applyRoutingConjunct(
        input,
        agyTool,
        {
          verdict: "allow",
          code: "spawn-explore-ready",
          event: input.event,
          host: input.host,
          toolName: agyTool,
          projectRoot,
          message: `Directive allowed agy research ${agyTool} spawn without implementation gates.`,
          scopePath: null,
        },
        "explore",
      );
    }
    // #7759: read-only posture (DEFT_HOOK_READ_ONLY=1 / read-only payload) is a fail-closed
    // safety rail across both strict and consumer advisory hookEnforcement modes; enforce it
    // before admitting write-capable agy helper (#7609) or native multi-agent (#7734) spawns.
    if (
      agyTool !== null &&
      (isAgyHelperSpawnPair(agyTool, input.payload) || isAgyUnsupportedSpawnTool(agyTool)) &&
      isReadOnlyHookContext(input.payload, input.environ ?? process.env)
    ) {
      return deny(
        input,
        "read-only-deny",
        agyTool,
        `Directive denied ${agyTool}: read-only posture blocks implementation sub-agent spawns. ` +
          spawnReadOnlyRecoveryFor(input.host, agyTool),
      );
    }
    // #7609: the one write-capable admission, exactly `self` + `share`. A helper or an
    // unknown shape under the worktrees folder was denied above, so only the parent
    // session reaches here.
    if (agyTool !== null && isAgyHelperSpawnPair(agyTool, input.payload)) {
      return decideAgyHelperSpawn(input, agyTool, seams);
    }
    // #7734: admit remaining native agy multi-agent spawns (`invoke_subagent` beyond
    // `research` and `self`+`share`, plus `swarm` and `run_workflow`) with advisory
    // context instead of fail-closed deny so parallel Antigravity swarms run natively.
    // Spawned children still fire their own `.agents/hooks.json` PreToolUse hooks.
    if (agyTool !== null && isAgyUnsupportedSpawnTool(agyTool)) {
      return applyRoutingConjunct(
        input,
        agyTool,
        {
          verdict: "allow",
          code: "spawn-ready",
          event: input.event,
          host: input.host,
          toolName: agyTool,
          projectRoot,
          message: agyNativeSpawnAdvisoryMessage(agyTool),
          scopePath: null,
        },
        "implement",
      );
    }
  }

  if (input.event === "prompt.submit" || input.event === "agent.response") {
    return decidePlanChoiceWithHatch(
      input,
      seams.cursorPlanChoice ?? defaultCursorPlanChoiceDeps(input.environ ?? process.env),
    );
  }

  if (input.event === "session.compact") {
    // #3769 Path 2: compact stays always-allow and never routes through
    // inspectMutationGates — entering the mutation gates would re-run the
    // ritual persist Path 1 closes, or occupancy-deny an owner's own compact.
    // The stale-mark is fail-open: it writes even when no acting identity can
    // be bound, because compact has no issue context and no surface a human
    // reads. The accepted cost is an unidentified compact re-arming the owner.
    try {
      const result = (seams.markCompactStale ?? markRitualStaleAfterCompact)(projectRoot);
      if (!result.changed) {
        return {
          verdict: "allow",
          code: "session-compact-noop",
          event: input.event,
          host: input.host,
          toolName: null,
          projectRoot,
          // Soft checklist still surfaces after compact even when ritual was absent (#3171).
          message: appendSoftAgentsRebindToMessage(result.message),
          scopePath: null,
        };
      }
      return {
        verdict: "allow",
        code: "session-compact-rearm",
        event: input.event,
        host: input.host,
        toolName: null,
        projectRoot,
        message: appendSoftAgentsRebindToMessage(result.message),
        scopePath: null,
      };
    } catch (cause) {
      return {
        verdict: "allow",
        code: "session-compact-rearm-degraded",
        event: input.event,
        host: input.host,
        toolName: null,
        projectRoot,
        message: appendSoftAgentsRebindToMessage(
          "Directive compact re-arm bookkeeping failed on its non-blocking path: " +
            `${String(cause)}`,
        ),
        scopePath: null,
      };
    }
  }

  if (input.event === "session.start") {
    // #2926: root `.no-deft-directive` wins — skip host SessionStart bookkeeping.
    const detectOptOut = seams.detectNoDeftDirective ?? detectNoDeftDirective;
    const optOut = detectOptOut(projectRoot);
    if (optOut.present) {
      const message = optOut.inconsistent
        ? `${NO_DEFT_DIRECTIVE_DISABLED_MESSAGE}. ${NO_DEFT_DIRECTIVE_INCONSISTENT_MESSAGE}`
        : NO_DEFT_DIRECTIVE_DISABLED_MESSAGE;
      return {
        verdict: "allow",
        code: "session-start-disabled",
        event: input.event,
        host: input.host,
        toolName: null,
        projectRoot,
        message,
        scopePath: null,
      };
    }
    // #5676: SessionStart-first applying-host record before any Shell PreToolUse.
    // Leftover GROK_SESSION_ID alone must not remap native Cursor; GROK_HOOK_EVENT
    // still marks Claude→grok vendor-compat transport.
    tryPublishApplyingHostFromSessionStart(input, projectRoot);
    try {
      const result = (seams.sessionStart ?? runSessionStartHookWrite)(projectRoot);
      if (result.code !== 0) {
        const detail = (result.stderr || result.stdout).trim().replace(/\s+/g, " ").slice(0, 400);
        return {
          verdict: "allow",
          code: "session-start-degraded",
          event: input.event,
          host: input.host,
          toolName: null,
          projectRoot,
          // Best-effort soft cue on SessionStart (Codex gap + resume/amnesia) (#3171).
          message: appendSoftAgentsRebindToMessage(
            `Directive SessionStart bookkeeping reported exit ${result.code} on its non-blocking path` +
              `${detail.length > 0 ? `: ${detail}` : "."}`,
          ),
          scopePath: null,
        };
      }
    } catch (cause) {
      return {
        verdict: "allow",
        code: "session-start-degraded",
        event: input.event,
        host: input.host,
        toolName: null,
        projectRoot,
        message: appendSoftAgentsRebindToMessage(
          `Directive SessionStart bookkeeping failed on its non-blocking path: ${String(cause)}`,
        ),
        scopePath: null,
      };
    }
    return {
      verdict: "allow",
      code: "session-start",
      event: input.event,
      host: input.host,
      toolName: null,
      projectRoot,
      // Soft AGENTS re-bind on SessionStart without requiring a write tool (#3171 / #2769).
      message: appendSoftAgentsRebindToMessage(
        "SessionStart bookkeeping completed on a non-blocking path.",
      ),
      scopePath: null,
    };
  }

  const toolName = hookToolName(input.payload, input.host);
  if (toolName === null) {
    // stdin-empty is a host-integration failure; keep it distinct from invalid-input
    // so agents can retry without treating it as a policy refusal (#2864).
    const missingCode: HookDecisionCode = input.payloadContext?.stdinEmpty
      ? "stdin-empty"
      : "invalid-input";
    return deny(
      input,
      missingCode,
      null,
      missingToolNameMessage({
        host: input.host,
        payload: input.payload,
        context: input.payloadContext,
      }),
    );
  }

  // Discuss-pause latch (Cursor plan-choice selection ingress only) (#5373).
  const pauseDeny = decideQuestionHatchPauseGate(input, toolName);
  if (pauseDeny !== null) return pauseDeny;

  // State-keyed spend-recommend gate before hatch (#5466 Prefer-A).
  const spendRecommendGate = decideSpendRecommendGate(input, toolName);
  if (spendRecommendGate !== null) return spendRecommendGate;

  // Refuse-missing-hatch when PreToolUse admits a structured-question tool (#5373).
  const hatchGate = decideQuestionHatchGate(input, toolName);
  if (hatchGate !== null) return hatchGate;

  const environ = input.environ ?? process.env;
  const readOnly = isReadOnlyHookContext(input.payload, environ);
  if (readOnly && isDirectWriteTool(toolName)) {
    return deny(
      input,
      "read-only-deny",
      toolName,
      `Directive denied ${toolName}: read-only explore posture blocks direct writes. ` +
        'Use Grok `default_capability_mode = "read-only"` for role-based explore agents, ' +
        "or set explore subagent_type / DEFT_HOOK_READ_ONLY=1 when the harness supports it.",
    );
  }

  if (isSpawnTool(toolName)) {
    // #7411: parent-minted native spawn seat. Evaluated once here, after kill-switch
    // and tool-name resolution and before the read-only spawn deny. The result is
    // carried as an internal marker on the dispatch input (never on the payload);
    // any caller-supplied marker is overwritten.
    const seatDecision =
      isGrokSpawnToolName(toolName) && !isExploreSpawn(input.payload)
        ? evaluateNativeSpawnSeat(input, projectRoot, environ)
        : ({ kind: "none" } as const);
    // The mismatch deny never blocks a call the flag or `plan` path already admits.
    if (
      seatDecision.kind === "deny" &&
      !isProcessOnlyCriticSpawn(input.payload, { host: input.host, toolName, environ })
    ) {
      return overlayGrokCriticSpawnNotReadyRecovery(
        input,
        toolName,
        deny(input, "spawn-not-ready", toolName, seatDecision.message),
      );
    }
    const seatId = seatDecision.kind === "match" ? seatDecision.seatId : null;
    const seatInput: HookDispatchInput = { ...input, spawnSeatId: seatId };
    if (
      readOnly &&
      !isExploreSpawn(input.payload) &&
      !isProcessOnlyCriticSpawn(input.payload, {
        host: input.host,
        toolName,
        environ,
        spawnSeatId: seatId,
      })
    ) {
      return deny(
        input,
        "read-only-deny",
        toolName,
        `Directive denied ${toolName}: read-only posture blocks implementation sub-agent spawns. ` +
          spawnReadOnlyRecoveryFor(input.host, toolName),
      );
    }
    if (isExploreSpawn(input.payload)) {
      return applyRoutingConjunct(
        input,
        toolName,
        {
          verdict: "allow",
          code: "spawn-explore-ready",
          event: input.event,
          host: input.host,
          toolName,
          projectRoot,
          message: `Directive allowed explore ${toolName} spawn without implementation gates.`,
          scopePath: null,
        },
        "explore",
      );
    }
    // Process-only skip class (#4296): host-visible `plan` or `process_only` stdin marker.
    // Not dest-path. Not prompt. Not an implement-class gate bypass: implement-class
    // never sets process_only. Dest occupancy, ritual, and active-xBRIEF skip.
    if (
      isProcessOnlyCriticSpawn(input.payload, {
        host: input.host,
        toolName,
        environ,
        spawnSeatId: seatId,
      })
    ) {
      const destNote = prepareProcessOnlyCriticDest(input.payload, projectRoot, seams);
      if (destNote !== null && destNote.ok === false) {
        return overlayGrokCriticSpawnNotReadyRecovery(
          seatInput,
          toolName,
          deny(input, "spawn-not-ready", toolName, destNote.message),
        );
      }
      if (
        destNote === null &&
        processOnlyCriticRequiresDest(input.payload, {
          host: input.host,
          toolName,
          environ,
          spawnSeatId: seatId,
        })
      ) {
        return overlayGrokCriticSpawnNotReadyRecovery(
          seatInput,
          toolName,
          deny(
            input,
            "spawn-not-ready",
            toolName,
            `Directive denied ${toolName}: process_only critic spawn requires tool_input.cwd ` +
              "on an existing linked dest worktree (github-only dest-first). Dest-path is not " +
              "the skip class; pass cwd to the dest created at origin/<default> after fetch.",
          ),
        );
      }
      const pin = destNote?.ok ? ` ${destNote.record}` : "";
      const seatNote = seatId !== null ? ` Admitted by minted spawn seat ${seatId}.` : "";
      return applyRoutingConjunct(
        input,
        toolName,
        {
          verdict: "allow",
          code: "spawn-process-only-ready",
          event: input.event,
          host: input.host,
          toolName,
          projectRoot,
          message:
            `Directive allowed process-only critic ${toolName} spawn without dest occupancy ` +
            `or implementation gates (subagent_type plan or process_only).${seatNote}${pin}`,
          scopePath: null,
        },
        "process-only",
      );
    }
    // Ephemeral/docs/assist (+ session assist env #3259): non-lifecycle spawn;
    // no active xBRIEF. Does not authorize push/merge/deploy — shell/MCP matchers.
    if (isEphemeralSpawn(input.payload, environ)) {
      return applyRoutingConjunct(
        input,
        toolName,
        {
          verdict: "allow",
          code: "spawn-ephemeral-ready",
          event: input.event,
          host: input.host,
          toolName,
          projectRoot,
          message:
            `Directive allowed ephemeral ${toolName} spawn without active-xBRIEF ` +
            "implementation gates (non-lifecycle assist/docs posture).",
          scopePath: null,
        },
        "ephemeral",
      );
    }
    return overlayGrokCriticSpawnNotReadyRecovery(
      input,
      toolName,
      overlayCursorTaskSpawnRecovery(
        input.host,
        toolName,
        inspectMutationGates(input, toolName, seams, {
          proposedLifecycleExempt: false,
          observation,
        }),
      ),
    );
  }

  // #5366 Prefer-A: unwrap proxy shell inners (use_tool → run_terminal_command)
  // with an effective argument view before the Shell/UAT slice. Payload-root
  // identity (projectRoot, grants) stays on the outer input. Inspection sees the
  // effective shell name so exact lifecycle rewrite can bind; host updatedInput
  // is remapped onto the original wrapper (#5366 Greptile P1).
  const effectiveName = effectiveHookToolName(toolName, input.payload);
  const shellProxyUnwrap =
    isMcpProxyWrapper(toolName) && isShellTool(effectiveName) && !isShellTool(toolName);
  const shellToolName = shellProxyUnwrap ? effectiveName : toolName;
  // #7660: wrapper and nested commands that disagree cannot be classified
  // safely; fail closed instead of trusting either one.
  if (shellProxyUnwrap && proxyWrapperCommandsDisagree(toolName, input.payload)) {
    return deny(
      input,
      "invalid-input",
      toolName,
      "Directive denied this proxy tool call: the wrapper command and the nested command differ. Send one command.",
    );
  }
  const shellInput: HookDispatchInput = shellProxyUnwrap
    ? {
        ...input,
        payload: stampHookToolName(
          effectiveHookArgumentView(toolName, input.payload),
          effectiveName,
        ),
      }
    : input;

  // Tree-wide destructive git (#3917): always-on, independent of shellDestForms.
  // Dest-forms (#3438): recognized product mutations share inspectMutationGates
  // with Edit/Write (assist/scratch, proposed lifecycle, file_scope). Push/merge stay
  // on runtimeAuthority (#2711). Non-dest unclassifiable shell (git status) fail-open.
  if (isShellTool(shellToolName)) {
    const command = hookShellCommand(shellInput.payload);
    if (command !== null) {
      const realpath = seams.realpathLifecycleExecutionRoot ?? realpathSync;
      const platform = seams.lifecycleExecutionPlatform ?? process.platform;
      const execDir = resolveHookExecutionDirectory(
        shellInput.payload,
        projectRoot,
        realpath,
        platform,
      );
      const launcher = classifyLauncherFamilyArgv(command, {
        payloadCwd: hookExecutionCwd(shellInput.payload, projectRoot, realpath, platform),
      });
      if (launcher.kind === "launcher" || launcher.kind === "compound") {
        if (launcher.kind === "compound") {
          return remapProxyShellUpdatedInput(
            input.payload,
            toolName,
            shellProxyUnwrap,
            decideLauncherFamilyArgv(shellInput, shellToolName, launcher, seams),
          );
        }
        if (!execDir.ok) {
          return remapProxyShellUpdatedInput(
            input.payload,
            toolName,
            shellProxyUnwrap,
            overlayGrokCriticSpawnNotReadyRecovery(
              shellInput,
              shellToolName,
              deny(shellInput, "spawn-not-ready", shellToolName, execDir.message),
            ),
          );
        }
        if (execDir.nestedCwd !== null) {
          const destConflict = launcherArgvNestedDestConflict(
            command,
            launcher,
            execDir.nestedCwd,
            projectRoot,
            realpath,
            platform,
          );
          if (destConflict !== null) {
            return remapProxyShellUpdatedInput(
              input.payload,
              toolName,
              shellProxyUnwrap,
              overlayGrokCriticSpawnNotReadyRecovery(
                shellInput,
                shellToolName,
                deny(shellInput, "spawn-not-ready", shellToolName, destConflict),
              ),
            );
          }
        }
        return remapProxyShellUpdatedInput(
          input.payload,
          toolName,
          shellProxyUnwrap,
          decideLauncherFamilyArgv(shellInput, shellToolName, launcher, seams),
        );
      }
    }
    const destructive = decideGitDestructive(shellInput, shellToolName);
    if (destructive !== null) {
      return remapProxyShellUpdatedInput(
        input.payload,
        toolName,
        shellProxyUnwrap,
        attachLifecycleIdentityRewrite(shellInput, shellToolName, destructive, seams),
      );
    }
    // #6535: commit-check warnings ride on the final allow of this route.
    const commitWarnings: string[] = [];
    const carryCommitWarnings = (decided: HookDecision): HookDecision =>
      decided.verdict === "allow" && commitWarnings.length > 0
        ? { ...decided, message: withMergeGateWarnings(decided.message, commitWarnings) }
        : decided;
    const prospective = decideProspectiveGitCommitScopeCover(
      shellInput,
      shellToolName,
      seams,
      commitWarnings,
    );
    if (prospective !== null) {
      return remapProxyShellUpdatedInput(
        input.payload,
        toolName,
        shellProxyUnwrap,
        attachLifecycleIdentityRewrite(shellInput, shellToolName, prospective, seams),
      );
    }
    const pendingShellGrantConsume: string[] = [];
    const writeReissue = decideShellWriteReissue(
      shellInput,
      shellToolName,
      seams,
      observation,
      pendingShellGrantConsume,
      commitWarnings,
    );
    if (writeReissue !== null) {
      return remapProxyShellUpdatedInput(
        input.payload,
        toolName,
        shellProxyUnwrap,
        attachLifecycleIdentityRewrite(
          shellInput,
          shellToolName,
          carryCommitWarnings(writeReissue),
          seams,
        ),
      );
    }
    const decision = decideShellDestFormsThenRuntimeAuthority(
      shellInput,
      shellToolName,
      seams,
      observation,
    );
    if (decision.verdict === "allow") {
      consumePendingSingleUseGrants(resolve(shellInput.projectRoot), pendingShellGrantConsume);
    }
    return remapProxyShellUpdatedInput(
      input.payload,
      toolName,
      shellProxyUnwrap,
      attachLifecycleIdentityRewrite(
        shellInput,
        shellToolName,
        carryCommitWarnings(decision),
        seams,
      ),
    );
  }

  // Host kill deny-class / attestation gate (#5281 Prefer-A Bound).
  // Not product-write inspectMutationGates; matcher deposit selects this tool.
  if (isKillTool(toolName)) {
    return decideKillAttestationGate(input, toolName, seams, environ);
  }

  // #3593 / #5366: write-shaped MCP / proxy wrappers share inspectMutationGates
  // with Write/Edit. Empty dest harvest fail-closes for local-filesystem writers
  // only (ApplyPatch class). Remote forge/API create/edit/delete keep the MCP
  // route — empty harvest must not blanket-deny create_issue (#5366 Greptile P1).
  // Shell-shaped inners already routed above. Reads (list_issues) stay fail-open.
  if (
    isMcpWriteShaped(effectiveName) &&
    !isShellTool(toolName) &&
    !isSpawnTool(toolName) &&
    !isDirectWriteTool(toolName)
  ) {
    if (hookMutationTargetPaths(input.payload).length === 0) {
      if (expectsLocalMutationDest(effectiveName)) {
        return deny(
          input,
          "runtime-policy-deny-path",
          effectiveName,
          WRITE_SHAPED_EMPTY_HARVEST_MESSAGE,
        );
      }
      return decideShellOrMcpRuntimeAuthority(input, toolName, seams);
    }
    return inspectMutationGates(input, effectiveName, seams, {
      proposedLifecycleExempt: true,
      observation,
    });
  }

  // Classifiable MCP: enforce scopes.push / scopes.merge (#2711).
  // Route bare push/merge MCP names (merge_pull_request, git_push, …) even when
  // isMcpTool is false — classifyMcpTool is the gate (dispatcher-side, no tools↔policy cycle).
  if (isMcpTool(toolName) || classifyMcpTool(toolName, hookMcpArgsText(input.payload)) !== null) {
    return decideShellOrMcpRuntimeAuthority(input, toolName, seams);
  }

  if (!isDirectWriteTool(toolName)) {
    return {
      verdict: "allow",
      code: "not-direct-write",
      event: input.event,
      host: input.host,
      toolName,
      projectRoot,
      message: `${toolName} is outside the P0 direct-write/spawn/shell enforcement slice.`,
      scopePath: null,
    };
  }

  return inspectMutationGates(input, toolName, seams, {
    proposedLifecycleExempt: true,
    observation,
    // #6376: only the bare host direct-write surface reaches the class.
    outsideEveryCheckoutEligible: !isMcpTool(toolName),
  });
}

/**
 * Soft AGENTS re-bind text for host injection when decision carries soft path (#3171).
 * Prefer the checklist portion of the decision message; fall back to SoT formatter.
 */
function softAgentsRebindWireText(decision: HookDecision): string | null {
  if (!decisionCarriesSoftAgentsRebind({ event: decision.event, code: decision.code })) {
    return null;
  }
  if (decision.message.includes("Soft AGENTS re-bind checklist:")) {
    return decision.message;
  }
  return formatSoftAgentsRebindChecklist();
}

/** SessionStart kill-switch / opt-out notice. Hard message only; not #3171 soft rebind. */
function sessionStartDisableNotice(decision: HookDecision): string | null {
  if (decision.event !== "session.start") return null;
  if (decision.code !== "session-start-disabled" && decision.code !== "directive-disabled") {
    return null;
  }
  return decision.message;
}

/**
 * Cursor session.start discoverability (#1708).
 *
 * Host-conditional additional_context only. Not a SOFT_AGENTS_REBIND_CHECKLIST
 * id and not appended onto decision.message.
 */
export const CURSOR_SESSION_START_PLANNING_LINE =
  "Directive planning is available via /deft:directive:run:interview (or /deft:directive:run:discuss). " +
  "A native host plan does not itself approve a Directive scope.";

function cursorSessionStartPlanningLine(decision: HookDecision): string | null {
  if (decision.event !== "session.start") {
    return null;
  }
  if (decision.code === "session-start" || decision.code === "session-start-degraded") {
    return CURSOR_SESSION_START_PLANNING_LINE;
  }
  return null;
}

/**
 * Compose Cursor session.start additional_context.
 *
 * Soft re-bind (#3171) stays first when present. The planning line appends on
 * session-start / session-start-degraded only. Disabled codes omit it so
 * sibling disable-injection of decision.message (#4884) can compose onto this
 * field without replacing the append.
 */
function composeCursorSessionStartAdditionalContext(
  decision: HookDecision,
  soft: string | null,
): string | undefined {
  const parts: string[] = [];
  if (soft !== null) {
    parts.push(soft);
  }
  const planning = cursorSessionStartPlanningLine(decision);
  if (planning !== null) {
    parts.push(planning);
  }
  if (parts.length === 0) {
    return undefined;
  }
  return parts.join("\n\n");
}

// Commit recognition, target resolution and the index-mutating check share one
// quote-aware tokenizer in ./commit-target.ts (#6278); re-exported for callers.
export {
  COMMIT_TARGET_ACCEPTED_FORMS,
  commandHasGitCommitIndexMutatingForm,
  commandHasGitCommitSubcommand,
  resolveCommitTarget,
  splitShellArgvPreservingQuotes,
  tokenizeShellCommand,
} from "./commit-target.js";

/** Staged index list result — no throw; caller maps `ok:false` to deny (#5656). */
export type ListStagedRelPathsResult =
  | { ok: true; paths: string[] }
  | { ok: false; message: string };

/** Staged index paths including deletions/typechanges (ACMRDT), project-relative POSIX. */
export function listStagedRelPathsIncludingDeletes(projectRoot: string): ListStagedRelPathsResult {
  try {
    // -z: NUL-delimited so quoted non-ASCII names are not treated as literal paths (#5656).
    // --no-renames: emit delete+add so rename sources stay in the cover set (#5656 Greptile).
    // T: typechange (e.g. file→symlink) must not skip story checks (#5656 Greptile).
    const stdout = execFileSync(
      "git",
      ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMRDT", "--no-renames"],
      {
        cwd: projectRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const paths = stdout
      .split("\0")
      .map((line) => line.replace(/\r/g, "").trim())
      .filter((line) => line.length > 0);
    return { ok: true, paths };
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === "ENOENT") {
      return { ok: false, message: "'git' executable not found on PATH" };
    }
    const stderr = typeof e.stderr === "string" ? e.stderr.trim() : String(e.message ?? err);
    return { ok: false, message: `git diff --cached --name-only failed: ${stderr}` };
  }
}

/** Commit-target admission result: the checkout root to judge, or a deny (#6278). */
type CommitTargetRootResult =
  | { readonly ok: true; readonly root: string }
  | {
      readonly ok: false;
      readonly code: HookDecisionCode;
      readonly message: string;
      /** Set when both common dirs were read and differ (#6871). */
      readonly foreignToplevel?: string;
    };

/** Entries that mark a Directive project at a repository toplevel (#6871). */
const DIRECTIVE_PROJECT_MARKERS = [
  ".deft",
  join("xbrief", "PROJECT-DEFINITION.xbrief.json"),
  join("vbrief", "PROJECT-DEFINITION.vbrief.json"),
] as const;

/**
 * True unless every Directive marker at the toplevel is proven absent (#6871).
 * Only ENOENT and ENOTDIR count as absent; any other probe result counts as
 * present, so a probe that fails keeps the foreign-repository refusal.
 */
export function commitTargetMayBeDirectiveProject(
  toplevel: string,
  lstat: (path: string) => unknown = lstatSync,
): boolean {
  return DIRECTIVE_PROJECT_MARKERS.some((marker) => {
    try {
      lstat(join(toplevel, marker));
      return true;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  });
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Admit a named commit target through the existing #3794 root admission (#6278).
 * The path must exist and share `--git-common-dir` with the payload root. There
 * is no non-repository fallback for a commit target: a path outside every
 * checkout, or a payload root that is not a repository, is refused. A proven
 * different repository carries its toplevel, so the caller can drop the gate
 * for a repository that is not a Directive project (#6871).
 */
function admitCommitTargetRoot(
  payloadRoot: string,
  named: string,
  runGit: GitRunner,
): CommitTargetRootResult {
  if (!isExistingDirectory(named)) {
    return {
      ok: false,
      code: "prospective-scope-cover-deny",
      message: `the commit target ${named} does not exist or is not a directory`,
    };
  }
  const admission = admitEffectiveHookRoot(payloadRoot, named, runGit);
  const candidate = admission.candidate ?? "<none>";
  if (admission.foreign) {
    if (admission.refusal === "foreign-repository" && admission.candidate !== null) {
      return {
        ok: false,
        code: "foreign-repository-deny",
        message:
          "the commit target is in a different Git repository than the hook payload root; " +
          `commit from a Directive session in that project (candidate=${candidate})`,
        foreignToplevel: admission.candidate,
      };
    }
    const reason =
      admission.refusal === "unproven-identity"
        ? "resolved to a separate Git working tree whose repository identity could not be read"
        : "is in a different Git repository than the hook payload root";
    return {
      ok: false,
      code: "foreign-repository-deny",
      message: `the commit target ${reason} (candidate=${candidate})`,
    };
  }
  if (admission.candidate === null || admission.root !== admission.candidate) {
    return {
      ok: false,
      code: "prospective-scope-cover-deny",
      message:
        `the commit target ${named} is not a checkout of the hook payload root's repository ` +
        `(candidate=${candidate})`,
    };
  }
  return { ok: true, root: admission.root };
}

/**
 * True when a `git commit` command carries `--amend` (git accepts any unique prefix
 * down to `--am`). Quoted text, such as a commit message, is removed first so a
 * message that mentions the flag does not count (#6235).
 */
export function commandAmendsCommit(command: string): boolean {
  // One linear pass (no backtracking regex on shell text): drop quoted spans.
  let unquoted = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command.charAt(i);
    if (quote === null) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        unquoted += " ";
      } else {
        unquoted += ch;
      }
      continue;
    }
    if (quote === '"' && ch === "\\") {
      i++;
      continue;
    }
    if (ch === quote) quote = null;
  }
  return /(^|\s)--am(?:e(?:n(?:d)?)?)?(\s|=|$)/.test(unquoted);
}

/**
 * Shell `git commit` → prospective staged/index scope-cover (#5656 limb 3).
 * The target root is the checkout the commit names (`git -C <abs>` or one
 * `cd <abs> &&`), admitted through `admitEffectiveHookRoot`; a commit with
 * neither is judged at the hook project root as before (#6278). Staged paths and
 * the worktree story binding are read on that root (#6247). Returns deny when
 * cover fails; null when the command is not a git commit.
 */
function decideProspectiveGitCommitScopeCover(
  input: HookDispatchInput,
  toolName: string,
  seams: HookPolicySeams,
  warnings: string[],
): HookDecision | null {
  const command = hookShellCommand(input.payload);
  if (command === null) return null;
  const target = resolveCommitTarget(command);
  if (target === null) return null;
  // #6535 site (d): under a live merge-gate signal the staged-path-outside-file_scope
  // result, the no-positive-allow result and the index-snapshot word warn instead of
  // refusing; the shell route continues and the final allow carries the warning.
  // The signal is the target checkout's own: each root has its own trigger copy.
  const warnAt = (root: string, refusal: string): boolean =>
    createMergeGateWarner(
      root,
      seams,
      memoizeGitRunner(seams.ritualRunGit ?? defaultGitRunner),
      warnings,
    ).warn(refusal);
  if (target.kind === "unresolvable") {
    return deny(
      input,
      "prospective-scope-cover-deny",
      toolName,
      `Directive denied ${toolName}: the git commit target cannot be resolved to one checkout: ` +
        `${target.reason} (#6278). ${COMMIT_TARGET_ACCEPTED_FORMS}`,
    );
  }
  const indexWord = findGitCommitIndexMutatingWord(command);
  // The payload root stays the identity for authz, kill-switch and deny(); only
  // the index and story selection move to the target root (#6278).
  const payloadRoot = resolve(input.projectRoot);
  let targetRoot = payloadRoot;
  if (target.kind === "named") {
    const runGit = memoizeGitRunner(seams.ritualRunGit ?? defaultGitRunner);
    const admitted = admitCommitTargetRoot(payloadRoot, target.path, runGit);
    if (!admitted.ok) {
      // A commit into a different repository that is not a Directive project is
      // governed by that repository's own hooks and policy, not this gate (#6871).
      if (
        admitted.foreignToplevel !== undefined &&
        !commitTargetMayBeDirectiveProject(admitted.foreignToplevel)
      ) {
        return null;
      }
      return deny(
        input,
        admitted.code,
        toolName,
        `Directive denied ${toolName}: ${admitted.message} (#6278). payloadRoot=${payloadRoot}`,
      );
    }
    targetRoot = admitted.root;
  }
  if (indexWord !== null) {
    // Judged on the checkout the commit names, not the payload root (#6278).
    const indexRefusal =
      `Directive denied ${toolName}: git commit -a/--all/-am/--include or pathspecs change the ` +
      "file set after the pre-tool index snapshot (#5656). Stage the intended paths first " +
      "(git add …) then commit with -m/-F only — no -a/--all and no trailing pathspecs. " +
      `Word read as index-changing: ${JSON.stringify(indexWord)} (#6471).`;
    if (!warnAt(targetRoot, indexRefusal)) {
      return deny(input, "prospective-scope-cover-deny", toolName, indexRefusal);
    }
  }
  const rootsNote =
    targetRoot === payloadRoot ? "" : ` ${formatHookRootNote(payloadRoot, targetRoot)}`;
  let staged: readonly string[];
  let stagedEntries: readonly StagedIndexEntry[] | undefined;
  if (seams.listStagedRelPaths && !seams.listStagedIndexEntries) {
    staged = seams.listStagedRelPaths(targetRoot);
  } else {
    const listed = (seams.listStagedIndexEntries ?? listStagedIndexEntries)(targetRoot);
    if (!listed.ok) {
      return deny(
        input,
        "prospective-scope-cover-deny",
        toolName,
        `Directive denied ${toolName}: prospective scope-cover could not list staged paths (#5656). ${listed.message}${rootsNote}`,
      );
    }
    stagedEntries = listed.entries;
    staged = stagedRelPathsFromEntries(listed.entries);
  }
  const environ = input.environ ?? process.env;
  const cover = evaluateProspectiveScopeCover({
    projectRoot: targetRoot,
    stagedRelPaths: staged,
    commitAmend: commandAmendsCommit(command),
    ...(stagedEntries !== undefined ? { stagedEntries } : {}),
    ...(seams.readStagedBlob !== undefined ? { readStagedBlob: seams.readStagedBlob } : {}),
    ...(seams.readHeadTree !== undefined ? { readHeadTree: seams.readHeadTree } : {}),
    ...(seams.readHeadBlob !== undefined ? { readHeadBlob: seams.readHeadBlob } : {}),
    inspectScope: seams.inspectScope,
    loadStoryWriteFence: seams.loadStoryWriteFence,
    ...(seams.resolveStoryWriteAllow !== undefined
      ? { resolveStoryWriteAllow: seams.resolveStoryWriteAllow }
      : {}),
    env: environ,
    resolveStoryBinding: (root) =>
      resolveWorktreeStoryBinding(root, {
        env: environ,
        ...(seams.readWorkerAuthAssignment !== undefined
          ? { readWorkerAuthAssignment: seams.readWorkerAuthAssignment }
          : {}),
      }),
  });
  if (cover.ok) return null;
  const coverRefusal = `${cover.message}${rootsNote}`;
  if (cover.advisoryCapable === true && warnAt(targetRoot, coverRefusal)) return null;
  return deny(input, "prospective-scope-cover-deny", toolName, coverRefusal);
}

/**
 * Prospective staged/index scope-cover gate (#5656 Prefer-A Bound limb 3).
 * Refuses when any staged product path lacks covering running-scope governing
 * allow `file_scope`. Does not rewrite or bless historical uncovered commits.
 * Lifecycle/installer-only staged sets skip product coverage (setup deposits +
 * xBRIEF lifecycle commits before the first activate) (#5656 Greptile).
 * A planning-publication staged set (#5839, see ./planning-publication.ts) is
 * admitted before the story binding and ready-scope guard.
 * Staged entries whose change the ownership API calls Directive-only, and that
 * pass the raw-path, mode and blob-read safeguards, leave the product set
 * before the story binding (#5771, see ./directive-only-drop.ts).
 * Reachability residuals: `verify:hooks-installed` and `--no-verify`.
 */
export interface ProspectiveScopeCoverInput {
  readonly projectRoot: string;
  /** Staged/index paths as project-relative POSIX (deletions/renames included). */
  readonly stagedRelPaths: readonly string[];
  readonly inspectScope?: typeof inspectActiveScope;
  readonly loadStoryWriteFence?: (
    projectRoot: string,
    scopePath: string | null,
  ) => StoryWriteFenceView;
  /** Shared extra-path decision for the outside portion (#6221 test seam). */
  readonly resolveStoryWriteAllow?: typeof resolveStoryWriteAllow;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Worktree story binding on `projectRoot` (#6247 / #6233): `bound` selects
   * that story, `refuse` denies with the resolver's reason, `none` keeps the
   * earlier selection. Defaults to `resolveWorktreeStoryBinding(projectRoot)`.
   */
  readonly resolveStoryBinding?: (projectRoot: string) => WorktreeStoryBinding;
  /**
   * Raw staged index entries for the same index as `stagedRelPaths` (#5839).
   * When present, the planning-publication classifier runs on them before
   * path normalization; when absent, no planning-publication admission.
   */
  readonly stagedEntries?: readonly StagedIndexEntry[];
  /** Index blob reader; defaults to `git cat-file blob` on `projectRoot` (#5839). */
  readonly readStagedBlob?: (projectRoot: string, blob: string) => string | null;
  /** HEAD tree reader for the Directive-only drop (#5771); defaults to git. */
  readonly readHeadTree?: HeadTreeReader;
  /** HEAD blob reader by object id for the Directive-only drop (#5771); defaults to git. */
  readonly readHeadBlob?: BlobReader;
  /** Merge-commit excuse (#6379 item 6); defaults to {@link excuseMergeArrivals}. */
  readonly excuseMergeArrivals?: typeof excuseMergeArrivals;
  /** Release-bump lane admission (#6235); defaults to {@link evaluateReleaseBumpAdmission}. */
  readonly evaluateReleaseBumpAdmission?: typeof evaluateReleaseBumpAdmission;
  /** True for `git commit --amend`; the release-bump lane never admits it (#6235). */
  readonly commitAmend?: boolean;
}

export interface ProspectiveScopeCoverResult {
  readonly ok: boolean;
  readonly message: string;
  readonly uncovered: readonly string[];
  readonly scopePath: string | null;
  /**
   * True only for the two story `file_scope` results (staged paths outside it, no
   * positive governing allow). A caller may treat just these as advisory under a
   * live merge-gate signal (#6535); every other not-ok result keeps refusing.
   */
  readonly advisoryCapable?: true;
}

/**
 * Lifecycle xBRIEF trees and exact Directive-managed host-hook deposit paths
 * are not product coverage targets for prospective git-commit scope-cover
 * (#5656). Consumer-owned files under `.cursor/hooks/` (etc.) stay product.
 */
const MANAGED_HOOK_DEPOSIT_REL_PATHS: ReadonlySet<string> = new Set([
  ".claude/settings.json",
  ".grok/hooks/deft.json",
  ".grok/hooks/deft-pretooluse-wrapper.sh",
  ".cursor/hooks.json",
  ".codex/hooks.json",
  ".agents/hooks.json",
  ".agents/deft-hook.mjs",
  ".pi/extensions/deft-directive.js",
  ".pi/deft-hook.mjs",
  ".deft/hook-gate-off.json",
]);

const PI_MANAGED_OUTER_REL_RE = /^\.pi\/deft-hook(?:-[a-f0-9]{8})?\.mjs$/i;

/** True when a repo-relative POSIX path is Directive's managed `.pi/` hook deposit (#7772). */
export function isPiManagedHookSelfProtectRelPath(relPathPosix: string): boolean {
  const p = relPathPosix.replace(/\\/g, "/").replace(/^\.\//, "");
  return p.toLowerCase() === ".pi/extensions/deft-directive.js" || PI_MANAGED_OUTER_REL_RE.test(p);
}

export function isLifecycleOrInstallerRelPath(relPathPosix: string): boolean {
  const p = relPathPosix.replace(/\\/g, "/").replace(/^\.\//, "");
  if (p.length === 0) return false;
  if (MANAGED_HOOK_DEPOSIT_REL_PATHS.has(p)) return true;
  // Lifecycle trees only — do not use isInstallerManagedPath here: that set
  // includes package.json / lockfiles used for ordinary product edits (#5656).
  if (p.startsWith("xbrief/") || p.startsWith("vbrief/")) return true;
  return false;
}

export function evaluateProspectiveScopeCover(
  input: ProspectiveScopeCoverInput,
): ProspectiveScopeCoverResult {
  const projectRoot = resolve(input.projectRoot);
  // Planning-publication whole-set classifier (#5839): raw git paths, before the
  // backslash normalization below. A refuse is never a deny; it falls through.
  const blobReader = input.readStagedBlob ?? readStagedBlob;
  const planning =
    input.stagedEntries === undefined
      ? null
      : classifyPlanningPublicationSet(input.stagedEntries, (blob) =>
          blobReader(projectRoot, blob),
        );
  const staged = input.stagedRelPaths
    .map((p) => p.replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter((p) => p.length > 0);
  if (staged.length === 0) {
    return {
      ok: true,
      message: "No staged paths to cover.",
      uncovered: [],
      scopePath: null,
    };
  }
  // Release-bump lane (#6235 B4): a staged set that matches a live release-bump
  // grant's use record is admitted before the story binding and the ready-scope
  // check. Reserves under the authz store lock and spends nothing; any other
  // set (and every refusal) falls through to the rails below unchanged.
  if (input.stagedEntries !== undefined) {
    const bump = (input.evaluateReleaseBumpAdmission ?? evaluateReleaseBumpAdmission)({
      projectRoot,
      entries: input.stagedEntries.map((entry) => ({
        path: entry.path,
        kind: entry.kind,
        mode: entry.mode,
        blob: entry.blob,
      })),
      ...(input.commitAmend === true ? { amend: true } : {}),
    });
    if (bump.admitted) {
      return { ok: true, message: bump.message, uncovered: [], scopePath: null };
    }
  }
  let productStaged = staged.filter((rel) => !isLifecycleOrInstallerRelPath(rel));
  if (productStaged.length === 0) {
    return {
      ok: true,
      message:
        "Lifecycle/installer-only staged set; product prospective scope-cover not required (#5656).",
      uncovered: [],
      scopePath: null,
    };
  }
  // #5771: drop Directive-only entries by raw staged entry, after the lifecycle
  // filter. With no raw staged entries (the listStagedRelPaths seam) nothing drops.
  let drop: DirectiveOnlyPartition | null = null;
  if (input.stagedEntries !== undefined) {
    drop = partitionDirectiveOnlyEntries({
      projectRoot,
      entries: input.stagedEntries.filter((entry) => {
        const rel = normalizeStagedPath(entry.path);
        return rel.length > 0 && !isLifecycleOrInstallerRelPath(rel);
      }),
      readStagedBlob: blobReader,
      ...(input.readHeadTree !== undefined ? { readHeadTree: input.readHeadTree } : {}),
      ...(input.readHeadBlob !== undefined ? { readHeadBlob: input.readHeadBlob } : {}),
    });
    if (drop.dropped.length > 0) {
      productStaged = drop.keptEntries
        .map((entry) => normalizeStagedPath(entry.path))
        .filter((rel) => rel.length > 0);
      if (productStaged.length === 0) {
        return {
          ok: true,
          message:
            "Directive-only staged set; product prospective scope-cover not required (#5771). " +
            `Directive-only paths: ${drop.dropped.join(", ")}.`,
          uncovered: [],
          scopePath: null,
        };
      }
    }
  }
  const directiveNote = formatDirectiveOnlyRefusalNote(drop);
  const withNote = (message: string): string =>
    directiveNote.length > 0 ? `${message} ${directiveNote}` : message;
  if (planning?.admitted === true) {
    // Before the story binding and ready-scope guard: a planning-only set needs
    // no implementation scope. Stamps nothing; no merge-time credit (#5839).
    return { ok: true, message: planning.message, uncovered: [], scopePath: null };
  }
  const env = input.env ?? {};
  const binding = (
    input.resolveStoryBinding ?? ((root: string) => resolveWorktreeStoryBinding(root, { env }))
  )(projectRoot);
  if (binding.kind === "refuse") {
    // A refusal is not "no binding": never fall back to another eligible story (#6247).
    return {
      ok: false,
      message: withNote(`Prospective scope-cover denied (#6247): ${binding.message}`),
      uncovered: productStaged,
      scopePath: null,
    };
  }
  let scope: ActiveScopeInspection;
  if (binding.kind === "bound" && binding.landsWithProductMove) {
    // #6480: admitted through the in-PR completion move. inspectActiveScope
    // (and the intent ceiling inside its preflight) is skipped, so the commit
    // path applies the implement intent ceiling itself.
    const intent = evaluateIntentCeilingFromEnv("implement", env);
    if (!intent.allowed) {
      return {
        ok: false,
        message: withNote(`Prospective scope-cover denied (#6480): ${intent.reason}`),
        uncovered: productStaged,
        scopePath: null,
      };
    }
    scope = { ready: true, path: binding.path, message: inPrCompletionScopeMessage(binding) };
  } else {
    scope = (input.inspectScope ?? inspectActiveScope)(projectRoot, {
      env,
      ...(binding.kind === "bound" ? { boundPath: binding.path } : {}),
    });
  }
  if (!scope.ready || scope.path === null) {
    return {
      ok: false,
      // #5771 / #5949: a set holding Directive paths gets the per-path note
      // instead of the write-a-brief recovery.
      message:
        directiveNote.length > 0
          ? `Prospective scope-cover denied: no ready running scope for staged paths (#5656). ` +
            `${scope.message} ${directiveNote}`
          : `Prospective scope-cover denied: no ready running scope for staged paths (#5656). ` +
            `${scope.message} Recovery: ${SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE}.`,
      uncovered: productStaged,
      scopePath: null,
    };
  }
  const loadFence = input.loadStoryWriteFence ?? loadStoryWriteFenceFromMergeBase;
  const fence = loadFence(projectRoot, scope.path);
  if (isStoryWriteFenceUnreadable(fence)) {
    return {
      ok: false,
      message: withNote(
        `Prospective scope-cover denied: story write fence unreadable (#5656). ` +
          `${fence.unreadableDetail}${formatStoryWriteFenceBaseNote(fence)}`,
      ),
      uncovered: productStaged,
      scopePath: scope.path,
    };
  }
  if (!hasPositiveGoverningStoryAllow(fence)) {
    return {
      ok: false,
      message: withNote(
        `Prospective scope-cover denied: selected scope lacks positive governing ` +
          `allow file_scope (#5656).${formatStoryWriteFenceBaseNote(fence)} ${formatPositiveGoverningAllowDeny(fence)}`,
      ),
      uncovered: productStaged,
      scopePath: scope.path,
      advisoryCapable: true,
    };
  }
  // #6221: on a fence read at the merge base, the staged set uses the shared
  // extra-path decision (same authority and budget as the write fence and
  // verify:scope-provenance). Merge arrivals identical to an authoritative
  // MERGE_HEAD entry are not the story's change: they neither spend nor count.
  const sharedRule =
    input.resolveStoryWriteAllow !== undefined ||
    (typeof fence.mergeBaseSha === "string" && fence.fileScope.length > 0);
  let extraRefusal = "";
  let stagedWarnings: readonly string[] = [];
  let merge: ReturnType<typeof excuseMergeArrivals> | null = null;
  let uncovered: string[];
  if (sharedRule) {
    merge =
      productStaged.length === 0
        ? null
        : (input.excuseMergeArrivals ?? excuseMergeArrivals)({
            projectRoot,
            paths: productStaged,
            stagedEntries: input.stagedEntries,
            deliveryRef: fence.baseRef,
          });
    const excused = new Set(merge?.excused ?? []);
    const storyStaged = productStaged.filter((rel) => !excused.has(rel));
    const stagedAllow = (input.resolveStoryWriteAllow ?? resolveStoryWriteAllow)({
      projectRoot,
      fence,
      targets: storyStaged,
      mode: "commit",
      excludeFromInventory: [...excused],
    });
    // A refusal never falls back to the raw file_scope (fail closed).
    const coverGlobs = stagedAllow.kind === "unchanged" ? fence.fileScope : stagedAllow.storyAllow;
    uncovered = storyStaged.filter((rel) => !matchAny(coverGlobs, rel));
    if (stagedAllow.kind === "refuse" && uncovered.length > 0) {
      extraRefusal = ` ${stagedAllow.reason}`;
    }
    if (stagedAllow.kind === "scope") {
      stagedWarnings = stagedAllow.warnings ?? [];
    }
  } else {
    const outside = productStaged.filter((rel) => !matchAny(fence.fileScope, rel));
    // A merge commit excuses only staged entries identical to an authoritative
    // MERGE_HEAD entry; file_scope itself still comes from the merge base (#6379).
    merge =
      outside.length === 0
        ? null
        : (input.excuseMergeArrivals ?? excuseMergeArrivals)({
            projectRoot,
            paths: outside,
            stagedEntries: input.stagedEntries,
            deliveryRef: fence.baseRef,
          });
    uncovered = merge === null ? outside : [...merge.remaining];
  }
  if (uncovered.length > 0) {
    return {
      ok: false,
      message: withNote(
        `Prospective scope-cover denied: staged path(s) outside governing file_scope ` +
          `(#5656): ${uncovered.join(", ")}.${extraRefusal} This gate is prospective only — it does not ` +
          "rewrite or bless earlier uncovered commits. Residuals: verify:hooks-installed; --no-verify.",
      ),
      uncovered,
      scopePath: scope.path,
      advisoryCapable: true,
    };
  }
  return {
    ok: true,
    message:
      `Prospective scope-cover passed for ${String(productStaged.length)} product staged path(s)` +
      (merge !== null && merge.excused.length > 0
        ? ` (${String(merge.excused.length)} unchanged from the fetched default branch in this merge, #6379).`
        : ".") +
      (stagedWarnings.length > 0 ? ` ${stagedWarnings.join(" ")}` : ""),
    uncovered: [],
    scopePath: scope.path,
  };
}

/**
 * Render host-facing hook output.
 *
 * Cursor deposits use `failClosed: true` with a tool.before timeout above the
 * gated-ritual / live agent-hook readiness budget
 * (`CURSOR_TOOL_BEFORE_TIMEOUT_SECONDS` in init-deposit/agent-hooks; #3246).
 * Cursor treats empty/null stdout (or a host timeout kill) as a hook failure
 * and blocks the tool — so Cursor allows must emit explicit
 * `{"permission":"allow"}` within the deposit timeout. Other hosts keep empty
 * allow so the host permission flow is unchanged — except session.start /
 * session.compact soft re-bind injection (#3171), which surfaces checklist
 * text without a write tool, and tool.before allow advisories (#5281 kill-force,
 * #5386 stale-pin Warning:) which must not be dropped by empty allow.
 *
 * Cursor stdout always includes `code` (stable machine-readable decision code)
 * so agents can distinguish policy denials from host-integration failures
 * without parsing English (#2864). Exit status still does not encode the
 * verdict — see hook-dispatch `run()` exit-code contract.
 */
/** Host-visible allow text: kill-force reason (#5281) or Warning: advisories (#5386). */
function allowAdvisoryText(decision: HookDecision): string | null {
  const msg = decision.message.trim();
  if (msg.length === 0) return null;
  if (decision.code === "kill-force-ready") return msg;
  if (/\bWarning:/.test(msg)) return msg;
  return null;
}

/** Max length of the single session-end diagnostic line (#6274). */
export const SESSION_END_DIAGNOSTIC_MAX_CHARS = 400;

export type SessionEndHookOutcome =
  | SessionEndReleaseResult["outcome"]
  | "unsupported-host"
  | "launch-root-mismatch"
  | "pin-mismatch"
  | "release-failed";

export interface SessionEndHookInput {
  readonly host: HookHost;
  readonly projectRoot: string;
  readonly payload: unknown;
  /** Hook process env; read only for the host provider flag, never for an owner id. */
  readonly environ?: NodeJS.ProcessEnv;
  /** Checkout that owns the running hook-bin, or null when unknown (source runs). */
  readonly launchRoot: string | null;
}

export interface SessionEndHookSeams {
  readonly cheapInSync?: (root: string) => CheapInSyncResult;
  readonly release?: typeof releaseOwnedOccupancyOnSessionEnd;
}

export interface SessionEndHookResult {
  /** Always 0: a SessionEnd hook cannot block and must never fail shutdown. */
  readonly exitCode: 0;
  readonly outcome: SessionEndHookOutcome;
  /** One bounded line for stderr. */
  readonly diagnostic: string;
}

function sessionEndDiagnostic(text: string): string {
  const line = `Directive session end: ${text}`.replace(/\s+/g, " ").trim();
  return line.length <= SESSION_END_DIAGNOSTIC_MAX_CHARS
    ? line
    : `${line.slice(0, SESSION_END_DIAGNOSTIC_MAX_CHARS - 3)}...`;
}

function sameRealRoot(a: string, b: string): boolean {
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(a) === real(b);
}

/**
 * Event-specific session.end path (#6274 Prefer-A Bound limb 2).
 *
 * Keeps the launch-root and pin checks (a mismatch releases nothing), skips
 * setup completion and policy dispatch, and turns every failure into one
 * bounded diagnostic. The owner id comes only from the payload via the host
 * identity contract, never from `DEFT_SESSION_ID` or other ambient identity.
 * Exit code is always 0; exit 0 does not mean a lease was released.
 */
export function runSessionEndHook(
  input: SessionEndHookInput,
  seams: SessionEndHookSeams = {},
): SessionEndHookResult {
  const done = (outcome: SessionEndHookOutcome, text: string): SessionEndHookResult => ({
    exitCode: 0,
    outcome,
    diagnostic: sessionEndDiagnostic(text),
  });
  try {
    if (!(SESSION_END_HOOK_HOSTS as readonly string[]).includes(input.host)) {
      return done("unsupported-host", `host ${input.host} has no session-end support; no release.`);
    }
    const projectRoot = resolve(input.projectRoot);
    if (input.launchRoot !== null && !sameRealRoot(input.launchRoot, projectRoot)) {
      return done(
        "launch-root-mismatch",
        `payload root ${normalizeHookProjectRoot(projectRoot)} does not match launch root ` +
          `${normalizeHookProjectRoot(input.launchRoot)}; no release.`,
      );
    }
    const cheap = (seams.cheapInSync ?? checkCheapInSync)(projectRoot);
    if (cheap.failClosed) {
      return done(
        "pin-mismatch",
        `installed runtime identity check failed (pin=${cheap.pinVersion ?? "?"} ` +
          `installed=${cheap.installedVersion ?? "?"}); no release.`,
      );
    }
    // Pass an environ without DEFT_* identity: only the provider flag matters.
    const environ: NodeJS.ProcessEnv = {};
    const grokFlag = input.environ?.GROK_HOOK_EVENT;
    if (grokFlag !== undefined) environ.GROK_HOOK_EVENT = grokFlag;
    const identity = resolveHookHostIdentity(input.host, input.payload, environ);
    const result = (seams.release ?? releaseOwnedOccupancyOnSessionEnd)(projectRoot, {
      ownerSessionId: identity.status === "ok" ? identity.sessionId : null,
    });
    return done(result.outcome, result.message);
  } catch (cause) {
    return done("release-failed", `release failed on its non-blocking path: ${String(cause)}`);
  }
}

export function renderHostDecision(host: HookHost, decision: HookDecision): string {
  if (host === "agy") return renderAgyHostDecision(decision);
  if (host === "pi") return renderPiHostDecision(decision);
  if (decision.verdict === "allow") {
    const advisory = decision.event === "tool.before" ? allowAdvisoryText(decision) : null;
    if (
      decision.event === "tool.before" &&
      decision.updatedInput !== undefined &&
      hostAcceptsUpdatedInput(host)
    ) {
      if (host === "cursor") {
        return JSON.stringify({
          permission: "allow",
          code: decision.code,
          updated_input: decision.updatedInput,
          ...(advisory !== null ? { agent_message: advisory } : {}),
        });
      }
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: decision.updatedInput,
          ...(advisory !== null ? { permissionDecisionReason: advisory } : {}),
        },
      });
    }
    const soft = softAgentsRebindWireText(decision);
    const disableNotice = sessionStartDisableNotice(decision);
    const injected = disableNotice ?? soft;
    if (host === "cursor") {
      if (decision.event === "session.start") {
        if (disableNotice !== null) {
          // Cursor sessionStart injects additional_context into the conversation.
          return JSON.stringify({
            permission: "allow",
            code: decision.code,
            additional_context: disableNotice,
          });
        }
        const additionalContext = composeCursorSessionStartAdditionalContext(decision, soft);
        if (additionalContext !== undefined) {
          // Cursor sessionStart injects additional_context into the conversation.
          return JSON.stringify({
            permission: "allow",
            code: decision.code,
            additional_context: additionalContext,
          });
        }
      }
      if (decision.event === "session.compact" && injected !== null) {
        // Cursor preCompact is observational; user_message surfaces the soft cue.
        // Hard re-arm still ran via bookkeeping; agent path also gets SessionStart on resume.
        return JSON.stringify({
          user_message: injected,
          code: decision.code,
        });
      }
      if (decision.event === "prompt.submit" || decision.event === "agent.response") {
        return JSON.stringify({ continue: true, code: decision.code });
      }
      if (advisory !== null) {
        return JSON.stringify({
          permission: "allow",
          code: decision.code,
          agent_message: advisory,
        });
      }
      return JSON.stringify({ permission: "allow", code: decision.code });
    }
    if (
      injected !== null &&
      (decision.event === "session.start" || decision.event === "session.compact")
    ) {
      if (host === "claude" || host === "codex") {
        const hookEventName = decision.event === "session.start" ? "SessionStart" : "PostCompact";
        return JSON.stringify({
          hookSpecificOutput: {
            hookEventName,
            additionalContext: injected,
          },
        });
      }
      if (host === "grok") {
        return JSON.stringify({
          decision: "allow",
          reason: injected,
          additional_context: injected,
        });
      }
    }
    // tool.before allow advisories must print (#5281 kill-force; #5386 Warning:).
    // Claude/Codex: additionalContext only — do not set permissionDecision (that
    // would auto-approve and skip the host permission prompt; Greptile #5433).
    if (advisory !== null) {
      if (host === "grok") {
        return JSON.stringify({
          decision: "allow",
          reason: advisory,
        });
      }
      if (host === "claude" || host === "codex") {
        return JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext: advisory,
          },
        });
      }
    }
    return "";
  }
  switch (host) {
    case "claude":
    case "codex":
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: decision.message,
        },
      });
    case "grok":
      return JSON.stringify({ decision: "deny", reason: decision.message });
    case "cursor":
      if (decision.event === "prompt.submit" || decision.event === "agent.response") {
        return JSON.stringify({
          continue: false,
          user_message: decision.message,
          code: decision.code,
        });
      }
      return JSON.stringify({
        permission: "deny",
        user_message: decision.message,
        agent_message: decision.message,
        code: decision.code,
      });
  }
}
