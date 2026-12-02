import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { restIssueView } from "../scm/gh-rest.js";
import {
  cacheRefreshClosed,
  detectRateLimit,
  FetchAllReportImpl,
  listOpenIssueNumbers,
  maybeSelfHealCache,
  probeCacheDrift,
  restIssueListPaginated,
  runFetchAll,
  StateRefreshReportImpl,
  setPaginatedLister,
  setSingleIssueFetcher,
  setSleepFn,
} from "./fetch.js";

describe("fetch-all", () => {
  it("detects rate limit stderr", () => {
    const [is429, retry] = detectRateLimit("HTTP 429\nRetry-After: 12\n");
    expect(is429).toBe(true);
    expect(retry).toBe(12);
  });

  it("runFetchAll uses paginated lister seam", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-fetch-"));
    const sleeps: number[] = [];
    setSleepFn((s) => sleeps.push(s));
    setPaginatedLister(() => [
      { number: 1, title: "t", body: "b", state: "open" },
      { number: 2, title: "t2", body: "b2", state: "open" },
    ]);
    try {
      const report = runFetchAll({
        repo: "deftai/directive",
        source: "github-issue",
        cacheRoot: root,
        delayMs: 0,
        batchSize: 1,
      });
      expect(report.issuesWritten).toBe(2);
      expect(report.issuesFailed).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      setPaginatedLister(restIssueListPaginated);
      setSleepFn(() => {});
    }
  });

  it("FetchAllReportImpl serialises legacy keys", () => {
    const report = new FetchAllReportImpl();
    report.issuesWritten = 1;
    report.alreadyFresh = 2;
    report.issuesFailed = 0;
    const json = JSON.parse(report.toJson()) as Record<string, unknown>;
    expect(json.succeeded).toBe(1);
    expect(json.skipped).toBe(2);
  });

  it("probeCacheDrift detects state and content drift", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-drift-"));
    const freshBase = join(root, "github-issue/deftai/directive/1");
    const staleBase = join(root, "github-issue/deftai/directive/2");
    mkdirSync(freshBase, { recursive: true });
    mkdirSync(staleBase, { recursive: true });
    writeFileSync(
      join(freshBase, "raw.json"),
      JSON.stringify({ number: 1, state: "open", title: "old", body: "b", labels: [] }),
      "utf8",
    );
    writeFileSync(
      join(freshBase, "meta.json"),
      JSON.stringify({ expires_at: "2099-01-01T00:00:00Z" }),
      "utf8",
    );
    writeFileSync(
      join(staleBase, "raw.json"),
      JSON.stringify({ number: 2, state: "open", title: "t", body: "b", labels: [] }),
      "utf8",
    );
    try {
      const drift = probeCacheDrift({
        repo: "deftai/directive",
        cacheRoot: root,
        listOpenFn: () => new Set([1]),
        fetchSingleFn: () => ({
          number: 1,
          state: "open",
          title: "new",
          body: "b",
          labels: [],
        }),
        isFreshFn: (metaPath) => metaPath.replace(/\\/g, "/").includes("/1/"),
      });
      expect(drift.stateDriftNumbers).toEqual([2]);
      expect(drift.contentDriftNumbers).toEqual([1]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache runs refresh when drift is present", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-"));
    const base = join(root, ".deft-cache/github-issue/deftai/directive/3");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 3, state: "open", title: "t", body: "b" }),
      "utf8",
    );
    let refreshed = false;
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => new Set<number>(),
        refreshFn: () => {
          refreshed = true;
          return new StateRefreshReportImpl();
        },
      });
      expect(result.skipped).toBe(false);
      expect(refreshed).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache skips when TTL fresh and no drift", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-skip-"));
    const cacheRoot = join(root, ".deft-cache");
    const base = join(cacheRoot, "github-issue/deftai/directive/4");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 4, state: "open", title: "t", body: "b" }),
      "utf8",
    );
    writeFileSync(
      join(cacheRoot, "self-heal-state.json"),
      JSON.stringify({ last_reconcile_at: new Date().toISOString() }),
      "utf8",
    );
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => new Set([4]),
        nowFn: () => new Date(),
      });
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe("ttl-fresh-no-drift");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache skips when repo cannot be resolved", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-norepo-"));
    try {
      const result = maybeSelfHealCache(root);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe("repo-not-resolved");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache refreshes when TTL expired even without drift", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-ttl-"));
    const cacheRoot = join(root, ".deft-cache");
    const base = join(cacheRoot, "github-issue/deftai/directive/5");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 5, state: "open", title: "t", body: "b" }),
      "utf8",
    );
    writeFileSync(
      join(cacheRoot, "self-heal-state.json"),
      JSON.stringify({ last_reconcile_at: "2020-01-01T00:00:00Z" }),
      "utf8",
    );
    let refreshed = false;
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => new Set([5]),
        refreshFn: () => {
          refreshed = true;
          return new StateRefreshReportImpl();
        },
      });
      expect(result.skipped).toBe(false);
      expect(refreshed).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("probeCacheDrift ignores fetch failures for content probe", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-drift-fetch-"));
    const base = join(root, "github-issue/deftai/directive/8");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 8, state: "open", title: "t", body: "b", labels: [] }),
      "utf8",
    );
    writeFileSync(
      join(base, "meta.json"),
      JSON.stringify({ expires_at: "2099-01-01T00:00:00Z" }),
      "utf8",
    );
    try {
      const drift = probeCacheDrift({
        repo: "deftai/directive",
        cacheRoot: root,
        listOpenFn: () => new Set([8]),
        fetchSingleFn: () => {
          throw new Error("network down");
        },
        isFreshFn: () => true,
      });
      expect(drift.stateDriftNumbers).toEqual([]);
      expect(drift.contentDriftNumbers).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("probeCacheDrift respects maxContentDriftChecks cap", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-drift-cap-"));
    for (let n = 1; n <= 3; n += 1) {
      const base = join(root, "github-issue/deftai/directive", String(n));
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "raw.json"),
        JSON.stringify({ number: n, state: "open", title: "old", body: "b", labels: [] }),
        "utf8",
      );
      writeFileSync(
        join(base, "meta.json"),
        JSON.stringify({ expires_at: "2099-01-01T00:00:00Z" }),
        "utf8",
      );
    }
    let fetchCount = 0;
    try {
      probeCacheDrift({
        repo: "deftai/directive",
        cacheRoot: root,
        listOpenFn: () => new Set([1, 2, 3]),
        maxContentDriftChecks: 1,
        fetchSingleFn: () => {
          fetchCount += 1;
          return { number: 1, state: "open", title: "new", body: "b", labels: [] };
        },
        isFreshFn: () => true,
      });
      expect(fetchCount).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("probeCacheDrift reuses eligible open-list payload without fetchSingle (#6099)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-drift-reuse-"));
    const base = join(root, "github-issue/deftai/directive/21");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 21, state: "open", title: "cached", body: "old-body", labels: [] }),
      "utf8",
    );
    writeFileSync(
      join(base, "meta.json"),
      JSON.stringify({
        source: "github-issue",
        key: "deftai/directive/21",
        fetched_at: "2026-01-01T00:00:00Z",
        ttl_seconds: 3600,
        expires_at: "2099-01-01T00:00:00Z",
        scan_result: {
          passed: true,
          scanned_at: "2026-01-01T00:00:00Z",
          scanner_version: "2.1.0",
          flags: [],
        },
        size_bytes: 100,
        stale: false,
      }),
      "utf8",
    );
    let fetchCount = 0;
    setPaginatedLister(() => [
      {
        number: 21,
        state: "open",
        title: "cached",
        body: "mutated-list-body",
        labels: [{ name: "bug" }],
      },
    ]);
    setSingleIssueFetcher(() => {
      fetchCount += 1;
      return { number: 21, state: "open", title: "from-single", body: "single", labels: [] };
    });
    try {
      const drift = probeCacheDrift({
        repo: "deftai/directive",
        source: "github-issue",
        cacheRoot: root,
      });
      expect(drift.contentDriftNumbers).toEqual([21]);
      expect(drift.stateDriftNumbers).toEqual([]);
      expect(fetchCount).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      setPaginatedLister(restIssueListPaginated);
      setSingleIssueFetcher(restIssueView);
    }
  });

  it("probeCacheDrift falls back to fetchSingle for present-but-undefined body (#6099)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-drift-undef-body-"));
    const base = join(root, "github-issue/deftai/directive/22");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 22, state: "open", title: "cached", body: "old-body", labels: [] }),
      "utf8",
    );
    writeFileSync(
      join(base, "meta.json"),
      JSON.stringify({
        source: "github-issue",
        key: "deftai/directive/22",
        fetched_at: "2026-01-01T00:00:00Z",
        ttl_seconds: 3600,
        expires_at: "2099-01-01T00:00:00Z",
        scan_result: {
          passed: true,
          scanned_at: "2026-01-01T00:00:00Z",
          scanner_version: "2.1.0",
          flags: [],
        },
        size_bytes: 100,
        stale: false,
      }),
      "utf8",
    );
    let fetchCount = 0;
    setPaginatedLister(() => [
      {
        number: 22,
        state: "open",
        title: "cached",
        body: undefined,
        labels: [{ name: "bug" }],
      },
    ]);
    setSingleIssueFetcher(() => {
      fetchCount += 1;
      return { number: 22, state: "open", title: "cached", body: "from-single", labels: [] };
    });
    try {
      const drift = probeCacheDrift({
        repo: "deftai/directive",
        source: "github-issue",
        cacheRoot: root,
      });
      expect(fetchCount).toBe(1);
      expect(drift.contentDriftNumbers).toEqual([22]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      setPaginatedLister(restIssueListPaginated);
      setSingleIssueFetcher(restIssueView);
    }
  });

  it("probeCacheDrift falls back to fetchSingle for invalid title/state (#6099)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-drift-bad-title-"));
    const base = join(root, "github-issue/deftai/directive/23");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 23, state: "open", title: "cached", body: "old-body", labels: [] }),
      "utf8",
    );
    writeFileSync(
      join(base, "meta.json"),
      JSON.stringify({
        source: "github-issue",
        key: "deftai/directive/23",
        fetched_at: "2026-01-01T00:00:00Z",
        ttl_seconds: 3600,
        expires_at: "2099-01-01T00:00:00Z",
        scan_result: {
          passed: true,
          scanned_at: "2026-01-01T00:00:00Z",
          scanner_version: "2.1.0",
          flags: [],
        },
        size_bytes: 100,
        stale: false,
      }),
      "utf8",
    );
    let fetchCount = 0;
    setPaginatedLister(() => [
      {
        number: 23,
        state: 1,
        title: null,
        body: "list-body",
        labels: [{ name: "bug" }],
      },
    ]);
    setSingleIssueFetcher(() => {
      fetchCount += 1;
      return { number: 23, state: "open", title: "from-single", body: "from-single", labels: [] };
    });
    try {
      const drift = probeCacheDrift({
        repo: "deftai/directive",
        source: "github-issue",
        cacheRoot: root,
      });
      expect(fetchCount).toBe(1);
      expect(drift.contentDriftNumbers).toEqual([23]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      setPaginatedLister(restIssueListPaginated);
      setSingleIssueFetcher(restIssueView);
    }
  });

  it("maybeSelfHealCache lists open issues once per heal cycle", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-once-"));
    const cacheRoot = join(root, ".deft-cache");
    const base = join(cacheRoot, "github-issue/deftai/directive/6");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 6, state: "open", title: "t", body: "b" }),
      "utf8",
    );
    let listOpenCalls = 0;
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => {
          listOpenCalls += 1;
          return new Set([6]);
        },
        refreshFn: ({ openNumbers }) => {
          expect(openNumbers.has(6)).toBe(true);
          return new StateRefreshReportImpl();
        },
      });
      expect(result.skipped).toBe(false);
      expect(listOpenCalls).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache treats null self-heal state JSON as TTL expired", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-null-state-"));
    const cacheRoot = join(root, ".deft-cache");
    const base = join(cacheRoot, "github-issue/deftai/directive/7");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 7, state: "open", title: "t", body: "b" }),
      "utf8",
    );
    writeFileSync(join(cacheRoot, "self-heal-state.json"), "null\n", "utf8");
    let refreshed = false;
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => new Set([7]),
        refreshFn: () => {
          refreshed = true;
          return new StateRefreshReportImpl();
        },
      });
      expect(result.skipped).toBe(false);
      expect(refreshed).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache skips malformed self-heal state shapes", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-bad-state-"));
    const cacheRoot = join(root, ".deft-cache");
    const base = join(cacheRoot, "github-issue/deftai/directive/9");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 9, state: "open", title: "t", body: "b" }),
      "utf8",
    );
    writeFileSync(join(cacheRoot, "self-heal-state.json"), "[]\n", "utf8");
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => new Set([9]),
        refreshFn: () => new StateRefreshReportImpl(),
      });
      expect(result.skipped).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache skips when drift probe fails", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-probe-fail-"));
    const cacheRoot = join(root, ".deft-cache");
    mkdirSync(join(cacheRoot, "github-issue/deftai/directive/11"), { recursive: true });
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => {
          throw new Error("list open failed");
        },
      });
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe("drift-probe-failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cacheRefreshClosed reuses provided openNumbers without relisting", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-refresh-open-"));
    let listCalls = 0;
    try {
      cacheRefreshClosed({
        source: "github-issue",
        repo: "deftai/directive",
        cacheRoot: root,
        openNumbers: new Set<number>(),
        listOpenFn: () => {
          listCalls += 1;
          return new Set<number>();
        },
      });
      expect(listCalls).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache skips when refresh fails", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-refresh-fail-"));
    const cacheRoot = join(root, ".deft-cache");
    mkdirSync(join(cacheRoot, "github-issue/deftai/directive/12"), { recursive: true });
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => new Set<number>(),
        refreshFn: () => {
          throw new Error("refresh failed");
        },
      });
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe("refresh-failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache treats invalid self-heal timestamps as TTL expired", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-bad-ts-"));
    const cacheRoot = join(root, ".deft-cache");
    const base = join(cacheRoot, "github-issue/deftai/directive/13");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 13, state: "open", title: "t", body: "b" }),
      "utf8",
    );
    writeFileSync(
      join(cacheRoot, "self-heal-state.json"),
      JSON.stringify({ last_reconcile_at: "not-a-date" }),
      "utf8",
    );
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => new Set([13]),
        refreshFn: () => new StateRefreshReportImpl(),
      });
      expect(result.skipped).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maybeSelfHealCache treats corrupt self-heal JSON as TTL expired", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-heal-corrupt-"));
    const cacheRoot = join(root, ".deft-cache");
    const base = join(cacheRoot, "github-issue/deftai/directive/14");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 14, state: "open", title: "t", body: "b" }),
      "utf8",
    );
    writeFileSync(join(cacheRoot, "self-heal-state.json"), "{not-json", "utf8");
    try {
      const result = maybeSelfHealCache(root, {
        repo: "deftai/directive",
        listOpenFn: () => new Set([14]),
        refreshFn: () => new StateRefreshReportImpl(),
      });
      expect(result.skipped).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "maybeSelfHealCache refuses self-heal state writes when the state file is an in-project symlink (#2521)",
    () => {
      const root = mkdtempSync(join(tmpdir(), "deft-heal-state-symlink-"));
      const cacheRoot = join(root, ".deft-cache");
      mkdirSync(cacheRoot, { recursive: true });
      const victim = join(root, "victim-self-heal.json");
      writeFileSync(victim, "victim\n", "utf8");
      symlinkSync(victim, join(cacheRoot, "self-heal-state.json"));
      const base = join(cacheRoot, "github-issue/deftai/directive/15");
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "raw.json"),
        JSON.stringify({ number: 15, state: "open", title: "t", body: "b" }),
        "utf8",
      );
      try {
        const result = maybeSelfHealCache(root, {
          repo: "deftai/directive",
          cacheRoot,
          listOpenFn: () => new Set([15]),
          refreshFn: () => new StateRefreshReportImpl(),
        });
        expect(result.skipped).toBe(true);
        expect(result.skipReason).toBe("containment-refused");
        expect(readFileSync(victim, "utf8")).toBe("victim\n");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "maybeSelfHealCache refuses self-heal state writes when the state file is an in-project symlink (#2521)",
    () => {
      const root = mkdtempSync(join(tmpdir(), "deft-heal-state-symlink-"));
      const cacheRoot = join(root, ".deft-cache");
      mkdirSync(cacheRoot, { recursive: true });
      const victim = join(root, "victim-self-heal.json");
      writeFileSync(victim, "victim\n", "utf8");
      symlinkSync(victim, join(cacheRoot, "self-heal-state.json"));
      const base = join(cacheRoot, "github-issue/deftai/directive/15");
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "raw.json"),
        JSON.stringify({ number: 15, state: "open", title: "t", body: "b" }),
        "utf8",
      );
      try {
        const result = maybeSelfHealCache(root, {
          repo: "deftai/directive",
          cacheRoot,
          listOpenFn: () => new Set([15]),
          refreshFn: () => new StateRefreshReportImpl(),
        });
        expect(result.skipped).toBe(true);
        expect(result.skipReason).toBe("containment-refused");
        expect(readFileSync(victim, "utf8")).toBe("victim\n");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "maybeSelfHealCache refuses self-heal state writes through escaping .deft-cache symlinks (#2521)",
    () => {
      const root = mkdtempSync(join(tmpdir(), "deft-heal-cache-symlink-"));
      const escapeDir = mkdtempSync(join(tmpdir(), "deft-heal-cache-escape-"));
      const victim = join(escapeDir, "self-heal-state.json");
      writeFileSync(victim, "victim\n", "utf8");
      symlinkSync(escapeDir, join(root, ".deft-cache"), "dir");
      const cacheRoot = join(root, ".deft-cache");
      const base = join(cacheRoot, "github-issue/deftai/directive/15");
      mkdirSync(base, { recursive: true });
      writeFileSync(
        join(base, "raw.json"),
        JSON.stringify({ number: 15, state: "open", title: "t", body: "b" }),
        "utf8",
      );
      try {
        const result = maybeSelfHealCache(root, {
          repo: "deftai/directive",
          cacheRoot,
          listOpenFn: () => new Set([15]),
          refreshFn: () => new StateRefreshReportImpl(),
        });
        expect(result.skipped).toBe(true);
        expect(result.skipReason).toBe("containment-refused");
        expect(readFileSync(victim, "utf8")).toBe("victim\n");
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(escapeDir, { recursive: true, force: true });
      }
    },
  );
});

