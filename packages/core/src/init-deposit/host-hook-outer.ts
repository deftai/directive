/**
 * v261027 thin host `.mjs` outer (#5994 / AC9.1 / AC9.12).
 *
 * Registered host command is `node <deposit>/deft-hook-<sha8>.mjs …`.
 * Outer uses Node built-ins only until entry guards pass, then spawns pin
 * `hook-bin.js`. No timeout logic in the outer (#5920 / #5988 out of scope).
 *
 * F1 operator-disable eligibility (#6122 / #6740): quietAllow only for a valid
 * kill record (`.deft/authz/kill-switch.disable`: a regular file, not a link,
 * with the exact whole lines `schema=deft.kill-switch.v1` and `gitDir=` plus
 * `git rev-parse --absolute-git-dir`). A bare root flag file never selects it.
 * The outer passes `--kill-switch-reader v1` to hook-bin; an older runtime
 * refuses the unknown argument, which the outer reports as a hook failure
 * (fails closed). With no runtime, the outer prints the one bare-flag or
 * invalid-record warning itself; otherwise the runtime prints it.
 *
 * The outer runs the first steps of the shared entry order
 * (`install-health/constants.ts`, #6620): disabled → runtime missing → run the
 * runtime's hook-bin. Its messages are rows of that table.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { containedRemove, containedRename, containedWrite } from "../fs/contained-write.js";
import { agyHelperOuterSource } from "../hooks/classify/agy-helper-outer.js";
import {
  AGY_DIRECTIVE_HOOK_NAME,
  agyHookOrderOuterSource,
} from "../hooks/classify/agy-hook-order.js";
import {
  PI_ADMISSION_VERDICT,
  type PiAdmissionVerdict,
  type PiDepositWiring,
  piDepositAdmitted,
} from "../hooks/classify/pi-observation.js";
import type { HookHost } from "../hooks/dispatcher.js";
import { SHELL_TOOL_NAMES } from "../hooks/tools.js";
import { ENTRY_GUARD_MESSAGES } from "../install-health/constants.js";
import {
  PIN_MISMATCH_RECOVERY_COMMANDS,
  PIN_MISMATCH_SIMPLE_COMMAND_SOURCE,
} from "../install-health/recovery-admit.js";
import {
  formatInvalidKillRecordWarning,
  KILL_SWITCH_BARE_FLAG_NAME,
  KILL_SWITCH_BARE_FLAG_WARNING,
  KILL_SWITCH_READER_FLAG,
  KILL_SWITCH_READER_VERSION,
  KILL_SWITCH_RECORD_GIT_DIR_PREFIX,
  KILL_SWITCH_RECORD_REL,
  KILL_SWITCH_RECORD_SCHEMA_LINE,
  type KillSwitchRecordInvalidReason,
} from "../policy/kill-switch-record.js";

/**
 * Missing-runtime exception note (#7275 Prefer-A Bound): names that the exact
 * project install is admitted; does not claim every agent tool stays blocked.
 */
export const HOST_HOOK_MISSING_PIN_INSTALL_EXCEPTION =
  "The exact project install named above is allowed through a shell tool at the project root; other agent tool calls stay blocked until that install succeeds.";

/**
 * The outer's missing-runtime message (AC9.12 / #7275): the `runtime-missing`
 * row plus the install-exception note. `{install}` is filled in from the
 * project's lockfile when the outer runs.
 */
export const HOST_HOOK_MISSING_PIN_PROJECT_PM_GUIDANCE = `${ENTRY_GUARD_MESSAGES["runtime-missing"]} ${HOST_HOOK_MISSING_PIN_INSTALL_EXCEPTION}`;

export const HOST_HOOK_OUTER_PIN_HOOK_BIN_REL =
  "node_modules/@deftai/directive-runtime/dist/hook-bin.js";

/** Stable host-hook outer filename (AC9.1 / #7560 / #7697). */
export const HOST_HOOK_OUTER_STABLE_NAME = "deft-hook.mjs";

/** Legacy content-hashed outer filename (`deft-hook-<sha8>.mjs`). */
export const HOST_HOOK_OUTER_LEGACY_RE = /^deft-hook-[a-f0-9]{8}\.mjs$/;

/** Stable or legacy content-hashed outer filename (`deft-hook.mjs` or `deft-hook-<sha8>.mjs`). */
export const HOST_HOOK_OUTER_FILE_RE = /^deft-hook(?:-[a-f0-9]{8})?\.mjs$/;

/** Marker embedded in legacy `deft-hook-<sha8>.mjs` forwarders written on the switching run. */
export const HOST_HOOK_LEGACY_FORWARDER_MARKER = "// deft-hook-legacy-forwarder:v1";

/** True when `name` is the stable outer filename or a legacy `deft-hook-<sha8>.mjs` filename. */
export function isHostHookOuterFileName(name: string): boolean {
  return HOST_HOOK_OUTER_FILE_RE.test(name);
}

/** True when `name` is a legacy `deft-hook-<sha8>.mjs` filename. */
export function isLegacyHostHookOuterFileName(name: string): boolean {
  return HOST_HOOK_OUTER_LEGACY_RE.test(name);
}

/** True when `text` is a Directive legacy forwarder written on a switching upgrade/repair. */
export function isHostHookLegacyForwarder(text: string): boolean {
  return text.includes(HOST_HOOK_LEGACY_FORWARDER_MARKER);
}

/**
 * Outer filename (AC9.1 / #7697): returns the stable `deft-hook.mjs` when `sha8`
 * is omitted, or the legacy hashed `deft-hook-<sha8>.mjs` when a `sha8` is given.
 */
export function hostHookOuterFileName(sha8?: string): string {
  return sha8 !== undefined && sha8.length > 0
    ? `deft-hook-${sha8}.mjs`
    : HOST_HOOK_OUTER_STABLE_NAME;
}

/** Deposit directory that holds `deft-hook.mjs` (and legacy forwarders) for `host` (#7349). */
export function hostHookOuterDepositDir(host: HookHost): string {
  switch (host) {
    case "grok":
      return ".grok/hooks";
    case "cursor":
      return ".cursor/hooks";
    case "claude":
      return ".claude";
    case "codex":
      return ".codex";
    case "agy":
      return ".agents";
    case "pi":
      return ".pi";
    default: {
      const _exhaustive: never = host;
      return _exhaustive;
    }
  }
}

/** Directive's thin Pi ESM extension spawner path (OVPR v261202 / AC9.1 / #7772). */
export const PI_EXTENSION_REL_PATH = ".pi/extensions/deft-directive.js";

/** Marker line identifying Directive's managed Pi extension spawner (never touches user extensions). */
export const PI_EXTENSION_MARKER = "Directive Pi thin hook spawner";

/** Proven wiring properties for the committed Pi extension spawner (#7753 / #7772). */
export const PI_DEPOSIT_WIRING: PiDepositWiring = {
  extensionFreezesEventInputOnAllow: true,
  failsClosedOnSpawnErrorOrMalformedStdout: true,
};

/** Single gate controlling whether `.pi/` extension + outer deposit is admitted (#7772). */
export function isPiDepositAdmitted(
  verdict: PiAdmissionVerdict | null | undefined = PI_ADMISSION_VERDICT,
  wiring: PiDepositWiring = PI_DEPOSIT_WIRING,
): boolean {
  return piDepositAdmitted(verdict, wiring);
}

/** True when `source` is Directive's managed `.pi/extensions/deft-directive.js` spawner. */
export function isManagedPiExtensionSource(source: string): boolean {
  return source.includes(PI_EXTENSION_MARKER) && source.includes(".pi/deft-hook.mjs");
}

/**
 * Thin ESM extension spawner deposited at `.pi/extensions/deft-directive.js`
 * (OVPR v261202 / `ovpr-d-002` RC / #7771 / #7772).
 *
 * Uses Node built-ins only, applies the v261119 nearest-`.git` checkout-top
 * locator rule to cwd selection, spawns `node <checkout-top>/.pi/deft-hook.mjs`
 * with `shell: false`, fails closed on spawn error/timeout/non-zero/missing
 * outer/unparseable stdout, deep-freezes `event.input` + `event` on allow, and
 * holds zero policy and zero duplicated AC9.12 entry guards.
 */
