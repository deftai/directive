import { closedVerbEnvBypassKey, type EnvMap, evaluateClosedVerb } from "../authz/closed-verb.js";
import { readLiveDelegation } from "../authz/delegation/store.js";
import {
  claimSingleUseGrantForApply,
  listActiveHumanGrants,
  listDelegatedGrants,
  loadAuthzState,
  loadGrant,
  markGrantUsed,
} from "../authz/store.js";
import type { ClosedVerbDecision, HumanOriginGrant } from "../authz/types.js";
import { loadVerbClassification } from "../authz/verb-classification.js";
import { EXIT_OK, EXIT_VIOLATION } from "../release/constants.js";
import { resolveGh } from "../release/gh.js";
import { spawnText } from "../release/spawn.js";
import type { SpawnResult } from "../release/types.js";
import { plainGhEnv } from "../subprocess/plain-gh-env.js";
import { editReleasePublish, viewRelease } from "./gh-api.js";
import type { PublishConfig, ReleasePublishSeams } from "./types.js";

export function emit(label: string, status: string): void {
  process.stderr.write(`[publish] ${label}... ${status}\n`);
}

/**
 * #6875 -- under `deft release:run`: the grant id the run recorded and the
 * tree read from the commit the remote tag peels to. The tag gate applies the
 * same rule in release/closed-verb-gate.ts; this copy lives here because
 * release-publish/ is a protected path that lands in its own PR (class 4).
 */
type RunGrant = { readonly grantId: string; readonly tree: string };

/** Closed-verb target for a run-bound release grant: `<version>@<tree>`. */
function runBoundTarget(version: string, tree: string): string {
  return `${version}@${tree}`;
}

/**
 * Keep only the run's own grant, and only when it names a target. A grant
 * with empty surfaces would match any tree, so it never counts here.
 */
function runBoundGrants(grants: readonly HumanOriginGrant[], grantId: string): HumanOriginGrant[] {
  return grants.filter((g) => g.id === grantId && g.scope.surfaces.length > 0);
}

/**
 * Active human-origin grants plus delegated release grants of the live
 * delegation (#7420). Delegated grants are never merged into
 * `listActiveHumanGrants`; filtering to the live delegation prevents an ended
 * delegation's grant from shadowing a fresh one while `evaluateClosedVerb`
 * continues to enforce delegation liveness and template match.
 */
function activeReleaseGrants(projectRoot: string): readonly HumanOriginGrant[] {
  const state = loadAuthzState(projectRoot);
  const live = readLiveDelegation(projectRoot);
  const delegated =
    live === null
      ? []
      : listDelegatedGrants(projectRoot).filter((g) => g.origin.delegationId === live.delegationId);
  return [...listActiveHumanGrants(projectRoot, state), ...delegated];
}

/**
 * Fail-closed gate before draft→public (#1095 Wave 4).
 * Allow only DEFT_ALLOW_RELEASE_PUBLISH=1 or a matching human-origin grant
 * (or a live delegated release-publish grant, #7420).
 * Loads conventions/verb-classification.json from projectRoot when present.
 * Test seam: pass grants / env via optional overrides on seams when present.
 * With `runGrant` (#6875) the target is `<version>@<tree>` and only the run's
 * own grant is evaluated; the env bypass keeps its break-glass meaning.
 */
export function evaluateReleasePublishGate(
  version: string,
  projectRoot: string,
  options: {
    readonly grants?: readonly HumanOriginGrant[];
    readonly env?: EnvMap;
    readonly repo?: string | null;
    readonly runGrant?: RunGrant | null;
  } = {},
): ClosedVerbDecision {
  // Production load of classification SoT (conventions/verb-classification.json).
  const classification = loadVerbClassification(projectRoot);
  const active = options.grants ?? activeReleaseGrants(projectRoot);
  const runGrant = options.runGrant ?? null;
  const grants = runGrant === null ? active : runBoundGrants(active, runGrant.grantId);
  return evaluateClosedVerb({
    verb: "release-publish",
    target: runGrant === null ? version : runBoundTarget(version, runGrant.tree),
    grants,
    env: options.env ?? (process.env as EnvMap),
    projectRoot,
    repo: options.repo ?? null,
    classification,
  });
}

