import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  enforceConsumerHeaderPlaceholderAtCompletionChokepoint,
  enforceConsumerHeaderPlaceholderWhenProductEvidence,
} from "../check/consumer-header-placeholder.js";
import {
  SESSION_COMPLETED_AC_REMEDIATION,
  type SessionCompletedDelivery,
  sha256OfFile,
  writeSessionCompletedMarker,
} from "../check/session-completed-ac.js";
import { resolveDeclaredTestCommand } from "../consumer-test-lane/evaluate.js";
import { InstrumentedVbriefCrud, persistCrudMetrics } from "../eval/crud-telemetry.js";
import {
  ContainedWriteError,
  ContainedWriteErrorCode,
  containedRemove,
  containedWrite,
} from "../fs/contained-write.js";
import {
  assertDestinationNotSymlink,
  assertProjectionContained,
  ProjectionContainmentError,
} from "../fs/projection-containment.js";
import {
  applyClauseDerivationToPlan,
  maybeEmitAcceptanceStampFromChange,
} from "../intake/clause-derivation.js";
import { evaluateIssuePlanIdAdmission, planIdIdentityLockPath } from "../intake/issue-ingest.js";
import { hasArtifactSuffix } from "../layout/resolve.js";
import { stampExistingEnvelopes } from "../lifecycle/brief-envelope.js";
import { evaluateCompletedPlanConsistency } from "../lifecycle/completed-consistency.js";
import {
  type CompletedTipTwinResult,
  evaluateCancelShippedOriginRefuse,
  type IssueCloseKind,
} from "../lifecycle/completed-tracked-on-delivery.js";
import type { LiteralAcceptanceRunner } from "../literal-acceptance/index.js";
import { evaluateOnePrUnit } from "../one-pr-unit/evaluate.js";
import { normalizeOrigin, uniqueOrigins } from "../one-pr-unit/origin-set.js";
import { getDefaultAppStore } from "../one-pr-unit/simulator.js";
import { enforceLiveOnePrUnitCheck, resolveProductionAppStore } from "../one-pr-unit/store.js";
import type { OriginRef } from "../one-pr-unit/types.js";
import type { IssueRef } from "../orphan-active/refs.js";
import {
  advancePlanAfterComplete,
  type CompleteAdvanceSeams,
} from "../plan-sequence/complete-advance.js";
import {
  applyAcceptanceDispositionGrants,
  checkCitedAcceptanceDispositionGrants,
  recordAcceptanceDispositionUse,
} from "../policy/acceptance-disposition-grant.js";
import { recordDeliveryIdentityAttestUse } from "../policy/delivery-identity-attest-grant.js";
import {
  evaluateSmallChangeLaneGate,
  type SmallChangeLaneGateOverrides,
} from "../policy/small-change-lane.js";
import { resolveSpecGuard } from "../policy/spec-guard.js";
import { defaultRunGh, fetchClosingIssuesReferences } from "../pr-protected-issues/gh.js";
import type { RunGhFn } from "../pr-protected-issues/types.js";
import type { GitRunner } from "../session/git.js";
import { assertAppendLockOwned, type HeldLock, withAppendLock } from "../slice/lock.js";
import { ITEM_STATUS_ALIASES } from "../vbrief-validate/constants.js";
import { validateFilename } from "../vbrief-validate/filename.js";
import { readAcceptanceClauses } from "../verify-ac/clauses.js";
import type { SpecDriftDeliverySource, SpecDriftLedger } from "../verify-source/spec-drift.js";
import {
  gateScopeCompleteSpecDrift,
  recordScopeCompleteDrift,
  rollbackScopeCompleteDrift,
  snapshotSpecDriftLedger,
  spentGrantIdsSinceSnapshot,
} from "../verify-source/spec-drift.js";
import {
  type AdmittedSourceActivateOptions,
  acceptanceRecordActivationWarnings,
  evaluateAcceptanceActivateGate,
  evaluateAdmittedSourceActivateGate,
} from "./acceptance-activate-gate.js";
import {
  type CriterionAcceptanceReport,
  evaluateAcceptanceEvidenceGate,
  evaluateScopeCompleteAcceptanceWalk,
  formatAcceptanceCompletionListing,
  migrateNoneStatedForHistoricalShip,
  persistClauseKeyedPendingItems,
  restoreGrantedDispositionOriginals,
  stampMergeFromCompletionProvenance,
} from "./acceptance-evidence.js";
import { append, canonicalLogPath, newDecisionId } from "./audit-log.js";
import {
  atomicWriteBrief,
  formatBriefJson,
  readBriefForMutation,
  validateBriefForPersist,
} from "./brief-io.js";
import { stampCompletionMetadata } from "./capacity-stamp.js";
import {
  applyPromoteClauseFileScopeBind,
  shouldApplyPromoteClauseFileScopeBind,
} from "./clause-file-scope-bind.js";
import {
  LIFECYCLE_FOLDERS,
  type LifecycleFolder,
  MOVE_LABELS,
  type ScopeAction,
  STATUS_PRECONDITIONS,
  STAY_LABELS,
  TRANSITIONS,
} from "./constants.js";
import {
  detectLifecycleFolder,
  updateDecomposedChildBackReferences,
  updateDecomposedParentBackReferences,
} from "./decomposed-refs.js";
import {
  briefWithoutDurableCompletionProvenance,
  classifyStoredDeliveryDisposition,
  type DeliveryEvidenceInput,
  discoverDeliveryEvidenceForComplete,
  evaluateDeliveryGate,
  type FetchClosingIssueIdsFn,
  type FetchClosingPrRefsFn,
  type FetchPrChangedFilesFn,
  type FetchPrPayloadFn,
  type MergeTimeForge,
  type NonDeliveryDisposition,
  resolveCompletionSessionId,
  stampDeliveryProvenance,
} from "./delivery-evidence.js";
import { evaluateEffortActivateGate } from "./effort-activate-gate.js";
import {
  evaluateInPrCompletionInputs,
  IN_PR_POST_MERGE_PATH,
  listBranchChangedPaths,
  resolveBranchMergeBase,
} from "./lands-with-product.js";
import { evaluateLaneIngressGate, type LaneIngressGateResult } from "./lane-ingress-gate.js";
import { LANDS_WITH_PRODUCT, stampLifecycleWrite } from "./lifecycle-write.js";
import { syncProjectDefinitionAfterScopeMove } from "./project-definition-sync.js";
import { syncSpecificationAfterScopeMove } from "./specification-sync.js";
import { formatUnreachableTransitionHint } from "./transition-hint.js";
import { utcNowIso } from "./vbrief-json.js";
import type { WipCapCheck } from "./wip-cap-check.js";

export interface TransitionResult {
  readonly ok: boolean;
  readonly message: string;
  /** Per-criterion acceptance reports when complete ran the #3240 gate. */
  readonly acceptanceReports?: readonly CriterionAcceptanceReport[];
}

