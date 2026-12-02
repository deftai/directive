/**
 * Cooperative host-session identity and exact lifecycle-command rewriting (#3611).
 *
 * This is payload/environment classification, not authentication. Host hook JSON
 * is locally forgeable under the occupancy model's cooperating-process
 * assumption. The provider table and the canonical owner form live in
 * `session/host-session-owner.ts` because the CLI claim path resolves the same
 * owner from the same host (#3873).
 *
 * Uninspectable lifecycle (#4431 / #5925):
 * Assumptions: rewrite injects --session-id only into exactLifecycleInvocation.
 * Pipes, quotes, redirects, and chains are not rewritten.
 * Guarantees: a lifecycle verb in unquoted command text fails closed unless an
 * explicit matching --session-id is already present. Quoted strings and #
 * comments are not invocations. POSIX env-assignment prefixes (FOO=bar cmd)
 * bind like the unprefixed command or fail closed on chains; they do not
 * fail-open. Newline, single `&`, grouped `(cmd)` / `{ cmd; }`, and `then`/`do`
 * control-structure forms are the same fail-closed hint, not a rewrite.
 * The hint is tokenizer-based (no regex) so compound separators cannot ReDoS.
 * Prefer-A Bound #5925: deny copy publishes that matching-owner hatch with
 * launcher-correct `task <verb> -- … --session-id=<owner>` recovery (| tee /
 * && are illustrations only) so metacharacter recursive-flail has a usable
 * next step; unresolved `<host-published-id>` is omitted rather than pasted.
 * Non-goals: full shell parse; injecting --session-id into compound commands.
 */

import {
  ambientHostSessionOwner,
  CANONICAL_OWNER_PATTERN,
  canonicalHostSessionId,
  HOST_IDENTITY_PROVIDERS,
  type HookHostIdentityProvider,
  type HookHostIdentitySource,
  hookHostIdentitySource,
  isUsableHostSessionId,
  MAX_HOOK_HOST_IDENTITY_UTF8_BYTES,
  readHostEnvIdentity,
} from "../../session/host-session-owner.js";
import { isShellTool } from "../tools.js";
import { normalizeAgyHookPayload } from "./agy-wire.js";
import { hookShellCommand } from "./paths.js";
import { record, toolInputRecord } from "./payload.js";
import { hookToolName } from "./tool-name.js";

export {
  ambientHostSessionOwner,
  HOST_IDENTITY_PROVIDERS,
  type HookHostIdentityProvider,
  type HookHostIdentitySource,
  hookHostIdentitySource,
  MAX_HOOK_HOST_IDENTITY_UTF8_BYTES,
};

/**
 * Pi (`@earendil-works/pi-coding-agent`, #7753 / #7770 s2) identity source:
 * strictly `payload` (`session_id` supplied on stdin by the thin extension).
 * `PI_SESSION_ID` is print-companion only and is NEVER read as an occupancy
 * identity source. Kept separate from `DECLARED_IDENTITY_HOST_PRESENCE` in s2
 * so hookless Pi minting stays unchanged until `s4-deposit-doctor` activates it.
 */
export const PI_HOST_IDENTITY_SOURCE = {
  kind: "payload",
  field: "session_id",
} as const satisfies HookHostIdentitySource;

/** Print-companion env var name only — never read for Pi occupancy identity (#7770). */
export const PI_PRINT_COMPANION_ENV_VAR = "PI_SESSION_ID" as const;

export type PiHookHostIdentityResolution =
  | {
      readonly status: "ok";
      readonly provider: "pi";
      readonly rawSessionId: string;
      readonly sessionId: string;
      readonly message: null;
    }
  | {
      readonly status: Exclude<HookHostIdentityStatus, "ok">;
      readonly provider: "pi";
      readonly rawSessionId: null;
      readonly sessionId: null;
      readonly message: string;
    };

/**
 * Resolve Pi's hook session identity strictly from payload `session_id`.
 * Never reads `PI_SESSION_ID` or any other environment variable.
 */
export function resolvePiHookHostIdentity(payload: unknown): PiHookHostIdentityResolution {
  const input = record(payload);
  if (input === null) {
    return {
      status: "invalid",
      provider: "pi",
      rawSessionId: null,
      sessionId: null,
      message: "pi hook payload is not an object.",
    };
  }
  const session = identityField(input, PI_HOST_IDENTITY_SOURCE.field);
  if (session.status !== "ok") {
    return {
      status: session.status,
      provider: "pi",
      rawSessionId: null,
      sessionId: null,
      message:
        `pi hook payload ${session.status === "missing" ? "omits" : "has invalid"} ` +
        `${PI_HOST_IDENTITY_SOURCE.field} (${PI_PRINT_COMPANION_ENV_VAR} is print-companion only).`,
    };
  }
  const encoded = Buffer.from(session.value, "utf8").toString("base64url");
  return {
    status: "ok",
    provider: "pi",
    rawSessionId: session.value,
    sessionId: `host:pi:v1:${encoded}`,
    message: null,
  };
}

export type HookHostIdentityStatus = "ok" | "missing" | "invalid" | "conflict" | "unsupported";

export type HookHostIdentityResolution =
  | {
      readonly status: "ok";
      readonly provider: HookHostIdentityProvider;
      readonly rawSessionId: string;
      readonly sessionId: string;
      readonly message: null;
    }
  | {
      readonly status: Exclude<HookHostIdentityStatus, "ok">;
      readonly provider: string;
      readonly rawSessionId: null;
      readonly sessionId: null;
      readonly message: string;
    };