describe("main CLI", () => {
  it("returns 2 for missing cmd", async () => {
    const { main } = await import("./main.js");
    expect(main([])).toBe(2);
  });

  it("returns 1 for invalid key on get path via put error", async () => {
    const { main } = await import("./main.js");
    expect(main(["get", "github-issue", "bad/key"])).toBe(1);
  });
});

describe("no default open-issue cap (#7555)", () => {
  // Newest first, like the REST listing; the lister honors an explicit limit only.
  const allOpen = Array.from({ length: 1034 }, (_, i) => ({
    number: 1034 - i,
    title: "t",
    body: "b",
    state: "open",
  }));
  const seenLimits: Array<number | undefined> = [];
  const useLister = (): void => {
    seenLimits.length = 0;
    setPaginatedLister((_repo, opts) => {
      seenLimits.push(opts?.limit);
      return allOpen.slice(0, opts?.limit ?? allOpen.length);
    });
  };

  it("listOpenIssueNumbers lists every open issue when no limit is given", () => {
    useLister();
    try {
      const numbers = listOpenIssueNumbers("deftai/directive");
      expect(numbers.size).toBe(1034);
      expect(numbers.has(1)).toBe(true);
      expect(seenLimits).toEqual([undefined]);
    } finally {
      setPaginatedLister(restIssueListPaginated);
    }
  });

  it("an explicit limit still bounds the listing", () => {
    useLister();
    try {
      expect(listOpenIssueNumbers("deftai/directive", { limit: 10 }).size).toBe(10);
      expect(seenLimits).toEqual([10]);
    } finally {
      setPaginatedLister(restIssueListPaginated);
    }
  });

  it("probeCacheDrift reports no drift for an older open issue past 1000 newest", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-drift-7555-"));
    const base = join(root, "github-issue/deftai/directive/1");
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, "raw.json"),
      JSON.stringify({ number: 1, state: "open", title: "t", body: "b", labels: [] }),
      "utf8",
    );
    useLister();
    try {
      const drift = probeCacheDrift({
        repo: "deftai/directive",
        source: "github-issue",
        cacheRoot: root,
        includeContentDrift: false,
      });
      expect(drift.stateDriftNumbers).toEqual([]);
      expect(seenLimits).toEqual([undefined]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      setPaginatedLister(restIssueListPaginated);
    }
  });

  it("runFetchAll refreshes an older open issue past 1000 newest without --limit", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-fetchall-7555-"));
    setSleepFn(() => {});
    seenLimits.length = 0;
    setPaginatedLister((_repo, opts) => {
      seenLimits.push(opts?.limit);
      return [allOpen[0], allOpen[allOpen.length - 1]].filter((x): x is (typeof allOpen)[number] =>
        Boolean(x),
      );
    });
    try {
      const report = runFetchAll({
        repo: "deftai/directive",
        source: "github-issue",
        cacheRoot: root,
        delayMs: 0,
        batchSize: 50,
      });
      expect(report.issuesWritten).toBe(2);
      expect(report.issuesFailed).toBe(0);
      const raw = JSON.parse(
        readFileSync(join(root, "github-issue/deftai/directive/1/raw.json"), "utf8"),
      ) as { number: number };
      expect(raw.number).toBe(1);
      expect(seenLimits).toEqual([undefined]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      setPaginatedLister(restIssueListPaginated);
      setSleepFn(() => {});
    }
  });
});