/**
 * Fail-closed gate before npm latest promotion (#5852 P2 / Greptile P1).
 * release-publish grants / DEFT_ALLOW_RELEASE_PUBLISH do not authorize this verb.
 */
export function evaluateReleasePromoteLatestGate(
  version: string,
  projectRoot: string,
  options: {
    readonly grants?: readonly HumanOriginGrant[];
    readonly env?: EnvMap;
    readonly repo?: string | null;
  } = {},
): ClosedVerbDecision {
  const classification = loadVerbClassification(projectRoot);
  const grants = options.grants ?? activeReleaseGrants(projectRoot);
  return evaluateClosedVerb({
    verb: "release-promote-latest",
    target: version,
    grants,
    env: options.env ?? (process.env as EnvMap),
    projectRoot,
    repo: options.repo ?? null,
    classification,
  });
}

function emitPromote(label: string, status: string): void {
  process.stderr.write(`[promote-latest] ${label}... ${status}\n`);
}

/** Dispatch promote-latest workflow only after the closed-verb gate allows. */
export function runPromoteLatest(config: PublishConfig, seams: ReleasePublishSeams = {}): number {
  const { version, repo, dryRun, projectRoot } = config;
  const tag = `v${version}`;
  // Workflow promote-latest accepts only stable vX.Y.Z; refuse earlier so grants are not spent (#5852).
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) {
    emitPromote(
      `Stable version gate ${tag}`,
      "FAIL (only a stable X.Y.Z may be promoted to latest)",
    );
    return EXIT_VIOLATION;
  }
  const gateSeams = seams as ReleasePublishSeams & {
    closedVerbGrants?: readonly HumanOriginGrant[];
    closedVerbEnv?: EnvMap;
  };
  const gate = evaluateReleasePromoteLatestGate(version, projectRoot, {
    grants: gateSeams.closedVerbGrants,
    env: gateSeams.closedVerbEnv,
    repo,
  });
  if (!gate.allowed) {
    const bypassKey =
      gate.envBypassKey ??
      closedVerbEnvBypassKey("release-promote-latest", projectRoot) ??
      "DEFT_ALLOW_RELEASE_PROMOTE_LATEST";
    emitPromote(
      `Closed-verb gate release-promote-latest ${tag}`,
      `FAIL (${gate.code}: ${gate.reason})`,
    );
    process.stderr.write(
      `[promote-latest] denied code=${gate.code} — set ${bypassKey}=1 or ` +
        `mint \`deft authz:grant -- --template release-promote-latest --target ${version}\`` +
        ` projectRoot=${projectRoot}\n`,
    );
    return EXIT_VIOLATION;
  }
  emitPromote(
    `Closed-verb gate release-promote-latest ${tag}`,
    `OK (${gate.code}${gate.humanApprovalRef !== null ? ` grant=${gate.humanApprovalRef}` : ""})`,
  );
  const args = [
    "workflow",
    "run",
    "npm-publish.yml",
    "--repo",
    repo,
    "--ref",
    "master",
    "-f",
    "action=promote-latest",
    "-f",
    `tag=${tag}`,
  ];
  const label = `Dispatch promote-latest ${tag} on ${repo}`;
  if (dryRun) {
    emitPromote(label, `DRYRUN (would run \`gh ${args.join(" ")}\`)`);
    return EXIT_OK;
  }
  const ghPath = resolveGh(seams);
  if (ghPath === null) {
    emitPromote(label, "FAIL (gh CLI not found on PATH)");
    return EXIT_VIOLATION;
  }
  const spawn = seams.spawnText ?? spawnText;
  // Returned-failure only (no throw): operational gh miss / non-zero are caller-may-retry
  // (#5852 intent-constraint / Greptile P2). plainGhEnv drops color-force vars (#6032).
  const dispatchOnce = (): { ok: true } | { ok: false; reason: string } => {
    let result: SpawnResult;
    try {
      result = spawn(ghPath, args, { timeoutMs: 120_000, env: plainGhEnv() });
    } catch {
      return { ok: false, reason: "gh CLI not found on PATH" };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        reason: (result.stderr ?? "").trim() || "gh workflow run failed",
      };
    }
    return { ok: true };
  };
  // Exclusive claim → revalidate → permanent spend, THEN dispatch (#5852 Greptile P1).
  // Do not put dispatch in claim `apply`: a lost/ambiguous gh response must not roll
  // usedAt back (that would let one approval queue promote-latest twice). Remint on
  // true dispatch failure. Concurrent claimants fail closed on the lock.
  if (gate.humanApprovalRef !== null && gate.code === "closed-verb-allow") {
    const gateSeamsClaim = seams as ReleasePublishSeams & {
      claimGrant?: typeof claimSingleUseGrantForApply;
    };
    const claim = gateSeamsClaim.claimGrant ?? claimSingleUseGrantForApply;
    const claimed = claim(projectRoot, gate.humanApprovalRef, {
      revalidate: (g) => {
        if (g.semantics.revokedAt !== null) {
          return { ok: false, reason: `grant ${g.id} revoked` };
        }
        if (g.semantics.expiresAt !== null && Date.parse(g.semantics.expiresAt) <= Date.now()) {
          return { ok: false, reason: `grant ${g.id} expired` };
        }
        const again = evaluateReleasePromoteLatestGate(version, projectRoot, {
          grants: [g],
          env: gateSeams.closedVerbEnv ?? {},
          repo,
        });
        if (!again.allowed || again.code !== "closed-verb-allow") {
          return {
            ok: false,
            reason: again.reason || `grant ${g.id} no longer authorizes promote-latest`,
          };
        }
        return { ok: true };
      },
    });
    if (!claimed.ok) {
      emitPromote(label, `FAIL (${claimed.reason})`);
      return EXIT_VIOLATION;
    }
    emitPromote(`Spend grant ${gate.humanApprovalRef}`, "OK (claimed before dispatch)");
    const dispatched = dispatchOnce();
    if (!dispatched.ok) {
      emitPromote(label, `FAIL (${dispatched.reason}; grant already spent — remint to retry)`);
      return EXIT_VIOLATION;
    }
    emitPromote(label, "OK (workflow dispatched; grant claimed before dispatch)");
    return EXIT_OK;
  }
  const dispatched = dispatchOnce();
  if (!dispatched.ok) {
    emitPromote(label, `FAIL (${dispatched.reason})`);
    return EXIT_VIOLATION;
  }
  emitPromote(label, "OK (workflow dispatched)");
  return EXIT_OK;
}

