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
  /** Repository holding the workflow file, when the rule names it (#7615). */
  readonly repositoryId?: number;
  /** Ref of the workflow file, when the rule names it (#7615). */
  readonly ref?: string;
}

export interface RequiredWorkflowAbsence {
  /** Absent-required label naming the workflow path and ruleset. */
  readonly label: string;
  /** Remediation text for the failure line. */
  readonly remediation: string;
  /**
   * Set only for a queued PR whose required workflow has no run on the
   * merge-group head (#7615); the CI gate reports it as `ci_never_scheduled`.
   */
  readonly kind?: "merge_group_missing";
}

export interface RequiredWorkflowsResult {
  readonly absences: readonly RequiredWorkflowAbsence[];
  /** Non-empty when the inventory could not be read; callers treat it as not ready. */
  readonly unknown: string;
}

export const REQUIRED_WORKFLOW_REMEDIATION =
  "Push a new commit to trigger it if this PR predates the ruleset. " +
  "If the PR is in a merge queue, the workflow needs a merge_group trigger.";

/** Remediation for a queued PR whose required workflow cannot run on the merge-group head (#7615). */
export const MERGE_GROUP_REMEDIATION =
  "The workflow has no run on the merge-group head: it lacks a merge_group trigger. " +
  "Add a merge_group trigger to the workflow, or exclude this repository from the ruleset.";

/**
 * Queued PR, required workflow not yet run on the merge-group head, and the
 * workflow does have (or may have) a merge_group trigger: keep waiting (#7615).
 */
export const MERGE_GROUP_PENDING_REMEDIATION =
  "The PR is queued and the required workflow has no run on the merge-group head yet. " +
  "Wait for it to start. If it never does, check that the workflow has a merge_group trigger.";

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
      const e = entry as Record<string, unknown>;
      const path = e.path;
      if (typeof path === "string" && path.length > 0) {
        out.push({
          path,
          rulesetId,
          ...(typeof e.repository_id === "number" ? { repositoryId: e.repository_id } : {}),
          ...(typeof e.ref === "string" ? { ref: e.ref } : {}),
        });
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
  prNumber?: number | null,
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

  // #7615: a queued PR is judged on its merge-group head, where the workflow
  // needs a `merge_group` trigger. The queue branch is read over REST.
  let runSha = headSha;
  let queued = false;
  if (prNumber !== null && prNumber !== undefined) {
    const queue = findMergeGroupSha(repo, branch, prNumber, runGh);
    if (typeof queue !== "string" && queue !== null) {
      return queue;
    }
    if (typeof queue === "string") {
      runSha = queue;
      queued = true;
    }
  }

  const fetched = fetchRunPaths(repo, runSha, runGh);
  if ("unknown" in fetched) {
    return fetched;
  }
  const absences: RequiredWorkflowAbsence[] = [];
  for (const rule of rules) {
    if (!fetched.paths.some((path) => runPathMatchesWorkflow(path, rule.path))) {
      if (!queued) {
        absences.push({ label: ruleLabel(rule), remediation: REQUIRED_WORKFLOW_REMEDIATION });
      } else if (workflowLacksMergeGroupTrigger(repo, rule, runGh)) {
        absences.push({
          label: ruleLabel(rule),
          remediation: MERGE_GROUP_REMEDIATION,
          kind: "merge_group_missing",
        });
      } else {
        // The trigger is present or unreadable: the run may only be slow to
        // start, so stay not-ready (ci_absent_required) instead of a terminal state.
        absences.push({ label: ruleLabel(rule), remediation: MERGE_GROUP_PENDING_REMEDIATION });
      }
    }
  }
  return { absences, unknown: "" };
}

/**
 * True only when the required workflow file was read (REST `repositories/{id}/contents`)
 * and holds no `merge_group` trigger. An unreadable file or a rule that does not
 * name its repository is not proof, so it returns false (#7615).
 */
function workflowLacksMergeGroupTrigger(
  repo: string,
  rule: RequiredWorkflowRule,
  runGh: RunGhFn,
): boolean {
  if (rule.repositoryId === undefined) {
    return false;
  }
  const refQuery = rule.ref === undefined ? "" : `?ref=${encodeURIComponent(rule.ref)}`;
  const rc = runGh([
    "gh",
    "api",
    `repositories/${rule.repositoryId}/contents/${rule.path}${refQuery}`,
  ]);
  if (rc.returncode !== 0) {
    return false;
  }
  try {
    const parsed = JSON.parse(rc.stdout) as Record<string, unknown>;
    if (typeof parsed.content !== "string" || parsed.encoding !== "base64") {
      return false;
    }
    const text = Buffer.from(parsed.content, "base64").toString("utf8");
    return !/\bmerge_group\b/.test(text);
  } catch {
    return false;
  }
}

/**
 * Merge-group head SHA for a queued PR: the `gh-readonly-queue/<base>/pr-<N>-<sha>`
 * branch (REST `git/matching-refs`). Returns the sha when queued, null when the PR
 * is not queued, or an unknown result when the read fails (not ready, not silent).
 */
function findMergeGroupSha(
  repo: string,
  branch: string,
  prNumber: number,
  runGh: RunGhFn,
): string | RequiredWorkflowsResult | null {
  const prefix = `gh-readonly-queue/${branch}/pr-${prNumber}-`;
  const rc = runGh(["gh", "api", `repos/${repo}/git/matching-refs/heads/${prefix}`]);
  if (rc.returncode !== 0) {
    const err = rc.stderr.trim();
    if (/404|Not Found/i.test(err)) {
      return null;
    }
    return unknownResult(`git/matching-refs: ${err || `exit ${rc.returncode}`}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rc.stdout) as unknown;
  } catch (exc: unknown) {
    const message = exc instanceof Error ? exc.message : String(exc);
    return unknownResult(`git/matching-refs parse: ${message}`);
  }
  if (!Array.isArray(parsed)) {
    return unknownResult("git/matching-refs: unexpected payload shape");
  }
  for (const entry of parsed) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const ref = (entry as Record<string, unknown>).ref;
    const object = (entry as Record<string, unknown>).object;
    const sha =
      object !== null && typeof object === "object" && !Array.isArray(object)
        ? (object as Record<string, unknown>).sha
        : undefined;
    if (
      typeof ref === "string" &&
      ref.startsWith(`refs/heads/${prefix}`) &&
      typeof sha === "string"
    ) {
      return sha;
    }
  }
  return null;
}

/**
 * Read every page of runs for a SHA: stop when a page is empty or the reported
 * total is reached, so a required workflow on a later page is seen.
 */
function fetchRunPaths(
  repo: string,
  sha: string,
  runGh: RunGhFn,
): { readonly paths: string[] } | RequiredWorkflowsResult {
  const runPaths: string[] = [];
  let page = 1;
  for (;;) {
    const runsRc = runGh([
      "gh",
      "api",
      `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100&page=${page}`,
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
  return { paths: runPaths };
}
