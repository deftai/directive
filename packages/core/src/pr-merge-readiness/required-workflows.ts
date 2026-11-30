/**
 * Required-workflow ruleset detection (#7601). Read-only, REST only.
 *
 * An active branch rule of type `workflows` requires a named workflow to run on
 * the PR. GitHub blocks the merge when that workflow never ran on the head SHA
 * (the PR predates the rule, or the workflow has no `merge_group` trigger).
 * `rules/branches` lists those rules; `actions/runs?head_sha=` shows whether the
 * workflow ran. A missing run is reported as an absent required context.
 */
import type { RunGhFn } from "./types.js";

export interface RequiredWorkflowRule {
  /** Workflow file path from the rule, for example `.github/workflows/x.yml`. */
  readonly path: string;
  readonly rulesetId: number | null;
}

export interface RequiredWorkflowAbsence {
  /** Absent-required label naming the workflow path and ruleset. */
  readonly label: string;
  /** Remediation text for the failure line. */
  readonly remediation: string;
}

export interface RequiredWorkflowsResult {
  readonly absences: readonly RequiredWorkflowAbsence[];
  /** Non-empty when the inventory could not be read; callers treat it as not ready. */
  readonly unknown: string;
}

export const REQUIRED_WORKFLOW_REMEDIATION =
  "Push a new commit to trigger it if this PR predates the ruleset. " +
  "If the PR is in a merge queue, the workflow needs a merge_group trigger.";

const NONE: RequiredWorkflowsResult = { absences: [], unknown: "" };

/** Extract `workflows` rules from a `GET repos/{r}/rules/branches/{b}` payload. */
export function workflowsFromBranchRules(payload: unknown): RequiredWorkflowRule[] {
  if (!Array.isArray(payload)) {
    return [];
  }
  const out: RequiredWorkflowRule[] = [];
  for (const rule of payload) {
    if (rule === null || typeof rule !== "object" || Array.isArray(rule)) {
      continue;
    }
    const r = rule as Record<string, unknown>;
    if (r.type !== "workflows") {
      continue;
    }
    const params = r.parameters;
    if (params === null || typeof params !== "object" || Array.isArray(params)) {
      continue;
    }
    const list = (params as Record<string, unknown>).workflows;
    if (!Array.isArray(list)) {
      continue;
    }
    const rulesetId = typeof r.ruleset_id === "number" ? r.ruleset_id : null;
    for (const entry of list) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        continue;
      }
      const path = (entry as Record<string, unknown>).path;
      if (typeof path === "string" && path.length > 0) {
        out.push({ path, rulesetId });
      }
    }
  }
  return out;
}

/** Run `path` values from `actions/runs` for a head SHA. */
export function runPathsFromRunsPayload(payload: unknown): string[] | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const runs = (payload as Record<string, unknown>).workflow_runs;
  if (!Array.isArray(runs)) {
    return null;
  }
  const paths: string[] = [];
  for (const run of runs) {
    if (run !== null && typeof run === "object" && !Array.isArray(run)) {
      const path = (run as Record<string, unknown>).path;
      if (typeof path === "string") {
        paths.push(path);
      }
    }
  }
  return paths;
}

/**
 * Exact workflow-file match: a run path is `<file>` or `<owner>/<repo>/<file>`,
 * optionally suffixed with `@<ref>`. A longer sibling name never matches.
 */
export function runPathMatchesWorkflow(runPath: string, workflowPath: string): boolean {
  const at = runPath.indexOf("@");
  const file = at < 0 ? runPath : runPath.slice(0, at);
  return file === workflowPath || file.endsWith(`/${workflowPath}`);
}

function ruleLabel(rule: RequiredWorkflowRule): string {
  const ruleset = rule.rulesetId === null ? "" : ` (ruleset ${rule.rulesetId})`;
  return `workflow ${rule.path}${ruleset}`;
}

function unknownResult(why: string): RequiredWorkflowsResult {
  return { absences: [], unknown: why };
}

/**
 * Compare required workflows against the runs on the head SHA.
 * A 404 on the rules endpoint means no rules. Any other read failure is
 * `unknown` (not ready), never a silent pass.
 */
export function fetchRequiredWorkflowAbsences(
  repo: string,
  branch: string,
  headSha: string,
  runGh: RunGhFn,
): RequiredWorkflowsResult {
  const rulesRc = runGh([
    "gh",
    "api",
    `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`,
  ]);
  if (rulesRc.returncode !== 0) {
    const err = rulesRc.stderr.trim();
    if (/404|Not Found/i.test(err)) {
      return NONE;
    }
    return unknownResult(`rules/branches: ${err || `exit ${rulesRc.returncode}`}`);
  }
  let rules: RequiredWorkflowRule[];
  try {
    rules = workflowsFromBranchRules(JSON.parse(rulesRc.stdout) as unknown);
  } catch (exc: unknown) {
    const message = exc instanceof Error ? exc.message : String(exc);
    return unknownResult(`rules/branches parse: ${message}`);
  }
  if (rules.length === 0) {
    return NONE;
  }

  // Read every page of runs for the head SHA: stop when a page is empty or the
  // reported total is reached, so a required workflow on a later page is seen.
  const runPaths: string[] = [];
  let page = 1;
  for (;;) {
    const runsRc = runGh([
      "gh",
      "api",
      `repos/${repo}/actions/runs?head_sha=${headSha}&per_page=100&page=${page}`,
    ]);
    if (runsRc.returncode !== 0) {
      const err = runsRc.stderr.trim();
      return unknownResult(`actions/runs: ${err || `exit ${runsRc.returncode}`}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(runsRc.stdout) as unknown;
    } catch (exc: unknown) {
      const message = exc instanceof Error ? exc.message : String(exc);
      return unknownResult(`actions/runs parse: ${message}`);
    }
    const pagePaths = runPathsFromRunsPayload(parsed);
    if (pagePaths === null) {
      return unknownResult("actions/runs: unexpected payload shape");
    }
    runPaths.push(...pagePaths);
    const total = (parsed as Record<string, unknown>).total_count;
    if (pagePaths.length === 0 || typeof total !== "number" || runPaths.length >= total) {
      break;
    }
    page += 1;
  }

  const absences: RequiredWorkflowAbsence[] = [];
  for (const rule of rules) {
    if (!runPaths.some((path) => runPathMatchesWorkflow(path, rule.path))) {
      absences.push({ label: ruleLabel(rule), remediation: REQUIRED_WORKFLOW_REMEDIATION });
    }
  }
  return { absences, unknown: "" };
}
