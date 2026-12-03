import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { VBRIEF_VERSION } from "@deftai/directive-types";
import { isAgentScratchWorktreePath } from "../fs/non-product-dirs.js";
import {
  AGY_DIRECTIVE_HOOK_NAME,
  AGY_HOOKS_JSON_REL,
  agyConfigHasDirectiveEntry,
  agyHookOrderFindings,
  collectAgyHookOrderFindings,
  formatAgyHookOrderDenial,
} from "../hooks/classify/agy-hook-order.js";
import {
  AGY_ACTIVATION_HALT_DETAIL,
  agyDepositAdmitted,
  isPiDepositAdmitted,
  PI_ACTIVATION_HALT_DETAIL,
  PI_HOOK_PATH,
  piExtensionSpawnerSource,
} from "../init-deposit/agent-hooks.js";
import { CANONICAL_GITIGNORE_BASELINE } from "../init-deposit/gitignore.js";
import { hostHookOuterRelPath } from "../init-deposit/host-hook-outer.js";
import { bareVersionMarkerTargets } from "../init-deposit/hygiene.js";
import {
  detectDualLayout,
  detectLegacyLayout,
  dualLayoutSignpostLine,
  type LegacyDetectSeams,
  legacyLayoutSignpostLine,
} from "../init-deposit/legacy-detect.js";
import {
  detectCanonicalVendoredManifest,
  isNpmManaged,
  MIGRATE_COMPLETION_NUDGE,
  NPM_MANAGED_SENTINEL_KEY,
  NPM_MANAGED_SENTINEL_VALUE,
} from "../init-deposit/migrate.js";
import {
  DIRECTIVE_GITIGNORE_DEFT_BLOCK_START,
  DIRECTIVE_GITIGNORE_LINES,
  directiveGitignoreOrderedBlock,
  gitignoreOrderedPrefixLength,
} from "../install-health/owned-paths.js";
import { readRuntimePin } from "../install-health/readers.js";
import { resolveLifecycleRoot } from "../layout/resolve.js";
import { scanCompletedLifecycleConsistency } from "../lifecycle/completed-consistency.js";
import { scanCompletedWriteCorpus } from "../lifecycle/completed-write-guard.js";
import {
  evaluateWslOwnershipGuard,
  ownershipGuardToDict,
} from "../platform/platform-capabilities.js";
import { resolveCheckResume } from "../policy/check-resume.js";
import { resolveCoverageDebt } from "../policy/coverage-debt.js";
import { isHostHookDepositEnabled, loadHostHooksPolicyFromProject } from "../policy/host-hooks.js";
import { resolveReviewers } from "../policy/reviewers.js";
import {
  evaluateReviewerExpectation,
  REVIEW_CYCLE_NO_REVIEWER_HANDBACK,
  reviewerConfigPresent,
} from "../pr-merge-readiness/reviewer-presence.js";
import {
  PRE_PR_PRIVATE_STORE_DIR,
  PRE_PR_STORE_MAC_SECRET_NAME,
} from "../pre-pr-controller/store.js";
import { detectPackageManager, type PackageManager } from "../resolution/package-manager.js";
import { classifyXbriefSchemaDistance } from "../staleness-tickler/probe-xbrief.js";
import type { XbriefSchemaDistance } from "../staleness-tickler/types.js";
import { findSkillPathsInText } from "../text/redos-safe.js";
import { stripGitignoreInlineComment } from "../triage/bootstrap/gitignore.js";
import {
  LEGACY_ARTIFACT_DIR,
  LEGACY_INFO_ROOT_KEY,
  LEGACY_VBRIEF_VERSION,
  MIGRATE_THROUGH_VBRIEF_VERSION,
  MIGRATED_ARTIFACT_DIR,
  MIGRATED_ARTIFACT_SUFFIX,
  PRE_LEGACY_VBRIEF_VERSION,
} from "../xbrief-migrate/constants.js";
import { detectXbriefConvergence, type XbriefConvergenceState } from "../xbrief-migrate/detect.js";
import { readDeclaredArtifactVersion } from "../xbrief-migrate/transforms.js";
import {
  CANONICAL_UPGRADE_COMMAND,
  GO_BRIDGE_RELEASES_URL,
  RECOVERY_LADDER_AGENTS_REFRESH,
  recoveryLadderFields,
  recoveryLadderProse,
  UPGRADING_DOC_URL,
} from "./constants.js";
import {
  containDepositInstallRoot,
  isDeprecationRedirectStub,
  locateManifest,
  manifestCandidatePaths,
  manifestReportableVersion,
  manifestTagToVersion,
  parseInstallManifest,
  parseInstallRootFromAgentsMd,
  parseManifest,
} from "./manifest.js";
import { readTextSafe } from "./paths.js";
import type { CheckResult, DanglingNodeModulesLink } from "./types.js";

/** Remediation for project envelope behind-major (AC8.9 / F-017): install-management upgrade. */
export const XBRIEF_ENVELOPE_MIGRATE_COMMAND = "directive upgrade" as const;

function isMigratableEnvelopeVersion(version: string | null): boolean {
  return (
    version === PRE_LEGACY_VBRIEF_VERSION ||
    version === LEGACY_VBRIEF_VERSION ||
    version === MIGRATE_THROUGH_VBRIEF_VERSION
  );
}

/** Doctor check name for envelope major mismatch (Q5 Option 2, #3243). */
export const XBRIEF_ENVELOPE_MAJOR_CHECK = "xbrief-envelope-version" as const;

/**
 * One SoT for advisory (exit-exempt) check fails (#3379).
 * Union of the previous `deriveExitCode` / `cmdDoctor` name lists.
 * A fail is advisory when `data.advisory === true` or the name is in this set.
 */
export const DOCTOR_ADVISORY_FAIL_CHECKS: ReadonlySet<string> = new Set([
  "legacy-layout",
  "canonical-vendored-npm-signpost",
  "manifest-version-reportable",
  "gitignore-coverage",
  "stale-xbrief-schema-deposit",
  "typescript-7-side-by-side",
  "completed-open-items",
  "completed-unguarded-write",
  "coverage-check-resume-policy",
  // #1617: soft on doctor so ownership:doctor/fix stay reachable under mismatch;
  // protected mutations fail closed separately via assertProtectedMutationOwnership.
  "wsl-ownership-guard",
  // #5326: deposited design-critique without judgmentGates — advisory only.
  "design-critique-deposit",
  // #6271: tracked pre-PR HMAC secret. Warn and name the fix; never untrack.
  "pre-pr-secret-tracked",
]);

/** True when a check fail must stay a warning (not lastErrorCount / exit 1). */
export function isDoctorAdvisoryFail(
  name: string,
  data?: Readonly<Record<string, unknown>> | null,
): boolean {
  return data?.advisory === true || DOCTOR_ADVISORY_FAIL_CHECKS.has(name);
}

/** Label already used by the throttle closer. Signpost warns reuse it (#4755). */
export const SIGNPOST_ADVISORY_LABEL = "Signpost advisory:";

/**
 * Prefix only the canonical-vendored signpost warn.
 * `(throttle-skipped full probe)` stays on the throttle closer.
 */
export function prefixCanonicalVendoredSignpostWarn(name: string, line: string): string {
  if (name !== "canonical-vendored-npm-signpost") return line;
  return `${SIGNPOST_ADVISORY_LABEL} ${line}`;
}

function stampAdvisory(data: Record<string, unknown>): Record<string, unknown> {
  return { ...data, advisory: true };
}

export interface CheckSeams {
  readonly readText?: (path: string) => string | null;
  readonly isFile?: (path: string) => boolean;
  readonly isDir?: (path: string) => boolean;
  /** List directory entries; throws on enum failure (fail-closed for live lifecycle dirs). */
  readonly readdir?: (path: string) => string[];
  /**
   * #6271: read-only "is this repo-relative path in the git index" probe.
   * `null` means git is unavailable or the root is not a repository.
   */
  readonly isPathTracked?: (projectRoot: string, rel: string) => boolean | null;
  /** Home folder for user-scope agy hook files (#7378); defaults to the OS home. */
  readonly homeDir?: string;
}

/** Dirent-like entry for the bounded dangling-link walk (#3749). */
export interface DanglingLinkDirent {
  readonly name: string;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * Injectable seams for the read-only dangling junction/symlink probe (#3749).
 * Walk uses lstat/readlink only — never follows links into sibling worktrees.
 */
export interface DanglingNodeModulesLinksSeams extends CheckSeams {
  readonly readdirWithFileTypes?: (path: string) => readonly DanglingLinkDirent[];
  readonly lstat?: (path: string) => { isSymbolicLink(): boolean } | null;
  readonly readlink?: (path: string) => string;
  /** True when the ultimate resolved link target exists (follows; no walk-mutate). */
  readonly targetExists?: (path: string) => boolean;
  readonly packageManager?: PackageManager;
  readonly platform?: NodeJS.Platform;
  readonly maxEntries?: number;
  readonly maxDepth?: number;
}

/** Doctor check name for dangling node_modules junctions/symlinks (#3749). */
export const DANGLING_NODE_MODULES_LINKS_CHECK = "dangling-node-modules-links" as const;

// Number("...") keeps bounds free of intent-constraint numeric-const peel (#3749 / #5215).
const DANGLING_WALK_MAX_ENTRIES_DEFAULT = Number("10000");
const DANGLING_WALK_MAX_DEPTH_DEFAULT = Number("8");

/** PM-aware recovery one-liner; Windows pnpm keeps the CI=true TTY note in shell-honest form (#3749). */
export function danglingNodeModulesRecoveryCommand(
  pm: PackageManager,
  platform: NodeJS.Platform = process.platform,
): string {
  if (pm === "pnpm") {
    return platform === "win32"
      ? "$env:CI='true'; pnpm install --frozen-lockfile (PowerShell; POSIX: CI=true pnpm install --frozen-lockfile)"
      : "pnpm install --frozen-lockfile";
  }
  return "npm ci";
}

function resolveDanglingPackageManager(
  projectRoot: string,
  seams: DanglingNodeModulesLinksSeams,
): PackageManager {
  if (seams.packageManager) return seams.packageManager;
  const readTextForPm = seams.readText ?? readTextSafe;
  const isFileForPm =
    seams.isFile ??
    ((path: string) => {
      try {
        return existsSync(path);
      } catch {
        return false;
      }
    });
  let packageManagerField: string | null = null;
  const raw = readTextForPm(join(projectRoot, "package.json"));
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const field = (parsed as Record<string, unknown>).packageManager;
        packageManagerField = typeof field === "string" ? field : null;
      }
    } catch {
      packageManagerField = null;
    }
  }
  return detectPackageManager({
    env: { DEFT_PACKAGE_MANAGER: process.env.DEFT_PACKAGE_MANAGER },
    packageManagerField,
    pnpmLockPresent: isFileForPm(join(projectRoot, "pnpm-lock.yaml")),
  });
}

type DanglingIncompleteReason = "bounded" | "unreadable";

type DanglingScanResult = {
  readonly dangling: DanglingNodeModulesLink[];
  readonly incomplete: boolean;
  /** Present when incomplete; unreadable wins if both bounded and unreadable fired. */
  readonly incompleteReason?: DanglingIncompleteReason;
};

