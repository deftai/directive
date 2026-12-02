import { execFileSync } from "node:child_process";
import {
  linkSync,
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
import { revokeGrant } from "../authz/actions.js";
import { mintAgentMemoryGrant } from "../policy/agent-memory-grant.js";
import { applyWorktreeOccupancy } from "../session/occupancy.js";
import { decideHook } from "./dispatcher.js";
import {
  classifyOutsideEveryCheckoutTargets,
  OUTSIDE_EVERY_CHECKOUT_AGENT_MEMORY_READY_CODE,
} from "./outside-every-checkout.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `deft-agent-memory-${prefix}-`));
  dirs.push(dir);
  return realpathSync.native(dir);
}

function makeFixture(): {
  base: string;
  home: string;
  mainRepo: string;
  linkedRepo: string;
  memoryDir: string;
  deftProjectMemoryDir: string;
  otherProjectMemoryDir: string;
  env: NodeJS.ProcessEnv;
} {
  const base = makeTempDir("fx");
  const home = join(base, "home-user");
  const mainRepo = join(base, "repo-main");
  const linkedRepo = join(base, "repo-linked");
  const memoryDir = join(home, ".claude", "projects", "my-app", "memory");
  const deftProjectMemoryDir = join(
    home,
    ".claude",
    "projects",
    "c--Repos-deft-directive",
    "memory",
  );
  const otherProjectMemoryDir = join(home, ".claude", "projects", "other-project", "memory");
  mkdirSync(memoryDir, { recursive: true });
  mkdirSync(deftProjectMemoryDir, { recursive: true });
  mkdirSync(otherProjectMemoryDir, { recursive: true });
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  mkdirSync(mainRepo, { recursive: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: mainRepo,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: mainRepo, stdio: "ignore" });
  writeFileSync(join(mainRepo, "README.md"), "init\n");
  execFileSync("git", ["add", "README.md"], { cwd: mainRepo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo, stdio: "ignore" });
  execFileSync("git", ["worktree", "add", "-b", "linked-branch", linkedRepo], {
    cwd: mainRepo,
    stdio: "ignore",
  });

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    PATH: "",
  };

  return {
    base,
    home,
    mainRepo: realpathSync.native(mainRepo),
    linkedRepo: realpathSync.native(linkedRepo),
    memoryDir: realpathSync.native(memoryDir),
    deftProjectMemoryDir: realpathSync.native(deftProjectMemoryDir),
    otherProjectMemoryDir: realpathSync.native(otherProjectMemoryDir),
    env,
  };
}