type IdentityFieldResolution =
  | { readonly status: "ok"; readonly value: string }
  | { readonly status: "missing" | "invalid"; readonly value: null };

function identityField(input: Record<string, unknown>, fieldName: string): IdentityFieldResolution {
  if (!(fieldName in input)) return { status: "missing", value: null };
  const raw = input[fieldName];
  if (typeof raw !== "string" || !isUsableHostSessionId(raw)) {
    return { status: "invalid", value: null };
  }
  return { status: "ok", value: raw };
}

function unresolvedHostIdentity(
  status: Exclude<HookHostIdentityStatus, "ok">,
  provider: string,
  message: string,
): HookHostIdentityResolution {
  return { status, provider, rawSessionId: null, sessionId: null, message };
}

function resolvedHostIdentity(
  provider: HookHostIdentityProvider,
  rawSessionId: string,
): HookHostIdentityResolution {
  return {
    status: "ok",
    provider,
    rawSessionId,
    sessionId: canonicalHostSessionId(provider, rawSessionId),
    message: null,
  };
}

/**
 * Resolve the stable conversation/session-family key documented by each host.
 *
 * - Codex: payload `session_id` (parent and subagents share it).
 * - Claude Code: payload `session_id` (`agent_id` is not the owner key).
 *   When GROK_HOOK_EVENT is set, that field is canonicalized as grok (#4708).
 * - Cursor: payload `conversation_id`; simultaneous `session_id` must agree.
 * - Antigravity (agy): payload `conversationId`. A subagent started with
 *   `invoke_subagent` has its own id and the payload names no parent (#7345).
 * - Grok: hook process `GROK_SESSION_ID` (#3873). The payload `session_id` is
 *   deliberately not read -- that contract is unverified.
 * - Unknown hosts: no guessed identity; callers keep the explicit/env flow.
 */
export function resolveHookHostIdentity(
  host: string,
  payload: unknown,
  environ: NodeJS.ProcessEnv = process.env,
): HookHostIdentityResolution {
  const source = hookHostIdentitySource(host);
  if (source === null) {
    return unresolvedHostIdentity(
      "unsupported",
      host,
      `Host ${host || "<empty>"} has no verified session identity contract.`,
    );
  }
  const provider = host as HookHostIdentityProvider;

  if (source.kind === "host-env") {
    const value = readHostEnvIdentity(environ, source.variable);
    if (value.status !== "ok") {
      return unresolvedHostIdentity(
        value.status,
        provider,
        `${provider} hook process environment ` +
          `${value.status === "missing" ? "omits" : "has invalid"} ${source.variable}.`,
      );
    }
    return resolvedHostIdentity(provider, value.rawSessionId);
  }

  const input = record(payload);
  if (input === null) {
    return unresolvedHostIdentity(
      "invalid",
      provider,
      `${provider} hook payload is not an object.`,
    );
  }

  if (provider !== "cursor") {
    const session = identityField(input, source.field);
    if (session.status !== "ok") {
      return unresolvedHostIdentity(
        session.status,
        provider,
        `${provider} hook payload ${session.status === "missing" ? "omits" : "has invalid"} ${source.field}.`,
      );
    }
    if (provider === "claude" && environ.GROK_HOOK_EVENT?.trim()) {
      return resolvedHostIdentity("grok", session.value);
    }
    return resolvedHostIdentity(provider, session.value);
  }

  const conversation = identityField(input, source.field);
  if (conversation.status !== "ok") {
    return unresolvedHostIdentity(
      conversation.status,
      provider,
      `Cursor hook payload ${conversation.status === "missing" ? "omits" : "has invalid"} conversation_id.`,
    );
  }
  const simultaneousSession = identityField(input, "session_id");
  if (simultaneousSession.status === "invalid") {
    return unresolvedHostIdentity(
      "invalid",
      provider,
      "Cursor hook payload has invalid session_id alongside conversation_id.",
    );
  }
  if (simultaneousSession.status === "ok" && simultaneousSession.value !== conversation.value) {
    return unresolvedHostIdentity(
      "conflict",
      provider,
      "Cursor hook identity conflict: conversation_id and session_id differ.",
    );
  }
  return resolvedHostIdentity(provider, conversation.value);
}

/**
 * True when a `host-env` provider simply did not publish its variable (#3873).
 *
 * Absence is the pre-#3873 state rather than a broken contract, so callers keep
 * the documented explicit `--session-id` / `DEFT_SESSION_ID` flow instead of
 * failing a host that never had a hook identity to begin with. It is never an
 * admission: with no explicit owner the actor stays unset and the write gate
 * still denies. A present-but-malformed variable is `invalid` and fails closed.
 */
export function hostIdentityFallsBackToExplicitOwner(
  host: string,
  resolution: HookHostIdentityResolution,
): boolean {
  return resolution.status === "missing" && hookHostIdentitySource(host)?.kind === "host-env";
}

