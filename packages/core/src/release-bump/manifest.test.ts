import { describe, expect, it } from "vitest";
import {
  bumpAgeExcludeRow,
  bumpPackageVersion,
  bumpRuntimePin,
  detectLockfileLayout,
  isReleaseVersion,
  lockfileOnlyArgv,
} from "./manifest.js";

const PKG = `{
  "name": "demo",
  "version": "0.0.0",
  "scripts": {
    "test": "vitest",
    "version": "echo not-the-field"
  },
  "devDependencies": {
    "@deftai/directive-runtime": "0.132.2",
    "vitest": "^3.0.0"
  }
}
`;

describe("bumpPackageVersion (#6235 B1 version mode)", () => {
  it("changes only the root version value", () => {
    const out = bumpPackageVersion(PKG, "0.1.0");
    expect(out).toMatchObject({ ok: true, changed: true, from: "0.0.0" });
    if (!out.ok) return;
    expect(out.text).toBe(PKG.replace('"version": "0.0.0"', '"version": "0.1.0"'));
    expect(out.text).toContain('"version": "echo not-the-field"');
  });

  it("is a no-op at the same version and refuses a bad target", () => {
    expect(bumpPackageVersion(PKG, "0.0.0")).toMatchObject({ ok: true, changed: false });
    expect(bumpPackageVersion(PKG, "^1.0.0").ok).toBe(false);
    expect(bumpPackageVersion(PKG, "*").ok).toBe(false);
  });

  it("refuses a malformed escape in a key or value instead of throwing", () => {
    expect(bumpPackageVersion('{"ke\\xy":1,"version":"1.0.0"}', "1.0.1").ok).toBe(false);
    expect(
      bumpRuntimePin('{"devDependencies":{"@deftai/directive-runtime":"1.0.0\\q"}}', "1.0.1").ok,
    ).toBe(false);
  });

  it("refuses a missing, duplicated or non-string version and malformed JSON", () => {
    expect(bumpPackageVersion('{"name":"x"}', "1.0.0").ok).toBe(false);
    expect(bumpPackageVersion('{"version":"1.0.0","version":"2.0.0"}', "3.0.0").ok).toBe(false);
    expect(bumpPackageVersion('{"version":1}', "3.0.0").ok).toBe(false);
    expect(bumpPackageVersion("{not json", "3.0.0").ok).toBe(false);
  });
});

describe("bumpRuntimePin (#6235 B1 pin mode)", () => {
  it("changes only the existing devDependencies entry, in place", () => {
    const out = bumpRuntimePin(PKG, "0.132.3");
    expect(out).toMatchObject({
      ok: true,
      changed: true,
      section: "devDependencies",
      fromVersion: "0.132.2",
    });
    if (!out.ok) return;
    expect(out.text).toBe(PKG.replace('"0.132.2"', '"0.132.3"'));
  });

  it("keeps a caret or tilde prefix and works in dependencies", () => {
    const deps = PKG.replace("devDependencies", "dependencies").replace('"0.132.2"', '"^0.132.2"');
    const out = bumpRuntimePin(deps, "0.132.3");
    expect(out).toMatchObject({ ok: true, section: "dependencies" });
    if (out.ok) expect(out.text).toContain('"@deftai/directive-runtime": "^0.132.3"');
  });

  it("refuses an absent entry, both sections, other sections and a non-release spec", () => {
    expect(bumpRuntimePin('{"devDependencies":{"vitest":"1.0.0"}}', "1.0.0").ok).toBe(false);
    const both = `{"dependencies":{"@deftai/directive-runtime":"1.0.0"},"devDependencies":{"@deftai/directive-runtime":"1.0.0"}}`;
    expect(bumpRuntimePin(both, "1.0.1").ok).toBe(false);
    const peer = `{"peerDependencies":{"@deftai/directive-runtime":"1.0.0"}}`;
    expect(bumpRuntimePin(peer, "1.0.1").ok).toBe(false);
    const link = `{"devDependencies":{"@deftai/directive-runtime":"workspace:*"}}`;
    expect(bumpRuntimePin(link, "1.0.1").ok).toBe(false);
  });

  it("never touches scripts, overrides or other keys", () => {
    const withScripts = PKG.replace('"test": "vitest"', '"postinstall": "node x.js"');
    const out = bumpRuntimePin(withScripts, "0.132.3");
    expect(out.ok && out.text.includes('"postinstall": "node x.js"')).toBe(true);
  });
});

