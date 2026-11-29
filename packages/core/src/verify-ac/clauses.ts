/**
 * Rung-2 derived AC: decompose the task statement into testable clauses
 * at intake; walk every clause against the shipped artifact at done (#3323).
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import {
  findAcHeading,
  parseListItems,
  sliceAcSection,
  stripFencedCodeBlocks,
} from "../intake/markdown-scanners.js";
import { hasGlobMagic, matchAny } from "../orchestration/pathspec.js";
import { isClauseKeyedTitleFollowsIdPlaceholder } from "../scope/acceptance-evidence.js";
import type { GitRunner, GitRunResult } from "../session/git.js";

export type ClauseOutcome = "verified" | "unverifiable" | "failed";

export interface AcceptanceClauseReading {
  readonly text: string;
  readonly artifact_path: string | null;
}

/**
 * Origin of a derived clause (#5393). Distinct from statement|implementation
 * provenance on intake stamps. `defect-description` is problem text (Failures /
 * error codes), not an acceptance oracle.
 */
export type ClauseSourceKind = "acceptance" | "defect-description";

export interface AcceptanceClause {
  readonly id: number;
  readonly text: string;
  readonly artifact_path: string | null;
  readonly ambiguous: boolean;
  readonly readings?: readonly AcceptanceClauseReading[];
  readonly chosen_reading?: number;
  /** Persisted classification; omit on legacy rows (#5393). */
  readonly source_kind?: ClauseSourceKind;
}

export interface ClauseWalkResult {
  readonly id: number;
  readonly text: string;
  readonly artifact_path: string | null;
  readonly outcome: ClauseOutcome;
  readonly detail: string;
  /**
   * True when the walk had an oracle for this clause — a declared path plus
   * extractable tokens or an existence claim. An unbound, undeclared, or
   * bound-behavioral clause can only ever come back `unverifiable`, so it
   * carries no weight either way (#3835 / #4240).
   */
  readonly adjudicable: boolean;
  /**
   * The tree the row's bound file was read from: `merge <short sha>` or
   * `working tree` (#7432). Absent on rows that read nothing.
   */
  readonly tree?: string;
}

/**
 * The delivered merge commit the clause walk reads bound files from (#7432).
 * `commit` is the merge commit a successful delivery gate joined to the
 * story's PR; callers never pass a raw or lane-supplied value here.
 */
export interface MergeTreeSource {
  readonly commit: string;
  readonly runGit?: GitRunner;
}

/** Read-scope for the walk. Empty means nothing is read (#3835). */
export interface ClauseWalkOptions {
  /**
   * When set, existence, file type and content of each bound file are read
   * from this commit's tree, never the checkout (#7432). Unset: the checkout.
   */
  readonly mergeTree?: MergeTreeSource;
  /**
   * The brief's declared artifact surface: `plan.metadata.swarm.file_scope`,
   * which carries the #3145 approved-scope digest and `humanApproval` gate.
   *
   * Required rather than optional, and fail-closed when empty: the walk reads
   * files, and a caller that forgets to pass a scope must read nothing rather
   * than fall back to whatever path a clause happens to carry.
   */
  readonly declaredScope: readonly string[];
}

export interface ClauseWalkReport {
  readonly clauses: readonly ClauseWalkResult[];
  readonly failed: readonly ClauseWalkResult[];
  readonly unverifiable: readonly ClauseWalkResult[];
  readonly verified: readonly ClauseWalkResult[];
  readonly ok: boolean;
  readonly message: string;
}