export const EXACT_LIFECYCLE_VERBS = [
  "session:start",
  "session:ready",
  "session:end",
  "occupancy:steal",
  "occupancy:release",
  "occupancy:heartbeat",
  // #3954 item 2: `occupancy:grant` (and its `--revoke` arm) was the only
  // occupancy lifecycle verb absent from this table, so the one verb that must
  // be run by the occupant had no way to be told who the occupant is.
  "occupancy:grant",
  "swarm:launch",
  // #7446: the ritual verifier names the presenting session for its occupancy
  // check, so the host rewrite binds the owner onto a bare invocation too.
  "verify:session-ritual",
] as const;
export type ExactLifecycleVerb = (typeof EXACT_LIFECYCLE_VERBS)[number];

const DIRECT_LIFECYCLE_VERBS: Readonly<Record<string, ExactLifecycleVerb>> = {
  "session:start": "session:start",
  "session:ready": "session:ready",
  "session:end": "session:end",
  "occupancy:steal": "occupancy:steal",
  "occupancy:release": "occupancy:release",
  "occupancy:heartbeat": "occupancy:heartbeat",
  "occupancy:grant": "occupancy:grant",
  "swarm-launch": "swarm:launch",
  "verify:session-ritual": "verify:session-ritual",
};

export interface ExactLifecycleCommandRewrite {
  readonly kind: "rewrite";
  readonly verb: ExactLifecycleVerb;
  readonly originalCommand: string;
  readonly rewrittenCommand: string;
  readonly updatedInput: Record<string, unknown>;
}

export interface ExactLifecycleCommandConflict {
  readonly kind: "conflict";
  readonly verb: ExactLifecycleVerb;
  readonly existingSessionId: string;
  readonly requestedSessionId: string;
  readonly message: string;
}

export type ExactLifecycleCommandResult =
  | ExactLifecycleCommandRewrite
  | ExactLifecycleCommandConflict
  | null;

// Shell expansion markers are deliberately absent: `$`/backticks for POSIX,
// `@` splatting for PowerShell, and `%NAME%` expansion for command shells.
// Backslashes are inspectable so Windows path-bearing lifecycle commands fail
// closed, but they remain outside the auto-approved rewrite surface below.
// Hyphen is included so Directive own -- passthrough stays inspectable:
// deft session:start -- --read-only is exact, not the uninspectable hint
// class. Direct-CLI -- is still an unknown forwarded arg (rewriteSafe
// false). Task -- is CLI_ARGS and is stripped before argument analysis
// (#4780). Do not recut -- as uninspectable.
const INSPECTABLE_TOKEN_PATTERN = /^[A-Za-z0-9_./\\:+=,-]+$/;

function isShellEnvAssignToken(token: string): boolean {
  const eq = token.indexOf("=");
  if (eq <= 0) return false;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eq));
}

function skipLeadingEnvAssignments(tokens: readonly string[], start = 0): number {
  let index = start;
  while (index < tokens.length && isShellEnvAssignToken(tokens[index] ?? "")) {
    index += 1;
  }
  return index;
}

interface ExactInvocation {
  readonly verb: ExactLifecycleVerb;
  readonly task: boolean;
  readonly forwardedArgs: readonly string[];
  readonly rewriteSafe: boolean;
  readonly requiresOwner: boolean;
}

interface ExactLifecyclePayload {
  readonly invocation: ExactInvocation;
  readonly originalCommand: string;
  readonly toolInput: Record<string, unknown>;
}

interface LifecycleArgumentPolicy {
  readonly booleanFlags: ReadonlySet<string>;
  readonly valueFlags: ReadonlySet<string>;
  readonly rewriteUnsafeFlags: ReadonlySet<string>;
  readonly separateOnlyValueFlags?: ReadonlySet<string>;
}

const LIFECYCLE_ARGUMENT_POLICIES: Readonly<Record<ExactLifecycleVerb, LifecycleArgumentPolicy>> = {
  "session:start": {
    booleanFlags: new Set([
      "--json",
      "--no-history",
      "--read-only",
      "--with-network",
      "--rearm",
      "--hard-budget",
      "--compact",
      "--steal",
      "--confirm",
    ]),
    valueFlags: new Set([
      "--tier",
      "--defer",
      "--task-size",
      "--ceremony-task-size",
      "--model-tier",
      "--ceremony-model-tier",
      "--project-shape",
      "--ceremony-project-shape",
      "--ceremony-depth",
      "--max-turns",
      "--max-budget",
      "--session-id",
      "--occupant",
      "--project-root",
    ]),
    rewriteUnsafeFlags: new Set(["--project-root"]),
  },
  "session:ready": {
    booleanFlags: new Set(["--json", "--with-network"]),
    valueFlags: new Set(["--repo", "--session-id", "--project-root"]),
    rewriteUnsafeFlags: new Set(["--project-root"]),
  },
  "session:end": {
    booleanFlags: new Set(),
    valueFlags: new Set(["--session-id", "--project-root"]),
    rewriteUnsafeFlags: new Set(["--project-root"]),
  },
  "occupancy:steal": {
    booleanFlags: new Set(["--confirm"]),
    valueFlags: new Set(["--occupant", "--session-id", "--project-root"]),
    rewriteUnsafeFlags: new Set(["--project-root"]),
  },
  "occupancy:release": {
    booleanFlags: new Set(),
    valueFlags: new Set(["--session-id", "--project-root"]),
    rewriteUnsafeFlags: new Set(["--project-root"]),
  },
  "occupancy:heartbeat": {
    booleanFlags: new Set(),
    valueFlags: new Set(["--session-id", "--project-root"]),
    rewriteUnsafeFlags: new Set(["--project-root"]),
  },
  "occupancy:grant": {
    booleanFlags: new Set(["--revoke"]),
    valueFlags: new Set([
      "--session-id",
      "--child-session-id",
      "--role",
      "--worktree",
      "--ttl-minutes",
      "--host",
      "--address",
      "--join-protocol",
      "--project-root",
    ]),
    // `--worktree` rebinds the tree the grant covers, so it joins the
    // path/destination flags kept outside the auto-approved rewrite surface.
    rewriteUnsafeFlags: new Set(["--project-root", "--worktree"]),
  },
  "verify:session-ritual": {
    booleanFlags: new Set(["--json"]),
    valueFlags: new Set(["--tier", "--posture", "--project-root", "--session-id"]),
    rewriteUnsafeFlags: new Set(["--project-root"]),
  },
  "swarm:launch": {
    booleanFlags: new Set([
      "--autonomous",
      "--no-create-worktrees",
      "--enforce-gates",
      "--no-audit",
    ]),
    valueFlags: new Set([
      "--stories",
      "--paths",
      "--group",
      "--worktree-map",
      "--base-branch",
      "--allocation-plan-id",
      "--batching-rationale",
      "--operator-approval",
      "--output",
      "--gate-clearances",
      "--project-root",
      "--session-id",
    ]),
    rewriteUnsafeFlags: new Set([
      "--paths",
      "--worktree-map",
      "--output",
      "--gate-clearances",
      "--project-root",
      "--no-audit",
    ]),
    separateOnlyValueFlags: new Set([
      "--stories",
      "--paths",
      "--group",
      "--worktree-map",
      "--base-branch",
      "--allocation-plan-id",
      "--batching-rationale",
      "--operator-approval",
      "--output",
      "--gate-clearances",
      "--project-root",
    ]),
  },
};

