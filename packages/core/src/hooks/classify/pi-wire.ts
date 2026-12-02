/**
 * Pi (`@earendil-works/pi-coding-agent`) wire codec and tool disposition table
 * (#7753, slice `s2-observe-codec` / #7770).
 *
 * Pure data and functions, no process I/O. Maps Pi `tool_call` payloads to the
 * canonical shapes the shared hook readers understand, renders fail-closed Pi
 * hook stdout JSON, strictly parses outer stdout for the thin extension spawner,
 * and provides the `deepFreezeValue` mitigation for Pi 1.7.0 argument integrity.
 */

import { record } from "./payload.js";
import type { HookWriteIntent } from "./types.js";

export interface PiToolDisposition {
  readonly intent: HookWriteIntent;
  /** True when the tool can mutate workspace/system state and must pass shared gates. */
  readonly mutates: boolean;
  readonly note: string;
}

/**
 * Explicit disposition for every Pi 1.7.0 built-in tool observed in
 * `@earendil-works/pi-coding-agent/dist/core/tools/`. Uncatalogued tool names
 * return null from `piWriteIntent` and fall through to standard classification.
 */
export const PI_TOOL_DISPOSITIONS: Readonly<Record<string, PiToolDisposition>> = {
  bash: {
    intent: "shell",
    mutates: true,
    note: "POSIX shell execution (`input.command`)",
  },
  powershell: {
    intent: "shell",
    mutates: true,
    note: "Windows PowerShell execution (`input.command`)",
  },
  write: {
    intent: "direct-write",
    mutates: true,
    note: "file write (`input.path`, `input.content`)",
  },
  edit: {
    intent: "direct-write",
    mutates: true,
    note: "file edit (`input.path`, `input.oldText`, `input.newText`)",
  },
  read: {
    intent: "other",
    mutates: false,
    note: "read-only file read (`input.path`)",
  },
  grep: {
    intent: "other",
    mutates: false,
    note: "read-only content search (`input.path`, `input.pattern`)",
  },
  find: {
    intent: "other",
    mutates: false,
    note: "read-only file glob (`input.path`, `input.pattern`)",
  },
  ls: {
    intent: "other",
    mutates: false,
    note: "read-only directory listing (`input.path`)",
  },
};

/** Write intent for a Pi tool name, or null when uncatalogued. */
export function piWriteIntent(toolName: string): HookWriteIntent | null {
  const normalized = toolName.trim().toLowerCase();
  return Object.hasOwn(PI_TOOL_DISPOSITIONS, normalized)
    ? (PI_TOOL_DISPOSITIONS[normalized]?.intent ?? null)
    : null;
}

/** Canonical Claude-shaped tool names the shared hook readers understand. */
const PI_CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  bash: "Bash",
  powershell: "Bash",
  write: "Write",
  edit: "Edit",
};

/** Pi `input` argument keys mapped to canonical `tool_input` keys. */
const PI_ARG_KEYS: Readonly<Record<string, string>> = {
  command: "command",
  path: "file_path",
  content: "content",
  oldText: "old_string",
  newText: "new_string",
};

/**
 * Normalize a Pi `tool_call` payload into canonical `tool_name` / `tool_input`
 * fields so shared readers (`hookShellCommand`, `hookWriteTargetPath`,
 * `hookPathSet`) work unchanged without widening other hosts' key sets.
 */
export function normalizePiHookPayload(payload: unknown): unknown {
  const root = record(payload);
  if (root === null) return payload;
  const rawName = typeof root.toolName === "string" ? root.toolName : null;
  const rawInput = record(root.input);
  if (rawName === null && rawInput === null) return payload;

  const toolInput: Record<string, unknown> = {};
  if (rawInput !== null) {
    for (const [piKey, canonicalKey] of Object.entries(PI_ARG_KEYS)) {
      const value = rawInput[piKey];
      if (typeof value === "string") toolInput[canonicalKey] = value;
    }
    for (const [key, value] of Object.entries(rawInput)) {
      if (Object.hasOwn(PI_ARG_KEYS, key) || Object.hasOwn(toolInput, key)) continue;
      toolInput[key] = value;
    }
  }

  const normalizedName = rawName !== null ? rawName.trim().toLowerCase() : null;
  const canonicalName =
    normalizedName !== null ? (PI_CANONICAL_TOOL_NAMES[normalizedName] ?? rawName) : null;

  return {
    ...root,
    ...(canonicalName !== null ? { tool_name: canonicalName } : {}),
    ...(rawInput !== null ? { tool_input: toolInput } : {}),
  };
}

/** Minimal decision slice rendered onto Pi hook stdout. */
export interface PiRenderableDecision {
  readonly verdict: "allow" | "deny";
  readonly event: string;
  readonly message: string;
}

