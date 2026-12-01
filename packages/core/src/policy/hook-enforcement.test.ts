import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HOOK_ENFORCEMENT,
  FIELD_HOOK_ENFORCEMENT,
  FIELD_HOOK_ENFORCEMENT_CLI_ALIAS,
  HOOK_ENFORCEMENT_MODES,
  inspectAllPolicies,
  inspectHookEnforcement,
  inspectOnePolicy,
  isHookEnforcementMode,
  registeredPolicyNames,
  resolveHookEnforcement,
  resolveHookEnforcementFromPlan,
  setHookEnforcement,
} from "./index.js";

const temps: string[] = [];

function tempDir(prefix = "deft-hook-enf-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function writePd(root: string, content: string): void {
  mkdirSync(join(root, "xbrief"), { recursive: true });
  writeFileSync(join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"), content, "utf8");
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("plan.policy.hookEnforcement (#7745)", () => {
  it("validates mode values", () => {
    expect([...HOOK_ENFORCEMENT_MODES]).toEqual(["advisory", "strict"]);
    expect(DEFAULT_HOOK_ENFORCEMENT).toBe("advisory");
    expect(isHookEnforcementMode("advisory")).toBe(true);
    expect(isHookEnforcementMode("strict")).toBe(true);
    expect(isHookEnforcementMode("warn")).toBe(false);
    expect(isHookEnforcementMode(null)).toBe(false);
    expect(isHookEnforcementMode(1)).toBe(false);
  });

  it("resolves from plan with advisory default and fail-closed on malformed config", () => {
    expect(resolveHookEnforcementFromPlan({})).toEqual({
      mode: "advisory",
      source: "default",
      error: null,
    });
    expect(resolveHookEnforcementFromPlan({ policy: {} })).toEqual({
      mode: "advisory",
      source: "default",
      error: null,
    });
    expect(
      resolveHookEnforcementFromPlan({ "x-directive/policy": { hookEnforcement: null } }),
    ).toEqual({
      mode: "advisory",
      source: "default",
      error: null,
    });
    expect(resolveHookEnforcementFromPlan({ policy: { hookEnforcement: "advisory" } })).toEqual({
      mode: "advisory",
      source: "typed",
      error: null,
    });
    expect(resolveHookEnforcementFromPlan({ policy: { hookEnforcement: "strict" } })).toEqual({
      mode: "strict",
      source: "typed",
      error: null,
    });
    const badPolicy = resolveHookEnforcementFromPlan({ policy: "nope" });
    expect(badPolicy).toMatchObject({ mode: "strict", source: "default-on-error" });
    expect(badPolicy.error).toContain("plan.policy must be an object");

    const badMode = resolveHookEnforcementFromPlan({ policy: { hookEnforcement: "off" } });
    expect(badMode).toMatchObject({ mode: "strict", source: "default-on-error" });
    expect(badMode.error).toContain("advisory|strict");

    for (const broken of [null, undefined, [], "broken", 42]) {
      const res = resolveHookEnforcementFromPlan(broken);
      expect(res, JSON.stringify(broken)).toMatchObject({
        mode: "strict",
        source: "default-on-error",
      });
    }
  });

  it("defaults consumer repos with PROJECT-DEFINITION to advisory and missing/corrupt/broken repos to strict", () => {
    const bare = tempDir();
    expect(resolveHookEnforcement(bare)).toEqual({
      mode: "strict",
      source: "no-project-definition",
      error: null,
    });
    expect(inspectOnePolicy(FIELD_HOOK_ENFORCEMENT_CLI_ALIAS, bare)).toEqual({
      name: FIELD_HOOK_ENFORCEMENT,
      current: "strict",
      default: "advisory",
      source: "no-project-definition",
    });
    expect(inspectAllPolicies(bare).find((f) => f.name === FIELD_HOOK_ENFORCEMENT)).toEqual({
      name: FIELD_HOOK_ENFORCEMENT,
      current: "strict",
      default: "advisory",
      source: "no-project-definition",
    });

    for (const brokenJson of ['{"plan":[]}', '{"plan":"broken"}', '{"plan":null}', "{}"]) {
      const broken = tempDir();
      writePd(broken, brokenJson);
      expect(resolveHookEnforcement(broken), brokenJson).toMatchObject({
        mode: "strict",
        source: "default-on-error",
      });
    }

    const consumer = tempDir();
    writePd(consumer, JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "App" } }));
    expect(resolveHookEnforcement(consumer)).toEqual({
      mode: "advisory",
      source: "default",
      error: null,
    });

    const strictRepo = tempDir();
    writePd(
      strictRepo,
      JSON.stringify({
        xBRIEFInfo: { version: "0.8" },
        plan: { title: "Strict", policy: { hookEnforcement: "strict" } },
      }),
    );
    expect(resolveHookEnforcement(strictRepo)).toEqual({
      mode: "strict",
      source: "typed",
      error: null,
    });

    const corrupt = tempDir();
    writePd(corrupt, "{not valid json");
    expect(resolveHookEnforcement(corrupt)).toMatchObject({
      mode: "strict",
      source: "default-on-error",
    });
  });

  it("registers in policy:show and inspectOnePolicy under canonical name and CLI alias", () => {
    const consumer = tempDir();
    writePd(consumer, JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { policy: {} } }));
    expect(registeredPolicyNames()).toContain(FIELD_HOOK_ENFORCEMENT);
    expect(inspectAllPolicies(consumer).some((f) => f.name === FIELD_HOOK_ENFORCEMENT)).toBe(true);
    expect(inspectOnePolicy(FIELD_HOOK_ENFORCEMENT_CLI_ALIAS, consumer)).toEqual({
      name: FIELD_HOOK_ENFORCEMENT,
      current: "advisory",
      default: "advisory",
      source: "default",
    });
    expect(inspectOnePolicy(FIELD_HOOK_ENFORCEMENT, consumer)).toEqual({
      name: FIELD_HOOK_ENFORCEMENT,
      current: "advisory",
      default: "advisory",
      source: "default",
    });
    expect(inspectHookEnforcement(null)).toEqual({
      name: FIELD_HOOK_ENFORCEMENT,
      current: "advisory",
      default: "advisory",
      source: "default",
    });
  });

  it("setHookEnforcement validates mode, requires --confirm, persists, and audits", () => {
    const root = tempDir();
    writePd(root, JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "App" } }));

    const bad = setHookEnforcement(root, { mode: "bogus", confirm: true });
    expect(bad.exitCode).toBe(2);
    expect(bad.changed).toBe(false);

    const dry = setHookEnforcement(root, { mode: "strict" });
    expect(dry.exitCode).toBe(1);
    expect(dry.changed).toBe(false);
    expect(dry.stdout).toContain("--confirm");

    const applied = setHookEnforcement(root, { mode: "strict", confirm: true, note: "dogfood" });
    expect(applied.exitCode).toBe(0);
    expect(applied.changed).toBe(true);
    expect(applied.stdout).toContain("hookEnforcement=strict");

    const saved = JSON.parse(
      readFileSync(join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"), "utf8"),
    ) as {
      plan: {
        "x-directive/policy"?: { hookEnforcement?: string };
        policy?: { hookEnforcement?: string };
      };
    };
    expect(
      saved.plan["x-directive/policy"]?.hookEnforcement ?? saved.plan.policy?.hookEnforcement,
    ).toBe("strict");

    const noop = setHookEnforcement(root, { mode: "strict", confirm: true });
    expect(noop.exitCode).toBe(0);
    expect(noop.changed).toBe(false);
    expect(noop.stdout).toContain("no-op");

    const back = setHookEnforcement(root, { mode: "advisory", confirm: true });
    expect(back.exitCode).toBe(0);
    expect(back.changed).toBe(true);
    expect(resolveHookEnforcement(root).mode).toBe("advisory");

    const missing = tempDir();
    const err = setHookEnforcement(missing, { mode: "strict", confirm: true });
    expect(err.exitCode).toBe(2);
  });
});