function lstatDanglingPath(
  path: string,
  seams: DanglingNodeModulesLinksSeams,
): { isSymbolicLink(): boolean } | null {
  if (seams.lstat) return seams.lstat(path);
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** True when an fs error is access-denied (EACCES/EPERM), not clean absence. */
function isAccessDeniedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

/**
 * Ultimate target missing → dangling. Access-denied on the target is not dangling (#3749 P2).
 * Injectable `targetExists` remains boolean (false = missing); EACCES/EPERM throws are not missing.
 */
function isMissingUltimateTarget(
  path: string,
  seams: DanglingNodeModulesLinksSeams,
  targetExists: (path: string) => boolean,
): boolean {
  try {
    if (seams.targetExists) return !targetExists(path);
    // Follow to the ultimate target; an intermediate symlink entry alone is not enough.
    statSync(path);
    return false;
  } catch (err) {
    if (isAccessDeniedError(err)) return false;
    // Injectable seam unexpected errors: do not invent dangling (returned-failure; no throw-site).
    if (seams.targetExists) return false;
    return true;
  }
}

function scanDanglingNodeModulesLinks(
  nodeModulesRoot: string,
  seams: DanglingNodeModulesLinksSeams,
): DanglingScanResult {
  const maxEntries = seams.maxEntries ?? DANGLING_WALK_MAX_ENTRIES_DEFAULT;
  const maxDepth = seams.maxDepth ?? DANGLING_WALK_MAX_DEPTH_DEFAULT;
  const readdirWithTypes =
    seams.readdirWithFileTypes ??
    ((dir: string) => readdirSync(dir, { withFileTypes: true }) as DanglingLinkDirent[]);
  const readlink = seams.readlink ?? ((path: string) => readlinkSync(path, { encoding: "utf8" }));
  const targetExists =
    seams.targetExists ??
    ((path: string) => {
      try {
        statSync(path);
        return true;
      } catch {
        return false;
      }
    });

  const dangling: DanglingNodeModulesLink[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: nodeModulesRoot, depth: 0 }];
  let examined = 0;
  let incompleteBounded = false;
  let incompleteUnreadable = false;

  while (queue.length > 0 && examined < maxEntries) {
    const next = queue.shift();
    if (!next) break;
    const { dir, depth } = next;
    let entries: readonly DanglingLinkDirent[];
    try {
      entries = readdirWithTypes(dir);
    } catch {
      incompleteUnreadable = true;
      continue;
    }
    for (const ent of entries) {
      if (examined >= maxEntries) {
        incompleteBounded = true;
        break;
      }
      examined += 1;
      const full = join(dir, ent.name);
      let isLink = false;
      try {
        isLink = ent.isSymbolicLink();
      } catch {
        if (seams.lstat) {
          const st = seams.lstat(full);
          isLink = st?.isSymbolicLink() === true;
        } else {
          try {
            isLink = lstatSync(full).isSymbolicLink();
          } catch {
            continue;
          }
        }
      }
      if (isLink) {
        let target: string;
        try {
          target = readlink(full);
        } catch {
          continue;
        }
        const absTarget = isAbsolute(target) ? target : resolvePath(dirname(full), target);
        if (isMissingUltimateTarget(absTarget, seams, targetExists)) {
          const relativePath = relative(nodeModulesRoot, full).split("\\").join("/");
          dangling.push({
            relativePath,
            target,
            agentScratchWorktreeTarget:
              isAgentScratchWorktreePath(target) || isAgentScratchWorktreePath(absTarget),
          });
        }
        continue;
      }
      let isDir = false;
      try {
        isDir = ent.isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (depth < maxDepth) {
          queue.push({ dir: full, depth: depth + 1 });
        } else {
          incompleteBounded = true;
        }
      }
    }
  }
  if (queue.length > 0) {
    incompleteBounded = true;
  }
  const incomplete = incompleteBounded || incompleteUnreadable;
  const incompleteReason: DanglingIncompleteReason | undefined = incompleteUnreadable
    ? "unreadable"
    : incompleteBounded
      ? "bounded"
      : undefined;
  return { dangling, incomplete, ...(incompleteReason ? { incompleteReason } : {}) };
}

/**
 * Extract the npm package name (`@scope/pkg` or `pkg`) from a POSIX path
 * relative to `node_modules/`, handling nested `.../node_modules/<pkg>` paths
 * (such as `.pnpm/node_modules/@deftai/directive-runtime`).
 */
function extractPackageNameFromNodeModulesRel(rel: string): string | null {
  const normalized = rel.split("\\").join("/");
  const nestedMarker = "node_modules/";
  const nestedIdx = normalized.lastIndexOf(nestedMarker);
  const tail = nestedIdx >= 0 ? normalized.slice(nestedIdx + nestedMarker.length) : normalized;
  const parts = tail.split("/").filter((segment) => segment.length > 0);
  const first = parts[0];
  if (!first) return null;
  if (first.startsWith("@")) {
    const second = parts[1];
    return second ? `${first}/${second}` : null;
  }
  return first;
}

/**
 * True only for Directive's own packages (`@deftai/directive`,
 * `@deftai/directive-runtime`, and legacy `@deftai/directive-*`), never
 * unrelated `@deftai/*` org packages (#7732).
 */
function isDirectivePackageLink(rel: string): boolean {
  const pkg = extractPackageNameFromNodeModulesRel(rel);
  return pkg === "@deftai/directive" || (pkg?.startsWith("@deftai/directive-") ?? false);
}