const SECTION_HEADING =
  /^(#{1,6})\s+(acceptance(?:\s+criteria|\s+sketch)?|done(?:\s+when)?|test)\s*$/i;
const DONE_WHEN_HEADING = /^(#{1,6})\s+done(?:\s+when)?\s*$/i;
const DONE_WHEN_INLINE = /^done\s+when\b/i;
const LABELED_AC_PREFIXES = ["test:", "acceptance:", "acceptancecriteria:"] as const;
const META_CLAUSE = /^(relates?\s+#|refs?\s+#)/i;
/** Error / Failures-shaped defect text (#5393 text-local fallback). */
const DEFECT_ERROR_CODE = /\b(?:TS|ES)\d{3,5}\b|\berror\s+TS\d+/i;
const DEFECT_FILE_COUNT_FAIL = /\b\d+\s+files?\s+fail\b/i;
const DEFECT_DIAGNOSTIC =
  /\bpossibly undefined\b|\bcannot find (?:name|module)\b|\bis not assignable\b/i;
const FILE_EXT = /\.(?:ts|tsx|js|mjs|cjs|json|md|go|py|yml|yaml|txt)$/i;
const SCRATCH_SEGMENTS = new Set([
  "tmp",
  "temp",
  ".deft-scratch",
  "node_modules",
  "scratch",
  "buffer",
]);
const EXISTENCE_CLAIM =
  /\b(?:exists?|stored on|written to|emitted? (?:at|to)|at its stated path|artifact path)\b/i;
const ABSENCE_ALTERNATION =
  "does not exist|doesn't exist|must not exist|never exists?|not exist|must be absent|must remain absent|must stay absent|should be absent|must not be present|should not exist|must not be shipped";
const NEGATED_EXISTENCE = new RegExp(`\\b(?:${ABSENCE_ALTERNATION})\\b`, "i");

function stripLeadingDotSlash(path: string): string {
  let unified = path.replace(/\\/g, "/");
  while (unified.startsWith("./")) {
    unified = unified.slice(2);
  }
  return unified;
}

function hasPathToken(text: string, token: string): boolean {
  if (token.length === 0) {
    return false;
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const isShortBare = token.length < 3 && !token.includes(".") && !token.includes("/");
  if (isShortBare) {
    // 2-char names (`ab`, `go`) are also English words. Only treat them as the
    // bound artifact when they are the subject of the absence phrase, or `./go`.
    if (token.length < 2) {
      return false;
    }
    const asSubject = new RegExp(
      `(?:^|[\\s'"\`./])${escaped}(?:\\s+\\w+){0,1}\\s+(?:${ABSENCE_ALTERNATION})\\b`,
      "i",
    );
    const asPrefixed = new RegExp(`(?:^|[\\s])\\./${escaped}(?![A-Za-z0-9._-])`);
    return asSubject.test(text) || asPrefixed.test(text);
  }
  // `./src/result.ts` must still name bound `src/result.ts`: allow a `./` prefix
  // as a boundary, not only start-of-string or a non-path character.
  return new RegExp(`(?:^|[^A-Za-z0-9_./\\\\-]|\\./)${escaped}(?![A-Za-z0-9._-])`).test(text);
}

/** True when the clause names the bound path, not some other runtime subject. */
function clauseNamesBoundArtifact(text: string, artifactPath: string): boolean {
  const unified = stripLeadingDotSlash(artifactPath);
  const candidates = [artifactPath, unified, `./${unified}`];
  const base = basename(unified);
  if (base.length > 0) {
    candidates.push(base, `./${base}`);
  }
  return candidates.some((candidate) => hasPathToken(text, candidate));
}

function isBoundArtifactAbsenceClaim(text: string, artifactPath: string): boolean {
  return NEGATED_EXISTENCE.test(text) && clauseNamesBoundArtifact(text, artifactPath);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Quote pairs on one line, left to right (#6269). A quote pairs with the next
 * quote of the same kind; the other kind inside it is part of the literal,
 * and a closing quote never opens a new pair. An apostrophe right after a
 * letter or digit is a possessive or contraction, not an opener (#4103).
 */
function quotePairs(text: string): Array<{ readonly open: number; readonly close: number }> {
  const pairs: Array<{ readonly open: number; readonly close: number }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    let open = -1;
    for (let i = cursor; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '"' || (ch === "'" && (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1] ?? "")))) {
        open = i;
        break;
      }
    }
    if (open < 0) {
      break;
    }
    const close = text.indexOf(text[open] ?? '"', open + 1);
    const newline = text.indexOf("\n", open + 1);
    if (close < 0 || (newline >= 0 && newline < close)) {
      cursor = open + 1;
      continue;
    }
    pairs.push({ open, close });
    cursor = close + 1;
  }
  return pairs;
}

/**
 * Collapse whitespace outside quoted literals and trim. Whitespace inside a
 * quoted literal is kept: the walk matches literals exactly, so collapsing
 * `"Old  Phrase"` to `"Old Phrase"` would let a removal verify while the
 * original literal is still in the file (#6269).
 */
function normalizeClauseText(text: string): string {
  let out = "";
  let cursor = 0;
  for (const { open, close } of quotePairs(text)) {
    out += text.slice(cursor, open).replace(/\s+/g, " ") + text.slice(open, close + 1);
    cursor = close + 1;
  }
  return (out + text.slice(cursor).replace(/\s+/g, " ")).trim();
}

function looksLikeFilePath(token: string): boolean {
  const t = token.trim().replace(/^['"`]|['"`]$/g, "");
  if (t.length < 3 || t.includes("://") || t.includes(" ")) {
    return false;
  }
  if (t.startsWith("plan.") || (t.includes(":") && !t.includes("/") && !t.includes("\\"))) {
    return false;
  }
  const unified = t.replace(/\\/g, "/");
  if (FILE_EXT.test(unified)) {
    return true;
  }
  return unified.includes("/") && !unified.startsWith("#");
}

function extractPathTokens(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const token = raw.trim().replace(/^['"`]|['"`]$/g, "");
    if (!looksLikeFilePath(token) || seen.has(token)) {
      return;
    }
    seen.add(token);
    found.push(token);
  };
  const backtick = /`([^`\n]{2,200})`/g;
  let match = backtick.exec(text);
  while (match !== null) {
    push(match[1] ?? "");
    match = backtick.exec(text);
  }
  const bare =
    /(?<![A-Za-z0-9_])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]+)(?![A-Za-z0-9_])/g;
  match = bare.exec(text);
  while (match !== null) {
    push(match[1] ?? "");
    match = bare.exec(text);
  }
  return found;
}

function isMetaClause(text: string): boolean {
  return META_CLAUSE.test(text.trim());
}

function collectSectionItems(text: string, headingRe: RegExp): string[] {
  const items: string[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const match = headingRe.exec(line.trim());
    if (match !== null) {
      const hashes = (match[1] ?? "#").length;
      const section = sliceAcSection(text, {
        level: hashes,
        sectionStart: offset + line.length + 1,
      });
      for (const item of parseListItems(section)) {
        const title = normalizeClauseText(stripInlineMarkdownBold(item.title));
        if (title.length > 0 && !isMetaClause(title)) {
          items.push(title);
        }
      }
    }
    offset += line.length + 1;
  }
  return items;
}

function matchLabeledAcLine(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  for (const prefix of LABELED_AC_PREFIXES) {
    if (!lower.startsWith(prefix)) {
      continue;
    }
    const body = trimmed.slice(prefix.length).trim();
    return body.length > 0 ? body : null;
  }
  return null;
}

function collectLabeledLines(text: string): string[] {
  const items: string[] = [];
  for (const line of text.split("\n")) {
    const body = matchLabeledAcLine(line);
    if (body !== null && !isMetaClause(body)) {
      items.push(normalizeClauseText(body));
    }
  }
  return items;
}

function collectPathBearingLines(text: string): string[] {
  const items: string[] = [];
  for (const item of parseListItems(text)) {
    const title = normalizeClauseText(stripInlineMarkdownBold(item.title));
    if (title.length === 0 || isMetaClause(title)) {
      continue;
    }
    if (extractPathTokens(title).length > 0) {
      items.push(title);
    }
  }
  return items;
}

/** True when clause text is Failures / error-code / diagnostic shaped (#5393). */
export function looksLikeDefectDescription(text: string): boolean {
  const normalized = normalizeClauseText(text);
  if (normalized.length === 0 || DONE_WHEN_INLINE.test(normalized)) {
    return false;
  }
  // Mixed acceptance obligation (must contain/include) wins over incidental
  // diagnostic mention so token checks still run (#5393 Greptile P1).
  if (
    /\bmust\b/i.test(normalized) &&
    /\bcontain(?:s|ing)?\b|\binclude(?:s|ing)?\b/i.test(normalized)
  ) {
    return false;
  }
  // Keep analysis prose with file:line + "failure" out of this set (#3826 fixtures).
  if (DEFECT_ERROR_CODE.test(normalized) || DEFECT_DIAGNOSTIC.test(normalized)) {
    return true;
  }
  if (DEFECT_FILE_COUNT_FAIL.test(normalized)) {
    return true;
  }
  if (/^failures?\b/i.test(normalized) || /\bfails?\s+with\b/i.test(normalized)) {
    return true;
  }
  return false;
}

/** Acceptance-shaped sentence detectors for statement scrape (#5393). */
export function looksLikeAcceptanceShaped(text: string): boolean {
  const normalized = normalizeClauseText(text);
  if (normalized.length === 0 || looksLikeDefectDescription(normalized)) {
    return false;
  }
  if (DONE_WHEN_INLINE.test(normalized)) {
    return true;
  }
  // Checklist / must claims that are not defect paste.
  if (/\bmust\b/i.test(normalized)) {
    return true;
  }
  return false;
}

function stripListMarker(line: string): string {
  return line.replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, "").trim();
}

/** Inline and heading Done-when lines (#5393). */
export function collectDoneWhenLines(text: string): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const line = normalizeClauseText(stripInlineMarkdownBold(raw));
    const key = line.toLowerCase();
    if (line.length === 0 || isMetaClause(line) || seen.has(key)) {
      return;
    }
    seen.add(key);
    items.push(line);
  };
  for (const line of collectSectionItems(text, DONE_WHEN_HEADING)) {
    push(line);
  }
  for (const raw of text.split("\n")) {
    const body = stripListMarker(stripInlineMarkdownBold(raw).trim());
    if (DONE_WHEN_INLINE.test(body)) {
      push(body);
    }
  }
  return items;
}

function collectMustAcceptanceLines(text: string): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const item of parseListItems(text)) {
    const title = normalizeClauseText(stripInlineMarkdownBold(item.title));
    if (title.length === 0 || isMetaClause(title) || !looksLikeAcceptanceShaped(title)) {
      continue;
    }
    if (!/\bmust\b/i.test(title) || DONE_WHEN_INLINE.test(title)) {
      continue;
    }
    const key = title.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    items.push(title);
  }
  return items;
}

/**
 * Resolve source_kind from stamp or text-local fallback for legacy rows (#5393).
 */
export function resolveClauseSourceKind(clause: AcceptanceClause): ClauseSourceKind {
  if (clause.source_kind === "defect-description" || clause.source_kind === "acceptance") {
    return clause.source_kind;
  }
  return looksLikeDefectDescription(clause.text) ? "defect-description" : "acceptance";
}

/**
 * Acceptance lines declared on `plan.items` (#3826).
 *
 * Prefers `item.narrative.Acceptance`, then `item.title` — criteria routinely live
 * in the title with an empty `narrative`, which is how a declared acceptance
 * surface stayed invisible to derivation on #3794 and #3819.
 */
export function collectPlanItemAcceptanceSurface(plan: Record<string, unknown>): string[] {
  if (!Array.isArray(plan.items)) {
    return [];
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const entry of plan.items) {
    const item = asRecord(entry);
    if (item === null) {
      continue;
    }
    // Skip title-follows-id clause.N / clause:N placeholders (#5193).
    if (isClauseKeyedTitleFollowsIdPlaceholder(item)) {
      continue;
    }
    const narrative = asRecord(item.narrative);
    const declared = narrative === null ? undefined : narrative.Acceptance;
    const source = isNonEmptyString(declared) ? declared : item.title;
    if (!isNonEmptyString(source)) {
      continue;
    }
    const line = normalizeClauseText(stripInlineMarkdownBold(source));
    const key = line.toLowerCase();
    if (line.length === 0 || isMetaClause(line) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    lines.push(line);
  }
  return lines;
}

/**
 * Strip `**` bold markers so clause text can match the authored field.
 * Do not strip `__` — dunder tokens such as `__init__` are identifiers (#4374).
 */
export function stripInlineMarkdownBold(text: string): string {
  return text.replace(/\*\*/g, "");
}

/** Narrative keys the activate gate and declared-key parse share (#3334 / #4374). */
export const DECLARED_ACCEPTANCE_NARRATIVE_KEYS = new Set([
  "test",
  "acceptancecriteria",
  "verification",
]);

export function normalizeAcceptanceNarrativeKey(key: string): string {
  return key.replace(/[\s_-]+/g, "").toLowerCase();
}

export interface DeclaredAcceptanceNarrativeSurface {
  /** True when at least one acceptance-shaped narrative key has a non-empty string. */
  readonly present: boolean;
  /** List items, else labeled lines, from those keys. Empty when the field is bare prose. */
  readonly lines: readonly string[];
  /** Original narrative keys that were non-empty (for named 0-clause notices). */
  readonly keys: readonly string[];
  /**
   * Parseable lines from AcceptanceCriteria only (#4867).
   * Empty when that key is absent or bare prose. Not a subset of `lines`
   * after cross-key dedupe: a line that also appears on Test still counts.
   */
  readonly acceptanceCriteriaLines: readonly string[];
}

/**
 * Parse AcceptanceCriteria / Test / Verification as a declared surface (#4374).
 *
 * List items first, else `test:` / `acceptance:` labeled lines. Bare prose in
 * the field is not a clause. The JSON key is the section delimiter — do not
 * scrape Overview or the concatenated statement blob.
 */
export function collectDeclaredAcceptanceNarrativeSurface(
  plan: Record<string, unknown>,
): DeclaredAcceptanceNarrativeSurface {
  const narratives = asRecord(plan.narratives);
  if (narratives === null) {
    return { present: false, lines: [], keys: [], acceptanceCriteriaLines: [] };
  }
  const keys: string[] = [];
  const lines: string[] = [];
  const acceptanceCriteriaLines: string[] = [];
  const seen = new Set<string>();
  const acceptanceCriteriaSeen = new Set<string>();
  for (const key of Object.keys(narratives)) {
    if (!DECLARED_ACCEPTANCE_NARRATIVE_KEYS.has(normalizeAcceptanceNarrativeKey(key))) {
      continue;
    }
    const value = narratives[key];
    if (!isNonEmptyString(value)) {
      continue;
    }
    keys.push(key);
    const fromList = parseListItems(value)
      .map((item) => normalizeClauseText(stripInlineMarkdownBold(item.title)))
      .filter((title) => title.length > 0 && !isMetaClause(title));
    const parsed = fromList.length > 0 ? fromList : collectLabeledLines(value);
    const isAcceptanceCriteria = normalizeAcceptanceNarrativeKey(key) === "acceptancecriteria";
    for (const line of parsed) {
      const dedupe = line.toLowerCase();
      if (isAcceptanceCriteria && !acceptanceCriteriaSeen.has(dedupe)) {
        acceptanceCriteriaSeen.add(dedupe);
        acceptanceCriteriaLines.push(line);
      }
      if (seen.has(dedupe)) {
        continue;
      }
      seen.add(dedupe);
      lines.push(line);
    }
  }
  return { present: keys.length > 0, lines, keys, acceptanceCriteriaLines };
}

export function formatZeroClauseAcceptanceShapedNotice(keys: readonly string[]): string {
  const listed = keys.length > 0 ? keys.join(", ") : "AcceptanceCriteria, Test, Verification";
  return (
    `0 clauses derived from acceptance-shaped narrative keys (${listed}). ` +
    "Accepted shapes: list items (`- ` / `1.`) in the declared key, or `test:` / `acceptance:` labeled lines. " +
    "Bare prose is not derivable (#4374). Do not stamp write-time plan.acceptance { none_stated: true }."
  );
}

export interface ClauseDerivationSources {
  /**
   * Declared acceptance lines from `plan.items` (#3826). When non-empty, and
   * AcceptanceCriteria has no parseable lines, this is the clause set. Item
   * titles in this list are not the clause set when AcceptanceCriteria lines
   * parse (#4867).
   */
  readonly itemSurface?: readonly string[];
  /**
   * Declared AcceptanceCriteria / Test / Verification parse (#4374). When
   * `present` is true and the item surface is empty, this is the clause set
   * even if `lines` is empty — do not fall through to statement scrape.
   * Parseable `acceptanceCriteriaLines` replace a non-empty item surface (#4867).
   */
  readonly declaredNarrative?: DeclaredAcceptanceNarrativeSurface;
}

/** Dedupe acceptance lines while preserving first-seen order. */
function uniqueAcceptanceLines(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const key = line.toLowerCase();
    if (line.length === 0 || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(line);
  }
  return out;
}

/** Acceptance lines the statement itself declares, in extractor precedence order. */
function collectStatementSurface(text: string): string[] {
  // #5393: prefer Done-when / AC / must / checklist over path-bearing Failures paste.
  // Keep explicit AC/Test/checklist alongside Done-when (do not drop criteria).
  const doneWhen = collectDoneWhenLines(text);
  const raw: string[] = [];
  const acHeading = findAcHeading(text);
  if (acHeading !== null) {
    raw.push(
      ...parseListItems(sliceAcSection(text, acHeading))
        .map((item) => normalizeClauseText(stripInlineMarkdownBold(item.title)))
        .filter((title) => title.length > 0 && !isMetaClause(title)),
    );
  }
  raw.push(...collectSectionItems(text, SECTION_HEADING));
  raw.push(...collectLabeledLines(text));
  if (doneWhen.length > 0) {
    return uniqueAcceptanceLines([...doneWhen, ...raw]);
  }
  if (raw.length === 0) {
    const mustShaped = collectMustAcceptanceLines(text);
    // Skip Failures / error-code path-bearing paste — yields 0 clauses when the
    // bug report has no Done-when / must / checklist (Claude N2 / #5393).
    // Keep non-defect path-bearing checklist items with must (do not drop Add …).
    const pathBearing = collectPathBearingLines(text).filter(
      (line) => !looksLikeDefectDescription(line),
    );
    const merged = uniqueAcceptanceLines([...mustShaped, ...pathBearing]);
    if (merged.length > 0) {
      return merged;
    }
  }
  return uniqueAcceptanceLines(raw);
}

/** Numbered independently testable clauses from the task statement (#3323). */
export function deriveAcceptanceClauses(
  taskStatement: string,
  sources: ClauseDerivationSources = {},
): AcceptanceClause[] {
  const text = taskStatement.trim();
  const itemSurface = (sources.itemSurface ?? [])
    .map((line) => normalizeClauseText(line))
    .filter((line) => line.length > 0 && !isMetaClause(line));
  const declared = sources.declaredNarrative;
  const acceptanceCriteriaLines = (declared?.acceptanceCriteriaLines ?? [])
    .map((line) => normalizeClauseText(line))
    .filter((line) => line.length > 0 && !isMetaClause(line));
  // #3826: `plan.items` stays ahead of statement scrape and of Test / Verification,
  // so a thread heading cannot become the gate. #4867: parseable
  // AcceptanceCriteria lines are the clause texts even when that item surface
  // is non-empty. Item titles are not that set. Bare prose stays off this path.
  let raw: readonly string[];
  if (itemSurface.length > 0 && acceptanceCriteriaLines.length > 0) {
    raw = acceptanceCriteriaLines;
  } else if (itemSurface.length > 0) {
    raw = itemSurface;
  } else if (declared?.present === true) {
    raw = declared.lines
      .map((line) => normalizeClauseText(line))
      .filter((line) => line.length > 0 && !isMetaClause(line));
  } else {
    raw = text.length > 0 ? collectStatementSurface(text) : [];
  }
  const seen = new Set<string>();
  const clauses: AcceptanceClause[] = [];
  for (const line of raw) {
    const key = line.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    clauses.push(buildClause(clauses.length + 1, line));
  }
  return clauses;
}

/** Stamp source_kind for defect-shaped lines that still enter the set (#5393). */
function classifyDerivedSourceKind(text: string): ClauseSourceKind | undefined {
  return looksLikeDefectDescription(text) ? "defect-description" : undefined;
}

/**
 * Clause text is untrusted: the statement is the issue body plus its whole
 * comment thread, and anyone can comment on a public issue. Lifting a path out
 * of it chose both the file `walkOne` read and the needle it matched, so a
 * third-party comment could ask the gate a question about any in-root file and
 * read the answer off the report (#3835).
 *
 * Derivation therefore binds no path at all. `walkOne` binds only what the brief
 * declares on `plan.metadata.swarm.file_scope`. Measured across the six live
 * briefs at filing, prose extraction bound two paths and verified zero clauses,
 * so this costs no verification capability.
 */
function buildClause(id: number, text: string): AcceptanceClause {
  const source_kind = classifyDerivedSourceKind(text);
  return {
    id,
    text,
    artifact_path: null,
    ambiguous: false,
    ...(source_kind !== undefined ? { source_kind } : {}),
  };
}

export function readAcceptanceClauses(acceptance: unknown): AcceptanceClause[] {
  const rec = asRecord(acceptance);
  if (rec === null || !Array.isArray(rec.clauses)) {
    return [];
  }
  const out: AcceptanceClause[] = [];
  for (const [index, entry] of rec.clauses.entries()) {
    const row = asRecord(entry);
    if (row === null) {
      continue;
    }
    const text = isNonEmptyString(row.text) ? normalizeClauseText(row.text) : "";
    if (text.length === 0) {
      continue;
    }
    const artifact = isNonEmptyString(row.artifact_path)
      ? row.artifact_path.trim()
      : isNonEmptyString(row.artifactPath)
        ? row.artifactPath.trim()
        : null;
    const readings = Array.isArray(row.readings)
      ? row.readings
          .map((reading) => {
            const rr = asRecord(reading);
            if (rr === null || !isNonEmptyString(rr.text)) {
              return null;
            }
            const path = isNonEmptyString(rr.artifact_path)
              ? rr.artifact_path.trim()
              : isNonEmptyString(rr.artifactPath)
                ? rr.artifactPath.trim()
                : null;
            return { text: rr.text.trim(), artifact_path: path };
          })
          .filter((r): r is AcceptanceClauseReading => r !== null)
      : [];
    const ambiguous = row.ambiguous === true || readings.length > 1;
    const chosen =
      typeof row.chosen_reading === "number"
        ? row.chosen_reading
        : typeof row.chosenReading === "number"
          ? row.chosenReading
          : 0;
    const chosenPath =
      ambiguous && readings[chosen] !== undefined ? readings[chosen].artifact_path : artifact;
    const sourceKind =
      row.source_kind === "defect-description" || row.source_kind === "acceptance"
        ? row.source_kind
        : row.sourceKind === "defect-description" || row.sourceKind === "acceptance"
          ? row.sourceKind
          : undefined;
    out.push({
      id: typeof row.id === "number" && row.id > 0 ? row.id : index + 1,
      text,
      artifact_path: chosenPath,
      ambiguous,
      ...(readings.length > 0 ? { readings, chosen_reading: chosen } : {}),
      ...(sourceKind !== undefined ? { source_kind: sourceKind } : {}),
    });
  }
  return out;
}

export function serializeAcceptanceClauses(
  clauses: readonly AcceptanceClause[],
): Record<string, unknown>[] {
  return clauses.map((clause) => {
    const row: Record<string, unknown> = {
      id: clause.id,
      text: clause.text,
      artifact_path: clause.artifact_path,
      ambiguous: clause.ambiguous,
    };
    if (clause.ambiguous && clause.readings !== undefined) {
      row.readings = clause.readings.map((reading) => ({
        text: reading.text,
        artifact_path: reading.artifact_path,
      }));
      row.chosen_reading = clause.chosen_reading ?? 0;
    }
    if (clause.source_kind !== undefined) {
      row.source_kind = clause.source_kind;
    }
    return row;
  });
}

/**
 * When no commands are stated, stamp derived clauses onto plan.acceptance
 * and promote source_rung to derived. Leaves stated-command acceptance alone.
 */
export function stampDerivedClausesOnAcceptance(
  plan: Record<string, unknown>,
  taskStatement: string,
): { readonly plan: Record<string, unknown>; readonly clauses: readonly AcceptanceClause[] } {
  const rec = asRecord(plan.acceptance);
  if (rec === null) {
    return { plan, clauses: [] };
  }
  if (rec.none_stated !== true) {
    return { plan, clauses: [] };
  }
  const commands = rec.commands;
  if (Array.isArray(commands) && commands.length > 0) {
    return { plan, clauses: [] };
  }
  const clauses = deriveAcceptanceClauses(taskStatement, {
    itemSurface: collectPlanItemAcceptanceSurface(plan),
    declaredNarrative: collectDeclaredAcceptanceNarrativeSurface(plan),
  });
  if (clauses.length === 0) {
    return { plan, clauses: [] };
  }
  return {
    plan: {
      ...plan,
      acceptance: {
        ...rec,
        none_stated: true,
        source_rung: "derived",
        derived_reason: `derived ${clauses.length} independently testable clauses from the task statement before product edit (#3323)`,
        clauses: serializeAcceptanceClauses(clauses),
      },
    },
    clauses,
  };
}

export function isScratchArtifactPath(artifactPath: string): boolean {
  const unified = artifactPath.replace(/\\/g, "/").toLowerCase();
  return unified.split("/").some((seg) => SCRATCH_SEGMENTS.has(seg));
}

/**
 * Repo-relative comparison form: forward slashes, no `./` prefix, no trailing slash.
 *
 * Segment-split rather than regex-replaced: the inputs include clause text a
 * commenter wrote, and the anchored slash-run patterns this replaced backtrack
 * quadratically on a long run of separators (`js/polynomial-redos`).
 */
function normalizeScopePath(value: string): string {
  const unified = value.trim().split("\\").join("/");
  const rooted = unified.startsWith("/") ? "/" : "";
  const segments = unified.split("/").filter((segment) => segment.length > 0);
  if (rooted.length === 0 && segments[0] === ".") {
    segments.shift();
  }
  return rooted + segments.join("/");
}

/**
 * The declared artifact surface for a brief: `plan.metadata.swarm.file_scope`.
 *
 * This is the only surface the walk reads from (#3835). It sits inside the
 * xBRIEF, so a GitHub commenter cannot write it, and it is already gated by the
 * #3145 approved-scope digest and `humanApproval` stamp.
 */
export function readDeclaredArtifactScope(plan: unknown): string[] {
  const swarm = asRecord(asRecord(asRecord(plan)?.metadata)?.swarm);
  if (swarm === null || !Array.isArray(swarm.file_scope)) {
    return [];
  }
  const declared = new Set<string>();
  for (const entry of swarm.file_scope) {
    if (!isNonEmptyString(entry)) {
      continue;
    }
    const normalized = normalizeScopePath(entry);
    if (normalized.length > 0) {
      declared.add(normalized);
    }
  }
  return [...declared];
}

/**
 * True when a non-glob path is in declared file_scope (#4840 / #3835).
 * Glob entries match via `matchAny`. Unstarred entries stay directory prefixes
 * (`classifyGlob` prefix/depth). Glob-shaped pointers are refused here; walk's
 * `statSync.isFile` then fails directories.
 */
export function isDeclaredArtifactPath(
  artifactPath: string,
  declaredScope: readonly string[],
): boolean {
  const candidate = normalizeScopePath(artifactPath);
  if (candidate.length === 0 || candidate === ".." || candidate.startsWith("../")) {
    return false;
  }
  if (hasGlobMagic(candidate)) {
    return false;
  }
  if (matchAny(declaredScope, candidate)) {
    return true;
  }
  return declaredScope.some((raw) => {
    if (hasGlobMagic(raw)) {
      return false;
    }
    const entry = normalizeScopePath(raw);
    return entry.length > 0 && (candidate === entry || candidate.startsWith(`${entry}/`));
  });
}

function isContained(root: string, child: string): boolean {
  const rel = relative(resolve(root), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** File-token shape: non-glob path. Bind still refuses glob-shaped pointers. */
export function isFileShapedPointer(path: string): boolean {
  const candidate = normalizeScopePath(path);
  return candidate.length > 0 && !hasGlobMagic(candidate);
}

/** Stamp's isFile check: refuse directories, missing paths, and symlink escape. */
function isShippedFilePointer(projectRoot: string, pointer: string): boolean {
  const abs = resolve(projectRoot, pointer);
  if (!isContained(projectRoot, abs)) {
    return false;
  }
  try {
    const info = lstatSync(abs);
    if (!info.isFile() && !info.isSymbolicLink()) {
      return false;
    }
    const projectReal = realpathSync(projectRoot);
    const pointerReal = realpathSync(abs);
    const rel = relative(projectReal, pointerReal);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      return false;
    }
    return statSync(pointerReal).isFile();
  } catch {
    return false;
  }
}

/**
 * Promotion bind matcher (#4840 / #4008).
 * Glob-shaped pointers are refused. An existing directory is refused.
 * A missing matchAny path may bind so promotion can name a future in-scope
 * file. Existing targets reuse stamp realpath containment so an in-repo
 * symlink that escapes the project cannot bind. Stamp and walk still
 * require a contained regular file.
 */
export function isBindableMatchAnyFilePointer(
  path: string,
  declaredScope: readonly string[],
  projectRoot: string,
): boolean {
  const candidate = normalizeScopePath(path);
  if (!isFileShapedPointer(candidate) || !matchAny(declaredScope, candidate)) {
    return false;
  }
  const abs = resolve(projectRoot, candidate);
  if (!isContained(projectRoot, abs)) {
    return false;
  }
  try {
    if (!existsSync(abs)) {
      return true;
    }
    return isShippedFilePointer(projectRoot, candidate);
  } catch {
    return false;
  }
}

/** Stamp matcher: bindable shape plus a contained regular file (#4840). */
export function isMatchAnyFilePointer(
  path: string,
  declaredScope: readonly string[],
  projectRoot: string,
): boolean {
  const candidate = normalizeScopePath(path);
  return (
    isFileShapedPointer(candidate) &&
    matchAny(declaredScope, candidate) &&
    isShippedFilePointer(projectRoot, candidate)
  );
}

export type ClauseBindFailureKind = "unbound-path" | "ambiguous-scope" | "undeclared-binding";

export interface ClauseBindFailure {
  readonly id: number;
  readonly text: string;
  readonly kind: ClauseBindFailureKind;
  readonly detail: string;
}

export interface ClauseFileScopeBindResult {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly clauses: readonly AcceptanceClause[];
  readonly failures: readonly ClauseBindFailure[];
  readonly message: string;
}

type BoundPathResult =
  | { readonly ok: true; readonly path: string | null }
  | { readonly ok: false; readonly kind: ClauseBindFailureKind; readonly detail: string };

function isPathContinueChar(ch: string): boolean {
  return ch.length === 1 && /[A-Za-z0-9_./\\-]/.test(ch);
}

function memberNeedles(member: string): string[] {
  const unix = member.split("\\").join("/");
  const win = unix.split("/").join("\\");
  const out = new Set<string>();
  for (const base of [unix, win]) {
    out.add(base);
    out.add(`./${base}`);
    out.add(`.\\${base}`);
    out.add(`${base}/`);
    out.add(`${base}\\`);
    out.add(`./${base}/`);
    out.add(`.\\${base}\\`);
  }
  return [...out];
}

/** Exact declared member in clause text, including extensionless directory paths. */
function memberAppearsInText(text: string, member: string): boolean {
  if (member.length < 2) {
    return false;
  }
  const needles = memberNeedles(member);
  for (const needle of needles) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(needle, from);
      if (idx < 0) {
        break;
      }
      const before = idx === 0 ? "" : (text[idx - 1] ?? "");
      const after = text[idx + needle.length] ?? "";
      if (!isPathContinueChar(before) && !isPathContinueChar(after)) {
        return true;
      }
      from = idx + 1;
    }
  }
  return false;
}

function uniqueMatchAnyFileHits(
  tokens: readonly string[],
  declared: readonly string[],
  text: string,
  projectRoot: string,
): string[] {
  const hits = new Set<string>();
  for (const token of tokens) {
    const normalized = normalizeScopePath(token);
    if (isBindableMatchAnyFilePointer(normalized, declared, projectRoot)) {
      hits.add(normalized);
    }
  }
  for (const member of declared) {
    const normalized = normalizeScopePath(member);
    if (!isBindableMatchAnyFilePointer(normalized, declared, projectRoot)) {
      continue;
    }
    if (memberAppearsInText(text, member) || memberAppearsInText(text, normalized)) {
      hits.add(normalized);
    }
  }
  return [...hits];
}

function bindStoredOrTokens(
  storedPath: string | null,
  text: string,
  declared: readonly string[],
  projectRoot: string,
): BoundPathResult {
  if (storedPath !== null && storedPath.trim().length > 0) {
    const normalized = normalizeScopePath(storedPath);
    if (isBindableMatchAnyFilePointer(normalized, declared, projectRoot)) {
      return { ok: true, path: normalized };
    }
    return {
      ok: false,
      kind: "undeclared-binding",
      detail: `${storedPath} is not a non-glob matchAny file under plan.metadata.swarm.file_scope`,
    };
  }
  const tokens = extractPathTokens(text);
  const hits = uniqueMatchAnyFileHits(tokens, declared, text, projectRoot);
  if (hits.length === 1) {
    return { ok: true, path: hits[0] ?? null };
  }
  if (hits.length > 1) {
    return {
      ok: false,
      kind: "ambiguous-scope",
      detail: `names more than one file_scope member: ${hits.join(", ")}`,
    };
  }
  if (tokens.length > 0) {
    return {
      ok: false,
      kind: "unbound-path",
      detail: `names ${tokens.join(", ")} which is not a non-glob matchAny file under file_scope`,
    };
  }
  return { ok: true, path: null };
}

function bindOneClause(
  clause: AcceptanceClause,
  declared: readonly string[],
  projectRoot: string,
):
  | { readonly ok: true; readonly clause: AcceptanceClause; readonly changed: boolean }
  | { readonly ok: false; readonly failure: ClauseBindFailure } {
  const readings = clause.readings;
  if (readings !== undefined && readings.length > 0) {
    const boundReadings: AcceptanceClauseReading[] = [];
    let changed = false;
    for (const reading of readings) {
      const result = bindStoredOrTokens(reading.artifact_path, reading.text, declared, projectRoot);
      if (result.ok === false) {
        return {
          ok: false,
          failure: {
            id: clause.id,
            text: clause.text,
            kind: result.kind,
            detail: result.detail,
          },
        };
      }
      if (result.path !== reading.artifact_path) {
        changed = true;
      }
      boundReadings.push({ text: reading.text, artifact_path: result.path });
    }
    const chosen = clause.chosen_reading ?? 0;
    const chosenPath =
      boundReadings[chosen]?.artifact_path ?? boundReadings[0]?.artifact_path ?? null;
    if (chosenPath !== clause.artifact_path) {
      changed = true;
    }
    return {
      ok: true,
      changed,
      clause: {
        ...clause,
        artifact_path: chosenPath,
        readings: boundReadings,
      },
    };
  }
  const result = bindStoredOrTokens(clause.artifact_path, clause.text, declared, projectRoot);
  if (result.ok === false) {
    return {
      ok: false,
      failure: {
        id: clause.id,
        text: clause.text,
        kind: result.kind,
        detail: result.detail,
      },
    };
  }
  return {
    ok: true,
    changed: result.path !== clause.artifact_path,
    clause: { ...clause, artifact_path: result.path },
  };
}

function formatBindFailures(failures: readonly ClauseBindFailure[]): string {
  const lines = [
    "Refusing promote: a derived clause is not bound to a declared file_scope path (#4008).",
  ];
  for (const failure of failures) {
    lines.push(`  clause ${failure.id}: ${failure.detail}`);
  }
  lines.push(
    "  remedy: set artifact_path to a non-glob file that matchAny(file_scope) accepts, or name that file in the clause. Glob-shaped pointers and directory stand-ins are refused. Basename matching is refused.",
  );
  return lines.join("\n");
}

/**
 * Bind derived clauses to non-glob `matchAny` files under file_scope (#4008 / #4840).
 *
 * Empty declared scope is a no-op: there is no approved member to bind to.
 * Glob-shaped stored paths, extracted tokens, and declared-member text hits
 * are refused. A matchAny path becomes `artifact_path` even when the file is
 * still missing (promotion-time future file). Existing directories are not
 * copied. Stamp and walk still require a contained regular file. Basename
 * matching stays refused.
 */
export function bindClausesToDeclaredScope(
  clauses: readonly AcceptanceClause[],
  declaredScope: readonly string[],
  projectRoot: string,
): ClauseFileScopeBindResult {
  const declared = declaredScope
    .map((entry) => normalizeScopePath(entry))
    .filter((entry) => entry.length > 0);
  if (declared.length === 0 || clauses.length === 0) {
    return { ok: true, changed: false, clauses, failures: [], message: "" };
  }
  const next: AcceptanceClause[] = [];
  const failures: ClauseBindFailure[] = [];
  let changed = false;
  let boundCount = 0;
  for (const clause of clauses) {
    const bound = bindOneClause(clause, declared, projectRoot);
    if (bound.ok === false) {
      failures.push(bound.failure);
      next.push(clause);
      continue;
    }
    if (bound.changed) {
      changed = true;
    }
    if (bound.clause.artifact_path !== null) {
      boundCount += 1;
    }
    next.push(bound.clause);
  }
  if (failures.length > 0) {
    return {
      ok: false,
      changed: false,
      clauses,
      failures,
      message: formatBindFailures(failures),
    };
  }
  return {
    ok: true,
    changed,
    clauses: next,
    failures: [],
    message: changed
      ? `bound ${boundCount} clause(s) to plan.metadata.swarm.file_scope (#4008)`
      : "",
  };
}

/**
 * Quoted literals a clause asks the walk to find verbatim in the artifact.
 *
 * Apostrophe and double-quote are separate delimiter classes. An apostrophe
 * immediately after alphanumeric is a possessive or contraction, not a quote
 * opener. Pairing those as one class captured fragments that cannot exist
 * in the artifact and false-FAILED correct work (#4103).
 */
export function extractExpectedTokens(clause: AcceptanceClause): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const span of extractQuotedSpans(clause)) {
    if (!span.pathLike && !seen.has(span.token)) {
      seen.add(span.token);
      tokens.push(span.token);
    }
  }
  return tokens;
}

