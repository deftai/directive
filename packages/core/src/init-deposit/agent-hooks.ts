import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assertDepositContained } from "../deposit/contain.js";
import { containedRemove, containedRename, containedWrite } from "../fs/contained-write.js";
import { AGY_DIRECTIVE_HOOK_NAME, agyHookOrderFindings } from "../hooks/classify/agy-hook-order.js";
import {
  AGY_ADMISSION_VERDICT,
  type AgyActivationWiring,
  type AgyAdmissionVerdict,
  agyActivationAdmitted,
} from "../hooks/classify/agy-observation.js";
import { PI_ADMISSION_VERDICT, type PiAdmissionVerdict } from "../hooks/classify/pi-observation.js";
import type { HookEvent, HookHost } from "../hooks/dispatcher.js";
import {
  DIRECT_WRITE_HOOK_MATCHER,
  GROK_MUTATION_TOOL_CATALOG,
  KILL_HOOK_MATCHER,
  MCP_HOOK_MATCHER,
  matcherHasLiteralToken,
  SHELL_HOOK_MATCHER,
  SPAWN_HOOK_MATCHER,
} from "../hooks/tools.js";
import {
  HOST_HOOKS_REMOVED_PRINTF_REFUSAL_CAN_CLEAR,
  type HostHooksPolicy,
  isHostHookDepositEnabled,
  loadHostHooksPolicyFromProject,
} from "../policy/host-hooks.js";
import type { InitDepositIo } from "./constants.js";
import { type HookRuntimeTravelSeams, inspectHookRuntimeTravel } from "./hook-runtime-travel.js";
import {
  agyHookCommand,
  hostHookEntryFields,
  hostHookEntryPrefix,
  hostHookEntryText,
  hostHookOuterRelPath,
  hostHookOuterSource,
  isHostHookOuterCommand,
  isManagedAgyHookEntry,
  isManagedPiExtensionSource,
  isPiDepositAdmitted,
  PI_EXTENSION_REL_PATH,
  piExtensionSpawnerSource,
  reconcileLegacyHostHookOuters,
  referencedHostHookOuterNames,
  removeHostHookOuterModules,
  stripAgyHostHookConfig,
  writeHostHookOuterAtomic,
} from "./host-hook-outer.js";

export {
  DIRECT_WRITE_HOOK_MATCHER,
  MCP_HOOK_MATCHER,
  SHELL_HOOK_MATCHER,
  SPAWN_HOOK_MATCHER,
} from "../hooks/tools.js";
export {
  HOST_HOOK_LEGACY_FORWARDER_MARKER,
  HOST_HOOK_LOCATOR_SOURCE,
  HOST_HOOK_MISSING_PIN_PROJECT_PM_GUIDANCE,
  HOST_HOOK_OUTER_PIN_HOOK_BIN_REL,
  HOST_HOOK_OUTER_STABLE_NAME,
  hostHookConfigEntryLines,
  hostHookEntryFields,
  hostHookEntryPrefix,
  hostHookEntryText,
  hostHookLegacyForwarderSource,
  hostHookOuterCommand,
  hostHookOuterContentHash,
  hostHookOuterFileName,
  hostHookOuterRelPath,
  hostHookOuterSha8,
  hostHookOuterSource,
  isHostHookLegacyForwarder,
  isHostHookOuterCommand,
  isManagedPiExtensionSource,
  isPiDepositAdmitted,
  PI_DEPOSIT_WIRING,
  PI_EXTENSION_MARKER,
  PI_EXTENSION_REL_PATH,
  piExtensionSpawnerSource,
} from "./host-hook-outer.js";
/** Legacy bare PATH marker — rewritten to PACKAGE_RELATIVE_HOOK_BIN on deposit (AC9.2). */
export const DEFT_HOOK_COMMAND_MARKER = "deft-hook";
export const LEGACY_DEFT_HOOK_COMMAND_MARKER = "deft hook:dispatch";
/** Package-relative hook invocation (AC9.1) — identical on every OS and PM. */
export const PACKAGE_RELATIVE_HOOK_BIN =
  "node node_modules/@deftai/directive-runtime/dist/hook-bin.js";

/**
 * Prefer package-relative when local runtime hook-bin exists; otherwise keep the
 * working bare PATH command for legacy init/refresh (Greptile wave2c P1).
 */
export function resolveAgentHookCommandBin(projectRoot: string): string {
  const hookBin = join(
    resolve(projectRoot),
    "node_modules",
    "@deftai",
    "directive-runtime",
    "dist",
    "hook-bin.js",
  );
  return existsSync(hookBin) ? PACKAGE_RELATIVE_HOOK_BIN : DEFT_HOOK_COMMAND_MARKER;
}

export const AGENT_HOOK_PATHS = [
  ".claude/settings.json",
  ".grok/hooks/deft.json",
  ".cursor/hooks.json",
  ".codex/hooks.json",
] as const;

/**
 * Where Antigravity reads named-object hooks. Lookup only: it stays out of
 * AGENT_HOOK_PATHS, which every deposit loop walks, because nothing is deposited
 * there until the deposit-doctor slice passes the admission verdict (#7346 / #7332).
 */
export const AGY_HOOK_PATH = ".agents/hooks.json" as const;

/**
 * Grok PreToolUse outer-deny wrapper (#5656 Prefer-A Bound, OVPR / AC9.1).
 * Host schema has no attested failClosed; the wrapper emits Grok's deny
 * envelope when the package-relative hook-bin cannot run (missing module /
 * missing node), crashes, or returns malformed non-empty stdout. Empty
 * stdout + exit 0 remains Grok allow wire. Wrapper-never-starts (missing
 * interpreter / host timeout with no decision) is an explicit host-contract
 * residual — not closed by this deposit.
 *
 * The wrapper invokes PACKAGE_RELATIVE_HOOK_BIN only — never `deft-hook` on PATH.
 */
export const GROK_PRETOOLUSE_WRAPPER_REL_PATH = ".grok/hooks/deft-pretooluse-wrapper.sh";
export const GROK_PRETOOLUSE_WRAPPER_MARKER = "deft-pretooluse-wrapper.sh";
/** Grok resolves relative PreToolUse commands beside deft.json (#5715). */
export const GROK_PRETOOLUSE_WRAPPER_COMMAND = `./${GROK_PRETOOLUSE_WRAPPER_MARKER}`;

/** Relative JS path the wrapper checks before invoking node (AC9.1). */
export const PACKAGE_RELATIVE_HOOK_BIN_JS =
  "node_modules/@deftai/directive-runtime/dist/hook-bin.js";

export const GROK_WRAPPER_DENY_MISSING =
  "Directive denied this tool: package-relative hook-bin is missing " +
  `(${PACKAGE_RELATIVE_HOOK_BIN_JS}) or node cannot run it ` +
  "(#5656 / #3785 / AC9.1). Install @deftai/directive-runtime in this project " +
  "(`npm install` / `directive install --repair`), or disable Grok host hooks " +
  "out of band (`directive policy:disable-host-hooks --host grok --confirm`).";

export const GROK_WRAPPER_DENY_NONDECISION =
  "Directive denied this tool: package-relative hook-bin produced no usable " +
  "decision (#5656 / AC9.1). Crash, non-zero exit, and malformed non-empty " +
  "stdout are non-decisions.";

/** Pure outcome for the Grok outer-deny wrapper (shell script mirrors this). */
export type GrokWrapperOutcome =
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "passthrough"; readonly stdout: string };

/**
 * Evaluate Grok wrapper outcome.
 * `deftHookResolvable` / `deftHookExecutable` mean the package-relative
 * hook-bin.js is present / runnable via node (names kept for call-site
 * compatibility; there is no PATH `deft-hook` resolve).
 */
