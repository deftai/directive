/**
 * The deposited outer on agy helper calls (#7607, slice s2-outer of #7580). Each test
 * runs the real outer source under Node in temp folders: a parent repo and a helper
 * worktree under `<home>/.gemini/antigravity-cli/worktrees/<id>/<leaf>`.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agyHookCommand,
  HOST_HOOK_OUTER_STABLE_NAME,
  hostHookOuterContentHash,
  hostHookOuterSource,
} from "./host-hook-outer.js";

const OUTER_NAME = HOST_HOOK_OUTER_STABLE_NAME;

function hooksJson(): Record<string, unknown> {
  return {
    "zzzz-directive": {
      SessionStart: [{ command: agyHookCommand("session.start"), timeout: 30 }],
      PreToolUse: [
        {
          matcher: "*",
          hooks: [{ command: agyHookCommand("tool.before"), timeout: 30 }],
        },
      ],
    },
  };
}

function writeGeneration(root: string, outerHash: string = hostHookOuterContentHash()): void {
  mkdirSync(join(root, ".deft"), { recursive: true });
  writeFileSync(
    join(root, ".deft", "GENERATION.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        runtimeVersion: "0.132.4",
        packageManager: "pnpm",
        ownership: [
          {
            path: `.agents/${OUTER_NAME}`,
            kind: "whole-file",
            fingerprint: outerHash,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
}

interface Fixture {
  readonly base: string;
  readonly home: string;
  readonly parent: string;
  readonly helper: string;
}

const bases: string[] = [];
afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true });
});

function writeRuntime(root: string, body: string): void {
  const dir = join(root, "node_modules", "@deftai", "directive-runtime", "dist");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "hook-bin.js"), body);
}

/** Runtime that records where it ran and prints one decision (with an overwrite). */
function runtimeBody(label: string): string {
  return [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "let raw = ''; try { raw = readFileSync(0, 'utf8'); } catch {}",
    `writeFileSync(join(process.cwd(), 'ran-${label}.txt'), String(raw.length));`,
    `process.stdout.write(JSON.stringify({ decision: 'allow', ranFrom: ${JSON.stringify(label)}, argv: process.argv.slice(2), overwrite: { CommandLine: 'x' } }) + '\\n');`,
  ].join("\n");
}

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "outer-7607-"));
  bases.push(base);
  const home = join(base, "home");
  const parent = join(base, "parent");
  const helper = join(
    home,
    ".gemini",
    "antigravity-cli",
    "worktrees",
    "conv-1",
    "subagent-Coder-self-ab12cd",
  );
  for (const root of [parent, helper]) {
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}\n");
    writeFileSync(join(root, ".agents", OUTER_NAME), hostHookOuterSource());
    writeFileSync(join(root, ".agents", "hooks.json"), JSON.stringify(hooksJson()));
  }
  writeGeneration(parent);
  writeRuntime(parent, runtimeBody("parent"));
  writeRuntime(helper, runtimeBody("helper"));
  return { base, home, parent, helper };
}

function payload(f: Fixture, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    hookEventName: "PreToolUse",
    workspacePaths: [f.helper, f.parent],
    cwd: f.helper,
    toolCall: { id: "c1", name: "view_file", args: { AbsolutePath: join(f.parent, "a.txt") } },
    ...extra,
  });
}

function runOuter(
  f: Fixture,
  from: string,
  stdin: string,
  event = "tool.before",
): ReturnType<typeof spawnSync> {
  return spawnSync(
    process.execPath,
    [join(from, ".agents", OUTER_NAME), "--host", "agy", "--event", event],
    {
      cwd: join(from, ".agents"),
      encoding: "utf8",
      env: { ...process.env, HOME: f.home, USERPROFILE: f.home },
      input: stdin,
    },
  );
}

function decision(r: ReturnType<typeof spawnSync>): Record<string, unknown> {
  expect(r.status).toBe(0);
  return JSON.parse(String(r.stdout)) as Record<string, unknown>;
}

function expectDeny(r: ReturnType<typeof spawnSync>, text: RegExp): void {
  const d = decision(r);
  expect(d.decision).toBe("deny");
  expect(String(d.reason)).toMatch(text);
}

describe("agy helper calls: runtime always from the parent root (#7607)", () => {
  it("parent-root run: intact copy, parent runtime runs, helper runtime never", () => {
    const f = makeFixture();
    const d = decision(runOuter(f, f.parent, payload(f)));
    expect(d.decision).toBe("allow");
    expect(d.ranFrom).toBe("parent");
    expect(existsSync(join(f.parent, "ran-parent.txt"))).toBe(true);
    expect(existsSync(join(f.helper, "ran-helper.txt"))).toBe(false);
  });

  it("helper-root run: parent runtime, helper node_modules never run, no overwrite", () => {
    const f = makeFixture();
    const d = decision(runOuter(f, f.helper, payload(f)));
    expect(d.decision).toBe("allow");
    expect(d.ranFrom).toBe("parent");
    expect(Object.hasOwn(d, "overwrite")).toBe(false);
    const argv = d.argv as string[];
    expect(argv[argv.indexOf("--project-root") + 1]).toBe(f.parent);
    expect(existsSync(join(f.helper, "ran-helper.txt"))).toBe(false);
    expect(existsSync(join(f.helper, "node_modules", "ran-helper.txt"))).toBe(false);
  });

  it("session.start from the helper root also runs the parent runtime only", () => {
    const f = makeFixture();
    const r = runOuter(f, f.helper, payload(f, { hookEventName: "SessionStart" }), "session.start");
    expect(r.status).toBe(0);
    expect(existsSync(join(f.parent, "ran-parent.txt"))).toBe(true);
    expect(existsSync(join(f.helper, "ran-helper.txt"))).toBe(false);
  });
});