/** One quoted literal and where it sits in the clause text (#6269). */
export interface QuotedSpan {
  readonly token: string;
  /** Index of the opening quote character in `clause.text`. */
  readonly start: number;
  /** Index just past the closing quote character. */
  readonly end: number;
  /**
   * The literal is file-path shaped or is the bound path. The presence check
   * skips these; a removal sentence can still name one as its object.
   */
  readonly pathLike: boolean;
}

/**
 * Every quoted literal in the clause, in text order, with its position.
 *
 * Unlike `extractExpectedTokens`, a literal quoted twice yields two spans:
 * polarity is assigned per span, so spans are not deduped before that (#6269).
 */
export function extractQuotedSpans(clause: AcceptanceClause): QuotedSpan[] {
  const text = clause.text;
  const spans: QuotedSpan[] = [];
  for (const { open, close } of quotePairs(text)) {
    const raw = text.slice(open + 1, close);
    const token = raw.trim();
    if (raw.length >= 3 && raw.length <= 80 && token.length > 0) {
      const pathLike = token === clause.artifact_path || looksLikeFilePath(token);
      spans.push({ token, start: open, end: close + 1, pathLike });
    }
  }
  return spans;
}

/** A quoted literal a negation governs: set aside, not checked (#7170). */
export interface SetAsideSpan {
  readonly token: string;
  /** The negation phrase that governs the literal, as written in the clause. */
  readonly cue: string;
}

