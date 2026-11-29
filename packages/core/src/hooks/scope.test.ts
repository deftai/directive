import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GITHUB_AUTH_MODE_HOST_GH, PRINCIPAL_KIND_USER } from "../intake/github-auth-modes.js";
import { loadStoryWriteFenceFromPath } from "../policy/write-fence.js";
import { fenceUntrustedAcceptanceText } from "../scope/acceptance-evidence.js";
import type { InRangeLandsWithProductMove } from "../scope/lands-with-product.js";
import {
  type ReadWorkerAuthAssignmentResult,
  storyIdForBrief,
} from "../swarm/worker-auth-assignment.js";
import {
  ACTIVE_SCOPE_PIN_ENV,
  formatOnePrMintNotAdmitted,
  formatPositiveGoverningAllowDeny,
  governingAllowCoversRelPath,
  hasPositiveGoverningStoryAllow,
  inPrCompletionScopeMessage,
  inspectActiveScope,
  matchPinnedActiveScope,
  POSITIVE_GOVERNING_ALLOW_REQUIRED,
  type ResolveWorktreeStoryBindingOptions,
  resolveSoftMissingAcTargets,
  resolveWorktreeStoryBinding,
  selectedBriefHasPositiveGoverningAllow,
  WORKTREE_STORY_AMBIGUOUS,
  WORKTREE_STORY_BOUND_PATH_CONFLICT,
  WORKTREE_STORY_COMMON_DIR_UNRESOLVED,
  WORKTREE_STORY_ENV_PIN_CONFLICT,
  WORKTREE_STORY_INELIGIBLE,
  WORKTREE_STORY_MISSING,
} from "./index.js";

/** Fixture tempdirs are not git merge-base trees; use working-tree fence SoT. */
const pathFenceSeam = {
  loadStoryWriteFence: (_root: string, scopePath: string) => loadStoryWriteFenceFromPath(scopePath),
};

const originFreshness = vi.hoisted(() => ({
  evaluate: vi.fn((_payload: unknown, _options?: { readonly skip?: boolean }) => ({
    ok: true,
    message: "origin freshness skipped",
  })),
}));
vi.mock("../vbrief-reconcile/origin-freshness.js", () => ({
  evaluateOriginFreshness: originFreshness.evaluate,
}));

const temps: string[] = [];

beforeEach(() => {
  originFreshness.evaluate.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of temps.splice(0)) rmSync(root, { recursive: true, force: true });
  // #3736: the authorization path is local-only. Any candidate evaluated
  // without `skip` would reach live `gh api` and put a forge round trip
  // inside the host's tool.before budget.
  for (const [, options] of originFreshness.evaluate.mock.calls) {
    expect(options).toMatchObject({ skip: true });
  }
});

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "deft-hook-scope-"));
  temps.push(value);
  return value;
}

const runningPlacement = {
  status: "running",
  metadata: {
    intended_placement: {
      schema: "deft.scope.intended_placement.v1",
      files: ["src/new-module.ts"],
      module_boundary: "new focused module",
    },
  },
};

it("reuses canonical preflight for active/running scope", () => {
  const project = root();
  const active = join(project, "xbrief", "active");
  mkdirSync(active, { recursive: true });
  const path = join(active, "story.xbrief.json");
  writeFileSync(path, JSON.stringify({ plan: runningPlacement }), "utf8");

  expect(inspectActiveScope(project, { env: {} })).toMatchObject({ ready: true, path });
  expect(originFreshness.evaluate).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ skip: true }),
  );
});

describe("scope denial", () => {
  it("reports no active artifact", () => {
    expect(inspectActiveScope(root(), { env: {} })).toMatchObject({ ready: false, path: null });
  });

  it("reports an active artifact whose canonical preflight rejects it", () => {
    const project = root();
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "story.xbrief.json"),
      JSON.stringify({ plan: { status: "completed" } }),
      "utf8",
    );

    const result = inspectActiveScope(project, { env: {} });
    expect(result.ready).toBe(false);
    expect(result.message).toContain("only 'running'");
  });

  it("checks every candidate despite deterministic filename ordering", () => {
    const project = root();
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "a-rejected.xbrief.json"),
      JSON.stringify({ plan: { status: "completed" } }),
      "utf8",
    );
    const passing = join(active, "z-passing.xbrief.json");
    writeFileSync(passing, JSON.stringify({ plan: runningPlacement }), "utf8");

    expect(inspectActiveScope(project, { env: {} })).toMatchObject({ ready: true, path: passing });
  });
});

