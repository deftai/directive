/**
 * Unified path write fence (#516 / #2443 / #2948 Wave 3).
 *
 * Single evaluation SoT: path checks always go through
 * `evaluateRuntimeAuthorityPath` / `evaluateRuntimeAuthorityDirectWrite`.
 * This module only **resolves** a RuntimeAuthorityPolicy by intersecting
 * project `runtimeAuthority.allowPaths` / `denyPaths` with optional story
 * `plan.metadata.swarm.file_scope` (and a read-time `writeScope` alias).
 *
 * There is no second independent writeScope evaluation engine.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  isAbsoluteFencePath,
  isWin32AbsolutePath,
  resolveWin32FenceMembership,
  type Win32FenceIdentitySeams,
} from "../fs/win32-fence-identity.js";
import { fenceUntrustedAcceptanceText } from "../scope/acceptance-evidence.js";
import {
  approvedScopeIntentPath,
  extractPlanId,
  readApprovedScopeRecord,
} from "../scope-provenance/digest.js";
import { defaultGitRunner, type GitRunner } from "../session/git.js";
import { SUBPROCESS_MAX_BUFFER } from "../subprocess/max-buffer.js";
import { resolveDeliveryBranch } from "./delivery-branch.js";
import { evaluateMintLevelRecord, evaluateOnePrScopeProofGate } from "./one-pr-scope-proof.js";
import { PROJECT_DEFINITION_REL_PATH } from "./resolve.js";
import {
  DEFAULT_RUNTIME_AUTHORITY_POLICY,
  DEFAULT_RUNTIME_AUTHORITY_SCOPES,
  type RuntimeAuthorityPolicy,
  type WriteFenceSource,
} from "./runtime-authority.js";

/** Clean non-empty path glob strings. */
function cleanGlobs(raw: readonly string[] | null | undefined): string[] {
  if (raw === null || raw === undefined) return [];
  return raw.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
}

function cleanGlobArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
}

/**
 * Normalize a legacy #2443 `writeScope` alias into `file_scope` + deny globs.
 * Accepts:
 * - `string[]` → allow list
 * - `{ allow?: string[], deny?: string[] }`
 * - `{ file_scope?: string[], denyPaths?: string[] }` (already-normalized shape)
 *
 * Callers MUST feed the result into {@link resolveWriteFence}; do not evaluate
 * writeScope with a separate matcher.
 */
export function normalizeStoryWriteScope(raw: unknown): {
  readonly fileScope: string[];
  readonly denyPaths: string[];
} {
  if (raw === null || raw === undefined) {
    return { fileScope: [], denyPaths: [] };
  }
  if (Array.isArray(raw)) {
    return { fileScope: cleanGlobArray(raw), denyPaths: [] };
  }
  if (typeof raw !== "object") {
    return { fileScope: [], denyPaths: [] };
  }
  const rec = raw as Record<string, unknown>;
  const allow = cleanGlobArray(rec.allow ?? rec.file_scope ?? rec.fileScope);
  const deny = cleanGlobArray(rec.deny ?? rec.denyPaths);
  return { fileScope: allow, denyPaths: deny };
}

/**
 * Extract story write fence from an xBRIEF/vBRIEF document.
 * Prefer `plan.metadata.swarm.file_scope`; fall back to normalized `writeScope`
 * on `plan.metadata.swarm` or `plan.metadata` (read-time alias only).
 */
export function extractStoryFileScope(storyData: unknown): {
  readonly fileScope: string[];
  readonly denyPaths: string[];
} {
  if (typeof storyData !== "object" || storyData === null || Array.isArray(storyData)) {
    return { fileScope: [], denyPaths: [] };
  }
  const plan = (storyData as Record<string, unknown>).plan;
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) {
    return { fileScope: [], denyPaths: [] };
  }
  const metadata = (plan as Record<string, unknown>).metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return { fileScope: [], denyPaths: [] };
  }
  const meta = metadata as Record<string, unknown>;
  const swarmRaw = meta.swarm;
  const swarm =
    typeof swarmRaw === "object" && swarmRaw !== null && !Array.isArray(swarmRaw)
      ? (swarmRaw as Record<string, unknown>)
      : null;

  const fromFileScope = cleanGlobArray(swarm?.file_scope ?? swarm?.fileScope);
  const fromWriteScope = normalizeStoryWriteScope(
    swarm?.writeScope ?? swarm?.write_scope ?? meta.writeScope ?? meta.write_scope,
  );

  // file_scope is SoT when present; writeScope alias only when file_scope empty.
  if (fromFileScope.length > 0) {
    // Still merge writeScope.deny so legacy deny lists are not lost.
    return {
      fileScope: fromFileScope,
      denyPaths: fromWriteScope.denyPaths,
    };
  }
  return fromWriteScope;
}

