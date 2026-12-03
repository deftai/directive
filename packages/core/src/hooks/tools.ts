import { firstString, record, toolInputRecord } from "./classify/payload.js";
import type { ClassifyHookHost } from "./classify/types.js";
import type { HookHost } from "./hook-hosts.js";

/** Host spellings that install-time matchers and runtime classification share. */
export const DIRECT_WRITE_TOOL_NAMES = [
  "Edit",
  "Write",
  "WriteFile",
  "CreateFile",
  "MultiEdit",
  "NotebookEdit",
  "EditNotebook",
  "edit_notebook",
  "StrReplace",
  "SearchReplace",
  "Delete",
  "DeleteFile",
  "ApplyPatch",
  "apply_patch",
  "write",
  "search_replace",
] as const;

/** PreToolUse spawn / sub-agent dispatch tools (#1185 / #2437). */
export const SPAWN_TOOL_NAMES = [
  "Task",
  "SubagentStart",
  "spawn_subagent",
  "start_agent",
  "CreateAgent",
] as const;

/**
 * Host spellings for Shell/Bash execution tools (#2711).
 * Used for runtimeAuthority scopes.push / scopes.merge classification.
 *
 * `monitor` is Grok Build's second shell surface (#3987 audit): it executes an
 * arbitrary shell command in the background, so leaving it out reproduces the
 * `run_terminal_command` gap one tool over.
 *
 * `PowerShell` and `Monitor` are Claude Code's other two shell surfaces (#6981).
 * The deposited matcher is a case-sensitive literal list, so `Monitor` needs its
 * own spelling beside Grok's `monitor`. PowerShell-only forms are #7050.
 */
export const SHELL_TOOL_NAMES = [
  "Shell",
  "Bash",
  "BashTool",
  "shell",
  "bash",
  "run_terminal_command",
  "monitor",
  "PowerShell",
  "Monitor",
] as const;

/**
 * Grok Build host kill surface (#5281 Prefer-A Bound).
 * Deny-class / attestation-gated — not product-write inspectMutationGates.
 */
export const KILL_TOOL_NAMES = ["kill_command_or_subagent"] as const;

/** Env override forcing hook-level read-only write denial (#1185). */
export const READ_ONLY_HOOK_ENV = "DEFT_HOOK_READ_ONLY";

