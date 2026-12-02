import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTALLATION_RECOVERY_GUIDANCE } from "@deftai/directive-core/dist/install-health/constants.js";
import type { CheapInSyncResult } from "@deftai/directive-core/dist/install-health/types.js";
import {
  DEFT_DIRECTIVE_DISABLE_FLAG_NAME,
  resolveAbsoluteGitDir,
} from "@deftai/directive-core/dist/policy/deft-directive-disable.js";
import { writeKillSwitchRecord } from "@deftai/directive-core/dist/policy/kill-switch-record.js";
import {
  fixtureCaseById,
  fixtureCasesFor,
  HOOK_FIXTURE_CASES,
  mergeHookDispatchEnviron,
} from "@deftai/directive-core/hooks";
import {
  applyWorktreeOccupancy,
  canonicalHostSessionId,
  occupancyPath,
} from "@deftai/directive-core/session";
import { afterAll, describe, expect, it } from "vitest";
import { PIN_MISMATCH_PROJECT_PM_RECOVERY_GUIDANCE } from "../../core/src/install-health/constants.js";
import {
  PIN_MISMATCH_RETRY_LINE,
  PIN_MISMATCH_ROOT_LABEL,
} from "../../core/src/install-health/pin-mismatch-guidance.js";
import { resolveCanonicalVerb } from "./dispatch.js";
import {
  DEFAULT_STDIN_EMPTY_RETRY_MS,
  parseArgs,
  parsePayload,
  readStdinHardened,
  run,
  STDIN_EMPTY_RETRY_INTERVAL_MS,
} from "./hook-dispatch.js";

