import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as containedWriteMod from "../fs/contained-write.js";
import { ContainedWriteError, ContainedWriteErrorCode } from "../fs/contained-write.js";
import * as projectionContainment from "../fs/projection-containment.js";
import * as clauseDerivation from "../intake/clause-derivation.js";
import { mintAcceptanceDispositionTemplateGrant } from "../policy/acceptance-disposition-grant.js";
import { mintDeliveryIdentityAttestTemplateGrant } from "../policy/delivery-identity-attest-grant.js";
import * as specGuardMod from "../policy/spec-guard.js";
import { digestAdmittedSourceSentences } from "../product-first-done-gate/acceptance.js";
import { ENV_RUN_SUMMARY_PATH } from "../run-summary/index.js";
import type { GitRunner } from "../session/git.js";
import { withAppendLock } from "../slice/lock.js";
import { validateVbriefSchema } from "../vbrief-validate/schema.js";
import * as specDrift from "../verify-source/spec-drift.js";
import * as briefIo from "./brief-io.js";
import { atomicWriteBrief, readBriefForMutation } from "./brief-io.js";
import type {
  MergedPrListNode,
  MergeTimeForge,
  OpenPrListNode,
  PrFileEntry,
} from "./delivery-evidence.js";
import {
  detectLifecycleFolder,
  publishScopeDestExclusive,
  runTransition,
  unlinkOwnedScopeDest,
} from "./transition.js";
import { formatBriefJson } from "./vbrief-json.js";

/**
 * #7432: with a delivered merge commit the clause walk reads bound files through
 * `ls-tree` and `show`. These fixtures fake a merge commit that is not in the
 * repo, so answer those two reads from the checkout (the shipped tree equals
 * the checkout in these tests) and leave every other git call to `inner`.
 */
function withCheckoutMergeTree(inner: GitRunner, commit: string): GitRunner {
  return (cwd, args) => {
    const rest = args.filter((arg) => !arg.startsWith("--no-") && arg !== "-z");
    if (rest[0] === "ls-tree" && rest[1] === commit) {
      const path = rest[rest.length - 1] as string;
      return existsSync(join(cwd, path))
        ? { code: 0, stdout: `100644 blob 0000000\t${path}\0`, stderr: "" }
        : { code: 0, stdout: "", stderr: "" };
    }
    if (rest[0] === "show" && (rest[1] ?? "").startsWith(`${commit}:`)) {
      const path = (rest[1] as string).slice((rest[1] as string).indexOf(":") + 1);
      try {
        return { code: 0, stdout: readFileSync(join(cwd, path), "utf8"), stderr: "" };
      } catch {
        return { code: 128, stdout: "", stderr: "no path" };
      }
    }
    return inner(cwd, args);
  };
}

/**
 * Offline merge-time forge (#5710): no edit history, no link events, the given
 * merged-PR listing, and product-code files for every PR unless overridden.
 */
function staticMergeTimeForge(opts?: {
  readonly merged?: readonly MergedPrListNode[];
  readonly files?: Readonly<Record<number, readonly PrFileEntry[]>>;
  readonly open?: readonly OpenPrListNode[];
}): MergeTimeForge {
  const page = <T>(nodes: readonly T[]) => ({
    ok: true as const,
    nodes,
    hasNextPage: false,
    endCursor: null,
  });
  return {
    listMergedPrsPage: () => page(opts?.merged ?? []),
    fetchBodyRevisionsPage: () => page([]),
    fetchConnectionEventsPage: () => page([]),
    fetchPrFilesPage: (_repo, n) =>
      page(opts?.files?.[n] ?? [{ status: "modified", filename: "packages/core/src/x.ts" }]),
    listOpenPrsPage: () => page(opts?.open ?? []),
    probeRateLimit: () => ({ graphqlRemaining: 5000, coreRemaining: 5000 }),
    nowMs: () => 0,
  };
}

const itSymlink = it.skipIf(process.platform === "win32");

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "scope-test-"));
  for (const folder of ["proposed", "pending", "active", "completed", "cancelled"]) {
    mkdirSync(join(root, "xbrief", folder), { recursive: true });
  }
  return root;
}

/** Derived stamp: none_stated stays true and clauses are present (#4768). */
function derivedStamp(text = "Folder move keeps the derived stamp"): Record<string, unknown> {
  return {
    commands: [],
    none_stated: true,
    source_rung: "derived",
    ambiguity_attestation: "none_found",
    clauses: [{ id: 1, text, artifact_path: null, ambiguous: false }],
  };
}

function writeVbrief(
  root: string,
  folder: string,
  status: string,
  name = "2026-01-01-story.xbrief.json",
  acceptance?: Record<string, unknown>,
): string {
  const path = join(root, "xbrief", folder, name);
  writeFile(path, {
    xBRIEFInfo: { version: "0.8" },
    plan: {
      title: "T",
      status,
      items: [],
      ...(acceptance !== undefined ? { acceptance } : {}),
    },
  });
  return path;
}

function writeFile(path: string, data: unknown): void {
  writeFileSync(path, formatBriefJson(data), "utf8");
}

/** Minimal #3240/#3305 namespaced evidence so complete may advance non-terminal items. */
function aceEvidence(pointer: string): Record<string, unknown> {
  return {
    "x-directive/evidence": {
      kind: "test" as const,
      pointer,
      recorded_at: "2026-07-27T00:00:00Z",
      recorded_by: "vitest",
    },
  };
}

