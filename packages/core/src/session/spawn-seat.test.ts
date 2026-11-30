import { describe, expect, it } from "vitest";
import {
  envelopeDeclaresImplementWork,
  SPAWN_SEAT_MARKER,
  SPAWN_SEAT_TTL_MS,
  spawnSeatPromptHash,
} from "./spawn-seat.js";

// Mint, match, claim and handler behaviour run against a real linked worktree in
// hooks/dispatcher-spawn-seat.test.ts. These are the pure pieces.
describe("spawn-seat pure helpers (#7411)", () => {
  it("hashes the prompt with trailing whitespace trimmed only", () => {
    expect(spawnSeatPromptHash("Read and follow /x/envelope.md")).toBe(
      spawnSeatPromptHash("Read and follow /x/envelope.md \n\t"),
    );
    expect(spawnSeatPromptHash(" Read and follow /x/envelope.md")).not.toBe(
      spawnSeatPromptHash("Read and follow /x/envelope.md"),
    );
  });

  it("flags implement and merge-ready envelopes but not a stop-at pr-open monitor", () => {
    expect(envelopeDeclaresImplementWork("drive-to: merge-ready")).not.toBeNull();
    expect(envelopeDeclaresImplementWork("worker_role: leaf-implementation")).not.toBeNull();
    expect(envelopeDeclaresImplementWork("dispatch_kind: swarm-cohort")).not.toBeNull();
    expect(envelopeDeclaresImplementWork("stop-at: pr-open\nwatch and report")).toBeNull();
    expect(envelopeDeclaresImplementWork("- `drive-to`: merge-ready")).not.toBeNull();
    // Command names and quoted instructions are not declarations.
    expect(
      envelopeDeclaresImplementWork(
        "Report when `pr:merge-ready` is CLEAN; do not edit files.\nThe guide says drive-to: merge-ready is for workers.",
      ),
    ).toBeNull();
    expect(envelopeDeclaresImplementWork("Critique the design.")).toBeNull();
  });

  it("keeps a short, owned TTL and its own marker name", () => {
    expect(SPAWN_SEAT_TTL_MS).toBeGreaterThan(0);
    expect(SPAWN_SEAT_TTL_MS).toBeLessThanOrEqual(30 * 60 * 1000);
    expect(SPAWN_SEAT_MARKER).toBe("spawn-seat");
  });
});
