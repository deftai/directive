import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyHookAuthzOps } from "./classify.js";
import { evaluateAuthzMutation } from "./evaluate.js";
import {
  resolvedDestIsInSpawnSeatStore,
  resolvedDestIsPayloadRootProtected,
} from "./protected-dest-realpath.js";
import { pathIsSpawnSeatStoreDir, SPAWN_SEAT_STORE_DIR } from "./protected-store-dirs.js";
import type { AuthzState } from "./types.js";

const INACTIVE = { uat: null } as unknown as AuthzState;

describe("no settings grant authorizes a write into the seat store (#7411)", () => {
  it("denies a settings op that resolves into the store, lexically and through a symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "seatstore-"));
    try {
      mkdirSync(join(root, ".deft", "spawn-seats", "seat-1"), { recursive: true });
      const flag = ".no-deft-directive";
      const lexical = evaluateAuthzMutation({
        state: INACTIVE,
        grants: [],
        op: "settings",
        path: `.deft/spawn-seats/seat-1/${flag}`,
        worktree: root,
      });
      expect(lexical.allowed).toBe(false);
      expect(lexical.code).toBe("authz-uat-deny");
      let linked = false;
      try {
        symlinkSync(join(root, ".deft", "spawn-seats"), join(root, "alias"), "junction");
        linked = true;
      } catch {
        linked = false;
      }
      if (linked) {
        expect(resolvedDestIsInSpawnSeatStore(root, `alias/seat-1/${flag}`)).toBe(true);
        const viaLink = evaluateAuthzMutation({
          state: INACTIVE,
          grants: [],
          op: "settings",
          path: `alias/seat-1/${flag}`,
          worktree: root,
        });
        expect(viaLink.allowed).toBe(false);
      }
      const ordinary = evaluateAuthzMutation({
        state: INACTIVE,
        grants: [],
        op: "settings",
        path: flag,
        worktree: root,
      });
      expect(ordinary.allowed).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("flag-named paths in the seat store get no settings route (#7411)", () => {
  it("keeps a flag-named Write inside the store as edit, not settings", () => {
    const flag = ".no-deft-directive";
    const inStore = classifyHookAuthzOps({
      toolName: "Write",
      shellCommand: null,
      isDirectWrite: true,
      writePath: `.deft/spawn-seats/seat-1/${flag}`,
    });
    expect(inStore).toEqual(["edit"]);
    const elsewhere = classifyHookAuthzOps({
      toolName: "Write",
      shellCommand: null,
      isDirectWrite: true,
      writePath: flag,
    });
    expect(elsewhere).toEqual(["settings"]);
  });
});

describe("spawn-seat store joins the inventoried protected set (#7411)", () => {
  it("protects the store through the realpath guard that Write and Edit use", () => {
    const root = process.cwd();
    expect(resolvedDestIsPayloadRootProtected(root, ".deft/spawn-seats/seat-1/seat.json")).toBe(
      true,
    );
    expect(resolvedDestIsPayloadRootProtected(root, ".deft-scratch/notes.md")).toBe(false);
  });

  it("classifies a recognised shell write into the store as protected_store", () => {
    for (const shellCommand of [
      "echo forged > .deft/spawn-seats/seat-1/claim.json",
      "cp x.json .deft/spawn-seats/seat-1/seat.json",
      "rm -rf .deft/spawn-seats",
    ]) {
      const ops = classifyHookAuthzOps({
        toolName: "Shell",
        shellCommand,
        isDirectWrite: false,
      });
      expect(ops, shellCommand).toContain("protected_store");
    }
  });

  it("leaves reads of the store and ordinary writes unclassified as protected_store", () => {
    for (const shellCommand of ["cat .deft/spawn-seats/seat-1/seat.json", "echo x > notes.md"]) {
      const ops = classifyHookAuthzOps({ toolName: "Shell", shellCommand, isDirectWrite: false });
      expect(ops, shellCommand).not.toContain("protected_store");
    }
  });
});

describe("spawn-seat protected store predicate (#7411)", () => {
  it("names the store under .deft, not assist scratch", () => {
    expect(SPAWN_SEAT_STORE_DIR).toBe(".deft/spawn-seats");
  });

  it("matches the store and anything under it in every spelling", () => {
    for (const p of [
      ".deft/spawn-seats",
      ".deft/spawn-seats/seat-1/seat.json",
      "/repo/.deft/spawn-seats/seat-1/claim.json",
      "C:\\repo\\.deft\\spawn-seats\\seat-1",
      "/repo/wt/../.deft/spawn-seats/x",
      "'.deft/'spawn-seats'/x'",
      "OUT=/repo/.DEFT/Spawn-Seats/x",
    ]) {
      expect(pathIsSpawnSeatStoreDir(p), p).toBe(true);
    }
  });

  it("does not match siblings, prefixes or scratch", () => {
    for (const p of [
      ".deft/spawn-seats-extra/x",
      "x.deft/spawn-seats/y",
      ".deft-scratch/spawn-seats/x",
      ".deft/spawn-reservations/x",
      "src/spawn-seats.ts",
    ]) {
      expect(pathIsSpawnSeatStoreDir(p), p).toBe(false);
    }
  });
});
