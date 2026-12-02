/**
 * Closed-verb gate on the tag-push / npm-publish boundary (#3527).
 *
 * Reuses the draft-flip evaluator (`evaluateReleasePublishGate`) so the
 * distributing step carries the same authz tier. Does not delete or weaken
 * the later `release:publish` draft-flip check.
 *
 * Rehearsal exemption (#4000) is keyed to the throwaway slug prefix and
 * sentinel version the e2e owns. It does not teach the evaluator to honour
 * DEFT_RELEASE_E2E.
 */
import { closedVerbEnvBypassKey } from "../authz/closed-verb.js";
import { readLiveDelegation } from "../authz/delegation/store.js";
import { listActiveHumanGrants, listDelegatedGrants, loadAuthzState } from "../authz/store.js";
import type { ClosedVerbDecision, HumanOriginGrant } from "../authz/types.js";
import { DEFAULT_OWNER, REHEARSAL_VERSION, REPO_SLUG_PREFIX } from "../release-e2e/constants.js";
import { evaluateReleasePublishGate } from "../release-publish/pipeline.js";
import { EXIT_OK, EXIT_VIOLATION, TOTAL_STEPS } from "./constants.js";
import { runGit } from "./git.js";
import type { ReleaseConfig, ReleaseSeams } from "./types.js";

function emitGate(label: string, status: string): void {
  process.stderr.write(`[10/${TOTAL_STEPS}] ${label}... ${status}\n`);
}

export const TAG_PUSH_CLOSED_VERB = "release-publish" as const;

export const REHEARSAL_CLOSED_VERB_EXEMPT_STATUS = "OK (rehearsal-closed-verb-exempt)";

function normaliseSentinelVersion(version: string): string {
  const trimmed = version.trim();
  if (trimmed.startsWith("v") || trimmed.startsWith("V")) return trimmed.slice(1);
  return trimmed;
}

/**
 * True only for the throwaway rehearsal identity: owner DEFAULT_OWNER, slug
 * prefix, AND sentinel version. Production deftai/directive cannot satisfy
 * the conjunction even when DEFT_RELEASE_E2E=1. A prefix-matching slug under
 * another owner is not rehearsal-owned.
 */