/** Normalize a resolved filesystem path for cross-platform equality comparison. */
function normalizeResolvedTargetPath(targetPath: string, platform: NodeJS.Platform): string {
  const resolved = resolvePath(targetPath);
  let end = resolved.length;
  while (end > 0 && (resolved[end - 1] === "/" || resolved[end - 1] === "\\")) {
    end -= 1;
  }
  const trimmed = resolved.slice(0, end);
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * Read-only lookup of root `package.json` `optionalDependencies` entries whose
 * specifier uses a local `file:` path, mapped to their resolved target path
 * from `projectRoot` (#7732). Never mutates disk; returns an empty map when
 * `package.json` is absent or unreadable.
 */
function readOptionalFileDependencyTargets(
  projectRoot: string,
  seams: DanglingNodeModulesLinksSeams,
  platform: NodeJS.Platform,
): ReadonlyMap<string, string> {
  const readTextForPkg = seams.readText ?? readTextSafe;
  const raw = readTextForPkg(join(projectRoot, "package.json"));
  if (raw === null) return new Map();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const optDeps = (parsed as Record<string, unknown>).optionalDependencies;
    if (!optDeps || typeof optDeps !== "object" || Array.isArray(optDeps)) return new Map();
    const targets = new Map<string, string>();
    for (const [pkgName, spec] of Object.entries(optDeps as Record<string, unknown>)) {
      if (typeof spec !== "string") continue;
      const trimmed = spec.trim();
      if (!trimmed.toLowerCase().startsWith("file:")) continue;
      const relOrAbs = trimmed.slice("file:".length).trim();
      if (relOrAbs.length === 0) continue;
      const resolved = isAbsolute(relOrAbs)
        ? normalizeResolvedTargetPath(relOrAbs, platform)
        : normalizeResolvedTargetPath(resolvePath(projectRoot, relOrAbs), platform);
      targets.set(pkgName, resolved);
    }
    return targets;
  } catch {
    return new Map();
  }
}

/**
 * Read-only dangling junction/symlink probe under node_modules (#3749).
 * Hard-fails when dangling entries exist, the root link is dangling, or the probe
 * is incomplete due to an unreadable directory; entry/depth truncation with zero
 * dangling findings is advisory (not a silent clean pass, not a broken-install hard fail).
 * Skips cleanly when node_modules is absent. Does not auto-repair under doctor --fix.
 */
export function checkDanglingNodeModulesLinks(
  projectRoot: string,
  seams: DanglingNodeModulesLinksSeams = {},
): CheckResult {
  const name = DANGLING_NODE_MODULES_LINKS_CHECK;
  const nodeModulesRoot = join(projectRoot, "node_modules");
  const pm = resolveDanglingPackageManager(projectRoot, seams);
  const platform = seams.platform ?? process.platform;
  const recovery = danglingNodeModulesRecoveryCommand(pm, platform);
  const rootIsDir = isDirectoryPath(nodeModulesRoot, seams);
  if (!rootIsDir) {
    const rootLstat = lstatDanglingPath(nodeModulesRoot, seams);
    if (rootLstat?.isSymbolicLink()) {
      return {
        name,
        status: "fail",
        detail:
          `node_modules is a dangling junction/symlink — broken install. ` +
          `Recover with \`${recovery}\`. ` +
          "Discovery: throttle-skip / always-cheap path when node_modules exists, or `deft doctor --full`.",
        data: {
          recovery,
          package_manager: pm,
          dangling_root: true,
          discovery: "throttle-skip-or-doctor-full",
        },
      };
    }
    return {
      name,
      status: "skip",
      detail: "node_modules absent — dangling link probe skipped.",
    };
  }
  const { dangling, incomplete, incompleteReason } = scanDanglingNodeModulesLinks(
    nodeModulesRoot,
    seams,
  );
  if (dangling.length === 0) {
    if (incomplete && incompleteReason === "unreadable") {
      return {
        name,
        status: "fail",
        detail:
          "Incomplete dangling-link probe under node_modules (unreadable directory) — " +
          `cannot certify clean. Recover with \`${recovery}\` if the install looks broken, or re-run \`deft doctor --full\`.`,
        data: {
          recovery,
          package_manager: pm,
          incomplete: true,
          incomplete_reason: "unreadable",
          discovery: "throttle-skip-or-doctor-full",
        },
      };
    }
    if (incomplete && incompleteReason === "bounded") {
      // Tip monorepo node_modules routinely hits the entry/depth bound (#5802).
      // Scanned portion clean ⇒ pass with incomplete note (not a doctor warning).
      return {
        name,
        status: "pass",
        detail:
          "Dangling-link probe truncated at entry/depth bound under node_modules — " +
          "scanned portion has no dangling links (not a certified full pass). " +
          "Re-run `deft doctor --full` if you need a deeper scan.",
        data: {
          recovery,
          package_manager: pm,
          incomplete: true,
          incomplete_reason: "bounded",
          discovery: "throttle-skip-or-doctor-full",
        },
      };
    }
    return {
      name,
      status: "pass",
      detail: "No dangling junctions/symlinks under node_modules.",
      data: { recovery, package_manager: pm },
    };
  }
  const named = dangling.map((d) => d.relativePath).join(", ");
  // #5967 item 3 / #7732: package managers leave dangling links on purpose
  // (optional platform packages or declared local `file:` optionalDependencies
  // whose sibling checkout is absent in a worktree or standalone clone). Only a
  // Directive package link (`@deftai/directive`, `@deftai/directive-runtime`,
  // legacy `@deftai/directive-*`) or an undeclared link into an agent scratch
  // worktree (#3749) is a broken install; other dangling links are advisory.
  const optionalFileTargets = readOptionalFileDependencyTargets(projectRoot, seams, platform);
  const isDeclaredOptionalFileDep = (link: DanglingNodeModulesLink): boolean => {
    // Only top-level `node_modules/<pkgName>` links belong to root
    // `optionalDependencies`; nested `bar/node_modules/<pkgName>` copies belong
    // to `bar` and must not inherit the root exemption (#7732 Greptile P1).
    if (link.relativePath.includes("node_modules/")) return false;
    const expectedTarget = optionalFileTargets.get(link.relativePath);
    if (expectedTarget === undefined) return false;
    const linkFullPath = join(nodeModulesRoot, link.relativePath);
    const actualTarget = isAbsolute(link.target)
      ? normalizeResolvedTargetPath(link.target, platform)
      : normalizeResolvedTargetPath(resolvePath(dirname(linkFullPath), link.target), platform);
    return actualTarget === expectedTarget;
  };
  const hard = dangling.filter(
    (d) =>
      isDirectivePackageLink(d.relativePath) ||
      (d.agentScratchWorktreeTarget && !isDeclaredOptionalFileDep(d)),
  );
  if (hard.length === 0) {
    const optionalFileHits = dangling
      .filter((d) => isDeclaredOptionalFileDep(d))
      .map((d) => d.relativePath);
    const optionalFileNote =
      optionalFileHits.length > 0
        ? ` Declared optional local file: dependencies (${optionalFileHits.join(", ")}) are expected to dangle in worktrees or standalone clones without the sibling path.`
        : "";
    return {
      name,
      status: "fail",
      detail:
        `Dangling link(s) under node_modules: ${named}. Package managers can leave these on ` +
        "purpose (for example optional packages or local file: optionalDependencies that are " +
        `absent in this checkout), so this is not a broken install by itself.${optionalFileNote} ` +
        `If a package fails to load, run \`${recovery}\`.`,
      data: stampAdvisory({
        dangling,
        recovery,
        package_manager: pm,
        ...(optionalFileHits.length > 0 ? { optional_file_dependencies: optionalFileHits } : {}),
        ...(incomplete
          ? { incomplete: true, incomplete_reason: incompleteReason ?? "bounded" }
          : {}),
        discovery: "throttle-skip-or-doctor-full",
      }),
    };
  }
  const worktreeHits = dangling.filter((d) => d.agentScratchWorktreeTarget);
  const worktreeNote =
    worktreeHits.length > 0
      ? ` ${worktreeHits.length} target(s) resolve under an agent scratch worktree path (AGENT_SCRATCH_DIRS/worktrees).`
      : "";
  const incompleteNote =
    incomplete && incompleteReason === "unreadable"
      ? " Probe also hit an unreadable directory (incomplete)."
      : incomplete && incompleteReason === "bounded"
        ? " Probe also truncated at entry/depth bound (incomplete)."
        : "";
  return {
    name,
    status: "fail",
    detail:
      `Dangling junction/symlink under node_modules: ${named}.${worktreeNote}${incompleteNote} ` +
      `Broken install — recover with \`${recovery}\`. ` +
      "Discovery: throttle-skip / always-cheap path when node_modules exists, or `deft doctor --full`.",
    data: {
      dangling,
      recovery,
      package_manager: pm,
      ...(incomplete ? { incomplete: true, incomplete_reason: incompleteReason ?? "bounded" } : {}),
      discovery: "throttle-skip-or-doctor-full",
    },
  };
}

/** True when an fs error means the path is cleanly absent (not unreadable). */
function isEnoentError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/**
 * Path probe for fail-closed envelope collection (#3243 review):
 * - present: path exists as the expected kind
 * - absent: clean ENOENT (or seam returns false)
 * - unreadable: exists/unknown but stat failed with non-ENOENT (EACCES/EPERM/IO)
 *
 * Seams may throw with `code: "ENOENT"` for absence or any other throw for unreadable.
 */
type PathPresence = "present" | "absent" | "unreadable";

function readText(path: string, seams: CheckSeams): string | null {
  return (seams.readText ?? readTextSafe)(path);
}

function isDirectoryPath(path: string, seams: CheckSeams): boolean {
  if (seams.isDir) {
    return seams.isDir(path);
  }
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Probe whether `path` is a file, absent, or unstatable (include for fail-closed). */
function probeFilePresence(path: string, seams: CheckSeams): PathPresence {
  if (seams.isFile) {
    try {
      return seams.isFile(path) ? "present" : "absent";
    } catch (err) {
      return isEnoentError(err) ? "absent" : "unreadable";
    }
  }
  try {
    return statSync(path).isFile() ? "present" : "absent";
  } catch (err) {
    // ENOENT → cleanly missing; EACCES/EPERM/other → treat as live but unreadable
    // so Doctor cannot skip/pass past a definition it cannot inspect (#3243).
    return isEnoentError(err) ? "absent" : "unreadable";
  }
}

/**
 * Probe whether `path` is a directory, absent, or unstatable.
 * Unreadable pending/active must fail closed via enumFailures, not silent skip.
 */
function probeDirectoryPresence(path: string, seams: CheckSeams): PathPresence {
  if (seams.isDir) {
    try {
      return seams.isDir(path) ? "present" : "absent";
    } catch (err) {
      return isEnoentError(err) ? "absent" : "unreadable";
    }
  }
  try {
    return statSync(path).isDirectory() ? "present" : "absent";
  } catch (err) {
    return isEnoentError(err) ? "absent" : "unreadable";
  }
}

/**
 * Live project envelopes for fail-closed major mismatch (#3243 first ship).
 * PROJECT-DEFINITION + pending/active in-flight work. Proposed backlog and
 * completed/cancelled archives are not fail-closed here (historical debt; full
 * tree rewrite remains on `directive upgrade` / #3236 / F-017).
 */
const ENVELOPE_MAJOR_SCAN_FOLDERS = ["pending", "active"] as const;

/**
 * Collect live-path `*.xbrief.json` envelopes under xbrief/ for major check.
 * Existing lifecycle dirs that cannot be listed are returned as
 * `enumFailures` (directory relative paths) so the scan fails closed rather
 * than treating the tree as empty (#3243 review).
 */
function collectLiveXbriefEnvelopePaths(
  projectRoot: string,
  seams: CheckSeams,
): { readonly paths: readonly string[]; readonly enumFailures: readonly string[] } {
  const migratedRoot = join(projectRoot, MIGRATED_ARTIFACT_DIR);
  const paths: string[] = [];
  const enumFailures: string[] = [];
  const definitionPath = join(migratedRoot, `PROJECT-DEFINITION${MIGRATED_ARTIFACT_SUFFIX}`);
  // Existence must not require a successful read/stat — unreadable definitions
  // still enter the scan so the fail-closed unreadable branch can fire
  // (#3243 review: ENOENT = absent; EACCES/EPERM/other = include).
  const readdir = seams.readdir ?? readdirSync;
  const definitionPresence = probeFilePresence(definitionPath, seams);
  if (definitionPresence === "present" || definitionPresence === "unreadable") {
    paths.push(definitionPath);
  }
  for (const folder of ENVELOPE_MAJOR_SCAN_FOLDERS) {
    const dir = join(migratedRoot, folder);
    const dirPresence = probeDirectoryPresence(dir, seams);
    if (dirPresence === "absent") {
      // Clean absence (ENOENT / seam false) — greenfield-ok for that folder.
      continue;
    }
    if (dirPresence === "unreadable") {
      // Stat failed with non-ENOENT before readdir — fail closed (do not pretend empty).
      enumFailures.push(relative(projectRoot, dir).replace(/\\/g, "/"));
      continue;
    }
    let names: string[];
    try {
      names = readdir(dir);
    } catch {
      // Dir exists but cannot be listed — fail closed via synthetic scan entry
      // (directory path; no invented filenames).
      enumFailures.push(relative(projectRoot, dir).replace(/\\/g, "/"));
      continue;
    }
    for (const name of names) {
      if (name.endsWith(MIGRATED_ARTIFACT_SUFFIX)) {
        paths.push(join(dir, name));
      }
    }
  }
  return { paths, enumFailures };
}

/** One scanned project envelope and its schema distance vs the framework target. */
export interface XbriefEnvelopeScanEntry {
  readonly relativePath: string;
  readonly declaredVersion: string | null;
  readonly distance: XbriefSchemaDistance;
}

/**
 * Scan live project xbrief envelopes (PROJECT-DEFINITION + pending/active) for
 * schema distance vs the installed framework envelope major (#3243). Complements
 * #2971 PROJECT-DEFINITION-only probe; remediation aligns with migrate hybrid
 * rewrite (#3236).
 */
export function scanXbriefEnvelopeVersions(
  projectRoot: string,
  seams: CheckSeams = {},
  targetVersion: string = VBRIEF_VERSION,
): {
  readonly targetVersion: string;
  readonly entries: readonly XbriefEnvelopeScanEntry[];
  readonly worstDistance: XbriefSchemaDistance | null;
  readonly behindMajor: readonly XbriefEnvelopeScanEntry[];
} {
  const { paths, enumFailures } = collectLiveXbriefEnvelopePaths(projectRoot, seams);
  const entries: XbriefEnvelopeScanEntry[] = [];

  // Existing pending/active dirs that cannot be enumerated fail closed as
  // behind-major (null declared) — same class as unreadable files (#3243 review).
  for (const relativePath of enumFailures) {
    entries.push({
      relativePath,
      declaredVersion: null,
      distance: "behind-major",
    });
  }

  for (const filePath of paths) {
    const relativePath = relative(projectRoot, filePath).replace(/\\/g, "/");
    const text = readText(filePath, seams);
    // Unreadable / malformed live envelopes fail closed as behind-major (null
    // declared) so Doctor cannot skip to no-envelopes/pass (#3243 review).
    if (text === null) {
      entries.push({
        relativePath,
        declaredVersion: null,
        distance: "behind-major",
      });
      continue;
    }
    let declared: string | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        declared = readDeclaredArtifactVersion(parsed as Record<string, unknown>);
      } else {
        declared = null;
      }
    } catch {
      declared = null;
    }
    const distance = classifyXbriefSchemaDistance(declared, targetVersion);
    entries.push({
      relativePath,
      declaredVersion: declared,
      distance,
    });
  }

  const behindMajor = entries.filter((e) => e.distance === "behind-major");
  let worstDistance: XbriefSchemaDistance | null = null;
  if (behindMajor.length > 0) {
    worstDistance = "behind-major";
  } else if (entries.some((e) => e.distance === "behind-minor")) {
    worstDistance = "behind-minor";
  } else if (entries.length > 0) {
    worstDistance = "current";
  }

  return { targetVersion, entries, worstDistance, behindMajor };
}

/**
 * Fail closed when any scanned project xBRIEF envelope declares a major behind
 * the framework target (#3243 / epic #3237 Q5 Option 2). Behind-minor does not
 * fail this check. Remediation: `directive upgrade` (F-017; rewrites 0.5/0.6/0.7
 * including hybrid on already-xbrief trees — #3236). Distinct from
 * `stale-xbrief-schema-deposit` which routes schema-only drift to `directive update`.
 */
export function checkXbriefEnvelopeMajorVersion(
  projectRoot: string,
  seams: CheckSeams = {},
): CheckResult {
  const checkName = XBRIEF_ENVELOPE_MAJOR_CHECK;
  const targetVersion = VBRIEF_VERSION;

  const migratedRoot = join(projectRoot, MIGRATED_ARTIFACT_DIR);
  const legacyRoot = join(projectRoot, LEGACY_ARTIFACT_DIR);
  const hasMigrated = isDirectoryPath(migratedRoot, seams);
  const hasLegacy = isDirectoryPath(legacyRoot, seams);

  // Pure legacy vbrief/ trees need layout migrate first; skip rather than
  // false-positive on missing xbrief envelopes.
  if (hasLegacy && !hasMigrated) {
    return {
      name: checkName,
      status: "skip",
      detail: "Legacy-only layout (use layout migrate first); envelope major check skipped.",
      data: { reason: "legacy-only-layout", target_version: targetVersion },
    };
  }

  const scan = scanXbriefEnvelopeVersions(projectRoot, seams, targetVersion);
  if (scan.entries.length === 0) {
    return {
      name: checkName,
      status: "skip",
      detail: "No project xBRIEF envelopes scanned (greenfield or empty lifecycle).",
      data: {
        reason: "no-envelopes",
        target_version: targetVersion,
        scanned: 0,
      },
    };
  }

  // Fail closed for behind-major live envelopes (#3243 / #3236 / F-017):
  // - 0.5 / 0.6 / orphan 0.7 → migratable via `directive upgrade`
  // - null / pre-0.5 / unreadable / … → archive or hand-port (upgrade archives S5)
  // When both classes are present, report BOTH remediations in one fail so
  // migrate-only guidance cannot hide the non-migratable repair (#3243 review).
  const migratableBehindMajor = scan.behindMajor.filter((e) =>
    isMigratableEnvelopeVersion(e.declaredVersion),
  );
  const nonMigratableBehindMajor = scan.behindMajor.filter(
    (e) => !isMigratableEnvelopeVersion(e.declaredVersion),
  );

  if (migratableBehindMajor.length > 0 && nonMigratableBehindMajor.length > 0) {
    const migSample = migratableBehindMajor.slice(0, 3);
    const nonSample = nonMigratableBehindMajor.slice(0, 3);
    const migDeclared = [...new Set(migSample.map((e) => e.declaredVersion ?? "?"))].join(", ");
    const nonDeclared = [
      ...new Set(nonSample.map((e) => e.declaredVersion ?? "missing/unreadable")),
    ].join(", ");
    return {
      name: checkName,
      status: "fail",
      detail:
        `behind-major (mixed) -- framework ${targetVersion}: ` +
        `${migratableBehindMajor.length} migratable (${migDeclared}: ` +
        `${migSample.map((e) => e.relativePath).join(", ")}) and ` +
        `${nonMigratableBehindMajor.length} non-migratable (declared ${nonDeclared}: ` +
        `${nonSample.map((e) => e.relativePath).join(", ")}). ` +
        `Next: run \`${XBRIEF_ENVELOPE_MIGRATE_COMMAND}\` (migrates 0.5/0.6/0.7; archives unknowable).`,
      data: {
        status: "behind-major-mixed",
        target_version: targetVersion,
        migratable_count: migratableBehindMajor.length,
        non_migratable_count: nonMigratableBehindMajor.length,
        behind_major_count: scan.behindMajor.length,
        sample_paths: [
          ...migSample.map((e) => e.relativePath),
          ...nonSample.map((e) => e.relativePath),
        ],
        next_command: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
        suggestion: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
      },
    };
  }

  if (migratableBehindMajor.length > 0) {
    const sample = migratableBehindMajor.slice(0, 5);
    const samplePaths = sample.map((e) => e.relativePath).join(", ");
    const declaredSummary = [...new Set(sample.map((e) => e.declaredVersion ?? "?"))].join(", ");
    const more =
      migratableBehindMajor.length > sample.length
        ? ` (+${migratableBehindMajor.length - sample.length} more)`
        : "";
    return {
      name: checkName,
      status: "fail",
      detail:
        `behind-major -- declared ${declaredSummary}, framework ${targetVersion} ` +
        `(${migratableBehindMajor.length} artifact(s): ${samplePaths}${more}). ` +
        `Next action: run \`${XBRIEF_ENVELOPE_MIGRATE_COMMAND}\` to bump project JSON envelopes ` +
        `to xBRIEFInfo@${targetVersion} (layout rename alone is not enough; upgrade rewrites hybrid envelopes in place).`,
      data: {
        status: "behind-major",
        declared_versions: sample.map((e) => e.declaredVersion),
        target_version: targetVersion,
        behind_major_count: migratableBehindMajor.length,
        sample_paths: sample.map((e) => e.relativePath),
        next_command: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
        suggestion: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
      },
    };
  }

  if (nonMigratableBehindMajor.length > 0) {
    // Fail closed: upgrade archives unknowable S5; still call out hand review.
    const sample = nonMigratableBehindMajor.slice(0, 5);
    const declaredVersions = [
      ...new Set(sample.map((e) => e.declaredVersion ?? "missing/unreadable")),
    ].join(", ");
    const samplePaths = sample.map((e) => e.relativePath).join(", ");
    const more =
      nonMigratableBehindMajor.length > sample.length
        ? ` (+${nonMigratableBehindMajor.length - sample.length} more)`
        : "";
    return {
      name: checkName,
      status: "fail",
      detail:
        `behind-major (non-migratable) -- declared ${declaredVersions}, framework ${targetVersion} ` +
        `(${nonMigratableBehindMajor.length} artifact(s): ${samplePaths}${more}). ` +
        `Next actions: (1) run \`${XBRIEF_ENVELOPE_MIGRATE_COMMAND}\` (archives unknowable under xbrief/archive/); ` +
        `(2) if a path is unreadable, fix FS permissions then re-run doctor; ` +
        `(3) hand-port or replace invalid lifecycle artifacts after human confirm — ` +
        `do not only bump the version field.`,
      data: {
        status: "behind-major-non-migratable",
        declared_versions: sample.map((e) => e.declaredVersion),
        target_version: targetVersion,
        behind_major_count: nonMigratableBehindMajor.length,
        sample_paths: sample.map((e) => e.relativePath),
        next_command: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
        suggestion: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
      },
    };
  }

  // current or behind-minor: this check is major-only (#3243).
  const declaredSummary =
    scan.entries
      .map((e) => e.declaredVersion)
      .filter((v): v is string => typeof v === "string")
      .slice(0, 3)
      .join(", ") || targetVersion;
  return {
    name: checkName,
    status: "pass",
    detail:
      `current -- scanned ${scan.entries.length} envelope(s) at framework major ` +
      `(declared sample ${declaredSummary}; framework ${targetVersion})` +
      (scan.worstDistance === "behind-minor" ? "; behind-minor is non-failing for this check" : ""),
    data: {
      status: scan.worstDistance ?? "current",
      target_version: targetVersion,
      scanned: scan.entries.length,
      worst_distance: scan.worstDistance,
    },
  };
}

