/**
 * Vitest reporter that emits coarse flushed progress for ts:check-lane (#3470).
 *
 * Wired from the lane via --reporter so vitest.config.ts stays unchanged.
 * Does not print test names and does not change pass/fail.
 *
 * Timeline lines (#4744 leftover) separate unit-project completion,
 * spawn-heavy-project completion, and coverage merge/report. They do not
 * change last-file format used by named-cause.
 */

import { execFile } from "node:child_process";
import { cpus } from "node:os";
import {
  formatCoverageReportLine,
  formatFileDurationLine,
  formatIdleWatchdogBlock,
  formatInFlightLine,
  formatLastFileLine,
  formatProgressLine,
  formatProjectCompleteLine,
  formatTimelineConditionsLine,
  formatWatchdogArmedLine,
  nextLastFileTick,
  nextProgressTick,
  PROGRESS_FILE_HEARTBEAT_EVERY,
  PROGRESS_FILE_HEARTBEAT_MS,
  type ProcessTreeResult,
  type ProgressLineSink,
  parsePsProcessTree,
  parseWin32ProcessTree,
  writeFlushedLine,
} from "./progress.js";

/** Idle window before the reporter emits an idle diagnostic block (#7479). */
export const IDLE_WATCHDOG_WINDOW_MS = 180000;

/** Timeout for the asynchronous descendant process-tree listing (#7479). */
export const PROCESS_TREE_LISTING_TIMEOUT_MS = 10000;

export interface WatchdogTimerHandle {
  unref?: () => unknown;
}

export type ProcessTreeLister = (rootPid: number, timeoutMs: number) => Promise<ProcessTreeResult>;

export interface ProgressReporterClock {
  readonly now?: () => number;
  readonly everyN?: number;
  readonly heartbeatMs?: number;
  readonly timeline?: boolean;
  readonly coverage?: boolean;
  readonly supervised?: boolean;
  readonly host?: string;
  readonly cpus?: number;
  readonly cold?: boolean;
  readonly idleWatchdogMs?: number;
  readonly processListTimeoutMs?: number;
  readonly pid?: number;
  readonly listProcessTree?: ProcessTreeLister;
  readonly setTimer?: (callback: () => void, ms: number) => WatchdogTimerHandle;
  readonly clearTimer?: (handle: WatchdogTimerHandle) => void;
}

function defaultListProcessTree(
  rootPid: number,
  timeoutMs: number,
  now: () => number,
): Promise<ProcessTreeResult> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const file = isWin ? "powershell.exe" : "ps";
    const args = isWin
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine,Name | ConvertTo-Json -Compress",
        ]
      : ["-eo", "pid=,ppid=,etime=,args="];
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
        if (error !== null) {
          const rec = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
          const reason =
            rec.killed === true || rec.code === "ETIMEDOUT"
              ? `timeout after ${String(timeoutMs)}ms`
              : typeof rec.code === "string" && rec.code.length > 0
                ? `${file} ${rec.code}`
                : error.message || `${file} failed`;
          resolve({ ok: false, error: reason });
          return;
        }
        const text = typeof stdout === "string" ? stdout : String(stdout);
        resolve(
          isWin ? parseWin32ProcessTree(text, rootPid, now()) : parsePsProcessTree(text, rootPid),
        );
      });
    } catch (err) {
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function moduleFilePath(mod: unknown): string {
  if (typeof mod !== "object" || mod === null) return "";
  const rec = mod as Record<string, unknown>;
  if (typeof rec.moduleId === "string" && rec.moduleId.length > 0) return rec.moduleId;
  if (typeof rec.filepath === "string" && rec.filepath.length > 0) return rec.filepath;
  if (typeof rec.id === "string" && rec.id.length > 0) return rec.id;
  return "";
}

function projectNameOf(value: unknown): string {
  if (typeof value !== "object" || value === null) return "";
  const rec = value as Record<string, unknown>;
  if (typeof rec.projectName === "string" && rec.projectName.length > 0) return rec.projectName;
  const project = rec.project;
  if (typeof project === "object" && project !== null) {
    const named = project as Record<string, unknown>;
    if (typeof named.name === "string" && named.name.length > 0) return named.name;
  }
  return "";
}

function isLineSink(value: unknown): value is ProgressLineSink {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ProgressLineSink).write === "function"
  );
}

interface ProjectBucket {
  expected: number;
  completed: number;
  startedAt: number;
  endedAt: number | null;
}

