/**
 * #7606: agy calls under the Antigravity worktrees folder. A helper shape and an
 * unknown shape both deny every gated write and spawn; copied ready state in the
 * helper worktree changes nothing; an ordinary agy session is unchanged.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decideHook } from "./dispatcher.js";

const ID = "6c1f0d3e-1111-4222-8333-444455556666";
const LEAF = "subagent-Coder-self-a1b2c3d4";

let base: string;
let home: string;
let parent: string;
let helper: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "7606-"));
  home = join(base, "home");
  parent = join(base, "repo");
  helper = join(home, ".gemini", "antigravity-cli", "worktrees", ID, LEAF);
  const gitdir = join(parent, ".git", "worktrees", LEAF);
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(gitdir, "commondir"), "../..\n");
  mkdirSync(helper, { recursive: true });
  writeFileSync(join(helper, ".git"), `gitdir: ${gitdir}\n`);
  // Copied ready state in the helper worktree must never be read.
  mkdirSync(join(helper, ".deft"), { recursive: true });
  writeFileSync(join(helper, ".deft", "session-ritual.json"), "{}");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function agyCall(
  name: string,
  args: Record<string, unknown>,
  workspacePaths: string[],
  cwd = workspacePaths[0],
) {
  return decideHook(
    {
      host: "agy",
      event: "tool.before",
      projectRoot: workspacePaths[0] ?? parent,
      payload: { cwd, workspacePaths, toolCall: { name, args } },
    },
    {},
  );
}

describe("agy helper dir (#7606)", () => {
  it("denies a write, a shell command and a spawn from a valid helper shape", () => {
    const ws = [helper, parent];
    for (const [name, args] of [
      ["write_file", { Path: join(helper, "a.txt"), Content: "x" }],
      ["run_command", { CommandLine: "echo hi" }],
      ["invoke_subagent", { TypeName: "self", Workspace: "share" }],
      ["invoke_subagent", { TypeName: "research" }],
    ] as const) {
      const d = agyCall(name, args, ws);
      expect(d.verdict).toBe("deny");
      expect(d.message).toMatch(/helper/i);
    }
  });

  it("denies the same calls from an unmatched shape and from a deleted parent", () => {
    const wrongLeaf = join(home, ".gemini", "antigravity-cli", "worktrees", ID, "oddname");
    mkdirSync(wrongLeaf, { recursive: true });
    const d1 = agyCall("write_file", { Path: join(wrongLeaf, "a"), Content: "x" }, [
      wrongLeaf,
      parent,
    ]);
    expect(d1.verdict).toBe("deny");
    expect(d1.message).toMatch(/does not match the helper shape/);
    rmSync(parent, { recursive: true, force: true });
    const d2 = agyCall("edit_file", { Path: join(helper, "a"), Target: "a", Replacement: "b" }, [
      helper,
      parent,
    ]);
    expect(d2.verdict).toBe("deny");
    expect(d2.message).toMatch(/does not match the helper shape/);
  });

  it("does not let copied .deft state in the helper make it ready", () => {
    const d = agyCall("write_file", { Path: join(helper, "a"), Content: "x" }, [helper, parent]);
    expect(d.verdict).toBe("deny");
  });

  it("leaves read-only tools alone under the folder", () => {
    const d = agyCall("read_file", { Path: join(helper, "a") }, [helper, parent]);
    expect(d.code).not.toBe("spawn-not-ready");
  });

  it("does not touch an ordinary agy session outside the folder", () => {
    const d = agyCall("invoke_subagent", { TypeName: "research" }, [parent]);
    expect(d).toMatchObject({ verdict: "allow", code: "spawn-explore-ready" });
  });
});