export function piExtensionSpawnerSource(): string {
  return `/**
 * ${PI_EXTENSION_MARKER} (OVPR v261202 / AC9.1 / #7753 / #7772).
 * Node built-ins only. Zero policy and zero duplicated AC9.12 guards.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const OUTER_REL = ".pi/deft-hook.mjs";
const TOOL_TIMEOUT_MS = 25000;

function findCheckoutTop(startDir) {
  let dir = resolve(typeof startDir === "string" && startDir.length > 0 ? startDir : process.cwd());
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isRegularOuter(filePath) {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const child = value[key];
    if (child !== null && typeof child === "object") {
      deepFreeze(child, seen);
    }
  }
  return Object.freeze(value);
}

function readSessionId(ctx) {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id === "string" && id.trim().length > 0) return id.trim();
  } catch {
    /* ignore */
  }
  if (typeof ctx?.sessionId === "string" && ctx.sessionId.trim().length > 0) {
    return ctx.sessionId.trim();
  }
  return "";
}

function parseDecision(stdout) {
  const trimmed = typeof stdout === "string" ? stdout.trim() : "";
  if (trimmed.length === 0) {
    return { block: true, reason: "Directive Pi hook produced empty stdout (fail-closed)." };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { block: true, reason: "Directive Pi hook produced invalid JSON stdout (fail-closed)." };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      block: true,
      reason: "Directive Pi hook stdout must be a single JSON object (fail-closed).",
    };
  }
  if (parsed.decision === "allow") {
    if (parsed.block === true) {
      return {
        block: true,
        reason: "Directive Pi hook emitted contradictory allow+block decision (fail-closed).",
      };
    }
    return { block: false };
  }
  if (parsed.decision === "deny") {
    if (parsed.block === false) {
      return {
        block: true,
        reason: "Directive Pi hook emitted contradictory deny+unblocked decision (fail-closed).",
      };
    }
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim().length > 0
        ? parsed.reason.trim()
        : "Directive denied this Pi tool call.";
    return { block: true, reason };
  }
  return {
    block: true,
    reason: "Directive Pi hook emitted an unrecognized decision value (fail-closed).",
  };
}

function runOuter(checkoutTop, eventName, payload) {
  const outer = join(checkoutTop, OUTER_REL);
  if (!isRegularOuter(outer)) {
    return {
      missing: true,
      reason:
        "Directive's hook file is missing in " +
        checkoutTop +
        "; a person restores it or runs \`directive install --repair\`.",
    };
  }
  const res = spawnSync(process.execPath, [outer, "--host", "pi", "--event", eventName], {
    cwd: checkoutTop,
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: TOOL_TIMEOUT_MS,
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { missing: false, res };
}

export default function directivePiExtension(pi) {
  pi.on("session_start", (_event, ctx) => {
    const startDir = typeof ctx?.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();
    const top = findCheckoutTop(startDir);
    if (top === null) return;
    const sessionId = readSessionId(ctx);
    runOuter(top, "session.start", {
      hookEventName: "session_start",
      ...(sessionId.length > 0 ? { session_id: sessionId } : {}),
      cwd: startDir,
    });
  });

  pi.on("tool_call", (event, ctx) => {
    const startDir = typeof ctx?.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();
    const top = findCheckoutTop(startDir);
    if (top === null) {
      return undefined;
    }
    const sessionId = readSessionId(ctx);
    const out = runOuter(top, "tool.before", {
      hookEventName: "tool_call",
      ...(sessionId.length > 0 ? { session_id: sessionId } : {}),
      cwd: startDir,
      toolName: typeof event?.toolName === "string" ? event.toolName : "",
      input: event?.input ?? {},
    });
    if (out.missing) {
      return { block: true, reason: out.reason };
    }
    const { res } = out;
    if (res.error) {
      const code = typeof res.error.code === "string" ? res.error.code : "ERROR";
      if (code === "ETIMEDOUT") {
        return {
          block: true,
          reason: "Directive Pi hook timed out before returning a decision (fail-closed).",
        };
      }
      return {
        block: true,
        reason: "Directive Pi hook failed to start (" + code + "; fail-closed).",
      };
    }
    if (res.status === null) {
      return {
        block: true,
        reason: "Directive Pi hook terminated without an exit status (fail-closed).",
      };
    }
    if (res.status !== 0) {
      const parsed = parseDecision(res.stdout);
      if (parsed.block && parsed.reason) return { block: true, reason: parsed.reason };
      return {
        block: true,
        reason: "Directive Pi hook exited with status " + res.status + " (fail-closed).",
      };
    }
    const verdict = parseDecision(res.stdout);
    if (verdict.block) {
      return { block: true, reason: verdict.reason };
    }
    if (event && typeof event === "object") {
      deepFreeze(event.input);
      Object.freeze(event);
    }
    return undefined;
  });
}
`;
}

/** Host registration file that lists Directive PreToolUse entries (#7349). */
export function hostHookRegistrationRelPath(host: HookHost): string {
  switch (host) {
    case "claude":
      return ".claude/settings.json";
    case "grok":
      return ".grok/hooks/deft.json";
    case "cursor":
      return ".cursor/hooks.json";
    case "codex":
      return ".codex/hooks.json";
    case "agy":
      return ".agents/hooks.json";
    case "pi":
      return PI_EXTENSION_REL_PATH;
    default: {
      const _exhaustive: never = host;
      return _exhaustive;
    }
  }
}

/** Glob operators use when verifying outer files for `host` (#7349 / #7697). */
export function hostHookOuterGlobRel(host: HookHost): string {
  return `${hostHookOuterDepositDir(host)}/deft-hook*.mjs`;
}

/**
 * Operator-facing paths repair / disable must name when rewriting host hooks
 * (#7349 Prefer-A Bound P3): registration file + outer module glob.
 */
export function hostHookRepairDisclosurePaths(host: HookHost): readonly string[] {
  return [hostHookRegistrationRelPath(host), hostHookOuterGlobRel(host)];
}

/** Repair-plan bullet SoT when host-hook opt-out rewrite/remove may run (#7349). */
export function hostHookRepairOptOutDisclosureBullet(host: HookHost = "claude"): string {
  const paths = hostHookRepairDisclosurePaths(host).join(", ");
  return `rewrite or remove Directive host hooks when plan.policy.hostHooks opts out (${paths})`;
}

/** Deposit-relative path for the committed outer (stable `deft-hook.mjs` when `sha8` omitted). */
export function hostHookOuterRelPath(host: HookHost, sha8?: string): string {
  return `${hostHookOuterDepositDir(host)}/${hostHookOuterFileName(sha8)}`;
}

let atomicOuterCounter = 0;

/**
 * Write a host-hook outer or forwarder atomically (temp file in the same dir + rename)
 * under project containment (#7560 / #7697).
 */
