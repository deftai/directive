/**
 * `deft release:bump` (#6235): bump the project version (`--to`) or the Directive
 * runtime pin (`--pin`) under a live, unspent `release-bump` grant.
 *
 * The verb edits only the root `package.json` `version` field, or the existing
 * `@deftai/directive-runtime` entry in place plus its `minimumReleaseAgeExclude`
 * row, and regenerates the lockfile in lockfile-only mode (no install scripts).
 * Every other byte stays as on HEAD. After a successful run it writes a use
 * record on the grant (base commit, written paths, old and new version, blob
 * hash and mode per path). It never tags, never commits and never mints.
 * No function here throws; each returns a result object.
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  auditReleaseBump,
  mutateReleaseBumpState,
  type ReleaseBumpUseRecord,
  resolveReleaseBumpStore,
  selectReleaseBumpGrant,
} from "../authz/release-bump-grant.js";
import { containedWrite } from "../fs/contained-write.js";
import { defaultGitRunner, detectBranch, type GitRunner, worktreePath } from "../session/git.js";
import { settleReleaseBumpGrant } from "./admission.js";
import {
  bumpAgeExcludeRow,
  bumpPackageVersion,
  bumpRuntimePin,
  detectLockfileLayout,
  isReleaseVersion,
  lockfileOnlyArgv,
} from "./manifest.js";
import type { RecordedBumpPath } from "./match.js";

export type ReleaseBumpMode = "version" | "pin";

export interface PackageManagerRun {
  readonly code: number;
  readonly stderr: string;
}

export type PackageManagerRunner = (
  manager: "pnpm" | "npm",
  argv: readonly string[],
  cwd: string,
) => PackageManagerRun;

export interface RunReleaseBumpInput {
  readonly projectRoot: string;
  readonly mode: ReleaseBumpMode;
  readonly version: string;
  readonly now?: Date;
  readonly runGit?: GitRunner;
  /** Test seam; defaults to the real package manager. */
  readonly runPackageManager?: PackageManagerRunner;
}

export type RunReleaseBumpResult =
  | {
      readonly ok: true;
      readonly grantId: string;
      readonly baseSha: string;
      readonly oldVersion: string;
      readonly newVersion: string;
      readonly paths: readonly RecordedBumpPath[];
    }
  | { readonly ok: false; readonly code: string; readonly reason: string };

const PACKAGE_FILE = "package.json";
const WORKSPACE_FILE = "pnpm-workspace.yaml";