describe("shared-active write-fence bind (#4007)", () => {
  function writeRunning(project: string, name: string, fileScope: readonly string[]): string {
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const path = join(active, name);
    writeFileSync(
      path,
      JSON.stringify({
        plan: {
          ...runningPlacement,
          metadata: {
            ...runningPlacement.metadata,
            swarm: { file_scope: [...fileScope] },
          },
        },
      }),
      "utf8",
    );
    return path;
  }

  it("fails closed when two eligible briefs share active/ and no pin is set", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);

    const result = inspectActiveScope(project, { env: {} });
    expect(result.ready).toBe(false);
    expect(result.path).toBeNull();
    expect(result.denyKind).toBe("multiple-eligible");
    expect(result.message).toContain("Multiple active xBRIEF artifacts");
    expect(result.message).toContain(ACTIVE_SCOPE_PIN_ENV);
    expect(result.message).toContain("#4007");
    expect(result.message).toMatch(/Parent\/operator:/);
    expect(result.message).toMatch(/Dispatched worker:/);
    expect(result.message).toContain("scope:block");
    expect(result.message).toContain("scope:complete");
    expect(result.message).toContain("--merge-commit");
    // #7506: name the working route for the new brief and the real stale-active relief.
    expect(result.message).toContain("xbrief/proposed/");
    expect(result.message).toContain("scope:promote");
    expect(result.message).toContain("scope:activate");
    expect(result.message).toContain("swarm:pre-dispatch");
    expect(result.message).toContain("scope:cancel");
    expect(result.message).not.toMatch(/demote\/complete|demote or complete/);
    // stamp-evidence is evidence-only; not a clear-deny peer (#4880 A).
    expect(result.message).toContain("scope:stamp-evidence");
    expect(result.message).toMatch(/does not clear this Write\/spawn deny/);
    const workerSection = result.message.split("Dispatched worker:")[1] ?? "";
    expect(workerSection).not.toMatch(
      /pin DEFT_ACTIVE_SCOPE|set DEFT_ACTIVE_SCOPE|Set DEFT_ACTIVE_SCOPE/,
    );
    expect(workerSection).not.toContain("scope:demote");
    expect(workerSection).not.toContain("scope:complete");
  });

  it("names local completionProvenance hint without claiming network class (#5403)", () => {
    const project = root();
    const a = writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);
    const data = JSON.parse(readFileSync(a, "utf8")) as {
      plan: { metadata: Record<string, unknown> };
    };
    data.plan.metadata.completionProvenance = { mergeCommit: "abcdef1", deliveryBranch: "master" };
    writeFileSync(a, JSON.stringify(data), "utf8");
    const result = inspectActiveScope(project, { env: {} });
    expect(result.ready).toBe(false);
    expect(result.message).toContain("completionProvenance.mergeCommit");
    expect(result.message).toContain("scope:block");
  });

  it("reports structured zero-eligible-blocked when scanned candidates are blocked (#4840)", () => {
    const project = root();
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "a-story.xbrief.json"),
      JSON.stringify({ plan: { status: "blocked" } }),
      "utf8",
    );
    writeFileSync(
      join(active, "b-story.xbrief.json"),
      JSON.stringify({ plan: { status: "blocked" } }),
      "utf8",
    );
    const result = inspectActiveScope(project, { env: {} });
    expect(result.ready).toBe(false);
    expect(result.denyKind).toBe("zero-eligible-blocked");
    expect(result.message).toContain("blocked");
  });

  // NTFS rejects a basename that contains a newline; the file-create assertion stays on other hosts (#4907).
  it.skipIf(process.platform === "win32")(
    "fences a blocked basename that contains a newline (#4840)",
    () => {
      const project = root();
      const active = join(project, "xbrief", "active");
      mkdirSync(active, { recursive: true });
      const injected = "evil\ninject.xbrief.json";
      writeFileSync(
        join(active, injected),
        JSON.stringify({ plan: { status: "blocked" } }),
        "utf8",
      );
      const result = inspectActiveScope(project, { env: {} });
      expect(result.ready).toBe(false);
      expect(result.denyKind).toBe("zero-eligible-blocked");
      expect(result.message).not.toContain("\n");
      expect(result.message).toContain(fenceUntrustedAcceptanceText(injected));
    },
  );

  it("binds the dispatched story when DEFT_ACTIVE_SCOPE names it", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    const storyB = writeRunning(project, "b-story.xbrief.json", [
      "packages/b/**",
      "src/ui/__tests__/fonts.test.ts",
    ]);

    const byRelative = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/b-story.xbrief.json" },
    });
    expect(byRelative).toMatchObject({ ready: true, path: storyB });

    const byBasename = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "b-story.xbrief.json" },
    });
    expect(byBasename).toMatchObject({ ready: true, path: storyB });

    const byBoundPath = inspectActiveScope(project, { boundPath: storyB, env: {} });
    expect(byBoundPath).toMatchObject({ ready: true, path: storyB });
  });

  it("second inspect returns ready after parent pin is visible to hook environ (#4880)", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    const storyB = writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);

    const before = inspectActiveScope(project, { env: {} });
    expect(before.ready).toBe(false);
    expect(before.denyKind).toBe("multiple-eligible");

    const after = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/b-story.xbrief.json" },
    });
    expect(after).toMatchObject({ ready: true, path: storyB });
  });

  it("does not rewrite a backslash pin into a posix path except on win32", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    const storyB = writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);
    const pin = "xbrief\\active\\b-story.xbrief.json";
    const result = inspectActiveScope(project, { env: { [ACTIVE_SCOPE_PIN_ENV]: pin } });
    if (process.platform === "win32") {
      expect(result).toMatchObject({ ready: true, path: storyB });
    } else {
      expect(result.ready).toBe(false);
      expect(result.path).toBeNull();
      expect(result.message).toContain(pin);
    }
  });

  it("binds a win32 pin that differs only by letter case", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    const storyB = writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);
    const pin = "Xbrief/Active/B-Story.xbrief.json";
    const result = inspectActiveScope(project, { env: { [ACTIVE_SCOPE_PIN_ENV]: pin } });
    if (process.platform === "win32") {
      expect(result).toMatchObject({ ready: true, path: storyB });
    } else {
      expect(result.ready).toBe(false);
      expect(result.path).toBeNull();
      expect(result.message).toContain(pin);
    }
  });

  it("does not degrade a path-shaped miss to a same-named basename", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);

    const wrongDir = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/pending/b-story.xbrief.json" },
    });
    expect(wrongDir.ready).toBe(false);
    expect(wrongDir.path).toBeNull();
    expect(wrongDir.message).toContain("xbrief/pending/b-story.xbrief.json");
  });

  it("fails closed when the pin does not name an eligible brief", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);

    const result = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/missing.xbrief.json" },
    });
    expect(result.ready).toBe(false);
    expect(result.message).toContain(ACTIVE_SCOPE_PIN_ENV);
    expect(result.message).toContain("missing.xbrief.json");
  });

  it("does not treat a __tests__ segment as a special matcher token", () => {
    const project = root();
    const story = writeRunning(project, "ui-story.xbrief.json", [
      "src/ui/fonts.css",
      "src/ui/__tests__/fonts.test.ts",
    ]);
    expect(inspectActiveScope(project, { env: {} })).toMatchObject({ ready: true, path: story });
    expect(matchPinnedActiveScope(project, "ui-story.xbrief.json", [story])).toBe(story);
  });
});