type TagTreeResult =
  | { readonly ok: true; readonly tree: string }
  | { readonly ok: false; readonly reason: string };

/** One REST GET that must return a JSON object; returned failure otherwise. */
function ghApiObject(
  ghPath: string,
  endpoint: string,
  seams: ReleasePublishSeams,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string } {
  const spawn = seams.spawnText ?? spawnText;
  let result: SpawnResult;
  try {
    // Live gh (not the cached ghx reader), same options as the other gh calls in this file.
    result = spawn(ghPath, ["api", endpoint], { timeoutMs: 120_000, env: plainGhEnv() });
  } catch {
    return { ok: false, reason: "gh CLI not found on PATH" };
  }
  if (result.status !== 0) {
    return { ok: false, reason: `gh api ${endpoint} failed: ${(result.stderr ?? "").trim()}` };
  }
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as Record<string, unknown> };
    }
  } catch {
    // fall through to the returned failure below
  }
  return { ok: false, reason: `gh api ${endpoint} did not return a JSON object` };
}

/** `{ type, sha }` of a git object reference in a REST payload, or null. */
function gitObjectOf(value: unknown): { readonly type: string; readonly sha: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const { type, sha } = value as { type?: unknown; sha?: unknown };
  if (typeof type !== "string" || typeof sha !== "string" || sha.trim().length === 0) return null;
  return { type, sha: sha.trim() };
}

