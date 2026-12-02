/**
 * Antigravity (`agy`) helper write fences (#7608, slice s3-fences of #7580).
 *
 * Given a call already classified as a helper call (agy-helper-shape.ts), decide
 * whether one gated tool call may run. Pure given its state and file system seams.
 * The claim comes from the admitted-story record (agy-helper-record.ts, read by
 * the state reader at the end of this file). With no claim, a revoked claim or an unready ritual every
 * helper write is denied (fail closed), except the helper's own `session:start` /
 * `session:ready` setup command (#7609): Directive's own process then writes the
 * claim and the helper's ritual, lease and applying-host record in its own worktree.
 *
 * A helper call is denied when:
 * - it is a spawn (a helper never spawns);
 * - there is no claim, the claim is revoked, the helper's ritual is not ready, or
 *   its current branch is unknown or protected;
 * - a write target lies outside the helper worktree, outside the claimed story's
 *   `file_scope`, in a Directive hook file, in a `.deft/` store, or in `.git`;
 * - a git command updates a ref other than the helper's own branch, or is a git
 *   write that is not on the allow list (git's own writes for the helper's branch
 *   stay allowed, including the delivery rename and push).
 *
 * Paths are resolved with realpath (links and junctions), never matched as text.
 * Residual: a program that writes on its own (`node -e`, a package script) is not
 * analysed; only the redirects, file verbs and git commands named above are.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { matchAny } from "../../orchestration/pathspec.js";
import { defaultGitRunner, type GitRunner, gitCommonDir } from "../../session/git.js";
import { inspectSessionRitual, type VerifyResult } from "../../session/verify-session-ritual.js";
import { readAgyHelperClaim } from "../../swarm/agy-helper-record.js";
import { classifyShellWriteTargets } from "../shell-write-targets.js";
import {
  type AgyHelperShape,
  agyToolIsGated,
  readAgyHelperRootIdentity,
} from "./agy-helper-shape.js";
import { normalizeAgyHookPayload } from "./agy-wire.js";
import { resolveHookHostIdentity } from "./host-session-identity.js";
import { hookMutationTargetPaths, hookShellCommand } from "./paths.js";
import { record } from "./payload.js";

export type AgyHelperRecognised = Extract<AgyHelperShape, { kind: "helper" }>;

/** The helper's claim on one admitted story (written by slice s4). */
export interface AgyHelperClaim {
  readonly storyId: string;
  /** The story's normal branch name (the delivery rename target). */
  readonly branch: string;
  /** The story's `file_scope` globs, relative to the repo root. */
  readonly fileScope: readonly string[];
  readonly revoked?: boolean;
}

/** Per-call state of the helper, read by the caller from the helper's own worktree. */
export interface AgyHelperState {
  readonly claim: AgyHelperClaim | null;
  /** The helper's own gated ritual is ready (never copied parent state). */
  readonly ritualReady: boolean;
  /** The helper worktree's current branch; null when unknown. */
  readonly currentBranch: string | null;
  readonly isProtectedBranch: (branch: string) => boolean;
}

// `verify:session-ritual` completes the gated ritual after `session:start` (it runs the
// agent_hooks step), so it is part of the helper's own setup.
const SETUP_VERBS = new Set(["session:start", "session:ready", "verify:session-ritual"]);
const SETUP_PLAIN_FLAGS = /^(--(rearm|json|quiet|defer-owed)|--)$/;
const SETUP_VALUE_FLAGS = /^--(session-id|posture|tier)$/;
const SETUP_EQ_FLAGS = /^--(session-id|posture|tier)=[A-Za-z0-9:_.@-]+$/;
const SETUP_VALUE = /^[A-Za-z0-9:_.@-]+$/;

/**
 * True only for one plain `deft|directive session:start|session:ready` command with
 * the few flags a helper's setup needs: no other flag (so no `--project-root`), no
 * redirect, substitution, chaining or environment prefix. It names Directive's own
 * process, which writes the claim and the helper's own worktree state; it is not a
 * path write the fence would otherwise judge.
 */