/** Optional completion evidence / disposition for the delivery gate (#3041 / #3675). */
export interface TransitionOptions {
  /**
   * In-PR completion (#6277): complete inside the story's last product PR.
   * Skips the post-merge delivery gate, writes no delivered provenance and no
   * merge evidence, and stamps lifecycleWrite `lands-with-product`.
   */
  readonly inPr?: boolean;
  /** Test seam for in-PR mode: the branch's changed paths (null = unreadable). */
  readonly inPrChangedPaths?: readonly string[] | null;
  readonly deliveryEvidence?: DeliveryEvidenceInput | null;
  readonly nonDeliveryDisposition?: NonDeliveryDisposition | null;
  readonly runGit?: GitRunner;
  readonly verifier?: string;
  readonly assumeEvidenceValidated?: boolean;
  /** Prefer-A identity-join seams (#3675); forwarded to evaluateDeliveryGate. */
  readonly fetchPrPayload?: FetchPrPayloadFn;
  /** One-PR-unit closer-set seam only; not a delivery-identity basis (#5710). */
  readonly fetchClosingIssueIds?: FetchClosingIssueIdsFn;
  /**
   * Merge-time association seam (#5710 P3); forwarded to evaluateDeliveryGate
   * and to delivery discovery's `deft-story: N` mark step (#6873).
   */
  readonly mergeTimeForge?: MergeTimeForge;
  /** Brief-in-PR-diff identity fallback seam (#3675); forwarded to evaluateDeliveryGate. */
  readonly fetchPrChangedFiles?: FetchPrChangedFilesFn;
  /**
   * Part-line route (#6645): only the `scope:complete` command entry sets it.
   * Defaults off, so completeCohort, swarm:finalize-cohort and the in-PR tip
   * proof keep the part-line refusal.
   */
  readonly partLineAttestation?: boolean;
  /** Prefer-A complete-time issue→PR discovery seam (#3583). */
  readonly fetchClosingPrRefs?: FetchClosingPrRefsFn;
  /**
   * Test-only escape hatch: skip the #3240 per-item acceptance evidence gate.
   * Production callers MUST leave this false/undefined.
   */
  readonly skipAcceptanceEvidenceGate?: boolean;
  /** Test-only runner for the complete acceptance walk (#4060). Production leaves this unset. */
  readonly acceptanceRunner?: LiteralAcceptanceRunner;
  /** Test-only small-change lane overrides (#6204). Production leaves this unset. */
  readonly smallChangeLane?: SmallChangeLaneGateOverrides;
  /** Optional gh runner for the #5126 cancel shipped-origin refuse. */
  readonly runGh?: RunGhFn;
  /** Offline / fixture: skip live gh for the #5126 cancel refuse. */
  readonly skipGh?: boolean;
  /** Optional delivery tip override for the #5126 cancel refuse. */
  readonly tip?: string | null;
  /** Optional repo override for origin collection on cancel refuse. */
  readonly repo?: string | null;
  /** Test seam: skip the #5126 shipped-origin cancel refuse. */
  readonly skipCancelShippedOriginRefuse?: boolean;
  /** Test seam: override close-kind resolution for cancel refuse. */
  readonly resolveIssueCloseKind?: (ref: IssueRef) => IssueCloseKind;
  /** Test seam: override completed tip-twin probe for cancel refuse. */
  readonly hasCompletedTipTwin?: (ref: IssueRef) => CompletedTipTwinResult;
  /** Test seams for the post-complete plan cursor catch-up (#6205). */
  readonly planAdvanceSeams?: CompleteAdvanceSeams;
  /** Test seams for the admitted-source check at activate (#6609). Production leaves this unset. */
  readonly admittedSourceActivation?: AdmittedSourceActivateOptions;
}

/**
 * #7596: the delivery identity of a `delivered` gate result, for the session
 * marker. Null unless every field is present, so a partial identity is never
 * recorded.
 */
function markerDeliveryIdentity(
  provenance: {
    readonly disposition: string;
    readonly repository: string | null;
    readonly prNumber: number | null;
    readonly mergeCommit: string | null;
    readonly deliveryBranch: string;
  } | null,
): Omit<SessionCompletedDelivery, "briefSha256"> | null {
  if (provenance === null || provenance.disposition !== "delivered") return null;
  const mergeCommit = provenance.mergeCommit?.trim() ?? "";
  const repository = provenance.repository?.trim() ?? "";
  const deliveryBranch = provenance.deliveryBranch.trim();
  if (
    mergeCommit.length === 0 ||
    repository.length === 0 ||
    deliveryBranch.length === 0 ||
    provenance.prNumber === null
  ) {
    return null;
  }
  return { mergeCommit, repository, prNumber: provenance.prNumber, deliveryBranch };
}