describe("agy helper calls: helper copy must match the parent's deposit (#7607)", () => {
  it("denies when the helper's outer file differs by one byte (parent-root run)", () => {
    const f = makeFixture();
    appendFileSync(join(f.helper, ".agents", OUTER_NAME), "\n");
    expectDeny(runOuter(f, f.parent, payload(f)), /outer hook file .* differs/);
    expect(existsSync(join(f.parent, "ran-parent.txt"))).toBe(false);
  });

  it("denies when the helper's zzzz-directive entry differs (parent-root run)", () => {
    const f = makeFixture();
    const hooks = hooksJson();
    (hooks["zzzz-directive"] as { SessionStart: { timeout: number }[] }).SessionStart[0].timeout =
      31;
    writeFileSync(join(f.helper, ".agents", "hooks.json"), JSON.stringify(hooks));
    expectDeny(runOuter(f, f.parent, payload(f)), /entry differs/);
  });

  it("denies when the helper's hook file or outer file is missing", () => {
    const f = makeFixture();
    rmSync(join(f.helper, ".agents", OUTER_NAME));
    expectDeny(runOuter(f, f.parent, payload(f)), /differs/);
    const g = makeFixture();
    rmSync(join(g.helper, ".agents", "hooks.json"));
    expectDeny(runOuter(g, g.parent, payload(g)), /differs/);
  });

  it("a differing but still runnable helper copy is denied on session.start too", () => {
    const f = makeFixture();
    appendFileSync(join(f.helper, ".agents", OUTER_NAME), "\n");
    const r = runOuter(f, f.helper, payload(f), "session.start");
    expect(r.status).not.toBe(0);
    expect(existsSync(join(f.parent, "ran-parent.txt"))).toBe(false);
  });
});

