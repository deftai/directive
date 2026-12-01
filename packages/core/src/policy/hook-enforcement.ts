/**
 * PreToolUse hook enforcement policy (`plan.policy.hookEnforcement`, #7745).
 *
 * Controls whether process/ceremony PreToolUse gates fail-closed (`"strict"`)
 * or downgrade to `verdict: "allow"` with a `Warning:` advisory (`"advisory"`).
 *
 * Consumer repos with a `PROJECT-DEFINITION.xbrief.json` (or legacy
 * `PROJECT-DEFINITION.vbrief.json`) default to `"advisory"` when unset so
 * modern agent harnesses and parallel swarms are not hard-blocked mid-flight
 * on process ceremony. Maintainer/strict repos (including `deftai/directive`)
 * opt in explicitly via `"hookEnforcement": "strict"`.
 *
 * Irreversible safety rails (destructive git, protected default-branch /
 * runtime-policy denials, authz grants/UAT, kill-switch attestation,
 * foreign-repository writes, read-only explore writes, installation identity,
 * malformed/empty stdin) remain fail-closed in BOTH modes.
 */

import { withProjectDefinitionMutation } from "../vbrief-build/project-definition-mutation.js";
import { migrateLegacyPolicyKey, PLAN_POLICY_KEY, readPlanPolicy } from "./plan-extensions.js";
import { policyColonInvocation } from "./policy-invocation.js";
import { appendAuditLog, loadProjectDefinition } from "./resolve.js";

/** Canonical registered policy field name. */
export const FIELD_HOOK_ENFORCEMENT = "plan.policy.hookEnforcement";

/** Short alias for `policy:show --field=hookEnforcement`. */
export const FIELD_HOOK_ENFORCEMENT_CLI_ALIAS = "hookEnforcement";

export const HOOK_ENFORCEMENT_MODES = ["advisory", "strict"] as const;
export type HookEnforcementMode = (typeof HOOK_ENFORCEMENT_MODES)[number];

/** Consumer-repo default when PROJECT-DEFINITION exists and hookEnforcement is unset. */
export const DEFAULT_HOOK_ENFORCEMENT: HookEnforcementMode = "advisory";

export type HookEnforcementSource =
  | "typed"
  | "default"
  | "default-on-error"
  | "no-project-definition";

export interface HookEnforcementResolved {
  readonly mode: HookEnforcementMode;
  readonly source: HookEnforcementSource;
  readonly error: string | null;
}