describe("runTransition", () => {
  let root = "";
  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
      root = "";
    }
  });

  it("refuses promote and activate of an uppercase slug (#4578)", () => {
    root = makeRepo();
    const proposed = writeVbrief(
      root,
      "proposed",
      "proposed",
      "2026-09-15-M1-pm-decomposition.xbrief.json",
    );
    const promoted = runTransition("promote", proposed);
    expect(promoted.ok).toBe(false);
    expect(promoted.message).toContain("(D7)");
    expect(promoted.message).toContain(".xbrief.json (D7)");
    expect(
      existsSync(join(root, "xbrief", "pending", "2026-09-15-M1-pm-decomposition.xbrief.json")),
    ).toBe(false);
    const pending = writeVbrief(
      root,
      "pending",
      "pending",
      "2026-09-15-M1-pm-decomposition.xbrief.json",
    );
    const activated = runTransition("activate", pending);
    expect(activated.ok).toBe(false);
    expect(activated.message).toContain("(D7)");
  });

  it("refuses promote and activate of a dotted slug (#4844)", () => {
    root = makeRepo();
    const proposed = writeVbrief(
      root,
      "proposed",
      "proposed",
      "2026-09-15-m0.5-discovery.xbrief.json",
    );
    const promoted = runTransition("promote", proposed);
    expect(promoted.ok).toBe(false);
    expect(promoted.message).toContain("(D7)");
    const pending = writeVbrief(
      root,
      "pending",
      "pending",
      "2026-09-15-m0.5-discovery.xbrief.json",
    );
    const activated = runTransition("activate", pending);
    expect(activated.ok).toBe(false);
    expect(activated.message).toContain("(D7)");
  });

  it("refuses promote when derivation leaves no clauses (#4768)", () => {
    root = makeRepo();
    const file = writeVbrief(root, "proposed", "proposed");
    const before = readFileSync(file, "utf8");
    const result = runTransition("promote", file);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/#4768/);
    expect(result.message).toMatch(/test: lines, or acceptance: lines/);
    expect(existsSync(join(root, "xbrief", "pending", "2026-01-01-story.xbrief.json"))).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("promotes proposed to pending", () => {
    root = makeRepo();
    const file = writeVbrief(
      root,
      "proposed",
      "proposed",
      "2026-01-01-story.xbrief.json",
      derivedStamp(),
    );
    const fixed = new Date("2026-06-01T12:00:00.000Z");
    const result = runTransition("promote", file, fixed);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("Promoted");
    const dest = join(root, "xbrief", "pending", "2026-01-01-story.xbrief.json");
    expect(existsSync(dest)).toBe(true);
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: { status: string; updated: string };
    };
    expect(data.plan.status).toBe("pending");
    expect(data.plan.updated).toBe("2026-06-01T12:00:00Z");
  });

  it("activates pending to active", () => {
    root = makeRepo();
    const file = writeVbrief(
      root,
      "pending",
      "pending",
      "2026-01-01-story.xbrief.json",
      derivedStamp(),
    );
    const result = runTransition("activate", file);
    expect(result.ok).toBe(true);
    expect(existsSync(join(root, "xbrief", "active", "2026-01-01-story.xbrief.json"))).toBe(true);
  });

  describe("admitted-source check at activate (#6609 item 7)", () => {
    const BODY = "## Acceptance Criteria\n- One holds.\n- Two holds.\n";
    const PINNED = ["One holds.", "Two holds."];
    const seams = {
      briefOnMergeBase: false,
      admittedSourceMergeBase: null,
      fetchAdmittedSourceText: () => ({ ok: true as const, text: BODY }),
    };
    const pinnedAcceptance = (keepSentences: readonly string[]): Record<string, unknown> => ({
      commands: [],
      none_stated: true,
      source_rung: "derived",
      ambiguity_attestation: "none_found",
      sentences: [...keepSentences],
      clauses: keepSentences.map((text, index) => ({
        id: index + 1,
        text,
        artifact_path: null,
        ambiguous: false,
      })),
      admitted_source_sentences: PINNED,
      admitted_source_digest: digestAdmittedSourceSentences(PINNED),
      admitted_source_extractor: 2,
    });

    it("activates an unchanged ingested brief", () => {
      root = makeRepo();
      const file = writeVbrief(
        root,
        "pending",
        "pending",
        "2026-01-01-pin-ok.xbrief.json",
        pinnedAcceptance(PINNED),
      );
      const result = runTransition("activate", file, new Date(), {
        admittedSourceActivation: seams,
      });
      expect(result.ok).toBe(true);
      expect(existsSync(join(root, "xbrief", "active", "2026-01-01-pin-ok.xbrief.json"))).toBe(
        true,
      );
    });

    it("refuses with the verify:ac identity message when a pinned clause was deleted", () => {
      root = makeRepo();
      const file = writeVbrief(
        root,
        "pending",
        "pending",
        "2026-01-01-pin-cut.xbrief.json",
        pinnedAcceptance(PINNED.slice(0, 1)),
      );
      const result = runTransition("activate", file, new Date(), {
        admittedSourceActivation: seams,
      });
      expect(result.ok).toBe(false);
      expect(result.message).toContain("verify:ac admitted-source identity (#5055)");
      expect(existsSync(file)).toBe(true);
    });
  });

  it("refuses activate when a plan item has effort XL (#1581)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-xl-story.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "pending",
        items: [{ id: "big", title: "Needs breakdown", status: "pending", effort: "XL" }],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/effort=XL|#1581/);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(root, "xbrief", "active", "2026-01-01-xl-story.xbrief.json"))).toBe(
      false,
    );
  });

  it("activates when plan items use S/M/L effort (#1581)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-sized.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "pending",
        items: [
          { id: "s", title: "Small", status: "pending", effort: "S" },
          { id: "m", title: "Medium", status: "pending", effort: "M" },
        ],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(true);
    expect(existsSync(join(root, "xbrief", "active", "2026-01-01-sized.xbrief.json"))).toBe(true);
  });

  it("refuses activate when narratives are acceptance-shaped without plan.acceptance (#3334)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-prose-ac.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "pending",
        narratives: { Test: "the form rejects empty passwords" },
        items: [],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/#4768/);
    expect(result.message).toMatch(/left no clauses/);
    expect(result.message).toMatch(
      /0 clauses derived from acceptance-shaped narrative keys \(Test\)/,
    );
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(root, "xbrief", "active", "2026-01-01-prose-ac.xbrief.json"))).toBe(
      false,
    );
  });

  it("activates heading-less AcceptanceCriteria list items via declared-key derivation (#4374)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-list-ac.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "pending",
        narratives: {
          AcceptanceCriteria:
            "- Login rejects empty passwords\n- Session token persists across refresh",
        },
        items: [],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "active", "2026-01-01-list-ac.xbrief.json");
    expect(existsSync(dest)).toBe(true);
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: { acceptance: { clauses: { text: string }[]; none_stated: boolean } };
    };
    expect(data.plan.acceptance.none_stated).toBe(true);
    expect(data.plan.acceptance.clauses.map((c) => c.text)).toEqual([
      "Login rejects empty passwords",
      "Session token persists across refresh",
    ]);
  });

  it("activates heading-less AcceptanceCriteria list items with inline bold (#4374)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-bold-ac.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "pending",
        narratives: {
          AcceptanceCriteria: "- Login rejects **empty** passwords",
        },
        items: [],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "active", "2026-01-01-bold-ac.xbrief.json");
    expect(existsSync(dest)).toBe(true);
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: { acceptance: { clauses: { text: string; provenance: string }[] } };
    };
    expect(data.plan.acceptance.clauses).toEqual([
      expect.objectContaining({
        text: "Login rejects empty passwords",
        provenance: "statement",
      }),
    ]);
  });

  it("refuses promote of bare-prose AcceptanceCriteria and names the 0-clause shapes (#4374)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "proposed", "2026-01-01-bare-ac.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "proposed",
        narratives: { AcceptanceCriteria: "Login rejects empty passwords" },
        items: [],
      },
    });
    const result = runTransition("promote", path);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/#4768/);
    expect(result.message).toMatch(
      /0 clauses derived from acceptance-shaped narrative keys \(AcceptanceCriteria\)/,
    );
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(root, "xbrief", "pending", "2026-01-01-bare-ac.xbrief.json"))).toBe(
      false,
    );
    const stayed = JSON.parse(readFileSync(path, "utf8")) as { plan: { acceptance?: unknown } };
    expect(stayed.plan.acceptance).toBeUndefined();
  });

  it("refuses to commit the intake floor into active when derivation no-ops (#4768)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-stamped.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "pending",
        narratives: { AcceptanceCriteria: "login rejects empty passwords" },
        acceptance: { commands: [], none_stated: true, source_rung: "project_floor" },
        items: [],
      },
    });
    const before = readFileSync(path, "utf8");
    const result = runTransition("activate", path);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/#4768/);
    expect(result.message).toMatch(/not committed/);
    expect(existsSync(join(root, "xbrief", "active", "2026-01-01-stamped.xbrief.json"))).toBe(
      false,
    );
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("activates a floor brief when a declared list derives clauses (#4768)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-floor-list.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "pending",
        narratives: { AcceptanceCriteria: "- Login rejects empty passwords" },
        acceptance: { commands: [], none_stated: true, source_rung: "project_floor" },
        items: [],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "active", "2026-01-01-floor-list.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: {
        acceptance: { none_stated: boolean; source_rung: string; clauses: { text: string }[] };
      };
    };
    expect(data.plan.acceptance.none_stated).toBe(true);
    expect(data.plan.acceptance.source_rung).toBe("derived");
    expect(data.plan.acceptance.clauses.map((clause) => clause.text)).toEqual([
      "Login rejects empty passwords",
    ]);
  });

  it("activates a hand-authored brief only after #3323 clause derivation (#3360)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-trial.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Hand-authored trial",
        status: "pending",
        narratives: {
          Overview: `## Acceptance sketch
- Persist the session token in packages/core/src/session/token.ts
- Write the verifier to packages/core/src/verify-ac/clauses.ts or packages/core/src/verify-ac/evaluate.ts
- Cite CHANGELOG.md under Unreleased
`,
        },
        items: [],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/#3323 clause derivation stamped 3 clause/);
    // #3835: the two-path line is no longer ambiguous, because derivation no
    // longer selects a path out of the statement at all.
    expect(result.message).not.toMatch(/flagged-ambiguous/);
    const dest = join(root, "xbrief", "active", "2026-01-01-trial.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: {
        acceptance: {
          source_rung: string;
          none_stated: boolean;
          clauses: { ambiguous: boolean; artifact_path: string | null }[];
        };
      };
    };
    expect(data.plan.acceptance.source_rung).toBe("derived");
    expect(data.plan.acceptance.none_stated).toBe(true);
    expect(data.plan.acceptance.clauses).toHaveLength(3);
    expect(data.plan.acceptance.clauses.every((c) => c.ambiguous === false)).toBe(true);
    expect(data.plan.acceptance.clauses.every((c) => c.artifact_path === null)).toBe(true);
  });

  it("promotes a command-only brief after stamping derived clauses (#3360)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "proposed", "2026-01-01-cmd-only.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Command only",
        status: "proposed",
        narratives: {
          Overview:
            "## Acceptance sketch\n- Write the helper to packages/core/src/intake/clause-derivation.ts\n",
        },
        acceptance: {
          commands: [{ command: "pnpm test" }],
          none_stated: false,
          source_rung: "stated",
        },
        items: [],
      },
    });
    const result = runTransition("promote", path);
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/#3323 clause derivation stamped 1 clause/);
    const dest = join(root, "xbrief", "pending", "2026-01-01-cmd-only.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: {
        acceptance: {
          source_rung: string;
          commands: { command: string }[];
          clauses: unknown[];
        };
      };
    };
    expect(data.plan.acceptance.source_rung).toBe("stated");
    expect(data.plan.acceptance.commands).toEqual([{ command: "pnpm test" }]);
    expect(data.plan.acceptance.clauses).toHaveLength(1);
  });

  it("binds a derived clause to an exact file_scope member on promote (#4008)", () => {
    root = makeRepo();
    const shipped = join(root, "src", "ui", "ledger-table", "useDensity.ts");
    mkdirSync(dirname(shipped), { recursive: true });
    writeFileSync(shipped, "export {}\n", "utf8");
    const path = join(root, "xbrief", "proposed", "2026-01-01-density.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Density helper",
        status: "proposed",
        narratives: {
          Overview: "## Acceptance sketch\n- Add src/ui/ledger-table/useDensity.ts exposing mode\n",
        },
        metadata: {
          swarm: { file_scope: ["src/ui/ledger-table/useDensity.ts"] },
        },
        items: [],
      },
    });
    const result = runTransition("promote", path);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("#4008");
    const dest = join(root, "xbrief", "pending", "2026-01-01-density.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: { acceptance: { clauses: { artifact_path: string | null }[] } };
    };
    expect(data.plan.acceptance.clauses).toHaveLength(1);
    expect(data.plan.acceptance.clauses[0]?.artifact_path).toBe(
      "src/ui/ledger-table/useDensity.ts",
    );
  });

  it("refuses promote when a derived clause cannot bind to file_scope (#4008)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "proposed", "2026-01-01-bare.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Bare filename",
        status: "proposed",
        narratives: {
          Overview: "## Acceptance sketch\n- Add useDensity.ts exposing mode\n",
        },
        metadata: {
          swarm: { file_scope: ["src/ui/ledger-table/useDensity.ts"] },
        },
        items: [],
      },
    });
    const result = runTransition("promote", path);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("#4008");
    expect(result.message).toContain("Basename matching is refused");
    expect(existsSync(join(root, "xbrief", "pending", "2026-01-01-bare.xbrief.json"))).toBe(false);
  });

  it("does not refuse a stated stamp that already has clauses (#4008)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "proposed", "2026-01-01-stated.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Stated stamp",
        status: "proposed",
        narratives: { Overview: "Hand-authored stated acceptance" },
        metadata: {
          swarm: { file_scope: ["src/ui/ledger-table/useDensity.ts"] },
        },
        acceptance: {
          commands: [{ command: "pnpm test" }],
          none_stated: false,
          source_rung: "stated",
          clauses: [
            {
              id: 1,
              text: "Add useDensity.ts exposing mode",
              artifact_path: null,
              ambiguous: false,
            },
          ],
        },
        items: [],
      },
    });
    const result = runTransition("promote", path);
    expect(result.ok).toBe(true);
    expect(existsSync(join(root, "xbrief", "pending", "2026-01-01-stated.xbrief.json"))).toBe(true);
  });

  it("does not refuse command-only stated acceptance that derivation supplements (#4008)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "proposed", "2026-01-01-cmd-scope.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Command only with scope",
        status: "proposed",
        narratives: {
          Overview: "## Acceptance sketch\n- Add useDensity.ts exposing mode\n",
        },
        metadata: {
          swarm: { file_scope: ["src/ui/ledger-table/useDensity.ts"] },
        },
        acceptance: {
          commands: [{ command: "pnpm test" }],
          none_stated: false,
          source_rung: "stated",
        },
        items: [],
      },
    });
    const result = runTransition("promote", path);
    expect(result.ok).toBe(true);
    expect(existsSync(join(root, "xbrief", "pending", "2026-01-01-cmd-scope.xbrief.json"))).toBe(
      true,
    );
  });

  it("refuses activate when derivation returns applied false and clauses is empty (#4768)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-impl-only.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Impl only",
        status: "pending",
        narratives: { Overview: "Initialize workers from the config" },
        items: [],
      },
    });
    const spy = vi.spyOn(clauseDerivation, "applyClauseDerivationToPlan").mockReturnValue({
      applied: false,
      clauses: [],
      notice: clauseDerivation.CLAUSE_STAMP_IMPLEMENTATION_ONLY_REMEDIATION,
    });
    try {
      const result = runTransition("activate", path);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/#4768/);
      expect(result.message).toContain(
        clauseDerivation.CLAUSE_STAMP_IMPLEMENTATION_ONLY_REMEDIATION,
      );
      expect(existsSync(join(root, "xbrief", "active", "2026-01-01-impl-only.xbrief.json"))).toBe(
        false,
      );
      expect(existsSync(path)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses activate when a quality-strip restores a clauseless floor (#4768)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "pending", "2026-01-01-stripped.xbrief.json");
    const acceptance = { commands: [], none_stated: true, source_rung: "project_floor" };
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Stripped",
        status: "pending",
        acceptance,
        items: [],
      },
    });
    const spy = vi.spyOn(clauseDerivation, "applyClauseDerivationToPlan").mockReturnValue({
      applied: false,
      clauses: [{ id: 1, text: "implementation only", artifact_path: null, ambiguous: false }],
      notice: clauseDerivation.CLAUSE_STAMP_IMPLEMENTATION_ONLY_REMEDIATION,
    });
    try {
      const before = readFileSync(path, "utf8");
      const result = runTransition("activate", path);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/#4768/);
      expect(existsSync(join(root, "xbrief", "active", "2026-01-01-stripped.xbrief.json"))).toBe(
        false,
      );
      expect(readFileSync(path, "utf8")).toBe(before);
    } finally {
      spy.mockRestore();
    }
  });

  it("revalidates already-active command-present / clause-text-empty on activate (#4768 Prefer-A)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "active", "2026-01-01-cmd-active.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Already active command-only",
        status: "running",
        acceptance: {
          commands: [{ command: "pnpm test" }],
          none_stated: false,
          source_rung: "stated",
        },
        items: [],
      },
    });
    const before = readFileSync(path, "utf8");
    const result = runTransition("activate", path);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/#4768 Prefer-A/);
    expect(result.message).toMatch(/command-present \/ clause-text-empty/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("no-ops already-active activate when usable clause text is present (#4768 Prefer-A)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "active", "2026-01-01-ok-active.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Already active with text",
        status: "running",
        acceptance: {
          commands: [{ command: "pnpm test" }],
          none_stated: false,
          source_rung: "stated",
          clauses: [
            {
              id: 1,
              text: "Persist the session token in packages/core/src/session/token.ts",
              artifact_path: null,
              ambiguous: false,
            },
          ],
        },
        items: [],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/No-op:.*already in active/);
  });

  it("no-ops already-active activate for a legacy non-D7 filename (#4768 Prefer-A)", () => {
    root = makeRepo();
    // Settled active briefs keep ingress revalidation; D7 was for first land.
    const path = join(root, "xbrief", "active", "3828-origin.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "Legacy active name",
        status: "running",
        items: [],
      },
    });
    const result = runTransition("activate", path);
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/No-op:.*already in active/);
  });

  it("emits acceptance_stamp when activate first writes plan.acceptance (#3355)", () => {
    root = makeRepo();
    const summary = join(root, "summary.jsonl");
    const prev = process.env[ENV_RUN_SUMMARY_PATH];
    process.env[ENV_RUN_SUMMARY_PATH] = summary;
    try {
      const path = join(root, "xbrief", "pending", "2026-01-01-stamp-write.xbrief.json");
      writeFile(path, {
        xBRIEFInfo: { version: "0.8" },
        plan: {
          title: "Hand-authored",
          status: "pending",
          narratives: {
            Overview:
              "## Acceptance sketch\n- Write the helper to packages/core/src/intake/clause-derivation.ts\n",
          },
          items: [],
        },
      });
      const result = runTransition("activate", path);
      expect(result.ok).toBe(true);
      const lines = readFileSync(summary, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as { event: string });
      expect(lines.some((l) => l.event === "acceptance_stamp")).toBe(true);
    } finally {
      if (prev === undefined) {
        delete process.env[ENV_RUN_SUMMARY_PATH];
      } else {
        process.env[ENV_RUN_SUMMARY_PATH] = prev;
      }
    }
  });

  it("does not emit acceptance_stamp when activate is refused after derivation (#3360)", () => {
    root = makeRepo();
    const summary = join(root, "summary.jsonl");
    const prev = process.env[ENV_RUN_SUMMARY_PATH];
    process.env[ENV_RUN_SUMMARY_PATH] = summary;
    try {
      const path = join(root, "xbrief", "pending", "2026-01-01-xl-derived.xbrief.json");
      writeFile(path, {
        xBRIEFInfo: { version: "0.8" },
        plan: {
          title: "XL after derive",
          status: "pending",
          narratives: {
            Overview:
              "## Acceptance sketch\n- Write the helper to packages/core/src/intake/clause-derivation.ts\n",
          },
          items: [{ id: "big", title: "Needs breakdown", status: "pending", effort: "XL" }],
        },
      });
      const result = runTransition("activate", path);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/effort=XL|#1581/);
      expect(existsSync(summary)).toBe(false);
      expect(existsSync(path)).toBe(true);
    } finally {
      if (prev === undefined) {
        delete process.env[ENV_RUN_SUMMARY_PATH];
      } else {
        process.env[ENV_RUN_SUMMARY_PATH] = prev;
      }
    }
  });

  it("completes active to completed with stamp", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("complete", file);
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", "2026-01-01-story.xbrief.json");
    expect(existsSync(file)).toBe(false);
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: {
        status: string;
        metadata: { completedAt: string; lifecycleWrite?: { action: string } };
      };
    };
    expect(data.plan.status).toBe("completed");
    expect(data.plan.metadata.completedAt).toMatch(/Z$/);
    expect(data.plan.metadata.lifecycleWrite?.action).toBe("complete");
    expect(existsSync(join(root, "ROADMAP.md"))).toBe(false);
    expect(result.message).not.toMatch(/ROADMAP/);
  });

  it("complete from active does not create or modify ROADMAP.md (#4316)", () => {
    root = makeRepo();
    const sentinel = "sentinel-roadmap-must-not-change\n";
    writeFileSync(join(root, "ROADMAP.md"), sentinel, "utf8");
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("complete", file);
    expect(result.ok).toBe(true);
    expect(existsSync(join(root, "xbrief", "completed", "2026-01-01-story.xbrief.json"))).toBe(
      true,
    );
    expect(readFileSync(join(root, "ROADMAP.md"), "utf8")).toBe(sentinel);
    expect(result.message).not.toMatch(/ROADMAP/);
  });

  it("fails complete when last-completed marker cannot be written (#3357)", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running");
    writeFileSync(join(root, ".deft"), "not-a-dir", "utf8");
    const prev = process.env.DEFT_SESSION_ID;
    process.env.DEFT_SESSION_ID = "sess-marker";
    try {
      const result = runTransition("complete", file);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/#3357|just-completed|soft-skip/);
      expect(existsSync(file)).toBe(true);
      expect(existsSync(join(root, "xbrief", "completed", "2026-01-01-story.xbrief.json"))).toBe(
        false,
      );
    } finally {
      if (prev === undefined) {
        delete process.env.DEFT_SESSION_ID;
      } else {
        process.env.DEFT_SESSION_ID = prev;
      }
    }
  });

  it("fails complete when plan.items remain non-terminal after reconcile (#3242)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "active", "empty-item-status.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "empty-status-item",
        status: "running",
        items: [
          // empty status is not advanced by #2862 and is non-terminal for #3242
          { title: "ghost criterion" },
          { title: "ok", status: "completed" },
        ],
      },
    });
    const result = runTransition("complete", path, new Date("2026-08-10T12:00:00.000Z"), {
      skipAcceptanceEvidenceGate: true,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/#3242|non-terminal|Completed lifecycle consistency/);
    expect(result.message).toMatch(/ghost criterion|plan\.items\[0\]/);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(root, "xbrief", "completed", "empty-item-status.xbrief.json"))).toBe(
      false,
    );
  });

  it("fails complete when pending plan.items lack acceptance evidence (#3240/#3242)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "active", "pending-open.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "open-checklist",
        status: "running",
        items: [{ title: "still open", status: "pending" }],
      },
    });
    const result = runTransition("complete", path);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Acceptance evidence required|#3240|still open/);
    expect(existsSync(path)).toBe(true);
  });

  it("refused complete after mid-flight persist leaves no completionProvenance on active (#5106)", () => {
    root = makeRepo();
    writeFileSync(
      join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      JSON.stringify({
        plan: {
          title: "P",
          status: "running",
          policy: { deliveryBranch: "master", wipCap: 20 },
        },
      }),
      "utf8",
    );
    const path = join(root, "xbrief", "active", "midflight-provenance.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "code story",
        status: "running",
        references: [
          {
            uri: "https://github.com/deftai/directive/issues/5106",
            type: "x-xbrief/github-issue",
          },
        ],
        metadata: {
          kind: "story",
          swarm: { file_scope: ["packages/core/src/scope/transition.ts"] },
        },
        // Empty items + clauses force mid-flight persist before acceptance refuse.
        items: [],
        acceptance: {
          commands: [],
          none_stated: true,
          source_rung: "derived",
          ambiguity_attestation: "none_found",
          clauses: [
            {
              id: 1,
              text: "Fail-closed ordering for completionProvenance",
              artifact_path: null,
              ambiguous: false,
            },
          ],
        },
      },
    });
    const gitOk: GitRunner = (_cwd, args) => {
      const joined = args.join(" ");
      if (joined.includes("merge-base") && joined.includes("--is-ancestor")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined.includes("rev-parse") && joined.includes("origin/")) {
        return { code: 0, stdout: "deliverytipsha", stderr: "" };
      }
      if (joined.includes("symbolic-ref")) {
        return { code: 0, stdout: "origin/master", stderr: "" };
      }
      if (joined.includes("show-ref")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    };
    const result = runTransition("complete", path, new Date("2026-09-30T12:00:00.000Z"), {
      nonDeliveryDisposition: "accepted_not_delivered",
      runGit: gitOk,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Acceptance evidence required|#3240|clause\.1/);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(root, "xbrief", "completed", "midflight-provenance.xbrief.json"))).toBe(
      false,
    );
    const data = JSON.parse(readFileSync(path, "utf8")) as {
      plan: {
        status: string;
        metadata?: { completionProvenance?: unknown };
        items: Array<{ id?: string; status?: string }>;
      };
    };
    expect(data.plan.status).toBe("running");
    expect(data.plan.metadata).not.toHaveProperty("completionProvenance");
    expect(data.plan.items.some((item) => item.id === "clause.1")).toBe(true);
  });

  it("advances non-terminal own plan.items and stamps xBRIEFInfo.updated on complete (#2862)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "active", "mixed-items.xbrief.json");
    const staleEnvelope = "2026-01-01T00:00:00Z";
    writeFile(path, {
      xBRIEFInfo: { version: "0.8", updated: staleEnvelope },
      plan: {
        title: "mixed",
        status: "running",
        updated: staleEnvelope,
        items: [
          {
            id: "pending-item",
            title: "pending-item",
            status: "pending",
            ...aceEvidence("pending-item"),
          },
          {
            id: "proposed-item",
            title: "proposed-item",
            status: "proposed",
            ...aceEvidence("proposed-item"),
          },
          {
            id: "running-item",
            title: "running-item",
            status: "running",
            ...aceEvidence("running-item"),
          },
          {
            id: "cancelled-item",
            title: "cancelled-item",
            status: "cancelled",
            ...aceEvidence("cancelled-item"),
          },
          {
            id: "failed-item",
            title: "failed-item",
            status: "failed",
            ...aceEvidence("failed-item"),
          },
          {
            id: "already-completed",
            title: "already-completed",
            status: "completed",
            ...aceEvidence("already-completed"),
          },
          {
            id: "parent-with-sub",
            title: "parent-with-sub",
            status: "pending",
            ...aceEvidence("parent-with-sub"),
            subItems: [
              {
                id: "sub-pending",
                title: "sub-pending",
                status: "pending",
                ...aceEvidence("sub-pending"),
              },
              {
                id: "sub-cancelled",
                title: "sub-cancelled",
                status: "cancelled",
                ...aceEvidence("sub-cancelled"),
              },
            ],
          },
        ],
        edges: [{ from: "already-completed", to: "failed-item", type: "invalidates" }],
      },
    });
    const fixed = new Date("2026-07-27T15:30:00.000Z");
    const result = runTransition("complete", path, fixed);
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", "mixed-items.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      xBRIEFInfo: { updated: string };
      plan: {
        status: string;
        updated: string;
        items: Array<{
          title: string;
          status: string;
          subItems?: Array<{ title: string; status: string }>;
        }>;
      };
    };
    expect(data.plan.status).toBe("completed");
    expect(data.plan.updated).toBe("2026-07-27T15:30:00Z");
    expect(data.xBRIEFInfo.updated).toBe(data.plan.updated);
    expect(data.xBRIEFInfo.updated).not.toBe(staleEnvelope);
    const byTitle = Object.fromEntries(data.plan.items.map((i) => [i.title, i]));
    expect(byTitle["pending-item"].status).toBe("completed");
    expect(byTitle["proposed-item"].status).toBe("completed");
    expect(byTitle["running-item"].status).toBe("completed");
    expect(byTitle["cancelled-item"].status).toBe("cancelled");
    expect(byTitle["failed-item"].status).toBe("failed");
    expect(byTitle["already-completed"].status).toBe("completed");
    expect(byTitle["parent-with-sub"].status).toBe("completed");
    expect(byTitle["parent-with-sub"].subItems?.[0].status).toBe("completed");
    expect(byTitle["parent-with-sub"].subItems?.[1].status).toBe("cancelled");
  });

  it("stamps vBRIEFInfo.updated on terminal transition for v0.6 envelopes (#2862)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "active", "v06.xbrief.json");
    writeFile(path, {
      vBRIEFInfo: { version: "0.6", updated: "2026-01-01T00:00:00Z" },
      plan: {
        title: "v06",
        status: "running",
        items: [{ title: "a", status: "pending", ...aceEvidence("a") }],
      },
    });
    const fixed = new Date("2026-07-27T16:00:00.000Z");
    expect(runTransition("complete", path, fixed).ok).toBe(true);
    const dest = join(root, "xbrief", "completed", "v06.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      vBRIEFInfo: { updated: string };
      plan: { updated: string; items: Array<{ status: string }> };
    };
    expect(data.vBRIEFInfo.updated).toBe("2026-07-27T16:00:00Z");
    expect(data.vBRIEFInfo.updated).toBe(data.plan.updated);
    expect(data.plan.items[0].status).toBe("completed");
  });

  it("advances non-terminal own items on fail and cancel (#2862)", () => {
    root = makeRepo();
    const failPath = join(root, "xbrief", "active", "fail-items.xbrief.json");
    writeFile(failPath, {
      xBRIEFInfo: { version: "0.8", updated: "2026-01-01T00:00:00Z" },
      plan: {
        title: "fail",
        status: "running",
        items: [
          { title: "p", status: "pending" },
          { title: "c", status: "cancelled" },
        ],
      },
    });
    expect(runTransition("fail", failPath).ok).toBe(true);
    const failed = JSON.parse(
      readFileSync(join(root, "xbrief", "completed", "fail-items.xbrief.json"), "utf8"),
    ) as { plan: { status: string; items: Array<{ status: string }> } };
    expect(failed.plan.status).toBe("failed");
    expect(failed.plan.items[0].status).toBe("failed");
    expect(failed.plan.items[1].status).toBe("cancelled");

    const cancelPath = join(root, "xbrief", "active", "cancel-items.xbrief.json");
    writeFile(cancelPath, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "cancel",
        status: "running",
        items: [
          { title: "p", status: "proposed" },
          { title: "f", status: "failed" },
        ],
      },
    });
    expect(runTransition("cancel", cancelPath).ok).toBe(true);
    const cancelled = JSON.parse(
      readFileSync(join(root, "xbrief", "cancelled", "cancel-items.xbrief.json"), "utf8"),
    ) as {
      plan: {
        status: string;
        items: Array<{ status: string }>;
        metadata?: { lifecycleWrite?: { action: string } };
      };
    };
    expect(cancelled.plan.status).toBe("cancelled");
    expect(cancelled.plan.items[0].status).toBe("cancelled");
    expect(cancelled.plan.items[1].status).toBe("failed");
    expect(cancelled.plan.metadata?.lifecycleWrite?.action).toBe("cancel");
  });

  it("handles empty/nested items and skip-invalid item entries on complete (#2862)", () => {
    root = makeRepo();
    const fixed = new Date("2026-07-27T17:00:00.000Z");

    const emptyPath = join(root, "xbrief", "active", "empty-items.xbrief.json");
    writeFile(emptyPath, {
      xBRIEFInfo: { version: "0.8", updated: "2026-01-01T00:00:00Z" },
      plan: { title: "empty", status: "running", items: [] },
    });
    expect(runTransition("complete", emptyPath, fixed).ok).toBe(true);
    const emptyDest = join(root, "xbrief", "completed", "empty-items.xbrief.json");
    const emptyData = JSON.parse(readFileSync(emptyDest, "utf8")) as {
      xBRIEFInfo: { updated: string };
      plan: { updated: string; items: unknown[] };
    };
    expect(emptyData.xBRIEFInfo.updated).toBe(emptyData.plan.updated);
    expect(emptyData.plan.items).toEqual([]);

    const nestedPath = join(root, "xbrief", "active", "nested-items.xbrief.json");
    writeFile(nestedPath, {
      xBRIEFInfo: { version: "0.8", updated: "2026-01-01T00:00:00Z" },
      plan: {
        title: "nested",
        status: "running",
        items: [
          {
            title: "parent",
            status: "pending",
            ...aceEvidence("parent"),
            // Nested under items[] (not only subItems) advances recursively.
            items: [
              {
                title: "child-pending",
                status: "pending",
                ...aceEvidence("child-pending"),
              },
            ],
          },
          { title: "blocked-item", status: "blocked", ...aceEvidence("blocked-item") },
        ],
      },
    });
    expect(runTransition("complete", nestedPath, fixed).ok).toBe(true);
    const nested = JSON.parse(
      readFileSync(join(root, "xbrief", "completed", "nested-items.xbrief.json"), "utf8"),
    ) as {
      plan: {
        items: Array<{
          title: string;
          status: string;
          items?: Array<{ status: string }>;
        }>;
      };
    };
    expect(nested.plan.items[0].status).toBe("completed");
    expect(nested.plan.items[0].items?.[0].status).toBe("completed");
    expect(nested.plan.items[1].status).toBe("blocked");

    // Exercise skip branches for non-array items / non-object entries (write may fail closed).
    const nonArrayPath = join(root, "xbrief", "active", "non-array-items.xbrief.json");
    writeFile(nonArrayPath, {
      xBRIEFInfo: { version: "0.8" },
      plan: { title: "bad-items", status: "running", items: "not-an-array" },
    });
    expect(runTransition("complete", nonArrayPath, fixed).ok).toBe(false);

    const junkPath = join(root, "xbrief", "active", "junk-entries.xbrief.json");
    writeFile(junkPath, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "junk",
        status: "running",
        items: [null, "skip", ["arr"], { title: "ok", status: "pending", ...aceEvidence("ok") }],
      },
    });
    // Invalid array entries are skipped by the walker; non-object entries may still fail
    // brief persist validation — either missing-evidence (#3240) or schema rejection is non-zero.
    const junkResult = runTransition("complete", junkPath, fixed);
    expect(junkResult.ok).toBe(false);
    expect(junkResult.message.length).toBeGreaterThan(0);
  });

  it("does not leave non-terminal status in active/ during complete (#2578)", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running", "atomic-complete.xbrief.json");
    const result = runTransition("complete", file);
    expect(result.ok).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(root, "xbrief", "active", "atomic-complete.xbrief.json"))).toBe(false);
    const dest = join(root, "xbrief", "completed", "atomic-complete.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as { plan: { status: string } };
    expect(data.plan.status).toBe("completed");
  });

  it("fails active to completed with failed status", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("fail", file);
    expect(result.ok).toBe(true);
    expect(existsSync(file)).toBe(false);
    const dest = join(root, "xbrief", "completed", "2026-01-01-story.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: { status: string; metadata?: { lifecycleWrite?: { action: string } } };
    };
    expect(data.plan.status).toBe("failed");
    expect(data.plan.metadata?.lifecycleWrite?.action).toBe("fail");
    expect(data.plan.metadata).not.toHaveProperty("completionProvenance");
  });

  it("stamps a brief already in completed/ and surfaces deliveryDisposition (#3679 / #3041)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "completed", "husk.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: { title: "husk", status: "running", items: [] },
    });
    const result = runTransition("complete", path, new Date("2026-08-25T12:00:00.000Z"));
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/Restamped/);
    expect(result.message).toMatch(/deliveryDisposition=/);
    expect(existsSync(path)).toBe(true);
    const data = JSON.parse(readFileSync(path, "utf8")) as {
      plan: {
        status: string;
        metadata: {
          completedAt: string;
          lifecycleWrite: { action: string };
        };
      };
    };
    expect(data.plan.status).toBe("completed");
    expect(data.plan.metadata.completedAt).toMatch(/Z$/);
    expect(data.plan.metadata.lifecycleWrite.action).toBe("complete");
    expect(existsSync(join(root, "xbrief", "active", "husk.xbrief.json"))).toBe(false);
    expect(existsSync(join(root, "ROADMAP.md"))).toBe(false);
    expect(result.message).not.toMatch(/ROADMAP/);
  });

  it("restamp of already-completed does not create or modify ROADMAP.md (#4316)", () => {
    root = makeRepo();
    const sentinel = "sentinel-restamp-must-not-change\n";
    writeFileSync(join(root, "ROADMAP.md"), sentinel, "utf8");
    const path = join(root, "xbrief", "completed", "husk.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: { title: "husk", status: "running", items: [] },
    });
    const result = runTransition("complete", path, new Date("2026-08-25T12:00:00.000Z"));
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/Restamped/);
    expect(readFileSync(join(root, "ROADMAP.md"), "utf8")).toBe(sentinel);
    expect(result.message).not.toMatch(/ROADMAP/);
  });

  it("Prefer-A #5890 brief-only complete/restamp does not mutate CHANGELOG.md", () => {
    root = makeRepo();
    const sentinel = "sentinel-changelog-must-not-change\n";
    writeFileSync(join(root, "CHANGELOG.md"), sentinel, "utf8");

    const active = writeVbrief(root, "active", "running");
    const complete = runTransition("complete", active);
    expect(complete.ok).toBe(true);
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toBe(sentinel);
    expect(complete.message).not.toMatch(/CHANGELOG/);

    const completedPath = join(root, "xbrief", "completed", "2026-01-01-story.xbrief.json");
    const restamp = runTransition("complete", completedPath, new Date("2026-08-25T12:00:00.000Z"));
    expect(restamp.ok).toBe(true);
    expect(restamp.message).toMatch(/Restamped/);
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toBe(sentinel);
    expect(restamp.message).not.toMatch(/CHANGELOG/);
  });

  it("stale active complete path names completed sibling instead of File not found (#4881)", () => {
    root = makeRepo();
    const name = "2026-10-14-stale-active.xbrief.json";
    const completed = join(root, "xbrief", "completed", name);
    writeFile(completed, {
      xBRIEFInfo: { version: "0.8" },
      plan: { title: "stale", status: "completed", items: [] },
    });
    const staleActive = join(root, "xbrief", "active", name);
    expect(existsSync(staleActive)).toBe(false);
    const result = runTransition("complete", staleActive);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Already completed/);
    expect(result.message).toContain(completed);
    expect(result.message).toMatch(/#3679|restamp/);
    expect(result.message).not.toMatch(/File not found/);
    expect(existsSync(completed)).toBe(true);
  });

  it("wrong guessed completed basename stays File not found (#4881)", () => {
    root = makeRepo();
    writeFile(join(root, "xbrief", "completed", "2026-10-14-real.xbrief.json"), {
      xBRIEFInfo: { version: "0.8" },
      plan: { title: "real", status: "completed", items: [] },
    });
    const wrong = join(root, "xbrief", "active", "2026-10-14-guessed-wrong.xbrief.json");
    const result = runTransition("complete", wrong);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/File not found/);
    expect(result.message).not.toMatch(/Already completed|Already cancelled/);
  });

  it("cancelled sibling on missing complete path reports already-cancelled (#4881)", () => {
    root = makeRepo();
    const name = "2026-10-14-cancelled-sibling.xbrief.json";
    const cancelled = join(root, "xbrief", "cancelled", name);
    writeFile(cancelled, {
      xBRIEFInfo: { version: "0.8" },
      plan: { title: "cancelled", status: "cancelled", items: [] },
    });
    const staleActive = join(root, "xbrief", "active", name);
    const result = runTransition("complete", staleActive);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Already cancelled/);
    expect(result.message).toContain(cancelled);
    expect(result.message).not.toMatch(/File not found|Already completed/);
  });

  it("non-complete missing path stays File not found even with completed sibling (#4881)", () => {
    root = makeRepo();
    const name = "2026-10-14-promote-miss.xbrief.json";
    writeFile(join(root, "xbrief", "completed", name), {
      xBRIEFInfo: { version: "0.8" },
      plan: { title: "done", status: "completed", items: [] },
    });
    const missingProposed = join(root, "xbrief", "proposed", name);
    const result = runTransition("promote", missingProposed);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/File not found/);
    expect(result.message).not.toMatch(/Already completed|Already cancelled/);
  });

  it("complete missing path outside lifecycle folder stays File not found (#4881)", () => {
    root = makeRepo();
    const outside = join(root, "not-lifecycle", "ghost.xbrief.json");
    mkdirSync(dirname(outside), { recursive: true });
    const result = runTransition("complete", outside);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/File not found/);
    expect(result.message).not.toMatch(/Already completed|Already cancelled/);
  });

  it("complete missing non-artifact basename under lifecycle stays File not found (#4881)", () => {
    root = makeRepo();
    writeFile(join(root, "xbrief", "completed", "notes.txt"), {
      xBRIEFInfo: { version: "0.8" },
      plan: { title: "notes", status: "completed", items: [] },
    });
    const missing = join(root, "xbrief", "active", "notes.txt");
    const result = runTransition("complete", missing);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/File not found/);
    expect(result.message).not.toMatch(/Already completed|Already cancelled/);
  });

  it("normalizes item status complete to completed on complete (#4284)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "active", "alias-complete.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "alias-complete",
        status: "running",
        items: [
          { title: "alias-item", status: "complete", ...aceEvidence("alias-item") },
          {
            title: "parent",
            status: "complete",
            ...aceEvidence("parent"),
            subItems: [
              { title: "nested-alias", status: "complete", ...aceEvidence("nested-alias") },
            ],
          },
        ],
      },
    });
    const illegal = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(validateVbriefSchema(illegal, path).some((e) => e.includes("invalid status"))).toBe(
      true,
    );
    const result = runTransition("complete", path);
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", "alias-complete.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as Record<string, unknown> & {
      plan: {
        status: string;
        items: Array<{
          title: string;
          status: string;
          subItems?: Array<{ title: string; status: string }>;
        }>;
      };
    };
    expect(data.plan.status).toBe("completed");
    expect(data.plan.items.every((i) => i.status === "completed")).toBe(true);
    expect(data.plan.items[1]?.subItems?.[0].status).toBe("completed");
    expect(validateVbriefSchema(data, dest)).toEqual([]);
  });

  it("normalizes item status complete on restamp in completed/ (#4284)", () => {
    root = makeRepo();
    const path = join(root, "xbrief", "completed", "husk-alias.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "husk-alias",
        status: "running",
        items: [{ title: "alias-item", status: "complete" }],
      },
    });
    const result = runTransition("complete", path);
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/Restamped/);
    const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> & {
      plan: { status: string; items: Array<{ status: string }> };
    };
    expect(data.plan.status).toBe("completed");
    expect(data.plan.items[0].status).toBe("completed");
    expect(validateVbriefSchema(data, path)).toEqual([]);
  });

  it("still refuses complete from pending/", () => {
    root = makeRepo();
    const file = writeVbrief(root, "pending", "pending");
    const result = runTransition("complete", file);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/requires file in active\//);
    expect(existsSync(file)).toBe(true);
  });

  it("blocks and unblocks in place", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running");
    expect(runTransition("block", file).ok).toBe(true);
    expect(runTransition("unblock", file).ok).toBe(true);
  });

  it("rejects invalid transition", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("promote", file);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Invalid transition");
  });

  it("rejects activate from proposed with promote then activate and does not auto-promote (#4412)", () => {
    root = makeRepo();
    const file = writeVbrief(root, "proposed", "proposed");
    const result = runTransition("activate", file);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Invalid transition");
    expect(result.message).toContain(
      "deft scope:promote -- xbrief/proposed/2026-01-01-story.xbrief.json",
    );
    expect(result.message).toContain(
      "deft scope:activate -- xbrief/pending/2026-01-01-story.xbrief.json",
    );
    expect(result.message).toContain("auto-promote from proposed/ is refused");
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(root, "xbrief", "pending", "2026-01-01-story.xbrief.json"))).toBe(false);
  });

  it("does not hint cancel-then-restore when restore is asked of active/ (#4412)", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("restore", file);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Invalid transition");
    expect(result.message).not.toContain("scope:cancel");
    expect(existsSync(file)).toBe(true);
  });

  it("rejects move when destination already exists (#2578)", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running", "2026-01-01-dup.xbrief.json");
    writeVbrief(root, "completed", "completed", "2026-01-01-dup.xbrief.json");
    const result = runTransition("complete", file);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Target already exists");
    expect(existsSync(file)).toBe(true);
  });

  it("surfaces source → intended dest when promote validation refuses before unlink (#5391)", () => {
    root = makeRepo();
    const name = "2026-01-01-effort-bad.xbrief.json";
    const source = join(root, "xbrief", "proposed", name);
    const intended = join(root, "xbrief", "pending", name);
    writeFile(source, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "T",
        status: "proposed",
        items: [{ id: "t1", title: "Task", status: "pending", effort: "XXL" }],
        acceptance: derivedStamp(),
      },
    });
    const result = runTransition("promote", source);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("invalid effort");
    expect(result.message).toContain("source still at");
    expect(result.message).toContain(source);
    expect(result.message).toContain(intended);
    expect(existsSync(source)).toBe(true);
    expect(existsSync(intended)).toBe(false);
  });

  it("detects lifecycle folder", () => {
    expect(detectLifecycleFolder("/tmp/xbrief/pending/foo.xbrief.json")).toBe("pending");
    expect(detectLifecycleFolder("/tmp/other/foo.xbrief.json")).toBeNull();
  });

  it("rejects persist when post-mutation brief would be folder/status invalid (#2131)", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running", "invalid-persist.xbrief.json");
    const readResult = readBriefForMutation(file);
    expect(readResult.ok).toBe(true);
    if (!readResult.ok) {
      return;
    }
    const data = readResult.data;
    const plan = data.plan as Record<string, unknown>;
    plan.status = "pending";
    plan.updated = "2026-06-01T12:00:00Z";
    const before = readFileSync(file, "utf8");
    const writeResult = atomicWriteBrief(file, data, join(root, "xbrief"));
    expect(writeResult.ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("scope lifecycle projection containment (#2447)", () => {
  let root = "";
  let escapeDir = "";

  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
      root = "";
    }
    if (escapeDir.length > 0) {
      rmSync(escapeDir, { recursive: true, force: true });
      escapeDir = "";
    }
  });

  itSymlink(
    "refuses promote when the destination lifecycle folder is a symlink outside the project",
    () => {
      root = mkdtempSync(join(tmpdir(), "scope-symlink-dest-"));
      escapeDir = mkdtempSync(join(tmpdir(), "scope-symlink-escape-"));
      mkdirSync(join(root, "xbrief", "proposed"), { recursive: true });
      const escapePending = join(escapeDir, "pending");
      mkdirSync(escapePending, { recursive: true });
      symlinkSync(escapePending, join(root, "xbrief", "pending"));

      const file = writeVbrief(root, "proposed", "proposed");
      const result = runTransition("promote", file);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("projection write refused");
      expect(existsSync(file)).toBe(true);
      expect(existsSync(join(escapeDir, "2026-01-01-story.xbrief.json"))).toBe(false);
      const unchanged = JSON.parse(readFileSync(file, "utf8")) as { plan: { status: string } };
      expect(unchanged.plan.status).toBe("proposed");
    },
  );

  itSymlink(
    "refuses complete when the destination lifecycle folder is a symlink outside the project",
    () => {
      root = mkdtempSync(join(tmpdir(), "scope-symlink-complete-"));
      escapeDir = mkdtempSync(join(tmpdir(), "scope-symlink-complete-escape-"));
      mkdirSync(join(root, "xbrief", "active"), { recursive: true });
      const escapeCompleted = join(escapeDir, "completed");
      mkdirSync(escapeCompleted, { recursive: true });
      symlinkSync(escapeCompleted, join(root, "xbrief", "completed"));

      const file = writeVbrief(root, "active", "running", "complete-2026-01-01-story.xbrief.json");
      const result = runTransition("complete", file);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("projection write refused");
      expect(existsSync(file)).toBe(true);
      expect(existsSync(join(escapeDir, "complete-2026-01-01-story.xbrief.json"))).toBe(false);
      const unchanged = JSON.parse(readFileSync(file, "utf8")) as { plan: { status: string } };
      expect(unchanged.plan.status).toBe("running");
    },
  );
});

