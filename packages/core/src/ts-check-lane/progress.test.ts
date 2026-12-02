import { closeSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROGRESS_BAND_PERCENT as EXPORTED_BAND } from "./index.js";
import {
  formatIdleWatchdogBlock,
  formatLastFileLine,
  formatProgressLine,
  formatWatchdogArmedLine,
  nextLastFileTick,
  nextProgressTick,
  PROGRESS_BAND_PERCENT,
  PROGRESS_FILE_HEARTBEAT_EVERY,
  PROGRESS_FILE_HEARTBEAT_MS,
  PROGRESS_REPORTER_RELATIVE_PATH,
  parsePsProcessTree,
  parseWin32ProcessTree,
  resolveTestLaneCommand,
  writeFlushedLine,
} from "./progress.js";

describe("resolveTestLaneCommand", () => {
  it("omits the reporter when the source file is absent", () => {
    expect(resolveTestLaneCommand("/consumer", () => false)).toEqual(["run", "test"]);
  });

  it("wires the reporter when the source file exists", () => {
    expect(resolveTestLaneCommand("/repo", () => true)).toEqual([
      "run",
      "test",
      "--reporter",
      PROGRESS_REPORTER_RELATIVE_PATH,
      "--reporter",
      "default",
    ]);
  });
});

describe("nextProgressTick", () => {
  it("re-exports the band from the barrel", () => {
    expect(EXPORTED_BAND).toBe(PROGRESS_BAND_PERCENT);
  });

  it("skips empty or incomplete work", () => {
    expect(nextProgressTick(0, 10, 0)).toBeNull();
    expect(nextProgressTick(1, 0, 0)).toBeNull();
    expect(nextProgressTick(-1, 10, 0)).toBeNull();
    expect(nextProgressTick(1, 10, 0, 0)).toBeNull();
    expect(nextProgressTick(Number.NaN, 10, 0)).toBeNull();
  });

  it("emits the first crossed band and ignores intra-band updates", () => {
    expect(nextProgressTick(1, 10, 0)).toBeNull();
    expect(nextProgressTick(2, 10, 0)).toEqual({ percent: 20, completed: 2, total: 10 });
    expect(nextProgressTick(3, 10, 20)).toBeNull();
    expect(nextProgressTick(4, 10, 20)).toEqual({ percent: 40, completed: 4, total: 10 });
  });

  it("clamps completed-over-total to 100%", () => {
    expect(nextProgressTick(12, 10, 80)).toEqual({ percent: 100, completed: 12, total: 10 });
  });

  it("never emits a decreasing or duplicate band for 50 totals", () => {
    for (let i = 0; i < 50; i += 1) {
      const total = 1 + ((i * 37) % 200);
      let last = 0;
      for (let completed = 0; completed <= total + 3; completed += 1) {
        const tick = nextProgressTick(completed, total, last);
        if (tick === null) {
          continue;
        }
        expect(tick.percent).toBeGreaterThan(last);
        expect(tick.percent % PROGRESS_BAND_PERCENT).toBe(0);
        expect(tick.percent).toBeLessThanOrEqual(100);
        last = tick.percent;
      }
    }
  });
});

describe("formatProgressLine / writeFlushedLine", () => {
  it("formats the issue example and flushes immediately", () => {
    const writes: string[] = [];
    let flushes = 0;
    const line = formatProgressLine({ percent: 20, completed: 412, total: 2060 });
    expect(line).toBe("ts:check-lane 20% (412/2060 files)");
    writeFlushedLine(line, {
      write: (chunk: string) => {
        writes.push(chunk);
      },
      flush: () => {
        flushes += 1;
      },
    });
    expect(writes).toEqual(["ts:check-lane 20% (412/2060 files)\n"]);
    expect(flushes).toBe(1);
  });

  it("falls back to writeSync when sink.write is missing", () => {
    const calls: Array<[number, string]> = [];
    writeFlushedLine("ts:check-lane 20% (1/5 files)", {} as never, {
      syncWrite: (fd, payload) => {
        calls.push([fd, payload]);
      },
    });
    expect(calls).toEqual([[1, "ts:check-lane 20% (1/5 files)\n"]]);
  });

  it("writeSyncs to stdout when no sink is given", () => {
    const calls: Array<[number, string]> = [];
    writeFlushedLine("ts:check-lane 20% (1/5 files)", undefined, {
      syncWrite: (fd, payload) => {
        calls.push([fd, payload]);
      },
    });
    expect(calls).toEqual([[1, "ts:check-lane 20% (1/5 files)\n"]]);
  });

  it("keeps an existing trailing newline and writeSyncs to the given fd", () => {
    const path = join(tmpdir(), `3470-progress-${process.pid}.txt`);
    const fd = openSync(path, "w");
    try {
      writeFlushedLine("already-terminated\n", undefined, { fd });
    } finally {
      closeSync(fd);
    }
    expect(readFileSync(path, "utf8")).toBe("already-terminated\n");
    unlinkSync(path);
  });
});

