import {
  isGreptileReviewTerminal,
  parseCommentsAdded,
} from "../content-contracts/skills/greptile-detector.js";
import { resolveMinGreptileConfidence } from "../policy/min-greptile-confidence.js";
import { resolveReviewers } from "../policy/reviewers.js";
import { evaluate as evaluateCloseoutAttestable } from "../pr-closeout-attestable/evaluate.js";
import {
  evaluateAlwaysOnNamedMergeGate,
  type NamedMergeGateFn,
} from "../pr-wait-mergeable/semantic-green.js";
import type { CiGateOptions } from "./ci-gate.js";
import { buildCiSummaryLine, evaluateCiGate } from "./ci-gate.js";
import {
  FALLBACK2_NOT_CLEAN_MSG,
  VIA_ERROR,
  VIA_FALLBACK1,
  VIA_FALLBACK2,
  VIA_PRIMARY,
} from "./constants.js";
import { evaluateGates, isMergeReady } from "./evaluate.js";
import {
  type CheckRunRecord,
  classifyMergeGateEnforcement,
  fetchCheckRunsRest,
  fetchGreptileBodyRest,
  fetchGreptileCommentBody,
  fetchPrBaseRef,
  fetchPrHeadSha,
  fetchPrHeadShaRest,
  fetchRequiredStatusContexts,
  type MergeGateEnforcementDecision,
  type MergeGateEnforcementDetection,
  type MergeGateEnforcementRecord,
  normalizeRequiredContexts,
  type RequiredStatusContext,
  type RequiredStatusContextsResult,
  readMergeGateEnforcementRecord,
  requiredContextLabel,
  resolveRepo,
  writeMergeGateEnforcementRecord,
} from "./gh.js";
import {
  fetchUnresolvedGreptileInlineFindings,
  type InlineGreptileFindings,
  inlineFindingsToDict,
  loadThinHtmlInlineFindings,
} from "./greptile-inline.js";
import {
  fetchMergeability,
  isGithubMergeableClean,
  type MergeabilitySignal,
  mergeabilityToDict,
  verdictBlockIsSoftOnly,
  verdictShaIsStale,
} from "./mergeability.js";
import { emptyVerdict, parseGreptileBody } from "./parse.js";
import { attachPlatformStatusUrls } from "./platform-status.js";
import {
  fetchRequiredWorkflowAbsences,
  type RequiredWorkflowsResult,
} from "./required-workflows.js";
import {
  botReviewCheckPresent,
  evaluateReviewerExpectation,
  MERGE_READY_NO_REVIEWER_FAILURE,
  REVIEWER_STATE_NO_REVIEWER_INSTALLED,
  reviewerConfigPresent,
} from "./reviewer-presence.js";
import type { SlizardGateOptions } from "./slizard-gate.js";
import { evaluateSlizardGate, isSlizardCheck } from "./slizard-gate.js";
import type { GateResult, GreptileVerdict, RunGhFn } from "./types.js";

function buildGateResult(
  prNumber: number,
  repo: string | null,
  headSha: string | null,
  body: string,
  via: string,
  partialData: Record<string, unknown> = {},
  error: string | null = null,
  inline: InlineGreptileFindings | null = null,
  minConfidence?: number,
): GateResult {
  const verdict = parseGreptileBody(body);
  const failures = evaluateGates(prNumber, headSha, verdict, inline, {
    minConfidence,
  });
  return {
    prNumber,
    repo,
    headSha,
    verdict,
    failures,
    via,
    partialData,
    error,
  };
}

/** Injectable GitHub-mergeability read seam (#2260) — keeps unit tests hermetic. */
export type FetchMergeabilityFn = (
  prNumber: number,
  repo: string,
  runGh: RunGhFn,
) => MergeabilitySignal;

/** Injectable required-context resolve seam (#3234) — keeps unit tests hermetic. */
export type FetchRequiredContextsFn = (
  repo: string,
  branch: string,
  runGh: RunGhFn,
) => {
  contexts: readonly RequiredStatusContext[];
  sources: readonly string[];
  error: string;
  resolutionFailed?: boolean;
};

/** Thin closeout invoker seam for `pr:merge-ready` (#3875 / supersedes #3781 single site). */
export type CloseoutAttestableGateFn = (
  projectRoot: string,
  prNumber: number,
  repo: string | null,
) => { readonly code: 0 | 1 | 2; readonly message: string };