describe("bumpAgeExcludeRow", () => {
  const YAML = `packages:\n  - "packages/*"\n\nminimumReleaseAgeExclude:\n  - postcss@8.5.25\n  - "@deftai/directive-runtime@0.132.2"\n  - other@1.0.0\nallowBuilds:\n  esbuild: true\n`;

  it("replaces the matching row in place and keeps its quotes", () => {
    const out = bumpAgeExcludeRow(YAML, "0.132.2", "0.132.3");
    expect(out).toEqual({
      ok: true,
      changed: true,
      text: YAML.replace("directive-runtime@0.132.2", "directive-runtime@0.132.3"),
    });
  });

  it("is unchanged when the key or the row is absent", () => {
    expect(bumpAgeExcludeRow("packages:\n  - a\n", "0.132.2", "0.132.3")).toMatchObject({
      changed: false,
    });
    expect(bumpAgeExcludeRow(YAML, "0.100.0", "0.132.3")).toMatchObject({ changed: false });
  });

  it("keeps CRLF line endings", () => {
    const crlf = YAML.replace(/\n/g, "\r\n");
    const out = bumpAgeExcludeRow(crlf, "0.132.2", "0.132.3");
    expect(out.ok && out.text.includes("\r\n") && out.text.includes("@0.132.3")).toBe(true);
  });
});

describe("bumpAgeExcludeRow inline list", () => {
  it("refuses an inline list instead of leaving the old row", () => {
    const inline = 'minimumReleaseAgeExclude: ["@deftai/directive-runtime@0.132.2"]\n';
    expect(bumpAgeExcludeRow(inline, "0.132.2", "0.132.3")).toMatchObject({ ok: false });
  });
});

describe("layout and argv", () => {
  it("supports exactly one npm or pnpm lockfile and names other layouts", () => {
    const has =
      (...files: string[]) =>
      (rel: string) =>
        files.includes(rel);
    expect(detectLockfileLayout(has("package.json", "pnpm-lock.yaml"))).toMatchObject({
      ok: true,
      manager: "pnpm",
    });
    expect(detectLockfileLayout(has("package.json", "package-lock.json"))).toMatchObject({
      ok: true,
      manager: "npm",
    });
    expect(detectLockfileLayout(has("package.json", "yarn.lock"))).toMatchObject({ ok: false });
    expect(
      detectLockfileLayout(has("package.json", "pnpm-lock.yaml", "package-lock.json")),
    ).toMatchObject({ ok: false });
    expect(detectLockfileLayout(has("pnpm-lock.yaml"))).toMatchObject({ ok: false });
  });

  it("runs the package manager lockfile-only with no install scripts", () => {
    expect(lockfileOnlyArgv("pnpm")).toEqual(["install", "--lockfile-only", "--ignore-scripts"]);
    expect(lockfileOnlyArgv("npm")).toEqual(["install", "--package-lock-only", "--ignore-scripts"]);
  });

  it("accepts release versions only", () => {
    for (const ok of ["1.2.3", "0.132.3", "1.0.0-rc.1"]) expect(isReleaseVersion(ok)).toBe(true);
    for (const bad of [
      "1.2",
      "v1.2.3",
      "^1.2.3",
      "*",
      "1.x",
      "",
      "01.2.3",
      "1.2.3-.",
      "1.2.3-a..b",
      "1.2.3-01",
      "1.2.3+",
    ])
      expect(isReleaseVersion(bad)).toBe(false);
    expect(isReleaseVersion("1.2.3-0a.b-c+build.5")).toBe(true);
  });
});
