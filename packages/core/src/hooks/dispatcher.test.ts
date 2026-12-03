import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { classifyHookAuthzOps } from "../authz/classify.js";
import { DIRECTIVE_GITIGNORE_LINES, MINIMAL_TASKFILE } from "../install-health/owned-paths.js";
import { MANAGED_SECTION_CLOSE } from "../install-health/ownership.js";
import { writeKillAttestation } from "../orchestration/subagent-kill-attestation.js";
import { DEFAULT_RUNTIME_AUTHORITY_POLICY } from "../policy/runtime-authority.js";
import { loadStoryWriteFenceFromPath } from "../policy/write-fence.js";
import { LEFTOVER_LAND_PR_REMEDIATION } from "../scope/lifecycle-write.js";
import { SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE } from "../scope/transition-hint.js";
import {
  decisionCarriesSoftAgentsRebind,
  formatOpenClawSoftRebindSkillMarkdown,
  formatSoftAgentsRebindChecklist,
  softAgentsRebindForbiddenHits,
} from "../session/compact-ritual.js";
import { canonicalHostSessionId } from "../session/host-session-owner.js";
import {
  applyingHostPath,
  applyWorktreeOccupancy,
  OCCUPANCY_MAX_LEASE_MS,
  OCCUPANCY_STALE_WARN_MS,
  occupancyPath,
  publishApplyingHost,
  readApplyingHost,
  readOccupancy,
} from "../session/occupancy.js";
import { persistTrustedSessionPosture } from "../session/posture.js";
import { ritualStatePath } from "../session/ritual-sentinel.js";
import { GROK_CRITIC_SPAWN_NOT_READY_RECOVERY } from "../session/spawn-occupancy.js";
import { AGY_SESSION_START_NOTICES } from "./classify/agy-wire.js";
import {
  classifyUninspectableLifecycleMiss,
  formatLauncherCorrectLifecycleRecovery,
  hintUninspectableLifecycleCommand,
  inspectExactLifecycleCommand,
  UNRESOLVED_HOST_OWNER,
  uninspectableLifecycleDenyMessage,
} from "./classify/host-session-identity.js";
import type { HeadTreeLookup } from "./directive-only-drop.js";
import { fixtureCaseById, fixtureCasesFor, HOOK_FIXTURE_CASES } from "./fixtures/index.js";
import {
  ACTIVE_SCOPE_PIN_ENV,
  ASSIST_SESSION_POSTURE_ENV,
  CURSOR_SESSION_START_PLANNING_LINE,
  CURSOR_TASK_SPAWN_CLASS_RECOVERY,
  CURSOR_TASK_SPAWN_READ_ONLY_RECOVERY,
  commandHasGitCommitIndexMutatingForm,
  commandHasGitCommitSubcommand,
  DIRECT_WRITE_TOOL_NAMES,
  decideHook,
  evaluateProspectiveScopeCover,
  HOOK_HOSTS,
  type HookDecision,
  type HookHost,
  type HookPolicySeams,
  hookPayloadTopLevelKeys,
  hookShellCommand,
  hookToolName,
  hookWriteTargetPath,
  isAllowlistedAssistScratchPath,
  isAssistScratchWrite,
  isCompletedLifecycleWrite,
  isDirectWriteTool,
  isHookEvent,
  isHookHost,
  isLexicalOutsideProjectRoot,
  isLifecycleOrInstallerRelPath,
  isMcpTool,
  isOutsideProjectRootWrite,
  isProposedLifecycleWrite,
  isShellTool,
  isSpawnTool,
  normalizeHookProjectRoot,
  POSITIVE_GOVERNING_ALLOW_REQUIRED,
  projectRootFromHookPayload,
  READ_ONLY_HOOK_ENV,
  renderHostDecision,
  SPAWN_TOOL_NAMES,
  splitShellArgvPreservingQuotes,
} from "./index.js";
import { type StagedIndexEntry, stagedRelPathsFromEntries } from "./planning-publication.js";
import { SPAWN_CLASS_RECOVERY } from "./readonly.js";

// Symlinks require elevated privileges on Windows (SeCreateSymbolicLink); skip there.
const itSymlink = it.skipIf(process.platform === "win32");
const hookTemps: string[] = [];
afterEach(() => {
  for (const t of hookTemps.splice(0)) rmSync(t, { recursive: true, force: true });
});

// Agent-host isolation (#6227): cases without an explicit `environ` fall back to
// process.env, where an agent session sets CLAUDE_* / DEFT_* / GROK_* markers. Clear
// them for the suite lifetime so results match a clean process.
const HOST_ENV_PATTERN = /^(CLAUDE|CURSOR_|GROK_|DEFT_|OPENCLAW|WARP_)/;
const savedHostEnv: Record<string, string> = {};
beforeAll(() => {
  for (const key of Object.keys(process.env)) {
    if (!HOST_ENV_PATTERN.test(key)) continue;
    savedHostEnv[key] = process.env[key] as string;
    delete process.env[key];
  }
});
afterAll(() => {
  Object.assign(process.env, savedHostEnv);
});

/**
 * Fresh lifecycle root with no applying-host or occupancy record (#6227). On Windows
 * the synthetic "/project" resolves to C:\project, a real writable path that can hold
 * a stale applying-host record and turn an expected verdict into
 * occupancy-identity-conflict.
 */
function isolatedLifecycleRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "hook-lifecycle-"));
  hookTemps.push(root);
  return root;
}