/** REST node_id for one-PR-unit binding; mirrors pr-closing-keywords live path. */
function fetchDeliveryPrNodeId(pr: number, repo: string, runGh: RunGhFn): string | null {
  let result: { readonly returncode: number; readonly stdout: string; readonly stderr: string };
  try {
    result = runGh(["gh", "api", `repos/${repo}/pulls/${pr}`]);
  } catch {
    return null;
  }
  if (result.returncode !== 0) {
    return null;
  }
  try {
    const payload: unknown = JSON.parse(result.stdout);
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }
    const node = (payload as { node_id?: unknown }).node_id;
    if (typeof node === "string" && node.trim().length > 0) {
      return node.trim();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * After #3583 discovery (or explicit --pr), re-run one-PR-unit on the closer-set
 * before complete/restamp mutates. CLI skips this when --pr is omitted; discovery
 * must not bypass the multi-origin grant (#4494 / Greptile P1 on #3583).
 * Multi-origin uses the production App store + PR node id (enforceLiveOnePrUnitCheck).
 */
function enforceOnePrUnitForDiscoveredEvidence(
  _projectRoot: string,
  evidence: DeliveryEvidenceInput | null | undefined,
  options: {
    readonly runGh?: RunGhFn;
    readonly fetchClosingIssueIds?: FetchClosingIssueIdsFn;
  } = {},
): { ok: true } | { ok: false; message: string } {
  if (evidence === null || evidence === undefined) {
    return { ok: true };
  }
  const prNumber = evidence.prNumber;
  if (typeof prNumber !== "number" || !Number.isInteger(prNumber) || prNumber <= 0) {
    return { ok: true };
  }
  const repo = typeof evidence.repository === "string" ? evidence.repository.trim() : "";
  if (repo.length === 0) {
    return { ok: true };
  }

  const runGh = options.runGh ?? defaultRunGh;
  let closerSet: OriginRef[];
  if (options.fetchClosingIssueIds !== undefined) {
    const refs = options.fetchClosingIssueIds(prNumber, repo);
    if (refs === null) {
      return {
        ok: false,
        message:
          "could not read closing-issue references for one-PR-unit recheck. " +
          "Retry after fixing gh auth, rate limit, or network.",
      };
    }
    closerSet = uniqueOrigins(refs.map((ref) => normalizeOrigin(ref.repository, ref.issueNumber)));
  } else {
    const linked = fetchClosingIssuesReferences(prNumber, repo, runGh);
    if (linked === null) {
      return {
        ok: false,
        message:
          "could not read closing-issue references for one-PR-unit recheck. " +
          "Retry after fixing gh auth, rate limit, or network.",
      };
    }
    closerSet = uniqueOrigins(linked.map((issueNumber) => normalizeOrigin(repo, issueNumber)));
  }

  if (closerSet.length <= 1) {
    const unit = evaluateOnePrUnit({
      closerSet,
      grant: null,
      binding: { repo },
    });
    if (!unit.ok) {
      return { ok: false, message: unit.message };
    }
    return { ok: true };
  }

  const prNodeId = fetchDeliveryPrNodeId(prNumber, repo, runGh);
  if (prNodeId === null) {
    return {
      ok: false,
      message: `could not read PR #${prNumber} node id for one-PR-unit recheck.`,
    };
  }

  const resolved = resolveProductionAppStore();
  const store = resolved.ok
    ? resolved.store
    : options.fetchClosingIssueIds !== undefined
      ? getDefaultAppStore()
      : null;
  if (store === null) {
    return {
      ok: false,
      message: resolved.ok
        ? "one-PR-unit App store unavailable for multi-origin discovery recheck."
        : resolved.message,
    };
  }

  const unit = enforceLiveOnePrUnitCheck({
    store,
    closerSet,
    repo,
    prNodeId,
  });
  if (!unit.ok) {
    return { ok: false, message: unit.message };
  }
  return { ok: true };
}

/** Item statuses that still represent unfinished work and should advance on terminal transitions (#2862). */
const NON_TERMINAL_ITEM_STATUSES = new Set(["pending", "proposed", "running"]);

/** Terminal lifecycle actions that reconcile the brief's own plan.items (#2862). */
const OWN_ITEMS_RECONCILE_ACTIONS = new Set<ScopeAction>(["complete", "fail", "cancel"]);

/**
 * Rewrite illegal item-status spellings (complete -> completed) before complete lands (#4284).
 * Does not add those spellings to the validator enum.
 */
function normalizeItemStatusAliases(items: unknown): void {
  if (!Array.isArray(items)) {
    return;
  }
  for (const item of items) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const status = String(obj.status ?? "");
    const aliased = ITEM_STATUS_ALIASES[status];
    if (aliased !== undefined) {
      obj.status = aliased;
    }
    normalizeItemStatusAliases(obj.subItems);
    normalizeItemStatusAliases(obj.items);
  }
}

/**
 * Advance non-terminal plan.items / subItems to the terminal target status.
 * Leaves cancelled / failed / completed / other non-pending-proposed-running items alone (#2862).
 */
function advanceNonTerminalOwnItems(items: unknown, targetStatus: string): void {
  if (!Array.isArray(items)) {
    return;
  }
  for (const item of items) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const status = String(obj.status ?? "");
    if (NON_TERMINAL_ITEM_STATUSES.has(status)) {
      obj.status = targetStatus;
    }
    advanceNonTerminalOwnItems(obj.subItems, targetStatus);
    advanceNonTerminalOwnItems(obj.items, targetStatus);
  }
}

/**
 * Activate/promote must not commit when derivation leaves no clauses (#4768).
 * `applied: false` with a clauseless post-call acceptance is the no-op,
 * including a quality-strip that reports clauses but restores the floor.
 */
function zeroClauseDerivationRefusal(
  derivation: { readonly applied: boolean; readonly notice: string },
  acceptance: unknown,
): string | null {
  if (derivation.applied || readAcceptanceClauses(acceptance).length > 0) {
    return null;
  }
  const recovery =
    "Refusing scope transition (#4768): clause derivation did not apply and left no clauses. " +
    "Supply list items, test: lines, or acceptance: lines (#4374), then retry. " +
    "The intake floor (empty commands, none_stated: true) stays legal before this step and is not committed.";
  return derivation.notice.length > 0 ? `${derivation.notice}\n${recovery}` : recovery;
}

export interface ScopeDestPublishResult {
  readonly ok: boolean;
  readonly message: string;
}

/** destPath leaf/parent symlink refuse before matching-bytes accept (#3908 / #3953). */
function scopeDestPathUnsafeMessage(projectRoot: string, destPath: string): string | null {
  try {
    assertDestinationNotSymlink(projectRoot, destPath);
    return null;
  } catch (err) {
    // Operational dest-unsafe (symlink / containment / unexpected walk error):
    // returned-failure, never throw (#3908 intent-constraint free).
    return err instanceof Error ? err.message : String(err);
  }
}

function destExistedBeforeExclusiveCreate(destPath: string): boolean {
  try {
    lstatSync(destPath);
    return true;
  } catch {
    return false;
  }
}

/** Unlink dest this process O_EXCL-created when exclusive publish fails mid-write (#3908). */
function unlinkDestCreatedByFailedExclusivePublish(args: {
  readonly destPath: string;
  readonly projectRoot: string;
}): void {
  try {
    const info = lstatSync(args.destPath);
    if (info.isSymbolicLink() || info.isDirectory()) {
      return;
    }
  } catch {
    return;
  }
  try {
    containedRemove({ root: args.projectRoot, target: args.destPath });
  } catch {
    /* best-effort dest rollback */
  }
}

/** Exclusive dest publish: O_EXCL create, never POSIX tmp+rename overwrite (#3908). */
export function publishScopeDestExclusive(args: {
  readonly destPath: string;
  readonly formatted: string;
  readonly projectRoot: string;
}): ScopeDestPublishResult {
  const existedBefore = destExistedBeforeExclusiveCreate(args.destPath);
  try {
    containedWrite({
      root: args.projectRoot,
      target: args.destPath,
      data: args.formatted,
      mode: "create",
    });
    return { ok: true, message: "" };
  } catch (err: unknown) {
    if (err instanceof ContainedWriteError && err.code === ContainedWriteErrorCode.EXISTS) {
      return { ok: false, message: `Target already exists: ${args.destPath}` };
    }
    if (!existedBefore) {
      unlinkDestCreatedByFailedExclusivePublish({
        destPath: args.destPath,
        projectRoot: args.projectRoot,
      });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `Failed to write ${args.destPath}: ${msg}` };
  }
}

export interface UnlinkOwnedScopeDestArgs {
  readonly destPath: string;
  readonly projectRoot: string;
  readonly destCreatedThisAttempt: boolean;
  readonly formatted: string;
  readonly held: HeldLock;
  readonly allowUnlink: boolean;
}

/** Unlink dest only for this process's exclusive create while dest bytes still match (#3908). */
export function unlinkOwnedScopeDest(args: UnlinkOwnedScopeDestArgs): void {
  if (!args.allowUnlink || !args.destCreatedThisAttempt) {
    return;
  }
  try {
    assertAppendLockOwned(args.held);
  } catch {
    return;
  }
  try {
    const destBytes = readFileSync(args.destPath, "utf8");
    if (destBytes !== args.formatted) {
      return;
    }
  } catch {
    /* dest missing or unreadable — still attempt owned remove */
  }
  try {
    containedRemove({ root: args.projectRoot, target: args.destPath });
  } catch {
    /* best-effort dest rollback */
  }
}

export function runTransition(
  action: string,
  filePath: string,
  now: Date = new Date(),
  options: TransitionOptions = {},
): TransitionResult {
  if (!(action in TRANSITIONS)) {
    const valid = Object.keys(TRANSITIONS).sort().join(", ");
    return { ok: false, message: `Unknown action '${action}'. Valid actions: ${valid}` };
  }
  const act = action as ScopeAction;
  const resolvedPath = resolve(filePath);

  if (!existsSync(resolvedPath)) {
    // #4881: complete on a stale path after active→completed/cancelled move
    // should name the sibling, not read as a corrupted File not found.
    if (act === "complete") {
      const missingHint = hintMissingCompleteSibling(resolvedPath);
      if (missingHint !== null) {
        return { ok: false, message: missingHint };
      }
    }
    return { ok: false, message: `File not found: ${resolvedPath}` };
  }
  const basename = resolvedPath.split(/[/\\]/).pop() ?? "";
  if (!hasArtifactSuffix(basename)) {
    return {
      ok: false,
      message: `Not a vBRIEF file (expected .vbrief.json or .xbrief.json): ${basename}`,
    };
  }

  const currentFolder = detectLifecycleFolder(resolvedPath);
  if (currentFolder === null) {
    return {
      ok: false,
      message: `File is not inside a lifecycle folder (${LIFECYCLE_FOLDERS.join(", ")}): ${resolvedPath}`,
    };
  }

  const { allowedSources, targetFolder, targetStatus } = TRANSITIONS[act];
  const restampCompleted = act === "complete" && currentFolder === "completed";
  // #4768 Prefer-A: already-in-active activate is ingress revalidation, not a
  // hard invalid. vbrief-activate already treats this as a no-op; scope:activate
  // must revalidate usable clause text before succeeding.
  const activateAlreadyActive = act === "activate" && currentFolder === "active";
  if (
    !restampCompleted &&
    !activateAlreadyActive &&
    !allowedSources.includes(currentFolder as (typeof allowedSources)[number])
  ) {
    const allowedStr = allowedSources.map((s) => `${s}/`).join(", ");
    const derivedHint = LIFECYCLE_FOLDERS.includes(currentFolder as LifecycleFolder)
      ? formatUnreachableTransitionHint(act, currentFolder as LifecycleFolder, basename)
      : null;
    return {
      ok: false,
      message:
        `Invalid transition: '${act}' requires file in ${allowedStr}. ` +
        `File is in ${currentFolder}/.` +
        (derivedHint !== null ? ` ${derivedHint}` : ""),
    };
  }

  // #6277: in-PR completion is a complete from active/ only.
  if (options.inPr === true && (act !== "complete" || currentFolder !== "active")) {
    return {
      ok: false,
      message:
        act !== "complete"
          ? "--in-pr applies only to scope:complete (#6277)."
          : `scope:complete --in-pr refused (#6277): the brief must be in active/, not ${currentFolder}/. ` +
            IN_PR_POST_MERGE_PATH,
    };
  }

  // Already-active activate is acceptance ingress revalidation only (#4768).
  // D7 filename was enforced when the brief first landed; do not re-block a
  // settled active brief on a fixture / legacy name during no-op revalidation.
  if ((act === "promote" || act === "activate") && !activateAlreadyActive) {
    const d7 = validateFilename(basename);
    if (d7.length > 0) {
      return { ok: false, message: d7.join("\n") };
    }
  }

  const readResult = readBriefForMutation(resolvedPath);
  if (!readResult.ok) {
    return { ok: false, message: readResult.message };
  }
  const data = readResult.data;

  const plan = data.plan;
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) {
    return { ok: false, message: `Missing or invalid 'plan' object in ${resolvedPath}` };
  }
  const planObj = plan as Record<string, unknown>;
  const currentStatus = String(planObj.status ?? "");

  const requiredStatus = STATUS_PRECONDITIONS[act];
  if (requiredStatus !== undefined) {
    if (currentStatus === targetStatus) {
      return {
        ok: true,
        message: `No-op: ${basename} is already ${targetStatus} in ${currentFolder}/`,
      };
    }
    if (currentStatus !== requiredStatus) {
      return {
        ok: false,
        message:
          `Invalid transition: '${act}' requires status='${requiredStatus}', ` +
          `but ${basename} has status='${currentStatus}'.`,
      };
    }
  }

  const nowIso = utcNowIso(now);
  const vbriefRoot = dirname(dirname(resolvedPath));
  const projectRoot = dirname(vbriefRoot);

  // #3679: lift #3041 already-completed handling out of STATUS_PRECONDITIONS
  // so complete can stamp a brief already in completed/ without a folder trip.
  if (restampCompleted) {
    return restampCompletedBrief({
      resolvedPath,
      basename,
      data,
      planObj,
      projectRoot,
      vbriefRoot,
      now,
      nowIso,
      options,
    });
  }

  // #6204 / #6264: recheck a small-change lane brief before every promote /
  // activate path (clauses or not, already-active included), so a crossed or
  // oversized scope cannot go active without the lane exit. No lane marker →
  // no-op. The lane and #4768 ingress verdicts come from the helper that
  // xbrief:activate also calls; ingress runs only where the brief stays put.
  let laneIngress: LaneIngressGateResult | null = null;
  if (act === "activate" || act === "promote") {
    laneIngress = evaluateLaneIngressGate(planObj, {
      projectRoot,
      gate: act === "promote" ? "scope:promote" : "scope:activate",
      briefPath: resolvedPath,
      ingress: activateAlreadyActive
        ? currentStatus === targetStatus
        : targetFolder !== null && targetFolder === currentFolder,
      smallChangeLane: options.smallChangeLane,
    });
    if (laneIngress.refusedBy === "lane") {
      return { ok: false, message: laneIngress.message };
    }
  }

  if (activateAlreadyActive) {
    if (currentStatus !== targetStatus) {
      return {
        ok: false,
        message:
          `vBRIEF is already in active/ but plan.status is '${currentStatus}', ` +
          `not '${targetStatus}'. Use the appropriate task (e.g. ` +
          "`task scope:unblock`) instead of `task scope:activate`.",
      };
    }
    if (laneIngress !== null && !laneIngress.ok) {
      return { ok: false, message: laneIngress.message };
    }
    if (laneIngress?.applied === true) {
      const written = atomicWriteBrief(resolvedPath, data, vbriefRoot, { projectRoot });
      if (!written.ok) {
        return { ok: false, message: written.message };
      }
    }
    const ingressNotice = laneIngress?.message ?? "";
    const notice =
      ingressNotice.length > 0
        ? `No-op: ${basename} is already in active/ (status: ${currentStatus}). ${ingressNotice}`
        : `No-op: ${basename} is already in active/ (status: ${currentStatus})`;
    return { ok: true, message: notice };
  }

  if (targetFolder !== null && targetFolder === currentFolder) {
    if (laneIngress !== null) {
      if (!laneIngress.ok) {
        return { ok: false, message: laneIngress.message };
      }
      if (laneIngress.applied) {
        const written = atomicWriteBrief(resolvedPath, data, vbriefRoot, { projectRoot });
        if (!written.ok) {
          return { ok: false, message: written.message };
        }
      }
    }
    return {
      ok: true,
      message: `No-op: ${basename} is already in ${currentFolder}/ (status: ${currentStatus})`,
    };
  }

  if (targetFolder !== null) {
    const destDir = join(vbriefRoot, targetFolder);
    try {
      // #2447: refuse lifecycle moves when the destination folder escapes the checkout.
      // Run before mutating the source file so a refusal leaves lifecycle state intact.
      assertProjectionContained(projectRoot, destDir);
    } catch (err) {
      if (err instanceof ProjectionContainmentError) {
        return { ok: false, message: err.message };
      }
      throw err;
    }
  }

  // #3360: hand-authored briefs run #3323 clause derivation on activate/promote.
  // #3355: stamp is state-observed (before vs after), not derivation-notice-bound.
  const previousAcceptance = planObj.acceptance;
  let derivationNotice = "";
  if (act === "activate" || act === "promote") {
    // Do not stamp the brief path itself (#3920): promote/activate moves the
    // file, so a pre-move path becomes a false missing-source residual. External
    // workspaceSources the caller already read may be passed via a future
    // TransitionOptions seam; derivation here still runs on the in-memory plan.
    const derivation = applyClauseDerivationToPlan(planObj, {
      projectRoot,
      emitStamp: false,
    });
    // #4768: a 0-clause no-op must not commit the intake floor. Post-call
    // clause count covers a quality-strip that returns clauses but restores
    // a clauseless acceptance.
    const zeroClauseRefusal = zeroClauseDerivationRefusal(derivation, planObj.acceptance);
    if (zeroClauseRefusal !== null && laneIngress?.laneAdmitsThin !== true) {
      return { ok: false, message: zeroClauseRefusal };
    }
    if (derivation.notice.length > 0) {
      derivationNotice = derivation.notice;
    }
    if (shouldApplyPromoteClauseFileScopeBind(planObj)) {
      const bind = applyPromoteClauseFileScopeBind(planObj, projectRoot);
      if (!bind.ok) {
        return { ok: false, message: bind.message };
      }
      if (bind.message.length > 0) {
        derivationNotice =
          derivationNotice.length > 0 ? `${derivationNotice}\n${bind.message}` : bind.message;
      }
    }
  }

  // #1581: fail closed before activating a scope that still has XL plan items.
  if (act === "activate") {
    const effortGate = evaluateEffortActivateGate(planObj);
    if (!effortGate.ok) {
      return { ok: false, message: effortGate.message };
    }
    const acceptanceGate = evaluateAcceptanceActivateGate(planObj);
    if (!acceptanceGate.ok) {
      return { ok: false, message: acceptanceGate.message };
    }
    // #6609 item 7: the admitted-source check and sentence floor run here, not only at complete.
    const admittedGate = evaluateAdmittedSourceActivateGate(planObj, {
      projectRoot,
      briefPath: resolvedPath,
      seams: options.admittedSourceActivation,
    });
    if (!admittedGate.ok) {
      return { ok: false, message: admittedGate.message };
    }
    // #6886 item 6: warn (never refuse) on records verify:ac would refuse.
    const recordWarnings = acceptanceRecordActivationWarnings(planObj);
    if (recordWarnings.length > 0) {
      derivationNotice =
        derivationNotice.length > 0 ? `${derivationNotice}\n${recordWarnings}` : recordWarnings;
    }
  }

  // #3041: fail closed before mutating a code-bearing complete without delivery evidence.
  let reuseValidatedDeliveryAncestry = false;
  let laneDeliveredCommit: string | null = null;
  /**
   * #7432: the merge commit a successful delivery gate joined to the story's PR
   * (provenance disposition `delivered`). Only this selects the clause walk's
   * tree; never `smallChangeLane.deliveredCommit` or a raw caller value.
   */
  let gateMergeCommit: string | null = null;
  /**
   * #7596: the identity the delivery gate proved for a `delivered` completion,
   * recorded in the session marker (with the brief hash) for the `deft check`
   * re-walk. Null for every non-delivered completion.
   */
  let gateDeliveryIdentity: Omit<SessionCompletedDelivery, "briefSha256"> | null = null;
  /** #6317: operator attestation grant whose use is recorded after the completed/ write. */
  let attestationGrantId: string | undefined;
  const inPr = act === "complete" && options.inPr === true;
  /**
   * #6335: the story's own delivery for the spec-drift rewrite proof, resolved
   * only when the proof needs it. In-PR: merge base and branch head. Post-merge:
   * first parent and the product merge commit. Unresolvable → unassessable.
   */
  let driftDelivery: SpecDriftDeliverySource | null = null;
  if (inPr) {
    driftDelivery = () => ({
      baseCommit: resolveBranchMergeBase(projectRoot, { runGit: options.runGit }),
      deliveryCommit: "HEAD",
      runGit: options.runGit,
    });
    // #6277 Bound 1: refuse on the brief's own inputs, then skip the post-merge
    // delivery gate. No delivered provenance and no merge evidence are written.
    const inputs = evaluateInPrCompletionInputs(planObj, {
      changedPaths:
        options.inPrChangedPaths !== undefined
          ? options.inPrChangedPaths
          : listBranchChangedPaths(projectRoot, { runGit: options.runGit }),
    });
    if (!inputs.ok) {
      return { ok: false, message: inputs.message };
    }
    const lane = evaluateSmallChangeLaneGate(planObj, {
      ...options.smallChangeLane,
      deliveredCommit: null,
      projectRoot,
      gate: "scope:complete",
      briefPath: resolvedPath,
    });
    if (!lane.ok) {
      return { ok: false, message: lane.message };
    }
    const chokepoint = enforceConsumerHeaderPlaceholderWhenProductEvidence(projectRoot);
    if (!chokepoint.ok) {
      return { ok: false, message: chokepoint.message };
    }
  }
  if (act === "complete" && !inPr) {
    // #3583: auto-discover delivery evidence before the validate-only gate.
    const discovered = discoverDeliveryEvidenceForComplete({
      projectRoot,
      plan: planObj,
      evidence: options.deliveryEvidence,
      nonDeliveryDisposition: options.nonDeliveryDisposition,
      runGit: options.runGit,
      runGh: options.runGh,
      fetchPrPayload: options.fetchPrPayload,
      fetchClosingPrRefs: options.fetchClosingPrRefs,
      mergeTimeForge: options.mergeTimeForge,
      verifier: options.verifier ?? "scope:complete",
    });
    if (!discovered.ok) {
      return { ok: false, message: discovered.message };
    }
    const onePrUnit = enforceOnePrUnitForDiscoveredEvidence(projectRoot, discovered.evidence, {
      runGh: options.runGh,
      fetchClosingIssueIds: options.fetchClosingIssueIds,
    });
    if (!onePrUnit.ok) {
      return { ok: false, message: onePrUnit.message };
    }
    const gate = evaluateDeliveryGate({
      projectRoot,
      plan: planObj,
      nowIso,
      evidence: discovered.evidence,
      nonDeliveryDisposition: options.nonDeliveryDisposition,
      runGit: options.runGit,
      runGh: options.runGh,
      verifier: options.verifier ?? "scope:complete",
      assumeEvidenceValidated: options.assumeEvidenceValidated,
      fetchPrPayload: options.fetchPrPayload,
      mergeTimeForge: options.mergeTimeForge,
      briefBasename: basename,
      briefRelPath: relative(projectRoot, resolvedPath).replace(/\\/g, "/"),
      fetchPrChangedFiles: options.fetchPrChangedFiles,
      partLineAttestation: options.partLineAttestation === true,
    });
    if (!gate.ok) {
      return { ok: false, message: gate.message };
    }
    attestationGrantId = gate.provenance?.attestationGrantId;
    // #6204: recheck a small-change lane brief. With a delivered merge commit the
    // lane measures that commit against its first parent; otherwise the worktree
    // against the lane-admit base. Delivery identity above is unchanged.
    laneDeliveredCommit =
      options.smallChangeLane?.deliveredCommit ?? discovered.evidence?.mergeCommit ?? null;
    const productMergeCommit = discovered.evidence?.mergeCommit ?? null;
    driftDelivery = {
      baseCommit: productMergeCommit === null ? null : `${productMergeCommit}^1`,
      deliveryCommit: productMergeCommit,
      runGit: options.runGit,
    };
    const lane = evaluateSmallChangeLaneGate(planObj, {
      ...options.smallChangeLane,
      deliveredCommit: laneDeliveredCommit,
      projectRoot,
      gate: "scope:complete",
      briefPath: resolvedPath,
    });
    if (!lane.ok) {
      return { ok: false, message: lane.message };
    }
    if (gate.provenance !== null) {
      const sessionId = resolveCompletionSessionId(projectRoot);
      stampDeliveryProvenance(
        planObj,
        sessionId !== null
          ? { ...gate.provenance, completedSessionId: sessionId }
          : gate.provenance,
      );
      reuseValidatedDeliveryAncestry = gate.provenance.disposition === "delivered";
      const joined = gate.provenance.mergeCommit?.trim() ?? "";
      gateMergeCommit =
        gate.provenance.disposition === "delivered" && joined.length > 0 ? joined : null;
      gateDeliveryIdentity =
        gateMergeCommit === null ? null : markerDeliveryIdentity(gate.provenance);
    }
    // #4544 residual after #5178: delivered / code-bearing product completion must
    // not leave scaffold edit-me; Prefer-A evaluator runs here so refuse does not
    // depend on the agent remembering to stamp the marker or invoke check.
    if (gate.codeBearing) {
      const chokepoint =
        gate.provenance?.disposition === "delivered"
          ? enforceConsumerHeaderPlaceholderAtCompletionChokepoint(projectRoot)
          : enforceConsumerHeaderPlaceholderWhenProductEvidence(projectRoot);
      if (!chokepoint.ok) {
        return { ok: false, message: chokepoint.message };
      }
    }
  }

  // #3240: per-criterion typed evidence or human-origin disposition before auto-advance.
  let acceptanceReports: readonly CriterionAcceptanceReport[] | undefined;
  let acceptanceListing = "";
  /** #6318: acceptance-disposition grants whose first use is recorded after the completed/ write. */
  let dispositionGrantIds: readonly string[] = [];
  if (act === "complete" && options.skipAcceptanceEvidenceGate !== true) {
    // #5403 Stage-1: empty commands → none_stated only when merge provenance is present.
    migrateNoneStatedForHistoricalShip(planObj);
    const persist = persistClauseKeyedPendingItems(planObj);
    // #6318: grant-covered `deferred` dispositions apply in memory before the merge
    // stamper, so it skips them; the mid-flight active write leaves them out.
    const granted = applyAcceptanceDispositionGrants({
      projectRoot,
      plan: planObj,
      now,
      recordedAt: nowIso,
    });
    if (!granted.ok) {
      return { ok: false, message: granted.reason };
    }
    dispositionGrantIds = granted.grantIdsToRecord;
    const mergeStamp = stampMergeFromCompletionProvenance(planObj, {
      projectRoot,
      runGit: options.runGit,
      recorded_by: options.verifier,
      recorded_at: nowIso,
      reuseValidatedAncestry: reuseValidatedDeliveryAncestry,
    });
    // Persist clause-keyed items and eligible merge stamps before the read-only
    // gate, even when later acceptance refuses (#5120). Write when persist would
    // have skipped if a merge stamp landed.
    // #5106: defer durable completionProvenance until the completed/ move commits —
    // mid-flight active writes keep clause/merge item stamps only so a later refuse
    // cannot leave provenance on a still-running active source.
    if (
      persist.addedIds.length > 0 ||
      persist.rewrittenIds.length > 0 ||
      mergeStamp.stampedIds.length > 0
    ) {
      const midFlight = briefWithoutDurableCompletionProvenance(data);
      const midFlightPlan = midFlight.plan;
      if (typeof midFlightPlan === "object" && midFlightPlan !== null) {
        restoreGrantedDispositionOriginals(
          midFlightPlan as Record<string, unknown>,
          granted.originals,
        );
      }
      const persistWrite = atomicWriteBrief(resolvedPath, midFlight, vbriefRoot, { projectRoot });
      if (!persistWrite.ok) {
        return { ok: false, message: persistWrite.message };
      }
    }
    const acceptanceGate = evaluateAcceptanceEvidenceGate(planObj);
    acceptanceReports = acceptanceGate.reports;
    if (!acceptanceGate.ok) {
      return {
        ok: false,
        message: acceptanceGate.message,
        acceptanceReports: acceptanceGate.reports,
      };
    }
    acceptanceListing = formatAcceptanceCompletionListing(acceptanceGate.reports);

    // #3357 / #4060: one bank-aware walk. Resolve-then-match-then-execute lives
    // inside evaluateScopeCompleteAcceptanceWalk. Do not run a standalone executor first.
    // Pass xbriefPath so admitted-source git pin recovery cannot select a peer (#5055).
    const acWalk = evaluateScopeCompleteAcceptanceWalk(planObj, {
      projectRoot,
      runner: options.acceptanceRunner,
      xbriefPath: resolvedPath,
      smallChangeLane: { ...options.smallChangeLane, deliveredCommit: laneDeliveredCommit },
      // #7432: bound files are read at the gate-joined merge commit, or the checkout when none.
      clauseWalkMergeTree:
        gateMergeCommit === null ? undefined : { commit: gateMergeCommit, runGit: options.runGit },
      // #6644: only the clauses a grant stamped in this run; never a disposition read from the brief.
      grantedClauses: granted.grantedClauses,
      // #7047: the declared test command is the completion floor's source.
      resolveDeclaredTestCommand,
    });
    if (!acWalk.ok) {
      return {
        ok: false,
        message: acWalk.message,
        acceptanceReports: acceptanceGate.reports,
      };
    }
    if (acWalk.message.length > 0) {
      acceptanceListing =
        acceptanceListing.length > 0 ? `${acceptanceListing}\n${acWalk.message}` : acWalk.message;
    }
  }

  // #5350: pre-move spec-drift gate under enforce (advise/shadow do not refuse).
  if (act === "complete") {
    const driftGate = gateScopeCompleteSpecDrift(projectRoot, data, resolvedPath, {
      delivery: driftDelivery,
    });
    if (!driftGate.ok) {
      return { ok: false, message: driftGate.message };
    }
  }

  // #5126: refuse cancel on shipped-closed origin without completed tip twin.
  if (act === "cancel" && options.skipCancelShippedOriginRefuse !== true) {
    const refuse = evaluateCancelShippedOriginRefuse(projectRoot, planObj, {
      runGh: options.runGh,
      skipGh: options.skipGh,
      runGit: options.runGit,
      tip: options.tip,
      repo: options.repo,
      briefPath: resolvedPath,
      resolveCloseKind: options.resolveIssueCloseKind,
      hasCompletedTwin: options.hasCompletedTipTwin,
    });
    if (refuse.refuse) {
      return { ok: false, message: refuse.message };
    }
  }

  const commitTransition = (held: HeldLock | undefined): TransitionResult => {
    planObj.status = targetStatus;
    planObj.updated = nowIso;
    // Keep the envelope clock aligned with plan.updated on every mutating transition (#2862).
    // Stamps whichever envelope is present, never creates one (#3933 / #2346).
    stampExistingEnvelopes(data, nowIso);

    // Reconcile the completing brief's own plan.items (mirrors #1527 / #2566 registry sync) (#2862).
    // On complete, items only reach here when #3240 evidence/disposition gate passed.
    if (OWN_ITEMS_RECONCILE_ACTIONS.has(act)) {
      if (act === "complete") {
        normalizeItemStatusAliases(planObj.items);
      }
      advanceNonTerminalOwnItems(planObj.items, targetStatus);
    }

    if (act === "complete") {
      stampCompletionMetadata(planObj, projectRoot, nowIso, {
        completedSessionId: resolveCompletionSessionId(projectRoot),
      });
      // #3242 / epic #3237 Q4: after reconcile, completed lifecycle must match
      // plan.status=completed and terminal plan.items (compose with #3240).
      const consistency = evaluateCompletedPlanConsistency(planObj, {
        relPath: basename,
        requireStatus: "completed",
      });
      if (!consistency.ok) {
        return {
          ok: false,
          message: consistency.message,
          acceptanceReports,
        };
      }
      stampLifecycleWrite(
        planObj,
        "complete",
        nowIso,
        inPr ? { completionDisposition: LANDS_WITH_PRODUCT } : undefined,
      );
    }

    if (act === "fail") {
      stampLifecycleWrite(planObj, "fail", nowIso);
    }
    if (act === "cancel") {
      stampLifecycleWrite(planObj, "cancel", nowIso);
    }

    const formatted = formatBriefJson(data);
    const crud = new InstrumentedVbriefCrud({ now: () => now });

    if (targetFolder !== null) {
      if (held === undefined) {
        return { ok: false, message: "scope dest move requires plan-id identity lock" };
      }
      const destDir = join(vbriefRoot, targetFolder);
      mkdirSync(destDir, { recursive: true });
      const destPath = join(destDir, basename);

      // Dest identity is vbriefRoot + targetFolder + basename (#3908). complete and
      // fail share targetFolder completed and therefore the same dest path.
      const destUnsafe = scopeDestPathUnsafeMessage(projectRoot, destPath);
      if (destUnsafe !== null) {
        return { ok: false, message: destUnsafe };
      }
      // Validate dest data before matching-bytes accept and exclusive-create (#3908).
      const validationError = validateBriefForPersist(destPath, data, vbriefRoot);
      if (validationError !== null) {
        return {
          ok: false,
          message: `${validationError} (source still at ${resolvedPath} → intended dest ${destPath})`,
        };
      }
      let destCreatedThisAttempt = false;
      if (existsSync(destPath)) {
        let destBytes: string | undefined;
        try {
          destBytes = readFileSync(destPath, "utf8");
        } catch {
          destBytes = undefined;
        }
        if (destBytes !== formatted) {
          return { ok: false, message: `Target already exists: ${destPath}` };
        }
      } else {
        // #2578 / #5391: exclusive-create (O_EXCL). POSIX tmp+rename overwrite is not dest publish.
        const published = publishScopeDestExclusive({ destPath, formatted, projectRoot });
        if (!published.ok) {
          if (published.message.startsWith("Target already exists:")) {
            const racedUnsafe = scopeDestPathUnsafeMessage(projectRoot, destPath);
            if (racedUnsafe !== null) {
              return { ok: false, message: racedUnsafe };
            }
            let racedBytes: string | undefined;
            try {
              racedBytes = readFileSync(destPath, "utf8");
            } catch {
              racedBytes = undefined;
            }
            if (racedBytes !== formatted) {
              return { ok: false, message: `Target already exists: ${destPath}` };
            }
          } else {
            return {
              ok: false,
              message: `${published.message} (source still at ${resolvedPath} → intended dest ${destPath})`,
            };
          }
        } else {
          destCreatedThisAttempt = true;
        }
      }

      const rollbackDest = (allowUnlink: boolean): void => {
        unlinkOwnedScopeDest({
          destPath,
          projectRoot,
          destCreatedThisAttempt,
          formatted,
          held,
          allowUnlink,
        });
      };

      crud.recordTrustedUpdate(destPath, formatted);
      let enforceDriftRecorded = false;
      let priorDriftLedger: SpecDriftLedger | null = null;
      let spentDriftGrantIds: readonly string[] = [];
      if (act === "complete") {
        const sessionId = resolveCompletionSessionId(projectRoot);
        if (sessionId !== null) {
          try {
            writeSessionCompletedMarker(projectRoot, {
              path: destPath,
              sessionId,
              completedAt: nowIso,
              // #7596: the brief bytes as last written by this run, read back from disk.
              ...(gateDeliveryIdentity === null
                ? {}
                : { delivery: { ...gateDeliveryIdentity, briefSha256: sha256OfFile(destPath) } }),
            });
          } catch {
            rollbackDest(true);
            return { ok: false, message: SESSION_COMPLETED_AC_REMEDIATION };
          }
        }
        // #5350: under enforce, record drift BEFORE unlinking active so a ledger
        // write failure cannot leave a completed brief without its required record.
        // Sync skips a second enforce record (double-record / spent-override P1).
        // Honor non-null return (lock refuse / residual finding) and unexpected
        // throws. Lock-refuse (completedAt=null) must not dest-unlink (#3908).
        const enforceGuard = resolveSpecGuard(projectRoot, { hasSpecification: true });
        if (enforceGuard.enabled && enforceGuard.driftGuard.enforcement === "enforce") {
          const scopeIdForEnforce =
            typeof planObj.id === "string"
              ? planObj.id
              : relative(projectRoot, destPath).replace(/\\/g, "/");
          const rollbackEnforceAttempt = (spentIds: readonly string[]): void => {
            if (priorDriftLedger !== null) {
              try {
                rollbackScopeCompleteDrift(projectRoot, scopeIdForEnforce, {
                  priorLedger: priorDriftLedger,
                  spentGrantIds: spentIds,
                });
              } catch {
                /* best-effort ledger rollback */
              }
            }
            rollbackDest(true);
          };
          try {
            priorDriftLedger = snapshotSpecDriftLedger(projectRoot);
            const driftRecord = recordScopeCompleteDrift(
              projectRoot,
              data,
              relative(projectRoot, destPath).replace(/\\/g, "/"),
              { delivery: driftDelivery },
            );
            if (driftRecord !== null) {
              // Lock refuse returns completedAt=null with no ledger write.
              // Unlink dest this process exclusive-created so retry is not
              // blocked. Skip unlink when destCreatedThisAttempt is false
              // (concurrent writer or matching-bytes dest).
              const lockRefuseNoWrite = driftRecord.completedAt === null;
              if (lockRefuseNoWrite) {
                rollbackDest(destCreatedThisAttempt);
              } else {
                // Finding may already be on the ledger — restore prior rows for THIS
                // scope only when this attempt mutated them.
                const afterSnap = snapshotSpecDriftLedger(projectRoot);
                // Compare this-scope row content (not only counts) so a replace of equal
                // cardinality still rolls back refused completions (Greptile P1).
                const thisScopeSlice = (ledger: SpecDriftLedger) =>
                  JSON.stringify({
                    coverage: ledger.coverage.filter((c) => c.scopeId === scopeIdForEnforce),
                    unresolved: ledger.unresolved.filter((f) => f.scopeId === scopeIdForEnforce),
                    shadowFindings: ledger.shadowFindings.filter(
                      (f) => f.scopeId === scopeIdForEnforce,
                    ),
                  });
                const thisScopeTouched =
                  thisScopeSlice(priorDriftLedger) !== thisScopeSlice(afterSnap);
                if (thisScopeTouched) {
                  const spentIds = spentGrantIdsSinceSnapshot(
                    priorDriftLedger,
                    afterSnap,
                    scopeIdForEnforce,
                  );
                  rollbackEnforceAttempt(spentIds);
                } else {
                  rollbackDest(true);
                }
              }
              return {
                ok: false,
                message: `spec-drift ledger write failed under enforce: ${driftRecord.reason}`,
                acceptanceReports,
              };
            }
            spentDriftGrantIds = spentGrantIdsSinceSnapshot(
              priorDriftLedger,
              snapshotSpecDriftLedger(projectRoot),
              scopeIdForEnforce,
            );
            enforceDriftRecorded = true;
          } catch (err: unknown) {
            const spentIds =
              priorDriftLedger !== null
                ? spentGrantIdsSinceSnapshot(
                    priorDriftLedger,
                    snapshotSpecDriftLedger(projectRoot),
                    scopeIdForEnforce,
                  )
                : [];
            rollbackEnforceAttempt(spentIds);
            return {
              ok: false,
              message: `spec-drift ledger write failed under enforce: ${String(err)}`,
              acceptanceReports,
            };
          }
        }
      }

      try {
        unlinkSync(resolvedPath);
      } catch (err: unknown) {
        // Restore pre-record ledger snapshot (not a scopeId wipe) so earlier
        // coverage for the same scopeId is preserved; clear only this attempt's grants.
        if (enforceDriftRecorded && priorDriftLedger !== null) {
          const scopeIdForRollback =
            typeof planObj.id === "string"
              ? planObj.id
              : relative(projectRoot, destPath).replace(/\\/g, "/");
          try {
            rollbackScopeCompleteDrift(projectRoot, scopeIdForRollback, {
              priorLedger: priorDriftLedger,
              spentGrantIds: spentDriftGrantIds,
            });
          } catch {
            /* best-effort ledger rollback */
          }
        }
        rollbackDest(true);
        return { ok: false, message: `Failed to remove source after move: ${String(err)}` };
      }

      try {
        persistCrudMetrics(projectRoot, crud.getMetrics());
      } catch {
        /* best-effort telemetry persistence */
      }

      updateDecomposedParentBackReferences(data, resolvedPath, destPath, vbriefRoot);
      updateDecomposedChildBackReferences(data, resolvedPath, destPath, vbriefRoot);
      const actionLabel = MOVE_LABELS[act] ?? act.charAt(0).toUpperCase() + act.slice(1);
      const pdSyncError = syncProjectDefinitionAfterScopeMove(
        data,
        resolvedPath,
        destPath,
        vbriefRoot,
        targetStatus,
      );
      if (pdSyncError !== null) {
        return {
          ok: false,
          message:
            `${actionLabel} ${basename}: brief moved to ${targetFolder}/ but ` +
            `PROJECT-DEFINITION sync failed: ${pdSyncError}`,
          acceptanceReports,
        };
      }
      const specSync = syncSpecificationAfterScopeMove(
        data,
        resolvedPath,
        destPath,
        vbriefRoot,
        targetStatus,
        { delivery: driftDelivery },
      );
      if (!specSync.ok) {
        // Move already landed; roll back dest (+ enforce ledger) so failure does not
        // leave a completed brief without its required drift record (Greptile P1).
        if (enforceDriftRecorded && priorDriftLedger !== null) {
          const scopeIdForRollback =
            typeof planObj.id === "string"
              ? planObj.id
              : relative(projectRoot, destPath).replace(/\\/g, "/");
          try {
            rollbackScopeCompleteDrift(projectRoot, scopeIdForRollback, {
              priorLedger: priorDriftLedger,
              spentGrantIds: spentDriftGrantIds,
            });
          } catch {
            /* best-effort ledger rollback */
          }
        }
        rollbackDest(true);
        return {
          ok: false,
          message:
            `${actionLabel} ${basename}: brief moved to ${targetFolder}/ but ` +
            `specification/drift sync failed: ${specSync.message}`,
          acceptanceReports,
        };
      }
      if (act === "activate" || act === "promote") {
        maybeEmitAcceptanceStampFromChange(projectRoot, previousAcceptance, planObj.acceptance);
      }
      const attestUse =
        act === "complete"
          ? recordAttestationUse(projectRoot, attestationGrantId, now) +
            recordDispositionGrantUse(projectRoot, dispositionGrantIds, now) +
            // #6205: one named plan line; never fails or rolls back the completion.
            `\n${advancePlanAfterComplete({ projectRoot, completedPath: destPath, now: nowIso, seams: options.planAdvanceSeams }).line}`
          : "";
      const moveMsg =
        `${actionLabel} ${basename}: ${currentFolder}/ -> ${targetFolder}/ (status: ${targetStatus})` +
        (derivationNotice.length > 0 ? `\n${derivationNotice}` : "") +
        (acceptanceListing.length > 0 ? `\n${acceptanceListing}` : "") +
        attestUse;
      return {
        ok: true,
        message: moveMsg,
        acceptanceReports,
      };
    }

    const writeResult = atomicWriteBrief(resolvedPath, data, vbriefRoot, { projectRoot });
    if (!writeResult.ok) {
      return { ok: false, message: writeResult.message };
    }
    crud.recordTrustedUpdate(resolvedPath, formatted);
    try {
      persistCrudMetrics(projectRoot, crud.getMetrics());
    } catch {
      /* best-effort telemetry persistence */
    }

    const actionLabel = STAY_LABELS[act] ?? act.charAt(0).toUpperCase() + act.slice(1);
    if (act === "activate" || act === "promote") {
      maybeEmitAcceptanceStampFromChange(projectRoot, previousAcceptance, planObj.acceptance);
    }
    const stayMsg =
      `${actionLabel} ${basename}: stays in ${currentFolder}/ (status: ${targetStatus})` +
      (derivationNotice.length > 0 ? `\n${derivationNotice}` : "") +
      (acceptanceListing.length > 0 ? `\n${acceptanceListing}` : "");
    return {
      ok: true,
      message: stayMsg,
      acceptanceReports,
    };
  };

  if (targetFolder !== null) {
    return withAppendLock(planIdIdentityLockPath(vbriefRoot), (held) => {
      if (act === "promote" || act === "activate") {
        const admission = evaluateIssuePlanIdAdmission({
          lifecycleRoot: vbriefRoot,
          artifactPath: resolvedPath,
          data,
        });
        if (!admission.ok) {
          return { ok: false, message: admission.message };
        }
      }
      return commitTransition(held);
    });
  }
  return commitTransition(undefined);
}

