import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WATCH_HELP } from "../../pr-watch/constants.js";
import { REPO_ROOT, readAgentsMd, readAgentsPreamble, readSkill } from "./helpers.js";

/**
 * #7518 -- Greptile reviews only new pushes. Open PRs update by base merge;
 * the PR owner may post one SHA-named note then one plain `@greptileai review`
 * for a rewritten head with no Greptile run. Guidance only: pr:watch stays read-only.
 */

const REVIEW_CYCLE = "skills/deft-directive-review-cycle/SKILL.md";
const PHASE_5_6 = "skills/deft-directive-swarm/references/core-phase-5-6.md";
const CORE_OPS = "skills/deft-directive-swarm/references/core-ops.md";

function review(): string {
  return readSkill(REVIEW_CYCLE);
}

function rewriteSection(): string {
  const text = review();
  const start = text.indexOf("#### Rewrite request (#7518)");
  expect(start).not.toBe(-1);
  const end = text.indexOf("### Stall Detection Rubric (#564)", start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

function srcFiles(dir: string): string[] {
  const abs = join(REPO_ROOT, "packages", "core", "src", dir);
  return readdirSync(abs)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => join(abs, f));
}

describe("greptile_rewrite_request_7518", () => {
  it("review_cycle_and_preamble_state_update_by_merge_with_reason", () => {
    for (const text of [review(), readAgentsPreamble()]) {
      expect(text).toMatch(/merging the base branch into the PR branch/);
      expect(text).toMatch(/Never rebase, amend or force-push|⊗ Rebase, amend or force-push/);
      expect(text).toMatch(/Greptile (is configured to review|reviews) only new pushes/);
    }
    expect(review()).toMatch(/Riders are allowed on base merges/);
    expect(review()).not.toMatch(/mechanical rebases/);
  });

  it("swarm_cascade_updates_by_base_merge_not_rebase_or_force_push", () => {
    for (const rel of [PHASE_5_6, CORE_OPS]) {
      const text = readSkill(rel);
      expect(text).not.toMatch(/--force-with-lease/);
      expect(text).not.toMatch(/Force-pushing a rebased branch/);
      expect(text).not.toMatch(/force-push triggers a (\*\*)?full/);
      expect(text).not.toMatch(/rebase force-push triggers/);
      expect(text).not.toMatch(/rebases each remaining branch/);
      expect(text).toMatch(/Greptile reviews only new pushes|reviews only new pushes/);
    }
    const phase = readSkill(PHASE_5_6);
    expect(phase).toContain("Base-merge cascade ownership");
    expect(phase).toMatch(/merges it into each remaining PR branch/);
    expect(phase).toMatch(/merge the updated configured base branch into each remaining PR/);
  });

  it("rewrite_request_conditions_owner_body_and_unreadable_check", () => {
    const s = rewriteSection();
    expect(s).toMatch(/review-cycle owner/);
    expect(s).toMatch(/whole body is `@greptileai review`/);
    expect(s).toMatch(/without asking the operator/);
    expect(s).toMatch(/\(a\) the head was rewritten/);
    expect(s).toMatch(/`diverged` or `behind`/);
    expect(s).toMatch(/\(b\) REST `commits\/\{head\}\/check-runs\?check_name=Greptile Review`/);
    expect(s).toMatch(/no run in any state/);
    expect(s).toMatch(/\(90 s\)/);
    expect(s).toMatch(/\(c\) no PR comment carries the request note for this head SHA/);
    expect(s).toMatch(/failed or unreadable check means not eligible/);
  });

  it("sha_named_note_is_once_per_head_record_with_fail_closed_paths", () => {
    const s = rewriteSection();
    expect(s).toContain(
      "Greptile review requested for head <full head SHA>: rewritten head, and Greptile reviews only new pushes (review-cycle rewrite request).",
    );
    expect(s).toMatch(/Before the trigger comment, the owner posts a note/);
    expect(s).toMatch(/keyed by the full SHA and not by any time or commit date/);
    expect(s).toMatch(/a note for another SHA does not count/);
    expect(s).toMatch(
      /note post fails or its result is unknown, the owner does not post the trigger/,
    );
    expect(s).toMatch(/trigger post fails, it is not retried/);
    expect(s).toMatch(/second `GREPTILE_SHA_STALL` on the same head goes to the #564 ask/);
  });

  it("earlier_sha_note_does_not_block_and_commit_date_does_not_hide_note", () => {
    const s = rewriteSection();
    // Rule is keyed by the full head SHA only: a note for an earlier head leaves (c) true
    // for the new head; a head dated after its own note is still found by SHA.
    expect(s).toMatch(/note for another SHA does not count/);
    expect(s).toMatch(/not by any time or commit date/);
    expect(s).toMatch(/never grants a second request on that head/);
  });

  it("ahead_compare_keeps_the_564_ask", () => {
    expect(rewriteSection()).toMatch(
      /only added commits \(compare `ahead`\) is not a rewrite: the #564 ask stays/,
    );
  });

  it("ask_lines_name_the_rewrite_request_as_the_one_exception", () => {
    const text = review();
    expect(text).toMatch(/except the rewrite request below \(#7518\), the one exception/);
    expect(text).toMatch(/recorded standing, except the rewrite request \(#7518\)/);
    expect(text).toMatch(/except the owner's rewrite request for a rewritten head/);
    expect(text).toMatch(/For every other stall cause, surface Stall Detection Rubric \(#564\)/);
    expect(readAgentsMd()).toMatch(/one exception \(#7518\)/);
    const root = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
    expect(root).toMatch(/one exception \(#7518\)/);
    expect(WATCH_HELP).toMatch(/One exception \(#7518\)/);
    expect(WATCH_HELP).toMatch(/pr:watch itself never writes to GitHub/);
  });

  it("watchers_stay_read_only_and_stall_clock_is_unchanged", () => {
    expect(rewriteSection()).toMatch(
      /stay read-only \(no GitHub writes\); `pr:wait-mergeable-and-merge` posts no comments or review requests/,
    );
    expect(rewriteSection()).toMatch(/sticky-sha clock and `GREPTILE_SHA_STALL` are unchanged/);
    for (const file of [...srcFiles("pr-watch"), ...srcFiles("pr-wait-mergeable")]) {
      const text = readFileSync(file, "utf8");
      if (!file.endsWith("constants.ts")) {
        expect(text, file).not.toMatch(/@greptileai review/);
      }
      expect(text, file).not.toMatch(/review-cycle rewrite request/);
    }
  });
});
