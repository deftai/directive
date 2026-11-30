import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateAlwaysOnNamedMergeGate } from "../pr-wait-mergeable/semantic-green.js";
import { probeOnce } from "../pr-watch/probe.js";
import { type ComputeGateOptions, computeGateResult } from "./compute.js";
import { isMergeReady } from "./evaluate.js";
import { exitCodeFor, printHuman } from "./output.js";
import { MERGE_READY_NO_REVIEWER_FAILURE } from "./reviewer-presence.js";
import type { RunGhFn } from "./types.js";

/** Hermetic Greptile suites must opt out of closeout explicitly (#3875). */
function computeGate(
  prNumber: number,
  repo: string | null,
  runGh: RunGhFn,
  options: ComputeGateOptions = {},
) {
  return computeGateResult(prNumber, repo, runGh, {
    skipCloseoutAttestable: true,
    skipNamedMergeGate: true,
    ...options,
  });
}

const HEAD = "abc1234567890def1234567890abcdef12345678";
const OLD = "1111111111111111111111111111111111111111";

const GREEN_CHECKS = JSON.stringify({
  check_runs: [{ name: "TypeScript (build + lint)", status: "completed", conclusion: "success" }],
});

function cleanGreptileBody(sha: string): string {
  return (
    "## Greptile Summary\n\n**Confidence Score: 5/5**\n\n" +
    `Last reviewed commit: [x](https://github.com/deftai/directive/commit/${sha})\n`
  );
}

const GREEN_THREADS = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [],
        },
      },
    },
  },
});

interface FakeOpts {
  readonly commentBody?: string;
  readonly mergeableState?: string;
  readonly mergeable?: boolean | null;
  readonly checks?: string;
  readonly reviewThreads?: string;
}

function fakeRunGh(opts: FakeOpts): RunGhFn {
  const checks = opts.checks ?? GREEN_CHECKS;
  const reviewThreads = opts.reviewThreads ?? GREEN_THREADS;
  return (cmd) => {
    const joined = cmd.join(" ");
    if (joined.includes("graphql")) {
      if (opts.reviewThreads === "") {
        return { returncode: 1, stdout: "", stderr: "graphql unavailable" };
      }
      return { returncode: 0, stdout: reviewThreads, stderr: "" };
    }
    if (joined.includes("headRefOid")) {
      return { returncode: 0, stdout: `${HEAD}\n`, stderr: "" };
    }
    if (joined.includes("/comments")) {
      return { returncode: 0, stdout: opts.commentBody ?? "", stderr: "" };
    }
    if (joined.includes("/check-runs")) {
      return { returncode: 0, stdout: checks, stderr: "" };
    }
    // No rulesets / classic protection configured (soft-empty inventory).
    if (joined.includes("/rules/branches/") || joined.includes("/protection")) {
      return { returncode: 1, stdout: "", stderr: "HTTP 404: Not Found" };
    }
    if (joined.includes("/pulls/")) {
      return {
        returncode: 0,
        stdout: JSON.stringify({
          state: "open",
          merged: false,
          mergeable: opts.mergeable ?? true,
          mergeable_state: opts.mergeableState ?? "clean",
          head: { sha: HEAD },
          base: { ref: "master" },
        }),
        stderr: "",
      };
    }
    return { returncode: 1, stdout: "", stderr: `unexpected: ${joined}` };
  };
}

