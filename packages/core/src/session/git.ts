import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  isWin32AbsolutePath,
  verifyWin32NoLinkIdentity,
  type Win32FenceIdentitySeams,
} from "../fs/win32-fence-identity.js";
import { resolveCaptureFailureStderr, SUBPROCESS_MAX_BUFFER } from "../subprocess/max-buffer.js";

export interface GitRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GitRunner = (projectRoot: string, args: readonly string[]) => GitRunResult;

/** Recovery copy when spawnSync git fails with EPERM under a host sandbox (#4664). */
export const CODEX_RITUAL_GIT_EPERM_TIP =
  "git spawn EPERM (Codex sandbox?): approve outside-sandbox for ritual git once via Codex TUI /approvals; see README Codex ritual git";

function coerceGitBytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return Buffer.alloc(0);
}

/** `-z` porcelain is byte-oriented; UTF-8 would turn invalid names into U+FFFD. */
function gitStdoutString(raw: Buffer, args: readonly string[]): string {
  if (args.includes("-z")) return raw.toString("latin1");
  const utf8 = raw.toString("utf8");
  if (Buffer.from(utf8, "utf8").equals(raw)) return utf8.trimEnd();
  return raw.toString("latin1").trimEnd();
}

export interface ExecGitOptions {
  readonly timeoutMs?: number;
  /** Merged over process.env when set — never replaces the child env wholesale (#6008). */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Child env used as-is (no merge with process.env). Prefer this when clearing
   * Git location overrides such as `GIT_DIR` (#7351).
   */
  readonly envReplace?: NodeJS.ProcessEnv;
}

/** Absolute Git location env names that must not leak into same-repo probes (#7351). */
const GIT_LOCATION_ENV_UPPER = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
]);

/** Copy of `base` with Git repository-location overrides removed (#7351). */
export function envWithoutGitLocationOverrides(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (GIT_LOCATION_ENV_UPPER.has(key.toUpperCase())) delete env[key];
  }
  return env;
}