/**
 * Polarity of a clause's quoted literals (#6269).
 *
 * - `none`: no quoted literal left to check, so no token oracle. `setAside`
 *   lists negated literals when every literal was set aside (#7170).
 * - `presence`: no removal wording; every literal must be present, except the
 *   negated literals in `setAside`, which are not checked (#7170).
 * - `absence`: the clause is one closed removal or replace sentence.
 * - `unresolved`: removal wording outside the closed grammar. The walk returns
 *   adjudicable `unverifiable`, which keeps `ok` false and never verifies.
 */
export type QuotedTokenPolarity =
  | { readonly kind: "none"; readonly setAside?: readonly SetAsideSpan[] }
  | {
      readonly kind: "presence";
      readonly present: readonly string[];
      readonly setAside?: readonly SetAsideSpan[];
    }
  | {
      readonly kind: "absence";
      readonly absent: readonly string[];
      readonly present: readonly string[];
    }
  | { readonly kind: "unresolved"; readonly reason: string };

export const SUPPORTED_TOKEN_ABSENCE_FORMS =
  'Removes|Deletes|Drops|Recuts "X" [from PATH]; PATH no longer contains "X"; ' +
  'Replaces "X" with "Y" [in PATH]';

const REMOVAL_WORD =
  /\b(?:remov(?:e|es|ed|ing)|delet(?:e|es|ed|ing)|drop(?:s|ped|ping)?|recut(?:s|ting)?|replac(?:e|es|ed|ing)|no\s+longer\s+contains?)\b/i;