describe("computeGateResult #2260 reconciliation", () => {
  let emptyReviewersRoot = "";
  afterEach(() => {
    if (emptyReviewersRoot.length > 0) {
      rmSync(emptyReviewersRoot, { recursive: true, force: true });
      emptyReviewersRoot = "";
    }
  });

  it("merges when verdict is ABSENT but GitHub is CLEAN + MERGEABLE", () => {
    const result = computeGate(
      2258,
      "deftai/directive",
      fakeRunGh({ commentBody: "", mergeableState: "clean", mergeable: true }),
    );
    expect(result.via).toBe("primary");
    expect(result.failures).toEqual([]);
    const override = (result.partialData as Record<string, unknown>).verdict_override as Record<
      string,
      unknown
    >;
    expect(override.reason).toBe("verdict-absent");
    const mergeability = (result.partialData as Record<string, unknown>).mergeability as Record<
      string,
      unknown
    >;
    expect(mergeability.mergeable_state).toBe("clean");
  });

  it("merges when verdict is STALE (rebased head SHA) but GitHub is CLEAN", () => {
    const result = computeGate(
      2258,
      "deftai/directive",
      fakeRunGh({ commentBody: cleanGreptileBody(OLD), mergeableState: "clean", mergeable: true }),
    );
    expect(result.failures).toEqual([]);
    const override = (result.partialData as Record<string, unknown>).verdict_override as Record<
      string,
      unknown
    >;
    expect(override.reason).toBe("verdict-stale-head-sha");
  });

  it("keeps no-reviewer failure when verdict is absent and GitHub is CLEAN (#3630)", () => {
    emptyReviewersRoot = mkdtempSync(join(tmpdir(), "merge-ready-reviewers-"));
    mkdirSync(join(emptyReviewersRoot, "xbrief"), { recursive: true });
    writeFileSync(
      join(emptyReviewersRoot, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      JSON.stringify({
        plan: { title: "P", status: "running", policy: { review: { reviewers: [] } } },
      }),
      "utf8",
    );
    const result = computeGate(
      3630,
      "deftai/directive",
      fakeRunGh({ commentBody: "", mergeableState: "clean", mergeable: true }),
      { projectRoot: emptyReviewersRoot },
    );
    expect(result.failures).toContain(MERGE_READY_NO_REVIEWER_FAILURE);
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
    expect((result.partialData as Record<string, unknown>).reviewer_ready_state).toBe(
      "no_reviewer_installed",
    );
    expect(printHuman(result)).toContain("MERGE-BLOCKED");
    expect(printHuman(result)).not.toContain("Result: MERGE-READY");
    expect(exitCodeFor(result)).toBe(1);
  });

  it("does NOT merge when verdict absent but GitHub is UNSTABLE (not clean)", () => {
    const result = computeGate(
      2258,
      "deftai/directive",
      fakeRunGh({ commentBody: "", mergeableState: "unstable", mergeable: true }),
    );
    expect(result.failures.length).toBeGreaterThan(0);
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
    const mergeability = (result.partialData as Record<string, unknown>).mergeability as Record<
      string,
      unknown
    >;
    expect(mergeability.mergeable_state).toBe("unstable");
  });

  it("does NOT merge stale P0/P1 even when GitHub is CLEAN (#2382)", () => {
    const body =
      "## Greptile Summary\n\n**Confidence Score: 5/5**\n\n" +
      `Last reviewed commit: [x](https://github.com/deftai/directive/commit/${OLD})\n` +
      '### P0 findings (1)\n<img alt="P0" />\n';
    const result = computeGate(
      2258,
      "deftai/directive",
      fakeRunGh({ commentBody: body, mergeableState: "clean", mergeable: true }),
    );
    expect(result.failures.length).toBeGreaterThan(0);
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
  });

  it("merges when Greptile excluded-author skip is present and CI is green (#2375)", () => {
    const body = "<!-- greptile-status --> PR author is in the excluded authors list.";
    const result = computeGate(
      2352,
      "deftai/directive",
      fakeRunGh({ commentBody: body, mergeableState: "clean", mergeable: true }),
    );
    expect(result.failures).toEqual([]);
    expect(result.verdict.excludedAuthor).toBe(true);
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
  });

  it("does NOT merge a genuine P0/P1 on the current head even when GitHub is CLEAN", () => {
    const body =
      "## Greptile Summary\n\n**Confidence Score: 5/5**\n\n" +
      `Last reviewed commit: [x](https://github.com/deftai/directive/commit/${HEAD})\n` +
      '### P0 findings (1)\n<img alt="P0" />\n';
    const result = computeGate(
      2258,
      "deftai/directive",
      fakeRunGh({ commentBody: body, mergeableState: "clean", mergeable: true }),
    );
    expect(result.failures.length).toBeGreaterThan(0);
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
  });

  it("respects disableMergeabilityReconcile", () => {
    const result = computeGate(
      2258,
      "deftai/directive",
      fakeRunGh({ commentBody: "", mergeableState: "clean", mergeable: true }),
      { disableMergeabilityReconcile: true },
    );
    expect(result.failures.length).toBeGreaterThan(0);
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
  });

  it("clean canonical verdict + green CI still merges via existing path", () => {
    const result = computeGate(
      2258,
      "deftai/directive",
      fakeRunGh({ commentBody: cleanGreptileBody(HEAD), mergeableState: "clean", mergeable: true }),
    );
    expect(result.failures).toEqual([]);
    // No override needed — the verdict itself was clean.
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
    const mergeability = (result.partialData as Record<string, unknown>).mergeability as Record<
      string,
      unknown
    >;
    expect(mergeability.mergeable).toBe(true);
    expect(mergeability.mergeable_state).toBe("clean");
    expect(printHuman(result)).toContain("Result: MERGE-READY");
    expect(exitCodeFor(result)).toBe(0);
  });

  it("reads an older failed run and a newer passed run the same as pr:watch (#6336)", () => {
    const checks = JSON.stringify({
      check_runs: [
        {
          id: 1,
          name: "closing-keywords",
          status: "completed",
          conclusion: "failure",
          app: { id: 15368 },
        },
        {
          id: 2,
          name: "closing-keywords",
          status: "completed",
          conclusion: "success",
          app: { id: 15368 },
        },
      ],
    });
    const runGh = fakeRunGh({ commentBody: cleanGreptileBody(HEAD), checks });
    const merge = computeGate(6336, "deftai/directive", runGh);
    expect(merge.failures).toEqual([]);
    const ci = (merge.partialData as Record<string, unknown>).ci as Record<string, unknown>;
    expect(ci.ready_state).toBe("ready");
    const watch = probeOnce(6336, "deftai/directive", runGh);
    expect(watch.ciReadyState).toBe(ci.ready_state);
    expect(watch.ciFailures).toBe(0);
    expect(watch.ciFailedChecks).toEqual([]);
  });

  it("does not MERGE-READY an empty failure list when GitHub is not clean (#4883)", () => {
    const result = computeGate(
      4883,
      "deftai/directive",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "dirty",
        mergeable: false,
      }),
    );
    expect(result.via).toBe("primary");
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.failures.join(" ")).toContain("not MERGE-READY");
    expect(result.failures.join(" ")).toContain("mergeable=false");
    expect(result.failures.join(" ")).toContain("mergeable_state=dirty");
    expect(result.failures.join(" ")).not.toContain("fallback2 is a coarse signal");
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
    const mergeability = (result.partialData as Record<string, unknown>).mergeability as Record<
      string,
      unknown
    >;
    expect(mergeability.mergeable).toBe(false);
    expect(mergeability.mergeable_state).toBe("dirty");
    const human = printHuman(result);
    expect(human).toContain("Result: MERGE-BLOCKED");
    expect(human).not.toContain("Result: MERGE-READY");
    expect(exitCodeFor(result)).toBe(1);
  });

  it("does not MERGE-READY when mergeable is true but mergeable_state is not clean (#4883)", () => {
    const result = computeGate(
      4883,
      "deftai/directive",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "unstable",
        mergeable: true,
      }),
    );
    expect(result.via).toBe("primary");
    expect(result.failures.join(" ")).toContain("mergeable_state=unstable");
    expect(result.failures.join(" ")).not.toContain("fallback2 is a coarse signal");
  });

  it("does not MERGE-READY an excluded-author skip when GitHub is not clean (#4883)", () => {
    const body = "<!-- greptile-status --> PR author is in the excluded authors list.";
    const result = computeGate(
      4883,
      "deftai/directive",
      fakeRunGh({ commentBody: body, mergeableState: "dirty", mergeable: false }),
    );
    expect(result.verdict.excludedAuthor).toBe(true);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.failures.join(" ")).not.toContain("fallback2 is a coarse signal");
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
  });

  it("reuses fetchMergeabilityFn on the empty-failure return (#4883)", () => {
    let called = false;
    const result = computeGate(
      4883,
      "deftai/directive",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "clean",
        mergeable: true,
      }),
      {
        fetchMergeabilityFn: () => {
          called = true;
          return { mergeableState: "dirty", mergeable: false, error: null };
        },
      },
    );
    expect(called).toBe(true);
    expect(result.via).toBe("primary");
    expect(result.failures.length).toBeGreaterThan(0);
    const mergeability = (result.partialData as Record<string, unknown>).mergeability as Record<
      string,
      unknown
    >;
    expect(mergeability.mergeable).toBe(false);
    expect(mergeability.mergeable_state).toBe("dirty");
  });

  it("does not read mergeability when CI already blocks an empty review list (#4883)", () => {
    let called = false;
    const result = computeGate(
      4883,
      "deftai/directive",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "dirty",
        mergeable: false,
      }),
      {
        requiredContexts: ["TypeScript (build + lint)", "terraform-plan"],
        fetchMergeabilityFn: () => {
          called = true;
          return { mergeableState: "clean", mergeable: true, error: null };
        },
      },
    );
    expect(called).toBe(false);
    expect(result.failures.join(" ")).toContain("ci_absent_required");
    expect((result.partialData as Record<string, unknown>).mergeability).toBeUndefined();
  });

  it("fails closed on green CI when a required workflow has no run on HEAD (#7601)", () => {
    const result = computeGate(
      7601,
      "deftai/directive",
      fakeRunGh({ commentBody: cleanGreptileBody(HEAD), mergeableState: "clean", mergeable: true }),
      {
        requiredWorkflows: {
          absences: [
            {
              label: "workflow .github/workflows/x.yml (ruleset 1)",
              remediation: "Push a new commit.",
            },
          ],
          unknown: "",
        },
      },
    );
    expect(result.failures.join(" ")).toContain(".github/workflows/x.yml");
    const ci = (result.partialData as Record<string, unknown>).ci as Record<string, unknown>;
    expect(ci.ready_state).toBe("ci_absent_required");
    expect(ci.absent_required).toEqual(["workflow .github/workflows/x.yml (ruleset 1)"]);
  });

  it("fails closed on green observed CI when ruleset required context is absent (#3234)", () => {
    const result = computeGate(
      3234,
      "deftai/directive",
      fakeRunGh({ commentBody: cleanGreptileBody(HEAD), mergeableState: "clean", mergeable: true }),
      {
        requiredContexts: [
          "TypeScript (build + lint)",
          "terraform-plan",
          "terraform-apply-staging",
        ],
      },
    );
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.failures.join(" ")).toContain("ci_absent_required");
    expect(result.failures.join(" ")).toContain("terraform-plan");
    const ci = (result.partialData as Record<string, unknown>).ci as Record<string, unknown>;
    expect(ci.ready_state).toBe("ci_absent_required");
    expect(ci.absent_required).toEqual(["terraform-plan", "terraform-apply-staging"]);
    expect(ci.required_contexts).toEqual([
      "TypeScript (build + lint)",
      "terraform-plan",
      "terraform-apply-staging",
    ]);
  });

  it("stays merge-ready when injected required contexts are all observed green (#3234)", () => {
    const result = computeGate(
      3234,
      "deftai/directive",
      fakeRunGh({ commentBody: cleanGreptileBody(HEAD), mergeableState: "clean", mergeable: true }),
      {
        requiredContexts: ["TypeScript (build + lint)"],
      },
    );
    expect(result.failures).toEqual([]);
    const ci = (result.partialData as Record<string, unknown>).ci as Record<string, unknown>;
    expect(ci.ready_state).toBe("ready");
    expect(ci.absent_required).toEqual([]);
  });

  it("resolves required contexts via fetchRequiredContextsFn seam (#3234)", () => {
    let branchSeen = "";
    const result = computeGate(
      3234,
      "deftai/directive",
      fakeRunGh({ commentBody: cleanGreptileBody(HEAD), mergeableState: "clean", mergeable: true }),
      {
        fetchRequiredContextsFn: (_repo, branch) => {
          branchSeen = branch;
          return {
            contexts: [{ name: "TypeScript (build + lint)" }, { name: "terraform-plan" }],
            sources: ["rulesets"],
            error: "",
            resolutionFailed: false,
          };
        },
      },
    );
    expect(branchSeen).toBe("master");
    expect(result.failures.join(" ")).toContain("terraform-plan");
    const ci = (result.partialData as Record<string, unknown>).ci as Record<string, unknown>;
    expect(ci.ready_state).toBe("ci_absent_required");
    expect(ci.required_contexts_source).toBe("rulesets");
    expect(ci.required_contexts_base_ref).toBe("master");
  });

  it("does not discard ci_absent_required under soft-verdict CLEAN reconciliation (#3234)", () => {
    const result = computeGate(
      3234,
      "deftai/directive",
      // Absent Greptile verdict → soft block; GitHub CLEAN would previously
      // wipe CI failures via #2260 reconciliation.
      fakeRunGh({ commentBody: "", mergeableState: "clean", mergeable: true }),
      {
        requiredContexts: ["TypeScript (build + lint)", "terraform-plan"],
      },
    );
    expect(result.failures.join(" ")).toContain("ci_absent_required");
    expect(result.failures.join(" ")).toContain("terraform-plan");
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
    const ci = (result.partialData as Record<string, unknown>).ci as Record<string, unknown>;
    expect(ci.ready_state).toBe("ci_absent_required");
  });

  it("fails closed when required-context inventory resolution fails (#3234)", () => {
    const result = computeGate(
      3234,
      "deftai/directive",
      fakeRunGh({ commentBody: cleanGreptileBody(HEAD), mergeableState: "clean", mergeable: true }),
      {
        fetchRequiredContextsFn: () => ({
          contexts: [],
          sources: [],
          error: "rules/branches parse: Unexpected token",
          resolutionFailed: true,
        }),
      },
    );
    expect(result.failures.join(" ")).toContain("could not be resolved");
    expect(result.failures.join(" ")).toContain("#3234");
    const ci = (result.partialData as Record<string, unknown>).ci as Record<string, unknown>;
    expect(ci.ready_state).toBe("blocked");
    expect(ci.required_contexts_resolution_failed).toBe(true);
  });

  it("uses injectable fetchMergeabilityFn seam", () => {
    let called = false;
    const result = computeGate(
      2258,
      "deftai/directive",
      fakeRunGh({ commentBody: "", mergeableState: "unstable", mergeable: false }),
      {
        fetchMergeabilityFn: () => {
          called = true;
          return { mergeableState: "clean", mergeable: true, error: null };
        },
      },
    );
    expect(called).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it("blocks merge-ready when summary is clean but unresolved inline P1 remains (#2620)", () => {
    const inlineP1Body =
      '<img alt="P1" src="https://greptile-static-assets.s3.amazonaws.com/badges/p1.svg?v=9" align="top"> ' +
      "**Path traversal via `..` in owner/repo segments**";
    const reviewThreads = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  isResolved: false,
                  isOutdated: false,
                  comments: {
                    nodes: [
                      {
                        author: { login: "greptile-apps" },
                        body: inlineP1Body,
                        path: "server/src/register/github.ts",
                        commit: { oid: HEAD },
                        originalCommit: { oid: HEAD },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    });
    const result = computeGate(
      120,
      "deftai/statusreport",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "clean",
        mergeable: true,
        reviewThreads,
      }),
    );
    expect(result.failures.some((f) => f.includes("unresolved inline P1"))).toBe(true);
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
  });

  it("fails closed when inline reviewThreads fetch errors on a clean summary (#2620)", () => {
    const result = computeGate(
      120,
      "deftai/directive",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        reviewThreads: "",
      }),
    );
    expect(
      result.failures.some((f) => f.includes("Could not verify Greptile inline review comments")),
    ).toBe(true);
    expect((result.partialData as Record<string, unknown>).verdict_override).toBeUndefined();
  });
});