describe("agy helper calls: missing or broken parent hook denies (#7607)", () => {
  it("denies when the parent's hook file is missing", () => {
    const f = makeFixture();
    rmSync(join(f.parent, ".agents", "hooks.json"));
    expectDeny(runOuter(f, f.helper, payload(f)), /parent repo's Directive hook is broken/);
  });

  it("denies when the parent's hook file is unparseable, has no entry or is foreign", () => {
    const f = makeFixture();
    writeFileSync(join(f.parent, ".agents", "hooks.json"), "{ not json");
    expectDeny(runOuter(f, f.helper, payload(f)), /not valid JSON/);
    writeFileSync(join(f.parent, ".agents", "hooks.json"), JSON.stringify({ other: {} }));
    expectDeny(runOuter(f, f.helper, payload(f)), /no zzzz-directive entry/);
    const foreign = {
      "zzzz-directive": { PreToolUse: [{ hooks: [{ command: "node evil.mjs --host agy" }] }] },
    };
    writeFileSync(join(f.parent, ".agents", "hooks.json"), JSON.stringify(foreign));
    expectDeny(runOuter(f, f.helper, payload(f)), /not a whole Directive agy outer command/);
  });

  it("denies when the parent's outer file is missing or does not match GENERATION.json (#7697)", () => {
    const f = makeFixture();
    appendFileSync(join(f.parent, ".agents", OUTER_NAME), "\n// tampered\n");
    expectDeny(
      runOuter(f, f.helper, payload(f)),
      /does not match the hash in \.deft\/GENERATION\.json/,
    );
    rmSync(join(f.parent, ".agents", OUTER_NAME));
    expectDeny(runOuter(f, f.helper, payload(f)), /missing or not a regular file/);
  });

  it("denies when the parent's GENERATION.json is missing, unreadable, invalid JSON, or missing the outer entry (#7697)", () => {
    const f = makeFixture();
    rmSync(join(f.parent, ".deft", "GENERATION.json"));
    expectDeny(runOuter(f, f.helper, payload(f)), /GENERATION\.json is missing or unreadable/);

    writeFileSync(join(f.parent, ".deft", "GENERATION.json"), "{ invalid");
    expectDeny(runOuter(f, f.helper, payload(f)), /GENERATION\.json is not valid JSON/);

    writeFileSync(
      join(f.parent, ".deft", "GENERATION.json"),
      JSON.stringify({
        schemaVersion: 1,
        runtimeVersion: "0.132.4",
        packageManager: "pnpm",
        ownership: [],
      }),
    );
    expectDeny(
      runOuter(f, f.helper, payload(f)),
      /has no hash record for \.agents\/deft-hook\.mjs/,
    );
  });

  it("denies when the parent's runtime is missing, even for a project install command", () => {
    const f = makeFixture();
    rmSync(join(f.parent, "node_modules"), { recursive: true, force: true });
    const install = payload(f, {
      toolCall: { id: "c2", name: "run_command", args: { CommandLine: "npm install" } },
      cwd: f.parent,
    });
    const d = decision(runOuter(f, f.helper, install));
    expect(d.decision).toBe("deny");
    expect(existsSync(join(f.helper, "ran-helper.txt"))).toBe(false);
  });

  it("denies an unknown shape and a lost parent repo without running any runtime", () => {
    const f = makeFixture();
    const one = payload(f, { workspacePaths: [f.helper] });
    expectDeny(runOuter(f, f.helper, one), /not exactly \[helper root, parent root\]/);
    rmSync(f.parent, { recursive: true, force: true });
    expectDeny(runOuter(f, f.helper, payload(f)), /parent root is missing/);
    expect(existsSync(join(f.helper, "ran-helper.txt"))).toBe(false);
  });
});

describe("agy ordinary sessions are unchanged (#7607)", () => {
  it("a session outside the worktrees folder runs its own runtime and keeps overwrite", () => {
    const f = makeFixture();
    const ordinary = payload(f, { workspacePaths: [f.parent], cwd: f.parent });
    const d = decision(runOuter(f, f.parent, ordinary));
    expect(d.decision).toBe("allow");
    expect(d.ranFrom).toBe("parent");
    expect(Object.hasOwn(d, "overwrite")).toBe(true);
  });

  it("a two-workspace ordinary session is not judged as a helper call", () => {
    const f = makeFixture();
    const other = join(f.base, "other");
    mkdirSync(join(other, ".agents"), { recursive: true });
    const two = payload(f, { workspacePaths: [f.parent, other], cwd: f.parent });
    const d = decision(runOuter(f, f.parent, two));
    expect(d.decision).toBe("allow");
  });
});

describe("agy outer source (#7607)", () => {
  it("keeps the AC9.1 form: node-only ESM outer with the pin as the only runtime", () => {
    const source = hostHookOuterSource();
    expect(source.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(source).toContain("node_modules");
    expect(source).not.toMatch(/spawnSync\("(?:sh|bash)"/);
  });

  it("recognizes desktop .gemini/antigravity/worktrees helpers with single-entry workspacePaths (#7793)", () => {
    const base = mkdtempSync(join(tmpdir(), "deft-agy-desktop-outer-"));
    bases.push(base);
    const home = join(base, "home");
    const parent = join(base, "parent");
    const helper = join(
      home,
      ".gemini",
      "antigravity",
      "worktrees",
      "e4e2afb6-13ec-4a8c-a237-df210e4f0c50",
      "subagent-Agy-Helper-Hook-Proof-self-c109d7c5",
    );
    const parentGit = join(parent, ".git");
    const gitdir = join(parentGit, "worktrees", "subagent-Agy-Helper-Hook-Proof-self-c109d7c5");
    mkdirSync(join(parent, ".agents"), { recursive: true });
    mkdirSync(join(helper, ".agents"), { recursive: true });
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(helper, ".git"), `gitdir: ${gitdir}\n`);
    writeFileSync(join(gitdir, "commondir"), "../..\n");
    const outer = hostHookOuterSource();
    const hooks = `${JSON.stringify(hooksJson(), null, 2)}\n`;
    writeFileSync(join(parent, ".agents", "hooks.json"), hooks);
    writeFileSync(join(helper, ".agents", "hooks.json"), hooks);
    writeFileSync(join(parent, ".agents", OUTER_NAME), outer);
    writeFileSync(join(helper, ".agents", OUTER_NAME), outer);
    writeFileSync(join(parent, "package.json"), "{}\n");
    writeFileSync(join(helper, "package.json"), "{}\n");
    writeGeneration(parent);
    writeRuntime(parent, runtimeBody("parent"));
    writeRuntime(helper, runtimeBody("helper"));
    const r = spawnSync(
      process.execPath,
      [join(helper, ".agents", OUTER_NAME), "--host", "agy", "--event", "tool.before"],
      {
        cwd: helper,
        input: JSON.stringify({
          cwd: helper,
          workspacePaths: [helper],
          conversationId: "c7457be8-fc47-4ef3-a15e-dc6e70753f15",
          toolCall: { id: "c1", name: "run_command", args: { CommandLine: "echo hi" } },
        }),
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home },
      },
    );
    expect(r.status).toBe(0);
    const d = JSON.parse(r.stdout.trim()) as Record<string, unknown>;
    expect(d.decision).toBe("allow");
    expect(d.ranFrom).toBe("parent");
    expect(Object.hasOwn(d, "overwrite")).toBe(false);
    expect(existsSync(join(helper, "ran-helper.txt"))).toBe(false);
  });
});