const NEGATED_REMOVAL =
  /\b(?:not|never|no|without|cannot|nor)\s+(?:\w+\s+){0,2}?(?:remov|delet|drop|recut|replac)\w*\b|n't\s+(?:\w+\s+){0,2}?(?:remov|delet|drop|recut|replac)\w*\b/i;
const SPAN_MARK = "\u0000";
const PATH_REF = "(`[^`\\n]+`|\"[^\"\\n]+\"|'[^'\\n]+'|\\S+)";
const MARK = `${SPAN_MARK}(\\d+)${SPAN_MARK}`;
const REMOVAL_FORM = new RegExp(
  `^(?:removes?|deletes?|drops?|recuts?)\\s+${MARK}(?:\\s+from\\s+${PATH_REF})?$`,
  "i",
);
const NO_LONGER_FORM = new RegExp(`^${PATH_REF}\\s+no\\s+longer\\s+contains\\s+${MARK}$`, "i");
const REPLACE_FORM = new RegExp(
  `^replaces?\\s+${MARK}\\s+with\\s+${MARK}(?:\\s+in\\s+${PATH_REF})?$`,
  "i",
);
const PRESENCE_VERB = /\b(?:adds?|keeps?|retains?|includes?|inserts?)\b/gi;
const BARE_REPLACE = /\breplac(?:e|es|ed|ing)\b/i;
const WITH_WORD = /\bwith\b/i;

// #7170 negation operator rule. A literal is set aside (not checked, never
// inverted) only when a negation is its operator: right before it, one display
// verb away, or right after it in the `is never shown` / `must not appear` form.
const NEGATION_CUE =
  "(?:never|not|no|nor|cannot|without|instead\\s+of|rather\\s+than|[a-z]+n['’]t)";
const DISPLAY_VERB =
  "(?:show(?:s|n|ed|ing)?|display(?:s|ed|ing)?|render(?:s|ed|ing)?|print(?:s|ed|ing)?|" +
  "emit(?:s|ted|ting)?|log(?:s|ged|ging)?|return(?:s|ed|ing)?|contain(?:s|ed|ing)?|" +
  "include(?:s|d|ing)?|appear(?:s|ed|ing)?|output(?:s|ted|ting)?|say(?:s|ing)?|said|" +
  "write(?:s)?|writing|wrote|written)";
const NEGATION_AUX = "(?:is|are|was|were|must|should|does|do|did|will|can|may|[a-z]+n['’]t)";
/**
 * A cue is a prose word: it starts the clause or follows whitespace or an
 * opening parenthesis. `--not`, `scope:never` or a backtick-led word is not one.
 */