export function writeHostHookOuterAtomic(
  projectRoot: string,
  relPath: string,
  source: string,
  mutationKind: "wrote" | "stripped" = "wrote",
): void {
  const root = resolve(projectRoot);
  const absPath = join(root, relPath);
  const parent = dirname(absPath);
  atomicOuterCounter += 1;
  const temporary = join(
    parent,
    `${basename(absPath)}.deft-${process.pid}-${atomicOuterCounter}.tmp`,
  );
  let renamed = false;
  try {
    containedWrite({
      root,
      target: temporary,
      data: source,
      mode: "replace",
      mutation: { kind: mutationKind, path: relPath },
    });
    containedRename({
      root,
      from: temporary,
      to: absPath,
      mutation: false,
    });
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        containedRemove({ root, target: temporary, mutation: false });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

/**
 * List existing Directive outer/forwarder regular files (`deft-hook.mjs` and
 * `deft-hook-<sha8>.mjs`) under `host`'s deposit dir, sorted POSIX-relative.
 */
export function listHostHookOuterFiles(projectRoot: string, host: HookHost): string[] {
  const dirRel = hostHookOuterDepositDir(host);
  const dirAbs = join(projectRoot, dirRel);
  if (!existsSync(dirAbs)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dirAbs)) {
    if (!HOST_HOOK_OUTER_FILE_RE.test(name)) continue;
    const rel = `${dirRel}/${name}`;
    try {
      const lst = lstatSync(join(projectRoot, rel));
      if (!lst.isSymbolicLink() && lst.isFile()) out.push(rel);
    } catch {
      /* skip unreadable */
    }
  }
  return out.sort();
}

export interface ReconcileLegacyOutersResult {
  /** Legacy `deft-hook-<sha8>.mjs` files atomically rewritten as forwarders (switching run). */
  readonly forwarded: string[];
  /** Previously-forwarded `deft-hook-<sha8>.mjs` files removed because no registration names them. */
  readonly removed: string[];
}

/**
 * Reconcile legacy `deft-hook-<sha8>.mjs` files under `host`'s deposit dir (#7560 / #7697):
 * - On the switching run (legacy file is not yet a forwarder): rewrite atomically as a
 *   forwarder that runs sibling `deft-hook.mjs`; do NOT delete it.
 * - On a later run (legacy file is already a forwarder): remove it when no registration in
 *   `keep` names it, and report it in `removed`; keep and refresh if still referenced.
 */
export function reconcileLegacyHostHookOuters(
  projectRoot: string,
  host: HookHost,
  keep: ReadonlySet<string> = new Set(),
): ReconcileLegacyOutersResult {
  const dirRel = hostHookOuterDepositDir(host);
  const dirAbs = join(projectRoot, dirRel);
  if (!existsSync(dirAbs)) return { forwarded: [], removed: [] };
  const forwarderSource = hostHookLegacyForwarderSource();
  const forwarderLf = forwarderSource.replace(/\r\n/g, "\n");
  const forwarded: string[] = [];
  const removed: string[] = [];
  for (const name of readdirSync(dirAbs).sort()) {
    if (!HOST_HOOK_OUTER_LEGACY_RE.test(name)) continue;
    const rel = `${dirRel}/${name}`;
    const abs = join(projectRoot, rel);
    let prior: string;
    try {
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      prior = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    if (isHostHookLegacyForwarder(prior)) {
      if (!keep.has(name)) {
        if (
          containedRemove({
            root: projectRoot,
            target: abs,
            mutation: { path: rel },
          }).removed
        ) {
          removed.push(rel);
        }
      } else if (prior.replace(/\r\n/g, "\n") !== forwarderLf) {
        writeHostHookOuterAtomic(projectRoot, rel, forwarderSource);
        forwarded.push(rel);
      }
      continue;
    }
    // Switching run: rewrite pre-switch hashed outer atomically as a forwarder; never delete.
    writeHostHookOuterAtomic(projectRoot, rel, forwarderSource);
    forwarded.push(rel);
  }
  return { forwarded, removed };
}

/**
 * Delete every `deft-hook.mjs` and `deft-hook-<sha8>.mjs` under the host deposit dir (#7349 / #7697).
 * When a kept legacy filename is a forwarder on disk, also keep sibling `deft-hook.mjs` so the
 * preserved registration does not lose its target. Returns relative paths that were removed.
 */
export function removeHostHookOuterModules(
  projectRoot: string,
  host: HookHost,
  keep: ReadonlySet<string> = new Set(),
): string[] {
  const dirRel = hostHookOuterDepositDir(host);
  const dirAbs = join(projectRoot, dirRel);
  if (!existsSync(dirAbs)) return [];
  const effectiveKeep = new Set(keep);
  if (!effectiveKeep.has(HOST_HOOK_OUTER_STABLE_NAME)) {
    for (const keptName of keep) {
      if (!HOST_HOOK_OUTER_LEGACY_RE.test(keptName)) continue;
      const keptAbs = join(dirAbs, keptName);
      try {
        const st = lstatSync(keptAbs);
        if (
          !st.isSymbolicLink() &&
          st.isFile() &&
          isHostHookLegacyForwarder(readFileSync(keptAbs, "utf8"))
        ) {
          effectiveKeep.add(HOST_HOOK_OUTER_STABLE_NAME);
          break;
        }
      } catch {
        /* unreadable or absent kept file */
      }
    }
  }
  const removed: string[] = [];
  for (const name of readdirSync(dirAbs)) {
    if (!HOST_HOOK_OUTER_FILE_RE.test(name)) continue;
    if (effectiveKeep.has(name)) continue;
    const rel = `${dirRel}/${name}`;
    const abs = join(projectRoot, rel);
    if (
      containedRemove({
        root: projectRoot,
        target: abs,
        mutation: { path: rel },
      }).removed
    ) {
      removed.push(rel);
    }
  }
  return removed;
}

const GROK_PRETOOLUSE_WRAPPER_REL = ".grok/hooks/deft-pretooluse-wrapper.sh";

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** True when a registered command is Directive-managed for `host` (#7349). */
export function isDirectiveManagedHostHookCommand(commandText: string, host: HookHost): boolean {
  if (isHostHookOuterCommand(commandText)) return true;
  if (commandText.includes("deft-pretooluse-wrapper.sh")) return host === "grok";
  if (
    commandText.includes("deft-hook") ||
    commandText.includes("deft hook:dispatch") ||
    commandText.includes("node_modules/@deftai/directive-runtime/dist/hook-bin.js") ||
    commandText.includes("deft-cursor-hook-adapter.mjs")
  ) {
    return true;
  }
  // --host alone is not ownership (#7349 Greptile): company-check --host claude must stay.
  return false;
}

function withoutManagedNestedHooks(value: unknown, host: HookHost): unknown | null {
  const group = objectRecord(value);
  if (group === null || !Array.isArray(group.hooks)) return value;
  const kept = group.hooks.filter((candidate) => {
    const commandText = hostHookEntryText(candidate);
    return !(commandText !== null && isDirectiveManagedHostHookCommand(commandText, host));
  });
  if (kept.length === group.hooks.length) return value;
  return kept.length === 0 ? null : { ...group, hooks: kept };
}

function stripNestedHostHookConfig(
  config: Record<string, unknown>,
  host: HookHost,
): Record<string, unknown> {
  const hooks = objectRecord(config.hooks);
  if (hooks === null) {
    const { hooks: _hooks, ...rest } = config;
    return rest;
  }
  const nextHooks: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) {
      nextHooks[key] = value;
      continue;
    }
    // Every nested event: strip managed commands inside the group; keep the group if user hooks remain.
    const filtered = value
      .map((entry) => withoutManagedNestedHooks(entry, host))
      .filter((entry) => entry !== null);
    if (filtered.length > 0) nextHooks[key] = filtered;
  }
  if (Object.keys(nextHooks).length === 0) {
    const { hooks: _hooks, ...rest } = config;
    return rest;
  }
  return { ...config, hooks: nextHooks };
}

function stripCursorHostHookConfig(config: Record<string, unknown>): Record<string, unknown> {
  const hooks = objectRecord(config.hooks);
  if (hooks === null) {
    const { hooks: _hooks, version: _version, ...rest } = config;
    return rest;
  }
  const nextHooks: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) {
      nextHooks[key] = value;
      continue;
    }
    const filtered = value.filter((entry) => {
      const record = objectRecord(entry);
      if (typeof record?.command !== "string") return true;
      return !isDirectiveManagedHostHookCommand(record.command, "cursor");
    });
    if (filtered.length > 0) nextHooks[key] = filtered;
  }
  if (Object.keys(nextHooks).length === 0) {
    const { hooks: _hooks, version: _version, ...rest } = config;
    return rest;
  }
  return { ...config, version: 1, hooks: nextHooks };
}

/**
 * Encode a message template (with `{checkout}`) as a single-quoted JS expression
 * that uses `c(N)` (`String.fromCharCode`) for shell-active characters so the
 * agy `node -e "<JS>"` string contains zero `"`, `$`, backtick, `\`, `%`, or `!`
 * under win32 `cmd /c` and POSIX `/bin/sh -c` (#7560 / #7698).
 */
function toShellSafeLocatorExpr(template: string, checkoutIdent: string): string {
  const parts: string[] = [];
  for (const segment of template.split("{checkout}")) {
    if (parts.length > 0) parts.push(checkoutIdent);
    let buf = "";
    for (const ch of segment) {
      if (
        ch === "'" ||
        ch === "`" ||
        ch === '"' ||
        ch === "\\" ||
        ch === "$" ||
        ch === "%" ||
        ch === "!"
      ) {
        if (buf.length > 0) {
          parts.push(`'${buf}'`);
          buf = "";
        }
        parts.push(`c(${ch.charCodeAt(0)})`);
      } else {
        buf += ch;
      }
    }
    if (buf.length > 0) parts.push(`'${buf}'`);
  }
  return parts.join("+");
}

