import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REST_SHARED_ROW_BUDGET, restSearchIssues } from "../scm/gh-rest.js";
import { feedbackFileMain, parseFeedbackFileArgs, runFeedbackFile } from "./feedback-file.js";
import {
  buildFeedbackSearchQuery,
  extractDedupeSearchTerms,
  FEEDBACK_EXPANSIVE_MAX_PAGES,
  FEEDBACK_EXPANSIVE_RAW_ROW_BUDGET,
  rankDuplicateCandidates,
  runDefaultAdvisorySearch,
  runExpansiveFeedbackDedup,
  sanitizeCandidateLine,
  validateRepoIssueRow,
} from "./feedback-file-dedupe.js";

const tempDirs: string[] = [];

function makeConsumerRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "deft-5982-consumer-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "xbrief"), { recursive: true });
  writeFileSync(
    join(dir, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
    JSON.stringify({
      vBRIEFInfo: { version: "0.8" },
      plan: {
        id: "consumer-test",
        title: "Consumer Test",
        status: "running",
        policy: {
          valueFeedback: {
            enabled: true,
            emitEvents: true,
            sessionLine: true,
            upstreamPrompt: true,
          },
        },
        items: [],
      },
    }),
    "utf8",
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  delete process.env.DEFT_NO_NETWORK;
});