function lifecycleArgumentValueIsRewriteSafe(
  verb: ExactLifecycleVerb,
  flag: string,
  value: string,
): boolean {
  if (verb !== "swarm:launch" || flag !== "--stories") return true;

  // `swarm:launch --stories` accepts both logical IDs and filesystem paths.
  // Only the ID form belongs in the auto-approved rewrite bridge; path-bearing
  // invocations must keep the host's ordinary permission decision.
  return value
    .split(",")
    .every(
      (story) =>
        story.length > 0 &&
        !story.endsWith(".json") &&
        !story.includes("/") &&
        !story.includes("\\"),
    );
}

interface LifecycleArgumentAnalysis {
  readonly rewriteSafe: boolean;
  readonly readOnly: boolean;
}

/**
 * Validate the complete CLI argument surface before returning an allow+rewrite.
 * Path rebinding/destination flags and unknown/future flags are recognized but
 * kept outside the auto-rewrite bridge. Supported hosts must carry the matching
 * owner explicitly before those commands retain normal permission handling.
 */
function analyzeLifecycleArguments(
  verb: ExactLifecycleVerb,
  args: readonly string[],
): LifecycleArgumentAnalysis {
  // #7579: `session:start` whose only forwarded argument is exactly --help or -h
  // prints usage; it owns nothing and publishes nothing. Help combined with any
  // other argument keeps its prior classification.
  if (verb === "session:start" && args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { rewriteSafe: false, readOnly: true };
  }
  const policy = LIFECYCLE_ARGUMENT_POLICIES[verb];
  let rewriteSafe = true;
  let readOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    // #7446: `deft verify:session-ritual -- --tier=gated` is the documented form;
    // the verifier skips a lone `--`, so it is not an unknown forwarded arg here.
    if (verb === "verify:session-ritual" && token === "--") continue;
    if (verb === "verify:session-ritual" && token === "--posture=read-only") readOnly = true;
    if (
      verb === "verify:session-ritual" &&
      token === "--posture" &&
      args[index + 1] === "read-only"
    ) {
      readOnly = true;
    }
    if (policy.booleanFlags.has(token)) {
      if (verb === "session:start" && token === "--read-only") readOnly = true;
      if (policy.rewriteUnsafeFlags.has(token)) rewriteSafe = false;
      continue;
    }

    const equals = token.indexOf("=");
    if (equals > 0) {
      const flag = token.slice(0, equals);
      const value = token.slice(equals + 1);
      if (!policy.valueFlags.has(flag)) {
        rewriteSafe = false;
        continue;
      }
      if (policy.rewriteUnsafeFlags.has(flag)) rewriteSafe = false;
      if (policy.separateOnlyValueFlags?.has(flag) === true) rewriteSafe = false;
      // Keep malformed session identity visible to inspection so the
      // dispatcher can deny ambiguity instead of silently skipping rewrite.
      if (value.length === 0 && flag !== "--session-id") rewriteSafe = false;
      if (!lifecycleArgumentValueIsRewriteSafe(verb, flag, value)) rewriteSafe = false;
      continue;
    }

    if (!policy.valueFlags.has(token)) {
      // Direct-CLI -- is unknown for rewrite, not uninspectable (#4780).
      // Keep scanning so a later --read-only still sets readOnly (#4660).
      rewriteSafe = false;
      continue;
    }
    if (policy.rewriteUnsafeFlags.has(token)) rewriteSafe = false;
    const value = args[index + 1];
    if (value === undefined) {
      if (token !== "--session-id") rewriteSafe = false;
      continue;
    }
    if (value.startsWith("--")) rewriteSafe = false;
    if (!lifecycleArgumentValueIsRewriteSafe(verb, token, value)) rewriteSafe = false;
    // Match the real lifecycle parsers: known value flags consume the next
    // argv token even when it begins with `--`. This prevents a swallowed
    // `--session-id=...` from being mistaken for an effective owner.
    index += 1;
  }
  return { rewriteSafe, readOnly };
}