describe("nextLastFileTick", () => {
  it("emits the first completed file immediately", () => {
    expect(nextLastFileTick(1, 1218, "a.test.ts", 0, 0, 1_000)).toEqual({
      completed: 1,
      total: 1218,
      lastFile: "a.test.ts",
    });
    expect(formatLastFileLine({ completed: 1, total: 1218, lastFile: "a.test.ts" })).toBe(
      "ts:check-lane last-file a.test.ts (1/1218 files)",
    );
  });

  it("stays silent inside the count and time windows", () => {
    expect(nextLastFileTick(5, 1218, "b.test.ts", 1, 1_000, 10_000, 10, 30_000)).toBeNull();
  });

  it("emits every N files after the first tick", () => {
    expect(nextLastFileTick(11, 1218, "c.test.ts", 1, 1_000, 2_000, 10, 30_000)).toEqual({
      completed: 11,
      total: 1218,
      lastFile: "c.test.ts",
    });
  });

  it("emits when the heartbeat clock elapses", () => {
    expect(nextLastFileTick(2, 1218, "d.test.ts", 1, 1_000, 31_000, 10, 30_000)).toEqual({
      completed: 2,
      total: 1218,
      lastFile: "d.test.ts",
    });
  });

  it("skips empty paths and non-finite counters", () => {
    expect(nextLastFileTick(1, 10, "", 0, 0, 1)).toBeNull();
    expect(nextLastFileTick(Number.NaN, 10, "a.ts", 0, 0, 1)).toBeNull();
    expect(nextLastFileTick(1, 10, "a.ts", 0, 0, 1, 0, 30_000)).toBeNull();
  });

  it("keeps exported heartbeat defaults", () => {
    expect(PROGRESS_FILE_HEARTBEAT_EVERY).toBe(10);
    expect(PROGRESS_FILE_HEARTBEAT_MS).toBe(30_000);
  });
});

describe("idle watchdog formatters and process tree parsers (#7479)", () => {
  it("formats armed and idle blocks", () => {
    expect(formatWatchdogArmedLine(180000)).toBe("ts:check-lane idle-watchdog armed window=180s");
    expect(
      formatIdleWatchdogBlock({
        idleSeconds: 185,
        inFlight: ["a.test.ts", "b.test.ts"],
        processTree: {
          ok: true,
          entries: [{ pid: 100, elapsed: "03:05", command: "node vitest" }],
        },
      }),
    ).toBe(
      "ts:check-lane idle-watchdog idle=185s in-flight=a.test.ts,b.test.ts\n" +
        "ts:check-lane idle-watchdog process-tree: pid=100 elapsed=03:05 cmd=node vitest",
    );
    expect(
      formatIdleWatchdogBlock({
        idleSeconds: 180,
        inFlight: [],
        processTree: { ok: false, error: "ps missing" },
      }),
    ).toBe(
      "ts:check-lane idle-watchdog idle=180s in-flight=(none)\n" +
        "ts:check-lane idle-watchdog process-tree: failed (ps missing)",
    );
  });

  it("parses POSIX ps output into the subtree under rootPid", () => {
    const stdout = [
      "   1    0 10:00 /sbin/init",
      " 100    1 03:05 node vitest run",
      " 101  100 03:00 node worker-1",
      " 102  101 00:45 node bin.js --version",
      " 200    1 05:00 unrelated-daemon",
    ].join("\n");
    expect(parsePsProcessTree(stdout, 100)).toEqual({
      ok: true,
      entries: [
        { pid: 100, elapsed: "03:05", command: "node vitest run" },
        { pid: 101, elapsed: "03:00", command: "node worker-1" },
        { pid: 102, elapsed: "00:45", command: "node bin.js --version" },
      ],
    });
    expect(parsePsProcessTree("not-a-ps-line", 100)).toEqual({
      ok: false,
      error: "ps output could not be parsed",
    });
  });

  it("parses Win32 CIM JSON output into the subtree under rootPid", () => {
    const nowMs = Date.parse("2026-12-02T14:10:00Z");
    const stdout = JSON.stringify([
      {
        ProcessId: 500,
        ParentProcessId: 10,
        CreationDate: "/Date(1796220500000)/",
        CommandLine: "node vitest",
      },
      {
        ProcessId: 501,
        ParentProcessId: 500,
        CreationDate: "2026-12-02T14:09:30Z",
        CommandLine: "node worker",
      },
      {
        ProcessId: 999,
        ParentProcessId: 10,
        CreationDate: "2026-12-02T14:00:00Z",
        CommandLine: "unrelated",
      },
    ]);
    const parsed = parseWin32ProcessTree(stdout, 500, nowMs);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.entries.map((e) => e.pid)).toEqual([500, 501]);
      expect(parsed.entries[1]?.elapsed).toBe("30s");
    }
    expect(parseWin32ProcessTree("{bad-json", 500, nowMs)).toEqual({
      ok: false,
      error: "win32 process JSON could not be parsed",
    });
  });
});
