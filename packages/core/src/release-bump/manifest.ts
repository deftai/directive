/**
 * Byte-preserving manifest edits for `deft release:bump` (#6235 B1).
 *
 * Version mode replaces only the root `package.json` `version` value. Pin mode
 * replaces, in place, only the existing `@deftai/directive-runtime` entry in the
 * one of `devDependencies` / `dependencies` that holds it, plus the matching
 * `minimumReleaseAgeExclude` row of `pnpm-workspace.yaml`. Every other byte of
 * each file stays as read. Pure: no I/O, no throw; each function returns a
 * result object.
 */

export const RUNTIME_PACKAGE_NAME = "@deftai/directive-runtime";

// Strict semver 2.0: no leading zeros in numeric parts, no empty prerelease or build identifiers.
const SEMVER_BODY =
  "(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const SEMVER_RE = new RegExp(`^${SEMVER_BODY}$`);
const RANGE_PREFIX_RE = new RegExp(`^([\\^~]?)(${SEMVER_BODY})$`);
const DEPENDENCY_SECTIONS_WITH_PIN = ["devDependencies", "dependencies"] as const;
const OTHER_DEPENDENCY_SECTIONS = ["optionalDependencies", "peerDependencies"] as const;

export type ManifestEdit =
  | { readonly ok: true; readonly text: string; readonly changed: boolean }
  | { readonly ok: false; readonly reason: string };

export function isReleaseVersion(value: string): boolean {
  return SEMVER_RE.test(value);
}

interface Span {
  readonly start: number;
  readonly end: number;
}

interface ObjectMembers {
  readonly members: Map<string, Span>;
  /** Duplicate keys seen in this object (the edit refuses them). */
  readonly duplicates: Set<string>;
}

type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

const JSON_WS = new Set([" ", "\t", "\n", "\r"]);

function skipWs(text: string, from: number): number {
  let i = from;
  while (i < text.length && JSON_WS.has(text[i] as string)) i++;
  return i;
}

/** End index (exclusive) of the JSON string starting at `from`, or -1. */
function stringEnd(text: string, from: number): number {
  if (text[from] !== '"') return -1;
  let i = from + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i++;
  }
  return -1;
}

/** End index (exclusive) of the JSON value starting at `from`, or -1. */
function valueEnd(text: string, from: number): number {
  const ch = text[from];
  if (ch === '"') return stringEnd(text, from);
  if (ch === "{" || ch === "[") {
    const close = ch === "{" ? "}" : "]";
    let i = skipWs(text, from + 1);
    if (text[i] === close) return i + 1;
    for (;;) {
      if (ch === "{") {
        const keyEnd = stringEnd(text, i);
        if (keyEnd < 0) return -1;
        i = skipWs(text, keyEnd);
        if (text[i] !== ":") return -1;
        i = skipWs(text, i + 1);
      }
      const end = valueEnd(text, i);
      if (end < 0) return -1;
      i = skipWs(text, end);
      if (text[i] === ",") {
        i = skipWs(text, i + 1);
        continue;
      }
      return text[i] === close ? i + 1 : -1;
    }
  }
  let i = from;
  while (i < text.length && !JSON_WS.has(text[i] as string) && !",}]".includes(text[i] as string)) {
    i++;
  }
  return i > from ? i : -1;
}

function parseObjectMembers(text: string, span: Span): ParseResult<ObjectMembers> {
  if (text[span.start] !== "{") return { ok: false };
  const members = new Map<string, Span>();
  const duplicates = new Set<string>();
  let i = skipWs(text, span.start + 1);
  if (text[i] === "}") return { ok: true, value: { members, duplicates } };
  for (;;) {
    const keyEnd = stringEnd(text, i);
    if (keyEnd < 0) return { ok: false };
    const key = JSON.parse(text.slice(i, keyEnd)) as string;
    i = skipWs(text, keyEnd);
    if (text[i] !== ":") return { ok: false };
    i = skipWs(text, i + 1);
    const end = valueEnd(text, i);
    if (end < 0) return { ok: false };
    if (members.has(key)) duplicates.add(key);
    members.set(key, { start: i, end });
    i = skipWs(text, end);
    if (text[i] === ",") {
      i = skipWs(text, i + 1);
      continue;
    }
    return text[i] === "}" ? { ok: true, value: { members, duplicates } } : { ok: false };
  }
}

