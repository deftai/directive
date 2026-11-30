import { describe, expect, it, vi } from "vitest";
import { releaseFetchArgv, validateReleaseBaseBranch } from "./base-branch-grammar.js";
import { parseReleaseFlags } from "./flags.js";
import { pushRelease } from "./git.js";
import { checkReleaseBranch } from "./release-pr.js";
import { parseReleaseRunFlags } from "./run.js";
import type { ReleaseSeams } from "./types.js";

const BAD = ["-x", "--upload-pack=cmd", "a:b", "master:other", "a..b", "x y"];
const GOOD = ["master", "main", "release/v1.2.3"];

describe("release --base-branch grammar (#7659)", () => {
  it.each(BAD)("parseReleaseFlags refuses %s in both forms", (name) => {
    const spaced = parseReleaseFlags(["1.0.0", "--base-branch", name]);
    expect(spaced.unknown.some((u) => u.startsWith("--base-branch"))).toBe(true);
    expect(spaced.baseBranch).toBe("master");
    const eq = parseReleaseFlags(["1.0.0", `--base-branch=${name}`]);
    expect(eq.unknown.some((u) => u.startsWith("--base-branch="))).toBe(true);
    expect(eq.baseBranch).toBe("master");
  });

  it.each(BAD)("release:run flag parser refuses %s", (name) => {
    const flags = parseReleaseRunFlags(["1.0.0", "--base-branch", name]);
    expect(flags.unknown.length).toBeGreaterThan(0);
    const eq = parseReleaseRunFlags(["1.0.0", `--base-branch=${name}`]);
    expect(eq.unknown.length).toBeGreaterThan(0);
  });

  it.each(GOOD)("accepts %s", (name) => {
    expect(parseReleaseFlags(["1.0.0", "--base-branch", name]).unknown).toEqual([]);
    expect(parseReleaseFlags(["1.0.0", `--base-branch=${name}`]).baseBranch).toBe(name);
    expect(parseReleaseRunFlags(["1.0.0", "--base-branch", name]).unknown).toEqual([]);
    expect(validateReleaseBaseBranch(name).ok).toBe(true);
    const argv = releaseFetchArgv(name);
    expect(argv.ok && argv.argv).toEqual([
      "fetch",
      "origin",
      "--",
      `refs/heads/${name}:refs/remotes/origin/${name}`,
    ]);
  });

  it.each(BAD)("releaseFetchArgv fails closed for %s", (name) => {
    expect(releaseFetchArgv(name).ok).toBe(false);
  });

  it.each(BAD)("pushRelease and checkReleaseBranch refuse %s before any spawn", (name) => {
    const spawn = vi.fn();
    const seams: ReleaseSeams = { spawnText: spawn };
    expect(pushRelease("/tmp/x", "1.0.0", name, seams)[0]).toBe(false);
    const check = checkReleaseBranch("/tmp/x", "1.0.0", name, "release/v1.0.0", seams);
    expect(check.ok).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });
});