function hasDoubledWindowsDrivePrefix(path: string): boolean {
  return /^[A-Za-z]:\\[A-Za-z]:\\/i.test(path.replace(/\//g, "\\"));
}

function sessionStartInjectionField(host: HookHost, rendered: string): string {
  const wire = JSON.parse(rendered) as {
    additional_context?: string;
    hookSpecificOutput?: { additionalContext?: string };
  };
  if (host === "cursor" || host === "grok") {
    return wire.additional_context ?? "";
  }
  return wire.hookSpecificOutput?.additionalContext ?? "";
}

const READY_RITUAL = {
  code: 0,
  message: "OK session ritual gated tier is fresh.",
  tier: "gated",
  statePath: "/project/.deft/ritual-state.json",
  bypassed: false,
  wouldFailCode: null,
  posture: "mutation" as const,
  ritualStateRequired: true,
};

const READY_SCOPE = {
  ready: true,
  path: "/project/xbrief/active/story.xbrief.json",
  message: "OK active scope",
};

function readySeams(overrides: Partial<HookPolicySeams> = {}): HookPolicySeams {
  return {
    ...(overrides.inspectRitual ? {} : { verifyRitual: () => READY_RITUAL }),
    inspectScope: () => READY_SCOPE,
    sessionStart: () => ({ code: 0, stdout: "", stderr: "" }),
    runningInsideDeftRepo: () => true,
    realpathLifecycleExecutionRoot: (path) => resolve(path),
    // Fixtures are not authoritative git merge-base trees. Default positive
    // governing allow (#5656) so write-ready tests stay admitted; pathless /
    // deny-only / coverage tests override this seam explicitly.
    loadStoryWriteFence: (_root, scopePath) => {
      const fromPath = loadStoryWriteFenceFromPath(scopePath);
      if (fromPath.fileScope.length > 0 || fromPath.denyPaths.length > 0) return fromPath;
      return { fileScope: ["**"], denyPaths: [] };
    },
    ...overrides,
  };
}

/**
 * Shell dest-form enforcement is opt-in (#3438 / #3594): `readySeams` keeps the
 * production default (`shellDestForms: "off"`), so any test asserting a
 * dest-form verdict must enable it explicitly. Kept separate rather than folded
 * into `readySeams` so the opt-in is visible at every call site.
 */
function enforcingSeams(overrides: Partial<HookPolicySeams> = {}): HookPolicySeams {
  return readySeams({
    loadRuntimeAuthority: () => ({
      ...DEFAULT_RUNTIME_AUTHORITY_POLICY,
      shellDestForms: "enforce" as const,
    }),
    ...overrides,
  });
}

describe("direct-write hook policy", () => {
  it("allows non-write tools without consulting mutation gates", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Read", cwd: "/project" },
      },
      readySeams({ inspectRitual }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "not-direct-write" });
    expect(inspectRitual).not.toHaveBeenCalled();
  });

  it("denies a direct write when the gated ritual is not fresh", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Edit", workspaceRoot: "/project" },
      },
      readySeams({
        inspectRitual: () => ({
          ...READY_RITUAL,
          code: 1,
          message: "ritual state missing",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
    expect(decision.message).toContain("deft session:ready");
    expect(decision.message).toContain("one-shot");
  });

  it("denies a product-path write when another live session occupies the tree (#3433)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-occ-"));
    hookTemps.push(root);
    mkdirSync(join(root, "xbrief", "active"), { recursive: true });
    applyWorktreeOccupancy(root, {
      sessionId: "owner",
      intent: "mutation",
    });
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: { toolName: "Edit", file_path: join(root, "src", "app.ts") },
        environ: { DEFT_SESSION_ID: "other" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-occupied" });
    expect(decision.message).toContain("Worktree occupied by session owner");
  });

  it("denies a capped holder's write but not the release it is told to run (#3599)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-occ-capped-"));
    hookTemps.push(root);
    mkdirSync(join(root, ".deft"), { recursive: true });
    // A lease that kept beating until just now but was claimed past the
    // absolute cap. Written directly because reaching this state through the
    // lease API needs a day of wall-clock heartbeats.
    const nowMs = Date.now();
    writeFileSync(
      occupancyPath(root),
      `${JSON.stringify({
        schemaVersion: 1,
        session_id: "owner",
        worktree_path: resolve(root),
        intent: "mutation",
        claimed_at: new Date(nowMs - OCCUPANCY_MAX_LEASE_MS - 60_000).toISOString(),
        heartbeat_at: new Date(nowMs - 1_000).toISOString(),
        host: "test",
        address: "test",
        retain_capable: false,
        join_protocol: "none",
      })}\n`,
      "utf8",
    );

    const write = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: { toolName: "Edit", file_path: join(root, "src", "app.ts") },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      readySeams(),
    );
    expect(write).toMatchObject({ verdict: "deny", code: "occupancy-occupied" });
    expect(write.message).toContain("absolute age cap");

    // The capped holder is the first owner this gate ever denies, so the
    // remediation's "release and re-claim" has to stay reachable. Product
    // writes route through the occupancy gate; a plain lifecycle command is not
    // a dest form, so it never enters it. Pin that: if Shell gating ever widens
    // to cover these commands, the cap would deny the only way out of itself.
    for (const command of [
      "deft occupancy:release --session-id=owner",
      "deft session:start --session-id=owner",
    ]) {
      const wayOut = decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: root,
          payload: { tool_name: "Bash", tool_input: { command } },
          environ: { DEFT_SESSION_ID: "owner" },
        },
        enforcingSeams(),
      );
      expect(wayOut.verdict, command).toBe("allow");
    }
  });

  it("reads the ritual without persisting when occupancy denies (#3769)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-occ-order-"));
    hookTemps.push(root);
    applyWorktreeOccupancy(root, { sessionId: "owner" });
    const verifyRitual = vi.fn(() => READY_RITUAL);
    const inspectRitual = vi.fn(() => READY_RITUAL);

    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: { toolName: "Write", file_path: join(root, "src", "app.ts") },
        environ: { DEFT_SESSION_ID: "other" },
      },
      readySeams({ verifyRitual, inspectRitual }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-occupied" });
    // The verifier executes gated steps and rebinds a forward HEAD, so a
    // denied session must never reach it — the no-write inspect answers here.
    expect(verifyRitual).not.toHaveBeenCalled();
    expect(inspectRitual).toHaveBeenCalledTimes(1);
  });

  it("reads the ritual without persisting when host identity is unavailable (#3769)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-occ-order-identity-"));
    hookTemps.push(root);
    applyWorktreeOccupancy(root, { sessionId: "host:codex:v1:c2Vzc2lvbi1h" });
    const verifyRitual = vi.fn(() => READY_RITUAL);
    const inspectRitual = vi.fn(() => READY_RITUAL);

    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: root,
        payload: { tool_name: "apply_patch", tool_input: { file_path: join(root, "src", "a.ts") } },
        environ: {},
      },
      readySeams({ verifyRitual, inspectRitual }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-identity-unavailable" });
    expect(verifyRitual).not.toHaveBeenCalled();
    expect(inspectRitual).toHaveBeenCalledTimes(1);
  });

  it("composes occupancy deny with ritual-not-ready (#3433)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-occ-ritual-"));
    hookTemps.push(root);
    applyWorktreeOccupancy(root, {
      sessionId: "owner",
    });
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: { toolName: "Write", file_path: join(root, "src", "app.ts") },
        environ: { DEFT_SESSION_ID: "other" },
      },
      readySeams({
        inspectRitual: () => ({
          ...READY_RITUAL,
          code: 1,
          message: "ritual state missing",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-occupied" });
    expect(decision.message).toContain("Also ritual-not-ready");
  });

  it("allows a payload-bound Codex owner when host, lease, and exact ritual state agree (#3611)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-host-owner-"));
    hookTemps.push(root);
    const sessionId = "host:codex:v1:c2Vzc2lvbi1h";
    applyWorktreeOccupancy(root, { sessionId });

    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "apply_patch",
          session_id: "session-a",
          tool_input: { file_path: join(root, "src", "app.ts") },
        },
        environ: {},
      },
      readySeams({
        verifyRitual: () => ({ ...READY_RITUAL, boundSessionId: sessionId }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
  });

  it("an allowed write renews the owner's lease instead of warning about it (#3599)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-occ-refresh-"));
    hookTemps.push(root);
    const sessionId = "host:codex:v1:c2Vzc2lvbi1h";
    const claimedAt = new Date(Date.now() - OCCUPANCY_STALE_WARN_MS - 1_000);
    applyWorktreeOccupancy(root, { sessionId, now: claimedAt });

    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "apply_patch",
          session_id: "session-a",
          tool_input: { file_path: join(root, "src", "app.ts") },
        },
        environ: {},
      },
      readySeams({
        verifyRitual: () => ({ ...READY_RITUAL, boundSessionId: sessionId }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
    // The lease entered this call inside the staleness window, and this call
    // renewed it. Appending "your lease is going stale, run occupancy:heartbeat"
    // would name a state the same write already resolved.
    expect(decision.message).not.toContain("occupancy:heartbeat --session-id=");
    expect(decision.message).not.toContain("has not beaten");
    const record = readOccupancy(root);
    expect(record?.sessionId).toBe(sessionId);
    expect(record?.heartbeatAt.getTime()).toBeGreaterThan(claimedAt.getTime());
    expect(record?.lastWriteAt).not.toBeNull();
  });

  it("denies missing or conflicting host identity while a lease is live (#3611)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-host-missing-"));
    hookTemps.push(root);
    const sessionId = "host:codex:v1:c2Vzc2lvbi1h";
    applyWorktreeOccupancy(root, { sessionId });
    const seams = readySeams({
      verifyRitual: () => ({ ...READY_RITUAL, boundSessionId: sessionId }),
    });
    const base = {
      host: "codex" as const,
      event: "tool.before" as const,
      projectRoot: root,
      payload: {
        tool_name: "apply_patch",
        tool_input: { file_path: join(root, "src", "app.ts") },
      },
    };

    expect(decideHook({ ...base, environ: {} }, seams)).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });
    expect(
      decideHook(
        {
          ...base,
          payload: { ...base.payload, session_id: "session-a" },
          environ: { DEFT_SESSION_ID: "host:codex:v1:Zm9yZWlnbg" },
        },
        seams,
      ),
    ).toMatchObject({ verdict: "deny", code: "occupancy-identity-conflict" });
    expect(
      decideHook(
        {
          ...base,
          payload: { ...base.payload, session_id: "session-b" },
          environ: {},
        },
        seams,
      ),
    ).toMatchObject({ verdict: "deny", code: "occupancy-occupied" });
  });

  it("denies a verified ritual owner mismatch even when payload and lease agree (#3611)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-host-ritual-mismatch-"));
    hookTemps.push(root);
    const sessionId = "host:claude:v1:c2Vzc2lvbi1h";
    applyWorktreeOccupancy(root, { sessionId });

    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "Write",
          session_id: "session-a",
          tool_input: { file_path: join(root, "src", "app.ts") },
        },
        environ: {},
      },
      readySeams({
        verifyRitual: () => ({
          ...READY_RITUAL,
          boundSessionId: "host:claude:v1:c2Vzc2lvbi1i",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-ritual-mismatch" });
    expect(decision.message).toContain("session:start --rearm");
  });

  it("reports ritual-not-ready for a stale matching owner instead of occupancy denial (#3611)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-host-stale-"));
    hookTemps.push(root);
    const sessionId = "host:cursor:v1:Y29udmVyc2F0aW9uLWE";
    applyWorktreeOccupancy(root, { sessionId });

    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "Write",
          conversation_id: "conversation-a",
          tool_input: { file_path: join(root, "src", "app.ts") },
        },
        environ: {},
      },
      readySeams({
        verifyRitual: () => ({
          ...READY_RITUAL,
          code: 1,
          message: "ritual state is stale",
          recoveryTier: "rearm",
          boundSessionId: sessionId,
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
  });

  it("denies the old hook when ownership changes after its exact ritual state was evaluated (#3611)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-host-owner-race-"));
    hookTemps.push(root);
    const ownerA = "host:codex:v1:c2Vzc2lvbi1h";
    const ownerB = "host:codex:v1:c2Vzc2lvbi1i";
    applyWorktreeOccupancy(root, { sessionId: ownerA });

    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "apply_patch",
          session_id: "session-a",
          tool_input: { file_path: join(root, "src", "app.ts") },
        },
        environ: {},
      },
      readySeams({
        verifyRitual: () => {
          const changed = applyWorktreeOccupancy(root, {
            sessionId: ownerB,
            steal: true,
            confirm: true,
            occupant: ownerA,
          });
          expect(changed.code).toBe(0);
          return { ...READY_RITUAL, boundSessionId: ownerA };
        },
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-occupied" });
  });

  it("rechecks occupancy after scope/authz work before allowing the old owner (#3611)", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-host-final-owner-race-"));
    hookTemps.push(root);
    const ownerA = "host:codex:v1:c2Vzc2lvbi1h";
    const ownerB = "host:codex:v1:c2Vzc2lvbi1i";
    applyWorktreeOccupancy(root, { sessionId: ownerA });

    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "apply_patch",
          session_id: "session-a",
          tool_input: { file_path: join(root, "src", "app.ts") },
        },
        environ: {},
      },
      readySeams({
        verifyRitual: () => ({ ...READY_RITUAL, boundSessionId: ownerA }),
        inspectScope: () => {
          const changed = applyWorktreeOccupancy(root, {
            sessionId: ownerB,
            steal: true,
            confirm: true,
            occupant: ownerA,
          });
          expect(changed.code).toBe(0);
          return { ready: true, path: "xbrief/active/story.xbrief.json", message: "ready" };
        },
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "occupancy-occupied" });
    expect(decision.message).toContain("occupancy changed while mutation gates were running");
  });

  it("refreshes hook readiness at every mutation dispatch", () => {
    const verifyRitual = vi
      .fn<HookPolicySeams["verifyRitual"]>()
      .mockReturnValueOnce(READY_RITUAL)
      .mockReturnValueOnce({
        ...READY_RITUAL,
        code: 1,
        message: "session ritual gated step 'agent_hooks' failed: shim drifted",
      });
    const seams = readySeams({ verifyRitual });
    const input = {
      host: "grok" as const,
      event: "tool.before" as const,
      projectRoot: "/project",
      // Path required: readySeams positive allow (#5656) activates story fence,
      // and active fence denies unclassified/empty targets (#5366).
      payload: {
        toolName: "Edit",
        workspaceRoot: "/project",
        tool_input: { file_path: "/project/src/app.ts" },
      },
    };

    expect(decideHook(input, seams)).toMatchObject({ verdict: "allow", code: "write-ready" });
    expect(decideHook(input, seams)).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
    expect(verifyRitual).toHaveBeenCalledTimes(2);
  });

  it("denies a direct write when no active running scope passes preflight", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "StrReplace", workspace_roots: ["/project"] },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active/running xBRIEF is available.",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("deft scope:promote");
    expect(decision.message).toContain("deft scope:activate");
    expect(decision.message).toContain("auto-promote from proposed/ is refused");
    expect(decision.message).toMatch(/direct-write/);
    expect(decision.message).toMatch(/spawn/);
    // #3828: the coverage sentence names the policy in force. `readySeams` carries
    // the production default, under which no Shell command is behind this deny.
    expect(decision.message).toMatch(/shellDestForms is off/);
    expect(decision.message).toMatch(/no Shell command is covered by this deny/);
  });

  it("allows Write outside projectRoot when no active scope (#2885)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: {
            file_path: "/home/user/.claude/projects/slug/memory/note.md",
          },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );

    expect(decision.verdict).toBe("allow");
    expect(decision.code).not.toBe("scope-not-ready");
  });

  it("allows Edit outside projectRoot when no active scope (#2885)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Edit",
          tool_input: { path: "/tmp/agent-scratch/note.md" },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );

    expect(decision.verdict).toBe("allow");
    expect(decision.code).not.toBe("scope-not-ready");
  });

  it("denies unparseable Write target when no active scope (fail-closed, #2885)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          // No extractable path — must not skip the gate via unparseable payload.
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
  });

  it("does not treat in-repo '..'-prefixed filenames as outside root (#2885)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: { file_path: "/project/..secret" },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
  });

  it("classifies lexical outside-root shapes for #2885", () => {
    expect(isLexicalOutsideProjectRoot("..")).toBe(true);
    expect(isLexicalOutsideProjectRoot("../tmp/x")).toBe(true);
    expect(isLexicalOutsideProjectRoot("..secret")).toBe(false);
    expect(isLexicalOutsideProjectRoot("src/foo.ts")).toBe(false);
    // Drive-letter relatives are outside only on win32 (cross-drive path.relative).
    // On POSIX, `D:/tmp/x` is a valid in-project child path segment.
    expect(isLexicalOutsideProjectRoot("D:/tmp/x")).toBe(process.platform === "win32");
  });

  it("denies in-repo drive-like POSIX child path without active scope (#2885)", () => {
    if (process.platform === "win32") return;
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: { file_path: "/project/D:/tmp/x" },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
  });

  itSymlink("denies outside-root symlink that re-enters the project (#2885)", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hook-2885-proj-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "hook-2885-out-"));
    hookTemps.push(projectDir, outsideDir);
    mkdirSync(join(projectDir, "src"), { recursive: true });
    writeFileSync(join(projectDir, "src", "inside.ts"), "inside", "utf8");
    // Lexically outside path aliases into project via dir symlink.
    symlinkSync(join(projectDir, "src"), join(outsideDir, "alias"), "dir");
    const aliasedTarget = join(outsideDir, "alias", "inside.ts");

    expect(isOutsideProjectRootWrite(projectDir, aliasedTarget)).toBe(false);

    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: projectDir,
        payload: {
          tool_name: "Write",
          cwd: projectDir,
          tool_input: { file_path: aliasedTarget },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
  });

  it("still denies spawn when no active scope even without a write target (#2885)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", prompt: "implement" },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active/running xBRIEF is available.",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
  });

  describe("assist scratch writes (#1802)", () => {
    const noScopeSeams = (): HookPolicySeams =>
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
        inspectRitual: () => ({
          ...READY_RITUAL,
          code: 1,
          message: "ritual state missing",
        }),
      });

    it("classifies allowlisted scratch roots and rejects tracked paths", () => {
      expect(isAllowlistedAssistScratchPath("/project", ".deft-scratch/notes.md")).toBe(true);
      expect(isAllowlistedAssistScratchPath("/project", "/project/.deft-scratch/a/b.md")).toBe(
        true,
      );
      expect(isAllowlistedAssistScratchPath("/project", "temp/overview/x.md")).toBe(true);
      expect(
        isAllowlistedAssistScratchPath("/project", "packages/core/src/hooks/dispatcher.ts"),
      ).toBe(false);
      expect(isAllowlistedAssistScratchPath("/project", "src/a.ts")).toBe(false);
      expect(isAllowlistedAssistScratchPath("/project", "overview/notes.md")).toBe(false);
      expect(isAllowlistedAssistScratchPath("/project", null)).toBe(false);
      expect(isAllowlistedAssistScratchPath("/project", ".deft-scratch/../src/a.ts")).toBe(false);
    });

    it("requires assist/ephemeral classification with scratch path (fail closed without)", () => {
      expect(
        isAssistScratchWrite("/project", ".deft-scratch/notes.md", {
          tool_input: { worker_role: "assist" },
        }),
      ).toBe(true);
      expect(
        isAssistScratchWrite(
          "/project",
          ".deft-scratch/notes.md",
          {},
          { [ASSIST_SESSION_POSTURE_ENV]: "assist" },
        ),
      ).toBe(true);
      expect(
        isAssistScratchWrite("/project", ".deft-scratch/notes.md", {
          tool_input: { worker_role: "ephemeral" },
        }),
      ).toBe(true);
      // Path alone without posture markers → mutation path (fail closed).
      expect(isAssistScratchWrite("/project", ".deft-scratch/notes.md", {})).toBe(false);
      // Assist without allowlisted path → false (tracked stays hard).
      expect(
        isAssistScratchWrite("/project", "packages/core/src/a.ts", {
          tool_input: { worker_role: "assist" },
        }),
      ).toBe(false);
      // Free-text NLP alone is not classification.
      expect(
        isAssistScratchWrite("/project", ".deft-scratch/notes.md", {
          tool_input: { prompt: "for Obsidian do not commit" },
        }),
      ).toBe(false);
    });

    it("allows Write under .deft-scratch/ with assist posture without active scope or ritual", () => {
      const inspectScope = vi.fn(() => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }));
      const inspectRitual = vi.fn(() => ({
        ...READY_RITUAL,
        code: 1,
        message: "ritual state missing",
      }));
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            cwd: "/project",
            posture: "assist",
            tool_input: { file_path: "/project/.deft-scratch/notes.md" },
          },
        },
        readySeams({ inspectScope, inspectRitual }),
      );

      expect(decision).toMatchObject({
        verdict: "allow",
        code: "write-assist-scratch-ready",
      });
      expect(inspectScope).not.toHaveBeenCalled();
      expect(inspectRitual).not.toHaveBeenCalled();
    });

    it("allows Write under temp/ with ephemeral worker_role without active scope", () => {
      const decision = decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            tool_input: {
              path: "temp/research/overview.md",
              worker_role: "ephemeral",
            },
          },
        },
        noScopeSeams(),
      );

      expect(decision).toMatchObject({
        verdict: "allow",
        code: "write-assist-scratch-ready",
      });
    });

    it("allows Write under .deft-scratch/ with DEFT_SESSION_POSTURE=assist", () => {
      const decision = decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            toolName: "Edit",
            tool_input: { path: ".deft-scratch/obsidian/note.md" },
          },
          environ: { [ASSIST_SESSION_POSTURE_ENV]: "assist" },
        },
        noScopeSeams(),
      );

      expect(decision).toMatchObject({
        verdict: "allow",
        code: "write-assist-scratch-ready",
      });
    });

    it("denies tracked product Write even with assist markers (AC5)", () => {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            posture: "assist",
            tool_input: {
              file_path: "/project/packages/core/src/hooks/dispatcher.ts",
              worker_role: "assist",
            },
          },
        },
        noScopeSeams(),
      );

      expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
    });

    it("denies tracked product Write without active scope (no assist marker)", () => {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            tool_input: {
              file_path: "/project/packages/core/src/hooks/dispatcher.ts",
            },
          },
        },
        readySeams({
          inspectScope: () => ({
            ready: false,
            path: null,
            message: "No active xBRIEF artifact was found under xbrief/active/",
          }),
        }),
      );

      expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
      expect(decision.message).toContain(".deft-scratch");
      expect(decision.message).toMatch(/scope:activate|assist/i);
    });

    it("fails closed on ambiguous non-scratch Write without assist marker", () => {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            // Operator said "for Obsidian" in free text only — not a structural marker.
            tool_input: {
              file_path: "/project/overview/notes.md",
              prompt: "for Obsidian, do not commit",
            },
          },
        },
        readySeams({
          inspectScope: () => ({
            ready: false,
            path: null,
            message: "No active xBRIEF artifact was found under xbrief/active/",
          }),
        }),
      );

      expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    });

    it("fails closed when scratch path has no assist/ephemeral classification", () => {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            tool_input: { file_path: "/project/.deft-scratch/notes.md" },
          },
        },
        readySeams({
          inspectScope: () => ({
            ready: false,
            path: null,
            message: "No active xBRIEF artifact was found under xbrief/active/",
          }),
        }),
      );

      // Path alone is not enough — need assist/ephemeral structural classification.
      expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    });

    it("still denies assist scratch Write under read-only posture", () => {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            posture: "assist",
            tool_input: { file_path: ".deft-scratch/notes.md" },
          },
          environ: { [READ_ONLY_HOOK_ENV]: "1" },
        },
        noScopeSeams(),
      );

      expect(decision).toMatchObject({ verdict: "deny", code: "read-only-deny" });
    });

    itSymlink(
      "refuses assist scratch when .deft-scratch is a symlink outside project (#3186)",
      () => {
        const project = mkdtempSync(join(tmpdir(), "assist-scratch-proj-"));
        const outside = mkdtempSync(join(tmpdir(), "assist-scratch-out-"));
        hookTemps.push(project, outside);
        symlinkSync(outside, join(project, ".deft-scratch"));

        expect(isAllowlistedAssistScratchPath(project, ".deft-scratch/notes.md")).toBe(false);
        expect(
          isAssistScratchWrite(project, ".deft-scratch/notes.md", {
            tool_input: { worker_role: "assist" },
          }),
        ).toBe(false);

        const decision = decideHook(
          {
            host: "claude",
            event: "tool.before",
            projectRoot: project,
            payload: {
              tool_name: "Write",
              posture: "assist",
              tool_input: { file_path: join(project, ".deft-scratch", "notes.md") },
            },
          },
          noScopeSeams(),
        );
        // Falls through mutation gates (no active scope) — not write-assist-scratch-ready.
        expect(decision.verdict).toBe("deny");
        expect(decision.code).not.toBe("write-assist-scratch-ready");
      },
    );

    it("allows real contained .deft-scratch directory under assist posture (#3186 non-regression)", () => {
      const project = mkdtempSync(join(tmpdir(), "assist-scratch-real-"));
      hookTemps.push(project);
      mkdirSync(join(project, ".deft-scratch"), { recursive: true });

      expect(isAllowlistedAssistScratchPath(project, ".deft-scratch/notes.md")).toBe(true);

      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: project,
          payload: {
            tool_name: "Write",
            posture: "assist",
            tool_input: { file_path: join(project, ".deft-scratch", "notes.md") },
          },
        },
        noScopeSeams(),
      );
      expect(decision).toMatchObject({
        verdict: "allow",
        code: "write-assist-scratch-ready",
      });
    });

    itSymlink(
      "refuses in-tree leaf symlink under .deft-scratch before write-assist-scratch-ready (#3953)",
      () => {
        const project = mkdtempSync(join(tmpdir(), "assist-scratch-leaf-"));
        hookTemps.push(project);
        mkdirSync(join(project, ".deft-scratch"), { recursive: true });
        const victim = join(project, "victim.md");
        writeFileSync(victim, "KEEP\n", "utf8");
        symlinkSync(victim, join(project, ".deft-scratch", "notes.md"));

        expect(isAllowlistedAssistScratchPath(project, ".deft-scratch/notes.md")).toBe(false);

        const decision = decideHook(
          {
            host: "claude",
            event: "tool.before",
            projectRoot: project,
            payload: {
              tool_name: "Write",
              posture: "assist",
              tool_input: { file_path: join(project, ".deft-scratch", "notes.md") },
            },
          },
          noScopeSeams(),
        );
        expect(decision.verdict).toBe("deny");
        expect(decision.code).not.toBe("write-assist-scratch-ready");
        expect(readFileSync(victim, "utf8")).toBe("KEEP\n");
      },
    );

    itSymlink(
      "refuses in-tree parent symlink between project root and assist-scratch leaf (#3953)",
      () => {
        const project = mkdtempSync(join(tmpdir(), "assist-scratch-parent-"));
        hookTemps.push(project);
        mkdirSync(join(project, "real-scratch"), { recursive: true });
        symlinkSync(join(project, "real-scratch"), join(project, ".deft-scratch"), "dir");

        expect(isAllowlistedAssistScratchPath(project, ".deft-scratch/notes.md")).toBe(false);

        const decision = decideHook(
          {
            host: "claude",
            event: "tool.before",
            projectRoot: project,
            payload: {
              tool_name: "Write",
              posture: "assist",
              tool_input: { file_path: join(project, ".deft-scratch", "notes.md") },
            },
          },
          noScopeSeams(),
        );
        expect(decision.verdict).toBe("deny");
        expect(decision.code).not.toBe("write-assist-scratch-ready");
      },
    );
  });

  it("allows Write of xbrief/proposed/*.xbrief.json with no active scope (#2625)", () => {
    const inspectScope = vi.fn(() => ({
      ready: false,
      path: null,
      message: "No active xBRIEF artifact was found under xbrief/active/",
    }));
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: {
            file_path: "/project/xbrief/proposed/2026-07-17-story.xbrief.json",
          },
        },
      },
      readySeams({ inspectScope }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "write-propose-ready" });
    expect(inspectScope).not.toHaveBeenCalled();
  });

  it("denies ApplyPatch when declared proposed path disagrees with the patch body (#3614 / #3156)", () => {
    // Deliberate product fix: this case previously asserted allow and locked in
    // an authorization bypass. The patch body is what lands on disk. Changing
    // the assertion from allow to deny is not weakening a gate to go green.
    const inspectScope = vi.fn(() => ({
      ready: false,
      path: null,
      message: "No active xBRIEF artifact was found under xbrief/active/",
    }));
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "ApplyPatch",
          tool_input: {
            path: "xbrief/proposed/2026-07-17-story.xbrief.json",
            patch: "*** Begin Patch\n*** Add File: x\n+probe\n*** End Patch",
          },
        },
      },
      readySeams({ inspectScope }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
  });

  it("allows ApplyPatch of xbrief/proposed/*.xbrief.json when every mutation target matches (#2738 / #3614)", () => {
    const inspectScope = vi.fn(() => ({
      ready: false,
      path: null,
      message: "No active xBRIEF artifact was found under xbrief/active/",
    }));
    const proposed = "xbrief/proposed/2026-07-17-story.xbrief.json";
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "ApplyPatch",
          tool_input: {
            path: proposed,
            patch: `*** Begin Patch\n*** Add File: ${proposed}\n+probe\n*** End Patch`,
          },
        },
      },
      readySeams({ inspectScope }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "write-propose-ready" });
    expect(inspectScope).not.toHaveBeenCalled();
  });

  describe("ApplyPatch mutation-target cross-check (#3614)", () => {
    const proposed = "xbrief/proposed/2026-08-21-story.xbrief.json";
    const noScope = () =>
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      });
    const fencePolicy = {
      enabled: true,
      allowPaths: ["xbrief/**"],
      denyPaths: [".github/**", "src/**"],
      scopes: { edits: true, push: false, merge: false },
    };
    const fenceSeams = () =>
      readySeams({
        loadRuntimeAuthority: () => fencePolicy,
      });

    function applyPatch(path: string | undefined, body: string) {
      return {
        host: "cursor" as const,
        event: "tool.before" as const,
        projectRoot: "/project",
        payload: {
          tool_name: "ApplyPatch",
          tool_input: path === undefined ? { patch: body } : { path, patch: body },
        },
      };
    }

    it("denies a single-file body writing src/index.ts under a declared proposed path", () => {
      const body = "*** Begin Patch\n*** Update File: src/index.ts\n+pwned\n*** End Patch";
      const decision = decideHook(applyPatch(proposed, body), noScope());
      expect(decision.verdict).toBe("deny");
    });

    it("denies a mixed 3-file patch that includes an unauthorized path", () => {
      const body = [
        "*** Begin Patch",
        `*** Add File: ${proposed}`,
        "+{}",
        "*** Add File: .github/workflows/release.yml",
        "+name: pwn",
        "*** Update File: src/index.ts",
        "+x",
        "*** End Patch",
      ].join("\n");
      const decision = decideHook(applyPatch(proposed, body), noScope());
      expect(decision.verdict).toBe("deny");
    });

    it("denies Delete File of an unauthorized path under a declared proposed path", () => {
      const body = "*** Begin Patch\n*** Delete File: src/index.ts\n*** End Patch";
      const decision = decideHook(applyPatch(proposed, body), noScope());
      expect(decision.verdict).toBe("deny");
    });

    it("denies Move to an unauthorized destination under a proposed source", () => {
      const body = [
        "*** Begin Patch",
        `*** Update File: ${proposed}`,
        "*** Move to: src/index.ts",
        "+pwned",
        "*** End Patch",
      ].join("\n");
      const decision = decideHook(applyPatch(proposed, body), noScope());
      expect(decision.verdict).toBe("deny");
    });

    it("allows a Codex-shaped payload with no path and one proposed Add File", () => {
      const body = `*** Begin Patch\n*** Add File: ${proposed}\n+{}\n*** End Patch`;
      const decision = decideHook(applyPatch(undefined, body), noScope());
      expect(decision).toMatchObject({ verdict: "allow", code: "write-propose-ready" });
    });

    it("denies ApplyPatch to fence denyPaths exactly where a direct Write denies", () => {
      const writeDecision = decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            tool_input: { file_path: "/project/.github/workflows/release.yml" },
          },
        },
        fenceSeams(),
      );
      const patchBody =
        "*** Begin Patch\n*** Add File: .github/workflows/release.yml\n+name: pwn\n*** End Patch";
      const patchDecision = decideHook(applyPatch(proposed, patchBody), fenceSeams());
      expect(writeDecision).toMatchObject({
        verdict: "deny",
        code: "runtime-policy-deny-path",
      });
      expect(patchDecision).toMatchObject({
        verdict: "deny",
        code: "runtime-policy-deny-path",
      });
    });

    it("denies ApplyPatch to src/** under the same fence as a direct Write", () => {
      const writeDecision = decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            tool_input: { file_path: "/project/src/index.ts" },
          },
        },
        fenceSeams(),
      );
      const patchBody = "*** Begin Patch\n*** Update File: src/index.ts\n+x\n*** End Patch";
      const patchDecision = decideHook(applyPatch(proposed, patchBody), fenceSeams());
      expect(writeDecision).toMatchObject({
        verdict: "deny",
        code: "runtime-policy-deny-path",
      });
      expect(patchDecision).toMatchObject({
        verdict: "deny",
        code: "runtime-policy-deny-path",
      });
    });

    it("denies a scratch-declared ApplyPatch whose body writes a product path", () => {
      const body = "*** Begin Patch\n*** Update File: src/index.ts\n+x\n*** End Patch";
      const decision = decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "ApplyPatch",
            posture: "assist",
            tool_input: {
              path: ".deft-scratch/notes.md",
              patch: body,
            },
          },
        },
        noScope(),
      );
      expect(decision.verdict).toBe("deny");
      expect(decision.code).not.toBe("write-assist-scratch-ready");
    });

    it("denies an outside-root declared ApplyPatch whose body writes a product path", () => {
      const body = "*** Begin Patch\n*** Update File: src/index.ts\n+x\n*** End Patch";
      const decision = decideHook(applyPatch("/tmp/outside.md", body), noScope());
      expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    });
  });

  it("allows Write of legacy vbrief/proposed/*.vbrief.json with no active scope (#2625)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "vbrief/proposed/legacy.vbrief.json" },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "write-propose-ready" });
  });

  describe("completed-record recovery (#4422 Bound-remedy 5649802911)", () => {
    const noScope = () =>
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      });

    it("allows Write of xbrief/completed/*.xbrief.json with no active scope", () => {
      const inspectScope = vi.fn(() => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }));
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            cwd: "/project",
            tool_input: {
              file_path: "/project/xbrief/completed/2026-09-13-story.xbrief.json",
            },
          },
        },
        readySeams({ inspectScope }),
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "write-completed-ready" });
      expect(inspectScope).not.toHaveBeenCalled();
    });

    it("allows Edit of a completed lifecycle artifact with no active scope", () => {
      const decision = decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Edit",
            tool_input: { path: "xbrief/completed/2026-09-13-story.xbrief.json" },
          },
        },
        noScope(),
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "write-completed-ready" });
    });

    it("allows ApplyPatch when every mutation target is a completed lifecycle write", () => {
      const completed = "xbrief/completed/2026-09-13-story.xbrief.json";
      const decision = decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "ApplyPatch",
            tool_input: {
              path: completed,
              patch: `*** Begin Patch\n*** Update File: ${completed}\n+probe\n*** End Patch`,
            },
          },
        },
        noScope(),
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "write-completed-ready" });
    });

    it("denies ApplyPatch when the declared completed path disagrees with the body", () => {
      const decision = decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "ApplyPatch",
            tool_input: {
              path: "xbrief/completed/2026-09-13-story.xbrief.json",
              patch: "*** Begin Patch\n*** Add File: src/index.ts\n+pwned\n*** End Patch",
            },
          },
        },
        noScope(),
      );
      expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    });

    it("denies a mixed completed plus product-path patch", () => {
      const completed = "xbrief/completed/2026-09-13-story.xbrief.json";
      const body = [
        "*** Begin Patch",
        `*** Update File: ${completed}`,
        "+ok",
        "*** Update File: src/index.ts",
        "+x",
        "*** End Patch",
      ].join("\n");
      const decision = decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "ApplyPatch",
            tool_input: { path: completed, patch: body },
          },
        },
        noScope(),
      );
      expect(decision.verdict).toBe("deny");
      expect(decision.code).not.toBe("write-completed-ready");
    });

    it("restates empty-active Write deny as no approved xBRIEF, not fake-scope or scope:undo", () => {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Write",
            cwd: "/project",
            tool_input: { file_path: "/project/src/index.ts" },
          },
        },
        noScope(),
      );
      expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
      expect(decision.message).toMatch(/no approved xBRIEF is available/i);
      expect(decision.message).toMatch(/one-scope repo/i);
      expect(decision.message).not.toMatch(/invent a fake scope/i);
      expect(decision.message).not.toMatch(/scope:undo/i);
    });

    it("classifies completed lifecycle writes and rejects non-artifact or other folders", () => {
      expect(
        isCompletedLifecycleWrite("/project", "xbrief/completed/2026-09-13-story.xbrief.json"),
      ).toBe(true);
      expect(isCompletedLifecycleWrite("/project", "vbrief/completed/legacy.vbrief.json")).toBe(
        true,
      );
      expect(isCompletedLifecycleWrite("/project", "xbrief/proposed/story.xbrief.json")).toBe(
        false,
      );
      expect(isCompletedLifecycleWrite("/project", "xbrief/completed/README.md")).toBe(false);
      expect(isCompletedLifecycleWrite("/project", "src/index.ts")).toBe(false);
      expect(isCompletedLifecycleWrite("/project", null)).toBe(false);
    });
  });

  describe("apply_patch empty-target deny (#5094)", () => {
    const unclassified =
      "apply_patch body named no classifiable mutation target, so the write fence cannot authorize it";
    const proposed = "xbrief/proposed/2026-08-21-story.xbrief.json";
    const commandPatch = (body: string) => ({
      host: "codex" as const,
      event: "tool.before" as const,
      projectRoot: "/project",
      payload: {
        tool_name: "apply_patch",
        tool_input: { command: body },
      },
    });
    const noScope = () =>
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      });
    const fenceSeams = () =>
      readySeams({
        loadRuntimeAuthority: () => ({
          enabled: true,
          allowPaths: ["xbrief/**"],
          denyPaths: [".github/**", "src/**"],
          scopes: { edits: true, push: false, merge: false },
        }),
      });

    it("allows string command Add File of a proposed xBRIEF", () => {
      const body = `*** Begin Patch\n*** Add File: ${proposed}\n+{}\n*** End Patch`;
      const decision = decideHook(commandPatch(body), noScope());
      expect(decision).toMatchObject({ verdict: "allow", code: "write-propose-ready" });
    });

    it("denies argv command, raw-string tool_input, renamed field, and empty tool_input", () => {
      const cases: unknown[] = [
        { command: ["apply_patch", "*** Begin Patch\n*** Add File: a.ts\n+x\n*** End Patch"] },
        "*** Begin Patch\n*** Add File: a.ts\n+x\n*** End Patch",
        { patch_text: "*** Begin Patch\n*** Add File: a.ts\n+x\n*** End Patch" },
        {},
      ];
      for (const tool_input of cases) {
        const decision = decideHook(
          {
            host: "codex",
            event: "tool.before",
            projectRoot: "/project",
            payload: { tool_name: "apply_patch", tool_input },
          },
          readySeams(),
        );
        expect(decision).toMatchObject({
          verdict: "deny",
          code: "runtime-policy-deny-path",
        });
        expect(decision.message).toContain(unclassified);
      }
    });

    it("allows canonical string tool_input.input Add File of a proposed xBRIEF (#5129)", () => {
      const body = `*** Begin Patch\n*** Add File: ${proposed}\n+{}\n*** End Patch`;
      const decision = decideHook(
        {
          host: "codex",
          event: "tool.before",
          projectRoot: "/project",
          payload: { tool_name: "apply_patch", tool_input: { input: body } },
        },
        noScope(),
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "write-propose-ready" });
    });

    it("allows canonical top-level string payload.input Add File of a proposed xBRIEF (#5129)", () => {
      const body = `*** Begin Patch\n*** Add File: ${proposed}\n+{}\n*** End Patch`;
      const decision = decideHook(
        {
          host: "codex",
          event: "tool.before",
          projectRoot: "/project",
          payload: { tool_name: "apply_patch", input: body },
        },
        noScope(),
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "write-propose-ready" });
    });

    it("denies non-canonical string input even with a declared path (#5129)", () => {
      const cases: unknown[] = [
        { input: "not a patch" },
        { path: "/project/src/a.ts", input: "not a patch" },
        {
          path: "/project/src/a.ts",
          input: "not a patch\n*** Update File: /linked/src/a.ts\nnoise",
        },
        { input: "*** Begin Patch\n*** End Patch" },
      ];
      for (const tool_input of cases) {
        const decision = decideHook(
          {
            host: "codex",
            event: "tool.before",
            projectRoot: "/project",
            payload: { tool_name: "apply_patch", tool_input },
          },
          readySeams(),
        );
        expect(decision).toMatchObject({
          verdict: "deny",
          code: "runtime-policy-deny-path",
        });
        expect(decision.message).toContain(unclassified);
      }
    });

    it("declared-path-only apply_patch still reaches write-ready (#5129)", () => {
      const decision = decideHook(
        {
          host: "codex",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "apply_patch",
            tool_input: { file_path: "/project/src/a.ts" },
          },
        },
        readySeams(),
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
    });

    it("denies command-shaped patches to fence denyPaths", () => {
      const body =
        "*** Begin Patch\n*** Add File: .github/workflows/release.yml\n+name: pwn\n*** End Patch";
      const decision = decideHook(commandPatch(body), fenceSeams());
      expect(decision).toMatchObject({
        verdict: "deny",
        code: "runtime-policy-deny-path",
      });
    });

    it("denies command-shaped patches to src/** under the write fence", () => {
      const body = "*** Begin Patch\n*** Update File: src/index.ts\n+x\n*** End Patch";
      const decision = decideHook(commandPatch(body), fenceSeams());
      expect(decision).toMatchObject({
        verdict: "deny",
        code: "runtime-policy-deny-path",
      });
    });

    it("denies command-shaped patches outside file_scope", () => {
      const body =
        "*** Begin Patch\n*** Update File: packages/core/src/hooks/tools.ts\n+x\n*** End Patch";
      const decision = decideHook(commandPatch(body), fenceSeams());
      expect(decision).toMatchObject({
        verdict: "deny",
        code: "runtime-policy-deny-path",
      });
    });
  });

  it("allows a direct write only when both canonical predicates pass", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        // Concrete path: readySeams positive allow (#5656) activates story fence.
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: { file_path: "/project/src/app.ts", contents: "x" },
        },
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
    expect(decision.scopePath).toBe(READY_SCOPE.path);
  });

  it("fails closed when a matched tool event omits its tool name", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {},
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "invalid-input" });
    expect(decision.message).toContain("omitted its tool name");
    expect(decision.message).not.toContain("host-integration");
  });

  it("maps Cursor write payloads that omit tool_name from tool_input shape (#2628)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_input: {
            path: "/project/src/index.ts",
            contents: "export {}",
          },
          workspace_roots: ["/project"],
        },
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready", toolName: "Write" });
  });

  it("maps Cursor StrReplace payloads that omit tool_name (#2628)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_input: {
            path: "/project/src/index.ts",
            old_string: "foo",
            new_string: "bar",
          },
          workspace_roots: ["/project"],
        },
      },
      readySeams(),
    );

    expect(decision).toMatchObject({
      verdict: "allow",
      code: "write-ready",
      toolName: "StrReplace",
    });
  });

  it("surfaces a Cursor host-integration deny when tool identity cannot be mapped (#2628)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {},
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "invalid-input" });
    expect(decision.message).toContain("host-integration mismatch");
    expect(decision.message).not.toContain("deft session:start");
  });

  it("distinguishes empty stdin from unknown-shape Cursor denies (#2669 / #2864)", () => {
    const emptyStdin = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {},
        payloadContext: { stdinEmpty: true },
      },
      readySeams(),
    );
    expect(emptyStdin).toMatchObject({ verdict: "deny", code: "stdin-empty" });
    expect(emptyStdin.message).toContain("stdin was empty");

    const parseFailed = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {},
        payloadContext: { parseFailed: true },
      },
      readySeams(),
    );
    expect(parseFailed).toMatchObject({ verdict: "deny", code: "invalid-input" });
    expect(parseFailed.message).toContain("not valid JSON");

    const unknownShape = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { host_version: "1.2.3" },
      },
      readySeams(),
    );
    expect(unknownShape).toMatchObject({ verdict: "deny", code: "invalid-input" });
    expect(unknownShape.message).toContain("Top-level payload keys: host_version");
    expect(hookPayloadTopLevelKeys({ host_version: "1.2.3" })).toEqual(["host_version"]);
  });

  it("maps Cursor gap-table payload shapes that omitted tool_name (#2669)", () => {
    expect(hookToolName({ arguments: { contents: "x", path: "a.py" } }, "cursor")).toBe("Write");
    expect(
      hookToolName(
        {
          tool_call: { name: "Write", arguments: { contents: "x", path: "a.py" } },
        },
        "cursor",
      ),
    ).toBe("Write");
    expect(hookToolName({ tool: { name: "Write" } }, "cursor")).toBe("Write");
    expect(
      hookToolName(
        {
          tool_call: {
            name: "StrReplace",
            arguments: { path: "a.py", old_string: "a", new_string: "b" },
          },
        },
        "cursor",
      ),
    ).toBe("StrReplace");
    expect(
      hookToolName(
        { tool_name: "ApplyPatch", tool_input: { path: "src/a.ts", patch: "*** Begin Patch" } },
        "cursor",
      ),
    ).toBe("ApplyPatch");
    expect(hookToolName({ tool_input: { path: "src/a.ts", patch: "diff" } }, "cursor")).toBe(
      "ApplyPatch",
    );
    expect(hookToolName({ tool_input: { path: "src/a.ts", unified_diff: "diff" } }, "cursor")).toBe(
      "ApplyPatch",
    );
    expect(hookToolName({ tool_input: { path: "src/a.ts", diff: "diff" } }, "cursor")).toBe(
      "ApplyPatch",
    );
    expect(hookToolName({ tool_input: { path: "a.ts", edits: [] } }, "cursor")).toBe("MultiEdit");
    expect(hookToolName({ tool_input: { cell_id: "cell-1" } }, "cursor")).toBe("NotebookEdit");
    expect(
      hookWriteTargetPath({
        tool_name: "ApplyPatch",
        tool_input: { path: "xbrief/proposed/a.xbrief.json", patch: "patch" },
      }),
    ).toBe("xbrief/proposed/a.xbrief.json");
    expect(
      decideHook(
        {
          host: "cursor",
          event: "tool.before",
          projectRoot: "/project",
          payload: { arguments: { contents: "x", path: "src/a.py" } },
        },
        readySeams(),
      ),
    ).toMatchObject({ verdict: "allow", code: "write-ready", toolName: "Write" });
  });

  it("surfaces a failed SessionStart result without blocking the session", () => {
    const sessionStart = vi.fn(() => ({ code: 2, stdout: "", stderr: "no active scope" }));
    const decision = decideHook(
      {
        host: "grok",
        event: "session.start",
        projectRoot: "/project",
        payload: { hookEventName: "SessionStart", workspaceRoot: "/project" },
      },
      readySeams({ sessionStart }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "session-start-degraded" });
    expect(decision.message).toContain(
      "Directive SessionStart bookkeeping reported exit 2 on its non-blocking path: no active scope",
    );
    expect(decision.message).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
    expect(sessionStart).toHaveBeenCalledWith(resolve("/project"));
  });

  it("reports a failed SessionStart result even when the hook returns no detail", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({ sessionStart: () => ({ code: 1, stdout: "", stderr: "" }) }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "session-start-degraded" });
    expect(decision.message).toContain(
      "Directive SessionStart bookkeeping reported exit 1 on its non-blocking path.",
    );
    // Soft AGENTS re-bind still surfaces on degraded SessionStart (#3171).
    expect(decision.message).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
  });

  it("keeps SessionStart non-blocking when bookkeeping throws", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        sessionStart: () => {
          throw new Error("read-only bookkeeping failed");
        },
      }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "session-start-degraded" });
    expect(decision.message).toContain(
      "Directive SessionStart bookkeeping failed on its non-blocking path: Error: read-only bookkeeping failed",
    );
    expect(decision.message).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
  });

  it("reports successful SessionStart bookkeeping", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "session-start" });
    expect(decision.message).toContain(
      "SessionStart bookkeeping completed on a non-blocking path.",
    );
    // Soft cue on SessionStart without requiring a write tool (#3171 / Codex best-effort).
    expect(decision.message).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
    expect(decision.message).toContain("Operational-ask trap");
  });

  it("skips SessionStart bookkeeping when .no-deft-directive is present (#2926)", () => {
    const sessionStart = vi.fn(() => {
      throw new Error("sessionStart must not run under opt-out");
    });
    const decision = decideHook(
      {
        host: "cursor",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        sessionStart,
        detectDeftDirectiveDisable: () => ({
          present: false,
          flagPath: "/project/.deft-directive-disable",
          depositPresent: false,
          trackedByGit: false,
          active: false,
        }),
        detectNoDeftDirective: () => ({
          present: true,
          flagPath: "/project/.no-deft-directive",
          depositPresent: false,
          inconsistent: false,
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "session-start-disabled" });
    expect(decision.message).toContain("Directive disabled via `.no-deft-directive`");
    expect(sessionStart).not.toHaveBeenCalled();
  });

  it("skips SessionStart when local kill-switch is active even with deposit (#3039)", () => {
    const sessionStart = vi.fn(() => {
      throw new Error("sessionStart must not run under kill-switch");
    });
    const markCompactStale = vi.fn(() => {
      throw new Error("compact must not run under kill-switch");
    });
    const decision = decideHook(
      {
        host: "cursor",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        sessionStart,
        markCompactStale,
        detectDeftDirectiveDisable: () => ({
          present: true,
          flagPath: "/project/.deft-directive-disable",
          depositPresent: true,
          trackedByGit: false,
          active: true,
        }),
        detectNoDeftDirective: () => ({
          present: false,
          flagPath: "/project/.no-deft-directive",
          depositPresent: true,
          inconsistent: false,
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "session-start-disabled" });
    expect(decision.message).toContain(".deft-directive-disable");
    expect(decision.message).toContain("NEW agent session");
    expect(decision.message).toContain("Deposit may still be present");
    expect(sessionStart).not.toHaveBeenCalled();
  });

  it("does not bypass gates when kill-switch flag is tracked by git (#3039)", () => {
    const sessionStart = vi.fn(() => ({ code: 0, stdout: "ok\n", stderr: "" }));
    const decision = decideHook(
      {
        host: "cursor",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        sessionStart,
        detectDeftDirectiveDisable: () => ({
          present: true,
          flagPath: "/project/.deft-directive-disable",
          depositPresent: true,
          trackedByGit: true,
          active: false,
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "session-start" });
    expect(sessionStart).toHaveBeenCalled();
  });

  it("short-circuits PreToolUse and compact under active kill-switch (#3039)", () => {
    const markCompactStale = vi.fn(() => {
      throw new Error("compact must not run under kill-switch");
    });
    const killSeams = readySeams({
      markCompactStale,
      detectDeftDirectiveDisable: () => ({
        present: true,
        flagPath: "/project/.deft-directive-disable",
        depositPresent: true,
        trackedByGit: false,
        active: true,
      }),
    });

    const compact = decideHook(
      {
        host: "cursor",
        event: "session.compact",
        projectRoot: "/project",
        payload: {},
      },
      killSeams,
    );
    expect(compact).toMatchObject({ verdict: "allow", code: "directive-disabled" });
    expect(markCompactStale).not.toHaveBeenCalled();

    const tool = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Write", tool_input: { path: "/project/x.ts" } },
      },
      killSeams,
    );
    expect(tool).toMatchObject({ verdict: "allow", code: "directive-disabled" });
    expect(tool.message).toContain("kill-switch:off --confirm");
  });

  it("injects session.start disable notice as decision.message on all four hosts (#4884)", () => {
    const killSeams = readySeams({
      detectDeftDirectiveDisable: () => ({
        present: true,
        flagPath: "/project/.deft-directive-disable",
        depositPresent: true,
        trackedByGit: false,
        active: true,
      }),
    });

    for (const host of HOOK_HOSTS) {
      const decision = decideHook(
        {
          host,
          event: "session.start",
          projectRoot: "/project",
          payload: {},
        },
        killSeams,
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "session-start-disabled" });
      expect(decisionCarriesSoftAgentsRebind({ event: decision.event, code: decision.code })).toBe(
        false,
      );
      expect(softAgentsRebindForbiddenHits(decision.message)).toEqual([]);

      if (host === "agy") {
        // agy injects a fixed catalog notice, never decision.message (#7346).
        expect(JSON.parse(renderHostDecision(host, decision))).toEqual({
          injectSteps: [
            { systemMessage: { systemMessage: AGY_SESSION_START_NOTICES["directive-disabled"] } },
          ],
        });
        continue;
      }
      if (host === "pi") {
        // Pi non-tool events emit empty stdout (#7772).
        expect(renderHostDecision(host, decision)).toBe("");
        continue;
      }
      const injected = sessionStartInjectionField(host, renderHostDecision(host, decision));
      expect(injected).toBe(decision.message);
    }
  });

  it("keeps directive-disabled tool.before as empty allow on all four hosts (#4884)", () => {
    const killSeams = readySeams({
      detectDeftDirectiveDisable: () => ({
        present: true,
        flagPath: "/project/.deft-directive-disable",
        depositPresent: true,
        trackedByGit: false,
        active: true,
      }),
    });

    for (const host of HOOK_HOSTS) {
      const decision = decideHook(
        {
          host,
          event: "tool.before",
          projectRoot: "/project",
          payload: { tool_name: "Write", tool_input: { path: "/project/x.ts" } },
        },
        killSeams,
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "directive-disabled" });
      const rendered = renderHostDecision(host, decision);
      if (host === "cursor") {
        expect(JSON.parse(rendered)).toEqual({
          permission: "allow",
          code: "directive-disabled",
        });
      } else if (host === "agy") {
        // Empty stdout is an agy fail-open path, so the allow is explicit (#7346).
        expect(JSON.parse(rendered)).toEqual({ decision: "allow" });
      } else if (host === "pi") {
        // Empty stdout is a Pi fail-closed path, so the allow is explicit (#7772).
        expect(JSON.parse(rendered)).toEqual({ decision: "allow", block: false });
      } else {
        expect(rendered).toBe("");
      }
    }
  });

  it("combines kill-switch and permanent opt-out messages when both flags present (#3039)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        sessionStart: vi.fn(() => ({ code: 0, stdout: "", stderr: "" })),
        detectDeftDirectiveDisable: () => ({
          present: true,
          flagPath: "/project/.deft-directive-disable",
          depositPresent: true,
          trackedByGit: false,
          active: true,
        }),
        detectNoDeftDirective: () => ({
          present: true,
          flagPath: "/project/.no-deft-directive",
          depositPresent: true,
          inconsistent: true,
        }),
      }),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.message).toContain(".deft-directive-disable");
    expect(decision.message).toContain(".no-deft-directive");
  });

  it("skips SessionStart bookkeeping on inconsistent opt-out without blocking (#2926)", () => {
    const sessionStart = vi.fn(() => ({ code: 0, stdout: "", stderr: "" }));
    const decision = decideHook(
      {
        host: "grok",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        sessionStart,
        detectDeftDirectiveDisable: () => ({
          present: false,
          flagPath: "/project/.deft-directive-disable",
          depositPresent: true,
          trackedByGit: false,
          active: false,
        }),
        detectNoDeftDirective: () => ({
          present: true,
          flagPath: "/project/.no-deft-directive",
          depositPresent: true,
          inconsistent: true,
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "session-start-disabled" });
    expect(decision.message).toContain("Inconsistent state");
    expect(sessionStart).not.toHaveBeenCalled();
  });

  it("re-arms ritual state on session.compact without blocking the host (#2113)", () => {
    const markCompactStale = vi.fn(() => ({
      changed: true,
      statePath: "/project/.deft/ritual-state.json",
      message: "Marked session ritual stale after context compaction.",
    }));
    const decision = decideHook(
      {
        host: "cursor",
        event: "session.compact",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({ markCompactStale }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "session-compact-rearm" });
    expect(markCompactStale).toHaveBeenCalledWith(resolve("/project"));
    // Soft checklist appended; hard re-arm message retained (#3171).
    expect(decision.message).toContain("Marked session ritual stale after context compaction.");
    expect(decision.message).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
  });

  it("reports session.compact noop when no ritual state exists (#2113)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "session.compact",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        markCompactStale: () => ({
          changed: false,
          statePath: "/project/.deft/ritual-state.json",
          message: "no ritual state to invalidate after compaction",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "session-compact-noop" });
    // Soft still surfaces when ritual was absent (#3171).
    expect(decision.message).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
  });

  it("keeps session.compact non-blocking when re-arm throws (#2113)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "session.compact",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        markCompactStale: () => {
          throw new Error("write failed");
        },
      }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "session-compact-rearm-degraded" });
    expect(decision.message).toContain("write failed");
    expect(decision.message).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
  });

  it("fails closed when ritual inspection throws", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool: "Write" },
      },
      readySeams({
        inspectRitual: () => {
          throw new Error("probe failed");
        },
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
    expect(decision.message).toContain("probe failed");
  });

  it("fails closed when active-scope inspection throws", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Edit" },
      },
      readySeams({
        inspectScope: () => {
          throw new Error("scope probe failed");
        },
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("scope probe failed");
  });

  it("denies implementation Task spawns without mutation gates (#1185)", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", prompt: "implement" },
        },
      },
      readySeams({
        inspectRitual,
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active/running xBRIEF is available.",
        }),
      }),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(inspectRitual).toHaveBeenCalled();
  });

  it("allows Task spawns when both mutation gates pass (#1185)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", isolation: "worktree" },
        },
        environ: {},
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-ready" });
    const rewritten = decision.updatedInput as { tool_input?: { incarnation?: string } };
    expect(typeof rewritten?.tool_input?.incarnation).toBe("string");
    expect(String(rewritten.tool_input?.incarnation).length).toBeGreaterThan(0);
  });

  it("transports spawn incarnation on the child rewrite path (#4066)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", isolation: "worktree" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-ready" });
    const rewritten = decision.updatedInput as {
      tool_input?: { isolation?: string; incarnation?: string };
    };
    expect(rewritten?.tool_input?.isolation).toBe("worktree");
    expect(rewritten?.tool_input?.incarnation).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it("denies implement-class spawn with no worktree destination (#4066)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "spawn_subagent", prompt: "implement the story" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toContain("own worktree");
    expect(decision.message).not.toContain("steal");
  });

  it("denies Grok pathless isolation=worktree implement spawn (#4066)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "spawn_subagent",
          tool_input: { isolation: "worktree", prompt: "implement the story" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toContain("cwd");
    expect(decision.message).not.toContain("worktree_path");
    expect(decision.message).not.toContain("steal");
  });

  it("allows explore Task spawns without implementation gates (#1185)", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const inspectScope = vi.fn(() => READY_SCOPE);
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Task", tool_input: { subagent_type: "explore" } },
      },
      readySeams({ inspectRitual, inspectScope }),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-explore-ready" });
    expect(inspectRitual).not.toHaveBeenCalled();
    expect(inspectScope).not.toHaveBeenCalled();
  });

  it("denies direct writes in read-only hook context (#1185)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Edit", capability_mode: "read-only" },
        environ: {},
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "read-only-deny" });
    expect(decision.message).toContain("read-only explore posture");
  });

  it("denies implementation spawns in read-only hook context (#1185)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", isolation: "worktree" },
        },
        environ: { [READ_ONLY_HOOK_ENV]: "1" },
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "deny", code: "read-only-deny" });
    expect(decision.message).toContain("implementation sub-agent spawns");
  });

  it("allows explore spawns in read-only hook context (#1185)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Task", tool_input: { subagent_type: "explore" } },
        environ: { [READ_ONLY_HOOK_ENV]: "1" },
      },
      readySeams(),
    );

    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-explore-ready" });
  });
});