export function checkQuickStartResolves(
  projectRoot: string,
  installRoot: string | null,
  seams: CheckSeams = {},
): CheckResult {
  if (installRoot === null) {
    return {
      name: "quick-start-resolves",
      status: "skip",
      detail: "AGENTS.md does not declare an install root; cannot check QUICK-START.md resolution.",
    };
  }
  const qsPath = join(projectRoot, installRoot, "QUICK-START.md");
  const isFile = seams.isFile ?? ((p) => readText(p, seams) !== null);
  if (isFile(qsPath)) {
    return {
      name: "quick-start-resolves",
      status: "pass",
      detail: `Found QUICK-START.md at ${qsPath}.`,
      data: { path: qsPath, install_root: installRoot },
    };
  }
  return {
    name: "quick-start-resolves",
    status: "fail",
    detail:
      `QUICK-START.md not found at ${qsPath}. AGENTS.md claims the ` +
      `install root is '${installRoot}' but the file is missing. ` +
      recoveryLadderProse("agents-refresh"),
    data: {
      path: qsPath,
      install_root: installRoot,
      ...recoveryLadderFields("agents-refresh"),
      suggested_fix: RECOVERY_LADDER_AGENTS_REFRESH,
    },
  };
}

export function checkSkillPathsResolve(
  projectRoot: string,
  agentsMdText: string,
  seams: CheckSeams = {},
): CheckResult {
  const referenced = findSkillPathsInText(agentsMdText).sort();
  if (referenced.length === 0) {
    return {
      name: "skill-paths-resolve",
      status: "skip",
      detail: "AGENTS.md references no skill paths to verify.",
      data: { referenced: [] },
    };
  }
  const missing: string[] = [];
  const redirectStubs: string[] = [];
  const isFile = seams.isFile ?? ((p) => readText(p, seams) !== null);
  for (const rel of referenced) {
    const candidate = join(projectRoot, rel);
    if (!isFile(candidate)) {
      missing.push(rel);
      continue;
    }
    const text = readText(candidate, seams);
    if (text !== null && isDeprecationRedirectStub(text)) {
      redirectStubs.push(rel);
    }
  }
  if (missing.length === 0 && redirectStubs.length === 0) {
    return {
      name: "skill-paths-resolve",
      status: "pass",
      detail: `All ${referenced.length} skill path(s) resolve.`,
      data: { referenced },
    };
  }
  const parts: string[] = [];
  if (missing.length) {
    parts.push(`missing: ${JSON.stringify(missing)}`);
  }
  if (redirectStubs.length) {
    parts.push(`deprecation-redirect stubs: ${JSON.stringify(redirectStubs)}`);
  }
  return {
    name: "skill-paths-resolve",
    status: "fail",
    detail:
      `${missing.length} skill path(s) do not resolve; ${redirectStubs.length} stub redirect(s). ` +
      `${parts.join("; ")}. ` +
      recoveryLadderProse("agents-refresh"),
    data: {
      referenced,
      missing,
      redirect_stubs: redirectStubs,
      ...recoveryLadderFields("agents-refresh"),
      suggested_fix: RECOVERY_LADDER_AGENTS_REFRESH,
    },
  };
}

export function checkManifestAgreement(
  projectRoot: string,
  installRoot: string | null,
  seams: CheckSeams = {},
): CheckResult {
  // #6001 / D-022: an OVPR project (runtime pin in package.json, no .deft/core)
  // has one version authority, the pin (AC1.6). Leftover bare .deft-version
  // markers are old evidence, not a manifest: skip, read-only, no update advice.
  const pinRead = readRuntimePin(projectRoot, { isFile: seams.isFile, readText: seams.readText });
  if (pinRead.rawSpec !== null && !isDirectoryPath(join(projectRoot, ".deft", "core"), seams)) {
    const markerIsFile = seams.isFile ?? ((p: string) => readText(p, seams) !== null);
    const legacyMarkers = bareVersionMarkerTargets(projectRoot).filter((p) => markerIsFile(p));
    return {
      name: "manifest-agreement",
      status: "skip",
      detail:
        legacyMarkers.length > 0
          ? `OVPR project: the version authority is the package.json pin (AC1.6). Legacy marker(s) ${legacyMarkers.join(", ")} are not used and may be deleted.`
          : "OVPR project: the version authority is the package.json pin (AC1.6); no install manifest to reconcile.",
      data: {
        ovpr_pin: pinRead.rawSpec,
        legacy_markers: legacyMarkers,
      },
    };
  }
  const coreManifest = join(projectRoot, ".deft", "core", "VERSION");
  const legacyManifest = join(projectRoot, ".deft", "VERSION");
  const coreDualText = readText(coreManifest, seams);
  const legacyDualText = readText(legacyManifest, seams);
  if (coreDualText !== null && legacyDualText !== null) {
    const coreVer = manifestTagToVersion(parseManifest(coreDualText));
    const legacyVer = manifestTagToVersion(parseManifest(legacyDualText));
    if (coreVer !== legacyVer) {
      return {
        name: "manifest-agreement",
        status: "fail",
        detail: `Two install manifests disagree: .deft/core/VERSION (tag='${coreVer}') vs legacy .deft/VERSION (tag='${legacyVer}'). This is an older Directive layout -- run \`${XBRIEF_ENVELOPE_MIGRATE_COMMAND}\` to convert the project. See UPGRADING.md.`,
        data: {
          dual_manifest_drift: true,
          core_manifest_path: coreManifest,
          legacy_manifest_path: legacyManifest,
          core_version: coreVer,
          legacy_version: legacyVer,
          authoritative: "manifest",
          suggested_fix: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
        },
      };
    }
  }
  const isFile = seams.isFile ?? ((p) => readText(p, seams) !== null);
  const manifestPath = locateManifest(projectRoot, installRoot, isFile);
  const expectedManifestPath = manifestPath ?? manifestCandidatePaths(projectRoot, installRoot)[0];
  // Single list (#5245): xbrief/root/vbrief independently of resolveLifecycleRoot.
  const bareCandidates = bareVersionMarkerTargets(projectRoot);
  const presentMarkers = bareCandidates
    .filter((p) => isFile(p))
    .map((p) => ({ path: p, value: (readText(p, seams) ?? "").trim() }));
  const distinctValues = new Set(presentMarkers.map((m) => m.value).filter((v) => v.length > 0));
  let lifecycleResolved = false;
  try {
    resolveLifecycleRoot(projectRoot);
    lifecycleResolved = true;
  } catch {
    lifecycleResolved = false;
  }
  if (distinctValues.size > 1) {
    const listing = presentMarkers.map((m) => `${m.path}='${m.value}'`).join("; ");
    if (lifecycleResolved) {
      // Repairable: writer delete-repair clears non-canonical copies on next update.
      return {
        name: "manifest-agreement",
        status: "fail",
        detail: `Bare .deft-version markers disagree (${listing}). Run \`${XBRIEF_ENVELOPE_MIGRATE_COMMAND}\` to convert the project; it removes the leftover markers (#5245).`,
        data: {
          bare_marker_disagreement: true,
          bare_markers: presentMarkers,
          suggested_fix: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
        },
      };
    }
    // Prefer-A H1: unrepaired legacy (resolver throws) is skip with migrate hint — not pass/fail.
    return {
      name: "manifest-agreement",
      status: "skip",
      detail: `Bare .deft-version markers disagree (${listing}) and no inhabited xbrief/ layout is present. Run \`${XBRIEF_ENVELOPE_MIGRATE_COMMAND}\` to convert the project (#5245 Prefer-A H1).`,
      data: {
        bare_marker_disagreement: true,
        bare_markers: presentMarkers,
        suggested_fix: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
      },
    };
  }
  const barePath = presentMarkers[0]?.path ?? null;
  const bareText = barePath ? readText(barePath, seams) : null;
  const manifestText = manifestPath ? readText(manifestPath, seams) : null;
  if (manifestText === null && bareText === null) {
    return {
      name: "manifest-agreement",
      status: "skip",
      detail:
        "Neither YAML manifest nor bare .deft-version exists; nothing to reconcile (greenfield install).",
      data: {
        manifest_path: manifestPath,
        bare_path: barePath,
        bare_candidates: bareCandidates,
      },
    };
  }
  if (manifestText === null) {
    return {
      name: "manifest-agreement",
      status: "fail",
      detail: `Bare .deft-version exists at ${barePath} but YAML manifest is missing at ${expectedManifestPath}. This is an older Directive layout -- run \`${XBRIEF_ENVELOPE_MIGRATE_COMMAND}\` to convert the project. See UPGRADING.md.`,
      data: {
        manifest_path: manifestPath,
        expected_manifest_path: expectedManifestPath,
        bare_path: barePath,
        bare_value: bareText?.trim() ?? null,
        suggested_fix: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
      },
    };
  }
  if (bareText === null) {
    const manifest = parseManifest(manifestText);
    const derived = manifestTagToVersion(manifest);
    return {
      name: "manifest-agreement",
      status: "pass",
      detail: `YAML manifest at ${manifestPath} present; bare .deft-version absent (derived value: '${derived}' from manifest tag).`,
      data: {
        manifest_path: manifestPath,
        manifest,
        derived_version: derived,
      },
    };
  }
  const manifest = parseManifest(manifestText);
  const derived = manifestTagToVersion(manifest);
  const bareValue = bareText.trim();
  if (derived === null) {
    return {
      name: "manifest-agreement",
      status: "fail",
      detail: `YAML manifest at ${manifestPath} has no parseable tag/ref field; cannot reconcile with bare .deft-version.`,
      data: {
        manifest_path: manifestPath,
        bare_path: barePath,
        manifest,
        bare_value: bareValue,
      },
    };
  }
  if (derived === bareValue) {
    return {
      name: "manifest-agreement",
      status: "pass",
      detail: `YAML manifest (tag='${derived}') agrees with bare .deft-version ('${bareValue}').`,
      data: {
        manifest_path: manifestPath,
        bare_path: barePath,
        derived_version: derived,
        bare_value: bareValue,
      },
    };
  }
  return {
    name: "manifest-agreement",
    status: "fail",
    detail: `Drift detected: YAML manifest tag='${derived}' does NOT agree with bare .deft-version='${bareValue}'. This is an older Directive layout -- run \`${XBRIEF_ENVELOPE_MIGRATE_COMMAND}\` to convert the project. See UPGRADING.md.`,
    data: {
      manifest_path: manifestPath,
      bare_path: barePath,
      derived_version: derived,
      bare_value: bareValue,
      authoritative: "manifest",
      suggested_fix: XBRIEF_ENVELOPE_MIGRATE_COMMAND,
    },
  };
}

