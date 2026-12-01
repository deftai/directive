import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decideHook,
  HOOK_ENFORCEMENT_SAFETY_RAIL_CODES,
  type HookHost,
  type HookPolicySeams,
  renderHostDecision,
} from "./index.js";

const temps: string[] = [];

function createRepo(policy: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "deft-hook-enf-disp-"));
  temps.push(root);
  execFileSync("git", ["init", "-q", "-b", "feature/test", root]);
  mkdirSync(join(root, "xbrief"), { recursive: true });
  writeFileSync(
    join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
    JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "App", policy } }),
    "utf8",
  );
  return root;
}

function readyRitualSeams(owner?: string): HookPolicySeams {
  return {
    verifyRitual: () => ({
      code: 0,
      message: "OK",
      tier: "gated",
      statePath: "/ritual-state.json",
      bypassed: false,
      wouldFailCode: null,
      posture: "mutation" as const,
      ritualStateRequired: true,
      ...(owner !== undefined ? { boundSessionId: owner } : {}),
    }),
    inspectScope: () => ({
      ready: false,
      path: null,
      message: "No active xBRIEF found.",
    }),
  };
}

function writePayload(host: HookHost, filePath: string): unknown {
  if (host === "agy") {
    return {
      conversationId: "4432514a-f897-4dbf-9276-b9d8aca01eb7",
      hookEventName: "PreToolUse",
      toolCall: { id: "c1", name: "write_file", args: { Path: filePath, Content: "x" } },
    };
  }
  return {
    session_id: "sess-1",
    tool_name: "Write",
    tool_input: { file_path: filePath, content: "x" },
  };
}