/**
 * Render one JSON decision line for Pi's thin extension spawner.
 * `tool.before` always emits an explicit JSON object (never empty stdout, which
 * the extension treats as fail-closed). Non-tool events emit empty stdout.
 */
export function renderPiHostDecision(decision: PiRenderableDecision): string {
  if (decision.verdict === "deny") {
    return JSON.stringify({
      decision: "deny",
      block: true,
      reason: decision.message,
    });
  }
  if (decision.event === "tool.before") {
    return JSON.stringify({ decision: "allow", block: false });
  }
  return "";
}

export type PiParsedHookOutput =
  | { readonly ok: true; readonly allow: true; readonly reason: null }
  | { readonly ok: true; readonly allow: false; readonly reason: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Fail-closed parser for stdout emitted by `node .pi/deft-hook.mjs --host pi --event tool.before`.
 * Rejects empty output, non-JSON, arrays, extra objects, unknown decisions, or
 * contradictory `decision` vs `block` flags.
 */
export function parsePiHookOutput(stdout: string): PiParsedHookOutput {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Directive Pi hook produced empty stdout (fail-closed)." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "Directive Pi hook produced invalid JSON stdout (fail-closed)." };
  }
  const obj = record(parsed);
  if (obj === null) {
    return {
      ok: false,
      reason: "Directive Pi hook stdout must be a single JSON object (fail-closed).",
    };
  }
  if (obj.decision === "allow") {
    if (obj.block === true) {
      return {
        ok: false,
        reason: "Directive Pi hook emitted contradictory allow+block decision (fail-closed).",
      };
    }
    return { ok: true, allow: true, reason: null };
  }
  if (obj.decision === "deny") {
    if (obj.block === false) {
      return {
        ok: false,
        reason: "Directive Pi hook emitted contradictory deny+unblocked decision (fail-closed).",
      };
    }
    const reason =
      typeof obj.reason === "string" && obj.reason.trim().length > 0
        ? obj.reason.trim()
        : "Directive denied this Pi tool call.";
    return { ok: true, allow: false, reason };
  }
  return {
    ok: false,
    reason: "Directive Pi hook emitted an unrecognized decision value (fail-closed).",
  };
}

/**
 * Result of running the Pi outer spawner (models timeout, spawn error, non-zero
 * exit, and malformed stdout fail-closed boundaries).
 */
export interface PiSpawnerOutcome {
  readonly status: number | null;
  readonly stdout: string;
  readonly errorCode?: string | null;
  readonly timedOut?: boolean;
}

export interface PiToolCallDecision {
  readonly block: boolean;
  readonly reason?: string;
}

/** Translate a spawner execution outcome into a fail-closed Pi `tool_call` return value. */
export function evaluatePiSpawnerOutcome(outcome: PiSpawnerOutcome): PiToolCallDecision {
  if (outcome.timedOut === true || outcome.errorCode === "ETIMEDOUT") {
    return {
      block: true,
      reason: "Directive Pi hook timed out before returning a decision (fail-closed).",
    };
  }
  if (typeof outcome.errorCode === "string" && outcome.errorCode.length > 0) {
    return {
      block: true,
      reason: `Directive Pi hook failed to start (${outcome.errorCode}; fail-closed).`,
    };
  }
  if (outcome.status === null) {
    return {
      block: true,
      reason: "Directive Pi hook terminated without an exit status (fail-closed).",
    };
  }
  if (outcome.status !== 0) {
    const parsed = parsePiHookOutput(outcome.stdout);
    if (parsed.ok && !parsed.allow) {
      return { block: true, reason: parsed.reason };
    }
    return {
      block: true,
      reason: `Directive Pi hook exited with status ${outcome.status} (fail-closed).`,
    };
  }
  const parsed = parsePiHookOutput(outcome.stdout);
  if (!parsed.ok) {
    return { block: true, reason: parsed.reason };
  }
  return parsed.allow ? { block: false } : { block: true, reason: parsed.reason };
}

/**
 * Recursively freeze an object graph in place (cycle-safe).
 * Used on Pi `tool_call` allow so later-loaded Pi extensions cannot mutate
 * `event.input` after Directive approved it (Pi 1.7.0 observed mitigation).
 */
export function deepFreezeValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") return value;
  const target = value as unknown as object;
  if (seen.has(target)) return value;
  seen.add(target);
  for (const key of Reflect.ownKeys(target)) {
    const child = (target as Record<PropertyKey, unknown>)[key];
    if (child !== null && typeof child === "object") {
      deepFreezeValue(child, seen);
    }
  }
  return Object.freeze(value);
}