describe("hook-dispatch CLI", () => {
  it("threads stdin env bag over process env for per-spawn pins (#4393)", () => {
    const payload = {
      tool_name: "spawn_subagent",
      tool_input: { cwd: "/wt", prompt: "implement" },
      env: { DEFT_ACTIVE_SCOPE: "xbrief/active/b-story.xbrief.json" },
    };
    expect(mergeHookDispatchEnviron(payload, { DEFT_SESSION_ID: "parent" })).toEqual({
      DEFT_SESSION_ID: "parent",
      DEFT_ACTIVE_SCOPE: "xbrief/active/b-story.xbrief.json",
    });
    expect(
      mergeHookDispatchEnviron({ tool_name: "Read" }, { DEFT_SESSION_ID: "parent" }),
    ).toBeUndefined();

    const out: string[] = [];
    const code = run(["--host", "grok", "--event", "tool.before", "--project-root=/project"], {
      readStdin: () =>
        JSON.stringify({
          tool_name: "spawn_subagent",
          tool_input: { cwd: "/wt", prompt: "implement" },
          env: { DEFT_ACTIVE_SCOPE: "b-story.xbrief.json", DEFT_SESSION_ID: "parent-1" },
        }),
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ decision: "deny" });
  });

  it("lands Grok PreToolUse process_only onto tool_input (#4315)", () => {
    const parsed = parsePayload(
      JSON.stringify({
        hookEventName: "pre_tool_use",
        hook_event_name: "PreToolUse",
        toolName: "spawn_subagent",
        toolInput: {
          subagent_type: "general-purpose",
          process_only: true,
          cwd: "/dest",
          prompt: "critic",
        },
      }),
    );
    const payload = parsed.payload as {
      tool_input?: { process_only?: boolean; subagent_type?: string };
    };
    expect(payload.tool_input?.process_only).toBe(true);
    expect(payload.tool_input?.subagent_type).toBe("general-purpose");

    const out: string[] = [];
    const code = run(["--host", "grok", "--event", "tool.before", "--project-root=/project"], {
      readStdin: () =>
        JSON.stringify({
          hookEventName: "pre_tool_use",
          toolName: "spawn_subagent",
          toolInput: {
            subagent_type: "general-purpose",
            process_only: true,
            prompt: "critic",
          },
        }),
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(code).toBe(0);
    const wire = JSON.parse(out.join("")) as { decision?: string; reason?: string };
    expect(wire.decision).toBe("deny");
    expect(wire.reason).toMatch(/process_only critic spawn requires tool_input.cwd/);
    expect(wire.reason).not.toMatch(/No active xBRIEF/);
  });

  it("parses the provider-neutral host/event contract", () => {
    expect(
      parseArgs(["--host", "grok", "--event", "tool.before", "--project-root=/project"]),
    ).toEqual({ host: "grok", event: "tool.before", projectRoot: "/project" });
    expect(parseArgs(["--host", "codex", "--event", "session.start"])).toEqual({
      host: "codex",
      event: "session.start",
    });
    expect(parseArgs(["--host", "cursor", "--event", "session.compact"])).toEqual({
      host: "cursor",
      event: "session.compact",
    });
    expect(parseArgs(["--host", "cursor", "--event", "prompt.submit"])).toEqual({
      host: "cursor",
      event: "prompt.submit",
    });
    expect(parseArgs(["--host", "cursor", "--event", "agent.response"])).toEqual({
      host: "cursor",
      event: "agent.response",
    });
  });

  it("rejects unsupported providers and events as configuration errors", () => {
    expect(parseArgs(["--host", "opencode", "--event", "tool.before"]).error).toContain(
      "unsupported host",
    );
    expect(parseArgs(["--host", "grok", "--event", "tool.after"]).error).toContain(
      "unsupported event",
    );
  });

  it("covers inline flags and missing/unknown argument diagnostics", () => {
    expect(parseArgs(["--host=cursor", "--event=session.start"])).toEqual({
      host: "cursor",
      event: "session.start",
    });
    expect(parseArgs([]).error).toBe("--host is required");
    expect(parseArgs(["--host", "claude"]).error).toBe("--event is required");
    expect(parseArgs(["--host"]).error).toContain("expected one argument");
    expect(parseArgs(["--host", "claude", "--event"]).error).toContain("expected one argument");
    expect(
      parseArgs(["--host", "claude", "--event", "session.start", "--project-root"]).error,
    ).toContain("expected one argument");
    expect(parseArgs(["--bogus"]).error).toContain("unrecognized argument");
  });

  it("fails closed with a Grok-native denial when matched tool input is malformed", () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = run(["--host", "grok", "--event", "tool.before"], {
      readStdin: () => "{bad-json",
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      cwd: () => "/project",
    });

    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ decision: "deny" });
    expect(err).toEqual([]);
  });

  it("fails closed with a Codex-native denial when matched tool input is malformed", () => {
    const out: string[] = [];
    const code = run(["--host", "codex", "--event", "tool.before"], {
      readStdin: () => "{bad-json",
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });

    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
      },
    });
  });

  it("keeps SessionStart non-blocking and injects soft AGENTS re-bind (#3171)", () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = run(["--host", "claude", "--event", "session.start"], {
      readStdin: () => "{}",
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      cwd: () => "/definitely/not/a/repo",
    });

    expect(code).toBe(0);
    // Soft checklist is host-injected on stdout; SessionStart stays exit 0.
    const wire = JSON.parse(out.join("")) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(wire.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(wire.hookSpecificOutput.additionalContext).toContain(
      "Directive soft post-compact AGENTS re-bind (#3171 / #2769)",
    );
    expect(wire.hookSpecificOutput.additionalContext).toContain("non-blocking path");
    expect(err.join("")).toContain("non-blocking path");
  });

  it("uses a payload-derived project root and emits Cursor allow for non-write tools (#2779 / #2864)", () => {
    const out: string[] = [];
    const code = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => JSON.stringify({ tool_name: "Read", workspace_root: "/project" }),
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/fallback",
    });
    expect(code).toBe(0);
    // Cursor failClosed deposits treat empty stdout as failure — allow must be explicit.
    // code is on the wire so agents can distinguish verdict classes without English (#2864).
    expect(JSON.parse(out.join(""))).toEqual({ permission: "allow", code: "not-direct-write" });
  });

  it("returns exit 2 through the CLI error path", () => {
    const err: string[] = [];
    const code = run([], {
      readStdin: () => "",
      writeOut: () => undefined,
      writeErr: (text) => err.push(text),
    });
    expect(code).toBe(2);
    expect(err.join("")).toContain("--host is required");
  });

  it("registers the task-style hook:dispatch alias", () => {
    expect(resolveCanonicalVerb("hook:dispatch")).toBe("hook-dispatch");
  });

  it("tags empty stdin separately from parse failures (#2669)", () => {
    expect(parsePayload("")).toEqual({ payload: {}, context: { stdinEmpty: true } });
    expect(parsePayload("{bad-json")).toEqual({ payload: {}, context: { parseFailed: true } });
  });

  it("strips UTF-8 BOM before JSON.parse (#2734)", () => {
    const writePayload = {
      tool_name: "Write",
      tool_input: { content: "x", file_path: "a.txt" },
      workspace_roots: ["/p"],
    };
    const bomWrite = `\uFEFF${JSON.stringify(writePayload)}`;
    expect(parsePayload(bomWrite)).toEqual({ payload: writePayload, context: {} });
    expect(parsePayload("\uFEFF")).toEqual({ payload: {}, context: { stdinEmpty: true } });
    expect(parsePayload("\uFEFF{bad-json")).toEqual({
      payload: {},
      context: { parseFailed: true },
    });
  });

  it("allows Cursor Write payloads prefixed with UTF-8 BOM (#2734)", () => {
    const out: string[] = [];
    const err: string[] = [];
    const writePayload = {
      tool_name: "Write",
      tool_input: { content: "x", file_path: "a.txt" },
      workspace_roots: ["/project"],
    };
    const code = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => `\uFEFF${JSON.stringify(writePayload)}`,
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      cwd: () => "/project",
    });
    expect(code).toBe(0);
    const rendered = out.join("");
    expect(rendered).not.toContain("not valid JSON");
    expect(rendered).not.toContain("omitted a recognizable tool name");
    if (rendered.length > 0) {
      expect(JSON.parse(rendered).user_message).toContain("Write");
    }
  });

  it("synthesizes Cursor free-form ApplyPatch stdin after JSON.parse fails (#2738)", () => {
    const freeFormAdd = [
      "*** Begin Patch",
      "*** Add File: xbrief/proposed/_probe-applypatch-only.txt",
      "+probe",
      "*** End Patch",
    ].join("\n");
    expect(parsePayload(freeFormAdd)).toEqual({
      payload: {
        tool_name: "ApplyPatch",
        tool_input: {
          path: "xbrief/proposed/_probe-applypatch-only.txt",
          patch: freeFormAdd,
        },
      },
      context: {},
    });

    const freeFormUpdate = [
      "*** Begin Patch",
      "*** Update File: src/example.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    expect(parsePayload(freeFormUpdate)).toEqual({
      payload: {
        tool_name: "ApplyPatch",
        tool_input: {
          path: "src/example.ts",
          patch: freeFormUpdate,
        },
      },
      context: {},
    });

    const bomFreeForm = `\uFEFF${freeFormAdd}`;
    expect(parsePayload(bomFreeForm)).toEqual({
      payload: {
        tool_name: "ApplyPatch",
        tool_input: {
          path: "xbrief/proposed/_probe-applypatch-only.txt",
          patch: freeFormAdd,
        },
      },
      context: {},
    });
  });

  it("keeps multi-file and unparseable free-form ApplyPatch fail-closed (#2738)", () => {
    const multiFile = [
      "*** Begin Patch",
      "*** Add File: a.txt",
      "+a",
      "*** Add File: b.txt",
      "+b",
      "*** End Patch",
    ].join("\n");
    expect(parsePayload(multiFile)).toEqual({ payload: {}, context: { parseFailed: true } });

    const addAndUpdate = [
      "*** Begin Patch",
      "*** Add File: a.txt",
      "+a",
      "*** Update File: b.txt",
      "@@",
      "*** End Patch",
    ].join("\n");
    expect(parsePayload(addAndUpdate)).toEqual({ payload: {}, context: { parseFailed: true } });

    const markerOnly = "*** Begin Patch\n*** End Patch";
    expect(parsePayload(markerOnly)).toEqual({ payload: {}, context: { parseFailed: true } });

    const emptyPath = ["*** Begin Patch", "*** Add File: ", "+a", "*** End Patch"].join("\n");
    expect(parsePayload(emptyPath)).toEqual({ payload: {}, context: { parseFailed: true } });

    expect(parsePayload("{bad-json")).toEqual({ payload: {}, context: { parseFailed: true } });

    const addFileWithoutBegin = ["*** Add File: only.txt", "+x"].join("\n");
    expect(parsePayload(addFileWithoutBegin)).toEqual({
      payload: {},
      context: { parseFailed: true },
    });

    // One Add + Delete must not synthesize — policy would only see the Add path.
    const addPlusDelete = [
      "*** Begin Patch",
      "*** Add File: xbrief/proposed/a.xbrief.json",
      "+probe",
      "*** Delete File: src/secret.ts",
      "*** End Patch",
    ].join("\n");
    expect(parsePayload(addPlusDelete)).toEqual({ payload: {}, context: { parseFailed: true } });

    const deleteOnly = ["*** Begin Patch", "*** Delete File: src/a.ts", "*** End Patch"].join("\n");
    expect(parsePayload(deleteOnly)).toEqual({ payload: {}, context: { parseFailed: true } });
  });

  it("allows Cursor JSON ApplyPatch through hook-dispatch (#2738)", () => {
    const payload = {
      tool_name: "ApplyPatch",
      tool_input: {
        path: "xbrief/proposed/_probe-applypatch-only.xbrief.json",
        patch: "*** Begin Patch\n*** Add File: x\n+probe\n*** End Patch",
      },
      workspace_roots: ["/project"],
    };
    const out: string[] = [];
    const code = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => JSON.stringify(payload),
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(code).toBe(0);
    expect(out.join("")).not.toContain("not valid JSON");
  });

  it("allows Cursor free-form ApplyPatch through hook-dispatch without JSON parse denial (#2738)", () => {
    const freeForm = [
      "*** Begin Patch",
      "*** Add File: xbrief/proposed/_probe-applypatch-only.xbrief.json",
      "+probe",
      "*** End Patch",
    ].join("\n");
    const out: string[] = [];
    const err: string[] = [];
    const code = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => freeForm,
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      cwd: () => "/project",
    });
    expect(code).toBe(0);
    const rendered = out.join("");
    expect(rendered).not.toContain("not valid JSON");
    expect(rendered).not.toContain("omitted a recognizable tool name");
  });

  it.skipIf(process.platform !== "win32")(
    "honors explicit --project-root over drive-only payload workspace roots (#2764)",
    () => {
      const payload = {
        tool_name: "Write",
        tool_input: { file_path: "src/a.ts", content: "x" },
        workspace_roots: ["C:"],
        cwd: "C:",
      };
      const out: string[] = [];
      const code = run(
        ["--host=cursor", "--event=tool.before", "--project-root", "C:\\Repos\\deft\\statusreport"],
        {
          readStdin: () => JSON.stringify(payload),
          writeOut: (text) => out.push(text),
          writeErr: () => undefined,
          cwd: () => "C:",
        },
      );
      expect(code).toBe(0);
      expect(out.join("")).not.toMatch(/[A-Za-z]:\\[A-Za-z]:\\/i);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "normalizes doubled-drive --project-root before ritual lookup (#2787)",
    () => {
      const out: string[] = [];
      const code = run(
        [
          "--host=cursor",
          "--event=tool.before",
          "--project-root",
          "C:\\c:\\Repos\\deft\\statusreport",
        ],
        {
          readStdin: () =>
            JSON.stringify({
              tool_name: "Write",
              tool_input: { file_path: "src/a.ts", content: "x" },
            }),
          writeOut: (text) => out.push(text),
          writeErr: () => undefined,
          cwd: () => "C:\\Repos\\deft\\statusreport",
        },
      );
      expect(code).toBe(0);
      expect(out.join("")).not.toMatch(/[A-Za-z]:\\[A-Za-z]:\\/i);
    },
  );

  it("denies Cursor multi-file free-form ApplyPatch as invalid JSON (#2738)", () => {
    const multiFile = [
      "*** Begin Patch",
      "*** Add File: a.txt",
      "+a",
      "*** Add File: b.txt",
      "+b",
      "*** End Patch",
    ].join("\n");
    const out: string[] = [];
    const code = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => multiFile,
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(code).toBe(0);
    const decision = JSON.parse(out.join(""));
    expect(decision.permission).toBe("deny");
    expect(decision.user_message).toContain("not valid JSON");
  });

  it("writes session.compact bookkeeping to stderr (#2113)", () => {
    const err: string[] = [];
    const code = run(["--host=cursor", "--event=session.compact", "--project-root=/project"], {
      readStdin: () => "{}",
      writeOut: () => undefined,
      writeErr: (text) => err.push(text),
      cwd: () => "/project",
    });
    expect(code).toBe(0);
    expect(err.join("")).toMatch(/compaction|ritual/i);
  });

  it("logs Cursor payload keys and distinct empty-stdin messaging (#2669 / #2864)", () => {
    const emptyOut: string[] = [];
    const emptyErr: string[] = [];
    const emptyExit = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => "",
      // Skip wall-clock retry budget; empty path is covered with retries below.
      stdinEmptyRetryMs: 0,
      writeOut: (text) => emptyOut.push(text),
      writeErr: (text) => emptyErr.push(text),
      cwd: () => "/project",
    });
    const emptyDecision = JSON.parse(emptyOut.join(""));
    expect(emptyExit).toBe(0);
    expect(emptyDecision.permission).toBe("deny");
    expect(emptyDecision.code).toBe("stdin-empty");
    expect(emptyDecision.user_message).toContain("stdin was empty");
    expect(emptyErr.join("")).toContain("stdin was empty after empty-read retry budget");

    const unknownOut: string[] = [];
    const unknownErr: string[] = [];
    run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => JSON.stringify({ host_version: "2026.1" }),
      writeOut: (text) => unknownOut.push(text),
      writeErr: (text) => unknownErr.push(text),
      cwd: () => "/project",
    });
    const unknownDecision = JSON.parse(unknownOut.join(""));
    expect(unknownDecision.code).toBe("invalid-input");
    expect(unknownDecision.user_message).toContain("Top-level payload keys: host_version");
    expect(unknownErr.join("")).toContain("Directive hook diagnostic: payload top-level keys");
  });

  it("accepts delayed stdin within the empty-read retry budget (#2864)", () => {
    let calls = 0;
    let clock = 0;
    const taskPayload = JSON.stringify({
      tool_name: "Task",
      tool_input: { subagent_type: "generalPurpose", prompt: "explore" },
      workspace_root: "/project",
    });
    const out: string[] = [];
    const exit = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => {
        calls += 1;
        // First two polls empty (race); third delivers the host payload.
        return calls < 3 ? "" : taskPayload;
      },
      sleepMs: (ms) => {
        clock += ms;
      },
      nowMs: () => clock,
      stdinEmptyRetryMs: DEFAULT_STDIN_EMPTY_RETRY_MS,
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(exit).toBe(0);
    expect(calls).toBeGreaterThanOrEqual(3);
    const decision = JSON.parse(out.join(""));
    // Ritual/scope seams use real project paths; without ready gates this may deny
    // spawn-not-ready — but it must NOT be stdin-empty (payload was accepted).
    expect(decision.code).not.toBe("stdin-empty");
    expect(decision.permission === "allow" || decision.permission === "deny").toBe(true);
  });

  it("denies true empty stdin with code stdin-empty and exit 0 after retries (#2864)", () => {
    let calls = 0;
    let clock = 0;
    const out: string[] = [];
    const exit = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => {
        calls += 1;
        return "";
      },
      sleepMs: (ms) => {
        clock += ms;
      },
      nowMs: () => clock,
      stdinEmptyRetryMs: DEFAULT_STDIN_EMPTY_RETRY_MS,
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(exit).toBe(0);
    expect(calls).toBeGreaterThan(1);
    expect(clock).toBeGreaterThanOrEqual(DEFAULT_STDIN_EMPTY_RETRY_MS);
    const decision = JSON.parse(out.join(""));
    expect(decision).toMatchObject({ permission: "deny", code: "stdin-empty" });
  });

  it("readStdinHardened returns first non-empty poll and leaves true empty as empty (#2864)", () => {
    let n = 0;
    let clock = 0;
    const delayed = readStdinHardened(
      () => {
        n += 1;
        return n === 1 ? "" : '{"tool_name":"Task"}';
      },
      {
        emptyRetryMs: 100,
        sleepMs: (ms) => {
          clock += ms;
        },
        nowMs: () => clock,
      },
    );
    expect(delayed).toBe('{"tool_name":"Task"}');
    expect(n).toBe(2);

    n = 0;
    clock = 0;
    const empty = readStdinHardened(
      () => {
        n += 1;
        return "   ";
      },
      {
        emptyRetryMs: STDIN_EMPTY_RETRY_INTERVAL_MS * 3,
        sleepMs: (ms) => {
          clock += ms;
        },
        nowMs: () => clock,
      },
    );
    expect(empty.trim()).toBe("");
    expect(n).toBeGreaterThan(1);
  });

  it("documents exit 0 for rendered verdicts and exit 2 only for argv errors (#2864)", () => {
    const allowOut: string[] = [];
    const allowExit = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => JSON.stringify({ tool_name: "Read", workspace_root: "/project" }),
      writeOut: (text) => allowOut.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(allowExit).toBe(0);
    expect(JSON.parse(allowOut.join("")).permission).toBe("allow");

    const denyOut: string[] = [];
    const denyExit = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => "",
      stdinEmptyRetryMs: 0,
      writeOut: (text) => denyOut.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(denyExit).toBe(0);
    expect(JSON.parse(denyOut.join("")).permission).toBe("deny");

    const argvErr: string[] = [];
    const argvExit = run(["--host=cursor", "--event=bogus"], {
      readStdin: () => "",
      writeOut: () => undefined,
      writeErr: (text) => argvErr.push(text),
    });
    expect(argvExit).toBe(2);
    expect(argvErr.join("")).toContain("unsupported event");
  });
});

