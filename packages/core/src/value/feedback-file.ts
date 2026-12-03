import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { isFrameworkRepoRoot } from "../check/orchestrator.js";
import { policyColonInvocation } from "../policy/policy-invocation.js";
import { isValueFeedbackPathAllowed, resolveValueFeedback } from "../policy/value-feedback.js";
import {
  GhRestError,
  type GhRestSeams,
  REST_MAX_PER_PAGE,
  REST_PAGINATION_MAX_PAGES,
  REST_SHARED_ROW_BUDGET,
  restCreateIssue,
  restIssueListOpenInventory,
  restPostComment,
  runGhApi,
  splitRepo,
} from "../scm/gh-rest.js";
import { resolveProjectRoot } from "../scope/project-context.js";
import {
  type AdvisorySearchResult,
  type AdvisorySearchStatus,
  type DedupeMode,
  type DuplicateCandidate,
  type ExpansiveCoverageAccounting,
  formatAdvisorySearchSection,
  runDefaultAdvisorySearch,
  runExpansiveFeedbackDedup,
} from "./feedback-file-dedupe.js";

export const DEFAULT_UPSTREAM_REPO = "deftai/directive";
export const FRAMEWORK_GAP_TITLE_PREFIX = "[framework-gap]";
/** Sole sanctioned title classification (#3713). Does not write `adoption-blocker`. */
export const ADOPTION_BLOCKER_TITLE_TOKEN = "BLOCKER";
/** Retained closed-issue count window for feedback:file dedup (#5099 Prefer-A Recut-2). */
export const FEEDBACK_CLOSED_DEDUP_WINDOW = Number.parseInt("500", 10);

const FRAMEWORK_GAP_PREFIX_RE = /^\[framework-gap\]\s*/i;
const BLOCKER_TITLE_TOKEN_RE = /^BLOCKER\b[:\s-]*/i;

/** Strip source prefix and the optional BLOCKER token so marked/unmarked titles dedup. */
export function stripTitleClassificationTokens(title: string): string {
  let rest = title.trim();
  let previous = "";
  while (rest !== previous) {
    previous = rest;
    rest = rest.replace(FRAMEWORK_GAP_PREFIX_RE, "").trim();
    rest = rest.replace(BLOCKER_TITLE_TOKEN_RE, "").trim();
  }
  return rest;
}

export type FeedbackFileOutcome =
  | "draft"
  | "filed"
  | "commented-open-duplicate"
  | "skipped-maintainer"
  | "blocked-policy"
  | "blocked-closed-duplicate"
  | "blocked-no-confirm"
  | "error-bad-args"
  | "error-config"
  | "error-network";

export type OnClosedDisposition = "comment" | "create-anyway";

export interface FeedbackGapInput {
  readonly summary: string;
  readonly context?: string;
  readonly expected?: string;
  readonly actual?: string;
  readonly sessionNotes?: string;
  /** Consumer hard-stop judgment. Advisory title token only — never applies a label. */
  readonly adoptionBlocker?: boolean;
  readonly flowAndVersion?: string;
  readonly alternatives?: string;
  readonly recoveryCost?: string;
}

export interface FeedbackFileOptions extends FeedbackGapInput {
  readonly projectRoot?: string | null;
  readonly repo?: string;
  readonly confirm?: boolean;
  readonly dryRun?: boolean;
  readonly json?: boolean;
  readonly onClosed?: OnClosedDisposition;
  /** Test/builder override for closed retained-issue window (default FEEDBACK_CLOSED_DEDUP_WINDOW). */
  readonly closedWindow?: number;
  /** Test/builder override for closed-walk raw-row budget (default REST_SHARED_ROW_BUDGET). */
  readonly closedRowBudget?: number;
  /** Opt-in expansive full-content compare over paginated repository issues (#5982). */
  readonly expansive?: boolean;
  /** Test/builder override for expansive max pages (default FEEDBACK_EXPANSIVE_MAX_PAGES). */
  readonly expansiveMaxPages?: number;
  /** Test/builder override for expansive raw-row budget (default FEEDBACK_EXPANSIVE_RAW_ROW_BUDGET). */
  readonly expansiveRowBudget?: number;
  readonly seams?: GhRestSeams;
}

export interface FeedbackFileResult {
  readonly outcome: FeedbackFileOutcome;
  readonly exitCode: 0 | 1 | 2;
  readonly title: string;
  readonly body: string;
  readonly repo: string;
  readonly issueUrl?: string | null;
  readonly commentUrl?: string | null;
  readonly duplicateUrl?: string | null;
  readonly dedupeMode?: DedupeMode;
  readonly searchStatus?: AdvisorySearchStatus;
  readonly searchQuery?: string | null;
  readonly advisoryCandidates?: readonly DuplicateCandidate[];
  readonly expansiveCoverage?: ExpansiveCoverageAccounting;
  readonly message: string;
}

export type ClosedIssueWalkOutcome = "window-exhausted" | "list-exhausted" | "cap" | "error";

export interface ClosedIssueWalkResult {
  readonly outcome: ClosedIssueWalkOutcome;
  /** Retained closed issues examined (pull rows excluded). */
  readonly inspectedIssueCount: number;
  readonly rawRows: number;
  readonly match: DuplicateMatch | null;
  readonly malformedMatch: boolean;
  readonly errorMessage?: string;
}

