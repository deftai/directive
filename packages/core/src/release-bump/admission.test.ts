/**
 * Release-bump commit admission and spend (#6235 B4 / B5): real-Git fixtures in
 * temporary directories. No test writes a real `.deft/authz/` grant.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authzAuditPath } from "../authz/paths.js";
import {
  mintReleaseBumpTemplateGrant,
  readReleaseBumpState,
  selectReleaseBumpGrant,
} from "../authz/release-bump-grant.js";
import { loadGrant } from "../authz/store.js";
import { listStagedIndexEntries } from "../hooks/planning-publication.js";
import {
  evaluateReleaseBumpAdmission,
  settleReleaseBumpGrant,
  settleReleaseBumpGrantsForStore,
} from "./admission.js";
import { type PackageManagerRunner, runReleaseBump } from "./run.js";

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
function makeRepo(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "rbump-adm-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["config", "core.autocrlf", "false"]);
  write(root, "package.json", PKG);
  write(root, "pnpm-lock.yaml", LOCK);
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

/** A repo with a live grant and a pin bump run, with the bump paths not yet staged. */
function bumped() {
  const root = makeRepo();
  const minted = mintReleaseBumpTemplateGrant({
    projectRoot: root,
    target: "0.132.3",
    worktree: root,
    branch: "bump-branch",
  });
  if (!minted.ok) throw new Error(minted.reason);
  const ran = runReleaseBump({
    projectRoot: root,
    mode: "pin",
    version: "0.132.3",
    runPackageManager: fakePm("0.132.3"),
  });
  expect(ran.ok).toBe(true);
  return { root, grant: minted.grant };
}

