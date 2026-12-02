import {
  type CheckRunRecord,
  checkRunMatchesRequiredContext,
  normalizeRequiredContexts,
  type RequiredStatusContext,
  requiredContextLabel,
} from "./gh.js";
import type { RequiredWorkflowsResult } from "./required-workflows.js";
import {
  type CapacityStallOptions,
  classifyCapacityStalledRequired,
  DEFAULT_CAPACITY_STALL_MS,
} from "./runner-capacity-stall.js";

/** Real product/test failures (distinct from cancelled primaries, #3167). */
const FAILURE_CONCLUSIONS = new Set(["failure", "timed_out"]);
/** Capacity/outage cancels where failover may have been skipped (#3167). */
const CANCELLED_CONCLUSIONS = new Set(["cancelled"]);
const PENDING_STATUSES = new Set(["queued", "in_progress"]);
/** Non-blocking completed conclusions for general ready/pending accounting. */
const SUCCESS_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
/**
 * Only true success clears a cancelled suite lane. `skipped` / `neutral` are
 * not executed green failover evidence (#3167 Greptile P1).
 */
const AUTHORITATIVE_CLEAR_CONCLUSIONS = new Set(["success"]);

/**
 * Bot-reviewer check-runs are not CI workflow jobs. Presence of only these
 * (or empty check-runs) is the `ci_never_scheduled` weather signal (#3167).
 */
export function isBotReviewCheck(name: string): boolean {
  const n = name.toLowerCase();
  return n.includes("greptile") || n.includes("slizard") || n.includes("coderabbit");
}

/**
 * Suite family for cancelled↔green sibling matching (#3167 / Greptile P1).
 * Unrelated greens (CodeQL, Socket, …) must not clear a cancelled TypeScript/Go lane.
 * Returns null when the check is not a TS/Go CI suite job.
 */