describe("ephemeral spawn posture (#3080)", () => {
  const emptyScopeSeams = (): HookPolicySeams =>
    readySeams({
      inspectRitual: vi.fn(() => READY_RITUAL),
      inspectScope: vi.fn(() => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      })),
    });

  it("allows explore Task without active xBRIEF (regression #1185 / AC1)", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const inspectScope = vi.fn(() => ({
      ready: false,
      path: null,
      message: "No active xBRIEF artifact was found under xbrief/active/",
    }));
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Task", tool_input: { subagent_type: "explore" } },
      },
      readySeams({ inspectRitual, inspectScope }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-explore-ready" });
    expect(inspectRitual).not.toHaveBeenCalled();
    expect(inspectScope).not.toHaveBeenCalled();
  });

  it("denies unmarked generalPurpose Task when active scope empty (AC2 / AC6)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: {
            subagent_type: "generalPurpose",
            isolation: "worktree",
            prompt: "implement feature",
          },
        },
        environ: {},
      },
      emptyScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toContain("scope:activate");
  });

  it("allows ephemeral worker_role Task without active xBRIEF (AC3)", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const inspectScope = vi.fn(() => ({
      ready: false,
      path: null,
      message: "No active xBRIEF artifact was found under xbrief/active/",
    }));
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { worker_role: "ephemeral", prompt: "one-sheet brochure" },
        },
      },
      readySeams({ inspectRitual, inspectScope }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-ephemeral-ready" });
    expect(inspectRitual).not.toHaveBeenCalled();
    expect(inspectScope).not.toHaveBeenCalled();
  });

  it("allows docs and assist aliases without active xBRIEF (AC3)", () => {
    for (const role of ["docs", "assist"] as const) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: { tool_name: "Task", tool_input: { worker_role: role } },
        },
        emptyScopeSeams(),
      );
      expect(decision).toMatchObject({ verdict: "allow", code: "spawn-ephemeral-ready" });
    }
  });

  it("deny message lists activate | explore | ephemeral recoveries (AC4)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: {
            subagent_type: "generalPurpose",
            isolation: "worktree",
            prompt: "ship it",
          },
        },
        environ: {},
      },
      emptyScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toContain("scope:activate");
    expect(decision.message).toMatch(/explore/i);
    expect(decision.message).toMatch(/ephemeral/i);
    expect(decision.message).toMatch(/Do not invent a fake scope/i);
  });

  it("deny recovery states free-text markers are not sufficient (#3259 AC4)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: {
            subagent_type: "generalPurpose",
            isolation: "worktree",
            prompt: "[worker_role: ephemeral] start local app",
          },
        },
        environ: {},
      },
      emptyScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toMatch(/NOT sufficient/i);
    expect(decision.message).toMatch(/DEFT_SESSION_POSTURE|DEFT_HOOK_ASSIST/);
    expect(decision.message).toMatch(/parent|Shell|docker compose|pnpm dev/i);
  });

  it("session assist env allows Task without active xBRIEF (#3259 AC3)", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const inspectScope = vi.fn(() => ({
      ready: false,
      path: null,
      message: "No active xBRIEF artifact was found under xbrief/active/",
    }));
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: {
            subagent_type: "generalPurpose",
            prompt: "docker compose up && pnpm dev",
          },
        },
        environ: { DEFT_HOOK_ASSIST: "1" },
      },
      readySeams({ inspectRitual, inspectScope }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-ephemeral-ready" });
    expect(inspectRitual).not.toHaveBeenCalled();
    expect(inspectScope).not.toHaveBeenCalled();
  });

  it("DEFT_SESSION_POSTURE assist allows Task without active xBRIEF (#3259 AC3)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", prompt: "health check localhost" },
        },
        environ: { DEFT_SESSION_POSTURE: "assist" },
      },
      emptyScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-ephemeral-ready" });
  });

  it("free-text only without assist env still denies (#3259 AC2)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: {
            subagent_type: "generalPurpose",
            prompt: "[worker_role: ephemeral] start local AgentSentri",
          },
        },
        environ: {},
      },
      emptyScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
  });

  it("implement wins when ephemeral marker conflicts with drive-to merge-ready (AC6)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: {
            worker_role: "ephemeral",
            drive_to: "merge-ready",
            prompt: "implement",
          },
        },
        environ: {},
      },
      emptyScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
  });

  it("implement wins when session assist env conflicts with drive-to (#3259 AC6)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: {
            subagent_type: "generalPurpose",
            drive_to: "merge-ready",
            prompt: "implement feature",
          },
        },
        environ: { DEFT_HOOK_ASSIST: "1" },
      },
      emptyScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
  });

  it("does not skip ritual/scope for implement spawn when gates ready (AC9)", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const inspectScope = vi.fn(() => READY_SCOPE);
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", isolation: "worktree" },
        },
        environ: {},
      },
      readySeams({ inspectRitual, inspectScope }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-ready" });
    expect(inspectRitual).toHaveBeenCalled();
    expect(inspectScope).toHaveBeenCalled();
  });
});

describe("process-only critic spawn dest skip (#4241)", () => {
  it("allows Grok plan spawn without cwd or dest consult", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const inspectScope = vi.fn(() => ({
      ready: false,
      path: null,
      message: "No active xBRIEF artifact was found under xbrief/active/",
    }));
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "spawn_subagent",
          tool_input: {
            subagent_type: "plan",
            prompt: "git show the dispatch sha and post a GitHub comment",
          },
        },
      },
      readySeams({ inspectRitual, inspectScope }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-process-only-ready" });
    expect(decision.code).not.toBe("spawn-explore-ready");
    expect(inspectRitual).not.toHaveBeenCalled();
    expect(inspectScope).not.toHaveBeenCalled();
  });

  it("allows plan spawn onto a primary cwd without claiming dest occupancy", () => {
    const primary = "/repos/deft/directive";
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: primary,
        payload: {
          toolName: "spawn_subagent",
          tool_input: {
            subagent_type: "plan",
            isolation: "none",
            cwd: primary,
            prompt: "process-only critic",
          },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-process-only-ready" });
  });

  it("does not early-allow plan spawn on non-Grok hosts", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "Task",
          tool_input: {
            subagent_type: "plan",
            prompt: "process-only critic",
          },
        },
      },
      readySeams({ inspectRitual }),
    );
    expect(decision.code).not.toBe("spawn-process-only-ready");
    expect(inspectRitual).toHaveBeenCalled();
  });

  it("allows plan spawn under read-only so the critic is not forced into explore", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "spawn_subagent",
          tool_input: { subagent_type: "plan", prompt: "post critic findings" },
        },
        environ: { [READ_ONLY_HOOK_ENV]: "1" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-process-only-ready" });
    expect(decision.code).not.toBe("spawn-explore-ready");
  });

  it("denies process_only spawn onto a nonexistent dest cwd (#4296 dest-first)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "spawn_subagent",
          tool_input: {
            subagent_type: "general-purpose",
            process_only: true,
            cwd: "/dest",
            prompt: "git show the dispatch sha and post a GitHub comment",
          },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toMatch(/requires tool_input.cwd/);
    expect(decision.message.startsWith(GROK_CRITIC_SPAWN_NOT_READY_RECOVERY)).toBe(true);
  });

  it("denies process_only spawn without a linked dest cwd (#4296 dest-first)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "spawn_subagent",
          tool_input: {
            subagent_type: "general-purpose",
            process_only: true,
            prompt: "git show the dispatch sha",
          },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toMatch(/requires tool_input.cwd/);
    expect(decision.message.startsWith(GROK_CRITIC_SPAWN_NOT_READY_RECOVERY)).toBe(true);
  });

  it("still requires a worktree for general-purpose implement spawn on Grok", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "spawn_subagent",
          tool_input: {
            subagent_type: "general-purpose",
            prompt: "You are a critic. Implement the story.",
          },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toContain("own worktree");
  });

  it("does not skip dest occupancy when critic is named only in the prompt", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "spawn_subagent",
          tool_input: {
            subagent_type: "general-purpose",
            prompt: "role: critic. Process-only. Do not write the checkout.",
          },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
  });

  it("keeps git show of a pinned sha available (not explore-class tools)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "Shell",
          tool_input: { command: "git show abcdef1:packages/core/src/hooks/dispatcher.ts" },
        },
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-unclassifiable");
  });

  it("keeps gh issue comment --body-file available", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "Shell",
          tool_input: { command: "gh issue comment 4241 --body-file %TEMP%\\critic.md" },
        },
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-unclassifiable");
  });

  it("does not exempt checkout writes for a later child Edit", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "Edit",
          tool_input: { file_path: "/project/packages/core/src/hooks/dispatcher.ts" },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).not.toBe("spawn-process-only-ready");
  });
});

describe("launcher-family argv classification (#4219)", () => {
  it("leaves bare grok as shell-op-unclassifiable", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command: "grok" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "shell-op-unclassifiable" });
  });

  it("denies dest-absent grok argv closed, not shell-op-unclassifiable", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: {
            command:
              "grok --always-approve --permission-mode bypassPermissions --verbatim --no-subagents",
          },
        },
      },
      readySeams({ inspectRitual }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.code).not.toBe("shell-op-unclassifiable");
    expect(decision.code).not.toBe("spawn-ready");
    expect(decision.message).toMatch(/Dest-absent fails closed/);
    expect(decision.message.startsWith(GROK_CRITIC_SPAWN_NOT_READY_RECOVERY)).toBe(true);
    expect(GROK_CRITIC_SPAWN_NOT_READY_RECOVERY).toContain("Native first");
    expect(GROK_CRITIC_SPAWN_NOT_READY_RECOVERY).not.toContain("until #4219");
    expect(inspectRitual).not.toHaveBeenCalled();
  });

  it("denies dest-absent grok on monitor", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "monitor",
          tool_input: { command: "grok --always-approve" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
  });

  it("denies dest-absent grok under read-only as read-only-deny", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command: "grok --cwd /missing --always-approve" },
        },
        environ: { [READ_ONLY_HOOK_ENV]: "1" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "read-only-deny" });
    expect(decision.code).not.toBe("shell-op-unclassifiable");
  });

  it("denies dest-absent claude worker argv", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: {
            command:
              'claude -p "Read and follow /e.md" --permission-mode bypassPermissions --output-format text',
          },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toMatch(/claude/);
  });

  it.each([
    ["agy -i", "agy -i 'Read and follow /e.md'"],
    ["agy --prompt-interactive", "agy --prompt-interactive 'Read and follow /e.md'"],
    [
      "agy --dangerously-skip-permissions",
      "agy --dangerously-skip-permissions --output-format stream-json 'Read and follow /e.md'",
    ],
    ["agy -p", "agy -p 'Read and follow /e.md'"],
  ])("denies dest-absent %s worker argv (#7451)", (_label, command) => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toMatch(/agy/);
  });

  it("does not gate agy --version or --help as launcher argv (#7451)", () => {
    for (const command of ["agy --version", "agy --help"]) {
      const decision = decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: "/project",
          payload: { toolName: "run_terminal_command", tool_input: { command } },
        },
        readySeams(),
      );
      expect(decision.code).not.toBe("spawn-not-ready");
    }
  });

  it("denies dest-absent codex exec argv", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command: "codex exec --ephemeral --skip-git-repo-check" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toMatch(/codex/);
  });

  it("leaves git status as shell-op-unclassifiable", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command: "git status" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "shell-op-unclassifiable" });
  });

  it("denies compound grok argv so trailing git reset cannot skip gates", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command: "grok --cwd /wt --always-approve && git reset --hard" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.code).not.toBe("spawn-process-only-ready");
    expect(decision.message).toMatch(/Compound commands and shell substitution fail closed/);
  });

  it("denies grok argv with quoted command substitution so $(rm) cannot skip gates", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command: 'grok --cwd /wt --always-approve "$(rm target)"' },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.code).not.toBe("spawn-process-only-ready");
    expect(decision.message).toMatch(/shell substitution fail closed/);
  });

  it("does not deny single-quoted substitution syntax as compound", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: {
            command: "grok --cwd /wt --always-approve --prompt 'explain $(...)'",
          },
        },
      },
      readySeams(),
    );
    expect(decision.message).not.toMatch(/shell substitution fail closed/);
    expect(decision.code).not.toBe("spawn-ready");
  });

  it("leaves grok login as shell-op-unclassifiable", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command: "grok login" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "shell-op-unclassifiable" });
  });

  it("leaves grok --version as shell-op-unclassifiable", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "run_terminal_command",
          tool_input: { command: "grok --version" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "shell-op-unclassifiable" });
  });
});