export interface ComputeGateOptions extends CiGateOptions, SlizardGateOptions {
  /** Override the GitHub-mergeability read (defaults to the REST reader). */
  readonly fetchMergeabilityFn?: FetchMergeabilityFn;
  /**
   * Disable the #2260 mergeability reconciliation (defaults to enabled). When
   * off, an absent/stale review verdict blocks even on a GitHub-CLEAN PR.
   */
  readonly disableMergeabilityReconcile?: boolean;
  /**
   * Project root for resolving plan.policy.review.minGreptileConfidence (#3095)
   * and for the #3875 closeout invoker. Defaults to process.cwd() when omitted.
   */
  readonly projectRoot?: string | null;
  /**
   * Override the resolved min confidence (1–5). When set, skips policy resolve.
   * Tests and injectors use this; production callers leave it unset.
   */
  readonly minConfidence?: number;
  /**
   * Override ruleset/BP required-context resolution (#3234). When set, skips
   * REST fetch. Production callers leave unset; tests inject hermetic lists.
   */
  readonly fetchRequiredContextsFn?: FetchRequiredContextsFn;
  /**
   * Override required `workflows` ruleset detection (#7601). Tests inject a
   * hermetic result; production leaves it unset (REST read of rules + runs).
   */
  readonly requiredWorkflows?: RequiredWorkflowsResult;
  /**
   * When true, skip the #3875 closeout invoker (tests that only score Greptile).
   * Must be set explicitly — inherited `VITEST=true` does not skip. Production
   * merge-ready always runs closeout after a Greptile-clean verdict.
   */
  readonly skipCloseoutAttestable?: boolean;
  /** Injectable closeout evaluator; production uses `evaluateCloseoutAttestable`. */
  readonly closeoutAttestableFn?: CloseoutAttestableGateFn;
  /**
   * #6071: skip always-on named Merge gate on master's tip (tests only).
   * Must be set explicitly — inherited `VITEST=true` does not skip.
   */
  readonly skipNamedMergeGate?: boolean;
  /** Injectable named Merge gate; production uses `evaluateAlwaysOnNamedMergeGate`. */
  readonly namedMergeGateFn?: NamedMergeGateFn;
}

function resolvedMinConfidence(options: ComputeGateOptions): number {
  if (options.minConfidence !== undefined) {
    return options.minConfidence;
  }
  return resolveMinGreptileConfidence(options.projectRoot ?? process.cwd()).min;
}

interface ReviewGateOutcome {
  failures: string[];
  ci: Record<string, unknown>;
  slizard: Record<string, unknown>;
}

/** Run the CI + SLizard gates off a single check-runs fetch (#2169 / #2189 / #3234). */
function evaluateCiAndSlizard(
  checkRuns: readonly CheckRunRecord[],
  options: ComputeGateOptions,
  requiredContexts: readonly RequiredStatusContext[] = [],
  requiredMeta: Record<string, unknown> = {},
): { failures: string[]; ci: Record<string, unknown>; slizard: Record<string, unknown> } {
  const slizardResult = evaluateSlizardGate(checkRuns, options);
  // The SLizard check is scored by the structured gate, so exclude it from the
  // generic CI required set to avoid double-counting the same run.
  const slizardNames = checkRuns.filter((r) => isSlizardCheck(r.name)).map((r) => r.name);
  const ciOptions: CiGateOptions = {
    skipCi: options.skipCi,
    ignoreCheckNames: [...(options.ignoreCheckNames ?? []), ...slizardNames],
    capacityStallBudgetMs: options.capacityStallBudgetMs,
    nowMs: options.nowMs,
    // Prefer explicit inject (tests) over resolved ruleset/BP list (#3234).
    requiredContexts: options.requiredContexts ?? requiredContexts,
    requiredWorkflows: options.requiredWorkflows,
  };
  const ciResult = evaluateCiGate(checkRuns, ciOptions);
  const ci: Record<string, unknown> = {
    ...ciResult.summary,
    summary_line: buildCiSummaryLine(ciResult.summary),
    ...requiredMeta,
  };
  // #3180: static status URLs when weather-class (no network fetch).
  attachPlatformStatusUrls(ci, ciResult.summary.ready_state);
  return {
    failures: [...ciResult.failures, ...slizardResult.failures],
    ci,
    slizard: { ...slizardResult.summary },
  };
}

/**
 * Resolve ruleset/BP required contexts for the PR base branch (#3234).
 * Soft-degrades to empty only when sources are cleanly absent (404 / none).
 * Base-ref failures and untrusted inventory (parse/API hard errors) fail closed.
 */
function resolveRequiredContextsForPr(
  prNumber: number,
  repo: string,
  runGh: RunGhFn,
  options: ComputeGateOptions,
): {
  contexts: readonly RequiredStatusContext[];
  meta: Record<string, unknown>;
  hardError: string | null;
} {
  if (options.requiredContexts !== undefined) {
    return {
      contexts: normalizeRequiredContexts(options.requiredContexts),
      meta: {
        required_contexts_source: "injected",
      },
      hardError: null,
    };
  }

  const base = fetchPrBaseRef(prNumber, repo, runGh);
  if (base.baseRef === null) {
    return {
      contexts: [],
      meta: {
        required_contexts_source: "unresolved",
        required_contexts_error: base.error || "base.ref unresolved",
      },
      hardError:
        "Could not resolve PR base.ref for required status-check contexts; " +
        `fail closed (#3234). Root cause: ${base.error || "base.ref unresolved"}`,
    };
  }

  const fetchFn = options.fetchRequiredContextsFn ?? fetchRequiredStatusContexts;
  const resolved = fetchFn(repo, base.baseRef, runGh);
  const contexts = normalizeRequiredContexts(resolved.contexts);
  const resolutionFailed = resolved.resolutionFailed === true;
  return {
    contexts,
    meta: {
      required_contexts_source: resolved.sources.length > 0 ? resolved.sources.join("+") : "none",
      required_contexts_base_ref: base.baseRef,
      ...(resolved.error ? { required_contexts_error: resolved.error } : {}),
      ...(resolutionFailed ? { required_contexts_resolution_failed: true } : {}),
    },
    hardError: resolutionFailed
      ? "Required status-check context inventory could not be resolved; " +
        `fail closed (#3234). Root cause: ${resolved.error || "unknown inventory error"}`
      : null,
  };
}

