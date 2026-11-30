/**
 * Release-bump commit admission at the hook decision (#6235 B4). Real-index
 * cases run `git commit` decisions against a temporary repository with several
 * active stories and an unbound checkout. No test writes a real `.deft/authz/`
 * grant.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mintReleaseBumpTemplateGrant } from "../authz/release-bump-grant.js";
import { type PackageManagerRunner, runReleaseBump } from "../release-bump/run.js";
import {
  commandAmendsCommit,
  decideHook,
  evaluateProspectiveScopeCover,
  type HookPolicySeams,
  isLifecycleOrInstallerRelPath,
} from "./dispatcher.js";
import { listStagedIndexEntries } from "./planning-publication.js";

const HOST_ENV_PATTERN = /^(CLAUDE|CURSOR_|GROK_|DEFT_|OPENCLAW|WARP_)/;
const savedHostEnv: Record<string, string> = {};
beforeAll(() => {
  for (const key of Object.keys(process.env)) {
    if (!HOST_ENV_PATTERN.test(key)) continue;
    savedHostEnv[key] = process.env[key] as string;
    delete process.env[key];
  }
});
afterAll(() => {
  Object.assign(process.env, savedHostEnv);
});

const READY_RITUAL = {
  code: 0,
  message: "OK session ritual gated tier is fresh.",
  tier: "gated",
  statePath: "/project/.deft/ritual-state.json",
  bypassed: false,
  wouldFailCode: null,
  posture: "mutation" as const,
  ritualStateRequired: true,
};

/** The two refusals the issue met: no ready scope for an unbound checkout. */
const NOT_READY_SCOPE = {
  ready: false,
  path: null,
  message: "scope-not-ready: several active stories, none bound to this checkout.",
};

const PKG = `{
  "name": "demo",
  "version": "0.0.0",
  "scripts": { "test": "vitest" },
  "devDependencies": { "@deftai/directive-runtime": "0.132.2" }
}
`;
const LOCK = "lockfileVersion: '9.0'\nruntime: 0.132.2\n";
const WORKSPACE =
  'packages:\n  - "packages/*"\nminimumReleaseAgeExclude:\n  - "@deftai/directive-runtime@0.132.2"\n';

function git(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

function write(root: string, rel: string, body: string): void {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), body, "utf8");
}

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const fakePm: PackageManagerRunner = (_m, _a, cwd) => {
  const lockPath = join(cwd, "pnpm-lock.yaml");
  writeFileSync(
    lockPath,
    readFileSync(lockPath, "utf8").replace(/runtime: \S+/, "runtime: 0.132.3"),
    "utf8",
  );
  return { code: 0, stderr: "" };
};