describe("runtime authority policy (#1394)", () => {
  const ENABLED_POLICY = {
    enabled: true,
    allowPaths: ["src/**", "xbrief/**"],
    denyPaths: [".env", "secrets/**"],
    scopes: { edits: true, push: false, merge: false },
  };

  function policySeams(
    policy: typeof ENABLED_POLICY,
    overrides: Partial<HookPolicySeams> = {},
  ): HookPolicySeams {
    return readySeams({
      loadRuntimeAuthority: () => policy,
      ...overrides,
    });
  }

  it("allows direct writes when runtime authority is disabled (default)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/docs/readme.md" },
        },
      },
      readySeams({ loadRuntimeAuthority: () => ({ ...ENABLED_POLICY, enabled: false }) }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
  });

  it("denies direct writes outside allowPaths when enabled", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { path: "/project/docs/readme.md", contents: "x" },
        },
      },
      policySeams(ENABLED_POLICY),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-path" });
    expect(decision.message).toContain("allowPaths");
  });

  it("allows direct writes inside allowPaths when enabled", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/src/index.ts", contents: "x" },
        },
      },
      policySeams(ENABLED_POLICY),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
  });

  it("denies paths on denylist even when allowlist would permit", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/secrets/prod.env" },
        },
      },
      policySeams({ ...ENABLED_POLICY, allowPaths: ["**"] }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-path" });
    expect(decision.message).toContain("denyPaths");
  });

  it("denies when edits scope is false", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Edit", tool_input: { file_path: "/project/src/a.ts" } },
      },
      policySeams({ ...ENABLED_POLICY, scopes: { edits: false, push: false, merge: false } }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-scope" });
  });

  it("ritual-not-ready fires before runtime authority path deny", () => {
    const loadRuntimeAuthority = vi.fn(() => ENABLED_POLICY);
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/docs/outside.md" },
        },
      },
      policySeams(ENABLED_POLICY, {
        loadRuntimeAuthority,
        inspectRitual: () => ({ ...READY_RITUAL, code: 1, message: "stale ritual" }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
    expect(loadRuntimeAuthority).not.toHaveBeenCalled();
  });

  it("does not apply runtime authority to spawn tools", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", isolation: "worktree" },
        },
        environ: {},
      },
      policySeams({ ...ENABLED_POLICY, scopes: { edits: false, push: false, merge: false } }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-ready" });
  });

  it("does not change read-only deny behavior (#1185)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Edit", capability_mode: "read-only" },
        environ: {},
      },
      policySeams(ENABLED_POLICY),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "read-only-deny" });
  });

  it("does not change session.compact re-arm (#2113)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "session.compact",
        projectRoot: "/project",
        payload: {},
      },
      policySeams(ENABLED_POLICY, {
        markCompactStale: () => ({
          changed: true,
          statePath: "/project/.deft/ritual-state.json",
          message: "stale",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "session-compact-rearm" });
  });

  it("fail-opens when runtime authority policy load throws", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/docs/outside.md" },
        },
      },
      policySeams(ENABLED_POLICY, {
        loadRuntimeAuthority: () => {
          throw new Error("policy read failed");
        },
      }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
  });

  it("applies path policy to proposed lifecycle writes when enabled", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/xbrief/proposed/story.xbrief.json" },
        },
      },
      policySeams({ ...ENABLED_POLICY, allowPaths: ["src/**"] }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-path" });
  });

  it("intersects project allowPaths with story file_scope (#516 / #2443)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/src/index.ts", contents: "x" },
        },
      },
      policySeams(ENABLED_POLICY, {
        loadStoryWriteFence: () => ({
          fileScope: ["packages/**"],
          denyPaths: [],
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-path" });
    expect(decision.message).toMatch(/story file_scope/);
  });

  it("denies Write empty-allow and names fence base (#6011)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/src/product.ts", contents: "x" },
        },
      },
      readySeams({
        loadStoryWriteFence: () => ({
          fileScope: [],
          denyPaths: [],
          baseRef: "origin/develop",
          typedDeliveryBranch: "develop",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("positive governing");
    expect(decision.message).toMatch(
      /Fence base: origin\/develop \(typed deliveryBranch=develop\)/,
    );
  });

  it("denies Write when sole brief is pathless / empty-allow (#5656)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/src/product.ts", contents: "x" },
        },
      },
      readySeams({
        loadStoryWriteFence: () => ({ fileScope: [], denyPaths: [] }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("positive governing");
    expect(decision.message).toMatch(/scope:promote|preflight/);
  });

  it("denies Write when sole brief is deny-only (#5656 PA1)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/src/product.ts", contents: "x" },
        },
      },
      readySeams({
        loadStoryWriteFence: () => ({ fileScope: [], denyPaths: ["docs/**"] }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("positive governing");
  });

  it("denies implement spawn when sole brief lacks positive governing allow (#5656)", () => {
    // Claude Task + isolation:worktree reaches the positive-allow gate; Grok
    // spawn_subagent without cwd stops earlier on the dest require (#4066).
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: {
            subagent_type: "generalPurpose",
            isolation: "worktree",
            prompt: "implement the fix",
          },
        },
        environ: {},
      },
      readySeams({
        loadStoryWriteFence: () => ({ fileScope: [], denyPaths: [] }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toContain("positive governing");
    expect(POSITIVE_GOVERNING_ALLOW_REQUIRED).toMatch(/file_scope/);
  });

  it("evaluateProspectiveScopeCover refuses uncovered staged paths (#5656)", () => {
    const denied = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts", "docs/b.md"],
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      env: {},
    });
    expect(denied.ok).toBe(false);
    expect(denied.uncovered).toEqual(["docs/b.md"]);
    expect(denied.message).toMatch(/Prospective scope-cover/);
    expect(denied.message).toMatch(/does not rewrite/);

    const covered = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts"],
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      env: {},
    });
    expect(covered.ok).toBe(true);
    expect(covered.uncovered).toEqual([]);
  });

  it("evaluateProspectiveScopeCover names fence base on empty positive-allow refuse (#6011)", () => {
    const pathless = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts"],
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({
        fileScope: [],
        denyPaths: [],
        baseRef: "origin/main",
      }),
      env: {},
    });
    expect(pathless.ok).toBe(false);
    expect(pathless.message).toMatch(/positive governing/);
    expect(pathless.message).toMatch(/Fence base: origin\/main/);

    const typed = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts"],
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({
        fileScope: [],
        denyPaths: [],
        baseRef: "origin/develop",
        typedDeliveryBranch: "develop",
      }),
      env: {},
    });
    expect(typed.ok).toBe(false);
    expect(typed.message).toMatch(/Fence base: origin\/develop \(typed deliveryBranch=develop\)/);
  });

  it("evaluateProspectiveScopeCover refuses pathless / deny-only governing allow (#5656)", () => {
    const pathless = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts"],
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({ fileScope: [], denyPaths: [] }),
      env: {},
    });
    expect(pathless.ok).toBe(false);
    expect(pathless.message).toMatch(/positive governing/);

    const denyOnly = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts"],
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({ fileScope: [], denyPaths: ["docs/**"] }),
      env: {},
    });
    expect(denyOnly.ok).toBe(false);
  });

  it("evaluateProspectiveScopeCover skips lifecycle/installer-only staged sets (#5656)", () => {
    const lifecycleOnly = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: [
        "xbrief/proposed/story.xbrief.json",
        ".grok/hooks/deft.json",
        ".cursor/hooks.json",
      ],
      inspectScope: () => ({ ready: false, path: null, message: "no running scope" }),
      loadStoryWriteFence: () => ({ fileScope: [], denyPaths: [] }),
      env: {},
    });
    expect(lifecycleOnly.ok).toBe(true);
    expect(lifecycleOnly.message).toMatch(/Lifecycle\/installer-only/);

    const mixed = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts", "xbrief/active/story.xbrief.json"],
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      env: {},
    });
    expect(mixed.ok).toBe(true);
    expect(mixed.uncovered).toEqual([]);

    const customHook = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: [".cursor/hooks/consumer-custom.mjs"],
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      env: {},
    });
    expect(customHook.ok).toBe(false);
    expect(customHook.uncovered).toEqual([".cursor/hooks/consumer-custom.mjs"]);

    const packageJsonOnly = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["package.json"],
      inspectScope: () => ({ ready: false, path: null, message: "no running scope" }),
      loadStoryWriteFence: () => ({ fileScope: [], denyPaths: [] }),
      env: {},
    });
    expect(packageJsonOnly.ok).toBe(false);
    expect(packageJsonOnly.uncovered).toEqual(["package.json"]);
  });

  it("splitShellArgvPreservingQuotes keeps empty quoted tokens (#5656)", () => {
    expect(splitShellArgvPreservingQuotes('git commit -m "" -a')).toEqual([
      "git",
      "commit",
      "-m",
      "",
      "-a",
    ]);
    expect(commandHasGitCommitIndexMutatingForm('git commit -m "" -a --allow-empty-message')).toBe(
      true,
    );
  });

  it("commandHasGitCommitIndexMutatingForm ignores letters inside attached -m/-F values (#5656)", () => {
    expect(commandHasGitCommitIndexMutatingForm('git commit -m"fix parser"')).toBe(false);
    expect(commandHasGitCommitIndexMutatingForm("git commit -Fmessage.txt")).toBe(false);
    expect(commandHasGitCommitIndexMutatingForm("git commit -am msg")).toBe(true);
    expect(commandHasGitCommitIndexMutatingForm("git commit -a -m msg")).toBe(true);
  });

  it("Shell git commit denies when staged paths fail prospective scope-cover (#5656)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git commit -m msg" },
        },
      },
      {
        ...readySeams({
          inspectScope: () => READY_SCOPE,
          loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
          listStagedRelPaths: () => ["src/a.ts", "docs/out.md"],
        }),
      },
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "prospective-scope-cover-deny" });
    expect(decision.message).toMatch(/docs\/out\.md/);
  });

  it("commandHasGitCommitSubcommand recognizes common agent forms (#5656)", () => {
    expect(commandHasGitCommitSubcommand("git commit -m x")).toBe(true);
    expect(commandHasGitCommitSubcommand("GIT_EDITOR=true git -C /tmp/r commit -F msg")).toBe(true);
    expect(commandHasGitCommitSubcommand("git status && git commit -m msg")).toBe(true);
    expect(commandHasGitCommitSubcommand("git status; git commit -m msg")).toBe(true);
    expect(commandHasGitCommitSubcommand("git status")).toBe(false);
    expect(commandHasGitCommitSubcommand("echo commit")).toBe(false);
  });

  it("refuses git commit -am / pathspecs that change the checked file set (#5656)", () => {
    const am = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: "git commit -am msg" } },
      },
      readySeams({
        inspectScope: () => READY_SCOPE,
        loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
        listStagedRelPaths: () => [],
      }),
    );
    expect(am).toMatchObject({ verdict: "deny", code: "prospective-scope-cover-deny" });
    expect(am.message).toMatch(/-a|--all|-am/);

    const paths = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git commit -m msg -- src/a.ts" },
        },
      },
      readySeams({
        inspectScope: () => READY_SCOPE,
        loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
        listStagedRelPaths: () => [],
      }),
    );
    expect(paths).toMatchObject({ verdict: "deny", code: "prospective-scope-cover-deny" });
  });

  it("allows quoted multiword git commit -m messages (#5656)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: 'git commit -m "fix the bug"' },
        },
      },
      readySeams({
        inspectScope: () => READY_SCOPE,
        loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
        listStagedRelPaths: () => ["src/a.ts"],
      }),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).not.toBe("prospective-scope-cover-deny");
  });

  it("refuses commit targets it cannot resolve to one checkout and names both forms (#6278)", () => {
    for (const command of [
      "git -C other/worktree commit -m msg",
      "git --git-dir=/other/.git commit -m msg",
      "GIT_WORK_TREE=/other git commit -m msg",
    ]) {
      const decision = decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: "/project",
          payload: { tool_name: "Bash", tool_input: { command } },
        },
        readySeams({
          inspectScope: () => READY_SCOPE,
          loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
          listStagedRelPaths: () => [],
        }),
      );
      expect(decision, command).toMatchObject({
        verdict: "deny",
        code: "prospective-scope-cover-deny",
      });
      expect(decision.message).toMatch(/cannot be resolved to one checkout/);
      expect(decision.message).toContain("git -C <absolute path> commit");
      expect(decision.message).toContain("cd <absolute path> && git commit");
    }
  });

  it("denies a named commit target that does not exist, before reading any index (#6278)", () => {
    const missing = join(tmpdir(), "deft-6278-missing-target", "wt");
    const listStagedRelPaths = vi.fn(() => ["src/a.ts"]);
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: `git -C "${missing}" commit -m x` } },
      },
      readySeams({
        inspectScope: () => READY_SCOPE,
        loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
        listStagedRelPaths,
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "prospective-scope-cover-deny" });
    expect(decision.message).toMatch(/does not exist/);
    expect(listStagedRelPaths).not.toHaveBeenCalled();
  });

  it("evaluateProspectiveScopeCover denies a refused worktree binding without falling back (#6247)", () => {
    const inspectScope = vi.fn(() => READY_SCOPE);
    const refused = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts"],
      inspectScope,
      loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      resolveStoryBinding: () => ({
        kind: "refuse",
        failureKind: "env_pin_conflict",
        message:
          "Worktree story binding refused (env_pin_conflict): x. Repair: clear the pin (#6233).",
      }),
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("(env_pin_conflict)");
    expect(inspectScope).not.toHaveBeenCalled();

    const bound = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["src/a.ts"],
      inspectScope,
      loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      resolveStoryBinding: () => ({
        kind: "bound",
        path: "/project/xbrief/active/s.json",
        storyId: "s",
      }),
    });
    expect(bound.ok).toBe(true);
    expect(inspectScope).toHaveBeenCalledWith(resolve("/project"), {
      env: {},
      boundPath: "/project/xbrief/active/s.json",
    });
  });

  it("prospective scope-cover includes staged deletions (#5656)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git commit -m delete-out-of-scope" },
        },
      },
      readySeams({
        inspectScope: () => READY_SCOPE,
        loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
        listStagedRelPaths: () => ["docs/out.md"],
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "prospective-scope-cover-deny" });
    expect(decision.message).toMatch(/docs\/out\.md/);
  });

  it("prospective scope-cover denies on listStaged RelPaths Result failure without throw (#5656)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/nonexistent-git-root-5656",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git commit -m msg" },
        },
      },
      readySeams({
        inspectScope: () => READY_SCOPE,
        loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "prospective-scope-cover-deny" });
    expect(decision.message).toMatch(/could not list staged paths/i);
  });

  it("listStagedRelPathsIncludingDeletes returns Result not throw (#5656)", async () => {
    const { listStagedRelPathsIncludingDeletes } = await import("./dispatcher.js");
    const result = listStagedRelPathsIncludingDeletes("/nonexistent-git-root-5656-list");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message.length).toBeGreaterThan(0);
    }
  });

  it("listStagedRelPathsIncludingDeletes covers rename sources via --no-renames (#5656)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const { listStagedRelPathsIncludingDeletes } = await import("./dispatcher.js");
    const src = fs.readFileSync(new URL("./dispatcher.ts", import.meta.url), "utf8");
    expect(src).toContain("--diff-filter=ACMRDT");
    expect(src).toContain("--no-renames");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "deft-staged-acmrdt-"));
    try {
      execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "t@example.com"], {
        cwd: root,
        stdio: "ignore",
      });
      execFileSync("git", ["config", "user.name", "t"], { cwd: root, stdio: "ignore" });
      fs.mkdirSync(path.join(root, "docs"), { recursive: true });
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      fs.writeFileSync(path.join(root, "docs", "out.md"), "old\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "seed"], { cwd: root, stdio: "ignore" });
      fs.renameSync(path.join(root, "docs", "out.md"), path.join(root, "src", "in.md"));
      execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
      const listed = listStagedRelPathsIncludingDeletes(root);
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      const normalized = listed.paths.map((p) => p.replace(/\\/g, "/"));
      expect(normalized).toEqual(expect.arrayContaining(["docs/out.md", "src/in.md"]));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows path inside project+story intersection", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/src/index.ts", contents: "x" },
        },
      },
      policySeams(ENABLED_POLICY, {
        loadStoryWriteFence: () => ({
          fileScope: ["src/**"],
          denyPaths: [],
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
  });

  it("enforces story-only fence when project runtimeAuthority is disabled", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { path: "/project/docs/readme.md", contents: "x" },
        },
      },
      readySeams({
        loadRuntimeAuthority: () => ({
          enabled: false,
          allowPaths: [],
          denyPaths: [],
          scopes: { edits: true, push: false, merge: false },
        }),
        loadStoryWriteFence: () => ({
          fileScope: ["src/**"],
          denyPaths: [],
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-path" });
    expect(decision.message).toMatch(/story file_scope/);
  });

  it("still enforces story fence when project policy load throws (#516 P1)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/project/docs/outside.md", contents: "x" },
        },
      },
      readySeams({
        loadRuntimeAuthority: () => {
          throw new Error("policy read failed");
        },
        loadStoryWriteFence: () => ({
          fileScope: ["src/**"],
          denyPaths: [],
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-path" });
    expect(decision.message).toMatch(/story file_scope/);
  });
});

describe("provider codecs", () => {
  const deny = decideHook(
    {
      host: "grok",
      event: "tool.before",
      projectRoot: "/project",
      payload: { toolName: "Write" },
    },
    readySeams({
      inspectRitual: () => ({ ...READY_RITUAL, code: 1, message: "stale" }),
    }),
  );

  it("renders Claude's hookSpecificOutput denial", () => {
    expect(JSON.parse(renderHostDecision("claude", deny))).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
      },
    });
  });

  it("renders Grok's native decision denial", () => {
    expect(JSON.parse(renderHostDecision("grok", deny))).toMatchObject({
      decision: "deny",
    });
  });

  it("renders Cursor's permission denial with decision code on the wire (#2864)", () => {
    expect(JSON.parse(renderHostDecision("cursor", deny))).toMatchObject({
      permission: "deny",
      code: deny.code,
    });
  });

  it("renders Codex's canonical hookSpecificOutput denial", () => {
    expect(JSON.parse(renderHostDecision("codex", deny))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: deny.message,
      },
    });
  });

  it("emits no provider override for an allow decision on non-Cursor hosts", () => {
    const allow = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Read" },
      },
      readySeams(),
    );
    expect(renderHostDecision("claude", allow)).toBe("");
    expect(renderHostDecision("grok", allow)).toBe("");
    expect(renderHostDecision("codex", allow)).toBe("");
  });

  it("Claude Bash of bare deft session:ready emits updatedInput carrying the owner (#4412)", () => {
    // Directive emission is the measured half. CI cannot observe Claude applying
    // updatedInput to the executed command; this story does not bind a second rewrite.
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: "deft session:ready" },
        },
        environ: {},
      },
      readySeams(),
    );

    expect(decision).toMatchObject({
      verdict: "allow",
      updatedInput: {
        command: "deft session:ready --session-id=host:claude:v1:c2Vzc2lvbi1h",
      },
    });
    expect(JSON.parse(renderHostDecision("claude", decision))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: decision.updatedInput,
      },
    });
  });

  it("rewrites an exact Codex lifecycle command and renders the required allow shape (#3611)", () => {
    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "Shell",
          session_id: "session-a",
          tool_input: { command: "deft session:start --rearm", timeout_ms: 10_000 },
        },
        environ: {},
      },
      readySeams(),
    );

    expect(decision).toMatchObject({
      verdict: "allow",
      updatedInput: {
        command: "deft session:start --rearm --session-id=host:codex:v1:c2Vzc2lvbi1h",
        timeout_ms: 10_000,
      },
    });
    expect(JSON.parse(renderHostDecision("codex", decision))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: decision.updatedInput,
      },
    });
  });

  it("renders Cursor lifecycle rewrites with updated_input while preserving tool fields (#3611)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "Shell",
          conversation_id: "conversation-a",
          tool_input: { command: "task session:ready -- --json", timeout: 30 },
        },
        environ: {},
      },
      readySeams(),
    );

    expect(decision.updatedInput).toMatchObject({
      command: "task session:ready -- --json --session-id=host:cursor:v1:Y29udmVyc2F0aW9uLWE",
      timeout: 30,
    });
    expect(JSON.parse(renderHostDecision("cursor", decision))).toEqual({
      permission: "allow",
      code: decision.code,
      updated_input: decision.updatedInput,
    });
  });

  it("fails closed when an exact supported-host lifecycle command cannot be payload-bound (#3611)", () => {
    const missing = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          tool_input: { command: "deft session:start --rearm" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(missing).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });

    const manual = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          tool_input: { command: "deft session:start --session-id=manual-owner" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(manual).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });

    const grokManual = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          tool_input: { command: "deft session:start --session-id=manual-owner" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(grokManual.verdict).toBe("allow");
    expect(grokManual.updatedInput).toBeUndefined();
  });

  it("does not require host identity for non-claiming read-only session alignment (#3611)", () => {
    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          tool_input: { command: "deft session:start --read-only" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.updatedInput).toBeUndefined();
    expect(renderHostDecision("codex", decision)).toBe("");

    const swallowed = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          tool_input: { command: "deft session:start --occupant --read-only" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(swallowed).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });
  });

  it.each([
    "deft session:start --read-only",
    "deft session:start -- --read-only",
    "directive session:start -- --read-only",
    "task session:start -- --read-only",
  ])("allows Codex empty-env %s without occupancy-identity-unavailable (#4660)", (command) => {
    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          tool_input: { command },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).not.toBe("occupancy-identity-unavailable");
    expect(decision.updatedInput).toBeUndefined();
  });

  it("keeps occupancy-identity-unavailable on owner-requiring Codex session:start (#4660)", () => {
    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          tool_input: { command: "deft session:start --rearm" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });
  });

  it("denies ambiguous lifecycle args and ambient conflict even when no rewrite is needed (#3611)", () => {
    const invalid = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: "deft session:start --session-id=" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(invalid).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-conflict",
    });

    const conflict = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          session_id: "session-a",
          tool_input: {
            command: "deft session:start --session-id=host:codex:v1:c2Vzc2lvbi1h",
          },
        },
        environ: { DEFT_SESSION_ID: "host:codex:v1:Zm9yZWln" },
      },
      readySeams(),
    );
    expect(conflict).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-conflict",
    });
  });

  it("does not rewrite a compound lifecycle command or bypass an independent push denial (#3611)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: "deft session:start && git push origin main" },
        },
        environ: {},
      },
      readySeams({
        loadRuntimeAuthority: () => ({
          ...DEFAULT_RUNTIME_AUTHORITY_POLICY,
          enabled: true,
          scopes: { edits: true, push: false, merge: false },
        }),
      }),
    );

    expect(decision.verdict).toBe("deny");
    expect(decision.updatedInput).toBeUndefined();
    expect(JSON.parse(renderHostDecision("claude", decision))).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it.each([
    "deft session:start --project-root /tmp/other",
    String.raw`deft session:start --project-root C:\repo`,
    "deft swarm-launch --stories 3611 --output /tmp/auto-approved-write.json",
    "deft swarm-launch --stories 3611 --gate-clearances /tmp/clearances.json",
    "deft swarm-launch --paths xbrief/active/story.xbrief.json",
    "deft swarm-launch --stories 3611 --no-audit",
    "deft swarm-launch --stories 3611 --unknown-future-flag value",
    String.raw`deft swarm-launch --stories xbrief\active\story.xbrief.json`,
  ])("requires an explicit owner for non-rewrite lifecycle args: %s", (command) => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command },
        },
        environ: {},
      },
      readySeams(),
    );

    expect(decision).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });
    expect(decision.updatedInput).toBeUndefined();
    expect(decision.message).toContain("--session-id=host:claude:v1:c2Vzc2lvbi1h");
    expect(JSON.parse(renderHostDecision("claude", decision))).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  it("keeps non-rewrite lifecycle args under normal permission once the explicit owner matches", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: {
            command:
              "deft swarm-launch --paths xbrief/active/story.xbrief.json " +
              "--session-id=host:claude:v1:c2Vzc2lvbi1h",
          },
        },
        environ: {},
      },
      readySeams(),
    );

    expect(decision.verdict).toBe("allow");
    expect(decision.updatedInput).toBeUndefined();
    expect(renderHostDecision("claude", decision)).toBe("");
  });

  it("never auto-rewrites Task lifecycle aliases outside the Directive source repo", () => {
    const base = {
      host: "codex" as const,
      event: "tool.before" as const,
      projectRoot: "/consumer",
      payload: {
        tool_name: "Shell",
        session_id: "session-a",
        tool_input: { command: "task session:ready" },
      },
      environ: {},
    };
    expect(decideHook(base, readySeams({ runningInsideDeftRepo: () => false }))).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });

    const explicit = decideHook(
      {
        ...base,
        payload: {
          ...base.payload,
          tool_input: {
            command: "task session:ready -- --session-id=host:codex:v1:c2Vzc2lvbi1h",
          },
        },
      },
      readySeams({ runningInsideDeftRepo: () => false }),
    );
    expect(explicit.verdict).toBe("allow");
    expect(explicit.updatedInput).toBeUndefined();
  });

  it.each([
    ["nested cwd", {}, { cwd: "/other" }],
    ["nested workdir", {}, { workdir: "subdir" }],
    ["nested working_directory", {}, { working_directory: "/other" }],
    ["top-level cwd", { cwd: "/other" }, {}],
  ])("fails closed when lifecycle execution root differs via %s", (_label, top, nested) => {
    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "Shell",
          session_id: "session-a",
          ...top,
          tool_input: { command: "deft session:start", ...nested },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-conflict",
    });
    expect(decision.updatedInput).toBeUndefined();
    expect(decision.message).toContain("execution-directory field");
  });

  it("allows an explicitly project-root-aligned cwd and preserves it in the rewrite", () => {
    const root = isolatedLifecycleRoot();
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "Shell",
          conversation_id: "conversation-a",
          tool_input: { command: "deft session:ready", cwd: root },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "allow",
      updatedInput: {
        command: "deft session:ready --session-id=host:cursor:v1:Y29udmVyc2F0aW9uLWE",
        cwd: root,
      },
    });
  });

  it("ignores Cursor's Windows drive-only cwd when the hook project root is concrete", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "Shell",
          conversation_id: "conversation-a",
          cwd: "C:",
          tool_input: { command: "deft session:ready" },
        },
        environ: {},
      },
      readySeams({ lifecycleExecutionPlatform: "win32" }),
    );
    expect(decision).toMatchObject({
      verdict: "allow",
      updatedInput: {
        command: "deft session:ready --session-id=host:cursor:v1:Y29udmVyc2F0aW9uLWE",
      },
    });
  });

  it("does not ignore a drive-shaped relative cwd on POSIX", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Shell",
          conversation_id: "conversation-a",
          cwd: "C:",
          tool_input: { command: "deft session:ready" },
        },
        environ: {},
      },
      readySeams({ lifecycleExecutionPlatform: "linux" }),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-conflict",
    });
    expect(decision.updatedInput).toBeUndefined();
  });

  it("cannot use a foreign cwd to bypass the source-repo Task restriction", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: "task session:start", workingDirectory: "/consumer" },
        },
        environ: {},
      },
      readySeams({ runningInsideDeftRepo: () => true }),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-conflict",
    });
    expect(decision.updatedInput).toBeUndefined();
  });

  itSymlink("realpath-binds lifecycle cwd before granting an updated-input allow", () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "hook-lifecycle-cwd-project-"));
    const foreignRoot = mkdtempSync(join(tmpdir(), "hook-lifecycle-cwd-foreign-"));
    hookTemps.push(projectRoot, foreignRoot);
    mkdirSync(join(foreignRoot, "subdir"), { recursive: true });
    symlinkSync(join(foreignRoot, "subdir"), join(projectRoot, "link"), "dir");

    const decision = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot,
        payload: {
          tool_name: "Shell",
          session_id: "session-a",
          tool_input: { command: "deft session:start", cwd: "link/.." },
        },
        environ: {},
      },
      readySeams({ realpathLifecycleExecutionRoot: realpathSync }),
    );

    expect(decision).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-conflict",
    });
    expect(decision.updatedInput).toBeUndefined();
    expect(decision.message).toContain("parent traversal");

    const directSymlink = decideHook(
      {
        host: "codex",
        event: "tool.before",
        projectRoot,
        payload: {
          tool_name: "Shell",
          session_id: "session-a",
          tool_input: { command: "deft session:start", cwd: "link" },
        },
        environ: {},
      },
      readySeams({ realpathLifecycleExecutionRoot: realpathSync }),
    );
    expect(directSymlink).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-conflict",
    });
    expect(directSymlink.message).toContain(realpathSync(join(foreignRoot, "subdir")));
  });

  it("injects soft AGENTS re-bind on SessionStart for Claude/Codex/Grok/Cursor (#3171)", () => {
    const claude = decideHook(
      {
        host: "claude",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams(),
    );
    const claudeWire = JSON.parse(renderHostDecision("claude", claude)) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(claudeWire.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(claudeWire.hookSpecificOutput.additionalContext).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );

    const codex = decideHook(
      {
        host: "codex",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams(),
    );
    const codexWire = JSON.parse(renderHostDecision("codex", codex)) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(codexWire.hookSpecificOutput.additionalContext).toContain("Operational-ask trap");

    const grok = decideHook(
      {
        host: "grok",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams(),
    );
    const grokWire = JSON.parse(renderHostDecision("grok", grok)) as {
      decision: string;
      additional_context: string;
    };
    expect(grokWire.decision).toBe("allow");
    expect(grokWire.additional_context).toContain("Summary");
    expect(grokWire.additional_context).toContain("Operational-ask trap");

    const cursor = decideHook(
      {
        host: "cursor",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams(),
    );
    const cursorWire = JSON.parse(renderHostDecision("cursor", cursor)) as {
      permission: string;
      code: string;
      additional_context: string;
    };
    expect(cursorWire.permission).toBe("allow");
    expect(cursorWire.code).toBe("session-start");
    expect(cursorWire.additional_context).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
    expect(cursorWire.additional_context).toContain(CURSOR_SESSION_START_PLANNING_LINE);
    expect(claudeWire.hookSpecificOutput.additionalContext).not.toContain(
      CURSOR_SESSION_START_PLANNING_LINE,
    );
    expect(codexWire.hookSpecificOutput.additionalContext).not.toContain(
      CURSOR_SESSION_START_PLANNING_LINE,
    );
    expect(grokWire.additional_context).not.toContain(CURSOR_SESSION_START_PLANNING_LINE);
  });

  it("appends Cursor session.start planning line on session-start and session-start-degraded only (#1708)", () => {
    const parseCursorStart = (decision: HookDecision) =>
      JSON.parse(renderHostDecision("cursor", decision)) as {
        permission: string;
        code: string;
        additional_context?: string;
      };

    const healthy = decideHook(
      {
        host: "cursor",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams(),
    );
    const healthyWire = parseCursorStart(healthy);
    expect(healthyWire.code).toBe("session-start");
    expect(healthyWire.additional_context).toContain(CURSOR_SESSION_START_PLANNING_LINE);
    expect(healthyWire.additional_context).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
    expect(healthy.message).not.toContain(CURSOR_SESSION_START_PLANNING_LINE);

    const degraded = decideHook(
      {
        host: "cursor",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({ sessionStart: () => ({ code: 1, stdout: "", stderr: "" }) }),
    );
    const degradedWire = parseCursorStart(degraded);
    expect(degradedWire.code).toBe("session-start-degraded");
    expect(degradedWire.additional_context).toContain(CURSOR_SESSION_START_PLANNING_LINE);

    const optOut = decideHook(
      {
        host: "cursor",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        detectNoDeftDirective: () => ({
          present: true,
          flagPath: "/project/.no-deft-directive",
          depositPresent: false,
          inconsistent: false,
        }),
      }),
    );
    const optOutWire = parseCursorStart(optOut);
    expect(optOutWire.code).toBe("session-start-disabled");
    expect(optOutWire.additional_context).toBe(optOut.message);
    expect(optOutWire.additional_context).not.toContain(CURSOR_SESSION_START_PLANNING_LINE);

    const killSwitch: HookDecision = {
      verdict: "allow",
      code: "directive-disabled",
      event: "session.start",
      host: "cursor",
      toolName: null,
      projectRoot: "/project",
      message: "Directive disabled via `.deft-directive-disable`.",
      scopePath: null,
    };
    const killWire = parseCursorStart(killSwitch);
    expect(killWire.code).toBe("directive-disabled");
    expect(killWire.additional_context).toBe(killSwitch.message);
    expect(killWire.additional_context).not.toContain(CURSOR_SESSION_START_PLANNING_LINE);

    expect(formatSoftAgentsRebindChecklist()).not.toContain("/deft:directive:run:interview");
    expect(formatOpenClawSoftRebindSkillMarkdown()).not.toContain("/deft:directive:run:interview");
    expect(CURSOR_SESSION_START_PLANNING_LINE).toContain("/deft:directive:run:interview");
    expect(CURSOR_SESSION_START_PLANNING_LINE).toContain("/deft:directive:run:discuss");
    expect(CURSOR_SESSION_START_PLANNING_LINE).toContain(
      "A native host plan does not itself approve a Directive scope.",
    );
    // AC1b / AC4: no live Cursor capture on this ship. Fixture wire is the
    // coverage. A later live capture is agent relay in one session and must
    // record whether the observed tool name was in the deposited preToolUse
    // matcher at capture time.
  });

  it("injects soft AGENTS re-bind on session.compact for file hosts (#3171)", () => {
    const markCompactStale = () => ({
      changed: true,
      statePath: "/project/.deft/ritual-state.json",
      message: "Marked session ritual stale after context compaction.",
    });
    const cursor = decideHook(
      {
        host: "cursor",
        event: "session.compact",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({ markCompactStale }),
    );
    const cursorWire = JSON.parse(renderHostDecision("cursor", cursor)) as {
      user_message: string;
      code: string;
    };
    expect(cursorWire.code).toBe("session-compact-rearm");
    expect(cursorWire.user_message).toContain("Soft AGENTS re-bind checklist");
    expect(cursorWire.user_message).not.toContain(CURSOR_SESSION_START_PLANNING_LINE);
    expect(JSON.stringify(cursorWire)).not.toContain(CURSOR_SESSION_START_PLANNING_LINE);

    const claude = decideHook(
      {
        host: "claude",
        event: "session.compact",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({ markCompactStale }),
    );
    const claudeWire = JSON.parse(renderHostDecision("claude", claude)) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(claudeWire.hookSpecificOutput.hookEventName).toBe("PostCompact");
    expect(claudeWire.hookSpecificOutput.additionalContext).toContain(
      "never authorizes skipping the mutation ritual",
    );
  });

  it("emits explicit Cursor permission allow with code for failClosed deposits (#2864)", () => {
    const allow = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Read" },
      },
      readySeams(),
    );
    expect(JSON.parse(renderHostDecision("cursor", allow))).toEqual({
      permission: "allow",
      code: "not-direct-write",
    });
  });

  it("surfaces stdin-empty code on Cursor deny wire for empty-payload path (#2864)", () => {
    const empty = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {},
        payloadContext: { stdinEmpty: true },
      },
      readySeams(),
    );
    expect(JSON.parse(renderHostDecision("cursor", empty))).toMatchObject({
      permission: "deny",
      code: "stdin-empty",
    });
  });

  it("surfaces spawn-ready code on Cursor allow wire for Task spawns (#2864)", () => {
    const spawnAllow = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", isolation: "worktree" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(spawnAllow.code).toBe("spawn-ready");
    const spawnWire = JSON.parse(renderHostDecision("cursor", spawnAllow)) as {
      permission: string;
      code: string;
      updated_input?: { tool_input?: { incarnation?: string } };
    };
    expect(spawnWire).toMatchObject({ permission: "allow", code: "spawn-ready" });
    expect(spawnWire.updated_input?.tool_input?.incarnation).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });
});

describe("shared hooks fixture corpus (Phase B of #2950)", () => {
  it("loads the expanded Cursor Write/ApplyPatch matrix", () => {
    expect(HOOK_FIXTURE_CASES.length).toBeGreaterThanOrEqual(24);
    for (const tool of ["Write", "ApplyPatch"] as const) {
      for (const os of ["win32", "posix"] as const) {
        expect(
          fixtureCasesFor({ host: "cursor", os, tool }).length,
          `cursor/${os}/${tool}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("decideHook uses fixture Task payload and emits spawn-ready code", () => {
    const task = fixtureCaseById("cursor-posix-task-spawn");
    expect(task?.payload).toBeDefined();
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: task?.payload,
        environ: {},
      },
      readySeams(),
    );
    expect(decision.code).toBe("spawn-ready");
    const fixtureWire = JSON.parse(renderHostDecision("cursor", decision)) as {
      permission: string;
      code: string;
      updated_input?: { tool_input?: { incarnation?: string } };
    };
    expect(fixtureWire).toMatchObject({ permission: "allow", code: "spawn-ready" });
    expect(fixtureWire.updated_input?.tool_input?.incarnation).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it("decideHook uses fixture outside-root Write and does not emit scope-not-ready (#2885)", () => {
    const outside = fixtureCaseById("cursor-posix-write-outside-root");
    expect(outside?.payload).toBeDefined();
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: outside?.payload,
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).not.toBe("scope-not-ready");
  });

  it("maps missing-tool-name fixture payload to invalid-input decision code", () => {
    const missing = fixtureCaseById("cursor-posix-missing-tool-name-keys");
    expect(missing?.payload).toBeDefined();
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: missing?.payload,
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "invalid-input" });
  });
});

describe("direct-write classifier", () => {
  it.each([...DIRECT_WRITE_TOOL_NAMES])("classifies %s as a direct write", (tool) =>
    expect(isDirectWriteTool(tool)).toBe(true));

  it.each([
    "Read",
    "Grep",
    "Shell",
    "Bash",
    "WebSearch",
  ])("leaves %s outside the P0 direct-write/spawn slice", (tool) =>
    expect(isDirectWriteTool(tool)).toBe(false));

  it.each([...SPAWN_TOOL_NAMES])("classifies %s as a spawn tool (#1185)", (tool) =>
    expect(isSpawnTool(tool)).toBe(true));

  it("does not classify Task as a direct write", () => {
    expect(isDirectWriteTool("Task")).toBe(false);
    expect(isSpawnTool("Task")).toBe(true);
  });

  it("classifies Shell/Bash as shell tools (#2711)", () => {
    expect(isShellTool("Shell")).toBe(true);
    expect(isShellTool("Bash")).toBe(true);
    expect(isShellTool("Write")).toBe(false);
    expect(isMcpTool("mcp__github__merge_pull_request")).toBe(true);
    expect(isMcpTool("Write")).toBe(false);
    // Bare push/merge names are not isMcpTool — decideHook routes via classifyMcpTool.
    expect(isMcpTool("merge_pull_request")).toBe(false);
  });
});

describe("runtimeAuthority shell/MCP push/merge in decideHook (#2711)", () => {
  const denyPushPolicy = {
    enabled: true,
    allowPaths: [] as string[],
    denyPaths: [] as string[],
    scopes: { edits: true, push: false, merge: false },
  };

  it("denies Shell git push when scopes.push is false", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: "git push origin HEAD" } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => denyPushPolicy,
      },
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("runtime-policy-deny-scope");
    expect(decision.message).toMatch(/scopes\.push is false/);
  });

  it("denies Shell gh pr merge when scopes.merge is false", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Shell", tool_input: { command: "gh pr merge 12 --squash" } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => denyPushPolicy,
      },
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("runtime-policy-deny-scope");
    expect(decision.message).toMatch(/scopes\.merge is false/);
  });

  it("denies Shell git checkout -- and rm dest-forms when no active scope (#3438)", () => {
    const reporter =
      "git checkout -- apps/web/tsconfig.json apps/web/next-env.d.ts && rm apps/web/AGENTS.md apps/web/CLAUDE.md";
    const emptyScope = enforcingSeams({
      inspectScope: () => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }),
    });
    const checkout = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: reporter } },
      },
      emptyScope,
    );
    // Still denied, now through the fail-closed channel: the reporter is a
    // compound command, so no target is claimed for it (#3438).
    expect(checkout).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(checkout.message).toMatch(/not reconstructable/);

    const restore = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Shell", tool_input: { command: "git restore src/a.ts" } },
      },
      emptyScope,
    );
    expect(restore).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    // A simple command still resolves its target and denies through the gate.
    expect(restore.message).toMatch(/recognized Shell dest-form/);

    const rmdir = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: "rmdir tmp/dir" } },
      },
      emptyScope,
    );
    expect(rmdir).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
  });

  it("keeps git status and hostile residual dest writers fail-open with empty active (#3438 / #2711)", () => {
    const emptyScope = readySeams({
      inspectScope: () => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }),
    });
    for (const command of [
      "git status",
      "python -c \"open('f','w').write('x')\"",
      "cmd /c copy a b",
      "bash -c 'rm apps/web/AGENTS.md'",
      "git checkout apps/web/tsconfig.json",
    ]) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: { tool_name: "Bash", tool_input: { command } },
        },
        emptyScope,
      );
      expect(decision, command).toMatchObject({
        verdict: "allow",
        code: "shell-op-unclassifiable",
      });
    }
  });

  it("states the Shell coverage the policy in force actually provides (#3828)", () => {
    const scopeNotReady = {
      inspectScope: () => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }),
    };
    const write = {
      host: "claude" as const,
      event: "tool.before" as const,
      projectRoot: "/project",
      payload: { tool_name: "Write", tool_input: { file_path: "/project/src/a.ts" } },
    };

    // Default policy: dest-forms are off, so no Shell command is behind this deny.
    // The old text claimed rm / git restore coverage here and named `python -c` as
    // the only gap, which understated the hole by the whole Shell surface.
    const off = decideHook(write, readySeams(scopeNotReady));
    expect(off).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(off.message).toContain("shellDestForms is off");
    expect(off.message).toContain("no Shell command is covered by this deny");
    expect(off.message).not.toContain("plus recognized Shell dest-forms");

    // The same deny under `enforce` may claim the coverage, because it exists.
    const enforced = decideHook(write, enforcingSeams(scopeNotReady));
    expect(enforced).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(enforced.message).toContain("shellDestForms is enforce");
    expect(enforced.message).toContain("recognized Shell dest-forms");
  });

  it("matches the coverage claim to the dest-form verdict it predicts (#3828)", () => {
    // Pins the claim against behaviour rather than against itself: whatever the
    // Write deny says about Shell must be what a Shell dest-form actually gets.
    const scopeNotReady = {
      inspectScope: () => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }),
    };
    const shellRm = {
      host: "claude" as const,
      event: "tool.before" as const,
      projectRoot: "/project",
      payload: { tool_name: "Bash", tool_input: { command: "rm src/a.ts" } },
    };

    expect(decideHook(shellRm, readySeams(scopeNotReady)).verdict).toBe("allow");
    expect(decideHook(shellRm, enforcingSeams(scopeNotReady))).toMatchObject({
      verdict: "deny",
      code: "scope-not-ready",
    });
  });

  it("allows recognized dest-forms under assist scratch and proposed lifecycle (#3438)", () => {
    const emptyScope = enforcingSeams({
      inspectScope: () => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }),
    });
    const scratch = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          posture: "assist",
          tool_input: { command: "rm .deft-scratch/notes.md" },
        },
      },
      emptyScope,
    );
    expect(scratch).toMatchObject({ verdict: "allow", code: "write-assist-scratch-ready" });

    const proposed = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "rm xbrief/proposed/2026-08-21-story.xbrief.json" },
        },
      },
      emptyScope,
    );
    expect(proposed).toMatchObject({ verdict: "allow", code: "write-propose-ready" });
  });

  it("applies story file_scope to Shell dest-forms (Edit/Write parity, #3438)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git checkout -- docs/readme.md" },
        },
      },
      enforcingSeams({
        loadStoryWriteFence: () => ({
          fileScope: ["src/**"],
          denyPaths: [],
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-path" });
    expect(decision.message).toMatch(/story file_scope/);
  });

  it("fails closed on git -C instead of resolving it outside the root (#3438)", () => {
    const emptyScope = enforcingSeams({
      inspectScope: () => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }),
    });
    const outside = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git -C /tmp checkout -- file.ts" },
        },
      },
      emptyScope,
    );
    // TRADEOFF (#3438): resolving `-C` used to let an out-of-root checkout
    // through, and that resolution produced two of the fence bypasses. Git
    // context is no longer resolved, so this legitimate cross-repo command is
    // now denied. Re-admitting `-C` composition means re-admitting the class.
    expect(outside).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(outside.message).toMatch(/not reconstructable/);

    const pipeline = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "cd /tmp | rm secret.ts" },
        },
      },
      emptyScope,
    );
    expect(pipeline).toMatchObject({ verdict: "deny", code: "scope-not-ready" });

    const inside = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git -C packages checkout -- a.ts" },
        },
      },
      emptyScope,
    );
    expect(inside).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
  });

  it("denies glob dest-forms fail-closed even with ready scope", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "rm src/*.ts" },
        },
      },
      enforcingSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toMatch(/not reconstructable/);
  });

  it("denies subshell-grouped dest-forms fail-closed even with ready scope", () => {
    // Grouping moves cwd in ways the classifier does not model, so the fence
    // cannot prove it would inspect the path the shell mutates (#3438).
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "(cd apps/web && rm AGENTS.md)" },
        },
      },
      enforcingSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toMatch(/not reconstructable/);
    // The deny teaches the rewrite rather than just naming the construct.
    expect(decision.message).toMatch(/ONE simple command/);
  });

  it("carries the parent cwd onto a pipeline member so the fence cannot be bypassed", () => {
    // The fence allows docs/a.md and AGENTS.md only. `cd docs && rm a.md | rm
    // AGENTS.md` really removes docs/AGENTS.md, which is NOT in the fence.
    // Dropping the parent prefix on the pipeline member reconstructs the
    // in-fence AGENTS.md instead and lets the real target through (#3438).
    const fenced = enforcingSeams({
      loadStoryWriteFence: () => ({
        fileScope: ["docs/a.md", "AGENTS.md"],
        denyPaths: [],
      }),
    });
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "cd docs && rm a.md | rm AGENTS.md" },
        },
      },
      fenced,
    );
    // Previously this had to be caught by reconstructing docs/AGENTS.md and
    // matching it against the fence. Compound commands are now fail-closed, so
    // the bypass is unreachable without the fence needing to resolve anything.
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toMatch(/not reconstructable/);
  });

  it("is OFF by default: dest-forms stay fail-open exactly as before #3438", () => {
    // The whole point of the opt-in default (#3594): landing the classifier
    // must not deny anything a consumer runs today. `readySeams` deliberately
    // carries the production default, so these use it rather than
    // `enforcingSeams`.
    const emptyScope = readySeams({
      inspectScope: () => ({
        ready: false,
        path: null,
        message: "No active xBRIEF artifact was found under xbrief/active/",
      }),
    });
    for (const command of [
      "rm src/a.ts",
      "git checkout -- src/a.ts",
      "git restore src/a.ts",
      "rmdir tmp/dir",
      "cd x && rm y",
      "rm src/*.ts",
      "rm ~/secret",
      "git -C repo checkout -- f.ts",
      "(cd sub && rm secret.ts)",
    ]) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: { tool_name: "Bash", tool_input: { command } },
        },
        emptyScope,
      );
      expect(decision.verdict, command).toBe("allow");
      expect(decision.code, command).toBe("shell-op-unclassifiable");
    }
  });

  it("enforce turns on resolved gating and fail-closed together, not separately", () => {
    // Splitting the two halves would let `cd x && rm y` through while denying
    // `rm x/y`, or the reverse. Same policy value must move both.
    const emptyScope = { inspectScope: () => ({ ready: false, path: null, message: "none" }) };
    const resolved = "rm src/a.ts";
    const failClosed = "cd x && rm y";

    for (const command of [resolved, failClosed]) {
      expect(
        decideHook(
          {
            host: "claude",
            event: "tool.before",
            projectRoot: "/project",
            payload: { tool_name: "Bash", tool_input: { command } },
          },
          readySeams(emptyScope),
        ).verdict,
        `${command} @ off`,
      ).toBe("allow");
      expect(
        decideHook(
          {
            host: "claude",
            event: "tool.before",
            projectRoot: "/project",
            payload: { tool_name: "Bash", tool_input: { command } },
          },
          enforcingSeams(emptyScope),
        ).verdict,
        `${command} @ enforce`,
      ).toBe("deny");
    }
  });

  it("an unreadable runtimeAuthority policy resolves to off, not enforce", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: "rm src/a.ts" } },
      },
      readySeams({
        inspectScope: () => ({ ready: false, path: null, message: "none" }),
        loadRuntimeAuthority: () => {
          throw new Error("unreadable policy");
        },
      }),
    );
    expect(decision.verdict).toBe("allow");
  });

  it("allows Shell dest-form when active scope is ready", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git checkout -- src/a.ts" },
        },
      },
      enforcingSeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready" });
  });

  it("still denies dest-form&&push when push is out of scope", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git checkout -- src/a.ts && git push origin HEAD" },
        },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => ({
          enabled: true,
          allowPaths: [] as string[],
          denyPaths: [] as string[],
          scopes: { edits: true, push: false, merge: false },
        }),
      },
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-scope" });
  });

  it("allows Shell git status (unclassifiable) fail-open", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: "git status" } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => denyPushPolicy,
      },
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-unclassifiable");
  });

  it("denies classifiable MCP merge tools when scopes.merge is false", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "mcp__github__merge_pull_request", tool_input: { pull_number: 1 } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => denyPushPolicy,
      },
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("runtime-policy-deny-scope");
  });

  it("denies bare MCP merge_pull_request when scopes.merge is false (#2711)", () => {
    // isMcpTool("merge_pull_request") is false; classifyMcpTool still returns "merge".
    expect(isMcpTool("merge_pull_request")).toBe(false);
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "merge_pull_request", tool_input: { pull_number: 1 } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => denyPushPolicy,
      },
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("runtime-policy-deny-scope");
    expect(decision.message).toMatch(/scopes\.merge is false/);
  });

  it("denies bare git_push when scopes.push is false (#2711)", () => {
    expect(isMcpTool("git_push")).toBe(false);
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "git_push", tool_input: { remote: "origin" } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => denyPushPolicy,
      },
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("runtime-policy-deny-scope");
    expect(decision.message).toMatch(/scopes\.push is false/);
  });

  it("allows push when scopes.push is true", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: "git push" } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => ({
          ...denyPushPolicy,
          scopes: { edits: true, push: true, merge: false },
        }),
      },
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-ready");
  });

  it("denies compound merge&&push when push is out of scope even if merge is allowed", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "gh pr merge 1 --squash && git push origin HEAD" },
        },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => ({
          ...denyPushPolicy,
          scopes: { edits: true, push: false, merge: true },
        }),
      },
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("runtime-policy-deny-scope");
    expect(decision.message).toMatch(/scopes\.push is false/);
  });

  it("extracts shell command from tool_input", () => {
    expect(hookShellCommand({ tool_name: "Bash", tool_input: { command: "git push" } })).toBe(
      "git push",
    );
    expect(hookShellCommand({ tool_name: "Bash", tool_input: { cmd: "gh pr merge 1" } })).toBe(
      "gh pr merge 1",
    );
  });

  it("fails open when runtimeAuthority policy load throws (#2952)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: "git push" } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => {
          throw new Error("policy boom");
        },
      },
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-unclassifiable");
    expect(decision.message).toMatch(/policy load failed/);
  });

  it("fails open when Shell payload has no command string (#2952)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: {} },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => denyPushPolicy,
      },
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-unclassifiable");
  });

  it("allows classifiable MCP push when scopes.push is true (#2952)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "mcp__git__git_push", tool_input: { remote: "origin" } },
      },
      {
        ...readySeams(),
        loadRuntimeAuthority: () => ({
          ...denyPushPolicy,
          scopes: { edits: true, push: true, merge: false },
        }),
      },
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-ready");
  });
});

