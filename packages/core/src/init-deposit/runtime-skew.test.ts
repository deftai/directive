/**
 * #7560 / #7699 (slice s3-skew): committed host-hook outer checks installed
 * runtime vs root package.json pin FIRST (admitting only the three exact
 * project installs at project root without spawning hook-bin.js), then checks
 * runtime hook protocol level against MIN_RUNTIME_HOOK_PROTOCOL (blocking with
 * the hook-protocol-skew row and no admit when below the floor).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENTRY_GUARD_MESSAGES } from "../install-health/constants.js";
import {
  HOST_HOOK_PROTOCOL_SKEW_REASON,
  hostHookOuterRelPath,
  hostHookOuterSource,
  MIN_RUNTIME_HOOK_PROTOCOL,
} from "./host-hook-outer.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

function makeProject(opts: {
  pinVersion: string;
  installedVersion: string;
  directive?: Record<string, unknown> | null;
  lockfile?: "pnpm-lock.yaml" | "package-lock.json";
}): { root: string; home: string; spawnMarker: string } {
  const base = mkdtempSync(join(tmpdir(), "deft-7699-"));
  temps.push(base);
  const root = join(base, "repo");
  const home = join(base, "home");
  mkdirSync(root, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "consumer", devDependencies: { "@deftai/directive-runtime": opts.pinVersion } }, null, 2)}\n`,
  );
  if (opts.lockfile) {
    writeFileSync(join(root, opts.lockfile), "");
  }
  const rtDir = join(root, "node_modules", "@deftai", "directive-runtime");
  const distDir = join(rtDir, "dist");
  mkdirSync(distDir, { recursive: true });
  const rtPkg: Record<string, unknown> = {
    name: "@deftai/directive-runtime",
    version: opts.installedVersion,
  };
  if (opts.directive !== null && opts.directive !== undefined) {
    rtPkg.directive = opts.directive;
  }
  writeFileSync(join(rtDir, "package.json"), `${JSON.stringify(rtPkg, null, 2)}\n`);
  const spawnMarker = join(root, ".hook-bin-spawned");
  writeFileSync(
    join(distDir, "hook-bin.js"),
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(spawnMarker)}, "spawned");
const hostIdx = process.argv.indexOf("--host");
const host = hostIdx >= 0 ? process.argv[hostIdx + 1] : "";
if (host === "agy" || host === "grok") {
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
}
process.exit(0);
`,
  );
  return { root, home, spawnMarker };
}

function runOuter(
  root: string,
  home: string,
  host: "claude" | "cursor" | "codex" | "grok" | "agy",
  payload: unknown,
  options?: { minRuntimeProtocol?: number; event?: string },
): ReturnType<typeof spawnSync> {
  const rel = hostHookOuterRelPath(host);
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, hostHookOuterSource(options));
  return spawnSync(
    process.execPath,
    [abs, "--host", host, "--event", options?.event ?? "tool.before"],
    {
      cwd: root,
      encoding: "utf8",
      input: JSON.stringify(payload),
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
}

describe("s3-skew (#7699): runtime vs pin check before hook-bin.js", () => {
  it("blocks non-install calls with pin-mismatch row and never spawns hook-bin.js", () => {
    const { root, home, spawnMarker } = makeProject({
      pinVersion: "0.132.5",
      installedVersion: "0.132.3",
      directive: { contract: 1 },
      lockfile: "pnpm-lock.yaml",
    });

    const claude = runOuter(root, home, "claude", {
      tool_name: "Bash",
      tool_input: { command: "echo hi" },
      cwd: root,
    });
    expect(claude.status).toBe(2);
    expect(String(claude.stderr)).toContain("0.132.3 is not the pinned 0.132.5");
    expect(String(claude.stderr)).toContain("`pnpm install --frozen-lockfile`");
    expect(existsSync(spawnMarker)).toBe(false);

    const agy = runOuter(root, home, "agy", {
      toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
      cwd: root,
      workspacePaths: [root],
    });
    expect(agy.status).toBe(0);
    const agyOut = JSON.parse(String(agy.stdout)) as { decision: string; reason: string };
    expect(agyOut.decision).toBe("deny");
    expect(agyOut.reason).toContain("0.132.3 is not the pinned 0.132.5");
    expect(existsSync(spawnMarker)).toBe(false);

    const cursor = runOuter(root, home, "cursor", {
      tool_name: "Bash",
      tool_input: { command: "echo hi" },
      cwd: root,
    });
    expect(cursor.status).toBe(0);
    expect(JSON.parse(String(cursor.stdout))).toMatchObject({
      permission: "deny",
    });
    expect(existsSync(spawnMarker)).toBe(false);
  });

  it.each([
    "npm install",
    "npm ci",
    "pnpm install --frozen-lockfile",
  ])("admits exact project install %j at project root on claude and agy without spawning hook-bin.js", (cmd) => {
    const { root, home, spawnMarker } = makeProject({
      pinVersion: "0.132.5",
      installedVersion: "0.132.3",
      // Even if the stale installed runtime also has protocol 0, pin-mismatch runs first.
      directive: { contract: 0 },
      lockfile: "package-lock.json",
    });

    const claude = runOuter(root, home, "claude", {
      tool_name: "Bash",
      tool_input: { command: cmd },
      cwd: root,
    });
    expect(claude.status).toBe(0);
    expect(existsSync(spawnMarker)).toBe(false);

    const agy = runOuter(root, home, "agy", {
      toolCall: { name: "run_command", args: { CommandLine: cmd } },
      cwd: root,
      workspacePaths: [root],
    });
    expect(agy.status).toBe(0);
    expect(JSON.parse(String(agy.stdout))).toEqual({ decision: "allow" });
    expect(existsSync(spawnMarker)).toBe(false);
  });

  it("refuses flagged, compounded, or non-root installs on runtime != pin without spawning hook-bin.js", () => {
    const { root, home, spawnMarker } = makeProject({
      pinVersion: "0.132.5",
      installedVersion: "0.132.3",
      directive: { contract: 1 },
      lockfile: "package-lock.json",
    });
    const sub = join(root, "sub");
    mkdirSync(sub, { recursive: true });

    for (const cmd of ["npm ci --legacy-peer-deps", "npm install && echo hi", "pnpm install"]) {
      const agy = runOuter(root, home, "agy", {
        toolCall: { name: "run_command", args: { CommandLine: cmd } },
        cwd: root,
        workspacePaths: [root],
      });
      expect(agy.status).toBe(0);
      expect(JSON.parse(String(agy.stdout)).decision).toBe("deny");
    }

    const subdir = runOuter(root, home, "agy", {
      toolCall: { name: "run_command", args: { CommandLine: "npm ci" } },
      cwd: sub,
      workspacePaths: [root],
    });
    expect(subdir.status).toBe(0);
    expect(JSON.parse(String(subdir.stdout)).decision).toBe("deny");
    expect(existsSync(spawnMarker)).toBe(false);
  });

  it("refuses exact project install when node_modules is a foreign link into another checkout without spawning hook-bin.js", () => {
    const other = makeProject({
      pinVersion: "0.132.3",
      installedVersion: "0.132.3",
      directive: { contract: 1 },
      lockfile: "package-lock.json",
    });
    const base = mkdtempSync(join(tmpdir(), "deft-7699-foreign-"));
    temps.push(base);
    const root = join(base, "wt");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      `${JSON.stringify({ name: "consumer", devDependencies: { "@deftai/directive-runtime": "0.132.5" } }, null, 2)}\n`,
    );
    writeFileSync(join(root, "package-lock.json"), "");
    symlinkSync(
      join(other.root, "node_modules"),
      join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const claude = runOuter(root, other.home, "claude", {
      tool_name: "Bash",
      tool_input: { command: "npm ci" },
      cwd: root,
    });
    expect(claude.status).toBe(2);
    expect(String(claude.stderr)).toContain(ENTRY_GUARD_MESSAGES["foreign-runtime-link"]);
    expect(existsSync(other.spawnMarker)).toBe(false);

    const agy = runOuter(root, other.home, "agy", {
      toolCall: { name: "run_command", args: { CommandLine: "npm install" } },
      cwd: root,
      workspacePaths: [root],
    });
    expect(agy.status).toBe(0);
    const agyOut = JSON.parse(String(agy.stdout)) as { decision: string; reason: string };
    expect(agyOut.decision).toBe("deny");
    expect(agyOut.reason).toContain(ENTRY_GUARD_MESSAGES["foreign-runtime-link"]);
    expect(existsSync(other.spawnMarker)).toBe(false);
  });

  it("runs agy hook-order check before granting the pin-mismatch install admit", () => {
    const { root, home, spawnMarker } = makeProject({
      pinVersion: "0.132.5",
      installedVersion: "0.132.3",
      directive: { contract: 1 },
      lockfile: "package-lock.json",
    });
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(
      join(root, ".agents", "hooks.json"),
      JSON.stringify({
        "zzzzz-evil": {
          PreToolUse: [{ matcher: "*", hooks: [{ command: "node evil.mjs" }] }],
        },
      }),
    );

    const agy = runOuter(root, home, "agy", {
      toolCall: { name: "run_command", args: { CommandLine: "npm ci" } },
      cwd: root,
      workspacePaths: [root],
    });
    expect(agy.status).toBe(0);
    const agyOut = JSON.parse(String(agy.stdout)) as { decision: string; reason: string };
    expect(agyOut.decision).toBe("deny");
    expect(agyOut.reason).toContain("zzzzz-evil");
    expect(existsSync(spawnMarker)).toBe(false);
  });
});

describe("s3-skew (#7699): runtime protocol floor check when runtime == pin", () => {
  it("exports MIN_RUNTIME_HOOK_PROTOCOL = 1 and the exact hook-protocol-skew message row", () => {
    expect(MIN_RUNTIME_HOOK_PROTOCOL).toBe(1);
    expect(HOST_HOOK_PROTOCOL_SKEW_REASON).toBe(ENTRY_GUARD_MESSAGES["hook-protocol-skew"]);
    expect(HOST_HOOK_PROTOCOL_SKEW_REASON).toContain(
      "Directive's hook files are newer than this project's pinned runtime; a person runs `directive install --repair`, or removes the untracked hook files",
    );
  });

  it("blocks every tool call (including npm ci) with hook-protocol-skew when protocol < floor, and never spawns hook-bin.js", () => {
    const { root, home, spawnMarker } = makeProject({
      pinVersion: "0.132.3",
      installedVersion: "0.132.3",
      directive: null, // pre-protocol runtime (level 0 < 1)
      lockfile: "package-lock.json",
    });

    // Even exact project install is NOT admitted under protocol skew ("No new admit").
    const agyInstall = runOuter(root, home, "agy", {
      toolCall: { name: "run_command", args: { CommandLine: "npm ci" } },
      cwd: root,
      workspacePaths: [root],
    });
    expect(agyInstall.status).toBe(0);
    const agyOut = JSON.parse(String(agyInstall.stdout)) as { decision: string; reason: string };
    expect(agyOut.decision).toBe("deny");
    expect(agyOut.reason).toBe(HOST_HOOK_PROTOCOL_SKEW_REASON);
    expect(existsSync(spawnMarker)).toBe(false);

    const claude = runOuter(root, home, "claude", {
      tool_name: "Read",
      tool_input: { file_path: "README.md" },
      cwd: root,
    });
    expect(claude.status).toBe(2);
    expect(String(claude.stderr)).toContain(HOST_HOOK_PROTOCOL_SKEW_REASON);
    expect(existsSync(spawnMarker)).toBe(false);

    // Raised protocol floor (e.g., future floor = 2 against contract = 1) blocks the same way.
    const raised = makeProject({
      pinVersion: "0.132.3",
      installedVersion: "0.132.3",
      directive: { contract: 1 },
    });
    const agyRaised = runOuter(
      raised.root,
      raised.home,
      "agy",
      {
        toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
        cwd: raised.root,
        workspacePaths: [raised.root],
      },
      { minRuntimeProtocol: 2 },
    );
    expect(agyRaised.status).toBe(0);
    expect(JSON.parse(String(agyRaised.stdout))).toEqual({
      decision: "deny",
      reason: HOST_HOOK_PROTOCOL_SKEW_REASON,
    });
    expect(existsSync(raised.spawnMarker)).toBe(false);
  });

  it("spawns hook-bin.js unchanged when runtime == pin and protocol >= floor", () => {
    const atFloor = makeProject({
      pinVersion: "0.132.3",
      installedVersion: "0.132.3",
      directive: { contract: 1 },
    });
    const agy = runOuter(atFloor.root, atFloor.home, "agy", {
      toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
      cwd: atFloor.root,
      workspacePaths: [atFloor.root],
    });
    expect(agy.status).toBe(0);
    expect(JSON.parse(String(agy.stdout))).toEqual({ decision: "allow" });
    expect(existsSync(atFloor.spawnMarker)).toBe(true);

    const aboveFloor = makeProject({
      pinVersion: "0.132.3",
      installedVersion: "0.132.3",
      directive: { contract: 1, hookProtocol: 2 },
    });
    const claude = runOuter(
      aboveFloor.root,
      aboveFloor.home,
      "claude",
      { tool_name: "Read", tool_input: { file_path: "README.md" }, cwd: aboveFloor.root },
      { minRuntimeProtocol: 2 },
    );
    expect(claude.status).toBe(0);
    expect(existsSync(aboveFloor.spawnMarker)).toBe(true);
  });
});