/**
 * Shell-safe Node locator for agy (#7560 / #7698, AC9.1). One double-quoted
 * `node -e` string with single-quoted JS inside and zero `"`, `$`, backtick,
 * backslash, `%`, `!`, `&`, `|`, `<`, or `>`. Walks from the current folder to
 * the checkout top (`.git`), runs `.agents/deft-hook.mjs` when it is a regular
 * file, and emits agy's deny JSON with `ENTRY_GUARD_MESSAGES["missing-hook"]`
 * (never allow, never `MODULE_NOT_FOUND`) when missing or not a regular file.
 */
export const AGY_HOOK_LOCATOR_SOURCE = [
  "const f=require('node:fs'),p=require('node:path'),u=require('node:url'),c=String.fromCharCode,[r,...a]=process.argv.slice(1);",
  "let d=process.cwd();",
  "for(;f.existsSync(p.join(d,'.git'))===false;d=p.dirname(d))if(p.dirname(d)===d){d=process.cwd();if(p.basename(d)==='.agents')d=p.dirname(d);break}",
  `const o=p.join(d,r),ms=${toShellSafeLocatorExpr(ENTRY_GUARD_MESSAGES["missing-hook"], "d")};`,
  "function no(m){if(a.includes('tool.before')){process.stdout.write(JSON.stringify({decision:'deny',reason:m})+c(10));process.exit(0)}process.stderr.write(m+c(10));process.exit(1)}",
  "let ok=false;try{const s=f.lstatSync(o);if(s.isSymbolicLink()===false)if(s.isFile())ok=true}catch{}",
  "if(ok===false)no(ms);",
  "process.argv=[process.argv[0],o,...a];",
  "import(u.pathToFileURL(o).href).catch(function(e){no(f.existsSync(o)===false?ms:String(e))});",
].join("");

/** SHA-256 of {@link AGY_HOOK_LOCATOR_SOURCE} for agy helper integrity and launcher uninstall. */
export const AGY_HOOK_LOCATOR_SHA256 = createHash("sha256")
  .update(AGY_HOOK_LOCATOR_SOURCE, "utf8")
  .digest("hex");

/** Registered command prefix for agy's shell-safe locator (`node -e "<locator>" --`). */
export const AGY_HOOK_LOCATOR_COMMAND_PREFIX = `node -e "${AGY_HOOK_LOCATOR_SOURCE}" --`;

/**
 * agy hook command (#7347 / #7697 / #7698). The current form uses the
 * shell-safe locator targeting `.agents/deft-hook.mjs`; the 2-arg form keeps
 * the legacy `node deft-hook-<sha8>.mjs` command for pre-switch fixtures.
 */
export function agyHookCommand(event: "session.start" | "tool.before"): string;
export function agyHookCommand(sha8: string, event: "session.start" | "tool.before"): string;
export function agyHookCommand(
  sha8OrEvent: string,
  maybeEvent?: "session.start" | "tool.before",
): string {
  if (maybeEvent === undefined) {
    return `${AGY_HOOK_LOCATOR_COMMAND_PREFIX} ${hostHookOuterRelPath("agy")} --host agy --event ${sha8OrEvent}`;
  }
  return `node ${hostHookOuterFileName(sha8OrEvent)} --host agy --event ${maybeEvent}`;
}

/**
 * Every command text of one named agy hook entry (all events). Reads a flat handler
 * (`{ command }`, agy `SessionStart`) and a grouped one (`{ hooks: [...] }`, `PreToolUse`).
 */
export function agyEntryCommands(entry: unknown): string[] {
  const record = objectRecord(entry);
  if (record === null) return [];
  return Object.values(record).flatMap((groups) =>
    Array.isArray(groups)
      ? groups.flatMap((group) => {
          const hooks = objectRecord(group)?.hooks;
          const handlers = Array.isArray(hooks) ? hooks : [group];
          return handlers.flatMap((hook) => {
            const text = hostHookEntryText(hook);
            return text === null ? [] : [text];
          });
        })
      : [],
  );
}

/**
 * A whole agy outer command: the shell-safe locator (`node -e <locator> -- .agents/deft-hook.mjs`),
 * or direct `node deft-hook.mjs` / legacy `node deft-hook-<sha8>.mjs`, followed only by plain
 * `--flag [value]` pairs. A command chained after it (`&& …`, `;`, extra words) is not
 * Directive's, so install keeps it and uninstall never deletes it (#7438 / #7698).
 */
const AGY_OUTER_COMMAND_RE =
  /^node (?:-e <locator> -- )?(?:\.\/)?(?:\.agents\/)?deft-hook(?:-[a-f0-9]{8})?\.mjs(?: --[A-Za-z0-9_.:=-]+(?: [A-Za-z0-9_.:=][A-Za-z0-9_.:=-]*)?)*$/;

/**
 * True when a named agy entry is Directive's: it has commands, and every one is
 * a whole Directive outer command for agy (key name plus command marker, #7347).
 */
export function isManagedAgyHookEntry(entry: unknown): boolean {
  const commands = agyEntryCommands(entry);
  return (
    commands.length > 0 &&
    commands.every(
      (text) =>
        isHostHookOuterCommand(text) &&
        AGY_OUTER_COMMAND_RE.test(text.trim()) &&
        / --host agy(?: |$)/.test(text),
    )
  );
}

/** Outer file names a registration still names (a kept entry runs them). */
export function referencedHostHookOuterNames(config: unknown): Set<string> {
  const found = JSON.stringify(config ?? null).match(/deft-hook(?:-[a-f0-9]{8})?\.mjs/g);
  return new Set(found ?? []);
}

/** Drop Directive's named entry from an agy hook file; foreign entries stay (#7347). */
export function stripAgyHostHookConfig(config: Record<string, unknown>): Record<string, unknown> {
  if (!isManagedAgyHookEntry(config[AGY_DIRECTIVE_HOOK_NAME])) return config;
  const { [AGY_DIRECTIVE_HOOK_NAME]: _managed, ...rest } = config;
  return rest;
}