const NEGATION_CUE_START = "(?:^|[\\s(])";
/** Text before a span ends in a cue, with at most one display verb between. */
const NEGATION_BEFORE = new RegExp(
  `${NEGATION_CUE_START}(${NEGATION_CUE}(?:\\s+${DISPLAY_VERB})?)\\s+$`,
  "i",
);
/** Two negations before a span (`cannot not show`) keep the presence check. */
const DOUBLE_NEGATION_BEFORE = new RegExp(
  `${NEGATION_CUE_START}${NEGATION_CUE}\\s+(?:${NEGATION_AUX}\\s+)?${NEGATION_CUE}(?:\\s+${DISPLAY_VERB})?\\s+$`,
  "i",
);
/** Text after a span: optional auxiliary, not or never, optional be, display verb. */
const NEGATION_AFTER = new RegExp(
  `^\\s+((?:${NEGATION_AUX}\\s+)?(?:not|never)\\s+(?:(?:be|been)\\s+)?${DISPLAY_VERB})\\b`,
  "i",
);
/** Two negations after a span (`doesn't not appear`) keep the presence check. */
const DOUBLE_NEGATION_AFTER = /^\s+(?:[a-z]+n['’]t|cannot)\s+(?:not|never)\b/i;
/** Spans joined only by a comma, or, and, or nor share the earlier cue. */
const NEGATION_JOIN = /^\s*,?\s*(?:(?:or|and|nor)\s*)?$/i;

/**
 * Negation cue for each span a negation governs (#7170), by span index. Any
 * other word, punctuation, quoted span or code span between ends the rule,
 * so `not only`, `no change to`, `without breaking`, `never omit` and
 * `never fails to show` keep the presence check.
 */
function negationGovernedSpans(text: string, spans: readonly QuotedSpan[]): Map<number, string> {
  const governed = new Map<number, string>();
  // A literal inside inline code is part of a code example; no cue governs it.
  const codeRanges = [...text.matchAll(/`[^`\n]*`/g)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
  let carried: string | null = null;
  spans.forEach((span, i) => {
    if (codeRanges.some((r) => span.start > r.start && span.start < r.end)) {
      carried = null;
      return;
    }
    const before = text.slice(i === 0 ? 0 : (spans[i - 1]?.end ?? 0), span.start);
    const after = text.slice(span.end, spans[i + 1]?.start ?? text.length);
    const pre = NEGATION_BEFORE.exec(before);
    let cue: string | null = null;
    if (pre !== null && !DOUBLE_NEGATION_BEFORE.test(before)) {
      cue = (pre[1] ?? "").replace(/\s+/g, " ");
    } else if (pre === null && carried !== null && NEGATION_JOIN.test(before)) {
      cue = carried;
    }
    carried = cue;
    if (cue === null && !DOUBLE_NEGATION_AFTER.test(after)) {
      const post = NEGATION_AFTER.exec(after);
      if (post !== null) {
        cue = (post[1] ?? "").replace(/\s+/g, " ");
      }
    }
    if (cue !== null) {
      governed.set(i, cue);
    }
  });
  return governed;
}

/** True when a grammar PATH is the bound artifact path, exactly after normalization. */
function pathRefNamesArtifact(ref: string, artifactPath: string | null): boolean {
  if (artifactPath === null) {
    return false;
  }
  const cleaned = stripLeadingDotSlash(ref.trim().replace(/^[`"']|[`"']$/g, ""));
  return cleaned.length > 0 && cleaned === stripLeadingDotSlash(artifactPath);
}

function spanToken(spans: readonly QuotedSpan[], index: string | undefined): string {
  return spans[Number(index)]?.token ?? "";
}

/** A grammar PATH may be a quoted path span (a mark) or bare text. */
function resolvePathRef(ref: string, spans: readonly QuotedSpan[]): string {
  const mark = new RegExp(`^${MARK}$`).exec(ref);
  return mark === null ? ref : spanToken(spans, mark[1]);
}

/** Clause text with each quoted span replaced by a numbered mark. */
function markSpans(text: string, spans: readonly QuotedSpan[]): string {
  let out = "";
  let cursor = 0;
  spans.forEach((span, i) => {
    out += `${text.slice(cursor, span.start)}${SPAN_MARK}${i}${SPAN_MARK}`;
    cursor = span.end;
  });
  return out + text.slice(cursor);
}

/** Why removal wording did not resolve; for the detail line only. */
function unresolvedReason(masked: string, spans: readonly QuotedSpan[]): string {
  if (NEGATED_REMOVAL.test(masked)) {
    return "negated removal verb";
  }
  if (BARE_REPLACE.test(masked) && !WITH_WORD.test(masked)) {
    return "replace with no with";
  }
  const tokens = spans.map((span) => span.token);
  if (new Set(tokens).size < tokens.length) {
    return "the same literal is quoted more than once";
  }
  const verbs =
    (masked.match(new RegExp(REMOVAL_WORD.source, "gi")) ?? []).length +
    (masked.match(PRESENCE_VERB) ?? []).length;
  if (verbs > 1) {
    return "more than one governing verb";
  }
  return "the removal object is not exactly one quoted span in a supported form";
}

/**
 * Assign polarity to each quoted span from a closed sentence grammar (#6269).
 *
 * The whole clause must be one supported sentence for any span to be absent.
 * A removal word anywhere else never flips polarity; it leaves the clause
 * unresolved. Spans in a clause with no removal wording keep the presence check.
 */
export function classifyQuotedTokenPolarity(clause: AcceptanceClause): QuotedTokenPolarity {
  const spans = extractQuotedSpans(clause);
  const names = (ref: string): boolean =>
    pathRefNamesArtifact(resolvePathRef(ref, spans), clause.artifact_path);
  // A quoted bound path only names the file; it is never a literal to check.
  const objects = spans.filter(
    (span) => !(span.pathLike && pathRefNamesArtifact(span.token, clause.artifact_path)),
  );
  // Removal wording counts only outside quoted literals, inline code, and
  // path- or command-shaped words (`docs/remove-me.md`, `scope:remove`).
  // A colon or period at a word's end is prose punctuation, not a command.
  const masked = markSpans(clause.text, spans)
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\S*(?:[/\\]|\w[-.:]\w)\S*/g, " ");
  if (!REMOVAL_WORD.test(masked)) {
    // #7170: a literal whose operator is a negation is set aside, never inverted.
    const governed = negationGovernedSpans(clause.text, spans);
    const checked = [
      ...new Set(spans.filter((s, i) => !s.pathLike && !governed.has(i)).map((s) => s.token)),
    ];
    const setAside: SetAsideSpan[] = [];
    spans.forEach((span, i) => {
      const cue = governed.get(i);
      const known = checked.includes(span.token) || setAside.some((s) => s.token === span.token);
      if (cue !== undefined && !span.pathLike && !known) {
        setAside.push({ token: span.token, cue });
      }
    });
    const extra = setAside.length > 0 ? { setAside } : {};
    return checked.length > 0
      ? { kind: "presence", present: checked, ...extra }
      : { kind: "none", ...extra };
  }
  const unresolved = (reason: string): QuotedTokenPolarity => ({ kind: "unresolved", reason });
  // One complete sentence: the whole clause, less one trailing period.
  const sentence = normalizeClauseText(markSpans(clause.text, spans)).replace(/\.$/, "").trimEnd();
  if (objects.length === 0) {
    // The only quoted literal is the bound path. As a location
    // (`Removes stale rows from "docs/x.md"`) it carries no token oracle. As
    // the object of a closed form it would assert file deletion, which a
    // token check cannot prove, so it blocks rather than escaping as `none`.
    const governed =
      REMOVAL_FORM.test(sentence) || NO_LONGER_FORM.test(sentence) || REPLACE_FORM.test(sentence);
    return governed
      ? unresolved("the removal object is the bound artifact path, not a literal in it")
      : { kind: "none" };
  }
  const removal = REMOVAL_FORM.exec(sentence);
  if (removal !== null) {
    const ref = removal[2];
    if (ref !== undefined && !names(ref)) {
      return unresolved("the removal names a path other than the bound artifact");
    }
    return { kind: "absence", absent: [spanToken(spans, removal[1])], present: [] };
  }
  const noLonger = NO_LONGER_FORM.exec(sentence);
  if (noLonger !== null) {
    if (!names(noLonger[1] ?? "")) {
      return unresolved("the no-longer-contains subject is not the bound artifact");
    }
    return { kind: "absence", absent: [spanToken(spans, noLonger[2])], present: [] };
  }
  const replace = REPLACE_FORM.exec(sentence);
  if (replace !== null) {
    const ref = replace[3];
    if (ref !== undefined && !names(ref)) {
      return unresolved("the replace names a path other than the bound artifact");
    }
    const from = spanToken(spans, replace[1]);
    const to = spanToken(spans, replace[2]);
    if (from === to) {
      return unresolved("the replaced literal equals its replacement");
    }
    return { kind: "absence", absent: [from], present: [to] };
  }
  return unresolved(unresolvedReason(masked, objects));
}

/** One bound file as seen from one tree (#7432). */
type BoundFileView =
  | { readonly state: "absent" }
  | { readonly state: "not-file" }
  | { readonly state: "unreadable"; readonly detail: string }
  | {
      readonly state: "file";
      readonly read: () =>
        | { readonly ok: true; readonly body: string }
        | {
            readonly ok: false;
            readonly detail: string;
          };
    };

const MERGE_COMMIT_SHAPE = /^[0-9a-f]{7,64}$/i;
const REGULAR_BLOB_MODES = new Set(["100644", "100755"]);
const MERGE_TREE_MAX_BUFFER = 64 * 1024 * 1024;

function defaultMergeTreeGit(cwd: string, args: readonly string[]): GitRunResult {
  const out = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: MERGE_TREE_MAX_BUFFER,
  });
  return {
    code: typeof out.status === "number" ? out.status : 1,
    stdout: typeof out.stdout === "string" ? out.stdout : "",
    stderr: typeof out.stderr === "string" ? out.stderr : "",
  };
}

function viewWorkingTreeFile(abs: string, artifactPath: string): BoundFileView {
  if (!existsSync(abs)) {
    return { state: "absent" };
  }
  try {
    if (!statSync(abs).isFile()) {
      return { state: "not-file" };
    }
  } catch {
    return { state: "unreadable", detail: `artifact unreadable at stated path ${artifactPath}` };
  }
  return {
    state: "file",
    read: () => {
      try {
        return { ok: true, body: readFileSync(abs, "utf8") };
      } catch {
        return { ok: false, detail: `artifact unreadable at stated path ${artifactPath}` };
      }
    },
  };
}

/**
 * Read one bound file from the delivered merge commit (#7432). One reader for
 * existence, type and content: `git --no-replace-objects` (`ls-tree` probe,
 * then `show <oid>:<path>` with the merge commit as the oid, the pattern in
 * `freshness/generation-gate.ts`), through an injected `runGit`.
 * Only regular blobs (100644 / 100755) count as a shipped file. An unreadable
 * commit or object is `unreadable` with a fetch remedy; it is never read from
 * the checkout.
 */
function viewMergeTreeFile(
  projectRoot: string,
  source: MergeTreeSource,
  artifactPath: string,
): BoundFileView {
  const runGit = source.runGit ?? defaultMergeTreeGit;
  const commit = source.commit.trim();
  const fetchRemedy =
    `the delivered merge commit ${commit} is not readable here; run ` +
    `\`git fetch origin ${commit}\` (or \`git fetch origin\`) and retry — the checkout is not used as a fallback`;
  if (!MERGE_COMMIT_SHAPE.test(commit)) {
    return { state: "unreadable", detail: `delivered merge commit is not a commit id: ${commit}` };
  }
  // One normalized path for the probe, the name match and the read (no `./`
  // prefix, no doubled slash). `ls-tree` and `show <oid>:./<path>` both resolve
  // relative to the project root, so a project nested in a larger repo reads
  // the same file in both.
  const path = normalizeScopePath(artifactPath);
  const listed = runGit(projectRoot, [
    "--no-optional-locks",
    "--no-replace-objects",
    "ls-tree",
    "-z",
    commit,
    "--",
    path,
  ]);
  if (listed.code !== 0) {
    return { state: "unreadable", detail: fetchRemedy };
  }
  const entry = listed.stdout
    .split("\0")
    .filter((line) => line.length > 0)
    .map((line) => {
      const tab = line.indexOf("\t");
      return tab < 0 ? null : { meta: line.slice(0, tab).split(" "), name: line.slice(tab + 1) };
    })
    .find((row) => row !== null && row.name === path);
  if (entry === undefined || entry === null) {
    return { state: "absent" };
  }
  const [mode = "", type = ""] = entry.meta;
  if (type !== "blob" || !REGULAR_BLOB_MODES.has(mode)) {
    return { state: "not-file" };
  }
  return {
    state: "file",
    read: () => {
      const shown = runGit(projectRoot, [
        "--no-optional-locks",
        "--no-replace-objects",
        "show",
        `${commit}:./${path}`,
      ]);
      return shown.code === 0
        ? { ok: true, body: shown.stdout }
        : { ok: false, detail: `${artifactPath}: ${fetchRemedy}` };
    },
  };
}