/** Repo with several active briefs, a live grant and a pin bump run (paths not yet staged). */
function bumpedRepo(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "rbump-hook-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "core.autocrlf", "false"]);
  write(root, "package.json", PKG);
  write(root, "pnpm-lock.yaml", LOCK);
  write(root, "pnpm-workspace.yaml", WORKSPACE);
  write(root, ".gitignore", ".deft/\n");
  for (const n of ["a", "b", "c"]) {
    write(
      root,
      `xbrief/active/story-${n}.xbrief.json`,
      JSON.stringify({
        plan: {
          id: `story-${n}`,
          status: "running",
          metadata: { swarm: { file_scope: [`src/${n}.ts`] } },
        },
      }),
    );
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  git(root, ["checkout", "-q", "-b", "bump-branch"]);
  const minted = mintReleaseBumpTemplateGrant({
    projectRoot: root,
    target: "0.132.3",
    worktree: root,
    branch: "bump-branch",
  });
  expect(minted.ok).toBe(true);
  const ran = runReleaseBump({
    projectRoot: root,
    mode: "pin",
    version: "0.132.3",
    runPackageManager: fakePm,
  });
  expect(ran.ok).toBe(true);
  return root;
}

function baseSeams(overrides: Partial<HookPolicySeams> = {}): HookPolicySeams {
  return {
    verifyRitual: () => READY_RITUAL,
    sessionStart: () => ({ code: 0, stdout: "", stderr: "" }),
    runningInsideDeftRepo: () => true,
    realpathLifecycleExecutionRoot: (path) => resolve(path),
    inspectScope: () => NOT_READY_SCOPE,
    loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
    ...overrides,
  };
}

function commitDecision(root: string, seams: HookPolicySeams) {
  return decideHook(
    {
      host: "grok",
      event: "tool.before",
      projectRoot: root,
      payload: { tool_name: "Bash", tool_input: { command: "git commit -m bump" } },
    },
    seams,
  );
}

const stageBump = (root: string) =>
  git(root, ["add", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);

describe("release-bump admission at the hook decision (#6235)", () => {
  it("admits the bump commit with several active stories and an unbound checkout, before the ready-scope check", () => {
    const root = bumpedRepo();
    stageBump(root);
    const inspectScope = vi.fn(() => NOT_READY_SCOPE);
    const decision = commitDecision(root, baseSeams({ inspectScope }));
    expect(decision.verdict).toBe("allow");
    expect(inspectScope).not.toHaveBeenCalled();
    const listed = listStagedIndexEntries(root);
    expect(listed.ok).toBe(true);
    const cover = evaluateProspectiveScopeCover({
      projectRoot: root,
      stagedRelPaths: listed.ok ? listed.entries.map((e) => e.path) : [],
      ...(listed.ok ? { stagedEntries: listed.entries } : {}),
      inspectScope,
      resolveStoryBinding: () => ({ kind: "none" as const }),
    });
    expect(cover.ok).toBe(true);
    expect(cover.message).toMatch(/release-bump admission \(#6235\)/);
  });

  it("the same files meet the normal checks without a grant", () => {
    const root = bumpedRepo();
    // A repository with no grant: the unbound checkout is refused as before.
    const bare = realpathSync.native(mkdtempSync(join(tmpdir(), "rbump-hook-bare-")));
    roots.push(bare);
    git(bare, ["init", "-q", "-b", "main"]);
    git(bare, ["config", "user.email", "t@example.com"]);
    git(bare, ["config", "user.name", "t"]);
    write(bare, "package.json", PKG);
    write(bare, "pnpm-lock.yaml", LOCK);
    git(bare, ["add", "-A"]);
    git(bare, ["commit", "-q", "-m", "base"]);
    write(bare, "package.json", PKG.replace('"version": "0.0.0"', '"version": "0.0.1"'));
    write(bare, ".deft/marker.txt", "directive project\n");
    git(bare, ["add", "package.json"]);
    const decision = commitDecision(bare, baseSeams());
    expect(decision).toMatchObject({ verdict: "deny", code: "prospective-scope-cover-deny" });
    expect(root).not.toBe(bare);
  });

  it("a staged set with any other path meets the normal checks and is refused", () => {
    const root = bumpedRepo();
    write(root, "src/extra.ts", "export const a = 1;\n");
    git(root, ["add", "src/extra.ts"]);
    stageBump(root);
    const decision = commitDecision(root, baseSeams());
    expect(decision).toMatchObject({ verdict: "deny", code: "prospective-scope-cover-deny" });
  });

  it("a changed scripts entry meets the normal checks and is refused", () => {
    const root = bumpedRepo();
    write(
      root,
      "package.json",
      readFileSync(join(root, "package.json"), "utf8").replace('"vitest"', '"node evil.js"'),
    );
    stageBump(root);
    expect(commitDecision(root, baseSeams())).toMatchObject({
      verdict: "deny",
      code: "prospective-scope-cover-deny",
    });
  });

  it("a second bump commit under the same grant is refused after the first lands", () => {
    const root = bumpedRepo();
    stageBump(root);
    expect(commitDecision(root, baseSeams()).verdict).toBe("allow");
    git(root, ["commit", "-q", "-m", "bump"]);
    write(
      root,
      "package.json",
      readFileSync(join(root, "package.json"), "utf8").replace(
        '"version": "0.0.0"',
        '"version": "0.0.1"',
      ),
    );
    git(root, ["add", "package.json"]);
    expect(commitDecision(root, baseSeams())).toMatchObject({
      verdict: "deny",
      code: "prospective-scope-cover-deny",
    });
  });

  it("recognizes --amend outside quotes only (prefixes too)", () => {
    expect(commandAmendsCommit("git commit --amend -m x")).toBe(true);
    expect(commandAmendsCommit("git commit --am --no-edit")).toBe(true);
    expect(commandAmendsCommit('git commit -m "docs: mention --amend in text"')).toBe(false);
    expect(commandAmendsCommit("git commit -m 'about --amend'")).toBe(false);
    expect(commandAmendsCommit("git commit -m bump")).toBe(false);
  });

  it("git commit --amend is not admitted by the lane; a message that mentions it is", () => {
    const root = bumpedRepo();
    stageBump(root);
    const decide = (command: string) =>
      decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: root,
          payload: { tool_name: "Bash", tool_input: { command } },
        },
        baseSeams(),
      );
    expect(decide("git commit --amend -m bump")).toMatchObject({
      verdict: "deny",
      code: "prospective-scope-cover-deny",
    });
    expect(decide('git commit -m "bump (not an --amend)"').verdict).toBe("allow");
  });

  it("does not widen the lifecycle path set", () => {
    for (const path of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
      expect(isLifecycleOrInstallerRelPath(path), path).toBe(false);
    }
  });
});
