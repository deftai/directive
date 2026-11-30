/**
 * Admitted-story record for Antigravity (`agy`) helpers (#7609, slice s4-admit-claim
 * of #7580).
 *
 * The parent admits stories for helpers; each helper claims exactly one at its first
 * `session:start`. All state lives in the git common dir under
 * `deft-agy-helpers/<parentConversationId>/`, one small file per fact, created
 * exclusively, so a claim is atomic without a lock:
 *
 * - `admit-<story>.json`   the parent's admission (story, branch, file_scope frozen)
 * - `claim-<story>.json`   the one claim on that story (names the helper worktree)
 * - `helper-<hash>.json`   the one claim of that helper worktree (it claims once)
 * - `revoke-<story>.json`  the parent's revocation of the admission or claim
 *
 * The claim writes only its two claim files and the helper's own story-binding record
 * (`deft-story-binding/`). It never touches the parent's lease or applying-host record.
 * The store is cooperative like the story-binding store: a same-user process can write
 * it. The helper fences (agy-helper-fences.ts) deny a helper's own writes into `.git`
 * and `.deft/`, and the claim is written by Directive's own `session:start`, not by a
 * helper tool call.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ContainedWriteError,
  ContainedWriteErrorCode,
  containedRemove,
  containedWrite,
  readRegularFileNoFollow,
} from "../fs/contained-write.js";
import { readAgyHelperRootIdentity } from "../hooks/classify/agy-helper-shape.js";
import { defaultGitRunner, gitCommonDir } from "../session/git.js";
import { ensureStoryBindingRecord } from "./story-binding-record.js";

export const AGY_HELPER_STORE_DIR = "deft-agy-helpers";
export const AGY_HELPER_ADMIT_SCHEMA = "deft.agy-helper-admit.v1";

/** A plain parent conversation id: no separators, dots or spaces. */
const PARENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** A story id (plan id or issue number): file-name safe. */
const STORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A branch name for the claimed story: no leading dash, no `..`, no spaces. */
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,199}$/;

export interface AgyHelperAdmission {
  readonly storyId: string;
  /** The story's normal branch name (the delivery rename target). */
  readonly branch: string;
  /** The story's `file_scope` globs, frozen at admission. */
  readonly fileScope: readonly string[];
  /** Leaf of the helper worktree that claimed the story; null while unclaimed. */
  readonly claimedBy: string | null;
  readonly revoked: boolean;
}

export type AgyHelperRecordResult<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly reason: string };

function failed(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason };
}

function storeRel(parentId: string, name: string): string {
  return join(AGY_HELPER_STORE_DIR, parentId, name);
}

function pathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function helperFileName(helperRoot: string): string {
  return `helper-${createHash("sha256").update(pathKey(helperRoot)).digest("hex").slice(0, 32)}.json`;
}

function idsOk(parentId: string, storyId?: string): string | null {
  if (!PARENT_ID.test(parentId)) return "the parent conversation id is not plain";
  if (storyId !== undefined && !STORY_ID.test(storyId)) return "the story id is not file-name safe";
  return null;
}

