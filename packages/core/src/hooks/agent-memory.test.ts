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

describe("side-session notes folder admission (#7431)", () => {
  const isWin = process.platform === "win32";

  it("covers Windows side-session-notes layout, all file types, subfolders, linked worktrees, location=notes, and negative cases", () => {
    const fx = makeFixture();
    const tmpDir = join(fx.base, "tmp");
    mkdirSync(tmpDir, { recursive: true });
    const claudeAppData = join(fx.home, "AppData", "Roaming", "Claude");
    const notesRoot = join(claudeAppData, "side-session-notes");
    const sessionNotesDir = join(notesRoot, "session-abc");
    const subDir = join(sessionNotesDir, "patches");
    mkdirSync(subDir, { recursive: true });
    const noteMd = join(sessionNotesDir, "note.md");
    const patchFile = join(sessionNotesDir, "fix-1.patch");
    const ps1File = join(sessionNotesDir, "apply.ps1");
    const nestedFile = join(subDir, "diff.txt");
    const desktopConfig = join(claudeAppData, "claude_desktop_config.json");
    const directUnderNotesRoot = join(notesRoot, "note.md");

    const seams = {
      host: "claude",
      osHomedir: () => fx.home,
      osTmpdir: () => tmpDir,
    };

    // 1. Without grant -> not in class
    expect(classifyOutsideEveryCheckoutTargets(fx.mainRepo, [noteMd], fx.env, seams).inClass).toBe(
      false,
    );

    // Mint agent-memory grant in main checkout
    const minted = mintAgentMemoryGrant({ projectRoot: fx.mainRepo, target: "claude" });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;

    if (!isWin) {
      // Non-Windows: notes layout is Windows-only
      expect(
        classifyOutsideEveryCheckoutTargets(fx.mainRepo, [noteMd], fx.env, seams).inClass,
      ).toBe(false);
      return;
    }

    // 2. Active grant + live foreign lease on payload root -> allowed with location="notes"
    applyWorktreeOccupancy(fx.mainRepo, {
      sessionId: "host:claude:v1:Zm9yZWlnbg",
      intent: "mutation",
    });
    const dWrite = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: fx.mainRepo,
        environ: fx.env,
        payload: {
          tool_name: "Write",
          session_id: "other-session",
          cwd: fx.mainRepo,
          tool_input: { file_path: noteMd, content: "hi" },
        },
      },
      { outsideEveryCheckout: { osHomedir: () => fx.home, osTmpdir: () => tmpDir } },
    );
    expect(dWrite.verdict).toBe("allow");
    expect(dWrite.code).toBe(OUTSIDE_EVERY_CHECKOUT_AGENT_MEMORY_READY_CODE);
    expect(dWrite.grantId).toBe(minted.grant.id);
    expect(dWrite.location).toBe("notes");

    // 3. Stale/missing ritual + Edit -> allowed
    const dEdit = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: fx.mainRepo,
        environ: fx.env,
        payload: {
          tool_name: "Edit",
          session_id: "other-session",
          cwd: fx.mainRepo,
          tool_input: { file_path: noteMd, old_string: "a", new_string: "b" },
        },
      },
      { outsideEveryCheckout: { osHomedir: () => fx.home, osTmpdir: () => tmpDir } },
    );
    expect(dEdit.verdict).toBe("allow");
    expect(dEdit.location).toBe("notes");

    // 4. Any file type (.patch, .ps1) and subfolder -> allowed
    for (const f of [patchFile, ps1File, nestedFile]) {
      const v = classifyOutsideEveryCheckoutTargets(fx.mainRepo, [f], fx.env, seams);
      expect(v, f).toEqual({
        inClass: true,
        kind: "agent-memory",
        grantId: minted.grant.id,
        host: "claude",
        location: "notes",
      });
    }

    // 5. Linked worktree reads main checkout's grant -> allowed
    const vLinked = classifyOutsideEveryCheckoutTargets(fx.linkedRepo, [patchFile], fx.env, seams);
    expect(vLinked).toEqual({
      inClass: true,
      kind: "agent-memory",
      grantId: minted.grant.id,
      host: "claude",
      location: "notes",
    });

    // 6. Negative layouts: claude_desktop_config.json, direct under side-session-notes, other Claude subdir
    const otherClaudeSub = join(claudeAppData, "other-dir", "session-abc", "note.md");
    mkdirSync(join(claudeAppData, "other-dir", "session-abc"), { recursive: true });
    for (const bad of [desktopConfig, directUnderNotesRoot, otherClaudeSub]) {
      expect(
        classifyOutsideEveryCheckoutTargets(fx.mainRepo, [bad], fx.env, seams).inClass,
        bad,
      ).toBe(false);
    }

    // 7. Non-claude host -> out of class
    expect(
      classifyOutsideEveryCheckoutTargets(fx.mainRepo, [noteMd], fx.env, {
        ...seams,
        host: "cursor",
      }).inClass,
    ).toBe(false);

    // 8. Non-Windows platform seam -> out of class
    expect(
      classifyOutsideEveryCheckoutTargets(fx.mainRepo, [noteMd], fx.env, {
        ...seams,
        platform: "linux",
      }).inClass,
    ).toBe(false);

    // 9. APPDATA set elsewhere is never read
    const altAppData = join(fx.base, "alt-appdata");
    const altNotes = join(altAppData, "Claude", "side-session-notes", "session-abc");
    mkdirSync(altNotes, { recursive: true });
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(altNotes, "note.md")],
        { ...fx.env, APPDATA: altAppData },
        seams,
      ).inClass,
    ).toBe(false);

    // 10. Mixed mutation (one notes target + one checkout target) -> out of class
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [noteMd, join(fx.mainRepo, "src", "x.ts")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);

    // 11. Component containing deft/directive below notes folder -> out of class
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(sessionNotesDir, "deft-notes.md")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);
    expect(
      classifyOutsideEveryCheckoutTargets(
        fx.mainRepo,
        [join(sessionNotesDir, "directive-plan.txt")],
        fx.env,
        seams,
      ).inClass,
    ).toBe(false);

    // 12. Subfolder holding .git or .deft -> out of class
    const gitSub = join(sessionNotesDir, "nested-repo");
    mkdirSync(join(gitSub, ".git"), { recursive: true });
    expect(
      classifyOutsideEveryCheckoutTargets(fx.mainRepo, [join(gitSub, "note.md")], fx.env, seams)
        .inClass,
    ).toBe(false);
    const deftSub = join(sessionNotesDir, "nested-proj");
    mkdirSync(join(deftSub, ".deft"), { recursive: true });
    expect(
      classifyOutsideEveryCheckoutTargets(fx.mainRepo, [join(deftSub, "note.md")], fx.env, seams)
        .inClass,
    ).toBe(false);

    // 13. Hard link (nlink > 1) -> out of class
    const orig = join(sessionNotesDir, "orig.txt");
    const linked = join(sessionNotesDir, "hardlinked.txt");
    writeFileSync(orig, "hello");
    linkSync(orig, linked);
    expect(classifyOutsideEveryCheckoutTargets(fx.mainRepo, [linked], fx.env, seams).inClass).toBe(
      false,
    );

    // 14. Junction / symlink at subfolder or leaf -> out of class
    const realTargetDir = join(fx.base, "real-outside-dir");
    mkdirSync(realTargetDir, { recursive: true });
    const junctionSub = join(sessionNotesDir, "linked-sub");
    if (trySymlink(realTargetDir, junctionSub, "junction")) {
      expect(
        classifyOutsideEveryCheckoutTargets(
          fx.mainRepo,
          [join(junctionSub, "note.md")],
          fx.env,
          seams,
        ).inClass,
      ).toBe(false);
    }
    const realTargetFile = join(fx.base, "real-outside.txt");
    writeFileSync(realTargetFile, "x");
    const linkedLeaf = join(sessionNotesDir, "linked-leaf.txt");
    if (trySymlink(realTargetFile, linkedLeaf, "file")) {
      expect(
        classifyOutsideEveryCheckoutTargets(fx.mainRepo, [linkedLeaf], fx.env, seams).inClass,
      ).toBe(false);
    }

    // 15. Upstream host read-only mode still denies
    const dRo = decideHook(
      {
        host: "claude",
        event: "tool.before",
        projectRoot: fx.mainRepo,
        environ: { ...fx.env, DEFT_HOOK_READ_ONLY: "1" },
        payload: {
          tool_name: "Write",
          session_id: "other-session",
          cwd: fx.mainRepo,
          tool_input: { file_path: noteMd, content: "hi" },
        },
      },
      { outsideEveryCheckout: { osHomedir: () => fx.home, osTmpdir: () => tmpDir } },
    );
    expect(dRo.verdict).toBe("deny");
    expect(dRo.code).toBe("read-only-deny");
  });
});