/**
 * When complete targets a missing path whose parent is a lifecycle folder,
 * probe sibling folders for the same basename (#4881 / Prefer-A Bound).
 * Returns a clear already-completed / already-cancelled message, or null
 * when no sibling exists (caller keeps generic File not found). Does not
 * auto-restamp — caller must pass the found completed path (#3679).
 */
function hintMissingCompleteSibling(resolvedPath: string): string | null {
  const parentFolder = detectLifecycleFolder(resolvedPath);
  if (parentFolder === null) {
    return null;
  }
  const basename = resolvedPath.split(/[/\\]/).pop() ?? "";
  if (basename.length === 0 || !hasArtifactSuffix(basename)) {
    return null;
  }
  const lifecycleRoot = dirname(dirname(resolvedPath));
  const completedSibling = join(lifecycleRoot, "completed", basename);
  if (existsSync(completedSibling)) {
    return (
      `Already completed: ${basename} is at ${completedSibling}. ` +
      `Run scope:complete on that path to restamp (#3679).`
    );
  }
  const cancelledSibling = join(lifecycleRoot, "cancelled", basename);
  if (existsSync(cancelledSibling)) {
    return `Already cancelled: ${basename} is at ${cancelledSibling}.`;
  }
  return null;
}

interface RestampArgs {
  readonly resolvedPath: string;
  readonly basename: string;
  readonly data: Record<string, unknown>;
  readonly planObj: Record<string, unknown>;
  readonly projectRoot: string;
  readonly vbriefRoot: string;
  readonly now: Date;
  readonly nowIso: string;
  readonly options: TransitionOptions;
}