function trySymlink(target: string, linkPath: string, type: "dir" | "junction" | "file"): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("agent-memory folder admission (#6413)", () => {
  it("without a grant (even with a USER.md Memory folder line), keeps memory writes out of class", () => {
    const fx = makeFixture();
    writeFileSync(join(fx.home, "USER.md"), `**Memory folder**: ${fx.memoryDir}\n`);
    const target = join(fx.memoryDir, "note.md");
    const verdict = classifyOutsideEveryCheckoutTargets(fx.mainRepo, [target], fx.env, {
      homedir: () => fx.home,
      tmpdir: () => join(fx.base, "tmp-not-used"),
      host: "claude",
      runtimePackageDir: null,
    });
    expect(verdict.inClass).toBe(false);
  });

  it("allows Write/Edit to memory notes across main checkout, linked worktree, other project, and deft-named project folder with active grant", () => {
    const fx = makeFixture();
    const tmp = join(fx.base, "tmp-empty");
    mkdirSync(tmp, { recursive: true });

    const minted = mintAgentMemoryGrant({ projectRoot: fx.mainRepo, target: "claude" });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;

    // Live lease held by another session on the payload root + missing session ritual!
    applyWorktreeOccupancy(fx.mainRepo, { sessionId: "host:claude:v1:b3RoZXItc2Vzc2lvbg" });
    applyWorktreeOccupancy(fx.linkedRepo, { sessionId: "host:claude:v1:b3RoZXItc2Vzc2lvbg" });

    const seams = {
      outsideEveryCheckout: {
        homedir: () => fx.home,
        tmpdir: () => tmp,
        runtimePackageDir: null,
      },
    };

    // 1. Main checkout -> Write to memory note (live foreign lease + missing ritual)
    const noteMain = join(fx.memoryDir, "note.md");
    const d1 = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: fx.mainRepo,
        payload: {
          tool_name: "Write",
          tool_input: { file_path: noteMain, content: "# Note\n" },
        },
        environ: fx.env,
      },
      seams,
    );
    expect(d1.verdict).toBe("allow");
    expect(d1.code).toBe(OUTSIDE_EVERY_CHECKOUT_AGENT_MEMORY_READY_CODE);
    expect(d1.grantId).toBe(minted.grant.id);
    expect(d1.message).toContain(minted.grant.id);

    // 2. Edit with stale/missing ritual
    const d2 = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: fx.mainRepo,
        payload: {
          tool_name: "Edit",
          tool_input: { file_path: noteMain, old_string: "a", new_string: "b" },
        },
        environ: fx.env,
      },
      seams,
    );
    expect(d2.verdict).toBe("allow");
    expect(d2.code).toBe(OUTSIDE_EVERY_CHECKOUT_AGENT_MEMORY_READY_CODE);

    // 3. Linked worktree -> main checkout's memory folder & linked worktree's memory folder & other project's memory folder
    for (const target of [
      join(fx.memoryDir, "from-linked.md"),
      join(fx.deftProjectMemoryDir, "note.md"),
      join(fx.otherProjectMemoryDir, "cross-project.md"),
    ]) {
      const dec = decideHook(
        {
          host: "claude",
          event: "tool.before",
          projectRoot: fx.linkedRepo,
          payload: {
            tool_name: "Write",
            tool_input: { file_path: target, content: "ok" },
          },
          environ: fx.env,
        },
        seams,
      );
      expect(dec.verdict).toBe("allow");
      expect(dec.code).toBe(OUTSIDE_EVERY_CHECKOUT_AGENT_MEMORY_READY_CODE);
    }

    // 4. Host other than claude -> NOT admitted
    const dOtherHost = decideHook(
      {
        host: "cursor",
        event: "tool.before",
        projectRoot: fx.mainRepo,
        payload: {
          tool_name: "Write",
          tool_input: { file_path: noteMain, content: "no" },
        },
        environ: fx.env,
      },
      seams,
    );
    expect(dOtherHost.verdict).toBe("deny");

    // 5. Read-only mode still blocks!
    const dReadOnly = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: fx.mainRepo,
        payload: {
          tool_name: "Write",
          tool_input: { file_path: noteMain, content: "no" },
        },
        environ: { ...fx.env, DEFT_HOOK_READ_ONLY: "1" },
      },
      seams,
    );
    expect(dReadOnly.verdict).toBe("deny");
  });

  it("rejects non-layout paths, config files, non-.md files, deft below memory, .git subfolder, mixed targets, revoked/forged/linked-only grants, and hard links", () => {
    const fx = makeFixture();
    const tmp = join(fx.base, "tmp-empty");
    mkdirSync(tmp, { recursive: true });
    const seams = {
      homedir: () => fx.home,
      tmpdir: () => tmp,
      host: "claude",
      runtimePackageDir: null,
    };

    // Linked-worktree-only grant is ignored.
    mintAgentMemoryGrant({ projectRoot: fx.linkedRepo, target: "claude" });
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.linkedRepo,
        [join(fx.memoryDir, "note.md")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);

    // Mint in main checkout for the negative path checks.
    const minted = mintAgentMemoryGrant({ projectRoot: fx.mainRepo, target: "claude" });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;

    // Two-level project path <home>/.claude/projects/<A>/<B>/memory
    const nestedBad = join(fx.home, ".claude", "projects", "a", "b", "memory");
    mkdirSync(nestedBad, { recursive: true });
    expect(
      classifyOutsideEveryCheckoutTargets(fx.mainRepo, [join(nestedBad, "note.md")], fx.env, seams)
        .inClass,
    ).toBe(false);

    // Missing project component <home>/.claude/projects/memory/note.md
    const flatBad = join(fx.home, ".claude", "projects", "memory");
    mkdirSync(flatBad, { recursive: true });
    expect(
      classifyOutsideEveryCheckoutTargets(fx.mainRepo, [join(flatBad, "note.md")], fx.env, seams)
        .inClass,
    ).toBe(false);

    // Host configuration & skills stay out of class
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(fx.home, ".claude", "settings.json")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(fx.home, ".claude", "skills", "SKILL.md")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);

    // Non-.md file inside memory folder stays out of class
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(fx.memoryDir, "settings.json")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);

    // Component containing deft or directive below memory folder stays out of class
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(fx.memoryDir, "deft-notes.md")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(fx.memoryDir, "directive", "note.md")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);

    // Subfolder of memory folder holding .git stays out of class
    const gitSub = join(fx.memoryDir, "subrepo");
    mkdirSync(join(gitSub, ".git"), { recursive: true });
    expect(
      classifyOutsideEveryCheckoutTargets(fx.mainRepo, [join(gitSub, "note.md")], fx.env, seams)
        .inClass,
    ).toBe(false);

    // Mixed mutation: one target in memory folder + one in checkout stays out of class
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(fx.memoryDir, "note.md"), join(fx.mainRepo, "README.md")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);

    // Hard link: existing note with two hard links stays out of class
    const hardOrig = join(fx.memoryDir, "hard.md");
    const hardAlias = join(fx.base, "hard-alias.md");
    writeFileSync(hardOrig, "x");
    linkSync(hardOrig, hardAlias);
    expect(
      classifyOutsideEveryCheckoutTargets(fx.mainRepo, [hardOrig], fx.env, seams).inClass,
    ).toBe(false);

    // Junction/symlink at memory directory or per-project folder stays out of class
    const realTargetDir = join(fx.base, "real-dir");
    mkdirSync(realTargetDir, { recursive: true });
    const projWithLinkMem = join(fx.home, ".claude", "projects", "link-mem-proj");
    mkdirSync(projWithLinkMem, { recursive: true });
    const linkType = process.platform === "win32" ? "junction" : "dir";
    if (trySymlink(realTargetDir, join(projWithLinkMem, "memory"), linkType)) {
      expect(
        classifyOutsideEveryCheckoutTargets(
          fx.mainRepo,
          [join(projWithLinkMem, "memory", "note.md")],
          fx.env,
          seams,
        ).inClass,
      ).toBe(false);
    }

    const realProjDir = join(fx.base, "real-proj");
    mkdirSync(join(realProjDir, "memory"), { recursive: true });
    const linkedProj = join(fx.home, ".claude", "projects", "linked-proj");
    if (trySymlink(realProjDir, linkedProj, linkType)) {
      expect(
        classifyOutsideEveryCheckoutTargets(
          fx.mainRepo,
          [join(linkedProj, "memory", "note.md")],
          fx.env,
          seams,
        ).inClass,
      ).toBe(false);
    }

    // Symlink note.md -> settings.json or outside memory folder stays out of class
    const nonMdTarget = join(fx.memoryDir, "real-settings.json");
    writeFileSync(nonMdTarget, "{}");
    const symlinkNonMd = join(fx.memoryDir, "alias-to-json.md");
    if (trySymlink(nonMdTarget, symlinkNonMd, "file")) {
      expect(
        classifyOutsideEveryCheckoutTargets(fx.mainRepo, [symlinkNonMd], fx.env, seams).inClass,
      ).toBe(false);
    }
    const outsideTarget = join(fx.base, "outside.md");
    writeFileSync(outsideTarget, "outside");
    const symlinkOutside = join(fx.memoryDir, "alias-outside.md");
    if (trySymlink(outsideTarget, symlinkOutside, "file")) {
      expect(
        classifyOutsideEveryCheckoutTargets(fx.mainRepo, [symlinkOutside], fx.env, seams).inClass,
      ).toBe(false);
    }

    // Forged non-human origin grant stays out of class
    const p = join(fx.mainRepo, ".deft", "authz", "grants", `${minted.grant.id}.json`);
    const forged = { ...minted.grant, origin: { ...minted.grant.origin, kind: "agent" } };
    writeFileSync(p, `${JSON.stringify(forged, null, 2)}\n`);
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(fx.memoryDir, "note.md")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);

    // Revoked grant stays out of class
    const minted2 = mintAgentMemoryGrant({ projectRoot: fx.mainRepo, target: "claude" });
    expect(minted2.ok).toBe(true);
    if (minted2.ok) {
      revokeGrant({ projectRoot: fx.mainRepo, grantId: minted2.grant.id });
      expect(
        classifyOutsideEveryCheckoutTargets(
          fx.mainRepo,
          [join(fx.memoryDir, "note.md")],
          fx.env,
          seams,
        ).inClass,
      ).toBe(false);
    }
  });
});