export interface HookEnforcementPolicyField {
  readonly name: typeof FIELD_HOOK_ENFORCEMENT;
  readonly current: HookEnforcementMode;
  readonly default: HookEnforcementMode;
  readonly source: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function isHookEnforcementMode(value: unknown): value is HookEnforcementMode {
  return typeof value === "string" && (HOOK_ENFORCEMENT_MODES as readonly string[]).includes(value);
}

/**
 * Resolve `plan.policy.hookEnforcement` from a parsed `plan` object.
 * Missing/null `hookEnforcement` on a valid `plan` object -> `"advisory"` (consumer default).
 * Malformed `plan` (non-object, array, null, undefined) or malformed `plan.policy` /
 * `hookEnforcement` -> `"strict"` with `source: "default-on-error"` (fail-closed on bad config).
 */
export function resolveHookEnforcementFromPlan(plan: unknown): HookEnforcementResolved {
  if (asRecord(plan) === null) {
    return {
      mode: "strict",
      source: "default-on-error",
      error: "PROJECT-DEFINITION 'plan' must be an object",
    };
  }
  const policyBlock = readPlanPolicy(plan);
  if (policyBlock === undefined) {
    return { mode: DEFAULT_HOOK_ENFORCEMENT, source: "default", error: null };
  }
  const block = asRecord(policyBlock);
  if (block === null) {
    return {
      mode: "strict",
      source: "default-on-error",
      error: "plan.policy must be an object",
    };
  }
  const raw = block.hookEnforcement;
  if (raw === undefined || raw === null) {
    return { mode: DEFAULT_HOOK_ENFORCEMENT, source: "default", error: null };
  }
  if (isHookEnforcementMode(raw)) {
    return { mode: raw, source: "typed", error: null };
  }
  const shown = typeof raw === "string" ? JSON.stringify(raw) : typeof raw;
  return {
    mode: "strict",
    source: "default-on-error",
    error: `${FIELD_HOOK_ENFORCEMENT} must be one of ${HOOK_ENFORCEMENT_MODES.join("|")}; got ${shown}`,
  };
}

/**
 * Resolve `plan.policy.hookEnforcement` for a project root.
 *
 * When `PROJECT-DEFINITION` exists with a valid `plan` object and `hookEnforcement`
 * is unset, defaults to `"advisory"`. When `PROJECT-DEFINITION` is absent, unreadable,
 * or malformed, falls back to `"strict"` (fail-closed).
 */
export function resolveHookEnforcement(projectRoot: string): HookEnforcementResolved {
  const [data, err] = loadProjectDefinition(projectRoot);
  if (data === null) {
    if (err?.includes("PROJECT-DEFINITION not found")) {
      return { mode: "strict", source: "no-project-definition", error: null };
    }
    return {
      mode: "strict",
      source: "default-on-error",
      error: err ?? "PROJECT-DEFINITION unreadable",
    };
  }
  if (asRecord(data) === null || !("plan" in data)) {
    return {
      mode: "strict",
      source: "default-on-error",
      error: "PROJECT-DEFINITION missing 'plan' object",
    };
  }
  return resolveHookEnforcementFromPlan(data.plan);
}

/** Inspector row for `policy:show` and `policy:show --field=hookEnforcement`. */
export function inspectHookEnforcement(
  data: Record<string, unknown> | null,
  projectRoot?: string,
): HookEnforcementPolicyField {
  const resolved =
    data !== null
      ? resolveHookEnforcementFromPlan(data.plan)
      : projectRoot !== undefined
        ? resolveHookEnforcement(projectRoot)
        : { mode: DEFAULT_HOOK_ENFORCEMENT, source: "default" as const, error: null };
  return {
    name: FIELD_HOOK_ENFORCEMENT,
    current: resolved.mode,
    default: DEFAULT_HOOK_ENFORCEMENT,
    source: resolved.source,
  };
}

export interface SetHookEnforcementOptions {
  readonly mode: string;
  readonly confirm?: boolean;
  readonly actor?: string;
  readonly note?: string;
}

export interface SetHookEnforcementResult {
  readonly exitCode: 0 | 1 | 2;
  readonly stdout: string;
  readonly changed: boolean;
}

/**
 * Typed write path under the PROJECT-DEFINITION mutation lock (#7745).
 * Requires `--confirm`. No-op when the value matches.
 */
export function setHookEnforcement(
  projectRoot: string,
  options: SetHookEnforcementOptions,
): SetHookEnforcementResult {
  if (!isHookEnforcementMode(options.mode)) {
    return {
      exitCode: 2,
      stdout: `✗ ${FIELD_HOOK_ENFORCEMENT} must be one of ${HOOK_ENFORCEMENT_MODES.join("|")}\n`,
      changed: false,
    };
  }
  const mode = options.mode;
  if (options.confirm !== true) {
    return {
      exitCode: 1,
      stdout:
        "hookEnforcement sets whether process/ceremony PreToolUse hooks advise or fail-closed.\n" +
        "  advisory (consumer default): irreversible safety rails stay fail-closed; process and\n" +
        "  ceremony gates downgrade to allow with a Warning: advisory message.\n" +
        "  strict: all PreToolUse gates fail-closed.\n" +
        "  Re-run with --confirm to apply.\n" +
        `  Inspect: ${policyColonInvocation("show", " --field=hookEnforcement")}\n`,
      changed: false,
    };
  }

  try {
    const mutationResult = withProjectDefinitionMutation(projectRoot, (mutation) => {
      const data = mutation.load();
      if (typeof data.plan !== "object" || data.plan === null || Array.isArray(data.plan)) {
        if (data.plan === undefined) {
          data.plan = {};
        } else {
          return { changed: false, error: "PROJECT-DEFINITION 'plan' is not an object" };
        }
      }
      const plan = data.plan as Record<string, unknown>;
      const legacyKeyMigrated = migrateLegacyPolicyKey(plan);
      const existingPolicy = plan[PLAN_POLICY_KEY];
      if (asRecord(existingPolicy) === null) {
        if (existingPolicy === undefined) {
          plan[PLAN_POLICY_KEY] = {};
        } else {
          return { changed: false, error: "plan.policy is not an object" };
        }
      }
      const policyBlock = plan[PLAN_POLICY_KEY] as Record<string, unknown>;
      const previous = policyBlock.hookEnforcement;
      const changedFlag = previous !== mode || legacyKeyMigrated;
      policyBlock.hookEnforcement = mode;
      if (changedFlag) {
        mutation.persist(data);
      }
      const actor = options.actor ?? policyColonInvocation("set-hook-enforcement");
      const note = options.note ?? "";
      const parts = [
        `actor=${actor}`,
        `hookEnforcement=${mode}`,
        `previous=${JSON.stringify(previous ?? null)}`,
      ];
      if (note) parts.push(`note=${note.replace(/\n/g, " ").replace(/\r/g, " ")}`);
      appendAuditLog(projectRoot, parts.join(" "), changedFlag);
      return { changed: changedFlag, error: null as string | null };
    });
    if (mutationResult.error !== null && mutationResult.error !== undefined) {
      return { exitCode: 2, stdout: `✗ Config error: ${mutationResult.error}\n`, changed: false };
    }
    const changed = mutationResult.changed;
    const lines = [
      `✓ ${FIELD_HOOK_ENFORCEMENT} updated.`,
      changed ? "  audit: meta/policy-changes.log updated." : "  (no-op; value already matched)",
      `[deft policy] hookEnforcement=${mode}.`,
    ];
    return { exitCode: 0, stdout: `${lines.join("\n")}\n`, changed };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("PROJECT-DEFINITION not found")) {
      return { exitCode: 2, stdout: `✗ ${message}\n`, changed: false };
    }
    return { exitCode: 2, stdout: `✗ Config error: ${message}\n`, changed: false };
  }
}
