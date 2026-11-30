import { describe, expect, it } from "vitest";
import { evaluateCiGate } from "./ci-gate.js";
import {
  fetchRequiredWorkflowAbsences,
  REQUIRED_WORKFLOW_REMEDIATION,
  runPathMatchesWorkflow,
  runPathsFromRunsPayload,
  workflowsFromBranchRules,
} from "./required-workflows.js";
import type { RunGhFn, RunGhResult } from "./types.js";

const WF = ".github/workflows/audit-required.yml";

const RULES = [
  { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } },
  {
    type: "workflows",
    ruleset_id: 4242,
    parameters: { workflows: [{ path: WF, repository_id: 1, ref: "refs/heads/main" }] },
  },
];

function ok(body: unknown): RunGhResult {
  return { returncode: 0, stdout: JSON.stringify(body), stderr: "" };
}

function fail(stderr: string): RunGhResult {
  return { returncode: 1, stdout: "", stderr };
}

function fakeGh(rules: RunGhResult, runs: RunGhResult, calls: string[] = []): RunGhFn {
  return (cmd) => {
    const joined = cmd.join(" ");
    calls.push(joined);
    if (joined.includes("/rules/branches/")) return rules;
    if (joined.includes("/actions/runs")) return runs;
    return fail("unexpected call");
  };
}

describe("workflowsFromBranchRules (#7601)", () => {
  it("reads only workflows rules and keeps the ruleset id", () => {
    expect(workflowsFromBranchRules(RULES)).toEqual([{ path: WF, rulesetId: 4242 }]);
  });

  it("ignores malformed payloads", () => {
    expect(workflowsFromBranchRules({})).toEqual([]);
    expect(workflowsFromBranchRules([null, { type: "workflows" }])).toEqual([]);
  });
});

describe("runPathsFromRunsPayload (#7601)", () => {
  it("returns run paths and null for a bad shape", () => {
    expect(runPathsFromRunsPayload({ workflow_runs: [{ path: "a@b" }, { x: 1 }] })).toEqual([
      "a@b",
    ]);
    expect(runPathsFromRunsPayload([])).toBeNull();
    expect(runPathsFromRunsPayload({})).toBeNull();
  });
});

describe("runPathMatchesWorkflow (#7601)", () => {
  it("matches the exact file, an owner-prefixed path and a ref suffix only", () => {
    expect(runPathMatchesWorkflow(WF, WF)).toBe(true);
    expect(runPathMatchesWorkflow(`org/repo/${WF}@refs/heads/main`, WF)).toBe(true);
    expect(runPathMatchesWorkflow(`${WF}-backup.yml`, WF)).toBe(false);
    expect(runPathMatchesWorkflow(`x${WF}`, WF)).toBe(false);
  });
});

describe("fetchRequiredWorkflowAbsences paging (#7601)", () => {
  it("finds a required workflow on a later page of runs", () => {
    const pages: Record<string, unknown> = {
      "page=1": { total_count: 2, workflow_runs: [{ path: ".github/workflows/ci.yml" }] },
      "page=2": { total_count: 2, workflow_runs: [{ path: WF }] },
    };
    const runGh: RunGhFn = (cmd) => {
      const joined = cmd.join(" ");
      if (joined.includes("/rules/branches/")) return ok(RULES);
      const key = joined.includes("page=2") ? "page=2" : "page=1";
      return ok(pages[key]);
    };
    expect(fetchRequiredWorkflowAbsences("o/r", "main", "abc", runGh)).toEqual({
      absences: [],
      unknown: "",
    });
  });

  it("does not match a longer sibling workflow name", () => {
    const result = fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh(ok(RULES), ok({ workflow_runs: [{ path: `${WF}-backup.yml` }] })),
    );
    expect(result.absences).toHaveLength(1);
  });
});