describe("non-fencing partition for unpinned multi-eligible (#4880 Prefer-A C')", () => {
  function writeFencing(project: string, name: string, fileScope: readonly string[]): string {
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const path = join(active, name);
    writeFileSync(
      path,
      JSON.stringify({
        plan: {
          ...runningPlacement,
          metadata: {
            ...runningPlacement.metadata,
            swarm: { file_scope: [...fileScope] },
          },
        },
      }),
      "utf8",
    );
    return path;
  }

  function writePathless(project: string, name: string, emptyArray = false): string {
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const path = join(active, name);
    const plan = emptyArray
      ? {
          ...runningPlacement,
          metadata: {
            ...runningPlacement.metadata,
            swarm: { file_scope: [] },
          },
        }
      : { ...runningPlacement };
    writeFileSync(path, JSON.stringify({ plan }), "utf8");
    return path;
  }

  it("fencing + absent file_scope competitor → unpinned ready binds fencing brief", () => {
    const project = root();
    const fencing = writeFencing(project, "fence-story.xbrief.json", ["packages/a/**"]);
    writePathless(project, "admin-story.xbrief.json");

    const result = inspectActiveScope(project, { env: {}, ...pathFenceSeam });
    expect(result).toMatchObject({ ready: true, path: fencing });
    expect(result.denyKind).toBeUndefined();
  });

  it("fencing + empty file_scope competitor → unpinned ready binds fencing brief", () => {
    const project = root();
    const fencing = writeFencing(project, "fence-story.xbrief.json", ["packages/a/**"]);
    writePathless(project, "empty-scope.xbrief.json", true);

    const result = inspectActiveScope(project, { env: {}, ...pathFenceSeam });
    expect(result).toMatchObject({ ready: true, path: fencing });
  });

  it("two fencing briefs → still multiple-eligible", () => {
    const project = root();
    writeFencing(project, "a-story.xbrief.json", ["packages/a/**"]);
    writeFencing(project, "b-story.xbrief.json", ["packages/b/**"]);

    const result = inspectActiveScope(project, { env: {}, ...pathFenceSeam });
    expect(result.ready).toBe(false);
    expect(result.denyKind).toBe("multiple-eligible");
  });

  it("sole no-file_scope → still ready", () => {
    const project = root();
    const pathless = writePathless(project, "solo-admin.xbrief.json");

    const result = inspectActiveScope(project, { env: {}, ...pathFenceSeam });
    expect(result).toMatchObject({ ready: true, path: pathless });
    // #5656: inspect ready ≠ Write/spawn admission without positive governing allow.
    expect(
      selectedBriefHasPositiveGoverningAllow(project, pathless, loadStoryWriteFenceFromPath),
    ).toBe(false);
    expect(hasPositiveGoverningStoryAllow({ fileScope: [], denyPaths: [] })).toBe(false);
    expect(hasPositiveGoverningStoryAllow({ fileScope: [], denyPaths: ["docs/**"] })).toBe(false);
    expect(hasPositiveGoverningStoryAllow({ fileScope: ["src/**"], denyPaths: [] })).toBe(true);
    expect(governingAllowCoversRelPath({ fileScope: ["src/**"], denyPaths: [] }, "src/a.ts")).toBe(
      true,
    );
    expect(governingAllowCoversRelPath({ fileScope: ["src/**"], denyPaths: [] }, "docs/a.md")).toBe(
      false,
    );
    expect(POSITIVE_GOVERNING_ALLOW_REQUIRED).toMatch(/positive governing/);
  });

  it("explicit pin to no-file_scope with another fencing eligible → pin binds", () => {
    const project = root();
    writeFencing(project, "fence-story.xbrief.json", ["packages/a/**"]);
    const pathless = writePathless(project, "admin-story.xbrief.json");

    const result = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/admin-story.xbrief.json" },
      ...pathFenceSeam,
    });
    expect(result).toMatchObject({ ready: true, path: pathless });
  });

  it("merge-base fencing beats emptied working-tree scope (write-gate SoT)", () => {
    const project = root();
    const emptied = writePathless(project, "emptied-story.xbrief.json", true);
    writeFencing(project, "other-story.xbrief.json", ["packages/b/**"]);
    const result = inspectActiveScope(project, {
      env: {},
      loadStoryWriteFence: (_root, scopePath) => {
        // Merge-base still fences both; working-tree emptied one.
        if (scopePath === emptied) {
          return { fileScope: ["packages/a/**"], denyPaths: [] };
        }
        return loadStoryWriteFenceFromPath(scopePath);
      },
    });
    expect(result.ready).toBe(false);
    expect(result.denyKind).toBe("multiple-eligible");
  });
});

