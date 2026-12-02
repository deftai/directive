/**
 * #7608: helper fences in the dispatcher. With no claim every helper write is denied;
 * a claimed helper is fenced to its worktree and file_scope; a deny is final in either
 * run order (helper-root run first or parent-root run first); a lifecycle rewrite that
 * meets its own earlier overwrite leaves the command unchanged.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgyHelperState } from "./classify/agy-helper-fences.js";
import { rewriteAgyExactLifecycleCommand } from "./classify/host-session-identity.js";
import { decideHook } from "./dispatcher.js";

const ID = "6c1f0d3e-1111-4222-8333-444455556666";
const LEAF = "subagent-Coder-self-a1b2c3d4";

let base: string;
let home: string;
let parent: string;
let helper: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "7608-"));
  home = join(base, "home");
  parent = join(base, "repo");
  helper = join(home, ".gemini", "antigravity-cli", "worktrees", ID, LEAF);
  const gitdir = join(parent, ".git", "worktrees", LEAF);
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(gitdir, "commondir"), "../..\n");
  mkdirSync(helper, { recursive: true });
  writeFileSync(join(helper, ".git"), `gitdir: ${gitdir}\n`);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const claimed = (over: Partial<AgyHelperState> = {}): AgyHelperState => ({
  claim: { storyId: "7608", branch: "feat/7608-x", fileScope: ["src/**"] },
  ritualReady: true,
  currentBranch: "agy/gen",
  isProtectedBranch: (b) => b === "master",
  ...over,
});

function call(name: string, args: Record<string, unknown>, root: string, state?: AgyHelperState) {
  return decideHook(
    {
      host: "agy",
      event: "tool.before",
      projectRoot: root,
      payload: { cwd: helper, workspacePaths: [helper, parent], toolCall: { name, args } },
    },
    state === undefined ? {} : { agyHelperState: () => state },
  );
}

describe("agy helper fences in the dispatcher (#7608)", () => {
  it("denies every helper write with no claim record (fail closed)", () => {
    for (const [n, a] of [
      ["write_file", { Path: join(helper, "src", "a.ts"), Content: "x" }],
      ["run_command", { CommandLine: "git commit -m x" }],
    ] as const) {
      const d = call(n, a, helper);
      expect(d.verdict).toBe("deny");
      expect(d.message).toMatch(/no claimed story/);
    }
  });

  it("denies a claimed helper's write outside file_scope, outside its worktree and into hook files", () => {
    const cases: [string, RegExp][] = [
      [join(helper, "docs", "a.md"), /file_scope/],
      [join(base, "elsewhere.txt"), /outside the helper worktree/],
      [join(helper, ".agents", "hooks.json"), /hook file|file_scope/],
      [join(parent, ".agents", "hooks.json"), /outside the helper worktree|hook file/],
    ];
    for (const [p, re] of cases) {
      const d = call("write_file", { Path: p, Content: "x" }, helper, claimed());
      expect(d.verdict, p).toBe("deny");
      expect(d.message).toMatch(re);
    }
  });

  it("denies a claimed helper on a protected branch, with no ritual, and a spawn", () => {
    const w = { Path: join(helper, "src", "a.ts"), Content: "x" };
    expect(call("write_file", w, helper, claimed({ currentBranch: "master" })).message).toMatch(
      /protected branch/,
    );
    expect(call("write_file", w, helper, claimed({ ritualReady: false })).message).toMatch(
      /ritual/,
    );
    expect(
      call("invoke_subagent", { TypeName: "self", Workspace: "share" }, helper, claimed()).message,
    ).toMatch(/never spawns/);
  });

  it("denies a ref update to another branch from a claimed helper", () => {
    const d = call("run_command", { CommandLine: "git push origin master" }, helper, claimed());
    expect(d.verdict).toBe("deny");
    expect(d.message).toMatch(/branch other than the helper's own/);
  });

  it("reaches the same deny from the helper-root run and the parent-root run, in either order", () => {
    const args = { Path: join(helper, "docs", "a.md"), Content: "x" };
    const state = claimed();
    const a1 = call("write_file", args, helper, state);
    const b1 = call("write_file", args, parent, state);
    const b2 = call("write_file", args, parent, state);
    const a2 = call("write_file", args, helper, state);
    for (const d of [a1, b1, b2, a2]) {
      expect(d.verdict).toBe("deny");
      expect(d.code).toBe(a1.code);
      expect(d.message).toBe(a1.message);
    }
  });

  it("leaves a lifecycle command unchanged when it already carries its own rewrite", () => {
    const owner = "host:agy:v1:abcdef";
    const payload = (command: string) => ({
      toolCall: { name: "run_command", args: { CommandLine: command } },
    });
    const first = rewriteAgyExactLifecycleCommand(payload("deft session:start"), owner);
    if (first === null || first.kind !== "rewrite") throw new Error("expected a rewrite");
    expect(rewriteAgyExactLifecycleCommand(payload(first.overwrite.CommandLine), owner)).toBeNull();
  });
});