/**
 * Criterion 7 of #3933: canonical scope:activate envelope behaviour is
 * unchanged by the companion-alias fix. runTransition is the executable
 * scope:activate reaches (tasks/scope.yml -> scope-lifecycle -> scope/main.ts);
 * it never loads vbrief-activate/activate.ts.
 */
describe("runTransition activate envelope policy (#3933 criterion 7)", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const dir of roots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function repo(): string {
    const dir = makeRepo();
    roots.push(dir);
    return dir;
  }

  it("stamps an existing xBRIEFInfo@0.8 and adds no legacy key", () => {
    const root = repo();
    const src = join(root, "xbrief", "pending", "2026-01-01-story.xbrief.json");
    writeFile(src, {
      xBRIEFInfo: { version: "0.8", updated: "2026-04-30T00:00:00Z" },
      plan: { title: "T", status: "pending", items: [], acceptance: derivedStamp() },
    });

    const result = runTransition("activate", src, new Date("2026-06-19T12:00:00.000Z"));
    expect(result.ok).toBe(true);

    const dest = join(root, "xbrief", "active", "2026-01-01-story.xbrief.json");
    const payload = JSON.parse(readFileSync(dest, "utf8")) as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(["xBRIEFInfo", "plan"]);
    expect((payload.xBRIEFInfo as { updated: string }).updated).toBe("2026-06-19T12:00:00Z");
    expect(validateVbriefSchema(payload, dest)).toEqual([]);
  });

  it("stamps an existing vBRIEFInfo@0.6 in place", () => {
    const root = repo();
    const src = join(root, "xbrief", "pending", "2026-01-01-story.xbrief.json");
    writeFile(src, {
      vBRIEFInfo: { version: "0.6", updated: "2026-04-30T00:00:00Z" },
      plan: { title: "T", status: "pending", items: [], acceptance: derivedStamp() },
    });

    const result = runTransition("activate", src, new Date("2026-06-19T12:00:00.000Z"));
    expect(result.ok).toBe(true);

    const dest = join(root, "xbrief", "active", "2026-01-01-story.xbrief.json");
    const payload = JSON.parse(readFileSync(dest, "utf8")) as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(["vBRIEFInfo", "plan"]);
    expect(payload.vBRIEFInfo).toEqual({ version: "0.6", updated: "2026-06-19T12:00:00Z" });
  });

  it("refuses a brief carrying neither envelope by name, before the move", () => {
    const root = repo();
    const src = join(root, "xbrief", "pending", "2026-01-01-story.xbrief.json");
    writeFile(src, {
      plan: { title: "T", status: "pending", items: [], acceptance: derivedStamp() },
    });

    const result = runTransition("activate", src, new Date("2026-06-19T12:00:00.000Z"));
    expect(result.ok).toBe(false);
    expect(result.message).toContain("missing required top-level key 'vBRIEFInfo' or 'xBRIEFInfo'");
    expect(existsSync(src)).toBe(true);
    expect(existsSync(join(root, "xbrief", "active", "2026-01-01-story.xbrief.json"))).toBe(false);
  });

  it("repairs a unique ingest-owner plan.id on promote (#4119)", () => {
    const root = repo();
    const path = join(root, "xbrief", "proposed", "2026-01-01-missing-id.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8", description: "Scope xBRIEF ingested from GitHub issue #9" },
      plan: {
        title: "T",
        status: "proposed",
        narratives: { Origin: "Ingested from https://github.com/o/r/issues/9" },
        acceptance: derivedStamp(),
        items: [],
      },
    });
    const result = runTransition("promote", path);
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "pending", "2026-01-01-missing-id.xbrief.json");
    const data = JSON.parse(readFileSync(dest, "utf8")) as { plan: { id: string } };
    expect(data.plan.id).toBe("github.issue.fallback.o.r.9");
  });

  it("refuses promote of blank malformed conflicting and duplicate plan.id (#4119)", () => {
    const root = repo();
    const blank = join(root, "xbrief", "proposed", "2026-01-01-blank.xbrief.json");
    writeFile(blank, {
      xBRIEFInfo: { version: "0.8", description: "Scope xBRIEF ingested from GitHub issue #1" },
      plan: {
        id: "  ",
        title: "T",
        status: "proposed",
        narratives: { Origin: "Ingested from https://github.com/o/r/issues/1" },
        acceptance: derivedStamp(),
        items: [],
      },
    });
    expect(runTransition("promote", blank).ok).toBe(false);

    const malformed = join(root, "xbrief", "proposed", "2026-01-01-bad.xbrief.json");
    writeFile(malformed, {
      xBRIEFInfo: { version: "0.8", description: "Scope xBRIEF ingested from GitHub issue #2" },
      plan: {
        id: "not/valid",
        title: "T",
        status: "proposed",
        narratives: { Origin: "Ingested from https://github.com/o/r/issues/2" },
        acceptance: derivedStamp(),
        items: [],
      },
    });
    expect(runTransition("promote", malformed).ok).toBe(false);

    const occupant = join(root, "xbrief", "completed", "2026-01-01-occ.xbrief.json");
    writeFile(occupant, {
      xBRIEFInfo: { version: "0.8" },
      plan: { id: "github.issue.1", title: "Occ", status: "completed", items: [] },
    });
    const dup = join(root, "xbrief", "proposed", "2026-01-01-dup.xbrief.json");
    writeFile(dup, {
      xBRIEFInfo: { version: "0.8", description: "Scope xBRIEF ingested from GitHub issue #3" },
      plan: {
        id: "github.issue.1",
        title: "T",
        status: "proposed",
        narratives: { Origin: "Ingested from https://github.com/o/r/issues/3" },
        acceptance: derivedStamp(),
        items: [],
      },
    });
    expect(runTransition("promote", dup).ok).toBe(false);

    const conflict = join(root, "xbrief", "proposed", "2026-01-01-conflict.xbrief.json");
    writeFile(conflict, {
      xBRIEFInfo: { version: "0.8", description: "Scope xBRIEF ingested from GitHub issue #4" },
      plan: {
        id: "github.issue.4",
        title: "T",
        status: "proposed",
        narratives: { Origin: "Ingested from https://github.com/o/r/issues/4" },
        acceptance: derivedStamp(),
        items: [],
        metadata: { "x-directive/plan-id": { id: "github.issue.99" } },
      },
    });
    expect(runTransition("promote", conflict).ok).toBe(false);
  });

  it("promotes an ingest owner with a unique plan.id and leaves child slugs alone (#4119)", () => {
    const root = repo();
    const owner = join(root, "xbrief", "proposed", "2026-01-01-owner.xbrief.json");
    writeFile(owner, {
      xBRIEFInfo: { version: "0.8", description: "Scope xBRIEF ingested from GitHub issue #5" },
      plan: {
        id: "github.issue.5",
        title: "T",
        status: "proposed",
        narratives: { Origin: "Ingested from https://github.com/o/r/issues/5" },
        acceptance: derivedStamp(),
        items: [],
      },
    });
    expect(runTransition("promote", owner).ok).toBe(true);

    const child = join(root, "xbrief", "proposed", "2026-01-01-child.xbrief.json");
    writeFile(child, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        id: "635-child-slug",
        title: "Child",
        status: "proposed",
        references: [{ type: "x-xbrief/github-issue", uri: "https://github.com/o/r/issues/635" }],
        acceptance: derivedStamp(),
        items: [],
      },
    });
    expect(runTransition("promote", child).ok).toBe(true);
  });
});

