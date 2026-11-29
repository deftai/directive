/**
 * #7579: a read-only research child's SessionStart overwrites the worktree
 * applying-host record; the parent's mutation `session:start` must still be
 * admitted when no live lease backs the record, and must stay denied when one does.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalHostSessionId } from "../session/host-session-owner.js";
import {
  applyWorktreeOccupancy,
  publishApplyingHostFromCanonicalSessionId,
  readApplyingHost,
} from "../session/occupancy.js";
import { decideHook, type HookPolicySeams } from "./index.js";

const PARENT_CONVERSATION = "4432514a-f897-4dbf-9276-b9d8aca01eb7";
const CHILD_CONVERSATION = "9f1c2d3e-aaaa-4bbb-8ccc-0123456789ab";
const PARENT = canonicalHostSessionId("agy", PARENT_CONVERSATION);
const CHILD = canonicalHostSessionId("agy", CHILD_CONVERSATION);

const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

function seams(): HookPolicySeams {
  return {
    verifyRitual: () => ({
      code: 0,
      message: "OK session ritual gated tier is fresh.",
      tier: "gated",
      statePath: "/ritual-state.json",
      bypassed: false,
      wouldFailCode: null,
      posture: "mutation" as const,
      ritualStateRequired: true,
      boundSessionId: PARENT,
    }),
    inspectScope: () => ({ ready: true, path: "/story.xbrief.json", message: "OK active scope" }),
    sessionStart: () => ({ code: 0, stdout: "", stderr: "" }),
    runningInsideDeftRepo: () => true,
    realpathLifecycleExecutionRoot: (path) => resolve(path),
    loadStoryWriteFence: () => ({ fileScope: ["**"], denyPaths: [] }),
  };
}

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "hook-7579-"));
  temps.push(dir);
  return dir;
}

function sessionStart(projectRoot: string, conversationId: string) {
  return decideHook(
    {
      host: "agy",
      event: "session.start",
      projectRoot,
      payload: { conversationId, hookEventName: "SessionStart", cwd: projectRoot },
      environ: {},
    },
    seams(),
  );
}

function lifecycle(projectRoot: string, conversationId: string, command: string) {
  return decideHook(
    {
      host: "agy",
      event: "tool.before",
      projectRoot,
      payload: {
        conversationId,
        hookEventName: "PreToolUse",
        toolCall: { id: "call_1", name: "run_command", args: { CommandLine: command } },
      },
      environ: {},
    },
    seams(),
  );
}

describe("same-provider applying-host advisory through the hook (#7579)", () => {
  it("replay: parent SessionStart, child SessionStart, parent mutation session:start is admitted and the record names the parent", () => {
    const projectRoot = root();
    sessionStart(projectRoot, PARENT_CONVERSATION);
    expect(readApplyingHost(projectRoot)).toMatchObject({
      status: "ok",
      record: { applyingHostSessionId: PARENT },
    });
    sessionStart(projectRoot, CHILD_CONVERSATION);
    expect(readApplyingHost(projectRoot)).toMatchObject({
      status: "ok",
      record: { applyingHostSessionId: CHILD },
    });

    const decision = lifecycle(projectRoot, PARENT_CONVERSATION, "deft session:start");
    expect(decision.verdict).toBe("allow");
    // The caller keeps its own identity; the record's (child) id is never adopted.
    expect(decision.updatedInput).toMatchObject({
      command: `deft session:start --session-id=${PARENT}`,
    });

    // The admitted mutation session:start republishes the record for its owner.
    expect(publishApplyingHostFromCanonicalSessionId(projectRoot, PARENT)).toMatchObject({
      status: "published",
    });
    expect(readApplyingHost(projectRoot)).toMatchObject({
      status: "ok",
      record: { applyingHostSessionId: PARENT },
    });
  });

  it("still denies the parent when a live lease names the child", () => {
    const projectRoot = root();
    applyWorktreeOccupancy(projectRoot, { sessionId: CHILD, intent: "mutation" });
    // SessionStart defers while a live foreign lease exists, so seed the record via the child itself.
    sessionStart(projectRoot, CHILD_CONVERSATION);
    const decision = lifecycle(projectRoot, PARENT_CONVERSATION, "deft session:start");
    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-identity-conflict" });
  });

  it("denies a lifecycle command naming an id that is neither the caller nor the record", () => {
    const projectRoot = root();
    sessionStart(projectRoot, CHILD_CONVERSATION);
    const other = canonicalHostSessionId("agy", "unrelated-conversation");
    const decision = lifecycle(
      projectRoot,
      PARENT_CONVERSATION,
      `deft session:start --session-id=${other}`,
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-identity-conflict" });
    expect(decision.message ?? "").not.toContain(CHILD);
  });

  it("allows sole-argument help while the record conflicts and writes no applying-host record", () => {
    const projectRoot = root();
    sessionStart(projectRoot, CHILD_CONVERSATION);
    for (const command of [
      "deft session:start --help",
      "deft session:start -h",
      "task session:start -- --help",
    ]) {
      const decision = lifecycle(projectRoot, PARENT_CONVERSATION, command);
      expect(decision.verdict).toBe("allow");
      expect(readApplyingHost(projectRoot)).toMatchObject({
        status: "ok",
        record: { applyingHostSessionId: CHILD },
      });
    }
  });

  it("help combined with another argument keeps its prior classification", () => {
    const projectRoot = root();
    sessionStart(projectRoot, CHILD_CONVERSATION);
    applyWorktreeOccupancy(projectRoot, { sessionId: CHILD, intent: "mutation" });
    const decision = lifecycle(
      projectRoot,
      PARENT_CONVERSATION,
      "deft session:start --help --json",
    );
    expect(decision.verdict).toBe("deny");
  });
});
