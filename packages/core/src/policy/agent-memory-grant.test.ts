import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { revokeGrant } from "../authz/actions.js";
import {
  AGENT_MEMORY_HOST_FAMILIES,
  AGENT_MEMORY_TEMPLATE_NAME,
  agentMemoryHostSurface,
  agentMemoryMintDescription,
  findActiveAgentMemoryGrant,
  isAgentMemoryTemplateName,
  mintAgentMemoryGrant,
  parseAgentMemoryHostFamily,
  resolvePhysicalMainWorktreeRoot,
} from "./agent-memory-grant.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `deft-agent-memory-grant-${prefix}-`));
  dirs.push(dir);
  return dir;
}

function initRepoWithWorktree(): { main: string; linked: string } {
  const base = makeTempDir("repo");
  const main = join(base, "main");
  const linked = join(base, "linked");
  mkdirSync(main, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: main, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: main, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: main, stdio: "ignore" });
  writeFileSync(join(main, "README.md"), "init\n");
  execFileSync("git", ["add", "README.md"], { cwd: main, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: main, stdio: "ignore" });
  execFileSync("git", ["worktree", "add", "-b", "wt-branch", linked], {
    cwd: main,
    stdio: "ignore",
  });
  return { main: realpathSync.native(main), linked: realpathSync.native(linked) };
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("agent-memory grant template (#6413)", () => {
  it("recognizes template name and closed host table", () => {
    expect(AGENT_MEMORY_TEMPLATE_NAME).toBe("agent-memory");
    expect(AGENT_MEMORY_HOST_FAMILIES).toEqual(["claude"]);
    expect(isAgentMemoryTemplateName("agent-memory")).toBe(true);
    expect(isAgentMemoryTemplateName(" AGENT-MEMORY ")).toBe(true);
    expect(isAgentMemoryTemplateName("other")).toBe(false);
    expect(parseAgentMemoryHostFamily("claude")).toBe("claude");
    expect(parseAgentMemoryHostFamily(" CLAUDE ")).toBe("claude");
    expect(parseAgentMemoryHostFamily("cursor")).toBeNull();
    expect(parseAgentMemoryHostFamily("")).toBeNull();
    expect(agentMemoryHostSurface("claude")).toBe("agent-memory:host:claude");
    expect(agentMemoryMintDescription("claude")).toContain(".claude/projects");
  });

  it("refuses to mint for a target outside the closed host table", () => {
    const root = makeTempDir("unknown-target");
    const res = mintAgentMemoryGrant({ projectRoot: root, target: "cursor" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("claude");
    }
  });

  it("mints a non-expiring, reusable human-origin grant and reads it from main and linked worktrees", () => {
    const { main, linked } = initRepoWithWorktree();
    expect(resolvePhysicalMainWorktreeRoot(main)).toBe(main);
    expect(resolvePhysicalMainWorktreeRoot(linked)).toBe(main);

    expect(findActiveAgentMemoryGrant(main, "claude")).toBeNull();
    expect(findActiveAgentMemoryGrant(linked, "claude")).toBeNull();

    const minted = mintAgentMemoryGrant({
      projectRoot: main,
      target: "claude",
      actor: "scott",
    });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;
    expect(minted.grant.origin.kind).toBe("operator-cli");
    expect(minted.grant.semantics.expiresAt).toBeNull();
    expect(minted.grant.semantics.singleUse).toBe(false);
    expect(minted.grant.scope.surfaces).toContain("agent-memory:host:claude");

    const fromMain = findActiveAgentMemoryGrant(main, "claude");
    const fromLinked = findActiveAgentMemoryGrant(linked, "claude");
    expect(fromMain?.id).toBe(minted.grant.id);
    expect(fromLinked?.id).toBe(minted.grant.id);
    // Other hosts never match the claude grant.
    expect(findActiveAgentMemoryGrant(main, "cursor")).toBeNull();
    expect(findActiveAgentMemoryGrant(main, "agy")).toBeNull();

    // Revoking ends admission.
    revokeGrant({ projectRoot: main, grantId: minted.grant.id });
    expect(findActiveAgentMemoryGrant(main, "claude")).toBeNull();
    expect(findActiveAgentMemoryGrant(linked, "claude")).toBeNull();
  });

  it("never reads a grant placed only in a linked worktree's own authz store", () => {
    const { main, linked } = initRepoWithWorktree();
    const minted = mintAgentMemoryGrant({ projectRoot: linked, target: "claude" });
    expect(minted.ok).toBe(true);
    expect(findActiveAgentMemoryGrant(linked, "claude")).toBeNull();
    expect(findActiveAgentMemoryGrant(main, "claude")).toBeNull();
  });

  it("ignores a grant file whose origin is not a human-origin kind", () => {
    const { main } = initRepoWithWorktree();
    const minted = mintAgentMemoryGrant({ projectRoot: main, target: "claude" });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;
    const p = join(main, ".deft", "authz", "grants", `${minted.grant.id}.json`);
    const forged = {
      ...minted.grant,
      origin: { ...minted.grant.origin, kind: "agent-self-claim" },
    };
    writeFileSync(p, `${JSON.stringify(forged, null, 2)}\n`);
    expect(findActiveAgentMemoryGrant(main, "claude")).toBeNull();
  });

  it("returns null when the payload root is not a git repository or lookup fails", () => {
    const nonRepo = makeTempDir("non-repo");
    expect(resolvePhysicalMainWorktreeRoot(nonRepo)).toBeNull();
    expect(findActiveAgentMemoryGrant(nonRepo, "claude")).toBeNull();
  });

  it("gates notes admission on the notes surface marker and names both locations in mint description (#7431)", () => {
    const { main, linked } = initRepoWithWorktree();
    const minted = mintAgentMemoryGrant({ projectRoot: main, target: "claude" });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;
    expect(minted.grant.scope.surfaces).toContain("agent-memory:host:claude");
    expect(minted.grant.scope.surfaces).toContain("agent-memory:notes:claude");
    expect(findActiveAgentMemoryGrant(main, "claude", { location: "notes" })?.id).toBe(
      minted.grant.id,
    );
    expect(findActiveAgentMemoryGrant(linked, "claude", { location: "notes" })?.id).toBe(
      minted.grant.id,
    );

    // Strip the notes surface marker to simulate a grant minted from a release without #7431.
    const p = join(main, ".deft", "authz", "grants", `${minted.grant.id}.json`);
    const legacyGrant = {
      ...minted.grant,
      scope: { ...minted.grant.scope, surfaces: ["agent-memory:host:claude"] },
    };
    writeFileSync(p, `${JSON.stringify(legacyGrant, null, 2)}\n`);
    expect(findActiveAgentMemoryGrant(main, "claude", { location: "memory" })?.id).toBe(
      minted.grant.id,
    );
    expect(findActiveAgentMemoryGrant(main, "claude", { location: "notes" })).toBeNull();
  });
});
