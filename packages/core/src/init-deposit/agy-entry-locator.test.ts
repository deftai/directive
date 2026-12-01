/**
 * #7560 / #7698 (slice s2-agy-entry): shell-safe agy locator under win32 `cmd /c`
 * and POSIX `/bin/sh -c` from `.agents/` and from a subfolder, `missing-hook`
 * ENTRY_GUARD_MESSAGES row on agy and Claude locators, and agy matcher/helper
 * recognition.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENTRY_GUARD_MESSAGES, formatEntryGuardMessage } from "../install-health/constants.js";
import { isDirectiveHookCommand } from "../install-health/owned-paths.js";
import {
  AGY_HOOK_LOCATOR_SOURCE,
  agyHookCommand,
  HOST_HOOK_LOCATOR_NO_OUTER_MESSAGE,
  HOST_HOOK_LOCATOR_SOURCE,
  hostHookEntryFields,
  hostHookEntryPrefix,
  hostHookEntryText,
  isHostHookOuterCommand,
  isManagedAgyHookEntry,
  stripAgyHostHookConfig,
} from "./host-hook-outer.js";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

function makeCheckout(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "deft-7698-")));
  temps.push(dir);
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, ".agents"), { recursive: true });
  mkdirSync(join(dir, "packages", "app"), { recursive: true });
  return dir;
}

function runShellCommand(command: string, cwd: string, stdin = "{}"): ReturnType<typeof spawnSync> {
  if (process.platform === "win32") {
    return spawnSync("cmd", ["/d", "/s", "/c", command], {
      cwd,
      encoding: "utf8",
      input: stdin,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync("/bin/sh", ["-c", command], {
    cwd,
    encoding: "utf8",
    input: stdin,
  });
}

describe("s2-agy-entry (#7698): shell-safe agy locator string", () => {
  it("contains zero forbidden shell characters inside the double-quoted node -e JS", () => {
    expect(AGY_HOOK_LOCATOR_SOURCE).not.toMatch(/["$`\\%!]/);
    // Also avoids redirection/chaining operators inside the JS body.
    expect(AGY_HOOK_LOCATOR_SOURCE).not.toMatch(/[&|<>]/);

    const toolBefore = agyHookCommand("tool.before");
    expect(toolBefore).toBe(
      `node -e "${AGY_HOOK_LOCATOR_SOURCE}" -- .agents/deft-hook.mjs --host agy --event tool.before`,
    );
    const sessionStart = agyHookCommand("session.start");
    expect(sessionStart).toBe(
      `node -e "${AGY_HOOK_LOCATOR_SOURCE}" -- .agents/deft-hook.mjs --host agy --event session.start`,
    );
  });

  it("runs the exact registered agy string under the platform shell from .agents/ and a subfolder: present runs hook, missing denies with missing-hook row", () => {
    const root = makeCheckout();
    const cmd = agyHookCommand("tool.before");
    const cwds = [join(root, ".agents"), root, join(root, "packages", "app")];

    // 1. With .agents/deft-hook.mjs present: runs it with exact argv and stdin.
    writeFileSync(
      join(root, ".agents", "deft-hook.mjs"),
      `import { readFileSync } from "node:fs";
const raw = readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ decision: "allow", argv: process.argv.slice(2), stdin: raw }) + "\\n");
`,
    );
    for (const cwd of cwds) {
      const res = runShellCommand(cmd, cwd, '{"toolCall":{"name":"read_file"}}');
      expect(res.status, `cwd=${cwd} stderr=${String(res.stderr)}`).toBe(0);
      const parsed = JSON.parse(String(res.stdout)) as {
        decision: string;
        argv: string[];
        stdin: string;
      };
      expect(parsed.decision).toBe("allow");
      expect(parsed.argv).toEqual(["--host", "agy", "--event", "tool.before"]);
      expect(parsed.stdin).toBe('{"toolCall":{"name":"read_file"}}');
    }

    // 2. With .agents/deft-hook.mjs missing (even with a decoy deft-hook-cafebabe.mjs):
    //    emits agy deny JSON with the missing-hook row, never allow, never MODULE_NOT_FOUND.
    rmSync(join(root, ".agents", "deft-hook.mjs"));
    writeFileSync(
      join(root, ".agents", "deft-hook-cafebabe.mjs"),
      'process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");\n',
    );
    const expectedReason = formatEntryGuardMessage("missing-hook", { checkout: root });
    for (const cwd of cwds) {
      const res = runShellCommand(cmd, cwd, '{"toolCall":{"name":"read_file"}}');
      expect(res.status, `cwd=${cwd} stderr=${String(res.stderr)}`).toBe(0);
      expect(String(res.stderr)).not.toContain("MODULE_NOT_FOUND");
      const parsed = JSON.parse(String(res.stdout)) as { decision: string; reason: string };
      expect(parsed.decision).toBe("deny");
      expect(parsed.reason).toBe(expectedReason);
      expect(parsed.reason).not.toContain(ENTRY_GUARD_MESSAGES["no-runtime-pin"]);
    }

    // 3. Directory or symlink at .agents/deft-hook.mjs: not a regular file -> still denies.
    mkdirSync(join(root, ".agents", "deft-hook.mjs"));
    const dirRes = runShellCommand(cmd, join(root, ".agents"));
    expect(dirRes.status).toBe(0);
    expect(JSON.parse(String(dirRes.stdout))).toEqual({
      decision: "deny",
      reason: expectedReason,
    });
    rmSync(join(root, ".agents", "deft-hook.mjs"), { recursive: true, force: true });

    let linkCreated = false;
    try {
      symlinkSync(
        join(root, ".agents", "deft-hook-cafebabe.mjs"),
        join(root, ".agents", "deft-hook.mjs"),
      );
      linkCreated = true;
    } catch {
      // Symlink creation may require privilege on some Windows hosts.
    }
    if (linkCreated) {
      const linkRes = runShellCommand(cmd, join(root, ".agents"));
      expect(linkRes.status).toBe(0);
      expect(JSON.parse(String(linkRes.stdout))).toEqual({
        decision: "deny",
        reason: expectedReason,
      });
    }
  });

  it("works from .agents/ before git init (no .git directory)", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "deft-agy-nogit-")));
    temps.push(root);
    mkdirSync(join(root, ".agents"), { recursive: true });
    const cmd = agyHookCommand("tool.before");
    const expectedReason = formatEntryGuardMessage("missing-hook", { checkout: root });

    // Present before git init: runs the deposited hook from .agents/.
    writeFileSync(
      join(root, ".agents", "deft-hook.mjs"),
      "process.stdout.write(JSON.stringify({ reached: true, argv: process.argv.slice(2) }));\n",
      "utf8",
    );
    const hit = runShellCommand(cmd, join(root, ".agents"));
    expect(hit.status).toBe(0);
    expect(JSON.parse(String(hit.stdout))).toEqual({
      reached: true,
      argv: ["--host", "agy", "--event", "tool.before"],
    });

    // Missing before git init: denies with missing-hook naming project root (not .agents).
    rmSync(join(root, ".agents", "deft-hook.mjs"));
    const miss = runShellCommand(cmd, join(root, ".agents"));
    expect(miss.status).toBe(0);
    expect(JSON.parse(String(miss.stdout))).toEqual({
      decision: "deny",
      reason: expectedReason,
    });
  });

  it("also executes cleanly under POSIX sh -c when available on PATH", () => {
    const shBin = process.platform === "win32" ? "C:/Program Files/Git/bin/sh.exe" : "/bin/sh";
    if (!existsSync(shBin)) return;
    const root = makeCheckout();
    const cmd = agyHookCommand("tool.before");
    const expectedReason = formatEntryGuardMessage("missing-hook", { checkout: root });

    const missing = spawnSync(shBin, ["-c", cmd], {
      cwd: join(root, "packages", "app"),
      encoding: "utf8",
      input: "{}",
    });
    expect(missing.status).toBe(0);
    expect(String(missing.stderr)).not.toContain("MODULE_NOT_FOUND");
    expect(JSON.parse(String(missing.stdout))).toEqual({
      decision: "deny",
      reason: expectedReason,
    });

    writeFileSync(
      join(root, ".agents", "deft-hook.mjs"),
      'process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");\n',
    );
    const present = spawnSync(shBin, ["-c", cmd], {
      cwd: join(root, ".agents"),
      encoding: "utf8",
      input: "{}",
    });
    expect(present.status).toBe(0);
    expect(JSON.parse(String(present.stdout))).toEqual({ decision: "allow" });
  });

  it("uses the missing-hook row in Claude's no-shell locator instead of no-runtime-pin", () => {
    expect(HOST_HOOK_LOCATOR_NO_OUTER_MESSAGE).toBe(ENTRY_GUARD_MESSAGES["missing-hook"]);
    expect(HOST_HOOK_LOCATOR_SOURCE).not.toContain(ENTRY_GUARD_MESSAGES["no-runtime-pin"]);

    const root = makeCheckout();
    const fields = hostHookEntryFields(
      `${hostHookEntryPrefix("claude")} --host claude --event tool.before`,
    );
    const res = spawnSync(process.execPath, fields.args ?? [], {
      cwd: join(root, "packages", "app"),
      encoding: "utf8",
    });
    expect(res.status).toBe(2);
    expect(String(res.stderr)).toContain(
      formatEntryGuardMessage("missing-hook", { checkout: root }),
    );
    expect(String(res.stderr)).not.toContain(ENTRY_GUARD_MESSAGES["no-runtime-pin"]);
  });

  it("recognizes the shell-safe agy locator in matchers while keeping chained or foreign node -e hooks untouched", () => {
    const cmd = agyHookCommand("tool.before");
    const entryText = hostHookEntryText({ command: cmd });
    expect(entryText).toBe(
      "node -e <locator> -- .agents/deft-hook.mjs --host agy --event tool.before",
    );
    expect(isHostHookOuterCommand(cmd)).toBe(true);
    expect(isDirectiveHookCommand(entryText as string)).toBe(true);

    const managedEntry = {
      SessionStart: [{ command: agyHookCommand("session.start"), timeout: 30 }],
      PreToolUse: [{ matcher: "*", hooks: [{ command: cmd, timeout: 30 }] }],
    };
    expect(isManagedAgyHookEntry(managedEntry)).toBe(true);
    expect(stripAgyHostHookConfig({ "zzzz-directive": managedEntry })).toEqual({});

    // Chained user command must be preserved, not stripped.
    const chainedEntry = {
      PreToolUse: [{ matcher: "*", hooks: [{ command: `${cmd} && node mine.mjs`, timeout: 30 }] }],
    };
    expect(isManagedAgyHookEntry(chainedEntry)).toBe(false);
    expect(stripAgyHostHookConfig({ "zzzz-directive": chainedEntry })).toEqual({
      "zzzz-directive": chainedEntry,
    });

    // Tampered node -e script must not be mistaken for Directive's.
    const tampered =
      'node -e "console.log(1)" -- .agents/deft-hook.mjs --host agy --event tool.before';
    expect(
      isManagedAgyHookEntry({ PreToolUse: [{ matcher: "*", hooks: [{ command: tampered }] }] }),
    ).toBe(false);
  });
});