/** Operational write outcome — I/O deny stays returned-failure (#5574 Prefer-A). */
function writeJsonAtomic(
  projectRoot: string,
  absPath: string,
  relPath: string,
  payload: unknown,
): { ok: true } | { ok: false; error: string } {
  const next = `${JSON.stringify(payload, null, 2)}\n`;
  const parent = dirname(absPath);
  const temporary = join(parent, `${basename(absPath)}.deft-${process.pid}.tmp`);
  try {
    containedWrite({
      root: resolve(projectRoot),
      target: temporary,
      data: next,
      mode: "replace",
      mutation: { kind: "stripped", path: relPath },
    });
    containedRename({
      root: resolve(projectRoot),
      from: temporary,
      to: absPath,
      mutation: false,
    });
    return { ok: true };
  } catch (err) {
    try {
      containedRemove({ root: resolve(projectRoot), target: temporary, mutation: false });
    } catch {
      /* best-effort cleanup */
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export type StripHostHookRegistrationResult = {
  touchedPaths: string[];
  stripped: boolean;
  /** Set when registration JSON is unusable or the atomic write fails (operational). */
  error?: string;
};

/**
 * Strip Directive-managed hook registration for one host in the current project
 * root and remove leftover outer modules (#7349 Prefer-A Bound P1). Does not
 * touch other hosts' deposits. Malformed registration JSON and write I/O
 * denials are returned as `error` (operational; no throw-site).
 */
export function stripHostHookRegistrationInPlace(
  projectRoot: string,
  host: HookHost,
): StripHostHookRegistrationResult {
  const touched: string[] = [];
  let stripped = false;
  let keep: ReadonlySet<string> = new Set();
  const regRel = hostHookRegistrationRelPath(host);
  const regAbs = join(projectRoot, regRel);
  if (host === "pi") {
    if (existsSync(regAbs)) {
      try {
        const before = readFileSync(regAbs, "utf8");
        if (isManagedPiExtensionSource(before)) {
          containedRemove({
            root: projectRoot,
            target: regAbs,
            mutation: { path: regRel },
          });
          touched.push(regRel);
          stripped = true;
        }
      } catch (cause) {
        return {
          touchedPaths: [],
          stripped: false,
          error: `${regRel} could not be stripped: ${cause}`,
        };
      }
    }
  } else if (existsSync(regAbs)) {
    const before = readFileSync(regAbs, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(before) as unknown;
    } catch (cause) {
      return {
        touchedPaths: [],
        stripped: false,
        error: `${regRel} is not valid JSON; refusing to overwrite user configuration: ${cause}`,
      };
    }
    const config = objectRecord(parsed);
    if (config === null) {
      return {
        touchedPaths: [],
        stripped: false,
        error: `${regRel} must contain a JSON object; refusing to overwrite user configuration.`,
      };
    }
    const next =
      host === "cursor"
        ? stripCursorHostHookConfig(config)
        : host === "agy"
          ? stripAgyHostHookConfig(config)
          : stripNestedHostHookConfig(config, host);
    keep = referencedHostHookOuterNames(next);
    const after = `${JSON.stringify(next, null, 2)}\n`;
    // An unchanged object (agy file with no Directive entry) keeps the user's bytes.
    if (next !== config && after !== before) {
      const wrote = writeJsonAtomic(projectRoot, regAbs, regRel, next);
      if (!wrote.ok) {
        return { touchedPaths: [], stripped: false, error: wrote.error };
      }
      touched.push(regRel);
      stripped = true;
    }
  }

  for (const rel of removeHostHookOuterModules(projectRoot, host, keep)) {
    touched.push(rel);
    stripped = true;
  }

  if (host === "grok") {
    const wrapperAbs = join(projectRoot, GROK_PRETOOLUSE_WRAPPER_REL);
    if (
      containedRemove({
        root: projectRoot,
        target: wrapperAbs,
        mutation: { path: GROK_PRETOOLUSE_WRAPPER_REL },
      }).removed
    ) {
      touched.push(GROK_PRETOOLUSE_WRAPPER_REL);
      stripped = true;
    }
  }

  for (const path of hostHookRepairDisclosurePaths(host)) {
    if (!touched.includes(path)) touched.push(path);
  }
  return { touchedPaths: touched, stripped };
}

/** Registered command prefix: `node <rel>` (host/event args appended by callers). */
export function hostHookOuterCommand(host: HookHost, sha8?: string): string {
  return `node ${hostHookOuterRelPath(host, sha8)}`;
}

/** Full LF-normalized SHA-256 hex digest of the committed outer source (#7697). */
export function hostHookOuterContentHash(source: string = hostHookOuterSource()): string {
  return createHash("sha256").update(source.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

export function hostHookOuterSha8(source: string = hostHookOuterSource()): string {
  return hostHookOuterContentHash(source).slice(0, 8);
}

/** True when a registered command string is the stable or legacy `.mjs` outer form. */
export function isHostHookOuterCommand(commandText: string): boolean {
  return /(?:^|[\s/])deft-hook(?:-[a-f0-9]{8})?\.mjs(?:\s|$)/.test(commandText);
}

/**
 * Message when the Git checkout the hook runs in has no committed outer
 * (AC9.1 v261119 / #7698): the `missing-hook` row.
 */
export const HOST_HOOK_LOCATOR_NO_OUTER_MESSAGE = ENTRY_GUARD_MESSAGES["missing-hook"];

/**
 * No-shell Node locator (AC9.1 v261119, #5959 / #6594 / #7698), run as
 * `node -e <locator> -- <outer rel> <outer args>`. It walks up from the current
 * folder to the first Git checkout top (a `.git` folder or a linked worktree's
 * `.git` file) and runs that checkout's outer in this process with the same
 * arguments. No checkout: exit 1, as `deft-hook` outside a repository (O-08).
 * No outer in that checkout: block (exit 2) with the `missing-hook` row.
 * Node built-ins only; never looks past the first checkout top.
 */
export const HOST_HOOK_LOCATOR_SOURCE = [
  'const f=require("node:fs"),p=require("node:path"),u=require("node:url");',
  "const [r,...a]=process.argv.slice(1);let d=process.cwd();",
  'for(;!f.existsSync(p.join(d,".git"));d=p.dirname(d))if(p.dirname(d)===d)process.exit(1);',
  "const o=p.join(d,r);",
  'const no=m=>{process.stderr.write(m+"\\n");process.exit(2)};',
  `if(!f.existsSync(o))no(${JSON.stringify(HOST_HOOK_LOCATOR_NO_OUTER_MESSAGE)}.replace("{checkout}",()=>d));`,
  "process.argv=[process.argv[0],o,...a];",
  "import(u.pathToFileURL(o).href).catch(e=>no(String(e)));",
].join("");

/** Text form of a locator entry; matchers read entries through {@link hostHookEntryText}. */
export const HOST_HOOK_LOCATOR_TEXT = "node -e <locator> --";

/**
 * Hosts that run hooks from the agent's current folder and offer a no-shell
 * form (AC9.1 v261119). Codex runs hooks from the session folder but has only
 * a shell string, so it keeps `node <rel>` (documented limitation).
 */
export function hostHookUsesLocator(host: HookHost): boolean {
  return host === "claude";
}

/**
 * Registered entry prefix as text (host/event args appended by callers):
 * `node -e <locator> -- <rel>` for locator hosts, `node <rel>` otherwise.
 */
export function hostHookEntryPrefix(host: HookHost, sha8?: string): string {
  const rel = hostHookOuterRelPath(host, sha8);
  return hostHookUsesLocator(host) ? `${HOST_HOOK_LOCATOR_TEXT} ${rel}` : `node ${rel}`;
}

/** Entry fields for one registered hook from its text form. */
export function hostHookEntryFields(commandText: string): { command: string; args?: string[] } {
  const prefix = `${HOST_HOOK_LOCATOR_TEXT} `;
  if (!commandText.startsWith(prefix)) return { command: commandText };
  const rest = commandText.slice(prefix.length).trim().split(/\s+/);
  return { command: "node", args: ["-e", HOST_HOOK_LOCATOR_SOURCE, "--", ...rest] };
}

/**
 * Text form of a registered hook entry: `command` alone, or `command` plus
 * `args` for the no-shell form. Only today's locator source reads as
 * `<locator>`; any other `node -e` script keeps its own text, so a user's
 * hook is never taken for Directive's. Null when there is no command.
 */
export function hostHookEntryText(hook: unknown): string | null {
  if (hook === null || typeof hook !== "object" || Array.isArray(hook)) return null;
  const { command, args } = hook as { command?: unknown; args?: unknown };
  if (typeof command !== "string") return null;
  if (args === undefined) {
    const agyPrefix = `${AGY_HOOK_LOCATOR_COMMAND_PREFIX} `;
    if (command.startsWith(agyPrefix)) {
      return `${HOST_HOOK_LOCATOR_TEXT} ${command.slice(agyPrefix.length)}`;
    }
    return command;
  }
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) return null;
  const list = args as string[];
  if (
    command === "node" &&
    list[0] === "-e" &&
    list[1] === HOST_HOOK_LOCATOR_SOURCE &&
    list[2] === "--"
  ) {
    return [HOST_HOOK_LOCATOR_TEXT, ...list.slice(3)].join(" ");
  }
  return [command, ...list].join(" ");
}

/**
 * Text forms of every hook entry in a host config file, one per line, so text
 * checks see no-shell entries as `node -e <locator> -- <rel> …`. Raw text when
 * the file is not JSON.
 */
export function hostHookConfigEntryLines(configText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(configText);
  } catch {
    return configText;
  }
  const lines: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        // A bare command string listed directly in an event array.
        if (typeof item === "string") lines.push(item);
        else walk(item);
      }
      return;
    }
    if (value === null || typeof value !== "object") return;
    const text = hostHookEntryText(value);
    if (text !== null) lines.push(text);
    for (const [key, child] of Object.entries(value)) {
      // `args` belong to the entry text above; walking them would list the locator source.
      if (key !== "args") walk(child);
    }
  };
  walk(parsed);
  return lines.join("\n");
}

/**
 * Reason the outer gives when the pin exists but hook-bin reached no decision
 * (spawn error, signal / null status, non-zero exit, stdout capture failure,
 * or malformed Grok output): the `hook-failed` row (#6201 / #6166).
 */
export const HOST_HOOK_NONDECISION_REASON = ENTRY_GUARD_MESSAGES["hook-failed"];

/**
 * Legacy `deft-hook-<sha8>.mjs` forwarder written on the switching upgrade/repair (#7560 / #7697).
 * Uses Node built-ins only, runs ONLY its sibling `deft-hook.mjs` with the same arguments,
 * searches for nothing else, and blocks in the host's own form with the `missing-hook` row
 * when sibling `deft-hook.mjs` is missing or not a regular file (never MODULE_NOT_FOUND, never allow).
 */
