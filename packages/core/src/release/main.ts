import { validateReleaseBaseBranch } from "./base-branch-grammar.js";
import { EXIT_CONFIG_ERROR } from "./constants.js";
import { runFinish } from "./finish.js";
import { formatReleaseHelp, parseReleaseFlags } from "./flags.js";
import { resolveProjectRoot, resolveRepo } from "./paths.js";
import { runPipeline } from "./pipeline.js";
import { validateSkipCiIncident } from "./skip-ci-incident.js";
import type { ReleaseConfig, ReleaseSeams } from "./types.js";
import { validateReleaseChannelVersion } from "./version.js";

export function cmdRelease(args: readonly string[], seams: ReleaseSeams = {}): number {
  const flags = parseReleaseFlags(args);

  if (flags.help) {
    process.stdout.write(formatReleaseHelp());
    return 0;
  }

  if (flags.unknown.length > 0) {
    process.stderr.write(`release: error: unrecognized arguments: ${flags.unknown.join(" ")}\n`);
    return EXIT_CONFIG_ERROR;
  }

  const baseBranchCheck = validateReleaseBaseBranch(flags.baseBranch);
  if (!baseBranchCheck.ok) {
    process.stderr.write(`release: error: ${baseBranchCheck.error}\n`);
    return EXIT_CONFIG_ERROR;
  }

  if (flags.version === null) {
    process.stderr.write("release: error: the following arguments are required: version\n");
    return EXIT_CONFIG_ERROR;
  }

  try {
    // Channel-aware gate (#5852 P3): publishable prereleases reach the non-latest resolver.
    validateReleaseChannelVersion(flags.version);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    return EXIT_CONFIG_ERROR;
  }

  const projectRoot = resolveProjectRoot(flags.projectRoot);
  const repo = resolveRepo(flags.repo, projectRoot, seams);

  const skipCiGate = validateSkipCiIncident(flags.skipCi, flags.allowSkipCiIssue, process.env);
  if (skipCiGate.kind === "invalid") {
    process.stderr.write(`release: error: ${skipCiGate.reason}\n`);
    return EXIT_CONFIG_ERROR;
  }

  // Unpaid-ledger refusal lives solely in runPipeline Step 5 so programmatic
  // callers and cmdRelease share one probe (Greptile P2 / SLizard P1 / #5239).

  const config: ReleaseConfig = {
    version: flags.version,
    repo,
    baseBranch: flags.baseBranch,
    projectRoot,
    dryRun: flags.dryRun,
    skipTag: flags.skipTag,
    skipRelease: flags.skipRelease,
    allowDirty: flags.allowDirty,
    draft: flags.draft,
    skipCi: flags.skipCi,
    skipBuild: flags.skipBuild,
    summary: flags.summary,
    allowVbriefDrift: flags.allowVbriefDrift,
    allowCoverageDebtIssue: flags.allowCoverageDebtIssue,
    allowSkipCiIssue: flags.allowSkipCiIssue,
    allowUnpaidSkipCiIssue: flags.allowUnpaidSkipCiIssue,
    breakGlass: flags.breakGlass,
  };

  // #6296 item 3: the finish step tags the merged release PR's commit.
  if (flags.finish !== null) {
    return runFinish(config, seams);
  }
  return runPipeline(config, seams);
}