function applyCiGateForHead(
  prNumber: number,
  repo: string | null,
  headSha: string,
  runGh: RunGhFn,
  options: ComputeGateOptions,
): ReviewGateOutcome {
  if (repo === null) {
    return {
      failures: [
        "Could not resolve repo for required CI check-run gate. " +
          "Use --repo OWNER/REPO or run from a checked-out repository.",
      ],
      ci: {
        ready_state: "blocked",
        error: "repo unresolved for check-runs lookup",
        absent_required: [],
        required_contexts: [],
      },
      slizard: {
        ready_state: "skipped",
        present: false,
        summary_line: "SLizard review: skipped (repo unresolved for check-runs lookup)",
      },
    };
  }

  const {
    contexts: requiredContexts,
    meta: requiredMeta,
    hardError,
  } = resolveRequiredContextsForPr(prNumber, repo, runGh, options);

  if (hardError !== null) {
    return {
      failures: [hardError],
      ci: {
        ready_state: "blocked",
        error: hardError,
        checked_count: 0,
        ignored_checks: [...(options.ignoreCheckNames ?? [])],
        failed_required: [],
        pending_required: [],
        capacity_stalled_required: [],
        cancelled_required: [],
        absent_required: [],
        required_contexts: requiredContexts.map(requiredContextLabel),
        conclusions: [],
        ...requiredMeta,
      },
      slizard: {
        ready_state: "skipped",
        present: false,
        summary_line: "SLizard review: skipped (required-context inventory unresolved)",
      },
    };
  }

  // When CI is skipped we do not fetch check-runs, so the SLizard gate cannot
  // evaluate either; run both gates against an empty set to honor the overrides.
  if (options.skipCi === true) {
    const outcome = evaluateCiAndSlizard([], options, requiredContexts, requiredMeta);
    outcome.ci.summary_line = "CI check-runs: skipped (--skip-ci)";
    return { failures: outcome.failures, ci: outcome.ci, slizard: outcome.slizard };
  }

  const check = fetchCheckRunsRest(headSha, repo, runGh);
  if (check.summary === null) {
    return {
      failures: [
        "Required CI check-runs could not be fetched; fail closed by default (#2169). " +
          `Root cause: ${check.error}`,
      ],
      ci: {
        ready_state: "blocked",
        error: check.error,
        checked_count: 0,
        ignored_checks: [...(options.ignoreCheckNames ?? [])],
        failed_required: [],
        pending_required: [],
        capacity_stalled_required: [],
        cancelled_required: [],
        absent_required: [],
        required_contexts: requiredContexts.map(requiredContextLabel),
        conclusions: [],
        ...requiredMeta,
      },
      slizard: {
        ready_state: "skipped",
        present: false,
        summary_line: `SLizard review: skipped (check-runs unavailable: ${check.error})`,
      },
    };
  }

  // #7601: a `workflows` ruleset rule with no run on HEAD blocks the merge even
  // when every check-run is green. Needs the resolved base branch.
  const baseRef = requiredMeta.required_contexts_base_ref;
  const withWorkflows: ComputeGateOptions =
    options.requiredWorkflows === undefined && typeof baseRef === "string"
      ? {
          ...options,
          requiredWorkflows: fetchRequiredWorkflowAbsences(repo, baseRef, headSha, runGh, prNumber),
        }
      : options;
  const outcome = evaluateCiAndSlizard(
    check.checkRuns,
    withWorkflows,
    requiredContexts,
    requiredMeta,
  );
  return { failures: outcome.failures, ci: outcome.ci, slizard: outcome.slizard };
}

/**
 * Score the verdict gate for a resolved head SHA, then (when the review verdict
 * is only soft-blocked -- absent or stale for the current head) reconcile
 * against GitHub's own mergeability (#2260). Shared by primary + fallback1.
 */
function loadInlineGreptileFindings(
  prNumber: number,
  repo: string | null,
  headSha: string,
  runGh: RunGhFn,
  thinHtmlSummary = false,
): InlineGreptileFindings {
  const resolved = resolveRepo(repo, runGh);
  if (resolved.repo === null) {
    return {
      p0Count: 0,
      p1Count: 0,
      unresolvedThreadCount: 0,
      error:
        resolved.error || "repo unresolved for inline reviewThreads lookup; pass --repo OWNER/REPO",
      resolutionKnown: true,
    };
  }
  if (thinHtmlSummary) {
    return loadThinHtmlInlineFindings(prNumber, resolved.repo, headSha, runGh);
  }
  return fetchUnresolvedGreptileInlineFindings(prNumber, resolved.repo, headSha, runGh);
}

