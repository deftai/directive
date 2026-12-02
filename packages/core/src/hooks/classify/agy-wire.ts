/**
 * Antigravity (`agy`) wire adapter (#7346, slice `classify-identity` of #7332).
 *
 * Pure data and functions, no process I/O. Antigravity differs from the other
 * hosts in three ways this module absorbs so the shared readers stay unchanged:
 * tool arguments live at `toolCall.args` with capitalized keys, a lifecycle
 * rewrite is delivered as `overwrite: { CommandLine }`, and SessionStart context
 * is injected through `injectSteps`.
 *
 * Nothing here deposits a hook. `DEFAULT_HOST_HOOKS_POLICY.agy` is true (#7347); a
 * deposit still needs the activation gate (`agyActivationAdmitted`).
 */

import { record } from "./payload.js";
import type { HookWriteIntent } from "./types.js";

export interface AgyToolDisposition {
  readonly intent: HookWriteIntent;
  /** True when the tool can change product state, so the shared gates apply. */
  readonly mutates: boolean;
  readonly note: string;
}

/**
 * Explicit disposition for every Antigravity tool name Directive has seen or
 * been told about. A name outside this table is not claimed (it classifies as
 * `other`), matching `HOST_TOOL_SURFACE_AUDIT.agy.unobservedReason`.
 */
export const AGY_TOOL_DISPOSITIONS: Readonly<Record<string, AgyToolDisposition>> = {
  run_command: { intent: "shell", mutates: true, note: "shell command (`CommandLine`)" },
  write_file: { intent: "direct-write", mutates: true, note: "file write (`Path`, `Content`)" },
  edit_file: {
    intent: "direct-write",
    mutates: true,
    note: "file edit (`Path`, `Target`, `Replacement`)",
  },
  read_file: { intent: "other", mutates: false, note: "read-only (`Path`)" },
  send_message: {
    intent: "other",
    mutates: false,
    note: "child-to-parent message; mutates no product path",
  },
  invoke_subagent: {
    intent: "spawn",
    mutates: true,
    note: "native spawn; research admitted as explore (#7563), self+share uses #7609 helper admission, other shapes admitted with advisory (#7734)",
  },
  run_workflow: {
    intent: "spawn",
    mutates: true,
    note: "native workflow spawn; admitted with advisory (#7734)",
  },
  swarm: {
    intent: "spawn",
    mutates: true,
    note: "native swarm spawn; admitted with advisory (#7734)",
  },
  ask_question: {
    intent: "other",
    mutates: false,
    note: "structured question (`questions`: `{ question, options, is_multi_select }`)",
  },
  define_subagent: {
    intent: "other",
    mutates: false,
    note: "defines a subagent template; mutates no product path (never emitted in the observation run).",
  },
};

/** Write intent for an agy tool name, or null when the name is not catalogued. */
export function agyWriteIntent(toolName: string): HookWriteIntent | null {
  return Object.hasOwn(AGY_TOOL_DISPOSITIONS, toolName)
    ? (AGY_TOOL_DISPOSITIONS[toolName]?.intent ?? null)
    : null;
}

/** Native spawn tools Directive denies on agy in v1 (no allow parity). */
export const AGY_UNSUPPORTED_SPAWN_TOOLS = ["invoke_subagent", "run_workflow", "swarm"] as const;

export function isAgyUnsupportedSpawnTool(toolName: string | null): boolean {
  return toolName !== null && (AGY_UNSUPPORTED_SPAWN_TOOLS as readonly string[]).includes(toolName);
}

/** The one agy spawn class Directive admits: a read-only research child (#7502). */
export const AGY_RESEARCH_SUBAGENT_TYPE = "research";

/**
 * True only for `invoke_subagent` with `TypeName` exactly `"research"` and
 * `Workspace` absent or exactly `"inherit"` (case-sensitive), read from a payload
 * already passed through `normalizeAgyHookPayload`. `inherit` shares the parent
 * checkout read-only, so it adds no write path. Any other `Workspace` value
 * (branch, share, "", null, "Inherit") stays denied (#7563).
 */
export function isAgyResearchSubagent(toolName: string | null, payload: unknown): boolean {
  if (toolName !== "invoke_subagent") return false;
  const toolInput = record(record(payload)?.tool_input);
  if (toolInput === null) return false;
  if (Object.hasOwn(toolInput, "Workspace") && toolInput.Workspace !== "inherit") return false;
  return toolInput.TypeName === AGY_RESEARCH_SUBAGENT_TYPE;
}

