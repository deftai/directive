import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decideHook } from "../hooks/dispatcher.js";
import type { EnvironmentContext } from "../platform/shell-context.js";
import { useCleanHostEnv } from "./__tests__/clean-host-env.js";
import type { GitRunResult } from "./git.js";
import {
  type ApplyOccupancyInput,
  applyWorktreeOccupancy,
  type OccupancyDecision,
  readOccupancy,
  stealOccupancy,
} from "./occupancy.js";
import { persistTrustedSessionPosture, sessionPosturePath } from "./posture.js";
import {
  markRitualStaleAfterCompact,
  newRitualStatePayload,
  readRitualState,
  ritualStep,
  writeRitualState,
} from "./ritual-sentinel.js";
import {
  assessRearmEligibility,
  formatFinalizeOwedReportLine,
  formatSessionStartRecoveryCommand,
  REARM_CEREMONY_TIER,
  REARM_INELIGIBLE_PREFIX,
  REARM_SKIPPED_FAT_PATH_MESSAGE,
  runSessionStart,
  type SessionStartStepTiming,
} from "./session-start.js";
import { inspectSessionRitual } from "./verify-session-ritual.js";

useCleanHostEnv();

const temps: string[] = [];
const environment: EnvironmentContext = {
  hostPlatform: "darwin",
  shell: { name: "zsh", path: "/bin/zsh", kind: "default", source: "SHELL" },
};

afterEach(() => {
  vi.unstubAllEnvs();
  for (const t of temps) rmSync(t, { recursive: true, force: true });
  temps.length = 0;
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "session-rearm-"));
  temps.push(root);
  mkdirSync(join(root, "xbrief"), { recursive: true });
  mkdirSync(join(root, ".deft"), { recursive: true });
  writeFileSync(
    join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
    JSON.stringify({
      xBRIEFInfo: { version: "0.8" },
      plan: { policy: { sessionRitualStalenessHours: 4, hookEnforcement: "strict" } },
    }),
    "utf8",
  );
  return root;
}

function fakeGit(
  root: string,
  options: {
    head?: string;
    worktree?: string;
    ancestorOk?: boolean;
    /** Current branch short name (`symbolic-ref --short HEAD`). */
    branchName?: string;
    /**
     * Tip→ritual reflog path shape for discontinuous continuity (#3884).
     * - rebase: ritual present with a rebase subject (admit)
     * - soft-reset: ritual present but tip subject is reset (fail closed)
     * - amend-after-rebase: amend tip above an earlier rebase (fail closed)
     * - branch-created: new branch at ritual tip then rebase (fail closed)
     * - absent: ritual not on this branch reflog (fail closed)
     */
    reflogPath?: "rebase" | "soft-reset" | "amend-after-rebase" | "branch-created" | "absent";
    /** Shared first parent (amend-shaped). */
    amendShaped?: boolean;
    ritualHead?: string;
  } = {},
): (r: string, args: readonly string[]) => GitRunResult {
  const head = options.head ?? "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  const worktree = options.worktree ?? root;
  const ancestorOk = options.ancestorOk ?? true;
  const ritualHead = options.ritualHead ?? "cccccccccccccccccccccccccccccccccccccccc";
  const branchName = options.branchName ?? "feature";
  const reflogPath = options.reflogPath ?? "absent";
  return (_r, args) => {
    if (args[0] === "rev-parse" && args.includes("HEAD") && !String(args[2] ?? "").includes("^")) {
      return { code: 0, stdout: head, stderr: "" };
    }
    if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
      return { code: 0, stdout: worktree, stderr: "" };
    }
    if (args[0] === "merge-base" && args.includes("--is-ancestor")) {
      return { code: ancestorOk ? 0 : 1, stdout: "", stderr: "" };
    }
    if (args[0] === "symbolic-ref" && args[1] === "--short" && args[2] === "HEAD") {
      return { code: 0, stdout: branchName, stderr: "" };
    }
    if (args[0] === "reflog" && args[1] === "show" && args[2] === branchName) {
      let lines: string;
      if (reflogPath === "rebase") {
        lines = `${head} rebase (finish): refs/heads/${branchName} onto eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n${ritualHead} commit: feat\n`;
      } else if (reflogPath === "soft-reset") {
        lines = `${head} reset: moving to ${head}\n${ritualHead} commit: feat\n`;
      } else if (reflogPath === "amend-after-rebase") {
        lines = `${head} commit (amend): tweak\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa rebase (finish): refs/heads/${branchName} onto eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n${ritualHead} commit: feat\n`;
      } else if (reflogPath === "branch-created") {
        lines =
          `${head} rebase (finish): refs/heads/${branchName} onto eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n` +
          `${ritualHead} branch: Created from refs/heads/other\n`;
      } else {
        lines = `${head} commit: other\nffffffffffffffffffffffffffffffffffffffff commit: prior\n`;
      }
      return { code: 0, stdout: lines, stderr: "" };
    }
    if (args[0] === "rev-parse" && args[1] === "--verify" && typeof args[2] === "string") {
      const target = args[2];
      if (target.endsWith("^")) {
        const base = target.slice(0, -1);
        if (options.amendShaped) {
          return {
            code: 0,
            stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            stderr: "",
          };
        }
        // Distinct parents for ritual vs current ⇒ rebase-shaped.
        if (base === ritualHead) {
          return {
            code: 0,
            stdout: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          stderr: "",
        };
      }
    }
    return { code: 1, stdout: "", stderr: "" };
  };
}

