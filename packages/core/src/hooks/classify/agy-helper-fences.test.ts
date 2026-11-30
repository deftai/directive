import { describe, expect, it } from "vitest";
import {
  type AgyHelperFenceFs,
  type AgyHelperRecognised,
  type AgyHelperState,
  evaluateAgyHelperFence,
  NO_CLAIM_HELPER_STATE,
} from "./agy-helper-fences.js";

const HELPER = "/home/dev/.gemini/antigravity-cli/worktrees/c1/subagent-Coder-self-ab12";
const PARENT = "/work/repo";
const shape: AgyHelperRecognised = {
  kind: "helper",
  payloadRoot: HELPER,
  parentRoot: PARENT,
  conversationId: "c1",
  leaf: "subagent-Coder-self-ab12",
};
const claim = {
  storyId: "7608",
  branch: "feat/7608-story",
  fileScope: ["packages/core/src/hooks/**", "changelog.d/7608-*.md"],
};
const ready: AgyHelperState = {
  claim,
  ritualReady: true,
  currentBranch: "agy/generated-branch",
  isProtectedBranch: (b) => b === "master" || b === "main",
};

function fsWith(links: Record<string, string> = {}): AgyHelperFenceFs {
  return { realpath: (p) => links[p] ?? null };
}
const opts = { platform: "linux" as const, fs: fsWith() };

const write = (path: string, state = ready, o = opts) =>
  evaluateAgyHelperFence(
    "write_file",
    { toolCall: { name: "write_file", args: { Path: path } } },
    shape,
    state,
    o,
  );
const sh = (cmd: string, state = ready, o = opts) =>
  evaluateAgyHelperFence(
    "run_command",
    { toolCall: { name: "run_command", args: { CommandLine: cmd } } },
    shape,
    state,
    o,
  );

const denied = (v: { verdict: string }) => v.verdict === "deny";
const reason = (v: { verdict: string; reason?: string }) => v.reason ?? "";

