/**
 * #7609: admission of the agy write-capable helper spawn (`TypeName: "self"` +
 * `Workspace: "share"`). Allowed only with the parent's ready gated ritual bound to its
 * own id, a live lease it owns and an admitted, unclaimed story. Every mismatch denies.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalHostSessionId } from "../session/host-session-owner.js";
import { applyWorktreeOccupancy } from "../session/occupancy.js";
import {
  admitAgyHelperStory,
  claimAgyHelperStory,
  revokeAgyHelperStory,
} from "../swarm/agy-helper-record.js";
import { decideHook, type HookPolicySeams } from "./index.js";

const PARENT_CONV = "4432514a-f897-4dbf-9276-b9d8aca01eb7";
const OTHER_CONV = "9f1c2d3e-aaaa-4bbb-8ccc-0123456789ab";
const PARENT = canonicalHostSessionId("agy", PARENT_CONV);
const OTHER = canonicalHostSessionId("agy", OTHER_CONV);
const LEAF = "subagent-Coder-self-a1b2c3d4";

let base: string;
let home: string;
let parent: string;
let common: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "7609-adm-"));
  home = join(base, "home");
  parent = join(base, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(parent, { recursive: true });
  execFileSync("git", ["init", "-q", parent]);
  common = join(parent, ".git");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const ritual = (code: number, bound: string | null = PARENT) => ({
  code,
  message: code === 0 ? "OK" : "not ready",
  tier: "gated",
  statePath: "/ritual-state.json",
  bypassed: false,
  wouldFailCode: null,
  posture: "mutation" as const,
  ritualStateRequired: true,
  boundSessionId: bound ?? undefined,
});

function spawn(
  args: Record<string, unknown>,
  seams: HookPolicySeams = { verifyRitual: () => ritual(0) },
  name = "invoke_subagent",
) {
  return decideHook(
    {
      host: "agy",
      event: "tool.before",
      projectRoot: parent,
      payload: {
        conversationId: PARENT_CONV,
        cwd: parent,
        workspacePaths: [parent],
        toolCall: { id: "c1", name, args },
      },
      environ: {},
    },
    seams,
  );
}

const PAIR = { TypeName: "self", Workspace: "share" };

function admit(storyId = "s1") {
  const r = admitAgyHelperStory({
    commonDir: common,
    parentId: PARENT_CONV,
    storyId,
    branch: `feat/${storyId}-x`,
    fileScope: ["src/**"],
  });
  expect(r.ok).toBe(true);
}

const lease = (sessionId = PARENT) =>
  applyWorktreeOccupancy(parent, { sessionId, intent: "mutation" });

describe("agy helper spawn admission (#7609)", () => {
  it("allows exactly self + share with a ready ritual, a live lease and an admitted story", () => {
    admit();
    lease();
    const d = spawn(PAIR);
    expect(d).toMatchObject({ verdict: "allow", code: "spawn-ready" });
  });

  it("admits other native TypeName / Workspace combinations with advisory context (#7734)", () => {
    admit();
    lease();
    const cases: Record<string, unknown>[] = [
      { TypeName: "self", Workspace: "branch" },
      { TypeName: "self", Workspace: "inherit" },
      { TypeName: "self" },
      { TypeName: "self", Workspace: "Share" },
      { TypeName: "self", Workspace: "share " },
      { TypeName: "self", Workspace: "" },
      { TypeName: "self", Workspace: null },
      { TypeName: "Self", Workspace: "share" },
      { TypeName: "browser", Workspace: "share" },
      { TypeName: "image-generator", Workspace: "share" },
      { TypeName: "research", Workspace: "share" },
      { TypeName: "research", Workspace: "branch" },
      { Workspace: "share" },
    ];
    for (const args of cases) {
      const d = spawn(args);
      expect(d, JSON.stringify(args)).toMatchObject({ verdict: "allow", code: "spawn-ready" });
      expect(d.message, JSON.stringify(args)).toMatch(/Warning:.*#7734/);
    }
  });

  it("admits run_workflow and swarm with advisory context (#7734)", () => {
    admit();
    lease();
    for (const name of ["run_workflow", "swarm"]) {
      const d = spawn(PAIR, undefined, name);
      expect(d, name).toMatchObject({ verdict: "allow", code: "spawn-ready" });
      expect(d.message, name).toMatch(/Warning:.*#7734/);
    }
  });

  it("keeps the research admission unchanged", () => {
    const d = spawn({ TypeName: "research" });
    expect(d).toMatchObject({ verdict: "allow", code: "spawn-explore-ready" });
  });

  it("denies with no admitted story, a revoked story, and when every story is claimed", () => {
    lease();
    expect(spawn(PAIR).message).toMatch(/no admitted, unclaimed story/);
    admit();
    revokeAgyHelperStory({ commonDir: common, parentId: PARENT_CONV, storyId: "s1" });
    expect(spawn(PAIR).verdict).toBe("deny");
    admit("s2");
    expect(spawn(PAIR).verdict).toBe("allow");
    claimAgyHelperStory({
      commonDir: common,
      parentId: PARENT_CONV,
      helperRoot: join(base, "w1"),
      helperLeaf: LEAF,
    });
    const d = spawn(PAIR);
    expect(d.verdict).toBe("deny");
    expect(d.message).toMatch(/no admitted, unclaimed story/);
  });

  it("denies an admission recorded under another parent conversation", () => {
    lease();
    admitAgyHelperStory({
      commonDir: common,
      parentId: OTHER_CONV,
      storyId: "s1",
      branch: "feat/s1-x",
      fileScope: ["src/**"],
    });
    expect(spawn(PAIR).verdict).toBe("deny");
  });

  it("denies when the parent's ritual is not ready or is bound to another session", () => {
    admit();
    lease();
    const notReady = spawn(PAIR, { verifyRitual: () => ritual(1) });
    expect(notReady.message).toMatch(/ritual is not ready/);
    const foreign = spawn(PAIR, { verifyRitual: () => ritual(0, OTHER) });
    expect(foreign.message).toMatch(/not bound to this session/);
    const unbound = spawn(PAIR, { verifyRitual: () => ritual(0, null) });
    expect(unbound.verdict).toBe("deny");
  });

  it("denies with no lease, and when the live lease belongs to another session", () => {
    admit();
    expect(spawn(PAIR).message).toMatch(/no live occupancy lease/);
    lease(OTHER);
    expect(spawn(PAIR).verdict).toBe("deny");
  });

  it("denies when the ritual inspection throws", () => {
    admit();
    lease();
    const d = spawn(PAIR, {
      verifyRitual: () => {
        throw new Error("boom");
      },
    });
    expect(d.verdict).toBe("deny");
  });

  it("denies a spawn from inside a helper, even a self + share one", () => {
    admit();
    lease();
    const helper = join(home, ".gemini", "antigravity-cli", "worktrees", PARENT_CONV, LEAF);
    const gitdir = join(common, "worktrees", LEAF);
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(gitdir, "commondir"), "../..\n");
    mkdirSync(helper, { recursive: true });
    writeFileSync(join(helper, ".git"), `gitdir: ${gitdir}\n`);
    const d = decideHook(
      {
        host: "agy",
        event: "tool.before",
        projectRoot: helper,
        payload: {
          conversationId: OTHER_CONV,
          cwd: helper,
          workspacePaths: [helper, parent],
          toolCall: { id: "c1", name: "invoke_subagent", args: PAIR },
        },
        environ: {},
      },
      { verifyRitual: () => ritual(0, OTHER) },
    );
    expect(d.verdict).toBe("deny");
    expect(d.message).toMatch(/never spawns/);
  });

  it("does not map the pair to host-isolation or admit it on other hosts", () => {
    admit();
    lease();
    const d = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: parent,
        payload: { tool_name: "Task", tool_input: { ...PAIR } },
        environ: {},
      },
      { verifyRitual: () => ritual(0) },
    );
    expect(d.code).not.toBe("spawn-ready");
  });
});