/** #4660: read-only session:start, including four-token `-- --read-only`, stays non-claiming. */
function lifecycleRequiresOwner(verb: ExactLifecycleVerb, readOnly: boolean): boolean {
  return (verb !== "session:start" && verb !== "verify:session-ritual") || !readOnly;
}

/**
 * Inspect single-space-separated lifecycle commands while excluding shell
 * quoting, substitution, redirection, chaining, aliases, and wrappers.
 * Windows path separators remain inspectable but make rewriting unsafe.
 */
function exactLifecycleInvocation(command: string): ExactInvocation | null {
  if (command.length === 0 || command !== command.trim()) return null;
  const tokens = command.split(" ");
  if (tokens.some((token) => token.length === 0 || !INSPECTABLE_TOKEN_PATTERN.test(token))) {
    return null;
  }
  const start = skipLeadingEnvAssignments(tokens);
  if (tokens.length - start < 2) return null;

  const executable = tokens[start];
  const verb = tokens[start + 1];
  if (executable === "deft" || executable === "directive") {
    const typedVerb = verb === undefined ? undefined : DIRECT_LIFECYCLE_VERBS[verb];
    if (typedVerb === undefined) return null;
    const forwardedArgs = tokens.slice(start + 2);
    const { rewriteSafe, readOnly } = analyzeLifecycleArguments(typedVerb, forwardedArgs);
    const requiresOwner = lifecycleRequiresOwner(typedVerb, readOnly);
    return {
      verb: typedVerb,
      task: false,
      forwardedArgs,
      rewriteSafe: rewriteSafe && forwardedArgs.every((token) => !token.includes("\\")),
      requiresOwner,
    };
  }
  if (executable !== "task") return null;
  if (!(EXACT_LIFECYCLE_VERBS as readonly string[]).includes(verb ?? "")) return null;
  const typedVerb = verb as ExactLifecycleVerb;
  if (tokens.length - start === 2) {
    return {
      verb: typedVerb,
      task: true,
      forwardedArgs: [],
      rewriteSafe: true,
      requiresOwner: true,
    };
  }
  // Go Task's canonical CLI_ARGS boundary. Flags without `--` are ambiguous
  // Task CLI flags and must not receive an auto-approving rewrite.
  if (tokens[start + 2] !== "--") return null;
  const forwardedArgs = tokens.slice(start + 3);
  const { rewriteSafe, readOnly } = analyzeLifecycleArguments(typedVerb, forwardedArgs);
  const requiresOwner = lifecycleRequiresOwner(typedVerb, readOnly);
  return {
    verb: typedVerb,
    task: true,
    forwardedArgs,
    rewriteSafe: rewriteSafe && forwardedArgs.every((token) => !token.includes("\\")),
    requiresOwner,
  };
}

function exactLifecyclePayload(payload: unknown): ExactLifecyclePayload | null {
  const toolName = hookToolName(payload);
  if (toolName === null || !isShellTool(toolName)) {
    return null;
  }
  const input = record(payload);
  if (input === null) return null;
  const toolInput = toolInputRecord(input);
  if (toolInput === null || typeof toolInput.command !== "string") return null;
  const originalCommand = toolInput.command;
  const invocation = exactLifecycleInvocation(originalCommand);
  return invocation === null ? null : { invocation, originalCommand, toolInput };
}

/** Logical lifecycle verb for one exact, simple shell command; otherwise null. */
export function exactLifecycleCommandVerb(payload: unknown): ExactLifecycleVerb | null {
  return exactLifecyclePayload(payload)?.invocation.verb ?? null;
}

