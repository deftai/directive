/**
 * Commit-check admission for the release-bump lane (#6235 B4 / B5).
 *
 * Called from the prospective scope-cover check, beside the planning-only
 * admission and before the story binding and the ready-scope check. A staged
 * set that matches the grant's use record under the one rule
 * (`./match.ts`), on the grant's worktree and branch, with HEAD still on the
 * recorded base, is admitted. Admission takes a reservation under the authz
 * store lock that holds the full admitted set and spends nothing; the grant is
 * spent only by a real commit (see `settleReleaseBumpGrant`).
 *
 * A refusal is never a deny: the caller falls through to the existing rails, so
 * any other staged set meets the normal checks unchanged and touches neither the
 * reservation nor the grant. Only a set that touches a recorded path writes a
 * deny line. No function here throws.
 *
 * Reservation lapse: a reservation lapses when HEAD leaves the recorded base or
 * the grant is spent. While HEAD is on the base a commit may still be in flight,
 * so a second admission is refused only when git's `index.lock` shows one; a
 * failed commit leaves no lock, so the same grant admits a retry.
 */

import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  auditReleaseBump,
  markReleaseBumpSpent,
  mutateReleaseBumpState,
  parseReleaseBumpBinding,
  type ReleaseBumpBinding,
  type ReleaseBumpUseRecord,
  readReleaseBumpState,
  resolveReleaseBumpStore,
  selectReleaseBumpGrant,
} from "../authz/release-bump-grant.js";
import { listGrants } from "../authz/store.js";
import type { HumanOriginGrant } from "../authz/types.js";
import { parseStagedRawZ } from "../hooks/planning-publication.js";
import {
  defaultGitRunner,
  detectBranch,
  type GitRunner,
  sameWorktreePath,
  worktreePath,
} from "../session/git.js";
import { type BumpChangeEntry, matchReleaseBumpSet } from "./match.js";

/** Commit that matches the use record under the one rule, reachable from the branch. */
export function findReleaseBumpCommit(input: {
  readonly worktree: string;
  readonly branch: string;
  readonly record: ReleaseBumpUseRecord;
  readonly runGit?: GitRunner;
}): string | null {
  const runGit = input.runGit ?? defaultGitRunner;
  const listed = runGit(input.worktree, [
    "rev-list",
    "--parents",
    `${input.record.baseSha}..refs/heads/${input.branch}`,
  ]);
  if (listed.code !== 0) return null;
  for (const line of listed.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 2) continue;
    const sha = parts[0] as string;
    if (parts[1] !== input.record.baseSha) continue;
    const diff = runGit(input.worktree, [
      "diff",
      "--raw",
      "-z",
      "--no-abbrev",
      "--no-renames",
      input.record.baseSha,
      sha,
    ]);
    if (diff.code !== 0) continue;
    const parsed = parseStagedRawZ(diff.stdout);
    if (parsed === null) continue;
    const entries: BumpChangeEntry[] = parsed.map((e) => ({
      path: e.path,
      kind: e.kind,
      mode: e.mode,
      blob: e.blob,
    }));
    const verdict = matchReleaseBumpSet({
      baseSha: input.record.baseSha,
      parentSha: input.record.baseSha,
      recorded: input.record.paths,
      entries,
    });
    if (verdict.ok) return sha;
  }
  return null;
}

/**
 * Settle a grant: when a commit on the bound branch matches the use record, mark
 * the grant spent with its sha. Called by the next verb run, admission or audit
 * read that sees the commit. Returns the commit sha when the grant is (now)
 * spent by one, else null.
 */
