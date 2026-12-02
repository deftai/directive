import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AgyHelperRecognised,
  type AgyHelperState,
  evaluateAgyHelperFence,
} from "./agy-helper-fences.js";

// #7610: the delivery path of an agy helper. The fence admits only the plain rename
// of the helper's own branch to the story branch; git itself refuses an existing name.

const HELPER = "/home/dev/.gemini/antigravity-cli/worktrees/c1/subagent-Coder-self-ab12";
const shape: AgyHelperRecognised = {
  kind: "helper",
  payloadRoot: HELPER,
  parentRoot: "/work/repo",
  conversationId: "c1",
  leaf: "subagent-Coder-self-ab12",
};
const state: AgyHelperState = {
  claim: { storyId: "7610", branch: "feat/7610-story", fileScope: ["docs/**"] },
  ritualReady: true,
  currentBranch: "subagent-Coder-self-ab12",
  isProtectedBranch: (b) => b === "master" || b === "main",
};
const opts = { platform: "linux" as const, fs: { realpath: () => null } };
const sh = (cmd: string) =>
  evaluateAgyHelperFence(
    "run_command",
    { toolCall: { name: "run_command", args: { CommandLine: cmd } } },
    shape,
    state,
    opts,
  );

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

describe("agy helper delivery (#7610)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "deft-7610-"));
    git(dir, "init", "-q", "-b", "master");
    git(dir, "config", "user.email", "t@example.test");
    git(dir, "config", "user.name", "t");
    writeFileSync(join(dir, "a.txt"), "a");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-q", "-m", "init");
    git(dir, "branch", "subagent-Coder-self-ab12");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("admits the plain rename of the helper's own branch to the story branch", () => {
    expect(sh("git branch -m subagent-Coder-self-ab12 feat/7610-story").verdict).toBe("allow");
    expect(sh("git branch -m feat/7610-story").verdict).toBe("allow");
    expect(sh("git push -u origin feat/7610-story").verdict).toBe("allow");
    expect(sh('gh pr create --title "x" --body-file body.md').verdict).toBe("allow");
  });

  it("denies the forcing rename and a rename to any other name", () => {
    expect(sh("git branch -M subagent-Coder-self-ab12 feat/7610-story").verdict).toBe("deny");
    expect(sh("git branch -m -f subagent-Coder-self-ab12 feat/7610-story").verdict).toBe("deny");
    expect(sh("git branch -m subagent-Coder-self-ab12 master").verdict).toBe("deny");
    expect(sh("git branch -m master feat/7610-story").verdict).toBe("deny");
  });

  it("git itself refuses the plain rename when the story branch name exists", () => {
    git(dir, "branch", "feat/7610-story");
    expect(() => git(dir, "branch", "-m", "subagent-Coder-self-ab12", "feat/7610-story")).toThrow(
      /already exists/,
    );
    // The existing branch and the helper's branch are both untouched.
    const names = git(dir, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);
    expect(names).toEqual(expect.arrayContaining(["feat/7610-story", "subagent-Coder-self-ab12"]));
  });

  it("moves only the helper's own ref when the name is free", () => {
    git(dir, "branch", "-m", "subagent-Coder-self-ab12", "feat/7610-story");
    const names = git(dir, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);
    expect(names.sort()).toEqual(["feat/7610-story", "master"]);
  });
});