export function evaluateGrokPretooluseWrapperOutcome(input: {
  readonly deftHookResolvable: boolean;
  readonly deftHookExecutable?: boolean;
  readonly childExitCode: number | null;
  readonly childStdout: string;
}): GrokWrapperOutcome {
  if (!input.deftHookResolvable || input.deftHookExecutable === false) {
    return { kind: "deny", reason: GROK_WRAPPER_DENY_MISSING };
  }
  if (input.childExitCode === null || input.childExitCode !== 0) {
    return { kind: "deny", reason: GROK_WRAPPER_DENY_NONDECISION };
  }
  const stdout = input.childStdout;
  const trimmed = stdout.trim();
  // Grok tool.before allow without advisory is empty stdout (#2864 / renderHostDecision).
  if (trimmed.length === 0) return { kind: "passthrough", stdout: "" };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "deny", reason: GROK_WRAPPER_DENY_NONDECISION };
    }
    const decision = (parsed as Record<string, unknown>).decision;
    if (decision !== "allow" && decision !== "deny") {
      return { kind: "deny", reason: GROK_WRAPPER_DENY_NONDECISION };
    }
  } catch {
    return { kind: "deny", reason: GROK_WRAPPER_DENY_NONDECISION };
  }
  return { kind: "passthrough", stdout };
}