/**
 * Story write-fence load view (#4956).
 * `unreadableDetail` set → callers MUST fail closed (do not empty-allow).
 * Returned failure avoids new throw-sites for verify:intent-constraint.
 * `baseRef` / `typedDeliveryBranch` ride successful and empty loads (#6011).
 */
export type StoryWriteFenceView = {
  readonly fileScope: string[];
  readonly denyPaths: string[];
  readonly unreadableDetail?: string;
  /** Selected merge-base candidate when resolve succeeded (#6011). */
  readonly baseRef?: string;
  /** Typed deliveryBranch when that candidate was the selected base (#6011). */
  readonly typedDeliveryBranch?: string;
  /**
   * Resolved merge-base commit the fence was read at (#6221). Set only on
   * loads from the merge base; the shared extra-path admission needs it.
   */
  readonly mergeBaseSha?: string;
  /** plan.id of the merge-base brief, for the merge-base mint lookup (#6221). */
  readonly planId?: string;
  /** Repo-relative brief path, for the basename-keyed mint of a brief with no plan.id (#6221). */
  readonly briefRel?: string;
  /**
   * One-PR mint result (#6361). Set only when the brief is absent from the
   * merge base and the merge-base `onePrScopeProof` level is not off.
   * `admitted: true` means `fileScope` is the working-tree brief's scope,
   * admitted by a matching same-PR mint record.
   */
  readonly onePrMint?: OnePrMintFenceNote;
};

/** One-PR mint outcome carried on a fence view (#6361). */
export type OnePrMintFenceNote =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: string };

/** Operator-facing base note for empty-fence / unreadable refuses (#6011). */
export function formatStoryWriteFenceBaseNote(fence: StoryWriteFenceView): string {
  if (typeof fence.baseRef !== "string" || fence.baseRef.trim().length === 0) {
    return "";
  }
  const typed =
    typeof fence.typedDeliveryBranch === "string" && fence.typedDeliveryBranch.trim().length > 0
      ? ` (typed deliveryBranch=${fence.typedDeliveryBranch})`
      : "";
  return ` Fence base: ${fence.baseRef}${typed}.`;
}

export function isStoryWriteFenceUnreadable(
  fence: StoryWriteFenceView,
): fence is StoryWriteFenceView & { readonly unreadableDetail: string } {
  return typeof fence.unreadableDetail === "string" && fence.unreadableDetail.length > 0;
}

/**
 * Positive governing story allow coverage (#5656 Prefer-A Bound limb 2 / PA1).
 * Non-empty `file_scope` / allow list only. Deny-only and pathless fences do
 * not qualify — an active fence alone is not admission.
 */
export function hasPositiveGoverningStoryAllow(fence: StoryWriteFenceView): boolean {
  if (isStoryWriteFenceUnreadable(fence)) return false;
  return fence.fileScope.length > 0;
}

function unreadableFence(scopePath: string, detail: string): StoryWriteFenceView {
  return {
    fileScope: [],
    denyPaths: [],
    unreadableDetail: `story write fence unreadable at ${scopePath}: ${detail}`,
  };
}

function detailFromUnknown(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message;
  return String(err);
}

function isMissingPathError(err: unknown): boolean {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
  }
  return false;
}

/**
 * Load story fence from an active xBRIEF path (working-tree / test seam).
 * Missing path → inactive story fence (prior allow). Present-but-unreadable
 * or malformed JSON → unreadableDetail (fail closed, #4956).
 */
export function loadStoryWriteFenceFromPath(
  scopePath: string | null | undefined,
): StoryWriteFenceView {
  if (scopePath === null || scopePath === undefined || scopePath.trim().length === 0) {
    return { fileScope: [], denyPaths: [] };
  }
  if (!existsSync(scopePath)) {
    return { fileScope: [], denyPaths: [] };
  }
  try {
    const text = readFileSync(scopePath, "utf8");
    const data: unknown = JSON.parse(text);
    return extractStoryFileScope(data);
  } catch (err) {
    if (isMissingPathError(err)) {
      return { fileScope: [], denyPaths: [] };
    }
    return unreadableFence(scopePath, detailFromUnknown(err));
  }
}

/**
 * Load story fence from merge-base brief bytes (#4956).
 * Null raw → inactive story fence (brief not on base / first PR).
 * Malformed raw → unreadableDetail (fail closed).
 */
export function loadStoryWriteFenceFromBaseRaw(
  raw: string | null | undefined,
  label = "merge-base brief",
): StoryWriteFenceView {
  if (raw === null || raw === undefined) {
    return { fileScope: [], denyPaths: [] };
  }
  try {
    const data: unknown = JSON.parse(raw);
    return extractStoryFileScope(data);
  } catch (err) {
    return unreadableFence(label, detailFromUnknown(err));
  }
}