export function hostHookLegacyForwarderSource(): string {
  const missingHook = ENTRY_GUARD_MESSAGES["missing-hook"];
  const hookFailed = HOST_HOOK_NONDECISION_REASON;
  return `#!/usr/bin/env node
${HOST_HOOK_LEGACY_FORWARDER_MARKER}
/**
 * Legacy Directive host-hook forwarder (#7560 / #7697 / AC9.1).
 * Node built-ins only. Runs only sibling deft-hook.mjs with the same arguments.
 * Searches for nothing else and reads no registration file.
 */
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MISSING_HOOK = ${JSON.stringify(missingHook)};
const HOOK_FAILED = ${JSON.stringify(hookFailed)};
const STABLE_NAME = ${JSON.stringify(HOST_HOOK_OUTER_STABLE_NAME)};

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, STABLE_NAME);
const argv = process.argv.slice(2);

function parseArg(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) return args[i + 1];
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
  }
  return "";
}

function findCheckout(start) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(start, "..");
    dir = parent;
  }
}

function isRegularFile(path) {
  try {
    const lst = lstatSync(path);
    return !lst.isSymbolicLink() && lst.isFile();
  } catch {
    return false;
  }
}

function blockToolCall(host, event, reason) {
  if (host === "agy" && event === "tool.before") {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");
    process.exit(0);
  }
  if (host === "grok") {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");
    process.exit(0);
  }
  if (event === "tool.before" && host === "cursor") {
    process.stdout.write(
      JSON.stringify({ permission: "deny", user_message: reason, agent_message: reason }) + "\\n",
    );
    process.exit(0);
  }
  process.stderr.write(reason + "\\n");
  process.exit(event === "tool.before" ? 2 : 1);
}

const host = parseArg(argv, "--host");
const event = parseArg(argv, "--event");
const missingReason = MISSING_HOOK.replace("{checkout}", () => findCheckout(here));

if (!isRegularFile(target)) {
  blockToolCall(host, event, missingReason);
}

process.argv = [process.argv[0], target, ...argv];
import(pathToFileURL(target).href).catch((err) => {
  const code = err && typeof err === "object" ? err.code : "";
  if (!isRegularFile(target) || code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT") {
    blockToolCall(host, event, missingReason);
  }
  blockToolCall(host, event, HOOK_FAILED + " (" + String(err) + ")");
});
`;
}

/**
 * Minimum runtime hook protocol level (`directive.hookProtocol` or `directive.contract`
 * in `node_modules/@deftai/directive-runtime/package.json`) accepted by this outer
 * (#7560 / #7699). Declared in `.deft/intent-constraint/github.issue.6705918517.json`:
 * value=1, unit=hook-protocol-level, rejectionScope=invocation.
 */
export const MIN_RUNTIME_HOOK_PROTOCOL = 1;

/**
 * Reason the outer gives when installed runtime matches the exact pin but its
 * hook protocol level is below {@link MIN_RUNTIME_HOOK_PROTOCOL} (#7560 / #7699).
 */
export const HOST_HOOK_PROTOCOL_SKEW_REASON = ENTRY_GUARD_MESSAGES["hook-protocol-skew"];

/**
 * Pure ESM outer source deposited under each host dir.
 * Keep this string the SoT for sha8; tests assert F1 order + messaging.
 *
 * #6201 / #6166: every failure path goes through `blockToolCall`. On
 * `tool.before` it uses the host's blocking form (Claude/Codex exit 2,
 * Cursor and Grok one deny JSON on exit 0). Other events keep today's exit
 * codes (D-018). Child stdout is captured so a failed run never leaks a
 * partial decision, and Grok output must be one decision or empty.
 */
