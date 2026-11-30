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

import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  ContainedWriteError,
  ContainedWriteErrorCode,
  containedRemove,
  containedWrite,
  readRegularFileNoFollow,
} from "../fs/contained-write.js";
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

/**
 * The helper's first `session:start` claim: exactly one admitted, unclaimed, unrevoked
 * story, atomically, plus the helper's own story-binding record. A helper that already
 * holds a claim gets that claim back (no second story). Writes nothing else.
 */
export function claimAgyHelperStory(input: {
  readonly commonDir: string;
  readonly parentId: string;
  readonly helperRoot: string;
  readonly helperLeaf: string;
}): AgyHelperRecordResult<{
  readonly claim: AgyHelperClaimRecord;
  readonly alreadyClaimed: boolean;
}> {
  const bad = idsOk(input.parentId);
  if (bad !== null) return failed(bad);
  const existing = readAgyHelperClaim(input);
  if (existing !== null) {
    return existing.revoked
      ? failed("the helper's claim was revoked by the parent")
      : { ok: true, claim: existing, alreadyClaimed: true };
  }
  const helperRel = storeRel(input.parentId, helperFileName(input.helperRoot));
  // A helper file with no valid claim behind it is a half claim from a crash; a helper
  // never takes a second story, so refuse rather than guess.
  if (readJson(input.commonDir, helperRel) !== null) {
    return failed("this helper worktree already holds a claim that cannot be read");
  }
  const candidates = listAgyHelperAdmissions(input.commonDir, input.parentId).filter(
    (a) => !a.revoked && a.claimedBy === null,
  );
  if (candidates.length === 0) return failed("the parent has no admitted, unclaimed story");
  const base = { helper_root: input.helperRoot, helper_leaf: input.helperLeaf };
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
      removeQuiet(input.commonDir, storeRel(input.parentId, `claim-${story.storyId}.json`));
      return failed("this helper worktree already holds a claim");
    }
    const bound = ensureStoryBindingRecord({
      commonDir: input.commonDir,
      worktreePath: input.helperRoot,
      storyId: story.storyId,
      attemptIds: [`agy-helper:${input.helperLeaf}`],
    });
    if (!bound.ok) {
      removeQuiet(input.commonDir, helperRel);
      removeQuiet(input.commonDir, storeRel(input.parentId, `claim-${story.storyId}.json`));
      return failed(`the story binding could not be written: ${bound.detail}`);
    }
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
