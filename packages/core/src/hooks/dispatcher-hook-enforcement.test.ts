import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadGrant, saveGrant } from "../authz/store.js";
import type { HumanOriginGrant } from "../authz/types.js";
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

  it("enforces UAT, protected stores, and runtimeAuthority even when no ritual is fresh in advisory mode (#7745)", () => {
    const root = createRepo();
    const secret = resolve(root, "src", "secret.ts");
    const protectedTarget = resolve(root, ".deft", "approved-scope", "foo.json");

    // No fresh ritual (ritual-not-ready fires first), yet runtimeAuthority.denyPaths still denies.
    const denyPathNoRitual = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: root,
        payload: writePayload("claude", secret),
        environ: {},
      },
      {
        loadRuntimeAuthority: () => ({
          enabled: true,
          denyPaths: ["src/secret.ts"],
          allowPaths: [],
          scopes: { edits: true, push: true, merge: true },
        }),
      },
    );
    expect(denyPathNoRitual.verdict).toBe("deny");
    expect(denyPathNoRitual.code).toBe("runtime-policy-deny-path");

    // No fresh ritual, yet runtimeAuthority.scopes.edits=false still denies.
    const denyScopeNoRitual = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: root,
        payload: writePayload("claude", secret),
        environ: {},
      },
      {
        loadRuntimeAuthority: () => ({
          enabled: true,
          denyPaths: [],
          allowPaths: [],
          scopes: { edits: false, push: true, merge: true },
        }),
      },
    );
    expect(denyScopeNoRitual.verdict).toBe("deny");
    expect(denyScopeNoRitual.code).toBe("runtime-policy-deny-scope");

    // No fresh ritual, yet protected store (.deft/approved-scope/) write still denies.
    const denyProtectedNoRitual = decideHook({
      host: "claude",
      event: "tool.before",
      projectRoot: root,
      payload: writePayload("claude", protectedTarget),
      environ: {},
    });
    expect(denyProtectedNoRitual.verdict).toBe("deny");
    expect(denyProtectedNoRitual.code).toBe("authz-uat-deny");

    // Active UAT blocks agents from weakening hookEnforcement via set-hook-enforcement.
    const activeUatSeams: HookPolicySeams = {
      loadAuthzState: () => ({
        schemaVersion: 1,
        uat: {
          active: true,
          campaignId: "uat-7745",
          startedAt: "2026-12-01T00:00:00.000Z",
          startedBy: {
            kind: "operator-cli",
            actor: "operator",
            mintedAt: "2026-12-01T00:00:00.000Z",
            mintedVia: "cli",
            eventRef: null,
          },
          suspendedAt: null,
          note: null,
        },
        activeGrantIds: [],
      }),
      loadAuthzGrants: () => [],
      authzAudit: false,
    };
    for (const cmd of [
      "deft policy:set-hook-enforcement -- --set advisory --confirm",
      "task policy:set-hook-enforcement -- --set advisory --confirm",
      "directive policy set-hook-enforcement --set advisory --confirm",
    ]) {
      const denied = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: root,
          payload: shellPayload("claude", cmd),
          environ: {},
        },
        activeUatSeams,
      );
      expect(denied.verdict, cmd).toBe("deny");
      expect(denied.code, cmd).toMatch(/^authz-/);
    }

    // Rejected direct writes under runtimeAuthority must NOT spend a single-use UAT grant (#7745).
    const singleUseGrant: HumanOriginGrant = {
      schemaVersion: 1,
      id: "g-single-7745",
      origin: {
        kind: "operator-cli",
        actor: "operator",
        mintedAt: "2026-12-01T00:00:00.000Z",
        mintedVia: "cli",
        eventRef: null,
      },
      scope: {
        planRef: null,
        repo: null,
        branch: null,
        worktree: null,
        surfaces: ["src/**"],
        operations: ["edit", "implement"],
        storyIds: [],
        issueIds: [],
        cohortId: "cohort-7745",
      },
      semantics: {
        expiresAt: "2099-01-01T00:00:00.000Z",
        singleUse: true,
        usedAt: null,
        revokedAt: null,
      },
    };
    saveGrant(root, singleUseGrant);
    const grantPinnedUatSeams: HookPolicySeams = {
      ...activeUatSeams,
      loadAuthzState: () => ({
        schemaVersion: 1,
        uat: {
          active: true,
          campaignId: "uat-7745",
          startedAt: "2026-12-01T00:00:00.000Z",
          startedBy: {
            kind: "operator-cli",
            actor: "operator",
            mintedAt: "2026-12-01T00:00:00.000Z",
            mintedVia: "cli",
            eventRef: null,
          },
          suspendedAt: null,
          note: null,
        },
        activeGrantIds: ["g-single-7745"],
      }),
      loadAuthzGrants: () => [singleUseGrant],
    };
    const rejectedWithGrant = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: root,
        payload: writePayload("claude", secret),
        environ: {},
      },
      {
        ...grantPinnedUatSeams,
        loadRuntimeAuthority: () => ({
          enabled: true,
          denyPaths: ["src/secret.ts"],
          allowPaths: [],
          scopes: { edits: true, push: true, merge: true },
        }),
      },
    );
    expect(rejectedWithGrant.verdict).toBe("deny");
    expect(rejectedWithGrant.code).toBe("runtime-policy-deny-path");
    expect(loadGrant(root, "g-single-7745")?.semantics.usedAt).toBeNull();

    // Once runtimeAuthority admits an allowed path, the single-use grant IS spent.
    const allowedWithGrant = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: root,
        payload: writePayload("claude", resolve(root, "src", "ok.ts")),
        environ: {},
      },
      {
        ...grantPinnedUatSeams,
        loadRuntimeAuthority: () => ({
          enabled: true,
          denyPaths: ["src/secret.ts"],
          allowPaths: [],
          scopes: { edits: true, push: true, merge: true },
        }),
      },
    );
    expect(allowedWithGrant.verdict).toBe("allow");
    expect(loadGrant(root, "g-single-7745")?.semantics.usedAt).not.toBeNull();
  });

  it("keeps destructive-git denied on compound launcher commands in advisory mode (Greptile P1)", () => {
    const root = createRepo();
    const d = decideHook({
      host: "claude",
      event: "tool.before",
      projectRoot: root,
      payload: {
        tool_name: "Bash",
        tool_input: { command: 'git reset --hard HEAD~1; codex exec "review"' },
      },
      environ: {},
    });
    expect(d.verdict).toBe("deny");
    expect(d.code).toBe("git-destructive-deny");
  });

  it("denies quoted policy set-hook-enforcement spellings during active UAT in both strict and advisory modes (Greptile P1)", () => {
    const activeUatSeams: HookPolicySeams = {
      loadAuthzState: () => ({
        version: 1,
        uat: {
          active: true,
          campaignId: "uat-7745-quoted",
          startedAt: "2026-12-01T00:00:00.000Z",
          startedBy: {
            kind: "operator-cli",
            actor: "operator",
            mintedAt: "2026-12-01T00:00:00.000Z",
            mintedVia: "cli",
            eventRef: null,
          },
          suspendedAt: null,
          note: null,
        },
        activeGrantIds: [],
      }),
      loadAuthzGrants: () => [],
    };
    const commands = [
      "deft policy 'set-hook-enforcement' --set advisory --confirm",
      'deft "policy:set-hook-enforcement" --set advisory --confirm',
      'deft policy set"-"hook-enforcement --set advisory --confirm',
      "task 'policy:set-hook-enforcement' -- --set advisory --confirm",
      'bash -c "deft policy:set-hook-enforcement --set advisory --confirm"',
      "sh -c \"deft policy 'set-hook-enforcement' --set advisory --confirm\"",
    ];
    for (const mode of ["strict", "advisory"] as const) {
      const root = createRepo({ hookEnforcement: mode });
      for (const command of commands) {
        const d = decideHook(
          {
            host: "claude",
            event: "tool.before",
            projectRoot: root,
            payload: { tool_name: "Bash", tool_input: { command } },
            environ: {},
          },
          activeUatSeams,
        );
        expect(d.verdict, `${mode}: ${command}`).toBe("deny");
        expect(d.code, `${mode}: ${command}`).toBe("authz-grant-missing");
      }
    }
  });

  it("checks runtimeAuthority.denyPaths against the admitted linked worktree root in advisory mode (Greptile P1)", () => {
    const root = createRepo();
    execFileSync("git", ["-C", root, "config", "user.email", "t@t.local"]);
    execFileSync("git", ["-C", root, "config", "user.name", "T"]);
    writeFileSync(join(root, "README.md"), "init\n", "utf8");
    execFileSync("git", ["-C", root, "add", "-A"]);
    execFileSync("git", ["-C", root, "commit", "-q", "-m", "init"]);

    const wtParent = mkdtempSync(join(tmpdir(), "deft-hook-enf-wt-"));
    temps.push(wtParent);
    const siblingWt = join(wtParent, "sibling-wt");
    execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "feature/sibling", siblingWt]);

    const secretInSibling = resolve(siblingWt, "src", "secret.ts");
    const d = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: root,
        payload: writePayload("claude", secretInSibling),
        environ: {},
      },
      {
        loadRuntimeAuthority: () => ({
          enabled: true,
          denyPaths: ["src/secret.ts"],
          allowPaths: [],
          scopes: { edits: true, push: true, merge: true },
        }),
      },
    );
    expect(d.verdict).toBe("deny");
    expect(d.code).toBe("runtime-policy-deny-path");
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

  it("keeps agy read-only-deny fail-closed on agent-hooks-live-probe and native spawns in both advisory and strict modes (#7759)", () => {
    for (const mode of ["advisory", "strict"] as const) {
      const root = createRepo({ hookEnforcement: mode });
      const readOnlyEnv = { DEFT_HOOK_READ_ONLY: "1", DEFT_DOCTOR_HOOK_DIAGNOSTIC: "1" };
      const probePayload = {
        hookEventName: "PreToolUse",
        conversationId: "deft-live-probe",
        cwd: root,
        workspacePaths: [root],
        toolCall: {
          id: "probe-deny",
          name: "invoke_subagent",
          args: { TypeName: "generalPurpose", Role: "worker", Prompt: "implement" },
        },
      };
      const probeDecision = decideHook({
        host: "agy",
        event: "tool.before",
        projectRoot: root,
        payload: probePayload,
        environ: readOnlyEnv,
      });
      expect(probeDecision.verdict, `${mode} live-probe`).toBe("deny");
      expect(probeDecision.code, `${mode} live-probe`).toBe("read-only-deny");
      const wire = JSON.parse(renderHostDecision("agy", probeDecision)) as Record<string, unknown>;
      expect(wire.decision, `${mode} wire`).toBe("deny");
      expect(typeof wire.reason, `${mode} wire`).toBe("string");

      for (const tool of ["swarm", "run_workflow"] as const) {
        const d = decideHook({
          host: "agy",
          event: "tool.before",
          projectRoot: root,
          payload: {
            hookEventName: "PreToolUse",
            conversationId: "deft-live-probe",
            cwd: root,
            workspacePaths: [root],
            toolCall: { id: `ro-${tool}`, name: tool, args: {} },
          },
          environ: readOnlyEnv,
        });
        expect(d.verdict, `${mode} ${tool}`).toBe("deny");
        expect(d.code, `${mode} ${tool}`).toBe("read-only-deny");
      }
    }
  });
});
