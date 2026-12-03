/**
 * Two-tier duplicate candidate discovery for `deft feedback:file` (#5982).
 *
 * Tier 1 (default): bounded GitHub REST `/search/issues` keyword search over
 * issue titles & bodies using deterministic literal terms extracted from the
 * draft, fixed `repo:<owner>/<name> is:issue` qualifiers, sanitized advisory
 * display output, and deterministic ranking with issue-number tie-breaks.
 *
 * Tier 2 (opt-in `--expansive`): full-content compare over paginated repository
 * issue lists using its own dedicated high-headroom pagination bound (never
 * inheriting `REST_SHARED_ROW_BUDGET` or `REST_PAGINATION_MAX_PAGES`), separate
 * enumeration and comparison accounting (`open N, closed N, nothing skipped`),
 * and fail-closed refusal whenever incomplete, capped, or errored.
 *
 * Advisory candidates NEVER acquire write authority (`F1`): exact normalized-
 * title matching remains the sole automatic duplicate gate.
 */

import {
  GhRestError,
  type GhRestSeams,
  REST_MAX_PER_PAGE,
  restSearchIssues,
  runGhApi,
  splitRepo,
} from "../scm/gh-rest.js";
import {
  type DuplicateMatch,
  type FeedbackGapInput,
  fenceFreeTextSection,
  normalizeForDedup,
} from "./feedback-file.js";

/** Max literal terms included in the default `/search/issues` query. */
export const DEFAULT_SEARCH_MAX_TERMS = 6;
/** Max total character length for the `/search/issues` `q` parameter (GitHub cap is 256). */
export const DEFAULT_SEARCH_MAX_QUERY_LENGTH = 200;
/** Max items requested from `/search/issues` on the bounded default path. */
export const DEFAULT_SEARCH_PER_PAGE = 20;
/** Max advisory candidates surfaced in text and JSON output. */
export const DEFAULT_SEARCH_MAX_CANDIDATES = 5;
/** Max excerpt characters shown for an advisory candidate when present. */
export const CANDIDATE_EXCERPT_MAX_CHARS = 160;

/**
 * Dedicated high-headroom pagination bounds for opt-in `--expansive` mode (#5982 PA-2).
 * Deliberately sized well above `REST_SHARED_ROW_BUDGET` (10,000) and
 * `REST_PAGINATION_MAX_PAGES` (100) so PR-heavy repos complete without truncation.
 */
export const FEEDBACK_EXPANSIVE_MAX_PAGES = 500;
export const FEEDBACK_EXPANSIVE_RAW_ROW_BUDGET = 50_000;

export type DedupeMode = "default" | "expansive";
export type AdvisorySearchStatus = "complete" | "incomplete" | "error" | "skipped-offline";

export interface DuplicateCandidate {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly url: string;
  readonly title: string;
  readonly matchReason: string;
  readonly score: number;
  readonly excerpt?: string;
}

export interface ExpansiveCoverageAccounting {
  readonly enumeratedOpen: number;
  readonly enumeratedClosed: number;
  readonly comparedOpen: number;
  readonly comparedClosed: number;
  readonly rawRows: number;
  readonly skipped: number;
  readonly complete: boolean;
  readonly summary: string;
}

export interface AdvisorySearchResult {
  readonly mode: DedupeMode;
  readonly status: AdvisorySearchStatus;
  readonly query: string | null;
  readonly candidates: readonly DuplicateCandidate[];
  readonly coverage?: ExpansiveCoverageAccounting;
  readonly errorMessage?: string;
}

export interface ExpansiveDedupOutcome {
  readonly exactOpenMatch: DuplicateMatch | null;
  readonly exactClosedMatch: DuplicateMatch | null;
  readonly search: AdvisorySearchResult;
}

export interface ExpansiveDedupOptions {
  readonly perPage?: number;
  readonly maxPages?: number;
  readonly rawRowBudget?: number;
  readonly maxCandidates?: number;
}

export interface ExtractedSearchTerm {
  readonly raw: string;
  readonly normalized: string;
  readonly weight: number;
  readonly kind: "path" | "command" | "identifier" | "token";
}