/**
 * Stamp a brief already in completed/ (#3679). Runs the #3041 delivery gate
 * and writes in place so recovery does not need a folder round-trip.
 * The #3041 deliveryDisposition suffix now actually executes for complete.
 */
function restampCompletedBrief(args: RestampArgs): TransitionResult {
  const { resolvedPath, basename, data, planObj, projectRoot, vbriefRoot, now, nowIso, options } =
    args;

  // #3583: share discovery with the primary complete path before validate-only gate.
  const discovered = discoverDeliveryEvidenceForComplete({
    projectRoot,
    plan: planObj,
    evidence: options.deliveryEvidence,
    nonDeliveryDisposition: options.nonDeliveryDisposition,
    runGit: options.runGit,
    runGh: options.runGh,
    fetchPrPayload: options.fetchPrPayload,
    fetchClosingPrRefs: options.fetchClosingPrRefs,
    mergeTimeForge: options.mergeTimeForge,
    verifier: options.verifier ?? "scope:complete",
  });
  if (!discovered.ok) {
    return { ok: false, message: discovered.message };
  }
  const onePrUnit = enforceOnePrUnitForDiscoveredEvidence(projectRoot, discovered.evidence, {
    runGh: options.runGh,
    fetchClosingIssueIds: options.fetchClosingIssueIds,
  });
  if (!onePrUnit.ok) {
    return { ok: false, message: onePrUnit.message };
  }
  const gate = evaluateDeliveryGate({
    projectRoot,
    plan: planObj,
    nowIso,
    evidence: discovered.evidence,
    nonDeliveryDisposition: options.nonDeliveryDisposition,
    runGit: options.runGit,
    runGh: options.runGh,
    verifier: options.verifier ?? "scope:complete",
    assumeEvidenceValidated: options.assumeEvidenceValidated,
    fetchPrPayload: options.fetchPrPayload,
    mergeTimeForge: options.mergeTimeForge,
    briefBasename: basename,
    briefRelPath: relative(projectRoot, resolvedPath).replace(/\\/g, "/"),
    fetchPrChangedFiles: options.fetchPrChangedFiles,
    partLineAttestation: options.partLineAttestation === true,
  });
  if (!gate.ok) {
    return { ok: false, message: gate.message };
  }
  // #6318: a restamp replays every acceptance-disposition grant the brief cites.
  const cited = checkCitedAcceptanceDispositionGrants({
    projectRoot,
    plan: planObj,
    now,
    recordedAt: nowIso,
  });
  if (!cited.ok) {
    return { ok: false, message: cited.reason };
  }
  if (gate.provenance !== null) {
    const sessionId = resolveCompletionSessionId(projectRoot);
    stampDeliveryProvenance(
      planObj,
      sessionId !== null ? { ...gate.provenance, completedSessionId: sessionId } : gate.provenance,
    );
  }

  planObj.status = "completed";
  planObj.updated = nowIso;
  stampExistingEnvelopes(data, nowIso);
  normalizeItemStatusAliases(planObj.items);
  stampCompletionMetadata(planObj, projectRoot, nowIso, {
    completedSessionId: resolveCompletionSessionId(projectRoot),
  });
  stampLifecycleWrite(planObj, "complete", nowIso);

  const writeResult = atomicWriteBrief(resolvedPath, data, vbriefRoot, { projectRoot });
  if (!writeResult.ok) {
    return { ok: false, message: writeResult.message };
  }

  const crud = new InstrumentedVbriefCrud({ now: () => now });
  crud.recordTrustedUpdate(resolvedPath, formatBriefJson(data));
  try {
    persistCrudMetrics(projectRoot, crud.getMetrics());
  } catch {
    /* best-effort telemetry persistence */
  }

  const sessionId = resolveCompletionSessionId(projectRoot);
  if (sessionId !== null) {
    try {
      const restampIdentity =
        gate.provenance?.disposition === "delivered" &&
        (gate.provenance.mergeCommit?.trim() ?? "").length > 0
          ? markerDeliveryIdentity(gate.provenance)
          : null;
      writeSessionCompletedMarker(projectRoot, {
        path: resolvedPath,
        sessionId,
        completedAt: nowIso,
        ...(restampIdentity === null
          ? {}
          : { delivery: { ...restampIdentity, briefSha256: sha256OfFile(resolvedPath) } }),
      });
    } catch {
      return { ok: false, message: SESSION_COMPLETED_AC_REMEDIATION };
    }
  }

  const disposition = classifyStoredDeliveryDisposition(planObj);
  return {
    ok: true,
    message:
      `Restamped ${basename} in completed/ (status: completed, ` +
      `deliveryDisposition=${disposition})` +
      recordAttestationUse(projectRoot, gate.provenance?.attestationGrantId, now) +
      recordDispositionGrantUse(projectRoot, cited.grantIdsToRecord, now) +
      // #6205: a restamp reports and attempts the same plan catch-up.
      `\n${advancePlanAfterComplete({ projectRoot, completedPath: resolvedPath, now: nowIso, seams: options.planAdvanceSeams }).line}`,
  };
}

