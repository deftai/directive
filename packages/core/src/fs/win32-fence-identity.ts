/**
 * Narrow Windows write-fence path identity verifier (#7755).
 *
 * Fence-only helper (deliberately separate from `#4023` below-root
 * `assertDepositContained` / `assertProjectionContained` helpers):
 *
 * 1. Matching accepted-root prefix (`F7(e)`): when `root` and `abs` share an
 *    exact case-sensitive prefix on the same normalized volume/UNC root, keep
 *    the accepted root as given (preserving matching-spelling junction
 *    checkouts) and `lstat`-walk every segment below `root`, refusing any
 *    symlink/junction/reparse segment (`C1`) and any non-`ENOENT` error.
 * 2. Mismatched spellings: walk BOTH `root` and `abs` segment-by-segment from
 *    the volume or UNC share root using `lstat`, refusing any symlink/junction
 *    before checking exact on-disk name via `readdir`, then unique
 *    case-insensitive match (refusing ambiguity), then 8.3 (`~<digit>`)
 *    single-segment native expansion verified to remain inside the same
 *    verified parent.
 * 3. Strict three-way outcome:
 *    - `in-root`: verified relative POSIX path inside `root`
 *    - `outside`: both sides verified non-link (existing segments + leaf
 *      checked via `lstat`; missing segments clean `ENOENT` only) and genuinely
 *      outside `root`
 *    - `unreadable`: any link/junction hit (including dangling links where
 *      `realpath` returns `ENOENT` while `lstat` still sees the link),
 *      `ENOTDIR`, `ELOOP`, `EACCES`/`EPERM`, ambiguous case, invalid/unsupported
 *      root, or unknown error — callers MUST fail closed (`unreadableFence`).
 *
 * Hook-time policy check only (not an OS sandbox; links created after this
 * check are not covered).
 */

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { win32 } from "node:path";

/** Minimal `lstat` shape needed for no-link verification. */
export interface Win32LstatLike {
  isSymbolicLink(): boolean;
}

/** Injectable filesystem and platform seam for off-Windows unit testing (#7755 F3/F5). */
export interface Win32FenceIdentitySeams {
  readonly platform?: NodeJS.Platform;
  readonly lstat?: (path: string) => Win32LstatLike;
  readonly readdir?: (path: string) => readonly string[];
  readonly realpath?: (path: string) => string;
}

/** Three-way outcome for Windows write-fence membership (#7755). */
export type Win32FenceMembershipResult =
  | { readonly kind: "in-root"; readonly rel: string }
  | { readonly kind: "outside" }
  | { readonly kind: "unreadable"; readonly detail: string };

/** Two-way outcome for junction-free Windows path identity (`memoizeGitRunner`). */
export type Win32NoLinkIdentityResult =
  | { readonly kind: "ok"; readonly canonical: string }
  | { readonly kind: "unreadable"; readonly detail: string };

interface ParsedWin32Path {
  /** Normalized volume/UNC anchor (e.g. `C:\` or `\\server\share\`). */
  readonly volumeKey: string;
  /** Anchor prefix suitable for `win32.join` (e.g. `C:\` or `\\server\share\`). */
  readonly anchor: string;
  /** Path segments below the volume/UNC anchor. */
  readonly segments: readonly string[];
}

const DRIVE_ROOT_RE = /^([A-Za-z]):[\\/](.*)$/;
const UNC_ROOT_RE = /^\\\\([^\\/]+)\\([^\\/]+)(?:\\(.*))?$/;
const SHORT_83_SEGMENT_RE = /~\d/;

const SPELLING_REMEDY =
  "pass scopePath using the same non-link spelling as projectRoot (junctions/symlinks are refused by the write fence)";

function errnoCode(err: unknown): string {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return "UNKNOWN";
}

function defaultLstat(path: string): Win32LstatLike {
  return lstatSync(path);
}

function defaultReaddir(path: string): readonly string[] {
  return readdirSync(path);
}

function defaultRealpath(path: string): string {
  return realpathSync.native(path);
}

/** True when `p` is an explicit Windows drive-letter or UNC absolute path. */
export function isWin32AbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/**
 * True when `p` is an absolute path on Windows (drive letter or UNC) or POSIX.
 * Exported so `write-fence.ts` can drop the raw-relative fallback for absolute paths.
 */
