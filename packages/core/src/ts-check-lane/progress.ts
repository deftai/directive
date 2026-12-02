/**
 * Coarse percent/count ticks for ts:check-lane (#3470).
 *
 * Band math is independent of vitest so tests can cover cadence and flush
 * without running the suite.
 */

import { existsSync, writeSync } from "node:fs";
import { join } from "node:path";

/** Relative to the repo root; wired onto `pnpm run test` from the lane. */
export const PROGRESS_REPORTER_RELATIVE_PATH =
  "packages/core/src/ts-check-lane/progress-reporter.ts";

/** One line every 20% of known files -- coarse enough for a log snapshot. */
export const PROGRESS_BAND_PERCENT = 20;

/** Last-completed-file heartbeat cadence (#4567). Complements 20% bands. */
const LAST_FILE_HEARTBEAT = { everyFiles: 10, everyMs: 30_000 };
export const PROGRESS_FILE_HEARTBEAT_EVERY = LAST_FILE_HEARTBEAT.everyFiles;
export const PROGRESS_FILE_HEARTBEAT_MS = LAST_FILE_HEARTBEAT.everyMs;

export const PROGRESS_UNIT = "files";

export interface ProgressTick {
  readonly percent: number;
  readonly completed: number;
  readonly total: number;
}

export interface ProgressLineSink {
  write(chunk: string): void;
  flush?: () => void;
}

export function nextProgressTick(
  completed: number,
  total: number,
  lastEmittedPercent: number,
  bandPercent: number = PROGRESS_BAND_PERCENT,
): ProgressTick | null {
  if (
    !Number.isFinite(completed) ||
    !Number.isFinite(total) ||
    !Number.isFinite(lastEmittedPercent)
  ) {
    return null;
  }
  if (total <= 0 || completed <= 0 || bandPercent <= 0) {
    return null;
  }
  const raw = Math.min(100, Math.floor((completed / total) * 100));
  const band = Math.floor(raw / bandPercent) * bandPercent;
  if (band < bandPercent || band <= lastEmittedPercent) {
    return null;
  }
  return { percent: band, completed, total };
}

export function formatProgressLine(tick: ProgressTick, unit: string = PROGRESS_UNIT): string {
  return `ts:check-lane ${tick.percent}% (${tick.completed}/${tick.total} ${unit})`;
}

export interface LastFileTick {
  readonly completed: number;
  readonly total: number;
  readonly lastFile: string;
}

export function formatLastFileLine(tick: LastFileTick, unit: string = PROGRESS_UNIT): string {
  return `ts:check-lane last-file ${tick.lastFile} (${tick.completed}/${tick.total} ${unit})`;
}

export function nextLastFileTick(
  completed: number,
  total: number,
  lastFile: string,
  lastHeartbeatCompleted: number,
  lastHeartbeatAtMs: number,
  nowMs: number,
  everyN: number = PROGRESS_FILE_HEARTBEAT_EVERY,
  heartbeatMs: number = PROGRESS_FILE_HEARTBEAT_MS,
): LastFileTick | null {
  if (
    !Number.isFinite(completed) ||
    !Number.isFinite(total) ||
    !Number.isFinite(lastHeartbeatCompleted) ||
    !Number.isFinite(lastHeartbeatAtMs) ||
    !Number.isFinite(nowMs)
  ) {
    return null;
  }
  if (completed <= 0 || lastFile.length === 0 || everyN <= 0 || heartbeatMs <= 0) {
    return null;
  }
  const dueByCount =
    lastHeartbeatCompleted === 0 ? completed >= 1 : completed - lastHeartbeatCompleted >= everyN;
  const dueByTime = nowMs - lastHeartbeatAtMs >= heartbeatMs;
  if (!dueByCount && !dueByTime) return null;
  return { completed, total, lastFile };
}

export interface WriteFlushedLineOptions {
  readonly fd?: number;
  readonly syncWrite?: (fd: number, payload: string) => void;
}