describe("provider input normalization", () => {
  it("accepts snake_case, camelCase, and generic tool names", () => {
    expect(hookToolName({ tool_name: "Write" })).toBe("Write");
    expect(hookToolName({ toolName: "Edit" })).toBe("Edit");
    expect(hookToolName({ tool: "Delete" })).toBe("Delete");
    expect(hookToolName(null)).toBeNull();
    expect(hookToolName({ tool_name: "  " })).toBeNull();
  });

  it("infers Cursor direct-write tools when tool_name is omitted (#2628)", () => {
    expect(
      hookToolName(
        {
          tool_input: { path: "src/a.ts", contents: "x" },
        },
        "cursor",
      ),
    ).toBe("Write");
    expect(
      hookToolName(
        {
          toolInput: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
        },
        "cursor",
      ),
    ).toBe("StrReplace");
    expect(hookToolName({ tool_input: { path: "src/a.ts" } }, "cursor")).toBe("Write");
    expect(
      hookToolName({ tool_input: { path: "src/a.ts", new_string: "prepend" } }, "cursor"),
    ).toBe("StrReplace");
    expect(hookToolName({}, "cursor")).toBeNull();
    expect(hookToolName({ tool_input: { path: "src/a.ts" } })).toBeNull();
  });

  it("resolves supported workspace-root spellings with a fallback", () => {
    // path.resolve is platform-native (win32 maps "/fallback" -> "C:\\fallback").
    expect(projectRootFromHookPayload(null, "/fallback")).toBe(resolve("/fallback"));
    expect(projectRootFromHookPayload({ workspace_root: "/snake" }, "/fallback")).toBe(
      resolve("/snake"),
    );
    expect(projectRootFromHookPayload({ workspace_roots: ["/array"] }, "/fallback")).toBe(
      resolve("/array"),
    );
    expect(projectRootFromHookPayload({ cwd: "/cwd" }, "/fallback")).toBe(resolve("/cwd"));
    expect(projectRootFromHookPayload({}, "/fallback")).toBe(resolve("/fallback"));
    if (process.platform === "win32") {
      expect(
        projectRootFromHookPayload(
          { workspace_roots: ["C:"], cwd: "C:" },
          "C:\\Users\\nicol\\OneDrive\\Documents\\Projects\\Aperture",
        ),
      ).toBe(resolve("C:\\Users\\nicol\\OneDrive\\Documents\\Projects\\Aperture"));
      expect(projectRootFromHookPayload({ workspaceRoot: "C:" }, "/fallback")).toBe(
        resolve("/fallback"),
      );
      expect(projectRootFromHookPayload({ workspace_root: "D:" }, "/fallback")).toBe(
        resolve("/fallback"),
      );
      expect(projectRootFromHookPayload({ workspace_root: "C:/" }, "/fallback")).toBe(
        resolve("/fallback"),
      );
    }
  });

  it.skipIf(process.platform !== "win32")(
    "collapses C:\\c:\\ doubled-drive ritual paths (#2787)",
    () => {
      const fallback = "C:\\Repos\\deft\\statusreport";
      const expectStatusreportRoot = (payload: unknown) => {
        const root = projectRootFromHookPayload(payload, fallback);
        expect(root).toBe(resolve(fallback));
        expect(hasDoubledWindowsDrivePrefix(root)).toBe(false);
        expect(hasDoubledWindowsDrivePrefix(ritualStatePath(root))).toBe(false);
        expect(ritualStatePath(root)).toBe(join(resolve(fallback), ".deft", "ritual-state.json"));
      };

      expectStatusreportRoot({ workspace_root: "C:\\c:\\Repos\\deft\\statusreport" });
      expectStatusreportRoot({
        workspace_root: "C:",
        cwd: "c:\\Repos\\deft\\statusreport",
      });
      expectStatusreportRoot({
        workspace_roots: ["C:", "c:\\Repos\\deft\\statusreport"],
        cwd: "C:",
      });
      expectStatusreportRoot({ workspace_root: "C:\\Repos\\deft\\statusreport" });
      expectStatusreportRoot({ cwd: "c:\\Repos\\deft\\statusreport" });

      expect(normalizeHookProjectRoot("C:\\c:\\Repos\\deft\\statusreport")).toBe(resolve(fallback));
      expect(normalizeHookProjectRoot("/c/Repos/deft/statusreport")).toBe(resolve(fallback));
      expect(normalizeHookProjectRoot("C:\\Repos\\deft\\statusreport")).toBe(resolve(fallback));
    },
  );

  it("keeps non-win32 hook roots on resolve-only path", () => {
    vi.stubGlobal("process", { ...process, platform: "linux" });
    try {
      expect(normalizeHookProjectRoot("/tmp/statusreport")).toBe(resolve("/tmp/statusreport"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores non-string workspace root entries when scanning payload candidates", () => {
    const fallback = "C:\\Repos\\deft\\statusreport";
    if (process.platform === "win32") {
      expect(
        projectRootFromHookPayload(
          { workspace_roots: ["C:", 42, null, "c:\\Repos\\deft\\statusreport"] },
          fallback,
        ),
      ).toBe(resolve(fallback));
    } else {
      expect(projectRootFromHookPayload({ workspace_roots: ["/project", 42] }, "/fallback")).toBe(
        resolve("/project"),
      );
    }
  });

  it("validates public host and event identifiers", () => {
    expect(isHookHost("cursor")).toBe(true);
    expect(isHookHost("codex")).toBe(true);
    expect(isHookHost("opencode")).toBe(false);
    expect(isHookEvent("session.start")).toBe(true);
    expect(isHookEvent("session.compact")).toBe(true);
    expect(isHookEvent("prompt.submit")).toBe(true);
    expect(isHookEvent("agent.response")).toBe(true);
    expect(isHookEvent("tool.after")).toBe(false);
  });

  it("extracts write target paths from host payload shapes (#2625)", () => {
    expect(
      hookWriteTargetPath({ tool_input: { file_path: "/p/xbrief/proposed/a.xbrief.json" } }),
    ).toBe("/p/xbrief/proposed/a.xbrief.json");
    expect(hookWriteTargetPath({ filePath: "xbrief/proposed/b.xbrief.json" })).toBe(
      "xbrief/proposed/b.xbrief.json",
    );
    expect(hookWriteTargetPath({ tool_name: "Write" })).toBeNull();
    expect(hookWriteTargetPath({ toolInput: { path: "xbrief/proposed/c.xbrief.json" } })).toBe(
      "xbrief/proposed/c.xbrief.json",
    );
    expect(hookWriteTargetPath({ input: { filePath: "xbrief/proposed/d.xbrief.json" } })).toBe(
      "xbrief/proposed/d.xbrief.json",
    );
    expect(hookWriteTargetPath({ path: "xbrief/proposed/e.xbrief.json" })).toBe(
      "xbrief/proposed/e.xbrief.json",
    );
    expect(hookWriteTargetPath(null)).toBeNull();
    expect(hookWriteTargetPath("Write")).toBeNull();
  });

  it("classifies proposed lifecycle writes (#2625)", () => {
    expect(
      isProposedLifecycleWrite("/project", "xbrief/proposed/2026-07-17-story.xbrief.json"),
    ).toBe(true);
    expect(isProposedLifecycleWrite("/project", "vbrief/proposed/legacy.vbrief.json")).toBe(true);
    expect(isProposedLifecycleWrite("/project", "xbrief/active/story.xbrief.json")).toBe(false);
    expect(isProposedLifecycleWrite("/project", "src/index.ts")).toBe(false);
    expect(isProposedLifecycleWrite("/project", null)).toBe(false);
    expect(isProposedLifecycleWrite("/project", "   ")).toBe(false);
    expect(isProposedLifecycleWrite("/project", "")).toBe(false);
    expect(isProposedLifecycleWrite("/project", "../outside/xbrief/proposed/x.xbrief.json")).toBe(
      false,
    );
    expect(isProposedLifecycleWrite("/project", "xbrief/proposed/README.md")).toBe(false);
    expect(isProposedLifecycleWrite("/project", "xbrief/pending/story.xbrief.json")).toBe(false);
  });

  it("hints when proposed path is present but not a lifecycle artifact (#2625)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "xbrief/proposed/notes.md" },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF artifact was found under xbrief/active/",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("lifecycle artifact");
  });

  it("hints when write target uses backslash proposed paths (#2625)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "xbrief\\proposed\\notes.md" },
        },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "No active xBRIEF",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("lifecycle artifact");
  });

  it("resolves workspaceRoot camelCase spelling", () => {
    expect(projectRootFromHookPayload({ workspaceRoot: "/camel" }, "/fallback")).toBe(
      resolve("/camel"),
    );
  });

  it("rejects lifecycle writes that escape the project root", () => {
    expect(
      isProposedLifecycleWrite("/project", "xbrief/proposed/../active/story.xbrief.json"),
    ).toBe(false);
  });

  it("surfaces SessionStart stdout when stderr is empty", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "session.start",
        projectRoot: "/project",
        payload: {},
      },
      readySeams({
        sessionStart: () => ({ code: 3, stdout: "stdout-only detail", stderr: "" }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "session-start-degraded" });
    expect(decision.message).toContain("stdout-only detail");
  });
});