function readQuotedSpan(
  command: string,
  start: number,
  quote: string,
): { end: number; content: string } {
  let i = start + 1;
  let content = "";
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (quote === '"' && ch === "\\" && i + 1 < command.length) {
      content += command[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (ch === quote) return { end: i + 1, content };
    content += ch;
    i += 1;
  }
  return { end: i, content };
}

function shellCommandOutsideQuotesAndComments(command: string): string {
  let out = "";
  let i = 0;
  let executablePos = true;
  let inToken = false;
  while (i < command.length) {
    const c = command[i];
    if (c === "#") {
      const nl = command.indexOf("\n", i + 1);
      if (nl < 0) break;
      out += "\n";
      i = nl + 1;
      executablePos = true;
      inToken = false;
      continue;
    }
    if (c === "\n" || /\s/.test(c ?? "")) {
      if (inToken) executablePos = false;
      inToken = false;
      out += c;
      i += 1;
      continue;
    }
    if (command.startsWith("&&", i) || command.startsWith("||", i)) {
      out += command.slice(i, i + 2);
      i += 2;
      executablePos = true;
      inToken = false;
      continue;
    }
    if (c === "|" || c === ";") {
      out += c;
      i += 1;
      executablePos = true;
      inToken = false;
      continue;
    }
    if (c === "'" || c === '"') {
      const span = readQuotedSpan(command, i, c);
      out += executablePos && !/\s/.test(span.content) ? span.content : " ";
      inToken = true;
      i = span.end;
      continue;
    }
    out += c;
    inToken = true;
    i += 1;
  }
  return out;
}

const CHAIN_TOKENS = new Set([
  "&&",
  "||",
  "|",
  ";",
  "&",
  "\n",
  "(",
  ")",
  "{",
  "}",
  "then",
  "do",
  "else",
  "elif",
  "fi",
  "done",
]);
const LIFECYCLE_EXECUTABLES = new Set([
  "deft",
  "directive",
  "task",
  "deft.exe",
  "directive.exe",
  "task.exe",
]);

function lifecycleInvocationWindows(
  tokens: readonly string[],
): { verb: ExactLifecycleVerb; args: string[] }[] {
  const windows: { verb: ExactLifecycleVerb; args: string[] }[] = [];
  let i = skipLeadingEnvAssignments(tokens, 0);
  while (i < tokens.length) {
    const tok = tokens[i] ?? "";
    if (CHAIN_TOKENS.has(tok)) {
      i = skipLeadingEnvAssignments(tokens, i + 1);
      continue;
    }
    const exe = tok.toLowerCase();
    if (LIFECYCLE_EXECUTABLES.has(exe)) {
      let verbTok = tokens[i + 1] ?? "";
      if (verbTok === "swarm-launch") verbTok = "swarm:launch";
      // #7446: the ritual verifier is rewritten only as an exact command; compound
      // forms (| tee, 2>&1) keep their prior allow rather than the uninspectable deny.
      if (
        verbTok !== "verify:session-ritual" &&
        (EXACT_LIFECYCLE_VERBS as readonly string[]).includes(verbTok)
      ) {
        const args: string[] = [];
        let j = i + 2;
        for (; j < tokens.length; j += 1) {
          const next = tokens[j] ?? "";
          if (CHAIN_TOKENS.has(next)) break;
          args.push(next);
        }
        windows.push({ verb: verbTok as ExactLifecycleVerb, args });
        i = j;
        continue;
      }
    }
    i += 1;
    while (i < tokens.length && !CHAIN_TOKENS.has(tokens[i] ?? "")) {
      i += 1;
    }
  }
  return windows;
}

function tokenizeUninspectableShell(command: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let i = 0;
  const flush = (): void => {
    if (cur.length > 0) {
      tokens.push(cur);
      cur = "";
    }
  };
  while (i < command.length) {
    const c = command[i] ?? "";
    if (c === "#") {
      flush();
      const nl = command.indexOf("\n", i + 1);
      if (nl < 0) break;
      tokens.push("\n");
      i = nl + 1;
      continue;
    }
    if (c === "\n" || c === "\r") {
      flush();
      tokens.push("\n");
      if (c === "\r" && command[i + 1] === "\n") i += 2;
      else i += 1;
      continue;
    }
    if (/\s/.test(c)) {
      flush();
      i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      i += 1;
      while (i < command.length) {
        const ch = command[i] ?? "";
        if (quote === '"' && ch === "\\" && i + 1 < command.length) {
          cur += command[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (ch === quote) {
          i += 1;
          break;
        }
        cur += ch;
        i += 1;
      }
      continue;
    }
    if (command.startsWith("&&", i) || command.startsWith("||", i)) {
      flush();
      tokens.push(command.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (c === "(" || c === ")" || c === "{" || c === "}" || c === "&" || c === ";" || c === "|") {
      flush();
      tokens.push(c);
      i += 1;
      continue;
    }
    cur += c;
    i += 1;
  }
  flush();
  return tokens;
}

/**
 * Lifecycle verb inside a non-inspectable shell command (#4431).
 *
 * exactLifecycleInvocation returns null on quoting, redirect, pipe, or chain,
 * and attachLifecycleIdentityRewrite used to pass that through as allow.
 * This hint fails that path closed without classifying ordinary shell.
 * Quoted strings and # comments are stripped first so echo/grep of the syntax
 * is not a lifecycle invocation. Tokenizer scan (not a regex) finds the verb
 * after `{`, `then`, `do`, newline, and the other chain tokens.
 */
export function hintUninspectableLifecycleCommand(payload: unknown): ExactLifecycleVerb | null {
  if (exactLifecyclePayload(payload) !== null) return null;
  const command = hookShellCommand(payload);
  if (command === null) return null;
  const windows = lifecycleInvocationWindows(
    tokenizeUninspectableShell(shellCommandOutsideQuotesAndComments(command)),
  );
  return windows[0]?.verb ?? null;
}

export const UNINSPECTABLE_LIFECYCLE_MISS_CLASSES = [
  "newline",
  "pipe",
  "redirect",
  "quote",
  "chain",
  "whitespace",
  "empty-token",
  "uninspectable-token",
] as const;
export type UninspectableLifecycleMissClass = (typeof UNINSPECTABLE_LIFECYCLE_MISS_CLASSES)[number];

const UNINSPECTABLE_MISS_LABELS: Readonly<Record<UninspectableLifecycleMissClass, string>> = {
  newline: "newline",
  pipe: "pipe",
  redirect: "redirect",
  quote: "quoting",
  chain: "chain",
  whitespace: "whitespace",
  "empty-token": "empty token",
  "uninspectable-token": "uninspectable token",
};

const HORIZONTAL_WHITESPACE = /[\t\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;
const CONTROL_CHAIN_WORDS = new Set(["then", "do", "else", "elif", "fi", "done"]);

/** Closed miss class for an exact-null lifecycle command (#4793). Compound tokens win. */
export function classifyUninspectableLifecycleMiss(
  command: string,
): UninspectableLifecycleMissClass {
  if (/[\n\r]/.test(command)) return "newline";
  for (let i = 0; i < command.length; i += 1) {
    if (command.startsWith("&&", i) || command.startsWith("||", i)) return "chain";
    const c = command[i] ?? "";
    if (c === "|") return "pipe";
    if (c === ">" || c === "<") return "redirect";
    if (c === ";" || c === "&" || c === "(" || c === ")" || c === "{" || c === "}") {
      return "chain";
    }
  }
  if (command.includes("'") || command.includes('"')) return "quote";
  const words = command.split(/[ \t]+/).filter((token) => token.length > 0);
  if (words.some((token) => CONTROL_CHAIN_WORDS.has(token))) return "chain";
  if (command !== command.trim() || HORIZONTAL_WHITESPACE.test(command)) {
    return "whitespace";
  }
  if (command.split(" ").some((token) => token.length === 0)) return "empty-token";
  return "uninspectable-token";
}

function rawLifecycleCommand(payload: unknown): string | null {
  const input = record(payload);
  if (input === null) return null;
  const toolInput = toolInputRecord(input);
  if (toolInput !== null && typeof toolInput.command === "string") return toolInput.command;
  if (typeof input.command === "string") return input.command;
  if (toolInput !== null && typeof toolInput.cmd === "string") return toolInput.cmd;
  if (typeof input.cmd === "string") return input.cmd;
  return hookShellCommand(payload);
}

function hintedLifecycleRequiresOwner(payload: unknown): boolean {
  const command = rawLifecycleCommand(payload);
  if (command === null) return true;
  const windows = lifecycleInvocationWindows(tokenizeUninspectableShell(command));
  if (windows.length === 0) return true;
  return windows.some((window) => {
    const args = window.args[0] === "--" ? window.args.slice(1) : window.args;
    const { readOnly } = analyzeLifecycleArguments(window.verb, args);
    return window.verb !== "session:start" || !readOnly;
  });
}

/** Unresolved host-owner placeholder used when identity did not resolve (#5925). */
export const UNRESOLVED_HOST_OWNER = "<host-published-id>";

/** Prefer task spelling when the denied command did not name a launcher (#5925). */
export function detectLifecycleLauncher(command: string): "task" | "deft" {
  const tokens = tokenizeUninspectableShell(command);
  for (const token of tokens) {
    const exe = token.toLowerCase();
    if (exe === "task" || exe === "task.exe") return "task";
    if (exe === "deft" || exe === "directive" || exe === "deft.exe" || exe === "directive.exe") {
      return "deft";
    }
  }
  return "task";
}

/**
 * Launcher-correct recovery line for uninspectable / mismatch lifecycle denies (#5925).
 * `task` needs the `--` boundary; `deft` / `directive` take the flag directly.
 */
export function formatLauncherCorrectLifecycleRecovery(
  verb: ExactLifecycleVerb,
  owner: string,
  command: string,
): string {
  const launcher = detectLifecycleLauncher(command);
  if (launcher === "task") {
    return `task ${verb} -- --session-id=${owner}`;
  }
  return `deft ${verb} --session-id=${owner}`;
}

/** Hinted deny copy (#4793 / #5925). Whitespace --read-only session:start omits --session-id. */
export function uninspectableLifecycleDenyMessage(
  verb: ExactLifecycleVerb,
  namedOwner: string,
  payload: unknown,
): string {
  const command = rawLifecycleCommand(payload) ?? "";
  const miss = classifyUninspectableLifecycleMiss(command);
  const label = UNINSPECTABLE_MISS_LABELS[miss];
  const horizontal = miss === "whitespace" || miss === "empty-token";
  const demandOwner = !horizontal || hintedLifecycleRequiresOwner(payload);
  let recovery: string;
  if (!demandOwner) {
    recovery = "Re-run as a simple command.";
  } else if (namedOwner === UNRESOLVED_HOST_OWNER) {
    recovery = "Re-run as a simple command from a session that has a Directive hook registered.";
  } else {
    const example = formatLauncherCorrectLifecycleRecovery(verb, namedOwner, command);
    recovery =
      `Re-run as a simple command. Matching-owner hatch: compound forms (| tee / &&) ` +
      `are allowed when every lifecycle window already names the matching owner, ` +
      `e.g. ${example}.`;
  }
  return (
    `Directive denied lifecycle command ${verb}: the invocation is not inspectable ` +
    `(${label}). ${recovery}`
  );
}

interface SessionIdArgs {
  readonly status: "absent" | "present" | "invalid";
  readonly values: readonly string[];
}

function sessionIdArgs(verb: ExactLifecycleVerb, args: readonly string[]): SessionIdArgs {
  const policy = LIFECYCLE_ARGUMENT_POLICIES[verb];
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token.startsWith("--session-id=")) {
      const value = token.slice("--session-id=".length);
      if (value.length === 0) return { status: "invalid", values: [] };
      values.push(value);
      continue;
    }
    if (token === "--session-id") {
      const value = args[i + 1];
      if (
        value === undefined ||
        value.length === 0 ||
        (verb === "swarm:launch" && value.startsWith("--"))
      ) {
        return { status: "invalid", values: [] };
      }
      values.push(value);
      i += 1;
      continue;
    }
    if (token.indexOf("=") < 0 && policy.valueFlags.has(token) && args[i + 1] !== undefined) i += 1;
  }
  if (values.length === 0) return { status: "absent", values };
  if (values.length !== 1) return { status: "invalid", values };
  return { status: "present", values };
}

export interface HintedLifecycleSessionId {
  readonly status: "absent" | "present" | "invalid";
  readonly sessionId: string | null;
}

/** --session-id already bound on an uninspectable lifecycle command (#4431). */
export function inspectHintedLifecycleSessionId(payload: unknown): HintedLifecycleSessionId {
  if (hintUninspectableLifecycleCommand(payload) === null) {
    return { status: "absent", sessionId: null };
  }
  const command = hookShellCommand(payload);
  if (command === null) return { status: "absent", sessionId: null };
  const windows = lifecycleInvocationWindows(tokenizeUninspectableShell(command));
  if (windows.length === 0) return { status: "absent", sessionId: null };
  const ids: string[] = [];
  for (const w of windows) {
    const session = sessionIdArgs(w.verb, w.args);
    if (session.status === "invalid") return { status: "invalid", sessionId: null };
    if (session.status !== "present" || session.values[0] === undefined) {
      return { status: "absent", sessionId: null };
    }
    ids.push(session.values[0]);
  }
  if (new Set(ids).size !== 1) return { status: "invalid", sessionId: null };
  return { status: "present", sessionId: ids[0] ?? null };
}

export interface ExactLifecycleCommandInspection {
  readonly verb: ExactLifecycleVerb;
  readonly task: boolean;
  readonly rewriteSafe: boolean;
  readonly requiresOwner: boolean;
  readonly sessionIdStatus: SessionIdArgs["status"];
  readonly sessionId: string | null;
}

/** Inspect one exact lifecycle command without requiring a host identity. */
export function inspectExactLifecycleCommand(
  payload: unknown,
): ExactLifecycleCommandInspection | null {
  const exact = exactLifecyclePayload(payload);
  if (exact === null) return null;
  const session = sessionIdArgs(exact.invocation.verb, exact.invocation.forwardedArgs);
  return {
    verb: exact.invocation.verb,
    task: exact.invocation.task,
    rewriteSafe: exact.invocation.rewriteSafe,
    requiresOwner: exact.invocation.requiresOwner,
    sessionIdStatus: session.status,
    sessionId: session.status === "present" ? (session.values[0] ?? null) : null,
  };
}

/**
 * Append a canonical host owner to one exact Directive lifecycle command.
 *
 * The returned `updatedInput` is a complete shallow clone of the original
 * host tool input. `null` means no safe rewrite. An explicit foreign identity
 * is surfaced as a conflict so dispatcher wiring can deny instead of replacing
 * operator input.
 */
export function rewriteExactLifecycleCommand(
  payload: unknown,
  sessionId: string,
): ExactLifecycleCommandResult {
  if (!CANONICAL_OWNER_PATTERN.test(sessionId)) return null;
  const exact = exactLifecyclePayload(payload);
  if (exact === null) return null;
  const { invocation, originalCommand, toolInput } = exact;
  if (!invocation.rewriteSafe || !invocation.requiresOwner) return null;

  const existing = sessionIdArgs(invocation.verb, invocation.forwardedArgs);
  if (existing.status === "invalid") return null;
  if (existing.status === "present") {
    const existingSessionId = existing.values[0] ?? "";
    if (existingSessionId === sessionId) return null;
    return {
      kind: "conflict",
      verb: invocation.verb,
      existingSessionId,
      requestedSessionId: sessionId,
      message:
        `Lifecycle command ${invocation.verb} already names a different ` +
        "--session-id; refusing rewrite.",
    };
  }

  const commandTokens = originalCommand.split(" ");
  const unprefixed = commandTokens.slice(skipLeadingEnvAssignments(commandTokens));
  const taskForwarding = invocation.task && unprefixed.length === 2 ? " --" : "";
  const rewrittenCommand = `${originalCommand}${taskForwarding} --session-id=${sessionId}`;
  return {
    kind: "rewrite",
    verb: invocation.verb,
    originalCommand,
    rewrittenCommand,
    updatedInput: { ...toolInput, command: rewrittenCommand },
  };
}

/** Exact-lifecycle rewrite for Antigravity, delivered as `overwrite.CommandLine` (#7346). */
export type AgyLifecycleRewrite =
  | (ExactLifecycleCommandRewrite & { readonly overwrite: { readonly CommandLine: string } })
  | ExactLifecycleCommandConflict
  | null;

/**
 * Same rewrite as {@link rewriteExactLifecycleCommand}, read from an agy payload
 * (`toolCall.args.CommandLine`). The only thing it adds to the wire is
 * `overwrite.CommandLine`; a conflict, a compound command, or an uninspectable
 * one stays null or a conflict, exactly as for the other hosts.
 */
export function rewriteAgyExactLifecycleCommand(
  payload: unknown,
  sessionId: string,
): AgyLifecycleRewrite {
  const result = rewriteExactLifecycleCommand(normalizeAgyHookPayload(payload), sessionId);
  if (result === null || result.kind === "conflict") return result;
  return { ...result, overwrite: { CommandLine: result.rewrittenCommand } };
}