export function settleReleaseBumpGrant(input: {
  readonly storeRoot: string;
  readonly grant: HumanOriginGrant;
  readonly binding: ReleaseBumpBinding;
  readonly runGit?: GitRunner;
  readonly now?: Date;
}): string | null {
  const state = readReleaseBumpState(input.storeRoot, input.grant.id);
  if (state === null) return null;
  if (state.spent !== null) return state.spent.commit;
  if (state.record === null) return null;
  const commit = findReleaseBumpCommit({
    worktree: input.binding.worktree,
    branch: input.binding.branch,
    record: state.record,
    runGit: input.runGit,
  });
  if (commit === null) return null;
  const marked = markReleaseBumpSpent({
    storeRoot: input.storeRoot,
    grantId: input.grant.id,
    commit,
    now: input.now,
  });
  if (!marked.ok) return null;
  if (!marked.value.already) {
    auditReleaseBump(input.storeRoot, {
      op: "spend",
      result: "allow",
      grant: input.grant,
      message: `release-bump grant ${input.grant.id} spent by commit ${commit}`,
      now: input.now,
    });
  }
  return commit;
}

export type ReleaseBumpAdmissionVerdict =
  | { readonly admitted: true; readonly message: string; readonly grantId: string }
  | {
      readonly admitted: false;
      /** True when the set touched a recorded path (a deny line was written). */
      readonly relevant: boolean;
      readonly reason: string;
    };

export interface ReleaseBumpAdmissionInput {
  /** The checkout the commit targets. */
  readonly projectRoot: string;
  /** Staged index entries (`git diff --cached --raw -z`). */
  readonly entries: readonly BumpChangeEntry[];
  readonly now?: Date;
  readonly runGit?: GitRunner;
  /** Test seam: true when a git commit is in flight in this checkout. */
  readonly commitInFlight?: (root: string, runGit: GitRunner) => boolean;
  /** True when the commit is `git commit --amend`: it replaces HEAD instead of extending it. */
  readonly amend?: boolean;
}

/**
 * Settle every release-bump grant of a store: a commit that matches a use record
 * marks its grant spent. Used by the read path (`authz:show`) so an audit read
 * sees a completed bump as spent. Returns the grant ids it spent.
 */
export function settleReleaseBumpGrantsForStore(input: {
  readonly storeRoot: string;
  readonly runGit?: GitRunner;
  readonly now?: Date;
}): string[] {
  const spent: string[] = [];
  for (const grant of listGrants(input.storeRoot)) {
    const binding = parseReleaseBumpBinding(grant);
    if (binding === null || grant.semantics.usedAt !== null) continue;
    const commit = settleReleaseBumpGrant({
      storeRoot: input.storeRoot,
      grant,
      binding,
      runGit: input.runGit,
      now: input.now,
    });
    if (commit !== null) spent.push(grant.id);
  }
  return spent;
}

function defaultCommitInFlight(root: string, runGit: GitRunner): boolean {
  const lock = runGit(root, ["rev-parse", "--git-path", "index.lock"]);
  if (lock.code !== 0 || lock.stdout.trim().length === 0) return false;
  const rel = lock.stdout.trim();
  return existsSync(isAbsolute(rel) ? rel : resolve(root, rel));
}

function skip(reason: string): ReleaseBumpAdmissionVerdict {
  return { admitted: false, relevant: false, reason };
}