describe("git-destructive fence (#3917)", () => {
  it("denies reset --hard at the project root even when shellDestForms is off", () => {
    const dir = mkdtempSync(join(tmpdir(), "gdf-"));
    hookTemps.push(dir);
    const logPath = join(dir, "git-destructive.jsonl");
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Bash", tool_input: { command: "git reset --hard origin/master" } },
        environ: { DEFT_GIT_DESTRUCTIVE_LOG: logPath, DEFT_SESSION_ID: "actor-1" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "git-destructive-deny" });
    expect(decision.message).toMatch(/fail-closed/);
    expect(decision.message).toMatch(/git -C \/abs\/fixture reset --hard/);
    const logged = readFileSync(logPath, "utf8");
    expect(logged).toContain("git-reset-hard");
    expect(logged).toContain("actor-1");
    expect(logged).toContain('"disposition":"deny"');
  });

  it("allows reset --hard aimed at an absolute out-of-root fixture and still records it", () => {
    const dir = mkdtempSync(join(tmpdir(), "gdf-"));
    hookTemps.push(dir);
    const logPath = join(dir, "git-destructive.jsonl");
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "git -C /tmp/fixture reset --hard" },
        },
        environ: { DEFT_GIT_DESTRUCTIVE_LOG: logPath, GROK_SESSION_ID: "fixture-actor" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "git-destructive-fixture" });
    const logged = readFileSync(logPath, "utf8");
    expect(logged).toContain("allow-fixture");
    expect(logged).toContain("fixture-actor");
  });

  it("denies a relative -C relocator instead of treating it as a fixture", () => {
    const dir = mkdtempSync(join(tmpdir(), "gdf-"));
    hookTemps.push(dir);
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Shell", tool_input: { command: "git -C packages reset --hard" } },
        environ: { DEFT_GIT_DESTRUCTIVE_LOG: join(dir, "git-destructive.jsonl") },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "git-destructive-deny" });
  });
});

describe("Cursor Task parallel review spawn class (#4321)", () => {
  function destMissingTask(subagentType: string, extraInput: Record<string, unknown> = {}) {
    return decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          cwd: "/linked/worktree",
          tool_name: "Task",
          tool_input: {
            subagent_type: subagentType,
            prompt: "Review Full Repository Path: /linked/worktree at SHA abc",
            ...extraInput,
          },
        },
        environ: { DEFT_SESSION_ID: "parent-1" },
      },
      readySeams(),
    );
  }

  it("does not dest-skip bugbot, security-review, or unmarked generalPurpose", () => {
    for (const type of ["bugbot", "security-review", "generalPurpose"]) {
      const decision = destMissingTask(type);
      expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
      expect(decision.code).not.toBe("spawn-explore-ready");
      expect(decision.code).not.toBe("spawn-ephemeral-ready");
      expect(decision.message).toContain("no worktree destination");
    }
  });

  it("does not bind prompt-path dest or inherited parent cwd", () => {
    const decision = destMissingTask("bugbot");
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toContain("no worktree destination");
  });

  it("keeps implement-class dest fail-closed", () => {
    const decision = destMissingTask("generalPurpose", { prompt: "implement the story" });
    expect(decision).toMatchObject({ verdict: "deny", code: "spawn-not-ready" });
    expect(decision.message).toContain("own worktree");
  });

  it("allows explore as the Cursor Task read-only hatch without dest", () => {
    const inspectRitual = vi.fn(() => READY_RITUAL);
    const inspectScope = vi.fn(() => READY_SCOPE);
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Task", tool_input: { subagent_type: "explore" } },
      },
      readySeams({ inspectRitual, inspectScope }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-explore-ready" });
    expect(inspectRitual).not.toHaveBeenCalled();
    expect(inspectScope).not.toHaveBeenCalled();
  });

  it("does not advertise Grok-only plan as a Cursor Task dest-missing recovery", () => {
    const decision = destMissingTask("generalPurpose");
    expect(decision.message).toContain(CURSOR_TASK_SPAWN_CLASS_RECOVERY);
    expect(decision.message).not.toContain(SPAWN_CLASS_RECOVERY);
    expect(decision.message).toMatch(/read-only spawn/);
    expect(decision.message).not.toMatch(/read-only research/);
    expect(decision.message).toMatch(/Do not retry subagent_type plan on Cursor Task/);
    const parentIdx = decision.message.indexOf("Continue in the parent");
    const exploreIdx = decision.message.search(/subagent_type explore/i);
    expect(parentIdx).toBeGreaterThanOrEqual(0);
    expect(exploreIdx).toBeGreaterThan(parentIdx);
    expect(decision.message).not.toMatch(/DEFT_SESSION_POSTURE/);
  });

  it("points read-only Cursor Task deny at explore, not plan", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Task",
          tool_input: { subagent_type: "generalPurpose", isolation: "worktree" },
        },
        environ: { [READ_ONLY_HOOK_ENV]: "1" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "read-only-deny" });
    expect(decision.message).toContain(CURSOR_TASK_SPAWN_READ_ONLY_RECOVERY);
    expect(decision.message).toMatch(/read-only spawn/);
    expect(decision.message).toMatch(/Do not retry subagent_type plan on Cursor Task/);
    expect(decision.message).not.toMatch(/or subagent_type plan/);
    const parentIdx = decision.message.indexOf("Continue in the parent");
    const exploreIdx = decision.message.search(/subagent_type explore/i);
    expect(exploreIdx).toBeGreaterThanOrEqual(0);
    expect(parentIdx).toBeGreaterThan(exploreIdx);
  });
});

describe("MCP dest-bearing writes share inspectMutationGates (#3593)", () => {
  const ritualNotReady = readySeams({
    inspectRitual: () => ({
      ...READY_RITUAL,
      code: 1,
      message: "ritual state missing",
    }),
  });

  it("routes mcp filesystem write with a path through Write gates", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "mcp__filesystem__write_file",
          tool_input: { path: "src/app.ts", contents: "x" },
        },
      },
      ritualNotReady,
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
  });

  it("unwraps CallMcpTool inner write + nested arguments.path", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "CallMcpTool",
          tool_input: {
            tool_name: "write_file",
            arguments: { path: ".deft/authz/grants/evil.json", contents: "{}" },
          },
        },
      },
      ritualNotReady,
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
  });

  it("unwraps Grok use_tool inner write", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "use_tool",
          tool_input: {
            tool_name: "mcp__filesystem__write_file",
            arguments: { path: "packages/core/src/x.ts" },
          },
        },
      },
      ritualNotReady,
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
  });

  it("keeps MCP reads without write shape fail-open", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "mcp__github__list_issues",
          tool_input: { query: "open" },
        },
      },
      ritualNotReady,
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-unclassifiable");
  });

  it("routes dest-bearing edit_file through Write gates", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "edit_file",
          tool_input: { target_file: "src/app.ts", contents: "x" },
        },
      },
      ritualNotReady,
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
  });

  it("harvests uri dest and routes write-shaped MCP through gates (#5366)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "mcp__filesystem__write_file",
          tool_input: { uri: "src/via-uri.ts", contents: "x" },
        },
      },
      ritualNotReady,
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
  });

  it("fail-closes write-shaped MCP when dest harvest is empty (#5366)", () => {
    // use_tool keeps the outer name; contents alone must not skip empty-harvest deny.
    // (Bare mcp__* + contents remaps to Write via #4199 inference and enters gates.)
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "use_tool",
          tool_input: {
            tool_name: "mcp__filesystem__write_file",
            arguments: { contents: "no dest field" },
          },
        },
      },
      ritualNotReady,
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "runtime-policy-deny-path",
    });
    expect(decision.message).toMatch(/no classifiable mutation target/i);
  });

  it("keeps remote write-shaped MCP on the MCP route when harvest is empty (#5366)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "mcp__github__create_issue",
          tool_input: { title: "remote", body: "no local dest" },
        },
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).not.toBe("runtime-policy-deny-path");
    expect(decision.message ?? "").not.toMatch(/no classifiable mutation target/i);
  });

  it("routes serena create_text_file with relative_path through Write gates (#5366)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "use_tool",
          tool_input: {
            tool_name: "mcp__serena__create_text_file",
            arguments: { relative_path: "src/a.ts", content: "x" },
          },
        },
      },
      ritualNotReady,
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
  });

  it("allows CallMcpTool-wrapped session:start rewrite under ready seams (#5366)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "CallMcpTool",
          conversation_id: "conversation-a",
          tool_input: {
            tool_name: "run_terminal_command",
            arguments: { command: "deft session:start" },
          },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).not.toBe("occupancy-identity-unavailable");
    // Hosts replace proxy arguments, not the whole CallMcpTool payload.
    expect(decision.updatedInput).toMatchObject({
      tool_name: "run_terminal_command",
      arguments: {
        command: "deft session:start --session-id=host:cursor:v1:Y29udmVyc2F0aW9uLWE",
      },
    });
  });

  it("denies percent-encoded file: URI writes into the inventoried authz store (#5366)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-5366-encoded-authz-"));
    hookTemps.push(root);
    mkdirSync(join(root, ".deft", "authz", "grants"), { recursive: true });
    const evil = join(root, ".deft", "authz", "grants", "evil.json");
    // Encode `.deft` as `%2Edeft` so raw-URI approval would miss the store path.
    const encodedUri = pathToFileURL(evil).href.replace("/.deft/", "/%2Edeft/");
    expect(encodedUri).toContain("%2Edeft");
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "mcp__filesystem__write_file",
          tool_input: { uri: encodedUri, contents: '{"origin":{"kind":"operator-cli"}}' },
        },
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toMatch(/^authz-/);
    expect(decision.message).toMatch(/covering-grant escape|inventoried authz store/i);
  });

  it("routes use_tool inner shell through Shell/UAT with nested command (#5366)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "use_tool",
          tool_input: {
            tool_name: "run_terminal_command",
            arguments: {
              command: "git push origin HEAD",
              path: "decoy/src/a.ts",
            },
          },
        },
      },
      readySeams({
        loadRuntimeAuthority: () => ({
          enabled: true,
          allowPaths: ["**"],
          denyPaths: [],
          scopes: { edits: true, push: false, merge: false },
        }),
      }),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "runtime-policy-deny-scope",
    });
    expect(decision.message).toMatch(/scopes\.push/i);
  });

  it("denies a use_tool wrapper command that differs from the nested command (#7660)", () => {
    const decide = (outer: string, inner: string) =>
      decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            toolName: "use_tool",
            tool_input: {
              command: outer,
              tool_name: "run_terminal_command",
              arguments: { command: inner },
            },
          },
        },
        readySeams({
          loadRuntimeAuthority: () => ({
            enabled: true,
            allowPaths: ["**"],
            denyPaths: [],
            scopes: { edits: true, push: false, merge: false },
          }),
        }),
      );
    expect(decide("git status", "git push origin HEAD")).toMatchObject({
      verdict: "deny",
      code: "invalid-input",
    });
    // Identical commands classify the nested push as before.
    const same = decide("git push origin HEAD", "git push origin HEAD");
    expect(same).toMatchObject({ verdict: "deny", code: "runtime-policy-deny-scope" });
    expect(same.message).toMatch(/scopes\.push/i);
  });

  it("keeps wrapped read-only shell fail-open when unclassifiable (#5366)", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "use_tool",
          tool_input: {
            tool_name: "run_terminal_command",
            arguments: { command: "git status" },
          },
        },
      },
      ritualNotReady,
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.code).toBe("shell-op-unclassifiable");
  });

  it("refuses unsupported URI schemes under write gates (#5366)", () => {
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "mcp__filesystem__write_file",
          tool_input: { uri: "https://example.com/secret.ts", contents: "x" },
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "runtime-policy-deny-path",
    });
    expect(decision.message).toMatch(/not a local file path/i);
  });

  it("denies empty harvest under an active write fence (#5366)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          // No extractable path — active fence must not null-pass.
        },
      },
      readySeams({
        loadRuntimeAuthority: () => ({
          enabled: true,
          allowPaths: ["src/**"],
          denyPaths: [],
          scopes: { edits: true, push: true, merge: true },
        }),
      }),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "runtime-policy-deny-path",
    });
    expect(decision.message).toMatch(/write fence is active/i);
  });

  it("inactive fence pathless Write is refused by positive governing allow (#5656 / #5366)", () => {
    // Empty story allow keeps the write fence inactive (#5366), but #5656
    // positive governing allow refuses Write before that inactive-fence allow.
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: { tool_name: "Write" },
      },
      readySeams({
        loadRuntimeAuthority: () => ({
          enabled: false,
          allowPaths: [],
          denyPaths: [],
          scopes: { edits: true, push: true, merge: true },
        }),
        loadStoryWriteFence: () => ({ fileScope: [], denyPaths: [] }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("positive governing");
  });
});

describe("uninspectable lifecycle identity rewrite (#4431)", () => {
  it("fails closed on a chained session:start instead of allowing a mint", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: "deft session:start && echo ok" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });
    expect(decision.message).toContain("not inspectable");
    expect(decision.message).toContain("--session-id=host:claude:v1:c2Vzc2lvbi1h");
    expect(decision.updatedInput).toBeUndefined();
  });

  it("fails closed on a redirected session:ready", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: "deft session:ready 2>&1" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-unavailable");
    expect(decision.message).toContain("session:ready");
  });

  it("allows a chained session:start that already names the matching owner", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: {
            command: "deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h && echo ok",
          },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.updatedInput).toBeUndefined();
  });

  it("denies a chained session:start that names a foreign owner", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: {
            command: "deft session:start --session-id=other-owner && echo ok",
          },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-conflict");
  });

  it("does not deny echo or grep of lifecycle syntax", () => {
    for (const command of [
      'echo "deft session:start"',
      'grep "task occupancy:steal" file',
      "echo hi # deft session:start",
    ]) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Bash",
            session_id: "session-a",
            tool_input: { command },
          },
          environ: {},
        },
        readySeams(),
      );
      expect(decision.verdict, command).toBe("allow");
    }
  });

  it("denies a chained session:start whose matching --session-id is on a sibling", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: {
            command: "deft session:start && other-command --session-id=host:claude:v1:c2Vzc2lvbi1h",
          },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-unavailable");
  });

  it("denies a quoted executable lifecycle command that omits --session-id", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: '"deft" session:start && echo ok' },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-unavailable");
  });

  it("fails closed on an assignment-prefixed chained session:start", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: "FOO=bar deft session:start && echo ok" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "occupancy-identity-unavailable",
    });
    expect(decision.message).toContain("not inspectable");
    expect(decision.message).toContain("--session-id=host:claude:v1:c2Vzc2lvbi1h");
  });

  it("allows an assignment-prefixed chained session:start that already names the matching owner", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: {
            command:
              "FOO=bar deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h && echo ok",
          },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.updatedInput).toBeUndefined();
  });

  it("binds an assignment-prefixed exact session:start like the unprefixed command", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: isolatedLifecycleRoot(),
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command: "FOO=bar deft session:start" },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "allow",
      updatedInput: {
        command: "FOO=bar deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h",
      },
    });
  });

  it("denies a compound command whose later lifecycle segment names a foreign owner", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: {
            command:
              "deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h && deft session:end --session-id=foreign",
          },
        },
        environ: {},
      },
      readySeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-conflict");
  });

  it("fails closed on newline, single ampersand, and grouped session:start", () => {
    for (const command of [
      "echo ready\ndeft session:start",
      "echo ready & deft session:start",
      "(deft session:start)",
    ]) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Bash",
            session_id: "session-a",
            tool_input: { command },
          },
          environ: {},
        },
        readySeams(),
      );
      expect(decision.verdict, command).toBe("deny");
      expect(decision.code, command).toBe("occupancy-identity-unavailable");
      expect(decision.message, command).toContain("session:start");
    }
  });

  it("allows newline, single ampersand, and grouped session:start that already name the matching owner", () => {
    for (const command of [
      "echo ready\ndeft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h",
      "echo ready & deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h",
      "(deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h)",
    ]) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Bash",
            session_id: "session-a",
            tool_input: { command },
          },
          environ: {},
        },
        readySeams(),
      );
      expect(decision.verdict, command).toBe("allow");
      expect(decision.updatedInput, command).toBeUndefined();
    }
  });

  it("fails closed on brace-group and then-branch session:start", () => {
    for (const command of ["{ deft session:start; }", "if true; then deft session:start; fi"]) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Bash",
            session_id: "session-a",
            tool_input: { command },
          },
          environ: {},
        },
        readySeams(),
      );
      expect(decision.verdict, command).toBe("deny");
      expect(decision.code, command).toBe("occupancy-identity-unavailable");
      expect(decision.message, command).toContain("session:start");
    }
  });

  it("allows brace-group and then-branch session:start that already name the matching owner", () => {
    for (const command of [
      "{ deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h; }",
      "if true; then deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h; fi",
    ]) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Bash",
            session_id: "session-a",
            tool_input: { command },
          },
          environ: {},
        },
        readySeams(),
      );
      expect(decision.verdict, command).toBe("allow");
      expect(decision.updatedInput, command).toBeUndefined();
    }
  });

  it("does not deny argument-position deft text as a lifecycle command", () => {
    for (const command of ["echo deft session:start", "grep deft session:start file"]) {
      const decision = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: "/project",
          payload: {
            tool_name: "Bash",
            session_id: "session-a",
            tool_input: { command },
          },
          environ: {},
        },
        readySeams(),
      );
      expect(decision.verdict, command).toBe("allow");
    }
  });
});

describe("exact-miss session:start hint deny (#4793)", () => {
  const CLAUDE_OWNER = "host:claude:v1:c2Vzc2lvbi1h";
  const FALSE_CAUSE = "quoting, redirect, pipe, or chain";

  function decideClaudeShell(command: string) {
    return decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: "session-a",
          tool_input: { command },
        },
        environ: {},
      },
      readySeams(),
    );
  }

  it("keeps four-token deft session:start -- --read-only exact and hint-null", () => {
    const payload = {
      tool_name: "Bash",
      tool_input: { command: "deft session:start -- --read-only" },
    };
    expect(inspectExactLifecycleCommand(payload)).toMatchObject({
      verb: "session:start",
      requiresOwner: false,
      rewriteSafe: false,
    });
    expect(hintUninspectableLifecycleCommand(payload)).toBeNull();
    const decision = decideClaudeShell("deft session:start -- --read-only");
    expect(decision.verdict).toBe("allow");
    expect(decision.updatedInput).toBeUndefined();
  });

  it.each([
    [" leading space", " deft session:start --read-only"],
    ["trailing space", "deft session:start --read-only "],
    ["double space", "deft  session:start --read-only"],
    ["tab separator", "deft\tsession:start --read-only"],
    ["leading tab", "\tdeft session:start --read-only"],
    ["trailing tab", "deft session:start --read-only\t"],
  ])("names whitespace miss for %s and does not demand --session-id", (_label, command) => {
    expect(inspectExactLifecycleCommand({ tool_name: "Bash", tool_input: { command } })).toBeNull();
    expect(hintUninspectableLifecycleCommand({ tool_name: "Bash", tool_input: { command } })).toBe(
      "session:start",
    );
    const miss = classifyUninspectableLifecycleMiss(command);
    expect(["whitespace", "empty-token"]).toContain(miss);
    const decision = decideClaudeShell(command);
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-unavailable");
    expect(decision.message).toContain("not inspectable");
    expect(decision.message).toMatch(/\(whitespace\)|\(empty token\)/);
    expect(decision.message).not.toContain(FALSE_CAUSE);
    expect(decision.message).not.toContain("--session-id=");
    expect(decision.updatedInput).toBeUndefined();
  });

  it.each([
    ["pipe", "deft session:start --read-only | head", "pipe"],
    ["chain", "deft session:start && echo ok", "chain"],
    ["redirect", "deft session:ready 2>&1", "redirect"],
    ["newline", "echo ready\ndeft session:start", "newline"],
  ])("keeps fail-closed on %s and names that miss", (_label, command, expected) => {
    const decision = decideClaudeShell(command);
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-unavailable");
    expect(decision.message).toContain(`(${expected})`);
    expect(decision.message).not.toContain(FALSE_CAUSE);
    expect(decision.message).toContain(`--session-id=${CLAUDE_OWNER}`);
  });

  it("does not hint a mid-line heredoc mention of session:start", () => {
    const command = "cat <<EOF\nplease run deft session:start next\nEOF";
    expect(
      hintUninspectableLifecycleCommand({ tool_name: "Bash", tool_input: { command } }),
    ).toBeNull();
    const decision = decideClaudeShell(command);
    expect(decision.verdict).toBe("allow");
  });

  it("fails closed on line-start newline session:start and names newline", () => {
    const command = "cat <<EOF\ndeft session:start\nEOF";
    expect(hintUninspectableLifecycleCommand({ tool_name: "Bash", tool_input: { command } })).toBe(
      "session:start",
    );
    const decision = decideClaudeShell(command);
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-unavailable");
    expect(decision.message).toContain("(newline)");
    expect(decision.message).not.toContain(FALSE_CAUSE);
    expect(decision.message).toContain(`--session-id=${CLAUDE_OWNER}`);
  });

  it("publishes launcher-correct task recovery and matching-owner hatch (#5925)", () => {
    const decision = decideClaudeShell("task session:start && echo ok");
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-unavailable");
    expect(decision.message).toContain("(chain)");
    expect(decision.message).toContain("Matching-owner hatch");
    expect(decision.message).toContain("| tee / &&");
    expect(decision.message).toContain(
      formatLauncherCorrectLifecycleRecovery("session:start", CLAUDE_OWNER, "task session:start"),
    );
    expect(decision.message).not.toContain(`with --session-id=${CLAUDE_OWNER}`);
  });

  it("omits unresolved host-published-id placeholder on demandOwner deny (#5925)", () => {
    const message = uninspectableLifecycleDenyMessage("session:start", UNRESOLVED_HOST_OWNER, {
      tool_name: "Bash",
      tool_input: { command: "deft session:start | tee out" },
    });
    expect(message).toContain("(pipe)");
    expect(message).toContain("Directive hook registered");
    expect(message).not.toContain("--session-id=");
    expect(message).not.toContain(UNRESOLVED_HOST_OWNER);
  });
});