function finalizeVerdictGate(
  prNumber: number,
  repo: string | null,
  headSha: string,
  verdict: GreptileVerdict,
  runGh: RunGhFn,
  options: ComputeGateOptions,
): { failures: string[]; partialData: Record<string, unknown> } {
  const partialData: Record<string, unknown> = {};
  const resolved = resolveRepo(repo, runGh);
  const inline = loadInlineGreptileFindings(
    prNumber,
    repo,
    headSha,
    runGh,
    verdict.thinHtmlSummary,
  );
  partialData.greptile_inline = inlineFindingsToDict(inline);
  const minConfidence = resolvedMinConfidence(options);
  partialData.min_greptile_confidence = minConfidence;
  let greptileReviewTerminalOnHead = false;
  let commentsAdded: number | null = null;
  let checkRunsUnknown = true;
  let botCheckPresent = false;
  let ciReadyState: string | null = null;
  if (resolved.repo !== null) {
    const check = fetchCheckRunsRest(headSha, resolved.repo, runGh);
    if (check.summary !== null) {
      checkRunsUnknown = false;
      botCheckPresent = botReviewCheckPresent(check.checkRuns);
      ciReadyState = evaluateCiGate(check.checkRuns, {}).summary.ready_state;
      const greptileRun = check.checkRuns.find((run) => run.name === "Greptile Review");
      greptileReviewTerminalOnHead = isGreptileReviewTerminal(
        greptileRun?.status,
        greptileRun?.conclusion,
      );
      commentsAdded = parseCommentsAdded(greptileRun?.summary);
      partialData.greptile_review = check.summary.greptile_review;
      partialData.greptile_comments_added = commentsAdded;
    }
  }
  const root = options.projectRoot ?? process.cwd();
  const commentOnHead =
    verdict.found && verdict.lastReviewedSha !== null && verdict.lastReviewedSha === headSha;
  const expectation = evaluateReviewerExpectation({
    policyReviewers: resolveReviewers(root).reviewers,
    reviewCommentPresent: commentOnHead,
    botReviewCheckPresent: botCheckPresent,
    reviewerConfigPresent: reviewerConfigPresent(root),
    checkRunsUnknown,
    ciReadyState,
  });
  partialData.reviewer_ready_state = expectation.state;
  partialData.review_cycle_handback = expectation.handback;
  const failures = evaluateGates(prNumber, headSha, verdict, inline, {
    minConfidence,
    greptileReviewTerminalOnHead,
    commentsAdded,
    reviewerReadyState: expectation.state,
  });
  const noReviewerInstalled =
    expectation.state === REVIEWER_STATE_NO_REVIEWER_INSTALLED ||
    failures.includes(MERGE_READY_NO_REVIEWER_FAILURE);

  if (failures.length === 0) {
    const ci = applyCiGateForHead(prNumber, resolved.repo, headSha, runGh, options);
    failures.push(...ci.failures);
    partialData.ci = ci.ci;
    partialData.slizard = ci.slizard;
    // Empty review + CI is not MERGE-READY unless GitHub is CLEAN + MERGEABLE (#4883).
    // Same reader as the soft-reconcile path. Fallback2's display is not this check.
    // CI already refused a null repo, so this read has one.
    if (failures.length === 0) {
      const fetchMergeabilityFn = options.fetchMergeabilityFn ?? fetchMergeability;
      const signal = fetchMergeabilityFn(prNumber, resolved.repo as string, runGh);
      partialData.mergeability = mergeabilityToDict(signal);
      if (!isGithubMergeableClean(signal)) {
        failures.push(
          "GitHub does not report this pull request as mergeable and clean " +
            `(mergeable=${String(signal.mergeable)}, mergeable_state=${String(signal.mergeableState)}). ` +
            "An empty review and CI failure list is not MERGE-READY until mergeable is true and mergeable_state is clean (#4883).",
        );
      }
    }
    return { failures, partialData };
  }

  // #2260 reconciliation: the verdict gate failed. If the block is a HARD
  // finding (genuine P0/P1, ERRORED, low confidence on the current head), keep
  // blocking. Only reconcile a SOFT block (verdict absent / stale head SHA).
  // #3630: no-reviewer is a named hard terminal — GitHub CLEAN must not drop it.
  if (
    options.disableMergeabilityReconcile === true ||
    resolved.repo === null ||
    noReviewerInstalled ||
    !verdictBlockIsSoftOnly(verdict, headSha, inline, minConfidence)
  ) {
    return { failures, partialData };
  }

  const ci = applyCiGateForHead(prNumber, resolved.repo, headSha, runGh, options);
  partialData.ci = ci.ci;
  partialData.slizard = ci.slizard;

  const fetchMergeabilityFn = options.fetchMergeabilityFn ?? fetchMergeability;
  const signal = fetchMergeabilityFn(prNumber, resolved.repo, runGh);
  partialData.mergeability = mergeabilityToDict(signal);

  // #3234: never discard CI gate failures during soft-verdict reconciliation.
  // GitHub CLEAN must not erase ci_absent_required / inventory hard-fails.
  if (ci.failures.length > 0) {
    failures.push(...ci.failures);
    return { failures, partialData };
  }

  if (isGithubMergeableClean(signal)) {
    // GitHub itself reports CLEAN + MERGEABLE and our CI inventory is green:
    // proceed even though the OPTIONAL review verdict is absent/stale for the
    // head SHA -- exactly the manual `gh pr merge --admin` case this fix
    // reproduces automatically (#2260).
    partialData.verdict_override = {
      reason: verdictShaIsStale(verdict, headSha) ? "verdict-stale-head-sha" : "verdict-absent",
      basis:
        "github mergeable_state=clean + mergeable=true (mergeStateStatus:CLEAN + " +
        "mergeable:MERGEABLE); required checks green per GitHub branch protection (#2260)",
      overridden_failures: [...failures],
    };
    return { failures: [], partialData };
  }

  // Not overridable (GitHub not CLEAN/MERGEABLE). Preserve the soft verdict
  // failures so the heartbeat's blocked-on is clear.
  return { failures, partialData };
}

