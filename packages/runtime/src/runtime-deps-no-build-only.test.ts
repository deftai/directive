/**
 * #7629 / GHSA-g3hv-75wg-m249: the published runtime takes its dependencies from
 * core. The release-only archive packer (archiver -> readdir-glob -> minimatch 10)
 * must stay a devDependency so consumers never install a vulnerable minimatch.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");

type Pkg = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

function readPkg(name: "core" | "runtime"): Pkg {
  return JSON.parse(readFileSync(join(REPO_ROOT, "packages", name, "package.json"), "utf8")) as Pkg;
}

const BUILD_ONLY = ["archiver", "readdir-glob"] as const;

/** Every `||` alternative of the range must start at a patched version. */
function minimatchLowerBoundIsPatched(range: string): boolean {
  return range.split("||").every((alt) => {
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(alt);
    if (!m) return false;
    const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return major > 11 || (major === 11 && (minor > 0 || patch >= 1));
  });
}

describe("published runtime dependency list (#7629)", () => {
  for (const name of ["core", "runtime"] as const) {
    it(`${name} declares no build-only archive packer as a runtime dependency`, () => {
      const deps = Object.keys(readPkg(name).dependencies ?? {});
      for (const banned of BUILD_ONLY) expect(deps).not.toContain(banned);
    });

    it(`${name} declares minimatch only at a patched range`, () => {
      const range = readPkg(name).dependencies?.minimatch;
      if (range !== undefined) expect(minimatchLowerBoundIsPatched(range)).toBe(true);
    });
  }

  it("core keeps archiver as a devDependency for the release build", () => {
    expect(readPkg("core").devDependencies).toHaveProperty("archiver");
  });
});