export function checkInstallPathConsistency(
  projectRoot: string,
  installRoot: string | null,
  seams: CheckSeams = {},
): CheckResult {
  let effectiveInstallRoot = installRoot;
  let fallbackInfoNote = "";
  let source = "AGENTS.md";
  const isDir = seams.isDir ?? (() => false);
  for (const manifestPath of manifestCandidatePaths(projectRoot, installRoot)) {
    const manifestText = readText(manifestPath, seams);
    if (manifestText === null) {
      continue;
    }
    const manifest = parseManifest(manifestText);
    const manifestInstallRoot = manifest.install_root;
    if (typeof manifestInstallRoot === "string" && manifestInstallRoot.trim()) {
      effectiveInstallRoot = manifestInstallRoot.trim();
      fallbackInfoNote = "";
      source = "manifest";
      break;
    }
    fallbackInfoNote = ` INFO: manifest at ${manifestPath} is missing install_root; fell back to the legacy AGENTS.md install-root parse.`;
    break;
  }
  if (effectiveInstallRoot === null) {
    return {
      name: "install-path-consistency",
      status: "skip",
      detail: `AGENTS.md does not declare an install root.${fallbackInfoNote}`,
      data: {
        claimed_install_root: installRoot,
        effective_install_root: effectiveInstallRoot,
        fallback_info_note: fallbackInfoNote || null,
      },
    };
  }
  const claimedDir = join(projectRoot, effectiveInstallRoot);
  if (!isDir(claimedDir)) {
    return {
      name: "install-path-consistency",
      status: "fail",
      detail:
        `Install root is recorded as '${effectiveInstallRoot}' (source: ${source}) but ${claimedDir} is not a directory. ` +
        recoveryLadderProse("agents-refresh") +
        " The YAML manifest (if present) is authoritative for the install-layout contract.",
      data: {
        claimed_install_root: installRoot,
        effective_install_root: effectiveInstallRoot,
        effective_install_root_source: source,
        claimed_dir: claimedDir,
        claimed_dir_exists: false,
        fallback_info_note: fallbackInfoNote || null,
        ...recoveryLadderFields("agents-refresh"),
        suggested_fix: RECOVERY_LADDER_AGENTS_REFRESH,
      },
    };
  }
  return {
    name: "install-path-consistency",
    status: "pass",
    detail:
      `Install root ('${effectiveInstallRoot}', source: ${source}) matches an existing directory at ${claimedDir}.` +
      fallbackInfoNote,
    data: {
      claimed_install_root: installRoot,
      effective_install_root: effectiveInstallRoot,
      effective_install_root_source: source,
      claimed_dir: claimedDir,
      fallback_info_note: fallbackInfoNote || null,
    },
  };
}

/**
 * #1912: signpost a legacy on-disk layout. Carries the STABLE UPGRADING.md URL
 * only -- no baked Go-installer version or literal upgrade command. Returns
 * `skip` for the canonical / greenfield layout (nothing to signpost).
 */
export function checkLegacyLayout(projectRoot: string, seams: CheckSeams = {}): CheckResult {
  const legacySeams: LegacyDetectSeams = {
    ...(seams.readText ? { readText: seams.readText } : {}),
    ...(seams.isFile ? { isFile: seams.isFile } : {}),
    ...(seams.isDir ? { isDir: seams.isDir } : {}),
  };
  const dualLayout = detectDualLayout(projectRoot, legacySeams);
  if (dualLayout !== null) {
    return {
      name: "legacy-layout",
      status: "fail",
      detail: dualLayoutSignpostLine(dualLayout),
      data: stampAdvisory({
        legacy_layout: true,
        legacy_layout_kind: dualLayout.kind,
        evidence: [...dualLayout.evidence],
        upgrading_doc_url: UPGRADING_DOC_URL,
        go_bridge_releases_url: GO_BRIDGE_RELEASES_URL,
      }),
    };
  }
  const detection = detectLegacyLayout(projectRoot, legacySeams);
  if (!detection.legacy) {
    return {
      name: "legacy-layout",
      status: "skip",
      detail: "No legacy Deft layout detected (canonical .deft/core/ or greenfield).",
      data: { legacy_layout: false },
    };
  }
  return {
    name: "legacy-layout",
    status: "fail",
    detail: legacyLayoutSignpostLine(detection),
    data: stampAdvisory({
      legacy_layout: true,
      legacy_layout_kind: detection.kind,
      evidence: [...detection.evidence],
      upgrading_doc_url: UPGRADING_DOC_URL,
      go_bridge_releases_url: GO_BRIDGE_RELEASES_URL,
    }),
  };
}

/**
 * #1997: signpost a canonical-vendored `.deft/core/` deposit that has not yet
 * been stamped npm-managed. Local-only (no network).
 */
export function checkCanonicalVendoredNpmSignpost(
  projectRoot: string,
  seams: CheckSeams = {},
): CheckResult {
  const readText = seams.readText ?? readTextSafe;
  const isFile = seams.isFile ?? ((p: string) => readText(p) !== null);
  const manifestPath = detectCanonicalVendoredManifest(projectRoot, isFile);
  if (manifestPath === null) {
    return {
      name: "canonical-vendored-npm-signpost",
      status: "skip",
      detail: "No canonical-vendored .deft/core/ deposit (nothing to signpost).",
      data: { canonical_vendored: false },
    };
  }
  const text = readText(manifestPath);
  if (text === null) {
    return {
      name: "canonical-vendored-npm-signpost",
      status: "skip",
      detail: "Canonical-vendored manifest unreadable.",
      data: { canonical_vendored: true },
    };
  }
  const manifest = parseInstallManifest(text);
  if (isNpmManaged(manifest)) {
    return {
      name: "canonical-vendored-npm-signpost",
      status: "skip",
      detail: "Deposit is already npm-managed (hybrid).",
      data: { canonical_vendored: true, npm_managed: true },
    };
  }
  return {
    name: "canonical-vendored-npm-signpost",
    status: "fail",
    detail: MIGRATE_COMPLETION_NUDGE,
    data: stampAdvisory({
      canonical_vendored: true,
      npm_managed: false,
      manifest_path: manifestPath,
      sentinel_key: NPM_MANAGED_SENTINEL_KEY,
      sentinel_value: NPM_MANAGED_SENTINEL_VALUE,
      upgrading_doc_url: UPGRADING_DOC_URL,
    }),
  };
}

/**
 * #2294: report whether the located install manifest can surface a version.
 * A legacy `deft-install` deposit made without a release pin writes empty
 * `tag`/`ref` and only a short `sha`, leaving the framework version silently
 * unreportable. Since the Go installer is a frozen legacy bridge (#1912) and
 * the Python/Go rails are retired (#1933/#2022/#2068), the fix is doctor-side:
 * turn the silent blank into a visible, actionable finding. Advisory only --
 * exit-code-exempt like `canonical-vendored-npm-signpost` -- because a sha-only
 * deposit is still a working install, just an unpinned one.
 */
export function checkManifestVersionReportable(
  projectRoot: string,
  installRoot: string | null,
  seams: CheckSeams = {},
): CheckResult {
  const isFile = seams.isFile ?? ((p) => readText(p, seams) !== null);
  const manifestPath = locateManifest(projectRoot, installRoot, isFile);
  if (manifestPath === null) {
    return {
      name: "manifest-version-reportable",
      status: "skip",
      detail: "No install manifest found; no framework version to report.",
      data: { manifest_path: null },
    };
  }
  const text = readText(manifestPath, seams);
  if (text === null) {
    return {
      name: "manifest-version-reportable",
      status: "skip",
      detail: `Install manifest at ${manifestPath} is unreadable.`,
      data: { manifest_path: manifestPath },
    };
  }
  const manifest = parseInstallManifest(text);
  const reportable = manifestReportableVersion(manifest);
  if (reportable.version !== null) {
    return {
      name: "manifest-version-reportable",
      status: "pass",
      detail: `Framework version resolves to ${reportable.version} (from manifest ${reportable.source}) at ${manifestPath}.`,
      data: {
        manifest_path: manifestPath,
        version: reportable.version,
        source: reportable.source,
      },
    };
  }
  if (reportable.sha !== null) {
    const shortSha = reportable.sha.slice(0, 8);
    return {
      name: "manifest-version-reportable",
      status: "fail",
      detail:
        `Install manifest at ${manifestPath} carries no semver tag/ref (sha ${shortSha} only), ` +
        "so the framework version is unreportable. This happens on legacy `deft-install` deposits " +
        `made without a release pin (#2294). Run \`${CANONICAL_UPGRADE_COMMAND}\` then \`directive update\` ` +
        `to obtain a pinned npm-managed manifest. See ${UPGRADING_DOC_URL}.`,
      data: stampAdvisory({
        manifest_path: manifestPath,
        version: null,
        source: reportable.source,
        sha: reportable.sha,
        upgrade_command: CANONICAL_UPGRADE_COMMAND,
        upgrading_doc_url: UPGRADING_DOC_URL,
      }),
    };
  }
  return {
    name: "manifest-version-reportable",
    status: "skip",
    detail: `Install manifest at ${manifestPath} has neither a semver tag/ref nor a sha; no provenance to report.`,
    data: { manifest_path: manifestPath, version: null, sha: null, source: reportable.source },
  };
}

/**
 * Collect the normalised (inline-comment-stripped) gitignore patterns from a
 * `.gitignore` file text. Uses the shared `stripGitignoreInlineComment` helper
 * so coverage checks stay consistent with `ensureInitGitignoreLines`.
 */
function collectGitignorePresent(text: string): Set<string> {
  const present = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = stripGitignoreInlineComment(raw);
    if (line) present.add(line);
  }
  return present;
}

function gitignoreLineIsCovered(present: ReadonlySet<string>, line: string): boolean {
  return present.has(line);
}

/** Relative path to the deposited v0.6 schema file superseded by xbrief-core-0.8.schema.json. */
export const STALE_VBRIEF_CORE_SCHEMA_REL = join(
  MIGRATED_ARTIFACT_DIR,
  "schemas",
  "vbrief-core.schema.json",
);

const MIGRATED_XBRIEF_LAYOUT_STATES = new Set<XbriefConvergenceState>([
  "xbrief-only",
  "xbrief-marker",
]);

/**
 * #2368: on an already-migrated xbrief/ layout, a stale deposited
 * `xbrief/schemas/vbrief-core.schema.json` (vBRIEFInfo v0.6) must NOT route
 * operators to lifecycle migrate — refresh deposited schemas via
 * `directive update` instead. Advisory only (exit-exempt).
 */
