import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFT_REPO_POSITIVE_MARKERS } from "./constants.js";

/** Resolve a user-supplied path string to an absolute path. */
export function resolvePath(pathStr: string, cwd = process.cwd()): string {
  if (!pathStr) {
    return cwd;
  }
  const expanded = pathStr.startsWith("~")
    ? join(homedir(), pathStr.slice(1).replace(/^[\\/]/, ""))
    : pathStr;
  return resolve(cwd, expanded);
}

/** Best-effort version string (mirrors Python `_resolve_version`). */
export function resolveVersion(frameworkRoot?: string): string {
  const root = frameworkRoot ?? resolveDefaultFrameworkRoot();
  const candidates = [
    join(root, "VERSION"),
    join(root, "scripts", "VERSION"),
    join(process.cwd(), ".deft-version"),
  ];
  for (const cand of candidates) {
    try {
      if (existsSync(cand)) {
        const value = readFileSync(cand, "utf8").trim();
        if (value.length > 0) {
          return value;
        }
      }
    } catch {
      // continue
    }
  }
  const pkgPath = join(root, "package.json");
  try {
    if (existsSync(pkgPath)) {
      const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
        const raw = (parsed as { version?: unknown }).version;
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          if (trimmed.length > 0 && trimmed !== "0.0.0") {
            return trimmed;
          }
        }
      }
    }
  } catch {
    // continue
  }
  return "dev";
}

/**
 * True when `projectRoot` is a checkout of the framework source repository:
 * `main.md` plus every `DEFT_REPO_POSITIVE_MARKERS` file. Linked worktrees
 * carry the same tracked files, and a dogfood `.deft/core` or `deft/` deposit
 * does not change the answer. Shared by the deposit writer and the pack-migrate
 * verbs (#6337).
 */
export function isFrameworkSourceCheckoutAt(projectRoot: string): boolean {
  try {
    if (!statSync(join(projectRoot, "main.md")).isFile()) {
      return false;
    }
  } catch {
    return false;
  }
  return DEFT_REPO_POSITIVE_MARKERS.every((marker) => {
    try {
      return statSync(join(projectRoot, marker)).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Resolve the framework root for a CLI command running against `projectRoot`.
 *
 * Priority: explicit `--deft-root` / `--framework-root` → `DEFT_ROOT` env →
 * maintainer source checkout at `projectRoot` (when `main.md` + framework markers
 * are present, even if a dogfood `.deft/core` deposit also exists) → consumer
 * deposit (`.deft/core`, legacy `deft/`) → maintainer checkout walk
 * (`resolveDefaultFrameworkRoot`).
 *
 * Refs #2146 (npm global `deft` must not default to `node_modules/vbrief/schemas`).
 */
export function resolveFrameworkRootForProject(
  projectRoot: string,
  explicitRoot?: string | null,
): string {
  const explicit = explicitRoot?.trim();
  if (explicit) {
    return resolve(explicit);
  }
  const envRoot = process.env.DEFT_ROOT?.trim();
  if (envRoot) {
    return resolve(envRoot);
  }
  const root = resolve(projectRoot);
  if (isFrameworkSourceCheckoutAt(root)) {
    return root;
  }
  for (const rel of [join(".deft", "core"), "deft"] as const) {
    const candidate = join(root, rel);
    try {
      if (statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  // OVPR (#5490): exact runtime pin lives under node_modules; that package is
  // the framework root (main.md + tasks) when .deft/core is absent.
  const ovprRuntime = join(root, "node_modules", "@deftai", "directive-runtime");
  try {
    if (statSync(ovprRuntime).isDirectory() && existsSync(join(ovprRuntime, "main.md"))) {
      return ovprRuntime;
    }
  } catch {
    // fall through
  }
  return resolveDefaultFrameworkRoot();
}

/** Return the deft framework repo root (the directory containing `main.md`). */
export function resolveDefaultFrameworkRoot(): string {
  const envRoot = process.env.DEFT_ROOT?.trim();
  if (envRoot) {
    return resolve(envRoot);
  }
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    // #1875: templates/ moved under content/ in the source repo; main.md stays
    // at root. Accept either layout (source checkout vs flattened deposit).
    if (
      existsSync(join(dir, "main.md")) &&
      (existsSync(join(dir, "content", "templates", "agents-entry.md")) ||
        existsSync(join(dir, "templates", "agents-entry.md")))
    ) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
}

/** Directory containing doctor implementation (Python: scripts/). */
export function resolveScriptDir(frameworkRoot?: string): string {
  return join(frameworkRoot ?? resolveDefaultFrameworkRoot(), "scripts");
}

export function readTextSafe(path: string, readText = defaultReadText): string | null {
  return readText(path);
}

function defaultReadText(path: string): string | null {
  try {
    if (!existsSync(path)) {
      return null;
    }
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function defaultIsFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function defaultIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function runningInsideDeftRepo(
  projectRoot: string,
  seams: { isDir?: (p: string) => boolean; isFile?: (p: string) => boolean } = {},
): boolean {
  const fileCheck = seams.isFile ?? defaultIsFile;
  const dirCheck = seams.isDir ?? defaultIsDir;

  if (!fileCheck(join(projectRoot, "main.md"))) {
    return false;
  }
  if (dirCheck(join(projectRoot, "deft"))) {
    return false;
  }
  if (dirCheck(join(projectRoot, ".deft", "core"))) {
    return false;
  }
  return DEFT_REPO_POSITIVE_MARKERS.every((m) => fileCheck(join(projectRoot, m)));
}