export function isAbsoluteFencePath(p: string): boolean {
  return p.startsWith("/") || isWin32AbsolutePath(p);
}

/**
 * Parse a Windows absolute path into its volume/UNC anchor and segments.
 * Rejects device/extended prefixes (`\\?\`, `\\.\`) and relative paths (returns null).
 */
export function parseWin32AbsolutePath(rawPath: string): ParsedWin32Path | null {
  const normalized = win32.normalize(rawPath);
  if (normalized.startsWith("\\\\?\\") || normalized.startsWith("\\\\.\\")) {
    return null;
  }
  const drive = DRIVE_ROOT_RE.exec(normalized);
  if (drive !== null) {
    const letter = (drive[1] ?? "").toUpperCase();
    const rest = drive[2] ?? "";
    const segments = rest.split("\\").filter((seg) => seg.length > 0);
    return {
      volumeKey: `${letter}:\\`,
      anchor: `${letter}:\\`,
      segments,
    };
  }
  const unc = UNC_ROOT_RE.exec(normalized);
  if (unc !== null) {
    const server = unc[1] ?? "";
    const share = unc[2] ?? "";
    const rest = unc[3] ?? "";
    const segments = rest.split("\\").filter((seg) => seg.length > 0);
    return {
      volumeKey: `\\\\${server.toLowerCase()}\\${share.toLowerCase()}\\`,
      anchor: `\\\\${server}\\${share}\\`,
      segments,
    };
  }
  return null;
}

function stripTrailingBackslashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 92) {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeAnchorDirForCompare(dir: string): string {
  const parsed = parseWin32AbsolutePath(dir);
  if (parsed === null) return stripTrailingBackslashes(win32.normalize(dir));
  if (parsed.segments.length === 0) return parsed.volumeKey;
  return `${parsed.volumeKey}${parsed.segments.join("\\")}`;
}

type SegmentWalkResult =
  | {
      readonly kind: "ok";
      readonly volumeKey: string;
      readonly anchor: string;
      readonly existingSegments: readonly string[];
      readonly missingSegments: readonly string[];
    }
  | { readonly kind: "unreadable"; readonly detail: string };

/**
 * Walk every segment from the volume/UNC root, refusing any symlink/junction
 * BEFORE `readdir` or 8.3 native expansion, and refusing any non-`ENOENT` error.
 */
function walkWin32PathFromAnchor(
  parsed: ParsedWin32Path,
  seams: Win32FenceIdentitySeams,
): SegmentWalkResult {
  const lstat = seams.lstat ?? defaultLstat;
  const readdir = seams.readdir ?? defaultReaddir;
  const realpath = seams.realpath ?? defaultRealpath;

  let verifiedDir = parsed.anchor;
  const canonicalSegments: string[] = [];

  for (let i = 0; i < parsed.segments.length; i += 1) {
    const seg = parsed.segments[i] as string;
    const candidate = win32.join(verifiedDir, seg);

    let stat: Win32LstatLike;
    try {
      stat = lstat(candidate);
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") {
        // Verified clean ENOENT: every ancestor was non-link, this segment does not exist.
        return {
          kind: "ok",
          volumeKey: parsed.volumeKey,
          anchor: parsed.anchor,
          existingSegments: canonicalSegments,
          missingSegments: parsed.segments.slice(i),
        };
      }
      return {
        kind: "unreadable",
        detail: `lstat failed (${code}) at ${candidate}; ${SPELLING_REMEDY}`,
      };
    }

    if (stat.isSymbolicLink()) {
      return {
        kind: "unreadable",
        detail: `symlink or junction refused at ${candidate}; ${SPELLING_REMEDY}`,
      };
    }

    let entries: readonly string[];
    try {
      entries = readdir(verifiedDir);
    } catch (err) {
      const code = errnoCode(err);
      return {
        kind: "unreadable",
        detail: `readdir failed (${code}) at ${verifiedDir}; ${SPELLING_REMEDY}`,
      };
    }

    let resolvedSeg: string | null = null;

    // 1. Exact on-disk spelling always wins (handles literal `~1` names and case-distinct siblings).
    if (entries.includes(seg)) {
      resolvedSeg = seg;
    } else {
      // 2. Unique case-insensitive on-disk match (refuse ambiguity).
      const lower = seg.toLowerCase();
      const ciMatches = entries.filter((entry) => entry.toLowerCase() === lower);
      if (ciMatches.length === 1) {
        resolvedSeg = ciMatches[0] as string;
      } else if (ciMatches.length > 1) {
        return {
          kind: "unreadable",
          detail: `ambiguous case-insensitive segment '${seg}' under ${verifiedDir}; ${SPELLING_REMEDY}`,
        };
      } else if (SHORT_83_SEGMENT_RE.test(seg)) {
        // 3. Single-segment 8.3 (`~<digit>`) native expansion verified to stay in verifiedDir.
        let expanded: string;
        try {
          expanded = realpath(candidate);
        } catch (err) {
          const code = errnoCode(err);
          return {
            kind: "unreadable",
            detail: `8.3 native expansion failed (${code}) at ${candidate}; ${SPELLING_REMEDY}`,
          };
        }
        const expandedParent = win32.dirname(expanded);
        const expandedBase = win32.basename(expanded);
        if (
          normalizeAnchorDirForCompare(expandedParent) !==
            normalizeAnchorDirForCompare(verifiedDir) ||
          !entries.includes(expandedBase)
        ) {
          return {
            kind: "unreadable",
            detail: `8.3 expansion escaped verified parent at ${candidate}; ${SPELLING_REMEDY}`,
          };
        }
        const expandedPath = win32.join(verifiedDir, expandedBase);
        try {
          if (lstat(expandedPath).isSymbolicLink()) {
            return {
              kind: "unreadable",
              detail: `symlink or junction refused after 8.3 expansion at ${expandedPath}; ${SPELLING_REMEDY}`,
            };
          }
        } catch (err) {
          const code = errnoCode(err);
          return {
            kind: "unreadable",
            detail: `lstat failed (${code}) after 8.3 expansion at ${expandedPath}; ${SPELLING_REMEDY}`,
          };
        }
        resolvedSeg = expandedBase;
      }
    }

    if (resolvedSeg === null) {
      return {
        kind: "unreadable",
        detail: `could not verify on-disk segment '${seg}' under ${verifiedDir}; ${SPELLING_REMEDY}`,
      };
    }

    canonicalSegments.push(resolvedSeg);
    verifiedDir = win32.join(verifiedDir, resolvedSeg);
  }

  return {
    kind: "ok",
    volumeKey: parsed.volumeKey,
    anchor: parsed.anchor,
    existingSegments: canonicalSegments,
    missingSegments: [],
  };
}

/**
 * Verify every segment below an accepted `root` prefix is non-link (`C1` / `F7(e)`).
 * Clean `ENOENT` is permitted (brief may exist on merge-base after in-PR move);
 * any link/junction (including dangling links) or non-`ENOENT` error fails closed.
 */
function verifySegmentsBelowAcceptedRoot(
  rootAnchor: string,
  rootSegments: readonly string[],
  belowSegments: readonly string[],
  seams: Win32FenceIdentitySeams,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const lstat = seams.lstat ?? defaultLstat;
  let cursor = rootSegments.length === 0 ? rootAnchor : win32.join(rootAnchor, ...rootSegments);
  for (const seg of belowSegments) {
    cursor = win32.join(cursor, seg);
    let stat: Win32LstatLike;
    try {
      stat = lstat(cursor);
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") {
        // All existing ancestors below root were verified non-link; remaining suffix is clean ENOENT.
        return { ok: true };
      }
      return {
        ok: false,
        detail: `lstat failed (${code}) below projectRoot at ${cursor}; ${SPELLING_REMEDY}`,
      };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        detail: `nested symlink or junction refused below projectRoot at ${cursor}; ${SPELLING_REMEDY}`,
      };
    }
  }
  return { ok: true };
}

