import { describe, expect, it } from "vitest";
import { readText } from "./_helpers.js";
import { blockBody, iterTaskBlocks } from "./_taskfile-helpers.js";

/** `task release:pin-pr` writes a fragment name the merge gate accepts (#7614). */
function pinPrBody(): string {
  const text = readText("Taskfile.yml");
  const block = iterTaskBlocks(text).find((b) => b.name === "release:pin-pr");
  if (block === undefined) throw new Error("Taskfile.yml has no release:pin-pr task");
  return blockBody(text, block.start, block.end);
}

describe("task release:pin-pr fragment name (#7614)", () => {
  it("names the fragment <release-pr-number>-pin-directive-<version>.md", () => {
    const body = pinPrBody();
    expect(body).toContain('issue + "-pin-directive-" + version + ".md"');
    expect(body).not.toContain('path.join("changelog.d", "pin-directive-"');
  });

  it("takes --issue or resolves the merged release/v<version> PR via REST", () => {
    const body = pinPrBody();
    expect(body).toContain('t==="--issue"');
    expect(body).toContain(
      "repos/deftai/directive/pulls?state=closed&head=deftai:release/v$VERSION",
    );
    expect(body).toContain("select(.merged_at != null)");
    expect(body).not.toMatch(/gh (pr|issue) view/);
  });

  it("stops before the worktree is created when no PR number resolves", () => {
    const body = pinPrBody();
    const stop = body.indexOf("cannot resolve the merged release PR");
    expect(stop).toBeGreaterThan(-1);
    expect(body.indexOf("exit 1", stop)).toBeGreaterThan(stop);
    expect(stop).toBeLessThan(body.indexOf("git worktree add"));
    expect(stop).toBeLessThan(body.indexOf('fs.mkdirSync("changelog.d"'));
  });

  it("passes the number to the node writer", () => {
    expect(pinPrBody()).toContain('\' "$VERSION" "$ISSUE"');
  });
});