function shellPayload(host: HookHost, command: string): unknown {
  if (host === "agy") {
    return {
      conversationId: "4432514a-f897-4dbf-9276-b9d8aca01eb7",
      hookEventName: "PreToolUse",
      toolCall: { id: "c1", name: "run_command", args: { CommandLine: command } },
    };
  }
  return {
    session_id: "sess-1",
    tool_name: "Bash",
    tool_input: { command },
  };
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("dispatcher plan.policy.hookEnforcement (#7745)", () => {
  it("lists all irreversible safety-rail deny codes that never downgrade", () => {
    for (const code of [
      "git-destructive-deny",
      "runtime-policy-deny-path",
      "runtime-policy-deny-scope",
      "authz-uat-deny",
      "authz-grant-missing",
      "authz-grant-origin-reject",
      "authz-grant-scope-deny",
      "authz-grant-expired",
      "authz-grant-revoked",
      "authz-grant-single-use-spent",
      "kill-attestation-deny",
      "foreign-repository-deny",
      "read-only-deny",
      "installation-identity-deny",
      "stdin-empty",
      "invalid-input",
    ] as const) {
      expect(HOOK_ENFORCEMENT_SAFETY_RAIL_CODES.has(code), code).toBe(true);
    }
    for (const processCode of [
      "ritual-not-ready",
      "occupancy-occupied",
      "scope-not-ready",
      "spawn-not-ready",
      "prospective-scope-cover-deny",
      "intent-ceiling-deny",
      "question-hatch-missing",
      "spend-recommend-required",
      "write-requirements-out-of-class",
      "unknown-session-posture",
    ] as const) {
      expect(HOOK_ENFORCEMENT_SAFETY_RAIL_CODES.has(processCode), processCode).toBe(false);
    }
  });

  it("downgrades ritual-not-ready and scope-not-ready to allow + Warning: in consumer default advisory mode across all hosts", () => {
    const root = createRepo();
    const target = resolve(root, "src", "app.ts");
    const hosts: readonly HookHost[] = ["agy", "claude", "cursor", "grok", "codex"];

    for (const host of hosts) {
      const ritualDecision = decideHook({
        host,
        event: "tool.before",
        projectRoot: root,
        payload: writePayload(host, target),
        environ: {},
      });
      expect(ritualDecision.verdict, `${host} ritual`).toBe("allow");
      expect(ritualDecision.code, `${host} ritual`).toBe("ritual-not-ready");
      expect(ritualDecision.message, `${host} ritual`).toContain(
        "Warning: [advisory hookEnforcement, ritual-not-ready]",
      );

      const rendered = JSON.parse(renderHostDecision(host, ritualDecision)) as Record<
        string,
        unknown
      >;
      if (host === "agy") {
        expect(rendered).toEqual({ decision: "allow" });
      } else if (host === "cursor") {
        expect(rendered.permission).toBe("allow");
        expect(String(rendered.agent_message)).toContain("Warning:");
      } else if (host === "grok") {
        expect(rendered.decision).toBe("allow");
        expect(String(rendered.reason)).toContain("Warning:");
      } else {
        const out = rendered.hookSpecificOutput as Record<string, unknown>;
        expect(out.hookEventName).toBe("PreToolUse");
        expect(out.permissionDecision).toBeUndefined();
        expect(String(out.additionalContext)).toContain("Warning:");
      }

      const scopeDecision = decideHook(
        {
          host,
          event: "tool.before",
          projectRoot: root,
          payload: writePayload(host, target),
          environ: {},
        },
        readyRitualSeams(),
      );
      expect(scopeDecision.verdict, `${host} scope`).toBe("allow");
      expect(scopeDecision.code, `${host} scope`).toBe("scope-not-ready");
      expect(scopeDecision.message, `${host} scope`).toContain(
        "Warning: [advisory hookEnforcement, scope-not-ready]",
      );
    }
  });

  it("downgrades agy self+share spawn-not-ready without admitted story to advisory allow in consumer default mode", () => {
    const root = createRepo();
    const d = decideHook({
      host: "agy",
      event: "tool.before",
      projectRoot: root,
      payload: {
        conversationId: "4432514a-f897-4dbf-9276-b9d8aca01eb7",
        cwd: root,
        workspacePaths: [root],
        toolCall: {
          id: "c1",
          name: "invoke_subagent",
          args: { TypeName: "self", Workspace: "share", Prompt: "build wave 1" },
        },
      },
      environ: {},
    });
    expect(d.verdict).toBe("allow");
    expect(d.code).toBe("spawn-not-ready");
    expect(d.message).toContain("Warning: [advisory hookEnforcement, spawn-not-ready]");
    expect(JSON.parse(renderHostDecision("agy", d))).toEqual({ decision: "allow" });
  });

  it("downgrades intent-ceiling-deny in advisory mode", () => {
    const root = createRepo({ hookEnforcement: "advisory" });
    const target = resolve(root, "src", "app.ts");
    const d = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: root,
        payload: writePayload("claude", target),
        environ: { DEFT_SESSION_SLASH_VERB: "/research" },
      },
      {
        ...readyRitualSeams(),
        inspectScope: () => ({ ready: true, path: "/story.xbrief.json", message: "OK" }),
        loadStoryWriteFence: () => ({ fileScope: ["**"], denyPaths: [] }),
      },
    );
    expect(d.verdict).toBe("allow");
    expect(d.code).toBe("intent-ceiling-deny");
    expect(d.message).toContain("Warning: [advisory hookEnforcement, intent-ceiling-deny]");
  });

  it("keeps irreversible safety rails fail-closed even in advisory mode", () => {
    const root = createRepo({ hookEnforcement: "advisory" });
    const target = resolve(root, "src", "secret.ts");

    // Tree-wide destructive git stays denied.
    for (const host of ["agy", "claude", "cursor", "grok", "codex"] as const) {
      const destructive = decideHook({
        host,
        event: "tool.before",
        projectRoot: root,
        payload: shellPayload(host, "git reset --hard HEAD~1"),
        environ: {},
      });
      expect(destructive.verdict, `${host} destructive`).toBe("deny");
      expect(destructive.code, `${host} destructive`).toBe("git-destructive-deny");
    }

    // Runtime-authority path deny stays denied.
    const pathDeny = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: root,
        payload: writePayload("claude", target),
        environ: {},
      },
      {
        ...readyRitualSeams(),
        inspectScope: () => ({ ready: true, path: "/story.xbrief.json", message: "OK" }),
        loadStoryWriteFence: () => ({ fileScope: ["**"], denyPaths: [] }),
        loadRuntimeAuthority: () => ({
          denyPaths: ["src/secret.ts"],
          allowPaths: [],
          scopes: { edits: true, push: true, merge: true },
        }),
      },
    );
    expect(pathDeny.verdict).toBe("deny");
    expect(pathDeny.code).toBe("runtime-policy-deny-path");

    // Read-only explore context write stays denied.
    const readOnly = decideHook({
      host: "claude",
      event: "tool.before",
      projectRoot: root,
      payload: {
        session_id: "sess-1",
        read_only: true,
        tool_name: "Write",
        tool_input: { file_path: target, content: "x" },
      },
      environ: {},
    });
    expect(readOnly.verdict).toBe("deny");
    expect(readOnly.code).toBe("read-only-deny");
  });

  it("keeps full fail-closed denials when plan.policy.hookEnforcement is explicitly strict", () => {
    const root = createRepo({ hookEnforcement: "strict" });
    const target = resolve(root, "src", "app.ts");

    for (const host of ["agy", "claude", "cursor", "grok", "codex"] as const) {
      const d = decideHook({
        host,
        event: "tool.before",
        projectRoot: root,
        payload: writePayload(host, target),
        environ: {},
      });
      expect(d.verdict, `${host} strict`).toBe("deny");
      expect(d.code, `${host} strict`).toBe("ritual-not-ready");
    }
  });
});