/** POSIX shell deposited beside `.grok/hooks/deft.json` (#5656, OVPR AC9.1). */
export function grokPretooluseWrapperScriptSource(): string {
  const missingJson = JSON.stringify({ decision: "deny", reason: GROK_WRAPPER_DENY_MISSING });
  const nondecisionJson = JSON.stringify({
    decision: "deny",
    reason: GROK_WRAPPER_DENY_NONDECISION,
  });
  const q = (s: string) => s.replace(/'/g, "'\\''");
  const hookJs = PACKAGE_RELATIVE_HOOK_BIN_JS;
  const lines = [
    "#!/usr/bin/env sh",
    "# Grok PreToolUse outer deny when package-relative hook-bin cannot decide",
    "# (#5656 Prefer-A Bound / OVPR AC9.1). Invokes ONLY:",
    `#   node ${hookJs} --host grok --event tool.before`,
    "# Never resolves deft-hook on PATH.",
    "# Residual: if this wrapper never starts (missing sh / host timeout with no",
    "# decision), the host contract still applies — Directive cannot observe that case.",
    "set -eu",
    `DENY_MISSING='${q(missingJson)}'`,
    `DENY_NONDECISION='${q(nondecisionJson)}'`,
    `HOOK_JS="${hookJs}"`,
    "",
    'if [ ! -f "$HOOK_JS" ]; then',
    "  printf '%s\\n' \"$DENY_MISSING\"",
    "  exit 0",
    "fi",
    "if ! command -v node >/dev/null 2>&1; then",
    "  printf '%s\\n' \"$DENY_MISSING\"",
    "  exit 0",
    "fi",
    "",
    // mktemp failure under set -e would exit with no deny envelope (#5656 Greptile P1).
    "TMP=$(mktemp) || { printf '%s\\n' \"$DENY_NONDECISION\"; exit 0; }",
    "trap 'rm -f \"$TMP\"' EXIT INT HUP TERM",
    "set +e",
    'node "$HOOK_JS" --host grok --event tool.before >"$TMP"',
    "CODE=$?",
    "set -e",
    'OUT=$(cat "$TMP" || true)',
    "",
    'if [ "$CODE" -ne 0 ]; then',
    "  printf '%s\\n' \"$DENY_NONDECISION\"",
    "  exit 0",
    "fi",
    "",
    `TRIMMED=$(printf '%s' "$OUT" | tr -d '\\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')`,
    'if [ -z "$TRIMMED" ]; then',
    "  # Empty allow wire for Grok tool.before without advisory.",
    "  exit 0",
    "fi",
    "",
    // Mirror evaluateGrokPretooluseWrapperOutcome: require parseable top-level
    // decision allow|deny. Substring match alone left truncated JSON fail-open.
    "if command -v node >/dev/null 2>&1; then",
    "  if printf '%s' \"$TRIMMED\" | node -e " +
      '\'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{' +
      'try{const j=JSON.parse(s);if(!j||typeof j!=="object"||Array.isArray(j))' +
      'process.exit(1);const d=j.decision;if(d!=="allow"&&d!=="deny")process.exit(1);' +
      "process.exit(0)}catch{process.exit(1)}});'; then",
    "    printf '%s\\n' \"$OUT\"",
    "    exit 0",
    "  fi",
    "  printf '%s\\n' \"$DENY_NONDECISION\"",
    "  exit 0",
    "fi",
    "# No node parser available: non-empty stdout without JSON validation → deny.",
    "printf '%s\\n' \"$DENY_NONDECISION\"",
    "exit 0",
    "",
  ];
  return lines.join("\n");
}

/**
 * Cursor session.start / session.compact deposit timeout (seconds).
 * Windows warm runs measured 4.9s-6.5s, so the old 5s budget killed half of them (#7450).
 */
export const CURSOR_SESSION_HOOK_TIMEOUT_SECONDS = 30;

/**
 * Cursor preToolUse (tool.before) deposit timeout (seconds).
 *
 * Mutation tool.before runs `inspectMutationGates` → gated
 * `verifySessionRitual`, which re-runs non-cacheable agent-hook readiness on
 * every boundary. Live readiness alone has a multi-host fixture ceiling of
 * ~24s (`content/contracts/agent-hook-readiness.md`); the historical deposit
 * default of 5s was below that budget. Under Cursor `failClosed: true`, a
 * host timeout kill surfaces as opaque exit-1 with no Directive decision
 * code (#3246 / related #2864). Keep this above the readiness ceiling plus
 * dispatch overhead so allow/deny can render within the host budget.
 */
export const CURSOR_TOOL_BEFORE_TIMEOUT_SECONDS = 30;

/**
 * Nested Claude/Grok/Codex tool.before deposit timeout (seconds).
 *
 * Same readiness ceiling as CURSOR_TOOL_BEFORE_TIMEOUT_SECONDS: mutation
 * tool.before re-runs gated ritual + live agent-hook readiness (~24s fixture
 * ceiling). Nested hosts were left at 5s after #3246 raised Cursor, so a
 * post-ritual deny rendered after the host kill (#3739).
 */
export const NESTED_TOOL_BEFORE_TIMEOUT_SECONDS = CURSOR_TOOL_BEFORE_TIMEOUT_SECONDS;

/**
 * Nested Claude/Grok/Codex session.start / session.compact / session.end timeout (seconds).
 * For Claude SessionEnd this also raises the host's 1.5s default shutdown budget (#6274).
 * 30s because Windows SessionStart runs measured 4.9s-6.5s against the old 5s (#7450).
 */
export const NESTED_HOOK_TIMEOUT_SECONDS = 30;

export const PI_HOOK_PATH = PI_EXTENSION_REL_PATH;

export type AgentHookPath =
  | (typeof AGENT_HOOK_PATHS)[number]
  | typeof AGY_HOOK_PATH
  | typeof PI_HOOK_PATH;

/**
 * Matchers write merge and non-grok inspect valid() share so they cannot drift (#4692).
 * Grok direct-write registration is the deliberate host===grok exception (#4574):
 * token presence over GROK_MUTATION_TOOL_CATALOG.directWrite, not exact-equality.
 */
const NESTED_PRE_TOOL_MATCHERS = [
  DIRECT_WRITE_HOOK_MATCHER,
  SPAWN_HOOK_MATCHER,
  SHELL_HOOK_MATCHER,
  KILL_HOOK_MATCHER,
  MCP_HOOK_MATCHER,
] as const;

/** Spawn/shell/kill/MCP stay on exact-equality for every nested host, including grok. */
const NESTED_NON_DIRECT_WRITE_MATCHERS = [
  SPAWN_HOOK_MATCHER,
  SHELL_HOOK_MATCHER,
  KILL_HOOK_MATCHER,
  MCP_HOOK_MATCHER,
] as const;

/** Deposit file each supported host reads its PreToolUse registration from. */
export const AGENT_HOOK_PATH_BY_HOST: Readonly<Record<HookHost, AgentHookPath>> = {
  claude: AGENT_HOOK_PATHS[0],
  grok: AGENT_HOOK_PATHS[1],
  cursor: AGENT_HOOK_PATHS[2],
  codex: AGENT_HOOK_PATHS[3],
  agy: AGY_HOOK_PATH,
  pi: PI_HOOK_PATH,
};

export type AgentHookRegistrationStatus = "healthy" | "disabled" | "missing" | "drifted";

/** Whether the host receives a compact/resume hook deposit (#2113). */
export type AgentHookCompactSupport = "deposited" | "unsupported";

/** Whether the host receives a SessionEnd lease-release hook deposit (#6274). */
export type AgentHookSessionEndSupport = "deposited" | "unsupported";

export interface AgentHookInspection {
  readonly host: HookHost;
  readonly path: AgentHookPath;
  readonly status: AgentHookRegistrationStatus;
  readonly detail: string;
  readonly compactSupport: AgentHookCompactSupport;
  readonly sessionEndSupport: AgentHookSessionEndSupport;
  /**
   * True when the SessionEnd registration is present; null when the host has no
   * session-end support or the file could not be read (#6274). Best-effort
   * cleanup: absence does not change `status` (the next session falls back to
   * TTL / manual release).
   */
  readonly sessionEndRegistered: boolean | null;
}

/** Per-host SessionStart registration only (not PreToolUse/compact health). */
export interface SessionStartNoticeInspection {
  readonly host: HookHost;
  readonly registered: boolean;
}

export interface AgentHookDepositResult {
  readonly changed: boolean;
  readonly changedPaths: AgentHookPath[];
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Hook command using the resolved bin for this project. */
function command(bin: string, host: HookHost, event: HookEvent): string {
  return `${bin} --host ${host} --event ${event}`;
}

function isManagedHookCommand(commandText: string): boolean {
  return (
    isHostHookOuterCommand(commandText) ||
    commandText.includes(PACKAGE_RELATIVE_HOOK_BIN) ||
    commandText.includes(DEFT_HOOK_COMMAND_MARKER) ||
    commandText.includes(LEGACY_DEFT_HOOK_COMMAND_MARKER) ||
    isGrokWrapperCommand(commandText)
  );
}

function readConfig(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (cause) {
    throw new Error(
      `${path} is not valid JSON; refusing to overwrite user configuration: ${cause}`,
    );
  }
  const config = object(parsed);
  if (config === null) {
    throw new Error(
      `${path} must contain a JSON object; refusing to overwrite user configuration.`,
    );
  }
  return config;
}

function hooksObject(config: Record<string, unknown>, path: string): Record<string, unknown> {
  if (config.hooks === undefined) return {};
  const hooks = object(config.hooks);
  if (hooks === null) throw new Error(`${path}: hooks must be a JSON object.`);
  return { ...hooks };
}

function eventArray(hooks: Record<string, unknown>, key: string, path: string): unknown[] {
  const value = hooks[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${path}: hooks.${key} must be an array.`);
  return [...value];
}

function nestedCommands(value: unknown): string[] {
  const group = object(value);
  if (group === null || !Array.isArray(group.hooks)) return [];
  return group.hooks.flatMap((candidate) => {
    const hook = object(candidate);
    const text = hostHookEntryText(hook);
    return text === null ? [] : [text];
  });
}

function isManagedNestedGroup(value: unknown): boolean {
  return nestedCommands(value).some(
    (commandText) => isManagedHookCommand(commandText) || isGrokWrapperCommand(commandText),
  );
}

/**
 * Drop only Directive-managed hooks from a nested group, keeping a user's own
 * commands that share the group (#6274 Greptile P1). Returns null when the
 * group is left with no hooks.
 */
function withoutManagedHooks(
  value: unknown,
  isManaged: (commandText: string) => boolean,
): unknown | null {
  const group = object(value);
  if (group === null || !Array.isArray(group.hooks)) return value;
  const kept = group.hooks.filter((candidate) => {
    const commandText = hostHookEntryText(candidate);
    return !(commandText !== null && isManaged(commandText));
  });
  if (kept.length === group.hooks.length) return value;
  return kept.length === 0 ? null : { ...group, hooks: kept };
}

function isManagedNestedGroupForHost(value: unknown, host: NestedHookHost): boolean {
  return nestedCommands(value).some((commandText) => {
    if (host === "grok" && isGrokWrapperCommand(commandText)) return true;
    return isManagedHookCommand(commandText) && commandText.includes(`--host ${host}`);
  });
}

function isManagedCursorEntry(value: unknown): boolean {
  const entry = object(value);
  if (typeof entry?.command !== "string") return false;
  return (
    isManagedHookCommand(entry.command) || entry.command.includes("deft-cursor-hook-adapter.mjs")
  );
}

function isManagedCursorEntryForHost(value: unknown): boolean {
  return isManagedCursorEntry(value);
}

type NestedHookHost = "claude" | "grok" | "codex";

/** Nested hosts deposit pin-local hook-bin for every event, including Grok PreToolUse (#5956-A / AC9.1). */
function nestedToolCommand(bin: string, host: NestedHookHost, event: HookEvent): string {
  return command(bin, host, event);
}

/** True for both ./COMMAND and legacy REL_PATH deposits (marker substring). */
export function isGrokWrapperCommand(value: string): boolean {
  return value.includes(GROK_PRETOOLUSE_WRAPPER_MARKER);
}

function nestedGroup(bin: string, host: NestedHookHost, event: HookEvent, matcher?: string) {
  return {
    ...(event === "tool.before" && matcher !== undefined ? { matcher } : {}),
    hooks: [
      {
        type: "command",
        ...hostHookEntryFields(nestedToolCommand(bin, host, event)),
        timeout:
          event === "tool.before"
            ? NESTED_TOOL_BEFORE_TIMEOUT_SECONDS
            : NESTED_HOOK_TIMEOUT_SECONDS,
      },
    ],
  };
}

function mergeNestedConfig(
  config: Record<string, unknown>,
  path: string,
  host: NestedHookHost,
  bin: string,
  options: { compact?: boolean; sessionEnd?: boolean; promptSubmit?: boolean } = {},
): Record<string, unknown> {
  const hooks = hooksObject(config, path);
  const session = eventArray(hooks, "SessionStart", path).filter(
    (entry) => !isManagedNestedGroup(entry),
  );
  const preTool = eventArray(hooks, "PreToolUse", path).filter(
    (entry) => !isManagedNestedGroup(entry),
  );
  hooks.SessionStart = [...session, nestedGroup(bin, host, "session.start")];
  hooks.PreToolUse = [
    ...preTool,
    ...NESTED_PRE_TOOL_MATCHERS.map((matcher) => nestedGroup(bin, host, "tool.before", matcher)),
  ];
  if (options.compact) {
    const preCompact = eventArray(hooks, "PreCompact", path).filter(
      (entry) => !isManagedNestedGroup(entry),
    );
    const postCompact = eventArray(hooks, "PostCompact", path).filter(
      (entry) => !isManagedNestedGroup(entry),
    );
    hooks.PreCompact = [...preCompact, nestedGroup(bin, host, "session.compact")];
    hooks.PostCompact = [...postCompact, nestedGroup(bin, host, "session.compact")];
  }
  if (options.sessionEnd) {
    const sessionEnd = eventArray(hooks, "SessionEnd", path)
      .map((entry) =>
        withoutManagedHooks(
          entry,
          (commandText) => isManagedHookCommand(commandText) || isGrokWrapperCommand(commandText),
        ),
      )
      .filter((entry) => entry !== null);
    // No matcher: every end reason (clear, logout, prompt_input_exit, other) releases.
    hooks.SessionEnd = [...sessionEnd, nestedGroup(bin, host, "session.end")];
  }
  if (options.promptSubmit) {
    // #7420: no matcher (UserPromptSubmit has none); the delegation arm prompt reads it.
    const promptSubmit = eventArray(hooks, "UserPromptSubmit", path).filter(
      (entry) => !isManagedNestedGroup(entry),
    );
    hooks.UserPromptSubmit = [...promptSubmit, nestedGroup(bin, host, "prompt.submit")];
  }
  return { ...config, hooks };
}

function stripManagedNestedConfig(
  config: Record<string, unknown>,
  path: string,
  host: NestedHookHost,
): Record<string, unknown> {
  const hooks = hooksObject(config, path);
  const nextHooks: Record<string, unknown> = {};
  for (const key of [
    "SessionStart",
    "PreToolUse",
    "PreCompact",
    "PostCompact",
    "SessionEnd",
    "UserPromptSubmit",
  ] as const) {
    if (!(key in hooks)) continue;
    const filtered =
      key === "SessionEnd"
        ? eventArray(hooks, key, path)
            .map((entry) =>
              withoutManagedHooks(entry, (commandText) =>
                isManagedNestedGroupForHost({ hooks: [{ command: commandText }] }, host),
              ),
            )
            .filter((entry) => entry !== null)
        : eventArray(hooks, key, path).filter((entry) => !isManagedNestedGroupForHost(entry, host));
    if (filtered.length > 0) nextHooks[key] = filtered;
  }
  if (Object.keys(nextHooks).length === 0) {
    const { hooks: _hooks, ...rest } = config;
    return rest;
  }
  return { ...config, hooks: nextHooks };
}

function stripManagedCursorConfig(
  config: Record<string, unknown>,
  path: string,
): Record<string, unknown> {
  const hooks = hooksObject(config, path);
  const nextHooks: Record<string, unknown> = {};
  for (const key of [
    "sessionStart",
    "preToolUse",
    "preCompact",
    "beforeSubmitPrompt",
    "afterAgentResponse",
  ] as const) {
    if (!(key in hooks)) continue;
    const filtered = eventArray(hooks, key, path).filter(
      (entry) => !isManagedCursorEntryForHost(entry),
    );
    if (filtered.length > 0) nextHooks[key] = filtered;
  }
  if (Object.keys(nextHooks).length === 0) {
    const { hooks: _hooks, version: _version, ...rest } = config;
    return rest;
  }
  return { ...config, version: 1, hooks: nextHooks };
}

function mergeCursorConfig(
  config: Record<string, unknown>,
  path: string,
  bin: string,
): Record<string, unknown> {
  const hooks = hooksObject(config, path);
  const session = eventArray(hooks, "sessionStart", path).filter(
    (entry) => !isManagedCursorEntry(entry),
  );
  const preTool = eventArray(hooks, "preToolUse", path).filter(
    (entry) => !isManagedCursorEntry(entry),
  );
  const preCompact = eventArray(hooks, "preCompact", path).filter(
    (entry) => !isManagedCursorEntry(entry),
  );
  const beforeSubmit = eventArray(hooks, "beforeSubmitPrompt", path).filter(
    (entry) => !isManagedCursorEntry(entry),
  );
  const afterResponse = eventArray(hooks, "afterAgentResponse", path).filter(
    (entry) => !isManagedCursorEntry(entry),
  );
  hooks.sessionStart = [
    ...session,
    {
      command: command(bin, "cursor", "session.start"),
      timeout: CURSOR_SESSION_HOOK_TIMEOUT_SECONDS,
    },
  ];
  hooks.preToolUse = [
    ...preTool,
    ...NESTED_PRE_TOOL_MATCHERS.map((matcher) => ({
      command: command(bin, "cursor", "tool.before"),
      matcher,
      failClosed: true,
      timeout: CURSOR_TOOL_BEFORE_TIMEOUT_SECONDS,
    })),
  ];
  hooks.preCompact = [
    ...preCompact,
    {
      command: command(bin, "cursor", "session.compact"),
      timeout: CURSOR_SESSION_HOOK_TIMEOUT_SECONDS,
    },
  ];
  hooks.beforeSubmitPrompt = [
    ...beforeSubmit,
    {
      command: command(bin, "cursor", "prompt.submit"),
      timeout: CURSOR_SESSION_HOOK_TIMEOUT_SECONDS,
    },
  ];
  hooks.afterAgentResponse = [
    ...afterResponse,
    {
      command: command(bin, "cursor", "agent.response"),
      timeout: CURSOR_SESSION_HOOK_TIMEOUT_SECONDS,
    },
  ];
  return { ...config, version: 1, hooks };
}

/** The verdict the agy activation gate reads; `undefined` models an absent verdict (#7347). */
export interface AgyActivationGate {
  readonly verdict: AgyAdmissionVerdict | undefined;
}

const COMMITTED_AGY_GATE: AgyActivationGate = { verdict: AGY_ADMISSION_VERDICT };

const AGY_PROBE_PRE = { PreToolUse: [{ matcher: "*", hooks: [{ command: "x" }] }] };

/**
 * Wiring facts the activation gate needs (#7378): the deposited entry name, the
 * per-call outer calls the ordering predicate, and a later-running foreign hook is
 * reported by that predicate.
 */
export function agyActivationWiring(outerSource: string): AgyActivationWiring {
  const later = agyHookOrderFindings(
    JSON.stringify({ [AGY_DIRECTIVE_HOOK_NAME]: AGY_PROBE_PRE, zzzzz: AGY_PROBE_PRE }),
  );
  return {
    depositedName: AGY_DIRECTIVE_HOOK_NAME,
    perCallCallsPredicate: outerSource.includes("agyHookOrderPayloadFindings("),
    laterRewriteDenied: later.some((finding) => finding.name === "zzzzz"),
  };
}

/** True when the committed verdict admits the agy deposit. One gate: #7378's (#7347). */
export function agyDepositAdmitted(
  outerSource: string = hostHookOuterSource(),
  gate: AgyActivationGate = COMMITTED_AGY_GATE,
): boolean {
  return agyActivationAdmitted(
    gate.verdict,
    agyActivationWiring(outerSource),
    AGY_DIRECTIVE_HOOK_NAME,
  );
}

/** Operator text for a halted agy activation (#7347 clause 3). */
export const AGY_ACTIVATION_HALT_DETAIL =
  "agy hook activation is halted: the committed agy admission verdict is failed or absent, or the " +
  "deposited wiring does not match it. Nothing is deposited for agy. Leftover: file an issue under " +
  "#7332 with the verdict from packages/core/src/hooks/classify/agy-observation.ts.";

/**
 * Directive's named agy entry (#7347): SessionStart notice plus PreToolUse over every tool.
 * agy 1.5.18 reads `SessionStart` as flat handlers and `PreToolUse` as matcher groups; a
 * grouped `SessionStart` makes it reject the whole file (#7440).
 */
function agyDirectiveEntry(sha8?: string): Record<string, unknown> {
  return {
    SessionStart: [
      {
        command: sha8 ? agyHookCommand(sha8, "session.start") : agyHookCommand("session.start"),
        timeout: NESTED_HOOK_TIMEOUT_SECONDS,
      },
    ],
    PreToolUse: [
      {
        matcher: "*",
        hooks: [
          {
            command: sha8 ? agyHookCommand(sha8, "tool.before") : agyHookCommand("tool.before"),
            timeout: NESTED_TOOL_BEFORE_TIMEOUT_SECONDS,
          },
        ],
      },
    ],
  };
}

/**
 * Merge Directive's named entry into `.agents/hooks.json` (#7347). Foreign named
 * hooks stay. A hook with Directive's name that is not Directive's is left alone.
 */
export function mergeAgyConfig(
  config: Record<string, unknown>,
  sha8?: string,
): Record<string, unknown> {
  const existing = config[AGY_DIRECTIVE_HOOK_NAME];
  // A foreign hook that uses Directive's name is never overwritten. The file stays as
  // is; inspect reports the registration as drifted and the ordering predicate flags it.
  if (existing !== undefined && !isManagedAgyHookEntry(existing)) return config;
  return { ...config, [AGY_DIRECTIVE_HOOK_NAME]: agyDirectiveEntry(sha8) };
}

function hasAgyRegistration(config: Record<string, unknown>, sha8?: string): boolean {
  const entry = config[AGY_DIRECTIVE_HOOK_NAME];
  if (!isManagedAgyHookEntry(entry)) return false;
  // Exact match with what the deposit writes: commands, the `*` matcher and timeouts.
  return JSON.stringify(entry) === JSON.stringify(agyDirectiveEntry(sha8));
}

function writeJsonIfChanged(
  projectRoot: string,
  path: string,
  payload: Record<string, unknown>,
  kind: "wrote" | "stripped",
): boolean {
  const next = `${JSON.stringify(payload, null, 2)}\n`;
  if (existsSync(path) && readFileSync(path, "utf8") === next) return false;
  // Atomic replace via temp under project root (#2951 / #2980 wave A).
  const parent = dirname(path);
  const tmpName = `${basename(path)}.deft-${process.pid}.tmp`;
  const temporary = join(parent, tmpName);
  try {
    containedWrite({
      root: resolve(projectRoot),
      target: temporary,
      data: next,
      mode: "replace",
      mutation: { kind, path },
    });
    containedRename({
      root: resolve(projectRoot),
      from: temporary,
      to: path,
      mutation: false,
    });
  } catch (err) {
    try {
      containedRemove({ root: resolve(projectRoot), target: temporary, mutation: false });
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
  return true;
}

/**
 * Merge Directive-owned project hook entries without replacing user configuration.
 * #4716: this is the no-swap recovery for missing/drifted registrations. It does
 * not call `runRefreshDeposit` and does not swap `.deft/core`.
 */
export const PI_ACTIVATION_HALT_DETAIL =
  "Pi (.pi/) hook deposit is halted: committed Pi observation verdict does not admit deposit " +
  "(piDepositAdmitted is false). Pi stays documented as CLI-orchestration-only (#7753 / #7772).";

export function writeAgentHookDeposit(
  projectRoot: string,
  io: InitDepositIo = { printf: () => undefined },
  hostHooksPolicy: HostHooksPolicy = loadHostHooksPolicyFromProject(projectRoot),
  travelSeams: HookRuntimeTravelSeams = {},
  agyGate: AgyActivationGate = COMMITTED_AGY_GATE,
  piVerdict: PiAdmissionVerdict | null | undefined = PI_ADMISSION_VERDICT,
): AgentHookDepositResult {
  const changedPaths: AgentHookPath[] = [];
  const strippedPaths: AgentHookPath[] = [];
  const outerSource = hostHookOuterSource();
  // agy deposits only when policy allows it AND the one activation gate admits it (#7347).
  const agyAdmitted = agyDepositAdmitted(outerSource, agyGate);
  // Pi deposits only when policy allows it AND the s2 admission gate admits it (#7772).
  const piAdmitted = isPiDepositAdmitted(piVerdict);
  const depositEnabled = (host: HookHost): boolean =>
    isHostHookDepositEnabled(host, hostHooksPolicy) &&
    (host !== "agy" || agyAdmitted) &&
    (host !== "pi" || piAdmitted);
  const binFor = (host: HookHost): string => hostHookEntryPrefix(host);
  const definitions: Array<{
    host: HookHost;
    path: AgentHookPath;
    merge: (config: Record<string, unknown>, path: string) => Record<string, unknown>;
    strip: (config: Record<string, unknown>, path: string) => Record<string, unknown>;
  }> = [
    {
      host: "claude",
      path: AGENT_HOOK_PATHS[0],
      merge: (config, path) =>
        mergeNestedConfig(config, path, "claude", binFor("claude"), {
          compact: true,
          sessionEnd: true,
          promptSubmit: true,
        }),
      strip: (config, path) => stripManagedNestedConfig(config, path, "claude"),
    },
    {
      host: "grok",
      path: AGENT_HOOK_PATHS[1],
      merge: (config, path) =>
        mergeNestedConfig(config, path, "grok", binFor("grok"), { compact: true }),
      strip: (config, path) => stripManagedNestedConfig(config, path, "grok"),
    },
    {
      host: "cursor",
      path: AGENT_HOOK_PATHS[2],
      merge: (config, path) => mergeCursorConfig(config, path, binFor("cursor")),
      strip: stripManagedCursorConfig,
    },
    {
      host: "codex",
      path: AGENT_HOOK_PATHS[3],
      merge: (config, path) =>
        mergeNestedConfig(config, path, "codex", binFor("codex"), { compact: false }),
      strip: (config, path) => stripManagedNestedConfig(config, path, "codex"),
    },
    {
      host: "agy",
      path: AGY_HOOK_PATH,
      merge: (config) => mergeAgyConfig(config),
      strip: (config) => stripAgyHostHookConfig(config),
    },
  ];

  type PreparedWrite =
    | { mode: "skip" }
    | {
        mode: "merge" | "strip";
        absolute: string;
        path: AgentHookPath;
        payload: Record<string, unknown>;
      };

  const prepared: PreparedWrite[] = definitions.map((definition) => {
    const absolute = join(projectRoot, definition.path);
    assertDepositContained(projectRoot, absolute);
    if (!depositEnabled(definition.host)) {
      if (!existsSync(absolute)) return { mode: "skip" };
      const current = readConfig(absolute);
      const stripped = definition.strip(current, absolute);
      // Nothing of Directive's to remove (agy file with only foreign hooks): keep the user's bytes.
      if (stripped === current) return { mode: "skip" };
      return { mode: "strip", absolute, path: definition.path, payload: stripped };
    }
    return {
      mode: "merge",
      absolute,
      path: definition.path,
      payload: definition.merge(readConfig(absolute), absolute),
    };
  });

  for (const item of prepared) {
    if (item.mode === "skip") continue;
    if (
      writeJsonIfChanged(
        projectRoot,
        item.absolute,
        item.payload,
        item.mode === "strip" ? "stripped" : "wrote",
      )
    ) {
      if (item.mode === "strip") strippedPaths.push(item.path);
      else changedPaths.push(item.path);
    }
  }

  // Pi (.pi/extensions/deft-directive.js, OVPR v261202 / #7772): raw ESM spawner (not JSON).
  {
    const piExtAbs = join(projectRoot, PI_HOOK_PATH);
    assertDepositContained(projectRoot, piExtAbs);
    const expectedPiExt = piExtensionSpawnerSource();
    if (depositEnabled("pi")) {
      const priorPi = existsSync(piExtAbs) ? readFileSync(piExtAbs, "utf8") : null;
      if (priorPi === null || isManagedPiExtensionSource(priorPi)) {
        if (
          priorPi === null ||
          priorPi.replace(/\r\n/g, "\n") !== expectedPiExt.replace(/\r\n/g, "\n")
        ) {
          containedWrite({
            root: resolve(projectRoot),
            target: piExtAbs,
            data: expectedPiExt,
            mode: "replace",
            mutation: { kind: "wrote", path: PI_HOOK_PATH },
          });
          if (!changedPaths.includes(PI_HOOK_PATH)) changedPaths.push(PI_HOOK_PATH);
        }
      }
    } else if (existsSync(piExtAbs)) {
      const priorPi = readFileSync(piExtAbs, "utf8");
      if (isManagedPiExtensionSource(priorPi)) {
        if (
          containedRemove({
            root: projectRoot,
            target: piExtAbs,
            mutation: { path: PI_HOOK_PATH },
          }).removed
        ) {
          if (!strippedPaths.includes(PI_HOOK_PATH)) strippedPaths.push(PI_HOOK_PATH);
        }
      }
    }
  }

  // #5994 / #7697 / AC9.1: deposit stable `<dir>/deft-hook.mjs` atomically, reconcile
  // legacy `deft-hook-<sha8>.mjs` forwarders, and remove legacy Grok `.sh`.
  for (const host of ["claude", "grok", "cursor", "codex", "agy", "pi"] as const) {
    const rel = hostHookOuterRelPath(host);
    const abs = join(projectRoot, rel);
    assertDepositContained(projectRoot, abs);
    const hostPath = AGENT_HOOK_PATH_BY_HOST[host];
    const regAbs = hostPath ? join(projectRoot, hostPath) : null;
    const keep =
      host === "pi"
        ? new Set<string>()
        : regAbs !== null && existsSync(regAbs)
          ? referencedHostHookOuterNames(readConfig(regAbs))
          : new Set<string>();
    if (depositEnabled(host)) {
      const previous = existsSync(abs) ? readFileSync(abs, "utf8") : null;
      if (
        previous === null ||
        previous.replace(/\r\n/g, "\n") !== outerSource.replace(/\r\n/g, "\n")
      ) {
        writeHostHookOuterAtomic(projectRoot, rel, outerSource, "wrote");
        if (hostPath && !changedPaths.includes(hostPath)) changedPaths.push(hostPath);
      }
      const legacy = reconcileLegacyHostHookOuters(projectRoot, host, keep);
      if (
        (legacy.forwarded.length > 0 || legacy.removed.length > 0) &&
        hostPath &&
        !changedPaths.includes(hostPath)
      ) {
        changedPaths.push(hostPath);
      }
    } else {
      const removedOuters = removeHostHookOuterModules(projectRoot, host, keep);
      if (removedOuters.length > 0 && hostPath && !strippedPaths.includes(hostPath)) {
        strippedPaths.push(hostPath);
      }
    }
  }
  const grokWrapperAbs = join(projectRoot, GROK_PRETOOLUSE_WRAPPER_REL_PATH);
  assertDepositContained(projectRoot, grokWrapperAbs);
  if (existsSync(grokWrapperAbs)) {
    if (
      containedRemove({
        root: projectRoot,
        target: grokWrapperAbs,
        mutation: { path: GROK_PRETOOLUSE_WRAPPER_REL_PATH },
      }).removed
    ) {
      if (!strippedPaths.includes(AGENT_HOOK_PATHS[1])) {
        strippedPaths.push(AGENT_HOOK_PATHS[1]);
      }
    }
  }

  const legacyAdapterPaths = [
    ".cursor/hooks/deft-cursor-hook-adapter.mjs",
    ".cursor/hooks/deft-cursor-hook-adapter.test.mjs",
  ] as const;
  let adaptersRemoved = 0;
  for (const relative of legacyAdapterPaths) {
    const absolute = join(projectRoot, relative);
    assertDepositContained(projectRoot, absolute);
    if (containedRemove({ root: projectRoot, target: absolute }).removed) {
      adaptersRemoved += 1;
    }
  }

  if (changedPaths.length > 0) {
    io.printf(`Installed Directive agent hooks: ${changedPaths.join(", ")}\n`);
  }
  if (strippedPaths.length > 0) {
    io.printf(
      `Removed Directive-managed agent hooks (plan.policy.hostHooks opt-out): ${strippedPaths.join(", ")}\n${HOST_HOOKS_REMOVED_PRINTF_REFUSAL_CAN_CLEAR}\n`,
    );
  }
  if (isHostHookDepositEnabled("agy", hostHooksPolicy) && !agyAdmitted) {
    io.printf(`${AGY_ACTIVATION_HALT_DETAIL}\n`);
  }
  if (isHostHookDepositEnabled("pi", hostHooksPolicy) && !piAdmitted) {
    io.printf(`${PI_ACTIVATION_HALT_DETAIL}\n`);
  }
  if (changedPaths.length === 0 && strippedPaths.length === 0 && adaptersRemoved === 0) {
    io.printf("Directive agent hooks already current.\n");
  }
  // #3785: the registration is trackable and the deposit that implements it is
  // born-ignored, so warn when a clone would inherit the fence without a way to
  // obtain the runtime it names.
  const travel = inspectHookRuntimeTravel(
    projectRoot,
    definitions
      .filter((definition) => definition.host !== "agy")
      .map((definition) => ({ host: definition.host, path: definition.path })),
    hostHooksPolicy,
    travelSeams,
  );
  if (travel.warning !== null) io.printf(`${travel.warning}\n`);
  return {
    changed: changedPaths.length + strippedPaths.length + adaptersRemoved > 0,
    changedPaths: [...changedPaths, ...strippedPaths],
  };
}

function hasNestedSessionStart(
  config: Record<string, unknown>,
  host: NestedHookHost,
  bin: string,
): boolean {
  const hooks = object(config.hooks);
  if (hooks === null) return false;
  const session = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  const sessionCommand = command(bin, host, "session.start");
  return session.some((entry) => {
    const group = object(entry);
    if (group === null || group.matcher !== undefined || !Array.isArray(group.hooks)) return false;
    return (
      nestedCommands(entry).includes(sessionCommand) &&
      group.hooks.some((candidate) => {
        const hook = object(candidate);
        return (
          hook !== null &&
          hostHookEntryText(hook) === sessionCommand &&
          hook.timeout === NESTED_HOOK_TIMEOUT_SECONDS
        );
      })
    );
  });
}

function hasCursorSessionStart(config: Record<string, unknown>, bin: string): boolean {
  const hooks = object(config.hooks);
  if (hooks === null || config.version !== 1) return false;
  const session = Array.isArray(hooks.sessionStart) ? hooks.sessionStart : [];
  return session.some(
    (entry) =>
      object(entry)?.command === command(bin, "cursor", "session.start") &&
      object(entry)?.timeout === CURSOR_SESSION_HOOK_TIMEOUT_SECONDS,
  );
}

function hasSessionStartRegistration(
  config: Record<string, unknown>,
  host: HookHost,
  bin: string,
): boolean {
  if (host === "agy") return hasAgyRegistration(config);
  if (host === "pi") return false;
  return host === "cursor"
    ? hasCursorSessionStart(config, bin)
    : hasNestedSessionStart(config, host, bin);
}

/** #3739: nested tool.before health must require the readiness timeout, like Cursor. */
function nestedToolBeforeTimeoutOk(entry: unknown, toolCommand: string): boolean {
  const group = object(entry);
  if (group === null || !Array.isArray(group.hooks)) return false;
  return group.hooks.some((candidate) => {
    const hook = object(candidate);
    return (
      hook !== null &&
      hostHookEntryText(hook) === toolCommand &&
      hook.timeout === NESTED_TOOL_BEFORE_TIMEOUT_SECONDS
    );
  });
}

function hasExactPreToolMatchers(
  preTool: readonly unknown[],
  toolCommand: string,
  matchers: readonly string[],
): boolean {
  return matchers.every((matcher) =>
    preTool.some((entry) => {
      const group = object(entry);
      return (
        group?.matcher === matcher &&
        nestedCommands(entry).includes(toolCommand) &&
        nestedToolBeforeTimeoutOk(entry, toolCommand)
      );
    }),
  );
}

/**
 * Grok direct-write health (#4574): managed tool.before matcher must carry each
 * GROK_MUTATION_TOOL_CATALOG.directWrite token. Not exact-equality on
 * DIRECT_WRITE_HOOK_MATCHER, and not matcher === "write|search_replace".
 */
function hasGrokDirectWriteRegistration(preTool: readonly unknown[], toolCommand: string): boolean {
  return GROK_MUTATION_TOOL_CATALOG.directWrite.every((token) =>
    preTool.some((entry) => {
      const group = object(entry);
      const matcher = group?.matcher;
      return (
        typeof matcher === "string" &&
        nestedCommands(entry).includes(toolCommand) &&
        matcherHasLiteralToken(matcher, token) &&
        nestedToolBeforeTimeoutOk(entry, toolCommand)
      );
    }),
  );
}

function hasNestedRegistration(
  config: Record<string, unknown>,
  host: NestedHookHost,
  bin: string,
  options: { compact?: boolean } = {},
): boolean {
  const hooks = object(config.hooks);
  if (hooks === null) return false;
  const preTool = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const toolCommand = nestedToolCommand(bin, host, "tool.before");
  const compactCommand = command(bin, host, "session.compact");
  const preToolOk =
    host === "grok"
      ? hasGrokDirectWriteRegistration(preTool, toolCommand) &&
        hasExactPreToolMatchers(preTool, toolCommand, NESTED_NON_DIRECT_WRITE_MATCHERS)
      : hasExactPreToolMatchers(preTool, toolCommand, NESTED_PRE_TOOL_MATCHERS);
  const base = hasNestedSessionStart(config, host, bin) && preToolOk;
  if (!base) return false;
  if (!options.compact) return true;
  const preCompact = Array.isArray(hooks.PreCompact) ? hooks.PreCompact : [];
  const postCompact = Array.isArray(hooks.PostCompact) ? hooks.PostCompact : [];
  return (
    preCompact.some((entry) => nestedCommands(entry).includes(compactCommand)) &&
    postCompact.some((entry) => nestedCommands(entry).includes(compactCommand))
  );
}

/** SessionEnd -> `--event session.end` registration (#6274). */
function hasNestedSessionEnd(
  config: Record<string, unknown>,
  host: NestedHookHost,
  bin: string,
): boolean {
  const hooks = object(config.hooks);
  if (hooks === null) return false;
  const sessionEnd = Array.isArray(hooks.SessionEnd) ? hooks.SessionEnd : [];
  const endCommand = command(bin, host, "session.end");
  // A matcher would limit which end reasons release; the deposit has none (#6274).
  return sessionEnd.some(
    (entry) => object(entry)?.matcher === undefined && nestedCommands(entry).includes(endCommand),
  );
}

function isCursorToolBeforeEntry(value: unknown, matcher: string, bin: string): boolean {
  const hook = object(value);
  return (
    hook?.command === command(bin, "cursor", "tool.before") &&
    hook.matcher === matcher &&
    hook.failClosed === true &&
    // #3246: budget must cover gated ritual + live agent-hook readiness.
    hook.timeout === CURSOR_TOOL_BEFORE_TIMEOUT_SECONDS
  );
}

function hasCursorRegistration(config: Record<string, unknown>, bin: string): boolean {
  const hooks = object(config.hooks);
  if (hooks === null || config.version !== 1) return false;
  const preTool = Array.isArray(hooks.preToolUse) ? hooks.preToolUse : [];
  const preCompact = Array.isArray(hooks.preCompact) ? hooks.preCompact : [];
  const beforeSubmit = Array.isArray(hooks.beforeSubmitPrompt) ? hooks.beforeSubmitPrompt : [];
  const afterResponse = Array.isArray(hooks.afterAgentResponse) ? hooks.afterAgentResponse : [];
  return (
    hasCursorSessionStart(config, bin) &&
    NESTED_PRE_TOOL_MATCHERS.every((matcher) =>
      preTool.some((entry) => isCursorToolBeforeEntry(entry, matcher, bin)),
    ) &&
    preCompact.some(
      (entry) => object(entry)?.command === command(bin, "cursor", "session.compact"),
    ) &&
    beforeSubmit.some(
      (entry) =>
        object(entry)?.command === command(bin, "cursor", "prompt.submit") &&
        object(entry)?.timeout === CURSOR_SESSION_HOOK_TIMEOUT_SECONDS &&
        object(entry)?.failClosed !== true,
    ) &&
    afterResponse.some(
      (entry) =>
        object(entry)?.command === command(bin, "cursor", "agent.response") &&
        object(entry)?.timeout === CURSOR_SESSION_HOOK_TIMEOUT_SECONDS &&
        object(entry)?.failClosed !== true,
    )
  );
}

/**
 * PreToolUse matchers a host would actually match against, read from the
 * deposited file rather than regenerated from the constants (#3987).
 *
 * Null means the deposit is absent or unreadable — a different failure with a
 * different remediation, already reported by `inspectAgentHookDeposit`.
 */
export function depositedPreToolUseMatchers(
  projectRoot: string,
  host: HookHost,
): readonly string[] | null {
  const path = join(resolve(projectRoot), AGENT_HOOK_PATH_BY_HOST[host]);
  if (!existsSync(path)) return null;
  if (host === "pi") {
    try {
      const source = readFileSync(path, "utf8");
      return isManagedPiExtensionSource(source) ? ["*"] : null;
    } catch {
      return null;
    }
  }
  let config: Record<string, unknown>;
  try {
    config = readConfig(path);
  } catch {
    return null;
  }
  const matcherOf = (entry: unknown): string[] => {
    const matcher = object(entry)?.matcher;
    return typeof matcher === "string" ? [matcher] : [];
  };
  // agy registers one `*` matcher, which agy reads as every tool (observed, #7345 s16 to
  // s19). The audit treats that matcher as covering every tool name (#7438). No Directive
  // entry in the shared file is an absent deposit, not a coverage gap.
  if (host === "agy") {
    const entry = object(config[AGY_DIRECTIVE_HOOK_NAME]);
    if (entry === null || !isManagedAgyHookEntry(entry)) return null;
    return Array.isArray(entry.PreToolUse) ? entry.PreToolUse.flatMap(matcherOf) : [];
  }
  const hooks = object(config.hooks);
  if (hooks === null) return [];
  if (host === "cursor") {
    const entries = Array.isArray(hooks.preToolUse) ? hooks.preToolUse : [];
    return entries.filter(isManagedCursorEntry).flatMap(matcherOf);
  }
  const entries = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  return entries.filter((entry) => isManagedNestedGroupForHost(entry, host)).flatMap(matcherOf);
}

/** SessionStart-only registration probe for kill-switch doctor notice (#4884). */
export function inspectSessionStartNotice(
  projectRoot: string,
  hostHooksPolicy: HostHooksPolicy = loadHostHooksPolicyFromProject(projectRoot),
): SessionStartNoticeInspection[] {
  return (Object.keys(AGENT_HOOK_PATH_BY_HOST) as HookHost[]).map((host) => {
    if (!isHostHookDepositEnabled(host, hostHooksPolicy)) {
      return { host, registered: false };
    }
    const absolute = join(projectRoot, AGENT_HOOK_PATH_BY_HOST[host]);
    if (!existsSync(absolute)) {
      return { host, registered: false };
    }
    if (host === "pi") {
      try {
        const source = readFileSync(absolute, "utf8");
        return {
          host,
          registered: isManagedPiExtensionSource(source) && source.includes("session_start"),
        };
      } catch {
        return { host, registered: false };
      }
    }
    const config = readConfig(absolute);
    return {
      host,
      registered: hasSessionStartRegistration(config, host, hostHookEntryPrefix(host)),
    };
  });
}

/** Read-only registration probe shared by verify and doctor. */
export function inspectAgentHookDeposit(
  projectRoot: string,
  hostHooksPolicy: HostHooksPolicy = loadHostHooksPolicyFromProject(projectRoot),
  agyGate: AgyActivationGate = COMMITTED_AGY_GATE,
  piVerdict: PiAdmissionVerdict | null | undefined = PI_ADMISSION_VERDICT,
): AgentHookInspection[] {
  const agyAdmitted = agyDepositAdmitted(undefined, agyGate);
  const piAdmitted = isPiDepositAdmitted(piVerdict);
  const binFor = (host: HookHost): string => hostHookEntryPrefix(host);
  const definitions: Array<{
    host: HookHost;
    path: AgentHookPath;
    compactSupport: AgentHookCompactSupport;
    sessionEndSupport: AgentHookSessionEndSupport;
    valid: (config: Record<string, unknown>) => boolean;
    sessionEnd?: (config: Record<string, unknown>) => boolean;
  }> = [
    {
      host: "claude",
      path: AGENT_HOOK_PATHS[0],
      compactSupport: "deposited",
      sessionEndSupport: "deposited",
      valid: (config) =>
        hasNestedRegistration(config, "claude", binFor("claude"), { compact: true }),
      sessionEnd: (config) => hasNestedSessionEnd(config, "claude", binFor("claude")),
    },
    {
      host: "grok",
      path: AGENT_HOOK_PATHS[1],
      compactSupport: "deposited",
      sessionEndSupport: "unsupported",
      valid: (config) => hasNestedRegistration(config, "grok", binFor("grok"), { compact: true }),
    },
    {
      host: "cursor",
      path: AGENT_HOOK_PATHS[2],
      compactSupport: "deposited",
      sessionEndSupport: "unsupported",
      valid: (config) => hasCursorRegistration(config, binFor("cursor")),
    },
    {
      host: "codex",
      path: AGENT_HOOK_PATHS[3],
      compactSupport: "unsupported",
      sessionEndSupport: "unsupported",
      valid: (config) =>
        hasNestedRegistration(config, "codex", binFor("codex"), { compact: false }),
    },
    {
      host: "agy",
      path: AGY_HOOK_PATH,
      compactSupport: "unsupported",
      sessionEndSupport: "unsupported",
      valid: (config) => hasAgyRegistration(config),
    },
    {
      host: "pi",
      path: PI_HOOK_PATH,
      compactSupport: "unsupported",
      sessionEndSupport: "unsupported",
      valid: () => false,
    },
  ];

  return definitions.map((definition) => {
    const absolute = join(projectRoot, definition.path);
    if (
      definition.host === "agy" &&
      isHostHookDepositEnabled("agy", hostHooksPolicy) &&
      !agyAdmitted
    ) {
      return {
        host: definition.host,
        path: definition.path,
        status: "disabled",
        compactSupport: definition.compactSupport,
        sessionEndSupport: definition.sessionEndSupport,
        sessionEndRegistered: null,
        detail: AGY_ACTIVATION_HALT_DETAIL,
      };
    }
    if (definition.host === "pi") {
      if (!isHostHookDepositEnabled("pi", hostHooksPolicy)) {
        return {
          host: "pi",
          path: definition.path,
          status: "disabled",
          compactSupport: "unsupported",
          sessionEndSupport: "unsupported",
          sessionEndRegistered: null,
          detail:
            "plan.policy.hostHooks.pi is false — Directive hook deposit is skipped for Pi (trust=manual-review-required, interception=not-directly-verified).",
        };
      }
      if (!piAdmitted) {
        return {
          host: "pi",
          path: definition.path,
          status: "disabled",
          compactSupport: "unsupported",
          sessionEndSupport: "unsupported",
          sessionEndRegistered: null,
          detail: `${PI_ACTIVATION_HALT_DETAIL} (trust=manual-review-required, interception=not-directly-verified)`,
        };
      }
      const outerAbs = join(projectRoot, hostHookOuterRelPath("pi"));
      if (!existsSync(absolute) || !existsSync(outerAbs)) {
        return {
          host: "pi",
          path: definition.path,
          status: "missing",
          compactSupport: "unsupported",
          sessionEndSupport: "unsupported",
          sessionEndRegistered: null,
          detail:
            `${definition.path} or ${hostHookOuterRelPath("pi")} is missing ` +
            "(trust=manual-review-required, interception=not-directly-verified). " +
            "Recovery: run `directive install --repair`.",
        };
      }
      try {
        const extText = readFileSync(absolute, "utf8");
        const expectedExt = piExtensionSpawnerSource();
        const matches = extText.replace(/\r\n/g, "\n") === expectedExt.replace(/\r\n/g, "\n");
        if (matches) {
          return {
            host: "pi",
            path: definition.path,
            status: "healthy",
            compactSupport: "unsupported",
            sessionEndSupport: "unsupported",
            sessionEndRegistered: null,
            detail:
              "Thin Pi extension spawner and .pi/deft-hook.mjs outer are current " +
              "(trust=manual-review-required, interception=not-directly-verified).",
          };
        }
        return {
          host: "pi",
          path: definition.path,
          status: "drifted",
          compactSupport: "unsupported",
          sessionEndSupport: "unsupported",
          sessionEndRegistered: null,
          detail:
            "Pi extension spawner .pi/extensions/deft-directive.js has drifted " +
            "(trust=manual-review-required, interception=not-directly-verified). " +
            "Recovery: run `directive install --repair`.",
        };
      } catch (cause) {
        return {
          host: "pi",
          path: definition.path,
          status: "drifted",
          compactSupport: "unsupported",
          sessionEndSupport: "unsupported",
          sessionEndRegistered: null,
          detail: `Could not read ${definition.path}: ${String(cause)} (trust=manual-review-required, interception=not-directly-verified).`,
        };
      }
    }
    const compactNote =
      definition.compactSupport === "unsupported"
        ? " Compact re-arm is not deposited for Codex (no native compact hook surface)."
        : " PreCompact/PostCompact or preCompact compact re-arm is deposited.";
    if (!isHostHookDepositEnabled(definition.host, hostHooksPolicy)) {
      return {
        host: definition.host,
        path: definition.path,
        status: "disabled",
        compactSupport: definition.compactSupport,
        sessionEndSupport: definition.sessionEndSupport,
        sessionEndRegistered: null,
        detail: `plan.policy.hostHooks.${definition.host} is false — Directive hook deposit is skipped for this host.`,
      };
    }
    if (!existsSync(absolute)) {
      return {
        host: definition.host,
        path: definition.path,
        status: "missing",
        compactSupport: definition.compactSupport,
        sessionEndSupport: definition.sessionEndSupport,
        sessionEndRegistered: null,
        detail: `${definition.path} is missing.${compactNote}`,
      };
    }
    try {
      const config = readConfig(absolute);
      const sessionEndRegistered =
        definition.sessionEnd === undefined ? null : definition.sessionEnd(config);
      // #5994 / F2: host commands must be deft-hook-<sha8>.mjs; .sh and direct hook-bin are legacy.
      {
        const hooks = object(config.hooks);
        const managedCmds = [
          ...(Array.isArray(hooks?.PreToolUse) ? hooks.PreToolUse : []),
          ...(Array.isArray(hooks?.SessionStart) ? hooks.SessionStart : []),
          ...(Array.isArray(hooks?.preToolUse) ? hooks.preToolUse : []),
          ...(Array.isArray(hooks?.sessionStart) ? hooks.sessionStart : []),
        ].flatMap((entry) => {
          const direct = object(entry);
          if (typeof direct?.command === "string") return [direct.command];
          return nestedCommands(entry);
        });
        const legacy = managedCmds.filter(
          (cmd) =>
            isGrokWrapperCommand(cmd) ||
            cmd.includes(PACKAGE_RELATIVE_HOOK_BIN) ||
            (isManagedHookCommand(cmd) && !isHostHookOuterCommand(cmd)),
        );
        if (legacy.length > 0) {
          return {
            host: definition.host,
            path: definition.path,
            status: "drifted",
            compactSupport: definition.compactSupport,
            sessionEndSupport: definition.sessionEndSupport,
            sessionEndRegistered,
            detail:
              `Host hooks still register legacy form (expected node …/deft-hook.mjs — #5994 / #7697 / AC9.1). ` +
              "Recovery: run `directive install --repair` / redeposit, then start a new agent session." +
              compactNote,
          };
        }
      }
      if (definition.valid(config)) {
        return {
          host: definition.host,
          path: definition.path,
          status: "healthy",
          compactSupport: definition.compactSupport,
          sessionEndSupport: definition.sessionEndSupport,
          sessionEndRegistered,
          detail:
            "SessionStart, direct-write + spawn PreToolUse, compact re-arm, and Cursor planning-choice prompt/response registrations are current." +
            (definition.compactSupport === "unsupported" ? compactNote : "") +
            (sessionEndRegistered === null
              ? ""
              : sessionEndRegistered
                ? " SessionEnd lease release is registered."
                : " SessionEnd lease release is not registered (best-effort; redeposit to add it)."),
        };
      }
      return {
        host: definition.host,
        path: definition.path,
        status: "drifted",
        compactSupport: definition.compactSupport,
        sessionEndSupport: definition.sessionEndSupport,
        sessionEndRegistered,
        detail:
          "Directive SessionStart, direct-write/spawn PreToolUse, or compact re-arm registration is missing/drifted." +
          compactNote,
      };
    } catch (cause) {
      return {
        host: definition.host,
        path: definition.path,
        status: "drifted",
        compactSupport: definition.compactSupport,
        sessionEndSupport: definition.sessionEndSupport,
        sessionEndRegistered: null,
        detail: `${String(cause)}${compactNote}`,
      };
    }
  });
}
