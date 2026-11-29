import { describe, expect, it } from "vitest";
import { readRepoFile, readSkill } from "./helpers.js";

/** Content contract for Step 3c, agent feedback to Greptile (#7545). */

const REVIEW_CYCLE_PATH = "skills/deft-directive-review-cycle/SKILL.md";
const PACK_PATH = "content/packs/skills/skills-pack-0.1.json";
const HEADING = "### Step 3c: Feedback to Greptile (#7545)";

function section(text: string): string {
  const start = text.indexOf(HEADING);
  expect(start).not.toBe(-1);
  const end = text.indexOf("\n### ", start + 1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

function packBody(): string {
  const pack = JSON.parse(readRepoFile(PACK_PATH)) as {
    skills: { id: string; body: string }[];
  };
  const entry = pack.skills.find((s) => s.id === "deft-directive-review-cycle");
  expect(entry).toBeDefined();
  return entry?.body ?? "";
}

describe("greptile_feedback_7545", () => {
  const sources: [string, () => string][] = [
    ["rendered skill", () => readSkill(REVIEW_CYCLE_PATH)],
    ["pack source", packBody],
  ];

  for (const [label, load] of sources) {
    it(`${label}: states the feedback rules`, () => {
      const s = section(load());
      // Actor
      expect(s).toContain("The agent that ran the Step 2 classification");
      expect(s).toContain("on a pull request it owns");
      expect(s).toMatch(/monitors, post-CLEAN closers.*stay read-only/s);
      // Target
      expect(s).toContain("only on Greptile-authored inline review comments");
      expect(s).toContain("pulls/{n}/comments");
      expect(s).toContain("summary comment");
      expect(s).toContain("Comments Outside Diff");
      expect(s).toContain("SLizard or any other bot");
      // +1
      expect(s).toContain("**+1.**");
      expect(s).toContain("fixed after the commit it reviewed was valid");
      expect(s).toContain("never a -1");
      // -1 two cases
      expect(s).toContain("two cases only");
      expect(s).toContain("false at the commit the finding reviewed");
      expect(s).toContain("original_commit_id");
      expect(s).toContain("path:lines");
      expect(s).toContain("written project convention");
      expect(s).toContain("on the base branch");
      expect(s).toContain("does not add or change that file");
      expect(s).toContain("posted and confirmed present before the -1");
      expect(s).toContain("`Agent feedback (-1):`");
      expect(s).toContain("disagreement of judgment");
      expect(s).toContain("did not check");
      // Accepted risk and severities
      expect(s).toContain("#3452 accepted-risk reply gets that reply and no reaction");
      expect(s).toContain("P0, P1 and P2");
      // Not a gate, best effort, once per comment
      expect(s).toContain("never clears a finding");
      expect(s).toContain("never counts toward CLEAN or merge");
      expect(s).toContain("Step 6 is unchanged");
      expect(s).toContain("one best-effort attempt");
      expect(s).toContain("do not retry");
      expect(s).toContain("note the failure in the handback");
      expect(s).toContain("already has any reaction on that comment, add none");
      // Audit
      expect(s).toContain("pulls/comments/{id}/reactions");
      expect(s).toContain("human spot-check");
      expect(s).toContain("cannot separate agent feedback from human feedback");
    });
  }

  it("keeps the read-only sentence for the wait verbs", () => {
    const text = readSkill(REVIEW_CYCLE_PATH);
    expect(text).toMatch(/`pr:watch`, `probeOnce` and `--one-shot` stay read-only/);
    expect(text).toContain("`pr:wait-mergeable-and-merge` posts no comments or review requests");
  });
});