describe("runTransition complete persist-path merge stamp (#5120)", () => {
  let root = "";
  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
      root = "";
    }
  });

  function gitOk(): GitRunner {
    return (_cwd, args) => {
      const joined = args.join(" ");
      if (joined.includes("merge-base") && joined.includes("--is-ancestor")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined.includes("rev-parse") && joined.includes("origin/")) {
        return { code: 0, stdout: "abcdef1", stderr: "" };
      }
      if (joined.includes("symbolic-ref")) {
        return { code: 0, stdout: "origin/master", stderr: "" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    };
  }

  function writeProjectDefinition(dir: string): void {
    writeFileSync(
      join(dir, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      JSON.stringify({
        plan: {
          title: "P",
          status: "running",
          policy: { deliveryBranch: "master", wipCap: 20 },
        },
      }),
      "utf8",
    );
  }

  function mergeItem(): Record<string, unknown> {
    return {
      id: "clause.1",
      title: "Merge tip ancestry",
      status: "pending",
      "x-directive/requires": "merge",
    };
  }

  function deliveryIdentity(opts?: {
    prNumber?: number;
    issueNumber?: number;
    mergeCommitSha?: string;
  }) {
    const prNumber = opts?.prNumber ?? 5120;
    const issueNumber = opts?.issueNumber ?? 5120;
    const mergeCommitSha = opts?.mergeCommitSha ?? "abcdef1";
    return {
      fetchPrPayload: (n: number, repo: string) => {
        if (n !== prNumber || repo !== "deftai/directive") return null;
        return {
          merged_at: "2026-09-30T11:00:00Z",
          merge_commit_sha: mergeCommitSha,
          base: { ref: "master" },
          head: { sha: "head5120" },
          // #5710: a merge-time closing keyword (no edit history) proves association.
          body: `Closes #${issueNumber}`,
        };
      },
      fetchClosingIssueIds: (n: number, repo: string) => {
        if (n !== prNumber || repo !== "deftai/directive") return null;
        return [{ repository: "deftai/directive", issueNumber }];
      },
      mergeTimeForge: staticMergeTimeForge(),
    };
  }

  function deliveryOpts() {
    return {
      runGit: withCheckoutMergeTree(gitOk(), "abcdef1"),
      ...deliveryIdentity(),
      deliveryEvidence: {
        repository: "deftai/directive",
        prNumber: 5120,
        prBase: "master",
        mergeCommit: "abcdef1",
        mergedAt: "2026-09-30T11:00:00Z",
        deliveryBranch: "master",
      },
    } as const;
  }

  /** #7432: a token clause bound to src/product.txt, walked at the merge commit. */
  function completeAtMergeTree(opts: {
    readonly checkoutBody: string;
    readonly mergeBody: string | null;
    readonly lane?: string;
  }) {
    root = makeRepo();
    writeProjectDefinition(root);
    const path = join(root, "xbrief", "active", "merge-tree.xbrief.json");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "product.txt"), opts.checkoutBody, "utf8");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "merge-tree",
        status: "running",
        references: [
          { uri: "https://github.com/deftai/directive/issues/5120", type: "x-xbrief/github-issue" },
        ],
        items: [mergeItem()],
        acceptance: {
          commands: [],
          none_stated: true,
          source_rung: "derived",
          ambiguity_attestation: "none_found",
          clauses: [
            {
              id: 1,
              text: 'src/product.txt contains "alpha"',
              artifact_path: "src/product.txt",
              ambiguous: false,
            },
          ],
        },
        metadata: {
          swarm: { file_scope: ["src/product.txt"], verify_commands: ["task check"] },
        },
      },
    });
    const treeReads: string[] = [];
    const inner = gitOk();
    const runGit: GitRunner = (cwd, args) => {
      const rest = args.filter((arg) => !arg.startsWith("--no-") && arg !== "-z");
      if (rest[0] === "ls-tree" || rest[0] === "show") {
        const rev = rest[0] === "ls-tree" ? (rest[1] ?? "") : (rest[1] ?? "").split(":")[0];
        treeReads.push(String(rev));
        if (rev !== "abcdef1") {
          return { code: 128, stdout: "", stderr: "fatal: bad object" };
        }
        if (opts.mergeBody === null) {
          return { code: 128, stdout: "", stderr: "fatal: bad object" };
        }
        return rest[0] === "ls-tree"
          ? { code: 0, stdout: "100644 blob 1111111\tsrc/product.txt\0", stderr: "" }
          : { code: 0, stdout: opts.mergeBody, stderr: "" };
      }
      return inner(cwd, args);
    };
    const result = runTransition("complete", path, new Date("2026-09-30T12:00:00.000Z"), {
      ...deliveryOpts(),
      runGit,
      assumeEvidenceValidated: true,
      acceptanceRunner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      ...(opts.lane === undefined ? {} : { smallChangeLane: { deliveredCommit: opts.lane } }),
    });
    return { result, treeReads };
  }

  it("passes a token clause from the merge commit when the checkout moved the token (#7432)", () => {
    const { result, treeReads } = completeAtMergeTree({
      checkoutBody: "moved elsewhere\n",
      mergeBody: 'const a = "alpha";\n',
    });
    expect(result.ok, result.message).toBe(true);
    expect(treeReads.length).toBeGreaterThan(0);
  });

  it("refuses a token clause the merge commit lacks even when the checkout has it (#7432)", () => {
    const { result } = completeAtMergeTree({
      checkoutBody: 'const a = "alpha";\n',
      mergeBody: "nothing here\n",
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("alpha");
    expect(result.message).toContain("[read from merge abcdef1]");
  });

  it("fails closed with a fetch remedy when the merge commit is unreadable (#7432)", () => {
    const { result } = completeAtMergeTree({
      checkoutBody: 'const a = "alpha";\n',
      mergeBody: null,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("git fetch origin");
  });

  it("never selects the tree from smallChangeLane.deliveredCommit (#7432)", () => {
    const { result, treeReads } = completeAtMergeTree({
      checkoutBody: "moved elsewhere\n",
      mergeBody: 'const a = "alpha";\n',
      lane: "deadbee",
    });
    expect(result.ok, result.message).toBe(true);
    expect(new Set(treeReads)).toEqual(new Set(["abcdef1"]));
  });

  it("session marker: a delivered completion records the proven identity and brief hash (#7596)", () => {
    const prev = process.env.DEFT_SESSION_ID;
    process.env.DEFT_SESSION_ID = "sess-7596";
    try {
      const { result } = completeAtMergeTree({
        checkoutBody: 'const a = "alpha";\n',
        mergeBody: 'const a = "alpha";\n',
      });
      expect(result.ok, result.message).toBe(true);
      const dest = join(root, "xbrief", "completed", "merge-tree.xbrief.json");
      const marker = JSON.parse(
        readFileSync(join(root, ".deft", "cache", "last-completed.json"), "utf8"),
      ) as { sessionId: string; delivery?: Record<string, unknown> };
      expect(marker.sessionId).toBe("sess-7596");
      expect(marker.delivery).toEqual({
        mergeCommit: "abcdef1",
        repository: "deftai/directive",
        prNumber: 5120,
        deliveryBranch: "master",
        briefSha256: createHash("sha256").update(readFileSync(dest)).digest("hex"),
      });
    } finally {
      if (prev === undefined) {
        delete process.env.DEFT_SESSION_ID;
      } else {
        process.env.DEFT_SESSION_ID = prev;
      }
    }
  });

  it("session marker: a non-delivered completion records no delivery fields (#7596)", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running");
    const prev = process.env.DEFT_SESSION_ID;
    process.env.DEFT_SESSION_ID = "sess-7596";
    try {
      const result = runTransition("complete", file);
      expect(result.ok, result.message).toBe(true);
      const marker = JSON.parse(
        readFileSync(join(root, ".deft", "cache", "last-completed.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(marker.sessionId).toBe("sess-7596");
      expect(Object.keys(marker)).not.toContain("delivery");
    } finally {
      if (prev === undefined) {
        delete process.env.DEFT_SESSION_ID;
      } else {
        process.env.DEFT_SESSION_ID = prev;
      }
    }
  });

  it("writes merge evidence onto the completed destination brief", () => {
    root = makeRepo();
    writeProjectDefinition(root);
    const path = join(root, "xbrief", "active", "merge-stamp.xbrief.json");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "product.txt"), "v1\n", "utf8");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "merge-stamp",
        status: "running",
        references: [
          {
            uri: "https://github.com/deftai/directive/issues/5120",
            type: "x-xbrief/github-issue",
          },
        ],
        items: [mergeItem()],
        acceptance: {
          commands: [],
          none_stated: true,
          source_rung: "derived",
          ambiguity_attestation: "none_found",
          clauses: [
            {
              id: 1,
              text: "Merge tip ancestry",
              artifact_path: "src/product.txt",
              ambiguous: false,
            },
          ],
        },
        metadata: {
          swarm: {
            file_scope: ["src/product.txt"],
            verify_commands: ["task check"],
          },
        },
      },
    });
    const now = new Date("2026-09-30T12:00:00.000Z");
    const result = runTransition("complete", path, now, {
      ...deliveryOpts(),
      assumeEvidenceValidated: true,
      acceptanceRunner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
    });
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", "merge-stamp.xbrief.json");
    expect(existsSync(path)).toBe(false);
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: { items: Array<Record<string, unknown>> };
    };
    expect(data.plan.items[0]?.["x-directive/evidence"]).toMatchObject({
      kind: "merge",
      pointer: "abcdef1",
      recorded_by: "scope:complete",
    });
    expect(
      (data.plan as { metadata?: { completionProvenance?: unknown } }).metadata
        ?.completionProvenance,
    ).toMatchObject({
      mergeCommit: "abcdef1",
      prNumber: 5120,
      deliveryBranch: "master",
    });
  });

  it("persists the merge stamp on the active brief when later acceptance refuses", () => {
    root = makeRepo();
    writeProjectDefinition(root);
    const path = join(root, "xbrief", "active", "merge-then-refuse.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "merge-then-refuse",
        status: "running",
        references: [
          {
            uri: "https://github.com/deftai/directive/issues/5120",
            type: "x-xbrief/github-issue",
          },
        ],
        items: [mergeItem(), { id: "clause.2", title: "still open", status: "pending" }],
        acceptance: {
          clauses: [
            { id: 1, text: "Merge tip ancestry", artifact_path: null, ambiguous: false },
            { id: 2, text: "still open", artifact_path: null, ambiguous: false },
          ],
        },
      },
    });
    const now = new Date("2026-09-30T12:00:00.000Z");
    const result = runTransition("complete", path, now, deliveryOpts());
    expect(result.ok).toBe(false);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(root, "xbrief", "completed", "merge-then-refuse.xbrief.json"))).toBe(
      false,
    );
    const data = JSON.parse(readFileSync(path, "utf8")) as {
      plan: { items: Array<Record<string, unknown>> };
    };
    expect(data.plan.items[0]?.["x-directive/evidence"]).toMatchObject({
      kind: "merge",
      pointer: "abcdef1",
    });
    // #5403: completion provenance admits undeclared non-strict items on the persist path.
    expect(data.plan.items[1]?.["x-directive/evidence"]).toMatchObject({
      kind: "merge",
      pointer: "abcdef1",
    });
  });

  it("reuses delivery ancestry so a second fetch failure still stamps", () => {
    root = makeRepo();
    writeProjectDefinition(root);
    const path = join(root, "xbrief", "active", "merge-reuse-ancestry.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "merge-reuse-ancestry",
        status: "running",
        references: [
          {
            uri: "https://github.com/deftai/directive/issues/5120",
            type: "x-xbrief/github-issue",
          },
        ],
        items: [mergeItem(), { id: "clause.2", title: "still open", status: "pending" }],
        acceptance: {
          clauses: [
            { id: 1, text: "Merge tip ancestry", artifact_path: null, ambiguous: false },
            { id: 2, text: "still open", artifact_path: null, ambiguous: false },
          ],
        },
      },
    });
    let fetchCount = 0;
    const runGit: GitRunner = (_cwd, args) => {
      const joined = args.join(" ");
      if (args[0] === "fetch") {
        fetchCount += 1;
        if (fetchCount > 1) {
          return { code: 1, stdout: "", stderr: "second fetch boom" };
        }
        return { code: 0, stdout: "ok", stderr: "" };
      }
      if (joined.includes("merge-base") && joined.includes("--is-ancestor")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined.includes("rev-parse") && joined.includes("origin/")) {
        return { code: 0, stdout: "abcdef1", stderr: "" };
      }
      if (joined.includes("symbolic-ref")) {
        return { code: 0, stdout: "origin/master", stderr: "" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    };
    const now = new Date("2026-09-30T12:00:00.000Z");
    const result = runTransition("complete", path, now, {
      runGit: withCheckoutMergeTree(runGit, "abcdef1"),
      ...deliveryIdentity(),
      deliveryEvidence: {
        repository: "deftai/directive",
        prNumber: 5120,
        prBase: "master",
        mergeCommit: "abcdef1",
        mergedAt: "2026-09-30T11:00:00Z",
        deliveryBranch: "master",
      },
    });
    expect(result.ok).toBe(false);
    expect(fetchCount).toBe(1);
    const data = JSON.parse(readFileSync(path, "utf8")) as {
      plan: { items: Array<Record<string, unknown>> };
    };
    expect(data.plan.items[0]?.["x-directive/evidence"]).toMatchObject({
      kind: "merge",
      pointer: "abcdef1",
    });
  });

  it("does not fetch when delivery evidence was already validated", () => {
    root = makeRepo();
    writeProjectDefinition(root);
    const path = join(root, "xbrief", "active", "merge-prevalidated.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "merge-prevalidated",
        status: "running",
        references: [
          {
            uri: "https://github.com/deftai/directive/issues/5120",
            type: "x-xbrief/github-issue",
          },
        ],
        items: [mergeItem(), { id: "clause.2", title: "still open", status: "pending" }],
        acceptance: {
          clauses: [
            { id: 1, text: "Merge tip ancestry", artifact_path: null, ambiguous: false },
            { id: 2, text: "still open", artifact_path: null, ambiguous: false },
          ],
        },
      },
    });
    let fetchCount = 0;
    const runGit: GitRunner = (_cwd, args) => {
      if (args[0] === "fetch") {
        fetchCount += 1;
        return { code: 1, stdout: "", stderr: "must not fetch" };
      }
      if (args.join(" ").includes("symbolic-ref")) {
        return { code: 0, stdout: "origin/master", stderr: "" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    };
    const now = new Date("2026-09-30T12:00:00.000Z");
    const result = runTransition("complete", path, now, {
      runGit,
      ...deliveryIdentity(),
      assumeEvidenceValidated: true,
      deliveryEvidence: {
        repository: "deftai/directive",
        prNumber: 5120,
        prBase: "master",
        mergeCommit: "abcdef1",
        mergedAt: "2026-09-30T11:00:00Z",
        deliveryBranch: "master",
      },
    });
    expect(result.ok).toBe(false);
    expect(fetchCount).toBe(0);
    const data = JSON.parse(readFileSync(path, "utf8")) as {
      plan: { items: Array<Record<string, unknown>> };
    };
    expect(data.plan.items[0]?.["x-directive/evidence"]).toMatchObject({
      kind: "merge",
      pointer: "abcdef1",
    });
  });

  it("historical ship-closeout lands clause-less empty-commands active in completed/ (#5403)", () => {
    root = makeRepo();
    writeProjectDefinition(root);
    const path = join(root, "xbrief", "active", "historical-ship.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "historical-ship",
        status: "running",
        references: [
          {
            uri: "https://github.com/deftai/directive/issues/5120",
            type: "x-xbrief/github-issue",
          },
        ],
        items: [],
        acceptance: {
          commands: [],
          none_stated: false,
          source_rung: "project_floor",
        },
        metadata: {
          swarm: {
            file_scope: ["CHANGELOG.md"],
            verify_commands: [],
          },
        },
      },
    });
    const now = new Date("2026-10-06T12:00:00.000Z");
    const result = runTransition("complete", path, now, {
      ...deliveryOpts(),
      assumeEvidenceValidated: true,
    });
    expect(result.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", "historical-ship.xbrief.json");
    expect(existsSync(path)).toBe(false);
    expect(existsSync(dest)).toBe(true);
    const data = JSON.parse(readFileSync(dest, "utf8")) as {
      plan: {
        status: string;
        acceptance: { none_stated?: boolean; commands?: unknown[] };
        metadata?: { completionProvenance?: { mergeCommit?: string } };
      };
    };
    expect(data.plan.status).toBe("completed");
    expect(data.plan.acceptance.none_stated).toBe(true);
    expect(data.plan.metadata?.completionProvenance?.mergeCommit).toBe("abcdef1");
  });

  it("historical ship-closeout refuses absent ancestry without moving the brief (#5403)", () => {
    root = makeRepo();
    writeProjectDefinition(root);
    const path = join(root, "xbrief", "active", "historical-refuse.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "historical-refuse",
        status: "running",
        references: [
          {
            uri: "https://github.com/deftai/directive/issues/5120",
            type: "x-xbrief/github-issue",
          },
        ],
        items: [],
        acceptance: { commands: [], none_stated: false },
      },
    });
    const runGit: GitRunner = (_cwd, args) => {
      const joined = args.join(" ");
      if (joined.includes("merge-base") && joined.includes("--is-ancestor")) {
        return { code: 1, stdout: "", stderr: "not ancestor" };
      }
      if (joined.includes("rev-parse") && joined.includes("origin/")) {
        return { code: 0, stdout: "tipsha", stderr: "" };
      }
      if (joined.includes("symbolic-ref")) {
        return { code: 0, stdout: "origin/master", stderr: "" };
      }
      if (args[0] === "fetch") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    };
    const result = runTransition("complete", path, new Date("2026-10-06T12:00:00.000Z"), {
      runGit,
      ...deliveryIdentity(),
      deliveryEvidence: {
        repository: "deftai/directive",
        prNumber: 5120,
        prBase: "master",
        mergeCommit: "abcdef1",
        mergedAt: "2026-10-06T11:00:00Z",
        deliveryBranch: "master",
      },
    });
    expect(result.ok).toBe(false);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(root, "xbrief", "completed", "historical-refuse.xbrief.json"))).toBe(
      false,
    );
  });
});