function computePrimary(
  prNumber: number,
  repo: string | null,
  runGh: RunGhFn,
  options: ComputeGateOptions,
): { result: GateResult | null; partial: Record<string, unknown> } {
  const partial: Record<string, unknown> = {};

  const headSha = fetchPrHeadSha(prNumber, repo, runGh);
  if (headSha === null) {
    partial.primary_error = "gh pr view headRefOid returned non-zero";
    return { result: null, partial };
  }
  partial.head_sha = headSha;

  const resolved = resolveRepo(repo, runGh);
  const effectiveRepo = resolved.repo ?? repo;

  const body = fetchGreptileCommentBody(prNumber, repo, runGh);
  if (body === null) {
    partial.primary_error = "gh api /issues/<N>/comments --jq returned non-zero";
    return { result: null, partial };
  }

  const verdict = parseGreptileBody(body);
  const { failures, partialData } = finalizeVerdictGate(
    prNumber,
    effectiveRepo,
    headSha,
    verdict,
    runGh,
    options,
  );
  return {
    result: {
      prNumber,
      repo: effectiveRepo,
      headSha,
      verdict,
      failures,
      via: VIA_PRIMARY,
      partialData,
      error: null,
    },
    partial,
  };
}

function computeFallback1(
  prNumber: number,
  repo: string | null,
  primaryPartial: Record<string, unknown>,
  runGh: RunGhFn,
  options: ComputeGateOptions,
): { result: GateResult | null; partial: Record<string, unknown> } {
  const partial: Record<string, unknown> = { ...primaryPartial };

  const resolved = resolveRepo(repo, runGh);
  if (resolved.repo === null) {
    partial.fallback1_error = resolved.error;
    return { result: null, partial };
  }

  let headSha = typeof partial.head_sha === "string" ? partial.head_sha : null;
  if (!headSha) {
    const head = fetchPrHeadShaRest(prNumber, resolved.repo, runGh);
    if (head.sha === null) {
      partial.fallback1_error = head.error;
      return { result: null, partial };
    }
    headSha = head.sha;
    partial.head_sha = headSha;
  }

  const bodyResult = fetchGreptileBodyRest(prNumber, resolved.repo, runGh);
  if (bodyResult.body === null) {
    partial.fallback1_error = bodyResult.error;
    return { result: null, partial };
  }

  const verdict = parseGreptileBody(bodyResult.body);
  const gate = finalizeVerdictGate(prNumber, resolved.repo, headSha, verdict, runGh, options);
  const partialData: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(partial)) {
    if (key !== "head_sha") {
      partialData[key] = value;
    }
  }
  Object.assign(partialData, gate.partialData);

  return {
    result: {
      prNumber,
      repo: resolved.repo,
      headSha,
      verdict,
      failures: gate.failures,
      via: VIA_FALLBACK1,
      partialData,
      error: null,
    },
    partial,
  };
}