/** Lexical containment for a tree path: no absolute path, no `..` segment (#7432). */
function isContainedTreePath(artifactPath: string): boolean {
  const path = artifactPath.replace(/\\/g, "/");
  return !isAbsolute(path) && !path.startsWith("/") && !path.split("/").includes("..");
}

function walkOne(
  clause: AcceptanceClause,
  projectRoot: string,
  declaredScope: readonly string[],
  mergeTree?: MergeTreeSource,
): ClauseWalkResult {
  const artifactPath = clause.artifact_path;
  if (artifactPath === null || artifactPath.trim().length === 0) {
    return {
      id: clause.id,
      text: clause.text,
      artifact_path: artifactPath,
      outcome: "unverifiable",
      detail: "no artifact path bound",
      adjudicable: false,
    };
  }
  // #3835: every filesystem touch below this line — existence, stat, and the
  // token read — is gated here. A path the brief did not declare is refused
  // before the walk learns anything about it, and the refusal detail is a
  // function of the path alone, so a rejected clause reports the same thing
  // whatever needle it carries. Filtering the shape of the path upstream was
  // measured to narrow this by zero; this is the line that closes it.
  if (!isDeclaredArtifactPath(artifactPath, declaredScope)) {
    return {
      id: clause.id,
      text: clause.text,
      artifact_path: artifactPath,
      outcome: "unverifiable",
      detail:
        `artifact path is not declared on plan.metadata.swarm.file_scope, so nothing ` +
        `was read: ${artifactPath} (#3835)`,
      adjudicable: false,
    };
  }
  // Past the declared-scope gate the walk has an oracle, so every outcome below
  // counts toward the `ok` predicate.
  // #7432: every row below names the tree its file was read from.
  const tree =
    mergeTree === undefined ? "working tree" : `merge ${mergeTree.commit.trim().slice(0, 12)}`;
  const bound = (outcome: ClauseOutcome, detail: string): ClauseWalkResult => ({
    id: clause.id,
    text: clause.text,
    artifact_path: artifactPath,
    outcome,
    detail,
    adjudicable: true,
    tree,
  });
  if (isScratchArtifactPath(artifactPath)) {
    return bound("failed", "artifact path is a buffer/scratch copy, not the shipped path");
  }
  let file: BoundFileView;
  if (mergeTree === undefined) {
    const abs = resolve(projectRoot, artifactPath);
    if (!isContained(projectRoot, abs)) {
      return bound("failed", "artifact path escaped the project root");
    }
    file = viewWorkingTreeFile(abs, artifactPath);
  } else {
    if (!isContainedTreePath(artifactPath)) {
      return bound("failed", "artifact path escaped the project root");
    }
    file = viewMergeTreeFile(projectRoot, mergeTree, artifactPath);
  }
  if (file.state === "unreadable") {
    return bound("failed", file.detail);
  }
  if (file.state === "absent") {
    // #5393: defect-description rows are not an existence oracle either — missing
    // and present both stay non-adjudicable unverifiable (Greptile P1 parity).
    if (resolveClauseSourceKind(clause) === "defect-description") {
      return {
        id: clause.id,
        text: clause.text,
        artifact_path: artifactPath,
        outcome: "unverifiable",
        detail:
          `defect-description missing-artifact check is not an acceptance oracle for ` +
          `${artifactPath} (#5393)`,
        adjudicable: false,
        tree,
      };
    }
    if (NEGATED_EXISTENCE.test(clause.text)) {
      // #3826: absence is not evidence. The negation phrase is matched against the
      // whole clause text, so on a derived clause it routinely refers to something
      // other than the bound path — a bare `git.ts` in analysis prose passed here
      // and was the sole `verified` row propping up the `ok` predicate on #3794.
      return bound(
        "unverifiable",
        `artifact absent at ${artifactPath}; a prose negation is not evidence ` +
          `the clause requires this path to be absent (#3826)`,
      );
    }
    return bound("failed", `artifact missing at stated path ${artifactPath}`);
  }
  if (file.state === "not-file") {
    return bound("failed", `stated path is not a shipped file: ${artifactPath}`);
  }
  // #6269: token absence is classified before the path-absence branch, so a
  // removal clause is never read as "the bound file must not exist". The guards
  // above (declared scope, containment, existence, file type) still run first.
  const polarity = classifyQuotedTokenPolarity(clause);
  const tokenAbsence = polarity.kind === "absence" || polarity.kind === "unresolved";
  if (!tokenAbsence && isBoundArtifactAbsenceClaim(clause.text, artifactPath)) {
    return bound("failed", `artifact exists at ${artifactPath} but the clause requires absence`);
  }
  if (polarity.kind !== "none") {
    // #5393: defect-description quoted tokens are not an acceptance oracle.
    // Missing or present → unverifiable + adjudicable:false (sibling of #3826 /
    // #4240). Token-present must not credit verified for retaining the error string.
    if (resolveClauseSourceKind(clause) === "defect-description") {
      return {
        id: clause.id,
        text: clause.text,
        artifact_path: artifactPath,
        outcome: "unverifiable",
        detail:
          `defect-description quoted-token check is not an acceptance oracle for ` +
          `${artifactPath} (#5393)`,
        adjudicable: false,
        tree,
      };
    }
    if (polarity.kind === "unresolved") {
      // #6269: adjudicable, so it keeps `ok` false; it is never verified.
      return bound(
        "unverifiable",
        `quoted-token polarity unresolved (${polarity.reason}); supported forms: ` +
          `${SUPPORTED_TOKEN_ABSENCE_FORMS} (#6269)`,
      );
    }
    const read = file.read();
    if (!read.ok) {
      return bound("failed", read.detail);
    }
    const body = read.body;
    // Exact literal match: case, inner whitespace and inner quotes are significant.
    const absent = polarity.kind === "absence" ? polarity.absent : [];
    const stillPresent = absent.filter((token) => body.includes(token));
    const missing = polarity.present.filter((token) => !body.includes(token));
    // #7170: name the negated literals that were set aside, and what was checked.
    const setAsideNote = polarity.kind === "presence" ? describeSetAside(polarity.setAside) : "";
    if (stillPresent.length > 0 || missing.length > 0) {
      const parts = [
        ...(stillPresent.length > 0
          ? [`token(s) the clause removes are still in ${artifactPath}: ${stillPresent.join(", ")}`]
          : []),
        ...(missing.length > 0
          ? [
              `expected token(s) missing from ${artifactPath}: ${missing.join(", ")}` +
                (polarity.kind === "presence"
                  ? " (no removal or negation cue governs these literals)"
                  : ""),
            ]
          : []),
      ];
      return bound("failed", parts.join("; ") + setAsideNote);
    }
    if (absent.length > 0) {
      return bound(
        "verified",
        `removed token(s) absent from shipped artifact ${artifactPath}` +
          (polarity.present.length > 0 ? "; replacement token(s) present" : ""),
      );
    }
    const checkedNote =
      setAsideNote.length > 0 ? `: checked ${polarity.present.map(quoteToken).join(", ")}` : "";
    return bound(
      "verified",
      `tokens present in shipped artifact ${artifactPath}${checkedNote}${setAsideNote}`,
    );
  }
  // #7170: an absence phrase is not an existence claim, and neither is a clause
  // whose only literals a negation set aside.
  const setAside = polarity.setAside ?? [];
  if (
    EXISTENCE_CLAIM.test(clause.text) &&
    !NEGATED_EXISTENCE.test(clause.text) &&
    setAside.length === 0
  ) {
    return bound("verified", `shipped artifact exists at ${artifactPath}`);
  }
  // #4240: a declared path is not an oracle for a behavioral claim with no
  // extractable tokens and no existence claim. Treat it like unbound:
  // unverifiable, not adjudicable. failed === 0 is the strongest static verdict.
  // Absence of THIS bound artifact is recognized above. Whole-clause
  // negation that names some other subject is behavioral, not an oracle.
  return {
    id: clause.id,
    text: clause.text,
    artifact_path: artifactPath,
    outcome: "unverifiable",
    detail:
      `cannot evaluate behavioral claim against shipped artifact ${artifactPath}` +
      describeSetAside(setAside),
    adjudicable: false,
    tree,
  };
}

function quoteToken(token: string): string {
  return JSON.stringify(token);
}

/** Row-detail suffix naming each set-aside literal and its cue (#7170). */
function describeSetAside(setAside: readonly SetAsideSpan[] | undefined): string {
  if (setAside === undefined || setAside.length === 0) {
    return "";
  }
  const named = setAside.map((s) => `${quoteToken(s.token)} (negated by "${s.cue}")`);
  return `; set aside, not checked: ${named.join(", ")} (#7170)`;
}

/**
 * Clauses the walk had an oracle for — bound to a declared artifact path.
 *
 * A clause with no oracle can only ever be `unverifiable`, so requiring a positive
 * `verified` from a set of them is unsatisfiable by correct work rather than a
 * quality bar (#3826).
 */
export function countAdjudicableClauses(rows: readonly ClauseWalkResult[]): number {
  return rows.filter((row) => row.adjudicable).length;
}