describe("one-PR mint fence in selection and deny text (#6361)", () => {
  function writeBrief(project: string, name: string, fileScope?: readonly string[]): string {
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const path = join(active, name);
    const metadata =
      fileScope === undefined
        ? runningPlacement.metadata
        : { ...runningPlacement.metadata, swarm: { file_scope: [...fileScope] } };
    writeFileSync(path, JSON.stringify({ plan: { ...runningPlacement, metadata } }), "utf8");
    return path;
  }

  it("brief selection reaches the same mint admit as Write: an admitted one-PR brief binds", () => {
    const project = root();
    // Absent from the merge base, so its own bytes give no fence; the mint does.
    const onePr = writeBrief(project, "one-pr-story.xbrief.json");
    writeBrief(project, "admin-story.xbrief.json");
    const loadStoryWriteFence = (_root: string, scopePath: string) =>
      scopePath === onePr
        ? { fileScope: ["src/a.ts"], denyPaths: [], onePrMint: { admitted: true as const } }
        : { fileScope: [], denyPaths: [] };

    const result = inspectActiveScope(project, { env: {}, loadStoryWriteFence });
    expect(result).toMatchObject({ ready: true, path: onePr });
    expect(selectedBriefHasPositiveGoverningAllow(project, onePr, loadStoryWriteFence)).toBe(true);
  });

  it("a rejected mint gives no positive allow and does not win selection", () => {
    const project = root();
    writeBrief(project, "one-pr-story.xbrief.json");
    const fencing = writeBrief(project, "fence-story.xbrief.json", ["packages/b/**"]);
    const loadStoryWriteFence = (_root: string, scopePath: string) =>
      scopePath === fencing
        ? loadStoryWriteFenceFromPath(scopePath)
        : {
            fileScope: [],
            denyPaths: [],
            onePrMint: { admitted: false as const, reason: "no same-PR approved-scope record" },
          };
    const result = inspectActiveScope(project, { env: {}, loadStoryWriteFence });
    expect(result).toMatchObject({ ready: true, path: fencing });
  });

  it("names the mint reject reason and scope:record-approved-scope, not promote or activate", () => {
    const text = formatPositiveGoverningAllowDeny({
      fileScope: [],
      denyPaths: [],
      onePrMint: { admitted: false, reason: "record authHashV1 differs from the head brief" },
    });
    expect(text).toBe(formatOnePrMintNotAdmitted("record authHashV1 differs from the head brief"));
    expect(text).toContain("record authHashV1 differs from the head brief");
    expect(text).toContain("scope:record-approved-scope");
    expect(text).not.toMatch(/scope:promote|scope:activate/);
  });

  it("names the failed read, says the mint was not checked, and gives the activation route (#6602)", () => {
    const detail =
      "story write fence unreadable at merge-base:xbrief/PROJECT-DEFINITION.xbrief.json: «untrusted:boom»";
    const text = formatPositiveGoverningAllowDeny({
      fileScope: [],
      denyPaths: [],
      unreadableDetail: detail,
    });
    expect(text).toBe(
      "Directive denied this mutation: the selected running scope's write fence could not be " +
        `read (${detail}), so its one-PR mint was not checked (#6602). ` +
        "Recovery: retry; if it repeats, report it, and land the brief through a separate " +
        "activation PR so it is on the merge base.",
    );
    expect(text).not.toContain("positive governing story allow");
    expect(text).not.toContain("scope:record-approved-scope");
  });

  it("keeps the #5656 text when the merge-base level is off or the mint admitted", () => {
    expect(formatPositiveGoverningAllowDeny({ fileScope: [], denyPaths: [] })).toBe(
      POSITIVE_GOVERNING_ALLOW_REQUIRED,
    );
    expect(
      formatPositiveGoverningAllowDeny({
        fileScope: ["src/a.ts"],
        denyPaths: [],
        onePrMint: { admitted: true },
      }),
    ).toBe(POSITIVE_GOVERNING_ALLOW_REQUIRED);
  });
});

describe("omitted-env production pin (#4506 / #5386)", () => {
  it("warn+fallback when ambient pin misses and exactly one brief is eligible (#5386)", () => {
    const project = root();
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const story = join(active, "story.xbrief.json");
    writeFileSync(story, JSON.stringify({ plan: runningPlacement }), "utf8");
    vi.stubEnv(ACTIVE_SCOPE_PIN_ENV, "xbrief/active/ineligible.xbrief.json");
    const result = inspectActiveScope(project);
    expect(result.ready).toBe(true);
    expect(result.path).toBe(story);
    expect(result.warning).toContain(ACTIVE_SCOPE_PIN_ENV);
    expect(result.warning).toContain("ineligible.xbrief.json");
    expect(result.warning).toContain("story.xbrief.json");
  });

  it("still fail-closes ambient pin miss when multiple briefs are eligible", () => {
    const project = root();
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "a-story.xbrief.json"),
      JSON.stringify({ plan: runningPlacement }),
      "utf8",
    );
    writeFileSync(
      join(active, "b-story.xbrief.json"),
      JSON.stringify({ plan: runningPlacement }),
      "utf8",
    );
    vi.stubEnv(ACTIVE_SCOPE_PIN_ENV, "xbrief/active/ineligible.xbrief.json");
    const result = inspectActiveScope(project);
    expect(result.ready).toBe(false);
    expect(result.denyKind).toBe("pin-miss");
    expect(result.message).toContain(ACTIVE_SCOPE_PIN_ENV);
    expect(result.message).toContain("ineligible.xbrief.json");
  });
});

describe("stale DEFT_ACTIVE_SCOPE pin-miss recovery (#5386)", () => {
  function writeRunning(project: string, name: string): string {
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const path = join(active, name);
    writeFileSync(path, JSON.stringify({ plan: runningPlacement }), "utf8");
    return path;
  }

  it("env miss + zero eligible: absent diagnosis + clear/repoint+restart, no promote/activate", () => {
    const project = root();
    const result = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/gone.xbrief.json" },
    });
    expect(result.ready).toBe(false);
    expect(result.denyKind).toBe("pin-miss");
    expect(result.message).toContain("absent from xbrief/active/");
    expect(result.message).toContain("gone.xbrief.json");
    expect(result.message).toMatch(/Clear or repoint/);
    expect(result.message).toMatch(/restart the host/);
    expect(result.message).toMatch(/Clearing the pin alone cannot make the fence ready/);
    expect(result.message).not.toMatch(/scope:promote|scope:activate/);
  });

  it("env miss + one eligible: warn+fallback binds that brief", () => {
    const project = root();
    const story = writeRunning(project, "live.xbrief.json");
    const result = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/stale.xbrief.json" },
    });
    expect(result.ready).toBe(true);
    expect(result.path).toBe(story);
    expect(result.warning).toBeDefined();
    expect(result.warning).toContain("stale.xbrief.json");
    expect(result.warning).toContain("live.xbrief.json");
    expect(result.warning).toContain(ACTIVE_SCOPE_PIN_ENV);
  });

  it("env miss + many eligible: still deny (no first-wins)", () => {
    const project = root();
    writeRunning(project, "a.xbrief.json");
    writeRunning(project, "b.xbrief.json");
    const result = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/missing.xbrief.json" },
    });
    expect(result.ready).toBe(false);
    expect(result.denyKind).toBe("pin-miss");
    expect(result.message).toContain("absent from xbrief/active/");
    expect(result.warning).toBeUndefined();
  });

  it("matched-rejected pin + one eligible alternative: still deny with evaluator reason", () => {
    const project = root();
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "blocked.xbrief.json"),
      JSON.stringify({ plan: { status: "blocked" } }),
      "utf8",
    );
    const alt = writeRunning(project, "other.xbrief.json");
    const result = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/blocked.xbrief.json" },
    });
    expect(result.ready).toBe(false);
    expect(result.denyKind).toBe("pin-miss");
    expect(result.path).not.toBe(alt);
    expect(result.message).toContain(ACTIVE_SCOPE_PIN_ENV);
    expect(result.message).toContain("blocked.xbrief.json");
    expect(result.message).toMatch(/plan\.status is 'blocked'|not implementation-eligible/);
    expect(result.message).toMatch(/Recovery: run `deft scope:unblock -- <blocked-brief>`/);
    expect(result.message).not.toMatch(/scope:unblock -- «/);
    expect(result.warning).toBeUndefined();
  });

  it("explicit boundPath miss + one eligible alternative: still deny; no env-repair copy", () => {
    const project = root();
    writeRunning(project, "live.xbrief.json");
    const result = inspectActiveScope(project, {
      boundPath: "xbrief/active/missing-bound.xbrief.json",
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/live.xbrief.json" },
    });
    expect(result.ready).toBe(false);
    expect(result.denyKind).toBe("pin-miss");
    expect(result.message).toContain("boundPath");
    expect(result.message).toContain("missing-bound.xbrief.json");
    expect(result.message).toMatch(/does not override a nonempty boundPath/);
    expect(result.warning).toBeUndefined();
  });

  it("valid boundPath overrides stale env pin", () => {
    const project = root();
    writeRunning(project, "a.xbrief.json");
    const storyB = writeRunning(project, "b.xbrief.json");
    const result = inspectActiveScope(project, {
      boundPath: storyB,
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/stale.xbrief.json" },
    });
    expect(result).toMatchObject({ ready: true, path: storyB });
    expect(result.warning).toBeUndefined();
  });

  it("valid env pin is unchanged", () => {
    const project = root();
    writeRunning(project, "a.xbrief.json");
    const storyB = writeRunning(project, "b.xbrief.json");
    const result = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/b.xbrief.json" },
    });
    expect(result).toMatchObject({ ready: true, path: storyB });
    expect(result.warning).toBeUndefined();
  });

  it("fences a CR/LF-bearing env pin on allow-path warn (#5386 S2)", () => {
    const project = root();
    writeRunning(project, "live.xbrief.json");
    const evilPin = "xbrief/active/stale\ninject.xbrief.json";
    const result = inspectActiveScope(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: evilPin },
    });
    expect(result.ready).toBe(true);
    expect(result.warning).toBeDefined();
    expect(result.warning).not.toContain("\n");
    expect(result.warning).toContain(
      fenceUntrustedAcceptanceText("xbrief/active/stale inject.xbrief.json"),
    );
  });
});