/**
 * #6875 -- tree of the commit that tag `tag` points to on `repo`, the repository
 * the draft flip publishes to. Read through REST only (ref, then the annotated
 * tag object when there is one, then the commit), so no local fetch, FETCH_HEAD
 * or origin remote is involved. Anything unexpected is a returned failure.
 */
export function publishRepoTagTree(
  repo: string,
  tag: string,
  seams: ReleasePublishSeams = {},
): TagTreeResult {
  const ghPath = resolveGh(seams);
  if (ghPath === null) return { ok: false, reason: "gh CLI not found on PATH" };
  const ref = ghApiObject(ghPath, `repos/${repo}/git/ref/tags/${tag}`, seams);
  if (!ref.ok) return ref;
  let target = gitObjectOf(ref.value.object);
  if (target === null) {
    return { ok: false, reason: `tag ${tag} on ${repo} has no object in its ref` };
  }
  if (target.type === "tag") {
    const annotated = ghApiObject(ghPath, `repos/${repo}/git/tags/${target.sha}`, seams);
    if (!annotated.ok) return annotated;
    target = gitObjectOf(annotated.value.object);
    if (target === null) {
      return { ok: false, reason: `annotated tag ${tag} on ${repo} names no object` };
    }
  }
  if (target.type !== "commit") {
    return {
      ok: false,
      reason: `tag ${tag} on ${repo} points to a ${target.type}, not a commit`,
    };
  }
  const commit = ghApiObject(ghPath, `repos/${repo}/git/commits/${target.sha}`, seams);
  if (!commit.ok) return commit;
  const tree = commit.value.tree;
  const treeSha =
    typeof tree === "object" && tree !== null ? (tree as { sha?: unknown }).sha : undefined;
  if (typeof treeSha !== "string" || treeSha.trim().length === 0) {
    return { ok: false, reason: `commit ${target.sha.slice(0, 12)} on ${repo} has no tree` };
  }
  return { ok: true, tree: treeSha.trim() };
}

/**
 * Draft flip (#716). With `runBinding` (#6875, set only by `deft release:run`)
 * the gate evaluates only the run's grant, for `<version>@<tree>` where the tree
 * is read through REST from the tag on `config.repo` (the repository this flip
 * publishes to), never from the run record, a local fetch or the origin remote.
 */
