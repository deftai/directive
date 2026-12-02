import { describe, expect, it } from "vitest";
import {
  IDLE_WATCHDOG_WINDOW_MS,
  PROCESS_TREE_LISTING_TIMEOUT_MS,
  TsCheckLaneProgressReporter,
  type WatchdogTimerHandle,
} from "./progress-reporter.js";

describe("TsCheckLaneProgressReporter", () => {
  it("emits flushed 20% bands as modules finish", () => {
    const writes: string[] = [];
    let flushes = 0;
    const reporter = new TsCheckLaneProgressReporter({
      write: (chunk: string) => {
        writes.push(chunk);
      },
      flush: () => {
        flushes += 1;
      },
    });

    reporter.onTestRunStart(Array.from({ length: 5 }, () => ({})));
    for (let i = 0; i < 5; i += 1) {
      reporter.onTestModuleEnd();
    }

    expect(writes).toEqual([
      "ts:check-lane 20% (1/5 files)\n",
      "ts:check-lane 40% (2/5 files)\n",
      "ts:check-lane 60% (3/5 files)\n",
      "ts:check-lane 80% (4/5 files)\n",
      "ts:check-lane 100% (5/5 files)\n",
    ]);
    expect(flushes).toBe(5);
    expect(writes.some((line) => line.includes("describe") || line.includes("it("))).toBe(false);
  });

  it("ignores vitest reporter options that are not a write sink", () => {
    const reporter = new TsCheckLaneProgressReporter({ outputFile: "unused.json" });
    expect(() => reporter.onTestRunStart([{}])).not.toThrow();
  });

  it("stays silent when the file total is unknown", () => {
    const writes: string[] = [];
    const reporter = new TsCheckLaneProgressReporter({
      write: (chunk: string) => {
        writes.push(chunk);
      },
    });
    reporter.onTestRunStart([]);
    reporter.onTestModuleEnd();
    expect(writes).toEqual([]);
  });

  it("emits a last-completed-file heartbeat before the 20% band (#4567)", () => {
    const writes: string[] = [];
    const reporter = new TsCheckLaneProgressReporter({
      write: (chunk: string) => {
        writes.push(chunk);
      },
    });
    reporter.onTestRunStart(Array.from({ length: 1218 }, () => ({})));
    reporter.onTestModuleEnd({ moduleId: "packages/core/src/hooks/a.test.ts" });
    expect(writes).toEqual([
      "ts:check-lane last-file packages/core/src/hooks/a.test.ts (1/1218 files)\n",
    ]);
  });

  it("emits a time-based last-file tick before 20% of files (#4567)", () => {
    const writes: string[] = [];
    let now = 1_000;
    const reporter = new TsCheckLaneProgressReporter(
      {
        write: (chunk: string) => {
          writes.push(chunk);
        },
      },
      { now: () => now, everyN: 10, heartbeatMs: 30_000 },
    );
    reporter.onTestRunStart(Array.from({ length: 1218 }, () => ({})));
    reporter.onTestModuleEnd({ moduleId: "one.test.ts" });
    now = 32_000;
    reporter.onTestModuleEnd({ moduleId: "two.test.ts" });
    reporter.onTestRunEnd();
    expect(writes).toEqual([
      "ts:check-lane idle-watchdog armed window=180s\n",
      "ts:check-lane last-file one.test.ts (1/1218 files)\n",
      "ts:check-lane last-file two.test.ts (2/1218 files)\n",
    ]);
  });

  it("arms an unref'd idle watchdog, emits one idle block per window, restarts on module end, and clears on run end (#7479)", async () => {
    const writes: string[] = [];
    let flushes = 0;
    let now = 1_000;
    let unrefCount = 0;
    let clearCount = 0;
    let activeHandle:
      | (WatchdogTimerHandle & { callback: () => void; ms: number; cleared: boolean })
      | null = null;
    const handles: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];

    const reporter = new TsCheckLaneProgressReporter(
      {
        write: (chunk: string) => {
          writes.push(chunk);
        },
        flush: () => {
          flushes += 1;
        },
      },
      {
        now: () => now,
        pid: 4200,
        listProcessTree: async (rootPid, timeoutMs) => {
          expect(rootPid).toBe(4200);
          expect(timeoutMs).toBe(PROCESS_TREE_LISTING_TIMEOUT_MS);
          return {
            ok: true,
            entries: [
              { pid: 4200, elapsed: "03:00", command: "node vitest" },
              { pid: 4201, elapsed: "02:55", command: "node worker" },
            ],
          };
        },
        setTimer: (callback, ms) => {
          const handle = {
            callback,
            ms,
            cleared: false,
            unref: () => {
              unrefCount += 1;
            },
          };
          activeHandle = handle;
          handles.push(handle);
          return handle;
        },
        clearTimer: (handle) => {
          clearCount += 1;
          (handle as { cleared: boolean }).cleared = true;
          if (activeHandle === handle) activeHandle = null;
        },
      },
    );

    expect(IDLE_WATCHDOG_WINDOW_MS).toBe(180000);
    expect(PROCESS_TREE_LISTING_TIMEOUT_MS).toBe(10000);

    reporter.onTestRunStart([{ moduleId: "a.test.ts" }, { moduleId: "b.test.ts" }]);
    expect(writes).toEqual(["ts:check-lane idle-watchdog armed window=180s\n"]);
    expect(flushes).toBe(1);
    expect(unrefCount).toBe(1);
    expect(activeHandle?.ms).toBe(180000);

    reporter.onTestModuleStart({ moduleId: "stuck.test.ts" });
    now += 180_000;
    activeHandle?.callback();
    await Promise.resolve();
    await Promise.resolve();

    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain("ts:check-lane idle-watchdog idle=180s in-flight=stuck.test.ts");
    expect(writes[1]).toContain("pid=4200 elapsed=03:00 cmd=node vitest");
    expect(writes[1]).toContain("pid=4201 elapsed=02:55 cmd=node worker");
    expect(unrefCount).toBe(2);

    // Module end restarts the idle window.
    const prevHandle = activeHandle;
    now += 5_000;
    reporter.onTestModuleEnd({ moduleId: "stuck.test.ts" });
    expect(prevHandle?.cleared).toBe(true);
    expect(activeHandle).not.toBe(prevHandle);
    expect(activeHandle?.ms).toBe(180000);

    // Another full idle window emits a second block.
    reporter.onTestModuleStart({ moduleId: "second.test.ts" });
    now += 180_000;
    activeHandle?.callback();
    await Promise.resolve();
    await Promise.resolve();
    const idleBlocks = writes.filter((w) => w.includes("idle-watchdog idle="));
    expect(idleBlocks).toHaveLength(2);
    expect(idleBlocks[1]).toContain("in-flight=second.test.ts");

    // onTestRunEnd clears timer and suppresses any further idle output.
    const finalHandle = activeHandle;
    reporter.onTestRunEnd();
    expect(finalHandle?.cleared).toBe(true);
    expect(clearCount).toBeGreaterThanOrEqual(2);
    const countBeforeLateFire = writes.length;
    finalHandle?.callback();
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toHaveLength(countBeforeLateFire);
  });

  it("reports process listing failure/timeout in one line without throwing and suppresses post-end async completions (#7479)", async () => {
    const writes: string[] = [];
    let now = 10_000;
    let scheduled: (() => void) | null = null;
    let resolvePending: ((result: { ok: true; entries: [] }) => void) | null = null;
    let call = 0;

    const reporter = new TsCheckLaneProgressReporter(
      {
        write: (chunk: string) => {
          writes.push(chunk);
        },
      },
      {
        now: () => now,
        listProcessTree: () => {
          call += 1;
          if (call === 1) {
            return Promise.resolve({ ok: false, error: "timeout after 10000ms" });
          }
          if (call === 2) {
            return Promise.reject(new Error("ps ENOENT"));
          }
          return new Promise((resolve) => {
            resolvePending = resolve;
          });
        },
        setTimer: (cb) => {
          scheduled = cb;
          return { unref: () => undefined };
        },
        clearTimer: () => {
          scheduled = null;
        },
      },
    );

    reporter.onTestRunStart([{ moduleId: "a.test.ts" }]);
    now += 180_000;
    scheduled?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(writes.at(-1)).toContain(
      "ts:check-lane idle-watchdog process-tree: failed (timeout after 10000ms)",
    );

    now += 180_000;
    scheduled?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(writes.at(-1)).toContain("ts:check-lane idle-watchdog process-tree: failed (ps ENOENT)");

    // Trigger third listing, then end run before it resolves: nothing emitted afterwards.
    now += 180_000;
    scheduled?.();
    const countAtEnd = writes.length;
    reporter.onTestRunEnd();
    resolvePending?.({ ok: true, entries: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toHaveLength(countAtEnd);
  });
});
