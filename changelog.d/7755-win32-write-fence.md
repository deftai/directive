section: Fixed

- Narrow Windows write-fence path membership (`loadStoryWriteFenceFromMergeBase`) and `memoizeGitRunner` to a fence-only no-link verifier (`win32-fence-identity.ts`), refusing junctions/symlinks, dangling links, ambiguous case, and non-`ENOENT` errors fail-closed while preserving matching-spelling junction checkouts (`#7755`).