export function githubOwnerRepoFromRemoteUrl(url: string): string | null {
  const match =
    /^(?:https?:\/\/github\.com\/|git@github\.com:)(?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/.exec(
      url.trim(),
    );
  if (!match?.groups) return null;
  return `${match.groups.owner}/${match.groups.repo}`;
}

function originOwnerRepo(projectRoot: string, seams: ReleaseSeams): string | null {
  const result = runGit(projectRoot, ["remote", "get-url", "origin"], seams);
  if (result.status !== 0) return null;
  return githubOwnerRepoFromRemoteUrl(result.stdout);
}

export function isRehearsalClosedVerbExempt(repo: string, version: string): boolean {
  const trimmed = repo.trim();
  const slash = trimmed.lastIndexOf("/");
  if (slash <= 0) return false;
  const owner = trimmed.slice(0, slash);
  const slug = trimmed.slice(slash + 1);
  if (owner.toLowerCase() !== DEFAULT_OWNER.toLowerCase()) return false;
  if (!slug.startsWith(REPO_SLUG_PREFIX)) return false;
  return normaliseSentinelVersion(version) === REHEARSAL_VERSION;
}

/**
 * #6875 -- under `deft release:run`: the grant id the run recorded and the
 * tree read from merge commit M (never from the run record).
 */
export interface ReleaseRunGrant {
  readonly grantId: string;
  readonly tree: string;
}

/** Closed-verb target for a run-bound release grant: `<version>@<tree>` (#6875). */
export function runBoundTarget(version: string, tree: string): string {
  return `${version}@${tree}`;
}

/**
 * #6875 -- keep only the run's own grant, and only when it names a target.
 * A grant with empty surfaces would match any tree, so it never counts here.
 */
export function runBoundGrants(
  grants: readonly HumanOriginGrant[],
  grantId: string,
): HumanOriginGrant[] {
  return grants.filter((g) => g.id === grantId && g.scope.surfaces.length > 0);
}

function activeReleaseTagGrants(projectRoot: string): readonly HumanOriginGrant[] {
  const state = loadAuthzState(projectRoot);
  const live = readLiveDelegation(projectRoot);
  const delegated =
    live === null
      ? []
      : listDelegatedGrants(projectRoot).filter((g) => g.origin.delegationId === live.delegationId);
  return [...listActiveHumanGrants(projectRoot, state), ...delegated];
}

/**
 * Tag-push gate. With `runGrant` (#6875) only the run's own grant counts, for
 * `<version>@<tree of M>`; without it the target is the version (manual path).
 * The env bypass keeps its break-glass meaning either way.
 */
export function evaluateReleaseTagPushGate(
  version: string,
  projectRoot: string,
  seams: ReleaseSeams,
  repo: string,
  runGrant: ReleaseRunGrant | null = null,
): ClosedVerbDecision {
  if (runGrant === null) {
    return evaluateReleasePublishGate(version, projectRoot, {
      grants: seams.closedVerbGrants,
      env: seams.closedVerbEnv,
      repo,
    });
  }
  const active = seams.closedVerbGrants ?? activeReleaseTagGrants(projectRoot);
  return evaluateReleasePublishGate(runBoundTarget(version, runGrant.tree), projectRoot, {
    grants: runBoundGrants(active, runGrant.grantId),
    env: seams.closedVerbEnv,
    repo,
  });
}

/**
 * Fail closed before git tag + atomic tag push when skipTag is false.
 * Dry-run and `--skip-tag` do not require a grant (no npm distribution).
 * Rehearsal throwaway slug + sentinel version may tag without a grant (#4000);
 * that path still tags and pushes. Returns EXIT_OK to continue, EXIT_VIOLATION
 * to halt. Never spends the grant — draft-flip `release:publish`
 * still owns markGrantUsed (#1095).
 *
 * Under `config.runBinding` (#6875) the caller passes `mergeTree`, the tree read
 * from merge commit M; without it the gate refuses rather than fall back to a
 * version-only target.
 */
export function assertTagPushClosedVerb(
  config: ReleaseConfig,
  seams: ReleaseSeams,
  mergeTree: string | null = null,
): number {
  if (config.skipTag) {
    return EXIT_OK;
  }
  const tag = `v${config.version}`;
  const label = `Closed-verb gate ${TAG_PUSH_CLOSED_VERB} ${tag} (tag-push / npm-publish)`;
  if (config.dryRun) {
    emitGate(
      label,
      "DRYRUN (would require human-origin grant or DEFT_ALLOW_RELEASE_PUBLISH=1 before tag push)",
    );
    return EXIT_OK;
  }
  if (isRehearsalClosedVerbExempt(config.repo, config.version)) {
    const originRepo = originOwnerRepo(config.projectRoot, seams);
    if (
      originRepo !== null &&
      originRepo.toLowerCase() === config.repo.toLowerCase() &&
      isRehearsalClosedVerbExempt(originRepo, config.version)
    ) {
      emitGate(label, REHEARSAL_CLOSED_VERB_EXEMPT_STATUS);
      return EXIT_OK;
    }
  }
  const binding = config.runBinding ?? null;
  let runGrant: ReleaseRunGrant | null = null;
  if (binding !== null) {
    if (mergeTree === null || mergeTree.trim().length === 0) {
      emitGate(label, "FAIL (run-bound gate needs the tree read from the merge commit)");
      return EXIT_VIOLATION;
    }
    runGrant = { grantId: binding.grantId, tree: mergeTree.trim() };
  }
  const gate = evaluateReleaseTagPushGate(
    config.version,
    config.projectRoot,
    seams,
    config.repo,
    runGrant,
  );
  if (!gate.allowed) {
    const bypassKey =
      gate.envBypassKey ??
      closedVerbEnvBypassKey(TAG_PUSH_CLOSED_VERB, config.projectRoot) ??
      "DEFT_ALLOW_RELEASE_PUBLISH";
    const mintTarget =
      runGrant === null ? config.version : runBoundTarget(config.version, runGrant.tree);
    emitGate(label, `FAIL (${gate.code}: ${gate.reason})`);
    process.stderr.write(
      `[release] denied code=${gate.code} — set ${bypassKey}=1 or ` +
        `mint \`deft authz:grant -- --template ${TAG_PUSH_CLOSED_VERB} --target ${mintTarget}\`` +
        ` projectRoot=${config.projectRoot}\n`,
    );
    return EXIT_VIOLATION;
  }
  emitGate(
    label,
    gate.code === "closed-verb-allow" && gate.humanApprovalRef !== null
      ? `OK (${gate.code} grant=${gate.humanApprovalRef})`
      : `OK (${gate.code})`,
  );
  return EXIT_OK;
}
