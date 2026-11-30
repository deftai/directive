/**
 * Per-call state of an Antigravity (`agy`) helper (#7609, slice s4-admit-claim of #7580).
 *
 * Replaces the "no claim" default of the `agyHelperState` seam. Every call re-reads:
 *
 * - the claim, from the admitted-story record in the git common dir (never from state
 *   copied into the helper's `.deft/`): the helper's own claim file, the story's claim
 *   file and the parent's admission must agree;
 * - the helper's own gated ritual, ready only when it is bound to the helper's own
 *   session id (a ritual copied from the parent names the parent's id and is not ready);
 * - the helper worktree's current branch.
 *
 * Any read that fails gives the fail-closed value (no claim, not ready, unknown branch).
 */

import { defaultGitRunner, type GitRunner, gitCommonDir } from "../../session/git.js";
import { inspectSessionRitual, type VerifyResult } from "../../session/verify-session-ritual.js";
import { readAgyHelperClaim } from "../../swarm/agy-helper-record.js";

export { hasUnclaimedAdmittedStory } from "../../swarm/agy-helper-record.js";

import type { AgyHelperRecognised, AgyHelperState } from "./agy-helper-fences.js";
import { NO_CLAIM_HELPER_STATE } from "./agy-helper-fences.js";
import { readAgyHelperRootIdentity } from "./agy-helper-shape.js";
import { resolveHookHostIdentity } from "./host-session-identity.js";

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