describe("scope dest exclusive-create and owned unlink (#3908)", () => {
  let root = "";
  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
      root = "";
    }
  });

  it("second exclusive dest publish refuses EXISTS and keeps first dest bytes", () => {
    root = makeRepo();
    const destPath = join(root, "xbrief", "completed", "dup.xbrief.json");
    const first = publishScopeDestExclusive({
      destPath,
      formatted: "first-payload\n",
      projectRoot: root,
    });
    expect(first.ok).toBe(true);
    const second = publishScopeDestExclusive({
      destPath,
      formatted: "second-payload\n",
      projectRoot: root,
    });
    expect(second.ok).toBe(false);
    expect(second.message).toContain("Target already exists");
    expect(readFileSync(destPath, "utf8")).toBe("first-payload\n");
  });

  it("unlinkOwnedScopeDest skips when destCreatedThisAttempt is false", () => {
    root = makeRepo();
    const destPath = join(root, "xbrief", "completed", "keep.xbrief.json");
    writeFileSync(destPath, "keep-me\n", "utf8");
    unlinkOwnedScopeDest({
      destPath,
      projectRoot: root,
      destCreatedThisAttempt: false,
      formatted: "keep-me\n",
      held: {
        lockPath: join(root, ".plan-id-identity.lock"),
        pid: process.pid,
        token: "unused",
        acquiredAt: 1,
      },
      allowUnlink: true,
    });
    expect(readFileSync(destPath, "utf8")).toBe("keep-me\n");
  });

  it("unlinkOwnedScopeDest skips when allowUnlink is false", () => {
    root = makeRepo();
    const destPath = join(root, "xbrief", "completed", "keep.xbrief.json");
    writeFileSync(destPath, "keep-me\n", "utf8");
    withAppendLock(join(root, "xbrief", ".plan-id-identity"), (held) => {
      unlinkOwnedScopeDest({
        destPath,
        projectRoot: root,
        destCreatedThisAttempt: true,
        formatted: "keep-me\n",
        held,
        allowUnlink: false,
      });
    });
    expect(readFileSync(destPath, "utf8")).toBe("keep-me\n");
  });

  it("unlinkOwnedScopeDest skips when dest bytes differ", () => {
    root = makeRepo();
    const destPath = join(root, "xbrief", "completed", "other.xbrief.json");
    writeFileSync(destPath, "winner-bytes\n", "utf8");
    withAppendLock(join(root, "xbrief", ".plan-id-identity"), (held) => {
      unlinkOwnedScopeDest({
        destPath,
        projectRoot: root,
        destCreatedThisAttempt: true,
        formatted: "loser-bytes\n",
        held,
        allowUnlink: true,
      });
    });
    expect(readFileSync(destPath, "utf8")).toBe("winner-bytes\n");
  });

  it("unlinkOwnedScopeDest removes dest this process published when bytes match", () => {
    root = makeRepo();
    const destPath = join(root, "xbrief", "completed", "owned.xbrief.json");
    const formatted = "owned-bytes\n";
    const published = publishScopeDestExclusive({ destPath, formatted, projectRoot: root });
    expect(published.ok).toBe(true);
    withAppendLock(join(root, "xbrief", ".plan-id-identity"), (held) => {
      unlinkOwnedScopeDest({
        destPath,
        projectRoot: root,
        destCreatedThisAttempt: true,
        formatted,
        held,
        allowUnlink: true,
      });
    });
    expect(existsSync(destPath)).toBe(false);
  });

  it("complete then fail on the same basename refuses dest that already exists", () => {
    root = makeRepo();
    const name = "2026-01-01-shared-dest.xbrief.json";
    const file = writeVbrief(root, "active", "running", name);
    const complete = runTransition("complete", file, new Date("2026-10-15T12:00:00.000Z"));
    expect(complete.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", name);
    const destBytes = readFileSync(dest, "utf8");
    const again = writeVbrief(root, "active", "running", name);
    const fail = runTransition("fail", again, new Date("2026-10-15T12:00:00.000Z"));
    expect(fail.ok).toBe(false);
    expect(fail.message).toContain("Target already exists");
    expect(existsSync(again)).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe(destBytes);
  });

  it("identical dest retry completes with dest bytes unchanged", () => {
    root = makeRepo();
    const name = "2026-01-01-idempotent.xbrief.json";
    const now = new Date("2026-10-15T12:00:00.000Z");
    const file = writeVbrief(root, "active", "running", name);
    const first = runTransition("complete", file, now);
    expect(first.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", name);
    const destBytes = readFileSync(dest, "utf8");
    const restored = writeVbrief(root, "active", "running", name);
    const second = runTransition("complete", restored, now);
    expect(second.ok).toBe(true);
    expect(existsSync(restored)).toBe(false);
    expect(readFileSync(dest, "utf8")).toBe(destBytes);
  });

  it("publishScopeDestExclusive returns Failed to write on non-EXISTS containment refuse", () => {
    root = makeRepo();
    const result = publishScopeDestExclusive({
      destPath: join("/tmp", "scope-3908-outside.xbrief.json"),
      formatted: "x\n",
      projectRoot: root,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Failed to write");
  });

  it("publishScopeDestExclusive unlinks dest this process O_EXCL-created when write fails", () => {
    root = makeRepo();
    const destPath = join(root, "xbrief", "completed", "partial.xbrief.json");
    const formatted = "full-payload\n";
    const spy = vi.spyOn(containedWriteMod, "containedWrite").mockImplementation((input) => {
      writeFileSync(String(input.target), "part", "utf8");
      throw new ContainedWriteError("contained write I/O failed: ENOSPC", {
        code: ContainedWriteErrorCode.IO,
        root: String(input.root),
        target: String(input.target),
      });
    });
    try {
      const result = publishScopeDestExclusive({ destPath, formatted, projectRoot: root });
      expect(result.ok).toBe(false);
      expect(result.message).toContain("Failed to write");
      expect(existsSync(destPath)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("publishScopeDestExclusive does not unlink a dest that already existed when write fails", () => {
    root = makeRepo();
    const destPath = join(root, "xbrief", "completed", "winner.xbrief.json");
    writeFileSync(destPath, "winner-bytes\n", "utf8");
    const spy = vi.spyOn(containedWriteMod, "containedWrite").mockImplementation((input) => {
      throw new ContainedWriteError("contained write I/O failed: ENOSPC", {
        code: ContainedWriteErrorCode.IO,
        root: String(input.root),
        target: String(input.target),
      });
    });
    try {
      const result = publishScopeDestExclusive({
        destPath,
        formatted: "loser-bytes\n",
        projectRoot: root,
      });
      expect(result.ok).toBe(false);
      expect(result.message).toContain("Failed to write");
      expect(readFileSync(destPath, "utf8")).toBe("winner-bytes\n");
    } finally {
      spy.mockRestore();
    }
  });

  it("dest-path unsafe walk errors return a message instead of throwing", () => {
    root = makeRepo();
    const name = "2026-01-01-dest-unsafe-unexpected.xbrief.json";
    const now = new Date("2026-10-15T12:00:00.000Z");
    const file = writeVbrief(root, "active", "running", name);
    const spy = vi
      .spyOn(projectionContainment, "assertDestinationNotSymlink")
      .mockImplementation(() => {
        throw new Error("dest walk boom");
      });
    try {
      const result = runTransition("complete", file, now);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("dest walk boom");
      expect(existsSync(file)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  itSymlink("refuses matching dest bytes when destPath is a leaf symlink", () => {
    root = makeRepo();
    const name = "2026-01-01-link-dest.xbrief.json";
    const now = new Date("2026-10-15T12:00:00.000Z");
    const file = writeVbrief(root, "active", "running", name);
    const first = runTransition("complete", file, now);
    expect(first.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", name);
    const destBytes = readFileSync(dest, "utf8");
    const shadow = join(root, "shadow-dest.xbrief.json");
    writeFileSync(shadow, destBytes, "utf8");
    rmSync(dest);
    symlinkSync(shadow, dest);
    const restored = writeVbrief(root, "active", "running", name);
    const second = runTransition("complete", restored, now);
    expect(second.ok).toBe(false);
    expect(second.message).toMatch(/symlink/i);
    expect(existsSync(restored)).toBe(true);
    expect(readFileSync(shadow, "utf8")).toBe(destBytes);
  });

  it("validates dest data before accepting matching dest bytes", () => {
    root = makeRepo();
    const name = "2026-01-01-match-validate.xbrief.json";
    const now = new Date("2026-10-15T12:00:00.000Z");
    const file = writeVbrief(root, "active", "running", name);
    const first = runTransition("complete", file, now);
    expect(first.ok).toBe(true);
    const dest = join(root, "xbrief", "completed", name);
    expect(existsSync(dest)).toBe(true);
    const restored = writeVbrief(root, "active", "running", name);
    const spy = vi
      .spyOn(briefIo, "validateBriefForPersist")
      .mockReturnValue("plan.title is required");
    try {
      const second = runTransition("complete", restored, now);
      expect(second.ok).toBe(false);
      expect(second.message).toContain("plan.title is required");
      expect(existsSync(restored)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("spec-drift lock-refuse unlinks dest this process exclusive-created", () => {
    root = makeRepo();
    const name = "2026-01-01-lock-refuse-retry.xbrief.json";
    const file = writeVbrief(root, "active", "running", name);
    const dest = join(root, "xbrief", "completed", name);
    const guard = vi.spyOn(specGuardMod, "resolveSpecGuard").mockReturnValue({
      enabled: true,
      driftGuard: { enforcement: "enforce", trigger: "both" },
      sqaPass: { enforcement: "advise", sampling: "shape-changing", onFail: "escalate" },
      source: "typed",
      error: null,
    });
    const gate = vi.spyOn(specDrift, "gateScopeCompleteSpecDrift").mockReturnValue({
      ok: true,
      message: "",
      enforcement: "enforce",
      finding: null,
      shadowFinding: null,
    });
    const drift = vi.spyOn(specDrift, "recordScopeCompleteDrift").mockReturnValue({
      scopeId: `xbrief/completed/${name}`,
      reason: "ledger lock refused",
      specImpact: null,
      completedAt: null,
    });
    try {
      const result = runTransition("complete", file, new Date("2026-10-15T12:00:00.000Z"));
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/spec-drift ledger write failed under enforce/);
      expect(existsSync(dest)).toBe(false);
      expect(existsSync(file)).toBe(true);
    } finally {
      guard.mockRestore();
      gate.mockRestore();
      drift.mockRestore();
    }
    const retry = runTransition("complete", file, new Date("2026-10-15T12:00:00.000Z"));
    expect(retry.ok).toBe(true);
    expect(existsSync(dest)).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it("unlinkOwnedScopeDest skips when the held lock is not owned", () => {
    root = makeRepo();
    const destPath = join(root, "xbrief", "completed", "unowned.xbrief.json");
    const formatted = "owned-bytes\n";
    expect(publishScopeDestExclusive({ destPath, formatted, projectRoot: root }).ok).toBe(true);
    unlinkOwnedScopeDest({
      destPath,
      projectRoot: root,
      destCreatedThisAttempt: true,
      formatted,
      held: {
        lockPath: join(root, "xbrief", ".plan-id-identity.lock"),
        pid: process.pid,
        token: "not-the-owner",
        acquiredAt: 1,
      },
      allowUnlink: true,
    });
    expect(readFileSync(destPath, "utf8")).toBe(formatted);
  });

  it("refuses dest that exists as an unreadable directory", () => {
    root = makeRepo();
    const name = "2026-01-01-dir-dest.xbrief.json";
    const file = writeVbrief(root, "active", "running", name);
    mkdirSync(join(root, "xbrief", "completed", name));
    const result = runTransition("complete", file);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Target already exists");
    expect(existsSync(file)).toBe(true);
  });
});

describe("scope:complete merge-time identity and issue-less lifecycle (#5710)", () => {
  let root = "";
  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
      root = "";
    }
  });

  const gitAncestry: GitRunner = (_cwd, args) => {
    const joined = args.join(" ");
    if (joined.includes("merge-base") && joined.includes("--is-ancestor")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (joined.includes("rev-parse") && joined.includes("origin/")) {
      return { code: 0, stdout: "deliverytip", stderr: "" };
    }
    if (joined.includes("symbolic-ref")) {
      return { code: 0, stdout: "origin/master", stderr: "" };
    }
    return { code: 0, stdout: "ok", stderr: "" };
  };

  const mark = "deft-story: 6212";
  const markedPr = (number: number): MergedPrListNode => ({
    number,
    mergedAt: "2026-11-12T10:00:00Z",
    body: mark,
    lastEditedAt: null,
  });

  it("clause.6: a later-merged competing sole mark refuses a later complete and keeps stored provenance", () => {
    root = makeRepo();
    const name = "2026-11-12-6212-story.xbrief.json";
    const path = join(root, "xbrief", "active", name);
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "operator story",
        status: "running",
        references: [
          { uri: "https://github.com/deftai/directive/issues/6212", type: "x-xbrief/github-issue" },
        ],
        metadata: { kind: "story", swarm: { file_scope: ["packages/core/src/x.ts"] } },
        items: [],
      },
    });
    const complete = (target: string, merged: readonly MergedPrListNode[]) =>
      runTransition("complete", target, new Date("2026-11-12T12:00:00.000Z"), {
        runGit: gitAncestry,
        fetchPrPayload: (n: number, repo: string) =>
          n === 6215 && repo === "deftai/directive"
            ? {
                merged_at: "2026-11-12T10:00:00Z",
                merge_commit_sha: "mergesha",
                base: { ref: "master" },
                head: { sha: "headsha" },
                body: mark,
              }
            : null,
        mergeTimeForge: staticMergeTimeForge({
          merged,
          files: { 6214: [{ status: "added", filename: `xbrief/active/${name}` }] },
        }),
        deliveryEvidence: {
          prNumber: 6215,
          mergeCommit: "mergesha",
          mergedAt: "2026-11-12T10:00:00Z",
        },
      });

    // Only the brief-land activation PR #6214 shares the mark: the product PR binds.
    const first = complete(path, [markedPr(6214), markedPr(6215)]);
    expect(first.ok).toBe(true);
    const done = join(root, "xbrief", "completed", name);
    const stored = readFileSync(done, "utf8");
    const parsed = JSON.parse(stored) as {
      plan: { metadata: { completionProvenance: { identityBasis?: string } } };
    };
    expect(parsed.plan.metadata.completionProvenance.identityBasis).toBe("merge-time-mark");

    // A later non-excluded PR with the same sole mark: restamp refuses, bytes unchanged.
    const later = complete(done, [markedPr(6214), markedPr(6215), markedPr(6300)]);
    expect(later.ok).toBe(false);
    expect(later.message).toMatch(/#6300 also carry a sole/);
    expect(readFileSync(done, "utf8")).toBe(stored);
  });

  it("clause.4: promote and activate stay green for a code-bearing brief with no issue origin", () => {
    root = makeRepo();
    const name = "2026-11-12-issueless.xbrief.json";
    const proposed = join(root, "xbrief", "proposed", name);
    writeFile(proposed, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "issue-less code story",
        status: "proposed",
        items: [],
        acceptance: derivedStamp("The issue-less story ships a product change"),
        metadata: { delivery: { required: true } },
      },
    });
    expect(runTransition("promote", proposed).ok).toBe(true);
    const activated = runTransition("activate", join(root, "xbrief", "pending", name));
    expect(activated.ok).toBe(true);
    expect(existsSync(join(root, "xbrief", "active", name))).toBe(true);
  });
});

describe("scope:complete admits and rechecks the small-change lane thin shape (#6204)", () => {
  let root = "";
  afterEach(() => {
    if (root.length > 0) rmSync(root, { recursive: true, force: true });
    root = "";
  });

  const laneGitCalls: string[] = [];
  function laneGit(lines: number) {
    return (args: readonly string[]) => {
      const joined = args.join(" ");
      laneGitCalls.push(joined);
      if (joined.startsWith("rev-parse --show-toplevel")) return { status: 0, stdout: `${root}\n` };
      if (joined.startsWith("rev-parse --verify")) return { status: 0, stdout: "parent0\n" };
      if (joined.startsWith("ls-files")) return { status: 0, stdout: "" };
      if (joined.startsWith("diff --numstat")) {
        return { status: 0, stdout: `${lines}\t0\tpackages/core/src/x.ts\0` };
      }
      if (joined.includes("diff -U0")) {
        return {
          status: 0,
          stdout: "diff --git a/packages/core/src/x.ts b/packages/core/src/x.ts\n+const x = 1;\n",
        };
      }
      return { status: 1, stdout: "" };
    };
  }

  function writeThin(folder = "active", status = "running"): string {
    root = makeRepo();
    writeFileSync(
      join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      JSON.stringify({
        plan: { title: "P", status: "running", policy: { deliveryBranch: "master", wipCap: 20 } },
      }),
      "utf8",
    );
    const path = join(root, "xbrief", folder, "2026-11-12-thin.xbrief.json");
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        title: "fix x",
        status,
        items: [],
        references: [
          { uri: "https://github.com/deftai/directive/issues/6204", type: "x-xbrief/github-issue" },
        ],
        acceptance: {
          commands: [{ command: "npx vitest run packages/core/src/x.test.ts" }],
          none_stated: false,
          source_rung: "stated",
        },
        metadata: {
          swarm: { file_scope: ["packages/core/src/x.ts"] },
          "x-directive/smallChangeLane": {
            schema: "deft.small-change-lane.v1",
            state: "admitted",
            admitBase: "admitbase0",
          },
        },
      },
    });
    return path;
  }

  function completeOpts(lines: number) {
    return {
      runGit: ((_cwd: string, args: readonly string[]) => {
        const joined = args.join(" ");
        if (joined.includes("merge-base") && joined.includes("--is-ancestor")) {
          return { code: 0, stdout: "", stderr: "" };
        }
        if (joined.includes("rev-parse") && joined.includes("origin/")) {
          return { code: 0, stdout: "abcdef1", stderr: "" };
        }
        if (joined.includes("symbolic-ref"))
          return { code: 0, stdout: "origin/master", stderr: "" };
        return { code: 0, stdout: "ok", stderr: "" };
      }) as GitRunner,
      fetchPrPayload: (n: number, repo: string) =>
        n === 6250 && repo === "deftai/directive"
          ? {
              merged_at: "2026-11-12T11:00:00Z",
              merge_commit_sha: "abcdef1",
              base: { ref: "master" },
              head: { sha: "head6250" },
              body: "Closes #6204",
            }
          : null,
      fetchClosingIssueIds: (n: number, repo: string) =>
        n === 6250 && repo === "deftai/directive"
          ? [{ repository: "deftai/directive", issueNumber: 6204 }]
          : null,
      mergeTimeForge: staticMergeTimeForge(),
      deliveryEvidence: {
        repository: "deftai/directive",
        prNumber: 6250,
        prBase: "master",
        mergeCommit: "abcdef1",
        mergedAt: "2026-11-12T11:00:00Z",
        deliveryBranch: "master",
      },
      assumeEvidenceValidated: true,
      acceptanceRunner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      smallChangeLane: {
        depth: "rapid" as const,
        bound: { maxProductionFiles: 1, maxChangedLines: 5 },
        runGit: laneGit(lines),
      },
    };
  }

  it("completes a thin brief without narratives, items or clauses, measuring the delivered commit", () => {
    const path = writeThin();
    laneGitCalls.length = 0;
    const result = runTransition(
      "complete",
      path,
      new Date("2026-11-12T12:00:00Z"),
      completeOpts(3),
    );
    expect(result.ok, result.message).toBe(true);
    expect(existsSync(join(root, "xbrief", "completed", "2026-11-12-thin.xbrief.json"))).toBe(true);
    expect(laneGitCalls.some((c) => c.includes("abcdef1^1"))).toBe(true);
  });

  it("refuses past the bound on every retry and leaves the brief in active/", () => {
    const path = writeThin();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = runTransition(
        "complete",
        path,
        new Date("2026-11-12T12:00:00Z"),
        completeOpts(50),
      );
      expect(result.ok).toBe(false);
      expect(result.message).toContain("scope:complete refused (#6204)");
      expect(result.message).toContain("escalate-to-full-shape");
    }
    expect(existsSync(path)).toBe(true);
  });
  it("promotes and activates a thin brief while the lane admits it (Greptile P1 on #6240)", () => {
    const proposed = writeThin("proposed", "proposed");
    const lane = {
      smallChangeLane: {
        depth: "rapid" as const,
        bound: { maxProductionFiles: 1, maxChangedLines: 5 },
        runGit: laneGit(3),
      },
    };
    const promoted = runTransition("promote", proposed, new Date("2026-11-12T12:00:00Z"), lane);
    expect(promoted.ok, promoted.message).toBe(true);
    const pending = join(root, "xbrief", "pending", "2026-11-12-thin.xbrief.json");
    const activated = runTransition("activate", pending, new Date("2026-11-12T12:00:00Z"), lane);
    expect(activated.ok, activated.message).toBe(true);
    expect(existsSync(join(root, "xbrief", "active", "2026-11-12-thin.xbrief.json"))).toBe(true);
    // Greptile P1 on c10d2f75b: retrying activate on the active thin brief stays a no-op.
    const active = join(root, "xbrief", "active", "2026-11-12-thin.xbrief.json");
    const retried = runTransition("activate", active, new Date("2026-11-12T12:00:00Z"), lane);
    expect(retried.ok, retried.message).toBe(true);
    expect(retried.message).toContain("already in active/");
  });

  it("refuses to promote a thin brief past the bound and records the crossing", () => {
    const proposed = writeThin("proposed", "proposed");
    const result = runTransition("promote", proposed, new Date("2026-11-12T12:00:00Z"), {
      smallChangeLane: {
        depth: "rapid" as const,
        bound: { maxProductionFiles: 1, maxChangedLines: 5 },
        runGit: laneGit(50),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("scope:promote refused (#6204)");
    const onDisk = JSON.parse(readFileSync(proposed, "utf8")) as {
      plan: { metadata: Record<string, { state: string }> };
    };
    expect(onDisk.plan.metadata["x-directive/smallChangeLane"]?.state).toBe("crossed");
  });

  it("checks the lane before clauses: a crossed lane brief with clauses cannot promote or activate (Greptile P1 on bd0de75db)", () => {
    for (const [act, folder, status] of [
      ["promote", "proposed", "proposed"],
      ["activate", "pending", "pending"],
      ["activate", "active", "running"],
    ] as const) {
      const path = writeThin(folder, status);
      const data = JSON.parse(readFileSync(path, "utf8")) as {
        plan: { acceptance: Record<string, unknown>; metadata: Record<string, unknown> };
      };
      data.plan.acceptance.clauses = [
        { id: 1, text: "test: returns the corrected value", artifact_path: null, ambiguous: false },
      ];
      data.plan.metadata["x-directive/smallChangeLane"] = {
        schema: "deft.small-change-lane.v1",
        state: "crossed",
        admitBase: "admitbase0",
        crossedReason: "bound crossed",
      };
      writeFile(path, data);
      const result = runTransition(act, path, new Date("2026-11-12T12:00:00Z"), {
        smallChangeLane: {
          depth: "rapid" as const,
          bound: { maxProductionFiles: 1, maxChangedLines: 5 },
          runGit: laneGit(3),
        },
      });
      expect(result.ok, `${act} from ${folder}`).toBe(false);
      expect(result.message).toContain(`scope:${act} refused (#6204)`);
      expect(result.message).toContain("crossed after admit");
      expect(existsSync(path)).toBe(true);
    }
  });
});

describe("scope:complete identity join for part-line, same-mark and attested PRs (#6317)", () => {
  const ISSUE = 6270;
  const REPO = "deftai/directive";
  const PLAN_ID = "github.issue.6270";
  const MERGED_AT = "2026-11-14T10:00:00Z";
  const SHA = (pr: number) => String(pr).padStart(4, "0").repeat(10);
  const mark = `deft-story: ${ISSUE}`;
  const part = `deft-story-part: ${ISSUE}`;
  const name = `2026-11-15-${ISSUE}-story.xbrief.json`;
  const bases: string[] = [];
  afterEach(() => {
    for (const base of bases.splice(0)) {
      rmSync(base, { recursive: true, force: true });
    }
  });

  function realGit(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  }

  /** Main clone plus linked worktrees; every checkout carries the xbrief folders. */
  function cloneWithDests(...dests: string[]): Record<string, string> {
    const base = mkdtempSync(join(tmpdir(), "scope-6317-"));
    bases.push(base);
    const main = join(base, "main");
    mkdirSync(main);
    realGit(main, ["init", "-q"]);
    realGit(main, ["config", "user.email", "test@example.com"]);
    realGit(main, ["config", "user.name", "test"]);
    writeFileSync(join(main, "README.md"), "x\n", "utf8");
    realGit(main, ["add", "README.md"]);
    realGit(main, ["commit", "-q", "-m", "init"]);
    const roots: Record<string, string> = { main };
    for (const dest of dests) {
      roots[dest] = join(base, dest);
      realGit(main, ["worktree", "add", "-q", "-b", `b-${dest}`, roots[dest] as string]);
    }
    for (const root of Object.values(roots)) {
      for (const folder of ["active", "completed"]) {
        mkdirSync(join(root, "xbrief", folder), { recursive: true });
      }
    }
    return roots;
  }

  function writeStory(root: string, productPullRequest?: number): string {
    const path = join(root, "xbrief", "active", name);
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        id: PLAN_ID,
        title: "two-PR story",
        status: "running",
        references: [
          { uri: `https://github.com/${REPO}/issues/${ISSUE}`, type: "x-xbrief/github-issue" },
        ],
        metadata: {
          kind: "story",
          swarm: { file_scope: ["packages/core/src/x.ts"] },
          ...(productPullRequest !== undefined ? { productPullRequest } : {}),
        },
        items: [],
      },
    });
    return path;
  }

  /** Delivery-branch git: ancestry ok; `git show origin/master:<path>` serves `blobStamp`. */
  function deliveryGit(blobStamp: number | null | "absent"): GitRunner {
    return (_cwd, args) => {
      const joined = args.join(" ");
      if (args[0] === "show") {
        if (blobStamp === "absent") return { code: 128, stdout: "", stderr: "fatal: no path" };
        const metadata = blobStamp === null ? {} : { productPullRequest: blobStamp };
        return { code: 0, stdout: JSON.stringify({ plan: { metadata } }), stderr: "" };
      }
      if (joined.includes("merge-base") && joined.includes("--is-ancestor")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined.includes("rev-parse") && joined.includes("origin/")) {
        return { code: 0, stdout: "deliverytip", stderr: "" };
      }
      if (joined.includes("symbolic-ref")) {
        return { code: 0, stdout: "origin/master", stderr: "" };
      }
      return { code: 0, stdout: "ok", stderr: "" };
    };
  }

  const merged = (number: number, body: string): MergedPrListNode => ({
    number,
    mergedAt: MERGED_AT,
    body,
    lastEditedAt: null,
  });

  function complete(
    path: string,
    opts: {
      prs: Record<number, string>;
      pr?: number;
      blob?: number | null | "absent";
      finalize?: boolean;
      partLine?: boolean;
      files?: Readonly<Record<number, readonly PrFileEntry[]>>;
      open?: readonly OpenPrListNode[];
    },
  ) {
    return runTransition("complete", path, new Date("2026-11-15T12:00:00.000Z"), {
      runGit: deliveryGit(opts.blob === undefined ? "absent" : opts.blob),
      fetchPrPayload: (n: number, repo: string) => {
        const body = opts.prs[n];
        return body === undefined || repo !== REPO
          ? null
          : {
              merged_at: MERGED_AT,
              merge_commit_sha: SHA(n),
              base: { ref: "master" },
              head: { sha: `head${n}` },
              body,
            };
      },
      fetchClosingPrRefs: () => ({ ok: true, refs: [] }),
      fetchClosingIssueIds: () => [{ repository: REPO, issueNumber: ISSUE }],
      mergeTimeForge: staticMergeTimeForge({
        merged: Object.entries(opts.prs).map(([n, body]) => merged(Number(n), body)),
        files: opts.files,
        open: opts.open,
      }),
      ...(opts.partLine === true ? { partLineAttestation: true } : {}),
      deliveryEvidence:
        opts.pr === undefined
          ? null
          : { prNumber: opts.pr, mergeCommit: SHA(opts.pr), mergedAt: MERGED_AT },
      ...(opts.finalize === true
        ? { assumeEvidenceValidated: true, verifier: "swarm:finalize-cohort" }
        : {}),
    });
  }

  function provenance(root: string): Record<string, unknown> {
    const data = JSON.parse(readFileSync(join(root, "xbrief", "completed", name), "utf8")) as {
      plan: { metadata: { completionProvenance: Record<string, unknown> } };
    };
    return data.plan.metadata.completionProvenance;
  }

  it("clause.1: with only a part-line PR merged, --pr, finalize, auto-discovery and an attestation all refuse", () => {
    const { main } = cloneWithDests();
    const path = writeStory(main, 6301);
    const prs = { 6301: `Refs #${ISSUE}\n${part}` };
    const byPr = complete(path, { prs, pr: 6301 });
    expect(byPr.ok).toBe(false);
    expect(byPr.message).toMatch(/partial delivery/);
    const byFinalize = complete(path, { prs, pr: 6301, finalize: true });
    expect(byFinalize.ok).toBe(false);
    expect(byFinalize.message).toMatch(/partial delivery/);
    const byDiscovery = complete(path, { prs });
    expect(byDiscovery.ok).toBe(false);
    expect(byDiscovery.message).toMatch(/partial delivery/);

    const minted = mintDeliveryIdentityAttestTemplateGrant({
      projectRoot: main,
      target: `${REPO}#6301@${SHA(6301)}`,
      planRef: PLAN_ID,
    });
    expect(minted.ok).toBe(true);
    const attested = complete(path, { prs, pr: 6301 });
    expect(attested.ok).toBe(false);
    expect(attested.message).toMatch(/operator attestation included/);
    expect(existsSync(path)).toBe(true);
  });

  it("clause.3: a second PR that merges with the mark completes and provenance lists the part-line PR", () => {
    const { main } = cloneWithDests();
    const path = writeStory(main);
    const result = complete(path, {
      prs: { 6301: `Refs #${ISSUE}\n${part}`, 6302: mark },
      pr: 6302,
    });
    expect(result.ok).toBe(true);
    expect(provenance(main)).toMatchObject({
      identityBasis: "merge-time-mark",
      prNumber: 6302,
      partLinePrs: [6301],
    });
  });

  it("clause.4: two marked PRs complete only by the fetched delivery-branch stamp, by --pr, discovery and finalize", () => {
    const prs = { 6302: mark, 6303: mark };
    const runs: [string, Parameters<typeof complete>[1]][] = [
      ["--pr", { prs, pr: 6303, blob: 6303 }],
      ["auto-discovery", { prs, blob: 6303 }],
      ["finalize", { prs, pr: 6303, blob: 6303, finalize: true }],
    ];
    for (const [label, opts] of runs) {
      const { main } = cloneWithDests();
      const path = writeStory(main, 6303);
      const result = complete(path, opts);
      expect(result.ok, label).toBe(true);
      expect(provenance(main), label).toMatchObject({ prNumber: 6303, competingMarkedPrs: [6302] });
    }

    const { main } = cloneWithDests();
    const path = writeStory(main, 6303);
    const other = complete(path, { prs, pr: 6302, blob: 6303 });
    expect(other.ok).toBe(false);
    expect(other.message).toMatch(/#6303 also carry a sole/);
    // A working-tree stamp that differs from the fetched blob does not win.
    const workingTree = complete(path, { prs, blob: 6302 });
    expect(workingTree.ok).toBe(false);
    expect(workingTree.message).toMatch(/is #6302, not #6303/);
    // Unstamped on the delivery branch: refuse and name the competitor.
    const unstamped = complete(path, { prs, pr: 6303, blob: null, finalize: true });
    expect(unstamped.ok).toBe(false);
    expect(unstamped.message).toMatch(/#6302 also carry a sole/);
    expect(unstamped.message).toMatch(/is unset, not #6303/);
    expect(existsSync(path)).toBe(true);
  });

  it("clause.6: an attested PR completes from the primary, a linked dest and finalize; a dest-minted grant is found from the primary", () => {
    const prs = { 6304: `Refs #${ISSUE}` };
    const target = `${REPO}#6304@${SHA(6304)}`;

    // Minted from a linked dest, completed from the primary clone.
    const primary = cloneWithDests("dest");
    expect(
      mintDeliveryIdentityAttestTemplateGrant({
        projectRoot: primary.dest as string,
        target,
        planRef: PLAN_ID,
      }).ok,
    ).toBe(true);
    const fromPrimary = complete(writeStory(primary.main as string), { prs, pr: 6304 });
    expect(fromPrimary.ok).toBe(true);
    expect(fromPrimary.message).toMatch(/recorded as used/);
    expect(provenance(primary.main as string)).toMatchObject({
      identityBasis: "operator-attested",
      attestationGrantId: expect.any(String),
    });

    // Minted from the primary, completed from a linked dest.
    const dest = cloneWithDests("dest");
    expect(
      mintDeliveryIdentityAttestTemplateGrant({
        projectRoot: dest.main as string,
        target,
        planRef: PLAN_ID,
      }).ok,
    ).toBe(true);
    expect(complete(writeStory(dest.dest as string), { prs, pr: 6304 }).ok).toBe(true);

    // Through finalize: the lifecycle checkout is another linked worktree.
    const fin = cloneWithDests("dest", "lifecycle");
    expect(
      mintDeliveryIdentityAttestTemplateGrant({
        projectRoot: fin.dest as string,
        target,
        planRef: PLAN_ID,
      }).ok,
    ).toBe(true);
    const viaFinalize = complete(writeStory(fin.lifecycle as string), {
      prs,
      pr: 6304,
      finalize: true,
    });
    expect(viaFinalize.ok).toBe(true);
    expect(provenance(fin.lifecycle as string)).toMatchObject({
      identityBasis: "operator-attested",
      verifier: "swarm:finalize-cohort",
    });
  });

  // #6645 / #6882 item 1 (deftai/evolution): one part-line product PR per
  // story, no `deft-story` PR, then an operator attestation on that PR.
  it("#6645: a lone part-line product PR refuses with its attest command, then completes once the grant is minted", () => {
    const { main } = cloneWithDests();
    const path = writeStory(main);
    const prs = { 6301: `Refs #${ISSUE}\n${part}` };
    const command =
      `deft authz:grant --template delivery-identity-attest ` +
      `--target ${REPO}#6301@${SHA(6301)} --plan-ref ${PLAN_ID} --confirm`;

    const before = complete(path, { prs, pr: 6301, partLine: true });
    expect(before.ok).toBe(false);
    expect(before.message).toMatch(/sibling check held: no other product part/);
    expect(before.message).toContain(command);
    expect(before.message).not.toMatch(/partial delivery/);
    expect(existsSync(path)).toBe(true);

    expect(
      mintDeliveryIdentityAttestTemplateGrant({
        projectRoot: main,
        target: `${REPO}#6301@${SHA(6301)}`,
        planRef: PLAN_ID,
      }).ok,
    ).toBe(true);
    const after = complete(path, { prs, pr: 6301, partLine: true });
    expect(after.ok).toBe(true);
    expect(provenance(main)).toMatchObject({
      identityBasis: "operator-attested",
      prNumber: 6301,
      attestationGrantId: expect.any(String),
    });
  });

  it("#6645: finalize and a default transition keep the part-line refusal even with a grant", () => {
    const { main } = cloneWithDests();
    const path = writeStory(main);
    const prs = { 6301: `Refs #${ISSUE}\n${part}` };
    expect(
      mintDeliveryIdentityAttestTemplateGrant({
        projectRoot: main,
        target: `${REPO}#6301@${SHA(6301)}`,
        planRef: PLAN_ID,
      }).ok,
    ).toBe(true);
    for (const result of [
      complete(path, { prs, pr: 6301, finalize: true }),
      complete(path, { prs, pr: 6301 }),
    ]) {
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/partial delivery/);
      expect(result.message).not.toMatch(/deft authz:grant/);
    }
    expect(existsSync(path)).toBe(true);
  });

  it("#6645: an activation PR and a mint PR with the part line do not block; an open product part does", () => {
    const prs = {
      6300: `${part}\nactivation`,
      6301: `Refs #${ISSUE}\n${part}`,
      6302: `${part}\nmint`,
    };
    const files = {
      6300: [{ status: "added", filename: `xbrief/active/${name}` }],
      6302: [{ status: "added", filename: ".deft/intent-constraint/github.issue.6270.json" }],
    };
    const { main } = cloneWithDests();
    const path = writeStory(main);
    expect(
      mintDeliveryIdentityAttestTemplateGrant({
        projectRoot: main,
        target: `${REPO}#6301@${SHA(6301)}`,
        planRef: PLAN_ID,
      }).ok,
    ).toBe(true);
    const blocked = complete(path, {
      prs,
      pr: 6301,
      partLine: true,
      files,
      open: [{ number: 6310, body: `${part}\nmore code`, headRepository: "fork/directive" }],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toMatch(/#6310 block the part-line route/);
    expect(blocked.message).not.toMatch(/deft authz:grant/);

    const held = complete(path, { prs, pr: 6301, partLine: true, files });
    expect(held.ok).toBe(true);
    expect(provenance(main)).toMatchObject({
      identityBasis: "operator-attested",
      partLinePrs: [6300, 6302],
    });
  });
});

describe("scope:complete applies operator acceptance-disposition grants (#6318)", () => {
  const ISSUE = 6318;
  const REPO = "deftai/directive";
  const PLAN_ID = "github.issue.6318";
  const MERGED_AT = "2026-11-15T10:00:00Z";
  const PR = 6340;
  const SHA = "6340".repeat(10);
  const NOW = new Date("2026-11-15T12:00:00.000Z");
  const DEFERRED = "Deferred clause text.";
  const name = `2026-11-15-${ISSUE}-story.xbrief.json`;
  const bases: string[] = [];
  afterEach(() => {
    for (const base of bases.splice(0)) {
      rmSync(base, { recursive: true, force: true });
    }
  });

  function realGit(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  }

  /** Main clone plus linked worktrees; every checkout carries the xbrief folders. */
  function cloneWithDests(...dests: string[]): Record<string, string> {
    const base = mkdtempSync(join(tmpdir(), "scope-6318-"));
    bases.push(base);
    const main = join(base, "main");
    mkdirSync(main);
    realGit(main, ["init", "-q"]);
    realGit(main, ["config", "user.email", "test@example.com"]);
    realGit(main, ["config", "user.name", "test"]);
    writeFileSync(join(main, "README.md"), "x\n", "utf8");
    realGit(main, ["add", "README.md"]);
    realGit(main, ["commit", "-q", "-m", "init"]);
    const roots: Record<string, string> = { main };
    for (const dest of dests) {
      roots[dest] = join(base, dest);
      realGit(main, ["worktree", "add", "-q", "-b", `b-${dest}`, roots[dest] as string]);
    }
    for (const root of Object.values(roots)) {
      for (const folder of ["active", "completed"]) {
        mkdirSync(join(root, "xbrief", folder), { recursive: true });
      }
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "product.txt"), "v1\n", "utf8");
    }
    return roots;
  }

  const mergeEvidence = {
    kind: "merge",
    pointer: SHA,
    recorded_at: "2026-11-15T10:30:00Z",
    recorded_by: "scope:complete",
  };

  /**
   * Clause 1 is a merge item; clause 2 is the deferred clause and has a plan
   * item only when `withDeferredItem`; clause 3 (smoke) cannot take merge
   * evidence, so acceptance refuses while it is open.
   */
  function writeStory(
    root: string,
    opts: { withDeferredItem?: boolean; openSmoke?: boolean; preStamped?: boolean } = {},
  ): string {
    const items: Record<string, unknown>[] = [
      {
        id: "clause.1",
        title: "Merge tip ancestry",
        status: "pending",
        "x-directive/requires": "merge",
        ...(opts.preStamped === true ? { "x-directive/evidence": mergeEvidence } : {}),
      },
    ];
    if (opts.withDeferredItem === true) {
      items.push({ id: "clause.2", title: DEFERRED, status: "pending" });
    }
    const clauses: Record<string, unknown>[] = [
      { id: 1, text: "Merge tip ancestry", artifact_path: "src/product.txt", ambiguous: false },
      { id: 2, text: DEFERRED, artifact_path: null, ambiguous: false },
    ];
    if (opts.openSmoke === true) {
      items.push({ id: "clause.3", title: "Smoke test passes after deploy", status: "pending" });
      clauses.push({
        id: 3,
        text: "Smoke test passes after deploy",
        artifact_path: null,
        ambiguous: false,
      });
    }
    const path = join(root, "xbrief", "active", name);
    writeFile(path, {
      xBRIEFInfo: { version: "0.8" },
      plan: {
        id: PLAN_ID,
        title: "deferral story",
        status: "running",
        references: [
          { uri: `https://github.com/${REPO}/issues/${ISSUE}`, type: "x-xbrief/github-issue" },
        ],
        metadata: {
          kind: "story",
          swarm: { file_scope: ["src/product.txt"], verify_commands: ["task check"] },
        },
        items,
        acceptance: {
          commands: [],
          none_stated: true,
          source_rung: "derived",
          ambiguity_attestation: "none_found",
          clauses,
        },
      },
    });
    return path;
  }

  const deliveryGit: GitRunner = (_cwd, args) => {
    const joined = args.join(" ");
    if (args[0] === "show") return { code: 128, stdout: "", stderr: "fatal: no path" };
    if (joined.includes("merge-base") && joined.includes("--is-ancestor")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (joined.includes("rev-parse") && joined.includes("origin/")) {
      return { code: 0, stdout: "deliverytip", stderr: "" };
    }
    if (joined.includes("symbolic-ref")) {
      return { code: 0, stdout: "origin/master", stderr: "" };
    }
    return { code: 0, stdout: "ok", stderr: "" };
  };

  function complete(path: string, opts: { finalize?: boolean } = {}) {
    const body = `deft-story: ${ISSUE}`;
    return runTransition("complete", path, NOW, {
      runGit: withCheckoutMergeTree(deliveryGit, SHA),
      fetchPrPayload: (n: number, repo: string) =>
        n === PR && repo === REPO
          ? {
              merged_at: MERGED_AT,
              merge_commit_sha: SHA,
              base: { ref: "master" },
              head: { sha: "headsha" },
              body,
            }
          : null,
      fetchClosingPrRefs: () => ({ ok: true, refs: [] }),
      fetchClosingIssueIds: () => [{ repository: REPO, issueNumber: ISSUE }],
      mergeTimeForge: staticMergeTimeForge({
        merged: [{ number: PR, mergedAt: MERGED_AT, body, lastEditedAt: null }],
      }),
      deliveryEvidence: { prNumber: PR, mergeCommit: SHA, mergedAt: MERGED_AT },
      acceptanceRunner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
      ...(opts.finalize === true
        ? { assumeEvidenceValidated: true, verifier: "swarm:finalize-cohort" }
        : {}),
    });
  }

  function mint(projectRoot: string, now: Date) {
    const minted = mintAcceptanceDispositionTemplateGrant({
      projectRoot,
      planRef: PLAN_ID,
      storyIds: ["clause.2"],
      deferredTo: "#6400",
      reason: "operator correction",
      now,
    });
    if (!minted.ok) throw new Error(minted.reason);
    return minted;
  }

  function items(path: string): Record<string, Record<string, unknown>> {
    const data = JSON.parse(readFileSync(path, "utf8")) as {
      plan: { items: Record<string, unknown>[] };
    };
    return Object.fromEntries(data.plan.items.map((item) => [String(item.id), item]));
  }

  function grantUsedAt(root: string, grantId: string): string | null {
    const data = JSON.parse(
      readFileSync(join(root, ".deft", "authz", "grants", `${grantId}.json`), "utf8"),
    ) as { semantics: { usedAt: string | null } };
    return data.semantics.usedAt;
  }

  it("clause.1 / clause.2: a granted deferral completes from the primary, a linked dest and finalize with no merge evidence on that item", () => {
    const roots = cloneWithDests("dest", "lifecycle");
    // The active brief is on every checkout (it landed on the delivery branch).
    for (const checkout of Object.values(roots)) writeStory(checkout);
    // Minted from a linked dest: one store at the main clone.
    const minted = mint(roots.dest as string, NOW);
    const runs: [string, string, boolean][] = [
      ["primary", "main", false],
      ["linked dest (replay)", "dest", false],
      ["finalize (replay)", "lifecycle", true],
    ];
    for (const [label, where, finalize] of runs) {
      const root = roots[where] as string;
      const result = complete(join(root, "xbrief", "active", name), { finalize });
      expect(result.ok, `${label}: ${result.message}`).toBe(true);
      const done = items(join(root, "xbrief", "completed", name));
      expect(done["clause.1"]?.["x-directive/evidence"], label).toMatchObject({ kind: "merge" });
      expect(done["clause.2"]?.["x-directive/evidence"], label).toBeUndefined();
      expect(done["clause.2"]?.["x-directive/disposition"], label).toMatchObject({
        disposition: "deferred",
        reason: "operator correction",
        deferred_to: "#6400",
        provenance: { kind: "operator-cli", grantId: minted.grant.id },
      });
      expect(grantUsedAt(roots.main as string, minted.grant.id), label).not.toBeNull();
      if (where === "main") {
        expect(result.message).toMatch(/Acceptance-disposition grant\(s\) .* recorded as used/);
      }
    }
  });

  it("clause.3: an acceptance refusal leaves the active brief unchanged and the grant unused", () => {
    const { main } = cloneWithDests();
    const root = main as string;
    const path = writeStory(root, { withDeferredItem: true, openSmoke: true, preStamped: true });
    const minted = mint(root, NOW);
    const before = readFileSync(path, "utf8");
    const result = complete(path);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Acceptance evidence required/);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(existsSync(join(root, "xbrief", "completed", name))).toBe(false);
    expect(grantUsedAt(root, minted.grant.id)).toBeNull();
  });

  it("clause.3: the mid-flight active write keeps merge stamps but leaves the deferral out", () => {
    const { main } = cloneWithDests();
    const root = main as string;
    const path = writeStory(root, { openSmoke: true });
    const minted = mint(root, NOW);
    const result = complete(path);
    expect(result.ok).toBe(false);
    const active = items(path);
    expect(active["clause.1"]?.["x-directive/evidence"]).toMatchObject({ kind: "merge" });
    expect(active["clause.2"]).toMatchObject({ id: "clause.2", status: "pending" });
    expect(active["clause.2"]?.["x-directive/disposition"]).toBeUndefined();
    expect(active["clause.2"]?.["x-directive/evidence"]).toBeUndefined();
    expect(grantUsedAt(root, minted.grant.id)).toBeNull();
  });

  it("clause.4: an expired unused grant refuses completion; after a re-mint from a linked dest it passes", () => {
    const { main, dest } = cloneWithDests("dest");
    const root = main as string;
    const path = writeStory(root);
    writeStory(dest as string);
    const old = mint(root, new Date("2026-11-13T00:00:00Z"));
    const before = readFileSync(path, "utf8");
    const refused = complete(path);
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(
      new RegExp(`${old.grant.id}.*expired.*re-mint with .*authz:revoke -- ${old.grant.id}`),
    );
    expect(readFileSync(path, "utf8")).toBe(before);
    const fresh = mint(dest as string, new Date("2026-11-15T11:00:00Z"));
    const passed = complete(path);
    expect(passed.ok, passed.message).toBe(true);
    expect(items(join(root, "xbrief", "completed", name))["clause.2"]).toMatchObject({
      "x-directive/disposition": { provenance: { grantId: fresh.grant.id } },
    });
    expect(grantUsedAt(root, old.grant.id)).toBeNull();
  });

  it("refuses a first use after the clause text changed and names a re-mint", () => {
    const { main } = cloneWithDests();
    const root = main as string;
    const path = writeStory(root);
    mint(root, NOW);
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      plan: { acceptance: { clauses: Record<string, unknown>[] } };
    };
    (raw.plan.acceptance.clauses[1] as Record<string, unknown>).text = "Reworded clause.";
    writeFile(path, raw);
    const result = complete(path);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/text of clause\.2 changed.*re-mint/);
  });
});

describe("scope:complete restamp replays acceptance-disposition grants (#6343 review)", () => {
  it("restamps a completed deferral while the clause text matches and refuses after it changed", () => {
    const base = mkdtempSync(join(tmpdir(), "scope-6318-restamp-"));
    try {
      const main = join(base, "main");
      mkdirSync(main);
      for (const args of [
        ["init", "-q"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "test"],
      ]) {
        execFileSync("git", args, { cwd: main });
      }
      for (const folder of ["active", "completed"]) {
        mkdirSync(join(main, "xbrief", folder), { recursive: true });
      }
      mkdirSync(join(main, "src"), { recursive: true });
      writeFileSync(join(main, "src", "product.txt"), "v1\n", "utf8");
      const name = "2026-11-15-6318-restamp.xbrief.json";
      const body = "deft-story: 6318";
      const sha = "6340".repeat(10);
      writeFile(join(main, "xbrief", "active", name), {
        xBRIEFInfo: { version: "0.8" },
        plan: {
          id: "github.issue.6318",
          title: "deferral story",
          status: "running",
          references: [
            {
              uri: "https://github.com/deftai/directive/issues/6318",
              type: "x-xbrief/github-issue",
            },
          ],
          metadata: {
            kind: "story",
            swarm: { file_scope: ["src/product.txt"], verify_commands: ["task check"] },
          },
          items: [
            {
              id: "clause.1",
              title: "Merge tip ancestry",
              status: "pending",
              "x-directive/requires": "merge",
            },
          ],
          acceptance: {
            commands: [],
            none_stated: true,
            source_rung: "derived",
            ambiguity_attestation: "none_found",
            clauses: [
              {
                id: 1,
                text: "Merge tip ancestry",
                artifact_path: "src/product.txt",
                ambiguous: false,
              },
              { id: 2, text: "Deferred clause text.", artifact_path: null, ambiguous: false },
            ],
          },
        },
      });
      const minted = mintAcceptanceDispositionTemplateGrant({
        projectRoot: main,
        planRef: "github.issue.6318",
        storyIds: ["clause.2"],
        deferredTo: "#6400",
        reason: "operator correction",
        now: new Date("2026-11-15T12:00:00.000Z"),
      });
      if (!minted.ok) throw new Error(minted.reason);
      const complete = (path: string) =>
        runTransition("complete", path, new Date("2026-11-15T12:00:00.000Z"), {
          runGit: withCheckoutMergeTree((_cwd, args) => {
            const joined = args.join(" ");
            if (args[0] === "show") return { code: 128, stdout: "", stderr: "no path" };
            if (joined.includes("rev-parse") && joined.includes("origin/")) {
              return { code: 0, stdout: "deliverytip", stderr: "" };
            }
            if (joined.includes("symbolic-ref")) {
              return { code: 0, stdout: "origin/master", stderr: "" };
            }
            return { code: 0, stdout: "", stderr: "" };
          }, sha),
          fetchPrPayload: (n: number) =>
            n === 6340
              ? {
                  merged_at: "2026-11-15T10:00:00Z",
                  merge_commit_sha: sha,
                  base: { ref: "master" },
                  head: { sha: "headsha" },
                  body,
                }
              : null,
          fetchClosingPrRefs: () => ({ ok: true, refs: [] }),
          fetchClosingIssueIds: () => [{ repository: "deftai/directive", issueNumber: 6318 }],
          mergeTimeForge: staticMergeTimeForge({
            merged: [{ number: 6340, mergedAt: "2026-11-15T10:00:00Z", body, lastEditedAt: null }],
          }),
          deliveryEvidence: { prNumber: 6340, mergeCommit: sha, mergedAt: "2026-11-15T10:00:00Z" },
          acceptanceRunner: () => ({ exitCode: 0, stdout: "ok", stderr: "" }),
        });
      const first = complete(join(main, "xbrief", "active", name));
      expect(first.ok, first.message).toBe(true);
      const done = join(main, "xbrief", "completed", name);
      const replay = complete(done);
      expect(replay.ok, replay.message).toBe(true);
      expect(replay.message).toMatch(/Restamped/);
      const raw = JSON.parse(readFileSync(done, "utf8")) as {
        plan: { acceptance: { clauses: Record<string, unknown>[] } };
      };
      (raw.plan.acceptance.clauses[1] as Record<string, unknown>).text = "Reworded clause.";
      writeFile(done, raw);
      const refused = complete(done);
      expect(refused.ok).toBe(false);
      expect(refused.message).toMatch(
        /restamp\): the text of clause\.2 changed.*mint a replacement for the completed brief/,
      );
      // Recovery: a replacement minted for the completed brief lets the restamp pass.
      const replacement = mintAcceptanceDispositionTemplateGrant({
        projectRoot: main,
        planRef: "github.issue.6318",
        storyIds: ["clause.2"],
        deferredTo: "#6400",
        reason: "operator correction after rewording",
        now: new Date("2026-11-15T12:00:01.000Z"),
      });
      if (!replacement.ok) throw new Error(replacement.reason);
      const recovered = complete(done);
      expect(recovered.ok, recovered.message).toBe(true);
      expect(readFileSync(done, "utf8")).toContain(replacement.grant.id);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("scope:complete plan cursor catch-up (#6205)", () => {
  let root = "";
  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
      root = "";
    }
  });

  /** Plan whose first entry is the story completed by writeVbrief's default name. */
  function seedPlan(at: string, body?: string): string {
    const path = join(at, ".deft", "plan-sequence.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      body ??
        JSON.stringify({
          sequence_id: "seq",
          sequence_kind: "swarm",
          entries: [
            { id: "story", kind: "story", status: "pending" },
            { id: "next-story", kind: "story", status: "pending" },
          ],
          current_index: 0,
          batching_allowed: false,
          continuation_past_final: false,
          exhausted: false,
          authorized_by: "operator",
          created_at: "2026-11-16T00:00:00Z",
          updated_at: "2026-11-16T00:00:00Z",
          generation: 1,
          source_revision: "",
        }),
    );
    return path;
  }

  const untracked = { isPlanTracked: () => false };

  it("clause.6: prints one advanced line and moves the stored cursor", () => {
    root = makeRepo();
    const plan = seedPlan(root);
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("complete", file, undefined, { planAdvanceSeams: untracked });
    expect(result.ok, result.message).toBe(true);
    const lines = result.message.split("\n").filter((l) => l.startsWith("plan-sequence:"));
    expect(lines).toEqual([
      "plan-sequence: advanced (current story:next-story index=1 generation=2)",
    ]);
    expect(JSON.parse(readFileSync(plan, "utf8")).current_index).toBe(1);
  });

  it("clause.5 / clause.7: a store failure during completion leaves the completion in place", () => {
    root = makeRepo();
    const plan = seedPlan(root);
    const before = readFileSync(plan, "utf8");
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("complete", file, undefined, {
      planAdvanceSeams: {
        ...untracked,
        writePlan: () => ({
          ok: false,
          code: "persist-error",
          current_generation: 1,
          source_revision: "",
          message: "injected plan write failure",
        }),
      },
    });
    expect(result.ok, result.message).toBe(true);
    expect(result.message).toContain("plan-sequence: store-failed (injected plan write failure");
    expect(existsSync(join(root, "xbrief", "completed", "2026-01-01-story.xbrief.json"))).toBe(
      true,
    );
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(plan, "utf8")).toBe(before);
  });

  it("clause.5: an unreadable plan never fails the completion", () => {
    root = makeRepo();
    seedPlan(root, "{not json");
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("complete", file);
    expect(result.ok, result.message).toBe(true);
    expect(result.message).toMatch(/plan-sequence: store-failed \(/);
  });

  it("clause.6: prints no-sequence without a plan file", () => {
    root = makeRepo();
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("complete", file);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("plan-sequence: no-sequence");
  });

  it("clause.6: a restamp of a completed brief reports and attempts the same catch-up", () => {
    root = makeRepo();
    const plan = seedPlan(root);
    const done = writeVbrief(root, "completed", "completed");
    const result = runTransition("complete", done, undefined, { planAdvanceSeams: untracked });
    expect(result.ok, result.message).toBe(true);
    expect(result.message).toContain("Restamped");
    expect(result.message).toContain("plan-sequence: advanced (current story:next-story");
    expect(JSON.parse(readFileSync(plan, "utf8")).current_index).toBe(1);
  });

  it("clause.5: scope:cancel does not read the plan", () => {
    root = makeRepo();
    seedPlan(root, "{not json");
    const file = writeVbrief(root, "active", "running");
    const result = runTransition("cancel", file, undefined, {
      skipCancelShippedOriginRefuse: true,
    });
    expect(result.ok, result.message).toBe(true);
    expect(result.message).not.toContain("plan-sequence:");
  });
});