const defaultPackageManager: PackageManagerRunner = (manager, argv, cwd) => {
  const done = spawnSync(manager, [...argv], {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { code: done.status ?? 1, stderr: `${done.stderr ?? ""}${done.error?.message ?? ""}` };
};

/** `missing` for an absent path, `file` for a regular file, `symlink` and `other` otherwise. */
function pathKind(path: string): "missing" | "file" | "symlink" | "other" {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return "symlink";
    return st.isFile() ? "file" : "other";
  } catch {
    return "missing";
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Replace one root-level file through the contained writer (refuses a symlinked leaf). */
function writeText(path: string, text: string): boolean {
  try {
    containedWrite({ root: dirname(path), target: path, data: text, mode: "replace" });
    return true;
  } catch {
    return false;
  }
}

export function runReleaseBump(input: RunReleaseBumpInput): RunReleaseBumpResult {
  const runGit = input.runGit ?? defaultGitRunner;
  const runPm = input.runPackageManager ?? defaultPackageManager;
  const now = input.now ?? new Date();
  const root = worktreePath(input.projectRoot, runGit);
  const store = resolveReleaseBumpStore(root, runGit);
  let denyRoot: string | null = store.ok ? store.root : null;
  const refuse = (
    code: string,
    reason: string,
    grant: Parameters<typeof auditReleaseBump>[1]["grant"] = null,
  ): RunReleaseBumpResult => {
    if (denyRoot !== null) {
      auditReleaseBump(denyRoot, {
        op: "run",
        result: "deny",
        grant,
        message: `${code}: ${reason}`,
        now,
      });
    }
    return { ok: false, code, reason };
  };

  if (!isReleaseVersion(input.version)) {
    return refuse("bad-version", `${JSON.stringify(input.version)} is not a release version`);
  }
  if (!store.ok) return refuse("no-store", store.reason);
  denyRoot = store.root;

  const branch = detectBranch(root, runGit);
  if (branch === null || branch.startsWith("detached:")) {
    return refuse("no-branch", "the checkout is not on a named branch");
  }
  const head = runGit(root, ["rev-parse", "HEAD"]);
  if (head.code !== 0 || head.stdout.trim().length === 0) {
    return refuse("no-head", "HEAD could not be read");
  }
  const baseSha = head.stdout.trim();

  const selected = selectReleaseBumpGrant({
    storeRoot: store.root,
    worktree: root,
    branch,
    version: input.version,
    now,
  });
  if (!selected.ok) {
    return refuse(
      `grant-${selected.code}`,
      `${selected.reason}. Human action required: \`deft authz:grant -- --template release-bump --target ${input.version} --worktree ${root} --branch ${branch} --confirm\`.`,
    );
  }
  const { grant, binding } = selected;
  const spentBy = settleReleaseBumpGrant({ storeRoot: store.root, grant, binding, runGit, now });
  if (spentBy !== null) {
    return refuse("grant-spent", `grant ${grant.id} is spent by commit ${spentBy}`, grant);
  }

  const layout = detectLockfileLayout((rel) => existsSync(join(root, rel)));
  if (!layout.ok) return refuse("unsupported-layout", layout.reason, grant);

  const targets = [PACKAGE_FILE, layout.file, ...(input.mode === "pin" ? [WORKSPACE_FILE] : [])];
  // A symlinked target could redirect the write outside the worktree: refuse before any read or write.
  for (const rel of [PACKAGE_FILE, layout.file, WORKSPACE_FILE]) {
    if (rel === WORKSPACE_FILE && input.mode !== "pin") continue;
    const kind = pathKind(join(root, rel));
    if (kind === "symlink" || kind === "other") {
      return refuse(
        "symlink-target",
        `${rel} is a ${kind === "symlink" ? "symbolic link" : "non-regular file"}; the verb edits regular files only`,
        grant,
      );
    }
  }
  const status = runGit(root, ["status", "--porcelain", "--", ...targets]);
  if (status.code !== 0) return refuse("git-failure", "git status failed", grant);
  if (status.stdout.trim().length > 0) {
    return refuse(
      "dirty-target",
      `target file(s) already have uncommitted changes: ${status.stdout
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .map((l) => l.slice(3))
        .join(", ")}`,
      grant,
    );
  }
  const dirtyBefore = runGit(root, ["diff", "--name-only", "HEAD"]);
  if (dirtyBefore.code !== 0) return refuse("git-failure", "git diff failed", grant);
  const dirtySet = new Set(dirtyBefore.stdout.split(/\r?\n/).filter((l) => l.length > 0));
  // The lockfile run reads every workspace manifest and the package-manager config; uncommitted
  // edits there would land in the lockfile without being committed with it.
  const untracked = runGit(root, ["ls-files", "--others", "--exclude-standard"]);
  if (untracked.code !== 0) return refuse("git-failure", "git ls-files failed", grant);
  const dirtyInputs = [...dirtySet, ...untracked.stdout.split(/\r?\n/)].filter(
    (rel) => /(^|\/)package\.json$/.test(rel) || /(^|\/)\.npmrc$/.test(rel),
  );
  if (dirtyInputs.length > 0) {
    return refuse(
      "dirty-input",
      `uncommitted changes in files the lockfile run reads: ${dirtyInputs.join(", ")}; commit or revert them first`,
      grant,
    );
  }

  const manifestPath = join(root, PACKAGE_FILE);
  const manifestText = readText(manifestPath);
  if (manifestText === null)
    return refuse("unsupported-layout", "package.json cannot be read", grant);
  const lockPath = join(root, layout.file);
  const lockText = readText(lockPath);
  if (lockText === null)
    return refuse("unsupported-layout", `${layout.file} cannot be read`, grant);
  const workspacePath = join(root, WORKSPACE_FILE);
  const workspaceText =
    input.mode === "pin" && existsSync(workspacePath) ? readText(workspacePath) : null;

  let nextManifest: string;
  let nextWorkspace: string | null = workspaceText;
  let oldVersion: string;
  if (input.mode === "version") {
    const edit = bumpPackageVersion(manifestText, input.version);
    if (!edit.ok) return refuse("unsupported-manifest", edit.reason, grant);
    nextManifest = edit.text;
    oldVersion = edit.from ?? "";
  } else {
    const edit = bumpRuntimePin(manifestText, input.version);
    if (!edit.ok) return refuse("unsupported-manifest", edit.reason, grant);
    nextManifest = edit.text;
    oldVersion = edit.fromVersion;
    if (workspaceText !== null) {
      const rows = bumpAgeExcludeRow(workspaceText, edit.fromVersion, input.version);
      if (!rows.ok) return refuse("unsupported-manifest", rows.reason, grant);
      nextWorkspace = rows.text;
    }
  }
  if (nextManifest === manifestText && nextWorkspace === workspaceText) {
    return refuse("nothing-to-bump", `already at ${input.version}; nothing to change`, grant);
  }

  const restore = (): void => {
    writeText(manifestPath, manifestText);
    if (workspaceText !== null) writeText(workspacePath, workspaceText);
    writeText(lockPath, lockText);
  };
  if (!writeText(manifestPath, nextManifest)) {
    restore();
    return refuse("write-failed", "package.json could not be written", grant);
  }
  if (
    nextWorkspace !== null &&
    nextWorkspace !== workspaceText &&
    !writeText(workspacePath, nextWorkspace)
  ) {
    restore();
    return refuse("write-failed", `${WORKSPACE_FILE} could not be written`, grant);
  }
  const pm = runPm(layout.manager, lockfileOnlyArgv(layout.manager), root);
  if (pm.code !== 0) {
    restore();
    return refuse(
      "lockfile-failed",
      `${layout.manager} lockfile-only run failed: ${pm.stderr.trim()}`,
      grant,
    );
  }
  // The package manager may rewrite more than the lockfile; refuse and undo if it did.
  if (
    readText(manifestPath) !== nextManifest ||
    (nextWorkspace !== null && readText(workspacePath) !== nextWorkspace)
  ) {
    restore();
    return refuse(
      "manifest-rewritten",
      `${layout.manager} rewrote a manifest the verb had edited`,
      grant,
    );
  }
  const dirtyAfter = runGit(root, ["diff", "--name-only", "HEAD"]);
  const allowed = new Set<string>([PACKAGE_FILE, layout.file, WORKSPACE_FILE]);
  const stray = dirtyAfter.stdout
    .split(/\r?\n/)
    .filter((l) => l.length > 0 && !allowed.has(l) && !dirtySet.has(l));
  if (dirtyAfter.code !== 0 || stray.length > 0) {
    // Undo only what the verb wrote. A stray file may be the package manager's work or someone's
    // save during the run; it is named and left alone, never reverted.
    restore();
    return refuse(
      "stray-change",
      `other files changed during the lockfile run and were left as they are: ${stray.join(", ") || "(unreadable)"}`,
      grant,
    );
  }

  const paths: RecordedBumpPath[] = [];
  for (const rel of [
    PACKAGE_FILE,
    ...(nextWorkspace !== workspaceText ? [WORKSPACE_FILE] : []),
    layout.file,
  ]) {
    const lockUnchanged = rel === layout.file && readText(lockPath) === lockText;
    if (lockUnchanged) continue;
    const tree = runGit(root, ["ls-tree", "HEAD", "--", rel]);
    const modeMatch = /^(\d{6}) blob /.exec(tree.stdout);
    const blob = runGit(root, ["hash-object", `--path=${rel}`, "--", join(root, rel)]);
    if (
      tree.code !== 0 ||
      modeMatch === null ||
      blob.code !== 0 ||
      blob.stdout.trim().length === 0
    ) {
      restore();
      return refuse("git-failure", `${rel} is not tracked at HEAD or could not be hashed`, grant);
    }
    paths.push({ path: rel, blob: blob.stdout.trim(), mode: modeMatch[1] as string });
  }

  const record: ReleaseBumpUseRecord = {
    baseSha,
    mode: input.mode,
    oldVersion,
    newVersion: input.version,
    paths,
    recordedAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  const stored = mutateReleaseBumpState(store.root, grant.id, (_g, state) => {
    if (state.spent !== null) return { refuse: `grant ${grant.id} is spent` };
    return { state: { ...state, record, reservation: null }, value: true };
  });
  if (!stored.ok) {
    restore();
    return refuse("record-failed", stored.reason, grant);
  }
  auditReleaseBump(store.root, {
    op: "run",
    result: "allow",
    grant,
    message:
      `release-bump ${input.mode} ${oldVersion} -> ${input.version} on ${baseSha}: ` +
      paths.map((p) => `${p.path}@${p.blob}(${p.mode})`).join(", "),
    now,
  });
  return {
    ok: true,
    grantId: grant.id,
    baseSha,
    oldVersion,
    newVersion: input.version,
    paths,
  };
}

const USAGE =
  "usage: deft release:bump (--to <version> | --pin <version>) [--project-root <path>]\n" +
  "  --to <version>   set the root package.json version\n" +
  "  --pin <version>  set the @deftai/directive-runtime entry (and its minimumReleaseAgeExclude row)\n" +
  "Runs only under a live release-bump grant minted by the operator:\n" +
  "  deft authz:grant -- --template release-bump --target <version> --worktree <path> --branch <name> --confirm\n";

/** CLI entry. Exit 0 on a bump, 1 on a refusal, 2 on a usage error. */
export function cmdReleaseBump(argv: readonly string[]): number {
  let mode: ReleaseBumpMode | null = null;
  let version: string | null = null;
  let projectRoot = process.cwd();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--help" || a === "-h") {
      process.stdout.write(USAGE);
      return 0;
    }
    if (a === "--to" || a === "--pin") {
      if (mode !== null) {
        process.stderr.write("release:bump: give exactly one of --to or --pin\n");
        return 2;
      }
      mode = a === "--to" ? "version" : "pin";
      version = argv[++i] ?? null;
      continue;
    }
    if (a === "--project-root") {
      projectRoot = argv[++i] ?? projectRoot;
      continue;
    }
    process.stderr.write(`release:bump: unrecognized argument ${a}\n${USAGE}`);
    return 2;
  }
  if (mode === null || version === null) {
    process.stderr.write(`release:bump: --to <version> or --pin <version> is required\n${USAGE}`);
    return 2;
  }
  const done = runReleaseBump({ projectRoot, mode, version });
  if (!done.ok) {
    process.stderr.write(`release:bump refused (${done.code}): ${done.reason}\n`);
    return 1;
  }
  process.stdout.write(
    `release:bump ${mode} ${done.oldVersion} -> ${done.newVersion} (grant ${done.grantId}, base ${done.baseSha})\n` +
      `  changed: ${done.paths.map((p) => p.path).join(", ")}\n` +
      (mode === "pin"
        ? "  next: run `pnpm install --frozen-lockfile` at the project root (the installed runtime must match the new pin before a commit), then "
        : "  next: ") +
      "git add exactly those paths (plus one changelog entry if you like) and make a new commit (not --amend); the commit spends the grant.\n",
  );
  return 0;
}