export function runPublish(
  config: PublishConfig,
  seams: ReleasePublishSeams = {},
  runBinding: { readonly grantId: string } | null = null,
): number {
  const { version, repo, dryRun, projectRoot } = config;
  const tag = `v${version}`;

  const viewLabel = `View ${tag} on ${repo}`;
  if (dryRun) {
    emit(
      viewLabel,
      `DRYRUN (would run \`gh api --paginate repos/${repo}/releases?per_page=100\` and filter for tag_name == ${tag})`,
    );
    emit(
      `Edit ${tag}`,
      `DRYRUN (would run \`gh api -X PATCH repos/${repo}/releases/<id> -F draft=false -f make_latest=false\`)`,
    );
    return EXIT_OK;
  }

  const [state, payload, reason] = viewRelease(version, repo, seams);
  if (state === "not-found") {
    emit(viewLabel, `FAIL (release ${tag} not found on ${repo}: ${reason})`);
    return EXIT_VIOLATION;
  }
  if (state === "gh-error") {
    emit(viewLabel, `FAIL (${reason})`);
    return EXIT_VIOLATION;
  }
  if (state === "published") {
    emit(viewLabel, `NOOP (${tag} is already published; nothing to do)`);
    return EXIT_OK;
  }

  emit(viewLabel, `OK (draft found at ${payload?.url ?? "<no url>"})`);

  // Closed-verb gate: refuse draft→public without grant or env bypass (#1095).
  const gateSeams = seams as ReleasePublishSeams & {
    closedVerbGrants?: readonly HumanOriginGrant[];
    closedVerbEnv?: EnvMap;
  };
  let runGrant: RunGrant | null = null;
  if (runBinding !== null) {
    const peeled = publishRepoTagTree(repo, tag, seams);
    if (!peeled.ok) {
      emit(`Closed-verb gate release-publish ${tag}`, `FAIL (${peeled.reason})`);
      return EXIT_VIOLATION;
    }
    runGrant = { grantId: runBinding.grantId, tree: peeled.tree };
  }
  const gate = evaluateReleasePublishGate(version, projectRoot, {
    grants: gateSeams.closedVerbGrants,
    env: gateSeams.closedVerbEnv,
    repo,
    runGrant,
  });
  if (!gate.allowed) {
    const bypassKey =
      gate.envBypassKey ??
      closedVerbEnvBypassKey("release-publish", projectRoot) ??
      "DEFT_ALLOW_RELEASE_PUBLISH";
    const mintTarget = runGrant === null ? version : runBoundTarget(version, runGrant.tree);
    emit(`Closed-verb gate release-publish ${tag}`, `FAIL (${gate.code}: ${gate.reason})`);
    process.stderr.write(
      `[publish] denied code=${gate.code} — set ${bypassKey}=1 or ` +
        `mint \`deft authz:grant -- --template release-publish --target ${mintTarget}\`` +
        ` projectRoot=${projectRoot}\n`,
    );
    return EXIT_VIOLATION;
  }
  emit(
    `Closed-verb gate release-publish ${tag}`,
    `OK (${gate.code}${gate.humanApprovalRef !== null ? ` grant=${gate.humanApprovalRef}` : ""})`,
  );

  const editLabel = `Edit ${tag} (--draft=false)`;
  const [ok, editReason] = editReleasePublish(version, repo, payload?.id ?? undefined, seams);
  if (!ok) {
    emit(editLabel, `FAIL (${editReason})`);
    return EXIT_VIOLATION;
  }
  emit(editLabel, `OK (${editReason})`);

  const verifyLabel = `Verify ${tag} is published`;
  const [state2, , reason2] = viewRelease(version, repo, seams);
  if (state2 !== "published") {
    emit(
      verifyLabel,
      `FAIL (post-edit state is '${state2}'; expected 'published'; reason: ${reason2})`,
    );
    return EXIT_VIOLATION;
  }
  emit(verifyLabel, `OK (${tag} is now public)`);

  // Consume single-use grant after successful draft→public (#1095).
  // saveGrant now returns Result; a silent null spend would leave approval reusable (#4233).
  if (gate.humanApprovalRef !== null && gate.code === "closed-verb-allow") {
    const gateSeamsSpend = seams as ReleasePublishSeams & {
      spendGrant?: typeof markGrantUsed;
    };
    const spend = gateSeamsSpend.spendGrant ?? markGrantUsed;
    const spent = spend(projectRoot, gate.humanApprovalRef);
    if (spent === null) {
      const onDisk = loadGrant(projectRoot, gate.humanApprovalRef);
      if (onDisk?.semantics.singleUse && onDisk.semantics.usedAt === null) {
        emit(
          `Spend grant ${gate.humanApprovalRef}`,
          "FAIL (usedAt write refused; release is public but approval remains reusable)",
        );
        process.stderr.write(
          `Release ${tag} is public on ${repo}, but grant ${gate.humanApprovalRef} was not spent; remint or revoke before reuse.\n`,
        );
        return EXIT_VIOLATION;
      }
    }
  }

  process.stderr.write(`Release ${tag} published successfully on ${repo}.\n`);
  return EXIT_OK;
}
