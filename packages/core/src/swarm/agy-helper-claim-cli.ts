/**
 * `deft agy:admit-story` (#7609, slice s4-admit-claim of #7580): the parent's agent
 * command that admits, revokes or lists the stories Antigravity (`agy`) helpers may
 * claim. No operator approval per spawn; the record is keyed by the parent
 * conversation id, which comes only from the environment (never a flag), and a helper
 * worktree refuses the command, so a helper cannot admit stories for itself.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readAgyHelperRootIdentity } from "../hooks/classify/agy-helper-shape.js";
import { defaultGitRunner, gitCommonDir } from "../session/git.js";
import {
  admitAgyHelperStory,
  listAgyHelperAdmissions,
  revokeAgyHelperStory,
} from "./agy-helper-record.js";

export const AGY_ADMIT_STORY_HELP = `agy:admit-story - admit stories for Antigravity helpers (#7609)

Usage:
  deft agy:admit-story --scope-id <plan id | issue number> --branch <story branch> [--project-root <path>]
  deft agy:admit-story --revoke --scope-id <plan id | issue number>
  deft agy:admit-story --list

The parent records each story it lets a helper (invoke_subagent TypeName "self",
Workspace "share") claim. A helper claims exactly one at its first session:start. The
story's file_scope is read from its active xBRIEF and frozen at admission. The parent
conversation id is ANTIGRAVITY_CONVERSATION_ID; the command refuses without it and
refuses inside a helper worktree.

Exit codes: 0 ok, 1 refused, 2 usage.
`;

interface Args {
  scopeId: string | null;
  branch: string | null;
  projectRoot: string;
  revoke: boolean;
  list: boolean;
  help: boolean;
  error?: string;
}

function parseArgs(argv: readonly string[], cwd: string): Args {
  const out: Args = {
    scopeId: null,
    branch: null,
    projectRoot: cwd,
    revoke: false,
    list: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] as string;
    const next = argv[i + 1];
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--revoke") out.revoke = true;
    else if (a === "--list") out.list = true;
    else if ((a === "--scope-id" || a === "--scope") && next !== undefined) {
      out.scopeId = next;
      i += 1;
    } else if (a === "--branch" && next !== undefined) {
      out.branch = next;
      i += 1;
    } else if (a === "--project-root" && next !== undefined) {
      out.projectRoot = next;
      i += 1;
    } else {
      return { ...out, error: `unknown or incomplete argument: ${a}` };
    }
  }
  return out;
}

interface StoryBrief {
  readonly planId: string;
  readonly fileScope: string[];
}

/** Find the active brief by plan id or issue number and read its swarm.file_scope. */
function readActiveStory(projectRoot: string, scopeId: string): StoryBrief | null {
  const dir = join(projectRoot, "xbrief", "active");
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".xbrief.json")) continue;
    try {
      const plan = (
        JSON.parse(readFileSync(join(dir, name), "utf8")) as {
          plan?: { id?: unknown; metadata?: { swarm?: { file_scope?: unknown } } };
        }
      ).plan;
      const id = plan?.id;
      if (typeof id !== "string") continue;
      const byIssue = /^\d+$/.test(scopeId) && name.includes(`-${scopeId}-`);
      if (id !== scopeId && !byIssue) continue;
      const scope = plan?.metadata?.swarm?.file_scope;
      if (!Array.isArray(scope) || !scope.every((g) => typeof g === "string")) return null;
      return { planId: id, fileScope: scope as string[] };
    } catch {
      // An unreadable brief cannot match; keep looking.
    }
  }
  return null;
}

export interface AgyAdmitStoryDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly out?: (text: string) => void;
  readonly err?: (text: string) => void;
}

export function agyAdmitStoryMain(
  argv: string[] = process.argv.slice(2),
  deps: AgyAdmitStoryDeps = {},
): number {
  const out = deps.out ?? ((t: string) => process.stdout.write(t));
  const err = deps.err ?? ((t: string) => process.stderr.write(t));
  const env = deps.env ?? process.env;
  const args = parseArgs(argv, deps.cwd ?? process.cwd());
  if (args.help) {
    out(AGY_ADMIT_STORY_HELP);
    return 0;
  }
  if (args.error !== undefined) {
    err(`agy:admit-story: ${args.error}\n`);
    return 2;
  }
  const projectRoot = resolve(args.projectRoot);
  if (readAgyHelperRootIdentity(projectRoot) !== null) {
    err("agy:admit-story: refused: a helper worktree never admits stories.\n");
    return 1;
  }
  const parentId = env.ANTIGRAVITY_CONVERSATION_ID?.trim() ?? "";
  if (parentId.length === 0) {
    err("agy:admit-story: refused: ANTIGRAVITY_CONVERSATION_ID is not set (not an agy session).\n");
    return 1;
  }
  const commonDir = gitCommonDir(projectRoot, defaultGitRunner);
  if (commonDir === null) {
    err("agy:admit-story: refused: not a git checkout.\n");
    return 1;
  }
  if (args.list) {
    for (const a of listAgyHelperAdmissions(commonDir, parentId)) {
      const state = a.revoked
        ? "revoked"
        : a.claimedBy === null
          ? "unclaimed"
          : `claimed by ${a.claimedBy}`;
      out(`${a.storyId}\t${a.branch}\t${state}\n`);
    }
    return 0;
  }
  if (args.scopeId === null) {
    err("agy:admit-story: --scope-id is required.\n");
    return 2;
  }
  if (args.revoke) {
    const brief = readActiveStory(projectRoot, args.scopeId);
    const storyId = brief?.planId ?? args.scopeId;
    const revoked = revokeAgyHelperStory({ commonDir, parentId, storyId });
    if (!revoked.ok) {
      err(`agy:admit-story: refused: ${revoked.reason}.\n`);
      return 1;
    }
    out(`revoked ${storyId}\n`);
    return 0;
  }
  if (args.branch === null) {
    err("agy:admit-story: --branch is required.\n");
    return 2;
  }
  const brief = readActiveStory(projectRoot, args.scopeId);
  if (brief === null) {
    err("agy:admit-story: refused: no active xBRIEF with a swarm.file_scope matches --scope-id.\n");
    return 1;
  }
  const admitted = admitAgyHelperStory({
    commonDir,
    parentId,
    storyId: brief.planId,
    branch: args.branch,
    fileScope: brief.fileScope,
  });
  if (!admitted.ok) {
    err(`agy:admit-story: refused: ${admitted.reason}.\n`);
    return 1;
  }
  out(
    `${admitted.alreadyAdmitted ? "already admitted" : "admitted"} ${brief.planId} (${args.branch})\n`,
  );
  return 0;
}
