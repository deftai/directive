/**
 * Git-aware project discovery (AC3.7 / INIT-05 / INIT-06).
 * No dependency on runtime/core — uses child_process only.
 */

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { canonicalPathIdentity } from "./path-identity.js";

export type DiscoverErrorKind =
  | "git_error"
  | "refused_root"
  | "refused_home"
  | "root_not_git_toplevel"
  | "missing_root";

export interface DiscoverOk {
  readonly ok: true;
  readonly root: string;
  /** True when discovery moved up from the invocation directory. */
  readonly movedUp: boolean;
  readonly viaGit: boolean;
}

export interface DiscoverErr {
  readonly ok: false;
  readonly kind: DiscoverErrorKind;
  readonly message: string;
}

export type DiscoverResult = DiscoverOk | DiscoverErr;

/** Resolve path natively, following symlinks/junctions and expanding 8.3 names (#7354). */
function realpathOrResolve(path: string): string {
  const canonical = canonicalPathIdentity(path);
  if (canonical !== null) return canonical;
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Compare two absolute root paths (#6005 / #7354). Windows paths are case-insensitive,
 * accept either separator, and also match across 8.3 short vs long native identity.
 * Elsewhere the comparison stays exact.
 */
export function sameRootPath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return a === b;
  const norm = (p: string): string => {
    const slashed = p.replace(/\//g, "\\");
    const trimmed = /^[A-Za-z]:\\$/.test(slashed) ? slashed : slashed.replace(/\\+$/, "");
    return trimmed.toLowerCase();
  };
  if (norm(a) === norm(b)) return true;
  const ca = canonicalPathIdentity(a);
  if (ca === null) return false;
  const cb = canonicalPathIdentity(b);
  return cb !== null && norm(ca) === norm(cb);
}

function isFilesystemRoot(path: string): boolean {
  const resolved = realpathOrResolve(path);
  // Unix `/` or Windows `C:\`
  let rootReal: string;
  try {
    rootReal = realpathSync("/");
  } catch {
    rootReal = resolve("/");
  }
  if (resolved === rootReal || resolved === resolve("/")) return true;
  return /^[A-Za-z]:[\\/]?$/.test(resolved);
}

function isUserHome(path: string): boolean {
  try {
    return sameRootPath(realpathOrResolve(path), realpathOrResolve(homedir()));
  } catch {
    return false;
  }
}

function runGitShowToplevel(cwd: string): { code: number; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    env: process.env,
  });
  return {
    code: result.status ?? 1,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

export interface DiscoverOptions {
  readonly cwd?: string;
  /** Explicit --root override. */
  readonly rootFlag?: string | null;
  /** When true, allow filesystem root / home (deliberate). Default false. */
  readonly allowRootOrHome?: boolean;
}

/**
 * Discover the project root for launcher bookends and passthrough.
 */
export function discoverProject(options: DiscoverOptions = {}): DiscoverResult {
  const cwd = resolve(options.cwd ?? process.cwd());
  // Lexical resolve for existence; realpath for refuse + git identity (AC3.8).
  const rootFlagLexical = options.rootFlag ? resolve(options.rootFlag) : null;

  if (rootFlagLexical !== null) {
    if (!existsSync(rootFlagLexical) || !statSync(rootFlagLexical).isDirectory()) {
      return {
        ok: false,
        kind: "missing_root",
        message: `--root ${rootFlagLexical} is not an existing directory.`,
      };
    }
    const rootFlag = realpathOrResolve(rootFlagLexical);
    // Refuse home/root on the real destination before accepting (symlink bypass).
    if (!options.allowRootOrHome) {
      if (isFilesystemRoot(rootFlag)) {
        return {
          ok: false,
          kind: "refused_root",
          message:
            "Refusing filesystem root as install destination. Pass a project path deliberately.",
        };
      }
      if (isUserHome(rootFlag)) {
        return {
          ok: false,
          kind: "refused_home",
          message:
            "Refusing home directory as install destination. Pass a project path deliberately.",
        };
      }
    }
    const git = runGitShowToplevel(rootFlagLexical);
    if (git.code === 0 && git.stdout.length > 0) {
      const toplevel = realpathOrResolve(git.stdout);
      if (!sameRootPath(toplevel, rootFlag)) {
        return {
          ok: false,
          kind: "root_not_git_toplevel",
          message: `--root must be the Git working-tree root (${toplevel}); got ${rootFlagLexical}.`,
        };
      }
      // Use git's own spelling so later steps see one canonical root (#6005).
      return {
        ok: true,
        root: toplevel,
        movedUp:
          !sameRootPath(toplevel, realpathOrResolve(cwd)) && !sameRootPath(rootFlagLexical, cwd),
        viaGit: true,
      };
    }
    return {
      ok: true,
      root: rootFlag,
      movedUp:
        !sameRootPath(rootFlag, realpathOrResolve(cwd)) && !sameRootPath(rootFlagLexical, cwd),
      viaGit: git.code === 0,
    };
  }

  const git = runGitShowToplevel(cwd);
  if (git.code === 0 && git.stdout.length > 0) {
    const root = resolve(git.stdout);
    if (!options.allowRootOrHome) {
      if (isFilesystemRoot(root) || isUserHome(root)) {
        return {
          ok: false,
          kind: isFilesystemRoot(root) ? "refused_root" : "refused_home",
          message: `Refusing ${isFilesystemRoot(root) ? "filesystem root" : "home directory"} as project root.`,
        };
      }
    }
    return {
      ok: true,
      root,
      movedUp: !sameRootPath(root, realpathOrResolve(cwd)),
      viaGit: true,
    };
  }

  // Distinguish "not a repository" (128) from other Git errors (AC3.7).
  if (git.code !== 0 && git.code !== 128 && git.stderr.length > 0) {
    // Git binary missing often yields status null/1 with ENOENT — treat as no-git path.
    const missingGit =
      (git.stderr.includes("ENOENT") || git.code === 127) && !existsSync(resolve(cwd, ".git"));
    if (!missingGit && git.code !== 128) {
      // Only hard-fail when git ran but errored unexpectedly inside a likely repo.
      if (existsSync(resolve(cwd, ".git"))) {
        return {
          ok: false,
          kind: "git_error",
          message: `Git error during discovery: ${git.stderr}`,
        };
      }
    }
  }

  // No Git / not a repo: use cwd after checking enclosing package.json workspace lightly.
  let root = cwd;
  let probe = cwd;
  for (let i = 0; i < 8; i++) {
    if (existsSync(resolve(probe, "package.json"))) {
      root = probe;
      break;
    }
    const parent = resolve(probe, "..");
    if (parent === probe) break;
    probe = parent;
  }

  if (!options.allowRootOrHome) {
    if (isFilesystemRoot(root)) {
      return {
        ok: false,
        kind: "refused_root",
        message: "Refusing filesystem root as project root.",
      };
    }
    if (isUserHome(root)) {
      return {
        ok: false,
        kind: "refused_home",
        message: "Refusing home directory as project root.",
      };
    }
  }

  return {
    ok: true,
    root,
    movedUp: root !== cwd,
    viaGit: false,
  };
}

/**
 * Parse `--root` / `--repo-root` from argv; returns remaining argv without the flag.
 * `--repo-root` is the historical init/update spelling kept as an alias so greenfield
 * smoke and runtime init-cli argv stay accepted by the OVPR launcher.
 */
export function takeRootFlag(argv: readonly string[]): {
  root: string | null;
  rest: string[];
} {
  const rest: string[] = [];
  let root: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--root" || a === "--repo-root") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        root = "";
        continue;
      }
      root = isAbsolute(next) ? next : resolve(next);
      i++;
      continue;
    }
    if (a.startsWith("--root=")) {
      const value = a.slice("--root=".length);
      root = value.length === 0 ? "" : isAbsolute(value) ? value : resolve(value);
      continue;
    }
    if (a.startsWith("--repo-root=")) {
      const value = a.slice("--repo-root=".length);
      root = value.length === 0 ? "" : isAbsolute(value) ? value : resolve(value);
      continue;
    }
    rest.push(a);
  }
  return { root, rest };
}