function isGitMissingPathDetail(detail: string): boolean {
  const s = detail.toLowerCase();
  return (
    s.includes("does not exist") ||
    s.includes("exists on disk, but not in") ||
    s.includes("pathspec")
  );
}

function gitFenceSpawn(
  projectRoot: string,
  args: readonly string[],
): {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly signal: NodeJS.Signals | null;
  readonly error: Error | undefined;
} {
  const result = spawnSync("git", [...args], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // Node's 1 MiB default would refuse a large PROJECT-DEFINITION blob (#6602).
    maxBuffer: SUBPROCESS_MAX_BUFFER,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    signal: result.signal ?? null,
    error: result.error,
  };
}

/** Short process-local TTL so per-write hooks reuse merge-base / brief reads (#4956). */
const WRITE_FENCE_MEMO_TTL_MS = Number("5000");

type MergeBaseMemoHit =
  | {
      readonly kind: "sha";
      readonly baseRef: string;
      readonly sha: string;
      readonly typedDeliveryBranch?: string;
    }
  | { readonly kind: "inactive" };

type MergeBaseResolveResult =
  | MergeBaseMemoHit
  | { readonly kind: "unreadable"; readonly fence: StoryWriteFenceView };

type BriefRawResult =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly fence: StoryWriteFenceView };

/** PROJECT-DEFINITION bytes at the merge-base commit (immutable per SHA). */
type BasePolicyRead =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly detail: string };

/** Longest policy-read failure reason kept in a deny (#6602). */
const POLICY_READ_REASON_MAX_CHARS = 300;

/** Newlines out, cut to the ceiling, fenced as untrusted (#6602). */
function fencePolicyReadReason(reason: string): string {
  const oneLine = reason.replace(/\s*\r?\n\s*/g, " ").trim();
  return fenceUntrustedAcceptanceText(oneLine.slice(0, POLICY_READ_REASON_MAX_CHARS));
}

/**
 * Merge-base half of a fence load. Only facts fixed by the merge-base SHA are
 * memoized; the working-tree half of a one-PR mint admit is never cached
 * (#6361).
 */
type FenceLoadMemoHit =
  | { readonly kind: "fence"; readonly fence: StoryWriteFenceView }
  | { readonly kind: "absent"; readonly basePolicy: BasePolicyRead };

type MemoEntry<T> = { readonly expiresAt: number; readonly value: T };

const mergeBaseMemo = new Map<string, MemoEntry<MergeBaseMemoHit>>();
const fenceLoadMemo = new Map<string, MemoEntry<FenceLoadMemoHit>>();

function memoGet<T>(map: Map<string, MemoEntry<T>>, key: string): T | undefined {
  const hit = map.get(key);
  if (hit === undefined) return undefined;
  if (Date.now() > hit.expiresAt) {
    map.delete(key);
    return undefined;
  }
  return hit.value;
}

function memoSet<T>(map: Map<string, MemoEntry<T>>, key: string, value: T): T {
  map.set(key, { expiresAt: Date.now() + WRITE_FENCE_MEMO_TTL_MS, value });
  return value;
}

/** Test seam: drop process-local write-fence git memos. */
export function clearWriteFenceMemosForTests(): void {
  mergeBaseMemo.clear();
  fenceLoadMemo.clear();
}

function gitSpawnUnreadable(scopePath: string, err: Error | undefined): StoryWriteFenceView {
  if (err !== undefined) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      return unreadableFence(scopePath, "'git' executable not found on PATH");
    }
    return unreadableFence(scopePath, detailFromUnknown(err));
  }
  return unreadableFence(scopePath, "git spawn failed");
}

/**
 * Typed delivery candidates for fence base selection (#6011).
 * Insert only when resolveDeliveryBranch returns source typed, error null,
 * nonempty branch. Prefer `origin/<branch>` only — a bare local ref would let
 * deliveryBranch=<feature> collapse merge-base to HEAD and read a widened
 * head brief (Greptile P1 on #6065). Remote-tracking is the governing base.
 */
function typedDeliveryForFence(projectRoot: string): {
  readonly candidates: readonly string[];
  readonly typedBranch: string | null;
} {
  const delivery = resolveDeliveryBranch(projectRoot, (root, args) => {
    const result = gitFenceSpawn(root, args);
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  });
  if (delivery.source === "typed" && delivery.error === null && delivery.branch.trim().length > 0) {
    const branch = delivery.branch.trim();
    return { candidates: [`origin/${branch}`], typedBranch: branch };
  }
  return { candidates: [], typedBranch: null };
}

/** Same typed candidate string used for select + merge-base memo key (#6011). */
function typedDeliveryMemoToken(projectRoot: string): string {
  return typedDeliveryForFence(projectRoot).typedBranch ?? "";
}

