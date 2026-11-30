/**
 * Local Windows native path-identity helpers for `@deftai/directive` CLI (#7354).
 *
 * Mirrors `#7200` `canonicalPathIdentity` / `samePathIdentity` in core without
 * importing `@deftai/directive-core` (the launcher CLI stays core-free).
 */

import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Native path resolver; injectable so tests can force non-ENOENT failures. */
export type CliNativeRealpath = (path: string) => string;

/**
 * Physical identity of `path` via `realpathSync.native` with missing-ancestor
 * walk-up (#7200 / #7354). Expands Windows 8.3 short names, resolves junctions
 * and symlinks, and preserves filesystem casing. Returns null on non-ENOENT /
 * non-ENOTDIR errors (fail closed: no answer never creates equality).
 */
export function canonicalPathIdentity(
  path: string,
  realpathNative: CliNativeRealpath = realpathSync.native,
): string | null {
  const missing: string[] = [];
  let cursor = resolve(path);
  for (;;) {
    try {
      const real = realpathNative(cursor);
      return missing.length === 0 ? real : join(real, ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
      const parent = dirname(cursor);
      if (parent === cursor) return null;
      missing.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

function strictEqual(left: string, right: string): boolean {
  return left === right;
}

/**
 * True when `left` and `right` name the same path. Preserves `sameUnder` on
 * every OS and adds native canonical equality on win32 (8.3 / junction).
 * A null canonical form adds no equality.
 */
export function samePathIdentity(
  left: string,
  right: string,
  sameUnder: (left: string, right: string) => boolean = strictEqual,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (sameUnder(left, right)) return true;
  if (platform !== "win32") return false;
  const a = canonicalPathIdentity(left);
  if (a === null) return false;
  const b = canonicalPathIdentity(right);
  return b !== null && a === b;
}
