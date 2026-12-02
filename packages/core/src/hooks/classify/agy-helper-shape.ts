/**
 * Antigravity (`agy`) helper call shape reader (#7606, slice s1-shape of #7580).
 *
 * An agy write-capable child (`invoke_subagent`, `TypeName: "self"`, `Workspace:
 * "share"`) runs in a git worktree under
 * `<home>/.gemini/antigravity-cli/worktrees/<id>/<leaf>`, with `workspacePaths`
 * `[helper worktree, parent repo]`. This module decides which of three classes a
 * call belongs to, from the payload and the file system only (no process spawn):
 *
 * - `not-helper`: nothing in the call lies under the agy worktrees folder.
 * - `helper`: the whole shape holds (the one definition of "an agy helper call").
 * - `unknown-helper-dir`: something lies under the folder and the shape does not
 *   fully hold, including a deleted or moved parent repo. Never an ordinary session.
 *
 * Under this slice both `helper` and `unknown-helper-dir` deny every gated write
 * and spawn: no claim exists yet, and state copied into the helper's `.deft/` is
 * never read, so a helper can never be ready. Later slices add the claim.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { AGY_TOOL_DISPOSITIONS } from "./agy-wire.js";
import { record } from "./payload.js";

export type AgyHelperShapeFlavor = "win32" | "posix";

/** File system reads the reader needs. All return null instead of throwing. */
export interface AgyHelperShapeFs {
  /** Resolve links and junctions; null when the path does not exist. */
  readonly realpath: (p: string) => string | null;
  /** `dir`, `file`, or null when missing. */
  readonly kind: (p: string) => "dir" | "file" | null;
  readonly readText: (p: string) => string | null;
}

export interface AgyHelperShapeOptions {
  /** Home directory. Default: the OS home. */
  readonly home?: string;
  /** Path flavor and case rules. Default: this process's platform. */
  readonly platform?: NodeJS.Platform;
  readonly fs?: AgyHelperShapeFs;
}

export type AgyHelperShape =
  | { readonly kind: "not-helper" }
  | {
      readonly kind: "helper";
      readonly payloadRoot: string;
      readonly parentRoot: string;
      readonly conversationId: string;
      readonly leaf: string;
    }
  | { readonly kind: "unknown-helper-dir"; readonly reason: string };

export const AGY_WORKTREES_REL = [".gemini", "antigravity-cli", "worktrees"] as const;
/** Desktop Antigravity (`agy`) spawns `self` + `share` helpers under `.gemini/antigravity/worktrees/` (#7793). */
export const AGY_DESKTOP_WORKTREES_REL = [".gemini", "antigravity", "worktrees"] as const;
export const AGY_ALL_WORKTREES_RELS = [AGY_WORKTREES_REL, AGY_DESKTOP_WORKTREES_REL] as const;