function stageBump(root: string): void {
  git(root, ["add", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
}

function admit(root: string, over: { commitInFlight?: () => boolean } = {}) {
  const listed = listStagedIndexEntries(root);
  if (!listed.ok) throw new Error(listed.message);
  return evaluateReleaseBumpAdmission({
    projectRoot: root,
    entries: listed.entries.map((e) => ({
      path: e.path,
      kind: e.kind,
      mode: e.mode,
      blob: e.blob,
    })),
    ...(over.commitInFlight !== undefined ? { commitInFlight: over.commitInFlight } : {}),
  });
}

function audit(root: string): { attemptedOp: string; result: string; message: string }[] {
  return readFileSync(authzAuditPath(root), "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

describe("release-bump admission and spend (#6235 B4 / B5)", () => {
  it("admits the exact output, a commit spends the grant with its sha, and a second commit is refused", () => {
    const { root, grant } = bumped();
    stageBump(root);
    const verdict = admit(root);
    expect(verdict).toMatchObject({ admitted: true, grantId: grant.id });
    // Admission reserves and spends nothing.
    const reserved = readReleaseBumpState(root, grant.id);
    expect(reserved?.reservation?.paths).toEqual([
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    expect(reserved?.spent).toBeNull();
    expect(loadGrant(root, grant.id)?.semantics.usedAt).toBeNull();

    git(root, ["commit", "-q", "-m", "chore: bump"]);
    const sha = git(root, ["rev-parse", "HEAD"]).trim();
    // The next admission read sees the commit and marks the grant spent with its sha.
    write(root, "src/extra.ts", "export const a = 1;\n");
    git(root, ["add", "src/extra.ts"]);
    const second = admit(root);
    expect(second.admitted).toBe(false);
    const spent = readReleaseBumpState(root, grant.id);
    expect(spent?.spent?.commit).toBe(sha);
    expect(spent?.reservation).toBeNull();
    expect(loadGrant(root, grant.id)?.semantics.usedAt).not.toBeNull();
    expect(
      selectReleaseBumpGrant({ storeRoot: root, worktree: root, branch: "bump-branch" }),
    ).toMatchObject({
      ok: false,
      code: "spent",
    });
    const ops = audit(root).map((l) => `${l.attemptedOp}:${l.result}`);
    expect(ops).toContain("release-bump:mint:allow");
    expect(ops).toContain("release-bump:run:allow");
    expect(ops).toContain("release-bump:admit:allow");
    expect(ops).toContain("release-bump:spend:allow");
  });

  it("a later verb run refuses without replacing the record after the bump commit (no changelog)", () => {
    const { root, grant } = bumped();
    stageBump(root);
    expect(admit(root).admitted).toBe(true);
    git(root, ["commit", "-q", "-m", "chore: bump"]);
    const recordBefore = readReleaseBumpState(root, grant.id)?.record;
    const out = runReleaseBump({
      projectRoot: root,
      mode: "pin",
      version: "0.132.3",
      runPackageManager: fakePm("0.132.3"),
    });
    expect(out).toMatchObject({ ok: false, code: "grant-spent" });
    const after = readReleaseBumpState(root, grant.id);
    expect(after?.record).toEqual(recordBefore);
    expect(after?.spent?.commit).toBe(git(root, ["rev-parse", "HEAD"]).trim());
  });

  it("a bump committed with a changelog entry is admitted and spends the grant; a later run refuses", () => {
    const { root, grant } = bumped();
    write(root, "changelog.d/6235-bump.md", "section: Changed\n\n- Bump the pin.\n");
    git(root, ["add", "changelog.d/6235-bump.md"]);
    stageBump(root);
    expect(admit(root)).toMatchObject({ admitted: true });
    expect(readReleaseBumpState(root, grant.id)?.reservation?.paths).toContain(
      "changelog.d/6235-bump.md",
    );
    git(root, ["commit", "-q", "-m", "chore: bump with entry"]);
    const sha = git(root, ["rev-parse", "HEAD"]).trim();
    const settled = settleReleaseBumpGrant({
      storeRoot: root,
      grant,
      binding: { version: "0.132.3", worktree: root, branch: "bump-branch" },
    });
    expect(settled).toBe(sha);
    const recordBefore = readReleaseBumpState(root, grant.id)?.record;
    const out = runReleaseBump({
      projectRoot: root,
      mode: "pin",
      version: "0.132.3",
      runPackageManager: fakePm("0.132.3"),
    });
    expect(out).toMatchObject({ ok: false, code: "grant-spent" });
    expect(readReleaseBumpState(root, grant.id)?.record).toEqual(recordBefore);
  });

  it("refuses a staged set with any other path and spends nothing", () => {
    const { root, grant } = bumped();
    write(root, "src/extra.ts", "export const a = 1;\n");
    git(root, ["add", "src/extra.ts"]);
    stageBump(root);
    const verdict = admit(root);
    expect(verdict).toMatchObject({ admitted: false, relevant: true });
    expect((verdict as { reason: string }).reason).toMatch(
      /neither a recorded path nor a changelog/,
    );
    const state = readReleaseBumpState(root, grant.id);
    expect(state?.reservation).toBeNull();
    expect(state?.spent).toBeNull();
    expect(
      audit(root).some((l) => l.attemptedOp === "release-bump:admit" && l.result === "deny"),
    ).toBe(true);
  });

  it("refuses a recorded path whose staged blob differs (a changed scripts entry) and spends nothing", () => {
    const { root, grant } = bumped();
    write(
      root,
      "package.json",
      readFileSync(join(root, "package.json"), "utf8").replace(
        '"test": "vitest"',
        '"test": "node evil.js"',
      ),
    );
    stageBump(root);
    const verdict = admit(root);
    expect(verdict).toMatchObject({ admitted: false, relevant: true });
    expect((verdict as { reason: string }).reason).toMatch(/content differs/);
    expect(readReleaseBumpState(root, grant.id)?.reservation).toBeNull();
    expect(loadGrant(root, grant.id)?.semantics.usedAt).toBeNull();
  });

  it("refuses a recorded path whose staged mode differs", () => {
    const { root } = bumped();
    stageBump(root);
    git(root, ["update-index", "--chmod=+x", "package.json"]);
    const verdict = admit(root);
    expect(verdict).toMatchObject({ admitted: false, relevant: true });
  });

  it("refuses when HEAD moved since the run and spends nothing", () => {
    const { root, grant } = bumped();
    write(root, "README.md", "moved\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-q", "-m", "move head"]);
    stageBump(root);
    const verdict = admit(root);
    expect(verdict).toMatchObject({ admitted: false, relevant: true });
    expect((verdict as { reason: string }).reason).toMatch(/not the recorded base/);
    expect(loadGrant(root, grant.id)?.semantics.usedAt).toBeNull();
    expect(readReleaseBumpState(root, grant.id)?.reservation).toBeNull();
  });

  it("refuses git commit --amend and a pending merge; nothing is spent", () => {
    const { root, grant } = bumped();
    stageBump(root);
    const listed = listStagedIndexEntries(root);
    if (!listed.ok) throw new Error(listed.message);
    const entries = listed.entries.map((e) => ({
      path: e.path,
      kind: e.kind,
      mode: e.mode,
      blob: e.blob,
    }));
    const amended = evaluateReleaseBumpAdmission({ projectRoot: root, entries, amend: true });
    expect(amended).toMatchObject({ admitted: false, relevant: true });
    expect((amended as { reason: string }).reason).toMatch(/--amend/);
    // A pending merge: MERGE_HEAD names a commit.
    write(root, ".git/MERGE_HEAD", `${git(root, ["rev-parse", "HEAD"]).trim()}\n`);
    const merging = evaluateReleaseBumpAdmission({ projectRoot: root, entries });
    expect(merging).toMatchObject({ admitted: false, relevant: true });
    expect((merging as { reason: string }).reason).toMatch(/merge is in progress/);
    rmSync(join(root, ".git", "MERGE_HEAD"));
    expect(readReleaseBumpState(root, grant.id)?.reservation).toBeNull();
    expect(loadGrant(root, grant.id)?.semantics.usedAt).toBeNull();
    expect(evaluateReleaseBumpAdmission({ projectRoot: root, entries }).admitted).toBe(true);
  });

  it("an audit read (settle for the store) marks a committed bump spent", () => {
    const { root, grant } = bumped();
    stageBump(root);
    git(root, ["commit", "-q", "-m", "chore: bump"]);
    expect(loadGrant(root, grant.id)?.semantics.usedAt).toBeNull();
    expect(settleReleaseBumpGrantsForStore({ storeRoot: root })).toEqual([grant.id]);
    expect(readReleaseBumpState(root, grant.id)?.spent?.commit).toBe(
      git(root, ["rev-parse", "HEAD"]).trim(),
    );
    expect(loadGrant(root, grant.id)?.semantics.usedAt).not.toBeNull();
    expect(settleReleaseBumpGrantsForStore({ storeRoot: root })).toEqual([]);
  });

  it("a failed commit leaves the grant unspent and the retry is admitted once", () => {
    const { root, grant } = bumped();
    stageBump(root);
    expect(admit(root).admitted).toBe(true);
    // The commit fails (a later hook refusal): HEAD stays on the base and nothing lands.
    expect(git(root, ["rev-parse", "HEAD"]).trim()).toBe(
      readReleaseBumpState(root, grant.id)?.record?.baseSha,
    );
    expect(loadGrant(root, grant.id)?.semantics.usedAt).toBeNull();
    const retry = admit(root);
    expect(retry.admitted).toBe(true);
    git(root, ["commit", "-q", "-m", "chore: bump"]);
    const after = admit(root);
    expect(after.admitted).toBe(false);
    expect(readReleaseBumpState(root, grant.id)?.spent?.commit).toBe(
      git(root, ["rev-parse", "HEAD"]).trim(),
    );
  });

  it("two concurrent admissions yield one reservation and one admitted commit", () => {
    const { root, grant } = bumped();
    stageBump(root);
    const first = admit(root);
    expect(first.admitted).toBe(true);
    const second = admit(root, { commitInFlight: () => true });
    expect(second).toMatchObject({ admitted: false, relevant: true });
    expect((second as { reason: string }).reason).toMatch(/another reservation/);
    const state = readReleaseBumpState(root, grant.id);
    expect(state?.reservation?.paths).toHaveLength(3);
    git(root, ["commit", "-q", "-m", "chore: bump"]);
    expect(git(root, ["rev-list", "--count", "bump-branch", "^main"]).trim()).toBe("1");
  });

  it("an unrelated staged set is not this lane: no verdict, no audit deny, grant untouched", () => {
    const { root, grant } = bumped();
    write(root, "src/other.ts", "export const b = 2;\n");
    git(root, ["add", "src/other.ts"]);
    const before = audit(root).length;
    expect(admit(root)).toMatchObject({ admitted: false, relevant: false });
    expect(audit(root)).toHaveLength(before);
    expect(readReleaseBumpState(root, grant.id)?.reservation).toBeNull();
    expect(loadGrant(root, grant.id)?.semantics.usedAt).toBeNull();
  });

  it("a newer grant for another version without a use record does not block the bumped one", () => {
    const { root, grant } = bumped();
    const newer = mintReleaseBumpTemplateGrant({
      projectRoot: root,
      target: "0.132.4",
      worktree: root,
      branch: "bump-branch",
      now: new Date(Date.now() + 60_000),
    });
    expect(newer.ok).toBe(true);
    stageBump(root);
    expect(admit(root)).toMatchObject({ admitted: true, grantId: grant.id });
  });

  it("admits nothing on another branch or in another worktree", () => {
    const { root } = bumped();
    stageBump(root);
    git(root, ["checkout", "-q", "-b", "other-branch"]);
    expect(admit(root)).toMatchObject({ admitted: false, relevant: false });
  });

  it("admits nothing before the verb ran under the grant", () => {
    const root = makeRepo();
    const minted = mintReleaseBumpTemplateGrant({
      projectRoot: root,
      target: "0.132.3",
      worktree: root,
      branch: "bump-branch",
    });
    expect(minted.ok).toBe(true);
    write(root, "package.json", PKG.replace('"0.132.2"', '"0.132.3"'));
    git(root, ["add", "package.json"]);
    expect(admit(root)).toMatchObject({ admitted: false, relevant: false });
  });
});