export function isAgyHelperSetupCommand(command: string): boolean {
  if (/[<>`$]/.test(command)) return false;
  const segments = splitSegments(command);
  if (segments.length !== 1) return false;
  const tokens = tokenize(segments[0] as string);
  if (tokens === null || tokens.length < 2) return false;
  const head = (tokens[0] as string).toLowerCase();
  if (head !== "deft" && head !== "directive") return false;
  if (!SETUP_VERBS.has(tokens[1] as string)) return false;
  const rest = tokens.slice(2);
  for (let i = 0; i < rest.length; i += 1) {
    const t = rest[i] as string;
    if (SETUP_PLAIN_FLAGS.test(t) || SETUP_EQ_FLAGS.test(t)) continue;
    if (SETUP_VALUE_FLAGS.test(t) && SETUP_VALUE.test(rest[i + 1] ?? "")) {
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

/** State used when the claim record cannot be read: nothing is claimed, nothing is ready. */
export const NO_CLAIM_HELPER_STATE: AgyHelperState = {
  claim: null,
  ritualReady: false,
  currentBranch: null,
  isProtectedBranch: () => true,
};

export interface AgyHelperFenceFs {
  /** Resolve links; null when the path does not exist. */
  readonly realpath: (p: string) => string | null;
  /** True when the (resolved) path is an existing directory. Absent means no. */
  readonly isDir?: (p: string) => boolean;
}

export const defaultAgyHelperFenceFs: AgyHelperFenceFs = {
  isDir(p) {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  realpath(p) {
    try {
      return existsSync(p) ? realpathSync.native(p) : null;
    } catch {
      return null;
    }
  },
};

export type AgyHelperFenceVerdict =
  | { readonly verdict: "allow" }
  | { readonly verdict: "deny"; readonly reason: string };

export interface AgyHelperFenceOptions {
  readonly platform?: NodeJS.Platform;
  readonly fs?: AgyHelperFenceFs;
}

const deny = (reason: string): AgyHelperFenceVerdict => ({ verdict: "deny", reason });
const ALLOW: AgyHelperFenceVerdict = { verdict: "allow" };

interface Flavor {
  readonly p: path.PlatformPath;
  readonly fold: boolean;
}

function flavorFor(platform: NodeJS.Platform): Flavor {
  return {
    p: platform === "win32" ? path.win32 : path.posix,
    fold: platform === "win32" || platform === "darwin",
  };
}

/**
 * Walk an absolute path one segment at a time, following each link before the next
 * segment, so `link/../x` is judged where the shell writes it (links first, then `..`).
 */
function realResolve(f: Flavor, fs: AgyHelperFenceFs, abs: string): string {
  const root = f.p.parse(abs).root;
  let cur = root;
  for (const s of abs.slice(root.length).split(/[\\/]+/)) {
    if (s.length === 0 || s === ".") continue;
    if (s === "..") {
      cur = f.p.dirname(cur);
      continue;
    }
    const next = f.p.join(cur, s);
    cur = fs.realpath(next) ?? next;
  }
  return cur;
}

function fold(f: Flavor, p: string): string {
  return f.fold ? p.toLowerCase() : p;
}

/** Segments of `child` below `dir` (both resolved), or null when not strictly below. */
function segmentsBelow(f: Flavor, dir: string, child: string): string[] | null {
  const rel = f.p.relative(fold(f, dir), fold(f, child));
  if (rel === "" || rel.startsWith("..") || f.p.isAbsolute(rel)) return null;
  return rel.split(/[\\/]+/).filter((s) => s.length > 0);
}

interface PathContext {
  readonly f: Flavor;
  readonly fs: AgyHelperFenceFs;
  readonly helperRoot: string;
  readonly parentRoot: string;
  readonly claim: AgyHelperClaim;
}

/** Hook files and stores a helper may never write, in either root. */
function protectedReason(segs: readonly string[]): string | null {
  const lower = segs.map((s) => s.toLowerCase());
  if (lower[0] === ".git") return "git metadata (.git)";
  if (lower[0] === ".deft") return "a .deft/ store";
  if (lower[0] === ".agents" && lower[1] === "hooks.json") return "a Directive hook file";
  const last = lower[lower.length - 1] ?? "";
  if (last === "deft-hook.mjs" || last.startsWith("deft-hook-")) return "a Directive hook file";
  return null;
}

/** Judge one write target. `raw` is as the tool or command named it. */
function judgeTarget(ctx: PathContext, raw: string): string | null {
  const { f, fs } = ctx;
  if (raw.length === 0 || raw.includes("\0") || /[*?$`]/.test(raw)) {
    return `target "${raw}" cannot be resolved`;
  }
  // Not path.resolve: that collapses `..` before links are followed.
  const abs = f.p.isAbsolute(raw) ? raw : `${ctx.helperRoot}${f.p.sep}${raw}`;
  const real = realResolve(f, fs, abs);
  const root = realResolve(f, fs, ctx.helperRoot);
  const segs = segmentsBelow(f, root, real);
  if (segs === null) {
    const parent = realResolve(f, fs, ctx.parentRoot);
    const pSegs = segmentsBelow(f, parent, real);
    const why = pSegs !== null ? protectedReason(pSegs) : null;
    return why !== null
      ? `target ${raw} is ${why} in the parent root`
      : `target ${raw} is outside the helper worktree`;
  }
  const why = protectedReason(segs);
  if (why !== null) return `target ${raw} is ${why}`;
  if (!matchAny(ctx.claim.fileScope, segs.join("/"))) {
    return `target ${raw} is outside the claimed story's file_scope`;
  }
  return null;
}

