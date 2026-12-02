import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { engineInfo } from "@deftai/directive-core";
import { describe, expect, it } from "vitest";
import { readCliPackageVersion } from "./cli-package-version.js";

const VERSION_LINE = `@deftai/directive (engine: @deftai/directive-core@${engineInfo().version}; package: @deftai/directive@${readCliPackageVersion()})\n`;
const BIN_VERSION_TIMEOUT_MS = 15_000;

describe("dist/bin.js entrypoint", () => {
  const binPath = join(dirname(fileURLToPath(import.meta.url)), "../dist/bin.js");

  it("prints the engine banner for --version", () => {
    const out = execFileSync("node", [binPath, "--version"], {
      encoding: "utf8",
      timeout: BIN_VERSION_TIMEOUT_MS,
    });
    expect(out).toBe(VERSION_LINE);
  });

  it("prints the same banner for -V", () => {
    const out = execFileSync("node", [binPath, "-V"], {
      encoding: "utf8",
      timeout: BIN_VERSION_TIMEOUT_MS,
    });
    expect(out).toBe(VERSION_LINE);
  });
});