function seedRitual(
  root: string,
  input: {
    head: string;
    worktree?: string;
    startedAt: Date;
    triageOk?: boolean;
    includeVerifyTools?: boolean;
  },
): void {
  const ts = input.startedAt;
  writeRitualState(
    root,
    newRitualStatePayload({
      sessionId: "seed-session",
      gitHead: input.head,
      worktreePath: resolve(input.worktree ?? root),
      startedAt: ts,
      quickSteps: {
        alignment: ritualStep({ ok: true, ts }),
        branch_policy: ritualStep({ ok: true, ts }),
        // #3214: seed tools outcome so re-arm preserves without re-run.
        ...(input.includeVerifyTools === false
          ? {}
          : {
              verify_tools: ritualStep({
                ok: true,
                ts,
                message: "verify:tools seed",
                exitCode: 0,
              }),
            }),
        triage_welcome: ritualStep({
          ok: input.triageOk !== false,
          ts,
          message: "triage welcome seed",
        }),
      },
      gatedSteps: {
        agent_hooks: ritualStep({ ok: true, ts }),
        doctor: ritualStep({ ok: true, ts }),
        cache_fresh: ritualStep({ ok: true, ts }),
      },
    }),
  );
}

describe("session re-arm vs cold ceremony tiers (#2992)", () => {
  it("formatSessionStartRecoveryCommand distinguishes rearm vs cold", () => {
    expect(formatSessionStartRecoveryCommand("rearm")).toContain("session:start --rearm");
    expect(formatSessionStartRecoveryCommand("cold")).toMatch(/session:start$/);
    expect(formatSessionStartRecoveryCommand("cold")).not.toContain("--rearm");
  });

  it("re-arm refreshes ritual without tools/triage/release/tickler", () => {
    // Mint-path: empty env bag so ambient DEFT_SESSION_ID cannot override the
    // minted id (#3877). Do not pin sessionId -- that would silence the mint.
    vi.stubEnv("DEFT_SESSION_ID", "ambient-worker-id");
    const root = tempRoot();
    const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const started = new Date("2026-07-20T12:00:00Z");
    seedRitual(root, { head, startedAt: started });

    let toolsCalls = 0;
    let triageCalls = 0;
    let releaseCalls = 0;
    let ticklerCalls = 0;
    const rearmAt = new Date("2026-07-20T16:30:00Z");
    const result = runSessionStart(root, {
      ceremonyTier: REARM_CEREMONY_TIER,
      compact: false,
      now: rearmAt,
      writeHistory: false,
      // Empty env bag: mint-path proof must not read ambient DEFT_SESSION_ID
      // (#3877) or a host-published session id (#3873). Do not pin sessionId.
      env: {},
      runGit: fakeGit(root, { head }),
      verifyTools: () => {
        toolsCalls += 1;
        return { exitCode: 0 };
      },
      runTriageWelcome: () => {
        triageCalls += 1;
        return { exitCode: 0 };
      },
      probeReleaseAvailability: () => {
        releaseCalls += 1;
        return { lines: ["should not run"] };
      },
      runStalenessTickler: () => {
        ticklerCalls += 1;
        return { lines: ["should not run"], prompted: false };
      },
      resolveUserMd: () => ({
        path: join(root, "USER.md"),
        rung: "workspace-local",
        found: true,
        diagnostic: "ok",
        searched: [],
      }),
      probeEnvironment: () => environment,
      newSessionId: () => "rearm-session",
    });

    expect(result.code).toBe(0);
    expect(toolsCalls).toBe(0);
    expect(triageCalls).toBe(0);
    expect(releaseCalls).toBe(0);
    expect(ticklerCalls).toBe(0);
    expect(result.lines).toContain(REARM_SKIPPED_FAT_PATH_MESSAGE);
    expect(
      result.lines.some((entry) =>
        /^\[deft session\] ceremony rearm \d+ms; exclusive: .+; unaccounted [+-]?\d+ms$/.test(
          entry,
        ),
      ),
    ).toBe(true);
    expect(result.payload.ceremony_tier).toBe("rearm");
    expect(result.payload.message).toBe("session ritual re-armed");
    expect(result.payload.optional_network).toBe(false);

    const steps = result.payload.steps as SessionStartStepTiming[];
    expect(steps.find((s) => s.name === "verify_tools")?.skipped).toBe(true);
    expect(steps.find((s) => s.name === "triage_welcome")?.skipped).toBe(true);
    expect(steps.find((s) => s.name === "release_probe")?.skipped).toBe(true);
    // #5375 Bound 4/5: rearm records real exclusive vocabulary (not hardcoded zeros).
    expect(steps.find((s) => s.name === "finalize_owed")).toBeDefined();
    expect(steps.find((s) => s.name === "git_head")).toBeDefined();
    expect(steps.find((s) => s.name === "occupancy_plan")).toBeDefined();
    expect(steps.find((s) => s.name === "ritual_write")?.duration_ms).toBeGreaterThanOrEqual(0);
    expect(steps.find((s) => s.name === "freshness_bind")).toBeDefined();
    // Bound 4 cheapness: rearm must not absorb fat cold work (call-count gate).
    expect(toolsCalls).toBe(0);
    expect(triageCalls).toBe(0);
    expect(ticklerCalls).toBe(0);

    const [state] = readRitualState(root);
    expect(state?.sessionId).toBe("rearm-session");
    expect(state?.startedAt.toISOString()).toBe(rearmAt.toISOString());
    expect(state?.gitHead).toBe(head);
    expect(state?.raw.rearm_needed).toBeUndefined();
    expect(state?.raw.compact_resume_at).toBeUndefined();
    expect(state?.raw.ceremony_tier).toBe("rearm");
    expect(state?.quickSteps.triage_welcome.message).toBe("triage welcome seed");

    const inspect = inspectSessionRitual(root, {
      tier: "gated",
      posture: "mutation",
      now: rearmAt,
      runGit: fakeGit(root, { head }),
    });
    expect(inspect.code).toBe(0);
  });

  it("re-arm is not refused for owed rows; reports the count (#6409)", () => {
    const root = tempRoot();
    const head = "abababababababababababababababababababab";
    seedRitual(root, { head, startedAt: new Date("2026-07-20T12:00:00Z") });
    let probeCalls = 0;
    const result = runSessionStart(root, {
      ceremonyTier: REARM_CEREMONY_TIER,
      now: new Date("2026-07-20T12:30:00Z"),
      writeHistory: false,
      env: {},
      runGit: fakeGit(root, { head }),
      resolveUserMd: () => ({
        path: join(root, "USER.md"),
        rung: "workspace-local",
        found: true,
        diagnostic: "ok",
        searched: [],
      }),
      probeEnvironment: () => environment,
      newSessionId: () => "rearm-owed-session",
      probeFinalizeOwed: () => {
        probeCalls += 1;
        return {
          lines: ["finalize owed inventory:", "  #5994 owed [blocks] pr=#2 xbrief/active/b.json"],
          blocks: true,
          unknown: false,
        };
      },
    });
    expect(probeCalls).toBe(1);
    expect(result.code).toBe(0);
    expect(result.payload.ready).toBe(true);
    expect(result.payload.finalize_owed_count).toBe(1);
    expect(result.lines).toContain(formatFinalizeOwedReportLine(1));
  });

  it("resolves one explicit identity for occupancy preview, persistence, and ritual (#3611)", () => {
    const root = tempRoot();
    const head = "abababababababababababababababababababab";
    const started = new Date("2026-07-20T12:00:00Z");
    const rearmAt = new Date("2026-07-20T12:30:00Z");
    const sessionId = "host:codex:v1:c2Vzc2lvbg";
    seedRitual(root, { head, startedAt: started });

    const minted = vi
      .fn<() => string>()
      .mockReturnValueOnce("unexpected-preview-id")
      .mockReturnValueOnce("unexpected-persist-id");
    const occupancyInputs: ApplyOccupancyInput[] = [];
    const applyOccupancy = vi.fn(
      (_projectRoot: string, input: ApplyOccupancyInput): OccupancyDecision => {
        occupancyInputs.push(input);
        const resolved = input.sessionId ?? input.newSessionId?.() ?? "missing-session-id";
        return {
          action: input.write === false ? "claimed" : "heartbeat",
          sessionId: resolved,
          record: null,
          path: join(root, ".deft", "occupancy.json"),
          message: `occupancy ${input.write === false ? "preview" : "persist"} ${resolved}`,
          code: 0,
        };
      },
    );

    const result = runSessionStart(root, {
      ceremonyTier: REARM_CEREMONY_TIER,
      now: rearmAt,
      writeHistory: false,
      runGit: fakeGit(root, { head }),
      resolveUserMd: () => ({
        path: join(root, "USER.md"),
        rung: "workspace-local",
        found: true,
        diagnostic: "ok",
        searched: [],
      }),
      probeEnvironment: () => environment,
      sessionId,
      newSessionId: minted,
      applyOccupancy,
    });

    expect(result.code).toBe(0);
    expect(minted).not.toHaveBeenCalled();
    expect(occupancyInputs).toHaveLength(1);
    expect(occupancyInputs.map((input) => input.sessionId)).toEqual([sessionId]);
    expect(occupancyInputs.map((input) => input.write)).toEqual([true]);
    expect((result.payload.occupancy as { session_id: string }).session_id).toBe(sessionId);
    expect(readRitualState(root)[0]?.sessionId).toBe(sessionId);
  });

  it("steals once with the resolved ID before dest mutation (#3611 / #3906)", () => {
    const root = tempRoot();
    const head = "bcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc";
    const started = new Date("2026-07-20T12:00:00Z");
    const rearmAt = new Date("2026-07-20T12:30:00Z");
    const legacySessionId = "legacy-session";
    const sessionId = "host:claude:v1:c2Vzc2lvbg";
    seedRitual(root, { head, startedAt: started });
    expect(
      applyWorktreeOccupancy(root, {
        sessionId: legacySessionId,
        now: new Date("2026-07-20T12:29:00Z"),
      }).code,
    ).toBe(0);

    const ownersAfterApply: Array<string | null> = [];
    const applyOccupancy = vi.fn(
      (projectRoot: string, input: ApplyOccupancyInput): OccupancyDecision => {
        const decision = applyWorktreeOccupancy(projectRoot, input);
        ownersAfterApply.push(readOccupancy(projectRoot)?.sessionId ?? null);
        return decision;
      },
    );

    const result = runSessionStart(root, {
      ceremonyTier: REARM_CEREMONY_TIER,
      now: rearmAt,
      writeHistory: false,
      runGit: fakeGit(root, { head }),
      resolveUserMd: () => ({
        path: join(root, "USER.md"),
        rung: "workspace-local",
        found: true,
        diagnostic: "ok",
        searched: [],
      }),
      probeEnvironment: () => environment,
      sessionId,
      steal: true,
      confirm: true,
      occupant: legacySessionId,
      applyOccupancy,
    });

    expect(result.code).toBe(0);
    expect(applyOccupancy).toHaveBeenCalledTimes(1);
    expect(applyOccupancy.mock.calls.map(([, input]) => input.write)).toEqual([true]);
    expect(ownersAfterApply).toEqual([sessionId]);
    expect(readOccupancy(root)?.sessionId).toBe(sessionId);
    expect(readRitualState(root)[0]?.sessionId).toBe(sessionId);
  });

  it("refuses ritual overwrite after a confirmed steal by a different owner (#3906)", () => {
    const root = tempRoot();
    const head = "dededededededededededededededededededede";
    const started = new Date("2026-07-20T12:00:00Z");
    const rearmAt = new Date("2026-07-20T12:30:00Z");
    const ownerA = "host:test:v1:cmVhcm0tYQ";
    const ownerB = "host:test:v1:cmVhcm0tYg";
    seedRitual(root, { head, startedAt: started });

    const result = runSessionStart(root, {
      ceremonyTier: REARM_CEREMONY_TIER,
      now: rearmAt,
      writeHistory: false,
      runGit: fakeGit(root, { head }),
      resolveUserMd: () => ({
        path: join(root, "USER.md"),
        rung: "workspace-local",
        found: true,
        diagnostic: "ok",
        searched: [],
      }),
      probeEnvironment: () => environment,
      sessionId: ownerA,
      probeFinalizeOwed: () => {
        expect(readOccupancy(root)?.sessionId).toBe(ownerA);
        const stolen = stealOccupancy(root, {
          sessionId: ownerB,
          confirm: true,
          occupant: ownerA,
          now: rearmAt,
          env: {},
        });
        expect(stolen.code).toBe(0);
        expect(readOccupancy(root)?.sessionId).toBe(ownerB);
        return { lines: [], blocks: false, unknown: false };
      },
    });

    expect(result.code).toBe(1);
    expect(result.payload.ready).toBe(false);
    expect(String(result.payload.message)).toMatch(/overwrite the new owner/i);
    expect(readOccupancy(root)?.sessionId).toBe(ownerB);
    expect(readRitualState(root)[0]?.sessionId).toBe("seed-session");
  });

  it("reports deterministic same-owner recovery when ritual persistence fails after steal (#3611)", () => {
    const root = tempRoot();
    const head = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";
    const now = new Date("2026-07-20T12:30:00Z");
    const legacySessionId = "legacy-session";
    const sessionId = "host:claude:v1:cmVjb3Zlcnk";
    seedRitual(root, {
      head,
      startedAt: new Date("2026-07-20T12:00:00Z"),
    });
    applyWorktreeOccupancy(root, {
      sessionId: legacySessionId,
      now: new Date("2026-07-20T12:29:00Z"),
    });

    expect(() =>
      runSessionStart(root, {
        ceremonyTier: REARM_CEREMONY_TIER,
        now,
        writeHistory: false,
        runGit: fakeGit(root, { head }),
        resolveUserMd: () => ({
          path: join(root, "USER.md"),
          rung: "workspace-local",
          found: true,
          diagnostic: "ok",
          searched: [],
        }),
        probeEnvironment: () => environment,
        sessionId,
        steal: true,
        confirm: true,
        occupant: legacySessionId,
        writeRitualState: () => {
          throw new Error("injected ritual write failure");
        },
      }),
    ).toThrow(/rearm --session-id=<same-session-id>.*otherwise.*cold ceremony/i);

    expect(readOccupancy(root)?.sessionId).toBe(sessionId);
    expect(readRitualState(root)[0]?.sessionId).toBe("seed-session");
  });

  it("re-arm refuses when ritual state is missing (cold required)", () => {
    const root = tempRoot();
    const result = runSessionStart(root, {
      ceremonyTier: REARM_CEREMONY_TIER,
      writeHistory: false,
      runGit: fakeGit(root),
      probeEnvironment: () => environment,
    });
    expect(result.code).toBe(1);
    expect(result.payload.rearm_eligible).toBe(false);
    expect(String(result.payload.message)).toContain(REARM_INELIGIBLE_PREFIX);
    expect(String(result.payload.message)).toContain("session:start");
    expect(String(result.payload.message)).not.toContain("--rearm");
  });

  it("re-arm refuses on worktree change", () => {
    const root = tempRoot();
    const head = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    seedRitual(root, {
      head,
      startedAt: new Date("2026-07-20T12:00:00Z"),
      worktree: "/other/worktree",
    });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, { head, worktree: root }),
    });
    expect(eligibility.eligible).toBe(false);
    if (!eligibility.eligible) {
      expect(eligibility.reason).toContain("different worktree");
    }
  });

  it("re-arm refuses on discontinuous HEAD", () => {
    const root = tempRoot();
    const prior = "cccccccccccccccccccccccccccccccccccccccc";
    const current = "dddddddddddddddddddddddddddddddddddddddd";
    seedRitual(root, { head: prior, startedAt: new Date("2026-07-20T12:00:00Z") });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, { head: current, ancestorOk: false }),
    });
    expect(eligibility.eligible).toBe(false);
    if (!eligibility.eligible) {
      expect(eligibility.reason).toContain("discontinuously");
    }
  });

  it("re-arm allows discontinuous HEAD for same-owner rebase tip rewrite (#3884)", () => {
    const root = tempRoot();
    const prior = "cccccccccccccccccccccccccccccccccccccccc";
    const current = "dddddddddddddddddddddddddddddddddddddddd";
    const now = new Date("2026-07-20T12:00:00Z");
    seedRitual(root, { head: prior, startedAt: now });
    applyWorktreeOccupancy(root, {
      sessionId: "seed-session",
      intent: "mutation",
      now,
      env: {},
    });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, {
        head: current,
        ancestorOk: false,
        reflogPath: "rebase",
        amendShaped: false,
        ritualHead: prior,
      }),
      now,
    });
    expect(eligibility.eligible).toBe(true);
    if (eligibility.eligible) {
      expect(eligibility.currentHead).toBe(current);
    }
  });

  it("re-arm allows same-owner rebase when a backup branch still contains ritual (#3884)", () => {
    const root = tempRoot();
    const prior = "cccccccccccccccccccccccccccccccccccccccc";
    const current = "dddddddddddddddddddddddddddddddddddddddd";
    const now = new Date("2026-07-20T12:00:00Z");
    seedRitual(root, { head: prior, startedAt: now });
    applyWorktreeOccupancy(root, {
      sessionId: "seed-session",
      intent: "mutation",
      now,
      env: {},
    });
    // Rebase-shaped reflog admits; leftover backup/contains noise must not matter.
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, {
        head: current,
        ancestorOk: false,
        reflogPath: "rebase",
        amendShaped: false,
        ritualHead: prior,
        branchName: "feature",
      }),
      now,
    });
    expect(eligibility.eligible).toBe(true);
  });

  it("re-arm refuses soft-reset to unrelated tip even when ritual remains in reflog (#3884)", () => {
    const root = tempRoot();
    const prior = "cccccccccccccccccccccccccccccccccccccccc";
    const current = "dddddddddddddddddddddddddddddddddddddddd";
    const now = new Date("2026-07-20T12:00:00Z");
    seedRitual(root, { head: prior, startedAt: now });
    applyWorktreeOccupancy(root, {
      sessionId: "seed-session",
      intent: "mutation",
      now,
      env: {},
    });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, {
        head: current,
        ancestorOk: false,
        reflogPath: "soft-reset",
        amendShaped: false,
        ritualHead: prior,
      }),
      now,
    });
    expect(eligibility.eligible).toBe(false);
    if (!eligibility.eligible) {
      expect(eligibility.reason).toContain("discontinuously");
    }
  });

  it("re-arm refuses amend after rebase even when earlier rebase is in reflog (#3884)", () => {
    const root = tempRoot();
    const prior = "cccccccccccccccccccccccccccccccccccccccc";
    const current = "dddddddddddddddddddddddddddddddddddddddd";
    const now = new Date("2026-07-20T12:00:00Z");
    seedRitual(root, { head: prior, startedAt: now });
    applyWorktreeOccupancy(root, {
      sessionId: "seed-session",
      intent: "mutation",
      now,
      env: {},
    });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, {
        head: current,
        ancestorOk: false,
        reflogPath: "amend-after-rebase",
        // Distinct parents (rebase-shaped) — must still refuse because amend
        // sits between tip and ritual.
        amendShaped: false,
        ritualHead: prior,
        branchName: "feature",
      }),
      now,
    });
    expect(eligibility.eligible).toBe(false);
    if (!eligibility.eligible) {
      expect(eligibility.reason).toContain("discontinuously");
    }
  });

  it("re-arm refuses branch created at ritual tip then rebased (#1617 Greptile)", () => {
    const root = tempRoot();
    const prior = "cccccccccccccccccccccccccccccccccccccccc";
    const current = "dddddddddddddddddddddddddddddddddddddddd";
    const now = new Date("2026-07-20T12:00:00Z");
    seedRitual(root, { head: prior, startedAt: now });
    applyWorktreeOccupancy(root, {
      sessionId: "seed-session",
      intent: "mutation",
      now,
      env: {},
    });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, {
        head: current,
        ancestorOk: false,
        reflogPath: "branch-created",
        amendShaped: false,
        ritualHead: prior,
        branchName: "feature",
      }),
      now,
    });
    expect(eligibility.eligible).toBe(false);
    if (!eligibility.eligible) {
      expect(eligibility.reason).toContain("discontinuously");
    }
  });

  it("re-arm refuses same-owner branch switch even with a live lease (#2782)", () => {
    const root = tempRoot();
    const prior = "cccccccccccccccccccccccccccccccccccccccc";
    const current = "dddddddddddddddddddddddddddddddddddddddd";
    const now = new Date("2026-07-20T12:00:00Z");
    seedRitual(root, { head: prior, startedAt: now });
    applyWorktreeOccupancy(root, {
      sessionId: "seed-session",
      intent: "mutation",
      now,
      env: {},
    });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, {
        head: current,
        ancestorOk: false,
        reflogPath: "absent",
        ritualHead: prior,
        branchName: "other",
      }),
      now,
    });
    expect(eligibility.eligible).toBe(false);
    if (!eligibility.eligible) {
      expect(eligibility.reason).toContain("discontinuously");
    }
  });

  it("re-arm refuses dangling ritual after branch delete then unrelated checkout (#3884)", () => {
    const root = tempRoot();
    const prior = "cccccccccccccccccccccccccccccccccccccccc";
    const current = "dddddddddddddddddddddddddddddddddddddddd";
    const now = new Date("2026-07-20T12:00:00Z");
    seedRitual(root, { head: prior, startedAt: now });
    applyWorktreeOccupancy(root, {
      sessionId: "seed-session",
      intent: "mutation",
      now,
      env: {},
    });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, {
        head: current,
        ancestorOk: false,
        // Ritual absent from current branch reflog after delete/switch.
        reflogPath: "absent",
        amendShaped: false,
        ritualHead: prior,
        branchName: "main",
      }),
      now,
    });
    expect(eligibility.eligible).toBe(false);
    if (!eligibility.eligible) {
      expect(eligibility.reason).toContain("discontinuously");
    }
  });

  it("re-arm refuses when a quick step previously failed", () => {
    const root = tempRoot();
    const head = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    seedRitual(root, {
      head,
      startedAt: new Date("2026-07-20T12:00:00Z"),
      triageOk: false,
    });
    const eligibility = assessRearmEligibility(root, {
      runGit: fakeGit(root, { head }),
    });
    expect(eligibility.eligible).toBe(false);
    if (!eligibility.eligible) {
      expect(eligibility.reason).toContain("triage_welcome");
    }
  });

  it("age-stale inspect prefers re-arm recovery tier", () => {
    const root = tempRoot();
    const head = "ffffffffffffffffffffffffffffffffffffffff";
    seedRitual(root, { head, startedAt: new Date("2026-07-20T08:00:00Z") });
    const staleAt = new Date("2026-07-20T13:00:00Z"); // >4h later
    const result = inspectSessionRitual(root, {
      tier: "gated",
      posture: "mutation",
      now: staleAt,
      runGit: fakeGit(root, { head }),
    });
    expect(result.code).toBe(1);
    expect(result.recoveryTier).toBe("rearm");
    expect(result.message).toContain("session:start --rearm");
    expect(result.message).toContain("older than");
  });

  it("missing state inspect prefers cold recovery tier", () => {
    const root = tempRoot();
    const result = inspectSessionRitual(root, {
      tier: "gated",
      posture: "mutation",
      runGit: fakeGit(root),
    });
    expect(result.code).toBe(1);
    expect(result.recoveryTier).toBe("cold");
    expect(result.message).toContain("session:start");
    expect(result.message).not.toContain("--rearm");
  });

  it("worktree mismatch inspect prefers cold recovery", () => {
    const root = tempRoot();
    const head = "1111111111111111111111111111111111111111";
    seedRitual(root, {
      head,
      startedAt: new Date("2026-07-20T12:00:00Z"),
      worktree: "/old/tree",
    });
    const result = inspectSessionRitual(root, {
      tier: "gated",
      posture: "mutation",
      now: new Date("2026-07-20T12:30:00Z"),
      runGit: fakeGit(root, { head, worktree: root }),
    });
    expect(result.code).toBe(1);
    expect(result.recoveryTier).toBe("cold");
    expect(result.message).toContain("different worktree");
    expect(result.message).toContain("full cold");
  });

  it("compact marks rearm_needed and denial prefers re-arm recovery", () => {
    const root = tempRoot();
    const head = "2222222222222222222222222222222222222222";
    seedRitual(root, { head, startedAt: new Date("2026-07-20T12:00:00Z") });

    const compact = markRitualStaleAfterCompact(root, {
      now: new Date("2026-07-20T12:30:00Z"),
    });
    expect(compact.changed).toBe(true);
    expect(compact.message).toContain("re-arm");
    expect(compact.message).toContain("session:start --rearm");

    const raw = JSON.parse(readFileSync(join(root, ".deft", "ritual-state.json"), "utf8")) as {
      rearm_needed?: boolean;
      compact_resume_at?: string;
    };
    expect(raw.rearm_needed).toBe(true);
    expect(typeof raw.compact_resume_at).toBe("string");

    const denied = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: root,
        payload: { tool_name: "Write", workspace_roots: [root] },
      },
      {
        inspectRitual: () =>
          inspectSessionRitual(root, {
            tier: "gated",
            posture: "mutation",
            now: new Date("2026-07-20T12:30:00Z"),
            runGit: fakeGit(root, { head }),
          }),
      },
    );
    expect(denied).toMatchObject({ verdict: "deny", code: "ritual-not-ready" });
    expect(denied.message).toContain("session:start --rearm");
    expect(denied.message).toContain("verify:session-ritual");
  });

  it("cold path still records ceremony_tier cold", () => {
    const root = tempRoot();
    const result = runSessionStart(root, {
      writeHistory: false,
      runGit: fakeGit(root),
      verifyTools: () => ({ exitCode: 0 }),
      runTriageWelcome: () => ({ exitCode: 0 }),
      runStalenessTickler: () => ({ lines: [], prompted: false }),
      resolveUserMd: () => ({
        path: join(root, "USER.md"),
        rung: "workspace-local",
        found: true,
        diagnostic: "ok",
        searched: [],
      }),
      probeEnvironment: () => environment,
      // #3286: hermetic orientation stubs (avoid live doctor / cache in unit test)
      orientationOptions: {
        doctorSection: {
          name: "doctor",
          status: "ok",
          ok: true,
          exitCode: 0,
          lines: ["[deft doctor] status: ok"],
          shaMatch: false,
          durationMs: 0,
        },
        agentsRefreshSection: {
          name: "agents_refresh",
          status: "ok",
          ok: true,
          exitCode: 0,
          lines: ["agents:refresh stub"],
          shaMatch: false,
          durationMs: 0,
        },
        cacheFreshSection: {
          name: "cache_fresh",
          status: "ok",
          ok: true,
          exitCode: 0,
          lines: ["cache-fresh stub"],
          shaMatch: false,
          durationMs: 0,
        },
        toolchainPreflight: {
          status: "ok",
          ok: true,
          degraded: false,
          findings: [],
          lines: ["[deft preflight] toolchain status: ok"],
          skipGateIds: [],
        },
      },
    });
    expect(result.code).toBe(0);
    expect(result.payload.ceremony_tier).toBe("cold");
  });
});