export interface RestClosedIssueWalkOptions {
  readonly window?: number;
  readonly perPage?: number;
  readonly remainingBudget?: number;
}

function sanitizeOneLine(value: string): string {
  return value.replace(/\r?\n/g, " ").trim();
}

/**
 * Fence free-text so line-leading `#` / `---` cannot break issue markdown (#4375).
 * Indent those lines before insertion into structured sections.
 */
export function fenceFreeTextSection(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => {
      if (/^#{1,6}(\s|$)/.test(line) || /^---\s*$/.test(line)) {
        return `    ${line}`;
      }
      return line;
    })
    .join("\n");
}

function sectionOrPlaceholder(value: string | undefined, placeholder: string): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) {
    return placeholder;
  }
  return fenceFreeTextSection(trimmed);
}

/** True when the resolved project root is the directive maintainer source checkout. */
export function isMaintainerFrameworkRepo(projectRoot: string): boolean {
  return isFrameworkRepoRoot(resolve(projectRoot));
}

/** Normalize a title for duplicate comparison (#1709 / #3713). */
export function normalizeForDedup(title: string): string {
  return stripTitleClassificationTokens(title)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Build the upstream issue title for a framework-gap report. */
export function buildFrameworkGapTitle(
  summary: string,
  options?: { adoptionBlocker?: boolean },
): string {
  const clean = sanitizeOneLine(summary);
  if (options?.adoptionBlocker) {
    const rest = stripTitleClassificationTokens(clean);
    return `${FRAMEWORK_GAP_TITLE_PREFIX} ${ADOPTION_BLOCKER_TITLE_TOKEN} ${rest}`;
  }
  if (clean.toLowerCase().startsWith(FRAMEWORK_GAP_TITLE_PREFIX.toLowerCase())) {
    return clean;
  }
  return `${FRAMEWORK_GAP_TITLE_PREFIX} ${clean}`;
}

function buildAdoptionImpactSection(input: FeedbackGapInput): readonly string[] {
  if (!input.adoptionBlocker) {
    return [];
  }
  return [
    "## Adoption impact",
    "",
    "This report is a consumer hard-stop: the consumer cannot complete an intended Directive flow and has no reasonable workaround.",
    "",
    `Title token: \`${ADOPTION_BLOCKER_TITLE_TOKEN}\`. This token does not apply the \`adoption-blocker\` ranking label. A privileged actor applies that label after the body-evidence test.`,
    "",
    "### Affected consumer flow and version",
    "",
    sectionOrPlaceholder(input.flowAndVersion, "_(not provided)_"),
    "",
    "### Documented alternatives attempted",
    "",
    sectionOrPlaceholder(
      input.alternatives,
      "_(not provided — why documented alternatives are not a reasonable workaround)_",
    ),
    "",
    "### Observed recovery cost",
    "",
    sectionOrPlaceholder(input.recoveryCost, "_(not provided)_"),
    "",
    "### Triage owner and date",
    "",
    "_(to be filled by a privileged actor when applying `adoption-blocker`)_",
    "",
  ];
}

export type FrameworkGapBodyMode = "issue" | "comment";

/** Build the structured framework-gap issue or evidence-comment body. */
export function buildFrameworkGapBody(
  input: FeedbackGapInput,
  options?: { mode?: FrameworkGapBodyMode; relatedClosedNumber?: number },
): string {
  const summary = sanitizeOneLine(input.summary);
  const mode = options?.mode ?? "issue";
  const footer =
    mode === "comment"
      ? "_Evidence appended via `deft feedback:file` from a directive consumer project (Refs #1709 value-feedback gap escalation)._"
      : "_Filed via `deft feedback:file` from a directive consumer project (Refs #1709 value-feedback gap escalation)._";
  const related =
    typeof options?.relatedClosedNumber === "number" &&
    Number.isFinite(options.relatedClosedNumber) &&
    options.relatedClosedNumber > 0
      ? [`Related: closed #${options.relatedClosedNumber}`, ""]
      : [];
  const lines = [
    "## Summary",
    "",
    summary,
    "",
    "## Context",
    "",
    sectionOrPlaceholder(input.context, "_(not provided)_"),
    "",
    "## Expected behavior",
    "",
    sectionOrPlaceholder(input.expected, "_(not provided)_"),
    "",
    "## Actual behavior / gap",
    "",
    sectionOrPlaceholder(input.actual, summary),
    "",
    "## Session notes",
    "",
    sectionOrPlaceholder(input.sessionNotes, "_(not provided)_"),
    "",
    ...buildAdoptionImpactSection(input),
    ...related,
    "---",
    footer,
    "",
  ];
  return lines.join("\n");
}

export interface DuplicateMatch {
  readonly number: number;
  readonly state: string;
  readonly url: string;
  readonly title: string;
}

type RowMatch = DuplicateMatch | "malformed" | null;

function matchTitleRow(row: Record<string, unknown>, needle: string): RowMatch {
  const issueTitle = typeof row.title === "string" ? row.title : "";
  if (normalizeForDedup(issueTitle) !== needle) {
    return null;
  }
  const url = typeof row.html_url === "string" ? row.html_url : "";
  const state = typeof row.state === "string" ? row.state : "";
  const number = row.number;
  if (
    typeof number !== "number" ||
    !Number.isFinite(number) ||
    number <= 0 ||
    !Number.isInteger(number) ||
    url.length === 0 ||
    state.length === 0
  ) {
    return "malformed";
  }
  return { number, state, url, title: issueTitle };
}

type ClosedIssuePageResult =
  | { readonly ok: true; readonly rows: Record<string, unknown>[] }
  | { readonly ok: false; readonly message: string };

function fetchClosedIssuePage(
  repo: string,
  page: number,
  perPage: number,
  seams: GhRestSeams,
): ClosedIssuePageResult {
  const [owner, name] = splitRepo(repo);
  const endpoint = `repos/${owner}/${name}/issues`;
  const runner = seams.runGhApiFn ?? runGhApi;
  const args: string[] = [
    endpoint,
    "--method",
    "GET",
    "--raw-field",
    "state=closed",
    "--raw-field",
    "sort=updated",
    "--raw-field",
    "direction=desc",
    "--raw-field",
    `per_page=${perPage}`,
    "--raw-field",
    `page=${page}`,
  ];
  const result = runner(args, { whichFn: seams.whichFn });
  if (result.returncode !== 0) {
    const detail = result.stderr.trim();
    return {
      ok: false,
      message:
        detail.length > 0
          ? detail
          : `closed-issue walk gh exit ${String(result.returncode)} (${endpoint})`,
    };
  }
  const stdout = result.stdout.trim();
  if (stdout.length === 0) {
    return { ok: true, rows: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch (exc: unknown) {
    const message = exc instanceof Error ? exc.message : String(exc);
    return { ok: false, message: `non-JSON closed-issue page: ${message}` };
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      message: `unexpected top-level type ${typeof parsed}`,
    };
  }
  return { ok: true, rows: parsed as Record<string, unknown>[] };
}

/**
 * Closed-issue sibling of `restWalkClosedPullsUpdatedDesc` for feedback:file dedup (#5099).
 * Retained-count window; pull rows consume raw budget but are excluded from match/count.
 */
export function walkClosedIssuesForFeedbackDedup(
  repo: string,
  title: string,
  options: RestClosedIssueWalkOptions = {},
  seams: GhRestSeams = {},
): ClosedIssueWalkResult {
  const needle = normalizeForDedup(title);
  if (needle.length === 0) {
    return {
      outcome: "list-exhausted",
      inspectedIssueCount: 0,
      rawRows: 0,
      match: null,
      malformedMatch: false,
    };
  }
  const window = Math.max(1, options.window ?? FEEDBACK_CLOSED_DEDUP_WINDOW);
  const cappedPerPage = Math.min(
    Math.max(1, options.perPage ?? REST_MAX_PER_PAGE),
    REST_MAX_PER_PAGE,
  );
  const budget = Math.max(0, options.remainingBudget ?? REST_SHARED_ROW_BUDGET);
  let rawRows = 0;
  let inspectedIssueCount = 0;

  for (let page = 1; page <= REST_PAGINATION_MAX_PAGES; page += 1) {
    if (rawRows >= budget) {
      return {
        outcome: "cap",
        inspectedIssueCount,
        rawRows,
        match: null,
        malformedMatch: false,
      };
    }

    const pageResult = fetchClosedIssuePage(repo, page, cappedPerPage, seams);
    if (!pageResult.ok) {
      return {
        outcome: "error",
        inspectedIssueCount,
        rawRows,
        match: null,
        malformedMatch: false,
        errorMessage: pageResult.message,
      };
    }
    const pagePayload = pageResult.rows;
    if (pagePayload.length === 0) {
      return {
        outcome: "list-exhausted",
        inspectedIssueCount,
        rawRows,
        match: null,
        malformedMatch: false,
      };
    }

    for (const item of pagePayload) {
      if (rawRows >= budget) {
        return {
          outcome: "cap",
          inspectedIssueCount,
          rawRows,
          match: null,
          malformedMatch: false,
        };
      }
      rawRows += 1;

      if ("pull_request" in item) {
        continue;
      }

      inspectedIssueCount += 1;
      const matched = matchTitleRow(item, needle);
      if (matched === "malformed") {
        return {
          outcome: "error",
          inspectedIssueCount,
          rawRows,
          match: null,
          malformedMatch: true,
          errorMessage: "closed-issue title match lacks usable numeric number/state/url",
        };
      }
      if (matched !== null) {
        return {
          outcome: "list-exhausted",
          inspectedIssueCount,
          rawRows,
          match: matched,
          malformedMatch: false,
        };
      }

      if (inspectedIssueCount >= window) {
        return {
          outcome: "window-exhausted",
          inspectedIssueCount,
          rawRows,
          match: null,
          malformedMatch: false,
        };
      }
    }

    if (pagePayload.length < cappedPerPage) {
      return {
        outcome: "list-exhausted",
        inspectedIssueCount,
        rawRows,
        match: null,
        malformedMatch: false,
      };
    }
  }

  return {
    outcome: "cap",
    inspectedIssueCount,
    rawRows,
    match: null,
    malformedMatch: false,
  };
}

/** Search open upstream issues (complete inventory) for a normalized title match. */
export type FindDuplicateIssueResult =
  | { readonly ok: true; readonly match: DuplicateMatch | null }
  | { readonly ok: false; readonly error: string };

export function findDuplicateIssue(
  repo: string,
  title: string,
  seams: GhRestSeams = {},
): FindDuplicateIssueResult {
  const needle = normalizeForDedup(title);
  if (needle.length === 0) {
    return { ok: true, match: null };
  }
  const issues = restIssueListOpenInventory(repo, seams);
  for (const issue of issues) {
    const matched = matchTitleRow(issue, needle);
    if (matched === "malformed") {
      return {
        ok: false,
        error: "open-issue title match lacks usable numeric number/state/url",
      };
    }
    if (matched !== null) {
      return { ok: true, match: matched };
    }
  }
  return { ok: true, match: null };
}

function resolveRepo(options: FeedbackFileOptions): string {
  const explicit = options.repo?.trim();
  return explicit && explicit.length > 0 ? explicit : DEFAULT_UPSTREAM_REPO;
}

function isOffline(): boolean {
  return process.env.DEFT_NO_NETWORK === "1";
}

function networkErrorMessage(prefix: string, err: unknown): string {
  const detail = err instanceof GhRestError ? err.message : String(err);
  return `[deft feedback] ${prefix}: ${detail}\n`;
}

function buildConfirmationPrompt(title: string, body: string): string {
  return (
    "Draft framework-gap issue (not filed yet):\n\n" +
    `Title: ${title}\n\n` +
    `${body}\n` +
    "Re-run with --confirm to file this issue upstream after reviewing the draft.\n"
  );
}

function buildOpenMatchPreview(match: DuplicateMatch, commentBody: string): string {
  return (
    `[deft feedback] Open duplicate: ${match.url} ("${match.title}").\n` +
    "Proposed evidence comment (not posted):\n\n" +
    `${commentBody}\n` +
    "Re-run with --confirm to append this evidence as a comment (never creates a new issue).\n"
  );
}

function buildClosedMatchBlock(match: DuplicateMatch): string {
  return (
    `[deft feedback] Closed duplicate: ${match.url} ("${match.title}").\n` +
    "Re-run with an explicit disposition before any write:\n" +
    "  --on-closed=comment        append evidence on the closed issue (no reopen)\n" +
    "  --on-closed=create-anyway  create a new issue with Related: closed #<n>\n"
  );
}

function incompleteClosedSearchNote(
  stopReason: "window-exhausted" | "cap",
  inspectedIssueCount: number,
  boundary: number,
): string {
  if (stopReason === "window-exhausted") {
    return (
      `[deft feedback] Note: closed-issue search incomplete ` +
      `(stopReason=window-exhausted, inspectedIssueCount=${inspectedIssueCount}, window=${boundary}).\n`
    );
  }
  return (
    `[deft feedback] Note: closed-issue search incomplete ` +
    `(stopReason=cap, inspectedIssueCount=${inspectedIssueCount}, budget=${boundary}).\n`
  );
}

function extractCommentUrl(
  repo: string,
  issueNumber: number,
  created: Record<string, unknown>,
): string | null {
  if (typeof created.html_url === "string" && created.html_url.length > 0) {
    return created.html_url;
  }
  const id = created.id;
  if (typeof id === "number" && Number.isFinite(id)) {
    return `https://github.com/${repo}/issues/${issueNumber}#issuecomment-${id}`;
  }
  return null;
}

function mutationsAllowed(
  options: FeedbackFileOptions,
  offline: boolean,
  dryRun: boolean,
): boolean {
  return options.confirm === true && !dryRun && !offline;
}

/** Core feedback:file workflow (#1709 / #5099 Prefer-A Recut-2). */
export function runFeedbackFile(options: FeedbackFileOptions): FeedbackFileResult {
  const summary = sanitizeOneLine(options.summary);
  if (summary.length === 0) {
    return {
      outcome: "error-bad-args",
      exitCode: 2,
      title: "",
      body: "",
      repo: resolveRepo(options),
      message: "Error: summary is required (pass --summary or a positional argument).\n",
    };
  }

  const projectRootRaw = resolveProjectRoot(options.projectRoot ?? undefined);
  if (projectRootRaw === null) {
    return {
      outcome: "error-config",
      exitCode: 2,
      title: buildFrameworkGapTitle(summary),
      body: buildFrameworkGapBody(options),
      repo: resolveRepo(options),
      message:
        "Error: could not resolve project root. Pass --project-root or run from a directive consumer repo.\n",
    };
  }
  const projectRoot = resolve(projectRootRaw);

  const repo = resolveRepo(options);
  const title = buildFrameworkGapTitle(summary, { adoptionBlocker: options.adoptionBlocker });
  const issueBody = buildFrameworkGapBody(options);
  const commentBody = buildFrameworkGapBody(options, { mode: "comment" });

  if (isMaintainerFrameworkRepo(projectRoot)) {
    return {
      outcome: "skipped-maintainer",
      exitCode: 0,
      title,
      body: issueBody,
      repo,
      message:
        "[deft feedback] Skipped: maintainer framework repo detected; gap escalation targets consumer projects only.\n",
    };
  }

  const policy = resolveValueFeedback(projectRoot);
  if (!isValueFeedbackPathAllowed("upstreamPrompt", policy)) {
    const readout =
      options.dryRun === true || options.json === true
        ? `${buildConfirmationPrompt(title, issueBody)}\n`
        : "";
    return {
      outcome: "blocked-policy",
      exitCode: 1,
      title,
      body: issueBody,
      repo,
      message:
        "[deft feedback] Blocked: plan.policy.valueFeedback upstreamPrompt is OFF. " +
        `Enable with \`${policyColonInvocation("enable-value-feedback", " -- --confirm --upstream-prompt")}\`, ` +
        `or inspect via \`${policyColonInvocation("show", " --field=valueFeedback")}\`.\n` +
        readout,
    };
  }

  const offline = isOffline();
  const dryRun = options.dryRun ?? false;
  const expansive = options.expansive === true;
  const dedupeMode: DedupeMode = expansive ? "expansive" : "default";
  const seams = options.seams ?? {};
  let dedupSkippedNote = "";
  let incompleteNote = "";
  let advisoryNote = "";
  let createBody = issueBody;
  let advisorySearch: AdvisorySearchResult = {
    mode: dedupeMode,
    status: offline ? "skipped-offline" : "complete",
    query: null,
    candidates: [],
  };

  const searchFields = (): Pick<
    FeedbackFileResult,
    "dedupeMode" | "searchStatus" | "searchQuery" | "advisoryCandidates" | "expansiveCoverage"
  > => ({
    dedupeMode: advisorySearch.mode,
    searchStatus: advisorySearch.status,
    searchQuery: advisorySearch.query,
    advisoryCandidates: advisorySearch.candidates,
    ...(advisorySearch.coverage !== undefined
      ? { expansiveCoverage: advisorySearch.coverage }
      : {}),
  });

  const handleExactOpenMatch = (openMatch: DuplicateMatch): FeedbackFileResult => {
    if (!options.confirm) {
      return {
        outcome: "draft",
        exitCode: 1,
        title,
        body: commentBody,
        repo,
        duplicateUrl: openMatch.url,
        issueUrl: openMatch.url,
        ...searchFields(),
        message: `${advisoryNote}${buildOpenMatchPreview(openMatch, commentBody)}`,
      };
    }
    if (!mutationsAllowed(options, offline, dryRun)) {
      return {
        outcome: "draft",
        exitCode: 0,
        title,
        body: commentBody,
        repo,
        duplicateUrl: openMatch.url,
        issueUrl: openMatch.url,
        ...searchFields(),
        message:
          `${advisoryNote}[deft feedback] Dry run: would comment on open duplicate ${openMatch.url}.\n` +
          `${buildOpenMatchPreview(openMatch, commentBody)}`,
      };
    }
    try {
      const created = restPostComment(repo, openMatch.number, commentBody, seams);
      const commentUrl = extractCommentUrl(repo, openMatch.number, created);
      return {
        outcome: "commented-open-duplicate",
        exitCode: 0,
        title,
        body: commentBody,
        repo,
        issueUrl: openMatch.url,
        duplicateUrl: openMatch.url,
        commentUrl,
        ...searchFields(),
        message:
          commentUrl !== null
            ? `[deft feedback] Commented on open duplicate ${openMatch.url}\nComment: ${commentUrl}\n`
            : `[deft feedback] Commented on open duplicate ${openMatch.url}\n`,
      };
    } catch (err: unknown) {
      return {
        outcome: "error-network",
        exitCode: 2,
        title,
        body: commentBody,
        repo,
        duplicateUrl: openMatch.url,
        ...searchFields(),
        message: networkErrorMessage("Open-duplicate comment failed", err),
      };
    }
  };

  const handleExactClosedMatch = (closedMatch: DuplicateMatch): FeedbackFileResult | null => {
    if (options.onClosed === undefined) {
      return {
        outcome: "blocked-closed-duplicate",
        exitCode: 1,
        title,
        body: issueBody,
        repo,
        duplicateUrl: closedMatch.url,
        issueUrl: closedMatch.url,
        ...searchFields(),
        message: `${advisoryNote}${buildClosedMatchBlock(closedMatch)}`,
      };
    }

    if (options.onClosed === "comment") {
      if (!options.confirm) {
        return {
          outcome: "draft",
          exitCode: 1,
          title,
          body: commentBody,
          repo,
          duplicateUrl: closedMatch.url,
          issueUrl: closedMatch.url,
          ...searchFields(),
          message:
            advisoryNote +
            buildClosedMatchBlock(closedMatch) +
            "\nProposed evidence comment (not posted):\n\n" +
            `${commentBody}\n` +
            "Re-run with --confirm --on-closed=comment to append evidence (no reopen).\n",
        };
      }
      if (!mutationsAllowed(options, offline, dryRun)) {
        return {
          outcome: "draft",
          exitCode: 0,
          title,
          body: commentBody,
          repo,
          duplicateUrl: closedMatch.url,
          issueUrl: closedMatch.url,
          ...searchFields(),
          message:
            `${advisoryNote}[deft feedback] Dry run: would comment on closed duplicate ${closedMatch.url} (no reopen).\n` +
            `${commentBody}\n`,
        };
      }
      try {
        const created = restPostComment(repo, closedMatch.number, commentBody, seams);
        const commentUrl = extractCommentUrl(repo, closedMatch.number, created);
        return {
          outcome: "commented-open-duplicate",
          exitCode: 0,
          title,
          body: commentBody,
          repo,
          issueUrl: closedMatch.url,
          duplicateUrl: closedMatch.url,
          commentUrl,
          ...searchFields(),
          message:
            commentUrl !== null
              ? `[deft feedback] Commented on closed duplicate ${closedMatch.url} (no reopen)\nComment: ${commentUrl}\n`
              : `[deft feedback] Commented on closed duplicate ${closedMatch.url} (no reopen)\n`,
        };
      } catch (err: unknown) {
        return {
          outcome: "error-network",
          exitCode: 2,
          title,
          body: commentBody,
          repo,
          duplicateUrl: closedMatch.url,
          ...searchFields(),
          message: networkErrorMessage("Closed-duplicate comment failed", err),
        };
      }
    }

    createBody = buildFrameworkGapBody(options, {
      mode: "issue",
      relatedClosedNumber: closedMatch.number,
    });
    return null;
  };

  if (!offline && expansive) {
    const expansiveRes = runExpansiveFeedbackDedup(
      repo,
      title,
      options,
      {
        maxPages: options.expansiveMaxPages,
        rawRowBudget: options.expansiveRowBudget,
      },
      seams,
    );
    advisorySearch = expansiveRes.search;
    if (advisorySearch.status !== "complete" || !advisorySearch.coverage?.complete) {
      return {
        outcome: "error-network",
        exitCode: 2,
        title,
        body: issueBody,
        repo,
        ...searchFields(),
        message: networkErrorMessage(
          "Expansive full-content dedupe incomplete (fail closed)",
          advisorySearch.errorMessage ?? advisorySearch.coverage?.summary ?? "incomplete scan",
        ),
      };
    }
    advisoryNote = formatAdvisorySearchSection(advisorySearch);
    if (expansiveRes.exactOpenMatch !== null) {
      return handleExactOpenMatch(expansiveRes.exactOpenMatch);
    }
    if (expansiveRes.exactClosedMatch !== null) {
      const closedResult = handleExactClosedMatch(expansiveRes.exactClosedMatch);
      if (closedResult !== null) return closedResult;
    }
  } else if (!offline) {
    const excludeNumbers = new Set<number>();
    try {
      const openSearch = findDuplicateIssue(repo, title, seams);
      if (!openSearch.ok) {
        return {
          outcome: "error-network",
          exitCode: 2,
          title,
          body: issueBody,
          repo,
          ...searchFields(),
          message: networkErrorMessage(
            "Open-issue inventory / duplicate search failed",
            openSearch.error,
          ),
        };
      }
      const openMatch = openSearch.match;
      if (openMatch !== null) {
        return handleExactOpenMatch(openMatch);
      }
    } catch (err: unknown) {
      return {
        outcome: "error-network",
        exitCode: 2,
        title,
        body: issueBody,
        repo,
        ...searchFields(),
        message: networkErrorMessage("Open-issue inventory / duplicate search failed", err),
      };
    }

    const closedWalk = walkClosedIssuesForFeedbackDedup(
      repo,
      title,
      {
        window: options.closedWindow,
        remainingBudget: options.closedRowBudget,
      },
      seams,
    );

    if (closedWalk.malformedMatch || closedWalk.outcome === "error") {
      return {
        outcome: "error-network",
        exitCode: 2,
        title,
        body: issueBody,
        repo,
        ...searchFields(),
        message: networkErrorMessage(
          "Closed-issue search failed",
          closedWalk.errorMessage ?? "closed walk error",
        ),
      };
    }

    if (closedWalk.match !== null) {
      excludeNumbers.add(closedWalk.match.number);
      const closedResult = handleExactClosedMatch(closedWalk.match);
      if (closedResult !== null) return closedResult;
    } else if (closedWalk.outcome === "window-exhausted") {
      incompleteNote = incompleteClosedSearchNote(
        "window-exhausted",
        closedWalk.inspectedIssueCount,
        options.closedWindow ?? FEEDBACK_CLOSED_DEDUP_WINDOW,
      );
    } else if (closedWalk.outcome === "cap") {
      incompleteNote = incompleteClosedSearchNote(
        "cap",
        closedWalk.inspectedIssueCount,
        options.closedRowBudget ?? REST_SHARED_ROW_BUDGET,
      );
    }

    // Tier 1 default bounded advisory keyword search over issue bodies (#5982).
    // Online HTTP/quota/transport errors fail closed before writes; incomplete_results
    // is disclosed as status="incomplete" without blocking.
    advisorySearch = runDefaultAdvisorySearch(repo, options, {
      excludeIssueNumbers: excludeNumbers,
      seams,
    });
    if (advisorySearch.status === "error") {
      return {
        outcome: "error-network",
        exitCode: 2,
        title,
        body: createBody,
        repo,
        ...searchFields(),
        message: networkErrorMessage(
          "Advisory keyword duplicate search failed",
          advisorySearch.errorMessage ?? "search error",
        ),
      };
    }
    advisoryNote = formatAdvisorySearchSection(advisorySearch);
  } else {
    dedupSkippedNote = "[deft feedback] Note: duplicate detection skipped (DEFT_NO_NETWORK=1).\n\n";
  }

  if (!options.confirm) {
    return {
      outcome: "draft",
      exitCode: 1,
      title,
      body: createBody,
      repo,
      ...searchFields(),
      message: `${dedupSkippedNote}${incompleteNote}${advisoryNote}${buildConfirmationPrompt(title, createBody)}`,
    };
  }

  if (!mutationsAllowed(options, offline, dryRun)) {
    return {
      outcome: "draft",
      exitCode: 0,
      title,
      body: createBody,
      repo,
      ...searchFields(),
      message:
        `${dedupSkippedNote}${incompleteNote}${advisoryNote}[deft feedback] Dry run: would file upstream issue in ${repo}.\n` +
        `${buildConfirmationPrompt(title, createBody)}`,
    };
  }

  try {
    const created = restCreateIssue(repo, title, createBody, [], seams);
    const issueUrl =
      typeof created.html_url === "string" && created.html_url.length > 0 ? created.html_url : null;
    const number = created.number;
    const urlLine =
      issueUrl ??
      (typeof number === "number" ? `https://github.com/${repo}/issues/${number}` : null);

    return {
      outcome: "filed",
      exitCode: 0,
      title,
      body: createBody,
      repo,
      issueUrl: urlLine,
      ...searchFields(),
      message:
        `${incompleteNote}${advisoryNote}` +
        (urlLine !== null
          ? `[deft feedback] Filed upstream issue: ${urlLine}\n`
          : "[deft feedback] Issue filed upstream (URL unavailable in API response).\n"),
    };
  } catch (err: unknown) {
    return {
      outcome: "error-network",
      exitCode: 2,
      title,
      body: createBody,
      repo,
      ...searchFields(),
      message: networkErrorMessage("Upstream filing failed", err),
    };
  }
}

export interface FeedbackFileCliArgs {
  summary?: string;
  context?: string;
  expected?: string;
  actual?: string;
  sessionNotes?: string;
  adoptionBlocker?: boolean;
  flowAndVersion?: string;
  alternatives?: string;
  recoveryCost?: string;
  confirm?: boolean;
  dryRun?: boolean;
  json?: boolean;
  expansive?: boolean;
  onClosed?: OnClosedDisposition;
  repo?: string;
  projectRoot?: string;
  help?: boolean;
  error?: string;
}

/** Usage text for `deft feedback:file --help` / `-h` (#7719). */
export const FEEDBACK_FILE_HELP =
  "usage: deft feedback:file [options] [summary]\n" +
  "\n" +
  "Draft or file an upstream Directive framework-gap issue (#1709).\n" +
  "\n" +
  "options:\n" +
  "  -h, --help                 Show this help and exit 0\n" +
  "  --summary TEXT             Short one-line summary of the framework gap\n" +
  "  --context TEXT             Context line (repeatable; joined with newlines)\n" +
  "  --expected TEXT            Expected behavior\n" +
  "  --actual TEXT              Actual behavior\n" +
  "  --notes, --session-notes TEXT\n" +
  "                             Additional session notes\n" +
  "  --flow, --flow-and-version TEXT\n" +
  "                             Workflow and version information\n" +
  "  --alternatives TEXT        Workarounds or alternatives tried\n" +
  "  --recovery-cost TEXT       Time/effort cost to recover\n" +
  "  --blocker                  Mark title with advisory BLOCKER token\n" +
  "  --on-closed comment|create-anyway\n" +
  "                             Action when matching a closed duplicate\n" +
  "  --repo OWNER/REPO          Override upstream repository\n" +
  "  --project-root PATH        Project root path\n" +
  "  --dry-run                  Preview without creating or commenting\n" +
  "  --expansive                Full-content compare over all open and closed repository issues\n" +
  "  --confirm                  Actually file or comment upstream\n" +
  "  --json                     Emit structured JSON output\n";

/** Join repeated --context values; schema stays `context?: string` (#3454). */
const CONTEXT_JOIN = "\n";

function appendContextValue(collected: string[], value: string | undefined): void {
  if (typeof value === "string") collected.push(value);
}

function parseOnClosedValue(value: string | undefined): OnClosedDisposition | "bad" {
  if (value === "comment" || value === "create-anyway") {
    return value;
  }
  return "bad";
}

/** Parse argv for feedback:file. */
export function parseFeedbackFileArgs(argv: readonly string[]): FeedbackFileCliArgs {
  const out: FeedbackFileCliArgs = {};
  const positionals: string[] = [];
  const contextValues: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--confirm") out.confirm = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--expansive") out.expansive = true;
    else if (arg === "--blocker") out.adoptionBlocker = true;
    else if (arg === "--summary") {
      out.summary = argv[++i];
    } else if (arg?.startsWith("--summary=")) {
      out.summary = arg.slice("--summary=".length);
    } else if (arg === "--context") {
      appendContextValue(contextValues, argv[++i]);
    } else if (arg?.startsWith("--context=")) {
      appendContextValue(contextValues, arg.slice("--context=".length));
    } else if (arg === "--expected") {
      out.expected = argv[++i];
    } else if (arg?.startsWith("--expected=")) {
      out.expected = arg.slice("--expected=".length);
    } else if (arg === "--actual") {
      out.actual = argv[++i];
    } else if (arg?.startsWith("--actual=")) {
      out.actual = arg.slice("--actual=".length);
    } else if (arg === "--notes" || arg === "--session-notes") {
      out.sessionNotes = argv[++i];
    } else if (arg?.startsWith("--notes=")) {
      out.sessionNotes = arg.slice("--notes=".length);
    } else if (arg?.startsWith("--session-notes=")) {
      out.sessionNotes = arg.slice("--session-notes=".length);
    } else if (arg === "--flow" || arg === "--flow-and-version") {
      out.flowAndVersion = argv[++i];
    } else if (arg?.startsWith("--flow=")) {
      out.flowAndVersion = arg.slice("--flow=".length);
    } else if (arg?.startsWith("--flow-and-version=")) {
      out.flowAndVersion = arg.slice("--flow-and-version=".length);
    } else if (arg === "--alternatives") {
      out.alternatives = argv[++i];
    } else if (arg?.startsWith("--alternatives=")) {
      out.alternatives = arg.slice("--alternatives=".length);
    } else if (arg === "--recovery-cost") {
      out.recoveryCost = argv[++i];
    } else if (arg?.startsWith("--recovery-cost=")) {
      out.recoveryCost = arg.slice("--recovery-cost=".length);
    } else if (arg === "--on-closed") {
      const parsed = parseOnClosedValue(argv[++i]);
      if (parsed === "bad") {
        return { ...out, error: "invalid --on-closed value (expected comment|create-anyway)" };
      }
      out.onClosed = parsed;
    } else if (arg?.startsWith("--on-closed=")) {
      const parsed = parseOnClosedValue(arg.slice("--on-closed=".length));
      if (parsed === "bad") {
        return { ...out, error: "invalid --on-closed value (expected comment|create-anyway)" };
      }
      out.onClosed = parsed;
    } else if (arg === "--repo") {
      out.repo = argv[++i];
    } else if (arg?.startsWith("--repo=")) {
      out.repo = arg.slice("--repo=".length);
    } else if (arg === "--project-root") {
      out.projectRoot = argv[++i];
    } else if (arg?.startsWith("--project-root=")) {
      out.projectRoot = arg.slice("--project-root=".length);
    } else if (arg.startsWith("-")) {
      return { ...out, error: `unrecognized argument: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }
  if ((out.summary === undefined || out.summary.trim().length === 0) && positionals.length > 0) {
    out.summary = positionals.join(" ");
  }
  if (contextValues.length > 0) {
    out.context = contextValues.join(CONTEXT_JOIN);
  }
  return out;
}

/** CLI entry for feedback:file. */
export function feedbackFileMain(argv: readonly string[]): number {
  const args = parseFeedbackFileArgs(argv);
  if (args.error !== undefined) {
    process.stderr.write(`feedback:file: ${args.error}\n`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(FEEDBACK_FILE_HELP);
    return 0;
  }

  const result = runFeedbackFile({
    summary: args.summary ?? "",
    context: args.context,
    expected: args.expected,
    actual: args.actual,
    sessionNotes: args.sessionNotes,
    adoptionBlocker: args.adoptionBlocker,
    flowAndVersion: args.flowAndVersion,
    alternatives: args.alternatives,
    recoveryCost: args.recoveryCost,
    confirm: args.confirm,
    dryRun: args.dryRun,
    json: args.json,
    expansive: args.expansive,
    onClosed: args.onClosed,
    repo: args.repo,
    projectRoot: args.projectRoot,
  });

  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          outcome: result.outcome,
          exit_code: result.exitCode,
          title: result.title,
          body: result.body,
          repo: result.repo,
          issue_url: result.issueUrl ?? null,
          comment_url: result.commentUrl ?? null,
          duplicate_url: result.duplicateUrl ?? null,
          dedupe_mode: result.dedupeMode ?? (args.expansive ? "expansive" : "default"),
          search_status: result.searchStatus ?? null,
          search_query: result.searchQuery ?? null,
          advisory_candidates: (result.advisoryCandidates ?? []).map((cand) => ({
            number: cand.number,
            state: cand.state,
            url: cand.url,
            title: cand.title,
            match_reason: cand.matchReason,
            score: cand.score,
            ...(cand.excerpt !== undefined ? { excerpt: cand.excerpt } : {}),
          })),
          ...(result.expansiveCoverage !== undefined
            ? {
                expansive_coverage: {
                  enumerated_open: result.expansiveCoverage.enumeratedOpen,
                  enumerated_closed: result.expansiveCoverage.enumeratedClosed,
                  compared_open: result.expansiveCoverage.comparedOpen,
                  compared_closed: result.expansiveCoverage.comparedClosed,
                  raw_rows: result.expansiveCoverage.rawRows,
                  skipped: result.expansiveCoverage.skipped,
                  complete: result.expansiveCoverage.complete,
                  summary: result.expansiveCoverage.summary,
                },
              }
            : {}),
          message: result.message.trim(),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(result.message);
  }

  return result.exitCode;
}

/** CLI module entrypoint for dispatch (#1709). */
export function mainEntry(argv: string[] = process.argv.slice(2)): number {
  return feedbackFileMain(argv);
}

/** Convenience probe used in tests for project-root sentinel presence. */
export function projectRootLooksLikeConsumer(projectRoot: string): boolean {
  const root = resolve(projectRoot);
  return (
    existsSync(resolve(root, "xbrief")) ||
    existsSync(resolve(root, "vbrief")) ||
    existsSync(resolve(root, ".deft"))
  );
}