// --- shell ---------------------------------------------------------------------------

function tokenize(segment: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let any = false;
  for (const ch of segment) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      any = true;
    } else if (/\s/.test(ch)) {
      if (cur.length > 0 || any) out.push(cur);
      cur = "";
      any = false;
    } else cur += ch;
  }
  if (quote !== null) return null;
  if (cur.length > 0 || any) out.push(cur);
  return out;
}

/** Split on `&&`, `||`, `;`, `|`, a background `&` and newlines; `2>&1` stays whole. */
function splitSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] as string;
    if (quote !== null) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (
      ch === ";" ||
      ch === "|" ||
      ch === "\n" ||
      // `&&` and a background `&`; not the descriptor forms `2>&1`, `<&3` and `&>`.
      (ch === "&" && command[i - 1] !== ">" && command[i - 1] !== "<" && command[i + 1] !== ">")
    ) {
      if (command[i + 1] === ch && (ch === "|" || ch === "&")) i += 1;
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

const GIT_READ = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "grep",
  "describe",
  "shortlog",
  "ls-tree",
  "cat-file",
  "diff-tree",
  "rev-list",
  "merge-base",
]);
/** Writes that move only the checked-out branch, the index or the worktree. */
const GIT_OWN = new Set([
  "add",
  "rm",
  "mv",
  "commit",
  "restore",
  "reset",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "apply",
  "am",
]);

function gitDeny(sub: string, why: string): string {
  return `git ${sub} ${why}`;
}