/**
 * Narrow Windows write-fence membership check (#7755).
 *
 * Returns:
 * - `{ kind: "in-root", rel }` when `scopeAbs` is verified inside `rootAbs`
 * - `{ kind: "outside" }` ONLY when both sides are verified non-link (with only
 *   clean `ENOENT` for missing segments) and `scopeAbs` is genuinely outside `rootAbs`
 * - `{ kind: "unreadable", detail }` on any symlink/junction, dangling link,
 *   ambiguous case, unsupported path prefix, or non-`ENOENT` filesystem error.
 */
export function resolveWin32FenceMembership(
  rootAbs: string,
  scopeAbs: string,
  seams: Win32FenceIdentitySeams = {},
): Win32FenceMembershipResult {
  const rootParsed = parseWin32AbsolutePath(rootAbs);
  if (rootParsed === null) {
    return {
      kind: "unreadable",
      detail: `unsupported Windows root path '${rootAbs}'; ${SPELLING_REMEDY}`,
    };
  }
  const scopeParsed = parseWin32AbsolutePath(scopeAbs);
  if (scopeParsed === null) {
    return {
      kind: "unreadable",
      detail: `unsupported Windows scope path '${scopeAbs}'; ${SPELLING_REMEDY}`,
    };
  }

  // Branch (a): Exact case-sensitive accepted-root prefix match (F7(e) / C1).
  // Preserves matching-spelling junction checkouts while walking every segment
  // below root with lstat to refuse nested links and keeping case-distinct
  // sibling roots (Foo vs foo) completely separate.
  const exactPrefixMatch =
    rootParsed.volumeKey === scopeParsed.volumeKey &&
    scopeParsed.segments.length > rootParsed.segments.length &&
    rootParsed.segments.every((seg, idx) => scopeParsed.segments[idx] === seg);

  if (exactPrefixMatch) {
    const belowSegments = scopeParsed.segments.slice(rootParsed.segments.length);
    const belowCheck = verifySegmentsBelowAcceptedRoot(
      rootParsed.anchor,
      rootParsed.segments,
      belowSegments,
      seams,
    );
    if (!belowCheck.ok) {
      return { kind: "unreadable", detail: belowCheck.detail };
    }
    return { kind: "in-root", rel: belowSegments.join("/") };
  }

  // Branch (b): Mismatched spellings (including case-distinct roots, 8.3 short
  // names, or outside paths). Walk BOTH sides from the volume/UNC root with
  // zero link traversal.
  const rootWalk = walkWin32PathFromAnchor(rootParsed, seams);
  if (rootWalk.kind === "unreadable") {
    return rootWalk;
  }
  const scopeWalk = walkWin32PathFromAnchor(scopeParsed, seams);
  if (scopeWalk.kind === "unreadable") {
    return scopeWalk;
  }

  const rootAll = [...rootWalk.existingSegments, ...rootWalk.missingSegments];
  const scopeAll = [...scopeWalk.existingSegments, ...scopeWalk.missingSegments];

  if (
    rootWalk.volumeKey === scopeWalk.volumeKey &&
    scopeAll.length > rootAll.length &&
    rootAll.every((seg, idx) => scopeAll[idx] === seg)
  ) {
    return { kind: "in-root", rel: scopeAll.slice(rootAll.length).join("/") };
  }

  return { kind: "outside" };
}

/**
 * Narrow Windows no-link canonical identity for `memoizeGitRunner` (#7755 C3).
 *
 * Expands 8.3 short names and normalizes on-disk case ONLY on verified
 * junction-free paths. Any symlink/junction, dangling link, ambiguous case,
 * or non-`ENOENT` error returns `{ kind: "unreadable" }` so the caller bypasses
 * memo lookup, insertion, and coalesced-probe state.
 */
export function verifyWin32NoLinkIdentity(
  targetAbs: string,
  seams: Win32FenceIdentitySeams = {},
): Win32NoLinkIdentityResult {
  const parsed = parseWin32AbsolutePath(targetAbs);
  if (parsed === null) {
    return {
      kind: "unreadable",
      detail: `unsupported Windows path '${targetAbs}'`,
    };
  }
  const walked = walkWin32PathFromAnchor(parsed, seams);
  if (walked.kind === "unreadable") {
    return walked;
  }
  const all = [...walked.existingSegments, ...walked.missingSegments];
  const canonical = all.length === 0 ? walked.anchor : win32.join(walked.anchor, ...all);
  return { kind: "ok", canonical };
}