/** writeSync so a non-TTY capture sees each tick immediately (#1353). */
export function writeFlushedLine(
  line: string,
  sink?: ProgressLineSink,
  options: WriteFlushedLineOptions = {},
): void {
  const payload = line.endsWith("\n") ? line : `${line}\n`;
  if (sink !== undefined && typeof sink.write === "function") {
    sink.write(payload);
    sink.flush?.();
    return;
  }
  const syncWrite = options.syncWrite ?? writeSync;
  syncWrite(options.fd ?? 1, payload);
  // Hang-detector tees stderr separately from the 256KB stdout coverage dump (#4744).
  if (options.fd === undefined && options.syncWrite === undefined) {
    process.stderr.write(payload);
  }
}

export function buildTestLaneCommand(
  reporterPath: string = PROGRESS_REPORTER_RELATIVE_PATH,
): readonly string[] {
  // Do not insert a standalone "--": pnpm forwards it to vitest, which then
  // treats later --reporter flags as file filters (#3470).
  return ["run", "test", "--reporter", reporterPath, "--reporter", "default"];
}

/** Attach the reporter only when the source file is present (framework checkout). */
export function resolveTestLaneCommand(
  projectRoot: string,
  exists: (path: string) => boolean = existsSync,
): readonly string[] {
  const reporterAbs = join(projectRoot, ...PROGRESS_REPORTER_RELATIVE_PATH.split("/"));
  if (!exists(reporterAbs)) {
    return ["run", "test"];
  }
  return buildTestLaneCommand();
}

/** Release-host timeline prefix. Last-file lines stay on the hang-detector regex. */
export const TIMELINE_PREFIX = "ts:check-lane timeline";

/** Spawn-heavy is the remaining class only when it finishes this far after unit. */
export const SPAWN_HEAVY_TAIL_MS = PROGRESS_FILE_HEARTBEAT_EVERY * PROGRESS_FILE_HEARTBEAT_MS;

export interface LaneTimelineConditions {
  readonly coverage: boolean;
  readonly supervised: boolean;
  readonly host: string;
  readonly cpus: number;
  readonly cold: boolean;
}

export function formatTimelineConditionsLine(conditions: LaneTimelineConditions): string {
  const coverage = conditions.coverage ? "true" : "false";
  const supervised = conditions.supervised ? "true" : "false";
  const cold = conditions.cold ? "true" : "false";
  return `${TIMELINE_PREFIX} conditions coverage=${coverage} supervised=${supervised} host=${conditions.host} cpus=${String(conditions.cpus)} cold=${cold}`;
}

export function formatLanePhaseLine(phase: string, elapsedMs: number): string {
  return `${TIMELINE_PREFIX} ${phase} ${String(elapsedMs)}ms`;
}

export function formatProjectCompleteLine(
  project: string,
  elapsedMs: number,
  files: number,
): string {
  return `${TIMELINE_PREFIX} project ${project} complete ${String(elapsedMs)}ms files=${String(files)}`;
}

export function formatCoverageReportLine(elapsedMs: number): string {
  return `${TIMELINE_PREFIX} coverage-merge-report ${String(elapsedMs)}ms`;
}

export function formatInFlightLine(paths: readonly string[]): string {
  const listed = paths.length > 0 ? paths.join(",") : "(none)";
  return `${TIMELINE_PREFIX} in-flight ${listed}`;
}

export function formatFileDurationLine(file: string, elapsedMs: number, project: string): string {
  return `${TIMELINE_PREFIX} file ${file} ${String(elapsedMs)}ms project=${project}`;
}

export interface TimelineCostSample {
  /** Elapsed ms from the same run start as formatProjectCompleteLine. */
  readonly unitCompleteMs: number | null;
  /** Elapsed ms from the same run start as formatProjectCompleteLine. */
  readonly spawnHeavyCompleteMs: number | null;
  /** Elapsed ms from the same run start as formatCoverageReportLine. */
  readonly coverageMergeReportMs: number | null;
}

export interface NamedCostClass {
  readonly costClass:
    | "unmeasured"
    | "spawn-heavy-project"
    | "coverage-merge-report"
    | "unit-project";
  readonly reason: string;
}