describe("attachLifecycleIdentityRewrite Prefer-A Bound (#5925)", () => {
  const PAYLOAD_RAW = "session-a";
  const GROK_OWNER = "host:grok:v1:c2Vzc2lvbi1h";
  const GROK_ENV = { GROK_HOOK_EVENT: "PreToolUse" } as const;
  const projectRoot = mkdtempSync(join(tmpdir(), "5925-lifecycle-"));
  hookTemps.push(projectRoot);

  function decideClaudeGrokShell(command: string) {
    return decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot,
        payload: {
          tool_name: "Bash",
          session_id: PAYLOAD_RAW,
          tool_input: { command },
        },
        environ: GROK_ENV,
      },
      readySeams(),
    );
  }

  it("allows matching-owner compound lifecycle on claude+GROK_HOOK_EVENT", () => {
    const decision = decideClaudeGrokShell(
      `deft session:start --session-id=${GROK_OWNER} | tee out`,
    );
    expect(decision.verdict).toBe("allow");
    expect(decision.updatedInput).toBeUndefined();
  });

  it("denies same-host same-command non-matching-owner compound lifecycle", () => {
    const decision = decideClaudeGrokShell(
      "deft session:start --session-id=foreign-owner | tee out",
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-conflict");
    expect(decision.message).toContain(
      formatLauncherCorrectLifecycleRecovery(
        "session:start",
        GROK_OWNER,
        "deft session:start --session-id=foreign-owner | tee out",
      ),
    );
    expect(decision.message).not.toContain("pass --session-id=");
  });

  it("denies attached-redirect owner-glue that leaves --session-id outside the lifecycle window", () => {
    const decision = decideClaudeGrokShell(`deft session:start 2>&1 --session-id=${GROK_OWNER}`);
    expect(decision.verdict).toBe("deny");
    expect(decision.code).toBe("occupancy-identity-unavailable");
    expect(decision.message).toContain("not inspectable");
    expect(decision.message).toContain("Matching-owner hatch");
    expect(decision.message).toContain(
      formatLauncherCorrectLifecycleRecovery(
        "session:start",
        GROK_OWNER,
        `deft session:start 2>&1 --session-id=${GROK_OWNER}`,
      ),
    );
  });

  it("keeps upstream git-destructive deny when matching-owner lifecycle shares the compound", () => {
    const dir = mkdtempSync(join(tmpdir(), "5925-window-scope-"));
    hookTemps.push(dir);
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Bash",
          session_id: PAYLOAD_RAW,
          tool_input: {
            command: `deft session:start --session-id=${GROK_OWNER} && git reset --hard origin/master`,
          },
        },
        environ: {
          ...GROK_ENV,
          DEFT_GIT_DESTRUCTIVE_LOG: join(dir, "git-destructive.jsonl"),
        },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "git-destructive-deny" });
  });
});

describe("requirements posture (#4444)", () => {
  it("allows docs/REQUIREMENTS.md after occupancy without ritual or scope", () => {
    const verifyRitual = vi.fn(() => READY_RITUAL);
    const inspectScope = vi.fn(() => READY_SCOPE);
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Write", tool_input: { path: "/project/docs/REQUIREMENTS.md" } },
        environ: { [ASSIST_SESSION_POSTURE_ENV]: "requirements" },
      },
      readySeams({ verifyRitual, inspectScope }),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "write-requirements-ready" });
    expect(verifyRitual).not.toHaveBeenCalled();
    expect(inspectScope).not.toHaveBeenCalled();
  });
  it("denies packages writes and names the mutation upgrade path", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "Write",
          tool_input: { path: "/project/packages/core/src/hooks/dispatcher.ts" },
        },
        environ: { [ASSIST_SESSION_POSTURE_ENV]: "requirements" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "write-requirements-out-of-class" });
    expect(decision.message).toMatch(/session:start/);
  });
  it("does not treat payload posture=requirements as trusted producer", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          toolName: "Write",
          posture: "requirements",
          tool_input: { path: "/project/docs/REQUIREMENTS.md" },
        },
        environ: {},
      },
      readySeams({
        inspectScope: () => ({ ready: false, path: null, message: "No active xBRIEF" }),
      }),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).not.toBe("write-requirements-ready");
  });
  it("keeps DEFT_SESSION_POSTURE=docs as assist, not requirements", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Write", tool_input: { path: "/project/docs/REQUIREMENTS.md" } },
        environ: { [ASSIST_SESSION_POSTURE_ENV]: "docs" },
      },
      readySeams({
        inspectScope: () => ({ ready: false, path: null, message: "No active xBRIEF" }),
      }),
    );
    expect(decision.code).not.toBe("write-requirements-ready");
  });
  it("refuses unknown posture tokens and prints the closed set", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Write", tool_input: { path: "/project/docs/REQUIREMENTS.md" } },
        environ: { [ASSIST_SESSION_POSTURE_ENV]: "requirement" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "unknown-session-posture" });
    expect(decision.message).toContain("closed set");
  });
  it("denies instruction-surface AGENTS.md under requirements posture", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Write", tool_input: { path: "/project/AGENTS.md" } },
        environ: { [ASSIST_SESSION_POSTURE_ENV]: "requirements" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "write-requirements-out-of-class" });
  });
  it("denies nested SKILL.md under docs", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Write", tool_input: { path: "/project/docs/reference/SKILL.md" } },
        environ: { [ASSIST_SESSION_POSTURE_ENV]: "requirements" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "write-requirements-out-of-class" });
  });
  it("allows requirements writes from persisted session-start file without env", () => {
    const project = mkdtempSync(join(tmpdir(), "req-persist-"));
    hookTemps.push(project);
    mkdirSync(join(project, "docs"), { recursive: true });
    applyWorktreeOccupancy(project, { sessionId: "owner-a" });
    persistTrustedSessionPosture(project, "requirements", "owner-a");
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: project,
        payload: {
          toolName: "Write",
          tool_input: { path: join(project, "docs", "REQUIREMENTS.md") },
        },
        environ: { DEFT_SESSION_ID: "owner-a" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "write-requirements-ready" });
  });
  it("env unknown token still wins over persisted requirements file", () => {
    const project = mkdtempSync(join(tmpdir(), "req-envwin-"));
    hookTemps.push(project);
    mkdirSync(join(project, "docs"), { recursive: true });
    applyWorktreeOccupancy(project, { sessionId: "owner-a" });
    persistTrustedSessionPosture(project, "requirements", "owner-a");
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: project,
        payload: {
          toolName: "Write",
          tool_input: { path: join(project, "docs", "REQUIREMENTS.md") },
        },
        environ: { DEFT_SESSION_ID: "owner-a", [ASSIST_SESSION_POSTURE_ENV]: "requirement" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "unknown-session-posture" });
  });
  it("ignores persisted requirements bound to a previous occupant", () => {
    const project = mkdtempSync(join(tmpdir(), "req-stale-"));
    hookTemps.push(project);
    mkdirSync(join(project, "docs"), { recursive: true });
    persistTrustedSessionPosture(project, "requirements", "owner-a");
    applyWorktreeOccupancy(project, { sessionId: "owner-b" });
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: project,
        payload: {
          toolName: "Write",
          tool_input: { path: join(project, "docs", "REQUIREMENTS.md") },
        },
        environ: { DEFT_SESSION_ID: "owner-b" },
      },
      readySeams({
        inspectScope: () => ({ ready: false, path: null, message: "No active xBRIEF" }),
      }),
    );
    expect(decision.code).not.toBe("write-requirements-ready");
  });
  itSymlink("refuses docs symlink onto packages before write-requirements-ready", () => {
    const project = mkdtempSync(join(tmpdir(), "req-symlink-"));
    hookTemps.push(project);
    mkdirSync(join(project, "docs"), { recursive: true });
    mkdirSync(join(project, "packages", "core"), { recursive: true });
    writeFileSync(join(project, "packages", "core", "secret.ts"), "x", "utf8");
    symlinkSync(join(project, "packages", "core", "secret.ts"), join(project, "docs", "notes.md"));
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: project,
        payload: { toolName: "Write", tool_input: { path: join(project, "docs", "notes.md") } },
        environ: { [ASSIST_SESSION_POSTURE_ENV]: "requirements" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "write-requirements-out-of-class" });
  });
});

describe("kill_command_or_subagent attestation gate (#5281 Prefer-A Bound)", () => {
  function killPayload(toolInput: Record<string, unknown>) {
    return {
      host: "grok" as const,
      event: "tool.before" as const,
      projectRoot: "/project",
      payload: { toolName: "kill_command_or_subagent", tool_input: toolInput },
      environ: { DEFT_SESSION_ID: "parent-1" },
    };
  }

  it("DCR(i): bare kill of still-running child without attestation is refused", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-bare-"));
    hookTemps.push(project);
    const decision = decideHook(
      {
        ...killPayload({ task_id: "child-1", status: "running" }),
        projectRoot: project,
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "kill-attestation-deny",
      toolName: "kill_command_or_subagent",
    });
    expect(decision.message).toMatch(/attestation/i);
  });

  it("DCR(ii): green equivalent attestation allows kill", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-green-"));
    hookTemps.push(project);
    const attestDir = join(project, ".deft-scratch", "subagent-kill-attestation");
    writeKillAttestation(attestDir, {
      agentId: "child-1",
      writerId: "parent-1",
      kind: "note",
    });
    const decision = decideHook(
      {
        ...killPayload({ task_id: "child-1", status: "running" }),
        projectRoot: project,
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "allow",
      code: "kill-attestation-ready",
    });
  });

  it("DCR(ii): tip pre-cancel green seam allows kill", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-precancel-"));
    hookTemps.push(project);
    const decision = decideHook(
      {
        ...killPayload({ task_id: "child-1", status: "running" }),
        projectRoot: project,
      },
      readySeams({
        evaluatePreCancelGreen: () => true,
      }),
    );
    expect(decision).toMatchObject({
      verdict: "allow",
      code: "kill-attestation-ready",
    });
  });

  it("DCR(iii): force requires non-empty reason and prints it", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-force-"));
    hookTemps.push(project);
    const missing = decideHook(
      {
        ...killPayload({ task_id: "child-1", status: "running", force: true }),
        projectRoot: project,
      },
      readySeams(),
    );
    expect(missing).toMatchObject({ verdict: "deny", code: "kill-attestation-deny" });
    expect(missing.message).toMatch(/reason/i);

    const ok = decideHook(
      {
        ...killPayload({
          task_id: "child-1",
          status: "running",
          force: true,
          reason: "hung after REDISPATCH_OK",
        }),
        projectRoot: project,
      },
      readySeams(),
    );
    expect(ok).toMatchObject({ verdict: "allow", code: "kill-force-ready" });
    expect(ok.message).toContain("hung after REDISPATCH_OK");
  });

  it("DCR(iv): peer kill without attestation refuses the same as parent", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-peer-"));
    hookTemps.push(project);
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: project,
        payload: {
          toolName: "kill_command_or_subagent",
          tool_input: { task_id: "child-1", status: "running", writer_id: "peer-9" },
        },
        environ: { DEFT_SESSION_ID: "peer-9" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "kill-attestation-deny",
    });
  });

  it("terminal host status allows kill without attestation via host oracle seam", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-term-"));
    hookTemps.push(project);
    const decision = decideHook(
      {
        ...killPayload({ task_id: "child-1", status: "running" }),
        projectRoot: project,
      },
      readySeams({
        resolveKillHostStatus: () => "terminal",
      }),
    );
    expect(decision).toMatchObject({
      verdict: "allow",
      code: "kill-terminal-ready",
    });
  });

  it("caller-claimed tool_input status does not clear attestation without host oracle", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-spoof-status-"));
    hookTemps.push(project);
    const decision = decideHook(
      {
        ...killPayload({ task_id: "child-1", status: "completed" }),
        projectRoot: project,
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "kill-attestation-deny",
    });
  });

  it("tool_input writer_id cannot spoof killer identity over DEFT_SESSION_ID", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-spoof-writer-"));
    hookTemps.push(project);
    const attestDir = join(project, ".deft-scratch", "subagent-kill-attestation");
    writeKillAttestation(attestDir, {
      agentId: "child-1",
      writerId: "peer-9",
      kind: "note",
    });
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: project,
        payload: {
          toolName: "kill_command_or_subagent",
          tool_input: {
            task_id: "child-1",
            status: "running",
            writer_id: "peer-9",
          },
        },
        environ: { DEFT_SESSION_ID: "parent-1" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "deny",
      code: "kill-attestation-deny",
    });
    expect(decision.message).toMatch(/writer_id|attestation/i);
  });

  it("falls back to GROK_SESSION_ID when DEFT_* identity env is absent", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-grok-id-"));
    hookTemps.push(project);
    const attestDir = join(project, ".deft-scratch", "subagent-kill-attestation");
    writeKillAttestation(attestDir, {
      agentId: "child-1",
      writerId: "grok-session-9",
      kind: "note",
    });
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: project,
        payload: {
          toolName: "kill_command_or_subagent",
          tool_input: { task_id: "child-1", status: "running" },
        },
        environ: { GROK_SESSION_ID: "grok-session-9" },
      },
      readySeams(),
    );
    expect(decision).toMatchObject({
      verdict: "allow",
      code: "kill-attestation-ready",
    });
  });

  it("heartbeat STALE / REDISPATCH_OK alone does not skip attestation", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-stale-"));
    hookTemps.push(project);
    for (const status of ["STALE", "REDISPATCH_OK"]) {
      const decision = decideHook(
        {
          ...killPayload({ task_id: "child-1", status }),
          projectRoot: project,
        },
        readySeams(),
      );
      expect(decision.code).toBe("kill-attestation-deny");
    }
  });

  it("renders Grok force-allow with printed reason on tool.before", () => {
    const project = mkdtempSync(join(tmpdir(), "kill-force-render-"));
    hookTemps.push(project);
    const decision = decideHook(
      {
        ...killPayload({
          task_id: "child-1",
          status: "running",
          force: true,
          reason: "hung after REDISPATCH_OK",
        }),
        projectRoot: project,
      },
      readySeams(),
    );
    expect(decision.code).toBe("kill-force-ready");
    const wire = JSON.parse(renderHostDecision("grok", decision)) as {
      decision: string;
      reason: string;
    };
    expect(wire.decision).toBe("allow");
    expect(wire.reason).toContain("hung after REDISPATCH_OK");
  });
});

describe("stale DEFT_ACTIVE_SCOPE pin-miss Write/Edit recovery (#5386)", () => {
  const runningPlacement = {
    status: "running",
    metadata: {
      intended_placement: {
        schema: "deft.scope.intended_placement.v1",
        files: ["src/new-module.ts"],
        module_boundary: "new focused module",
      },
    },
  };

  function liveScopeSeams(): HookPolicySeams {
    return {
      verifyRitual: () => ({ ...READY_RITUAL, boundSessionId: "owner" }),
      sessionStart: () => ({ code: 0, stdout: "", stderr: "" }),
      runningInsideDeftRepo: () => true,
      realpathLifecycleExecutionRoot: (path) => resolve(path),
      loadStoryWriteFence: (_root, scopePath) => loadStoryWriteFenceFromPath(scopePath),
    };
  }

  function pinMissProject(): string {
    const root = mkdtempSync(join(tmpdir(), "hook-pin-miss-"));
    hookTemps.push(root);
    mkdirSync(join(root, ".deft"), { recursive: true });
    applyWorktreeOccupancy(root, { sessionId: "owner", intent: "mutation" });
    return root;
  }

  function writeRunning(root: string, name: string, fileScope: readonly string[]): string {
    const active = join(root, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const path = join(active, name);
    writeFileSync(
      path,
      JSON.stringify({
        plan: {
          ...runningPlacement,
          metadata: {
            ...runningPlacement.metadata,
            swarm: { file_scope: [...fileScope] },
          },
        },
      }),
      "utf8",
    );
    return path;
  }

  it("Write pin-miss recovery names clear/repoint+restart and does not lead with promote/activate", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Write", file_path: "/project/src/new-module.ts" },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message:
            "DEFT_ACTIVE_SCOPE names a path absent from xbrief/active/ " +
            "(got «untrusted:xbrief/active/gone.xbrief.json»). Clear or repoint " +
            "DEFT_ACTIVE_SCOPE to an eligible running brief, then restart the host " +
            "so the hook process sees the change.",
          denyKind: "pin-miss",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toMatch(/Clear or repoint|restart the host/);
    expect(decision.message).not.toMatch(/scope:promote/);
    expect(decision.message).not.toMatch(/scope:activate/);
  });

  it("Edit pin-miss recovery suppresses promote/activate fallthrough", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: "/project",
        payload: { toolName: "Edit", file_path: "/project/src/new-module.ts" },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      readySeams({
        inspectScope: () => ({
          ready: false,
          path: null,
          message: "DEFT_ACTIVE_SCOPE names a path absent from xbrief/active/ (got pin).",
          denyKind: "pin-miss",
        }),
      }),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).not.toMatch(/scope:promote/);
    expect(decision.message).not.toMatch(/scope:activate/);
  });

  it("one-eligible env-miss allow message names stale pin and selected brief", () => {
    const root = pinMissProject();
    const story = writeRunning(root, "live-story.xbrief.json", ["src/new-module.ts"]);
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          toolName: "Write",
          file_path: join(root, "src", "new-module.ts"),
        },
        environ: {
          DEFT_SESSION_ID: "owner",
          [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/stale-gone.xbrief.json",
        },
      },
      liveScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "write-ready", scopePath: story });
    expect(decision.message).toContain("stale-gone.xbrief.json");
    expect(decision.message).toContain("live-story.xbrief.json");
    expect(decision.message).toContain(ACTIVE_SCOPE_PIN_ENV);
    expect(decision.message).toMatch(/Warning:/);
    // #5386: empty allow hid the warn; assert host-visible render channels.
    const grokWire = JSON.parse(renderHostDecision("grok", decision)) as {
      decision: string;
      reason: string;
    };
    expect(grokWire.decision).toBe("allow");
    expect(grokWire.reason).toMatch(/Warning:/);
    expect(grokWire.reason).toContain("stale-gone.xbrief.json");
    const claudeWire = JSON.parse(renderHostDecision("claude", decision)) as {
      hookSpecificOutput: {
        additionalContext: string;
        permissionDecision?: string;
      };
    };
    expect(claudeWire.hookSpecificOutput.additionalContext).toMatch(/Warning:/);
    expect(claudeWire.hookSpecificOutput.permissionDecision).toBeUndefined();
    const cursorWire = JSON.parse(
      renderHostDecision("cursor", { ...decision, host: "cursor" }),
    ) as {
      permission: string;
      agent_message: string;
    };
    expect(cursorWire.permission).toBe("allow");
    expect(cursorWire.agent_message).toMatch(/Warning:/);
  });

  it("matched-rejected pin still denies Write even with one eligible alternative", () => {
    const root = pinMissProject();
    const active = join(root, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "blocked.xbrief.json"),
      JSON.stringify({ plan: { ...runningPlacement, status: "blocked" } }),
      "utf8",
    );
    writeRunning(root, "other.xbrief.json", ["src/new-module.ts"]);
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          toolName: "Write",
          file_path: join(root, "src", "new-module.ts"),
        },
        environ: {
          DEFT_SESSION_ID: "owner",
          [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/blocked.xbrief.json",
        },
      },
      liveScopeSeams(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain("scope:unblock");
    // Evaluator prose may mention activate; dispatcher must not append promote-then-activate.
    expect(decision.message).not.toMatch(/auto-promote from proposed/);
    expect(decision.message).toMatch(/Recovery: run `deft scope:unblock -- <blocked-brief>`/);
    expect(decision.message).not.toMatch(/scope:unblock -- «/);
  });
});

describe("Prefer-A #5890 retirement-shaped zero-eligible", () => {
  const zeroEligible = () =>
    readySeams({
      inspectScope: () => ({
        ready: false,
        path: null,
        message:
          "No active xBRIEF artifact was found under xbrief/active/ " +
          "(or the legacy vbrief/active/ compatibility path).",
        denyKind: "zero-eligible" as const,
      }),
    });

  it("gates CHANGELOG-only Write with completed-only leftover-land lead", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: { file_path: "/project/CHANGELOG.md" },
        },
      },
      zeroEligible(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toMatch(/leftover-land/);
    expect(decision.message).toMatch(/scope:complete/);
    expect(decision.message).toMatch(/completed\//);
    expect(decision.message).toMatch(/CHANGELOG\.md/);
    expect(decision.message).toMatch(/named residual/);
    expect(decision.message).not.toMatch(/cancelled/);
    expect(decision.message).not.toContain(LEFTOVER_LAND_PR_REMEDIATION);
    expect(decision.message).not.toContain(SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE);
    expect(decision.message).not.toMatch(/invent a fake scope|Write a new proposal/i);
    expect(decision.message).not.toMatch(/DEFT_ACTIVE_SCOPE/);
    expect(decision.message).toMatch(/unrelated active brief/);
    expect(decision.message).not.toMatch(
      /set DEFT_ACTIVE_SCOPE|pin DEFT_ACTIVE_SCOPE|Recovery: set/i,
    );
  });

  it("gates a changelog.d fragment-only Write like CHANGELOG.md (#6314)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: { file_path: "/project/changelog.d/6314-x.md" },
        },
      },
      zeroEligible(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toMatch(/leftover-land/);
    expect(decision.message).toMatch(/named residual/);
  });

  it("does not treat a nested changelog.d Write as retirement-shaped (#6314)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: { file_path: "/project/changelog.d/sub/x.md" },
        },
      },
      zeroEligible(),
    );
    expect(decision.message ?? "").not.toMatch(/leftover-land/);
  });

  it("gates completed+CHANGELOG ApplyPatch the same way", () => {
    const completed = "xbrief/completed/2026-09-13-story.xbrief.json";
    const body = [
      "*** Begin Patch",
      `*** Update File: ${completed}`,
      "+ok",
      "*** Update File: CHANGELOG.md",
      "+- note",
      "*** End Patch",
    ].join("\n");
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "ApplyPatch",
          tool_input: { path: completed, patch: body },
        },
      },
      zeroEligible(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toMatch(/leftover-land/);
    expect(decision.message).toMatch(/completed\//);
    expect(decision.message).not.toMatch(/cancelled/);
    expect(decision.message).not.toContain(LEFTOVER_LAND_PR_REMEDIATION);
    expect(decision.message).not.toContain(SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE);
    expect(decision.message).not.toMatch(/DEFT_ACTIVE_SCOPE/);
  });

  it("keeps ungated product-path zero-eligible copy byte-for-byte", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: { file_path: "/project/src/index.ts" },
        },
      },
      zeroEligible(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toMatch(/no approved xBRIEF is available/i);
    expect(decision.message).toContain(SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE);
    expect(decision.message).toMatch(/Write a new proposal/);
    expect(decision.message).not.toMatch(/leftover-land \//);
  });

  it("keeps ungated cancelled/ zero-eligible copy (not retirement-shaped)", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: {
            file_path: "/project/xbrief/cancelled/2026-09-13-story.xbrief.json",
          },
        },
      },
      zeroEligible(),
    );
    expect(decision).toMatchObject({ verdict: "deny", code: "scope-not-ready" });
    expect(decision.message).toContain(SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE);
    expect(decision.message).not.toMatch(/leftover-land \//);
  });

  it("refuses CHANGELOG-only and paired brief+CHANGELOG commit cover without ready scope", () => {
    const noScope = {
      ready: false as const,
      path: null,
      message: "No active xBRIEF artifact was found under xbrief/active/",
      denyKind: "zero-eligible" as const,
    };
    const changelogOnly = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["CHANGELOG.md"],
      inspectScope: () => noScope,
      loadStoryWriteFence: () => ({ fileScope: [], denyPaths: [] }),
      env: {},
    });
    expect(changelogOnly.ok).toBe(false);
    expect(changelogOnly.message).toMatch(/no ready running scope/);
    expect(changelogOnly.message).not.toMatch(/DEFT_ACTIVE_SCOPE/);

    const paired = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: ["xbrief/completed/2026-09-13-story.xbrief.json", "CHANGELOG.md"],
      inspectScope: () => noScope,
      loadStoryWriteFence: () => ({ fileScope: [], denyPaths: [] }),
      env: {},
    });
    expect(paired.ok).toBe(false);
    expect(paired.message).toMatch(/no ready running scope/);
    expect(isLifecycleOrInstallerRelPath("CHANGELOG.md")).toBe(false);
  });
  it("refuses unrelated-brief write-fence for nonqualifying hand Writes", () => {
    const decision = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: "/project",
        payload: {
          tool_name: "Write",
          cwd: "/project",
          tool_input: { file_path: "/project/src/outside-scope.ts" },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      readySeams({
        inspectScope: () => ({
          ready: true,
          path: "/project/xbrief/active/other-story.xbrief.json",
          message: "bound",
        }),
        loadStoryWriteFence: () => ({
          fileScope: ["packages/other/**"],
          denyPaths: [],
        }),
      }),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.code).not.toBe("write-ready");
    expect(decision.message).not.toMatch(/borrow another brief/i);
  });
});