function refName(spec: string): string {
  return spec.replace(/^refs\/heads\//, "");
}

const BRANCH_READ_FLAGS =
  /^(-v|-vv|-a|-r|--list|--show-current|--contains|--merged|--no-merged|--all|--remotes)$/;
const PUSH_FLAGS = /^(-u|--set-upstream|--no-verify|--force-with-lease|-q|--quiet)$/;

function judgeBranch(
  args: readonly string[],
  claim: AgyHelperClaim,
  own: ReadonlySet<string>,
  current: string,
): string | null {
  const flags = args.filter((a) => a.startsWith("-"));
  const pos = args.filter((a) => !a.startsWith("-"));
  if (
    flags.every((a) => BRANCH_READ_FLAGS.test(a)) &&
    (pos.length === 0 || flags.includes("--list"))
  ) {
    return null;
  }
  // Plain move only: git refuses it when the target name exists. `-M` (move --force)
  // would overwrite a branch that is not the helper's own, so it is not admitted (#7610).
  const rename = flags.length === 1 && /^(-m|--move)$/.test(flags[0] as string);
  if (rename && (pos.length === 1 || pos.length === 2)) {
    const from = pos.length === 2 ? (pos[0] as string) : current;
    const to = pos[pos.length - 1] as string;
    if (!own.has(refName(from)))
      return gitDeny("branch", "renames a branch that is not the helper's own");
    if (refName(to) !== claim.branch) {
      return gitDeny("branch", "must rename to the claimed story's branch name");
    }
    return null;
  }
  return gitDeny("branch", "changes a ref other than the helper's own branch");
}

function judgePush(
  args: readonly string[],
  own: ReadonlySet<string>,
  hasCurrent: boolean,
): string | null {
  const flags = args.filter((a) => a.startsWith("-"));
  const pos = args.filter((a) => !a.startsWith("-"));
  if (!flags.every((a) => PUSH_FLAGS.test(a))) {
    return gitDeny("push", "uses a flag that can update other refs");
  }
  if (pos.length !== 2) return gitDeny("push", "must name a remote and one refspec");
  const spec = pos[1] as string;
  if (spec.startsWith("+")) return gitDeny("push", "forced refspec is not allowed");
  const bits = spec.split(":");
  if (bits.length > 2) return gitDeny("push", "has a malformed refspec");
  const src = bits[0] as string;
  const dst = bits[1];
  const srcOk = src === "HEAD" ? hasCurrent : own.has(refName(src));
  const dstOk = dst === undefined ? true : own.has(refName(dst));
  return srcOk && dstOk ? null : gitDeny("push", "updates a branch other than the helper's own");
}

function judgeGit(
  tokens: readonly string[],
  claim: AgyHelperClaim,
  current: string,
): string | null {
  // Any option before the subcommand (-C, --git-dir, -c ...) can move the target.
  const sub = tokens[1];
  if (sub === undefined || sub.startsWith("-")) {
    return "git with an option before the subcommand is not allowed for a helper";
  }
  const args = tokens.slice(2);
  const own = new Set<string>([claim.branch, current]);
  if (GIT_READ.has(sub)) return null;
  if (sub === "rebase") {
    // `git rebase <upstream> <branch>` checks out and rewrites <branch>.
    // `--onto <newbase>` takes a separate value; it is not the upstream or the branch.
    const onto = args.findIndex((a) => a === "--onto");
    const rest = onto === -1 ? args : args.filter((_, i) => i !== onto + 1);
    const pos = rest.filter((a) => !a.startsWith("-"));
    if (pos.length > 2 || (pos.length === 2 && !own.has(refName(pos[1] as string)))) {
      return gitDeny(sub, "would rewrite a branch other than the helper's own");
    }
  }
  if (GIT_OWN.has(sub)) {
    return args.some((a) => /^--(git-dir|work-tree|exec-path)/.test(a))
      ? gitDeny(sub, "names another git dir")
      : null;
  }
  if (sub === "branch") return judgeBranch(args, claim, own, current);
  if (sub === "push") return judgePush(args, own, true);
  return gitDeny(
    sub,
    "is not an allowed helper git command (refs, tags, config, stash and the rest are denied)",
  );
}

const FILE_VERBS = new Set([
  "cp",
  "mv",
  "rm",
  "mkdir",
  "touch",
  "ln",
  "install",
  "rmdir",
  "del",
  "erase",
  "ri",
  "rd",
  "copy",
  "move",
  "md",
  "ni",
  "tee",
  // PowerShell full file-cmdlet names (#7793 / #7580).
  "remove-item",
  "copy-item",
  "move-item",
  "new-item",
  "rename-item",
  "clear-content",
]);

/** Verbs that change the execution location; the fence cannot follow them. */
const CHDIR_VERBS = new Set(["cd", "pushd", "popd", "chdir", "set-location", "sl"]);
/** Verbs that copy or move: only the destination is written (and a moved source). */
const COPY_VERBS = new Set(["cp", "mv", "ln", "install", "copy", "move", "copy-item", "move-item"]);
const COPY_PLAIN_FLAGS =
  /^-[rRfpavnuiTHLP]+$|^--(recursive|force|preserve|no-clobber|verbose|archive)$|^-(force|recurse|passthru|verbose|confirm)$/i;
/** An environment name that can move git's target repository, index or objects. */
const GIT_ENV = /\bGIT_[A-Z_]+=/;

function redirectTargets(segment: string): string[] {
  const out: string[] = [];
  for (const m of segment.matchAll(/(?:^|[^<>&\d])\d?>{1,2}\s*([^\s&|;]+)/g)) {
    const t = (m[1] as string).replace(/^["']|["']$/g, "");
    if (t !== "/dev/null" && t !== "NUL" && t !== "$null") out.push(t);
  }
  return out;
}

/** Targets a file verb writes, or a denial when the form cannot be read. */
function trimTrailingSeparators(p: string): string {
  let end = p.length;
  while (end > 0 && (p[end - 1] === "/" || p[end - 1] === "\\")) end -= 1;
  return p.slice(0, end);
}

function verbTargets(
  verb: string,
  args: readonly string[],
  isDir: (p: string) => boolean,
): { readonly targets: string[] } | { readonly deny: string } {
  if (COPY_VERBS.has(verb)) {
    const targets: string[] = [];
    const pos: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] as string;
      const lower = a.toLowerCase();
      if (a === "-t" || a === "--target-directory" || lower === "-destination") {
        const v = args[i + 1];
        if (v === undefined) return { deny: `${verb} has ${a} without a destination` };
        targets.push(v);
        i += 1;
      } else if (a.startsWith("--target-directory=")) {
        targets.push(a.slice("--target-directory=".length));
      } else if (lower.startsWith("-destination:")) {
        targets.push(a.slice("-destination:".length));
      } else if (lower === "-path" || lower === "-literalpath") {
        const v = args[i + 1];
        if (v === undefined) return { deny: `${verb} has ${a} without a path` };
        pos.push(v);
        i += 1;
      } else if (lower.startsWith("-path:") || lower.startsWith("-literalpath:")) {
        pos.push(a.slice(a.indexOf(":") + 1));
      } else if (a.startsWith("-") && a.length > 1) {
        if (!COPY_PLAIN_FLAGS.test(a))
          return { deny: `${verb} uses an option the fence cannot read (${a})` };
      } else pos.push(a);
    }
    // A directory destination (-t, a trailing separator, or an existing directory)
    // receives files that carry the source names, so check those final paths.
    const dirs = [...targets];
    if (targets.length === 0 && pos.length > 0) {
      const dest = pos[pos.length - 1] as string;
      targets.push(dest);
      if (/[\\/]$/.test(dest) || isDir(dest)) dirs.push(dest);
    }
    for (const d of dirs) {
      const dir = trimTrailingSeparators(d);
      for (const s of pos) {
        const base = s
          .split(/[\\/]+/)
          .filter((x) => x.length > 0)
          .pop();
        if (base !== undefined && base !== "." && base !== "..") targets.push(`${dir}/${base}`);
      }
    }
    // A move removes its sources, so they are written too.
    if (verb === "mv" || verb === "move" || verb === "move-item") targets.push(...pos);
    return { targets };
  }
  const targets: string[] = [];
  for (const a of args) {
    const lower = a.toLowerCase();
    if (lower.startsWith("-path:") || lower.startsWith("-literalpath:")) {
      const v = a.slice(a.indexOf(":") + 1);
      if (v.length > 0) targets.push(v);
    } else if (!a.startsWith("-") || a.length === 1) {
      targets.push(a);
    }
  }
  return { targets };
}

function shellTargets(
  tokens: readonly string[],
  isDir: (p: string) => boolean,
): { readonly targets: string[] } | { readonly deny: string } {
  const verb = (tokens[0] ?? "").toLowerCase();
  const args = tokens.slice(1);
  if (FILE_VERBS.has(verb)) return verbTargets(verb, args, isDir);
  if ((verb === "sed" || verb === "perl") && tokens.some((a) => /^-[a-zA-Z]*i/.test(a))) {
    return { targets: args.filter((a) => !a.startsWith("-")).slice(1) };
  }
  return { targets: [] };
}

/** Files an allowed git verb changes in the worktree. */
function gitFileTargets(tokens: readonly string[]): string[] {
  const sub = tokens[1] as string;
  if (sub !== "rm" && sub !== "mv" && sub !== "restore") return [];
  return tokens.slice(2).filter((a) => a !== "--" && (!a.startsWith("-") || a.length === 1));
}

function judgeShell(command: string, ctx: PathContext, current: string): string | null {
  for (const seg of splitSegments(command)) {
    if (GIT_ENV.test(seg)) return "an environment name that moves git's repository is not allowed";
    const tokens = tokenize(seg);
    if (tokens === null) return "shell command could not be parsed";
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] as string))
      tokens.shift();
    if (tokens.length === 0) continue;
    if (tokens.some((t) => /(^|\s|=)(deft:)?agy[:-]admit-story$/.test(t))) {
      return "a helper never admits stories (agy:admit-story)";
    }
    const head = (tokens[0] as string).toLowerCase();
    if (CHDIR_VERBS.has(head)) return `${head} changes the directory the fence checks from`;
    const targets: string[] = redirectTargets(seg);
    if (head === "git") {
      const why = judgeGit(tokens, ctx.claim, current);
      if (why !== null) return why;
      targets.push(...gitFileTargets(tokens));
    } else {
      const found = shellTargets(tokens, (p) => {
        const abs = ctx.f.p.isAbsolute(p) ? p : `${ctx.helperRoot}${ctx.f.p.sep}${p}`;
        return ctx.fs.isDir?.(realResolve(ctx.f, ctx.fs, abs)) === true;
      });
      if ("deny" in found) return found.deny;
      targets.push(...found.targets, ...classifyShellWriteTargets(seg).map((t) => t.path));
    }
    for (const t of targets) {
      const why = judgeTarget(ctx, t);
      if (why !== null) return why;
    }
  }
  return null;
}