/**
 * Name the next cost class from a release-host timeline.
 * unit/spawn/coverage are all elapsed-from-run-start. Ignore coverage that
 * ends before both projects (mixed-origin / stale sample).
 * Does not bind "spawn-heavy one-worker tail" without a 5-minute tail after unit.
 */
/** Both args are elapsed-from-run-start. Returns 0 when coverage is not after projects. */
function coverageTailFromRunStart(
  coverageFromRunStart: number,
  projectsDoneFromRunStart: number,
): number {
  if (coverageFromRunStart < projectsDoneFromRunStart) return 0;
  return coverageFromRunStart - projectsDoneFromRunStart;
}

export function nameNextCostClass(sample: TimelineCostSample): NamedCostClass {
  const unit = sample.unitCompleteMs;
  const spawn = sample.spawnHeavyCompleteMs;
  const coverage = sample.coverageMergeReportMs;
  if (unit === null && spawn === null && coverage === null) {
    return { costClass: "unmeasured", reason: "no project or coverage-merge timestamps" };
  }
  if (
    spawn !== null &&
    unit !== null &&
    spawn - unit >= SPAWN_HEAVY_TAIL_MS &&
    (coverage === null || spawn >= coverage)
  ) {
    return {
      costClass: "spawn-heavy-project",
      reason: "spawn-heavy finished 5+ min after unit and was still the tail",
    };
  }
  if (coverage !== null && unit !== null && spawn !== null) {
    const tail = coverageTailFromRunStart(coverage, Math.max(unit, spawn));
    if (tail >= PROGRESS_FILE_HEARTBEAT_MS + PROGRESS_FILE_HEARTBEAT_MS) {
      return {
        costClass: "coverage-merge-report",
        reason: "coverage merge/report continued after both projects",
      };
    }
  }
  if (spawn !== null && unit !== null && spawn > unit && spawn - unit < SPAWN_HEAVY_TAIL_MS) {
    return {
      costClass: "unit-project",
      reason: "spawn-heavy tail is shorter than 5 min; do not bind spawn-heavy one-worker tail",
    };
  }
  return {
    costClass: "unit-project",
    reason: "unit-project completion is the remaining critical path",
  };
}

/** Idle watchdog diagnostic line prefix (#7479). */
export const IDLE_WATCHDOG_PREFIX = "ts:check-lane idle-watchdog";

export interface ProcessTreeEntry {
  readonly pid: number;
  readonly elapsed: string;
  readonly command: string;
}

export type ProcessTreeResult =
  | { readonly ok: true; readonly entries: readonly ProcessTreeEntry[] }
  | { readonly ok: false; readonly error: string };

export interface IdleWatchdogReport {
  readonly idleSeconds: number;
  readonly inFlight: readonly string[];
  readonly processTree: ProcessTreeResult;
}

export function formatWatchdogArmedLine(windowMs: number): string {
  const windowSeconds = Math.round(windowMs / 1000);
  return `${IDLE_WATCHDOG_PREFIX} armed window=${String(windowSeconds)}s`;
}

export function formatIdleWatchdogBlock(report: IdleWatchdogReport): string {
  const listed = report.inFlight.length > 0 ? report.inFlight.join(",") : "(none)";
  const lines = [`${IDLE_WATCHDOG_PREFIX} idle=${String(report.idleSeconds)}s in-flight=${listed}`];
  if (!report.processTree.ok) {
    lines.push(`${IDLE_WATCHDOG_PREFIX} process-tree: failed (${report.processTree.error})`);
  } else if (report.processTree.entries.length === 0) {
    lines.push(`${IDLE_WATCHDOG_PREFIX} process-tree: (none)`);
  } else {
    for (const entry of report.processTree.entries) {
      lines.push(
        `${IDLE_WATCHDOG_PREFIX} process-tree: pid=${String(entry.pid)} elapsed=${entry.elapsed} cmd=${entry.command}`,
      );
    }
  }
  return lines.join("\n");
}