/**
 * Record first use of an operator delivery attestation once the completed/
 * write succeeded (#6317). A replay of a used grant is a no-op. A failed
 * record is reported, not fatal: the completed brief already landed.
 */
function recordAttestationUse(projectRoot: string, grantId: string | undefined, now: Date): string {
  if (grantId === undefined) {
    return "";
  }
  const used = recordDeliveryIdentityAttestUse({ projectRoot, grantId, now });
  return used.ok
    ? `\nOperator delivery attestation ${grantId} recorded as used.`
    : `\nWarning: ${used.reason}; the grant stays unused until a later run records it.`;
}

/**
 * Record first use of acceptance-disposition grants once the completed/ write
 * succeeded (#6318). A failed record is reported, not fatal.
 */
function recordDispositionGrantUse(
  projectRoot: string,
  grantIds: readonly string[],
  now: Date,
): string {
  if (grantIds.length === 0) {
    return "";
  }
  const used = recordAcceptanceDispositionUse({ projectRoot, grantIds, now });
  return used.ok
    ? `\nAcceptance-disposition grant(s) ${grantIds.join(", ")} recorded as used.`
    : `\nWarning: ${used.reason}; the grant stays unused until a later run records it.`;
}

export function recordWipCapOverride(
  filePath: string,
  projectRoot: string,
  check: WipCapCheck,
  now: Date = new Date(),
): void {
  try {
    const rel = resolve(filePath).startsWith(resolve(projectRoot))
      ? resolve(filePath)
          .slice(resolve(projectRoot).length + 1)
          .replace(/\\/g, "/")
      : resolve(filePath).replace(/\\/g, "/");
    const entry = {
      decision_id: newDecisionId(),
      timestamp: utcNowIso(now),
      action: "promote",
      vbrief_path: rel,
      from_status: "proposed",
      to_status: "pending",
      actor: "operator",
      wip_cap_override: {
        cap: check.cap,
        count_at_promote: check.count,
        source: check.source,
        reason: "--force",
      },
    };
    append(entry, canonicalLogPath(projectRoot));
  } catch {
    /* best-effort audit */
  }
}

export { detectLifecycleFolder };
