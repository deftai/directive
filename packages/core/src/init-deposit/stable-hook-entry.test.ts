/**
 * #7560 / #7697 (slice s1-stable-name): stable `<host dir>/deft-hook.mjs` outer,
 * atomic writes, legacy `deft-hook-<sha8>.mjs` forwarders (switching run vs later
 * cleanup), missing-hook blocking (never MODULE_NOT_FOUND, never allow), no
 * fallback lookup, matcher coverage, and RC-7293223883 `.prettierignore`/`.gitattributes`
 * updates.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENTRY_GUARD_MESSAGES } from "../install-health/constants.js";
import {
  classifyDirectiveOwnedChange,
  hostHookOuterPathPattern,
  isDirectiveHookCommand,
} from "../install-health/owned-paths.js";
import { checkKillSwitchReaderMarkers } from "../install-health/wiring.js";
import { writeAgentHookDeposit } from "./agent-hooks.js";
import {
  agyHookCommand,
  HOST_HOOK_OUTER_STABLE_NAME,
  hostHookEntryFields,
  hostHookEntryPrefix,
  hostHookLegacyForwarderSource,
  hostHookOuterCommand,
  hostHookOuterContentHash,
  hostHookOuterFileName,
  hostHookOuterGlobRel,
  hostHookOuterRelPath,
  hostHookOuterSource,
  isHostHookLegacyForwarder,
  isHostHookOuterCommand,
  isManagedAgyHookEntry,
  reconcileLegacyHostHookOuters,
  referencedHostHookOuterNames,
  removeHostHookOuterModules,
  stripHostHookRegistrationInPlace,
  writeHostHookOuterAtomic,
} from "./host-hook-outer.js";
import { isInstallerManagedPath } from "./hygiene.js";
import {
  addPrettierIgnoreHookLine,
  PRETTIERIGNORE_HOOK_FILES_LINE,
  PRETTIERIGNORE_MANAGED_HEADER,
} from "./retired-copy-model-lines.js";
import { ensureGitattributes, MANAGED_WIRING_GITATTRIBUTES_LINES } from "./scaffold.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

function tempRepo(prefix = "deft-7697-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], {
    cwd: dir,
    stdio: "ignore",
  });
  writeFileSync(join(dir, "package.json"), '{"name":"fx","private":true}\n');
  return dir;
}

function seedStubPin(root: string): void {
  const bin = join(root, "node_modules/@deftai/directive-runtime/dist/hook-bin.js");
  mkdirSync(join(bin, ".."), { recursive: true });
  writeFileSync(
    bin,
    'process.stdout.write(JSON.stringify({ decision: "allow", args: process.argv.slice(2) }) + "\\n");\n',
  );
}

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const home = join(root, ".test-home");
  mkdirSync(home, { recursive: true });
  return { ...process.env, HOME: home, USERPROFILE: home };
}

describe("stable host hook entry name (#7697 clauses 1, 5)", () => {
  it("writes <host dir>/deft-hook.mjs atomically and registers the stable name for all hosts", () => {
    const root = tempRepo();
    writeAgentHookDeposit(root);

    for (const host of ["claude", "codex", "cursor", "grok", "agy"] as const) {
      const rel = hostHookOuterRelPath(host);
      expect(rel.endsWith(`/${HOST_HOOK_OUTER_STABLE_NAME}`)).toBe(true);
      expect(existsSync(join(root, rel))).toBe(true);
      const dirEntries = readdirSync(join(root, rel, ".."));
      expect(dirEntries.some((f) => f.includes(".tmp"))).toBe(false);
    }

    expect(readFileSync(join(root, ".agents/hooks.json"), "utf8")).toContain(
      "node deft-hook.mjs --host agy --event tool.before",
    );
    expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toContain(
      ".claude/deft-hook.mjs",
    );
    expect(readFileSync(join(root, ".codex/hooks.json"), "utf8")).toContain(
      "node .codex/deft-hook.mjs",
    );
    expect(readFileSync(join(root, ".cursor/hooks.json"), "utf8")).toContain(
      "node .cursor/hooks/deft-hook.mjs",
    );
    expect(readFileSync(join(root, ".grok/hooks/deft.json"), "utf8")).toContain(
      "node .grok/hooks/deft-hook.mjs",
    );
  });

  it("computes LF-normalized SHA-256 content hashes independent of CRLF", () => {
    const lf = hostHookOuterSource();
    const crlf = lf.replace(/\n/g, "\r\n");
    expect(hostHookOuterContentHash(crlf)).toBe(hostHookOuterContentHash(lf));
    expect(hostHookOuterContentHash(lf)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("leaves a cached command working when an upgrade changes the outer content", () => {
    const root = tempRepo();
    seedStubPin(root);
    writeAgentHookDeposit(root);
    const cachedArgs = [
      join(root, ".agents/deft-hook.mjs"),
      "--host",
      "agy",
      "--event",
      "tool.before",
    ];

    const before = spawnSync(process.execPath, cachedArgs, {
      cwd: join(root, ".agents"),
      env: isolatedEnv(root),
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        workspacePaths: [root],
        toolCall: { name: "read_file" },
        cwd: root,
      }),
      encoding: "utf8",
    });
    expect(before.status).toBe(0);
    expect(JSON.parse(before.stdout)).toMatchObject({ decision: "allow" });

    // Simulate an upgrade atomically replacing deft-hook.mjs with updated source.
    const updated = `${hostHookOuterSource()}\n// upgraded-outer-marker\n`;
    writeHostHookOuterAtomic(root, ".agents/deft-hook.mjs", updated);

    const after = spawnSync(process.execPath, cachedArgs, {
      cwd: join(root, ".agents"),
      env: isolatedEnv(root),
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        workspacePaths: [root],
        toolCall: { name: "read_file" },
        cwd: root,
      }),
      encoding: "utf8",
    });
    expect(after.status).toBe(0);
    expect(JSON.parse(after.stdout)).toMatchObject({ decision: "allow" });
  });
});

describe("legacy forwarders and clause 6 regression (#7697 clauses 2, 4, 6, 9)", () => {
  it("uses Node built-ins only in the forwarder source", () => {
    const src = hostHookLegacyForwarderSource();
    expect(isHostHookLegacyForwarder(src)).toBe(true);
    const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((mod) => mod?.startsWith("node:"))).toBe(true);
  });

  it("switching run turns legacy deft-hook-<sha8>.mjs into forwarders; later run removes unreferenced forwarders; third run changes nothing", () => {
    const root = tempRepo();
    seedStubPin(root);
    const legacySha = "1a2b3c4d";
    const legacyName = hostHookOuterFileName(legacySha);
    mkdirSync(join(root, ".agents"), { recursive: true });
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".agents", legacyName), hostHookOuterSource());
    writeFileSync(join(root, ".claude", legacyName), hostHookOuterSource());
    // Capture pre-switch registered commands for agy and Claude.
    const preSwitchAgyCmd = agyHookCommand(legacySha, "tool.before");
    const preSwitchClaudeFields = hostHookEntryFields(
      `${hostHookEntryPrefix("claude", legacySha)} --host claude --event tool.before`,
    );

    // Run 1: switching deposit.
    writeAgentHookDeposit(root);
    expect(existsSync(join(root, ".agents/deft-hook.mjs"))).toBe(true);
    expect(existsSync(join(root, ".claude/deft-hook.mjs"))).toBe(true);
    // Legacy hashed files are NOT deleted on the switching run; they become forwarders.
    expect(existsSync(join(root, ".agents", legacyName))).toBe(true);
    expect(existsSync(join(root, ".claude", legacyName))).toBe(true);
    expect(isHostHookLegacyForwarder(readFileSync(join(root, ".agents", legacyName), "utf8"))).toBe(
      true,
    );
    expect(isHostHookLegacyForwarder(readFileSync(join(root, ".claude", legacyName), "utf8"))).toBe(
      true,
    );

    // Forwarder forwards to sibling deft-hook.mjs with the same arguments.
    const agyArgs = preSwitchAgyCmd.split(" ").slice(1);
    const forwardedAgy = spawnSync(process.execPath, agyArgs, {
      cwd: join(root, ".agents"),
      env: isolatedEnv(root),
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        workspacePaths: [root],
        toolCall: { name: "read_file" },
        cwd: root,
      }),
      encoding: "utf8",
    });
    expect(forwardedAgy.status).toBe(0);
    expect(JSON.parse(forwardedAgy.stdout)).toMatchObject({
      decision: "allow",
      args: ["--host", "agy", "--event", "tool.before", "--kill-switch-reader", "v1"],
    });

    const forwardedClaude = spawnSync(process.execPath, preSwitchClaudeFields.args ?? [], {
      cwd: root,
      input: JSON.stringify({ tool_name: "Read", cwd: root }),
      encoding: "utf8",
    });
    expect(forwardedClaude.status).toBe(0);
    expect(JSON.parse(forwardedClaude.stdout)).toMatchObject({
      decision: "allow",
      args: ["--host", "claude", "--event", "tool.before", "--kill-switch-reader", "v1"],
    });

    // Clause 6 regression: remove ONLY deft-hook.mjs, then run captured pre-switch agy + Claude
    // commands for both read-only and mutating tool calls.
    rmSync(join(root, ".agents/deft-hook.mjs"));
    rmSync(join(root, ".claude/deft-hook.mjs"));

    const expectedPrefix = ENTRY_GUARD_MESSAGES["missing-hook"].split("{checkout}")[0] as string;
    for (const payload of [
      { toolCall: { name: "read_file", args: { Path: "README.md" } }, cwd: root },
      { toolCall: { name: "write_file", args: { Path: "x.ts" } }, cwd: root },
    ]) {
      const res = spawnSync(process.execPath, agyArgs, {
        cwd: join(root, ".agents"),
        input: JSON.stringify(payload),
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      expect(res.stderr).not.toContain("MODULE_NOT_FOUND");
      const out = JSON.parse(res.stdout) as { decision: string; reason: string };
      expect(out.decision).toBe("deny");
      expect(out.reason).toContain(expectedPrefix);
      expect(out.reason).toContain(root);
      expect(out.reason).toContain("directive install --repair");
    }

    for (const payload of [
      { tool_name: "Read", tool_input: { file_path: "README.md" }, cwd: root },
      { tool_name: "Bash", tool_input: { command: "echo hi" }, cwd: root },
    ]) {
      const res = spawnSync(process.execPath, preSwitchClaudeFields.args ?? [], {
        cwd: root,
        input: JSON.stringify(payload),
        encoding: "utf8",
      });
      expect(res.status).toBe(2);
      expect(res.stderr).not.toContain("MODULE_NOT_FOUND");
      expect(res.stderr).toContain(expectedPrefix);
      expect(res.stderr).toContain(root);
      expect(res.stderr).toContain("directive install --repair");
    }

    // Run 2 (later run): removes unreferenced forwarders and lists them.
    const cleanupAgy = reconcileLegacyHostHookOuters(
      root,
      "agy",
      new Set([HOST_HOOK_OUTER_STABLE_NAME]),
    );
    expect(cleanupAgy.forwarded).toEqual([]);
    expect(cleanupAgy.removed).toEqual([`.agents/${legacyName}`]);
    expect(existsSync(join(root, ".agents", legacyName))).toBe(false);

    const cleanupClaude = reconcileLegacyHostHookOuters(
      root,
      "claude",
      new Set([HOST_HOOK_OUTER_STABLE_NAME]),
    );
    expect(cleanupClaude.forwarded).toEqual([]);
    expect(cleanupClaude.removed).toEqual([`.claude/${legacyName}`]);
    expect(existsSync(join(root, ".claude", legacyName))).toBe(false);

    // Run 3 (second run after cleanup): changes nothing.
    expect(
      reconcileLegacyHostHookOuters(root, "agy", new Set([HOST_HOOK_OUTER_STABLE_NAME])),
    ).toEqual({
      forwarded: [],
      removed: [],
    });
    expect(
      reconcileLegacyHostHookOuters(root, "claude", new Set([HOST_HOOK_OUTER_STABLE_NAME])),
    ).toEqual({
      forwarded: [],
      removed: [],
    });
  });

  it("blocks in host form when deft-hook.mjs is missing or not a regular file, and never falls back to decoy files (clauses 4, 9)", () => {
    const root = tempRepo();
    const dir = join(root, ".agents");
    mkdirSync(dir, { recursive: true });
    const forwarderPath = join(dir, "deft-hook-deadbeef.mjs");
    writeFileSync(forwarderPath, hostHookLegacyForwarderSource());
    // Decoy files that would print allow if any glob/fallback lookup ran.
    writeFileSync(
      join(dir, "deft-hook-cafebabe.mjs"),
      'process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");\n',
    );
    writeFileSync(
      join(dir, "hooks.json"),
      JSON.stringify({
        "zzzz-directive": {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ command: "node deft-hook-cafebabe.mjs --host agy --event tool.before" }],
            },
          ],
        },
      }),
    );

    // Missing deft-hook.mjs: never runs decoy.
    const agyMissing = spawnSync(
      process.execPath,
      [forwarderPath, "--host", "agy", "--event", "tool.before"],
      { cwd: dir, input: "{}", encoding: "utf8" },
    );
    expect(agyMissing.status).toBe(0);
    expect(JSON.parse(agyMissing.stdout).decision).toBe("deny");

    // Cursor form: permission: "deny" on exit 0.
    const cursorMissing = spawnSync(
      process.execPath,
      [forwarderPath, "--host", "cursor", "--event", "tool.before"],
      { cwd: dir, input: "{}", encoding: "utf8" },
    );
    expect(cursorMissing.status).toBe(0);
    expect(JSON.parse(cursorMissing.stdout)).toMatchObject({ permission: "deny" });

    // Grok form: decision: "deny" on exit 0.
    const grokMissing = spawnSync(
      process.execPath,
      [forwarderPath, "--host", "grok", "--event", "tool.before"],
      { cwd: dir, input: "{}", encoding: "utf8" },
    );
    expect(grokMissing.status).toBe(0);
    expect(JSON.parse(grokMissing.stdout)).toMatchObject({ decision: "deny" });

    // Directory at deft-hook.mjs: not a regular file -> still blocks.
    mkdirSync(join(dir, "deft-hook.mjs"));
    const dirTarget = spawnSync(
      process.execPath,
      [forwarderPath, "--host", "agy", "--event", "tool.before"],
      { cwd: dir, input: "{}", encoding: "utf8" },
    );
    expect(dirTarget.status).toBe(0);
    expect(JSON.parse(dirTarget.stdout).decision).toBe("deny");
    rmSync(join(dir, "deft-hook.mjs"), { recursive: true, force: true });

    // Symlink at deft-hook.mjs -> decoy: not a regular file -> still blocks.
    try {
      symlinkSync(join(dir, "deft-hook-cafebabe.mjs"), join(dir, "deft-hook.mjs"));
      const linkTarget = spawnSync(
        process.execPath,
        [forwarderPath, "--host", "agy", "--event", "tool.before"],
        { cwd: dir, input: "{}", encoding: "utf8" },
      );
      expect(linkTarget.status).toBe(0);
      expect(JSON.parse(linkTarget.stdout).decision).toBe("deny");
    } catch {
      // Symlink creation may require privilege on some Windows hosts.
    }
  });
});

describe("matchers, ownership, and RC-7293223883 surfaces (#7697 clauses 3, 7)", () => {
  it("accepts stable deft-hook.mjs and legacy deft-hook-<sha8>.mjs, rejecting off-pattern or out-of-dir paths", () => {
    expect(
      isHostHookOuterCommand("node .claude/deft-hook.mjs --host claude --event tool.before"),
    ).toBe(true);
    expect(
      isHostHookOuterCommand(
        "node .claude/deft-hook-1a2b3c4d.mjs --host claude --event tool.before",
      ),
    ).toBe(true);
    expect(isHostHookOuterCommand("node .claude/deft-hook-custom.mjs --host claude")).toBe(false);

    expect(hostHookOuterCommand("claude")).toBe("node .claude/deft-hook.mjs");
    expect(hostHookOuterGlobRel("claude")).toBe(".claude/deft-hook*.mjs");
    expect(hostHookOuterGlobRel("cursor")).toBe(".cursor/hooks/deft-hook*.mjs");

    expect(
      isManagedAgyHookEntry({
        PreToolUse: [
          {
            matcher: "*",
            hooks: [{ command: "node deft-hook.mjs --host agy --event tool.before" }],
          },
        ],
      }),
    ).toBe(true);
    expect(
      isManagedAgyHookEntry({
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              { command: "node deft-hook.mjs --host agy --event tool.before && node mine.mjs" },
            ],
          },
        ],
      }),
    ).toBe(false);

    expect(
      referencedHostHookOuterNames({
        a: "node deft-hook.mjs --host agy",
        b: "node .claude/deft-hook-1a2b3c4d.mjs --host claude",
        c: "node .claude/deft-hook-other.mjs",
      }),
    ).toEqual(new Set(["deft-hook.mjs", "deft-hook-1a2b3c4d.mjs"]));

    expect(hostHookOuterPathPattern(".claude").test(".claude/deft-hook.mjs")).toBe(true);
    expect(hostHookOuterPathPattern(".claude").test(".claude/deft-hook-1a2b3c4d.mjs")).toBe(true);
    expect(hostHookOuterPathPattern(".claude").test(".claude/deft-hook-custom.mjs")).toBe(false);
    expect(hostHookOuterPathPattern(".claude").test("src/deft-hook.mjs")).toBe(false);

    expect(isInstallerManagedPath(".agents/deft-hook.mjs")).toBe(true);
    expect(isInstallerManagedPath(".claude/deft-hook.mjs")).toBe(true);
    expect(isInstallerManagedPath(".cursor/hooks/deft-hook.mjs")).toBe(true);
    expect(isInstallerManagedPath(".agents/my-hook.mjs")).toBe(false);

    expect(
      isDirectiveHookCommand("node .codex/deft-hook.mjs --host codex --event tool.before"),
    ).toBe(true);
    expect(classifyDirectiveOwnedChange("src/deft-hook.mjs", null, "x")).toBe("not-owned");

    const root = tempRepo();
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude/deft-hook.mjs"), "// stable\n");
    writeFileSync(join(root, ".claude/deft-hook-1a2b3c4d.mjs"), "// legacy\n");
    writeFileSync(join(root, ".claude/user-hook.mjs"), "// user\n");
    writeFileSync(join(root, ".claude/deft-hook-custom.mjs"), "// custom\n");
    const removed = removeHostHookOuterModules(root, "claude");
    expect(removed.sort()).toEqual([".claude/deft-hook-1a2b3c4d.mjs", ".claude/deft-hook.mjs"]);
    expect(existsSync(join(root, ".claude/user-hook.mjs"))).toBe(true);
    expect(existsSync(join(root, ".claude/deft-hook-custom.mjs"))).toBe(true);
  });

  it("swaps .prettierignore **/deft-hook-*.mjs to **/deft-hook*.mjs in place and updates .gitattributes with .agents/deft-hook*.mjs", () => {
    expect(PRETTIERIGNORE_HOOK_FILES_LINE).toBe("**/deft-hook*.mjs");
    const oldPrettier = `dist/\n\n${PRETTIERIGNORE_MANAGED_HEADER}\n**/deft-hook-*.mjs\ncoverage/\n`;
    const swapped = addPrettierIgnoreHookLine(oldPrettier);
    expect(swapped).toBe(
      `dist/\n\n${PRETTIERIGNORE_MANAGED_HEADER}\n**/deft-hook*.mjs\ncoverage/\n`,
    );
    expect(addPrettierIgnoreHookLine(swapped as string)).toBeNull();

    expect(MANAGED_WIRING_GITATTRIBUTES_LINES).toContain(".agents/deft-hook*.mjs text=auto eol=lf");
    expect(MANAGED_WIRING_GITATTRIBUTES_LINES).toContain(".claude/deft-hook*.mjs text=auto eol=lf");
    expect(MANAGED_WIRING_GITATTRIBUTES_LINES).toContain(".codex/deft-hook*.mjs text=auto eol=lf");
    expect(MANAGED_WIRING_GITATTRIBUTES_LINES).toContain(
      ".cursor/hooks/deft-hook*.mjs text=auto eol=lf",
    );

    const root = tempRepo();
    writeFileSync(
      join(root, ".gitattributes"),
      "*.png binary\n.claude/deft-hook-*.mjs text=auto eol=lf\n.codex/deft-hook-*.mjs text=auto eol=lf\n.cursor/hooks/deft-hook-*.mjs text=auto eol=lf\n",
    );
    expect(ensureGitattributes(root, { printf: () => {} })).toBe(true);
    const attrs = readFileSync(join(root, ".gitattributes"), "utf8");
    expect(attrs).toContain("*.png binary");
    expect(attrs).toContain(".agents/deft-hook*.mjs text=auto eol=lf");
    expect(attrs).toContain(".claude/deft-hook*.mjs text=auto eol=lf");
    expect(attrs).not.toContain("deft-hook-*.mjs");
    expect(ensureGitattributes(root, { printf: () => {} })).toBe(false);
  });

  it("keeps sibling deft-hook.mjs during opt-out strip when a preserved chained hook names a legacy forwarder", () => {
    const root = tempRepo();
    const agentsDir = join(root, ".agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, "hooks.json"),
      JSON.stringify(
        {
          "zzzz-directive": {
            PreToolUse: [
              {
                matcher: "*",
                hooks: [
                  {
                    command:
                      "node deft-hook-1a2b3c4d.mjs --host agy --event tool.before && node mine.mjs",
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(join(agentsDir, "deft-hook.mjs"), hostHookOuterSource());
    writeFileSync(join(agentsDir, "deft-hook-1a2b3c4d.mjs"), hostHookLegacyForwarderSource());
    writeFileSync(join(agentsDir, "deft-hook-deadbeef.mjs"), hostHookLegacyForwarderSource());

    const res = stripHostHookRegistrationInPlace(root, "agy");
    expect(res.error).toBeUndefined();
    expect(existsSync(join(agentsDir, "deft-hook-1a2b3c4d.mjs"))).toBe(true);
    expect(existsSync(join(agentsDir, "deft-hook.mjs"))).toBe(true);
    expect(existsSync(join(agentsDir, "deft-hook-deadbeef.mjs"))).toBe(false);
  });

  it("follows a registered legacy forwarder to sibling deft-hook.mjs in kill-switch reader marker checks", () => {
    const root = tempRepo();
    const claudeDir = join(root, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: "node .claude/deft-hook-1a2b3c4d.mjs --host claude --event tool.before",
                },
              ],
            },
          ],
        },
      }),
    );
    writeFileSync(join(claudeDir, "deft-hook-1a2b3c4d.mjs"), hostHookLegacyForwarderSource());
    writeFileSync(join(claudeDir, "deft-hook.mjs"), hostHookOuterSource());

    expect(checkKillSwitchReaderMarkers(root, { showToplevel: () => root })).toEqual([]);

    // When sibling deft-hook.mjs is missing or outdated, doctor still reports a finding.
    rmSync(join(claudeDir, "deft-hook.mjs"));
    expect(checkKillSwitchReaderMarkers(root, { showToplevel: () => root })).toHaveLength(1);
    writeFileSync(join(claudeDir, "deft-hook.mjs"), "// outdated outer without reader flag\n");
    expect(checkKillSwitchReaderMarkers(root, { showToplevel: () => root })).toHaveLength(1);
  });
});
