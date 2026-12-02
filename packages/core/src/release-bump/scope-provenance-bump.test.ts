/**
 * A bump-only PR with no brief passes scope provenance (#6235 B6): the root
 * manifest, workspace file and lockfile are neither source, test nor fixture
 * paths, and membership applies only with an active brief in the change set.
 * Hermetic real-Git fixture with several non-empty active scopes.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApprovedScopeRecord } from "../scope-provenance/digest.js";
import { evaluateScopeProvenance } from "../scope-provenance/evaluate.js";

function git(root: string, args: string[]): void {
  execFileSync("git", args, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

function writeTracked(root: string, rel: string, body: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body, "utf8");
  git(root, ["add", "--", rel]);
}

function xbrief(planId: string, fileScope: string[]): Record<string, unknown> {
  return {
    xBRIEFInfo: { version: "0.8" },
    plan: {
      id: planId,
      status: "running",
      metadata: { swarm: { file_scope: fileScope } },
    },
  };
}

function mintJson(planId: string, fileScope: string[], rel: string): string {
  const rec = buildApprovedScopeRecord({
    xbriefRelPath: rel,
    payload: xbrief(planId, fileScope),
    approvedAt: "2026-08-01T00:00:00Z",
    humanApproval: {
      kind: "operator",
      actor: "scott",
      mintedAt: "2026-08-01T00:00:00Z",
      mintedVia: "scope:record-approved-scope",
    },
  });
  return `${JSON.stringify(rec, null, 2)}\n`;
}

const PKG =
  '{\n  "name": "demo",\n  "version": "0.0.0",\n  "devDependencies": { "@deftai/directive-runtime": "0.132.2" }\n}\n';

let root: string | undefined;
afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe("bump-only PR under scope provenance (#6235 B6)", () => {
  it("passes for the actual bump paths with several non-empty active scopes and no brief", () => {
    root = mkdtempSync(join(tmpdir(), "rbump-prov-"));
    git(root, ["init", "-q"]);
    git(root, ["checkout", "-b", "main"]);
    git(root, ["config", "user.email", "t@example.com"]);
    git(root, ["config", "user.name", "t"]);
    for (const n of ["a", "b", "c"]) {
      const rel = `xbrief/active/story-${n}.xbrief.json`;
      const scope = [`packages/core/src/${n}.ts`];
      writeTracked(root, rel, `${JSON.stringify(xbrief(`story-${n}`, scope), null, 2)}\n`);
      writeTracked(
        root,
        `.deft/approved-scope/story-${n}.json`,
        mintJson(`story-${n}`, scope, rel),
      );
      writeTracked(root, `packages/core/src/${n}.ts`, "export const x = 1;\n");
    }
    writeTracked(root, "package.json", PKG);
    writeTracked(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\nruntime: 0.132.2\n");
    writeTracked(
      root,
      "pnpm-workspace.yaml",
      'minimumReleaseAgeExclude:\n  - "@deftai/directive-runtime@0.132.2"\n',
    );
    git(root, ["commit", "-q", "-m", "base with active stories"]);
    git(root, ["branch", "base"]);

    git(root, ["checkout", "-q", "-b", "bump"]);
    writeTracked(root, "package.json", PKG.replace('"0.132.2"', '"0.132.3"'));
    writeTracked(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\nruntime: 0.132.3\n");
    writeTracked(
      root,
      "pnpm-workspace.yaml",
      'minimumReleaseAgeExclude:\n  - "@deftai/directive-runtime@0.132.3"\n',
    );
    writeTracked(
      root,
      "changelog.d/6235-pin-bump.md",
      "section: Changed\n\n- Pin the runtime to 0.132.3.\n",
    );
    git(root, ["commit", "-q", "-m", "chore: pin Directive to 0.132.3"]);

    const result = evaluateScopeProvenance(root, { baseRef: "base", enforce: true });
    expect(result.exitCode).toBe(0);
    expect(result.findings).toEqual([]);
  });
});
