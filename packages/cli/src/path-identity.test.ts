import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalPathIdentity, samePathIdentity } from "./path-identity.js";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function shortSpelling(longPath: string): string | null {
  if (process.platform !== "win32") return null;
  const run = spawnSync(
    "cmd.exe",
    ["/d", "/s", "/c", `"for %I in ("${longPath}") do @echo %~sI"`],
    { encoding: "utf8", windowsVerbatimArguments: true },
  );
  const out = (run.stdout ?? "").trim();
  if (run.status !== 0 || out.length === 0 || out === longPath) return null;
  try {
    return realpathSync.native(out) === longPath ? out : null;
  } catch {
    return null;
  }
}

describe("CLI path-identity helper (#7354)", () => {
  it("resolves existing paths and walks up missing ancestors", () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cli-path-id-")));
    temps.push(base);
    expect(canonicalPathIdentity(base)).toBe(base);
    const missing = join(base, "not-yet", "child.json");
    expect(canonicalPathIdentity(missing)).toBe(join(base, "not-yet", "child.json"));
  });

  it("returns null on non-ENOENT errors and never fabricates equality", () => {
    const boom = () => {
      const err = new Error("EACCES") as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    };
    expect(canonicalPathIdentity("/some/path", boom)).toBeNull();
    expect(samePathIdentity("/a", "/b", undefined, "linux")).toBe(false);
    expect(samePathIdentity("/a", "/a", undefined, "linux")).toBe(true);
  });

  it("returns null when walk-up reaches filesystem root without resolving", () => {
    const alwaysMissing = () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    expect(canonicalPathIdentity(resolve("missing-leaf"), alwaysMissing)).toBeNull();
  });

  it("matches 8.3 short and long paths (including missing descendants) on win32", () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cli-path-id-83-")));
    temps.push(base);
    const longDir = join(base, "LongDirectoryNameForShortPath");
    mkdirSync(longDir, { recursive: true });
    const shortDir = shortSpelling(longDir);
    if (shortDir === null) {
      // Host volume has 8.3 names disabled or non-win32: still verify exact/equal match.
      expect(samePathIdentity(longDir, longDir)).toBe(true);
      expect(samePathIdentity(longDir, join(base, "other"))).toBe(false);
      return;
    }
    expect(canonicalPathIdentity(shortDir)).toBe(longDir);
    expect(samePathIdentity(shortDir, longDir)).toBe(true);
    expect(
      samePathIdentity(join(shortDir, "missing", "a.txt"), join(longDir, "missing", "a.txt")),
    ).toBe(true);
    expect(samePathIdentity(shortDir, base)).toBe(false);
  });
});
