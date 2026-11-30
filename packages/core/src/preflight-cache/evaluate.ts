/**
 * preflight-cache/evaluate.ts -- Detection-bound cache-freshness gate (#1127).
 *
 * TypeScript port of scripts/preflight_cache.py. Checks whether the triage
 * cache is fresh, missing (bootstrap state), or stale. Subscription-aware:
 * respects plan.policy.triageScope[] when present in PROJECT-DEFINITION.
 *
 * Exit codes (three-state, mirrors preflight_cache.py):
 *   0 -- cache fresh (or bootstrap state with --allow-missing-bootstrap)
 *   1 -- cache stale / blocking condition found
 *   2 -- config error (cache missing and --allow-missing-bootstrap not set)
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { DEFAULT_MAX_AGE_HOURS, ENV_MAX_AGE_HOURS } from "../cache/constants.js";
import { isTriageCacheEmpty, maybeAutoPopulateEmptyCache } from "../cache/empty-populate.js";
import {
  type CacheDriftProbeResult,
  probeCacheDrift,
  readOpenInventoryStamp,
} from "../cache/fetch.js";
import { resolveProjectDefinitionPath } from "../layout/resolve.js";
import { recoveryHintForStaleFailure } from "../session/cache-recovery.js";

export { recoveryHintForStaleFailure } from "../session/cache-recovery.js";

import { readPlanPolicy } from "../policy/plan-extensions.js";
import { latestDecisionForIssue as auditLatestDecisionForIssue } from "../triage/actions/candidates-log.js";
import { resolveCandidatesLogPath } from "../triage/cache-path.js";

// ---------------------------------------------------------------------------
// Public constants (mirror preflight_cache.py)
// ---------------------------------------------------------------------------

export const CACHE_DIR_NAME = ".deft-cache";
export const DEFAULT_SOURCE = "github-issue";
export const CANDIDATES_RELPATH = join("xbrief", ".triage-cache", "candidates.jsonl");
export { DEFAULT_MAX_AGE_HOURS, ENV_MAX_AGE_HOURS };
export const ENV_TRIAGE_REPO = "DEFT_TRIAGE_REPO";
/** Set by releaseSubprocessEnv() during task release Step 5 (#2386). */
export const ENV_RELEASE_PREFLIGHT = "DEFT_RELEASE_PREFLIGHT";
export const REQUIRED_DECISION = "accept";

const TRUTHY = new Set(["1", "true", "yes", "on"]);

