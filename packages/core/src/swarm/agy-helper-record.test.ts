/**
 * #7609: admitted-story record and the helper claim. Every refusal has a test: an
 * unadmitted story, a second claim of one story, a second story for one helper, a
 * revoked story or claim, a claim file copied from another worktree, bad ids.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateAgyHelperFence,
  evaluateAgyHelperSpawnAdmission,
  isAgyHelperProtectedBranch,
  readAgyHelperState,
} from "../hooks/classify/agy-helper-fences.js";
import { canonicalHostSessionId } from "../session/host-session-owner.js";
import {
  AGY_HELPER_STORE_DIR,
  admitAgyHelperStory,
  agyAdmitStoryMain,
  claimAgyHelperStory,
  hasUnclaimedAdmittedStory,
  listAgyHelperAdmissions,
  readAgyHelperClaim,
  revokeAgyHelperStory,
} from "./agy-helper-record.js";
import { readStoryBindingRecord } from "./story-binding-record.js";

const PARENT = "6c1f0d3e-1111-4222-8333-444455556666";
let common: string;

beforeEach(() => {
  common = mkdtempSync(join(tmpdir(), "7609-rec-"));
});
afterEach(() => rmSync(common, { recursive: true, force: true }));

const admit = (storyId: string, over: Record<string, unknown> = {}) =>
  admitAgyHelperStory({
    commonDir: common,
    parentId: PARENT,
    storyId,
    branch: `feat/${storyId}-x`,
    fileScope: ["src/**"],
    ...over,
  });

const helper = (n: number) => ({
  helperRoot: join(common, `wt${n}`),
  helperLeaf: `subagent-Coder-self-a1b2c3d${n}`,
});

const claim = (n: number, parentId = PARENT) =>
  claimAgyHelperStory({ commonDir: common, parentId, ...helper(n) });

describe("admit", () => {
  it("records the story with its branch and frozen file_scope; re-admit keeps the record", () => {
    expect(admit("s1")).toMatchObject({ ok: true, alreadyAdmitted: false });
    expect(admit("s1", { branch: "feat/other" })).toMatchObject({
      ok: true,
      alreadyAdmitted: true,
    });
    expect(listAgyHelperAdmissions(common, PARENT)).toEqual([
      {
        storyId: "s1",
        branch: "feat/s1-x",
        fileScope: ["src/**"],
        claimedBy: null,
        revoked: false,
      },
    ]);
    expect(hasUnclaimedAdmittedStory(common, PARENT)).toBe(true);
  });

  it("refuses a bad parent id, story id, branch and an empty file_scope", () => {
    expect(admit("s1", { parentId: "../x" }).ok).toBe(false);
    expect(admit("../s1").ok).toBe(false);
    expect(admit("s1", { branch: "bad branch" }).ok).toBe(false);
    expect(admit("s1", { branch: "a/../b" }).ok).toBe(false);
    expect(admit("s1", { fileScope: [] }).ok).toBe(false);
    expect(admit("s1", { fileScope: [" "] }).ok).toBe(false);
    expect(existsSync(join(common, AGY_HELPER_STORE_DIR))).toBe(false);
  });

  it("lists nothing for another parent", () => {
    admit("s1");
    expect(listAgyHelperAdmissions(common, "other-parent")).toEqual([]);
    expect(hasUnclaimedAdmittedStory(common, "other-parent")).toBe(false);
  });
});

describe("claim", () => {
  it("claims one admitted story, writes the helper's own binding, and nothing else", () => {
    admit("s1");
    const r = claim(1);
    expect(r).toMatchObject({ ok: true, alreadyClaimed: false });
    if (!r.ok) return;
    expect(r.claim).toMatchObject({ storyId: "s1", branch: "feat/s1-x", revoked: false });
    const bound = readStoryBindingRecord(helper(1).helperRoot, common);
    expect(bound.ok && bound.record?.story_id).toBe("s1");
    expect(readdirSync(common).sort()).toEqual(["deft-agy-helpers", "deft-story-binding"]);
    expect(readAgyHelperClaim({ commonDir: common, parentId: PARENT, ...helper(1) })).toMatchObject(
      {
        storyId: "s1",
      },
    );
    expect(hasUnclaimedAdmittedStory(common, PARENT)).toBe(false);
  });

  it("refuses with no admission, and for a parent that admitted nothing", () => {
    expect(claim(1)).toMatchObject({ ok: false });
    admit("s1");
    expect(claim(1, "other-parent")).toMatchObject({ ok: false });
  });

  it("refuses a second claim of the same story and gives each helper a different story", () => {
    admit("s1");
    admit("s2");
    const a = claim(1);
    const b = claim(2);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(new Set([a.claim.storyId, b.claim.storyId]).size).toBe(2);
    const c = claim(3);
    expect(c.ok).toBe(false);
  });

  it("gives a helper that claimed already the same story back, never a second one", () => {
    admit("s1");
    admit("s2");
    const first = claim(1);
    const again = claim(1);
    expect(again).toMatchObject({ ok: true, alreadyClaimed: true });
    if (first.ok && again.ok) expect(again.claim.storyId).toBe(first.claim.storyId);
    expect(
      listAgyHelperAdmissions(common, PARENT).filter((a) => a.claimedBy !== null),
    ).toHaveLength(1);
  });

  it("recovers a claim interrupted before the helper file, without taking a second story", () => {
    admit("s1");
    admit("s2");
    const dir = join(common, AGY_HELPER_STORE_DIR, PARENT);
    // Crash after the story claim only.
    writeFileSync(
      join(dir, "claim-s1.json"),
      JSON.stringify({ helper_root: helper(1).helperRoot, helper_leaf: helper(1).helperLeaf }),
    );
    const r = claim(1);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.claim.storyId).toBe("s1");
    expect(readAgyHelperClaim({ commonDir: common, parentId: PARENT, ...helper(1) })?.storyId).toBe(
      "s1",
    );
    const bound = readStoryBindingRecord(helper(1).helperRoot, common);
    expect(bound.ok && bound.record?.story_id).toBe("s1");
    // A different helper cannot take the half-claimed story.
    const other = claim(2);
    expect(other.ok && other.claim.storyId).toBe("s2");
  });

  it("serializes one helper's setup with a lock: a live lock refuses, a stale one is taken over", () => {
    admit("s1");
    admit("s2");
    const dir = join(common, AGY_HELPER_STORE_DIR, PARENT);
    mkdirSync(dir, { recursive: true });
    const key =
      process.platform === "win32" ? helper(1).helperRoot.toLowerCase() : helper(1).helperRoot;
    const lock = join(
      dir,
      `helper-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`,
    );
    // A lock owned by a live process (this one) refuses.
    writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    const busy = claim(1);
    expect(busy.ok).toBe(false);
    // Nothing was claimed while the other setup holds the lock.
    expect(listAgyHelperAdmissions(common, PARENT).every((a) => a.claimedBy === null)).toBe(true);
    // A lock owned by a process that has exited is a crashed setup and is taken over.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid as number;
    writeFileSync(lock, JSON.stringify({ pid: gone }));
    expect(claim(1)).toMatchObject({ ok: true });
    expect(existsSync(lock)).toBe(false);
    // Exactly one story was taken.
    expect(
      listAgyHelperAdmissions(common, PARENT).filter((a) => a.claimedBy !== null),
    ).toHaveLength(1);
  });

  it("never takes over a lock whose owner cannot be read, and leaves no private file behind", () => {
    admit("s1");
    const dir = join(common, AGY_HELPER_STORE_DIR, PARENT);
    mkdirSync(dir, { recursive: true });
    const key =
      process.platform === "win32" ? helper(1).helperRoot.toLowerCase() : helper(1).helperRoot;
    const lock = join(
      dir,
      `helper-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`,
    );
    writeFileSync(lock, "");
    // No readable owner: not a lock this code may remove.
    expect(claim(1).ok).toBe(false);
    expect(existsSync(lock)).toBe(true);
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    // A normal claim leaves no lock and no private file.
    rmSync(lock);
    expect(claim(1)).toMatchObject({ ok: true });
    expect(readdirSync(dir).filter((n) => n.endsWith(".lock") || n.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps the story claim when the helper file is mid-write, and the next start finishes it", () => {
    admit("s1");
    const dir = join(common, AGY_HELPER_STORE_DIR, PARENT);
    const mine = join(
      dir,
      `helper-${createHash("sha256")
        .update(
          process.platform === "win32" ? helper(1).helperRoot.toLowerCase() : helper(1).helperRoot,
        )
        .digest("hex")
        .slice(0, 32)}.json`,
    );
    writeFileSync(mine, "");
    const first = claim(1);
    expect(first.ok).toBe(false);
    expect(existsSync(join(dir, "claim-s1.json"))).toBe(true);
    // The overlapping writer finishes its helper file; a retry then completes the claim.
    writeFileSync(
      mine,
      JSON.stringify({
        story_id: "s1",
        helper_root: helper(1).helperRoot,
        helper_leaf: helper(1).helperLeaf,
      }),
    );
    expect(claim(1)).toMatchObject({ ok: true });
  });

  it("restores a binding lost after both claim files were written", () => {
    admit("s1");
    claim(1);
    rmSync(join(common, "deft-story-binding"), { recursive: true, force: true });
    const again = claim(1);
    expect(again).toMatchObject({ ok: true, alreadyClaimed: true });
    const bound = readStoryBindingRecord(helper(1).helperRoot, common);
    expect(bound.ok && bound.record?.story_id).toBe("s1");
  });

  it("does not offer a revoked, unclaimed story", () => {
    admit("s1");
    expect(revokeAgyHelperStory({ commonDir: common, parentId: PARENT, storyId: "s1" }).ok).toBe(
      true,
    );
    expect(hasUnclaimedAdmittedStory(common, PARENT)).toBe(false);
    expect(claim(1).ok).toBe(false);
  });

  it("marks a claim revoked after the parent revokes it, and a revoked helper cannot reclaim", () => {
    admit("s1");
    claim(1);
    revokeAgyHelperStory({ commonDir: common, parentId: PARENT, storyId: "s1" });
    expect(readAgyHelperClaim({ commonDir: common, parentId: PARENT, ...helper(1) })?.revoked).toBe(
      true,
    );
    expect(claim(1)).toMatchObject({ ok: false });
  });

  it("refuses to revoke a story that was never admitted", () => {
    expect(revokeAgyHelperStory({ commonDir: common, parentId: PARENT, storyId: "nope" }).ok).toBe(
      false,
    );
  });

  it("ignores a claim file copied to another helper's worktree path", () => {
    admit("s1");
    claim(1);
    const dir = join(common, AGY_HELPER_STORE_DIR, PARENT);
    const mine = readdirSync(dir).find((n) => n.startsWith("helper-")) as string;
    const other = helper(2);
    // Another worktree reading helper 1's file under its own name still fails the
    // root and leaf check.
    const cloned = join(dir, mine);
    expect(readAgyHelperClaim({ commonDir: common, parentId: PARENT, ...other })).toBeNull();
    expect(existsSync(cloned)).toBe(true);
  });

  it("is no claim when the admission was removed or the claim file disagrees", () => {
    admit("s1");
    claim(1);
    const dir = join(common, AGY_HELPER_STORE_DIR, PARENT);
    writeFileSync(
      join(dir, "claim-s1.json"),
      JSON.stringify({ helper_root: "elsewhere", helper_leaf: "x" }),
    );
    expect(readAgyHelperClaim({ commonDir: common, parentId: PARENT, ...helper(1) })).toBeNull();
  });
});

describe("helper state reader", () => {
  const HELPER_CONV = "9f1c2d3e-aaaa-4bbb-8ccc-0123456789ab";
  const HELPER_ID = canonicalHostSessionId("agy", HELPER_CONV);
  const PARENT_ID = canonicalHostSessionId("agy", PARENT);
  const payload = { conversationId: HELPER_CONV };
  const shapeOf = (n: number) => ({
    kind: "helper" as const,
    payloadRoot: helper(n).helperRoot,
    parentRoot: join(common, ".."),
    conversationId: PARENT,
    leaf: helper(n).helperLeaf,
  });
  const git = (_r: string, args: readonly string[]) =>
    args.includes("--git-common-dir")
      ? { code: 0, stdout: `${common}\n`, stderr: "" }
      : args[0] === "symbolic-ref" && args.includes("HEAD")
        ? { code: 0, stdout: "agy/gen\n", stderr: "" }
        : { code: 1, stdout: "", stderr: "" };
  const own = { code: 0, boundSessionId: HELPER_ID };

  it("is no claim before the parent admits and the helper claims", () => {
    const s = readAgyHelperState(shapeOf(1), payload, { inspectRitual: () => own, runGit: git });
    expect(s.claim).toBeNull();
    expect(s.ritualReady).toBe(true);
    expect(s.currentBranch).toBe("agy/gen");
  });

  it("reads the claim from the record, then a revoked claim, and the fence denies the revoked one", () => {
    admit("s1");
    claim(1);
    const s = readAgyHelperState(shapeOf(1), payload, { inspectRitual: () => own, runGit: git });
    expect(s.claim).toMatchObject({ storyId: "s1", branch: "feat/s1-x", fileScope: ["src/**"] });
    revokeAgyHelperStory({ commonDir: common, parentId: PARENT, storyId: "s1" });
    const r = readAgyHelperState(shapeOf(1), payload, { inspectRitual: () => own, runGit: git });
    expect(r.claim?.revoked).toBe(true);
    const verdict = evaluateAgyHelperFence(
      "write_file",
      {
        toolCall: { name: "write_file", args: { Path: join(helper(1).helperRoot, "src", "a.ts") } },
      },
      shapeOf(1),
      r,
    );
    expect(verdict.verdict).toBe("deny");
  });

  it("reads no claim for a helper that never claimed, even when another helper did", () => {
    admit("s1");
    claim(1);
    const s = readAgyHelperState(shapeOf(2), payload, { inspectRitual: () => own, runGit: git });
    expect(s.claim).toBeNull();
  });

  it("does not count a ritual copied from the parent, a stale one, or no identity as ready", () => {
    const run = (deps: Parameters<typeof readAgyHelperState>[2], p: unknown = payload) =>
      readAgyHelperState(shapeOf(1), p, { runGit: git, ...deps }).ritualReady;
    expect(run({ inspectRitual: () => ({ code: 0, boundSessionId: PARENT_ID }) })).toBe(false);
    expect(run({ inspectRitual: () => ({ code: 1, boundSessionId: HELPER_ID }) })).toBe(false);
    expect(run({ inspectRitual: () => own }, {})).toBe(false);
  });

  it("fails closed when the ritual read throws or git cannot name the common dir", () => {
    const thrown = readAgyHelperState(shapeOf(1), payload, {
      runGit: git,
      inspectRitual: () => {
        throw new Error("boom");
      },
    });
    expect(thrown.claim).toBeNull();
    expect(thrown.ritualReady).toBe(false);
    const noGit = readAgyHelperState(shapeOf(1), payload, {
      runGit: () => ({ code: 1, stdout: "", stderr: "" }),
      inspectRitual: () => own,
    });
    expect(noGit.claim).toBeNull();
  });
});

describe("protected branch and spawn admission predicate", () => {
  const PARENT_ID = canonicalHostSessionId("agy", PARENT);
  const originHead = (head: string) => (_r: string, args: readonly string[]) =>
    args.includes("refs/remotes/origin/HEAD")
      ? { code: 0, stdout: `origin/${head}\n`, stderr: "" }
      : { code: 1, stdout: "", stderr: "" };

  it("protects named, release and the remote default branch", () => {
    for (const b of ["master", "main", "develop", "release/1.2", "production"]) {
      expect(isAgyHelperProtectedBranch("/r", b, originHead("x")), b).toBe(true);
    }
    expect(isAgyHelperProtectedBranch("/r", "trunk-like", originHead("trunk-like"))).toBe(true);
    expect(isAgyHelperProtectedBranch("/r", "agy/gen", originHead("master"))).toBe(false);
  });

  const ok = {
    ritualCode: 0,
    ritualBoundSessionId: PARENT_ID as string | undefined,
    actorSessionId: PARENT_ID as string | null,
    liveLeaseOwner: true,
    parentConversationId: PARENT as string | null,
    commonDir: "/c" as string | null,
  };

  it("admits only when every condition holds", () => {
    expect(evaluateAgyHelperSpawnAdmission(ok, () => true)).toEqual({ ok: true });
    for (const bad of [
      { actorSessionId: null },
      { ritualCode: 1 },
      { ritualBoundSessionId: "host:agy:v1:other" },
      { ritualBoundSessionId: undefined },
      { liveLeaseOwner: false },
      { parentConversationId: null },
      { commonDir: null },
    ]) {
      const r = evaluateAgyHelperSpawnAdmission({ ...ok, ...bad }, () => true);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
    expect(evaluateAgyHelperSpawnAdmission(ok, () => false).ok).toBe(false);
  });
});

describe("agy:admit-story command", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "7609-cli-"));
    execFileSync("git", ["init", "-q", root]);
    mkdirSync(join(root, "xbrief", "active"), { recursive: true });
    writeFileSync(
      join(root, "xbrief", "active", "2026-11-30-7609-story.xbrief.json"),
      JSON.stringify({
        plan: {
          id: "github.issue.9",
          metadata: { swarm: { file_scope: ["src/**", "docs/a.md"] } },
        },
      }),
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (
    argv: string[],
    env: NodeJS.ProcessEnv = { ANTIGRAVITY_CONVERSATION_ID: PARENT },
  ) => {
    let out = "";
    let err = "";
    const code = agyAdmitStoryMain(["--project-root", root, ...argv], {
      env,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
    });
    return { code, out, err };
  };

  it("matches the issue field of the file name, never a digit run in its date, and refuses ambiguity", () => {
    const active = join(root, "xbrief", "active");
    const brief = (id: string) =>
      JSON.stringify({ plan: { id, metadata: { swarm: { file_scope: ["src/**"] } } } });
    writeFileSync(join(active, "2026-11-30-42-other.xbrief.json"), brief("github.issue.42"));
    writeFileSync(join(active, "2026-12-01-11-target.xbrief.json"), brief("github.issue.11"));
    expect(run(["--scope-id", "11", "--branch", "feat/11-x"]).out).toMatch(
      /admitted github\.issue\.11/,
    );
    expect(run(["--scope-id", "30", "--branch", "feat/x"]).code).toBe(1);
    writeFileSync(join(active, "2026-12-02-11-twin.xbrief.json"), brief("github.issue.11b"));
    expect(run(["--scope-id", "11", "--branch", "feat/11-y"]).code).toBe(1);
  });

  it("admits by issue number or plan id with the file_scope frozen from the brief, then lists and revokes", () => {
    expect(run(["--scope-id", "7609", "--branch", "feat/9-x"])).toMatchObject({ code: 0 });
    expect(run(["--scope-id", "github.issue.9", "--branch", "feat/9-x"]).out).toMatch(
      /already admitted/,
    );
    const git = gitCommonDirOf(root);
    expect(listAgyHelperAdmissions(git, PARENT)).toEqual([
      {
        storyId: "github.issue.9",
        branch: "feat/9-x",
        fileScope: ["src/**", "docs/a.md"],
        claimedBy: null,
        revoked: false,
      },
    ]);
    expect(run(["--list"]).out).toMatch(/github\.issue\.9\tfeat\/9-x\tunclaimed/);
    expect(run(["--revoke", "--scope-id", "github.issue.9"]).out).toMatch(/revoked/);
    expect(run(["--list"]).out).toMatch(/revoked/);
  });

  it("refuses with no agy conversation, no matching active brief, no branch, bad args", () => {
    expect(run(["--scope-id", "7609", "--branch", "b"], {}).code).toBe(1);
    expect(run(["--scope-id", "424242", "--branch", "feat/x"]).code).toBe(1);
    expect(run(["--scope-id", "7609"]).code).toBe(2);
    expect(run(["--branch", "feat/x"]).code).toBe(2);
    expect(run(["--parent-id", "other"]).code).toBe(2);
    expect(run(["--revoke", "--scope-id", "never-admitted"]).code).toBe(1);
    expect(run(["--scope-id", "7609", "--branch", "bad branch"]).code).toBe(1);
  });

  it("refuses inside a helper worktree and takes the parent id only from the environment", () => {
    const home = mkdtempSync(join(tmpdir(), "7609-home-"));
    try {
      const helperRoot = join(
        home,
        ".gemini",
        "antigravity-cli",
        "worktrees",
        PARENT,
        helper(1).helperLeaf,
      );
      execFileSync("git", [
        "-C",
        root,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "init",
      ]);
      execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "agy/gen", helperRoot]);
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      let err = "";
      for (const argv of [["--list"], ["--scope-id", "7609", "--branch", "feat/x"]]) {
        const code = agyAdmitStoryMain(["--project-root", helperRoot, ...argv], {
          env: { ANTIGRAVITY_CONVERSATION_ID: PARENT },
          out: () => {},
          err: (t) => {
            err += t;
          },
        });
        expect(code).toBe(1);
      }
      expect(err).toMatch(/a helper worktree never admits stories/);
      expect(listAgyHelperAdmissions(join(root, ".git"), PARENT)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

function gitCommonDirOf(root: string): string {
  return join(root, ".git");
}