/**
 * Adjudicable clauses the walk did not verify.
 *
 * #3826 made `verified > 0` a *set* predicate excused by an empty oracle set, so
 * one bound-and-verified clause re-armed the whole set and covered siblings with
 * their own unmet oracle. Counting per clause is what removes that seam (#3835).
 */
export function countUnverifiedAdjudicableClauses(rows: readonly ClauseWalkResult[]): number {
  return rows.filter((row) => row.adjudicable && row.outcome !== "verified").length;
}

/** Verify-walk cause when a brief sentence is neither a clause nor a confession (#3550). */
export const UNMAPPED_STATEMENT_SENTENCE_CAUSE = "unmapped_statement_sentence" as const;

function isSentenceTerminator(ch: string): boolean {
  return ch === "." || ch === "!" || ch === "?";
}

/** Drop heading and list markers. The sentence stays text; it does not select a file. */
function stripSentenceChrome(raw: string): string {
  // Same whitespace rule as clause text: quoted literals keep their spacing (#6269).
  let text = normalizeClauseText(stripInlineMarkdownBold(raw));
  for (let guard = 0; guard < 4 && text.length > 0; guard += 1) {
    const heading = /^(#{1,6}) (.+)$/.exec(text);
    if (heading !== null) {
      text = (heading[2] ?? "").trim();
      continue;
    }
    const bullet = /^(?:[-*+]|\d{1,3}[.)])\s+(.+)$/.exec(text);
    if (bullet !== null) {
      text = (bullet[1] ?? "").trim();
      continue;
    }
    break;
  }
  return text;
}

function pushStatementSentence(out: string[], seen: Set<string>, raw: string): void {
  const sentence = stripSentenceChrome(raw);
  if (!/[A-Za-z]/.test(sentence)) {
    return;
  }
  const key = sentence.toLowerCase();
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  out.push(sentence);
}

/**
 * A heading line among other lines is section chrome. A heading that is the
 * whole part still counts: `stripSentenceChrome` keeps its text (#3550).
 */
function isMarkdownHeadingLine(line: string): boolean {
  return /^#{1,6}(?:\s|$)/.test(line);
}

/** A list item is its own sentence. Wrapped prose around it stays separate (#3550). */
function isListItemLine(line: string): boolean {
  return /^(?:[-*+]|\d{1,3}[.)])\s+\S/.test(line);
}

/**
 * Text after the last terminator, or the whole part when it has none.
 * Wrapped prose with no terminator is one sentence: whitespace collapses the
 * same way clause text does. A heading or a list item breaks that run, so a
 * following list does not glue into one unmapped blob (#3550).
 */
function emitUnterminatedSpan(
  source: string,
  start: number,
  out: string[],
  seen: Set<string>,
): void {
  const tail = source.slice(start);
  if (tail.trim().length === 0) {
    return;
  }
  const content = tail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (content.length <= 1) {
    pushStatementSentence(out, seen, content[0] ?? "");
    return;
  }
  const prose: string[] = [];
  const flushProse = (): void => {
    if (prose.length === 0) {
      return;
    }
    pushStatementSentence(out, seen, prose.join(" "));
    prose.length = 0;
  };
  for (const line of content) {
    if (isMarkdownHeadingLine(line)) {
      flushProse();
      continue;
    }
    if (isListItemLine(line)) {
      flushProse();
      pushStatementSentence(out, seen, line);
      continue;
    }
    prose.push(line);
  }
  flushProse();
}

/**
 * Prose sentences in a task statement. Text only. A sentence does not select
 * a file, and a terminator inside a token (`probe.txt`) is not a boundary.
 * A span with no terminal `.`, `!`, or `?` is still a sentence (#3550).
 */
export function extractStatementSentences(text: string): string[] {
  const source = stripFencedCodeBlocks(text);
  const out: string[] = [];
  const seen = new Set<string>();
  let start = 0;
  let index = 0;
  while (index < source.length) {
    const ch = source[index] ?? "";
    if (!isSentenceTerminator(ch)) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < source.length && isSentenceTerminator(source[end] ?? "")) {
      end += 1;
    }
    const next = source[end] ?? "";
    const boundary = end >= source.length || /\s/.test(next);
    if (!boundary) {
      index += 1;
      continue;
    }
    pushStatementSentence(out, seen, source.slice(start, end));
    index = end;
    while (index < source.length && /\s/.test(source[index] ?? "")) {
      index += 1;
    }
    start = index;
  }
  emitUnterminatedSpan(source, start, out, seen);
  return out;
}

/**
 * Coverage of `plan.acceptance.sentences` against clause text and confessions.
 * Text only. A sentence does not select a file (#3550).
 */
export interface StatementSentenceCoverage {
  readonly hasSentenceList: boolean;
  readonly sentences: readonly string[];
  readonly unmapped: readonly string[];
  readonly behavioralClauseCount: number;
  readonly unmappedSentenceCount: number;
}

function readNonEmptyStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const out: string[] = [];
  for (const entry of value) {
    if (!isNonEmptyString(entry)) {
      return null;
    }
    out.push(normalizeClauseText(entry));
  }
  return out;
}

function isExistenceOrQuotedTokenClause(clause: AcceptanceClause): boolean {
  // Same span classifier as walkOne (#6269): a removal clause is a token clause.
  const polarity = classifyQuotedTokenPolarity(clause);
  if (polarity.kind !== "none") {
    return true;
  }
  // #7170: same set-aside guard as walkOne's existence branch.
  const setAside = polarity.setAside ?? [];
  return (
    EXISTENCE_CLAIM.test(clause.text) &&
    !NEGATED_EXISTENCE.test(clause.text) &&
    setAside.length === 0
  );
}

function countBehavioralClauses(clauses: readonly AcceptanceClause[]): number {
  return clauses.filter((clause) => !isExistenceOrQuotedTokenClause(clause)).length;
}

/**
 * A statement sentence is covered only when its text is a clause or an explicit
 * confession on the same acceptance block. Existence and quoted-token clauses
 * do not cover a different sentence (#3550).
 */
export function evaluateStatementSentenceCoverage(
  acceptance: unknown,
  clauses: readonly AcceptanceClause[],
): StatementSentenceCoverage {
  const behavioralClauseCount = countBehavioralClauses(clauses);
  const rec = asRecord(acceptance);
  if (rec === null || !Object.hasOwn(rec, "sentences")) {
    return {
      hasSentenceList: false,
      sentences: [],
      unmapped: [],
      behavioralClauseCount,
      unmappedSentenceCount: 0,
    };
  }
  const sentences = readNonEmptyStringList(rec.sentences);
  if (sentences === null) {
    return {
      hasSentenceList: false,
      sentences: [],
      unmapped: [],
      behavioralClauseCount,
      unmappedSentenceCount: 0,
    };
  }
  const confessions =
    rec.confessions === undefined ? [] : (readNonEmptyStringList(rec.confessions) ?? []);
  // Coverage is identity, not a literal oracle: compare with all whitespace
  // collapsed, so a sentence stored before quoted spacing was kept still maps
  // to its clause (#6269).
  const coverageKey = (text: string): string => text.replace(/\s+/g, " ").trim();
  const clauseTexts = new Set(clauses.map((clause) => coverageKey(clause.text)));
  const confessionTexts = new Set(confessions.map(coverageKey));
  const unmapped = sentences.filter(
    (text) => !clauseTexts.has(coverageKey(text)) && !confessionTexts.has(coverageKey(text)),
  );
  return {
    hasSentenceList: true,
    sentences,
    unmapped,
    behavioralClauseCount,
    unmappedSentenceCount: unmapped.length,
  };
}

/** Schema errors for the sentence list and confessions. Absent fields are valid. */
export function acceptanceSentenceListErrors(acceptance: unknown): string[] {
  const rec = asRecord(acceptance);
  if (rec === null) {
    return [];
  }
  const errors: string[] = [];
  if (
    "sentences" in rec &&
    rec.sentences !== undefined &&
    readNonEmptyStringList(rec.sentences) === null
  ) {
    errors.push("plan.acceptance.sentences must be an array of non-empty strings");
  }
  if (
    "confessions" in rec &&
    rec.confessions !== undefined &&
    readNonEmptyStringList(rec.confessions) === null
  ) {
    errors.push("plan.acceptance.confessions must be an array of non-empty strings");
  }
  return errors;
}

export function walkAcceptanceClauses(
  clauses: readonly AcceptanceClause[],
  projectRoot: string,
  options: ClauseWalkOptions,
): ClauseWalkReport {
  const walked = clauses.map((clause) =>
    walkOne(clause, projectRoot, options.declaredScope, options.mergeTree),
  );
  const failed = walked.filter((row) => row.outcome === "failed");
  const unverifiable = walked.filter((row) => row.outcome === "unverifiable");
  const verified = walked.filter((row) => row.outcome === "verified");
  const ok = failed.length === 0 && countUnverifiedAdjudicableClauses(walked) === 0;
  return {
    clauses: walked,
    failed,
    unverifiable,
    verified,
    ok,
    message: formatClauseWalkMessage({
      clauses: walked,
      failed,
      unverifiable,
      verified,
      ok,
      message: "",
    }),
  };
}

function formatOne(row: ClauseWalkResult): string {
  const path = row.artifact_path ?? "(no path)";
  const tree = row.tree === undefined ? "" : ` [read from ${row.tree}]`;
  return `  [${row.outcome}] clause ${row.id} @ ${path}: ${row.text} — ${row.detail}${tree}`;
}

/** Done reports lead with failed/unverifiable; unverifiable is never dropped. */
export function formatClauseWalkMessage(
  report: Omit<ClauseWalkReport, "message"> & { readonly message?: string },
  prior?: string,
): string {
  const lead = [...report.failed, ...report.unverifiable];
  const rest = report.verified;
  const lines = [
    `verify:ac clause walk (#3323): ${report.verified.length} verified, ` +
      `${report.unverifiable.length} unverifiable, ${report.failed.length} failed`,
    ...lead.map(formatOne),
    ...rest.map(formatOne),
  ];
  const body = lines.join("\n");
  if (prior !== undefined && prior.trim().length > 0) {
    return `${body}\n${prior}`;
  }
  return body;
}