describe("shared hooks fixture corpus (Phase B of #2950)", () => {
  it("imports the core HOOK_FIXTURE_CASES matrix", () => {
    expect(HOOK_FIXTURE_CASES.length).toBeGreaterThanOrEqual(24);
    expect(fixtureCasesFor({ host: "cursor", tool: "Write" }).length).toBeGreaterThanOrEqual(3);
    expect(fixtureCaseById("cursor-posix-applypatch-freeform")?.raw).toBeDefined();
  });

  it("parsePayload agrees with every raw fixture case", () => {
    const rawCases = HOOK_FIXTURE_CASES.filter((c) => c.raw !== undefined);
    expect(rawCases.length).toBeGreaterThan(0);
    for (const c of rawCases) {
      const parsed = parsePayload(c.raw as string);
      if (c.expected.stdinEmpty) {
        expect(parsed.context.stdinEmpty, c.id).toBe(true);
      }
      if (c.expected.parseFailed) {
        expect(parsed.context.parseFailed, c.id).toBe(true);
      }
      if (c.expected.parseFailed !== true && c.expected.stdinEmpty !== true) {
        // Successful free-form / BOM JSON synthesis — CLI and core share the same parse.
        expect(parsed.context.parseFailed, c.id).toBeUndefined();
        expect(parsed.context.stdinEmpty, c.id).toBeUndefined();
      }
    }
  });

  it("runs Cursor free-form ApplyPatch fixture without JSON parse denial", () => {
    const freeForm = fixtureCaseById("cursor-posix-applypatch-freeform");
    expect(freeForm?.raw).toBeDefined();
    const out: string[] = [];
    const code = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => freeForm?.raw ?? "",
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(code).toBe(0);
    const rendered = out.join("");
    expect(rendered).not.toContain("not valid JSON");
    expect(rendered).not.toContain("omitted a recognizable tool name");
  });

  it("surfaces stdin-empty decision code from the empty-stdin fixture (#2864)", () => {
    const empty = fixtureCaseById("cursor-posix-stdin-empty");
    expect(empty?.raw).toBe("");
    const out: string[] = [];
    const exit = run(["--host=cursor", "--event=tool.before"], {
      readStdin: () => empty?.raw ?? "",
      stdinEmptyRetryMs: 0,
      writeOut: (text) => out.push(text),
      writeErr: () => undefined,
      cwd: () => "/project",
    });
    expect(exit).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({
      permission: "deny",
      code: "stdin-empty",
    });
  });
});

