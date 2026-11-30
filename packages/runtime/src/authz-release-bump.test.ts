/**
 * `authz:grant --template release-bump` (#6235 B2): operator-only mint. Every
 * grant lives in a temporary fixture repository; no test writes a real
 * `.deft/authz/` grant.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AuthzMainSeams, main } from "./authz.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cli-rbump-")));
  roots.push(root);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, stdio: "ignore" });
  return root;
}

function operator(seams: AuthzMainSeams = {}): AuthzMainSeams {
  return {
    isTty: () => true,
    environ: {},
    hasControllingTerminal: () => true,
    readInteractiveConfirm: () => "mint",
    ...seams,
  };
}

const grantFiles = (root: string): string[] => {
  const dir = join(root, ".deft", "authz", "grants");
  return existsSync(dir) ? readdirSync(dir) : [];
};

function mintArgs(root: string, over: Record<string, string | null> = {}): string[] {
  const flags: Record<string, string | null> = {
    "--template": "release-bump",
    "--target": "0.132.3",
    "--worktree": root,
    "--branch": "bump-branch",
    ...over,
  };
  const out = ["grant", "--project-root", root];
  for (const [k, v] of Object.entries(flags)) if (v !== null) out.push(k, v);
  return [...out, "--confirm"];
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out.push(String(c));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c) => {
    err.push(String(c));
    return true;
  });
  return { out, err };
}

describe("authz:grant --template release-bump (#6235)", () => {
  it("mints a single-use grant for the operator in an interactive terminal", () => {
    const root = repo();
    const io = capture();
    expect(main(mintArgs(root), operator())).toBe(0);
    expect(io.out.join("")).toMatch(/template=release-bump/);
    expect(grantFiles(root)).toHaveLength(1);
    const grant = JSON.parse(
      readFileSync(join(root, ".deft", "authz", "grants", grantFiles(root)[0] as string), "utf8"),
    );
    expect(grant.scope.operations).toEqual(["release-bump"]);
    expect(grant.scope.surfaces).toEqual(["release-bump:version:0.132.3"]);
    expect(grant.semantics.singleUse).toBe(true);
    expect(grant.origin.kind).toBe("operator-cli");
  });

  it("an agent shell cannot mint it", () => {
    const root = repo();
    const io = capture();
    const code = main(
      mintArgs(root),
      operator({ environ: { CLAUDECODE: "1" }, hasControllingTerminal: () => false }),
    );
    expect(code).toBe(2);
    expect(io.err.join("")).toMatch(/agent|harness-attended|controlling terminal/i);
    expect(grantFiles(root)).toHaveLength(0);
  });

  it("a CI shell and a non-interactive shell cannot mint it", () => {
    const root = repo();
    capture();
    expect(
      main(
        mintArgs(root),
        operator({ environ: { CI: "true" }, hasControllingTerminal: () => false }),
      ),
    ).toBe(2);
    expect(main(mintArgs(root), { isTty: () => false, environ: {} })).toBe(2);
    expect(grantFiles(root)).toHaveLength(0);
  });

  it("refuses a missing target, worktree or branch with exit 2 and mints nothing", () => {
    const root = repo();
    capture();
    expect(main(mintArgs(root, { "--target": null }), operator())).toBe(2);
    expect(main(mintArgs(root, { "--worktree": null }), operator())).toBe(2);
    expect(main(mintArgs(root, { "--branch": null }), operator())).toBe(2);
    expect(grantFiles(root)).toHaveLength(0);
  });

  it("refuses a glob or a range target, a glob branch and a relative worktree", () => {
    const root = repo();
    capture();
    expect(main(mintArgs(root, { "--target": "0.132.*" }), operator())).toBe(2);
    expect(main(mintArgs(root, { "--target": "^0.132.3" }), operator())).toBe(2);
    expect(main(mintArgs(root, { "--branch": "release/*" }), operator())).toBe(2);
    expect(main(mintArgs(root, { "--worktree": "relative/dir" }), operator())).toBe(2);
    expect(grantFiles(root)).toHaveLength(0);
  });
});
