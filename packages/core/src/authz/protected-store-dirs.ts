/**
 * Hook-trusted store directories that agents must never write (#7411).
 *
 * One predicate, read by the realpath guard, the shell and zip classifiers and
 * the dispatcher direct-write check, so the spawn-seat store has one definition
 * of "inside the store". The store lives under `.deft/` because `.deft-scratch/`
 * is assist-scratch writable and cannot hold a record the hook trusts.
 */

/** Spawn-seat store, relative to the main worktree root (posix form). */
export const SPAWN_SEAT_STORE_DIR = ".deft/spawn-seats";

function collapseLexical(pathish: string): string {
  const parts: string[] = [];
  const abs = pathish.startsWith("/");
  for (const seg of pathish.split("/")) {
    if (seg.length === 0 || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!abs) parts.push("..");
      continue;
    }
    parts.push(seg);
  }
  const joined = parts.join("/");
  return abs ? `/${joined}` : joined;
}

/**
 * True when a path-like string names `.deft/spawn-seats` or anything under it, at
 * any depth of prefix (absolute, relative, quote-split, Windows separators).
 * Lexical only; callers that need symlink aliases realpath first.
 */
export function pathIsSpawnSeatStoreDir(pathish: string): boolean {
  const p = collapseLexical(pathish.replace(/['"]/g, "").trim().toLowerCase().replace(/\\/g, "/"));
  const dir = SPAWN_SEAT_STORE_DIR;
  if (p === dir || p.startsWith(`${dir}/`)) return true;
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c !== "/" && c !== ":" && c !== "=") continue;
    const rest = p.slice(i + 1);
    if (rest === dir || rest.startsWith(`${dir}/`)) return true;
  }
  return false;
}
