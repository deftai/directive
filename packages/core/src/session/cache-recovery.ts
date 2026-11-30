import { formatFrameworkCommand } from "../render/framework-commands.js";

const CACHE_FETCH_SOURCE = "github-issue";

/**
 * Format a consumer-runnable `deft cache fetch-all` recovery command (#2574).
 *
 * Uses the space-separated CLI surface (not the colon task alias) and always
 * includes required `--source` / `--repo` flags so following the hint literally
 * reaches the handler instead of `unknown verb 'cache:fetch-all'`.
 */
export function formatCacheFetchAllRecoveryCommand(
  repo: string | null,
  options: { force?: boolean } = {},
): string {
  const repoSlug = repo ?? "OWNER/NAME";
  const args = ["cache", "fetch-all", "--source", CACHE_FETCH_SOURCE, "--repo", repoSlug];
  if (options.force) {
    args.push("--force");
  }
  return formatFrameworkCommand(args);
}

/**
 * Branch-aware recovery hint (#1953 Option 3, #2574 argv fix).
 * Plain fetch-all refreshes both age-stale (past the gate's max-age) and drifted
 * entries while skipping fresh ones; --force would rewrite everything (#7556).
 * `windowDiffers` keeps --force when the gate ran with an explicit max-age that
 * fetch-all cannot see (it reads only the env override), so the gate can clear.
 */
export function recoveryHintForStaleFailure(
  _causes: Readonly<{ ageStale: boolean; driftDetected: boolean }>,
  repo: string | null = null,
  options: { windowDiffers?: boolean } = {},
): string {
  const command = formatCacheFetchAllRecoveryCommand(repo, { force: options.windowDiffers });
  return `  Recovery: run \`${command}\` to refresh and reconcile upstream state.`;
}