describe("agy helper fences (#7608)", () => {
  it("allows a write inside the worktree and the claimed file_scope", () => {
    expect(write(`${HELPER}/packages/core/src/hooks/a.ts`).verdict).toBe("allow");
    expect(write("changelog.d/7608-x.md").verdict).toBe("allow");
  });

  it("denies every write with no claim, a revoked claim, no ritual, or an unknown branch", () => {
    const p = `${HELPER}/packages/core/src/hooks/a.ts`;
    expect(reason(write(p, NO_CLAIM_HELPER_STATE))).toMatch(/no claimed story/);
    expect(reason(write(p, { ...ready, claim: { ...claim, revoked: true } }))).toMatch(/revoked/);
    expect(reason(write(p, { ...ready, ritualReady: false }))).toMatch(/ritual/);
    expect(reason(write(p, { ...ready, currentBranch: null }))).toMatch(/branch is unknown/);
  });

  it("denies writes while the helper is on a protected branch", () => {
    const v = write(`${HELPER}/packages/core/src/hooks/a.ts`, {
      ...ready,
      currentBranch: "master",
    });
    expect(reason(v)).toMatch(/protected branch/);
    expect(denied(sh("git status", { ...ready, currentBranch: "main" }))).toBe(true);
  });

  it("denies a write outside the worktree and one that escapes by ..", () => {
    expect(reason(write("/tmp/x.txt"))).toMatch(/outside the helper worktree/);
    expect(reason(write(`${HELPER}/../../x.txt`))).toMatch(/outside the helper worktree/);
    expect(reason(write(`${PARENT}/packages/core/src/hooks/a.ts`))).toMatch(
      /outside the helper worktree/,
    );
  });

  it("denies a write through a link that leaves the worktree (realpath, not text)", () => {
    const o = { platform: "linux" as const, fs: fsWith({ [`${HELPER}/link`]: "/etc" }) };
    expect(reason(write(`${HELPER}/link/passwd`, ready, o))).toMatch(/outside the helper worktree/);
  });

  it("denies a write outside the claimed story's file_scope", () => {
    expect(reason(write(`${HELPER}/README.md`))).toMatch(/file_scope/);
    expect(reason(write(`${HELPER}/packages/cli/a.ts`))).toMatch(/file_scope/);
  });

  it("denies hook files in either root, .deft/ stores and .git", () => {
    const wide: AgyHelperState = { ...ready, claim: { ...claim, fileScope: ["**"] } };
    for (const p of [
      `${HELPER}/.agents/hooks.json`,
      `${HELPER}/.agents/deft-hook-aee61ba9.mjs`,
      `${HELPER}/.claude/deft-hook-aee61ba9.mjs`,
      `${PARENT}/.agents/hooks.json`,
      `${PARENT}/.agents/deft-hook-aee61ba9.mjs`,
      `${HELPER}/.deft/ritual-state.json`,
      `${HELPER}/.git`,
    ]) {
      expect(denied(write(p, wide)), p).toBe(true);
    }
    expect(reason(write(`${PARENT}/.agents/hooks.json`, wide))).toMatch(
      /hook file in the parent root/,
    );
  });

  it("denies a shell redirect and file verbs outside the fences", () => {
    expect(denied(sh("echo hi > /tmp/out.txt"))).toBe(true);
    expect(denied(sh("echo hi >> README.md"))).toBe(true);
    expect(denied(sh("cp a.txt ../../b.txt"))).toBe(true);
    expect(denied(sh("rm -rf .deft"))).toBe(true);
    expect(sh("echo hi > packages/core/src/hooks/out.txt").verdict).toBe("allow");
    expect(sh("pnpm test 2>&1 > /dev/null").verdict).toBe("allow");
  });

  it("allows git's own writes for the helper's own branch, rename and push included", () => {
    for (const c of [
      "git add -A",
      'git commit -m "x"',
      "git status && git diff",
      "git branch -m feat/7608-story",
      "git branch -m agy/generated-branch feat/7608-story",
      "git push -u origin feat/7608-story",
      "git push origin HEAD",
      "git push origin HEAD:refs/heads/feat/7608-story",
    ]) {
      expect(sh(c).verdict, c).toBe("allow");
    }
  });

  it("denies a ref update to another branch and git writes off the allow list", () => {
    for (const c of [
      "git branch -m other-name",
      "git branch -m master feat/7608-story",
      "git branch -f master HEAD",
      "git branch -D feat/other",
      "git push origin master",
      "git push origin HEAD:master",
      "git push --force origin feat/7608-story",
      "git push --delete origin feat/7608-story",
      "git push origin +feat/7608-story",
      "git update-ref refs/heads/master HEAD",
      "git tag v1",
      "git stash",
      "git config user.name x",
      "git checkout -b other",
      "git -C /work/repo commit -m x",
      "git status && git update-ref -d refs/heads/x",
    ]) {
      expect(denied(sh(c)), c).toBe(true);
    }
  });

  it("denies any spawn from inside a helper, with or without a claim", () => {
    for (const name of ["invoke_subagent", "run_workflow", "swarm"]) {
      const v = evaluateAgyHelperFence(name, {}, shape, ready, opts);
      expect(reason(v)).toMatch(/never spawns/);
    }
  });

  it("does not gate a tool that changes nothing", () => {
    expect(
      evaluateAgyHelperFence("read_file", {}, shape, NO_CLAIM_HELPER_STATE, opts).verdict,
    ).toBe("allow");
  });

  it("denies an unreadable write target", () => {
    expect(
      denied(
        evaluateAgyHelperFence(
          "write_file",
          { toolCall: { name: "write_file", args: {} } },
          shape,
          ready,
          opts,
        ),
      ),
    ).toBe(true);
  });

  it("folds case on win32 so a case change cannot leave the worktree check", () => {
    const winShape: AgyHelperRecognised = {
      ...shape,
      payloadRoot:
        "C:\\Users\\dev\\.gemini\\antigravity-cli\\worktrees\\c1\\subagent-Coder-self-ab12",
      parentRoot: "C:\\src\\repo",
    };
    const o = { platform: "win32" as const, fs: fsWith() };
    const w = (p: string) =>
      evaluateAgyHelperFence(
        "write_file",
        { toolCall: { name: "write_file", args: { Path: p } } },
        winShape,
        ready,
        o,
      );
    expect(
      w(
        "c:\\users\\DEV\\.gemini\\antigravity-cli\\worktrees\\c1\\subagent-Coder-self-ab12\\changelog.d\\7608-a.md",
      ).verdict,
    ).toBe("allow");
    expect(denied(w("C:\\Users\\dev\\other.txt"))).toBe(true);
    expect(denied(w("C:\\src\\repo\\.agents\\hooks.json"))).toBe(true);
  });
});
