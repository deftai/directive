import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  LIVE_PROBE_BROKEN_RECOVERY,
  LIVE_PROBE_CASE_RETRY_COUNT,
  LIVE_PROBE_CASE_TIMEOUT_MS,
  LIVE_PROBE_HOST_TOOL_BEFORE_LIMIT_MS,
  LIVE_PROBE_KNOWN_HOST_WORST_CASE_MS,
  LIVE_PROBE_PATH_SHADOW_RECOVERY,
  LIVE_PROBE_TIMEOUT_RECOVERY,
  LIVE_PROBE_TOOL_BEFORE_SAFETY_MARGIN_MS,
  LIVE_PROBE_UNKNOWN_HOST_DEADLINE_MS,
  LIVE_PROBE_WRITE_BUDGET_MS,
  probeAgentHooksLive,
  quoteWindowsCmdArg,
} from "./agent-hooks-live-probe.js";

describe("probeAgentHooksLive", () => {
  it("reports empty Cursor stdout on allow fixture as non-functional (#2852)", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => ({ status: 0, stdout: "", stderr: "" }),
    });

    expect(result.code).toBe(1);
    expect(result.cases).toEqual([
      expect.objectContaining({ host: "cursor", fixture: "allow", issue: "empty-stdout" }),
    ]);
    expect(result.message).toContain("live probe FAILED");
  });

  it("reports unparseable stdout", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin }) => ({
        status: 0,
        stdout: stdin.includes("Read") ? "not-json" : '{"permission":"deny"}',
        stderr: "",
      }),
    });

    expect(result.code).toBe(1);
    expect(result.cases).toEqual([
      expect.objectContaining({
        fixture: "allow",
        issue: "unparseable-json",
      }),
    ]);
  });

  it.each(["null", "[]", '"allow"'])("rejects non-object JSON stdout %s", (stdout) => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => ({ status: 0, stdout, stderr: "" }),
    });

    expect(result.code).toBe(1);
    expect(result.cases[0]).toMatchObject({ issue: "unparseable-json" });
  });

  it("rejects a Cursor JSON object that omits the allow permission", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => ({ status: 0, stdout: "{}", stderr: "" }),
    });

    expect(result.cases[0]).toMatchObject({ fixture: "allow", issue: "missing-allow" });
  });

  it("reports missing deny on a known-deny fixture", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => ({
        status: 0,
        stdout: '{"permission":"allow"}',
        stderr: "",
      }),
    });

    expect(result.code).toBe(1);
    expect(result.cases).toEqual([
      expect.objectContaining({
        fixture: "deny",
        issue: "missing-deny",
      }),
    ]);
  });

  it("passes when allow and deny fixtures produce parseable decisions", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin }) => ({
        status: 0,
        stdout: stdin.includes("Read")
          ? '{"permission":"allow"}'
          : '{"permission":"deny","user_message":"denied"}',
        stderr: "",
      }),
    });

    expect(result.code).toBe(0);
    expect(result.cases).toEqual([]);
  });

  it("uses read-only Task spawn for the deny fixture", () => {
    let denyEnv: NodeJS.ProcessEnv | undefined;
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin, env }) => {
        if (stdin.includes("Task")) {
          denyEnv = env;
          return {
            status: 0,
            stdout: '{"permission":"deny","user_message":"denied"}',
            stderr: "",
          };
        }
        return { status: 0, stdout: '{"permission":"allow"}', stderr: "" };
      },
    });

    expect(result.code).toBe(0);
    expect(denyEnv?.DEFT_HOOK_READ_ONLY).toBe("1");
  });

  it("returns unavailable when the hook command is missing from PATH", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => null,
    });

    expect(result.code).toBe(2);
    expect(result.cases[0]?.issue).toBe("hook-command-missing");
  });

  it("marks every default host unavailable when command resolution fails", () => {
    const result = probeAgentHooksLive("/project", { resolveCommand: () => null });

    expect(result.code).toBe(2);
    // agy (#7346) and pi (#7772) are registered hosts; real callers pass only deposited hosts.
    expect(result.hosts.map((entry) => entry.host)).toEqual([
      "claude",
      "grok",
      "cursor",
      "codex",
      "agy",
      "pi",
    ]);
    expect(result.hosts.every((entry) => entry.status === "unavailable")).toBe(true);
  });

  it("accepts Codex empty allow and canonical deny envelopes", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["codex"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin }) => ({
        status: 0,
        stdout: stdin.includes("Read")
          ? ""
          : JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: "read-only",
              },
            }),
        stderr: "",
      }),
    });

    expect(result.code).toBe(0);
    expect(result.hosts).toEqual([{ host: "codex", status: "functional" }]);
  });

  it("rejects noisy non-Cursor allow output even when it is valid JSON", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["codex"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => ({ status: 0, stdout: "{}", stderr: "" }),
    });

    expect(result.cases[0]).toMatchObject({ fixture: "allow", issue: "missing-allow" });
  });

  it("rejects a Cursor-shaped denial from the Codex codec", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["codex"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin }) => ({
        status: 0,
        stdout: stdin.includes("Read") ? "" : '{"permission":"deny"}',
        stderr: "",
      }),
    });

    expect(result.code).toBe(1);
    expect(result.cases).toEqual([
      expect.objectContaining({ host: "codex", fixture: "deny", issue: "missing-deny" }),
    ]);
  });

  it.each([
    [
      "claude" as const,
      '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"blocked"}}',
    ],
    ["grok" as const, '{"decision":"deny","reason":"blocked"}'],
  ])("accepts %s empty allow and host-specific deny envelopes", (host, denyOutput) => {
    const result = probeAgentHooksLive("/project", {
      hosts: [host],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin }) => ({
        status: 0,
        stdout: stdin.includes("Read") ? "" : denyOutput,
        stderr: "",
      }),
    });

    expect(result.code).toBe(0);
    expect(result.hosts).toEqual([{ host, status: "functional" }]);
  });

  it.each([
    ["null nested output", '{"hookSpecificOutput":null}'],
    ["array nested output", '{"hookSpecificOutput":[]}'],
    [
      "wrong event name",
      '{"hookSpecificOutput":{"hookEventName":"PostToolUse","permissionDecision":"deny","permissionDecisionReason":"blocked"}}',
    ],
    [
      "wrong decision",
      '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"blocked"}}',
    ],
    [
      "missing reason",
      '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny"}}',
    ],
  ])("rejects Claude %s", (_label, denyOutput) => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["claude"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin }) => ({
        status: 0,
        stdout: stdin.includes("Read") ? "" : denyOutput,
        stderr: "",
      }),
    });

    expect(result.cases[0]).toMatchObject({ fixture: "deny", issue: "missing-deny" });
  });

  it("requires a Grok denial reason", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["grok"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin }) => ({
        status: 0,
        stdout: stdin.includes("Read") ? "" : '{"decision":"deny"}',
        stderr: "",
      }),
    });

    expect(result.cases[0]).toMatchObject({ fixture: "deny", issue: "missing-deny" });
  });

  it("probes only the enabled host list", () => {
    const calls: string[][] = [];
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor", "codex"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ args, stdin }) => {
        calls.push([...args]);
        const host = args[args.indexOf("--host") + 1];
        if (host === "cursor") {
          return {
            status: 0,
            stdout: stdin.includes("Read") ? '{"permission":"allow"}' : '{"permission":"deny"}',
            stderr: "",
          };
        }
        return {
          status: 0,
          stdout: stdin.includes("Read")
            ? ""
            : '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"blocked"}}',
          stderr: "",
        };
      },
    });

    expect(result.code).toBe(0);
    expect(calls).toHaveLength(4);
    expect(calls.every((args) => !args.includes("claude") && !args.includes("grok"))).toBe(true);
  });

  it("passes without resolving a command when every host is disabled", () => {
    let resolved = false;
    const result = probeAgentHooksLive("/project", {
      hosts: [],
      resolveCommand: () => {
        resolved = true;
        return null;
      },
    });

    expect(result.code).toBe(0);
    expect(result.hosts).toEqual([]);
    expect(resolved).toBe(false);
  });

  it("does not fall back to the full deft CLI when deft-hook is absent", () => {
    const resolvedNames: string[] = [];
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: (name) => {
        resolvedNames.push(name);
        return name === "deft" ? "/usr/bin/deft" : null;
      },
    });

    expect(result.code).toBe(2);
    expect(resolvedNames).toEqual(["deft-hook"]);
  });

  it("reports a bounded hook timeout after one retry", () => {
    let calls = 0;
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => {
        calls += 1;
        return { status: 2, stdout: "", stderr: "", timedOut: true };
      },
    });

    expect(calls).toBe(2);
    expect(result.code).toBe(1);
    expect(result.cases[0]).toMatchObject({ issue: "timed-out" });
    expect(result.hosts[0]).toMatchObject({ host: "cursor", status: "timed-out" });
    expect(result.message).toContain(LIVE_PROBE_TIMEOUT_RECOVERY);
    expect(result.message).not.toContain(LIVE_PROBE_BROKEN_RECOVERY);
    expect(result.message).not.toMatch(/Recovery: reinstall/);
    expect(result.message).not.toContain("hostHooks.<host>");
  });

  it("retries once after a timeout then passes (#3570)", () => {
    let calls = 0;
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: ({ stdin }) => {
        calls += 1;
        if (calls === 1 || calls === 3) {
          return { status: 2, stdout: "", stderr: "", timedOut: true };
        }
        return {
          status: 0,
          stdout: stdin.includes("Read")
            ? '{"permission":"allow"}'
            : '{"permission":"deny","user_message":"denied"}',
          stderr: "",
        };
      },
    });

    expect(calls).toBe(4);
    expect(result.code).toBe(0);
    expect(result.cases).toEqual([]);
  });

  it("uses broken recovery when timeout is mixed with a spawn failure", () => {
    let calls = 0;
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor", "claude"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => {
        calls += 1;
        if (calls <= 2) return { status: 2, stdout: "", stderr: "", timedOut: true };
        return { status: 3, stdout: "", stderr: "boom" };
      },
    });
    expect(result.cases.some((entry) => entry.issue === "timed-out")).toBe(true);
    expect(result.cases.some((entry) => entry.issue === "spawn-failed")).toBe(true);
    expect(result.message).toContain(LIVE_PROBE_BROKEN_RECOVERY);
  });

  it("keeps reinstall recovery for non-timeout live failures", () => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => ({ status: 0, stdout: "", stderr: "" }),
    });
    expect(result.message).toContain(LIVE_PROBE_BROKEN_RECOVERY);
  });

  describe("wired hook preferred over PATH (#7501)", () => {
    const wired = {
      script: "/project/.agents/deft-hook-abcd1234.mjs",
      source: "wired-outer",
    } as const;
    const allowDeny = ({ stdin }: { stdin: string }) => ({
      status: 0,
      stdout: stdin.includes("Read") ? '{"permission":"allow"}' : '{"permission":"deny"}',
      stderr: "",
    });

    it("does not fail on a stale shadowing PATH hook when the wired hook allows", () => {
      const commands: string[] = [];
      const result = probeAgentHooksLive("/project", {
        hosts: ["cursor"],
        resolveCommand: () => "/stale/bin/deft-hook",
        resolveWiredHook: () => wired,
        spawnHook: (input) => {
          commands.push(input.command, ...input.args);
          return input.command === process.execPath
            ? allowDeny(input)
            : { status: 1, stdout: "", stderr: "stale hook" };
        },
      });
      expect(result.code).toBe(0);
      expect(commands).toContain(wired.script);
      expect(commands).not.toContain("/stale/bin/deft-hook");
      expect(result.message).toContain("/stale/bin/deft-hook");
    });

    it("probes the pinned hook-bin when no outer is wired", () => {
      const result = probeAgentHooksLive("/project", {
        hosts: ["cursor"],
        resolveCommand: () => null,
        resolveWiredHook: () => ({
          script: "/project/node_modules/@deftai/directive-runtime/dist/hook-bin.js",
          source: "pinned-hook-bin",
        }),
        spawnHook: allowDeny,
      });
      expect(result.code).toBe(0);
    });

    it("names the command path and a truncated output excerpt on failure", () => {
      const long = "x".repeat(500);
      const result = probeAgentHooksLive("/project", {
        hosts: ["cursor"],
        resolveCommand: () => "/usr/bin/deft-hook",
        spawnHook: () => ({ status: 3, stdout: "", stderr: long }),
      });
      expect(result.code).toBe(1);
      const detail = result.cases[0]?.detail ?? "";
      expect(detail).toContain("/usr/bin/deft-hook");
      expect(detail).toContain("x".repeat(200));
      expect(detail).not.toContain("x".repeat(201));
    });

    it("reports a per-host command identity", () => {
      const result = probeAgentHooksLive("/project", {
        hosts: ["cursor", "codex"],
        resolveCommand: () => "/usr/bin/deft-hook",
        resolveWiredHook: (_root, host) => (host === "codex" ? wired : null),
        statCommand: (path) => ({ size: path.length, mtimeMs: 1 }),
        spawnHook: () => ({ status: 0, stdout: "", stderr: "" }),
      });
      expect(result.hostCommandIdentities?.codex?.path).toBe(wired.script);
      expect(result.hostCommandIdentities?.cursor?.path).toBe("/usr/bin/deft-hook");
    });

    it("keeps timeout recovery for a timed-out PATH hook beside a wired host", () => {
      const result = probeAgentHooksLive("/project", {
        hosts: ["cursor", "codex"],
        resolveCommand: () => "/stale/bin/deft-hook",
        resolveWiredHook: (_root, host) => (host === "codex" ? wired : null),
        spawnHook: (input) =>
          input.command === process.execPath
            ? {
                status: 0,
                stdout: input.stdin.includes("Task")
                  ? '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"r"}}'
                  : "",
                stderr: "",
              }
            : { status: 1, stdout: "", stderr: "", timedOut: true },
      });
      expect(result.message).toContain(LIVE_PROBE_TIMEOUT_RECOVERY);
    });

    it("probes the registered outer even when it is missing, never the pinned runtime", () => {
      const root = mkdtempSync(join(tmpdir(), "deft-7501-"));
      mkdirSync(join(root, ".cursor", "hooks"), { recursive: true });
      writeFileSync(
        join(root, ".cursor", "hooks.json"),
        '{"command":"node .cursor/hooks/deft-hook-aaaaaaaa.mjs"}',
      );
      writeFileSync(join(root, ".cursor", "hooks", "deft-hook-bbbbbbbb.mjs"), "");
      mkdirSync(join(root, "node_modules/@deftai/directive-runtime/dist"), { recursive: true });
      writeFileSync(join(root, "node_modules/@deftai/directive-runtime/dist/hook-bin.js"), "");
      const scripts: string[] = [];
      const result = probeAgentHooksLive(root, {
        hosts: ["cursor"],
        resolveCommand: () => null,
        spawnHook: (input) => {
          scripts.push(input.args[0] as string);
          return { status: 1, stdout: "", stderr: "Cannot find module" };
        },
      });
      expect(scripts[0]).toMatch(/deft-hook-aaaaaaaa\.mjs$/);
      expect(result.code).toBe(1);
      expect(result.message).toContain("Cannot find module");
    });

    it("gives PATH-specific recovery, not reinstall, when a failing PATH hook sits beside a wired host", () => {
      const result = probeAgentHooksLive("/project", {
        hosts: ["cursor", "codex"],
        resolveCommand: () => "/stale/bin/deft-hook",
        resolveWiredHook: (_root, host) => (host === "codex" ? wired : null),
        spawnHook: (input) =>
          input.command === process.execPath
            ? {
                status: 0,
                stdout: input.stdin.includes("Task")
                  ? '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"r"}}'
                  : "",
                stderr: "",
              }
            : { status: 1, stdout: "", stderr: "stale" },
      });
      expect(result.message).toContain(LIVE_PROBE_PATH_SHADOW_RECOVERY);
      expect(result.message).not.toContain(LIVE_PROBE_BROKEN_RECOVERY);
    });
  });

  describe("write budget (#7416)", () => {
    it("keeps the named constants at the operator values and under the host limit", () => {
      expect(LIVE_PROBE_CASE_TIMEOUT_MS).toBe(4_000);
      expect(LIVE_PROBE_CASE_RETRY_COUNT).toBe(1);
      expect(LIVE_PROBE_TOOL_BEFORE_SAFETY_MARGIN_MS).toBe(5_000);
      expect(LIVE_PROBE_UNKNOWN_HOST_DEADLINE_MS).toBe(20_000);
      expect(LIVE_PROBE_WRITE_BUDGET_MS).toBe(25_000);
      // Worst-case known-host write probe: one host, both fixtures, retries.
      expect(LIVE_PROBE_KNOWN_HOST_WORST_CASE_MS).toBe(16_000);
      const limit = LIVE_PROBE_HOST_TOOL_BEFORE_LIMIT_MS - LIVE_PROBE_TOOL_BEFORE_SAFETY_MARGIN_MS;
      expect(LIVE_PROBE_KNOWN_HOST_WORST_CASE_MS).toBeLessThan(limit);
      expect(LIVE_PROBE_UNKNOWN_HOST_DEADLINE_MS).toBeLessThan(limit);
    });

    it("a known host that times out on every attempt spends at most the worst case", () => {
      let spent = 0;
      let calls = 0;
      const result = probeAgentHooksLive("/project", {
        hosts: ["claude"],
        resolveCommand: () => "/usr/bin/deft-hook",
        deadlineMs: LIVE_PROBE_WRITE_BUDGET_MS,
        clockMs: () => spent,
        spawnHook: ({ timeoutMs }) => {
          calls += 1;
          spent += timeoutMs;
          return { status: 2, stdout: "", stderr: "", timedOut: true };
        },
      });
      // The first failed fixture stops the host: allow + one retry.
      expect(calls).toBe(LIVE_PROBE_CASE_RETRY_COUNT + 1);
      expect(spent).toBeLessThanOrEqual(LIVE_PROBE_KNOWN_HOST_WORST_CASE_MS);
      expect(spent).toBeLessThan(
        LIVE_PROBE_HOST_TOOL_BEFORE_LIMIT_MS - LIVE_PROBE_TOOL_BEFORE_SAFETY_MARGIN_MS,
      );
      expect(result.hosts[0]).toMatchObject({ host: "claude", status: "timed-out" });
    });

    it("the unknown-host fallback stops at its overall deadline and reports timed-out", () => {
      let spent = 0;
      const result = probeAgentHooksLive("/project", {
        hosts: ["claude", "grok", "cursor", "codex", "agy"],
        resolveCommand: () => "/usr/bin/deft-hook",
        deadlineMs: LIVE_PROBE_UNKNOWN_HOST_DEADLINE_MS,
        clockMs: () => spent,
        spawnHook: ({ timeoutMs, stdin }) => {
          // Every case runs to its clamped timeout without ever finishing.
          spent += timeoutMs;
          return stdin.length > 0
            ? { status: 2, stdout: "", stderr: "", timedOut: true }
            : { status: 0, stdout: "", stderr: "" };
        },
      });
      expect(spent).toBeLessThanOrEqual(LIVE_PROBE_UNKNOWN_HOST_DEADLINE_MS);
      expect(result.code).toBe(1);
      expect(result.hosts).toHaveLength(5);
      for (const entry of result.hosts) expect(entry.status).toBe("timed-out");
      for (const entry of result.cases) expect(entry.issue).toBe("timed-out");
      expect(result.cases.some((entry) => /deadline/.test(entry.detail))).toBe(true);
    });

    it("clamps each attempt to the time left before the deadline", () => {
      let spent = 0;
      const seen: number[] = [];
      probeAgentHooksLive("/project", {
        hosts: ["claude"],
        resolveCommand: () => "/usr/bin/deft-hook",
        deadlineMs: 5_000,
        clockMs: () => spent,
        spawnHook: ({ timeoutMs }) => {
          seen.push(timeoutMs);
          spent += timeoutMs;
          return { status: 2, stdout: "", stderr: "", timedOut: true };
        },
      });
      expect(seen).toEqual([LIVE_PROBE_CASE_TIMEOUT_MS, 1_000]);
    });

    it("returns the resolved hook-command identity (path, size, mtime)", () => {
      const result = probeAgentHooksLive("/project", {
        hosts: ["claude"],
        resolveCommand: () => "/usr/bin/deft-hook",
        statCommand: () => ({ size: 12, mtimeMs: 3456.9 }),
        spawnHook: ({ stdin }) => ({
          status: 0,
          stdout: stdin.includes("Task")
            ? '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"x"}}'
            : "",
          stderr: "",
        }),
      });
      expect(result.commandIdentity).toEqual({
        path: "/usr/bin/deft-hook",
        size: 12,
        mtimeMs: 3456,
      });
    });
  });

  it.each([
    ["without stderr", ""],
    ["with stderr", "permission denied"],
  ])("reports a failed hook process %s", (_label, stderr) => {
    const result = probeAgentHooksLive("/project", {
      hosts: ["cursor"],
      resolveCommand: () => "/usr/bin/deft-hook",
      spawnHook: () => ({ status: 3, stdout: "", stderr }),
    });

    expect(result.cases[0]).toMatchObject({ issue: "spawn-failed" });
    if (stderr) expect(result.cases[0]?.detail).toContain(stderr);
  });

  describe("agy (#7347)", () => {
    const run = (allow: string, deny: string) =>
      probeAgentHooksLive("/project", {
        hosts: ["agy"],
        resolveCommand: () => "/usr/bin/deft-hook",
        spawnHook: ({ stdin }) => ({
          status: 0,
          stdout: stdin.includes("read_file") ? allow : deny,
          stderr: "",
        }),
      });

    it("sends agy-shaped fixtures and accepts one explicit allow and a deny with a reason", () => {
      const stdins: string[] = [];
      const result = probeAgentHooksLive("/project", {
        hosts: ["agy"],
        resolveCommand: () => "/usr/bin/deft-hook",
        spawnHook: ({ stdin }) => {
          stdins.push(stdin);
          return {
            status: 0,
            stdout: stdin.includes("read_file")
              ? '{"decision":"allow"}'
              : '{"decision":"deny","reason":"no"}',
            stderr: "",
          };
        },
      });
      expect(result.code).toBe(0);
      expect(stdins.map((text) => JSON.parse(text).toolCall.name)).toEqual([
        "read_file",
        "invoke_subagent",
      ]);
    });

    it("rejects empty allow output, which agy treats as a host fail-open", () => {
      const result = run("", '{"decision":"deny","reason":"no"}');
      expect(result.code).toBe(1);
      expect(result.cases[0]).toMatchObject({ host: "agy", fixture: "allow" });
    });

    it("rejects a wrong allow decision and a deny without a reason", () => {
      expect(run('{"decision":"ask"}', '{"decision":"deny","reason":"no"}').cases[0]).toMatchObject(
        { fixture: "allow", issue: "missing-allow" },
      );
      expect(run('{"decision":"allow"}', '{"decision":"deny"}').cases[0]).toMatchObject({
        fixture: "deny",
        issue: "missing-deny",
      });
    });
  });

  it("escapes percent signs for Windows cmd shell arguments", () => {
    expect(quoteWindowsCmdArg("C:/Repos/deft%directive")).toBe("C:/Repos/deft%%directive");
    expect(quoteWindowsCmdArg("C:/Repos/with spaces")).toBe('"C:/Repos/with spaces"');
    expect(quoteWindowsCmdArg('C:/Repos/"quoted"')).toBe('"C:/Repos/""quoted"""');
  });
});