export function hostHookOuterSource(options?: { readonly minRuntimeProtocol?: number }): string {
  const guidance = HOST_HOOK_MISSING_PIN_PROJECT_PM_GUIDANCE;
  const pinMismatchRow = ENTRY_GUARD_MESSAGES["pin-mismatch"];
  const foreignLinkReason = ENTRY_GUARD_MESSAGES["foreign-runtime-link"];
  const skewReason = HOST_HOOK_PROTOCOL_SKEW_REASON;
  const minRuntimeProtocol = options?.minRuntimeProtocol ?? MIN_RUNTIME_HOOK_PROTOCOL;
  const nondecision = HOST_HOOK_NONDECISION_REASON;
  const pinRel = HOST_HOOK_OUTER_PIN_HOOK_BIN_REL;
  const reasonSlot = "{reason}" as KillSwitchRecordInvalidReason;
  const invalidWarning = formatInvalidKillRecordWarning(reasonSlot, false);
  const invalidWarningFlag = formatInvalidKillRecordWarning(reasonSlot, true);
  const recoveryCommands = PIN_MISMATCH_RECOVERY_COMMANDS.map((tokens) => [...tokens]);
  const shellToolNames = [
    ...new Set(SHELL_TOOL_NAMES.map((name) => name.toLowerCase().replace(/[^a-z0-9]/g, ""))),
  ];
  return `#!/usr/bin/env node
/**
 * Directive host-hook outer (v261027 / #5994 / #6122 / #6201 / #6620 / #6740 / #7275 / #7699).
 * Node built-ins only. Shared entry order: valid kill record → runtime missing
 * (admit exact project install on tool.before; else block) → agy hook-order +
 * foreign-runtime-link check → runtime vs pin (admit exact project install on
 * tool.before; else block without spawning hook-bin.js) → runtime protocol skew
 * (block, no admit) → spawn pin hook-bin.js with the kill-switch reader flag.
 * A bare root flag file turns nothing off; it gets one warning.
 * Any failure on tool.before blocks the tool call in the host's own form.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const GUIDANCE = ${JSON.stringify(guidance)};
const PIN_MISMATCH_ROW = ${JSON.stringify(pinMismatchRow)};
const FOREIGN_LINK_REASON = ${JSON.stringify(foreignLinkReason)};
const PROTOCOL_SKEW_REASON = ${JSON.stringify(skewReason)};
const MIN_RUNTIME_HOOK_PROTOCOL = ${JSON.stringify(minRuntimeProtocol)};
const NONDECISION = ${JSON.stringify(nondecision)};
const PIN_REL = ${JSON.stringify(pinRel)};
const FLAG = ${JSON.stringify(KILL_SWITCH_BARE_FLAG_NAME)};
const RECORD_REL = ${JSON.stringify(KILL_SWITCH_RECORD_REL)};
const SCHEMA_LINE = ${JSON.stringify(KILL_SWITCH_RECORD_SCHEMA_LINE)};
const GIT_DIR_PREFIX = ${JSON.stringify(KILL_SWITCH_RECORD_GIT_DIR_PREFIX)};
const READER_ARGS = [${JSON.stringify(KILL_SWITCH_READER_FLAG)}, ${JSON.stringify(KILL_SWITCH_READER_VERSION)}];
const BARE_FLAG_WARNING = ${JSON.stringify(KILL_SWITCH_BARE_FLAG_WARNING)};
const INVALID_WARNING = ${JSON.stringify(invalidWarning)};
const INVALID_WARNING_FLAG = ${JSON.stringify(invalidWarningFlag)};
const RECOVERY_COMMANDS = ${JSON.stringify(recoveryCommands)};
const SHELL_TOOL_NAMES = ${JSON.stringify(shellToolNames)};
const SIMPLE_COMMAND = new RegExp(${JSON.stringify(PIN_MISMATCH_SIMPLE_COMMAND_SOURCE)});
const RUN_DIR_FIELDS = ["workdir", "cwd", "working_directory", "workingDirectory"];

const here = dirname(fileURLToPath(import.meta.url));

function findProjectRoot(start) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "package.json")) || existsSync(join(dir, ".git"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return resolve(start, "../..");
    dir = parent;
  }
}

function parseArg(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(name + "=")) return argv[i].slice(name.length + 1);
  }
  return "";
}

function isRegularFile(path) {
  try {
    const lst = lstatSync(path);
    if (lst.isSymbolicLink()) return false;
    return lst.isFile();
  } catch {
    return false;
  }
}

/** git rev-parse --absolute-git-dir with trailing newlines removed, or "". */
function absoluteGitDir(root) {
  const r = spawnSync("git", ["-C", root, "rev-parse", "--absolute-git-dir"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== "string") return "";
  return r.stdout.replace(/\\n+$/, "");
}

/**
 * Kill record verdict (#6740): "absent", "valid", or an invalid reason. Exact
 * whole lines (CR removed, split on LF); the same contract as every other reader.
 */
function killRecordVerdict(root) {
  const path = join(root, RECORD_REL);
  let lst;
  try {
    lst = lstatSync(path);
  } catch {
    return "absent";
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return "not-a-regular-file";
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "unreadable";
  }
  const lines = text.replace(/\\r/g, "").split("\\n");
  if (!lines.includes(SCHEMA_LINE)) return "missing-schema-line";
  const gitDir = absoluteGitDir(root);
  if (gitDir.length === 0) return "git-dir-unresolved";
  if (!lines.includes(GIT_DIR_PREFIX + gitDir)) return "git-dir-mismatch";
  return "valid";
}

/** The one warning for a bare flag or an invalid record, or "". */
function killSwitchWarning(root, verdict) {
  const flag = isRegularFile(join(root, FLAG));
  if (verdict !== "absent") {
    return (flag ? INVALID_WARNING_FLAG : INVALID_WARNING).replace("{reason}", () => verdict);
  }
  return flag ? BARE_FLAG_WARNING : "";
}

/** The project install named in GUIDANCE, from the lockfile at root (AC9.12). */
function installCommand(root) {
  if (existsSync(join(root, "pnpm-lock.yaml"))) return "\`pnpm install --frozen-lockfile\`";
  if (existsSync(join(root, "package-lock.json"))) return "\`npm install\`";
  return "\`npm install\` (or \`pnpm install --frozen-lockfile\`)";
}

/**
 * Intentional allow. agy treats exit 0 with empty stdout as allow on a real
 * call, so on agy tool.before the allow is printed as one decision (#7378).
 */
function quietAllow(host, event) {
  if (host === "agy" && event === "tool.before") {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
  } else if (host === "pi" && event === "tool.before") {
    process.stdout.write(JSON.stringify({ decision: "allow", block: false }) + "\\n");
  }
  process.exit(0);
}

/**
 * The single failure exit (#6201). tool.before blocks: Claude/Codex/unknown
 * exit 2, Cursor, Grok, agy, and Pi one deny JSON on exit 0. Other events:
 * Grok deny JSON on exit 0, every other host stderr + exit 1 (no compaction
 * or prompt blocks, D-018).
 */
function blockToolCall(host, event, reason) {
  if (host === "agy" && event === "tool.before") {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");
    process.exit(0);
  }
  if (host === "pi" && event === "tool.before") {
    process.stdout.write(JSON.stringify({ decision: "deny", block: true, reason }) + "\\n");
    process.exit(0);
  }
  if (host === "grok") {
    process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");
    process.exit(0);
  }
  if (event === "tool.before" && host === "cursor") {
    process.stdout.write(
      JSON.stringify({ permission: "deny", user_message: reason, agent_message: reason }) + "\\n",
    );
    process.exit(0);
  }
  process.stderr.write(reason + "\\n");
  process.exit(event === "tool.before" ? 2 : 1);
}

function nonDecision(detail) {
  return NONDECISION + " (" + detail + ")";
}

/** Grok success output: empty, or exactly one object with decision allow|deny (#6166). */
function grokOutputIsDecision(text) {
  if (text.trim().length === 0) return true;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  return parsed.decision === "allow" || parsed.decision === "deny";
}

/** agy success output: exactly one object with decision allow|deny|ask|force_ask (#7378). */
function agyOutputIsDecision(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  return ["allow", "deny", "ask", "force_ask"].includes(parsed.decision);
}

/** Pi success output: exactly one object with non-contradictory decision allow|deny (#7772). */
function piOutputIsDecision(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  if (parsed.decision === "allow") return parsed.block !== true;
  if (parsed.decision === "deny") return parsed.block !== false;
  return false;
}

${agyHookOrderOuterSource()}

${agyHelperOuterSource(AGY_HOOK_LOCATOR_SHA256)}

function readStdinUtf8() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function firstString(values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

function toolInputOf(payload) {
  const input = asRecord(payload);
  if (input === null) return null;
  const toolCall = asRecord(input.tool_call) || asRecord(input.toolCall);
  return (
    asRecord(input.tool_input) ||
    asRecord(input.toolInput) ||
    asRecord(input.input) ||
    asRecord(input.arguments) ||
    (toolCall !== null ? asRecord(toolCall.arguments) : null)
  );
}

function hookToolName(payload) {
  const input = asRecord(payload);
  if (input === null) return null;
  const toolObject = asRecord(input.tool);
  const toolCall = asRecord(input.tool_call) || asRecord(input.toolCall);
  return (
    firstString([input.tool_name]) ||
    firstString([input.toolName]) ||
    (typeof input.tool === "string" ? firstString([input.tool]) : null) ||
    (toolObject !== null ? firstString([toolObject.name]) : null) ||
    (toolCall !== null ? firstString([toolCall.name]) : null)
  );
}

function hookShellCommand(payload) {
  const input = asRecord(payload);
  if (input === null) return null;
  const toolInput = toolInputOf(input);
  return firstString([
    toolInput !== null ? toolInput.command : null,
    toolInput !== null ? toolInput.cmd : null,
    toolInput !== null ? toolInput.shell_command : null,
    input.command,
    input.cmd,
  ]);
}

function normalizeToolName(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isShellToolName(name) {
  return SHELL_TOOL_NAMES.includes(normalizeToolName(name));
}

function matchRecoveryCommand(command) {
  if (command === null) return null;
  const trimmed = command.trim();
  if (!SIMPLE_COMMAND.test(trimmed)) return null;
  const tokens = trimmed.split(/[ \\t]+/);
  for (const candidate of RECOVERY_COMMANDS) {
    if (
      candidate.length === tokens.length &&
      candidate.every((token, index) => token === tokens[index])
    ) {
      return candidate.join(" ");
    }
  }
  return null;
}

function rootsMatch(a, b) {
  try {
    return agyKey(realpathSync(a)) === agyKey(realpathSync(b));
  } catch {
    return agyKey(resolve(a)) === agyKey(resolve(b));
  }
}

const EXACT_SEMVER_RE = /^\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function readJsonObject(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readPinnedRuntimeVersion(projectRoot) {
  const pkg = readJsonObject(join(projectRoot, "package.json"));
  if (pkg === null) return null;
  for (const field of ["devDependencies", "dependencies", "optionalDependencies"]) {
    const block = asRecord(pkg[field]);
    if (block === null) continue;
    const raw = block["@deftai/directive-runtime"];
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim().replace(/^=/, "").replace(/^v/i, "");
    return EXACT_SEMVER_RE.test(cleaned) ? cleaned : null;
  }
  return null;
}

function readInstalledRuntimeMeta(projectRoot) {
  const pkg = readJsonObject(
    join(projectRoot, "node_modules", "@deftai", "directive-runtime", "package.json"),
  );
  if (pkg === null || typeof pkg.version !== "string") return null;
  const version = pkg.version.trim().replace(/^v/i, "");
  if (!EXACT_SEMVER_RE.test(version)) return null;
  const directive = asRecord(pkg.directive);
  let protocol = 0;
  if (directive !== null) {
    if (typeof directive.hookProtocol === "number" && Number.isInteger(directive.hookProtocol)) {
      protocol = directive.hookProtocol;
    } else if (typeof directive.contract === "number" && Number.isInteger(directive.contract)) {
      protocol = directive.contract;
    }
  }
  return { version, protocol };
}

function isForeignRuntimeLink(projectRoot) {
  const nmPath = join(projectRoot, "node_modules");
  const rtDir = join(nmPath, "@deftai", "directive-runtime");
  try {
    const nmReal = realpathSync(nmPath);
    const expectedNm = join(realpathSync(projectRoot), "node_modules");
    if (agyKey(nmReal) !== agyKey(expectedNm)) return true;
    for (const candidate of [rtDir, join(rtDir, "dist", "hook-bin.js")]) {
      const targetReal = realpathSync(candidate);
      const rel = relative(agyKey(nmReal), agyKey(targetReal));
      if (rel.startsWith("..") || isAbsolute(rel)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Directories that prove where a shell tool call runs (#6313 / #7275). */
function shellRunDirectories(host, payload) {
  const input = asRecord(payload);
  if (input === null) return [];
  const toolInput = toolInputOf(input);
  if (toolInput !== null && toolInput !== input) {
    const present = RUN_DIR_FIELDS.filter((field) => field in toolInput);
    if (present.length > 0) {
      const values = present.map((field) => firstString([toolInput[field]]));
      return values.every((value) => value !== null) ? values : [];
    }
  }
  if (host === "codex") return [];
  const outer = firstString([input.cwd]);
  return outer === null ? [] : [outer];
}

/** Admit exact simple project-root installs when pin hook-bin is missing (#7275). */
function admitMissingPinInstall(host, event, projectRoot, payload) {
  if (event !== "tool.before") return false;
  if (host === "agy") {
    // agy shell calls are run_command with toolCall.args.CommandLine (#7347).
    const record = asRecord(payload);
    const call = record === null ? null : asRecord(record.toolCall);
    const args = call === null ? null : asRecord(call.args);
    if (
      call !== null &&
      args !== null &&
      call.name === "run_command" &&
      matchRecoveryCommand(firstString([args.CommandLine])) !== null
    ) {
      const dir = firstString([record.cwd]);
      return dir !== null && rootsMatch(dir, projectRoot);
    }
  }
  const toolName = hookToolName(payload);
  if (toolName === null || !isShellToolName(toolName)) return false;
  if (matchRecoveryCommand(hookShellCommand(payload)) === null) return false;
  const runDirectories = shellRunDirectories(host, payload);
  return (
    runDirectories.length > 0 &&
    runDirectories.every((dir) => rootsMatch(dir, projectRoot))
  );
}

const root = findProjectRoot(here);
const argv = process.argv.slice(2);
const host = parseArg(argv, "--host");
const event = parseArg(argv, "--event");

// agy helper calls (#7607): stdin is read up front when the call is tool.before or this
// outer sits under the agy worktrees folder (a helper's copy). A helper call runs the
// PARENT root's kill record and runtime; the helper's copy and any node_modules in it
// are never trusted or run.
const agyToolBefore = host === "agy" && event === "tool.before";
const agyOwnInWorktrees = host === "agy" && agyUnderWorktrees(root);
const agyStdinRead = agyToolBefore || agyOwnInWorktrees;
let agyRaw = "";
let agyPayload = null;
if (agyStdinRead) {
  agyRaw = readStdinUtf8();
  try {
    agyPayload = JSON.parse(agyRaw);
  } catch {
    agyPayload = null;
  }
}
const agyHelper = agyStdinRead ? agyHelperContext(agyPayload, root) : null;
if (agyHelper !== null && agyHelper.deny !== undefined) {
  blockToolCall(host, event, agyHelper.deny);
}
const runRoot = agyHelper !== null ? agyHelper.parentRoot : root;

const verdict = killRecordVerdict(runRoot);
if (verdict === "valid") {
  quietAllow(host, event);
}

if (agyHelper !== null) {
  const problem = agyHelperIntegrityProblem(agyHelper.parentRoot, agyHelper.helperRoot);
  if (problem.length > 0) {
    blockToolCall(host, event, "Directive denied this agy helper call: " + problem + ". Do the work in the parent session.");
  }
}

const pin = join(runRoot, PIN_REL);
// #7420: a prompt is never blocked by the stub; a missing pin allows quietly.
if (event === "prompt.submit" && !existsSync(pin)) {
  quietAllow(host, event);
}
if (!existsSync(pin)) {
  const warning = killSwitchWarning(runRoot, verdict);
  if (warning.length > 0) process.stderr.write(warning + "\\n");
  // Read stdin only on the missing-pin branch (#7275); installed-pin keeps inherit.
  if (event === "tool.before" && agyHelper === null) {
    const raw = agyStdinRead ? agyRaw : readStdinUtf8();
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = null;
    }
    if (payload !== null && admitMissingPinInstall(host, event, runRoot, payload)) {
      quietAllow(host, event);
    }
  }
  blockToolCall(host, event, GUIDANCE.replace("{install}", () => installCommand(runRoot)));
}

// agy runs hooks in hook-name order and the last overwrite wins (#7378): check on
// every call before granting any pin-mismatch install admit or running hook-bin.js.
if (agyToolBefore) {
  const agyFindings = agyHookOrderPayloadFindings(agyPayload);
  if (agyFindings.length > 0) blockToolCall(host, event, agyHookOrderDenial(agyFindings));
}

// Foreign runtime link (#6185): refuse before pin-mismatch install admit and
// without spawning the stale runtime when node_modules or directive-runtime
// resolves outside this checkout's own node_modules.
if (isForeignRuntimeLink(runRoot)) {
  blockToolCall(host, event, FOREIGN_LINK_REASON);
}

// Runtime versus pin first, then protocol skew (#7560 / #7699): check before
// spawning hook-bin.js so a mismatched install admits the exact project install
// without running the stale runtime, and a matching runtime below the protocol
// floor blocks with the skew row (no admit).
const pinnedVersion = readPinnedRuntimeVersion(runRoot);
const installedRuntime = pinnedVersion !== null ? readInstalledRuntimeMeta(runRoot) : null;
if (pinnedVersion !== null && installedRuntime !== null) {
  if (installedRuntime.version !== pinnedVersion) {
    const warning = killSwitchWarning(runRoot, verdict);
    if (warning.length > 0) process.stderr.write(warning + "\\n");
    if (event === "tool.before" && agyHelper === null) {
      const raw = agyStdinRead ? agyRaw : readStdinUtf8();
      let payload = null;
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
      if (payload !== null && admitMissingPinInstall(host, event, runRoot, payload)) {
        quietAllow(host, event);
      }
    }
    const mismatchReason = PIN_MISMATCH_ROW
      .replace("{installed}", () => installedRuntime.version)
      .replace("{pin}", () => pinnedVersion)
      .replace("{install}", () => installCommand(runRoot));
    blockToolCall(host, event, mismatchReason);
  }
  if (installedRuntime.protocol < MIN_RUNTIME_HOOK_PROTOCOL) {
    const warning = killSwitchWarning(runRoot, verdict);
    if (warning.length > 0) process.stderr.write(warning + "\\n");
    blockToolCall(host, event, PROTOCOL_SKEW_REASON);
  }
}

// A helper call names the parent as the project root, so the runtime never selects the
// helper worktree (its kill record, copied install state or setup) from the payload cwd.
const rootArgs = agyHelper !== null ? ["--project-root", runRoot] : [];
const child = spawnSync(process.execPath, [pin, ...argv, ...rootArgs, ...READER_ARGS], {
  cwd: runRoot,
  env: process.env,
  stdio: [agyStdinRead ? "pipe" : "inherit", "pipe", "inherit"],
  input: agyStdinRead ? agyRaw : undefined,
  maxBuffer: 16 * 1024 * 1024,
});
if (child.error) {
  blockToolCall(host, event, nonDecision("failed to run pin hook-bin: " + child.error.message));
}
if (child.status === null) {
  const signal = child.signal ? ", signal " + child.signal : "";
  blockToolCall(host, event, nonDecision("pin hook-bin ended without an exit status" + signal));
}
if (child.status !== 0) {
  blockToolCall(host, event, nonDecision("pin hook-bin exited " + child.status));
}
if (!Buffer.isBuffer(child.stdout)) {
  blockToolCall(host, event, nonDecision("pin hook-bin output was not captured"));
}
const text = child.stdout.toString("utf8");
if (host === "grok") {
  if (!grokOutputIsDecision(text)) {
    blockToolCall(host, event, nonDecision("pin hook-bin output is not one Grok decision"));
  }
  if (text.trim().length === 0) process.exit(0);
}
if (agyToolBefore && !agyOutputIsDecision(text)) {
  blockToolCall(host, event, nonDecision("pin hook-bin output is not one agy decision"));
}
if (host === "pi" && event === "tool.before" && !piOutputIsDecision(text)) {
  blockToolCall(host, event, nonDecision("pin hook-bin output is not one Pi decision"));
}
let outBytes = child.stdout;
if (agyToolBefore && agyHelper !== null && agyOwnInWorktrees) {
  // The helper-root run never emits an overwrite (#7607); a deny still blocks.
  try {
    const decision = JSON.parse(text);
    if (Object.hasOwn(decision, "overwrite")) {
      delete decision.overwrite;
      outBytes = Buffer.from(JSON.stringify(decision) + "\\n", "utf8");
    }
  } catch {
    // agyOutputIsDecision already passed; nothing to strip.
  }
}
process.stdout.write(outBytes);
`;
}
