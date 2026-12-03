/**
 * Contract 1 setup for --operation install|repair|upgrade (Wave 2a–2c / R8 / R9).
 * Writes GENERATION.json, readiness marker, package-relative wiring (AGENTS,
 * skills, host hooks, git hooks, Taskfile), gitignore entries; install-only
 * seed placeholders and current data-schema marker (AC6.2). Never deposits
 * .deft/core (AC13.1). Repair does not migrate schema.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ContainedWriteError,
  containedRemove,
  containedWrite,
} from "@deftai/directive-core/dist/fs/contained-write.js";
import { AGY_DIRECTIVE_HOOK_NAME } from "@deftai/directive-core/dist/hooks/classify/agy-hook-order.js";
import {
  AGY_HOOK_PATH,
  isManagedPiExtensionSource,
  PI_HOOK_PATH,
} from "@deftai/directive-core/dist/init-deposit/agent-hooks.js";
import {
  isManagedAgyHookEntry,
  listHostHookOuterFiles,
} from "@deftai/directive-core/dist/init-deposit/host-hook-outer.js";
import {
  defaultTrackedNames,
  isTrackedDeletePath,
  stageFrameworkPaths,
} from "@deftai/directive-core/dist/init-deposit/hygiene.js";
import { seedMinimalProjectDefinition } from "@deftai/directive-core/dist/init-deposit/init-deposit.js";
import {
  ensurePrettierIgnoreHookLine,
  RETIRED_COPY_MODEL_LINE_FILES,
  removeRetiredCopyModelLines,
} from "@deftai/directive-core/dist/init-deposit/retired-copy-model-lines.js";
import {
  buildOwnershipRecord,
  DIRECTIVE_GITIGNORE_LINES,
  fingerprintContent,
  type OwnedArtifact,
  ownershipRecordsEqual,
  type PackageManagerFact,
  readEvidenceGenerationNumber,
  readOwnershipRecord,
  writeOwnershipRecord,
} from "@deftai/directive-core/dist/install-health/index.js";
import {
  directiveGitignoreOrderedBlock,
  gitignoreOrderedPrefixLength,
} from "@deftai/directive-core/dist/install-health/owned-paths.js";
import { assertInventoryCompleteness } from "./installer-output-inventory.js";
import { CURRENT_DATA_SCHEMA_VERSION, DATA_SCHEMA_MARKER_REL } from "./migrate.js";
import { isConvertStrategyFrom, runStrategy } from "./removal-steps/index.js";
import {
  removeLegacyBareVersionMarkers,
  removeRetiredCoreGuardWorkflow,
} from "./removal-steps/steps.js";
import {
  DIRECTIVE_GIT_HOOK_BODIES,
  ensureAgentsManagedSection,
  ensureGitHooks,
  ensureHostHooks,
  ensureOpenClawIntegrations,
  ensureSkillPointers,
  ensureSlashCommands,
  ensureTaskfileInclude,
  listSkillPointerPaths,
  listVerifiedManagedSlashCommandPaths,
  pathHasUnstagedChanges,
  RUNTIME_PREFIX,
} from "./setup-wiring.js";

export type SetupOperation = "install" | "repair" | "upgrade";

export interface SetupResult {
  readonly contract: 1;
  readonly entry: "setup";
  readonly stub: false;
  readonly operation: SetupOperation;
  readonly from: string;
  readonly root: string;
  readonly runtimeVersion: string;
  readonly created: string[];
  readonly modified: string[];
  readonly removed: string[];
  readonly conflicts: string[];
  /**
   * One plain line per existing Directive git hook that setup replaced or removed
   * (D-023); present only when non-empty.
   */
  readonly gitHookUpdates?: string[];
  /**
   * Files kept in place; non-failure, present only when non-empty: a user-edited
   * retired core-guard workflow (#5835). Git hooks are never kept (D-023).
   */
  readonly preserved?: string[];
  /**
   * Set when this run replaced another `core.hooksPath` with `.githooks` after the
   * install/repair plan's approval (#4960, ledger Problem 20). Present only then.
   */
  readonly hooksPathTakenOver?: { readonly previous: string; readonly scope: string | null };
  /** Why Git hooks are not active (no `.git`, another hooks folder); present only then. */
  readonly gitHooksInactive?: string;
  readonly message: string;
}