describe("fetchRequiredWorkflowAbsences (#7601)", () => {
  it("returns the workflow path as absent when no run matches the head SHA", () => {
    const result = fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh(ok(RULES), ok({ workflow_runs: [{ path: ".github/workflows/ci.yml" }] })),
    );
    expect(result.unknown).toBe("");
    expect(result.absences).toHaveLength(1);
    expect(result.absences[0]?.label).toContain(WF);
    expect(result.absences[0]?.label).toContain("ruleset 4242");
    expect(result.absences[0]?.remediation).toBe(REQUIRED_WORKFLOW_REMEDIATION);
    expect(REQUIRED_WORKFLOW_REMEDIATION).toContain("merge_group");
    expect(REQUIRED_WORKFLOW_REMEDIATION).toContain("Push a new commit");
  });

  it("returns none when a run for the workflow exists, including an org path with a ref", () => {
    const result = fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh(ok(RULES), ok({ workflow_runs: [{ path: `org/repo/${WF}@refs/heads/main` }] })),
    );
    expect(result).toEqual({ absences: [], unknown: "" });
  });

  it("returns none on a 404 for the rules endpoint, without reading runs", () => {
    const calls: string[] = [];
    const result = fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh(fail("HTTP 404: Not Found"), ok({}), calls),
    );
    expect(result).toEqual({ absences: [], unknown: "" });
    expect(calls.some((c) => c.includes("/actions/runs"))).toBe(false);
  });

  it("returns none when there are no workflows rules, without reading runs", () => {
    const calls: string[] = [];
    const result = fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh(ok([RULES[0]]), ok({}), calls),
    );
    expect(result.absences).toEqual([]);
    expect(calls.some((c) => c.includes("/actions/runs"))).toBe(false);
  });

  it("returns unknown on a 403 for rules", () => {
    const result = fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh(fail("HTTP 403"), ok({})),
    );
    expect(result.absences).toEqual([]);
    expect(result.unknown).toContain("rules/branches");
  });

  it("returns unknown on a 403 for runs and on bad JSON", () => {
    const forbidden = fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh(ok(RULES), fail("HTTP 403")),
    );
    expect(forbidden.unknown).toContain("actions/runs");
    const badRules = fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh({ returncode: 0, stdout: "{", stderr: "" }, ok({})),
    );
    expect(badRules.unknown).toContain("parse");
    const badShape = fetchRequiredWorkflowAbsences("o/r", "main", "abc", fakeGh(ok(RULES), ok([])));
    expect(badShape.unknown).toContain("payload shape");
  });

  it("calls only REST paths through gh api (no graphql)", () => {
    const calls: string[] = [];
    fetchRequiredWorkflowAbsences(
      "o/r",
      "main",
      "abc",
      fakeGh(ok(RULES), ok({ workflow_runs: [] }), calls),
    );
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.startsWith("gh api repos/o/r/")).toBe(true);
      expect(call).not.toContain("graphql");
    }
  });
});

describe("evaluateCiGate with required workflows (#7601)", () => {
  const green = [
    {
      name: "ci",
      status: "completed",
      conclusion: "success",
      created_at: "2026-07-20T19:59:00.000Z",
      started_at: "2026-07-20T19:59:10.000Z",
    },
  ];

  it("returns ci_absent_required naming the workflow path and the remediation", () => {
    const result = evaluateCiGate(green, {
      requiredWorkflows: {
        absences: [
          { label: `workflow ${WF} (ruleset 4242)`, remediation: REQUIRED_WORKFLOW_REMEDIATION },
        ],
        unknown: "",
      },
    });
    expect(result.summary.ready_state).toBe("ci_absent_required");
    expect(result.summary.absent_required).toEqual([`workflow ${WF} (ruleset 4242)`]);
    const text = result.failures.join(" ");
    expect(text).toContain(WF);
    expect(text).toContain("merge_group");
  });

  it("returns blocked, not ready, when the inventory is unknown", () => {
    const result = evaluateCiGate(green, {
      requiredWorkflows: { absences: [], unknown: "rules/branches: HTTP 403" },
    });
    expect(result.summary.ready_state).toBe("blocked");
    expect(result.failures.join(" ")).toContain("unknown");
  });

  it("stays ready with no absences", () => {
    const result = evaluateCiGate(green, { requiredWorkflows: { absences: [], unknown: "" } });
    expect(result.summary.ready_state).toBe("ready");
    expect(result.failures).toEqual([]);
  });
});
