import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveFrameworkRootForProject, resolveVersion } from "./paths.js";

describe("resolveFrameworkRootForProject (#2146)", () => {
  const created: string[] = [];

  afterEach(() => {
    for (const dir of created.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
  });

  function freshProject(): string {
    const root = mkdtempSync(join(tmpdir(), "framework-root-"));
    created.push(root);
    return root;
  }

  it("prefers an explicit root over the consumer deposit", () => {
    const project = freshProject();
    mkdirSync(join(project, ".deft", "core"), { recursive: true });
    expect(resolveFrameworkRootForProject(project, "/tmp/explicit")).toBe(resolve("/tmp/explicit"));
  });

  it("uses DEFT_ROOT when no explicit root is supplied", () => {
    const project = freshProject();
    vi.stubEnv("DEFT_ROOT", "/tmp/from-env");
    expect(resolveFrameworkRootForProject(project)).toBe(resolve("/tmp/from-env"));
  });

  it("detects a consumer .deft/core deposit before the npm-engine fallback", () => {
    const project = freshProject();
    const deposit = join(project, ".deft", "core");
    mkdirSync(join(deposit, "vbrief", "schemas"), { recursive: true });
    writeFileSync(join(deposit, "QUICK-START.md"), "# qs\n", "utf8");
    expect(resolveFrameworkRootForProject(project)).toBe(deposit);
  });

  it("detects legacy deft/ install root", () => {
    const project = freshProject();
    const deposit = join(project, "deft");
    mkdirSync(deposit, { recursive: true });
    expect(resolveFrameworkRootForProject(project)).toBe(deposit);
  });

  it("prefers a maintainer source checkout over a co-located .deft/core deposit", () => {
    const project = freshProject();
    writeFileSync(join(project, "main.md"), "# Deft\n", "utf8");
    mkdirSync(join(project, "content", "templates"), { recursive: true });
    mkdirSync(join(project, "content", "skills", "deft-directive-build"), { recursive: true });
    writeFileSync(join(project, "content", "templates", "agents-entry.md"), "# agents\n", "utf8");
    writeFileSync(
      join(project, "content", "skills", "deft-directive-build", "SKILL.md"),
      "# build\n",
      "utf8",
    );
    mkdirSync(join(project, ".deft", "core"), { recursive: true });
    expect(resolveFrameworkRootForProject(project)).toBe(project);
  });
});

describe("resolveVersion (#7722)", () => {
  const created: string[] = [];

  afterEach(() => {
    for (const dir of created.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  function freshDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "resolve-version-"));
    created.push(dir);
    return dir;
  }

  it("falls back to frameworkRoot/package.json version when VERSION and .deft-version are absent", () => {
    const root = freshDir();
    const emptyCwd = freshDir();
    vi.spyOn(process, "cwd").mockReturnValue(emptyCwd);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "@deftai/directive-runtime", version: "0.132.4" }),
      "utf8",
    );
    expect(resolveVersion(root)).toBe("0.132.4");
  });

  it("keeps VERSION precedence over package.json", () => {
    const root = freshDir();
    const emptyCwd = freshDir();
    vi.spyOn(process, "cwd").mockReturnValue(emptyCwd);
    writeFileSync(join(root, "VERSION"), "9.9.9\n", "utf8");
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "0.132.4" }), "utf8");
    expect(resolveVersion(root)).toBe("9.9.9");
  });

  it("falls through from a whitespace-only VERSION file to package.json", () => {
    const root = freshDir();
    const emptyCwd = freshDir();
    vi.spyOn(process, "cwd").mockReturnValue(emptyCwd);
    writeFileSync(join(root, "VERSION"), "   \n\t  ", "utf8");
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "0.132.4" }), "utf8");
    expect(resolveVersion(root)).toBe("0.132.4");
  });

  it("ignores 0.0.0, blank, non-string, and malformed package.json versions and returns dev", () => {
    const emptyCwd = freshDir();
    vi.spyOn(process, "cwd").mockReturnValue(emptyCwd);

    const zero = freshDir();
    writeFileSync(join(zero, "package.json"), JSON.stringify({ version: "0.0.0" }), "utf8");
    expect(resolveVersion(zero)).toBe("dev");

    const blank = freshDir();
    writeFileSync(join(blank, "package.json"), JSON.stringify({ version: "   " }), "utf8");
    expect(resolveVersion(blank)).toBe("dev");

    const nonString = freshDir();
    writeFileSync(join(nonString, "package.json"), JSON.stringify({ version: 123 }), "utf8");
    expect(resolveVersion(nonString)).toBe("dev");

    const broken = freshDir();
    writeFileSync(join(broken, "package.json"), "{not json", "utf8");
    expect(resolveVersion(broken)).toBe("dev");

    const empty = freshDir();
    expect(resolveVersion(empty)).toBe("dev");
  });
});