describe("hook-dispatch pin≠installed recovery (#6013 / #5893)", () => {
  function cheapPinMismatch(): CheapInSyncResult {
    return {
      ok: false,
      pinVersion: "0.129.1",
      installedVersion: "0.127.0",
      identityMatch: false,
      readinessValid: false,
      failClosed: true,
      allowSetup: false,
      recoveryGuidance: PIN_MISMATCH_PROJECT_PM_RECOVERY_GUIDANCE,
    };
  }

  it("denies ordinary shells with project PM guidance (not AC9.7 global+repair)", () => {
    const out: string[] = [];
    const code = run(["--host", "grok", "--event", "tool.before", "--project-root=/project"], {
      readStdin: () =>
        JSON.stringify({
          tool_name: "run_terminal_command",
          tool_input: { command: "echo hi" },
        }),
      writeOut: (t) => out.push(t),
      writeErr: () => undefined,
      cwd: () => "/project",
      launchingCheckoutRoot: () => "/project",
      cheapInSync: () => cheapPinMismatch(),
    });
    expect(code).toBe(0);
    const wire = JSON.parse(out.join("")) as { decision?: string; reason?: string };
    expect(wire.decision).toBe("deny");
    const msg = wire.reason ?? "";
    expect(msg).toContain("installed @deftai/directive-runtime 0.127.0 is not the pinned 0.129.1");
    expect(msg).toContain(PIN_MISMATCH_PROJECT_PM_RECOVERY_GUIDANCE);
    expect(msg).toMatch(/npm install|pnpm install/);
    expect(msg).not.toContain(INSTALLATION_RECOVERY_GUIDANCE);
    expect(msg.startsWith("npm i -g")).toBe(false);
  });

  it("keeps install shells fail-closed when pin mismatch is not marked the only fault", () => {
    const out: string[] = [];
    const code = run(["--host", "grok", "--event", "tool.before", "--project-root=/project"], {
      readStdin: () =>
        JSON.stringify({
          tool_name: "run_terminal_command",
          tool_input: { command: "pnpm install --frozen-lockfile" },
        }),
      writeOut: (t) => out.push(t),
      writeErr: () => undefined,
      cwd: () => "/project",
      launchingCheckoutRoot: () => "/project",
      cheapInSync: () => cheapPinMismatch(),
    });
    expect(code).toBe(0);
    const wire = JSON.parse(out.join("")) as { decision?: string; reason?: string };
    expect(wire.decision).toBe("deny");
    expect(wire.reason ?? "").toContain(PIN_MISMATCH_PROJECT_PM_RECOVERY_GUIDANCE);
  });
});

