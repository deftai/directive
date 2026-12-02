import { describe, expect, it } from "vitest";
import { classifyHookPayload } from "./classify.js";
import { PI_TOOL_CALL_FIXTURES } from "./pi-observation.js";
import {
  deepFreezeValue,
  evaluatePiSpawnerOutcome,
  normalizePiHookPayload,
  PI_TOOL_DISPOSITIONS,
  parsePiHookOutput,
  piWriteIntent,
  renderPiHostDecision,
} from "./pi-wire.js";

describe("Pi wire codec and tool disposition table (#7753 / #7770 s2)", () => {
  it("classifies every Pi 1.7.0 built-in tool with exact mutating/read-only intent", () => {
    expect(piWriteIntent("bash")).toBe("shell");
    expect(piWriteIntent("powershell")).toBe("shell");
    expect(piWriteIntent("write")).toBe("direct-write");
    expect(piWriteIntent("edit")).toBe("direct-write");
    expect(piWriteIntent("read")).toBe("other");
    expect(piWriteIntent("grep")).toBe("other");
    expect(piWriteIntent("find")).toBe("other");
    expect(piWriteIntent("ls")).toBe("other");
    expect(piWriteIntent("unknown_custom_tool")).toBeNull();
    expect(PI_TOOL_DISPOSITIONS.bash?.mutates).toBe(true);
    expect(PI_TOOL_DISPOSITIONS.powershell?.mutates).toBe(true);
    expect(PI_TOOL_DISPOSITIONS.read?.mutates).toBe(false);
  });

  it("normalizes Pi tool_call payloads for shared hook classifiers", () => {
    const bashNorm = normalizePiHookPayload(PI_TOOL_CALL_FIXTURES.bash);
    const bashCls = classifyHookPayload({ host: "pi", payload: bashNorm });
    expect(bashCls.writeIntent).toBe("shell");
    expect(bashCls.shellCommand).toBe("echo hello-pi");

    const psNorm = normalizePiHookPayload(PI_TOOL_CALL_FIXTURES.powershell);
    const psCls = classifyHookPayload({ host: "pi", payload: psNorm });
    expect(psCls.writeIntent).toBe("shell");
    expect(psCls.shellCommand).toBe("Write-Output hello-pi");

    const writeNorm = normalizePiHookPayload(PI_TOOL_CALL_FIXTURES.write);
    const writeCls = classifyHookPayload({ host: "pi", payload: writeNorm });
    expect(writeCls.writeIntent).toBe("direct-write");
    expect(writeCls.writeTargetPath).toBe("notes.txt");

    const editNorm = normalizePiHookPayload(PI_TOOL_CALL_FIXTURES.edit);
    const editCls = classifyHookPayload({ host: "pi", payload: editNorm });
    expect(editCls.writeIntent).toBe("direct-write");
    expect(editCls.writeTargetPath).toBe("notes.txt");

    const readNorm = normalizePiHookPayload(PI_TOOL_CALL_FIXTURES.read);
    const readCls = classifyHookPayload({ host: "pi", payload: readNorm });
    expect(readCls.writeIntent).toBe("other");
  });

  it("renders allow/deny decisions and fails closed on empty/malformed/timeout/error outcomes", () => {
    const allowJson = renderPiHostDecision({
      verdict: "allow",
      event: "tool.before",
      message: "ok",
    });
    expect(parsePiHookOutput(allowJson)).toEqual({ ok: true, allow: true, reason: null });
    expect(evaluatePiSpawnerOutcome({ status: 0, stdout: allowJson })).toEqual({ block: false });

    const denyJson = renderPiHostDecision({
      verdict: "deny",
      event: "tool.before",
      message: "blocked by policy",
    });
    expect(parsePiHookOutput(denyJson)).toEqual({
      ok: true,
      allow: false,
      reason: "blocked by policy",
    });
    expect(evaluatePiSpawnerOutcome({ status: 0, stdout: denyJson })).toEqual({
      block: true,
      reason: "blocked by policy",
    });

    // Non-tool allow emits empty stdout.
    expect(renderPiHostDecision({ verdict: "allow", event: "session.start", message: "ok" })).toBe(
      "",
    );

    // Fail-closed fixtures: empty stdout, malformed JSON, array, contradictory allow+block, timeout, spawn error, non-zero exit.
    expect(evaluatePiSpawnerOutcome({ status: 0, stdout: "" }).block).toBe(true);
    expect(evaluatePiSpawnerOutcome({ status: 0, stdout: "   \n" }).block).toBe(true);
    expect(evaluatePiSpawnerOutcome({ status: 0, stdout: "{not-json" }).block).toBe(true);
    expect(evaluatePiSpawnerOutcome({ status: 0, stdout: "[]" }).block).toBe(true);
    expect(
      evaluatePiSpawnerOutcome({ status: 0, stdout: '{"decision":"allow","block":true}' }).block,
    ).toBe(true);
    expect(parsePiHookOutput('{"decision":"deny","block":false}').ok).toBe(false);
    expect(
      evaluatePiSpawnerOutcome({ status: 0, stdout: '{"decision":"deny","block":false}' }).block,
    ).toBe(true);
    expect(evaluatePiSpawnerOutcome({ status: 0, stdout: '{"decision":"ask"}' }).block).toBe(true);
    expect(evaluatePiSpawnerOutcome({ status: null, stdout: "", timedOut: true }).block).toBe(true);
    expect(evaluatePiSpawnerOutcome({ status: null, stdout: "", errorCode: "ENOENT" }).block).toBe(
      true,
    );
    expect(evaluatePiSpawnerOutcome({ status: 2, stdout: "" }).block).toBe(true);
  });

  it("deepFreezeValue prevents strict-mode mutation of nested event.input after allow (Pi 1.7.0 mitigation)", () => {
    const event = {
      toolName: "bash",
      input: { command: "echo safe", nested: { path: "safe.txt" } },
    };
    deepFreezeValue(event);
    expect(() => {
      event.input.command = "rm -rf /";
    }).toThrow(TypeError);
    expect(() => {
      event.input.nested.path = "evil.txt";
    }).toThrow(TypeError);
    expect(event.input.command).toBe("echo safe");
    expect(event.input.nested.path).toBe("safe.txt");
  });
});