function rootObject(text: string): ParseResult<{ span: Span; members: ObjectMembers }> {
  // Valid JSON first: every later slice parse then succeeds, and a malformed escape is a refusal.
  try {
    JSON.parse(text);
  } catch {
    return { ok: false };
  }
  const start = skipWs(text, 0);
  const end = valueEnd(text, start);
  if (end < 0 || skipWs(text, end) !== text.length) return { ok: false };
  const members = parseObjectMembers(text, { start, end });
  return members.ok
    ? { ok: true, value: { span: { start, end }, members: members.value } }
    : { ok: false };
}

function replaceSpan(text: string, span: Span, replacement: string): string {
  return text.slice(0, span.start) + replacement + text.slice(span.end);
}

/** Replace only the root `version` string value. */
export function bumpPackageVersion(text: string, to: string): ManifestEdit & { from?: string } {
  if (!isReleaseVersion(to))
    return { ok: false, reason: `target version ${JSON.stringify(to)} is not a release version` };
  const root = rootObject(text);
  if (!root.ok) return { ok: false, reason: "package.json could not be read as one JSON object" };
  if (root.value.members.duplicates.has("version")) {
    return { ok: false, reason: "package.json has more than one root `version` key" };
  }
  const span = root.value.members.members.get("version");
  if (span === undefined) return { ok: false, reason: "package.json has no root `version` field" };
  const raw = text.slice(span.start, span.end);
  if (!raw.startsWith('"'))
    return { ok: false, reason: "package.json root `version` is not a string" };
  const from = JSON.parse(raw) as string;
  if (from === to) return { ok: true, text, changed: false, from };
  return { ok: true, text: replaceSpan(text, span, JSON.stringify(to)), changed: true, from };
}

export type PinEdit =
  | {
      readonly ok: true;
      readonly text: string;
      readonly changed: boolean;
      readonly section: string;
      /** Version part of the old entry with any `^` / `~` prefix removed. */
      readonly fromVersion: string;
    }
  | { readonly ok: false; readonly reason: string };

/** Replace, in place, only the existing runtime entry; a `^` / `~` prefix is kept. */
export function bumpRuntimePin(text: string, to: string): PinEdit {
  if (!isReleaseVersion(to))
    return { ok: false, reason: `target version ${JSON.stringify(to)} is not a release version` };
  const root = rootObject(text);
  if (!root.ok) return { ok: false, reason: "package.json could not be read as one JSON object" };
  const holders: { section: string; span: Span }[] = [];
  for (const section of [...DEPENDENCY_SECTIONS_WITH_PIN, ...OTHER_DEPENDENCY_SECTIONS]) {
    const sectionSpan = root.value.members.members.get(section);
    if (sectionSpan === undefined) continue;
    const inner = parseObjectMembers(text, sectionSpan);
    if (!inner.ok) return { ok: false, reason: `package.json \`${section}\` is not a JSON object` };
    if (inner.value.duplicates.has(RUNTIME_PACKAGE_NAME)) {
      return { ok: false, reason: `\`${section}\` lists ${RUNTIME_PACKAGE_NAME} more than once` };
    }
    const entry = inner.value.members.get(RUNTIME_PACKAGE_NAME);
    if (entry !== undefined) holders.push({ section, span: entry });
  }
  if (holders.length === 0) {
    return {
      ok: false,
      reason: `package.json has no ${RUNTIME_PACKAGE_NAME} entry to bump in place`,
    };
  }
  if (holders.length > 1) {
    return {
      ok: false,
      reason: `${RUNTIME_PACKAGE_NAME} appears in more than one section (${holders.map((h) => h.section).join(", ")}); refusing to choose`,
    };
  }
  const holder = holders[0] as { section: string; span: Span };
  if (!(DEPENDENCY_SECTIONS_WITH_PIN as readonly string[]).includes(holder.section)) {
    return {
      ok: false,
      reason: `${RUNTIME_PACKAGE_NAME} sits in ${holder.section}; only devDependencies or dependencies are supported`,
    };
  }
  const raw = text.slice(holder.span.start, holder.span.end);
  if (!raw.startsWith('"'))
    return { ok: false, reason: `the ${RUNTIME_PACKAGE_NAME} entry is not a string` };
  const old = JSON.parse(raw) as string;
  const parts = RANGE_PREFIX_RE.exec(old);
  if (parts === null) {
    return {
      ok: false,
      reason: `the ${RUNTIME_PACKAGE_NAME} entry ${JSON.stringify(old)} is not an exact or ^/~ release version`,
    };
  }
  const prefix = parts[1] as string;
  const fromVersion = parts[2] as string;
  const next = `${prefix}${to}`;
  if (next === old) {
    return { ok: true, text, changed: false, section: holder.section, fromVersion };
  }
  return {
    ok: true,
    text: replaceSpan(text, holder.span, JSON.stringify(next)),
    changed: true,
    section: holder.section,
    fromVersion,
  };
}