describe("hook-dispatch pin-mismatch recovery admit (#6313)", () => {
  const PIN_LINE = "Directive can't run: the installed @deftai/directive-runtime";

  function cheapResult(pinMismatch: boolean): CheapInSyncResult {
    return pinMismatch
      ? {
          ok: false,
          pinVersion: "0.129.9",
          installedVersion: "0.129.8",
          identityMatch: false,
          readinessValid: false,
          failClosed: true,
          pinMismatchOnly: true,
          allowSetup: false,
          recoveryGuidance: PIN_MISMATCH_PROJECT_PM_RECOVERY_GUIDANCE,
        }
      : {
          ok: true,
          pinVersion: "0.129.9",
          installedVersion: "0.129.9",
          identityMatch: true,
          readinessValid: true,
          failClosed: false,
          pinMismatchOnly: false,
          allowSetup: true,
          recoveryGuidance: null,
        };
  }

  function dispatch(
    command: string,
    cheap: () => CheapInSyncResult,
    workdir?: string,
  ): { decision?: string; reason?: string } {
    const out: string[] = [];
    run(["--host", "grok", "--event", "tool.before", "--project-root=/project"], {
      readStdin: () =>
        JSON.stringify({
          tool_name: "run_terminal_command",
          tool_input: { command, ...(workdir !== undefined ? { cwd: workdir } : {}) },
        }),
      writeOut: (t) => out.push(t),
      writeErr: () => undefined,
      cwd: () => "/project",
      launchingCheckoutRoot: () => "/project",
      cheapInSync: cheap,
    });
    const raw = out.join("").trim();
    return raw.length === 0 ? {} : (JSON.parse(raw) as { decision?: string; reason?: string });
  }

  it("admits pnpm install --frozen-lockfile at the root, then the next command once installed", () => {
    let installed = false;
    const cheap = () => cheapResult(!installed);

    const admitted = dispatch("pnpm install --frozen-lockfile", cheap, "/project");
    expect(admitted.decision).not.toBe("deny");
    expect(admitted.reason ?? "").not.toContain(PIN_LINE);

    installed = true;
    const next = dispatch("echo hi", cheap, "/project");
    expect(next.reason ?? "").not.toContain(PIN_LINE);
  });

  it.each([
    ["any other command", "echo hi", undefined],
    [
      "install chained with another command",
      "pnpm install --frozen-lockfile && echo hi",
      undefined,
    ],
    ["install in a different directory", "pnpm install --frozen-lockfile", "/project/sub"],
    ["install after a directory change", "cd sub && pnpm install --frozen-lockfile", undefined],
    ["the global install", "npm i -g @deftai/directive", undefined],
    ["the repair", "directive install --repair", undefined],
  ])("refuses %s with the same recovery text", (_label, command, workdir) => {
    const wire = dispatch(command, () => cheapResult(true), workdir);
    expect(wire.decision).toBe("deny");
    expect(wire.reason ?? "").toContain(PIN_LINE);
    // #6375: pin mismatch as the only fault shows the root-specific text.
    expect(wire.reason ?? "").toContain(`\n${PIN_MISMATCH_ROOT_LABEL} `);
    expect(wire.reason ?? "").toContain(PIN_MISMATCH_RETRY_LINE);
  });
});