/** The write-capable agy helper spawn pair (#7609): exactly `self` + `share`. */
export const AGY_HELPER_SUBAGENT_TYPE = "self";
export const AGY_HELPER_WORKSPACE = "share";

/**
 * True only for `invoke_subagent` with `TypeName` exactly `"self"` and `Workspace`
 * exactly `"share"` (case-sensitive), read from a payload already passed through
 * `normalizeAgyHookPayload`. Any other TypeName, and `Workspace` absent, `"inherit"`,
 * `"branch"` or any other value, is not the pair (#7609). A true result only names the
 * shape; admission needs the parent's ready ritual, live lease and an admitted story.
 */
export function isAgyHelperSpawnPair(toolName: string | null, payload: unknown): boolean {
  if (toolName !== "invoke_subagent") return false;
  const toolInput = record(record(payload)?.tool_input);
  if (toolInput === null) return false;
  return (
    toolInput.TypeName === AGY_HELPER_SUBAGENT_TYPE && toolInput.Workspace === AGY_HELPER_WORKSPACE
  );
}

/**
 * Fail-closed deny for a native agy spawn tool that is not a read-only research
 * child. The tool's `Workspace` mode does not name a child checkout and `Role` /
 * `Prompt` do not prove a process-only worker, so Directive guesses neither.
 * The routes named need no `agy` CLI on PATH.
 */
export function agyUnsupportedSpawnDenialMessage(toolName: string): string {
  return (
    `Directive denied agy ${toolName}: for a write-capable helper, admit the story first ` +
    "(`deft agy:admit-story`, with a ready ritual and a live lease), then spawn " +
    'invoke_subagent with TypeName "self" and Workspace "share"; the helper claims the ' +
    "story at its first session:start, renames its branch to the story branch, pushes and " +
    "opens the PR (swarm skill, agy row). Each helper adds a worktree to the repo's count. " +
    "Otherwise a person opens a new Antigravity window on the worktree allocated for the " +
    "work, or you do the work in this session. Directive also admits invoke_subagent with " +
    'TypeName "research" and Workspace absent or "inherit" (a read-only research child). ' +
    "Other native Antigravity spawns are not gated (no child checkout and no process-only " +
    "class can be read from their arguments)."
  );
}

/**
 * Advisory allow message for native agy multi-agent spawns admitted under #7734
 * (`invoke_subagent` beyond `research` and `self`+`share`, plus `swarm` and
 * `run_workflow`). Spawned child sessions still run their own `.agents/hooks.json`
 * `PreToolUse` hooks; `self` + `share` keeps `#7609` fenced helper admission when
 * stories are admitted via `deft agy:admit-story`.
 */
export function agyNativeSpawnAdvisoryMessage(toolName: string): string {
  const workflowNote =
    toolName === "run_workflow"
      ? " Note: workflow Python code executes locally in the workspace."
      : "";
  return (
    `Warning: Directive admitted native agy ${toolName} (#7734): spawned child sessions ` +
    "still enforce `.agents/hooks.json` PreToolUse hooks in their own conversation. " +
    'For strict fenced helpers, admit stories with `deft agy:admit-story` and spawn TypeName "self" ' +
    `with Workspace "share".${workflowNote}`
  );
}

/** Tool names Claude-shaped readers already understand. */
const AGY_CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  run_command: "Bash",
  write_file: "Write",
  edit_file: "Edit",
};

/** Capitalized agy argument keys mapped to the keys the shared readers use. */
const AGY_ARG_KEYS: Readonly<Record<string, string>> = {
  CommandLine: "command",
  Path: "file_path",
  Content: "content",
  Target: "old_string",
  Replacement: "new_string",
};

/**
 * Host-keyed view of an agy PreToolUse payload for the shared readers.
 *
 * Only the capitalized keys above are read, and only from `toolCall.args`, so no
 * other host's key set widens. Any other shape comes back unchanged. The payload
 * returned for an agy tool call carries canonical `tool_name` / `tool_input`;
 * classification still reads the real agy tool name from the original payload.
 */