/**
 * Decide one gated tool call from a recognised helper. The verdict is final: the
 * caller never downgrades a deny (the merge-gate warner path included).
 */
export function evaluateAgyHelperFence(
  hookTool: string | null,
  payload: unknown,
  shape: AgyHelperRecognised,
  state: AgyHelperState,
  options: AgyHelperFenceOptions = {},
): AgyHelperFenceVerdict {
  // The dispatcher passes a payload already normalised to canonical names (Bash, Write);
  // the agy name survives in toolCall.name.
  const rawCall = record(record(payload)?.toolCall);
  const toolName = typeof rawCall?.name === "string" ? rawCall.name : hookTool;
  if (!agyToolIsGated(toolName)) return ALLOW;
  const name = toolName ?? "this tool";
  if (toolName === "invoke_subagent" || toolName === "run_workflow" || toolName === "swarm") {
    return deny(`a helper never spawns (${name})`);
  }
  if (toolName === "run_command") {
    const setup = hookShellCommand(normalizeAgyHookPayload(payload), "agy");
    if (setup !== null && isAgyHelperSetupCommand(setup)) return ALLOW;
  }
  const claim = state.claim;
  if (claim === null) return deny("the helper has no claimed story");
  if (claim.revoked === true) return deny("the helper's claim was revoked");
  if (!state.ritualReady) return deny("the helper's own ritual is not ready");
  const branch = state.currentBranch;
  if (branch === null) return deny("the helper's current branch is unknown");
  if (state.isProtectedBranch(branch)) return deny(`the helper is on protected branch ${branch}`);

  const ctx: PathContext = {
    f: flavorFor(options.platform ?? process.platform),
    fs: options.fs ?? defaultAgyHelperFenceFs,
    helperRoot: shape.payloadRoot,
    parentRoot: shape.parentRoot,
    claim,
  };
  const normalized = normalizeAgyHookPayload(payload);
  if (toolName === "run_command") {
    const command = hookShellCommand(normalized, "agy");
    if (command === null) return deny("the shell command could not be read");
    const why = judgeShell(command, ctx, branch);
    return why === null ? ALLOW : deny(why);
  }
  const targets = hookMutationTargetPaths(normalized);
  if (targets.length === 0) return deny(`the write target of ${name} could not be read`);
  for (const t of targets) {
    const why = judgeTarget(ctx, t);
    if (why !== null) return deny(why);
  }
  return ALLOW;
}

