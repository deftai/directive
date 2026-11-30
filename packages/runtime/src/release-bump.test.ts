import { describe, expect, it, vi } from "vitest";
import { dispatch } from "./dispatch.js";
import { silentIo } from "./orchestration-cli/helpers.js";
import { run } from "./release-bump.js";

describe("release:bump engine (#6235)", () => {
  it("is routed from the release:bump verb and the release-bump engine name", async () => {
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      out.push(String(c));
      return true;
    });
    try {
      expect(await dispatch(["release:bump", "--help"], silentIo())).toBe(0);
      expect(await dispatch(["release-bump", "--help"], silentIo())).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(out.join("")).toMatch(/usage: deft release:bump/);
  });

  it("run() prints usage and exits 2 without a mode", () => {
    const err: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((c) => {
      err.push(String(c));
      return true;
    });
    try {
      expect(run([])).toBe(2);
    } finally {
      spy.mockRestore();
    }
    expect(err.join("")).toMatch(/--to <version> or --pin <version> is required/);
  });
});
