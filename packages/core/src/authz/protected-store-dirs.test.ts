import { describe, expect, it } from "vitest";
import { classifyHookAuthzOps } from "./classify.js";
import { resolvedDestIsPayloadRootProtected } from "./protected-dest-realpath.js";
import { pathIsSpawnSeatStoreDir, SPAWN_SEAT_STORE_DIR } from "./protected-store-dirs.js";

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