const STOPWORDS: ReadonlySet<string> = new Set([
  "about",
  "actual",
  "after",
  "again",
  "against",
  "also",
  "always",
  "another",
  "before",
  "behavior",
  "being",
  "between",
  "blocker",
  "cannot",
  "change",
  "changed",
  "changes",
  "check",
  "checks",
  "command",
  "commands",
  "consumer",
  "context",
  "could",
  "current",
  "default",
  "deft",
  "directive",
  "does",
  "draft",
  "during",
  "each",
  "error",
  "errors",
  "every",
  "expected",
  "fail",
  "failed",
  "fails",
  "file",
  "filed",
  "files",
  "filing",
  "first",
  "flow",
  "framework",
  "from",
  "have",
  "hook",
  "hooks",
  "instead",
  "into",
  "issue",
  "issues",
  "just",
  "keep",
  "like",
  "make",
  "more",
  "must",
  "need",
  "needs",
  "never",
  "next",
  "none",
  "notes",
  "only",
  "open",
  "other",
  "over",
  "path",
  "paths",
  "project",
  "report",
  "repo",
  "return",
  "returns",
  "runs",
  "running",
  "same",
  "session",
  "should",
  "some",
  "still",
  "summary",
  "task",
  "test",
  "tests",
  "than",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "through",
  "title",
  "under",
  "until",
  "upstream",
  "used",
  "user",
  "using",
  "very",
  "want",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "will",
  "with",
  "without",
  "work",
  "working",
  "would",
]);

