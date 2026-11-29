import { describe, expect, it } from "vitest";
import type { HostCapabilityStamp } from "./host-capability-stamp.js";
import { probeMonitoringTier } from "./tier-detection.js";

describe("tier-detection", () => {
  it("maps WARP env to Tier 1 start_agent", () => {
    const probe = probeMonitoringTier({ WARP_IS_WARP_TERMINAL: "1" });
    expect(probe.tier).toBe(1);
    expect(probe.primitive).toBe("start_agent");
  });

  it("honors DEFT_PROBE_START_AGENT and DEFT_HAS_START_AGENT", () => {
    expect(probeMonitoringTier({ DEFT_PROBE_START_AGENT: "yes" }).descriptor).toBe(
      "warp-orchestrated",
    );
    expect(probeMonitoringTier({ DEFT_HAS_START_AGENT: "1" }).primitive).toBe("start_agent");
  });

  it("honors spawn_subagent probe and tier2 auto-reinvoke", () => {
    expect(probeMonitoringTier({ DEFT_PROBE_SPAWN_SUBAGENT: "1" }).primitive).toBe(
      "spawn_subagent",
    );
    expect(probeMonitoringTier({ DEFT_HAS_SPAWN_SUBAGENT: "true" }).descriptor).toBe("grok-build");
    expect(probeMonitoringTier({ DEFT_MONITOR_TIER2: "1" }).tier).toBe(2);
    expect(probeMonitoringTier({ DEFT_HAS_AUTO_REINVOKE: "on" }).descriptor).toBe(
      "yield-between-polls",
    );
  });

  it("maps Claude Code probes to Tier 1 claude-agent (#3134)", () => {
    expect(probeMonitoringTier({ DEFT_PROBE_CLAUDE_CODE: "1" })).toMatchObject({
      tier: 1,
      primitive: "claude-agent",
      descriptor: "claude-code",
    });
    expect(probeMonitoringTier({ DEFT_HAS_CLAUDE_AGENT: "true" }).primitive).toBe("claude-agent");
    expect(probeMonitoringTier({ CLAUDECODE: "1" }).descriptor).toBe("claude-code");
    expect(probeMonitoringTier({ CLAUDE_CODE: "yes" }).primitive).toBe("claude-agent");
    expect(probeMonitoringTier({ DEFT_AGENT_RUNTIME: "claude-code" }).primitive).toBe(
      "claude-agent",
    );
    expect(probeMonitoringTier({ DEFT_AGENT_RUNTIME: "claude" }).descriptor).toBe("claude-code");
  });

  it("does not misclassify Claude as cursor when only Claude signals present (#3134)", () => {
    const probe = probeMonitoringTier({ CLAUDECODE: "1" });
    expect(probe.descriptor).not.toBe("cursor-composer");
    expect(probe.descriptor).not.toBe("cursor-cloud-agent");
    expect(probe.primitive).not.toBe("cursor-task");
    expect(probe.descriptor).toBe("claude-code");
  });

  it("Cursor CURSOR_* still wins over Claude signals (ordered probe) (#3134)", () => {
    expect(
      probeMonitoringTier({ CURSOR_COMPOSER: "1", CLAUDECODE: "1", DEFT_PROBE_CLAUDE_CODE: "1" })
        .descriptor,
    ).toBe("cursor-composer");
  });

  it("maps OpenClaw / sessions_spawn probes to Tier 1 (#2876)", () => {
    expect(probeMonitoringTier({ DEFT_PROBE_SESSIONS_SPAWN: "1" }).primitive).toBe(
      "sessions_spawn",
    );
    expect(probeMonitoringTier({ DEFT_HAS_SESSIONS_SPAWN: "true" }).descriptor).toBe("openclaw");
    expect(probeMonitoringTier({ OPENCLAW: "1" }).primitive).toBe("sessions_spawn");
    expect(probeMonitoringTier({ DEFT_AGENT_RUNTIME: "openclaw" }).primitive).toBe(
      "sessions_spawn",
    );
    expect(
      probeMonitoringTier({
        DEFT_PROBE_OPENCLAW: "yes",
        DEFT_MONITOR_TIER1_PRIMITIVE: "openclaw-sessions-spawn",
      }).primitive,
    ).toBe("openclaw-sessions-spawn");
  });

  it("maps Grok Bot unique probes to Tier 1 grok-bot-executor (#4201)", () => {
    expect(probeMonitoringTier({ DEFT_PROBE_GROK_BOT: "1" })).toMatchObject({
      tier: 1,
      primitive: "grok-bot-executor",
      descriptor: "grok-bot",
    });
    expect(probeMonitoringTier({ DEFT_HAS_GROK_BOT_WIDGETS: "true" }).descriptor).toBe("grok-bot");
    expect(probeMonitoringTier({ DEFT_HAS_GROK_BOT_EXECUTOR: "yes" }).primitive).toBe(
      "grok-bot-executor",
    );
    expect(probeMonitoringTier({ GROK_BOT: "1" }).descriptor).toBe("grok-bot");
    expect(probeMonitoringTier({ DEFT_AGENT_RUNTIME: "grok-bot" }).primitive).toBe(
      "grok-bot-executor",
    );
    expect(probeMonitoringTier({ DEFT_AGENT_RUNTIME: "grokbot" }).descriptor).toBe("grok-bot");
  });

  it("does not misclassify Grok Bot as grok-build when spawn_subagent is also present (#4201)", () => {
    const probe = probeMonitoringTier({
      DEFT_PROBE_GROK_BOT: "1",
      DEFT_HAS_SPAWN_SUBAGENT: "true",
      DEFT_PROBE_SPAWN_SUBAGENT: "1",
      GROK_BUILD: "1",
    });
    expect(probe.descriptor).toBe("grok-bot");
    expect(probe.primitive).toBe("grok-bot-executor");
    expect(probe.descriptor).not.toBe("grok-build");
    expect(probe.primitive).not.toBe("spawn_subagent");
  });

  it("does not misclassify Grok Bot as cursor-composer without CURSOR_* (#4201)", () => {
    const probe = probeMonitoringTier({ GROK_BOT: "1" });
    expect(probe.descriptor).not.toBe("cursor-composer");
    expect(probe.descriptor).not.toBe("cursor-cloud-agent");
    expect(probe.primitive).not.toBe("cursor-task");
    expect(probe.descriptor).toBe("grok-bot");
  });

  it("Cursor CURSOR_* still wins over Grok Bot signals (ordered probe) (#4201)", () => {
    expect(
      probeMonitoringTier({ CURSOR_COMPOSER: "1", GROK_BOT: "1", DEFT_PROBE_GROK_BOT: "1" })
        .descriptor,
    ).toBe("cursor-composer");
  });

  it("OpenClaw still wins over Grok Bot signals (ordered probe) (#4201)", () => {
    expect(probeMonitoringTier({ OPENCLAW: "1", GROK_BOT: "1" }).descriptor).toBe("openclaw");
  });

  it("spawn_subagent alone remains grok-build (#4201)", () => {
    expect(probeMonitoringTier({ DEFT_HAS_SPAWN_SUBAGENT: "true" }).descriptor).toBe("grok-build");
    expect(probeMonitoringTier({ GROK_BUILD: "yes" }).primitive).toBe("spawn_subagent");
  });

  it("honors tier overrides", () => {
    expect(probeMonitoringTier({ DEFT_MONITOR_TIER: "tier1" }).descriptor).toBe("override-tier1");
    expect(
      probeMonitoringTier({
        DEFT_MONITOR_TIER_OVERRIDE: "1",
        DEFT_MONITOR_TIER1_PRIMITIVE: "start_agent",
      }).primitive,
    ).toBe("start_agent");
    expect(
      probeMonitoringTier({
        DEFT_MONITOR_TIER: "1",
        DEFT_MONITOR_TIER1_PRIMITIVE: "sessions_spawn",
      }).primitive,
    ).toBe("sessions_spawn");
    expect(probeMonitoringTier({ DEFT_MONITOR_TIER: "tier3" }).tier).toBe(3);
  });

  it("labels DEFT_MONITOR_TIER=3 as override-tier3 not honest generic-terminal (#5229)", () => {
    const probe = probeMonitoringTier({ DEFT_MONITOR_TIER: "3" });
    expect(probe.tier).toBe(3);
    expect(probe.descriptor).toBe("override-tier3");
    expect(probe.descriptor).not.toBe("generic-terminal");
  });

  it("refuses Tier-3 override when spawn_subagent env already proves Tier 1 (#5229)", () => {
    const probe = probeMonitoringTier({
      DEFT_MONITOR_TIER: "3",
      DEFT_HAS_SPAWN_SUBAGENT: "1",
    });
    expect(probe.tier).toBe(1);
    expect(probe.primitive).toBe("spawn_subagent");
    expect(probe.descriptor).toBe("grok-build");
  });

  describe("Antigravity-only probe (#7547)", () => {
    const AGY = { ANTIGRAVITY_CONVERSATION_ID: "conv-1" };
    const stamp = (
      primitive: HostCapabilityStamp["primitive"],
      hostSessionId: string | null,
    ): HostCapabilityStamp => ({
      schema_version: 1,
      descriptor: "x",
      primitive,
      stamped_at: new Date().toISOString(),
      source: "test",
      host_session_id: hostSessionId,
    });

    it("probes Tier 3 antigravity, also with unbound stamps and Directive Tier-1 flags", () => {
      const want = { tier: 3, primitive: null, descriptor: "antigravity" };
      expect(probeMonitoringTier(AGY)).toEqual(want);
      for (const primitive of ["spawn_subagent", "cursor-task"] as const) {
        expect(
          probeMonitoringTier(AGY, { hostCapabilityStamp: stamp(primitive, null) }),
        ).toEqual(want);
      }
      expect(probeMonitoringTier({ ...AGY, DEFT_HAS_SPAWN_SUBAGENT: "1" })).toEqual(want);
      expect(probeMonitoringTier({ ...AGY, DEFT_PROBE_GROK_BUILD: "1" })).toEqual(want);
    });

    it("keeps today's result when another host is also declared", () => {
      const env = { ...AGY, GROK_SESSION_ID: "g1", DEFT_HAS_SPAWN_SUBAGENT: "1" };
      expect(probeMonitoringTier(env)).toMatchObject({ tier: 1, primitive: "spawn_subagent" });
      const plain = { ...AGY, GROK_SESSION_ID: "g1" };
      expect(probeMonitoringTier(plain)).toMatchObject({ descriptor: "generic-terminal" });
      expect(
        probeMonitoringTier(plain, { hostCapabilityStamp: stamp("spawn_subagent", null) }),
      ).toMatchObject({ tier: 1 });
    });

    it("keeps host markers, runtime, bound stamps, Tier 2 and raw override as today", () => {
      expect(probeMonitoringTier({ ...AGY, GROK_BUILD: "1" }).tier).toBe(1);
      expect(probeMonitoringTier({ ...AGY, DEFT_AGENT_RUNTIME: "claude-code" }).tier).toBe(1);
      expect(
        probeMonitoringTier(AGY, { hostCapabilityStamp: stamp("spawn_subagent", "s1") }),
      ).toMatchObject({ tier: 1, primitive: "spawn_subagent" });
      expect(
        probeMonitoringTier(AGY, { hostCapabilityStamp: stamp("cursor-task", "s1") }),
      ).toMatchObject({ tier: 1, primitive: "cursor-task" });
      expect(probeMonitoringTier({ ...AGY, DEFT_HAS_AUTO_REINVOKE: "1" }).tier).toBe(2);
      expect(probeMonitoringTier({ ...AGY, DEFT_MONITOR_TIER: "1" }).tier).toBe(1);
    });

    it("does not change a non-Antigravity session with raw Tier 3 override and a stamp", () => {
      expect(
        probeMonitoringTier(
          { DEFT_MONITOR_TIER: "3" },
          { hostCapabilityStamp: stamp("spawn_subagent", null) },
        ),
      ).toMatchObject({ tier: 1, primitive: "spawn_subagent" });
    });
  });
});