describe("hook-dispatch agy pin-mismatch recovery admit (#7564)", () => {
  const PIN_LINE = "Directive can't run: the installed @deftai/directive-runtime";
  const pinCheap = (): CheapInSyncResult => ({
    ok: false,
    pinVersion: "0.129.9",
    installedVersion: "0.129.8",
    identityMatch: false,
    readinessValid: false,
    failClosed: true,
    pinMismatchOnly: true,
    allowSetup: false,
    recoveryGuidance: PIN_MISMATCH_PROJECT_PM_RECOVERY_GUIDANCE,
  });

  function dispatchHost(
    host: string,
    payload: Record<string, unknown>,
  ): { decision?: string; reason?: string } {
    const out: string[] = [];
    run(["--host", host, "--event", "tool.before", "--project-root=/project"], {
      readStdin: () => JSON.stringify(payload),
      writeOut: (t) => out.push(t),
      writeErr: () => undefined,
      cwd: () => "/project",
      launchingCheckoutRoot: () => "/project",
      cheapInSync: pinCheap,
    });
    const raw = out.join("").trim();
    return raw.length === 0 ? {} : (JSON.parse(raw) as { decision?: string; reason?: string });
  }

  const agyPayload = (commandLine: string, cwd = "/project"): Record<string, unknown> => ({
    cwd,
    toolCall: { name: "run_command", args: { CommandLine: commandLine } },
  });

  it.each([
    "npm install",
    "npm ci",
    "pnpm install --frozen-lockfile",
  ])("admits %s from an agy run_command payload at the project root", (command) => {
    const wire = dispatchHost("agy", agyPayload(command));
    expect(wire.decision).not.toBe("deny");
    expect(wire.reason ?? "").not.toContain(PIN_LINE);
  });

  it.each([
    ["extra package arguments", "npm install lodash", "/project"],
    ["a chained command", "npm install && echo hi", "/project"],
    ["a run outside the project root", "npm install", "/project/sub"],
    ["another command", "echo hi", "/project"],
  ])("still refuses %s on agy", (_label, command, cwd) => {
    const wire = dispatchHost("agy", agyPayload(command, cwd));
    expect(wire.decision).toBe("deny");
    expect(wire.reason ?? "").toContain(PIN_LINE);
  });

  it("leaves a non-agy host recovery unchanged", () => {
    const admitted = dispatchHost("grok", {
      tool_name: "run_terminal_command",
      tool_input: { command: "npm ci", cwd: "/project" },
    });
    expect(admitted.decision).not.toBe("deny");
    const refused = dispatchHost("grok", {
      tool_name: "run_terminal_command",
      tool_input: { command: "npm install lodash", cwd: "/project" },
    });
    expect(refused.decision).toBe("deny");
  });
});