function computeFallback2(
  prNumber: number,
  repo: string | null,
  priorPartial: Record<string, unknown>,
  runGh: RunGhFn,
): { result: GateResult | null; partial: Record<string, unknown> } {
  const partial: Record<string, unknown> = { ...priorPartial };

  const resolved = resolveRepo(repo, runGh);
  if (resolved.repo === null) {
    partial.fallback2_error = resolved.error;
    return { result: null, partial };
  }

  const rc = runGh(["gh", "api", `repos/${resolved.repo}/pulls/${prNumber}`]);
  if (rc.returncode !== 0) {
    partial.fallback2_error = `gh api /pulls/${prNumber} failed: ${rc.stderr.trim()}`;
    return { result: null, partial };
  }

  let prPayload: unknown;
  try {
    prPayload = rc.stdout.trim().length > 0 ? (JSON.parse(rc.stdout) as unknown) : null;
  } catch (exc: unknown) {
    const message = exc instanceof Error ? exc.message : String(exc);
    partial.fallback2_error = `could not parse PR JSON: ${message}`;
    return { result: null, partial };
  }

  if (prPayload === null || typeof prPayload !== "object" || Array.isArray(prPayload)) {
    partial.fallback2_error = "unexpected PR JSON shape (not a dict)";
    return { result: null, partial };
  }

  const pr = prPayload as Record<string, unknown>;
  const state = pr.state;
  const merged = Boolean(pr.merged);
  const mergeable = pr.mergeable;
  const mergeableState = pr.mergeable_state;
  let headSha: string | null = null;
  const headBlock = pr.head;
  if (headBlock !== null && typeof headBlock === "object" && !Array.isArray(headBlock)) {
    const candidate = (headBlock as Record<string, unknown>).sha;
    if (typeof candidate === "string" && candidate.length > 0) {
      headSha = candidate;
    }
  }
  if (headSha === null && typeof partial.head_sha === "string") {
    headSha = partial.head_sha;
  }

  let checkSummary: Record<string, unknown> | null = null;
  if (headSha) {
    const check = fetchCheckRunsRest(headSha, resolved.repo, runGh);
    if (check.summary === null && check.error) {
      partial.fallback2_check_runs_error = check.error;
    } else {
      checkSummary = check.summary;
    }
  }

  const fallbackPartial: Record<string, unknown> = {
    pr_state: state,
    merged,
    mergeable,
    mergeable_state: mergeableState,
    check_runs: checkSummary,
  };
  for (const key of ["primary_error", "fallback1_error", "fallback2_check_runs_error"] as const) {
    if (key in partial) {
      fallbackPartial[key] = partial[key];
    }
  }

  return {
    result: {
      prNumber,
      repo: resolved.repo,
      headSha,
      verdict: emptyVerdict(),
      failures: [FALLBACK2_NOT_CLEAN_MSG],
      via: VIA_FALLBACK2,
      partialData: fallbackPartial,
      error: null,
    },
    partial,
  };
}

function errorResult(
  prNumber: number,
  repo: string | null,
  partial: Record<string, unknown>,
): GateResult {
  const pieces: string[] = [];
  for (const key of ["primary_error", "fallback1_error", "fallback2_error"] as const) {
    if (key in partial) {
      pieces.push(`${key}=${String(partial[key])}`);
    }
  }
  const error =
    pieces.length > 0
      ? pieces.join("; ")
      : "every fallback layer failed without a reportable error";

  return {
    prNumber,
    repo,
    headSha: typeof partial.head_sha === "string" ? partial.head_sha : null,
    verdict: emptyVerdict(),
    failures: [
      "pr_merge_readiness external error -- every fallback layer " +
        "failed; see partial_data for diagnostic detail (#1368).",
    ],
    via: VIA_ERROR,
    partialData: { ...partial },
    error,
  };
}

/** Run the primary->fallback1->fallback2 cascade and return a result. */
function defaultCloseoutAttestable(
  projectRoot: string,
  prNumber: number,
  repo: string | null,
): { code: 0 | 1 | 2; message: string } {
  const result = evaluateCloseoutAttestable(projectRoot, prNumber, { repo });
  return { code: result.code, message: result.message };
}

/**
 * After a Greptile-clean primary/fallback1 verdict, run the closeout invoker
 * (#3875). One evaluator, N thin invokers — supersedes #3781's single cascade
 * call site. Config errors (exit 2) surface as `via=error`.
 */
function applyCloseoutAttestableGate(result: GateResult, options: ComputeGateOptions): GateResult {
  // Explicit opt-out only — never inherit VITEST=true to skip the gate (#3875).
  if (options.skipCloseoutAttestable === true) {
    return result;
  }
  if (result.via === VIA_ERROR || result.via === VIA_FALLBACK2) {
    return result;
  }
  if (!isMergeReady(result.failures)) {
    return result;
  }

  const projectRoot = options.projectRoot ?? process.cwd();
  const closeoutFn = options.closeoutAttestableFn ?? defaultCloseoutAttestable;
  const closeout = closeoutFn(projectRoot, result.prNumber, result.repo);
  if (closeout.code === 0) {
    return result;
  }

  const message =
    closeout.message.trim().length > 0
      ? closeout.message.trim()
      : `verify:pr-closeout-attestable refused PR #${result.prNumber} (code ${closeout.code})`;

  if (closeout.code === 2) {
    return {
      ...result,
      failures: [...result.failures, message],
      via: VIA_ERROR,
      error: message,
      partialData: {
        ...result.partialData,
        closeout_attestable: { code: 2, message },
      },
    };
  }

  return {
    ...result,
    failures: [...result.failures, message],
    partialData: {
      ...result.partialData,
      closeout_attestable: { code: 1, message },
    },
  };
}

