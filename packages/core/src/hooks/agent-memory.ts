/**
 * Agent-memory folder identification for the outside-every-checkout class (#6413).
 *
 * Admits a Write/Edit target into the #6376 outside-every-checkout class when:
 * 1. An active human-origin `agent-memory` grant for the hook call's host family
 *    exists in the payload repository's main worktree authz store.
 * 2. The target lies strictly inside a folder matching the closed host-layout
 *    table (`claude`: `<home>/.claude/projects/<one component>/memory`) with
 *    every component from `<home>` down through `memory` existing as a real
 *    directory (no symlink, junction, or reparse point).
 * 3. Both the typed path and the physical destination stay strictly inside that
 *    same memory folder, and both file names end in `.md`.
 * 4. Both paths pass #6376 class rules 3, 4, and 5, with the item-5 name
 *    exception (`deft`/`directive` skips the memory folder's own path and reads
 *    every component below it). Class rule 2 (configuration area) is the one
 *    rule this location replaces.
 *
 * #6138 alignment: items 1 to 5 are the identification rule for the
 * "host agent memory directory" entry of the `host-owned` class in #6138.
 * Bound lean: #6413 comment 7207814406 (synthesis 7207885368).
 */

import type { Stats } from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import {
  type AgentMemoryHostFamily,
  parseAgentMemoryHostFamily,
} from "../policy/agent-memory-grant.js";

/** Decision code carried by an allow admitted via an `agent-memory` grant (#6413 item 6). */
export const OUTSIDE_EVERY_CHECKOUT_AGENT_MEMORY_READY_CODE =
  "write-outside-every-checkout-agent-memory-ready" as const;

export interface AgentMemoryHomeAnchor {
  readonly forms: readonly string[];
}

export interface AgentMemoryFolderMatch {
  readonly host: AgentMemoryHostFamily;
  readonly folderTyped: string;
  readonly folderPhysical: string;
  /** Number of path components in `folderTyped` (for item-5 `deft`/`directive` prefix skip). */
  readonly folderDepthTyped: number;
  /** Number of path components in `folderPhysical` (for item-5 `deft`/`directive` prefix skip). */
  readonly folderDepthPhysical: number;
}

export interface AgentMemoryMatchSeams {
  readonly platform: NodeJS.Platform;
  readonly lstat: (path: string) => Stats;
  readonly realpath: (path: string) => string;
  readonly pathInside: (
    child: string,
    parent: string,
    platform: NodeJS.Platform,
    compare: "exact" | "exclusion",
  ) => string[] | null;
  readonly componentCount: (path: string) => number;
  readonly doubtfulComponent: (part: string) => string | null;
}

function joinForPlatform(platform: NodeJS.Platform, base: string, segment: string): string {
  return platform === "win32" ? win32.join(base, segment) : posix.join(base, segment);
}

function basenameForPlatform(platform: NodeJS.Platform, targetPath: string): string {
  return platform === "win32" ? win32.basename(targetPath) : posix.basename(targetPath);
}

function dirnameForPlatform(platform: NodeJS.Platform, targetPath: string): string {
  return platform === "win32" ? win32.dirname(targetPath) : posix.dirname(targetPath);
}

function sameExactPath(
  a: string,
  b: string,
  platform: NodeJS.Platform,
  pathInside: AgentMemoryMatchSeams["pathInside"],
): boolean {
  const rest = pathInside(a, b, platform, "exact");
  return rest !== null && rest.length === 0;
}

/**
 * Verify that `dirPath` exists and is a real directory — never a symbolic link,
 * junction, or other reparse point — and return its native physical path.
 */
function verifyRealDirectory(
  dirPath: string,
  expectedPhysical: string | null,
  seams: AgentMemoryMatchSeams,
): string | null {
  try {
    const st = seams.lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    const physical = seams.realpath(dirPath);
    if (expectedPhysical !== null) {
      if (!sameExactPath(physical, expectedPhysical, seams.platform, seams.pathInside)) {
        return null;
      }
    }
    return physical;
  } catch {
    return null;
  }
}

/**
 * Closed host-layout matcher (#6413 item 3).
 *
 * Currently contains one row: `claude`:
 *   `<home>/.claude/projects/<one component>/memory`
 *
 * Every component from `<home>` down to and including `memory` must exist and
 * be a real directory (no symlink, junction, or other reparse point).
 * The target `typed` must lie strictly inside that `memory` folder.
 */
export function matchAgentMemoryFolder(
  typed: string,
  hostFamily: string,
  homes: readonly AgentMemoryHomeAnchor[],
  seams: AgentMemoryMatchSeams,
): AgentMemoryFolderMatch | null {
  const host = parseAgentMemoryHostFamily(hostFamily);
  if (host === null) return null;

  if (host === "claude") {
    for (const home of homes) {
      for (const homeForm of home.forms) {
        const rest = seams.pathInside(typed, homeForm, seams.platform, "exact");
        // Strictly inside `<home>/.claude/projects/<one component>/memory`:
        // rest[0] === ".claude", rest[1] === "projects", rest[2] === <one component>,
        // rest[3] === "memory", and at least one component below `memory`.
        if (rest === null || rest.length < 5) continue;
        if (rest[0] !== ".claude" || rest[1] !== "projects" || rest[3] !== "memory") continue;
        const projectComponent = rest[2] ?? "";
        if (
          projectComponent.length === 0 ||
          projectComponent === "." ||
          projectComponent === ".." ||
          seams.doubtfulComponent(projectComponent) !== null
        ) {
          continue;
        }
        // Verify <home> itself and every component down through `memory` is a
        // real directory with no symlink, junction, or reparse point.
        const homePhysical = verifyRealDirectory(homeForm, null, seams);
        if (homePhysical === null) continue;
        let curTyped = homeForm;
        let curPhysical = homePhysical;
        const layoutSteps = [".claude", "projects", projectComponent, "memory"] as const;
        let allReal = true;
        for (const step of layoutSteps) {
          const nextTyped = joinForPlatform(seams.platform, curTyped, step);
          const expectedPhysical = joinForPlatform(seams.platform, curPhysical, step);
          const nextPhysical = verifyRealDirectory(nextTyped, expectedPhysical, seams);
          if (nextPhysical === null) {
            allReal = false;
            break;
          }
          curTyped = nextTyped;
          curPhysical = nextPhysical;
        }
        if (!allReal) continue;
        return {
          host,
          folderTyped: curTyped,
          folderPhysical: curPhysical,
          folderDepthTyped: seams.componentCount(curTyped),
          folderDepthPhysical: seams.componentCount(curPhysical),
        };
      }
    }
  }

  return null;
}

/** True iff both the typed file name and the physical file name end in `.md`. */
export function hasMarkdownLeafNames(
  typedPath: string,
  physicalPath: string,
  platform: NodeJS.Platform,
): boolean {
  const typedLeaf = basenameForPlatform(platform, typedPath);
  const physicalLeaf = basenameForPlatform(platform, physicalPath);
  return typedLeaf.endsWith(".md") && physicalLeaf.endsWith(".md");
}

export { basename, dirname, dirnameForPlatform, join };