describe("soft-missing AC target selection (#4285)", () => {
  function writeRunning(project: string, name: string, fileScope: readonly string[]): string {
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const path = join(active, name);
    writeFileSync(
      path,
      JSON.stringify({
        plan: {
          ...runningPlacement,
          metadata: {
            ...runningPlacement.metadata,
            swarm: { file_scope: [...fileScope] },
          },
        },
      }),
      "utf8",
    );
    return path;
  }

  it("fails closed on two actives without pin or path", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);
    const result = resolveSoftMissingAcTargets(project, { env: {} });
    expect(result.kind).toBe("need-pin");
    if (result.kind !== "need-pin") return;
    expect(result.scannedCount).toBe(2);
    expect(result.message).toContain(ACTIVE_SCOPE_PIN_ENV);
    expect(result.message).toContain("#4285");
  });

  it("selects only the pinned story under soft-missing multi-active", () => {
    const project = root();
    writeRunning(project, "a-story.xbrief.json", ["packages/a/**"]);
    const storyB = writeRunning(project, "b-story.xbrief.json", ["packages/b/**"]);
    const byPin = resolveSoftMissingAcTargets(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/b-story.xbrief.json" },
    });
    expect(byPin).toEqual({ kind: "one", path: storyB });
    const byBound = resolveSoftMissingAcTargets(project, { boundPath: storyB, env: {} });
    expect(byBound).toEqual({ kind: "one", path: storyB });
  });

  it("refuses unpinned multi-active when only one artifact passes preflight", () => {
    const project = root();
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    writeFileSync(
      join(active, "blocked-dispatched.xbrief.json"),
      JSON.stringify({ plan: { status: "blocked" } }),
      "utf8",
    );
    writeRunning(project, "foreign-leftover.xbrief.json", ["packages/foreign/**"]);
    // inspectActiveScope would select the sole eligible leftover; soft-missing must not.
    expect(inspectActiveScope(project, { env: {} })).toMatchObject({
      ready: true,
      path: join(active, "foreign-leftover.xbrief.json"),
    });
    const result = resolveSoftMissingAcTargets(project, { env: {} });
    expect(result.kind).toBe("need-pin");
    if (result.kind !== "need-pin") return;
    expect(result.scannedCount).toBe(2);
    expect(result.denyKind).toBe("multiple-eligible");
    expect(result.message).toContain(ACTIVE_SCOPE_PIN_ENV);
  });

  it("selects a pinned blocked story for soft-missing acceptance", () => {
    const project = root();
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const blocked = join(active, "blocked-dispatched.xbrief.json");
    writeFileSync(blocked, JSON.stringify({ plan: { status: "blocked" } }), "utf8");
    writeRunning(project, "foreign-leftover.xbrief.json", ["packages/foreign/**"]);
    const byPin = resolveSoftMissingAcTargets(project, {
      env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/blocked-dispatched.xbrief.json" },
    });
    expect(byPin).toEqual({ kind: "one", path: blocked });
    const byBound = resolveSoftMissingAcTargets(project, { boundPath: blocked, env: {} });
    expect(byBound).toEqual({ kind: "one", path: blocked });
  });
});