function selectBaseRefForFence(
  projectRoot: string,
):
  | { readonly ok: true; readonly baseRef: string; readonly typedDeliveryBranch?: string }
  | { readonly ok: false; readonly fence: StoryWriteFenceView } {
  const envCandidates = [
    process.env.DEFT_BASE_REF,
    process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : undefined,
    process.env.GITHUB_BASE_REF,
  ].filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  const delivery = typedDeliveryForFence(projectRoot);
  const fallbacks = ["origin/master", "origin/main", "master", "main"] as const;
  const attempted: string[] = [];
  for (const cand of [...envCandidates, ...delivery.candidates, ...fallbacks]) {
    attempted.push(cand);
    const probe = gitFenceSpawn(projectRoot, ["rev-parse", "--verify", "-q", cand]);
    if (probe.error) return { ok: false, fence: gitSpawnUnreadable("merge-base", probe.error) };
    if (probe.signal) {
      return {
        ok: false,
        fence: unreadableFence(
          "merge-base",
          `git rev-parse killed by signal ${String(probe.signal)}`,
        ),
      };
    }
    if (probe.status === 0) {
      const typedUsed =
        delivery.typedBranch !== null &&
        (cand === `origin/${delivery.typedBranch}` || cand === delivery.typedBranch)
          ? delivery.typedBranch
          : undefined;
      return {
        ok: true,
        baseRef: cand,
        ...(typedUsed !== undefined ? { typedDeliveryBranch: typedUsed } : {}),
      };
    }
  }
  return {
    ok: false,
    fence: unreadableFence(
      "merge-base",
      `no merge-base ref selected (attempted: ${attempted.join(", ") || "(none)"}); ` +
        "set DEFT_BASE_REF/GITHUB_BASE_REF or typed plan.policy.deliveryBranch; " +
        "cannot establish story write fence",
    ),
  };
}

/**
 * Resolve an immutable merge-base commit SHA for the write fence (#4956).
 * Moving refs (origin/master) must not be passed to `git show` — a later base
 * advance would otherwise widen the fence.
 *
 * Non-git cwd → inactive so hook fixtures / non-repo trees keep the prior allow
 * path. Inside a git worktree, missing base ref / merge-base failure →
 * unreadable (fail closed).
 */
function attachFenceBase(
  fence: StoryWriteFenceView,
  baseRef: string,
  typedDeliveryBranch: string | undefined,
): StoryWriteFenceView {
  return {
    ...fence,
    baseRef,
    ...(typedDeliveryBranch !== undefined ? { typedDeliveryBranch } : {}),
  };
}

function resolveMergeBaseCommitForFence(projectRoot: string): MergeBaseResolveResult {
  const envKey = [process.env.DEFT_BASE_REF ?? "", process.env.GITHUB_BASE_REF ?? ""].join("|");
  // Include the same typed delivery token used for selection (#6011 memo limb).
  const memoKey = `${projectRoot}\0${envKey}\0${typedDeliveryMemoToken(projectRoot)}`;
  const cached = memoGet(mergeBaseMemo, memoKey);
  if (cached !== undefined) return cached;

  const inside = gitFenceSpawn(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.error) {
    return { kind: "unreadable", fence: gitSpawnUnreadable("merge-base", inside.error) };
  }
  if (inside.signal) {
    return {
      kind: "unreadable",
      fence: unreadableFence(
        "merge-base",
        `git rev-parse killed by signal ${String(inside.signal)}`,
      ),
    };
  }
  // Non-repo / missing cwd (common in hook unit tests) → inactive story fence.
  if (inside.status !== 0) return memoSet(mergeBaseMemo, memoKey, { kind: "inactive" });

  const selected = selectBaseRefForFence(projectRoot);
  if (!selected.ok) return { kind: "unreadable", fence: selected.fence };
  const baseRef = selected.baseRef;
  const typedDeliveryBranch = selected.typedDeliveryBranch;
  const mb = gitFenceSpawn(projectRoot, ["merge-base", "HEAD", baseRef]);
  if (mb.error) {
    return {
      kind: "unreadable",
      fence: attachFenceBase(
        gitSpawnUnreadable("merge-base", mb.error),
        baseRef,
        typedDeliveryBranch,
      ),
    };
  }
  if (mb.signal) {
    return {
      kind: "unreadable",
      fence: attachFenceBase(
        unreadableFence("merge-base", `git merge-base killed by signal ${String(mb.signal)}`),
        baseRef,
        typedDeliveryBranch,
      ),
    };
  }
  const sha = mb.stdout.trim();
  if (mb.status !== 0 || sha.length === 0) {
    const detail = `${mb.stdout}\n${mb.stderr}`.trim();
    return {
      kind: "unreadable",
      fence: attachFenceBase(
        unreadableFence(
          "merge-base",
          detail.length > 0 ? detail : `could not compute merge-base of HEAD and ${baseRef}`,
        ),
        baseRef,
        typedDeliveryBranch,
      ),
    };
  }
  return memoSet(mergeBaseMemo, memoKey, {
    kind: "sha",
    baseRef,
    sha,
    ...(typedDeliveryBranch !== undefined ? { typedDeliveryBranch } : {}),
  });
}

