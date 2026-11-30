/**
 * #7609: end to end, an unclaimed, unready agy helper takes its first `session:start`
 * (claim, ritual state, occupancy lease, applying-host record) to its first allowed
 * write inside its story's `file_scope`. Before that setup succeeds every other helper
 * write is denied, and the parent's lease and applying-host record never change.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decideHook, type HookPolicySeams } from "../hooks/index.js";
import type { EnvironmentContext } from "../platform/shell-context.js";
import { admitAgyHelperStory, readAgyHelperClaim } from "../swarm/agy-helper-record.js";
import { readStoryBindingRecord } from "../swarm/story-binding-record.js";
import { canonicalHostSessionId } from "./host-session-owner.js";
import { applyWorktreeOccupancy, readApplyingHost, readOccupancy } from "./occupancy.js";
import { readRitualState } from "./ritual-sentinel.js";
import { runSessionStart, type SessionStartOptions } from "./session-start.js";

const PARENT_CONV = "4432514a-f897-4dbf-9276-b9d8aca01eb7";
const HELPER_CONV = "9f1c2d3e-aaaa-4bbb-8ccc-0123456789ab";
const PARENT_ID = canonicalHostSessionId("agy", PARENT_CONV);
const HELPER_ID = canonicalHostSessionId("agy", HELPER_CONV);
const LEAF = "subagent-Coder-self-a1b2c3d4";
const STORY = "github.issue.1";

const environment: EnvironmentContext = {
  hostPlatform: "darwin",
  shell: { name: "zsh", path: "/bin/zsh", kind: "default", source: "SHELL" },
};

let base: string;
let parent: string;
let helper: string;
let common: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "7609-e2e-"));
  const home = join(base, "home");
  parent = join(base, "repo");
  mkdirSync(parent, { recursive: true });
  execFileSync("git", ["init", "-q", parent]);
  common = join(parent, ".git");
  helper = join(home, ".gemini", "antigravity-cli", "worktrees", PARENT_CONV, LEAF);
  // A real linked worktree: the shared gates run `git rev-parse --git-common-dir`.
  execFileSync("git", [
    "-C",
    parent,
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
  execFileSync("git", ["-C", parent, "worktree", "add", "-q", "-b", "agy/gen", helper]);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function startOptions(root: string, sessionId: string): SessionStartOptions {
  return {
    sessionId,
    writeHistory: false,
    runGit: (_r, args) =>
      args[0] === "rev-parse" && args.includes("HEAD")
        ? { code: 0, stdout: "deadbeef", stderr: "" }
        : args[0] === "rev-parse" && args.includes("--show-toplevel")
          ? { code: 0, stdout: root, stderr: "" }
          : { code: 1, stdout: "", stderr: "" },
    verifyTools: () => ({ exitCode: 0 }),
    runTriageWelcome: () => ({ exitCode: 0 }),
    probeEnvironment: () => environment,
    env: {},
  } as SessionStartOptions;
}

const admit = (storyId = STORY) =>
  admitAgyHelperStory({
    commonDir: common,
    parentId: PARENT_CONV,
    storyId,
    branch: "feat/1-x",
    fileScope: ["src/**"],
  });

const readyRitual = (bound: string) => ({
  code: 0,
  message: "OK",
  tier: "gated",
  statePath: "/ritual-state.json",
  bypassed: false,
  wouldFailCode: null,
  posture: "mutation" as const,
  ritualStateRequired: true,
  boundSessionId: bound,
});

function helperCall(name: string, args: Record<string, unknown>, seams: HookPolicySeams = {}) {
  return decideHook(
    {
      host: "agy",
      event: "tool.before",
      projectRoot: helper,
      payload: {
        conversationId: HELPER_CONV,
        cwd: helper,
        workspacePaths: [helper, parent],
        toolCall: { id: "c", name, args },
      },
      environ: {},
    },
    seams,
  );
}

describe("agy helper first session:start (#7609)", () => {
  it("refuses a helper session:start with no admitted story and writes nothing", () => {
    const r = runSessionStart(helper, startOptions(helper, HELPER_ID));
    expect(r.code).toBe(2);
    expect(r.lines.join("\n")).toMatch(/no admitted, unclaimed story/);
    expect(existsSync(join(helper, ".deft", "ritual-state.json"))).toBe(false);
    expect(readOccupancy(helper)).toBeNull();
  });

  it("claims one story, writes the helper's own state, and leaves the parent's untouched", () => {
    applyWorktreeOccupancy(parent, { sessionId: PARENT_ID, intent: "mutation" });
    const parentLease = readFileSync(join(parent, ".deft", "occupancy.json"), "utf8");
    const parentHost = readApplyingHost(parent);
    admit();
    const r = runSessionStart(helper, startOptions(helper, HELPER_ID));
    expect(r.lines.join("\n")).toMatch(/claimed story github\.issue\.1/);
    expect(
      readAgyHelperClaim({
        commonDir: common,
        parentId: PARENT_CONV,
        helperRoot: helper,
        helperLeaf: LEAF,
      })?.storyId,
    ).toBe(STORY);
    const bound = readStoryBindingRecord(helper, common);
    expect(bound.ok && bound.record?.story_id).toBe(STORY);
    expect(readOccupancy(helper)?.sessionId).toBe(HELPER_ID);
    expect(readRitualState(helper)).not.toBeNull();
    // The parent's lease and applying-host record are byte for byte the same.
    expect(readFileSync(join(parent, ".deft", "occupancy.json"), "utf8")).toBe(parentLease);
    expect(readApplyingHost(parent)).toEqual(parentHost);
    // The parent can claim again on its own checkout while the helper holds a lease.
    const again = applyWorktreeOccupancy(parent, { sessionId: PARENT_ID, intent: "mutation" });
    expect(again.code).toBe(0);
  });

  it("is idempotent for the same helper and never claims a second story", () => {
    admit();
    admit("github.issue.2");
    runSessionStart(helper, startOptions(helper, HELPER_ID));
    const again = runSessionStart(helper, startOptions(helper, HELPER_ID));
    expect(again.lines.join("\n")).toMatch(/holds story github\.issue\.1/);
    expect(
      readAgyHelperClaim({
        commonDir: common,
        parentId: PARENT_CONV,
        helperRoot: helper,
        helperLeaf: LEAF,
      })?.storyId,
    ).toBe(STORY);
  });

  it("refuses a claim made after the helper's own ritual is already ready", () => {
    admit();
    const r = runSessionStart(helper, {
      ...startOptions(helper, HELPER_ID),
      agyHelperRitualReady: () => true,
    });
    expect(r.code).toBe(2);
    expect(r.lines.join("\n")).toMatch(/already ready/);
    expect(
      readAgyHelperClaim({
        commonDir: common,
        parentId: PARENT_CONV,
        helperRoot: helper,
        helperLeaf: LEAF,
      }),
    ).toBeNull();
  });

  it("does not treat a ritual copied from the parent as ready (so the first claim still works)", () => {
    admit();
    const r = runSessionStart(helper, {
      ...startOptions(helper, HELPER_ID),
      agyHelperRitualReady: () => false,
    });
    expect(r.lines.join("\n")).toMatch(/claimed story/);
  });

  it("denies every helper write before the setup, and allows the first write in file_scope after", () => {
    const seams: HookPolicySeams = {
      verifyRitual: () => readyRitual(HELPER_ID),
      inspectRitual: () => readyRitual(HELPER_ID),
      inspectScope: () => ({ ready: true, path: "/story.xbrief.json", message: "OK" }),
      loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      runningInsideDeftRepo: () => true,
    };
    const write = { Path: join(helper, "src", "a.ts"), Content: "x" };
    // A custom unmanaged header, so the first-ship placeholder gate is not in play.
    for (const dir of [helper, parent]) {
      writeFileSync(join(dir, "AGENTS.md"), "# Project\n\nA real one-line description.\n");
    }
    // The story's active brief is in the helper's checkout (copied or committed).
    mkdirSync(join(helper, "xbrief", "active"), { recursive: true });
    writeFileSync(
      join(helper, "xbrief", "active", "2026-11-30-1-story.xbrief.json"),
      JSON.stringify({
        xBRIEFInfo: { version: "0.8" },
        plan: { id: STORY, title: "story", status: "running", items: [] },
      }),
    );
    // Unclaimed and unready: the write, other shell commands and a setup-lookalike are denied.
    expect(helperCall("write_file", write, seams).verdict).toBe("deny");
    expect(helperCall("run_command", { CommandLine: "git commit -m x" }, seams).verdict).toBe(
      "deny",
    );
    expect(
      helperCall("run_command", { CommandLine: "deft session:start --project-root C:/x" }, seams)
        .verdict,
    ).toBe("deny");
    // The helper's own setup command is allowed through the fence.
    expect(
      helperCall("run_command", { CommandLine: `deft session:start --session-id=${HELPER_ID}` }, {})
        .code,
    ).not.toBe("spawn-not-ready");
    // So is the ritual verification that finishes the gated ritual after session:start.
    const verify = helperCall(
      "run_command",
      { CommandLine: "deft verify:session-ritual -- --tier=gated" },
      {},
    );
    expect(verify.message).not.toMatch(/helper fence/);
    // Run the setup, then the first write inside file_scope passes the fence.
    admit();
    const started = runSessionStart(helper, startOptions(helper, HELPER_ID));
    expect(started.lines.join("\n")).toMatch(/claimed story/);
    const allowed = helperCall("write_file", write, seams);
    expect(allowed.message).not.toMatch(/helper fence/);
    expect(allowed.code).not.toBe("spawn-not-ready");
    expect(`${allowed.code}: ${allowed.message}`).toMatch(/^write-ready/);
    // Both hook runs (agy fires the helper-root hook, then the parent-root hook) reach
    // the same verdict for the same call, so neither run can undo the other.
    const parentRun = decideHook(
      {
        host: "agy",
        event: "tool.before",
        projectRoot: parent,
        payload: {
          conversationId: HELPER_CONV,
          cwd: helper,
          workspacePaths: [helper, parent],
          toolCall: { id: "c", name: "write_file", args: write },
        },
        environ: {},
      },
      seams,
    );
    expect(parentRun.verdict).toBe(allowed.verdict);
    // A write outside file_scope is still a fence deny.
    const outside = helperCall(
      "write_file",
      { Path: join(helper, "docs", "a.md"), Content: "x" },
      seams,
    );
    expect(outside.verdict).toBe("deny");
    expect(outside.message).toMatch(/file_scope/);
  });
});