function releasePreflightBypassActive(): boolean {
  const raw = process.env[ENV_RELEASE_PREFLIGHT] ?? "";
  return TRUTHY.has(raw.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GateResult {
  readonly code: number;
  readonly message: string;
}

export interface EvaluateOptions {
  source?: string;
  repo?: string | null;
  maxAgeHours?: number | null;
  forIssue?: number | null;
  allowStale?: boolean;
  allowMissingBootstrap?: boolean;
  /**
   * Skip the live GitHub drift probe only (#3507). Age staleness stays hard.
   * Explicit flag — never inferred from a missing `--for-issue`.
   * `--for-issue` (work selection) wins over this skip.
   */
  skipDriftProbe?: boolean;
  /** Injectable clock for tests. */
  nowFn?: () => Date;
  /** Injectable drift probe for tests. */
  probeDriftFn?: (repo: string, cacheRoot: string, source: string) => CacheDriftProbeResult | null;
  /** When true (default), empty cache triggers one GitHub fetch-all before failing (#2575). */
  autoPopulateEmpty?: boolean;
}

interface EvaluateContext {
  readonly afterEmptyPopulate: boolean;
}

// ---------------------------------------------------------------------------
// Repo discovery helpers
// ---------------------------------------------------------------------------

function inferRepoFromGit(projectRoot: string): string | null {
  try {
    const stdout = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return normaliseRepoUrl(stdout.trim());
  } catch {
    return null;
  }
}

export function normaliseRepoUrl(url: string): string | null {
  if (!url) return null;
  const cleaned = url
    .trim()
    .replace(/\/$/, "")
    .replace(/\.git$/, "");
  // Match `github.com` only as the HOST component of the remote URL: right
  // after an optional scheme and optional `user@`, and immediately followed by
  // `:` or `/`. A plain `includes("github.com")` would also accept spoofed
  // hosts like `github.com.evil.com` or `evil.com/github.com/...` (CodeQL
  // js/incomplete-url-substring-sanitization). Supports https/ssh/git schemes
  // and the scp-like `git@github.com:owner/repo` form.
  const match = cleaned.match(
    /^(?:(?:https?|ssh|git):\/\/)?(?:[^/@]+@)?github\.com[:/]+([^/]+)\/([^/]+)/i,
  );
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  if (owner && repo) {
    return `${owner}/${repo}`;
  }
  return null;
}

function scanCacheForSingleRepo(cacheRoot: string, source: string): string | null {
  const base = join(cacheRoot, source);
  if (!existsSync(base)) return null;
  const pairs: Array<[string, string]> = [];
  try {
    for (const ownerEntry of readdirSync(base)) {
      const ownerDir = join(base, ownerEntry);
      try {
        for (const repoEntry of readdirSync(ownerDir)) {
          const repoDir = join(ownerDir, repoEntry);
          if (statSync(repoDir).isDirectory()) {
            pairs.push([ownerEntry, repoEntry]);
          }
        }
      } catch {
        /* skip */
      }
    }
  } catch {
    return null;
  }
  if (pairs.length === 1 && pairs[0]) {
    return `${pairs[0][0]}/${pairs[0][1]}`;
  }
  return null;
}

function resolveRepo(
  projectRoot: string,
  cacheRoot: string,
  source: string,
  explicit: string | null | undefined,
): string | null {
  if (explicit) return explicit;
  const envRepo = (process.env[ENV_TRIAGE_REPO] ?? "").trim();
  if (envRepo) return envRepo;
  const git = inferRepoFromGit(projectRoot);
  if (git) return git;
  return scanCacheForSingleRepo(cacheRoot, source);
}

// ---------------------------------------------------------------------------
// Cache scanning helpers
// ---------------------------------------------------------------------------

function iterMetaPaths(cacheRoot: string, source: string, repo: string): string[] {
  if (!repo.includes("/")) return [];
  const [owner, name] = repo.split("/", 2) as [string, string];
  const repoDir = join(cacheRoot, source, owner, name);
  if (!existsSync(repoDir)) return [];
  const results: string[] = [];
  try {
    for (const entry of readdirSync(repoDir)) {
      const entryDir = join(repoDir, entry);
      const meta = join(entryDir, "meta.json");
      if (existsSync(meta)) {
        results.push(meta);
      }
    }
  } catch {
    /* skip */
  }
  return results;
}

function readMeta(metaPath: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(metaPath, "utf8");
    const data = JSON.parse(raw) as unknown;
    return data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function metaFetchedAt(metaPath: string): Date | null {
  const data = readMeta(metaPath);
  if (data === null) return null;
  const stamp = data.fetched_at ?? data.cached_at ?? data.updated_at;
  if (typeof stamp !== "string") return null;
  try {
    return new Date(stamp);
  } catch {
    return null;
  }
}

/**
 * #1991: report whether a cache entry's upstream issue is terminal-closed.
 *
 * Reads the sibling raw.json (the cached issue payload) and returns true only
 * when its `state` is positively "closed". Unknown / missing state returns
 * false so we never exclude an entry we are not sure about. Closed issues are
 * terminal: their `fetched_at` age is irrelevant to dispatch-queue freshness,
 * and `cache:fetch-all --force` (open-only enumeration) can never refresh them,
 * so the age gate must not wedge on them.
 */
function metaEntryIsTerminalClosed(metaPath: string): boolean {
  const rawPath = join(metaPath, "..", "raw.json");
  if (!existsSync(rawPath)) return false;
  try {
    const raw = JSON.parse(readFileSync(rawPath, "utf8")) as unknown;
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      const state = (raw as Record<string, unknown>).state;
      return typeof state === "string" && state.toLowerCase() === "closed";
    }
  } catch {
    /* unknown state -> keep in scope */
  }
  return false;
}

// ---------------------------------------------------------------------------
// Subscription-aware scope filtering
// ---------------------------------------------------------------------------

interface ScopeRule {
  readonly label?: string;
  readonly labelPrefix?: string;
  readonly repo?: string;
  readonly repoPattern?: string;
}

function loadScopeRules(projectRoot: string): ScopeRule[] | null {
  const defPath = resolveProjectDefinitionPath(projectRoot);
  if (!existsSync(defPath)) return null;
  try {
    const data = JSON.parse(readFileSync(defPath, "utf8")) as unknown;
    if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
    const plan = (data as Record<string, unknown>).plan;
    if (plan === null || typeof plan !== "object" || Array.isArray(plan)) return null;
    const policy = readPlanPolicy(plan);
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) return null;
    const scope = (policy as Record<string, unknown>).triageScope;
    if (!Array.isArray(scope)) return null;
    return scope as ScopeRule[];
  } catch {
    return null;
  }
}

function issueMatchesScope(rules: ScopeRule[], rawIssue: Record<string, unknown>): boolean {
  if (rules.length === 0) return true;
  // A rule matches if any condition in that rule matches the issue.
  for (const rule of rules) {
    if (ruleMatchesIssue(rule, rawIssue)) return true;
  }
  return false;
}

function ruleMatchesIssue(rule: ScopeRule, rawIssue: Record<string, unknown>): boolean {
  const labels = (rawIssue.labels as Array<Record<string, unknown>> | undefined) ?? [];
  const labelNames = labels
    .map((l) => (typeof l === "object" && l !== null ? String(l.name ?? "") : ""))
    .filter(Boolean);

  if (rule.label !== undefined) {
    if (!labelNames.includes(rule.label)) return false;
  }
  if (rule.labelPrefix !== undefined) {
    if (!labelNames.some((l) => l.startsWith(rule.labelPrefix ?? ""))) return false;
  }
  if (rule.repo !== undefined) {
    const issueRepo = String(
      (rawIssue.repository as Record<string, unknown> | undefined)?.full_name ?? "",
    );
    if (issueRepo !== rule.repo) return false;
  }
  if (rule.repoPattern !== undefined) {
    const issueRepo = String(
      (rawIssue.repository as Record<string, unknown> | undefined)?.full_name ?? "",
    );
    try {
      if (!new RegExp(rule.repoPattern).test(issueRepo)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Candidates log helpers
// ---------------------------------------------------------------------------

function candidatesLogState(candidatesPath: string): "absent" | "empty" | "populated" {
  if (!existsSync(candidatesPath)) return "absent";
  try {
    const stat = statSync(candidatesPath);
    if (stat.size === 0) return "empty";
    const text = readFileSync(candidatesPath, "utf8");
    for (const line of text.split("\n")) {
      if (line.trim().length > 0) return "populated";
    }
    return "empty";
  } catch {
    return "absent";
  }
}

// ---------------------------------------------------------------------------
// Main evaluate function
// ---------------------------------------------------------------------------

const REMEDIATION_NO_CACHE = ["  Recovery: run `deft triage:bootstrap` to seed the cache."].join(
  "\n",
);

function formatDriftFailure(repo: string, drift: CacheDriftProbeResult): GateResult {
  const parts: string[] = [];
  if (drift.stateDriftNumbers.length > 0) {
    parts.push(`${drift.stateDriftNumbers.length} cached-open issue(s) absent from live open set`);
  }
  if (drift.contentDriftNumbers.length > 0) {
    parts.push(
      `${drift.contentDriftNumbers.length} TTL-fresh issue(s) with upstream content drift`,
    );
  }
  return {
    code: 1,
    message: [
      `❌ deft cache-fresh: stale-by-drift -- ${parts.join("; ")} (${repo}).`,
      recoveryHintForStaleFailure({ ageStale: false, driftDetected: true }, repo),
    ].join("\n"),
  };
}

function runDriftProbe(
  resolvedRepo: string,
  cacheRoot: string,
  source: string,
  options: EvaluateOptions,
): CacheDriftProbeResult | null {
  try {
    if (options.probeDriftFn) {
      return options.probeDriftFn(resolvedRepo, cacheRoot, source);
    }
    return probeCacheDrift({ repo: resolvedRepo, source, cacheRoot });
  } catch {
    // Deliberate fail-open (#3738 / #3422): a thrown probe (429 after retry,
    // 502/503, DNS, auth) returns null; evaluate treats null as pass.
    // Work-selection / session:start still inherit this. The write path no
    // longer executes cache_fresh, so this is not a write-authorization bypass.
    // Do not silently convert to fail-closed without revisiting #3422 (local
    // work MAY continue when it does not need the forge).
    return null;
  }
}

/**
 * Drift skip is an explicit `--skip-drift-probe` request (#3507).
 * Presence of `--for-issue` is work selection and re-arms the probe.
 * Absence of `--for-issue` is not a skip signal.
 */
export function shouldSkipDriftProbe(options: EvaluateOptions): boolean {
  if (options.forIssue !== undefined && options.forIssue !== null) return false;
  return options.skipDriftProbe === true;
}

const REMEDIATION_NO_CANDIDATES = [
  "  Recovery: run `deft triage:bootstrap` to initialise the triage log.",
].join("\n");

/**
 * Evaluate cache freshness for the given project root.
 *
 * Faithful port of scripts/preflight_cache.py::evaluate().
 * #3286 note: deposit-sha orientation no-ops live in session orientation
 * composition (age-gated), not here — triage cache freshness is age/drift based
 * and must not short-circuit solely on payload/templates/engine fingerprints.
 */
export function evaluate(projectRoot: string, options: EvaluateOptions = {}): GateResult {
  return evaluateWithContext(projectRoot, options, { afterEmptyPopulate: false });
}

function evaluateWithContext(
  projectRoot: string,
  options: EvaluateOptions,
  ctx: EvaluateContext,
): GateResult {
  const allowMissingBootstrap = options.allowMissingBootstrap ?? false;
  const autoPopulateEmpty = options.autoPopulateEmpty !== false;

  if (
    !allowMissingBootstrap &&
    autoPopulateEmpty &&
    !ctx.afterEmptyPopulate &&
    isTriageCacheEmpty(projectRoot)
  ) {
    const populated = maybeAutoPopulateEmptyCache(projectRoot, { repo: options.repo ?? null });
    if (populated.populated) {
      return evaluateWithContext(projectRoot, options, { afterEmptyPopulate: true });
    }
  }

  const source = options.source ?? DEFAULT_SOURCE;
  const allowStale = options.allowStale ?? false;
  const releasePreflightStaleBypass = releasePreflightBypassActive();
  const nowFn = options.nowFn ?? (() => new Date());

  const envMaxAge = process.env[ENV_MAX_AGE_HOURS];
  const envMaxAgeParsed = envMaxAge !== undefined ? Number.parseInt(envMaxAge, 10) : null;
  const maxAgeHours =
    options.maxAgeHours ??
    (envMaxAgeParsed !== null && !Number.isNaN(envMaxAgeParsed) ? envMaxAgeParsed : null) ??
    DEFAULT_MAX_AGE_HOURS;

  const cacheRoot = join(projectRoot, CACHE_DIR_NAME);
  // Layout-aware (#2109 part 2a): resolve under xbrief/.eval when migrated.
  const candidatesPath = resolveCandidatesLogPath(projectRoot);

  // Step 1: Resolve repo slug
  const resolvedRepo = resolveRepo(projectRoot, cacheRoot, source, options.repo ?? null);

  // Step 2: Check cache dir exists
  const sourceDirExists = existsSync(join(cacheRoot, source));
  if (!sourceDirExists) {
    if (allowMissingBootstrap) {
      return {
        code: 0,
        message: `✓ deft cache-fresh: no cache found (bootstrap state) -- treating as fresh.`,
      };
    }
    return {
      code: 2,
      message: [
        `❌ deft cache-fresh: .deft-cache/${source}/ not found at ${projectRoot}.`,
        REMEDIATION_NO_CACHE,
      ].join("\n"),
    };
  }

  // Step 3: Check candidates log
  const candState = candidatesLogState(candidatesPath);
  if (candState === "absent") {
    if (allowMissingBootstrap) {
      return {
        code: 0,
        message: `✓ deft cache-fresh: candidates log missing (bootstrap state) -- treating as fresh.`,
      };
    }
    return {
      code: 2,
      message: [
        `❌ deft cache-fresh: ${candidatesPath} not found.`,
        REMEDIATION_NO_CANDIDATES,
      ].join("\n"),
    };
  }

  // Step 4: Collect meta paths (optionally filtered by scope)
  const scopeRules = loadScopeRules(projectRoot);
  const allMetaPaths = resolvedRepo !== null ? iterMetaPaths(cacheRoot, source, resolvedRepo) : [];

  const scopedMetaPaths =
    scopeRules !== null && scopeRules.length > 0
      ? allMetaPaths.filter((p) => {
          const rawPath = join(p, "..", "raw.json");
          if (!existsSync(rawPath)) return false;
          try {
            const raw = JSON.parse(readFileSync(rawPath, "utf8")) as unknown;
            if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
              return issueMatchesScope(scopeRules, raw as Record<string, unknown>);
            }
          } catch {
            /* skip */
          }
          return false;
        })
      : allMetaPaths;

  // Detect backfill-only (cache has entries but none match scope, audit log populated)
  const backfillOnly =
    scopeRules !== null &&
    scopeRules.length > 0 &&
    allMetaPaths.length > 0 &&
    scopedMetaPaths.length === 0 &&
    candState === "populated";

  // Step 5: Oldest in-scope entry age + drift probe (#1886).
  // #1991: judge age over OPEN entries only. Terminal-closed entries are
  // excluded because `cache:fetch-all --force` (open-only enumeration) can never
  // refresh their `fetched_at`, so including them would let a stale closed entry
  // wedge the gate with no working recovery command.
  const rawCandidatePaths = scopedMetaPaths.length > 0 ? scopedMetaPaths : allMetaPaths;
  const ageCandidatePaths = rawCandidatePaths.filter((p) => !metaEntryIsTerminalClosed(p));

  let minFetchedAt: Date | null = null;
  let minMetaPath: string | null = null;

  for (const p of ageCandidatePaths) {
    const ts = metaFetchedAt(p);
    if (ts !== null && (minFetchedAt === null || ts < minFetchedAt)) {
      minFetchedAt = ts;
      minMetaPath = p;
    }
  }

  // #2826: empty open inventory with a successful fetch stamp is fresh — not
  // the never-fetched case that yields minFetchedAt=null / Infinity age.
  if (minFetchedAt === null && rawCandidatePaths.length === 0 && resolvedRepo !== null) {
    const stamp = readOpenInventoryStamp(cacheRoot, source, resolvedRepo);
    if (stamp !== null) {
      const parsed = new Date(stamp.fetched_at);
      if (!Number.isNaN(parsed.getTime())) {
        minFetchedAt = parsed;
      }
    }
  }

  const now = nowFn();
  const ageMs = minFetchedAt !== null ? now.getTime() - minFetchedAt.getTime() : Infinity;
  const ageH = ageMs / (1000 * 3600);
  // When every candidate is terminal-closed (non-empty input, no open entry to
  // judge) there is nothing open whose age can be stale -> fresh. The truly
  // empty-cache case (no entries at all) preserves its prior staleness result.
  const allCandidatesClosed = minFetchedAt === null && rawCandidatePaths.length > 0;
  const stale = allCandidatesClosed ? false : ageH > maxAgeHours;

  // Step 5b: --allow-stale bypass (or release Step-5 age bypass only, #2386)
  if (stale && (allowStale || releasePreflightStaleBypass)) {
    const bypassReason = options.allowStale
      ? "--allow-stale is set"
      : `${ENV_RELEASE_PREFLIGHT} is set (release pre-flight)`;
    const warning = [
      `⚠ deft cache-fresh: cache is ${ageH.toFixed(1)}h old (max-age=${maxAgeHours}h) but`,
      `  ${bypassReason} -- proceeding with audit-trail warning.`,
    ].join("\n");
    if (options.forIssue !== undefined && options.forIssue !== null) {
      const forResult = evaluateForIssue(
        resolvedRepo,
        options.forIssue,
        candidatesPath,
        cacheRoot,
        source,
        scopeRules,
        projectRoot,
      );
      if (forResult.code !== 0) return forResult;
    }
    return { code: 0, message: warning };
  }

  if (stale) {
    const display = minMetaPath !== null ? relative(projectRoot, minMetaPath) : "?";
    return {
      code: 1,
      message: [
        `❌ deft cache-fresh: cache is ${ageH.toFixed(1)}h old (max-age=${maxAgeHours}h); oldest in-scope entry ${display}.`,
        recoveryHintForStaleFailure({ ageStale: true, driftDetected: false }, resolvedRepo, {
          windowDiffers:
            maxAgeHours !==
            (envMaxAgeParsed !== null && !Number.isNaN(envMaxAgeParsed)
              ? envMaxAgeParsed
              : DEFAULT_MAX_AGE_HOURS),
        }),
      ].join("\n"),
    };
  }

  const skipDrift = shouldSkipDriftProbe(options);
  if (resolvedRepo !== null && !allowStale && !skipDrift) {
    const drift = runDriftProbe(resolvedRepo, cacheRoot, source, options);
    if (
      drift !== null &&
      (drift.stateDriftNumbers.length > 0 || drift.contentDriftNumbers.length > 0)
    ) {
      return formatDriftFailure(resolvedRepo, drift);
    }
  }

  // Step 6: --for-issue
  if (options.forIssue !== undefined && options.forIssue !== null) {
    const forResult = evaluateForIssue(
      resolvedRepo,
      options.forIssue,
      candidatesPath,
      cacheRoot,
      source,
      scopeRules,
      projectRoot,
    );
    if (forResult.code !== 0) return forResult;
  }

  // Build OK message
  const auditState = candState;
  let statePhrase: string;
  let inScopeCount: number;

  if (backfillOnly) {
    statePhrase =
      "backfill-only cache (no entries match plan.policy.triageScope[]; audit log populated)";
    inScopeCount = 0;
  } else if (auditState === "empty") {
    statePhrase = "fresh bootstrap, no triage actions yet";
    inScopeCount = scopedMetaPaths.length;
  } else {
    statePhrase = "actively triaging";
    inScopeCount = scopedMetaPaths.length;
  }

  const repoLabel = resolvedRepo ?? "unknown-repo";
  let msg = `✓ deft cache-fresh: ${repoLabel} -- ${inScopeCount} entry/ies in scope; oldest fetched ${ageH.toFixed(1)}h ago (max-age=${maxAgeHours}h); ${statePhrase}.`;
  if (options.forIssue !== undefined && options.forIssue !== null) {
    msg += ` Issue #${options.forIssue} latest decision = accept; in subscription scope.`;
  }
  if (skipDrift) {
    msg += " Drift probe skipped (no work selection).";
  }
  return { code: 0, message: msg };
}

function evaluateForIssue(
  repo: string | null,
  issueNumber: number,
  candidatesPath: string,
  cacheRoot: string,
  source: string,
  scopeRules: ScopeRule[] | null,
  _projectRoot: string,
): GateResult {
  if (repo === null) {
    return {
      code: 1,
      message: `❌ deft cache-fresh: cannot verify issue #${issueNumber} -- repo not resolved.`,
    };
  }

  // Scope check
  if (scopeRules !== null && scopeRules.length > 0) {
    const [owner, name] = repo.split("/", 2) as [string, string];
    const rawPath = join(cacheRoot, source, owner, name, String(issueNumber), "raw.json");
    if (existsSync(rawPath)) {
      try {
        const raw = JSON.parse(readFileSync(rawPath, "utf8")) as unknown;
        if (
          raw !== null &&
          typeof raw === "object" &&
          !Array.isArray(raw) &&
          !issueMatchesScope(scopeRules, raw as Record<string, unknown>)
        ) {
          return {
            code: 1,
            message: [
              `❌ deft cache-fresh: issue #${issueNumber} is OUTSIDE the active plan.policy.triageScope[] subscription.`,
              `  Recovery: widen the subscription (see \`deft triage:scope --list\`) or open it via`,
              `  \`deft triage:accept -- --repo ${repo} --issue ${issueNumber}\` after confirming the scope rule covers it.`,
            ].join("\n"),
          };
        }
      } catch {
        /* proceed */
      }
    }
  }

  // Latest-decision check — shared audit-log reader (#1887 / candidates-log.ts)
  const latest = auditLatestDecisionForIssue(issueNumber, repo, candidatesPath);

  if (latest === null) {
    return {
      code: 1,
      message: [
        `❌ deft cache-fresh: issue #${issueNumber} has no triage decision in ${candidatesPath}.`,
        `  Recovery: \`deft triage:accept -- --repo ${repo} --issue ${issueNumber}\` before dispatching an implementation agent.`,
      ].join("\n"),
    };
  }

  if (latest.decision !== REQUIRED_DECISION) {
    return {
      code: 1,
      message: [
        `❌ deft cache-fresh: issue #${issueNumber} latest decision is '${latest.decision}', not '${REQUIRED_DECISION}' -- dispatch refused.`,
        `  Recovery: re-evaluate via \`deft triage:status -- --repo ${repo} --issue ${issueNumber}\` and run \`deft triage:accept\` once the item is ready, or pick a different issue.`,
      ].join("\n"),
    };
  }

  return { code: 0, message: `✓ issue #${issueNumber} cleared (decision=accept).` };
}