function applyNamedMergeGate(
  result: GateResult,
  runGh: RunGhFn,
  options: ComputeGateOptions,
): GateResult {
  // Explicit opt-out only — never inherit VITEST=true to skip the gate (#6071).
  if (options.skipNamedMergeGate === true) {
    return result;
  }
  // Greptile-only / non-merge-invoker scoring (verify-review-clean) skips closeout and
  // leaves named tip-check unset — default-skip named gate in that conjunct only (#6071).
  if (
    options.skipNamedMergeGate === undefined &&
    options.skipCloseoutAttestable === true &&
    options.namedMergeGateFn === undefined
  ) {
    return result;
  }
  if (result.via === VIA_ERROR || result.via === VIA_FALLBACK2) {
    return result;
  }
  if (!isMergeReady(result.failures)) {
    return result;
  }
  const repo = result.repo;
  if (repo === null || repo.length === 0) {
    const message = "named Merge gate requires a resolved repository for merge-readiness (#6071)";
    return {
      ...result,
      failures: [...result.failures, message],
      partialData: {
        ...result.partialData,
        named_merge_gate: { ok: false, outcome: "repo-missing" },
      },
    };
  }
  // evaluateAlwaysOnNamedMergeGate admits consumers when the exact check name is
  // absent; deftai/directive stays always-on fail-closed (#6071 / Greptile P1).
  const namedFn = options.namedMergeGateFn ?? evaluateAlwaysOnNamedMergeGate;
  const named = namedFn(result.prNumber, repo, {
    runGh,
    projectRoot: options.projectRoot ?? process.cwd(),
  });
  if (named.ok) {
    return result;
  }
  const message =
    named.error?.trim() ||
    `named Merge gate refused merge-readiness (${named.outcome ?? "master-merge-gate-red"}) (#6071)`;
  return {
    ...result,
    failures: [...result.failures, message],
    partialData: {
      ...result.partialData,
      named_merge_gate: { ok: false, outcome: named.outcome ?? "master-merge-gate-red" },
    },
  };
}

export function computeGateResult(
  prNumber: number,
  repo: string | null,
  runGh: RunGhFn,
  options: ComputeGateOptions = {},
): GateResult {
  let { result, partial } = computePrimary(prNumber, repo, runGh, options);
  if (result !== null) {
    return applyNamedMergeGate(applyCloseoutAttestableGate(result, options), runGh, options);
  }

  ({ result, partial } = computeFallback1(prNumber, repo, partial, runGh, options));
  if (result !== null) {
    return applyNamedMergeGate(applyCloseoutAttestableGate(result, options), runGh, options);
  }

  ({ result, partial } = computeFallback2(prNumber, repo, partial, runGh));
  if (result !== null) {
    return result;
  }

  return errorResult(prNumber, repo, partial);
}

export { buildGateResult, isMergeReady };

/** Strategy-start options for forge merge-gate enforcement readiness (#1517). */
export interface MergeGateEnforcementStrategyStartOptions {
  readonly projectRoot: string;
  /** When false / unset with no GitHub remote, record/return deferred-not-applicable. */
  readonly scmReady: boolean;
  /** owner/repo when a GitHub remote is resolved; null/empty => deferred-not-applicable. */
  readonly repo: string | null;
  readonly branch: string;
  readonly runGh: RunGhFn;
  readonly fetchRequiredContextsFn?: FetchRequiredContextsFn;
  /**
   * When detection is protected and no durable record exists, auto-persist
   * configured (decision-and-record half; configure remains optional).
   */
  readonly autoRecordConfigured?: boolean;
}

export interface MergeGateEnforcementStrategyStartResult {
  readonly ok: boolean;
  readonly decision: MergeGateEnforcementDecision | null;
  readonly detection: MergeGateEnforcementDetection | null;
  readonly record: MergeGateEnforcementRecord | null;
  readonly message: string;
  readonly remediation: string;
}

/**
 * Fail-closed strategy-start gate for forge required-status-check readiness (#1517).
 * Distinct from local allowDirectCommitsToMaster / deft branch-protection.
 * Does not grant bot-merge or change requireHumanMerge.
 */
