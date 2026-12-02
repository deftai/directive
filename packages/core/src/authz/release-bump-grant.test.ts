/**
 * Release-bump grant template, binding and selection (#6235 B2). Grants live in
 * temporary fixture repositories only; no test writes a real `.deft/authz/`
 * grant.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mintHumanOriginGrant } from "./actions.js";
import { authzAuditPath } from "./paths.js";
import {
  isReleaseBumpTemplateName,
  markReleaseBumpSpent,
  mintReleaseBumpTemplateGrant,
  mutateReleaseBumpState,
  parseReleaseBumpBinding,
  RELEASE_BUMP_VERSION_PREFIX,
  readReleaseBumpState,
  releaseBumpStatePath,
  selectReleaseBumpGrant,
} from "./release-bump-grant.js";
import { loadGrant } from "./store.js";
import { AUTHZ_OPERATIONS } from "./types.js";

function git(root: string, args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
}

const roots: string[] = [];
function makeRepo(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "rbump-grant-")));
  roots.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  return root;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const base = (root: string) => ({
  projectRoot: root,
  target: "0.132.3",
  worktree: root,
  branch: "bump-branch",
});

describe("release-bump template mint (#6235 B2)", () => {
  it("mints a single-use human-origin grant that names version, worktree and branch only", () => {
    const root = makeRepo();
    const out = mintReleaseBumpTemplateGrant(base(root));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.grant.origin.kind).toBe("operator-cli");
    expect(out.grant.scope.operations).toEqual(["release-bump"]);
    expect(out.grant.scope.surfaces).toEqual([`${RELEASE_BUMP_VERSION_PREFIX}0.132.3`]);
    expect(out.grant.scope.worktree).toBe(root);
    expect(out.grant.scope.branch).toBe("bump-branch");
    expect(out.grant.semantics.singleUse).toBe(true);
    expect(parseReleaseBumpBinding(out.grant)).toEqual({
      version: "0.132.3",
      worktree: root,
      branch: "bump-branch",
    });
    expect(AUTHZ_OPERATIONS).toContain("release-bump");
    expect(readFileSync(authzAuditPath(root), "utf8")).toMatch(/release-bump:mint/);
  });

  it("refuses malformed versions: leading zeros and empty prerelease identifiers", () => {
    const root = makeRepo();
    for (const target of [
      "01.2.3",
      "1.02.3",
      "1.2.3-.",
      "1.2.3-a..b",
      "1.2.3-01",
      "1.2.3+",
      "1.2",
    ]) {
      expect(mintReleaseBumpTemplateGrant({ ...base(root), target }).ok, target).toBe(false);
    }
    for (const target of ["0.0.0", "1.2.3", "1.2.3-rc.1", "1.2.3-0a.b-c+build.5"]) {
      expect(mintReleaseBumpTemplateGrant({ ...base(root), target }).ok, target).toBe(true);
    }
  });

  it("refuses a glob, a range, a missing worktree or branch and a bad expiry", () => {
    const root = makeRepo();
    const refused = (over: Partial<ReturnType<typeof base>> & { expiresAt?: string }) =>
      mintReleaseBumpTemplateGrant({ ...base(root), ...over });
    for (const target of ["", "*", "0.132.*", "^0.132.3", "v0.132.3", "latest"]) {
      expect(refused({ target }).ok).toBe(false);
    }
    expect(refused({ worktree: "" }).ok).toBe(false);
    expect(refused({ worktree: "relative/path" }).ok).toBe(false);
    expect(refused({ worktree: join(root, "**") }).ok).toBe(false);
    expect(refused({ worktree: join(root, "does-not-exist") }).ok).toBe(false);
    expect(refused({ branch: "" }).ok).toBe(false);
    expect(refused({ branch: "release/*" }).ok).toBe(false);
    expect(refused({ branch: "two words" }).ok).toBe(false);
    expect(refused({ expiresAt: "not-a-date" }).ok).toBe(false);
    expect(refused({ expiresAt: "2001-01-01T00:00:00Z" }).ok).toBe(false);
  });

  it("refuses when no main clone store can be resolved", () => {
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "rbump-nogit-")));
    roots.push(outside);
    const out = mintReleaseBumpTemplateGrant({ ...base(outside), projectRoot: outside });
    expect(out.ok).toBe(false);
  });

  it("names the template", () => {
    expect(isReleaseBumpTemplateName(" Release-Bump ")).toBe(true);
    expect(isReleaseBumpTemplateName("release-cut")).toBe(false);
  });
});

describe("release-bump binding (#6235 B2)", () => {
  function raw(
    root: string,
    over: Parameters<typeof mintHumanOriginGrant>[0] extends infer T ? Partial<T> : never,
  ) {
    const out = mintHumanOriginGrant({
      projectRoot: root,
      operations: ["release-bump"],
      surfaces: [`${RELEASE_BUMP_VERSION_PREFIX}0.132.3`],
      branch: "bump-branch",
      worktree: root,
      singleUse: true,
      ...(over as object),
    });
    if (!out.ok) throw new Error(out.reason);
    return out.grant;
  }

  it("is null for a hand-minted grant that carries a path list, extra operations or a glob", () => {
    const root = makeRepo();
    expect(parseReleaseBumpBinding(raw(root, { surfaces: ["packages/**"] }))).toBeNull();
    expect(
      parseReleaseBumpBinding(
        raw(root, { surfaces: [`${RELEASE_BUMP_VERSION_PREFIX}0.132.3`, "package.json"] }),
      ),
    ).toBeNull();
    expect(parseReleaseBumpBinding(raw(root, { operations: ["release-bump", "edit"] }))).toBeNull();
    expect(
      parseReleaseBumpBinding(raw(root, { surfaces: [`${RELEASE_BUMP_VERSION_PREFIX}*`] })),
    ).toBeNull();
    expect(parseReleaseBumpBinding(raw(root, { branch: null }))).toBeNull();
    expect(parseReleaseBumpBinding(raw(root, { worktree: null }))).toBeNull();
    expect(parseReleaseBumpBinding(raw(root, { branch: "a*" }))).toBeNull();
  });

  it("is null for a multi-use grant and for a non-human origin", () => {
    const root = makeRepo();
    expect(parseReleaseBumpBinding(raw(root, { singleUse: false }))).toBeNull();
    const ok = raw(root, {});
    const agent = { ...ok, origin: { ...ok.origin, kind: "agent-authored" } };
    expect(parseReleaseBumpBinding(agent)).toBeNull();
    const delegated = { ...ok, origin: { ...ok.origin, kind: "operator-delegated" } };
    expect(parseReleaseBumpBinding(delegated)).toBeNull();
    // Only a terminal operator-cli mint counts; session and event origins do not.
    for (const kind of ["operator-session", "human-event"]) {
      const other = { ...ok, origin: { ...ok.origin, kind } };
      expect(parseReleaseBumpBinding(other)).toBeNull();
    }
    expect(parseReleaseBumpBinding(ok)).not.toBeNull();
  });
});

describe("release-bump grant selection (#6235 B2)", () => {
  const select = (root: string, over: Partial<Parameters<typeof selectReleaseBumpGrant>[0]> = {}) =>
    selectReleaseBumpGrant({ storeRoot: root, worktree: root, branch: "bump-branch", ...over });

  it("selects the live grant for the worktree and branch, and names each refusal", () => {
    const root = makeRepo();
    expect(select(root)).toMatchObject({ ok: false, code: "no-grant" });
    const minted = mintReleaseBumpTemplateGrant(base(root));
    expect(select(root)).toMatchObject({ ok: true });
    expect(select(root, { version: "0.132.3" })).toMatchObject({ ok: true });
    expect(select(root, { version: "0.132.4" })).toMatchObject({
      ok: false,
      code: "wrong-version",
    });
    expect(select(root, { branch: "other" })).toMatchObject({ ok: false, code: "wrong-binding" });
    expect(select(root, { worktree: join(root, "sub") })).toMatchObject({
      ok: false,
      code: "wrong-binding",
    });
    if (!minted.ok) return;
    const revoked = {
      ...minted.grant,
      semantics: { ...minted.grant.semantics, revokedAt: "2026-01-01T00:00:00Z" },
    };
    writeFileSync(
      join(root, ".deft", "authz", "grants", `${minted.grant.id}.json`),
      JSON.stringify(revoked),
      "utf8",
    );
    expect(select(root)).toMatchObject({ ok: false, code: "revoked" });
  });

  it("refuses an expired grant", () => {
    const root = makeRepo();
    const past = new Date(Date.now() - 24 * 3600 * 1000);
    const minted = mintReleaseBumpTemplateGrant({
      ...base(root),
      now: past,
      expiresAt: new Date(past.getTime() + 3600 * 1000).toISOString(),
    });
    expect(minted.ok).toBe(true);
    expect(select(root)).toMatchObject({ ok: false, code: "expired" });
  });

  it("does not treat another template's grant as a release-bump grant", () => {
    const root = makeRepo();
    mintHumanOriginGrant({
      projectRoot: root,
      operations: ["edit"],
      surfaces: ["**"],
      branch: "bump-branch",
      worktree: root,
      singleUse: true,
    });
    expect(select(root)).toMatchObject({ ok: false, code: "no-grant" });
  });
});

describe("release-bump sidecar state (#6235 B3 / B4)", () => {
  it("a failed sidecar write leaves the grant unspent; a spend that lands is read as spent", () => {
    const root = makeRepo();
    const minted = mintReleaseBumpTemplateGrant(base(root));
    if (!minted.ok) throw new Error(minted.reason);
    const id = minted.grant.id;
    // A directory where the sidecar file belongs makes the sidecar publish fail.
    mkdirSync(releaseBumpStatePath(root, id), { recursive: true });
    const failed = markReleaseBumpSpent({ storeRoot: root, grantId: id, commit: "c".repeat(40) });
    expect(failed.ok).toBe(false);
    expect(loadGrant(root, id)?.semantics.usedAt).toBeNull();
    // An unreadable sidecar fails closed in selection.
    expect(
      selectReleaseBumpGrant({ storeRoot: root, worktree: root, branch: "bump-branch" }),
    ).toMatchObject({ ok: false, code: "spent" });
    rmSync(releaseBumpStatePath(root, id), { recursive: true, force: true });
    expect(
      selectReleaseBumpGrant({ storeRoot: root, worktree: root, branch: "bump-branch" }).ok,
    ).toBe(true);
    // A sidecar spend whose grant save has not landed is still spent in selection.
    const half = mutateReleaseBumpState(root, id, (_g, s) => ({
      state: { ...s, spent: { commit: "d".repeat(40), at: "2026-01-01T00:00:00Z" } },
      value: true,
    }));
    expect(half.ok).toBe(true);
    expect(loadGrant(root, id)?.semantics.usedAt).toBeNull();
    expect(
      selectReleaseBumpGrant({ storeRoot: root, worktree: root, branch: "bump-branch" }),
    ).toMatchObject({ ok: false, code: "spent" });
    // Settling repeats the grant save.
    const spent = markReleaseBumpSpent({ storeRoot: root, grantId: id, commit: "c".repeat(40) });
    expect(spent.ok).toBe(true);
    expect(readReleaseBumpState(root, id)?.spent?.commit).toBe("d".repeat(40));
    expect(loadGrant(root, id)?.semantics.usedAt).not.toBeNull();
  });

  it("serializes writers under the store lock and refuses an unreadable state", () => {
    const root = makeRepo();
    const minted = mintReleaseBumpTemplateGrant(base(root));
    if (!minted.ok) throw new Error(minted.reason);
    const id = minted.grant.id;
    expect(readReleaseBumpState(root, id)).toMatchObject({
      record: null,
      reservation: null,
      spent: null,
    });
    const first = mutateReleaseBumpState(root, id, (_g, s) => ({
      state: {
        ...s,
        reservation: {
          baseSha: "a".repeat(40),
          paths: ["package.json"],
          reservedAt: "2026-01-01T00:00:00Z",
        },
      },
      value: 1,
    }));
    expect(first).toEqual({ ok: true, value: 1 });
    // A second writer sees the first one's reservation: one reservation, not two.
    const second = mutateReleaseBumpState(root, id, (_g, s) =>
      s.reservation !== null ? { refuse: "reservation live" } : { state: s, value: 2 },
    );
    expect(second).toEqual({ ok: false, reason: "reservation live" });
    expect(loadGrant(root, id)?.semantics.usedAt).toBeNull();

    mkdirSync(join(root, ".deft", "authz", "release-bump"), { recursive: true });
    writeFileSync(releaseBumpStatePath(root, id), "{not json", "utf8");
    expect(readReleaseBumpState(root, id)).toBeNull();
    expect(mutateReleaseBumpState(root, id, (_g, s) => ({ state: s, value: 3 }))).toMatchObject({
      ok: false,
    });
    expect(
      mutateReleaseBumpState(root, "missing-grant", (_g, s) => ({ state: s, value: 4 })),
    ).toMatchObject({ ok: false });
  });
});