describe("hook-dispatch session.end (#6274)", () => {
  const RAW = "33333333-aaaa-4bbb-8ccc-000000000003";
  const OWNER = canonicalHostSessionId("claude", RAW);
  const okCheap = (): CheapInSyncResult => ({
    ok: true,
    pinVersion: null,
    installedVersion: null,
    identityMatch: true,
    readinessValid: true,
    failClosed: false,
    allowSetup: false,
    recoveryGuidance: null,
  });
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });
  function leasedRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "hook-dispatch-session-end-"));
    roots.push(root);
    execFileSync("git", ["init", "-q"], { cwd: root });
    applyWorktreeOccupancy(root, { sessionId: OWNER, now: new Date() });
    return root;
  }
  function end(
    root: string,
    seams: {
      launchingCheckoutRoot?: () => string | null;
      cheapInSync?: (root: string) => CheapInSyncResult;
      sessionEndRelease?: () => never;
    } = {},
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const code = run(["--host", "claude", "--event", "session.end", `--project-root=${root}`], {
      readStdin: () =>
        JSON.stringify({
          hook_event_name: "SessionEnd",
          reason: "clear",
          session_id: RAW,
          cwd: root,
        }),
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      cwd: () => root,
      stdinEmptyRetryMs: 0,
      launchingCheckoutRoot: seams.launchingCheckoutRoot ?? (() => null),
      cheapInSync: seams.cheapInSync ?? okCheap,
      ...(seams.sessionEndRelease !== undefined
        ? { sessionEndRelease: seams.sessionEndRelease }
        : {}),
    });
    return { code, out: out.join(""), err: err.join("") };
  }

  it("parses --event session.end", () => {
    expect(parseArgs(["--host", "claude", "--event", "session.end"]).event).toBe("session.end");
  });

  it("releases the ending session's own lease, exits 0 and prints nothing on stdout", () => {
    const root = leasedRoot();
    const result = end(root);
    expect(result.code).toBe(0);
    expect(result.out).toBe("");
    expect(result.err.trim().split("\n")).toHaveLength(1);
    expect(existsSync(occupancyPath(root))).toBe(false);
  });

  it("launch-root mismatch releases nothing and prints one diagnostic line", () => {
    const root = leasedRoot();
    const other = mkdtempSync(join(tmpdir(), "hook-dispatch-session-end-other-"));
    roots.push(other);
    const before = readFileSync(occupancyPath(root), "utf8");
    const result = end(root, { launchingCheckoutRoot: () => other });
    expect(result.code).toBe(0);
    expect(result.out).toBe("");
    expect(result.err.trim().split("\n")).toHaveLength(1);
    expect(result.err).toMatch(/launch root/);
    expect(readFileSync(occupancyPath(root), "utf8")).toBe(before);
  });

  it("same-repo linked launch root still releases on session.end (#7351)", () => {
    const root = leasedRoot();
    const other = mkdtempSync(join(tmpdir(), "hook-dispatch-session-end-same-repo-"));
    roots.push(other);
    const out: string[] = [];
    const err: string[] = [];
    const code = run(["--host", "claude", "--event", "session.end", `--project-root=${root}`], {
      readStdin: () =>
        JSON.stringify({
          hook_event_name: "SessionEnd",
          reason: "clear",
          session_id: RAW,
          cwd: root,
        }),
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      cwd: () => root,
      stdinEmptyRetryMs: 0,
      launchingCheckoutRoot: () => other,
      sameRepoGitCommonDir: () => true,
      cheapInSync: okCheap,
    });
    expect(code).toBe(0);
    expect(out.join("")).toBe("");
    expect(err.join("").trim().split("\n")).toHaveLength(1);
    expect(existsSync(occupancyPath(root))).toBe(false);
  });

  it("pin mismatch releases nothing and prints one diagnostic line", () => {
    const root = leasedRoot();
    const before = readFileSync(occupancyPath(root), "utf8");
    const result = end(root, {
      cheapInSync: () => ({ ...okCheap(), ok: false, identityMatch: false, failClosed: true }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("");
    expect(result.err.trim().split("\n")).toHaveLength(1);
    expect(readFileSync(occupancyPath(root), "utf8")).toBe(before);
  });

  it("a thrown release still exits 0", () => {
    const root = leasedRoot();
    const result = end(root, {
      sessionEndRelease: () => {
        throw new Error("boom");
      },
    });
    expect(result.code).toBe(0);
    expect(result.err).toMatch(/release failed/);
    expect(existsSync(occupancyPath(root))).toBe(true);
  });

  it("a stdin read failure still exits 0 and never runs policy", () => {
    const err: string[] = [];
    const out: string[] = [];
    const code = run(["--host", "claude", "--event", "session.end"], {
      readStdin: () => {
        throw new Error("EAGAIN");
      },
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      stdinEmptyRetryMs: 0,
    });
    expect(code).toBe(0);
    expect(out.join("")).toBe("");
    expect(err.join("").trim().split("\n")).toHaveLength(1);
  });
});

// hook-bin checks the untracked disable flag before any install check (AC9.12 step 1, #6620).

const disableRoots: string[] = [];
afterAll(() => {
  for (const root of disableRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A git project pinning 1.2.4 with 1.2.3 installed. */
function mismatchedProject(): string {
  const root = mkdtempSync(join(tmpdir(), "hook-disable-first-"));
  disableRoots.push(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ devDependencies: { "@deftai/directive-runtime": "1.2.4" } }),
  );
  const dir = join(root, "node_modules", "@deftai", "directive-runtime");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@deftai/directive-runtime", version: "1.2.3" }),
  );
  return root;
}

function dispatch(root: string, seams: { cheapInSync?: (r: string) => CheapInSyncResult } = {}) {
  const out: string[] = [];
  let cheapCalls = 0;
  const code = run(["--host", "grok", "--event", "tool.before", `--project-root=${root}`], {
    readStdin: () =>
      JSON.stringify({ tool_name: "run_terminal_command", tool_input: { command: "echo hi" } }),
    writeOut: (t) => out.push(t),
    writeErr: () => undefined,
    cwd: () => root,
    launchingCheckoutRoot: () => "/some/other/checkout",
    stdinEmptyRetryMs: 0,
    cheapInSync: (r) => {
      cheapCalls += 1;
      return (seams.cheapInSync ?? (() => ({}) as CheapInSyncResult))(r);
    },
  });
  return { code, text: out.join(""), cheapCalls: () => cheapCalls };
}

describe("hook-bin: kill record before root and pin checks (#6620 / #6740)", () => {
  it("valid kill record + pin mismatch + root mismatch → disabled allow, no install check", () => {
    const root = mismatchedProject();
    writeKillSwitchRecord(root, {
      gitDir: resolveAbsoluteGitDir(root) ?? "",
      mintedAt: "2026-11-22T00:00:00Z",
      mintedVia: "kill-switch:on",
    });
    const result = dispatch(root);
    expect(result.code).toBe(0);
    expect(result.cheapCalls()).toBe(0);
    expect(result.text).not.toContain("Directive can't run");
    expect(result.text).not.toContain("payload project root does not match");
    // Grok's allow is an empty response; nothing is denied.
    expect(result.text).not.toContain("deny");
  });

  it("a bare root flag does not stop the checks", () => {
    const root = mismatchedProject();
    writeFileSync(join(root, DEFT_DIRECTIVE_DISABLE_FLAG_NAME), "1\n");
    const result = dispatch(root);
    expect(result.text).toContain("payload project root does not match");
  });
});

describe("#7351 same-repo Claude WT and Directive dest admit", () => {
  const OK_CHEAP: CheapInSyncResult = {
    ok: true,
    pinVersion: "0.129.9",
    installedVersion: "0.129.9",
    identityMatch: true,
    readinessValid: true,
    failClosed: false,
    pinMismatchOnly: false,
    allowSetup: true,
    recoveryGuidance: null,
  };

  function runAt(
    projectRoot: string,
    opts: {
      sameRepo: boolean;
      launcherPath?: string;
      launchPinMatch?: boolean | null;
    },
  ): { code: number; text: string } {
    const out: string[] = [];
    const code = run(["--host=claude", "--event=tool.before", `--project-root=${projectRoot}`], {
      readStdin: () =>
        JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: "git status" },
          cwd: projectRoot,
        }),
      writeOut: (t) => out.push(t),
      writeErr: () => undefined,
      cwd: () => projectRoot,
      stdinEmptyRetryMs: 0,
      launchingCheckoutRoot: () => "/repo",
      launcherPath: () => opts.launcherPath,
      cheapInSync: () => OK_CHEAP,
      sameRepoGitCommonDir: () => opts.sameRepo,
      launchInstalledMatchesPayloadPin: () =>
        opts.launchPinMatch === undefined ? null : opts.launchPinMatch,
    });
    return { code, text: out.join("") };
  }

  it("admits a Claude .claude/worktrees payload when common dirs match", () => {
    const result = runAt("/repo/.claude/worktrees/agent-wt", { sameRepo: true });
    expect(result.code).toBe(0);
    expect(result.text).not.toContain("payload project root does not match");
    expect(result.text).not.toContain("foreign-runtime-link");
  });

  it("admits a Directive linked dest payload when common dirs match", () => {
    const result = runAt("/repo/.deft-scratch/worktrees/pr-7351", { sameRepo: true });
    expect(result.code).toBe(0);
    expect(result.text).not.toContain("payload project root does not match");
    expect(result.text).not.toContain("foreign-runtime-link");
  });

  it("refuses other-repo when common dirs do not match", () => {
    const result = runAt("/other-repo/.claude/worktrees/wt", { sameRepo: false });
    expect(result.code).toBe(0);
    expect(result.text).toContain("payload project root does not match");
  });

  it("refuses unresolved common-dir (sameRepo false) without claiming same-repo", () => {
    const result = runAt("/repo/.claude/worktrees/wt", { sameRepo: false });
    expect(result.text).toContain("payload project root does not match");
    expect(result.text).not.toContain("same-repo");
  });

  it("keeps foreign-runtime-link deny ahead of same-repo admit", () => {
    const dest = "/repo/.deft-scratch/worktrees/pr-7351";
    const result = runAt(dest, {
      sameRepo: true,
      launcherPath: `${dest}/node_modules/@deftai/directive-runtime/dist/hook-bin.js`,
    });
    expect(result.text).toContain("foreign-runtime-link");
    expect(result.text).not.toContain("payload project root does not match the launching checkout");
  });

  it("refuses same-repo admit when launch install mismatches payload pin", () => {
    const result = runAt("/repo/.claude/worktrees/agent-wt", {
      sameRepo: true,
      launchPinMatch: false,
    });
    expect(result.code).toBe(0);
    expect(result.text).toContain("launching checkout runtime does not match payload pin");
    expect(result.text).toMatch(/launching checkout|relaunch the host session/i);
  });

  it("does not admit launch-pin recovery when payload overlay fail-closes", () => {
    const out: string[] = [];
    const code = run(
      ["--host=claude", "--event=tool.before", "--project-root=/repo/.claude/worktrees/agent-wt"],
      {
        readStdin: () =>
          JSON.stringify({
            tool_name: "Bash",
            tool_input: { command: "pnpm install --frozen-lockfile" },
            cwd: "/repo",
          }),
        writeOut: (t) => out.push(t),
        writeErr: () => undefined,
        cwd: () => "/repo",
        stdinEmptyRetryMs: 0,
        launchingCheckoutRoot: () => "/repo",
        sameRepoGitCommonDir: () => true,
        launchInstalledMatchesPayloadPin: () => false,
        cheapInSync: (root) =>
          root === "/repo"
            ? OK_CHEAP
            : {
                ...OK_CHEAP,
                ok: false,
                failClosed: true,
                pinMismatchOnly: false,
                identityMatch: true,
                recoveryGuidance: "retire overlay",
              },
      },
    );
    const text = out.join("");
    expect(code).toBe(0);
    expect(text).toMatch(/overlay|materialize-runtime/i);
    expect(text).not.toContain("admitted the launch-runtime recovery");
  });

  it("refuses same-repo admit when launch checkout has a materialize overlay", () => {
    const out: string[] = [];
    const code = run(
      ["--host=claude", "--event=tool.before", "--project-root=/repo/.claude/worktrees/agent-wt"],
      {
        readStdin: () =>
          JSON.stringify({
            tool_name: "Bash",
            tool_input: { command: "git status" },
            cwd: "/repo/.claude/worktrees/agent-wt",
          }),
        writeOut: (t) => out.push(t),
        writeErr: () => undefined,
        cwd: () => "/repo/.claude/worktrees/agent-wt",
        stdinEmptyRetryMs: 0,
        launchingCheckoutRoot: () => "/repo",
        sameRepoGitCommonDir: () => true,
        launchInstalledMatchesPayloadPin: () => true,
        cheapInSync: (root) =>
          root === "/repo"
            ? {
                ...OK_CHEAP,
                ok: false,
                failClosed: true,
                pinMismatchOnly: false,
                identityMatch: true,
                recoveryGuidance: "retire launch overlay",
              }
            : OK_CHEAP,
      },
    );
    const text = out.join("");
    expect(code).toBe(0);
    expect(text).toMatch(/launching checkout has a materialize-runtime overlay/i);
    expect(text).toContain("retire launch overlay");
    expect(text).not.toContain("admitted the launch-runtime recovery");
  });
});

