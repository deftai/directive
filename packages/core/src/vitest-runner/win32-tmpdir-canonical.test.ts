/**
 * Fail-closed guard for #7355 (and #2526): vitest workers on win32 and darwin
 * must receive a canonicalized temporary root from `vitest.config.ts`
 * `testEnvironment`, so 8.3 short paths (`RUNNER~1`) or `/var` aliases cannot
 * silently reopen nightly test-harness failures.
 */
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

describe("vitest worker tmpdir canonicalization (#7355 / #2526)", () => {
  it("matches native realpath on win32 and realpath on darwin", () => {
    const workerTmp = tmpdir();
    if (process.platform === "win32") {
      const canonical = realpathSync.native(workerTmp);
      expect(workerTmp).toBe(canonical);
      expect(process.env.TEMP).toBe(canonical);
      expect(process.env.TMP).toBe(canonical);
    } else if (process.platform === "darwin") {
      expect(workerTmp).toBe(realpathSync(workerTmp));
    } else {
      // On Linux/other POSIX, worker tmpdir must still exist and resolve.
      expect(realpathSync(workerTmp).length).toBeGreaterThan(0);
    }
  });
});