function normalizedToolName(toolName: string): string {
  return toolName.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const DIRECT_WRITE_TOOLS = new Set(DIRECT_WRITE_TOOL_NAMES.map(normalizedToolName));
const SPAWN_TOOLS = new Set(SPAWN_TOOL_NAMES.map(normalizedToolName));
const SHELL_TOOLS = new Set(SHELL_TOOL_NAMES.map(normalizedToolName));
const KILL_TOOLS = new Set(KILL_TOOL_NAMES.map(normalizedToolName));

export function isDirectWriteTool(toolName: string): boolean {
  return DIRECT_WRITE_TOOLS.has(normalizedToolName(toolName));
}

/** Cursor ApplyPatch and Codex apply_patch spellings (#5094). */
export function isApplyPatchTool(toolName: string): boolean {
  return normalizedToolName(toolName) === "applypatch";
}

export function isSpawnTool(toolName: string): boolean {
  return SPAWN_TOOLS.has(normalizedToolName(toolName));
}

/** True for host Shell/Bash-class tools that carry a command string (#2711). */
export function isShellTool(toolName: string): boolean {
  return SHELL_TOOLS.has(normalizedToolName(toolName));
}

/** True for host kill / cancel-task tools gated by kill attestation (#5281). */
export function isKillTool(toolName: string): boolean {
  return KILL_TOOLS.has(normalizedToolName(toolName));
}

/**
 * Best-effort MCP tool detection for runtimeAuthority push/merge scopes (#2711).
 * Host spellings vary (`mcp__*`, `server__tool`, bare MCP-looking names).
 * Unclassifiable MCP tools fail open at the operation classifier.
 *
 * Bare push/merge names (e.g. `merge_pull_request`) are NOT detected here —
 * they are classified by `classifyMcpTool` and routed from `decideHook` so
 * tools.ts stays free of policy imports (#2711 Greptile conf holdout).
 */
export function isMcpTool(toolName: string): boolean {
  const raw = toolName.trim();
  if (raw.length === 0) return false;
  const lower = raw.toLowerCase();
  if (lower.startsWith("mcp__") || lower.startsWith("mcp_")) return true;
  if (lower.includes("__") && !isDirectWriteTool(toolName) && !isShellTool(toolName)) {
    // server__tool style used by some MCP bridges
    return true;
  }
  return false;
}

/** Host wrappers whose inner MCP/tool name lives in the payload (#3593). */
export function isMcpProxyWrapper(toolName: string): boolean {
  const n = normalizedToolName(toolName);
  return n === "callmcptool" || n === "usetool";
}

const MCP_WRITE_NAME_MARKERS = [
  "write",
  "edit",
  "replace",
  "patch",
  "save",
  "create",
  "delete",
  "mkdir",
  "unlink",
  "rename",
  "append",
  "move",
] as const;

/**
 * Write-vs-read lattice for MCP/proxy names (#3593 / #7352). Dest-bearing writes
 * go through inspectMutationGates. Reads such as list_issues stay
 * unclassifiable. Hard-refuse non-gated MCP admit (#7352) reuses this conjunct
 * so edit/create-class names stay refused under lock. Not a matcher catalog:
 * classifier-side only.
 */
export function isMcpWriteShaped(toolName: string): boolean {
  if (isDirectWriteTool(toolName)) return true;
  const n = normalizedToolName(toolName);
  if (n.includes("searchreplace") || n.includes("applypatch") || n.includes("applyedit")) {
    return true;
  }
  if (MCP_WRITE_NAME_MARKERS.some((marker) => n.includes(marker))) return true;
  if (n.includes("read") || n.includes("list") || n.includes("grep") || n.includes("fetch")) {
    return false;
  }
  return false;
}

/**
 * True when a write-shaped name is expected to carry a local filesystem dest.
 * Remote forge/API mutations (create_issue, …) match write-shaped verb markers
 * but must not empty-harvest fail-close (#5366 Greptile P1).
 */
export function expectsLocalMutationDest(toolName: string): boolean {
  if (isDirectWriteTool(toolName) || isApplyPatchTool(toolName)) return true;
  const n = normalizedToolName(toolName);
  if (n.includes("searchreplace") || n.includes("applypatch") || n.includes("applyedit")) {
    return true;
  }
  const localMarkers = [
    "write",
    "replace",
    "patch",
    "save",
    "mkdir",
    "unlink",
    "rename",
    "append",
    "move",
    "filesystem",
    "writefile",
    "editfile",
    "deletefile",
    "createfile",
    "textfile",
  ] as const;
  if (localMarkers.some((marker) => n.includes(marker))) return true;
  // create_text_file / delete_file: create|delete|edit + file (not create_issue).
  if (
    n.includes("file") &&
    (n.includes("create") || n.includes("delete") || n.includes("edit") || n.includes("path"))
  ) {
    return true;
  }
  // Bare "edit"/"create"/"delete" alone are too broad (issue/repo APIs).
  if (n.includes("edit") && n.includes("content")) return true;
  return false;
}

/** Inner tool name for CallMcpTool / use_tool payloads. */
export function innerMcpToolName(payload: unknown): string | null {
  const input = record(payload);
  if (input === null) return null;
  const toolInput = toolInputRecord(input);
  const nested =
    toolInput !== null
      ? (record(toolInput.arguments) ?? record(toolInput.tool_input) ?? record(toolInput.params))
      : null;
  return firstString([
    toolInput?.tool_name,
    toolInput?.toolName,
    toolInput?.name,
    nested?.tool_name,
    nested?.name,
    input.tool_name,
  ]);
}

export function effectiveHookToolName(toolName: string, payload: unknown): string {
  if (!isMcpProxyWrapper(toolName)) return toolName;
  return innerMcpToolName(payload) ?? toolName;
}

function nonEmptyCommand(bag: Record<string, unknown> | null): string | null {
  if (bag === null) return null;
  // Same command fields, in the same order, as hookShellCommand.
  for (const key of ["command", "cmd", "shell_command"] as const) {
    const value = bag[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

/**
 * True when an MCP proxy wrapper carries a wrapper-level command AND a nested
 * (arguments / tool_input / params) command that differ. The dispatcher denies
 * that shape (#7660): the classified and executed commands could diverge.
 */
export function proxyWrapperCommandsDisagree(toolName: string, payload: unknown): boolean {
  if (!isMcpProxyWrapper(toolName)) return false;
  const input = record(payload);
  if (input === null) return false;
  const toolInput = toolInputRecord(input);
  if (toolInput === null) return false;
  const nested =
    record(toolInput.arguments) ?? record(toolInput.tool_input) ?? record(toolInput.params);
  const outer = nonEmptyCommand(toolInput);
  const inner = nonEmptyCommand(nested);
  return outer !== null && inner !== null && outer !== inner;
}

/**
 * Project nested proxy arguments so shell/write extractors see command/path
 * at tool_input.* (#5366 Prefer-A). Name unwrap alone leaves
 * tool_input.arguments.command invisible to hookShellCommand. Preserves
 * payload-root identity fields (cwd, session_id, …).
 */
export function effectiveHookArgumentView(toolName: string, payload: unknown): unknown {
  if (!isMcpProxyWrapper(toolName)) return payload;
  const input = record(payload);
  if (input === null) return payload;
  const toolInput = toolInputRecord(input);
  if (toolInput === null) return payload;
  const nested =
    record(toolInput.arguments) ?? record(toolInput.tool_input) ?? record(toolInput.params);
  // A wrapper-level command stays authoritative only when the nested bag
  // carries none; otherwise the nested command is the one the host executes
  // (#7660; same precedence as remapProxyShellUpdatedInput).
  if (nonEmptyCommand(toolInput) !== null && nonEmptyCommand(nested) === null) {
    return payload;
  }
  if (nested === null) return payload;
  return {
    ...input,
    tool_input: { ...nested },
  };
}

/**
 * Bare tool names that hosts may emit without mcp__/server__ prefixes and that
 * `classifyMcpTool` treats as push or merge (#2711).
 * Keep in sync with classifyMcpTool name patterns (narrow list for PreToolUse matchers).
 */
export const MCP_PUSH_MERGE_BARE_NAMES = [
  "merge_pull_request",
  "merge-pull-request",
  "pull_request_merge",
  "pull-request-merge",
  "merge_pr",
  "pr_merge",
  "pr-merge",
  "git_push",
  "git-push",
  "push_branch",
  "push-branch",
] as const;

export const DIRECT_WRITE_HOOK_MATCHER = DIRECT_WRITE_TOOL_NAMES.join("|");
export const SPAWN_HOOK_MATCHER = SPAWN_TOOL_NAMES.join("|");
export const SHELL_HOOK_MATCHER = SHELL_TOOL_NAMES.join("|");
export const KILL_HOOK_MATCHER = KILL_TOOL_NAMES.join("|");

/**
 * PreToolUse matcher tokens for structured-question hatch (#5373) and
 * spend-recommend gate (#5466). Gate runs when the host admits the payload.
 * Deposit of this matcher into init-deposit/agent-hooks NESTED_PRE_TOOL_MATCHERS
 * is a Bound carve-out / follow-up (write-fence outside this file_scope); until
 * deposited, hosts without admission keep the documented residual.
 */
export const QUESTION_HOOK_MATCHER = "ask_user_question|AskQuestion|AskUserQuestion";

/** Mutation tool names a host emits, grouped by the matcher that must carry them. */
export interface HostMutationToolCatalog {
  readonly directWrite: readonly string[];
  readonly shell: readonly string[];
  readonly spawn: readonly string[];
  /** Deny-class / attestation-gated kill tools (#5281). */
  readonly kill: readonly string[];
}

/**
 * One host's audited tool surface (#3987 acceptance item 2).
 *
 * The audit answers one question per tool name the host emits: is it in
 * `mutation` (and therefore required to be a literal token of the deposited
 * matcher AND recognized by the runtime classifier), or is it in `nonMutation`
 * with the written reason it stays outside the gate? A name in neither is the
 * silent gap this record exists to make loud.
 *
 * `unobservedReason` is the honest third state. The deposit asserting a
 * spelling is not evidence that the host emits it, so a host whose PreToolUse
 * payloads have not been observed says so rather than publishing a guess as
 * coverage.
 */
export interface HostToolSurfaceAudit {
  readonly mutation: HostMutationToolCatalog;
  readonly nonMutation: Readonly<Record<string, string>>;
  /** Null when the audit covers every name the host emits. */
  readonly unobservedReason: string | null;
  /** Where the observation came from, so a reader can re-run it. */
  readonly source: string;
}

/**
 * Per-host tool-surface audit (#3987). Read by the deterministic deposit
 * coverage check, which fails closed when a host is absent from this table —
 * so a newly supported host cannot silently ship with no coverage claim.
 */
export const HOST_TOOL_SURFACE_AUDIT: Readonly<Record<HookHost, HostToolSurfaceAudit>> = {
  grok: {
    mutation: {
      directWrite: ["write", "search_replace"],
      shell: ["run_terminal_command", "monitor"],
      spawn: ["spawn_subagent"],
      kill: ["kill_command_or_subagent"],
    },
    nonMutation: {
      read_file: "read",
      grep: "read",
      list_dir: "read",
      search_tool: "read",
      web_search: "read",
      web_fetch: "read",
      todo_write: "session-local non-product scratch",
      get_command_or_subagent_output: "poll, not a mutation; elapsed bound is evaluateInFlight",
      wait_commands_or_subagents: "poll over already-dispatched work",
      scheduler_delete: "removes a scheduled task; mutates no product path",
      scheduler_list: "read",
      enter_plan_mode: "session posture",
      exit_plan_mode: "session posture",
      image_gen: "writes generated media to session scratch, never a tracked product path",
      image_edit: "writes generated media to session scratch, never a tracked product path",
      image_to_video: "writes generated media to session scratch, never a tracked product path",
      reference_to_video: "writes generated media to session scratch, never a tracked product path",
      ask_user_question:
        "coordinate-class structured question (#5373): deliberate nonMutation / hatch deny-class " +
        "when PreToolUse admits the payload; not a product-path mutation. Matcher deposit for " +
        "live admission is separate; render-absent on Grok (reason-only deny).",
      scheduler_create:
        "spawn-class and NOT covered: gating it routes a scheduling primitive through the " +
        "full spawn stack (ritual + active xBRIEF), a new deny class that needs a deliberate " +
        "policy decision rather than a coverage edit (#3987 residual)",
      use_tool:
        "mcp-class wrapper: MCP_HOOK_MATCHER selects the outer name so the hook runs; " +
        "dispatcher unwraps tool_input.tool_name and routes dest-bearing write-shaped inners " +
        "through inspectMutationGates (#3593).",
    },
    unobservedReason: null,
    source:
      "Observed directly on Grok Build: this host's published tool list, plus the 5,354-call " +
      "session census recorded on issue #3987; kill deny-class disposition #5281; " +
      "ask_user_question hatch deny-class #5373.",
  },
  claude: {
    mutation: { directWrite: [], shell: ["Bash", "PowerShell", "Monitor"], spawn: [], kill: [] },
    nonMutation: {},
    unobservedReason:
      "Only the shell spellings are established (`Bash`, re-derived from the deposits by the " +
      "#3987 panel's completing seat 5471374558 F8; `PowerShell` and `Monitor`, the host's " +
      "other command-running tools, observed in #6981). No PreToolUse payload for this host " +
      "has been observed in this tree, so the direct-write and spawn spellings stay unclaimed " +
      "rather than asserted from the deposit that is supposed to be under test.",
    source: "Issue #3987 comment 5471374558 finding F8; issue #6981 (PowerShell, Monitor).",
  },
  codex: {
    mutation: { directWrite: [], shell: ["shell", "Bash"], spawn: [], kill: [] },
    nonMutation: {},
    unobservedReason:
      "Shell (`shell`, `Bash`) is established (F8 plus #4998 live PreToolUse tool_name Bash). " +
      "Live Codex 0.162 PreToolUse stdin omits exec_command workdir (tool_input.command only; " +
      "outer cwd is the session). The apply_patch write-form record is downgraded until a live " +
      "PreToolUse payload is observed in this tree (#5094 / #5129); assumed command vs patch vs " +
      "input field shapes are not coverage.",
    source:
      "Issue #3987 comment 5471374558 finding F8; #5094 / #5129 Codex apply_patch payload " +
      "observation; #4998 live Codex 0.162.0-alpha.17.2 PreToolUse tool_name Bash, nested " +
      "workdir omitted, outer cwd session.",
  },
  cursor: {
    mutation: { directWrite: [], shell: [], spawn: [], kill: [] },
    nonMutation: {},
    unobservedReason:
      "Unverified. Nothing in this tree establishes which tool names Cursor emits on " +
      "preToolUse: the deposit asserts a matcher string and the fixture corpus asserts the " +
      "framework's own assumption, neither of which observes the host. Cursor could be a " +
      "second zero-coverage host by the exact mechanism that produced #3987 (5471374558 F8), " +
      "and claiming coverage here would hide that.",
    source: "Issue #3987 comment 5471374558 finding F8.",
  },
  agy: {
    mutation: {
      directWrite: ["write_file", "edit_file"],
      shell: ["run_command"],
      spawn: ["invoke_subagent"],
      kill: [],
    },
    nonMutation: {
      read_file: "read",
      send_message: "child-to-parent message; mutates no product path",
      ask_question: "structured question; mutates no product path",
    },
    unobservedReason:
      "Only the names emitted by the observed prompts are listed. `run_workflow`, `swarm`, " +
      "`define_subagent`, and any delete, rename or move file tool were never emitted, so " +
      "they stay unclaimed rather than asserted (#7345). Observed on win32 only.",
    source:
      "Observed directly on Antigravity agy 1.5.16 (2026-11-25) with a recording PreToolUse " +
      "hook; payloads and the admission verdict live in classify/agy-observation.ts (#7345 / #7332).",
  },
  pi: {
    mutation: {
      directWrite: ["write", "edit"],
      shell: ["bash"],
      spawn: [],
      kill: [],
    },
    nonMutation: {
      read: "read",
      grep: "read",
      find: "read",
      ls: "read",
    },
    unobservedReason:
      "Pi (@earendil-works/pi-coding-agent >= 1.7.0) ships four built-in tools (read, bash, edit, " +
      "write) plus read-only grep/find/ls and no built-in spawn or kill tool; custom extension tools " +
      "are intercepted by the wildcard `.pi/extensions/deft-directive.js` tool_call handler (#7753 / #7772).",
    source:
      "Observed directly against @earendil-works/pi-coding-agent 1.7.x hook wire contract; " +
      "payload normalization and admission verdict live in classify/pi-wire.ts and pi-observation.ts (#7753 / #7770).",
  },
};

/**
 * Known Grok mutation tool names. Deposited matchers must cover each name (#3987).
 * Projection of the per-host audit; kept as a named export for the #3990 tests.
 */
export const GROK_MUTATION_TOOL_CATALOG: HostMutationToolCatalog =
  HOST_TOOL_SURFACE_AUDIT.grok.mutation;

/** Grok tools that are intentionally not mutation-gated, each with its reason. */
export const GROK_NON_MUTATION_TOOLS: Readonly<Record<string, string>> =
  HOST_TOOL_SURFACE_AUDIT.grok.nonMutation;

export function matcherHasLiteralToken(matcher: string, toolName: string): boolean {
  return matcher.split("|").includes(toolName);
}

/**
 * PreToolUse matcher for MCP-class push/merge tools (#2711).
 * Regex-friendly for Claude/nested hosts. Prefer broad install match +
 * fail-open classify in the dispatcher over missing a classifiable push/merge
 * tool name (e.g. `server__push_to_remote` via push+remote).
 */
export const MCP_HOOK_MATCHER = [
  // Prefixed / server-bridge styles (isMcpTool); dispatcher fail-opens non-ops.
  "mcp__.*",
  "mcp_.*",
  ".*__.*",
  // Outer proxy wrappers: matcher must select these so unwrap can run (#3593).
  "CallMcpTool",
  "use_tool",
  // Bare names classifyMcpTool recognizes without prefixes.
  ...MCP_PUSH_MERGE_BARE_NAMES,
  // Name fragments for hosts that strip server prefixes differently.
  ".*merge[_-]?pull[_-]?request.*",
  ".*pull[_-]?request[_-]?merge.*",
  ".*(?:^|[_-])merge_pr(?:$|[_-]).*",
  ".*pr[_-]?merge.*",
  ".*git[_-]?push.*",
  ".*push[_-]?branch.*",
  ".*push.*(?:git|branch|remote|ref).*",
  ".*(?:git|branch|remote|ref).*push.*",
].join("|");