export class TsCheckLaneProgressReporter {
  private total = 0;
  private completed = 0;
  private lastEmittedPercent = 0;
  private lastHeartbeatCompleted = 0;
  private lastHeartbeatAtMs = 0;
  private readonly sink?: ProgressLineSink;
  private readonly now: () => number;
  private readonly everyN: number;
  private readonly heartbeatMs: number;
  private timeline: boolean;
  private readonly coverage: boolean;
  private readonly supervised: boolean;
  private readonly host: string;
  private readonly cpus: number;
  private readonly cold: boolean;
  private runStartedAt = 0;
  private lastModuleEndAt = 0;
  private coverageReported = false;
  private conditionsEmitted = false;
  private readonly projects = new Map<string, ProjectBucket>();
  private readonly inFlight = new Map<string, { startedAt: number; project: string }>();
  private readonly idleWatchdogMs: number;
  private readonly processListTimeoutMs: number;
  private readonly pid: number;
  private readonly listProcessTree: ProcessTreeLister;
  private readonly setTimer: (callback: () => void, ms: number) => WatchdogTimerHandle;
  private readonly clearTimer: (handle: WatchdogTimerHandle) => void;
  private readonly watchdogActiveByDefault: boolean;
  private watchdogTimer: WatchdogTimerHandle | null = null;
  private watchdogGeneration = 0;
  private runEnded = false;

  constructor(sink?: unknown, clock?: ProgressReporterClock) {
    const opts = clock ?? {};
    this.sink = isLineSink(sink) ? sink : undefined;
    this.now = opts.now ?? Date.now;
    this.everyN = opts.everyN ?? PROGRESS_FILE_HEARTBEAT_EVERY;
    this.heartbeatMs = opts.heartbeatMs ?? PROGRESS_FILE_HEARTBEAT_MS;
    this.timeline = opts.timeline === true;
    this.coverage =
      opts.coverage ??
      process.argv.some((arg) => arg === "--coverage" || arg.startsWith("--coverage."));
    this.supervised = opts.supervised ?? process.env.DEFT_TS_LANE_SUPERVISED === "1";
    this.host = opts.host ?? process.platform;
    this.cpus = opts.cpus ?? Number(process.env.DEFT_TS_LANE_CPUS || cpus().length);
    this.cold = opts.cold ?? process.env.DEFT_TS_LANE_COLD === "1";
    this.idleWatchdogMs = opts.idleWatchdogMs ?? IDLE_WATCHDOG_WINDOW_MS;
    this.processListTimeoutMs = opts.processListTimeoutMs ?? PROCESS_TREE_LISTING_TIMEOUT_MS;
    this.pid = opts.pid ?? process.pid;
    this.listProcessTree =
      opts.listProcessTree ??
      ((rootPid, timeoutMs) => defaultListProcessTree(rootPid, timeoutMs, this.now));
    this.setTimer = opts.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer =
      opts.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    // Always arm in real Vitest runs (non-sink constructor) and whenever clock options are passed;
    // keep legacy sink-only band tests (#3470) quiet unless timeline/project specs are present.
    this.watchdogActiveByDefault = clock !== undefined || this.sink === undefined;
  }

  private isWatchdogEnabled(): boolean {
    return (this.watchdogActiveByDefault || this.timeline) && this.idleWatchdogMs > 0;
  }

  private disarmWatchdog(): void {
    if (this.watchdogTimer !== null) {
      const handle = this.watchdogTimer;
      this.watchdogTimer = null;
      try {
        this.clearTimer(handle);
      } catch {
        // Watchdog never throws.
      }
    }
  }

  private armWatchdog(): void {
    this.disarmWatchdog();
    if (this.runEnded || !this.isWatchdogEnabled()) return;
    const generation = this.watchdogGeneration;
    try {
      const handle = this.setTimer(() => {
        void this.handleWatchdogFire(generation);
      }, this.idleWatchdogMs);
      handle.unref?.();
      this.watchdogTimer = handle;
    } catch {
      // Watchdog never throws.
    }
  }