export function evaluateReleaseBumpAdmission(
  input: ReleaseBumpAdmissionInput,
): ReleaseBumpAdmissionVerdict {
  const runGit = input.runGit ?? defaultGitRunner;
  const now = input.now ?? new Date();
  const root = worktreePath(input.projectRoot, runGit);
  const store = resolveReleaseBumpStore(root, runGit);
  if (!store.ok) return skip(store.reason);
  const branch = detectBranch(root, runGit);
  if (branch === null || branch.startsWith("detached:")) return skip("no named branch");
  // Several grants may name this worktree and branch (one per version): use the live one
  // whose verb has run and that is not spent, not just the newest.
  const versions = new Set<string>();
  for (const candidate of listGrants(store.root)) {
    const b = parseReleaseBumpBinding(candidate);
    if (b !== null && b.branch === branch && sameWorktreePath(b.worktree, root)) {
      versions.add(b.version);
    }
  }
  let selected = selectReleaseBumpGrant({ storeRoot: store.root, worktree: root, branch, now });
  for (const version of versions) {
    const byVersion = selectReleaseBumpGrant({
      storeRoot: store.root,
      worktree: root,
      branch,
      version,
      now,
    });
    if (!byVersion.ok) continue;
    const s = readReleaseBumpState(store.root, byVersion.grant.id);
    if (s !== null && s.record !== null && s.spent === null) {
      selected = byVersion;
      break;
    }
  }
  if (!selected.ok) return skip(selected.reason);
  const { grant, binding } = selected;
  const state = readReleaseBumpState(store.root, grant.id);
  if (state === null || state.record === null || state.spent !== null) {
    return skip("the release-bump verb has not run under a live grant");
  }
  const record = state.record;
  // Settle first: an admission read that sees the bump commit marks the grant spent.
  const spentBy = settleReleaseBumpGrant({ storeRoot: store.root, grant, binding, runGit, now });
  const touches = input.entries.some((e) => record.paths.some((p) => p.path === e.path));
  if (!touches) {
    return skip(
      spentBy === null
        ? "the staged set touches no recorded path"
        : `release-bump grant ${grant.id} is spent by commit ${spentBy}`,
    );
  }

  const deny = (reason: string): ReleaseBumpAdmissionVerdict => {
    auditReleaseBump(store.root, {
      op: "admit",
      result: "deny",
      grant,
      message: reason,
      now,
    });
    return { admitted: false, relevant: true, reason };
  };

  if (spentBy !== null) {
    return deny(`release-bump grant ${grant.id} is spent by commit ${spentBy}`);
  }
  if (input.amend === true) {
    return deny(
      "git commit --amend replaces HEAD instead of extending the recorded base; make a new commit",
    );
  }
  // A pending merge makes the commit a merge commit, which the spend rule never matches.
  if (runGit(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0) {
    return deny("a merge is in progress; finish or abort it, then commit the bump on its own");
  }
  const head = runGit(root, ["rev-parse", "HEAD"]);
  const headSha = head.stdout.trim();
  if (head.code !== 0 || headSha.length === 0) return deny("HEAD could not be read");
  if (headSha !== record.baseSha) {
    return deny(
      `HEAD ${headSha} is not the recorded base ${record.baseSha}; the bump must be re-run`,
    );
  }
  const verdict = matchReleaseBumpSet({
    baseSha: record.baseSha,
    parentSha: headSha,
    recorded: record.paths,
    entries: input.entries,
  });
  if (!verdict.ok) return deny(`staged set does not match the recorded bump: ${verdict.reason}`);

  const inFlight = (input.commitInFlight ?? defaultCommitInFlight)(root, runGit);
  const admittedPaths = input.entries.map((e) => e.path).sort();
  const reserved = mutateReleaseBumpState(store.root, grant.id, (_g, current) => {
    if (current.spent !== null) return { refuse: `grant ${grant.id} is spent` };
    if (current.record === null || current.record.baseSha !== record.baseSha) {
      return { refuse: "the use record changed since the check" };
    }
    if (
      current.reservation !== null &&
      current.reservation.baseSha === record.baseSha &&
      inFlight
    ) {
      return {
        refuse: `another reservation on grant ${grant.id} is live: a commit is already in flight`,
      };
    }
    return {
      state: {
        ...current,
        reservation: {
          baseSha: record.baseSha,
          paths: admittedPaths,
          reservedAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
        },
      },
      value: true,
    };
  });
  if (!reserved.ok) return deny(reserved.reason);
  const message =
    `release-bump admission (#6235): staged set matches grant ${grant.id} ` +
    `(${record.mode} ${record.oldVersion} -> ${record.newVersion}); reserved ${admittedPaths.join(", ")}.`;
  auditReleaseBump(store.root, { op: "admit", result: "allow", grant, message, now });
  return { admitted: true, message, grantId: grant.id };
}