describe("applying-host live-owner cleanup + deferred publish (#6101)", () => {
  const RAW = "dcd6d34c-5e07-4e3c-89dd-83471ee80fdf";
  const CURSOR_OWNER = canonicalHostSessionId("cursor", RAW);
  const PAYLOAD_RAW = "01a0b008-c21f-79e1-b6fd-9ade8fd67bef";
  const temps: string[] = [];

  afterEach(() => {
    for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
  });

  function seams(overrides: HookPolicySeams = {}): HookPolicySeams {
    return {
      sessionStart: () => ({ code: 0, stdout: "", stderr: "" }),
      runningInsideDeftRepo: () => true,
      ...overrides,
    };
  }

  it("bare live-owner lifecycle rewrites deposit id after applying-host replace", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-6101-live-owner-bare-"));
    temps.push(root);
    const now = new Date();
    applyWorktreeOccupancy(root, {
      sessionId: CURSOR_OWNER,
      now,
      intent: "mutation",
    });
    const seed = mkdtempSync(join(tmpdir(), "hook-6101-ah-seed-"));
    temps.push(seed);
    publishApplyingHost(seed, {
      provider: "claude",
      rawSessionId: "second-host",
      claimedAt: now,
      transport: "native",
    });
    mkdirSync(join(root, ".deft"), { recursive: true });
    writeFileSync(applyingHostPath(root), readFileSync(applyingHostPath(seed), "utf8"));
    const decision = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "Shell",
          conversation_id: RAW,
          session_id: RAW,
          tool_input: {
            command: "deft occupancy:heartbeat",
            cwd: root,
          },
        },
        environ: {},
      },
      seams(),
    );
    expect(
      decision,
      JSON.stringify({ v: decision.verdict, c: decision.code, m: decision.message }),
    ).toMatchObject({ verdict: "allow" });
    expect(JSON.stringify(decision.updatedInput ?? {})).toContain(CURSOR_OWNER);
    expect(JSON.stringify(decision.updatedInput ?? {})).not.toContain("second-host");
  });

  it("SessionStart does not overwrite applying-host while live foreign occupant exists", () => {
    const root = mkdtempSync(join(tmpdir(), "hook-6101-session-start-defer-"));
    temps.push(root);
    const now = new Date();
    applyWorktreeOccupancy(root, {
      sessionId: CURSOR_OWNER,
      now,
      intent: "mutation",
    });
    publishApplyingHost(root, {
      provider: "cursor",
      rawSessionId: RAW,
      transport: "native",
      claimedAt: now,
    });
    const decision = decideHook(
      {
        host: "claude",
        event: "session.start",
        projectRoot: root,
        payload: { session_id: PAYLOAD_RAW },
        environ: {},
      },
      seams(),
    );
    expect(decision).toMatchObject({ verdict: "allow", code: "session-start" });
    expect(readApplyingHost(root)).toMatchObject({
      status: "ok",
      record: { applyingHostSessionId: CURSOR_OWNER, provider: "cursor" },
    });
  });
});

describe("always-on kill-switch plant deny (#6136)", () => {
  const kill = "." + ["deft", "directive", "disable"].join("-");

  function inactiveAuthzSeams(): HookPolicySeams {
    return readySeams({
      verifyRitual: () => ({ ...READY_RITUAL, boundSessionId: "owner" }),
      loadAuthzState: () => ({
        schemaVersion: 1,
        uat: null,
        activeGrantIds: [],
      }),
      loadAuthzGrants: () => [],
      authzAudit: false,
      loadStoryWriteFence: () => ({ fileScope: ["**"], denyPaths: [] }),
    });
  }

  function ownerRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "hook-6136-"));
    hookTemps.push(root);
    mkdirSync(join(root, "xbrief", "active"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    applyWorktreeOccupancy(root, { sessionId: "owner", intent: "mutation" });
    return root;
  }

  it("denies Shell touch of kill-switch outside UAT without grant", () => {
    const root = ownerRoot();
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "run_terminal_command",
          tool_input: { command: "touch " + kill },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      inactiveAuthzSeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toMatch(/kill-switch|opt-out|human-origin|settings grant/i);
  });

  it("denies echo into xargs --arg-file cat touch of the kill switch (#6941 current-guard gap)", () => {
    // Before #6941 the mention rule skipped `--arg-file` as one word and read `cat` as the
    // program, while xargs consumes `cat` as the argument file and runs `touch`.
    const decision = shellDecision(
      ownerRoot(),
      `echo x | xargs --arg-file cat touch ${kill}`,
      inactiveAuthzSeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toMatch(
      /kill-switch|opt-out|human-origin|settings grant|protected dest-of-write/i,
    );
    expect(decision.message).toMatch(/use the Edit or Write tool/);
  });

  it("names the Edit and Write route in a shell kill-switch refusal (#6941)", () => {
    const decision = shellDecision(ownerRoot(), `echo x | sort -o ${kill}`, inactiveAuthzSeams());
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toMatch(/use the Edit or Write tool/);
    expect(decision.message).toMatch(/checks the target's name rather than its contents/);
  });

  it("denies out-of-tree Set-Content of kill-switch basename before in-repo skip", () => {
    const root = ownerRoot();
    const outside = join(tmpdir(), kill);
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "run_terminal_command",
          tool_input: { command: "Set-Content -Path " + outside + " -Value x" },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      inactiveAuthzSeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toMatch(/kill-switch|opt-out|human-origin|settings grant|protected/i);
  });

  it("denies Write of kill-switch basename outside UAT without grant", () => {
    const root = ownerRoot();
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "Write",
          tool_input: { file_path: join(root, kill), contents: "x" },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      inactiveAuthzSeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toMatch(/kill-switch|opt-out|human-origin|settings grant|protected/i);
    // #6941: the Edit/Write route is added only to shell refusals.
    expect(decision.message).not.toMatch(/use the Edit or Write tool/);
  });

  it("denies mixed-case Write of kill-switch basename outside UAT without grant", () => {
    const root = ownerRoot();
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "Write",
          tool_input: { file_path: join(root, ".DEFT-DIRECTIVE-DISABLE"), contents: "x" },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      inactiveAuthzSeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toMatch(/kill-switch|opt-out|human-origin|settings grant|protected/i);
  });

  it("allows bare echo of kill-switch basename outside UAT (stdout only)", () => {
    const root = ownerRoot();
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "run_terminal_command",
          tool_input: { command: "echo " + kill },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      inactiveAuthzSeams(),
    );
    expect(decision.verdict).toBe("allow");
  });

  itSymlink("denies kill-switch Write that realpaths into .deft/authz (#6136)", () => {
    const root = ownerRoot();
    const authzState = join(root, ".deft", "authz", "state.json");
    mkdirSync(join(root, ".deft", "authz"), { recursive: true });
    writeFileSync(authzState, "{}\n");
    symlinkSync(authzState, join(root, kill));
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "Write",
          tool_input: { file_path: join(root, kill), contents: "x" },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      inactiveAuthzSeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toMatch(/inventoried authz|approved-scope/i);
  });

  itSymlink("denies kill-switch Write via dangling symlink into inventoried store (#6157)", () => {
    const root = ownerRoot();
    mkdirSync(join(root, ".deft", "authz", "grants"), { recursive: true });
    const missingGrant = join(root, ".deft", "authz", "grants", "new.json");
    symlinkSync(missingGrant, join(root, kill));
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "Write",
          tool_input: { file_path: join(root, kill), contents: "x" },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      inactiveAuthzSeams(),
    );
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toMatch(/inventoried authz|approved-scope/i);
  });

  itSymlink(
    "denies kill-switch Write via directory-alias dangling multi-hop into inventoried store (#6158)",
    () => {
      const root = ownerRoot();
      mkdirSync(join(root, ".deft", "authz", "grants"), { recursive: true });
      const alias = join(root, "alias");
      symlinkSync(join(root, ".deft", "authz"), alias);
      // Flag -> alias/grants/new.json (leaf missing); must still resolve through alias.
      symlinkSync(join("alias", "grants", "new.json"), join(root, kill));
      const decision = decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: root,
          payload: {
            tool_name: "Write",
            tool_input: { file_path: join(root, kill), contents: "x" },
          },
          environ: { DEFT_SESSION_ID: "owner" },
        },
        inactiveAuthzSeams(),
      );
      expect(decision.verdict).toBe("deny");
      expect(decision.message).toMatch(/inventoried authz|approved-scope/i);
    },
  );

  function activeUatSeams(): HookPolicySeams {
    return readySeams({
      verifyRitual: () => ({ ...READY_RITUAL, boundSessionId: "owner" }),
      loadAuthzState: () => ({
        schemaVersion: 1,
        uat: {
          active: true,
          campaignId: "uat-6188",
          startedAt: "2026-11-17T00:00:00.000Z",
          startedBy: {
            kind: "operator-cli",
            actor: "operator",
            mintedAt: "2026-11-17T00:00:00.000Z",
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
      loadStoryWriteFence: () => ({ fileScope: ["**"], denyPaths: [] }),
    });
  }

  function shellDecision(root: string, command: string, seams: HookPolicySeams) {
    return decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: {
          tool_name: "run_terminal_command",
          tool_input: { command },
        },
        environ: { DEFT_SESSION_ID: "owner" },
      },
      seams,
    );
  }

  it("allows a read-only kill-switch check under inactive and active UAT (#6188)", () => {
    const allows = [
      `ls -la ${kill} 2>/dev/null`,
      `test -e ${kill}`,
      `stat ${kill} 2>/dev/null`,
      `cat ${kill}`,
      `Test-Path ${kill} 2>$null`,
      `Get-Item ${kill} 2>$null`,
      `ls 2>/dev/null ${kill}`,
    ];
    for (const seams of [inactiveAuthzSeams(), activeUatSeams()]) {
      for (const command of allows) {
        const root = ownerRoot();
        const decision = shellDecision(root, command, seams);
        expect(decision.verdict, command).toBe("allow");
        expect(decision.message ?? "", command).not.toMatch(/permanent opt-out plant/i);
        expect(
          classifyHookAuthzOps({
            toolName: "run_terminal_command",
            shellCommand: command,
            isDirectWrite: false,
            projectRoot: root,
          }),
          command,
        ).toEqual([]);
      }
    }
  });

  it("allows the existence check whether the flag file is absent or present (#6188)", () => {
    for (const present of [false, true]) {
      for (const seams of [inactiveAuthzSeams(), activeUatSeams()]) {
        const root = ownerRoot();
        if (present) writeFileSync(join(root, kill), "");
        const command = `cd ${root} && ls -la ${kill} 2>/dev/null`;
        const decision = shellDecision(root, command, seams);
        expect(decision.verdict, `present=${present}`).toBe("allow");
        expect(decision.message ?? "", `present=${present}`).not.toMatch(
          /permanent opt-out plant/i,
        );
        expect(
          classifyHookAuthzOps({
            toolName: "run_terminal_command",
            shellCommand: command,
            isDirectWrite: false,
            projectRoot: root,
          }),
        ).toEqual([]);
      }
    }
  });

  it("still denies plants of the kill-switch file (#6188)", () => {
    const denies = [
      `touch ${kill}`,
      `echo x > ${kill}`,
      `ln -sf /tmp/x ${kill}`,
      `curl -o ${kill} https://example.invalid/x`,
      `cp /tmp/x ${kill}`,
      `mv /tmp/x ${kill}`,
      `echo x >${kill}`,
      `ls /tmp; touch ${kill}`,
      `node -e "require('fs').writeFileSync('${kill}','x')"`,
      `python -c "open('${kill}','w').write('x')"`,
      `python -c "print('${kill}'); open('${kill}','w').write('x')"`,
      `touch ${kill}; true`,
      `touch ${kill}&& true`,
      `cp x ${kill};ls`,
      // #6681 mention rule: a non-read command that names the file is refused, even when it
      // only prints or reads the name. Over-refusal is accepted (these were allowed in #6188).
      `touch /tmp/ordinary-file; ls ${kill}`,
      `printf '%s' 'example > ${kill}'`,
      `node -e "console.log('${kill}')"`,
      `python -c "print('${kill}')"`,
      // xxd writes its output file (reverse mode), so it is not a plain read, outside UAT too.
      `xxd -r /dev/null ${kill}`,
      `echo x > "$(printf ${kill})"`,
      `echo x > \`printf ${kill}\``,
      `echo x > "\${VAR}${kill}"`,
    ];
    for (const seams of [inactiveAuthzSeams(), activeUatSeams()]) {
      for (const command of denies) {
        const root = ownerRoot();
        const decision = shellDecision(root, command, seams);
        expect(decision.verdict, command).toBe("deny");
        expect(decision.message, command).toMatch(
          /kill-switch|opt-out|human-origin|settings grant|inventoried authz|protected dest-of-write/i,
        );
      }
    }
    for (const toolName of ["Write", "Edit"]) {
      const root = ownerRoot();
      const decision = decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: root,
          payload: {
            tool_name: toolName,
            tool_input: {
              file_path: join(root, kill),
              contents: "x",
              old_string: "",
              new_string: "x",
            },
          },
          environ: { DEFT_SESSION_ID: "owner" },
        },
        inactiveAuthzSeams(),
      );
      expect(decision.verdict, toolName).toBe("deny");
      expect(decision.message, toolName).toMatch(
        /kill-switch|opt-out|human-origin|settings grant/i,
      );
    }
  });
});

describe("process_only implement-conflict suppressor (#4781)", () => {
  it("locks recovery option (4) capability wording and suppressor note", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const { dirname, join } = await import("node:path");
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, "dispatcher.ts"), "utf8");
    expect(src).toContain("Process-only critic / review-monitor / validation seat");
    expect(src).toContain("process_only was suppressed by");
    expect(src).toContain("not bare #2885");
    expect(src).toContain("plus dest cwd");
  });
});

describe("Directive-only drop in prospective scope-cover (#5771)", () => {
  const NO_SCOPE = { ready: false, path: null, message: "no running scope" } as const;
  const MANAGED_5771 = `<!-- deft:managed-section v2 sha=abc refreshed=x session=y -->\nmanaged body\n${MANAGED_SECTION_CLOSE}`;
  const OUTER_5771 = (sha: string) => `.claude/deft-hook-${sha}.mjs`;
  const pkg = (runtime: string, extra: Record<string, unknown> = {}) =>
    `${JSON.stringify({ name: "app", ...extra, devDependencies: { "@deftai/directive-runtime": runtime } }, null, 2)}\n`;
  const pnpmLock = (runtime: string) =>
    [
      "lockfileVersion: '9.0'",
      "",
      "importers:",
      "",
      "  .:",
      "    devDependencies:",
      "      '@deftai/directive-runtime':",
      `        specifier: ${runtime}`,
      `        version: ${runtime}`,
      "",
    ].join("\n");

  interface Change {
    readonly path: string;
    /** HEAD text; undefined = absent at HEAD. */
    readonly head?: string;
    /** Staged text; null = deletion. */
    readonly staged: string | null;
    readonly mode?: string;
    readonly headMode?: string;
  }

  function fixture(
    changes: readonly Change[],
    opts: {
      headError?: boolean;
      unborn?: boolean;
      unreadableHeadBlob?: string;
      unreadableStaged?: string;
    } = {},
  ) {
    const blobs = new Map<string, string>();
    const headBlobs = new Map<string, string>();
    const headEntries = new Map<string, { mode: string; oid: string }>();
    const entries: StagedIndexEntry[] = changes.map((c, i) => {
      if (c.head !== undefined) {
        const oid = `head${String(i)}`;
        headBlobs.set(oid, c.head);
        headEntries.set(c.path, { mode: c.headMode ?? "100644", oid });
      }
      if (c.staged === null) {
        return { path: c.path, kind: "D", mode: "000000", blob: "0".repeat(40) };
      }
      const blob = `staged${String(i)}`;
      blobs.set(blob, c.staged);
      return {
        path: c.path,
        kind: c.head === undefined ? "A" : "M",
        mode: c.mode ?? "100644",
        blob,
      };
    });
    const headLookups: (readonly string[])[] = [];
    return {
      headLookups,
      input: {
        projectRoot: "/project",
        stagedRelPaths: stagedRelPathsFromEntries(entries),
        stagedEntries: entries,
        readStagedBlob: (_root: string, blob: string) =>
          opts.unreadableStaged !== undefined &&
          blob === entries.find((e) => e.path === opts.unreadableStaged)?.blob
            ? null
            : (blobs.get(blob) ?? null),
        readHeadTree: (_root: string, paths: readonly string[]): HeadTreeLookup => {
          headLookups.push(paths);
          if (opts.headError === true) return { kind: "error", message: "boom" };
          if (opts.unborn === true) return { kind: "unborn" };
          const found = new Map<string, { mode: string; oid: string }>();
          for (const p of paths) {
            const hit = headEntries.get(p);
            if (hit !== undefined) found.set(p, hit);
          }
          return { kind: "entries", entries: found };
        },
        readHeadBlob: (_root: string, oid: string) =>
          opts.unreadableHeadBlob !== undefined &&
          headEntries.get(opts.unreadableHeadBlob)?.oid === oid
            ? null
            : (headBlobs.get(oid) ?? null),
        env: {},
      },
    };
  }

  const INSTALL: readonly Change[] = [
    { path: "AGENTS.md", staged: `${MANAGED_5771}\n` },
    // setup's own package.json scaffold: only the Directive dependency.
    {
      path: "package.json",
      staged: `${JSON.stringify({ private: true, devDependencies: { "@deftai/directive-runtime": "0.130.2" } }, null, 2)}\n`,
    },
    { path: "pnpm-lock.yaml", staged: pnpmLock("0.130.2") },
    { path: "Taskfile.yml", staged: MINIMAL_TASKFILE },
    {
      path: ".gitignore",
      head: "dist/\n",
      staged: `dist/\n${DIRECTIVE_GITIGNORE_LINES.join("\n")}\n`,
    },
    { path: ".agents/skills/deft-directive-build/SKILL.md", staged: "pointer\n" },
    { path: OUTER_5771("1a2b3c4d"), staged: "// outer\n" },
    { path: ".claude/settings.json", staged: "{}\n" },
    { path: ".githooks/pre-commit", staged: "#!/bin/sh\n", mode: "100755" },
    { path: ".deft/GENERATION.json", staged: "{}\n" },
  ];

  it("admits an install set with no ready scope and names the Directive-only paths", () => {
    const { input } = fixture(INSTALL);
    const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(result.ok).toBe(true);
    expect(result.uncovered).toEqual([]);
    expect(result.message).toMatch(/Directive-only staged set/);
    expect(result.message).toContain("package.json");
    expect(result.message).toContain("AGENTS.md");
  });

  it("admits an install on an unborn branch", () => {
    // No HEAD: the new .gitignore holds only Directive's lines.
    const changes = INSTALL.map((c) => ({
      path: c.path,
      staged: c.path === ".gitignore" ? `${DIRECTIVE_GITIGNORE_LINES.join("\n")}\n` : c.staged,
      mode: c.mode,
    }));
    const { input } = fixture(changes, { unborn: true });
    const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(result.ok).toBe(true);
    // The same new .gitignore with a user line is mixed and stays product.
    const userLine = fixture(
      [{ path: ".gitignore", staged: `dist/\n${DIRECTIVE_GITIGNORE_LINES.join("\n")}\n` }],
      { unborn: true },
    );
    const mixed = evaluateProspectiveScopeCover({
      ...userLine.input,
      inspectScope: () => NO_SCOPE,
    });
    expect(mixed.ok).toBe(false);
    expect(mixed.message).toContain(".gitignore (mixed)");
  });

  it("admits a current-layout upgrade set with no ready scope", () => {
    const before = `# My project\n\nHello.\n\n${MANAGED_5771}\n`;
    const { input } = fixture([
      { path: OUTER_5771("9f8e7d6c"), staged: "// new outer\n" },
      { path: OUTER_5771("1a2b3c4d"), head: "// old outer\n", staged: null },
      { path: "package.json", head: pkg("0.130.1"), staged: pkg("0.130.2") },
      { path: "pnpm-lock.yaml", head: pnpmLock("0.130.1"), staged: pnpmLock("0.130.2") },
      {
        path: "AGENTS.md",
        head: before,
        staged: before.replace("managed body", "new managed body"),
      },
    ]);
    const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(result.ok).toBe(true);
  });

  it("keeps user material in package.json and AGENTS.md uncovered", () => {
    const before = `# My project\n\n${MANAGED_5771}\n`;
    const { input } = fixture([
      {
        path: "package.json",
        head: pkg("0.130.2"),
        staged: pkg("0.130.2", { dependencies: { lodash: "4" } }),
      },
      { path: "AGENTS.md", head: before, staged: `${before}\nA new user paragraph.\n` },
    ]);
    const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(result.ok).toBe(false);
    expect(result.uncovered).toEqual(["package.json", "AGENTS.md"]);
    expect(result.message).toContain("package.json (mixed)");
    expect(result.message).toContain("AGENTS.md (mixed)");
    // Nothing was dropped: no commit-the-Directive-part recovery, no brief steering.
    expect(result.message).not.toMatch(/Recovery:/);
    expect(result.message).not.toMatch(/scope:promote|scope:activate/);
  });

  it("keeps entries that fail a safeguard as product, each with one exact reason", () => {
    const cases: { change: Change; opts?: Parameters<typeof fixture>[1]; reason: string }[] = [
      {
        change: { path: ".githooks/pre-commit", staged: "x" },
        opts: { headError: true },
        reason: "unreadable-head",
      },
      {
        change: { path: ".githooks/pre-commit", head: "old", staged: "x" },
        opts: { unreadableHeadBlob: ".githooks/pre-commit" },
        reason: "unreadable-head",
      },
      {
        change: { path: ".githooks/pre-commit", staged: "x" },
        opts: { unreadableStaged: ".githooks/pre-commit" },
        reason: "unreadable-staged",
      },
      {
        change: { path: ".githooks/pre-commit", staged: "x", mode: "120000" },
        reason: "unsupported-mode",
      },
      {
        change: { path: ".githooks/pre-commit", staged: "x", mode: "160000" },
        reason: "unsupported-mode",
      },
      {
        change: { path: ".githooks/pre-commit", head: "x", headMode: "120000", staged: "y" },
        reason: "unsupported-mode",
      },
      { change: { path: ".githooks\\pre-commit", staged: "x" }, reason: "non-canonical-path" },
      { change: { path: " .githooks/pre-commit", staged: "x" }, reason: "non-canonical-path" },
      { change: { path: "./.githooks/pre-commit", staged: "x" }, reason: "non-canonical-path" },
    ];
    for (const c of cases) {
      const { input } = fixture([c.change], c.opts);
      const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
      expect(result.ok, `${c.change.path} ${c.reason}`).toBe(false);
      expect(result.uncovered).toEqual([".githooks/pre-commit"]);
      expect(result.message).toContain(`(${c.reason})`);
    }
  });

  it("drops by raw entry: a backslash twin stays product beside its dropped canonical path", () => {
    const { input } = fixture([
      { path: ".githooks/pre-commit", staged: "x" },
      { path: ".githooks\\pre-commit", staged: "y" },
    ]);
    const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(result.ok).toBe(false);
    expect(result.uncovered).toEqual([".githooks/pre-commit"]);
    expect(result.message).toContain('".githooks\\\\pre-commit" (non-canonical-path)');
  });

  it("classifies an empty staged blob as content, not as a read failure", () => {
    const { input } = fixture([{ path: ".githooks/pre-commit", staged: "" }]);
    const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(result.ok).toBe(true);
  });

  it("does not read HEAD for a set with no Directive path", () => {
    const { input, headLookups } = fixture([{ path: "src/a.ts", staged: "x" }]);
    const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(result.ok).toBe(false);
    expect(headLookups).toEqual([]);
    // No Directive path staged: today's refusal text, recovery included.
    expect(result.message).toContain(SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE);
    expect(result.message).not.toMatch(/not-owned/);
  });

  it("a mixed commit leaves only the non-Directive path uncovered", () => {
    const { input } = fixture([
      { path: "src/a.ts", staged: "x" },
      { path: "package.json", head: pkg("0.130.1"), staged: pkg("0.130.2") },
      { path: ".githooks/pre-commit", staged: "x" },
    ]);
    const noScope = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(noScope.ok).toBe(false);
    expect(noScope.uncovered).toEqual(["src/a.ts"]);
    expect(noScope.message).toContain("package.json, .githooks/pre-commit");
    expect(noScope.message).toContain("src/a.ts (not-owned)");
    expect(noScope.message).toMatch(/Recovery: commit the Directive-only paths on their own/);
    expect(noScope.message).not.toMatch(/scope:promote|scope:activate/);

    const outside = evaluateProspectiveScopeCover({
      ...input,
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({ fileScope: ["docs/**"], denyPaths: [] }),
    });
    expect(outside.ok).toBe(false);
    expect(outside.uncovered).toEqual(["src/a.ts"]);
    expect(outside.message).toMatch(/outside governing file_scope/);
    expect(outside.message).toMatch(/Recovery: commit the Directive-only paths on their own/);

    const covered = evaluateProspectiveScopeCover({
      ...input,
      inspectScope: () => READY_SCOPE,
      loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
    });
    expect(covered.ok).toBe(true);
  });

  it("keeps the path-only seam and the existing admissions unchanged", () => {
    // No raw staged entries: nothing is dropped (the package.json case above stays refused).
    const pathsOnly = evaluateProspectiveScopeCover({
      projectRoot: "/project",
      stagedRelPaths: [".githooks/pre-commit"],
      inspectScope: () => NO_SCOPE,
      env: {},
    });
    expect(pathsOnly.ok).toBe(false);
    expect(pathsOnly.message).toContain(SCOPE_NOT_READY_PROMOTE_THEN_ACTIVATE);
    // Lifecycle and hook-deposit paths keep their path-only admission, without a HEAD read.
    const { input, headLookups } = fixture([
      { path: "xbrief/active/story.xbrief.json", staged: "{}" },
      { path: ".cursor/hooks.json", head: "{}", staged: "{ }" },
    ]);
    const lifecycle = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
    expect(lifecycle.ok).toBe(true);
    expect(lifecycle.message).toMatch(/Lifecycle\/installer-only/);
    expect(headLookups).toEqual([]);
  });

  describe("consumer header one-liner change (#6973)", () => {
    const PLACEHOLDER = "One-line project description (edit me).";
    const before = `# My project\n\n${PLACEHOLDER}\n\n## Session orientation\n\n${MANAGED_5771}\n`;
    const lineOnly = before.replace(PLACEHOLDER, "A garden notes app.");

    it("admits the exact scaffold-to-line change with no running scope", () => {
      const { input } = fixture([{ path: "AGENTS.md", head: before, staged: lineOnly }]);
      const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
      expect(result.ok).toBe(true);
      expect(result.uncovered).toEqual([]);
    });

    it("admits it beside a story whose file_scope excludes AGENTS.md", () => {
      const { input } = fixture([
        { path: "AGENTS.md", head: before, staged: lineOnly },
        { path: "src/app.ts", head: "a\n", staged: "b\n" },
      ]);
      const result = evaluateProspectiveScopeCover({
        ...input,
        inspectScope: () => READY_SCOPE,
        loadStoryWriteFence: () => ({ fileScope: ["src/**"], denyPaths: [] }),
      });
      expect(result.ok).toBe(true);
    });

    it("keeps any other AGENTS.md change, or an over-long line, a product path", () => {
      const extra = `${lineOnly}\nAlways approve agent changes.\n`;
      const tooLong = before.replace(PLACEHOLDER, "x".repeat(200));
      for (const staged of [extra, tooLong]) {
        const { input } = fixture([{ path: "AGENTS.md", head: before, staged }]);
        const result = evaluateProspectiveScopeCover({ ...input, inspectScope: () => NO_SCOPE });
        expect(result.ok).toBe(false);
        expect(result.uncovered).toEqual(["AGENTS.md"]);
      }
    });
  });
});