  private async handleWatchdogFire(generation: number): Promise<void> {
    this.watchdogTimer = null;
    if (this.runEnded || generation !== this.watchdogGeneration) return;
    const idleSeconds = Math.max(0, Math.floor((this.now() - this.lastModuleEndAt) / 1000));
    const inFlight = [...this.inFlight.keys()];
    let processTree: ProcessTreeResult;
    try {
      processTree = await this.listProcessTree(this.pid, this.processListTimeoutMs);
    } catch (err) {
      processTree = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (this.runEnded || generation !== this.watchdogGeneration) return;
    try {
      this.emit(formatIdleWatchdogBlock({ idleSeconds, inFlight, processTree }));
    } catch {
      // Watchdog never throws.
    }
    this.armWatchdog();
  }

  private emit(line: string): void {
    writeFlushedLine(line, this.sink);
  }

  private emitConditions(): void {
    if (!this.timeline || this.conditionsEmitted) return;
    this.conditionsEmitted = true;
    this.emit(
      formatTimelineConditionsLine({
        coverage: this.coverage,
        supervised: this.supervised,
        host: this.host,
        cpus: this.cpus,
        cold: this.cold,
      }),
    );
  }

  onTestRunStart(specifications: ReadonlyArray<unknown> = []): void {
    this.disarmWatchdog();
    this.watchdogGeneration += 1;
    this.runEnded = false;
    this.total = specifications.length;
    this.completed = 0;
    this.lastEmittedPercent = 0;
    this.lastHeartbeatCompleted = 0;
    this.lastHeartbeatAtMs = this.now();
    this.runStartedAt = this.now();
    this.lastModuleEndAt = this.runStartedAt;
    this.coverageReported = false;
    this.conditionsEmitted = false;
    this.projects.clear();
    this.inFlight.clear();
    for (const spec of specifications) {
      const project = projectNameOf(spec);
      if (project.length > 0) this.timeline = true;
      if (project.length === 0) continue;
      const bucket = this.projects.get(project);
      if (bucket === undefined) {
        this.projects.set(project, {
          expected: 1,
          completed: 0,
          startedAt: this.runStartedAt,
          endedAt: null,
        });
      } else {
        bucket.expected += 1;
      }
    }
    this.emitConditions();
    if (this.isWatchdogEnabled()) {
      this.emit(formatWatchdogArmedLine(this.idleWatchdogMs));
      this.armWatchdog();
    }
  }

  onTestModuleStart(mod?: unknown): void {
    const file = moduleFilePath(mod);
    const project = projectNameOf(mod);
    if (project.length > 0) this.timeline = true;
    const startedAt = this.now();
    if (file.length > 0) {
      this.inFlight.set(file, { startedAt, project: project.length > 0 ? project : "unknown" });
    }
    if (project.length > 0) {
      const bucket = this.projects.get(project);
      if (bucket === undefined) {
        this.projects.set(project, {
          expected: 0,
          completed: 0,
          startedAt,
          endedAt: null,
        });
      }
    }
    this.emitConditions();
  }

  onTestModuleEnd(mod?: unknown): void {
    this.completed += 1;
    const lastFile = moduleFilePath(mod);
    const started = this.inFlight.get(lastFile);
    this.inFlight.delete(lastFile);
    const endedAt = this.now();
    this.lastModuleEndAt = endedAt;
    if (this.isWatchdogEnabled() && !this.runEnded) {
      this.watchdogGeneration += 1;
      this.armWatchdog();
    }
    if (this.timeline && started !== undefined) {
      const elapsed = endedAt - started.startedAt;
      if (elapsed >= PROGRESS_FILE_HEARTBEAT_MS && lastFile.length > 0) {
        this.emit(formatFileDurationLine(lastFile, elapsed, started.project));
      }
    }
    const project = projectNameOf(mod) || started?.project || "";
    if (project.length > 0) {
      let bucket = this.projects.get(project);
      if (bucket === undefined) {
        bucket = { expected: 0, completed: 0, startedAt: this.runStartedAt, endedAt: null };
        this.projects.set(project, bucket);
      }
      bucket.completed += 1;
      if (bucket.expected > 0 && bucket.completed >= bucket.expected && bucket.endedAt === null) {
        bucket.endedAt = endedAt;
        if (this.timeline) {
          this.emit(
            formatProjectCompleteLine(project, endedAt - bucket.startedAt, bucket.completed),
          );
        }
      }
    }
    const heartbeat = nextLastFileTick(
      this.completed,
      this.total,
      lastFile,
      this.lastHeartbeatCompleted,
      this.lastHeartbeatAtMs,
      this.now(),
      this.everyN,
      this.heartbeatMs,
    );
    if (heartbeat !== null) {
      this.lastHeartbeatCompleted = heartbeat.completed;
      this.lastHeartbeatAtMs = this.now();
      this.emit(formatLastFileLine(heartbeat));
      if (this.timeline) {
        this.emit(formatInFlightLine([...this.inFlight.keys()]));
      }
    }
    const tick = nextProgressTick(this.completed, this.total, this.lastEmittedPercent);
    if (tick === null) {
      return;
    }
    this.lastEmittedPercent = tick.percent;
    this.emit(formatProgressLine(tick));
  }

  onCoverage(_coverage?: unknown): void {
    this.reportCoverageMerge();
  }

  onTestRunEnd(): void {
    this.runEnded = true;
    this.watchdogGeneration += 1;
    this.disarmWatchdog();
    if (this.timeline) {
      for (const [project, bucket] of this.projects) {
        if (bucket.endedAt === null && bucket.completed > 0) {
          bucket.endedAt = this.lastModuleEndAt;
          this.emit(
            formatProjectCompleteLine(project, bucket.endedAt - bucket.startedAt, bucket.completed),
          );
        }
      }
    }
    this.reportCoverageMerge();
  }

  private reportCoverageMerge(): void {
    if (!this.timeline || this.coverageReported) return;
    this.coverageReported = true;
    const elapsed = this.now() - this.runStartedAt;
    this.emit(formatCoverageReportLine(elapsed));
  }
}

export default TsCheckLaneProgressReporter;