/** Single-line sanitization matching feedback-file.ts (`PA-4`). */
export function sanitizeCandidateLine(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripHostileSearchChars(raw: string): string {
  // Remove quotes, control chars, boolean/grouping punctuation that could alter GitHub search syntax.
  return raw
    .replace(/["'`()[\]{}<>\\|;,*?!]/g, "")
    .replace(/[\r\n\t]/g, " ")
    .trim();
}

function isHostileQualifierToken(token: string): boolean {
  // Block GitHub search qualifier prefixes (e.g., `repo:`, `is:`, `org:`, `author:`, `-is:`).
  return /^-?(?:repo|org|user|is|in|type|state|label|author|assignee|mentions|commenter|involves|milestone|project|status|head|base|language|created|updated|closed|merged|sort|no):/i.test(
    token,
  );
}

function pushTerm(
  seen: Map<string, ExtractedSearchTerm>,
  raw: string,
  kind: ExtractedSearchTerm["kind"],
  weight: number,
): void {
  const cleaned = stripHostileSearchChars(raw);
  if (cleaned.length < 3 || cleaned.length > 64) return;
  if (isHostileQualifierToken(cleaned)) return;
  const normalized = cleaned.toLowerCase();
  if (STOPWORDS.has(normalized)) return;
  if (/^\d+$/.test(normalized)) return;
  const existing = seen.get(normalized);
  if (existing === undefined || weight > existing.weight) {
    seen.set(normalized, { raw: cleaned, normalized, weight, kind });
  }
}

/**
 * Deterministically extract prioritized literal terms from a framework-gap draft.
 * Priority: file paths > CLI verbs/flags > error/symbol identifiers > distinctive words.
 */
export function extractDedupeSearchTerms(input: FeedbackGapInput): ExtractedSearchTerm[] {
  const combined = [
    input.summary ?? "",
    input.actual ?? "",
    input.expected ?? "",
    input.context ?? "",
    input.sessionNotes ?? "",
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n");

  const seen = new Map<string, ExtractedSearchTerm>();

  // 1. File paths / basenames with extensions (e.g. `packages/core/src/foo.ts`, `SKILL.md`)
  const pathRe =
    /\b(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,8}\b|\b[\w-]+\.(?:ts|tsx|js|mjs|cjs|json|md|yml|yaml|sh|ps1)\b/gi;
  for (const match of combined.matchAll(pathRe)) {
    const token = match[0];
    if (token) pushTerm(seen, token, "path", 5);
  }

  // 2. Colon verbs & CLI flags (e.g. `feedback:file`, `verify:routing`, `--expansive`)
  const verbRe = /\b[a-z][a-z0-9-]{1,24}:[a-z][a-z0-9-]{1,32}\b/gi;
  for (const match of combined.matchAll(verbRe)) {
    const token = match[0];
    if (token && !isHostileQualifierToken(token)) {
      pushTerm(seen, token, "command", 5);
    }
  }
  const flagRe = /(?:^|\s)(--[a-z][a-z0-9-]{2,32})\b/gi;
  for (const match of combined.matchAll(flagRe)) {
    const token = match[1];
    if (token) pushTerm(seen, token, "command", 4);
  }

  // 3. Error codes / technical identifiers (UPPER_SNAKE, camelCase, hyphenated compound terms)
  const errCodeRe = /\b[A-Z][A-Z0-9]{1,8}(?:_[A-Z0-9]{2,})+\b/g;
  for (const match of combined.matchAll(errCodeRe)) {
    const token = match[0];
    if (token) pushTerm(seen, token, "identifier", 4);
  }
  const camelRe = /\b[a-z]+[A-Z][A-Za-z0-9]{2,}\b/g;
  for (const match of combined.matchAll(camelRe)) {
    const token = match[0];
    if (token) pushTerm(seen, token, "identifier", 4);
  }
  const hyphenRe = /\b[a-z][a-z0-9]{2,}-[a-z0-9]{2,}(?:-[a-z0-9]{2,})*\b/gi;
  for (const match of combined.matchAll(hyphenRe)) {
    const token = match[0];
    if (token) pushTerm(seen, token, "identifier", 3);
  }

  // 4. Distinctive single tokens (summary tokens weighted above body tokens)
  const wordRe = /[\p{L}\p{N}_]{4,}/gu;
  for (const match of (input.summary ?? "").matchAll(wordRe)) {
    const token = match[0];
    if (token) pushTerm(seen, token, "token", 2);
  }
  for (const match of combined.matchAll(wordRe)) {
    const token = match[0];
    if (token) pushTerm(seen, token, "token", 1);
  }

  // Deterministic order: descending weight, then alphabetical normalized term.
  return [...seen.values()].sort(
    (a, b) => b.weight - a.weight || a.normalized.localeCompare(b.normalized),
  );
}

/**
 * Quote a single literal search term safely so GitHub treats it as literal text
 * and never interprets qualifiers or boolean operators.
 */
function quoteLiteralTerm(term: string): string {
  const safe = stripHostileSearchChars(term).replace(/\s+/g, " ");
  return `"${safe}"`;
}

/**
 * Build a bounded, fixed-qualifier GitHub `/search/issues` query string.
 * Always prefixes `repo:<owner>/<name> is:issue`.
 */
export function buildFeedbackSearchQuery(
  repo: string,
  terms: readonly ExtractedSearchTerm[],
  options?: { maxTerms?: number; maxLength?: number },
): { readonly query: string | null; readonly selectedTerms: readonly ExtractedSearchTerm[] } {
  const [owner, name] = splitRepo(repo);
  const maxTerms = Math.max(1, options?.maxTerms ?? DEFAULT_SEARCH_MAX_TERMS);
  const maxLength = Math.max(64, options?.maxLength ?? DEFAULT_SEARCH_MAX_QUERY_LENGTH);
  const prefix = `repo:${owner}/${name} is:issue`;
  const selected: ExtractedSearchTerm[] = [];
  let current = prefix;

  for (const term of terms) {
    if (selected.length >= maxTerms) break;
    const quoted = quoteLiteralTerm(term.raw);
    if (quoted.length <= 2) continue;
    const candidate = `${current} ${quoted}`;
    if (candidate.length > maxLength) continue;
    current = candidate;
    selected.push(term);
  }

  if (selected.length === 0) {
    return { query: null, selectedTerms: [] };
  }
  return { query: current, selectedTerms: selected };
}

interface ValidatedIssueRow {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly url: string;
  readonly title: string;
  readonly body: string;
}

/**
 * Validate repository and issue identity of a GitHub issue row (`F1` / `F3`).
 * Rejects PRs, cross-repo URLs, malformed numbers, and unknown states.
 */
export function validateRepoIssueRow(
  row: Record<string, unknown>,
  repo: string,
): ValidatedIssueRow | "pull_request" | "malformed" {
  if ("pull_request" in row && row.pull_request !== null && row.pull_request !== undefined) {
    return "pull_request";
  }
  const [owner, name] = splitRepo(repo);
  const num = row.number;
  const state = row.state;
  const url = typeof row.html_url === "string" ? row.html_url.trim() : "";
  const title = typeof row.title === "string" ? row.title : "";
  const body = typeof row.body === "string" ? row.body : "";

  if (
    typeof num !== "number" ||
    !Number.isFinite(num) ||
    !Number.isInteger(num) ||
    num <= 0 ||
    (state !== "open" && state !== "closed") ||
    title.trim().length === 0
  ) {
    return "malformed";
  }

  const expectedPrefix = `https://github.com/${owner.toLowerCase()}/${name.toLowerCase()}/issues/${num}`;
  if (url.toLowerCase() !== expectedPrefix) {
    return "malformed";
  }

  return { number: num, state, url, title, body };
}

function buildSanitizedExcerpt(body: string, matchedTerms: readonly string[]): string | undefined {
  const cleaned = body.trim();
  if (cleaned.length === 0) return undefined;
  const lower = cleaned.toLowerCase();
  let start = 0;
  for (const term of matchedTerms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0) {
      start = Math.max(0, idx - 32);
      break;
    }
  }
  const slice = cleaned.slice(start, start + CANDIDATE_EXCERPT_MAX_CHARS).trim();
  if (slice.length === 0) return undefined;
  return fenceFreeTextSection(slice);
}

/**
 * Deterministically score a validated issue row against extracted draft terms.
 * Returns null if the row does not cross the false-positive threshold.
 */
export function scoreCandidateIssue(
  issue: ValidatedIssueRow,
  terms: readonly ExtractedSearchTerm[],
): DuplicateCandidate | null {
  if (terms.length === 0) return null;
  const titleLower = issue.title.toLowerCase();
  const bodyLower = issue.body.toLowerCase();

  let score = 0;
  let highSpecificityHits = 0;
  const titleHits: string[] = [];
  const bodyHits: string[] = [];

  for (const term of terms) {
    const inTitle = titleLower.includes(term.normalized);
    const inBody = bodyLower.includes(term.normalized);
    if (!inTitle && !inBody) continue;
    if (term.kind === "path" || term.kind === "command" || term.kind === "identifier") {
      highSpecificityHits += 1;
    }
    if (inTitle) {
      score += term.weight * 3;
      titleHits.push(term.raw);
    }
    if (inBody) {
      score += term.weight;
      bodyHits.push(term.raw);
    }
  }

  const distinctHits = new Set([...titleHits, ...bodyHits].map((t) => t.toLowerCase())).size;
  // Reject weak single common-word collisions; require either >=2 distinct terms
  // or a high-specificity path/command/identifier match.
  if (distinctHits < 2 && highSpecificityHits === 0) {
    return null;
  }

  const matchedLabel = [...new Set([...titleHits, ...bodyHits])].slice(0, 4).join(", ");
  const surface =
    titleHits.length > 0 && bodyHits.length > 0
      ? "title+body"
      : titleHits.length > 0
        ? "title"
        : "body";
  const excerpt = bodyHits.length > 0 ? buildSanitizedExcerpt(issue.body, bodyHits) : undefined;

  return {
    number: issue.number,
    state: issue.state,
    url: issue.url,
    title: sanitizeCandidateLine(issue.title),
    matchReason: `${surface} keyword match (${matchedLabel})`,
    score,
    ...(excerpt !== undefined ? { excerpt } : {}),
  };
}

/** Deterministic ranking: descending score, open before closed, ascending issue number. */
export function rankDuplicateCandidates(
  candidates: readonly DuplicateCandidate[],
  maxCandidates = DEFAULT_SEARCH_MAX_CANDIDATES,
): DuplicateCandidate[] {
  const deduped = new Map<number, DuplicateCandidate>();
  for (const cand of candidates) {
    const prev = deduped.get(cand.number);
    if (prev === undefined || cand.score > prev.score) {
      deduped.set(cand.number, cand);
    }
  }
  return [...deduped.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.state !== b.state) return a.state === "open" ? -1 : 1;
      return a.number - b.number;
    })
    .slice(0, Math.max(1, maxCandidates));
}

/**
 * Tier 1 default bounded advisory search via GitHub REST `/search/issues`.
 *
 * - Online HTTP/quota/transport/parse errors return `status: "error"` so callers
 *   block writes fail-closed (`PA-3`).
 * - `incomplete_results: true` returns `status: "incomplete"` with candidates so
 *   callers disclose incompleteness without blocking (`PA-3`).
 */
export function runDefaultAdvisorySearch(
  repo: string,
  input: FeedbackGapInput,
  options: {
    readonly excludeIssueNumbers?: ReadonlySet<number>;
    readonly maxCandidates?: number;
    readonly perPage?: number;
    readonly seams?: GhRestSeams;
  } = {},
): AdvisorySearchResult {
  const terms = extractDedupeSearchTerms(input);
  const { query } = buildFeedbackSearchQuery(repo, terms);
  if (query === null) {
    return {
      mode: "default",
      status: "complete",
      query: null,
      candidates: [],
    };
  }

  try {
    const response = restSearchIssues(
      repo,
      query,
      { perPage: options.perPage ?? DEFAULT_SEARCH_PER_PAGE },
      options.seams ?? {},
    );
    const exclude = options.excludeIssueNumbers ?? new Set<number>();
    const scored: DuplicateCandidate[] = [];
    for (const row of response.items) {
      const validated = validateRepoIssueRow(row, repo);
      if (validated === "pull_request" || validated === "malformed") continue;
      if (exclude.has(validated.number)) continue;
      const cand = scoreCandidateIssue(validated, terms);
      if (cand !== null) scored.push(cand);
    }
    return {
      mode: "default",
      status: response.incompleteResults ? "incomplete" : "complete",
      query,
      candidates: rankDuplicateCandidates(scored, options.maxCandidates),
    };
  } catch (err: unknown) {
    const detail = err instanceof GhRestError ? err.message : String(err);
    return {
      mode: "default",
      status: "error",
      query,
      candidates: [],
      errorMessage: detail,
    };
  }
}

type StatePageResult =
  | { readonly ok: true; readonly rows: Record<string, unknown>[] }
  | { readonly ok: false; readonly message: string };

function fetchExpansiveIssuePage(
  repo: string,
  state: "open" | "closed",
  page: number,
  perPage: number,
  seams: GhRestSeams,
): StatePageResult {
  const [owner, name] = splitRepo(repo);
  const endpoint = `repos/${owner}/${name}/issues`;
  const runner = seams.runGhApiFn ?? runGhApi;
  const args: string[] = [
    endpoint,
    "--method",
    "GET",
    "--raw-field",
    `state=${state}`,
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
          : `expansive ${state}-issue walk gh exit ${String(result.returncode)} (${endpoint})`,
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
    return { ok: false, message: `non-JSON expansive ${state}-issue page: ${message}` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, message: `unexpected top-level type ${typeof parsed}` };
  }
  return { ok: true, rows: parsed as Record<string, unknown>[] };
}

/**
 * Tier 2 opt-in `--expansive` full-content compare over paginated repository issues.
 *
 * Uses dedicated high-headroom bounds (`FEEDBACK_EXPANSIVE_MAX_PAGES` /
 * `FEEDBACK_EXPANSIVE_RAW_ROW_BUDGET`), tracks separate enumeration and comparison
 * counts, and fails closed (`status: "error"`, `coverage.complete: false`) on any
 * cap, malformed row, or API error so an incomplete scan never claims exhaustive.
 */
export function runExpansiveFeedbackDedup(
  repo: string,
  title: string,
  input: FeedbackGapInput,
  options: ExpansiveDedupOptions = {},
  seams: GhRestSeams = {},
): ExpansiveDedupOutcome {
  const needle = normalizeForDedup(title);
  const terms = extractDedupeSearchTerms(input);
  const cappedPerPage = Math.min(
    Math.max(1, options.perPage ?? REST_MAX_PER_PAGE),
    REST_MAX_PER_PAGE,
  );
  const maxPages = Math.max(1, options.maxPages ?? FEEDBACK_EXPANSIVE_MAX_PAGES);
  const rawRowBudget = Math.max(1, options.rawRowBudget ?? FEEDBACK_EXPANSIVE_RAW_ROW_BUDGET);

  let enumeratedOpen = 0;
  let enumeratedClosed = 0;
  let comparedOpen = 0;
  let comparedClosed = 0;
  let rawRows = 0;
  let skipped = 0;

  let exactOpenMatch: DuplicateMatch | null = null;
  let exactClosedMatch: DuplicateMatch | null = null;
  const scored: DuplicateCandidate[] = [];
  const seenIssueNumbers = new Set<number>();

  const failClosed = (reason: string): ExpansiveDedupOutcome => ({
    exactOpenMatch,
    exactClosedMatch,
    search: {
      mode: "expansive",
      status: "error",
      query: null,
      candidates: rankDuplicateCandidates(scored, options.maxCandidates),
      coverage: {
        enumeratedOpen,
        enumeratedClosed,
        comparedOpen,
        comparedClosed,
        rawRows,
        skipped,
        complete: false,
        summary: `incomplete expansive compare (${reason}; open ${comparedOpen}/${enumeratedOpen}, closed ${comparedClosed}/${enumeratedClosed}, rawRows ${rawRows})`,
      },
      errorMessage: reason,
    },
  });

  for (const state of ["open", "closed"] as const) {
    let exhausted = false;
    for (let page = 1; page <= maxPages; page += 1) {
      if (rawRows >= rawRowBudget) {
        return failClosed(`raw row budget reached (${rawRowBudget}) during ${state} walk`);
      }
      const pageResult = fetchExpansiveIssuePage(repo, state, page, cappedPerPage, seams);
      if (!pageResult.ok) {
        return failClosed(pageResult.message);
      }
      const rows = pageResult.rows;
      if (rows.length === 0) {
        exhausted = true;
        break;
      }
      for (const row of rows) {
        if (rawRows >= rawRowBudget) {
          return failClosed(`raw row budget reached (${rawRowBudget}) during ${state} walk`);
        }
        rawRows += 1;
        const validated = validateRepoIssueRow(row, repo);
        if (validated === "pull_request") {
          continue;
        }
        if (validated === "malformed") {
          skipped += 1;
          return failClosed(`malformed ${state} issue row encountered during expansive compare`);
        }
        if (seenIssueNumbers.has(validated.number)) {
          continue;
        }
        seenIssueNumbers.add(validated.number);

        if (state === "open") {
          enumeratedOpen += 1;
        } else {
          enumeratedClosed += 1;
        }

        // Exact normalized-title comparison
        const isExact = needle.length > 0 && normalizeForDedup(validated.title) === needle;
        if (isExact) {
          const match: DuplicateMatch = {
            number: validated.number,
            state: validated.state,
            url: validated.url,
            title: validated.title,
          };
          if (state === "open" && exactOpenMatch === null) {
            exactOpenMatch = match;
          } else if (state === "closed" && exactClosedMatch === null) {
            exactClosedMatch = match;
          }
        } else {
          const cand = scoreCandidateIssue(validated, terms);
          if (cand !== null) scored.push(cand);
        }

        if (state === "open") {
          comparedOpen += 1;
        } else {
          comparedClosed += 1;
        }
      }

      if (rows.length < cappedPerPage) {
        exhausted = true;
        break;
      }
    }
    if (!exhausted) {
      return failClosed(`page cap reached (${maxPages}) during ${state} walk`);
    }
  }

  const verifiedComplete =
    comparedOpen === enumeratedOpen && comparedClosed === enumeratedClosed && skipped === 0;

  if (!verifiedComplete) {
    return failClosed("enumerated and compared issue counts did not match");
  }

  return {
    exactOpenMatch,
    exactClosedMatch,
    search: {
      mode: "expansive",
      status: "complete",
      query: null,
      candidates: rankDuplicateCandidates(scored, options.maxCandidates),
      coverage: {
        enumeratedOpen,
        enumeratedClosed,
        comparedOpen,
        comparedClosed,
        rawRows,
        skipped: 0,
        complete: true,
        summary: `open ${comparedOpen}, closed ${comparedClosed}, nothing skipped`,
      },
    },
  };
}

/** Render advisory candidates and search/coverage disclosure for plain-text output. */
export function formatAdvisorySearchSection(search: AdvisorySearchResult): string {
  const lines: string[] = [];
  if (search.mode === "expansive") {
    const detail = search.coverage?.summary ?? search.status;
    lines.push(`[deft feedback] Expansive dedupe coverage (${search.status}): ${detail}.`);
  } else {
    const queryPart = search.query !== null ? ` query=${search.query}` : " query=(none)";
    lines.push(`[deft feedback] Advisory keyword search (${search.status}):${queryPart}`);
  }

  if (search.candidates.length > 0) {
    lines.push(
      "[deft feedback] Advisory candidate duplicates (review before filing; never auto-commented):",
    );
    for (const cand of search.candidates) {
      lines.push(
        `  - #${cand.number} [${cand.state}] ${cand.title} — ${cand.url} (${cand.matchReason})`,
      );
      if (cand.excerpt !== undefined && cand.excerpt.length > 0) {
        const indented = cand.excerpt
          .split("\n")
          .map((line) => `      ${line}`)
          .join("\n");
        lines.push(indented);
      }
    }
  }
  return `${lines.join("\n")}\n\n`;
}