describe("linked-worktree story binding from worker-auth (#6233)", () => {
  function assigned(storyId: string): ReadWorkerAuthAssignmentResult {
    return {
      ok: true,
      commonDir: "/common",
      assignment: {
        schema_version: 1,
        dispatch_id: "dispatch-1",
        story_id: storyId,
        worktree_path: "/wt",
        github_auth_mode: GITHUB_AUTH_MODE_HOST_GH,
        expected_principal: { kind: PRINCIPAL_KIND_USER, login: "worker" },
        credential_delivery_id: null,
      },
    };
  }

  function writeBrief(
    project: string,
    name: string,
    planId: string | null,
    status = "running",
  ): string {
    const active = join(project, "xbrief", "active");
    mkdirSync(active, { recursive: true });
    const path = join(active, name);
    const plan = {
      ...runningPlacement,
      status,
      metadata: { ...runningPlacement.metadata, swarm: { file_scope: ["src/**"] } },
      ...(planId !== null ? { id: planId } : {}),
    };
    writeFileSync(path, JSON.stringify({ plan }), "utf8");
    return path;
  }

  function linked(
    read: ReadWorkerAuthAssignmentResult,
    extra: Partial<ResolveWorktreeStoryBindingOptions> = {},
  ): ResolveWorktreeStoryBindingOptions & { reader: ReturnType<typeof vi.fn> } {
    const reader = vi.fn((_cwd: string) => read);
    return {
      env: {},
      isLinkedWorktree: () => true,
      readWorkerAuthAssignment: reader,
      reader,
      ...extra,
    };
  }

  const KINDS = new Set(["none", "bound", "refuse"]);

  it("never reads the registry for the main worktree", () => {
    const project = root();
    writeBrief(project, "a-story.xbrief.json", "story-a");
    const reader = vi.fn((_cwd: string) => assigned("story-a"));
    const result = resolveWorktreeStoryBinding(project, {
      env: {},
      isLinkedWorktree: () => false,
      readWorkerAuthAssignment: reader,
    });
    expect(result).toEqual({ kind: "none" });
    expect(reader).not.toHaveBeenCalled();
  });

  it("reads the assignment through the validated reader and binds the unique story_id match", () => {
    const project = root();
    writeBrief(project, "a-story.xbrief.json", "story-a");
    const storyB = writeBrief(project, "b-story.xbrief.json", "story-b");
    const options = linked(assigned("story-b"));
    const result = resolveWorktreeStoryBinding(project, options);
    expect(options.reader).toHaveBeenCalledWith(project);
    expect(result).toEqual({ kind: "bound", path: storyB, storyId: "story-b" });
  });

  it("binds from the assignment only: no branch input exists and no untied outcome is returned", () => {
    const project = root();
    writeBrief(project, "a-story.xbrief.json", "story-a");
    writeBrief(project, "b-story.xbrief.json", "story-b");
    // The resolver takes no branch: a branch named for story-a cannot move the bind.
    const withBranch = {
      ...linked(assigned("story-b")),
      branch: "swarm/story-a",
    } as ResolveWorktreeStoryBindingOptions;
    const result = resolveWorktreeStoryBinding(project, withBranch);
    expect(result).toMatchObject({ kind: "bound", storyId: "story-b" });
    for (const read of [
      assigned("story-a"),
      assigned("nope"),
      { ok: true, assignment: null, commonDir: "/c" } as const,
    ]) {
      const kind = resolveWorktreeStoryBinding(project, linked(read)).kind;
      expect(KINDS.has(kind)).toBe(true);
      expect(kind).not.toBe("untied");
    }
  });

  it("matches a brief without plan.id by the same derivation launch records", () => {
    const project = root();
    writeBrief(project, "a-story.xbrief.json", "story-a");
    const noId = writeBrief(project, "2026-11-13-42-no-id.xbrief.json", null);
    const result = resolveWorktreeStoryBinding(
      project,
      linked(assigned(storyIdForBrief(noId, null))),
    );
    expect(result).toEqual({ kind: "bound", path: noId, storyId: "2026-11-13-42-no-id" });
  });

  it("returns none on a validated clean absence", () => {
    const project = root();
    writeBrief(project, "a-story.xbrief.json", "story-a");
    writeBrief(project, "b-story.xbrief.json", "story-b");
    const result = resolveWorktreeStoryBinding(
      project,
      linked({ ok: true, assignment: null, commonDir: "/common" }),
    );
    expect(result).toEqual({ kind: "none" });
  });

  it.each([
    "registry_corruption",
    "orphan_assignment",
    "duplicate_assignment",
    "malformed_assignment",
    "missing_assignment",
  ])("refuses when the reader fails with %s and names one repair step", (failureKind) => {
    const project = root();
    writeBrief(project, "a-story.xbrief.json", "story-a");
    const result = resolveWorktreeStoryBinding(
      project,
      linked({
        ok: false,
        failureKind,
        detail: "reader detail",
        dispatchId: null,
        expectedLogin: null,
        observedLogin: null,
      }),
    );
    expect(result).toMatchObject({ kind: "refuse", failureKind });
    if (result.kind !== "refuse") throw new Error("expected refuse");
    expect(result.message).toContain(`(${failureKind})`);
    expect(result.message.match(/Repair:/g)).toHaveLength(1);
    expect(result.message).toContain("swarm:launch");
    // Greptile P2 on #6250: the writer refuses a corrupt index and duplicate
    // entries before rewriting, so those kinds repair the index first.
    const needsIndexRepair =
      failureKind === "registry_corruption" || failureKind === "duplicate_assignment";
    expect(result.message.includes("deft-worker-auth/index.json")).toBe(needsIndexRepair);
  });

  it("refuses when the Git common directory of a linked worktree is unresolved", () => {
    const project = root();
    const result = resolveWorktreeStoryBinding(
      project,
      linked({ ok: true, assignment: null, commonDir: null }),
    );
    expect(result).toMatchObject({
      kind: "refuse",
      failureKind: WORKTREE_STORY_COMMON_DIR_UNRESOLVED,
    });
  });

  it("refuses a missing, ambiguous or ineligible assigned story", () => {
    const project = root();
    writeBrief(project, "a-story.xbrief.json", "story-a");
    writeBrief(project, "b-story.xbrief.json", "story-b");
    writeBrief(project, "c-dup.xbrief.json", "story-dup");
    writeBrief(project, "d-dup.xbrief.json", "story-dup");
    writeBrief(project, "e-blocked.xbrief.json", "story-blocked", "blocked");

    const missing = resolveWorktreeStoryBinding(project, linked(assigned("story-z")));
    expect(missing).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_MISSING });
    const ambiguous = resolveWorktreeStoryBinding(project, linked(assigned("story-dup")));
    expect(ambiguous).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_AMBIGUOUS });
    const ineligible = resolveWorktreeStoryBinding(project, linked(assigned("story-blocked")));
    expect(ineligible).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_INELIGIBLE });
    for (const result of [missing, ambiguous, ineligible]) {
      if (result.kind !== "refuse") throw new Error("expected refuse");
      expect(result.message.match(/Repair:/g)).toHaveLength(1);
    }
  });

  it("refuses an env pin or spawn bound path that names a different story", () => {
    const project = root();
    writeBrief(project, "a-story.xbrief.json", "story-a");
    const storyB = writeBrief(project, "b-story.xbrief.json", "story-b");

    const envConflict = resolveWorktreeStoryBinding(
      project,
      linked(assigned("story-b"), {
        env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/a-story.xbrief.json" },
      }),
    );
    expect(envConflict).toMatchObject({
      kind: "refuse",
      failureKind: WORKTREE_STORY_ENV_PIN_CONFLICT,
    });
    const boundConflict = resolveWorktreeStoryBinding(
      project,
      linked(assigned("story-b"), { boundPath: "a-story.xbrief.json" }),
    );
    expect(boundConflict).toMatchObject({
      kind: "refuse",
      failureKind: WORKTREE_STORY_BOUND_PATH_CONFLICT,
    });

    const envAgrees = resolveWorktreeStoryBinding(
      project,
      linked(assigned("story-b"), {
        env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/b-story.xbrief.json" },
        boundPath: "b-story.xbrief.json",
      }),
    );
    expect(envAgrees).toEqual({ kind: "bound", path: storyB, storyId: "story-b" });
  });
});