export function checkStaleXbriefSchemaDeposit(
  projectRoot: string,
  seams: CheckSeams = {},
): CheckResult {
  const checkName = "stale-xbrief-schema-deposit";
  const convergence = detectXbriefConvergence(projectRoot);
  if (!MIGRATED_XBRIEF_LAYOUT_STATES.has(convergence.state)) {
    return {
      name: checkName,
      status: "skip",
      detail:
        "Project is not on a fully migrated xbrief/ layout; stale schema deposit check does not apply.",
      data: { convergence_state: convergence.state },
    };
  }

  const schemaPath = join(projectRoot, STALE_VBRIEF_CORE_SCHEMA_REL);
  const isFile = seams.isFile ?? ((p) => readText(p, seams) !== null);
  if (!isFile(schemaPath)) {
    return {
      name: checkName,
      status: "skip",
      detail: `No deposited schema at ${STALE_VBRIEF_CORE_SCHEMA_REL}.`,
      data: { schema_path: schemaPath },
    };
  }

  const text = readText(schemaPath, seams);
  if (text === null) {
    return {
      name: checkName,
      status: "skip",
      detail: `Deposited schema at ${STALE_VBRIEF_CORE_SCHEMA_REL} is unreadable.`,
      data: { schema_path: schemaPath },
    };
  }

  if (!text.includes(`"${LEGACY_INFO_ROOT_KEY}"`)) {
    return {
      name: checkName,
      status: "pass",
      detail: `Deposited schema at ${STALE_VBRIEF_CORE_SCHEMA_REL} is current (no ${LEGACY_INFO_ROOT_KEY} root key).`,
      data: { schema_path: schemaPath },
    };
  }

  return {
    name: checkName,
    status: "fail",
    detail:
      `Stale deposited schema at ${STALE_VBRIEF_CORE_SCHEMA_REL} still carries the legacy ${LEGACY_INFO_ROOT_KEY} root key on an already-migrated xbrief/ layout. ` +
      "Run `directive update` to refresh deposited schema files — not lifecycle migrate (no vbrief/ tree remains to convert).",
    data: stampAdvisory({
      schema_path: schemaPath,
      convergence_state: convergence.state,
      suggested_fix: "directive update",
    }),
  };
}

const TS7_SIDE_BY_SIDE_CHECK = "typescript-7-side-by-side";

function depKeyIsTypescriptEslint(key: string): boolean {
  return key === "typescript-eslint" || key.startsWith("@typescript-eslint/");
}

function depKeysIncludeTypescriptEslint(keys: readonly string[]): boolean {
  return keys.some(depKeyIsTypescriptEslint);
}

function depKeysIncludeEslint(keys: readonly string[]): boolean {
  return keys.includes("eslint");
}

function typescriptValueIs7Bound(value: string): boolean {
  const v = value.trim();
  if (!v || v.includes("@typescript/typescript6")) {
    return false;
  }
  if (/npm:typescript@(?:[\^~>=<]*|\d*)7/i.test(v)) {
    return true;
  }
  if (/^[\^~>=<]*7(?:\.\d|$)/.test(v)) {
    return true;
  }
  if (/^7\.\d/.test(v)) {
    return true;
  }
  return false;
}

function resolveTypescriptDepValue(
  deps: Record<string, string>,
  devDeps: Record<string, string>,
): string | null {
  if (typeof devDeps.typescript === "string") {
    return devDeps.typescript;
  }
  if (typeof deps.typescript === "string") {
    return deps.typescript;
  }
  return null;
}

/**
 * #2591: advisory hint when a TypeScript project pins bare `typescript@7` alongside
 * typescript-eslint without the `@typescript/typescript6` alias. Exit-exempt (like
 * gitignore-coverage) — adoption guidance, not a broken install.
 */
export function checkTypescript7SideBySide(
  projectRoot: string,
  seams: CheckSeams = {},
): CheckResult {
  const packageJsonPath = join(projectRoot, "package.json");
  const text = readText(packageJsonPath, seams);

  if (text === null) {
    return {
      name: TS7_SIDE_BY_SIDE_CHECK,
      status: "skip",
      detail: "package.json not found; nothing to inspect for TypeScript side-by-side layout.",
      data: { package_json_path: packageJsonPath },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      name: TS7_SIDE_BY_SIDE_CHECK,
      status: "skip",
      detail: "package.json is unreadable; skipping TypeScript side-by-side check.",
      data: { package_json_path: packageJsonPath },
    };
  }

  if (typeof parsed !== "object" || parsed === null) {
    return {
      name: TS7_SIDE_BY_SIDE_CHECK,
      status: "skip",
      detail: "package.json has no dependency sections; skipping TypeScript side-by-side check.",
      data: { package_json_path: packageJsonPath },
    };
  }

  const record = parsed as Record<string, unknown>;
  const deps =
    typeof record.dependencies === "object" && record.dependencies !== null
      ? (record.dependencies as Record<string, string>)
      : {};
  const devDeps =
    typeof record.devDependencies === "object" && record.devDependencies !== null
      ? (record.devDependencies as Record<string, string>)
      : {};
  const depKeys = [...Object.keys(deps), ...Object.keys(devDeps)];

  if (depKeys.length === 0) {
    return {
      name: TS7_SIDE_BY_SIDE_CHECK,
      status: "skip",
      detail: "package.json has no dependency sections; skipping TypeScript side-by-side check.",
      data: { package_json_path: packageJsonPath },
    };
  }

  if (!depKeysIncludeTypescriptEslint(depKeys)) {
    return {
      name: TS7_SIDE_BY_SIDE_CHECK,
      status: "pass",
      detail:
        "No typescript-eslint packages declared; TypeScript 7 side-by-side alias not required.",
      data: { package_json_path: packageJsonPath },
    };
  }

  if (!depKeysIncludeEslint(depKeys)) {
    return {
      name: TS7_SIDE_BY_SIDE_CHECK,
      status: "pass",
      detail: "eslint is not declared; TypeScript 7 side-by-side alias not required.",
      data: { package_json_path: packageJsonPath },
    };
  }

  const typescriptValue = resolveTypescriptDepValue(deps, devDeps);
  if (typescriptValue === null) {
    return {
      name: TS7_SIDE_BY_SIDE_CHECK,
      status: "pass",
      detail: "No typescript dependency declared; TypeScript 7 side-by-side alias not required.",
      data: { package_json_path: packageJsonPath },
    };
  }

  if (!typescriptValueIs7Bound(typescriptValue)) {
    return {
      name: TS7_SIDE_BY_SIDE_CHECK,
      status: "pass",
      detail:
        "typescript is not pinned to 7.x (or uses the @typescript/typescript6 alias); side-by-side layout not required.",
      data: {
        package_json_path: packageJsonPath,
        typescript: typescriptValue,
      },
    };
  }

  return {
    name: TS7_SIDE_BY_SIDE_CHECK,
    status: "fail",
    detail:
      "typescript resolves to 7.x without the @typescript/typescript6 alias while typescript-eslint and eslint are present. " +
      "Until TS 7.1, use the side-by-side alias pattern in languages/typescript.md § TypeScript 7 side-by-side (pre-7.1) " +
      "(Cartograph #111: keep typescript on npm:@typescript/typescript6 and install TS 7 under @typescript/native).",
    data: stampAdvisory({
      package_json_path: packageJsonPath,
      typescript: typescriptValue,
      suggested_fix: "languages/typescript.md#typescript-7-side-by-side-pre-71",
    }),
  };
}

/** Remedy for a missing Directive `.gitignore` line: setup owns these lines (AC8.5 / AC9.7). */
export const GITIGNORE_REPAIR_FIX = "directive install --repair" as const;

/** Remedy on an old-layout project (no runtime pin): the conversion (AC9.7). */
const GITIGNORE_OLD_LAYOUT_FIX = "directive upgrade" as const;

function gitignoreNodeModulesCovered(present: ReadonlySet<string>): boolean {
  return ["node_modules/", "node_modules", "/node_modules/", "/node_modules"].some((v) =>
    present.has(v),
  );
}

/**
 * #2206 / #5967 item 2 / #6618: check that the consumer `.gitignore` carries
 * Directive's entries. Advisory (exit-exempt): a missing entry is an adoption
 * risk, not a broken install. Read-only; never edits `.gitignore`.
 *
 * With a runtime pin, the required set is the AC8.5 list that setup writes
 * (`DIRECTIVE_GITIGNORE_LINES`); its remedy is `directive install --repair`.
 * Other lines from the old installer's baseline are listed as information.
 * Old-layout projects (no runtime pin) keep the old baseline, remedy
 * `directive upgrade`.
 */
export function checkGitignoreCoverage(projectRoot: string, seams: CheckSeams = {}): CheckResult {
  const gitignorePath = join(projectRoot, ".gitignore");
  const text = readText(gitignorePath, seams);
  const runtimePinned = readRuntimePin(projectRoot).rawSpec !== null;
  const fix = runtimePinned ? GITIGNORE_REPAIR_FIX : GITIGNORE_OLD_LAYOUT_FIX;

  if (text === null) {
    return {
      name: "gitignore-coverage",
      status: "skip",
      detail: `.gitignore not found; run \`${fix}\` to create it.`,
      data: { gitignore_path: gitignorePath, missing: [] },
    };
  }

  const present = collectGitignorePresent(text);
  const required: readonly string[] = runtimePinned
    ? DIRECTIVE_GITIGNORE_LINES
    : CANONICAL_GITIGNORE_BASELINE;
  // #6795: the `.deft/*` block is order-sensitive. A block line present only
  // before `.deft/*` (or before its `!` line) does not apply, so it counts as
  // missing until it is re-added in order.
  const orderedLines = text
    .split("\n")
    .map((raw) => stripGitignoreInlineComment(raw))
    .filter((line) => line.length > 0);
  const block = runtimePinned ? directiveGitignoreOrderedBlock() : [];
  const outOfOrder = new Set(block.slice(gitignoreOrderedPrefixLength(orderedLines, block)));
  const missing: string[] = [];
  for (const line of required) {
    if (line === "node_modules/" && gitignoreNodeModulesCovered(present)) continue;
    if (!gitignoreLineIsCovered(present, line) || outOfOrder.has(line)) {
      missing.push(line);
    }
  }
  // A bare `.deft/` ignores the folder itself; git cannot re-include files under
  // an ignored folder, so the `!` lines cannot apply while it is present.
  const wholeFolderIgnored =
    runtimePinned && [".deft/", ".deft", "/.deft/", "/.deft"].some((v) => present.has(v));
  // Information only (runtime pin): old-baseline lines setup does not own.
  // `.deft/*` already covers the old baseline's `.deft/` runtime paths.
  const optional: string[] = [];
  if (runtimePinned) {
    const requiredSet = new Set<string>(required);
    const deftBlockActive = present.has(DIRECTIVE_GITIGNORE_DEFT_BLOCK_START);
    for (const line of CANONICAL_GITIGNORE_BASELINE) {
      if (requiredSet.has(line) || gitignoreLineIsCovered(present, line)) continue;
      if (deftBlockActive && line.startsWith(".deft/")) continue;
      optional.push(line);
    }
  }
  const wholeFolderNote = wholeFolderIgnored
    ? " `.deft/` in .gitignore ignores the whole folder, so the `!.deft/...` lines cannot keep " +
      "committed records trackable; replace it with Directive's `.deft/*` block."
    : "";
  const optionalNote =
    optional.length > 0
      ? ` Information: other local files you may want to ignore: ${optional.join(", ")}. ` +
        "Add these to .gitignore if you don't want to see them in `git status`."
      : "";

  if (missing.length === 0 && !wholeFolderIgnored) {
    return {
      name: "gitignore-coverage",
      status: "pass",
      detail: `All Directive .gitignore entries are present.${optionalNote}`,
      data: { gitignore_path: gitignorePath, missing: [], optional },
    };
  }

  const missingNote =
    missing.length > 0
      ? `Directive .gitignore entries missing or out of order: ${missing.join(", ")}. ` +
        `Run \`${fix}\` to add them.`
      : "Directive .gitignore entries are present.";
  return {
    name: "gitignore-coverage",
    status: "fail",
    detail: `${missingNote}${wholeFolderNote}${optionalNote}`,
    data: stampAdvisory({
      gitignore_path: gitignorePath,
      missing,
      optional,
      suggested_fix: fix,
      whole_deft_folder_ignored: wholeFolderIgnored,
    }),
  };
}

