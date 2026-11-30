import {
  assertSafeBranchName,
  type SafeBranchResult,
  type SafeFetchArgvResult,
  trackingFetchArgv,
} from "../policy/delivery-branch.js";

/** Remote the release pipeline fetches and pushes. */
const RELEASE_REMOTE = "origin";

/**
 * Validate a release `--base-branch` value with the #5364 closed branch-name grammar.
 * Call before any git argv is built; a failed result is a config error.
 */
export function validateReleaseBaseBranch(baseBranch: string): SafeBranchResult {
  return assertSafeBranchName(baseBranch, "--base-branch");
}

/** Tracking-ref fetch argv for the release base branch (#5364 limb 3). */
export function releaseFetchArgv(baseBranch: string): SafeFetchArgvResult {
  return trackingFetchArgv(RELEASE_REMOTE, baseBranch);
}