describe("worktree story binding after an in-PR completion move (#6480)", () => {
  const ACTIVE_M = "xbrief/active/2026-11-17-90-moved.xbrief.json";
  const COMPLETED_M = "xbrief/completed/2026-11-17-90-moved.xbrief.json";
  const ACTIVE_O = "xbrief/active/2026-11-17-91-other.xbrief.json";
  const COMPLETED_O = "xbrief/completed/2026-11-17-91-other.xbrief.json";

  function assigned(storyId: string): ReadWorkerAuthAssignmentResult {
    return {
      ok: true,
      commonDir: "/common",
      assignment: {
        schema_version: 1,
        dispatch_id: "dispatch-1",
        story_id: storyId,
        worktree_path: "/wt",
        github_auth_mode: GITHUB_AUTH_MODE_HOST_GH,
        expected_principal: { kind: PRINCIPAL_KIND_USER, login: "worker" },
        credential_delivery_id: null,
      },
    };
  }

  function move(
    activeRel: string,
    completedRel: string,
    planId: string,
    containingCommit = "c0ffee",
  ): InRangeLandsWithProductMove {
    return { activeRel, completedRel, plan: { id: planId }, planId, containingCommit };
  }

  function bind(
    project: string,
    storyId: string,
    moves: readonly InRangeLandsWithProductMove[],
    extra: Partial<ResolveWorktreeStoryBindingOptions> = {},
  ) {
    const isEligible = vi.fn((_path: string) => ({ ok: true, message: "" }));
    const discover = vi.fn((_root: string) => moves);
    const result = resolveWorktreeStoryBinding(project, {
      env: {},
      isLinkedWorktree: () => true,
      readWorkerAuthAssignment: () => assigned(storyId),
      isEligible,
      discoverMovedBriefs: discover,
      listChangedPaths: () => [],
      ...extra,
    });
    return { result, isEligible, discover };
  }

  function refusal(result: ReturnType<typeof resolveWorktreeStoryBinding>): string {
    if (result.kind !== "refuse") throw new Error(`expected refuse, got ${result.kind}`);
    return result.message;
  }

  it("binds the assigned story to its moved brief's pre-move active path without the eligibility check", () => {
    const project = root();
    const hit = move(ACTIVE_M, COMPLETED_M, "story-m");
    const { result, isEligible } = bind(project, "story-m", [hit]);
    expect(result).toEqual({
      kind: "bound",
      path: join(project, ...ACTIVE_M.split("/")),
      storyId: "story-m",
      landsWithProductMove: hit,
    });
    expect(isEligible).not.toHaveBeenCalled();
    if (result.kind !== "bound") throw new Error("expected bound");
    expect(inPrCompletionScopeMessage(result)).toContain("2026-11-17-90-moved.xbrief.json");
    expect(inPrCompletionScopeMessage(result)).toContain("#6480");
  });

  it("follows the assigned id when several briefs move, and never another story's move", () => {
    const project = root();
    const mine = move(ACTIVE_M, COMPLETED_M, "story-m");
    const theirs = move(ACTIVE_O, COMPLETED_O, "story-o");
    expect(bind(project, "story-m", [theirs, mine]).result).toMatchObject({
      kind: "bound",
      storyId: "story-m",
      landsWithProductMove: mine,
    });
    const onlyTheirs = bind(project, "story-m", [theirs]).result;
    expect(onlyTheirs).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_MISSING });
    expect(refusal(onlyTheirs)).toContain("scope:activate");
  });

  it("refuses two moves that carry the assigned id, without the activate repair", () => {
    const project = root();
    const result = bind(project, "story-m", [
      move(ACTIVE_M, COMPLETED_M, "story-m"),
      move(ACTIVE_O, COMPLETED_O, "story-m"),
    ]).result;
    expect(result).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_AMBIGUOUS });
    expect(refusal(result)).not.toContain("scope:activate");
  });

  it("keeps today's refusal when nothing moved, and does not consult the oracle for an empty id", () => {
    const project = root();
    const none = bind(project, "story-m", []).result;
    expect(none).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_MISSING });
    expect(refusal(none)).toContain("matches no brief under xbrief/active/");
    expect(refusal(none)).toContain("scope:activate");
    const empty = bind(project, "  ", [move(ACTIVE_M, COMPLETED_M, "")]);
    expect(empty.result).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_MISSING });
    expect(empty.discover).not.toHaveBeenCalled();
  });

  it("does not tell the author to re-activate a brief completed in the change set", () => {
    const project = root();
    const completedDir = join(project, "xbrief", "completed");
    mkdirSync(completedDir, { recursive: true });
    writeFileSync(
      join(project, ...COMPLETED_M.split("/")),
      JSON.stringify({ plan: { id: "story-m", status: "completed" } }),
      "utf8",
    );
    writeFileSync(join(completedDir, "notes.md"), "x", "utf8");
    const result = bind(project, "story-m", [], {
      listChangedPaths: () => [
        COMPLETED_M,
        "xbrief/completed/notes.md",
        "xbrief/completed/gone.xbrief.json",
        "src/a.ts",
      ],
    }).result;
    expect(result).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_MISSING });
    expect(refusal(result)).not.toContain("scope:activate");
    expect(refusal(result)).toContain("do not re-activate");
    expect(refusal(result)).toContain("swarm:pre-dispatch");
    const unread = bind(project, "story-m", [], { listChangedPaths: () => null }).result;
    expect(refusal(unread)).toContain("scope:activate");
  });

  it.each([
    ["pre-move active path", ACTIVE_M],
    ["completed path", COMPLETED_M],
    ["basename", "2026-11-17-90-moved.xbrief.json"],
  ])("keeps the story selected when a pin names its %s", (_label, pin) => {
    const project = root();
    const hit = move(ACTIVE_M, COMPLETED_M, "story-m");
    expect(
      bind(project, "story-m", [hit], { env: { [ACTIVE_SCOPE_PIN_ENV]: pin } }).result,
    ).toMatchObject({ kind: "bound", storyId: "story-m" });
    expect(bind(project, "story-m", [hit], { boundPath: pin }).result).toMatchObject({
      kind: "bound",
      storyId: "story-m",
    });
  });

  it("refuses an env pin or spawn bound path that names another story, without the activate repair", () => {
    const project = root();
    const hit = move(ACTIVE_M, COMPLETED_M, "story-m");
    const env = bind(project, "story-m", [hit], {
      env: { [ACTIVE_SCOPE_PIN_ENV]: ACTIVE_O },
    }).result;
    expect(env).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_ENV_PIN_CONFLICT });
    const spawned = bind(project, "story-m", [hit], { boundPath: COMPLETED_O }).result;
    expect(spawned).toMatchObject({
      kind: "refuse",
      failureKind: WORKTREE_STORY_BOUND_PATH_CONFLICT,
    });
    for (const result of [env, spawned]) expect(refusal(result)).not.toContain("scope:activate");
  });

  it("keeps the small-change lane bound on the completed brief after the move", () => {
    const project = root();
    const hit = move(ACTIVE_M, COMPLETED_M, "story-m");
    const seen: string[] = [];
    const crossed = bind(project, "story-m", [hit], {
      checkSmallChangeLane: (_plan, worktreeRoot, completedPath) => {
        seen.push(worktreeRoot, completedPath);
        return { applies: true, ok: false, message: "bound crossed after admit", verdict: null };
      },
    }).result;
    expect(crossed).toMatchObject({ kind: "refuse", failureKind: WORKTREE_STORY_INELIGIBLE });
    expect(refusal(crossed)).toContain("bound crossed after admit");
    expect(refusal(crossed)).not.toContain("scope:activate");
    expect(seen).toEqual([project, join(project, ...COMPLETED_M.split("/"))]);
    const inLane = bind(project, "story-m", [hit], {
      checkSmallChangeLane: () => ({ applies: true, ok: true, message: "", verdict: null }),
    }).result;
    expect(inLane).toMatchObject({ kind: "bound", storyId: "story-m" });
  });
});