describe("pr:merge-ready closeout invoker (#3875)", () => {
  it("refuses a Greptile-clean verdict when closeout reports unattested criteria", () => {
    const result = computeGateResult(
      3875,
      "deftai/directive",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "clean",
        mergeable: true,
      }),
      {
        skipCi: true,
        skipSlizard: true,
        closeoutAttestableFn: () => ({
          code: 1,
          message: "verify:pr-closeout-attestable: PR #3875 closes #3609, leaving 5 unattested",
        }),
      },
    );
    expect(isMergeReady(result.failures)).toBe(false);
    expect(result.failures.some((f) => f.includes("unattested"))).toBe(true);
    expect((result.partialData as Record<string, unknown>).closeout_attestable).toEqual({
      code: 1,
      message: "verify:pr-closeout-attestable: PR #3875 closes #3609, leaving 5 unattested",
    });
  });

  it("surfaces closeout config errors as via=error", () => {
    const result = computeGateResult(
      3875,
      "deftai/directive",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "clean",
        mergeable: true,
      }),
      {
        skipCi: true,
        skipSlizard: true,
        closeoutAttestableFn: () => ({
          code: 2,
          message: "verify:pr-closeout-attestable: working tree HEAD is not PR head",
        }),
      },
    );
    expect(result.via).toBe("error");
    expect(result.error).toContain("not PR head");
  });

  it("keeps Greptile-clean when closeout is clean", () => {
    const result = computeGateResult(
      3875,
      "deftai/directive",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "clean",
        mergeable: true,
      }),
      {
        skipCi: true,
        skipSlizard: true,
        skipNamedMergeGate: true,
        closeoutAttestableFn: () => ({ code: 0, message: "ok" }),
      },
    );
    expect(isMergeReady(result.failures)).toBe(true);
  });

  it("does not skip named Merge gate solely because VITEST=true", () => {
    const prev = process.env.VITEST;
    process.env.VITEST = "true";
    try {
      const result = computeGateResult(
        3875,
        "deftai/directive",
        fakeRunGh({
          commentBody: cleanGreptileBody(HEAD),
          mergeableState: "clean",
          mergeable: true,
        }),
        {
          skipCi: true,
          skipSlizard: true,
          // Keep closeout on so this is not the Greptile-only conjunct.
          skipCloseoutAttestable: false,
          closeoutAttestableFn: () => ({ code: 0, message: "ok" }),
          namedMergeGateFn: () => ({
            ok: false,
            outcome: "master-merge-gate-red",
            exitCode: 1,
            error: "named Merge gate red under vitest (#6071)",
            status: null,
            hotfix: null,
          }),
        },
      );
      expect(isMergeReady(result.failures)).toBe(false);
      expect(result.failures.some((f) => f.includes("named Merge gate"))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.VITEST;
      else process.env.VITEST = prev;
    }
  });

  it("admits consumer merge-ready when Merge gate (task check) is absent (#6071)", () => {
    const result = computeGateResult(
      3875,
      "acme/app",
      fakeRunGh({
        commentBody: cleanGreptileBody(HEAD),
        mergeableState: "clean",
        mergeable: true,
        checks: GREEN_CHECKS,
      }),
      {
        skipCi: true,
        skipSlizard: true,
        skipCloseoutAttestable: false,
        closeoutAttestableFn: () => ({ code: 0, message: "ok" }),
        namedMergeGateFn: (prNumber, repo, opts) =>
          evaluateAlwaysOnNamedMergeGate(prNumber, repo, {
            ...opts,
            tipSha: HEAD,
            // No Merge gate (task check) — consumer contract skip.
            checkRuns: [
              {
                name: "TypeScript (build + lint)",
                status: "completed",
                conclusion: "success",
              },
            ],
          }),
      },
    );
    expect(isMergeReady(result.failures)).toBe(true);
  });
});