const AGE_EXCLUDE_KEY_RE = /^(\s*)minimumReleaseAgeExclude:\s*(#.*)?$/;
const AGE_EXCLUDE_ITEM_RE = /^(\s*)-\s+(["']?)([^"'\s#]+)\2(\s*(?:#.*)?)$/;

/**
 * Replace, in place, the `minimumReleaseAgeExclude` row naming the old runtime
 * version. Unchanged (and ok) when the key or the row is absent.
 */
export function bumpAgeExcludeRow(yaml: string, fromVersion: string, to: string): ManifestEdit {
  const eol = yaml.includes("\r\n") ? "\r\n" : "\n";
  const lines = yaml.split(eol);
  // An inline list (flow sequence) is not edited in place: refuse it instead of leaving the old row.
  if (lines.some((l) => /^\s*minimumReleaseAgeExclude:\s*[[{|>]/.test(l))) {
    return {
      ok: false,
      reason:
        "pnpm-workspace.yaml `minimumReleaseAgeExclude` is not a block list; the verb edits block-list rows only (unsupported layout)",
    };
  }
  const keyIdx = lines.findIndex((l) => AGE_EXCLUDE_KEY_RE.test(l));
  if (keyIdx < 0) return { ok: true, text: yaml, changed: false };
  const keyIndent = (lines[keyIdx] as string).length - (lines[keyIdx] as string).trimStart().length;
  const wanted = `${RUNTIME_PACKAGE_NAME}@${fromVersion}`;
  for (let i = keyIdx + 1; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= keyIndent && !line.trimStart().startsWith("-")) break;
    const item = AGE_EXCLUDE_ITEM_RE.exec(line);
    if (item === null || item[3] !== wanted) continue;
    const quote = item[2] as string;
    lines[i] = `${item[1]}- ${quote}${RUNTIME_PACKAGE_NAME}@${to}${quote}${item[4]}`;
    return { ok: true, text: lines.join(eol), changed: true };
  }
  return { ok: true, text: yaml, changed: false };
}

export type LockfileLayout =
  | { readonly ok: true; readonly manager: "pnpm" | "npm"; readonly file: string }
  | { readonly ok: false; readonly reason: string };

/** v1 supports a root `package.json` with exactly one npm or pnpm lockfile. */
export function detectLockfileLayout(has: (relPath: string) => boolean): LockfileLayout {
  if (!has("package.json"))
    return { ok: false, reason: "unsupported layout: no root package.json" };
  const pnpm = has("pnpm-lock.yaml");
  const npm = has("package-lock.json");
  if (pnpm && npm) {
    return {
      ok: false,
      reason: "unsupported layout: both pnpm-lock.yaml and package-lock.json exist",
    };
  }
  if (pnpm) return { ok: true, manager: "pnpm", file: "pnpm-lock.yaml" };
  if (npm) return { ok: true, manager: "npm", file: "package-lock.json" };
  return {
    ok: false,
    reason:
      "unsupported layout: no pnpm-lock.yaml or package-lock.json (v1 supports npm and pnpm lockfiles only)",
  };
}

/** Lockfile-only regeneration argv; no install scripts run. */
export function lockfileOnlyArgv(manager: "pnpm" | "npm"): readonly string[] {
  return manager === "pnpm"
    ? ["install", "--lockfile-only", "--ignore-scripts"]
    : ["install", "--package-lock-only", "--ignore-scripts"];
}