describe("lands-with-product story selection (#6277 Bound 6)", () => {
  function git(cwd: string, args: string[]): void {
    const env = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.DEFT_BASE_REF;
    delete env.GITHUB_BASE_REF;
    env.GIT_CEILING_DIRECTORIES = dirname(resolve(cwd));
    execFileSync("git", args, {
      cwd,
      env: {
        ...env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t.test",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t.test",
      },
    });
  }

  function brief(project: string, rel: string, plan: Record<string, unknown>): void {
    const abs = join(project, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, JSON.stringify({ plan }), "utf8");
  }

  it("selects the moved brief on the check / pre-PR path, beside other active stories", () => {
    const project = root();
    git(project, ["init", "-q", "-b", "main"]);
    brief(project, "xbrief/active/a-story.xbrief.json", { ...runningPlacement, id: "story-a" });
    brief(project, "xbrief/active/b-story.xbrief.json", { ...runningPlacement, id: "story-b" });
    git(project, ["add", "-A"]);
    git(project, ["commit", "-q", "-m", "base"]);
    git(project, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    mkdirSync(join(project, "xbrief", "completed"), { recursive: true });
    git(project, [
      "mv",
      "xbrief/active/b-story.xbrief.json",
      "xbrief/completed/b-story.xbrief.json",
    ]);
    brief(project, "xbrief/completed/b-story.xbrief.json", {
      id: "story-b",
      status: "completed",
      metadata: {
        lifecycleWrite: {
          action: "complete",
          writtenAt: "2026-11-16T00:00:00Z",
          completionDisposition: "lands-with-product",
        },
      },
    });
    vi.stubEnv("DEFT_BASE_REF", "origin/main");
    const moved = join(project, "xbrief", "completed", "b-story.xbrief.json");
    expect(
      resolveSoftMissingAcTargets(project, {
        env: {},
        branchBind: { branch: "x", projectRoot: project },
      }),
    ).toEqual({ kind: "one", path: moved });
    expect(resolveSoftMissingAcTargets(project, { env: {}, branchBind: { branch: "x" } })).toEqual({
      kind: "one",
      path: moved,
    });
    // A pin to the moved brief follows it; a pin to another story keeps priority.
    expect(
      resolveSoftMissingAcTargets(project, {
        env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/b-story.xbrief.json" },
        branchBind: { branch: "x" },
      }),
    ).toEqual({ kind: "one", path: moved });
    expect(
      resolveSoftMissingAcTargets(project, {
        env: { [ACTIVE_SCOPE_PIN_ENV]: "xbrief/active/a-story.xbrief.json" },
        branchBind: { branch: "x" },
      }),
    ).toEqual({ kind: "one", path: join(project, "xbrief", "active", "a-story.xbrief.json") });
    // Without the branch bind (other callers) the selection is unchanged.
    expect(resolveSoftMissingAcTargets(project, { env: {} })).toEqual({
      kind: "one",
      path: join(project, "xbrief", "active", "a-story.xbrief.json"),
    });
  });
});