function collectSubtreePids(
  rootPid: number,
  childrenByParent: ReadonlyMap<number, readonly number[]>,
  allPids: ReadonlySet<number>,
): number[] {
  const visited = new Set<number>();
  const ordered: number[] = [];
  const queue: number[] = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    if (allPids.has(current)) {
      ordered.push(current);
    }
    const children = childrenByParent.get(current);
    if (children !== undefined) {
      for (const child of children) {
        if (!visited.has(child)) queue.push(child);
      }
    }
  }
  return ordered;
}

/**
 * Parse `ps -eo pid=,ppid=,etime=,args=` output into entries rooted at `rootPid` (#7479).
 */
export function parsePsProcessTree(stdout: string, rootPid: number): ProcessTreeResult {
  const rows = new Map<number, ProcessTreeEntry>();
  const childrenByParent = new Map<number, number[]>();
  const rawLines = stdout.split(/\r?\n/);
  let parsedAny = false;
  let nonEmptyLines = 0;
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    nonEmptyLines += 1;
    const match = /^([0-9]+)\s+([0-9]+)\s+(\S+)\s*(.*)$/.exec(line);
    if (match === null) continue;
    const pid = Number.parseInt(match[1] ?? "", 10);
    const ppid = Number.parseInt(match[2] ?? "", 10);
    const elapsed = (match[3] ?? "").trim();
    const command = (match[4] ?? "").trim() || "(unknown)";
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    parsedAny = true;
    rows.set(pid, { pid, elapsed, command });
    const list = childrenByParent.get(ppid);
    if (list === undefined) {
      childrenByParent.set(ppid, [pid]);
    } else {
      list.push(pid);
    }
  }
  if (nonEmptyLines > 0 && !parsedAny) {
    return { ok: false, error: "ps output could not be parsed" };
  }
  const ordered = collectSubtreePids(rootPid, childrenByParent, new Set(rows.keys()));
  const entries: ProcessTreeEntry[] = [];
  for (const pid of ordered) {
    const entry = rows.get(pid);
    if (entry !== undefined) entries.push(entry);
  }
  return { ok: true, entries };
}

function parseWin32DateMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const msDateMatch = /^\/Date\((-?[0-9]+)\)\/$/.exec(value.trim());
  if (msDateMatch !== null) {
    const ms = Number.parseInt(msDateMatch[1] ?? "", 10);
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parse PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json` output (#7479).
 */
export function parseWin32ProcessTree(
  stdout: string,
  rootPid: number,
  nowMs: number,
): ProcessTreeResult {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: true, entries: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "win32 process JSON could not be parsed" };
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const rows = new Map<number, ProcessTreeEntry>();
  const childrenByParent = new Map<number, number[]>();
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const pid = typeof rec.ProcessId === "number" ? rec.ProcessId : Number.NaN;
    const ppid = typeof rec.ParentProcessId === "number" ? rec.ParentProcessId : Number.NaN;
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    const createdMs = parseWin32DateMs(rec.CreationDate);
    const elapsedSec =
      createdMs !== null ? Math.max(0, Math.floor((nowMs - createdMs) / 1000)) : null;
    const elapsed = elapsedSec !== null ? `${String(elapsedSec)}s` : "unknown";
    const command =
      typeof rec.CommandLine === "string" && rec.CommandLine.trim().length > 0
        ? rec.CommandLine.trim()
        : typeof rec.Name === "string" && rec.Name.trim().length > 0
          ? rec.Name.trim()
          : "(unknown)";
    rows.set(pid, { pid, elapsed, command });
    const children = childrenByParent.get(ppid);
    if (children === undefined) {
      childrenByParent.set(ppid, [pid]);
    } else {
      children.push(pid);
    }
  }
  const ordered = collectSubtreePids(rootPid, childrenByParent, new Set(rows.keys()));
  const entries: ProcessTreeEntry[] = [];
  for (const pid of ordered) {
    const entry = rows.get(pid);
    if (entry !== undefined) entries.push(entry);
  }
  return { ok: true, entries };
}