/** A plain conversation id: no separators, dots or spaces. */
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** `subagent-<Role>-self-<hex>` (desktop agy hyphenates multi-word roles, e.g. `Agy-Helper-Hook-Proof`, #7793). */
const HELPER_LEAF = /^subagent-[A-Za-z][A-Za-z0-9-]*(?<!-)-self-[0-9A-Fa-f]+$/;

/** True when the path has `.gemini`, `antigravity-cli` or `antigravity`, `worktrees` as consecutive segments. */
function hasFolderSegments(raw: string): boolean {
  const segs = raw
    .split(/[\\/]+/)
    .filter((s) => s.length > 0)
    .map((s) => s.toLowerCase());
  for (const rel of AGY_ALL_WORKTREES_RELS) {
    for (let i = 0; i + rel.length <= segs.length; i += 1) {
      if (rel.every((s, j) => segs[i + j] === s)) return true;
    }
  }
  return false;
}

export const defaultAgyHelperShapeFs: AgyHelperShapeFs = {
  realpath(p) {
    try {
      return realpathSync.native(p);
    } catch {
      return null;
    }
  },
  kind(p) {
    try {
      if (!existsSync(p)) return null;
      return statSync(p).isDirectory() ? "dir" : "file";
    } catch {
      return null;
    }
  },
  readText(p) {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  },
};

interface Flavor {
  readonly p: path.PlatformPath;
  readonly fold: boolean;
}

function flavorFor(platform: NodeJS.Platform): Flavor {
  return {
    p: platform === "win32" ? path.win32 : path.posix,
    // Windows and macOS file systems are case-insensitive by default.
    fold: platform === "win32" || platform === "darwin",
  };
}

/** Absolute, normalised, no trailing separator; null for a relative or empty path. */
function clean(f: Flavor, raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")) return null;
  if (!f.p.isAbsolute(raw)) return null;
  const n = f.p.normalize(raw);
  const root = f.p.parse(n).root;
  return n.length > root.length ? n.replace(/[\\/]+$/, "") : n;
}

function key(f: Flavor, p: string): string {
  return f.fold ? p.toLowerCase() : p;
}

/** Normalise, then resolve links when the path exists. */
function canonical(f: Flavor, fs: AgyHelperShapeFs, raw: unknown): string | null {
  const n = clean(f, raw);
  if (n === null) return null;
  const real = fs.realpath(n);
  return real === null ? n : (clean(f, real) ?? n);
}

/** Segments of `child` below `dir`, or null when `child` is not strictly below it. */
function below(f: Flavor, dir: string, child: string): string[] | null {
  const d = key(f, dir);
  const c = key(f, child);
  const sep = f.p.sep;
  const prefix = d.endsWith(sep) ? d : d + sep;
  if (!c.startsWith(prefix)) return null;
  const rest = child.slice(prefix.length);
  return rest.split(/[\\/]+/).filter((s) => s.length > 0);
}

/**
 * Git common dir of a checkout root, read from `.git` without spawning git.
 * A `.git` directory is its own common dir; a `.git` file names a worktree gitdir
 * whose `commondir` file names the common dir.
 */
function gitCommonDir(f: Flavor, fs: AgyHelperShapeFs, root: string): string | null {
  const dotGit = f.p.join(root, ".git");
  const kind = fs.kind(dotGit);
  if (kind === "dir") return canonical(f, fs, dotGit);
  if (kind !== "file") return null;
  const text = fs.readText(dotGit);
  const m = text === null ? null : /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (m?.[1] === undefined) return null;
  const gitdir = f.p.isAbsolute(m[1]) ? m[1] : f.p.resolve(root, m[1]);
  const gitdirClean = clean(f, gitdir);
  if (gitdirClean === null || fs.kind(gitdirClean) !== "dir") return null;
  const cd = fs.readText(f.p.join(gitdirClean, "commondir"));
  if (cd === null) return canonical(f, fs, gitdirClean);
  const target = cd.trim();
  const abs = f.p.isAbsolute(target) ? target : f.p.resolve(gitdirClean, target);
  const absClean = clean(f, abs);
  return absClean === null || fs.kind(absClean) !== "dir" ? null : canonical(f, fs, absClean);
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? (value as string[])
    : null;
}

/**
 * Classify an agy hook payload (top-level `cwd` and `workspacePaths`, as agy sends
 * them; `normalizeAgyHookPayload` keeps both). Pure given its fs seam.
 */
export function readAgyHelperShape(
  payload: unknown,
  options: AgyHelperShapeOptions = {},
): AgyHelperShape {
  const platform = options.platform ?? process.platform;
  const f = flavorFor(platform);
  const fs = options.fs ?? defaultAgyHelperShapeFs;
  const home = clean(f, options.home ?? homedir());
  const input = record(payload);
  if (input === null) return { kind: "not-helper" };
  const rawPaths = stringList(input.workspacePaths);
  const candidates: unknown[] = [input.cwd, ...(rawPaths ?? [])];
  if (home === null) {
    // No home to anchor the folder: judge on the path text so a helper-looking path
    // still fails closed instead of passing as an ordinary session.
    const looksLikeHelper = candidates.some((c) => typeof c === "string" && hasFolderSegments(c));
    return looksLikeHelper
      ? { kind: "unknown-helper-dir", reason: "home directory unresolvable" }
      : { kind: "not-helper" };
  }
  const cliFolder = canonical(f, fs, f.p.join(home, ...AGY_WORKTREES_REL));
  const desktopFolder = canonical(f, fs, f.p.join(home, ...AGY_DESKTOP_WORKTREES_REL));
  const folders = [cliFolder, desktopFolder].filter((dir): dir is string => dir !== null);
  if (folders.length === 0) return { kind: "not-helper" };
  const underFolder = (folder: string, c: unknown): boolean => {
    const n = canonical(f, fs, c);
    // A path that is the folder itself counts as under it (it is not an ordinary root).
    return n !== null && (key(f, n) === key(f, folder) || below(f, folder, n) !== null);
  };
  const under = (c: unknown): boolean => folders.some((folder) => underFolder(folder, c));
  const anyUnder = candidates.some(under);
  // A relative entry cannot be located; judge it by its path segments (never a
  // substring of the text).
  const segUnder = candidates.some((c) => typeof c === "string" && hasFolderSegments(c));
  if (!anyUnder && !segUnder) return { kind: "not-helper" };

  const unknown = (reason: string): AgyHelperShape => ({ kind: "unknown-helper-dir", reason });
  if (rawPaths === null || (rawPaths.length !== 2 && rawPaths.length !== 1)) {
    return unknown("workspacePaths is not exactly [payload root, parent root]");
  }
  const payloadRoot = canonical(f, fs, rawPaths[0]);
  if (payloadRoot === null) return unknown("a workspace path is not absolute");
  const matchedDesktop = desktopFolder !== null && below(f, desktopFolder, payloadRoot) !== null;
  let parentRoot: string | null;
  if (rawPaths.length === 2) {
    parentRoot = canonical(f, fs, rawPaths[1]);
  } else if (matchedDesktop) {
    // Desktop agy may send single-entry workspacePaths: [helperRoot]; derive parentRoot
    // from the helper worktree's `.git` common dir parent (`.git` dir -> its parent, #7793).
    const common = gitCommonDir(f, fs, payloadRoot);
    const derived =
      common !== null && f.p.basename(common).toLowerCase() === ".git"
        ? canonical(f, fs, f.p.dirname(common))
        : null;
    if (derived === null) {
      return unknown("desktop helper parent root could not be derived from .git common dir");
    }
    parentRoot = derived;
  } else {
    return unknown("workspacePaths is not exactly [payload root, parent root]");
  }
  if (parentRoot === null) return unknown("a workspace path is not absolute");
  // The helper's working folder must lie within its own root before the shape is trusted.
  if (typeof input.cwd === "string") {
    const cwd = canonical(f, fs, input.cwd);
    if (
      cwd === null ||
      (key(f, cwd) !== key(f, payloadRoot) && below(f, payloadRoot, cwd) === null)
    ) {
      return unknown("cwd is not within the helper root");
    }
  }
  let segments: string[] | null = null;
  for (const folder of folders) {
    segments = below(f, folder, payloadRoot);
    if (segments !== null) break;
  }
  if (segments === null) return unknown("payload root is not under the agy worktrees folder");
  if (segments.length !== 2) return unknown("payload root is not <id>/<leaf> below the folder");
  const [conversationId, leaf] = segments as [string, string];
  if (!CONVERSATION_ID.test(conversationId)) return unknown("conversation id is not plain");
  if (!HELPER_LEAF.test(leaf)) return unknown("leaf is not subagent-<Role>-self-<hex>");
  if (key(f, payloadRoot) === key(f, parentRoot)) return unknown("parent root equals payload root");
  if (under(parentRoot)) return unknown("parent root lies under the agy worktrees folder");
  if (fs.kind(parentRoot) !== "dir") return unknown("parent root is missing");
  const parentCommon = gitCommonDir(f, fs, parentRoot);
  if (parentCommon === null) return unknown("parent root is not a checkout");
  const payloadCommon = gitCommonDir(f, fs, payloadRoot);
  if (payloadCommon === null) return unknown("payload root is not a checkout");
  if (key(f, payloadCommon) !== key(f, parentCommon)) {
    return unknown("payload root and parent root do not share one git common dir");
  }
  return { kind: "helper", payloadRoot, parentRoot, conversationId, leaf };
}

/** A checkout root that lies at `<home>/.gemini/antigravity-cli/worktrees/<id>/<leaf>`. */
export interface AgyHelperRootIdentity {
  readonly root: string;
  readonly conversationId: string;
  readonly leaf: string;
  /** The git common dir shared with the parent repo. */
  readonly commonDir: string;
}

/**
 * Identify a checkout root as an agy helper worktree from its path alone (no hook
 * payload), for `session:start`. Null when the root is not exactly
 * `<id>/<leaf>` below the agy worktrees folder with a plain id, a helper leaf and a
 * readable git common dir. A subfolder of a helper worktree is not a root.
 */
export function readAgyHelperRootIdentity(
  rawRoot: string,
  options: AgyHelperShapeOptions = {},
): AgyHelperRootIdentity | null {
  const f = flavorFor(options.platform ?? process.platform);
  const fs = options.fs ?? defaultAgyHelperShapeFs;
  const home = clean(f, options.home ?? homedir());
  if (home === null) return null;
  const root = canonical(f, fs, rawRoot);
  if (root === null) return null;
  let segments: string[] | null = null;
  for (const rel of AGY_ALL_WORKTREES_RELS) {
    const folder = canonical(f, fs, f.p.join(home, ...rel));
    if (folder === null) continue;
    segments = below(f, folder, root);
    if (segments !== null) break;
  }
  if (segments === null || segments.length !== 2) return null;
  const [conversationId, leaf] = segments as [string, string];
  if (!CONVERSATION_ID.test(conversationId) || !HELPER_LEAF.test(leaf)) return null;
  const commonDir = gitCommonDir(f, fs, root);
  return commonDir === null ? null : { root, conversationId, leaf, commonDir };
}

/** True when the tool can change state: a mutating disposition, or not catalogued. */
export function agyToolIsGated(toolName: string | null): boolean {
  if (toolName === null) return true;
  return !Object.hasOwn(AGY_TOOL_DISPOSITIONS, toolName)
    ? true
    : (AGY_TOOL_DISPOSITIONS[toolName]?.mutates ?? true);
}

/**
 * Deny text for a gated agy call whose shape is a helper or unknown under the agy
 * worktrees folder, or null when the call is not one (ordinary session, or a tool
 * that changes nothing). Copied `.deft/` state in the helper worktree is never read.
 */
export function agyHelperDirDenial(toolName: string | null, shape: AgyHelperShape): string | null {
  if (shape.kind === "not-helper" || !agyToolIsGated(toolName)) return null;
  const what = toolName ?? "this tool";
  if (shape.kind === "unknown-helper-dir") {
    return (
      `Directive denied agy ${what}: this call runs under the Antigravity worktrees folder ` +
      `but does not match the helper shape (${shape.reason}). It is not judged as an ` +
      "ordinary session, and state copied into its .deft/ is not used. Do the work in the " +
      "parent session."
    );
  }
  return (
    `Directive denied agy ${what}: this is an Antigravity helper call, and helper writes ` +
    "are not admitted yet (no claimed story). State copied into the helper's .deft/ " +
    "never counts as ready. Do the work in the parent session."
  );
}