describe("hook-dispatch prompt.submit and the delegation end (#7420)", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });
  function project(): string {
    const root = mkdtempSync(join(tmpdir(), "hook-dispatch-7420-"));
    roots.push(root);
    execFileSync("git", ["init", "-q"], { cwd: root });
    return root;
  }
  function prompt(
    root: string,
    seams: {
      delegateAdapter?: (input: { stdinText: string; projectRoot: string }) => {
        exitCode: 0;
        stdout: string;
        outcome: null;
      };
    },
    host = "claude",
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const code = run(["--host", "claude", "--event", "prompt.submit", `--project-root=${root}`], {
      readStdin: () =>
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "hi" }),
      writeOut: (text) => out.push(text),
      writeErr: (text) => err.push(text),
      cwd: () => root,
      stdinEmptyRetryMs: 0,
      ...seams,
    });
    return { code, out: out.join(""), err: err.join("") };
  }

  it("prints the adapter's additionalContext JSON and exits 0", () => {
    const stdout = `${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "armed" } })}\n`;
    const seen: string[] = [];
    const r = prompt(project(), {
      delegateAdapter: (input) => {
        seen.push(input.stdinText);
        return { exitCode: 0, stdout, outcome: null };
      },
    });
    expect(r.code).toBe(0);
    expect(r.out).toBe(stdout);
    expect(seen).toHaveLength(1);
  });

  it("an ordinary prompt prints nothing and exits 0 (real adapter)", () => {
    const r = prompt(project(), {});
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  });

  it("a throwing adapter exits 0 with one stderr line", () => {
    const r = prompt(project(), {
      delegateAdapter: () => {
        throw new Error("boom");
      },
    });
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect(r.err.trim().split("\n")).toHaveLength(1);
    expect(r.err).toContain("prompt submit");
  });

  it("session.end ends the delegation for the session id; a failure never fails shutdown", () => {
    const root = project();
    const calls: Array<{ reason: string; sid: string | undefined }> = [];
    const endIt = (
      endDelegation: (
        root: string,
        reason: "session-end",
        opts: { hostSessionId?: string },
      ) => never | { ok: true; ended: boolean; record: null },
    ) =>
      run(["--host", "claude", "--event", "session.end", `--project-root=${root}`], {
        readStdin: () =>
          JSON.stringify({ hook_event_name: "SessionEnd", reason: "clear", session_id: "arm-1" }),
        writeOut: () => undefined,
        writeErr: () => undefined,
        cwd: () => root,
        stdinEmptyRetryMs: 0,
        launchingCheckoutRoot: () => null,
        cheapInSync: () => ({
          ok: true,
          pinVersion: null,
          installedVersion: null,
          identityMatch: true,
          readinessValid: true,
          failClosed: false,
          allowSetup: false,
          recoveryGuidance: null,
        }),
        endDelegation: endDelegation as never,
      });
    expect(
      endIt((_root, reason, opts) => {
        calls.push({ reason, sid: opts.hostSessionId });
        return { ok: true, ended: true, record: null };
      }),
    ).toBe(0);
    expect(calls).toEqual([{ reason: "session-end", sid: "arm-1" }]);
    expect(
      endIt(() => {
        throw new Error("store down");
      }),
    ).toBe(0);
  });
});
