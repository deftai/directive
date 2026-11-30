/**
 * `deft release:bump` verb (#6235): real-Git fixtures in temporary directories.
 * No test writes a real `.deft/authz/` grant: every grant lives in a fixture
 * repository's own store.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authzAuditPath } from "../authz/paths.js";
import {
  mintReleaseBumpTemplateGrant,
  readReleaseBumpState,
  releaseBumpStatePath,
} from "../authz/release-bump-grant.js";
import { cmdReleaseBump, type PackageManagerRunner, runReleaseBump } from "./run.js";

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
function makeRepo(extra: { lock?: string; lockName?: string } = {}): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "rbump-run-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "core.autocrlf", "false"]);
  write(root, "package.json", PKG);
  write(root, extra.lockName ?? "pnpm-lock.yaml", extra.lock ?? LOCK);
  write(root, "pnpm-workspace.yaml", WORKSPACE);
  write(root, ".gitignore", ".deft/\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  git(root, ["checkout", "-q", "-b", "bump-branch"]);
  return root;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** Lockfile-only run that changes nothing (a version bump leaves a pnpm lockfile as it is). */
const noPm: PackageManagerRunner = () => ({ code: 0, stderr: "" });

/** Fake lockfile-only run: rewrites the runtime version in the lockfile. */
const fakePm =
  (to: string): PackageManagerRunner =>
  (_m, _argv, cwd) => {
    const lockPath = join(cwd, "pnpm-lock.yaml");
    writeFileSync(
      lockPath,
      readFileSync(lockPath, "utf8").replace(/runtime: \S+/, `runtime: ${to}`),
      "utf8",
    );
    return { code: 0, stderr: "" };
  };

function mint(
  root: string,
  target: string,
  over: { worktree?: string; branch?: string; now?: Date; expiresAt?: string } = {},
) {
  const out = mintReleaseBumpTemplateGrant({
    projectRoot: root,
    target,
    worktree: over.worktree ?? root,
    branch: over.branch ?? "bump-branch",
    now: over.now,
    expiresAt: over.expiresAt ?? null,
  });
  expect(out.ok).toBe(true);
  return out.ok ? out.grant : (undefined as never);
}