const SEED_PLACEHOLDER_REL = "xbrief/.directive-seed-placeholder";
const PD_REL = "xbrief/PROJECT-DEFINITION.xbrief.json";
const GEN_REL = ".deft/GENERATION.json";
const WIRING_READY_DIR_REL = ".deft/directive";
const XBRIEF_LIFECYCLE_DIRS = ["proposed", "pending", "active", "completed", "cancelled"] as const;
const XBRIEF_LIFECYCLE_GITKEEP =
  "# Keeps this xbrief/ lifecycle directory present in version control so the\n" +
  "# deft-directive-setup pre-cutover guard does not fire on a fresh install (#4666).\n";

function readOwnRuntimeVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    if (typeof pkg.version === "string" && pkg.version.length > 0) return pkg.version;
  } catch {
    /* fall through */
  }
  return "0.0.0";
}

function detectPmFact(projectRoot: string): PackageManagerFact {
  if (existsSync(join(projectRoot, "pnpm-lock.yaml"))) return "pnpm";
  return "npm";
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Contained write under projectRoot; refuses symlink escape. */
function writeContained(projectRoot: string, relPath: string, body: string): void {
  containedWrite({
    root: projectRoot,
    target: relPath,
    data: body,
    mode: "replace",
    mkdir: true,
  });
}

function relPosix(...parts: string[]): string {
  return join(...parts).replace(/\\/g, "/");
}

function track(
  created: string[],
  modified: string[],
  rel: string,
  change: { created: boolean; modified: boolean },
): void {
  if (change.created) created.push(rel);
  else if (change.modified) modified.push(rel);
}

function wiringReadyRel(runtimeVersion: string): string {
  return relPosix(WIRING_READY_DIR_REL, `wiring-ready.${runtimeVersion}.json`);
}

/**
 * Remove readiness markers. When `exceptVersion` is set, keep that version's
 * marker (idempotent repair); otherwise remove all so a failed/conflicted
 * setup cannot look ready (AC8.6).
 */
function invalidateReadinessMarkers(
  projectRoot: string,
  removed: string[],
  options: { exceptVersion?: string } = {},
): void {
  const dir = join(projectRoot, WIRING_READY_DIR_REL);
  if (!existsSync(dir)) return;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const keepName =
    typeof options.exceptVersion === "string" && options.exceptVersion.length > 0
      ? `wiring-ready.${options.exceptVersion}.json`
      : null;
  for (const name of names) {
    if (!name.startsWith("wiring-ready.") || !name.endsWith(".json")) continue;
    if (keepName !== null && name === keepName) continue;
    const rel = relPosix(WIRING_READY_DIR_REL, name);
    try {
      const result = containedRemove({ root: projectRoot, target: rel });
      if (result.removed) removed.push(rel);
    } catch {
      /* best-effort invalidation */
    }
  }
}

/** Ensure .gitignore has the entries AC8.5 names (package folder, readiness, per-checkout runtime files). */
function ensureGitignore(projectRoot: string): { created: boolean; modified: boolean } {
  const rel = ".gitignore";
  const needed: readonly string[] = DIRECTIVE_GITIGNORE_LINES;
  const existing = readText(join(projectRoot, rel));
  if (existing === null) {
    writeContained(projectRoot, rel, `${needed.join("\n")}\n`);
    return { created: true, modified: false };
  }
  const ordered = existing
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lines = new Set(ordered);
  // #6795: the `.deft/*` block is order-sensitive (`!` lines after `.deft/*`,
  // temp-file ignores after their `!` line). Re-append the block from the first
  // line that is missing or out of order; appended lines follow every existing one.
  const block = directiveGitignoreOrderedBlock();
  const reappend = new Set(block.slice(gitignoreOrderedPrefixLength(ordered, block)));
  const missing = needed.filter((n) => {
    if (reappend.has(n)) return true;
    if (lines.has(n)) return false;
    if (n === "node_modules/" && (lines.has("node_modules") || lines.has("/node_modules/"))) {
      return false;
    }
    return true;
  });
  if (missing.length === 0) return { created: false, modified: false };
  const suffix = existing.endsWith("\n") ? "" : "\n";
  writeContained(projectRoot, rel, `${existing}${suffix}${missing.join("\n")}\n`);
  return { created: false, modified: true };
}

/**
 * Shared ignore/config files: remove the retired `.deft/core` lines from
 * `.prettierignore`, `greptile.json` and the CodeQL config (AC8.10 / #5961),
 * and add the hook-file line to an existing `.prettierignore` (AC13.3).
 * `keepUnstaged` lists changed files that already had unstaged edits, so
 * install/upgrade staging leaves the customer's own work alone.
 */
/** True when `rel` is inside a Git work tree but not tracked. */
function pathIsUntracked(projectRoot: string, rel: string): boolean {
  try {
    const out = execFileSync(
      "git",
      ["-C", projectRoot, "status", "--porcelain", "--untracked-files=all", "--", rel],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return out.split("\n").some((line) => line.startsWith("??"));
  } catch {
    return false;
  }
}

function refreshSharedLineFiles(projectRoot: string): {
  modified: string[];
  keepUnstaged: string[];
} {
  // Untracked files count as the customer's own work too: `git diff` does not list them.
  const dirty = RETIRED_COPY_MODEL_LINE_FILES.filter(
    (rel) =>
      existsSync(join(projectRoot, rel)) &&
      (pathHasUnstagedChanges(projectRoot, rel) || pathIsUntracked(projectRoot, rel)),
  );
  const modified = removeRetiredCopyModelLines(projectRoot);
  if (ensurePrettierIgnoreHookLine(projectRoot) && !modified.includes(".prettierignore")) {
    modified.push(".prettierignore");
  }
  return { modified, keepUnstaged: dirty.filter((rel) => modified.includes(rel)) };
}

function writeReadiness(
  projectRoot: string,
  runtimeVersion: string,
): { path: string; created: boolean; modified: boolean } {
  const rel = wiringReadyRel(runtimeVersion);
  const body = `${JSON.stringify({ runtimeVersion }, null, 2)}\n`;
  const prior = readText(join(projectRoot, rel));
  if (prior === body) {
    return { path: rel, created: false, modified: false };
  }
  const created = prior === null;
  writeContained(projectRoot, rel, body);
  return { path: rel, created, modified: !created };
}

function createSeedPlaceholder(projectRoot: string): string | null {
  if (existsSync(join(projectRoot, SEED_PLACEHOLDER_REL))) return null;
  writeContained(
    projectRoot,
    SEED_PLACEHOLDER_REL,
    "# Directive initial seed placeholder (install only; repair must not create this).\n",
  );
  return SEED_PLACEHOLDER_REL;
}

/** Install-only: five xbrief lifecycle dirs + .gitkeeps (#4666 / AC8.4). */
function ensureXbriefLifecycleGitkeeps(projectRoot: string): string[] {
  const created: string[] = [];
  for (const sub of XBRIEF_LIFECYCLE_DIRS) {
    const rel = relPosix("xbrief", sub, ".gitkeep");
    if (existsSync(join(projectRoot, rel))) continue;
    writeContained(projectRoot, rel, XBRIEF_LIFECYCLE_GITKEEP);
    created.push(rel);
  }
  return created;
}

/**
 * Stage this-run setup writes after install/upgrade (#4666).
 * Always includes PD + lifecycle gitkeeps when present (fix the 0.126 hole).
 * Does not `git add` every existing managed matcher path — that would stage
 * unrelated dirty peers (package.json / custom .githooks/*). Keeps exact
 * this-run paths (no skill/command parent compaction) so sibling untracked
 * skills stay unstaged. This-run removals may be missing on disk so tracked
 * deletions can reach `git add`; untracked missing paths are skipped so one
 * unmatched pathspec cannot fail the whole staging batch (#5883 P1 / #3394).
 */
function stageSetupManagedPaths(projectRoot: string, thisRunPaths: readonly string[]): void {
  const present: string[] = [];
  const missingAllow: string[] = [];
  const seen = new Set<string>();
  const add = (rel: string, opts: { allowMissing?: boolean } = {}): void => {
    const normalized = rel.replace(/\\/g, "/");
    if (!normalized || seen.has(normalized)) return;
    const onDisk = existsSync(join(projectRoot, normalized));
    if (!onDisk && !opts.allowMissing) return;
    seen.add(normalized);
    if (onDisk) present.push(normalized);
    else missingAllow.push(normalized);
  };
  for (const rel of thisRunPaths) {
    add(rel, { allowMissing: true });
  }
  add(PD_REL);
  for (const sub of XBRIEF_LIFECYCLE_DIRS) {
    add(relPosix("xbrief", sub, ".gitkeep"));
  }
  const tracked = new Set(defaultTrackedNames(projectRoot, missingAllow));
  const stagePaths = [
    ...present,
    ...missingAllow.filter((path) => isTrackedDeletePath(path, tracked)),
  ];
  stageFrameworkPaths(projectRoot, stagePaths);
}
/** Shared host settings / Taskfile: only Directive entries are owned (structured-entry). */
const STRUCTURED_ENTRY_RELS: ReadonlyArray<{ path: string; entryKey: string }> = [
  { path: ".claude/settings.json", entryKey: "hooks" },
  { path: ".cursor/hooks.json", entryKey: "hooks" },
  { path: ".codex/hooks.json", entryKey: "hooks" },
  { path: ".grok/hooks/deft.json", entryKey: "hooks" },
  // Shared with the user's agy hooks: Directive owns only its named entry (#7438).
  { path: AGY_HOOK_PATH, entryKey: AGY_DIRECTIVE_HOOK_NAME },
  { path: "Taskfile.yml", entryKey: "includes.deft" },
];

/** Directive's own `zzzz-directive` entry in an agy hook file, or `undefined` when absent or foreign. */
function managedAgyEntry(body: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const entry = (parsed as Record<string, unknown>)[AGY_DIRECTIVE_HOOK_NAME];
    return isManagedAgyHookEntry(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

function buildOwnershipArtifacts(projectRoot: string): OwnedArtifact[] {
  const artifacts: OwnedArtifact[] = [];
  const agentsBody = readText(join(projectRoot, "AGENTS.md"));
  if (agentsBody !== null) {
    artifacts.push({
      path: "AGENTS.md",
      kind: "marked-section",
      fingerprint: fingerprintContent(agentsBody),
      markerId: "deft:managed-section",
    });
  }
  for (const { path: rel, entryKey } of STRUCTURED_ENTRY_RELS) {
    const body = readText(join(projectRoot, rel));
    if (body === null) continue;
    if (rel === AGY_HOOK_PATH) {
      // Record the entry, not the file: a file with only foreign hooks is not claimed.
      const entry = managedAgyEntry(body);
      if (entry !== undefined) {
        artifacts.push({
          path: rel,
          kind: "structured-entry",
          fingerprint: fingerprintContent(JSON.stringify(entry)),
          entryKey,
        });
      }
      continue;
    }
    artifacts.push({
      path: rel,
      kind: "structured-entry",
      fingerprint: fingerprintContent(body),
      entryKey,
    });
  }
  // Record only hook bodies Directive wrote: a hook left alone as a conflict
  // (not Directive's) is never claimed (#5976).
  for (const [rel, template] of Object.entries(DIRECTIVE_GIT_HOOK_BODIES)) {
    const body = readText(join(projectRoot, rel));
    if (body !== null && body === template) {
      artifacts.push({
        path: rel,
        kind: "whole-file",
        fingerprint: fingerprintContent(body),
      });
    }
  }
  // AC11.10 / #6615 / #7697 / #7772: committed host `.mjs` outers (`deft-hook.mjs` plus any
  // kept legacy `deft-hook-<sha8>.mjs` forwarders). Fingerprint LF-normalized text so
  // the record does not change with core.autocrlf (AC13.2).
  for (const host of ["claude", "codex", "cursor", "grok", "agy", "pi"] as const) {
    for (const rel of listHostHookOuterFiles(projectRoot, host)) {
      const body = readText(join(projectRoot, rel));
      if (body !== null) {
        artifacts.push({
          path: rel,
          kind: "whole-file",
          fingerprint: fingerprintContent(body.replace(/\r\n/g, "\n")),
        });
      }
    }
  }
  // OVPR v261202 / #7772: thin Pi extension spawner recorded in GENERATION.json only
  // when it is Directive's managed spawner (never claims user-authored extensions).
  const piExtBody = readText(join(projectRoot, PI_HOOK_PATH));
  if (piExtBody !== null && isManagedPiExtensionSource(piExtBody)) {
    artifacts.push({
      path: PI_HOOK_PATH,
      kind: "whole-file",
      fingerprint: fingerprintContent(piExtBody.replace(/\r\n/g, "\n")),
    });
  }
  // AC11.10 / OWN-SKILLS: wholly owned skill pointer paths (all hosts × inventory).
  for (const rel of listSkillPointerPaths()) {
    const body = readText(join(projectRoot, rel));
    if (body !== null) {
      artifacts.push({
        path: rel,
        kind: "whole-file",
        fingerprint: fingerprintContent(body),
      });
    }
  }
  // AC8.1: only verified managed slash wrappers from the emitter inventory.
  for (const rel of listVerifiedManagedSlashCommandPaths(projectRoot)) {
    const body = readText(join(projectRoot, rel));
    if (body === null) continue;
    artifacts.push({
      path: rel,
      kind: "whole-file",
      fingerprint: fingerprintContent(body),
    });
  }
  const seedAbs = join(projectRoot, SEED_PLACEHOLDER_REL);
  const pdAbs = join(projectRoot, PD_REL);
  const hasLifecycle = XBRIEF_LIFECYCLE_DIRS.some((sub) =>
    existsSync(join(projectRoot, "xbrief", sub, ".gitkeep")),
  );
  if (existsSync(seedAbs) || existsSync(pdAbs) || hasLifecycle) {
    artifacts.push({
      path: "xbrief",
      kind: "retained",
      fingerprint: fingerprintContent("xbrief-retain"),
    });
  }
  return artifacts;
}

/**
 * Run setup for install, repair, or upgrade.
 * Upgrade refreshes GENERATION/wiring like repair; never creates install seeds.
 * Never writes `.deft/core` (AC13.1).
 */
export function runSetup(options: {
  readonly operation: SetupOperation;
  readonly from: string;
  readonly root: string;
  /**
   * The operator approved an install/repair plan that disclosed taking over another
   * `core.hooksPath` (#4960). Automatic setup and upgrade never pass this.
   */
  readonly takeOverHooksPath?: boolean;
}): SetupResult {
  const { operation, from, root } = options;
  let gitHookUpdates: string[] = [];
  const keptRetired: string[] = [];
  let hooksTakenOver: { previous: string; scope: string | null } | null = null;
  const withKeptAndUpdated = (): {
    gitHookUpdates?: string[];
    preserved?: string[];
    hooksPathTakenOver?: { previous: string; scope: string | null };
  } => ({
    ...(gitHookUpdates.length > 0 ? { gitHookUpdates } : {}),
    ...(keptRetired.length > 0 ? { preserved: [...keptRetired] } : {}),
    ...(hooksTakenOver !== null ? { hooksPathTakenOver: hooksTakenOver } : {}),
  });
  const created: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  const conflicts: string[] = [];

  const runtimeVersion = readOwnRuntimeVersion();
  const pm = detectPmFact(root);
  const genExisted = existsSync(join(root, GEN_REL));
  const priorRecord = readOwnershipRecord(root);
  const legacyConversion = from === "old-style";
  const convertViaRemovals = isConvertStrategyFrom(from);
  // AC10.5 / AC10.9: read prior generation as evidence before rewriting GENERATION.json.
  const raiseGeneration = legacyConversion || convertViaRemovals;
  const priorGeneration = raiseGeneration ? readEvidenceGenerationNumber(root) : 0;
  const raisedGeneration = raiseGeneration ? priorGeneration + 1 : undefined;

  try {
    // AC8.6: drop superseded version markers when rewiring begins; keep current
    // for idempotent repair. Fail/conflict paths clear all (including current).
    invalidateReadinessMarkers(root, removed, { exceptVersion: runtimeVersion });

    // WAVE3-V2: historical convert shapes run ordered removal strategy first.
    if (convertViaRemovals) {
      const strategyResult = runStrategy(from, root);
      removed.push(...strategyResult.removed);
      if (!strategyResult.ok) {
        const msg = strategyResult.message ?? `convert strategy '${from}' failed`;
        conflicts.push(msg);
        return {
          contract: 1,
          entry: "setup",
          stub: false,
          operation,
          from,
          root,
          runtimeVersion,
          created,
          modified,
          removed: [...new Set(removed)],
          conflicts,
          message: msg,
        };
      }
    }

    // AC10.3 / AC10.6: old-style conversion removes legacy .deft/core even if edited.
    // (L0 2f path — convert-via-removals uses removeCopiedCore in its strategy.)
    if (legacyConversion && existsSync(join(root, ".deft", "core"))) {
      const rem = containedRemove({
        root,
        target: ".deft/core",
        recursive: true,
      });
      if (rem.removed) removed.push(".deft/core");
    }

    // D-022 / #6001: old-layout upgrade removes version-only `.deft-version`
    // markers (AC1.6 / AC8.10) and lists them in `removed` (upgrade report).
    // Upgrade only: never install, repair, uninstall or doctor.
    if (operation === "upgrade" && (legacyConversion || convertViaRemovals)) {
      removed.push(...removeLegacyBareVersionMarkers(root));
    }

    // #5835 / AC8.10: upgrade (any `from`) and convert delete the retired
    // deft-core-guard workflow when it is Directive's file; a user-edited one is
    // kept and named; a failed read/delete is a named conflict. Never ordinary
    // install, repair, automatic setup or doctor.
    if (operation === "upgrade" || convertViaRemovals) {
      const guard = removeRetiredCoreGuardWorkflow(root);
      removed.push(...guard.removed);
      keptRetired.push(...guard.kept);
      for (const rel of guard.failed) {
        conflicts.push(`${rel}: could not remove the retired deft-core-guard workflow`);
      }
    }

    // AC8.10: inventory completeness is load-time evidence (throws if incomplete).
    assertInventoryCompleteness();

    track(created, modified, ".gitignore", ensureGitignore(root));

    const sharedLines = refreshSharedLineFiles(root);
    modified.push(...sharedLines.modified);

    const agents = ensureAgentsManagedSection(root);
    track(created, modified, "AGENTS.md", agents);
    if (agents.conflict) {
      conflicts.push(agents.conflictReason ?? "AGENTS.md: managed section conflict");
    }

    const skills = ensureSkillPointers(root);
    created.push(...skills.created);
    modified.push(...skills.modified);

    const slash = ensureSlashCommands(root);
    created.push(...slash.created);
    modified.push(...slash.modified);
    conflicts.push(...slash.conflicts);

    // Conditional OpenClaw (no-op when OC absent); not project-path ownership.
    // Write failures → conflicts; missing OC stays a normal skip; preserves are advisory.
    const openclaw = ensureOpenClawIntegrations(root);
    conflicts.push(...openclaw.conflicts);

    const hooks = ensureHostHooks(root);
    created.push(...hooks.created);
    modified.push(...hooks.modified);
    removed.push(...hooks.removed);
    for (const warning of hooks.warnings) process.stderr.write(`warning: ${warning}\n`);

    const githooks = ensureGitHooks(root, {
      takeOverHooksPath: options.takeOverHooksPath === true,
    });
    if (githooks.hooksPathTakenOver !== null) {
      hooksTakenOver = githooks.hooksPathTakenOver;
    }
    gitHookUpdates = githooks.updated;
    created.push(...githooks.created);
    modified.push(...githooks.modified);
    removed.push(...githooks.removed);
    conflicts.push(...githooks.conflicts);

    const taskfile = ensureTaskfileInclude(root);
    track(created, modified, "Taskfile.yml", taskfile);
    if (taskfile.conflict) {
      conflicts.push(taskfile.conflictReason ?? "Taskfile.yml: include conflict");
    }

    // Seeds only on first-time install (AC8.4); repair/upgrade never create them.
    // AC6.2: leave data-schema current for empty/seeded install. Repair may write a
    // missing marker (not a migration); upgrade still migrates when data is behind.
    // #4666: greenfield retain — PD + lifecycle dirs (not placeholder-only); no schemas.
    if (operation === "install" && conflicts.length === 0) {
      const seed = createSeedPlaceholder(root);
      if (seed !== null) created.push(seed);
      created.push(...ensureXbriefLifecycleGitkeeps(root));
      if (seedMinimalProjectDefinition(root, { printf: () => undefined })) {
        created.push(PD_REL);
      }
    }
    if (
      (operation === "install" || operation === "repair") &&
      conflicts.length === 0 &&
      !existsSync(join(root, DATA_SCHEMA_MARKER_REL))
    ) {
      writeContained(
        root,
        DATA_SCHEMA_MARKER_REL,
        `${JSON.stringify({ schemaVersion: CURRENT_DATA_SCHEMA_VERSION }, null, 2)}\n`,
      );
      created.push(DATA_SCHEMA_MARKER_REL);
    }

    // AC13.1: never materialize a content copy under .deft/core.

    const desired = buildOwnershipRecord({
      runtimeVersion,
      packageManager: pm,
      ownership: buildOwnershipArtifacts(root),
    });
    const unchanged =
      priorRecord !== null &&
      ownershipRecordsEqual(priorRecord, desired) &&
      !legacyConversion &&
      !convertViaRemovals;

    writeOwnershipRecord(
      root,
      desired,
      raisedGeneration !== undefined ? { generation: raisedGeneration } : undefined,
    );
    if (!genExisted) created.push(GEN_REL);
    else if (!unchanged || legacyConversion || convertViaRemovals) modified.push(GEN_REL);

    // #4666: stage this-run managed peers including PD + lifecycle after install/upgrade.
    // Still no auto-commit. Repair does not stage (seeds are install-only; upgrade stages
    // existing PD/lifecycle with refreshed wiring).
    if (conflicts.length === 0 && (operation === "install" || operation === "upgrade")) {
      const keepUnstaged = new Set(sharedLines.keepUnstaged);
      stageSetupManagedPaths(
        root,
        [...created, ...modified, ...removed].filter((rel) => !keepUnstaged.has(rel)),
      );
    }

    if (conflicts.length > 0) {
      // Never publish readiness after conflict; invalidate any existing marker (AC8.6).
      invalidateReadinessMarkers(root, removed);
      return {
        contract: 1,
        entry: "setup",
        stub: false,
        operation,
        from,
        root,
        runtimeVersion,
        created,
        modified,
        removed,
        conflicts,
        ...withKeptAndUpdated(),
        message: "setup completed with conflicts",
      };
    }

    // AC8.6 / AC2.5 / GIT-HOOKS-INACTIVE: do not claim verified local activation
    // when Git hooks cannot be activated (no .git / hooksPath unset).
    if (!githooks.hooksPathActive) {
      invalidateReadinessMarkers(root, removed);
      const disclosure =
        githooks.inactiveDisclosure ??
        "Git hooks inactive until git init + eligible repair/self-complete";
      return {
        contract: 1,
        entry: "setup",
        stub: false,
        operation,
        from,
        root,
        runtimeVersion,
        created,
        modified,
        removed,
        conflicts,
        ...withKeptAndUpdated(),
        gitHooksInactive: disclosure,
        message: `setup ${operation} completed for ${runtimeVersion} (${RUNTIME_PREFIX}); ${disclosure}`,
      };
    }

    const ready = writeReadiness(root, runtimeVersion);
    track(created, modified, ready.path, ready);

    return {
      contract: 1,
      entry: "setup",
      stub: false,
      operation,
      from,
      root,
      runtimeVersion,
      created,
      modified,
      removed,
      conflicts,
      ...withKeptAndUpdated(),
      message: `setup ${operation} completed for ${runtimeVersion} (${RUNTIME_PREFIX})`,
    };
  } catch (err) {
    const msg =
      err instanceof ContainedWriteError
        ? `setup write refused: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    conflicts.push(msg);
    invalidateReadinessMarkers(root, removed);
    return {
      contract: 1,
      entry: "setup",
      stub: false,
      operation,
      from,
      root,
      runtimeVersion,
      created,
      modified,
      removed,
      conflicts,
      message: "setup failed",
    };
  }
}

export function setupChangeCount(result: SetupResult): number {
  return result.created.length + result.modified.length + result.removed.length;
}