export function agyHelperFenceDenialMessage(toolName: string | null, reason: string): string {
  return (
    `Directive denied agy ${toolName ?? "this tool"}: helper fence: ${reason}. A helper ` +
    "writes only inside its own worktree and its claimed story's file_scope, and moves only " +
    "its own branch. Do the work in the parent session."
  );
}

// --- per-call helper state (#7609) ---------------------------------------------------
//
// Replaces the "no claim" default of the `agyHelperState` seam. Every call re-reads:
// the claim from the admitted-story record in the git common dir (never from state
// copied into the helper's `.deft/`: the helper's claim file, the story's claim file and
// the parent's admission must agree); the helper's own gated ritual, ready only when it
// is bound to the helper's own session id (a ritual copied from the parent names the
// parent's id); and the helper worktree's current branch. Any failed read gives the
// fail-closed value (no claim, not ready, unknown branch).

export interface AgyHelperStateDeps {
  readonly runGit?: GitRunner;
  readonly environ?: NodeJS.ProcessEnv;
  /** Gated ritual read for a root; default is the no-write inspect. */
  readonly inspectRitual?: (root: string) => Pick<VerifyResult, "code" | "boundSessionId">;
}

const PROTECTED_NAME = /^(master|main|trunk|develop|development|production|prod|release\/.+)$/;