describe("session re-arm vs persisted requirements posture (#4444)", () => {
  const sessionId = "host:test:v1:mutation";

  function rearmOptions(
    root: string,
    head: string,
    extras: Parameters<typeof runSessionStart>[1] = {},
  ) {
    return {
      ceremonyTier: REARM_CEREMONY_TIER,
      now: new Date("2026-07-20T12:30:00Z"),
      writeHistory: false,
      sessionId,
      runGit: fakeGit(root, { head }),
      resolveUserMd: () => ({
        path: join(root, "USER.md"),
        rung: "workspace-local" as const,
        found: true,
        diagnostic: "ok",
        searched: [],
      }),
      probeEnvironment: () => environment,
      applyOccupancy: (_projectRoot: string, input: ApplyOccupancyInput): OccupancyDecision => ({
        action: "heartbeat",
        sessionId: input.sessionId ?? sessionId,
        record: null,
        path: join(root, ".deft", "occupancy.json"),
        message: "occupancy heartbeat",
        code: 0,
      }),
      ...extras,
    };
  }

  it("clears persisted requirements posture after a successful re-arm", () => {
    const root = tempRoot();
    const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    seedRitual(root, { head, startedAt: new Date("2026-07-20T12:00:00Z") });
    persistTrustedSessionPosture(root, "requirements", sessionId);

    const result = runSessionStart(root, rearmOptions(root, head));
    expect(result.code).toBe(0);
    expect(existsSync(sessionPosturePath(root))).toBe(false);
  });

  it("failed overlay clear after successful re-arm keeps occupant posture", () => {
    const root = tempRoot();
    const head = "cccccccccccccccccccccccccccccccccccccccc";
    seedRitual(root, { head, startedAt: new Date("2026-07-20T12:00:00Z") });
    persistTrustedSessionPosture(root, "requirements", sessionId);
    const result = runSessionStart(
      root,
      rearmOptions(root, head, {
        clearSessionPosture: () => {
          throw new Error("overlay locked");
        },
      }),
    );
    expect(result.code).toBe(2);
    expect(result.payload.ready).toBe(false);
    expect(result.lines.join("\n")).toContain("overlay locked");
    expect(existsSync(sessionPosturePath(root))).toBe(true);
  });

  it("keeps occupant posture when re-arm tools fail after ritual write", () => {
    const root = tempRoot();
    const head = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    seedRitual(root, {
      head,
      startedAt: new Date("2026-07-20T12:00:00Z"),
      includeVerifyTools: false,
    });
    persistTrustedSessionPosture(root, "requirements", sessionId);

    const result = runSessionStart(
      root,
      rearmOptions(root, head, {
        verifyTools: () => ({ exitCode: 1 }),
      }),
    );
    expect(result.code).toBe(1);
    expect(existsSync(sessionPosturePath(root))).toBe(true);
  });
});