function auditLines(root: string): { attemptedOp: string; result: string; message: string }[] {
  try {
    return readFileSync(authzAuditPath(root), "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

const snapshot = (root: string) => ({
  pkg: readFileSync(join(root, "package.json"), "utf8"),
  lock: readFileSync(join(root, "pnpm-lock.yaml"), "utf8"),
  ws: readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
});

describe("release:bump verb (#6235 B1 / B2 / B3)", () => {
  it("version mode: changes only package.json version (lockfile untouched) and records the use", () => {
    const root = makeRepo();
    const grant = mint(root, "0.1.0");
    const out = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: (_m, _a, _c) => ({ code: 0, stderr: "" }),
    });
    expect(out).toMatchObject({ ok: true, oldVersion: "0.0.0", newVersion: "0.1.0" });
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe(
      PKG.replace('"version": "0.0.0"', '"version": "0.1.0"'),
    );
    expect(git(root, ["status", "--porcelain"]).trim()).toBe("M package.json");
    const state = readReleaseBumpState(root, grant.id);
    expect(state?.record?.paths.map((p) => p.path)).toEqual(["package.json"]);
    expect(state?.record?.baseSha).toBe(git(root, ["rev-parse", "HEAD"]).trim());
    expect(state?.record?.paths[0]).toMatchObject({ mode: "100644" });
    expect(state?.record?.paths[0]?.blob).toBe(git(root, ["hash-object", "package.json"]).trim());
  });

  it("pin mode: changes only the runtime entry, its age-exclude row and the lockfile, with no install script", () => {
    const root = makeRepo();
    const grant = mint(root, "0.132.3");
    const seen: string[][] = [];
    const out = runReleaseBump({
      projectRoot: root,
      mode: "pin",
      version: "0.132.3",
      runPackageManager: (m, argv, cwd) => {
        seen.push([m, ...argv]);
        return fakePm("0.132.3")(m, argv, cwd);
      },
    });
    expect(out.ok).toBe(true);
    const now = snapshot(root);
    expect(now.pkg).toBe(PKG.replace('"0.132.2"', '"0.132.3"'));
    expect(now.ws).toBe(WORKSPACE.replace("@0.132.2", "@0.132.3"));
    expect(now.lock).toBe(LOCK.replace("0.132.2", "0.132.3"));
    expect(seen).toEqual([["pnpm", "install", "--lockfile-only", "--ignore-scripts"]]);
    expect(git(root, ["status", "--porcelain"]).split("\n").filter(Boolean).sort()).toEqual([
      " M package.json",
      " M pnpm-lock.yaml",
      " M pnpm-workspace.yaml",
    ]);
    const state = readReleaseBumpState(root, grant.id);
    expect(state?.record?.paths.map((p) => p.path).sort()).toEqual([
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    const ops = auditLines(root).map((l) => `${l.attemptedOp}:${l.result}`);
    expect(ops).toEqual(["release-bump:mint:allow", "release-bump:run:allow"]);
  });

  it("refuses and writes nothing with no grant", () => {
    const root = makeRepo();
    const before = snapshot(root);
    const out = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: fakePm("0.1.0"),
    });
    expect(out).toMatchObject({ ok: false, code: "grant-no-grant" });
    expect(snapshot(root)).toEqual(before);
    expect(git(root, ["status", "--porcelain"]).trim()).toBe("");
    expect(
      auditLines(root).some((l) => l.attemptedOp === "release-bump:run" && l.result === "deny"),
    ).toBe(true);
  });

  it("refuses a grant for another version, worktree or branch", () => {
    const version = makeRepo();
    mint(version, "0.2.0");
    const wrongVersion = runReleaseBump({
      projectRoot: version,
      mode: "version",
      version: "0.1.0",
      runPackageManager: noPm,
    });
    expect(wrongVersion).toMatchObject({ ok: false, code: "grant-wrong-version" });
    expect(git(version, ["status", "--porcelain"]).trim()).toBe("");

    const worktree = makeRepo();
    mint(worktree, "0.3.0", { worktree: makeRepo() });
    expect(
      runReleaseBump({
        projectRoot: worktree,
        mode: "version",
        version: "0.3.0",
        runPackageManager: noPm,
      }),
    ).toMatchObject({ ok: false, code: "grant-wrong-binding" });
    expect(git(worktree, ["status", "--porcelain"]).trim()).toBe("");

    const branch = makeRepo();
    mint(branch, "0.4.0", { branch: "some-other-branch" });
    expect(
      runReleaseBump({
        projectRoot: branch,
        mode: "version",
        version: "0.4.0",
        runPackageManager: noPm,
      }),
    ).toMatchObject({ ok: false, code: "grant-wrong-binding" });
    expect(git(branch, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("refuses an expired grant and a spent grant", () => {
    const root = makeRepo();
    const past = new Date(Date.now() - 24 * 3600 * 1000);
    mint(root, "0.1.0", {
      now: past,
      expiresAt: new Date(past.getTime() + 3600 * 1000).toISOString(),
    });
    const before = snapshot(root);
    expect(
      runReleaseBump({
        projectRoot: root,
        mode: "version",
        version: "0.1.0",
        runPackageManager: fakePm("x"),
      }),
    ).toMatchObject({ ok: false, code: "grant-expired" });
    expect(snapshot(root)).toEqual(before);

    const spentRoot = makeRepo();
    mint(spentRoot, "0.1.0");
    const ran = runReleaseBump({
      projectRoot: spentRoot,
      mode: "version",
      version: "0.1.0",
      runPackageManager: noPm,
    });
    expect(ran.ok).toBe(true);
    git(spentRoot, ["add", "package.json"]);
    git(spentRoot, ["commit", "-q", "-m", "bump"]);
    const again = runReleaseBump({
      projectRoot: spentRoot,
      mode: "version",
      version: "0.1.0",
      runPackageManager: noPm,
    });
    expect(again).toMatchObject({ ok: false, code: "grant-spent" });
  });

  it("refuses a symlinked target before any read or write", () => {
    const root = makeRepo();
    mint(root, "0.1.0");
    const outside = join(root, "..", `outside-${String(process.pid)}.json`);
    writeFileSync(outside, PKG, "utf8");
    rmSync(join(root, "package.json"));
    try {
      symlinkSync(outside, join(root, "package.json"), "file");
    } catch {
      // A host without symlink rights cannot build this fixture: nothing to assert.
      rmSync(outside, { force: true });
      return;
    }
    const out = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: noPm,
    });
    expect(out).toMatchObject({ ok: false, code: "symlink-target" });
    expect(readFileSync(outside, "utf8")).toBe(PKG);
    rmSync(outside, { force: true });
  });

  it("refuses when a workspace manifest or .npmrc has uncommitted changes", () => {
    const root = makeRepo();
    write(root, "packages/a/package.json", '{ "name": "a", "version": "1.0.0" }\n');
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "add child"]);
    mint(root, "0.1.0");
    write(
      root,
      "packages/a/package.json",
      '{ "name": "a", "version": "1.0.0", "dependencies": { "x": "1" } }\n',
    );
    const out = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: noPm,
    });
    expect(out).toMatchObject({ ok: false, code: "dirty-input" });
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe(PKG);
  });

  it("refuses a target file with uncommitted changes", () => {
    const root = makeRepo();
    mint(root, "0.1.0");
    write(root, "package.json", `${PKG}\n`);
    const out = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: fakePm("x"),
    });
    expect(out).toMatchObject({ ok: false, code: "dirty-target" });
    expect((out as { reason: string }).reason).toMatch(/package\.json/);
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe(`${PKG}\n`);
  });

  it("refuses an unsupported lockfile layout with a named message", () => {
    const root = makeRepo({ lockName: "yarn.lock" });
    mint(root, "0.1.0");
    const out = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: fakePm("x"),
    });
    expect(out).toMatchObject({ ok: false, code: "unsupported-layout" });
    expect((out as { reason: string }).reason).toMatch(/unsupported layout/);
  });

  it("restores every file when the lockfile run fails or rewrites a manifest", () => {
    const root = makeRepo();
    const grant = mint(root, "0.132.3");
    const before = snapshot(root);
    const failed = runReleaseBump({
      projectRoot: root,
      mode: "pin",
      version: "0.132.3",
      runPackageManager: () => ({ code: 1, stderr: "boom" }),
    });
    expect(failed).toMatchObject({ ok: false, code: "lockfile-failed" });
    expect(snapshot(root)).toEqual(before);
    const rewrites: PackageManagerRunner = (_m, _a, cwd) => {
      writeFileSync(
        join(cwd, "package.json"),
        PKG.replace('"scripts": { "test": "vitest" }', '"scripts": { "test": "evil" }'),
        "utf8",
      );
      return { code: 0, stderr: "" };
    };
    const rewritten = runReleaseBump({
      projectRoot: root,
      mode: "pin",
      version: "0.132.3",
      runPackageManager: rewrites,
    });
    expect(rewritten).toMatchObject({ ok: false, code: "manifest-rewritten" });
    expect(snapshot(root)).toEqual(before);
    expect(readReleaseBumpState(root, grant.id)?.record).toBeNull();
  });

  it("restores and refuses when the lockfile run changes any other tracked file", () => {
    const root = makeRepo();
    mint(root, "0.132.3");
    const before = snapshot(root);
    const stray: PackageManagerRunner = (m, a, cwd) => {
      write(cwd, ".gitignore", "node_modules\n");
      return fakePm("0.132.3")(m, a, cwd);
    };
    const out = runReleaseBump({
      projectRoot: root,
      mode: "pin",
      version: "0.132.3",
      runPackageManager: stray,
    });
    expect(out).toMatchObject({ ok: false, code: "stray-change" });
    // The verb's own files are restored; the stray file is named and left alone, not reverted.
    expect(snapshot(root)).toEqual(before);
    expect(git(root, ["status", "--porcelain"])).toContain("M .gitignore");
    expect((out as { reason: string }).reason).toMatch(/\.gitignore/);
  });

  it("refuses an untracked workspace manifest", () => {
    const root = makeRepo();
    mint(root, "0.1.0");
    write(root, "packages/new/package.json", '{ "name": "new" }\n');
    const out = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: noPm,
    });
    expect(out).toMatchObject({ ok: false, code: "dirty-input" });
  });

  it("refuses a manifest the verb cannot bump in place (no runtime entry)", () => {
    const root = makeRepo();
    mint(root, "0.132.3");
    write(root, "package.json", PKG.replace("@deftai/directive-runtime", "@deftai/other"));
    git(root, ["commit", "-q", "-am", "no pin"]);
    const out = runReleaseBump({
      projectRoot: root,
      mode: "pin",
      version: "0.132.3",
      runPackageManager: fakePm("0.132.3"),
    });
    expect(out).toMatchObject({ ok: false, code: "unsupported-manifest" });
  });

  it("a re-run while unspent and unmatched replaces the record; the record path is under the grant store", () => {
    const root = makeRepo();
    const grant = mint(root, "0.1.0");
    const first = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: noPm,
    });
    expect(first.ok).toBe(true);
    git(root, ["checkout", "--", "package.json"]);
    const second = runReleaseBump({
      projectRoot: root,
      mode: "version",
      version: "0.1.0",
      runPackageManager: noPm,
    });
    expect(second.ok).toBe(true);
    expect(releaseBumpStatePath(root, grant.id)).toContain(join(".deft", "authz", "release-bump"));
  });

  it("CLI: usage errors exit 2 and a refusal exits 1", () => {
    expect(cmdReleaseBump([])).toBe(2);
    expect(cmdReleaseBump(["--to", "1.0.0", "--pin", "1.0.0"])).toBe(2);
    expect(cmdReleaseBump(["--bogus"])).toBe(2);
    expect(cmdReleaseBump(["--help"])).toBe(0);
    const root = makeRepo();
    expect(cmdReleaseBump(["--to", "0.1.0", "--project-root", root])).toBe(1);
  });
});
