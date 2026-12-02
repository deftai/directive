import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { armDelegation } from "../authz/delegation/arm.js";
import { endDelegation, writeEnrolledSecret } from "../authz/delegation/store.js";
import { generateTotpSecret, totpCodeForStep, totpStepAt } from "../authz/delegation/totp.js";
import { mintDelegatedOrigin, saveGrant } from "../authz/store.js";
import type { HumanOriginGrant } from "../authz/types.js";
import { evaluateReleasePromoteLatestGate, runPromoteLatest } from "./pipeline.js";

describe("release-publish --promote-latest (#5852)", () => {
  it("refuses without grant or promote bypass", () => {
    const d = evaluateReleasePromoteLatestGate("0.129.0", process.cwd(), {
      grants: [],
      env: { DEFT_ALLOW_RELEASE_PUBLISH: "1" },
    });
    expect(d.allowed).toBe(false);
  });

  it("allows via DEFT_ALLOW_RELEASE_PROMOTE_LATEST", () => {
    const d = evaluateReleasePromoteLatestGate("0.129.0", process.cwd(), {
      grants: [],
      env: { DEFT_ALLOW_RELEASE_PROMOTE_LATEST: "1" },
    });
    expect(d.allowed).toBe(true);
  });

  it("dry-run dispatches after gate allows", () => {
    expect(
      runPromoteLatest(
        { version: "0.129.0", repo: "deftai/directive", projectRoot: process.cwd(), dryRun: true },
        { closedVerbEnv: { DEFT_ALLOW_RELEASE_PROMOTE_LATEST: "1" } } as never,
      ),
    ).toBe(0);
  });

  it("refuses prerelease versions before dispatch", () => {
    expect(
      runPromoteLatest(
        {
          version: "1.2.3-rc.1",
          repo: "deftai/directive",
          projectRoot: process.cwd(),
          dryRun: true,
        },
        { closedVerbEnv: { DEFT_ALLOW_RELEASE_PROMOTE_LATEST: "1" } } as never,
      ),
    ).toBe(1);
  });

  it("names the searched project root on the [promote-latest] deny line (#6864)", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const root = process.cwd();
      expect(
        runPromoteLatest(
          { version: "0.129.0", repo: "deftai/directive", projectRoot: root, dryRun: true },
          { closedVerbEnv: {}, closedVerbGrants: [] } as never,
        ),
      ).toBe(1);
      const deny = spy.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.startsWith("[promote-latest] denied code="));
      expect(deny).toBeDefined();
      expect(deny).toContain(`projectRoot=${root}\n`);
    } finally {
      spy.mockRestore();
    }
  });

  it("dry-run refuses when gate denies", () => {
    expect(
      runPromoteLatest(
        { version: "0.129.0", repo: "deftai/directive", projectRoot: process.cwd(), dryRun: true },
        { closedVerbEnv: {}, closedVerbGrants: [] } as never,
      ),
    ).toBe(1);
  });
});

describe("evaluateReleasePromoteLatestGate delegated grants (#7420)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function armStore(root: string): string {
    const secretPath = join(root, "secret.json");
    const secretBase32 = generateTotpSecret();
    writeEnrolledSecret(
      secretPath,
      { secretBase32, enrolledAt: "2026-12-01T00:00:00Z", account: "test" },
      true,
    );
    const now = new Date();
    const code = totpCodeForStep(secretBase32, totpStepAt(now)) ?? "000000";
    const armed = armDelegation({
      projectRoot: root,
      storeRoot: root,
      secretPath,
      promptText: `deft delegate on 1h ${code}`,
      hostSessionId: "host:test:v1:promote",
      host: "test",
      now,
    });
    expect(armed.kind).toBe("armed");
    if (armed.kind !== "armed") throw new Error("expected armed");
    return armed.record.delegationId;
  }

  function writeDelegatedGrant(
    root: string,
    delegationId: string,
    id: string,
    template: "release-promote-latest" | "release-publish",
  ): void {
    const grant: HumanOriginGrant = {
      schemaVersion: 1,
      id,
      origin: mintDelegatedOrigin({ actor: "operator", delegationId, template }),
      scope: {
        planRef: null,
        repo: "deftai/directive",
        branch: null,
        worktree: null,
        surfaces: ["0.129.0"],
        operations: [template],
        storyIds: [],
        issueIds: [],
        cohortId: null,
      },
      semantics: {
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        singleUse: true,
        usedAt: null,
        revokedAt: null,
      },
    };
    expect(saveGrant(root, grant).ok).toBe(true);
  }

  it("admits a live delegated release-promote-latest grant and denies after delegation ends", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-promote-del-"));
    dirs.push(root);
    const delegationId = armStore(root);
    writeDelegatedGrant(root, delegationId, "grant-del-promote", "release-promote-latest");

    const allowed = evaluateReleasePromoteLatestGate("0.129.0", root, {
      env: {},
      repo: "deftai/directive",
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.humanApprovalRef).toBe("grant-del-promote");

    expect(endDelegation(root, "operator-off", { storeRoot: root }).ok).toBe(true);
    const denied = evaluateReleasePromoteLatestGate("0.129.0", root, {
      env: {},
      repo: "deftai/directive",
    });
    expect(denied.allowed).toBe(false);
  });

  it("refuses a live delegated release-publish grant for promote-latest", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-promote-wrong-tpl-"));
    dirs.push(root);
    const delegationId = armStore(root);
    writeDelegatedGrant(root, delegationId, "grant-del-pub-only", "release-publish");

    const denied = evaluateReleasePromoteLatestGate("0.129.0", root, {
      env: {},
      repo: "deftai/directive",
    });
    expect(denied.allowed).toBe(false);
  });
});