/** A branch is protected by name, or when it is the remote's default branch. */
export function isAgyHelperProtectedBranch(
  root: string,
  branch: string,
  runGit: GitRunner = defaultGitRunner,
): boolean {
  if (PROTECTED_NAME.test(branch)) return true;
  const head = runGit(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  return head.code === 0 && head.stdout.trim() === `origin/${branch}`;
}

function currentBranchOf(root: string, runGit: GitRunner): string | null {
  const out = runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const name = out.code === 0 ? out.stdout.trim() : "";
  return name.length > 0 ? name : null;
}

/** The helper's own session id as its hook payload presents it, or null. */
export function agyHelperOwnSessionId(
  payload: unknown,
  environ: NodeJS.ProcessEnv = process.env,
): string | null {
  const identity = resolveHookHostIdentity("agy", payload, environ);
  return identity.status === "ok" ? identity.sessionId : null;
}

export interface AgyHelperSpawnAdmissionInput {
  /** The parent's gated ritual verified (exit 0) and bound to the parent's own id. */
  readonly ritualCode: number | null;
  readonly ritualBoundSessionId: string | undefined;
  /** The parent's host session id (null when the host gave none). */
  readonly actorSessionId: string | null;
  /** The parent holds a live occupancy lease as its owner. */
  readonly liveLeaseOwner: boolean;
  /** The parent's conversation id as the hook payload presents it (agy `conversationId`). */
  readonly parentConversationId: string | null;
  readonly commonDir: string | null;
}

export type AgyHelperSpawnAdmission =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Admission of the `self` + `share` spawn (#7609): the parent has a ready gated ritual
 * bound to its own id, a live occupancy lease, and at least one admitted, unclaimed
 * story. Pure given its inputs; the caller reads them.
 */
export function evaluateAgyHelperSpawnAdmission(
  input: AgyHelperSpawnAdmissionInput,
  hasUnclaimed: (commonDir: string, parentId: string) => boolean,
): AgyHelperSpawnAdmission {
  if (input.actorSessionId === null) return { ok: false, reason: "the parent session is unknown" };
  if (input.ritualCode !== 0)
    return { ok: false, reason: "the parent's gated ritual is not ready" };
  if (input.ritualBoundSessionId !== input.actorSessionId) {
    return { ok: false, reason: "the parent's ritual is not bound to this session" };
  }
  if (!input.liveLeaseOwner) {
    return { ok: false, reason: "the parent holds no live occupancy lease" };
  }
  if (input.parentConversationId === null || input.commonDir === null) {
    return { ok: false, reason: "the parent conversation or repository could not be read" };
  }
  if (!hasUnclaimed(input.commonDir, input.parentConversationId)) {
    return {
      ok: false,
      reason:
        "the parent has no admitted, unclaimed story (run `deft agy:admit-story` for each helper first)",
    };
  }
  return { ok: true };
}

export function readAgyHelperState(
  shape: AgyHelperRecognised,
  payload: unknown,
  deps: AgyHelperStateDeps = {},
): AgyHelperState {
  try {
    const runGit = deps.runGit ?? defaultGitRunner;
    // The same reader `session:start` used to write the claim (the `.git` file, no spawn).
    const commonDir =
      readAgyHelperRootIdentity(shape.payloadRoot)?.commonDir ??
      gitCommonDir(shape.payloadRoot, runGit);
    if (commonDir === null) return NO_CLAIM_HELPER_STATE;
    const found = readAgyHelperClaim({
      commonDir,
      parentId: shape.conversationId,
      helperRoot: shape.payloadRoot,
      helperLeaf: shape.leaf,
    });
    const own = agyHelperOwnSessionId(payload, deps.environ);
    const ritual =
      own === null
        ? null
        : (
            deps.inspectRitual ??
            ((root: string) =>
              inspectSessionRitual(root, { tier: "gated", posture: "mutation", runGit }))
          )(shape.payloadRoot);
    return {
      claim:
        found === null
          ? null
          : {
              storyId: found.storyId,
              branch: found.branch,
              fileScope: found.fileScope,
              revoked: found.revoked,
            },
      ritualReady: ritual !== null && ritual.code === 0 && ritual.boundSessionId === own,
      currentBranch: currentBranchOf(shape.payloadRoot, runGit),
      isProtectedBranch: (branch) => isAgyHelperProtectedBranch(shape.payloadRoot, branch, runGit),
    };
  } catch {
    return NO_CLAIM_HELPER_STATE;
  }
}