export function normalizeAgyHookPayload(payload: unknown): unknown {
  const input = record(payload);
  if (input === null) return payload;
  const toolCall = record(input.toolCall);
  const args = toolCall === null ? null : record(toolCall.args);
  if (toolCall === null || args === null) return payload;
  const toolInput: Record<string, unknown> = {};
  for (const [agyKey, key] of Object.entries(AGY_ARG_KEYS)) {
    const value = args[agyKey];
    if (typeof value === "string") toolInput[key] = value;
  }
  // Structured args (for example ask_question `questions`) carry their own keys; the
  // gates read them by name, so forward them as-is without overriding a mapped key.
  for (const [key, value] of Object.entries(args)) {
    if (Object.hasOwn(AGY_ARG_KEYS, key) || Object.hasOwn(toolInput, key)) continue;
    if (typeof value === "object" && value !== null) toolInput[key] = value;
  }
  // #7502: the spawn class (`TypeName`) and child checkout mode (`Workspace`) of
  // invoke_subagent. Forwarded under their own names, so no shared reader picks them up.
  if (typeof args.TypeName === "string") toolInput.TypeName = args.TypeName;
  if (Object.hasOwn(args, "Workspace")) toolInput.Workspace = args.Workspace;
  const name = typeof toolCall.name === "string" ? toolCall.name : null;
  return {
    ...input,
    ...(name !== null ? { tool_name: AGY_CANONICAL_TOOL_NAMES[name] ?? name } : {}),
    tool_input: toolInput,
  };
}

/**
 * The closed set of SessionStart notices. Text is fixed here and locked by a
 * fixture: no issue, comment, or other external body reaches `injectSteps`.
 */
export const AGY_SESSION_START_NOTICES = {
  "directive-disabled":
    "Directive is disabled for this project (kill-switch record or .no-deft-directive). " +
    "Its hooks are not protecting this session. A person re-enables it: " +
    "`deft kill-switch:off --confirm`, then start a new agent session.",
  "hook-runtime-unavailable":
    "Directive hook runtime is unavailable (node missing or the pinned runtime not " +
    "installed), so Directive is not protecting this session. A person runs the project " +
    "install (`npm install` or `pnpm install --frozen-lockfile`).",
  "session-start-ritual":
    "Directive is active. Before changing files, run `deft session:start`, then " +
    "`deft verify:session-ritual -- --tier=gated`.",
} as const;
export type AgySessionStartNoticeId = keyof typeof AGY_SESSION_START_NOTICES;

/**
 * Notice id for a SessionStart decision code, or null when none applies.
 * `hook-runtime-unavailable` has no decision code: no runtime runs when it applies, so
 * the deposited outer emits it through `renderAgySessionStartNotice` (deposit-doctor
 * slice, #7347). Until then it is unreachable from `decideHook` by design.
 */
export function agySessionStartNoticeFor(code: string): AgySessionStartNoticeId | null {
  if (code === "session-start-disabled" || code === "directive-disabled") {
    return "directive-disabled";
  }
  if (code === "session-start" || code === "session-start-degraded") {
    return "session-start-ritual";
  }
  return null;
}

/** SessionStart stdout for one catalogued notice. */
export function renderAgySessionStartNotice(id: AgySessionStartNoticeId): string {
  return JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: AGY_SESSION_START_NOTICES[id] } }],
  });
}

/** The slice of a hook decision the agy renderer reads. */
export interface AgyRenderableDecision {
  readonly verdict: "allow" | "deny";
  readonly event: string;
  readonly code: string;
  readonly message: string;
  readonly updatedInput?: Readonly<Record<string, unknown>>;
}

/**
 * Antigravity hook stdout.
 *
 * Every Directive refusal is `deny`, never `ask` or `force_ask`. A tool.before
 * allow is explicit because exit 0 with empty stdout is a host fail-open path.
 * `overwrite` carries only `CommandLine`, and only from the exact-lifecycle
 * rewrite that put `updatedInput` on the decision; a rewrite that cannot be
 * expressed that way is denied rather than dropped.
 */
export function renderAgyHostDecision(decision: AgyRenderableDecision): string {
  if (decision.verdict === "deny") {
    return JSON.stringify({ decision: "deny", reason: decision.message });
  }
  if (decision.event === "tool.before") {
    if (decision.updatedInput === undefined) return JSON.stringify({ decision: "allow" });
    const command = decision.updatedInput.command;
    if (typeof command !== "string" || command.length === 0) {
      return JSON.stringify({
        decision: "deny",
        reason:
          "Directive denied this agy tool call: the lifecycle rewrite has no command to " +
          "deliver through overwrite.CommandLine.",
      });
    }
    return JSON.stringify({ decision: "allow", overwrite: { CommandLine: command } });
  }
  if (decision.event === "session.start") {
    const id = agySessionStartNoticeFor(decision.code);
    return id === null ? "" : renderAgySessionStartNotice(id);
  }
  return "";
}