/** #6271: doctor check name for a tracked pre-PR HMAC secret. */
export const PRE_PR_SECRET_TRACKED_CHECK = "pre-pr-secret-tracked" as const;

/** #6271: repo-relative (posix) path of the pre-PR store HMAC secret. */
export const PRE_PR_HMAC_SECRET_REL = `.deft/${PRE_PR_PRIVATE_STORE_DIR}/${PRE_PR_STORE_MAC_SECRET_NAME}`;

/** Read-only index probe. Runs `git ls-files` only; never changes the index. */
function defaultIsPathTracked(projectRoot: string, rel: string): boolean | null {
  try {
    const out = execFileSync("git", ["ls-files", "--", rel], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim().length > 0;
  } catch {
    return null;
  }
}

/**
 * #6271: warn when the pre-PR store HMAC secret is tracked in git. Anyone with
 * the repository can then forge pre-PR execution records. Advisory: names the
 * fix (untrack, then rotate) and never untracks the file itself.
 */
export function checkPrePrSecretTracked(projectRoot: string, seams: CheckSeams = {}): CheckResult {
  const probe = seams.isPathTracked ?? defaultIsPathTracked;
  const tracked = probe(projectRoot, PRE_PR_HMAC_SECRET_REL);
  if (tracked === null) {
    return {
      name: PRE_PR_SECRET_TRACKED_CHECK,
      status: "skip",
      detail: "git index not readable; pre-PR HMAC secret tracking not checked.",
      data: { secret_path: PRE_PR_HMAC_SECRET_REL },
    };
  }
  if (!tracked) {
    return {
      name: PRE_PR_SECRET_TRACKED_CHECK,
      status: "pass",
      detail: "Pre-PR HMAC secret is not tracked in git.",
      data: { secret_path: PRE_PR_HMAC_SECRET_REL, tracked: false },
    };
  }
  const untrack = `git rm --cached -- ${PRE_PR_HMAC_SECRET_REL}`;
  const rotate = `delete ${PRE_PR_HMAC_SECRET_REL}; the next pre-PR run creates a new secret`;
  return {
    name: PRE_PR_SECRET_TRACKED_CHECK,
    status: "fail",
    detail:
      `The pre-PR HMAC secret ${PRE_PR_HMAC_SECRET_REL} is tracked in git. ` +
      "Anyone with the repository can forge pre-PR execution records. " +
      "Doctor does not untrack it. Fix: run `directive install --repair` to add the missing " +
      ".gitignore entries, " +
      `untrack the secret with \`${untrack}\` and commit, ` +
      `then rotate it (${rotate}) and re-run pre-PR.`,
    data: stampAdvisory({
      secret_path: PRE_PR_HMAC_SECRET_REL,
      tracked: true,
      untrack_command: untrack,
      rotate,
      suggested_fix: untrack,
    }),
  };
}

/**
 * Fail closed when completed/ plan.status disagrees with the folder (#3242 AC1 / epic #3237 Q4).
 * Open plan.items under completed/ are reported by `checkCompletedOpenItems` (exit-exempt
 * until historical corpora are backfilled; scope:complete enforces items hard).
 */
export function checkCompletedLifecycleConsistency(projectRoot: string): CheckResult {
  const checkName = "completed-lifecycle-consistency";
  const result = scanCompletedLifecycleConsistency(projectRoot);
  // Hard fail: folder/status drift and unreadable completed artifacts (not open items).
  const hardFindings = result.findings.filter(
    (f) => f.kind === "status_mismatch" || f.kind === "unreadable",
  );
  if (hardFindings.length === 0) {
    return {
      name: checkName,
      status: "pass",
      detail:
        "Completed folder/status consistency OK (#3242): no plan.status drift under completed/",
      data: {
        finding_count: 0,
        open_items_deferred_to: "completed-open-items",
      },
    };
  }
  const message =
    `Completed lifecycle folder/status consistency failed (#3242). ` +
    `${hardFindings.length} finding(s):\n` +
    hardFindings.map((f) => `  - ${f.detail}`).join("\n") +
    `\nRule: completed/ requires plan.status in [completed|failed]; artifacts must be readable.`;
  return {
    name: checkName,
    status: "fail",
    detail: message,
    data: {
      finding_count: hardFindings.length,
      findings: hardFindings.map((f) => ({
        rel_path: f.relPath,
        plan_status: f.planStatus,
        kind: f.kind,
        detail: f.detail,
      })),
    },
  };
}

/**
 * Surface non-terminal plan.items under completed/ (#3242). Exit-exempt so
 * historical pre-#2862 corpora do not red-light doctor; scope:complete fails closed.
 */
export function checkCompletedOpenItems(projectRoot: string): CheckResult {
  const checkName = "completed-open-items";
  const result = scanCompletedLifecycleConsistency(projectRoot);
  const openFindings = result.findings.filter((f) => f.kind === "open_items");
  if (openFindings.length === 0) {
    return {
      name: checkName,
      status: "pass",
      detail:
        "Completed open-items consistency OK (#3242): no non-terminal plan.items under completed/",
      data: { finding_count: 0 },
    };
  }
  const message =
    `Completed lifecycle open plan.items (#3242, advisory). ` +
    `${openFindings.length} artifact(s) under completed/ still list non-terminal items:\n` +
    openFindings.map((f) => `  - ${f.detail}`).join("\n") +
    `\nscope:complete fails closed on this class; historical corpus is advisory until backfill.`;
  return {
    name: checkName,
    status: "fail",
    detail: message,
    data: {
      finding_count: openFindings.length,
      advisory: true,
      findings: openFindings.map((f) => ({
        rel_path: f.relPath,
        plan_status: f.planStatus,
        kind: f.kind,
        detail: f.detail,
      })),
    },
  };
}

/**
 * Surface completed/ artifacts that never passed runTransition (#3679).
 * Exit-exempt so historical corpora do not red-light doctor; the change-set
 * verify (`verify:completed-write-guard`) fails closed on new adds.
 */
export function checkCompletedUnguardedWrite(projectRoot: string): CheckResult {
  const checkName = "completed-unguarded-write";
  const result = scanCompletedWriteCorpus(projectRoot);
  if (result.findings.length === 0) {
    return {
      name: checkName,
      status: "pass",
      detail:
        "Completed write-guard OK (#3679): no completed/ artifacts lack a runTransition write",
      data: { finding_count: 0, scanned: result.scanned },
    };
  }
  const message =
    `Completed unguarded writes (#3679, advisory). ` +
    `${result.findings.length} artifact(s) under completed/ have no runTransition write:\n` +
    result.findings.map((f) => `  - ${f.detail}`).join("\n") +
    `\nNew adds fail closed via verify:completed-write-guard; historical corpus is advisory.`;
  return {
    name: checkName,
    status: "fail",
    detail: message,
    data: {
      finding_count: result.findings.length,
      advisory: true,
      findings: result.findings.map((f) => ({ rel_path: f.relPath, detail: f.detail })),
    },
  };
}

/**
 * Surface invalid coverageDebt + checkResume typed blocks (#3314).
 * Absent / default / valid typed values pass. Invalid blocks skip (advisory,
 * fail-closed resolution). Doctor no longer reports "undecided".
 */
export function checkCoverageCheckResumePolicy(projectRoot: string): CheckResult {
  const debt = resolveCoverageDebt(projectRoot);
  const resume = resolveCheckResume(projectRoot);
  if (debt.source === "default-on-error" || resume.source === "default-on-error") {
    return {
      name: "coverage-check-resume-policy",
      status: "skip",
      detail:
        "advisory: coverageDebt and/or checkResume block is invalid; " +
        "resolution is fail-closed (mode off, localStamp off). " +
        `coverageDebt.error=${JSON.stringify(debt.error)}; ` +
        `checkResume.error=${JSON.stringify(resume.error)}. ` +
        "Fix the typed block in PROJECT-DEFINITION.",
      data: {
        coverageDebt: { mode: debt.mode, source: debt.source, error: debt.error },
        checkResume: { localStamp: resume.localStamp, source: resume.source, error: resume.error },
        advisory: true,
        invalid: true,
      },
    };
  }
  return {
    name: "coverage-check-resume-policy",
    status: "pass",
    detail: `coverageDebt.mode=${debt.mode}; checkResume.localStamp=${resume.localStamp}.`,
    data: {
      coverageDebt: { mode: debt.mode, autoFile: debt.autoFile, source: debt.source },
      checkResume: { localStamp: resume.localStamp, source: resume.source },
    },
  };
}

/**
 * Orientation: report whether a bot reviewer is declared or locally configured
 * (#3630). Advisory pass — absence is a valid consumer layout, not a doctor fail.
 * PR-time probe of check-runs still decides the wait terminal.
 */
export function checkReviewerPresence(projectRoot: string, seams: CheckSeams = {}): CheckResult {
  const isFile = seams.isFile ?? ((p) => readText(p, seams) !== null);
  const configPresent = reviewerConfigPresent(projectRoot, isFile);
  const policy = resolveReviewers(projectRoot);
  const expectation = evaluateReviewerExpectation({
    policyReviewers: policy.reviewers,
    reviewCommentPresent: false,
    botReviewCheckPresent: false,
    reviewerConfigPresent: configPresent,
    checkRunsUnknown: true,
  });
  const name = "reviewer-presence";
  if (policy.source === "typed" && policy.reviewers !== null && policy.reviewers.length === 0) {
    return {
      name,
      status: "pass",
      detail:
        "Reviewer: none (explicit plan.policy.review.reviewers: []). " +
        `Handback ${REVIEW_CYCLE_NO_REVIEWER_HANDBACK}. ` +
        "Route to deft-directive-pre-pr; #769 does not cover empty registry.",
      data: stampAdvisory({
        state: expectation.state,
        source: "policy",
        handback: REVIEW_CYCLE_NO_REVIEWER_HANDBACK,
      }),
    };
  }
  // Blank-only / invalid reviewers must surface the resolve error (#5165 P2).
  if (policy.source === "invalid") {
    return {
      name,
      status: "fail",
      detail:
        `Reviewer: invalid plan.policy.review.reviewers (${policy.error ?? "invalid"}). ` +
        "Use [] for explicit zero or name a reviewer; blank-only entries are not zero.",
      data: stampAdvisory({
        state: "probe",
        source: "invalid",
        error: policy.error,
      }),
    };
  }
  if (policy.reviewers !== null && policy.reviewers.length > 0) {
    return {
      name,
      status: "pass",
      detail: `Reviewer: declared (${policy.reviewers.join(", ")}).`,
      data: stampAdvisory({ state: "expected", source: "policy", reviewers: policy.reviewers }),
    };
  }
  if (configPresent) {
    return {
      name,
      status: "pass",
      detail: "Reviewer: local greptile.json / .greptile/config.json present.",
      data: stampAdvisory({ state: "expected", source: "config" }),
    };
  }
  return {
    name,
    status: "pass",
    detail:
      "Reviewer: none detected locally (policy unset; no greptile.json). " +
      "PR-time pr:watch / pr:merge-ready probe check-runs and comments; " +
      "empty observation never CLEAN (#3630). Preflight must not only check " +
      "Greptile settings that presuppose an installed app.",
    data: stampAdvisory({ state: "probe", source: "unset" }),
  };
}

/**
 * #7347 agy activation gate, read-only. When agy hooks are enabled by policy but the
 * one activation gate (#7378) does not admit the committed verdict, activation is
 * halted: nothing is deposited, and this check fails with the leftover route.
 */
export function checkAgyActivation(projectRoot: string): CheckResult {
  const name = "agy-activation";
  if (!isHostHookDepositEnabled("agy", loadHostHooksPolicyFromProject(projectRoot))) {
    return {
      name,
      status: "pass",
      detail: "plan.policy.hostHooks.agy is false; agy activation not applicable.",
      data: { applicable: false },
    };
  }
  if (agyDepositAdmitted()) {
    return {
      name,
      status: "pass",
      detail: "The committed agy admission verdict admits activation.",
      data: { applicable: true, admitted: true },
    };
  }
  return {
    name,
    status: "fail",
    detail: AGY_ACTIVATION_HALT_DETAIL,
    data: { applicable: true, admitted: false },
  };
}

/**
 * #7772 Pi hook registration row (OVPR AC8.8 / AC9.10 strictly read-only, zero writes).
 * Reports trust as `manual-review-required` and interception as `not-directly-verified`.
 */
export function checkPiHookRegistration(projectRoot: string, seams: CheckSeams = {}): CheckResult {
  const name = "pi-hook-registration";
  const trust = "manual-review-required" as const;
  const interception = "not-directly-verified" as const;
  if (!isHostHookDepositEnabled("pi", loadHostHooksPolicyFromProject(projectRoot))) {
    return {
      name,
      status: "pass",
      detail:
        "plan.policy.hostHooks.pi is false; Pi hook registration not applicable " +
        `(trust=${trust}, interception=${interception}).`,
      data: { applicable: false, trust, interception, admitted: isPiDepositAdmitted() },
    };
  }
  if (!isPiDepositAdmitted()) {
    return {
      name,
      status: "fail",
      detail: `${PI_ACTIVATION_HALT_DETAIL} (trust=${trust}, interception=${interception})`,
      data: { applicable: true, admitted: false, trust, interception },
    };
  }
  const extRel = PI_HOOK_PATH;
  const outerRel = hostHookOuterRelPath("pi");
  const extText = readText(join(projectRoot, extRel), seams);
  const outerText = readText(join(projectRoot, outerRel), seams);
  if (extText === null || outerText === null) {
    return {
      name,
      status: "fail",
      detail:
        `Pi hook deposit missing (${extText === null ? extRel : outerRel}); ` +
        `trust=${trust}, interception=${interception}. Recovery: run \`directive install --repair\`.`,
      data: {
        advisory: true,
        applicable: true,
        admitted: true,
        deposited: false,
        trust,
        interception,
      },
    };
  }
  const expected = piExtensionSpawnerSource().replace(/\r\n/g, "\n");
  if (extText.replace(/\r\n/g, "\n") !== expected) {
    return {
      name,
      status: "fail",
      detail:
        `Pi extension spawner ${extRel} has drifted; ` +
        `trust=${trust}, interception=${interception}. Recovery: run \`directive install --repair\`.`,
      data: {
        advisory: true,
        applicable: true,
        admitted: true,
        deposited: true,
        drifted: true,
        trust,
        interception,
      },
    };
  }
  return {
    name,
    status: "pass",
    detail:
      `Pi hook deposit (${extRel} + ${outerRel}) is current; ` +
      `trust=${trust}, interception=${interception}.`,
    data: {
      applicable: true,
      admitted: true,
      deposited: true,
      drifted: false,
      trust,
      interception,
    },
  };
}

/**
 * #7378 agy hook ordering, read-only. When `.agents/hooks.json` carries Directive's
 * entry, report every foreign `PreToolUse` hook that runs at or after it (the same
 * predicate the per-call outer path uses). Doctor never edits the file.
 */
export function checkAgyHookOrder(projectRoot: string, seams: CheckSeams = {}): CheckResult {
  const name = "agy-hook-order";
  const text = readText(join(projectRoot, AGY_HOOKS_JSON_REL), seams);
  const findings = text === null ? [] : agyHookOrderFindings(text);
  const unparseable = findings.some((finding) => finding.kind === "unparseable-config");
  // An unreadable file counts only when it names Directive's entry; another tool's
  // file at this path is not Directive's to report.
  if (
    text === null ||
    !(unparseable ? text.includes(AGY_DIRECTIVE_HOOK_NAME) : agyConfigHasDirectiveEntry(text))
  ) {
    return {
      name,
      status: "pass",
      detail: "No Directive agy hook entry in .agents/hooks.json; ordering not applicable.",
      data: { applicable: false },
    };
  }
  // Applicable: read every hook file agy merges (workspace, workspace plugins, user
  // scope, user plugins), the same set the per-call outer path reads.
  const all = collectAgyHookOrderFindings([projectRoot], seams.homeDir ?? homedir(), {
    readText: (path) => {
      const read = readText(path, seams);
      if (read !== null) return read;
      if (seams.readText !== undefined || !existsSync(path)) return null;
      return { unreadable: true };
    },
    listDirs: (path) => {
      if (seams.readdir !== undefined) {
        try {
          return seams.readdir(path);
        } catch {
          return [];
        }
      }
      if (!existsSync(path)) return [];
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    },
  });
  if (all.length === 0) {
    return {
      name,
      status: "pass",
      detail: `No foreign PreToolUse hook runs at or after ${AGY_DIRECTIVE_HOOK_NAME}.`,
      data: { applicable: true, findings: [] },
    };
  }
  return {
    name,
    status: "fail",
    detail: formatAgyHookOrderDenial(all),
    data: { applicable: true, findings: all.map((finding) => ({ ...finding })) },
  };
}

/**
 * #1617 WSL root-runtime ownership advisory. Native Windows/macOS skip.
 * Failures stay advisory so doctor/fix remain reachable under mismatch.
 */
export function checkWslOwnershipGuard(projectRoot: string): CheckResult {
  const verdict = evaluateWslOwnershipGuard({ projectRoot });
  if (
    verdict.status === "exempt-non-wsl" ||
    verdict.status === "exempt-sandbox-remap" ||
    verdict.status === "exempt-mount-pinned" ||
    verdict.status === "ok"
  ) {
    return {
      name: "wsl-ownership-guard",
      status: "pass",
      detail: verdict.messages[0] ?? `WSL ownership guard ${verdict.status}`,
      data: stampAdvisory(ownershipGuardToDict(verdict)),
    };
  }
  if (verdict.status === "exempt-override" || verdict.status === "warn") {
    return {
      name: "wsl-ownership-guard",
      status: "fail",
      detail: verdict.messages[0] ?? `WSL ownership guard ${verdict.status}`,
      data: stampAdvisory(ownershipGuardToDict(verdict)),
    };
  }
  return {
    name: "wsl-ownership-guard",
    status: "fail",
    detail: verdict.messages[0] ?? "WSL ownership guard failed",
    data: stampAdvisory({
      ...ownershipGuardToDict(verdict),
      suggested_fix: "deft ownership:doctor",
      fix_command: "deft ownership:fix",
    }),
  };
}

export function checkCursorSdkAuth(environ: NodeJS.ProcessEnv = process.env): CheckResult {
  const key = (environ.CURSOR_API_KEY ?? "").trim();
  const want = (environ.DEFT_CURSOR_SDK_LAUNCH ?? "").trim() === "1";
  if (key.length > 0) {
    return {
      name: "cursor-sdk-auth",
      status: "pass",
      detail: "CURSOR_API_KEY is set for dest-rooted @cursor/sdk Agent.create.",
    };
  }
  if (want) {
    return {
      name: "cursor-sdk-auth",
      status: "fail",
      detail: "Headless Cursor SDK launch needs CURSOR_API_KEY (separate from IDE login).",
      data: stampAdvisory({ recovery: "Set CURSOR_API_KEY for @cursor/sdk Agent.create." }),
    };
  }
  return {
    name: "cursor-sdk-auth",
    status: "skip",
    detail: "CURSOR_API_KEY unset; required only for dest-rooted @cursor/sdk Agent.create (#4295).",
  };
}

export function deriveExitCode(checks: readonly CheckResult[], errors: readonly string[]): number {
  if (errors.length > 0 || checks.some((c) => c.status === "error")) {
    return 2;
  }
  if (checks.some((c) => c.status === "fail" && !isDoctorAdvisoryFail(c.name, c.data))) {
    return 1;
  }
  return 0;
}

export function runChecksImpl(
  projectRoot: string,
  seams: DanglingNodeModulesLinksSeams & { isDir?: (p: string) => boolean } = {},
): import("./types.js").DoctorResult {
  const errors: string[] = [];
  const isDir = seams.isDir ?? (() => false);
  if (!isDir(projectRoot)) {
    return {
      projectRoot,
      installRoot: null,
      exitCode: 2,
      checks: [],
      errors: [`project root does not exist: ${projectRoot}`],
    };
  }
  const agentsMdPath = join(projectRoot, "AGENTS.md");
  const agentsMdText = readText(agentsMdPath, seams);
  let installRoot: string | null = null;
  if (agentsMdText !== null) {
    const parsed = parseInstallRootFromAgentsMd(agentsMdText);
    installRoot = parsed === null ? null : containDepositInstallRoot(projectRoot, parsed);
  }
  const checks: CheckResult[] = [];
  if (agentsMdText === null) {
    checks.push({
      name: "agents-md-present",
      status: "fail",
      detail: `AGENTS.md not found at project root -- ${recoveryLadderProse("agents-refresh")}`,
      data: {
        agents_md_path: agentsMdPath,
        ...recoveryLadderFields("agents-refresh"),
        suggested_fix: RECOVERY_LADDER_AGENTS_REFRESH,
      },
    });
    checks.push(checkManifestAgreement(projectRoot, null, seams));
    checks.push(checkManifestVersionReportable(projectRoot, null, seams));
    checks.push(checkLegacyLayout(projectRoot, seams));
    checks.push(checkCanonicalVendoredNpmSignpost(projectRoot, seams));
    checks.push(checkStaleXbriefSchemaDeposit(projectRoot, seams));
    checks.push(checkXbriefEnvelopeMajorVersion(projectRoot, seams));
    checks.push(checkGitignoreCoverage(projectRoot, seams));
    checks.push(checkPrePrSecretTracked(projectRoot, seams));
    checks.push(checkTypescript7SideBySide(projectRoot, seams));
    checks.push(checkCoverageCheckResumePolicy(projectRoot));
    checks.push(checkCompletedLifecycleConsistency(projectRoot));
    checks.push(checkCompletedOpenItems(projectRoot));
    checks.push(checkCompletedUnguardedWrite(projectRoot));
    checks.push(checkReviewerPresence(projectRoot, seams));
    checks.push(checkCursorSdkAuth());
    checks.push(checkWslOwnershipGuard(projectRoot));
    checks.push(checkAgyActivation(projectRoot));
    checks.push(checkAgyHookOrder(projectRoot, seams));
    checks.push(checkPiHookRegistration(projectRoot, seams));
    checks.push(checkDanglingNodeModulesLinks(projectRoot, seams));
    return {
      projectRoot,
      installRoot: null,
      exitCode: deriveExitCode(checks, errors),
      checks,
      errors,
    };
  }
  checks.push(checkQuickStartResolves(projectRoot, installRoot, seams));
  checks.push(checkSkillPathsResolve(projectRoot, agentsMdText, seams));
  checks.push(checkManifestAgreement(projectRoot, installRoot, seams));
  checks.push(checkManifestVersionReportable(projectRoot, installRoot, seams));
  checks.push(checkInstallPathConsistency(projectRoot, installRoot, seams));
  checks.push(checkLegacyLayout(projectRoot, seams));
  checks.push(checkCanonicalVendoredNpmSignpost(projectRoot, seams));
  checks.push(checkStaleXbriefSchemaDeposit(projectRoot, seams));
  checks.push(checkXbriefEnvelopeMajorVersion(projectRoot, seams));
  checks.push(checkGitignoreCoverage(projectRoot, seams));
  checks.push(checkPrePrSecretTracked(projectRoot, seams));
  checks.push(checkTypescript7SideBySide(projectRoot, seams));
  checks.push(checkCoverageCheckResumePolicy(projectRoot));
  checks.push(checkCompletedLifecycleConsistency(projectRoot));
  checks.push(checkCompletedOpenItems(projectRoot));
  checks.push(checkCompletedUnguardedWrite(projectRoot));
  checks.push(checkReviewerPresence(projectRoot, seams));
  checks.push(checkCursorSdkAuth());
  checks.push(checkWslOwnershipGuard(projectRoot));
  checks.push(checkAgyActivation(projectRoot));
  checks.push(checkAgyHookOrder(projectRoot, seams));
  checks.push(checkPiHookRegistration(projectRoot, seams));
  checks.push(checkDanglingNodeModulesLinks(projectRoot, seams));
  return {
    projectRoot,
    installRoot,
    exitCode: deriveExitCode(checks, errors),
    checks,
    errors,
  };
}

export function runChecks(projectRoot: string, seams: CheckSeams = {}): Record<string, unknown> {
  const result = runChecksImpl(projectRoot, seams);
  return {
    project_root: result.projectRoot,
    install_root: result.installRoot,
    exit_code: result.exitCode,
    checks: result.checks.map((c) => ({
      name: c.name,
      status: c.status,
      detail: c.detail,
      data: c.data ?? {},
    })),
    errors: [...result.errors],
  };
}