function readJson(commonDir: string, rel: string): Record<string, unknown> | null {
  const text = readRegularFileNoFollow(join(commonDir, rel));
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Create a file exclusively. True when created, false when it already exists, null on error. */
function createOnce(commonDir: string, rel: string, data: unknown): boolean | null {
  try {
    containedWrite({
      root: commonDir,
      target: rel,
      data: `${JSON.stringify(data, null, 2)}\n`,
      mode: "create",
      mutation: false,
    });
    return true;
  } catch (err) {
    if (err instanceof ContainedWriteError && err.code === ContainedWriteErrorCode.EXISTS) {
      return false;
    }
    return null;
  }
}

function removeQuiet(commonDir: string, rel: string): void {
  try {
    containedRemove({ root: commonDir, target: rel, mutation: false });
  } catch {
    // A leftover file is harmless: readers check every file against the others.
  }
}

/** The parent admits a story for helpers. Re-admitting an admitted story keeps the record. */
export function admitAgyHelperStory(input: {
  readonly commonDir: string;
  readonly parentId: string;
  readonly storyId: string;
  readonly branch: string;
  readonly fileScope: readonly string[];
}): AgyHelperRecordResult<{ readonly alreadyAdmitted: boolean }> {
  const bad = idsOk(input.parentId, input.storyId);
  if (bad !== null) return failed(bad);
  if (!BRANCH.test(input.branch) || input.branch.includes("..")) {
    return failed("the story branch name is not valid");
  }
  if (input.fileScope.length === 0 || input.fileScope.some((g) => g.trim().length === 0)) {
    return failed("the story has no file_scope to fence the helper to");
  }
  const created = createOnce(
    input.commonDir,
    storeRel(input.parentId, `admit-${input.storyId}.json`),
    {
      schema: AGY_HELPER_ADMIT_SCHEMA,
      story_id: input.storyId,
      branch: input.branch,
      file_scope: input.fileScope,
    },
  );
  if (created === null) return failed("the admission could not be written");
  return { ok: true, alreadyAdmitted: !created };
}

/** The parent revokes a story: an unclaimed story is no longer offered, a claim is void. */
export function revokeAgyHelperStory(input: {
  readonly commonDir: string;
  readonly parentId: string;
  readonly storyId: string;
}): AgyHelperRecordResult<unknown> {
  const bad = idsOk(input.parentId, input.storyId);
  if (bad !== null) return failed(bad);
  if (readJson(input.commonDir, storeRel(input.parentId, `admit-${input.storyId}.json`)) === null) {
    return failed("the story was not admitted");
  }
  const created = createOnce(
    input.commonDir,
    storeRel(input.parentId, `revoke-${input.storyId}.json`),
    {
      schema: AGY_HELPER_ADMIT_SCHEMA,
      story_id: input.storyId,
      revoked: true,
    },
  );
  return created === null ? failed("the revocation could not be written") : { ok: true };
}

function parseAdmit(raw: Record<string, unknown> | null): {
  storyId: string;
  branch: string;
  fileScope: string[];
} | null {
  if (raw === null || raw.schema !== AGY_HELPER_ADMIT_SCHEMA) return null;
  const { story_id: storyId, branch, file_scope: scope } = raw;
  if (typeof storyId !== "string" || !STORY_ID.test(storyId)) return null;
  if (typeof branch !== "string" || !BRANCH.test(branch)) return null;
  if (!Array.isArray(scope) || scope.length === 0 || !scope.every((g) => typeof g === "string")) {
    return null;
  }
  return { storyId, branch, fileScope: scope as string[] };
}

function admissionFor(
  commonDir: string,
  parentId: string,
  storyId: string,
): AgyHelperAdmission | null {
  const admit = parseAdmit(readJson(commonDir, storeRel(parentId, `admit-${storyId}.json`)));
  if (admit === null || admit.storyId !== storyId) return null;
  const claim = readJson(commonDir, storeRel(parentId, `claim-${storyId}.json`));
  const claimedBy = typeof claim?.helper_leaf === "string" ? claim.helper_leaf : null;
  const revoked =
    readJson(commonDir, storeRel(parentId, `revoke-${storyId}.json`))?.revoked === true;
  return { ...admit, claimedBy, revoked };
}

/** Every admission of this parent, in story-id order. Unreadable entries are skipped. */
export function listAgyHelperAdmissions(
  commonDir: string,
  parentId: string,
): readonly AgyHelperAdmission[] {
  if (idsOk(parentId) !== null) return [];
  let names: string[];
  try {
    names = readdirSync(join(commonDir, AGY_HELPER_STORE_DIR, parentId));
  } catch {
    return [];
  }
  const out: AgyHelperAdmission[] = [];
  for (const name of names.sort()) {
    const m = /^admit-(.+)\.json$/.exec(name);
    if (m?.[1] === undefined) continue;
    const a = admissionFor(commonDir, parentId, m[1]);
    if (a !== null) out.push(a);
  }
  return out;
}

/** True when the parent has at least one admitted story that no helper has claimed. */
export function hasUnclaimedAdmittedStory(commonDir: string, parentId: string): boolean {
  return listAgyHelperAdmissions(commonDir, parentId).some(
    (a) => !a.revoked && a.claimedBy === null,
  );
}

export interface AgyHelperClaimRecord {
  readonly storyId: string;
  readonly branch: string;
  readonly fileScope: readonly string[];
  readonly revoked: boolean;
}

/**
 * A helper's claim, read fresh on every call. The claim is valid only when the helper's
 * own claim file, the story's claim file and the admission all agree; anything else
 * (missing, mismatched, copied from another worktree) is no claim.
 */
export function readAgyHelperClaim(input: {
  readonly commonDir: string;
  readonly parentId: string;
  readonly helperRoot: string;
  readonly helperLeaf: string;
}): AgyHelperClaimRecord | null {
  if (idsOk(input.parentId) !== null) return null;
  const mine = readJson(
    input.commonDir,
    storeRel(input.parentId, helperFileName(input.helperRoot)),
  );
  const storyId = mine?.story_id;
  if (typeof storyId !== "string" || !STORY_ID.test(storyId)) return null;
  if (mine?.helper_root !== input.helperRoot || mine?.helper_leaf !== input.helperLeaf) return null;
  const claim = readJson(input.commonDir, storeRel(input.parentId, `claim-${storyId}.json`));
  if (claim?.helper_root !== input.helperRoot || claim?.helper_leaf !== input.helperLeaf) {
    return null;
  }
  const admission = admissionFor(input.commonDir, input.parentId, storyId);
  if (admission === null) return null;
  return {
    storyId,
    branch: admission.branch,
    fileScope: admission.fileScope,
    revoked: admission.revoked,
  };
}

interface ClaimInput {
  readonly commonDir: string;
  readonly parentId: string;
  readonly helperRoot: string;
  readonly helperLeaf: string;
}
type ClaimResult = AgyHelperRecordResult<{
  readonly claim: AgyHelperClaimRecord;
  readonly alreadyClaimed: boolean;
}>;

/**
 * Take the per-helper setup lock. The lock file carries the owner's pid and appears
 * whole: the content is written to a private file that is then hard-linked into place
 * (the link fails when the lock exists), so a lock is never empty or half written.
 */
function takeSetupLock(commonDir: string, lockRel: string): "taken" | "busy" | "error" {
  const lockPath = join(commonDir, lockRel);
  const tmpRel = `${lockRel}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const tmp = join(commonDir, tmpRel);
  try {
    containedWrite({
      root: commonDir,
      target: tmpRel,
      data: JSON.stringify({ pid: process.pid }),
      mode: "create",
      mutation: false,
    });
    linkSync(tmp, lockPath);
    return "taken";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EEXIST" ? "busy" : "error";
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // The private file may not exist; nothing to clean.
    }
  }
}

/** True when the lock names a process that no longer exists (a crashed setup). */
function setupLockOwnerGone(commonDir: string, lockRel: string): boolean {
  const pid = readJson(commonDir, lockRel)?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * The helper's first `session:start` claim: exactly one admitted, unclaimed, unrevoked
 * story, atomically, plus the helper's own story-binding record. A helper that already
 * holds a claim gets that claim back (no second story). Setup of one helper is
 * serialized by an exclusive lock file, so two overlapping `session:start` calls of the
 * same helper cannot each take a story; the loser is told to run it again.
 */
export function claimAgyHelperStory(input: ClaimInput): ClaimResult {
  const bad = idsOk(input.parentId);
  if (bad !== null) return failed(bad);
  const lockRel = storeRel(
    input.parentId,
    helperFileName(input.helperRoot).replace(/\.json$/, ".lock"),
  );
  let held = takeSetupLock(input.commonDir, lockRel);
  if (held === "busy" && setupLockOwnerGone(input.commonDir, lockRel)) {
    removeQuiet(input.commonDir, lockRel);
    held = takeSetupLock(input.commonDir, lockRel);
  }
  if (held !== "taken") {
    return failed("another setup of this helper is running; run session:start again");
  }
  try {
    return claimLocked(input);
  } finally {
    removeQuiet(input.commonDir, lockRel);
  }
}

function claimLocked(input: ClaimInput): ClaimResult {
  const bad = idsOk(input.parentId);
  if (bad !== null) return failed(bad);
  const helperRel = storeRel(input.parentId, helperFileName(input.helperRoot));
  const base = { helper_root: input.helperRoot, helper_leaf: input.helperLeaf };
  const bind = (storyId: string) =>
    ensureStoryBindingRecord({
      commonDir: input.commonDir,
      worktreePath: input.helperRoot,
      storyId,
      attemptIds: [`agy-helper:${input.helperLeaf}`],
    });
  const existing = readAgyHelperClaim(input);
  if (existing !== null) {
    if (existing.revoked) return failed("the helper's claim was revoked by the parent");
    // A crash after the claim files but before the binding leaves no binding: restore it.
    const rebound = bind(existing.storyId);
    if (!rebound.ok) return failed(`the story binding could not be written: ${rebound.detail}`);
    return { ok: true, claim: existing, alreadyClaimed: true };
  }
  // A crash between the story claim and the helper file leaves a claim that names this
  // helper but no helper file: finish it (the story is this helper's own, never a new one).
  for (const story of listAgyHelperAdmissions(input.commonDir, input.parentId)) {
    if (story.claimedBy !== input.helperLeaf || story.revoked) continue;
    const claimFile = readJson(
      input.commonDir,
      storeRel(input.parentId, `claim-${story.storyId}.json`),
    );
    if (claimFile?.helper_root !== input.helperRoot) continue;
    if (
      createOnce(input.commonDir, helperRel, {
        schema: AGY_HELPER_ADMIT_SCHEMA,
        story_id: story.storyId,
        ...base,
      }) === null
    ) {
      return failed("the interrupted claim could not be completed");
    }
    const done = bind(story.storyId);
    if (!done.ok) return failed(`the story binding could not be written: ${done.detail}`);
    return {
      ok: true,
      alreadyClaimed: false,
      claim: {
        storyId: story.storyId,
        branch: story.branch,
        fileScope: story.fileScope,
        revoked: false,
      },
    };
  }
  // A helper file with no valid claim behind it is a half claim from a crash; a helper
  // never takes a second story, so refuse rather than guess.
  if (readJson(input.commonDir, helperRel) !== null) {
    return failed("this helper worktree already holds a claim that cannot be read");
  }
  const candidates = listAgyHelperAdmissions(input.commonDir, input.parentId).filter(
    (a) => !a.revoked && a.claimedBy === null,
  );
  if (candidates.length === 0) return failed("the parent has no admitted, unclaimed story");
  for (const story of candidates) {
    const claimed = createOnce(
      input.commonDir,
      storeRel(input.parentId, `claim-${story.storyId}.json`),
      {
        schema: AGY_HELPER_ADMIT_SCHEMA,
        story_id: story.storyId,
        ...base,
      },
    );
    if (claimed === null) return failed("the claim could not be written");
    if (!claimed) continue; // another helper took it first
    const mine = createOnce(input.commonDir, helperRel, {
      schema: AGY_HELPER_ADMIT_SCHEMA,
      story_id: story.storyId,
      ...base,
    });
    if (mine !== true) {
      // An overlapping setup of the same helper may have finished this very claim (the
      // recovery path above): then the claim is ours and must stay. Only a helper file
      // that names another story means this story claim was taken in vain.
      const theirs = mine === false ? readJson(input.commonDir, helperRel) : null;
      const sameClaim =
        theirs?.story_id === story.storyId &&
        theirs?.helper_root === input.helperRoot &&
        theirs?.helper_leaf === input.helperLeaf;
      if (!sameClaim) {
        // A helper file that cannot be read yet may be mid-write by the overlapping
        // setup: keep the claim (the next session:start finishes it) and report a retry.
        if (theirs === null)
          return failed("the helper's claim is being written; run session:start again");
        removeQuiet(input.commonDir, storeRel(input.parentId, `claim-${story.storyId}.json`));
        return failed("this helper worktree already holds a claim");
      }
    }
    // The claim files stay if the binding fails: the next session:start restores it.
    const bound = bind(story.storyId);
    if (!bound.ok) return failed(`the story binding could not be written: ${bound.detail}`);
    return {
      ok: true,
      alreadyClaimed: false,
      claim: {
        storyId: story.storyId,
        branch: story.branch,
        fileScope: story.fileScope,
        revoked: false,
      },
    };
  }
  return failed("every admitted story was claimed by another helper first");
}

// --- `deft agy:admit-story` ----------------------------------------------------------
//
// The parent's agent command that admits, revokes or lists the stories helpers may
// claim. No operator approval per spawn; the record is keyed by the parent conversation
// id, which comes only from the environment (never a flag), and a helper worktree
// refuses the command, so a helper cannot admit stories for itself.

export const AGY_ADMIT_STORY_HELP = `agy:admit-story - admit stories for Antigravity helpers (#7609)

Usage:
  deft agy:admit-story --scope-id <plan id | issue number> --branch <story branch> [--project-root <path>]
  deft agy:admit-story --revoke --scope-id <plan id | issue number>
  deft agy:admit-story --list

The parent records each story it lets a helper (invoke_subagent TypeName "self",
Workspace "share") claim. A helper claims exactly one at its first session:start. The
story's file_scope is read from its active xBRIEF and frozen at admission. The parent
conversation id is ANTIGRAVITY_CONVERSATION_ID; the command refuses without it and
refuses inside a helper worktree.

Exit codes: 0 ok, 1 refused, 2 usage.
`;

interface AdmitArgs {
  scopeId: string | null;
  branch: string | null;
  projectRoot: string;
  revoke: boolean;
  list: boolean;
  help: boolean;
  error?: string;
}

function parseAdmitArgs(argv: readonly string[], cwd: string): AdmitArgs {
  const out: AdmitArgs = {
    scopeId: null,
    branch: null,
    projectRoot: cwd,
    revoke: false,
    list: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] as string;
    const next = argv[i + 1];
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--revoke") out.revoke = true;
    else if (a === "--list") out.list = true;
    else if ((a === "--scope-id" || a === "--scope") && next !== undefined) {
      out.scopeId = next;
      i += 1;
    } else if (a === "--branch" && next !== undefined) {
      out.branch = next;
      i += 1;
    } else if (a === "--project-root" && next !== undefined) {
      out.projectRoot = next;
      i += 1;
    } else {
      return { ...out, error: `unknown or incomplete argument: ${a}` };
    }
  }
  return out;
}

interface StoryBrief {
  readonly planId: string;
  readonly fileScope: string[];
}

/** Find the active brief by plan id or issue number and read its swarm.file_scope. */
function readActiveStory(projectRoot: string, scopeId: string): StoryBrief | null {
  const dir = join(projectRoot, "xbrief", "active");
  if (!existsSync(dir)) return null;
  const matches: StoryBrief[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".xbrief.json")) continue;
    try {
      const plan = (
        JSON.parse(readFileSync(join(dir, name), "utf8")) as {
          plan?: { id?: unknown; metadata?: { swarm?: { file_scope?: unknown } } };
        }
      ).plan;
      const id = plan?.id;
      if (typeof id !== "string") continue;
      // The issue field of `YYYY-MM-DD-<issue>-<slug>`, never a digit run in the date.
      const issueField = /^\d{4}-\d{2}-\d{2}-(\d+)-/.exec(name)?.[1];
      if (id !== scopeId && issueField !== scopeId) continue;
      const scope = plan?.metadata?.swarm?.file_scope;
      if (!Array.isArray(scope) || !scope.every((g) => typeof g === "string")) return null;
      matches.push({ planId: id, fileScope: scope as string[] });
    } catch {
      // An unreadable brief cannot match; keep looking.
    }
  }
  // An ambiguous match is refused, never guessed.
  return matches.length === 1 ? (matches[0] as StoryBrief) : null;
}

export interface AgyAdmitStoryDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly out?: (text: string) => void;
  readonly err?: (text: string) => void;
}

export function agyAdmitStoryMain(
  argv: string[] = process.argv.slice(2),
  deps: AgyAdmitStoryDeps = {},
): number {
  const out = deps.out ?? ((t: string) => process.stdout.write(t));
  const err = deps.err ?? ((t: string) => process.stderr.write(t));
  const env = deps.env ?? process.env;
  const args = parseAdmitArgs(argv, deps.cwd ?? process.cwd());
  if (args.help) {
    out(AGY_ADMIT_STORY_HELP);
    return 0;
  }
  if (args.error !== undefined) {
    err(`agy:admit-story: ${args.error}\n`);
    return 2;
  }
  const projectRoot = resolve(args.projectRoot);
  if (readAgyHelperRootIdentity(projectRoot) !== null) {
    err("agy:admit-story: refused: a helper worktree never admits stories.\n");
    return 1;
  }
  const parentId = env.ANTIGRAVITY_CONVERSATION_ID?.trim() ?? "";
  if (parentId.length === 0) {
    err("agy:admit-story: refused: ANTIGRAVITY_CONVERSATION_ID is not set (not an agy session).\n");
    return 1;
  }
  const commonDir = gitCommonDir(projectRoot, defaultGitRunner);
  if (commonDir === null) {
    err("agy:admit-story: refused: not a git checkout.\n");
    return 1;
  }
  if (args.list) {
    for (const a of listAgyHelperAdmissions(commonDir, parentId)) {
      const state = a.revoked
        ? "revoked"
        : a.claimedBy === null
          ? "unclaimed"
          : `claimed by ${a.claimedBy}`;
      out(`${a.storyId}\t${a.branch}\t${state}\n`);
    }
    return 0;
  }
  if (args.scopeId === null) {
    err("agy:admit-story: --scope-id is required.\n");
    return 2;
  }
  if (args.revoke) {
    const brief = readActiveStory(projectRoot, args.scopeId);
    const storyId = brief?.planId ?? args.scopeId;
    const revoked = revokeAgyHelperStory({ commonDir, parentId, storyId });
    if (!revoked.ok) {
      err(`agy:admit-story: refused: ${revoked.reason}.\n`);
      return 1;
    }
    out(`revoked ${storyId}\n`);
    return 0;
  }
  if (args.branch === null) {
    err("agy:admit-story: --branch is required.\n");
    return 2;
  }
  const brief = readActiveStory(projectRoot, args.scopeId);
  if (brief === null) {
    err("agy:admit-story: refused: no active xBRIEF with a swarm.file_scope matches --scope-id.\n");
    return 1;
  }
  const admitted = admitAgyHelperStory({
    commonDir,
    parentId,
    storyId: brief.planId,
    branch: args.branch,
    fileScope: brief.fileScope,
  });
  if (!admitted.ok) {
    err(`agy:admit-story: refused: ${admitted.reason}.\n`);
    return 1;
  }
  out(
    `${admitted.alreadyAdmitted ? "already admitted" : "admitted"} ${brief.planId} (${args.branch})\n`,
  );
  return 0;
}