describe("feedback-file-dedupe (#5982)", () => {
  it("extracts prioritized literal terms and neutralizes hostile GitHub search syntax", () => {
    const terms = extractDedupeSearchTerms({
      summary: 'is:pr repo:evil/other "OR" write-fence.ts fails on ENOENT',
      actual: "task verify:routing rejects pi-coding-agent with author:attacker",
      context: "packages/core/src/policy/write-fence.ts --expansive",
    });
    const raws = terms.map((t) => t.raw);
    expect(raws).toContain("packages/core/src/policy/write-fence.ts");
    expect(raws).toContain("verify:routing");
    expect(raws.some((r) => /repo:evil|is:pr|author:attacker/i.test(r))).toBe(false);

    const { query } = buildFeedbackSearchQuery("deftai/directive", terms);
    expect(query).not.toBeNull();
    expect(query?.startsWith("repo:deftai/directive is:issue ")).toBe(true);
    expect(query?.length ?? 0).toBeLessThanOrEqual(200);
    expect(query).not.toContain("repo:evil/other");
    expect(query).not.toContain("is:pr");
  });

  it("restSearchIssues enforces fixed repo qualifier, excludes PRs and cross-repo URLs, and surfaces incomplete_results", () => {
    const runGhApiFn = vi.fn((args: readonly string[]) => {
      expect(args[0]).toBe("search/issues");
      const qArg = args.find((a) => a.startsWith("q=")) ?? "";
      expect(qArg).toContain("repo:deftai/directive is:issue");
      return {
        returncode: 0,
        stdout: JSON.stringify({
          total_count: 3,
          incomplete_results: true,
          items: [
            {
              number: 7753,
              state: "open",
              title: "feat(harness): first-class Pi host",
              html_url: "https://github.com/deftai/directive/issues/7753",
              body: "Pi host extension and verify:routing",
            },
            {
              number: 999,
              state: "open",
              title: "PR disguised as issue",
              html_url: "https://github.com/deftai/directive/issues/999",
              pull_request: { url: "https://api.github.com/repos/deftai/directive/pulls/999" },
            },
            {
              number: 888,
              state: "open",
              title: "Cross-repo injection",
              html_url: "https://github.com/evil/other/issues/888",
            },
          ],
        }),
        stderr: "",
      };
    });

    const res = restSearchIssues("deftai/directive", '"verify:routing"', {}, { runGhApiFn });
    expect(res.incompleteResults).toBe(true);
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.number).toBe(7753);
  });

  it("matches differently titled same-gap drafts, rejects common-token false positives, and applies deterministic issue-number tie-breaks", () => {
    const runGhApiFn = vi.fn(() => ({
      returncode: 0,
      stdout: JSON.stringify({
        total_count: 4,
        incomplete_results: false,
        items: [
          {
            number: 500,
            state: "open",
            title: "Unrelated issue about session framework",
            html_url: "https://github.com/deftai/directive/issues/500",
            body: "Just generic framework consumer project session error text.",
          },
          {
            number: 7753,
            state: "open",
            title: "feat(harness): first-class Pi host",
            html_url: "https://github.com/deftai/directive/issues/7753",
            body: "verify:routing reports pi-coding-agent unrecognized; no .pi deposit.\n# Heading\n---",
          },
          {
            number: 7100,
            state: "open",
            title: "Another Pi host candidate with identical score",
            html_url: "https://github.com/deftai/directive/issues/7100",
            body: "verify:routing reports pi-coding-agent unrecognized; no .pi deposit.",
          },
          {
            number: 6900,
            state: "closed",
            title: "Closed Pi host candidate with identical score",
            html_url: "https://github.com/deftai/directive/issues/6900",
            body: "verify:routing reports pi-coding-agent unrecognized; no .pi deposit.",
          },
        ],
      }),
      stderr: "",
    }));

    const search = runDefaultAdvisorySearch(
      "deftai/directive",
      {
        summary: "Pi agent extension lacks hook interception and routing identity",
        actual: "verify:routing says unrecognized for pi-coding-agent",
      },
      { seams: { runGhApiFn } },
    );

    expect(search.status).toBe("complete");
    // Common-token unrelated issue #500 filtered out
    expect(search.candidates.map((c) => c.number)).not.toContain(500);
    // Open issues ranked before closed; identical-score open issues tie-broken by ascending number (#7100 before #7753)
    expect(search.candidates.map((c) => c.number)).toEqual([7100, 7753, 6900]);
    // Hostile markdown in excerpt is fenced
    const c7753 = search.candidates.find((c) => c.number === 7753);
    expect(c7753?.excerpt).not.toMatch(/^# /m);
    expect(c7753?.excerpt).not.toMatch(/^---$/m);
  });

  it("sanitizes candidate titles and validates repository identity strictly", () => {
    expect(sanitizeCandidateLine("line1\nline2\t  line3")).toBe("line1 line2 line3");
    expect(
      validateRepoIssueRow(
        {
          number: 42,
          state: "open",
          title: "Evil",
          html_url: "https://github.com/other/repo/issues/42",
        },
        "deftai/directive",
      ),
    ).toBe("malformed");
    expect(
      rankDuplicateCandidates([
        { number: 12, state: "open", url: "u12", title: "t", matchReason: "r", score: 10 },
        { number: 5, state: "open", url: "u5", title: "t", matchReason: "r", score: 10 },
        { number: 2, state: "closed", url: "u2", title: "t", matchReason: "r", score: 10 },
      ]).map((c) => c.number),
    ).toEqual([5, 12, 2]);
  });

  it("runFeedbackFile surfaces advisory candidates without auto-commenting, fails closed on search error, discloses incomplete_results, and keeps DEFT_NO_NETWORK=1 offline", () => {
    const consumer = makeConsumerRepo();

    // 1. Advisory candidate surfaced in dry-run (never auto-comments; zero mutations)
    const advisoryCalls: string[][] = [];
    const advisoryResult = runFeedbackFile({
      projectRoot: consumer,
      summary: "Pi agent extension lacks hook interception",
      actual: "verify:routing says unrecognized for pi-coding-agent",
      dryRun: true,
      seams: {
        runGhApiFn: (args) => {
          advisoryCalls.push([...args]);
          if (args[0] === "search/issues") {
            return {
              returncode: 0,
              stdout: JSON.stringify({
                total_count: 1,
                incomplete_results: true,
                items: [
                  {
                    number: 7753,
                    state: "open",
                    title: "feat(harness): first-class Pi host",
                    html_url: "https://github.com/deftai/directive/issues/7753",
                    body: "verify:routing and pi-coding-agent support",
                  },
                ],
              }),
              stderr: "",
            };
          }
          return { returncode: 0, stdout: "[]", stderr: "" };
        },
      },
    });
    expect(advisoryResult.outcome).toBe("draft");
    expect(advisoryResult.searchStatus).toBe("incomplete");
    expect(advisoryResult.advisoryCandidates?.map((c) => c.number)).toEqual([7753]);
    expect(advisoryResult.duplicateUrl).toBeUndefined();
    expect(advisoryResult.message).toContain("#7753");
    expect(advisoryResult.message).toContain("incomplete");
    expect(advisoryCalls.some((c) => c.includes("POST"))).toBe(false);

    // 2. Online search HTTP/quota error blocks writes fail-closed
    const errorResult = runFeedbackFile({
      projectRoot: consumer,
      summary: "Pi agent extension lacks hook interception",
      actual: "verify:routing says unrecognized for pi-coding-agent",
      confirm: true,
      seams: {
        runGhApiFn: (args) => {
          if (args[0] === "search/issues") {
            return { returncode: 1, stdout: "", stderr: "HTTP 403 secondary rate limit" };
          }
          return { returncode: 0, stdout: "[]", stderr: "" };
        },
      },
    });
    expect(errorResult.outcome).toBe("error-network");
    expect(errorResult.exitCode).toBe(2);
    expect(errorResult.searchStatus).toBe("error");

    // 3. DEFT_NO_NETWORK=1 makes zero network calls and zero mutations
    process.env.DEFT_NO_NETWORK = "1";
    const offlineSpy = vi.fn();
    const offlineResult = runFeedbackFile({
      projectRoot: consumer,
      summary: "Pi agent extension lacks hook interception",
      confirm: true,
      seams: { runGhApiFn: offlineSpy },
    });
    expect(offlineSpy).not.toHaveBeenCalled();
    expect(offlineResult.outcome).toBe("draft");
    expect(offlineResult.searchStatus).toBe("skipped-offline");
  });

  it("--expansive uses dedicated high-headroom bounds (>10,000 PR-heavy raw rows), reports exact coverage, and fails closed on cap/error", () => {
    expect(FEEDBACK_EXPANSIVE_RAW_ROW_BUDGET).toBeGreaterThan(REST_SHARED_ROW_BUDGET);
    expect(FEEDBACK_EXPANSIVE_MAX_PAGES).toBeGreaterThan(100);

    // PR-heavy >10,000 raw-row fixture: 105 pages x 100 rows = 10,500 closed raw rows (104 pages of PRs + 1 page with 2 closed issues)
    // plus 1 page with 1 open issue => 10,501 total raw rows > REST_SHARED_ROW_BUDGET (10,000), reaching complete!
    const prPage = Array.from({ length: 100 }, (_, i) => ({
      number: 10000 + i,
      state: "closed",
      title: `PR #${i}`,
      html_url: `https://github.com/deftai/directive/pull/${10000 + i}`,
      pull_request: { url: "https://api.github.com/repos/deftai/directive/pulls/1" },
    }));

    const runGhApiFn = vi.fn((args: readonly string[]) => {
      const stateArg = args.find((a) => a.startsWith("state=")) ?? "";
      const pageArg = Number((args.find((a) => a.startsWith("page=")) ?? "page=1").slice(5));
      if (stateArg === "state=open") {
        if (pageArg === 1) {
          return {
            returncode: 0,
            stdout: JSON.stringify([
              {
                number: 7753,
                state: "open",
                title: "feat(harness): first-class Pi host",
                html_url: "https://github.com/deftai/directive/issues/7753",
                body: "verify:routing pi-coding-agent",
              },
            ]),
            stderr: "",
          };
        }
        return { returncode: 0, stdout: "[]", stderr: "" };
      }
      // Closed walk: 104 full PR pages + 1 final page with 2 real closed issues
      if (pageArg <= 104) {
        return { returncode: 0, stdout: JSON.stringify(prPage), stderr: "" };
      }
      if (pageArg === 105) {
        return {
          returncode: 0,
          stdout: JSON.stringify([
            {
              number: 420,
              state: "closed",
              title: "Historical closed issue",
              html_url: "https://github.com/deftai/directive/issues/420",
              body: "unrelated body",
            },
            {
              number: 421,
              state: "closed",
              title: "Older Pi routing investigation",
              html_url: "https://github.com/deftai/directive/issues/421",
              body: "verify:routing pi-coding-agent",
            },
          ]),
          stderr: "",
        };
      }
      return { returncode: 0, stdout: "[]", stderr: "" };
    });

    const expansive = runExpansiveFeedbackDedup(
      "deftai/directive",
      "[framework-gap] Pi extension missing hooks",
      {
        summary: "Pi extension missing hooks",
        actual: "verify:routing pi-coding-agent",
      },
      {},
      { runGhApiFn },
    );

    expect(expansive.search.status).toBe("complete");
    expect(expansive.search.coverage).toMatchObject({
      enumeratedOpen: 1,
      enumeratedClosed: 2,
      comparedOpen: 1,
      comparedClosed: 2,
      skipped: 0,
      complete: true,
      summary: "open 1, closed 2, nothing skipped",
    });
    expect(expansive.search.coverage?.rawRows).toBe(10403);
    expect(expansive.search.candidates.map((c) => c.number)).toContain(7753);
    expect(expansive.search.candidates.map((c) => c.number)).toContain(421);

    // Fail-closed when expansive cap is hit
    const consumer = makeConsumerRepo();
    const capped = runFeedbackFile({
      projectRoot: consumer,
      summary: "Pi extension missing hooks",
      actual: "verify:routing pi-coding-agent",
      expansive: true,
      expansiveMaxPages: 2,
      confirm: true,
      seams: { runGhApiFn },
    });
    expect(capped.outcome).toBe("error-network");
    expect(capped.exitCode).toBe(2);
    expect(capped.expansiveCoverage?.complete).toBe(false);
  });

  it("parses --expansive flag and exposes structured JSON fields via feedbackFileMain", () => {
    expect(parseFeedbackFileArgs(["--expansive", "--dry-run", "gap"]).expansive).toBe(true);
    const consumer = makeConsumerRepo();
    process.env.DEFT_NO_NETWORK = "1";
    let stdout = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    try {
      const code = feedbackFileMain([
        "--project-root",
        consumer,
        "--expansive",
        "--dry-run",
        "--json",
        "Pi gap summary",
      ]);
      expect(code).toBe(1);
      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      expect(parsed.dedupe_mode).toBe("expansive");
      expect(parsed.search_status).toBe("skipped-offline");
      expect(parsed.advisory_candidates).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});
