import { describe, expect, it } from "vitest";
import {
  type AgyHelperFenceFs,
  type AgyHelperRecognised,
  type AgyHelperState,
  evaluateAgyHelperFence,
  isAgyHelperSetupCommand,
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

  it("follows a link before a following .. (link/../x is judged where the shell writes it)", () => {
    const o = { platform: "linux" as const, fs: fsWith({ [`${HELPER}/link`]: "/tmp/other" }) };
    expect(reason(write(`${HELPER}/link/../packages/core/src/hooks/x.ts`, ready, o))).toMatch(
      /outside the helper worktree/,
    );
    expect(denied(sh("touch link/../packages/core/src/hooks/x", ready, o))).toBe(true);
  });

  it("denies commands that move the checked directory or git's repository", () => {
    const f = "packages/core/src/hooks/x";
    expect(reason(sh(`cd /tmp && touch ${f}`))).toMatch(/changes the directory/);
    expect(denied(sh(`pushd /tmp; touch ${f}`))).toBe(true);
    expect(denied(sh("GIT_DIR=/work/repo/.git git commit -m x"))).toBe(true);
    expect(denied(sh("GIT_WORK_TREE=/work/repo git add -A"))).toBe(true);
    expect(denied(sh("export GIT_DIR=/x; git status"))).toBe(true);
  });

  it("checks redirects and the files of allowed git verbs", () => {
    expect(denied(sh("git status > /tmp/out"))).toBe(true);
    expect(denied(sh("git rm -- README.md"))).toBe(true);
    expect(denied(sh("git rm -- .agents/hooks.json"))).toBe(true);
    expect(denied(sh("git mv packages/core/src/hooks/a.ts /tmp/a.ts"))).toBe(true);
    expect(sh("git rm -- packages/core/src/hooks/a.ts").verdict).toBe("allow");
  });

  it("splits a background & so the next command is judged, and keeps 2>&1 whole", () => {
    expect(denied(sh("true & git push origin master"))).toBe(true);
    expect(denied(sh("sleep 1 & git branch -f master HEAD"))).toBe(true);
    expect(sh("pnpm test 2>&1 | cat").verdict).toBe("allow");
    expect(sh("git status &> /dev/null").verdict).toBe("allow");
  });

  it("denies a rebase of a branch that is not the helper's own", () => {
    expect(denied(sh("git rebase master other-branch"))).toBe(true);
    expect(sh("git rebase master").verdict).toBe("allow");
    expect(sh("git rebase master feat/7608-story").verdict).toBe("allow");
  });

  it("checks the files a copy creates inside a destination directory", () => {
    const wide: AgyHelperState = {
      ...ready,
      claim: { ...claim, fileScope: [".agents/**", "src/**"] },
    };
    expect(denied(sh("cp -t .agents /tmp/hooks.json", wide))).toBe(true);
    expect(denied(sh("cp /tmp/hooks.json .agents/", wide))).toBe(true);
    expect(sh("cp /tmp/a.ts src/", wide).verdict).toBe("allow");
  });

  it("allows a copy to a file path that matches the glob, and checks an existing directory", () => {
    expect(sh("cp /tmp/template changelog.d/7608-x.md").verdict).toBe("allow");
    const wide: AgyHelperState = { ...ready, claim: { ...claim, fileScope: [".agents/**"] } };
    const o = {
      platform: "linux" as const,
      fs: { realpath: () => null, isDir: (p: string) => p === `${HELPER}/.agents` },
    };
    expect(denied(sh("cp /tmp/hooks.json .agents", wide, o))).toBe(true);
    expect(sh("cp /tmp/x.json .agents/x.json", wide, o).verdict).toBe("allow");
  });

  it("allows a rebase with --onto and still denies another branch", () => {
    expect(sh("git rebase --onto master old-base").verdict).toBe("allow");
    expect(sh("git rebase --onto master old-base feat/7608-story").verdict).toBe("allow");
    expect(denied(sh("git rebase --onto master old-base other-branch"))).toBe(true);
  });

  it("reads copy and move arguments as source and destination", () => {
    const f = "packages/core/src/hooks";
    expect(sh(`cp /tmp/template ${f}/new.ts`).verdict).toBe("allow");
    expect(denied(sh(`cp --target-directory=/tmp ${f}/a.ts`))).toBe(true);
    expect(denied(sh(`cp -t /tmp ${f}/a.ts`))).toBe(true);
    expect(sh(`cp -t ${f} /tmp/template`).verdict).toBe("allow");
    expect(denied(sh(`mv ${f}/a.ts /tmp/a.ts`))).toBe(true);
    expect(denied(sh(`mv /tmp/a.ts ${f}/a.ts`))).toBe(true);
    expect(denied(sh(`cp -Z a ${f}/b`))).toBe(true);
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
      "git branch -M feat/7608-story",
      "git branch -M agy/generated-branch feat/7608-story",
      "git branch -m -f agy/generated-branch feat/7608-story",
      "git branch --move --force agy/generated-branch feat/7608-story",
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

describe("helper setup command exception (#7609)", () => {
  const noState: AgyHelperState = {
    claim: null,
    ritualReady: false,
    currentBranch: null,
    isProtectedBranch: () => true,
  };
  const run = (command: string, state: AgyHelperState = noState) =>
    evaluateAgyHelperFence(
      "run_command",
      { toolCall: { name: "run_command", args: { CommandLine: command } } },
      shape,
      state,
      opts,
    );

  it("accepts one plain session:start / session:ready with the few allowed flags", () => {
    for (const c of [
      "deft session:start",
      "deft session:ready",
      "directive session:start --rearm",
      "deft session:ready --session-id=host:agy:v1:abc",
      "deft session:start --session-id host:agy:v1:abc --posture mutation",
      "deft session:start --json --quiet --defer-owed",
      "deft verify:session-ritual -- --tier=gated",
      "deft verify:session-ritual --tier gated --json",
    ]) {
      expect(isAgyHelperSetupCommand(c), c).toBe(true);
    }
  });

  it("refuses everything outside that narrow set", () => {
    for (const c of [
      "deft session:start --project-root C:/x",
      "deft session:start --project-root=C:/x",
      "deft session:start --out-file x",
      "deft session:start --session-id",
      "deft session:start --session-id ;rm",
      "deft session:start > x",
      "deft session:start 2>&1",
      "deft session:start | tee x",
      "deft session:start && rm -rf .",
      "deft session:start; rm x",
      "deft session:start $(whoami)",
      "FOO=1 deft session:start",
      "sudo deft session:start",
      "node deft session:start",
      "deft session:startx",
      "deft session:start extra",
      "deft swarm:pre-dispatch --scope-id x",
      "deft agy:admit-story --scope-id 1 --branch b",
      "deft",
      "",
    ]) {
      expect(isAgyHelperSetupCommand(c), c).toBe(false);
    }
  });

  it("lets an unclaimed, unready helper run only its own setup", () => {
    expect(run("deft session:start").verdict).toBe("allow");
    expect(run("deft session:ready --rearm").verdict).toBe("allow");
    for (const c of [
      "deft session:start --project-root C:/x",
      "git commit -m x",
      "echo hi > a.txt",
      "deft agy:admit-story --scope-id 1 --branch b",
    ]) {
      expect(run(c).verdict, c).toBe("deny");
    }
  });

  it("still denies a file write and any spawn before the setup", () => {
    for (const name of ["write_file", "edit_file"]) {
      expect(
        evaluateAgyHelperFence(
          name,
          { toolCall: { name, args: { Path: `${HELPER}/a.ts`, Content: "x" } } },
          shape,
          noState,
          opts,
        ).verdict,
      ).toBe("deny");
    }
    expect(
      evaluateAgyHelperFence(
        "invoke_subagent",
        { toolCall: { name: "invoke_subagent", args: { TypeName: "self", Workspace: "share" } } },
        shape,
        ready,
        opts,
      ).verdict,
    ).toBe("deny");
  });

  it("denies a claimed helper that runs agy:admit-story", () => {
    for (const c of ["deft agy:admit-story --scope-id 1 --branch b", "deft agy-admit-story"]) {
      expect(run(c, ready).verdict, c).toBe("deny");
    }
  });

  it("denies PowerShell Remove-Item and full file cmdlets targeting parent or own hook files (#7793)", () => {
    for (const c of [
      `Remove-Item ${PARENT}/.agents/hooks.json`,
      `Remove-Item -Force -Path ${PARENT}/.agents/deft-hook.mjs`,
      `Remove-Item -LiteralPath:${PARENT}/.agents/hooks.json`,
      "Remove-Item .agents/hooks.json",
      "Remove-Item .agents/deft-hook.mjs",
      `Copy-Item a.ts -Destination ${PARENT}/.agents/hooks.json`,
      `Move-Item .agents/hooks.json a.ts`,
      `Clear-Content .agents/hooks.json`,
      `Rename-Item .agents/hooks.json hooks.bak`,
    ]) {
      const verdict = run(c, ready);
      expect(verdict.verdict, c).toBe("deny");
    }
  });
});