function readMergeBaseBriefRaw(
  projectRoot: string,
  mergeBaseSha: string,
  relPath: string,
): BriefRawResult {
  const path = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const result = gitFenceSpawn(projectRoot, ["show", `${mergeBaseSha}:${path}`]);
  if (result.error) {
    return { kind: "unreadable", fence: gitSpawnUnreadable(`merge-base:${path}`, result.error) };
  }
  if (result.signal) {
    return {
      kind: "unreadable",
      fence: unreadableFence(
        `merge-base:${path}`,
        `git show killed by signal ${String(result.signal)}`,
      ),
    };
  }
  if (result.status === 0) return { kind: "text", text: result.stdout };
  const detail = `${result.stdout}\n${result.stderr}`.trim();
  if (isGitMissingPathDetail(detail)) return { kind: "missing" };
  return {
    kind: "unreadable",
    fence: unreadableFence(
      `merge-base:${path}`,
      detail.length > 0 ? detail : `git show exited ${String(result.status)}`,
    ),
  };
}

function readMergeBasePolicyRaw(projectRoot: string, mergeBaseSha: string): BasePolicyRead {
  const result = gitFenceSpawn(projectRoot, [
    "show",
    `${mergeBaseSha}:${PROJECT_DEFINITION_REL_PATH}`,
  ]);
  if (result.error) {
    return { kind: "error", detail: fencePolicyReadReason(detailFromUnknown(result.error)) };
  }
  if (result.signal) {
    return {
      kind: "error",
      detail: fencePolicyReadReason(`git show killed by signal ${String(result.signal)}`),
    };
  }
  if (result.status === 0) return { kind: "text", text: result.stdout };
  const detail = `${result.stdout}\n${result.stderr}`.trim();
  if (isGitMissingPathDetail(detail)) return { kind: "missing" };
  // The reason never carries stdout: it may hold part of the blob.
  const stderr = result.stderr.trim();
  return {
    kind: "error",
    detail: fencePolicyReadReason(
      stderr.length > 0 ? stderr : `git show exited ${String(result.status)}`,
    ),
  };
}

function readTextOrNull(absPath: string): string | null {
  try {
    return readFileSync(absPath, "utf8");
  } catch {
    return null;
  }
}

function emptyFence(): StoryWriteFenceView {
  return { fileScope: [], denyPaths: [] };
}

function mintRejected(reason: string): StoryWriteFenceView {
  return { fileScope: [], denyPaths: [], onePrMint: { admitted: false, reason } };
}

/**
 * Newest commit, among the merge base and the commits HEAD adds after it,
 * whose tree still has `relPath` (#6480). While a move of that path is not yet
 * committed this is HEAD. Commits behind the merge base are never candidates.
 * Null when no such commit has the path or git cannot answer.
 *
 * The path's own history gives the answer in a fixed number of git calls: no
 * in-range commit touches it, or the last one adds or edits it → HEAD; the
 * last one deletes it → that commit's first parent. The candidate is used only
 * after git confirms it has the path and descends from the merge base;
 * otherwise each in-range commit is probed, newest first.
 */