export function evaluateMergeGateEnforcementAtStrategyStart(
  options: MergeGateEnforcementStrategyStartOptions,
): MergeGateEnforcementStrategyStartResult {
  const repo = options.repo?.trim() || "";
  if (!options.scmReady || repo.length === 0) {
    const reason =
      "SCM not ready or no GitHub remote resolved; merge-gate enforcement deferred-not-applicable (#1517)";
    if (repo.length > 0 && options.branch.trim()) {
      writeMergeGateEnforcementRecord({
        projectRoot: options.projectRoot,
        repo,
        branch: options.branch,
        decision: "deferred-not-applicable",
        reason,
        detection: null,
      });
    }
    return {
      ok: true,
      decision: "deferred-not-applicable",
      detection: null,
      record: null,
      message: reason,
      remediation: "",
    };
  }

  const existing = readMergeGateEnforcementRecord(options.projectRoot, repo, options.branch);
  if (!existing.ok) {
    return {
      ok: false,
      decision: null,
      detection: null,
      record: null,
      message: `Merge-gate enforcement record unreadable; fail closed (#1517). ${existing.error}`,
      remediation:
        "Repair or remove .deft/merge-gate-enforcement/<repo>--<branch>.json, then re-run strategy start.",
    };
  }

  if (existing.record?.decision === "explicit-opt-out") {
    return {
      ok: true,
      decision: existing.record.decision,
      detection: existing.record.detection,
      record: existing.record,
      message: `Merge-gate enforcement decision present: ${existing.record.decision}`,
      remediation: "",
    };
  }

  if (existing.record?.decision === "deferred-not-applicable") {
    // Prior local-only deferral; re-evaluate now that SCM+repo are ready.
  }

  // cannot-configure stays re-checkable; configured re-detects live inventory (#1517).
  const fetchFn = options.fetchRequiredContextsFn ?? fetchRequiredStatusContexts;
  const raw = fetchFn(repo, options.branch, options.runGh);
  // Injectors may omit resolutionFailed; normalize to required boolean (fail-closed when true).
  const inventory: RequiredStatusContextsResult = {
    contexts: raw.contexts,
    sources: raw.sources,
    error: raw.error,
    resolutionFailed: raw.resolutionFailed === true,
  };
  const detection = classifyMergeGateEnforcement(inventory);

  if (existing.record?.decision === "configured") {
    if (detection === "protected") {
      return {
        ok: true,
        decision: "configured",
        detection,
        record: existing.record,
        message:
          "Merge-gate enforcement decision present: configured (live inventory still protected)",
        remediation: "",
      };
    }
    if (detection === "unknown") {
      return {
        ok: false,
        decision: "configured",
        detection,
        record: existing.record,
        message:
          "Durable configured record exists but live forge inventory is unknown; fail closed (#1517). " +
          (inventory.error || "resolutionFailed"),
        remediation:
          "Fix GitHub auth/permissions and re-run. Do not treat a stale configured record as live readiness.",
      };
    }
    return {
      ok: false,
      decision: "configured",
      detection,
      record: existing.record,
      message:
        "Durable configured record is stale: live forge required-status-check inventory is absent (#1517).",
      remediation:
        "Re-configure required contexts, remove the stale .deft/merge-gate-enforcement record, or record explicit-opt-out.",
    };
  }

  if (detection === "unknown") {
    return {
      ok: false,
      decision: existing.record?.decision ?? null,
      detection,
      record: existing.record,
      message:
        "Forge required-status-check inventory unknown; fail closed at strategy start (#1517). " +
        (inventory.error || "resolutionFailed"),
      remediation:
        "Fix GitHub auth/permissions and re-run. Do not record explicit-opt-out for an observation failure.",
    };
  }

  if (detection === "protected") {
    const contexts = normalizeRequiredContexts(inventory.contexts);
    if (options.autoRecordConfigured !== false) {
      const written = writeMergeGateEnforcementRecord({
        projectRoot: options.projectRoot,
        repo,
        branch: options.branch,
        decision: "configured",
        reason: "Non-empty required contexts from fetchRequiredStatusContexts (#1517)",
        detection,
        contexts,
      });
      if (!written.ok || written.record === null) {
        return {
          ok: false,
          decision: null,
          detection,
          record: null,
          message:
            "Forge required contexts are present but durable configured record write failed; fail closed (#1517). " +
            written.error,
          remediation:
            "Ensure projectRoot is writable for .deft/merge-gate-enforcement/, then re-run strategy start.",
        };
      }
      return {
        ok: true,
        decision: "configured",
        detection,
        record: written.record,
        message: "Forge merge-gate enforcement ready (required contexts present)",
        remediation: "",
      };
    }
    // Existing decision==="configured" already returned above (live protected -> ok).
    return {
      ok: false,
      decision: null,
      detection,
      record: existing.record,
      message:
        "Forge required contexts are present but no durable configured record exists (autoRecordConfigured=false); fail closed (#1517).",
      remediation:
        "Write writeMergeGateEnforcementRecord({ decision: 'configured' }) or enable autoRecordConfigured.",
    };
  }

  // absent — need durable decision before strategies proceed
  if (existing.record?.decision === "cannot-configure") {
    return {
      ok: false,
      decision: "cannot-configure",
      detection,
      record: existing.record,
      message:
        "Required status checks are absent and prior configure was cannot-configure (re-checkable, not an opt-out) (#1517).",
      remediation:
        "Retry optional configure with operator-selected contexts (never empty PUT), or record explicit-opt-out. " +
        "Readiness acceptance does not grant bot-merge or change requireHumanMerge.",
    };
  }

  return {
    ok: false,
    decision: null,
    detection,
    record: existing.record,
    message:
      "Forge required-status-check inventory is absent; strategy start blocked until configured or explicit-opt-out (#1517).",
    remediation:
      "Detect via fetchRequiredStatusContexts (rulesets+classic). Optionally configure with operator-confirmed every-PR contexts (pin app id; never auto-promote harvested names; never empty PUT). " +
      "Or writeMergeGateEnforcementRecord({ decision: 'explicit-opt-out' }). " +
      "Setup Phase 2 branch-protection ON is agent-commit policy only — distinct axis. " +
      "Directive does not assume consumer CI workflows are already scaffolded; detect-and-configure may wait for first default-branch run while decision-and-record can complete earlier.",
  };
}