function execGit(
  projectRoot: string,
  args: readonly string[],
  options: ExecGitOptions = {},
): GitRunResult {
  const timeoutMs = options.timeoutMs;
  const childEnv =
    options.envReplace !== undefined
      ? options.envReplace
      : options.env === undefined
        ? undefined
        : { ...process.env, ...options.env };
  try {
    const stdout = execFileSync("git", [...args], {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
      // `git show <tip>:<path>` streams whole blobs; SPECIFICATION.md alone is
      // past Node's 1 MB default (#3903).
      maxBuffer: SUBPROCESS_MAX_BUFFER,
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
      ...(childEnv === undefined ? {} : { env: childEnv }),
    });
    return { code: 0, stdout: gitStdoutString(coerceGitBytes(stdout), args), stderr: "" };
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException & {
      status?: number;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    if (e.code === "ENOENT") {
      return { code: 127, stdout: "", stderr: "git executable not found on PATH" };
    }
    // #4664: spawn EPERM is not a git exit. Always code 2 — never 0
    // (false ancestry) or 1 (false history drift for gitIsAncestor).
    // Keep original diagnostic and point at the Codex ritual-git tip.
    if (e.code === "EPERM") {
      const detail = resolveCaptureFailureStderr({
        captured: coerceGitBytes(e.stderr).toString("utf8").trimEnd(),
        status: e.status,
        message: e.message,
      });
      return {
        code: 2,
        stdout: gitStdoutString(coerceGitBytes(e.stdout), args),
        stderr:
          detail.length > 0
            ? `${detail}\n${CODEX_RITUAL_GIT_EPERM_TIP}`
            : CODEX_RITUAL_GIT_EPERM_TIP,
      };
    }
    return {
      code: typeof e.status === "number" ? e.status : 2,
      stdout: gitStdoutString(coerceGitBytes(e.stdout), args),
      // A spawn-level failure (ENOBUFS on an oversized blob, timeout kill)
      // throws with no status and empty stderr (#3903).
      stderr: resolveCaptureFailureStderr({
        captured: coerceGitBytes(e.stderr).toString("utf8").trimEnd(),
        status: e.status,
        message: e.message,
      }),
    };
  }
}

export const defaultGitRunner: GitRunner = (projectRoot, args) => execGit(projectRoot, args);

/**
 * Same silent stdio as {@link defaultGitRunner}, with env overlay merged over process.env
 * (never replaces wholesale) (#6008).
 */
export function envGitRunner(env: NodeJS.ProcessEnv): GitRunner {
  return (projectRoot, args) => execGit(projectRoot, args, { env });
}

/**
 * Same silent stdio as {@link defaultGitRunner}, with a direct-child timeout (#3914 / #6008).
 * Optional `env` merges over process.env (never replaces wholesale).
 *
 * Risk (#6008): timeout kills/times the direct git child only — not a wall-clock bound on
 * session:start. An orphan helper holding inherited pipes can keep the sync call blocked past
 * the child timeout on every platform; win32 has no process-group kill option.
 */
export function timedGitRunner(
  timeoutMs: number,
  options: { readonly env?: NodeJS.ProcessEnv } = {},
): GitRunner {
  return (projectRoot, args) => execGit(projectRoot, args, { timeoutMs, env: options.env });
}

/**
 * One `git rev-parse` that answers the three ref reads the mutation gates
 * otherwise make separately. Output is one line per requested value, in
 * argument order: full HEAD, worktree root, branch name.
 */
const DISPATCH_GIT_CONTEXT_ARGS = [
  "rev-parse",
  "HEAD",
  "--show-toplevel",
  "--abbrev-ref",
  "HEAD",
] as const;

/** The individual reads `DISPATCH_GIT_CONTEXT_ARGS` can answer without a spawn. */
const COALESCED_GIT_ARGS: readonly (readonly string[])[] = [
  ["rev-parse", "--verify", "HEAD"],
  ["rev-parse", "--show-toplevel"],
  ["symbolic-ref", "--short", "HEAD"],
];

/**
 * Ref and identity reads whose answer cannot change inside one dispatch.
 * Deliberately excludes content reads (no repeat callers, unbounded memory)
 * and anything that touches the object store or a remote.
 */
const CACHEABLE_GIT_VERBS: ReadonlySet<string> = new Set([
  "rev-parse",
  "symbolic-ref",
  "merge-base",
  "rev-list",
]);

function isCoalescedGitArgs(args: readonly string[]): boolean {
  return COALESCED_GIT_ARGS.some(
    (candidate) => candidate.length === args.length && candidate.every((arg, i) => arg === args[i]),
  );
}

/**
 * Serve a dispatch's repeated ref reads from one `git` child (#3736).
 *
 * The host mutation gate resolved HEAD, the worktree root, and the branch with
 * a separate spawn each, twice over; on a loaded Windows box a spawn measured a
 * 2.2s p50, so every concurrent agent's hook slowed every other agent's hook.
 * The probe is lazy on purpose: it only fires for a read it can actually
 * answer, so a caller that never asks for context never pays for it.
 */
export function memoizeGitRunner(
  runGit: GitRunner = defaultGitRunner,
  seams?: Win32FenceIdentitySeams,
): GitRunner {
  const cache = new Map<string, GitRunResult>();
  const probed = new Set<string>();
  const keyFor = (root: string, args: readonly string[]) => JSON.stringify([root, args]);
  const platform = seams?.platform ?? process.platform;

  const probeContext = (projectRoot: string, root: string): void => {
    probed.add(root);
    const context = runGit(projectRoot, DISPATCH_GIT_CONTEXT_ARGS);
    if (context.code !== 0) return;
    const [head, worktree, branch, ...extra] = context.stdout.split(/\r?\n/);
    if (!head || !worktree || !branch || extra.length > 0) return;
    const ok = (stdout: string): GitRunResult => ({ code: 0, stdout, stderr: "" });
    cache.set(keyFor(root, ["rev-parse", "--verify", "HEAD"]), ok(head));
    cache.set(keyFor(root, ["rev-parse", "--show-toplevel"]), ok(worktree));
    // `--abbrev-ref` prints the literal "HEAD" on a detached head, where
    // `symbolic-ref` exits non-zero — which is what callers branch on.
    cache.set(
      keyFor(root, ["symbolic-ref", "--short", "HEAD"]),
      branch === "HEAD" ? { code: 1, stdout: "", stderr: "" } : ok(branch),
    );
  };

  return (projectRoot, args) => {
    let root: string;
    if (platform === "win32") {
      // Narrow no-link identity (#7755): coalesce 8.3 <-> long spellings only on
      // junction-free paths. Withdraws #7354 junction coalescing; any link hit or
      // unverified identity bypasses cache lookup, insertion, and coalesced probe.
      const target = isWin32AbsolutePath(projectRoot) ? projectRoot : resolve(projectRoot);
      const verified = verifyWin32NoLinkIdentity(target, seams);
      if (verified.kind !== "ok") {
        return runGit(projectRoot, args);
      }
      root = verified.canonical;
    } else {
      root = resolve(projectRoot);
    }
    const key = keyFor(root, args);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    if (!probed.has(root) && isCoalescedGitArgs(args)) {
      probeContext(projectRoot, root);
      const coalesced = cache.get(key);
      if (coalesced !== undefined) return coalesced;
    }

    const result = runGit(projectRoot, args);
    const verb = args[0];
    if (verb !== undefined && CACHEABLE_GIT_VERBS.has(verb)) {
      cache.set(key, result);
    }
    return result;
  };
}

export function gitHead(
  projectRoot: string,
  runGit: GitRunner = defaultGitRunner,
): {
  head: string | null;
  error: string | null;
} {
  const { code, stdout, stderr } = runGit(projectRoot, ["rev-parse", "--verify", "HEAD"]);
  if (code !== 0 || !stdout) {
    return { head: null, error: stderr || "could not resolve git HEAD" };
  }
  return { head: stdout, error: null };
}

/** Native path resolver; injectable so tests can force a non-ENOENT failure. */
export type NativeRealpath = (path: string) => string;

/**
 * Physical identity of `path` on Windows (#7200): its native on-disk spelling
 * from `realpathSync.native`, which expands 8.3 short names, fixes letter case
 * and follows junctions. When the path does not exist yet (ENOENT or ENOTDIR),
 * the nearest existing ancestor is resolved and the missing rest is appended
 * unchanged. Any other failure returns null: no answer, and no answer never
 * makes two paths equal. Case is kept as the file system reports it and is
 * never folded, so two case-distinct folders stay distinct.
 *
 * Sites call this on win32 only; POSIX paths keep the compare they use today.
 * Do NOT use this for write-fence membership or containment: write-target
 * containment refuses symlink/junction/.. escapes independently (#4023), and
 * write-fence scope-path membership uses `resolveWin32FenceMembership` in
 * `fs/win32-fence-identity.ts` (#7755), which intentionally differs from `#4023`
 * below-root containment helpers by refusing ANY link/junction segment on
 * mismatched spellings (plus below-root links on matching spellings) instead of
 * only escapes. Non-fence callers (`win32PhysicalRelative`, worktree identity
 * comparisons) remain intentionally outside the `#7755` fence policy.
 */
export function canonicalPathIdentity(
  path: string,
  realpathNative: NativeRealpath = realpathSync.native,
): string | null {
  const missing: string[] = [];
  let cursor = resolve(path);
  for (;;) {
    try {
      const real = realpathNative(cursor);
      return missing.length === 0 ? real : join(real, ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
      const parent = dirname(cursor);
      if (parent === cursor) return null;
      missing.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

function strictPathEqual(left: string, right: string): boolean {
  return left === right;
}

/**
 * True when `left` and `right` name one path. `sameUnder` is the compare the
 * site used before #7200 (strict equality by default); a match there stays a
 * match. On win32 two paths also match when both canonical forms resolve and
 * are equal. A null canonical form adds no equality. POSIX never reaches the
 * helper.
 */
export function samePathIdentity(
  left: string,
  right: string,
  sameUnder: (left: string, right: string) => boolean = strictPathEqual,
): boolean {
  if (sameUnder(left, right)) return true;
  if (process.platform !== "win32") return false;
  const a = canonicalPathIdentity(left);
  if (a === null) return false;
  const b = canonicalPathIdentity(right);
  return b !== null && a === b;
}

function sameResolvedTree(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  if (process.platform === "win32") return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

/**
 * Shared worktree compare (#7200): `resolve` on both sides, a case fold on
 * win32 (as every local copy did before), plus the win32 physical identity
 * test of {@link samePathIdentity}. POSIX behavior is unchanged.
 */
export function sameWorktreePath(left: string, right: string): boolean {
  return samePathIdentity(left, right, sameResolvedTree);
}

/** On win32, git-reported paths take their canonical form; else unchanged. */
function win32CanonicalOr(path: string): string {
  if (process.platform !== "win32") return path;
  return canonicalPathIdentity(path) ?? path;
}

export function worktreePath(projectRoot: string, runGit: GitRunner = defaultGitRunner): string {
  const { code, stdout } = runGit(projectRoot, ["rev-parse", "--show-toplevel"]);
  if (code === 0 && stdout) {
    return win32CanonicalOr(resolve(stdout));
  }
  return resolve(projectRoot);
}

/**
 * Walk from `targetPath` to the nearest existing directory. A write that
 * creates a missing nested file is the common case; git cannot use a
 * nonexistent cwd.
 */
export function existingAncestorDir(targetPath: string): string | null {
  let current = resolve(targetPath);
  for (;;) {
    if (existsSync(current)) {
      try {
        if (statSync(current).isDirectory()) return current;
      } catch {
        // Fall through to dirname when the path is not stat-able.
      }
      const parent = dirname(current);
      return parent === current ? null : parent;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Failure-expressing sibling of {@link worktreePath}. Returns null instead of
 * falling back to `startDir` so a missing git tree is distinguishable from
 * success (#3794).
 */
export function worktreePathOrNull(
  startDir: string,
  runGit: GitRunner = defaultGitRunner,
): string | null {
  const { code, stdout } = runGit(startDir, ["rev-parse", "--show-toplevel"]);
  const trimmed = stdout.trim();
  if (code !== 0 || trimmed.length === 0) return null;
  return win32CanonicalOr(resolve(trimmed));
}

/** Absolute `--git-common-dir` for `projectRoot`, or null on failure. */
export function gitCommonDir(
  projectRoot: string,
  runGit: GitRunner = defaultGitRunner,
): string | null {
  const { code, stdout } = runGit(projectRoot, ["rev-parse", "--git-common-dir"]);
  const trimmed = stdout.trim();
  if (code !== 0 || trimmed.length === 0) return null;
  // A main worktree prints a relative `.git`, joined here onto the caller's
  // spelling; on win32 the canonical form makes an 8.3 or lowercase caller
  // agree with a linked worktree, whose common dir git prints absolute (#7200).
  return win32CanonicalOr(isAbsolute(trimmed) ? resolve(trimmed) : resolve(projectRoot, trimmed));
}

/**
 * True when both roots resolve a git common dir and those dirs match (#7351).
 * Null/unresolved on either side is never same-repo.
 * Default runner clears inherited `GIT_DIR` / `GIT_WORK_TREE` / related location
 * overrides so an absolute host `GIT_DIR` cannot make unrelated roots match.
 */
export function sameRepoGitCommonDir(
  launchRoot: string,
  payloadRoot: string,
  runGit: GitRunner = defaultGitRunner,
): boolean {
  const effective: GitRunner =
    runGit === defaultGitRunner
      ? (root, args) => execGit(root, args, { envReplace: envWithoutGitLocationOverrides() })
      : runGit;
  const launchCommon = gitCommonDir(launchRoot, effective);
  const payloadCommon = gitCommonDir(payloadRoot, effective);
  return launchCommon !== null && payloadCommon !== null && launchCommon === payloadCommon;
}

/** True when `ancestor` is reachable from `descendant` (same commit counts). */
export function gitIsAncestor(
  projectRoot: string,
  ancestor: string,
  descendant: string,
  runGit: GitRunner = defaultGitRunner,
): boolean | null {
  if (ancestor === descendant) {
    return true;
  }
  const { code } = runGit(projectRoot, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (code === 0) {
    return true;
  }
  if (code === 1) {
    return false;
  }
  return null;
}

/**
 * Ceiling for one `git cat-file --batch` payload. The directive terminal
 * corpus is ~8 MiB today; this leaves headroom without reintroducing
 * per-blob `git show` on a truncated read.
 */
export const GIT_CAT_FILE_BATCH_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Parse `git cat-file --batch` stdout for `paths.length` objects, in the
 * same order the names were written to stdin. Returns null if the stream
 * is truncated or a header is malformed so callers can fall back.
 */
export function parseGitCatFileBatch(
  stdout: Buffer,
  paths: readonly string[],
): Map<string, string | null> | null {
  const out = new Map<string, string | null>();
  let offset = 0;
  for (const path of paths) {
    const nl = stdout.indexOf(0x0a, offset);
    if (nl < 0) {
      return null;
    }
    const header = stdout.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing") || header.endsWith(" ambiguous")) {
      out.set(path, null);
      continue;
    }
    const match = /^[0-9a-fA-F]+ \S+ (\d+)$/.exec(header);
    if (match === null) {
      return null;
    }
    const size = Number(match[1]);
    if (!Number.isInteger(size) || size < 0 || offset + size > stdout.length) {
      return null;
    }
    const content = stdout.subarray(offset, offset + size);
    offset += size;
    if (offset < stdout.length && stdout[offset] === 0x0a) {
      offset += 1;
    } else if (offset !== stdout.length) {
      return null;
    }
    out.set(path, content.toString("utf8"));
  }
  return out;
}

function showBlobViaRunner(
  projectRoot: string,
  tip: string,
  path: string,
  runGit: GitRunner,
): string | null {
  const result = runGit(projectRoot, ["show", `${tip}:${path}`]);
  if (result.code !== 0) {
    return null;
  }
  return result.stdout;
}

/**
 * How `showBlobsBatch` recovers when `git cat-file --batch` misses.
 * - `legacy-fallback`: per-path `git show` for every requested path (historical).
 * - `chunk-retry`: bisect the path list and retry; only a size-1 miss may
 *   use one `git show`. Whole-N show fallback is forbidden (#5171).
 */
export type ShowBlobsBatchOnMiss = "legacy-fallback" | "chunk-retry";

export interface ShowBlobsBatchOptions {
  readonly onBatchMiss?: ShowBlobsBatchOnMiss;
}

type CatFileBatchAttempt =
  | { readonly kind: "ok"; readonly map: Map<string, string | null> }
  | { readonly kind: "spawn-fail" }
  | { readonly kind: "parse-fail" };

function tryCatFileBatch(
  projectRoot: string,
  tip: string,
  paths: readonly string[],
): CatFileBatchAttempt {
  if (paths.length === 0) {
    return { kind: "ok", map: new Map() };
  }
  const input = Buffer.from(`${paths.map((path) => `${tip}:${path}`).join("\n")}\n`, "utf8");
  const result = spawnSync("git", ["cat-file", "--batch"], {
    cwd: projectRoot,
    input,
    maxBuffer: GIT_CAT_FILE_BATCH_MAX_BUFFER,
    windowsHide: true,
  });
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    // maxBuffer / ENOBUFS is a size truncate signal — bisect, do not treat as hard spawn death.
    if (code === "ENOBUFS" || /maxBuffer/i.test(result.error.message)) {
      return { kind: "parse-fail" };
    }
    return { kind: "spawn-fail" };
  }
  if (result.status !== 0 || result.stdout === undefined) {
    return { kind: "spawn-fail" };
  }
  const parsed = parseGitCatFileBatch(coerceGitBytes(result.stdout), paths);
  if (parsed === null) {
    return { kind: "parse-fail" };
  }
  return { kind: "ok", map: parsed };
}

function showBlobsBatchChunkRetry(
  projectRoot: string,
  tip: string,
  paths: readonly string[],
  runGit: GitRunner,
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (paths.length === 0) {
    return out;
  }
  const attempt = tryCatFileBatch(projectRoot, tip, paths);
  if (attempt.kind === "ok") {
    return attempt.map;
  }
  // Persistent cat-file spawn failure: one flat show layer — never bisect into 2N-1 batches (#5172 P2).
  if (attempt.kind === "spawn-fail") {
    for (const path of paths) {
      out.set(path, showBlobViaRunner(projectRoot, tip, path, runGit));
    }
    return out;
  }
  // Truncate/parse miss only: bisect. Size-1 may use one git show.
  if (paths.length === 1) {
    const only = paths[0]!;
    out.set(only, showBlobViaRunner(projectRoot, tip, only, runGit));
    return out;
  }
  const mid = Math.floor(paths.length / 2);
  const left = showBlobsBatchChunkRetry(projectRoot, tip, paths.slice(0, mid), runGit);
  const right = showBlobsBatchChunkRetry(projectRoot, tip, paths.slice(mid), runGit);
  for (const [path, body] of left) {
    out.set(path, body);
  }
  for (const [path, body] of right) {
    out.set(path, body);
  }
  return out;
}

/**
 * Read many `tip:path` blobs in one `git cat-file --batch` process.
 * Default recovers with per-path `git show` when the batch stream cannot be
 * parsed. Pass `onBatchMiss: "chunk-retry"` for finalize-owed inventory so a
 * truncate/parse miss bisects instead of silently reintroducing O(n) show (#5171).
 */
export function showBlobsBatch(
  projectRoot: string,
  tip: string,
  paths: readonly string[],
  runGit: GitRunner = defaultGitRunner,
  options: ShowBlobsBatchOptions = {},
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (paths.length === 0) {
    return out;
  }

  const onMiss: ShowBlobsBatchOnMiss = options.onBatchMiss ?? "legacy-fallback";
  if (onMiss === "chunk-retry") {
    return showBlobsBatchChunkRetry(projectRoot, tip, paths, runGit);
  }

  const attempt = tryCatFileBatch(projectRoot, tip, paths);
  if (attempt.kind === "ok") {
    return attempt.map;
  }

  for (const path of paths) {
    out.set(path, showBlobViaRunner(projectRoot, tip, path, runGit));
  }
  return out;
}

export function detectBranch(
  projectRoot: string,
  runGit: GitRunner = defaultGitRunner,
): string | null {
  const sym = runGit(projectRoot, ["symbolic-ref", "--short", "HEAD"]);
  if (sym.code === 0 && sym.stdout.trim()) {
    return sym.stdout.trim();
  }
  const rev = runGit(projectRoot, ["rev-parse", "--short", "HEAD"]);
  if (rev.code === 0 && rev.stdout.trim()) {
    return `detached:${rev.stdout.trim()}`;
  }
  return null;
}
