/**
 * One matching rule for the release-bump lane (#6235 B4).
 *
 * The commit-check admission (staged set, parent = HEAD) and the spend marker
 * (a committed change set, parent = the commit's parent) both call
 * {@link matchReleaseBumpSet}. A change set matches when its parent is the
 * recorded base, its paths are exactly the recorded paths with or without one
 * free changelog entry, and every recorded path's blob and mode equals the
 * record. Pure: no I/O, no throw.
 */

import type { RecordedBumpPath } from "../authz/release-bump-grant.js";
import { isChangelogEntryPath } from "../changelog/entry-path.js";

export type { RecordedBumpPath };

/** One change of a staged set or a committed change set (`git diff --raw -z`). */
export interface BumpChangeEntry {
  readonly path: string;
  /** Change kind letter (`A`, `M`, `D`, ...). */
  readonly kind: string;
  /** Destination-side mode. */
  readonly mode: string;
  /** Destination-side blob id. */
  readonly blob: string;
}

export interface MatchReleaseBumpInput {
  /** Commit the verb ran on (HEAD at the run). */
  readonly baseSha: string;
  /** Parent the change set is applied to: HEAD for a staged set, the commit's parent for a commit. */
  readonly parentSha: string;
  readonly recorded: readonly RecordedBumpPath[];
  readonly entries: readonly BumpChangeEntry[];
}

export type MatchReleaseBumpResult =
  | {
      readonly ok: true;
      /** The one free changelog entry in the set, or null. */
      readonly changelogPath: string | null;
    }
  | { readonly ok: false; readonly reason: string };

const REGULAR_FILE_MODE = "100644";

function refuse(reason: string): MatchReleaseBumpResult {
  return { ok: false, reason };
}

export function matchReleaseBumpSet(input: MatchReleaseBumpInput): MatchReleaseBumpResult {
  if (input.parentSha !== input.baseSha) {
    return refuse(
      `parent ${input.parentSha} is not the recorded base ${input.baseSha} (HEAD moved since the run)`,
    );
  }
  if (input.recorded.length === 0) return refuse("the use record names no written path");
  const byPath = new Map<string, RecordedBumpPath>();
  for (const rec of input.recorded) {
    if (byPath.has(rec.path)) return refuse(`the use record names ${rec.path} twice`);
    byPath.set(rec.path, rec);
  }
  const seen = new Set<string>();
  let freeEntry: string | null = null;
  for (const entry of input.entries) {
    if (seen.has(entry.path)) return refuse(`path ${entry.path} appears twice in the change set`);
    seen.add(entry.path);
    const rec = byPath.get(entry.path);
    if (rec !== undefined) {
      if (entry.kind !== "M") {
        return refuse(`recorded path ${entry.path} has change kind ${entry.kind}, expected M`);
      }
      if (entry.mode !== rec.mode) {
        return refuse(`recorded path ${entry.path} mode ${entry.mode} differs from ${rec.mode}`);
      }
      if (entry.blob !== rec.blob) {
        return refuse(`recorded path ${entry.path} content differs from the recorded blob`);
      }
      continue;
    }
    if (!isChangelogEntryPath(entry.path)) {
      return refuse(`path ${entry.path} is neither a recorded path nor a changelog entry`);
    }
    if (freeEntry !== null) {
      return refuse(`more than one changelog entry (${freeEntry}, ${entry.path})`);
    }
    if ((entry.kind !== "A" && entry.kind !== "M") || entry.mode !== REGULAR_FILE_MODE) {
      return refuse(`changelog entry ${entry.path} must be an added or modified regular file`);
    }
    freeEntry = entry.path;
  }
  for (const rec of input.recorded) {
    if (!seen.has(rec.path)) return refuse(`recorded path ${rec.path} is missing from the set`);
  }
  return { ok: true, changelogPath: freeEntry };
}