export function newestInRangeCommitWithPath(
  projectRoot: string,
  mergeBaseSha: string,
  relPath: string,
  runGit: GitRunner = defaultGitRunner,
): string | null {
  const base = mergeBaseSha.trim();
  const path = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (base.length === 0 || path.length === 0) return null;
  const ok = (args: readonly string[]): boolean => {
    try {
      return runGit(projectRoot, args).code === 0;
    } catch {
      return false;
    }
  };
  const out = (args: readonly string[]): string | null => {
    try {
      const result = runGit(projectRoot, args);
      return result.code === 0 ? result.stdout.trim() : null;
    } catch {
      return null;
    }
  };
  const lastTouch = out(["log", "-1", "--topo-order", "--format=%H", `${base}..HEAD`, "--", path]);
  if (lastTouch !== null) {
    const candidate =
      lastTouch.length === 0 || ok(["cat-file", "-e", `${lastTouch}:${path}`])
        ? out(["rev-parse", "--verify", "-q", "HEAD"])
        : out(["rev-parse", "--verify", "-q", `${lastTouch}^`]);
    if (
      candidate !== null &&
      candidate.length > 0 &&
      ok(["cat-file", "-e", `${candidate}:${path}`]) &&
      ok(["merge-base", "--is-ancestor", base, candidate])
    ) {
      return candidate;
    }
  }
  let listed: { readonly code: number; readonly stdout: string };
  try {
    listed = runGit(projectRoot, ["rev-list", "--topo-order", `${base}..HEAD`]);
  } catch {
    return null;
  }
  if (listed.code !== 0) return null;
  const commits = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  commits.push(base);
  for (const commit of commits) {
    try {
      if (runGit(projectRoot, ["cat-file", "-e", `${commit}:${path}`]).code === 0) return commit;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Head brief for the one-PR mint gate: the working-tree file when it exists.
 * After in-PR completion moved it out of active/ (#6480), the blob at the
 * newest in-range commit that still has it at this path; never the completed/
 * copy. Null when neither can be read.
 */
function readMintHeadBriefRaw(root: string, rel: string, mergeBaseSha: string): string | null {
  const abs = join(root, ...rel.split("/"));
  if (existsSync(abs)) return readTextOrNull(abs);
  const commit = newestInRangeCommitWithPath(root, mergeBaseSha, rel);
  if (commit === null) return null;
  const shown = gitFenceSpawn(root, ["show", `${commit}:${rel}`]);
  return shown.error === undefined && shown.signal === null && shown.status === 0
    ? shown.stdout
    : null;
}

/**
 * One-PR mint admission for a brief absent from the merge base (#6361).
 *
 * Uses the same two evaluators as `verify:scope-provenance`: the merge base
 * sets the level (`evaluateOnePrScopeProofGate`, head must not change it) and
 * the same-PR record must match the head brief exactly
 * (`evaluateMintLevelRecord`). The head brief is the working-tree file, or,
 * once in-PR completion moved it (#6480), its blob at the newest in-range
 * commit that still has it. Reads on every call, so an edited brief or record
 * is never served from a cache. Level off → today's empty fence. Never throws.
 */
function loadOnePrMintFence(
  root: string,
  rel: string,
  mergeBaseSha: string,
  basePolicy: BasePolicyRead,
): StoryWriteFenceView {
  try {
    // Unreadable merge-base policy: the level is unknown, so fail closed (#6602).
    if (basePolicy.kind === "error") {
      return unreadableFence(`merge-base:${PROJECT_DEFINITION_REL_PATH}`, basePolicy.detail);
    }
    const gate = evaluateOnePrScopeProofGate({
      baseRaw: basePolicy.kind === "text" ? basePolicy.text : null,
      headRaw: readTextOrNull(join(root, ...PROJECT_DEFINITION_REL_PATH.split("/"))),
    });
    if (gate.kind === "off") return emptyFence();
    if (gate.kind === "refuse") return mintRejected(gate.reason);

    const headRaw = readMintHeadBriefRaw(root, rel, mergeBaseSha);
    if (headRaw === null) return mintRejected("working-tree brief unreadable");
    let payload: unknown;
    try {
      payload = JSON.parse(headRaw) as unknown;
    } catch {
      return mintRejected("working-tree brief is not valid JSON");
    }
    const planId = extractPlanId(payload);
    if (planId === null) return mintRejected("head brief has no plan.id");
    const verdict = evaluateMintLevelRecord({
      record: readApprovedScopeRecord(root, planId),
      intentRaw: readTextOrNull(approvedScopeIntentPath(root, planId)),
      xbriefRelPath: rel,
      headPayload: payload,
      headRaw,
      extract: { projectRoot: root },
      decisionExists: (decisionRel) => existsSync(join(root, ...decisionRel.split("/"))),
    });
    if (verdict.kind !== "admit") return mintRejected(verdict.reason);
    return {
      fileScope: [...verdict.fileScope],
      denyPaths: [...extractStoryFileScope(payload).denyPaths],
      onePrMint: { admitted: true },
    };
  } catch (err) {
    return mintRejected(`one-PR mint check failed: ${detailFromUnknown(err)}`);
  }
}

/**
 * The one runtime story write fence loader (#4956 / #6361 / #7755). Every fence
 * reader (hook positive allow, eligible partition, dispatcher defaults) calls this.
 *
 * Brief on the resolved merge-base commit → its `file_scope`; the working-tree
 * head copy is ignored. Brief absent from the merge base → the working-tree
 * brief's `file_scope` only when the merge-base one-PR level is `mint` and the
 * same-PR mint record matches that exact brief (#6361); otherwise today's empty
 * story fence. Non-git cwd or verified non-link scope path outside the project
 * → inactive story fence. On Windows (`#7755`), membership uses the narrow
 * fence-only no-link verifier (`resolveWin32FenceMembership`): matching-spelling
 * junction checkouts preserve `root` while refusing nested links below `root`,
 * mismatched spellings walk from the volume/UNC root without following links,
 * and any link hit, dangling link, ambiguous case, or non-`ENOENT` error fails
 * closed via `unreadableDetail` (hook-time policy check only; not an OS sandbox).
 * Accepts an injectable `{ platform, lstat, readdir, realpath }` seam so callers
 * and tests can exercise both `win32` and explicit `platform: "linux"` POSIX
 * byte-identity paths deterministically on any host OS.
 */
export function loadStoryWriteFenceFromMergeBase(
  projectRoot: string,
  scopePath: string | null | undefined,
  seams?: Win32FenceIdentitySeams,
): StoryWriteFenceView {
  if (scopePath === null || scopePath === undefined || scopePath.trim().length === 0) {
    return { fileScope: [], denyPaths: [] };
  }
  const platform = seams?.platform ?? process.platform;
  const root = resolve(projectRoot);
  let rel: string;

  if (platform === "win32") {
    if (!isAbsoluteFencePath(scopePath)) {
      rel = scopePath.replace(/\\/g, "/").replace(/^\.\//, "");
      if (rel.length === 0 || rel.startsWith("..") || isAbsoluteFencePath(rel)) {
        return { fileScope: [], denyPaths: [] };
      }
      const winRoot = isWin32AbsolutePath(projectRoot) ? projectRoot : root;
      let winRootEnd = winRoot.length;
      while (
        winRootEnd > 0 &&
        (winRoot.charCodeAt(winRootEnd - 1) === 47 || winRoot.charCodeAt(winRootEnd - 1) === 92)
      ) {
        winRootEnd -= 1;
      }
      const joinedAbs = `${winRoot.slice(0, winRootEnd)}\\${rel.replace(/\//g, "\\")}`;
      const membership = resolveWin32FenceMembership(winRoot, joinedAbs, seams);
      if (membership.kind === "unreadable") {
        return unreadableFence(scopePath, membership.detail);
      }
      if (membership.kind === "outside") {
        return { fileScope: [], denyPaths: [] };
      }
      rel = membership.rel;
    } else {
      // Absolute scopePath on win32: strict three-way fail-closed check (never falls back to raw relative).
      const winRoot = isWin32AbsolutePath(projectRoot) ? projectRoot : root;
      const winScope = isWin32AbsolutePath(scopePath) ? scopePath : resolve(scopePath);
      const membership = resolveWin32FenceMembership(winRoot, winScope, seams);
      if (membership.kind === "unreadable") {
        return unreadableFence(scopePath, membership.detail);
      }
      if (membership.kind === "outside") {
        return { fileScope: [], denyPaths: [] };
      }
      rel = membership.rel;
    }
  } else {
    const abs = resolve(scopePath);
    rel = relative(root, abs).replace(/\\/g, "/");
    if (
      !isAbsoluteFencePath(scopePath) &&
      (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel))
    ) {
      rel = scopePath.replace(/\\/g, "/").replace(/^\.\//, "");
    }
    // Outside-root / stub scope paths (hook fixtures) → inactive story fence.
    if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
      return { fileScope: [], denyPaths: [] };
    }
  }

  const resolved = resolveMergeBaseCommitForFence(root);
  if (resolved.kind === "unreadable") return resolved.fence;
  if (resolved.kind === "inactive") {
    return { fileScope: [], denyPaths: [] };
  }

  // Include typed delivery in the load key so annotation changes cannot reuse
  // a stale fence view when baseRef/sha stay the same (Greptile P2 / #6011).
  const loadKey = `${root}\0${resolved.baseRef}\0${resolved.sha}\0${rel}\0${resolved.typedDeliveryBranch ?? ""}`;
  const withBase = (fence: StoryWriteFenceView): StoryWriteFenceView =>
    attachFenceBase(fence, resolved.baseRef, resolved.typedDeliveryBranch);
  // #6221: the shared extra-path admission reads the merge-base mint and
  // inventory at this commit; only admitted fences carry it.
  const withSha = (fence: StoryWriteFenceView): StoryWriteFenceView =>
    fence.fileScope.length > 0 ? { ...fence, mergeBaseSha: resolved.sha } : fence;

  const cached = memoGet(fenceLoadMemo, loadKey);
  if (cached !== undefined) {
    return cached.kind === "fence"
      ? cached.fence
      : withSha(withBase(loadOnePrMintFence(root, rel, resolved.sha, cached.basePolicy)));
  }

  const raw = readMergeBaseBriefRaw(root, resolved.sha, rel);
  if (raw.kind === "unreadable") return withBase(raw.fence);
  if (raw.kind === "missing") {
    // #6361: memoize only the merge-base facts; the mint admit is re-read each call.
    const basePolicy = readMergeBasePolicyRaw(root, resolved.sha);
    if (basePolicy.kind !== "error") {
      memoSet(fenceLoadMemo, loadKey, { kind: "absent", basePolicy });
    }
    return withSha(withBase(loadOnePrMintFence(root, rel, resolved.sha, basePolicy)));
  }
  const loaded = loadStoryWriteFenceFromBaseRaw(raw.text, `merge-base:${rel}`);
  if (isStoryWriteFenceUnreadable(loaded)) return withBase(loaded);
  let basePlanId: string | null = null;
  try {
    basePlanId = extractPlanId(JSON.parse(raw.text) as unknown);
  } catch {
    basePlanId = null;
  }
  const fence = withSha(
    withBase({
      fileScope: [...loaded.fileScope],
      denyPaths: [...loaded.denyPaths],
      ...(basePlanId !== null ? { planId: basePlanId } : { briefRel: rel }),
    }),
  );
  memoSet(fenceLoadMemo, loadKey, { kind: "fence", fence });
  return fence;
}

export interface ResolveWriteFenceOptions {
  /** Extra deny globs from normalized writeScope.deny (merged; deny always wins). */
  readonly storyDenyPaths?: readonly string[] | null;
}

export interface ResolvedWriteFence {
  /**
   * Policy for `evaluateRuntimeAuthorityPath` / `evaluateRuntimeAuthorityDirectWrite`.
   * This is the only evaluation shape — no parallel engine.
   */
  readonly policy: RuntimeAuthorityPolicy;
  /** Layers that contribute to this fence (empty when inactive). */
  readonly sources: readonly WriteFenceSource[];
  /** True when project and/or story path fence is active. */
  readonly fenceActive: boolean;
  readonly storyAllowPaths: readonly string[];
  readonly storyDenyPaths: readonly string[];
}

/**
 * Intersect project `runtimeAuthority` with optional story `file_scope`.
 *
 * Rules:
 * - Empty project `allowPaths` when enabled = all paths until story narrows.
 * - Empty story scope = project policy only.
 * - Story `file_scope` alone enables a fence even when project policy is disabled.
 * - `denyPaths` always win (project + story-normalized denys).
 * - When both project allowPaths and story file_scope are non-empty, a path must
 *   match **both** layers (AND / intersection semantics via dual allow layers).
 */
export function resolveWriteFence(
  projectPolicy: RuntimeAuthorityPolicy,
  storyFileScope?: readonly string[] | null,
  options?: ResolveWriteFenceOptions,
): ResolvedWriteFence {
  const storyAllow = cleanGlobs(storyFileScope);
  const storyDeny = cleanGlobs(options?.storyDenyPaths);
  const projectActive = projectPolicy.enabled;
  const storyActive = storyAllow.length > 0 || storyDeny.length > 0;

  if (!projectActive && !storyActive) {
    return {
      policy: DEFAULT_RUNTIME_AUTHORITY_POLICY,
      sources: [],
      fenceActive: false,
      storyAllowPaths: [],
      storyDenyPaths: [],
    };
  }

  const sources: WriteFenceSource[] = [];
  if (projectActive) sources.push("project");
  if (storyActive) sources.push("story");

  // Project denyPaths + story denyPaths; deny always wins at evaluation time.
  const denyPaths = [...projectPolicy.denyPaths, ...storyDeny];

  // Project allow layer only when project policy is enabled (empty = unrestricted until story).
  const allowPaths = projectActive ? [...projectPolicy.allowPaths] : [];

  // Story-only: enable fence with default scopes (edits true) so direct writes are gated.
  const scopes = projectActive
    ? projectPolicy.scopes
    : { ...DEFAULT_RUNTIME_AUTHORITY_SCOPES, edits: true };

  const policy: RuntimeAuthorityPolicy = {
    enabled: true,
    allowPaths,
    denyPaths,
    scopes,
    // Carry the project setting through: resolving a write fence must not
    // silently enable Shell dest-form enforcement for a story (#3438 / #3594).
    shellDestForms: projectPolicy.shellDestForms,
    storyAllowPaths: storyAllow,
    fenceSources: sources,
  };

  return {
    policy,
    sources,
    fenceActive: true,
    storyAllowPaths: storyAllow,
    storyDenyPaths: storyDeny,
  };
}

/**
 * Resolve the write fence for PreToolUse / product sinks.
 * Composes project policy with story fence extracted from an active xBRIEF path.
 */
export function resolveWriteFenceForScope(
  projectPolicy: RuntimeAuthorityPolicy,
  scopePath: string | null | undefined,
  loadStory: (path: string | null | undefined) => {
    fileScope: readonly string[];
    denyPaths: readonly string[];
  } = loadStoryWriteFenceFromPath,
): ResolvedWriteFence {
  const story = loadStory(scopePath);
  return resolveWriteFence(projectPolicy, story.fileScope, {
    storyDenyPaths: story.denyPaths,
  });
}