export function suiteFamilyOf(name: string): "typescript" | "go" | null {
  const n = name.toLowerCase();
  if (n.includes("typescript") || n.includes("type script")) {
    return "typescript";
  }
  // "Go (…)" primary/failover/aggregator; avoid bare "go" false positives (e.g. CodeQL go analyze).
  if (/\bgo\s*\(/.test(n) || n.startsWith("go ") || n === "go") {
    return "go";
  }
  return null;
}

/**
 * Branch-protection SoT aggregators only (#3168 map). Primary/failover lanes are
 * not authoritative: a green primary must not clear a cancelled aggregator.
 */
export function isAuthoritativeSuiteAggregator(name: string): boolean {
  const n = name.toLowerCase().trim();
  if (n.includes("primary") || n.includes("failover") || n.includes("blacksmith")) {
    return false;
  }
  if (n === "typescript (build + lint)") {
    return true;
  }
  if (n === "go (test + build)") {
    return true;
  }
  // Tolerate minor naming drift while excluding lane suffixes.
  if (suiteFamilyOf(name) === "typescript" && n.includes("build") && n.includes("lint")) {
    return true;
  }
  if (suiteFamilyOf(name) === "go" && n.includes("test") && n.includes("build")) {
    return true;
  }
  return false;
}

function createdAtMs(run: CheckRunRecord): number | null {
  if (typeof run.created_at !== "string") return null;
  const ms = Date.parse(run.created_at);
  return Number.isFinite(ms) ? ms : null;
}

/** True when `candidate` is a newer run than `current` (created_at, then run id). */
function isNewerRun(candidate: CheckRunRecord, current: CheckRunRecord): boolean {
  const a = createdAtMs(candidate);
  const b = createdAtMs(current);
  if (a !== null && b !== null && a !== b) return a > b;
  const ida = typeof candidate.runId === "number" ? candidate.runId : null;
  const idb = typeof current.runId === "number" ? current.runId : null;
  if (ida !== null && idb !== null && ida !== idb) return ida > idb;
  return ida !== null && idb === null;
}

/**
 * Keep one run for each pair of app id and check name: the newest by
 * `created_at`, with the run id as the tie-break (#6336). A re-run on the same
 * head (body edit, re-trigger) no longer lets an older red run score. The same
 * name from another app stays a separate check. Order follows first sighting.
 */
export function newestRunPerCheck(checkRuns: readonly CheckRunRecord[]): CheckRunRecord[] {
  const kept = new Map<string, CheckRunRecord>();
  for (const run of checkRuns) {
    const key = `${run.appId ?? ""}\u0000${run.name}`;
    const current = kept.get(key);
    if (current === undefined || isNewerRun(run, current)) {
      kept.set(key, run);
    }
  }
  return [...kept.values()];
}

/** Completed with a conclusion outside success / neutral / skipped / cancelled (#6336). */
export function isRedCompletedRun(run: CheckRunRecord): boolean {
  if (FAILURE_CONCLUSIONS.has(run.conclusion)) return true;
  if (run.status !== "completed") return false;
  if (SUCCESS_CONCLUSIONS.has(run.conclusion)) return false;
  if (CANCELLED_CONCLUSIONS.has(run.conclusion)) return false;
  return run.conclusion !== "none" && run.conclusion.length > 0;
}

/**
 * Red bot review checks on the newest runs (#6336 item 3). Printed as advisory
 * by pr:watch; never counted in the CI verdict.
 */
export function advisoryBotReviewFailures(checkRuns: readonly CheckRunRecord[]): string[] {
  return newestRunPerCheck(checkRuns)
    .filter((run) => isBotReviewCheck(run.name) && isRedCompletedRun(run))
    .map((run) => `${run.name} (${run.conclusion})`);
}

export type CiReadyState =
  | "ready"
  | "blocked"
  | "ci_failures"
  | "not_ready_yet"
  | "runner_capacity_stall"
  | "ci_never_scheduled"
  | "ci_cancelled_no_failover"
  /** Ruleset/BP required context with no check-run on HEAD (#3234). */
  | "ci_absent_required"
  | "skipped";

export interface CiGateOptions {
  readonly skipCi?: boolean;
  readonly ignoreCheckNames?: readonly string[];
  /** Stall budget for runner_capacity_stall (#2672); default 20 minutes. */
  readonly capacityStallBudgetMs?: number;
  /** Injectable clock for capacity-stall tests. */
  readonly nowMs?: number;
  /**
   * Required status-check contexts from rulesets / branch protection (#3234).
   * Strings or `{ name, appId? }` specs. When set, a context with no matching
   * exact-HEAD check-run (name + optional app id) is fail-closed (path-filtered
   * workflows never schedule). Empty/omitted preserves inventory-only.
   */
  readonly requiredContexts?: readonly (string | RequiredStatusContext)[];
  /**
   * Required `workflows` ruleset rules with no run on HEAD, or an unreadable
   * inventory (#7601). Absences join `absent_required`; unknown is not ready.
   */
  readonly requiredWorkflows?: RequiredWorkflowsResult;
}

export interface CiCheckConclusion {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string;
  readonly required: boolean;
  readonly ignored: boolean;
}

export interface CiGateSummary {
  readonly ready_state: CiReadyState;
  readonly checked_count: number;
  readonly ignored_checks: readonly string[];
  readonly failed_required: readonly string[];
  readonly pending_required: readonly string[];
  /** Required checks classified as capacity-stalled (#2672). */
  readonly capacity_stalled_required: readonly string[];
  /** Required checks cancelled without a green failover sibling (#3167). */
  readonly cancelled_required: readonly string[];
  /**
   * Ruleset/BP required contexts with no matching check-run on HEAD (#3234).
   * Distinct from pending (never scheduled vs still running).
   */
  readonly absent_required: readonly string[];
  /** Full required-context list used for the comparison (may be empty). */
  readonly required_contexts: readonly string[];
  readonly conclusions: readonly CiCheckConclusion[];
}

export interface CiGateResult {
  readonly failures: readonly string[];
  readonly summary: CiGateSummary;
}

function isPending(status: string, conclusion: string): boolean {
  if (PENDING_STATUSES.has(status)) {
    return true;
  }
  return status !== "completed" || conclusion === "none";
}

function emptySummary(
  readyState: CiReadyState,
  ignored: readonly string[] = [],
  requiredContexts: readonly string[] = [],
): CiGateSummary {
  return {
    ready_state: readyState,
    checked_count: 0,
    ignored_checks: ignored,
    failed_required: [],
    pending_required: [],
    capacity_stalled_required: [],
    cancelled_required: [],
    absent_required: [],
    required_contexts: requiredContexts,
    conclusions: [],
  };
}

export function buildCiSummaryLine(summary: CiGateSummary): string {
  const passed =
    summary.checked_count - summary.failed_required.length - summary.pending_required.length;
  const stallSuffix =
    summary.capacity_stalled_required.length > 0
      ? ` / ${summary.capacity_stalled_required.length} capacity-stalled`
      : "";
  const cancelSuffix =
    summary.cancelled_required.length > 0
      ? ` / ${summary.cancelled_required.length} cancelled`
      : "";
  const absentSuffix =
    summary.absent_required.length > 0
      ? ` / ${summary.absent_required.length} absent-required`
      : "";
  const weather =
    summary.ready_state === "ci_never_scheduled"
      ? " (ci_never_scheduled)"
      : summary.ready_state === "ci_cancelled_no_failover"
        ? " (ci_cancelled_no_failover)"
        : summary.ready_state === "ci_failures"
          ? " (ci_failures)"
          : summary.ready_state === "ci_absent_required"
            ? " (ci_absent_required)"
            : "";
  return (
    `CI check-runs: ${passed} passed / ` +
    `${summary.failed_required.length} failed / ${summary.pending_required.length} pending` +
    stallSuffix +
    cancelSuffix +
    absentSuffix +
    weather
  );
}

/**
 * Classify required CI weather for a HEAD check-run list (#2169 / #2672 / #3167 / #3234).
 *
 * Distinct ready_state codes:
 * - `ci_never_scheduled` — no CI workflow check-runs (bots alone / empty)
 * - `runner_capacity_stall` — queued past budget, no runner claimed
 * - `ci_failures` — completed failure / timed_out with product evidence
 * - `ci_cancelled_no_failover` — only cancelled failures; no green failover
 * - `ci_absent_required` — ruleset/BP required context missing on HEAD (#3234)
 * - `not_ready_yet` / `ready` / `blocked` / `skipped` — legacy + residual
 */
export function evaluateCiGate(
  allCheckRuns: readonly CheckRunRecord[],
  options: CiGateOptions = {},
): CiGateResult {
  const base = evaluateCiGateBase(allCheckRuns, options);
  const workflows = options.requiredWorkflows;
  if (workflows === undefined || options.skipCi === true) {
    return base;
  }
  const failures = [...base.failures];
  const neverScheduled: string[] = [];
  for (const absence of workflows.absences) {
    if (absence.kind === "merge_group_missing") {
      neverScheduled.push(absence.label);
      failures.push(
        `Required workflow never scheduled in the merge queue (ci_never_scheduled): ${absence.label}. ` +
          `${absence.remediation} (#7615)`,
      );
    } else {
      failures.push(
        `Required workflow absent on HEAD (ci_absent_required): ${absence.label}. ` +
          `${absence.remediation} (#7601)`,
      );
    }
  }
  let summary = base.summary;
  if (neverScheduled.length > 0) {
    // Never scheduled outranks a plain absence, but not a red or cancelled run.
    const outranked =
      summary.ready_state === "ready" || summary.ready_state === "ci_absent_required";
    summary = {
      ...summary,
      ready_state: outranked ? "ci_never_scheduled" : summary.ready_state,
      absent_required: [...summary.absent_required, ...neverScheduled],
    };
  }
  if (workflows.unknown.length > 0) {
    failures.push(
      `Required workflow ruleset inventory unknown (not ready): ${workflows.unknown} (#7601).`,
    );
    if (summary.ready_state === "ready") {
      return { failures, summary: { ...summary, ready_state: "blocked" } };
    }
  }
  return { failures, summary };
}

function evaluateCiGateBase(
  allCheckRuns: readonly CheckRunRecord[],
  options: CiGateOptions,
): CiGateResult {
  // #6336 item 1: score only the newest run per (app id, check name).
  const checkRuns = newestRunPerCheck(allCheckRuns);
  const requiredSpecs = normalizeRequiredContexts(options.requiredContexts);
  const requiredContextLabels = requiredSpecs.map(requiredContextLabel);
  if (options.skipCi === true) {
    return {
      failures: [],
      summary: emptySummary("skipped", [], requiredContextLabels),
    };
  }

  const ignoredSet = new Set(options.ignoreCheckNames ?? []);
  const ignoredChecks: string[] = [];
  const failedProduct: string[] = [];
  const cancelledRequired: string[] = [];
  const pendingRequired: string[] = [];
  const pendingProbes: CheckRunRecord[] = [];
  const conclusions: CiCheckConclusion[] = [];
  let workflowCheckCount = 0;
  let operatorIgnoredOnly = false;

  for (const run of checkRuns) {
    const botReview = isBotReviewCheck(run.name);
    const operatorIgnored = ignoredSet.has(run.name);
    const ignored = operatorIgnored || botReview;
    if (operatorIgnored) {
      ignoredChecks.push(run.name);
    }

    const required = !ignored;
    conclusions.push({
      name: run.name,
      status: run.status,
      conclusion: run.conclusion,
      required,
      ignored,
    });

    if (!required) {
      continue;
    }

    workflowCheckCount += 1;

    if (run.status === "completed" && SUCCESS_CONCLUSIONS.has(run.conclusion)) {
      continue;
    }

    if (FAILURE_CONCLUSIONS.has(run.conclusion)) {
      failedProduct.push(`${run.name} (${run.conclusion})`);
      continue;
    }

    if (CANCELLED_CONCLUSIONS.has(run.conclusion)) {
      cancelledRequired.push(`${run.name} (${run.conclusion})`);
      continue;
    }

    if (isPending(run.status, run.conclusion)) {
      pendingRequired.push(`${run.name} (${run.status})`);
      pendingProbes.push(run);
      continue;
    }

    // #6336 item 2: any other completed conclusion (startup_failure,
    // action_required, stale, ...) is a failed check with a name.
    if (isRedCompletedRun(run)) {
      failedProduct.push(`${run.name} (${run.conclusion})`);
    }
  }

  // #3234: ruleset/BP required contexts with no matching HEAD check-run
  // (path-filtered). Match name + optional app id; operator-ignored contexts skip.
  const absentRequired: string[] = [];
  for (const ctx of requiredSpecs) {
    if (ignoredSet.has(ctx.name) || ignoredSet.has(requiredContextLabel(ctx))) {
      continue;
    }
    if (!checkRuns.some((run) => checkRunMatchesRequiredContext(run, ctx))) {
      absentRequired.push(requiredContextLabel(ctx));
    }
  }
  // #7601: required `workflows` ruleset rules with no run on HEAD.
  // A merge-queue absence (#7615) is reported by evaluateCiGate as ci_never_scheduled.
  for (const absence of options.requiredWorkflows?.absences ?? []) {
    if (absence.kind !== "merge_group_missing") {
      absentRequired.push(absence.label);
    }
  }

  // Operator --ci-ignore-check on every non-bot run is intentional, not weather.
  operatorIgnoredOnly =
    workflowCheckCount === 0 &&
    checkRuns.some((r) => ignoredSet.has(r.name) && !isBotReviewCheck(r.name));

  // #3167: no workflow CI check-runs at all (empty list or bots-only) → never scheduled.
  // When ruleset/BP names the absents, prefer ci_absent_required (#3234) over weather.
  // Distinct from "all remaining checks operator-ignored" (legacy ready).
  if (workflowCheckCount === 0 && !operatorIgnoredOnly && absentRequired.length === 0) {
    return {
      failures: [
        "Required CI workflow check-runs never scheduled (ci_never_scheduled): " +
          "no non-bot check-run for the current HEAD. " +
          "Do not multi-hour empty-commit thrash; emit BLOCKED after thrash caps (#3167).",
      ],
      summary: {
        ready_state: "ci_never_scheduled",
        checked_count: 0,
        ignored_checks: ignoredChecks,
        failed_required: [],
        pending_required: [],
        capacity_stalled_required: [],
        cancelled_required: [],
        absent_required: [],
        required_contexts: requiredContextLabels,
        conclusions,
      },
    };
  }

  const stallOpts: CapacityStallOptions = {
    budgetMs: options.capacityStallBudgetMs ?? DEFAULT_CAPACITY_STALL_MS,
    nowMs: options.nowMs,
  };
  const capacityStalledRequired = classifyCapacityStalledRequired(pendingProbes, stallOpts);

  const failures: string[] = [];
  let readyState: CiReadyState;
  // Blocking failures listed for merge-ready / clean-gate (not diagnostic-only cancels).
  let failedRequired: string[] = [];

  if (failedProduct.length > 0) {
    readyState = "ci_failures";
    failedRequired = [...failedProduct, ...cancelledRequired];
    failures.push(
      `Required CI check-runs failed (ci_failures): ${failedProduct.join(", ")}. ` +
        "Required checks fail closed by default (#2169 / #3167).",
    );
    if (absentRequired.length > 0) {
      failures.push(
        `Required status-check contexts absent on HEAD (ci_absent_required): ` +
          `${absentRequired.join(", ")}. ` +
          "Ruleset/branch-protection contexts with no check-run (path-filtered workflows) " +
          "fail closed (#3234).",
      );
    }
  } else if (pendingRequired.length > 0) {
    // Pending wins over cancelled siblings (failover may still be arming).
    const allPendingStalled =
      capacityStalledRequired.length > 0 && capacityStalledRequired.length === pendingProbes.length;
    if (allPendingStalled) {
      readyState = "runner_capacity_stall";
      failures.push(
        `Required CI check-runs capacity-stalled (runner_capacity_stall): ` +
          `${capacityStalledRequired.join(", ")}. ` +
          "Queued past the stall budget with no runner claimed (#2672). " +
          "Wait for auto-failover to the GH-hosted lane; do NOT use --skip-ci.",
      );
    } else {
      readyState = "not_ready_yet";
      failures.push(
        `Required CI check-runs still running (not-ready-yet): ${pendingRequired.join(", ")}. ` +
          "Wait for required checks to finish before merge.",
      );
    }
    if (absentRequired.length > 0) {
      failures.push(
        `Required status-check contexts absent on HEAD (ci_absent_required): ` +
          `${absentRequired.join(", ")}. ` +
          "Ruleset/branch-protection contexts with no check-run (path-filtered workflows) " +
          "fail closed (#3234).",
      );
    }
  } else if (cancelledRequired.length > 0) {
    // Cancelled suite jobs clear only when a NON-IGNORED AUTHORITATIVE aggregator
    // for that suite family is green (#3167 Greptile P1s):
    // - Unrelated greens (CodeQL, Socket) never clear
    // - Green primary/failover never clear a cancelled aggregator
    // - Operator-ignored aggregator never clears
    // - Green aggregator clears cancelled primary/failover (failover path done)
    // - Non-suite required cancellations always block (mixed cancel)
    // Strip trailing " (conclusion)" without nested-paren regex (CodeQL js/polynomial-redos).
    const stripConclusionParen = (label: string): string => {
      const open = label.lastIndexOf(" (");
      if (open < 0 || !label.endsWith(")")) {
        return label;
      }
      return label.slice(0, open);
    };

    const cancelledNonSuite = cancelledRequired.filter(
      (label) => suiteFamilyOf(stripConclusionParen(label)) === null,
    );
    const cancelledFamilies = new Set(
      cancelledRequired
        .map((label) => suiteFamilyOf(stripConclusionParen(label)))
        .filter((f): f is "typescript" | "go" => f !== null),
    );
    const greenAuthoritativeFamilies = new Set(
      conclusions
        .filter(
          (c) =>
            c.required &&
            !c.ignored &&
            c.status === "completed" &&
            AUTHORITATIVE_CLEAR_CONCLUSIONS.has(c.conclusion) &&
            isAuthoritativeSuiteAggregator(c.name),
        )
        .map((c) => suiteFamilyOf(c.name) as "typescript" | "go"),
    );
    const unclearedFamilies = [...cancelledFamilies].filter(
      (f) => !greenAuthoritativeFamilies.has(f),
    );

    if (unclearedFamilies.length > 0 || cancelledNonSuite.length > 0) {
      readyState = "ci_cancelled_no_failover";
      failedRequired = [...cancelledRequired];
      failures.push(
        `Required CI check-runs cancelled without failover (ci_cancelled_no_failover): ` +
          `${cancelledRequired.join(", ")}. ` +
          "Cancelled required check with no green non-ignored authoritative suite aggregator (#3167 / #3168). " +
          "Do not multi-hour re-push thrash; BLOCKED after thrash caps.",
      );
      if (absentRequired.length > 0) {
        failures.push(
          `Required status-check contexts absent on HEAD (ci_absent_required): ` +
            `${absentRequired.join(", ")}. ` +
            "Ruleset/branch-protection contexts with no check-run (path-filtered workflows) " +
            "fail closed (#3234).",
        );
      }
    } else if (absentRequired.length > 0) {
      readyState = "ci_absent_required";
      failures.push(
        `Required status-check contexts absent on HEAD (ci_absent_required): ` +
          `${absentRequired.join(", ")}. ` +
          "Ruleset/branch-protection contexts with no check-run (path-filtered workflows) " +
          "fail closed (#3234).",
      );
    } else {
      // Every cancelled suite family has a green non-ignored aggregator; no non-suite cancels.
      readyState = "ready";
    }
  } else if (absentRequired.length > 0) {
    readyState = "ci_absent_required";
    failures.push(
      `Required status-check contexts absent on HEAD (ci_absent_required): ` +
        `${absentRequired.join(", ")}. ` +
        "Ruleset/branch-protection contexts with no check-run (path-filtered workflows) " +
        "fail closed (#3234).",
    );
  } else {
    readyState = "ready";
  }

  return {
    failures,
    summary: {
      ready_state: readyState,
      checked_count: conclusions.filter((item) => item.required).length,
      ignored_checks: ignoredChecks,
      failed_required: failedRequired,
      pending_required: pendingRequired,
      capacity_stalled_required: capacityStalledRequired,
      cancelled_required: cancelledRequired,
      absent_required: absentRequired,
      required_contexts: requiredContextLabels,
      conclusions,
    },
  };
}
