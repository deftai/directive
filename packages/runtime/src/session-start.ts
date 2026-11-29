#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CEREMONY_DEPTHS,
  type CeremonyDepth,
  type CeremonyDialInputs,
  normalizeCeremonyModelTier,
  normalizeCeremonyProjectShape,
  normalizeCeremonyTaskSize,
  selectCeremonyDepth,
} from "@deftai/directive-core/policy";
import {
  COLD_CEREMONY_TIER,
  PRIMARY_CLAIM_EXCEPTIONS,
  type PrimaryClaimException,
  parseDeferrals,
  parseSessionPostureToken,
  publishApplyingHostFromCanonicalSessionId,
  READ_ONLY_POSTURE,
  REARM_CEREMONY_TIER,
  REQUIREMENTS_POSTURE,
  resolveProductionHostEffortDescriptor,
  resolveSessionVerbose,
  ritualStatePath,
  runSessionStart,
  SESSION_CEREMONY_TIERS,
  type SessionCeremonyTier,
  type SessionPosture,
  selectSessionStartHumanLines,
} from "@deftai/directive-core/session";

export interface ParsedSessionStartArgs {
  projectRoot: string;
  deferValues: string[];
  /** #4919: defer finalize-owed session gate with a recorded reason. */
  deferOwedReason: string | null;
  emitJson: boolean;
  noHistory: boolean;
  readOnly: boolean;
  /** #2991: opt into optional network (release probe + triage cache hydrate). */
  withNetwork: boolean;
  /** #2992: cold (full) vs rearm (clock/HEAD refresh without fat path). */
  ceremonyTier: SessionCeremonyTier;
  /** #3214: optional dial inputs for ritual-depth selection. */
  ceremonyDialInputs: CeremonyDialInputs;
  /**
   * #3214: force depth for this session only (does not persist policy).
   * Applied as resolve inputs via a one-shot config override in run().
   */
  ceremonyDepthOverride: CeremonyDepth | null;
  /**
   * #3266: host/CLI effort-budget cap fields for bank-the-pass guidance.
   * Merged with DEFT_HOST_EFFORT_BUDGET JSON when present.
   */
  effortBudgetHost: {
    maxTurns?: number;
    maxBudget?: number;
    hardBudget?: boolean;
  };
  /**
   * #3286 / #4966: tip `--compact` retained for argv compatibility; deprecated
   * as whole-stdout volume gate (no-op for human stdout selection). Orientation
   * section formatting may still honor it inside core.
   */
  compact: boolean;
  /**
   * #4966: restore full ceremony human stdout. Quiet success is the default.
   * Also settable via DEFT_SESSION_VERBOSE=1.
   */
  verbose: boolean;
  /** #3433: steal the worktree occupancy lease. */
  steal: boolean;
  confirm: boolean;
  occupant: string | null;
  /**
   * Trusted primary-claim exception from CLI argv (#4266). Closed enum;
   * unknown values fail closed (exit 2).
   */
  primaryClaimException: PrimaryClaimException | null;
  /** #3611: explicit lifecycle owner injected by a host hook bridge. */
  sessionId: string | null;
  /** Trusted --posture argv (#4444). */
  posture: SessionPosture | null;
  error?: string;
}

function parseCeremonyDepth(raw: string): CeremonyDepth | null {
  const value = raw.trim().toLowerCase();
  if ((CEREMONY_DEPTHS as readonly string[]).includes(value)) {
    return value as CeremonyDepth;
  }
  return null;
}

function parseCeremonyTier(raw: string): SessionCeremonyTier | null {
  const value = raw.trim().toLowerCase();
  if ((SESSION_CEREMONY_TIERS as readonly string[]).includes(value)) {
    return value as SessionCeremonyTier;
  }
  return null;
}

const SESSION_START_USAGE =
  "Usage: deft session:start [--read-only] [--rearm] [--json] [--no-history] [--with-network] " +
  "[--session-id <id>] [--project-root <path>] [--tier <tier>] [--defer <step>] " +
  "[--primary-claim-exception <kind>]\n" +
  "--help / -h prints this usage and exits without writing occupancy, applying-host or ritual state.\n";

const PRIMARY_CLAIM_EXCEPTION_HELP = PRIMARY_CLAIM_EXCEPTIONS.join("|");

function parsePrimaryClaimException(raw: string): PrimaryClaimException | null {
  const value = raw.trim();
  if ((PRIMARY_CLAIM_EXCEPTIONS as readonly string[]).includes(value)) {
    return value as PrimaryClaimException;
  }
  return null;
}

/** Parse session:start CLI args, mirroring scripts/session_start.py. */
export function parseArgs(argv: readonly string[]): ParsedSessionStartArgs {
  const parsed: ParsedSessionStartArgs = {
    projectRoot: ".",
    deferValues: [],
    deferOwedReason: null,
    emitJson: false,
    noHistory: false,
    readOnly: false,
    withNetwork: false,
    ceremonyTier: COLD_CEREMONY_TIER,
    ceremonyDialInputs: {},
    ceremonyDepthOverride: null,
    effortBudgetHost: {},
    compact: false,
    verbose: false,
    steal: false,
    confirm: false,
    occupant: null,
    primaryClaimException: null,
    sessionId: null,
    posture: null,
  };
  const dialInputs: {
    taskSize?: ReturnType<typeof normalizeCeremonyTaskSize>;
    modelTier?: ReturnType<typeof normalizeCeremonyModelTier>;
    projectShape?: ReturnType<typeof normalizeCeremonyProjectShape>;
  } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    }
    if (arg === "--json") {
      parsed.emitJson = true;
    } else if (arg === "--no-history") {
      parsed.noHistory = true;
    } else if (arg === "--read-only") {
      parsed.readOnly = true;
    } else if (arg === "--with-network") {
      parsed.withNetwork = true;
    } else if (arg === "--rearm") {
      // #2992: shortcut for --tier=rearm
      parsed.ceremonyTier = REARM_CEREMONY_TIER;
    } else if (arg === "--tier") {
      const value = argv[i + 1];
      if (value === undefined) {
        return { ...parsed, error: "argument --tier: expected one argument (cold|rearm)" };
      }
      const tier = parseCeremonyTier(value);
      if (tier === null) {
        return {
          ...parsed,
          error: `argument --tier: expected cold|rearm, got ${JSON.stringify(value)}`,
        };
      }
      parsed.ceremonyTier = tier;
      i += 1;
    } else if (arg?.startsWith("--tier=")) {
      const value = arg.slice("--tier=".length);
      const tier = parseCeremonyTier(value);
      if (tier === null) {
        return {
          ...parsed,
          error: `argument --tier: expected cold|rearm, got ${JSON.stringify(value)}`,
        };
      }
      parsed.ceremonyTier = tier;
    } else if (arg === "--project-root") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ...parsed, error: "argument --project-root: expected one argument" };
      }
      parsed.projectRoot = value;
      i += 1;
    } else if (arg?.startsWith("--project-root=")) {
      const value = arg.slice("--project-root=".length);
      if (value.length === 0 || value.startsWith("--")) {
        return { ...parsed, error: "argument --project-root: expected one argument" };
      }
      parsed.projectRoot = value;
    } else if (arg === "--defer") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ...parsed, error: "argument --defer: expected one argument" };
      }
      parsed.deferValues.push(value);
      i += 1;
    } else if (arg?.startsWith("--defer=")) {
      const value = arg.slice("--defer=".length);
      if (value.length === 0 || value.startsWith("--")) {
        return { ...parsed, error: "argument --defer: expected one argument" };
      }
      parsed.deferValues.push(value);
    } else if (arg === "--defer-owed") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ...parsed, error: "argument --defer-owed: expected one argument" };
      }
      parsed.deferOwedReason = value;
      i += 1;
    } else if (arg?.startsWith("--defer-owed=")) {
      const value = arg.slice("--defer-owed=".length);
      if (value.length === 0 || value.startsWith("--")) {
        return { ...parsed, error: "argument --defer-owed: expected one argument" };
      }
      parsed.deferOwedReason = value;
    } else if (arg === "--task-size" || arg === "--ceremony-task-size") {
      const value = argv[i + 1];
      if (value === undefined) {
        return { ...parsed, error: `argument ${arg}: expected one argument (S|M|L|XL)` };
      }
      const size = normalizeCeremonyTaskSize(value);
      if (size === null) {
        return {
          ...parsed,
          error: `argument ${arg}: expected S|M|L|XL (or small|medium|large), got ${JSON.stringify(value)}`,
        };
      }
      dialInputs.taskSize = size;
      i += 1;
    } else if (arg?.startsWith("--task-size=") || arg?.startsWith("--ceremony-task-size=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      const size = normalizeCeremonyTaskSize(value);
      if (size === null) {
        return {
          ...parsed,
          error: `argument --task-size: expected S|M|L|XL, got ${JSON.stringify(value)}`,
        };
      }
      dialInputs.taskSize = size;
    } else if (arg === "--model-tier" || arg === "--ceremony-model-tier") {
      const value = argv[i + 1];
      if (value === undefined) {
        return {
          ...parsed,
          error: `argument ${arg}: expected one argument (frontier|mid|low)`,
        };
      }
      const tier = normalizeCeremonyModelTier(value);
      if (tier === null) {
        return {
          ...parsed,
          error: `argument ${arg}: expected frontier|mid|low, got ${JSON.stringify(value)}`,
        };
      }
      dialInputs.modelTier = tier;
      i += 1;
    } else if (arg?.startsWith("--model-tier=") || arg?.startsWith("--ceremony-model-tier=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      const tier = normalizeCeremonyModelTier(value);
      if (tier === null) {
        return {
          ...parsed,
          error: `argument --model-tier: expected frontier|mid|low, got ${JSON.stringify(value)}`,
        };
      }
      dialInputs.modelTier = tier;
    } else if (arg === "--project-shape" || arg === "--ceremony-project-shape") {
      const value = argv[i + 1];
      if (value === undefined) {
        return {
          ...parsed,
          error: `argument ${arg}: expected one argument (project|non-project)`,
        };
      }
      const shape = normalizeCeremonyProjectShape(value);
      if (shape === null) {
        return {
          ...parsed,
          error: `argument ${arg}: expected project|non-project, got ${JSON.stringify(value)}`,
        };
      }
      dialInputs.projectShape = shape;
      i += 1;
    } else if (
      arg?.startsWith("--project-shape=") ||
      arg?.startsWith("--ceremony-project-shape=")
    ) {
      const value = arg.slice(arg.indexOf("=") + 1);
      const shape = normalizeCeremonyProjectShape(value);
      if (shape === null) {
        return {
          ...parsed,
          error: `argument --project-shape: expected project|non-project, got ${JSON.stringify(value)}`,
        };
      }
      dialInputs.projectShape = shape;
    } else if (arg === "--ceremony-depth") {
      const value = argv[i + 1];
      if (value === undefined) {
        return {
          ...parsed,
          error:
            "argument --ceremony-depth: expected one argument (minimal|rapid|standard|elevated)",
        };
      }
      const depth = parseCeremonyDepth(value);
      if (depth === null) {
        return {
          ...parsed,
          error: `argument --ceremony-depth: expected minimal|rapid|standard|elevated, got ${JSON.stringify(value)}`,
        };
      }
      parsed.ceremonyDepthOverride = depth;
      i += 1;
    } else if (arg?.startsWith("--ceremony-depth=")) {
      const value = arg.slice("--ceremony-depth=".length);
      const depth = parseCeremonyDepth(value);
      if (depth === null) {
        return {
          ...parsed,
          error: `argument --ceremony-depth: expected minimal|rapid|standard|elevated, got ${JSON.stringify(value)}`,
        };
      }
      parsed.ceremonyDepthOverride = depth;
    } else if (arg === "--max-turns") {
      // #3266: harness hard turn budget for bank-the-pass guidance
      const value = argv[i + 1];
      if (value === undefined) {
        return { ...parsed, error: "argument --max-turns: expected one argument" };
      }
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        return {
          ...parsed,
          error: `argument --max-turns: expected non-negative number, got ${JSON.stringify(value)}`,
        };
      }
      parsed.effortBudgetHost.maxTurns = n;
      i += 1;
    } else if (arg?.startsWith("--max-turns=")) {
      const value = arg.slice("--max-turns=".length);
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        return {
          ...parsed,
          error: `argument --max-turns: expected non-negative number, got ${JSON.stringify(value)}`,
        };
      }
      parsed.effortBudgetHost.maxTurns = n;
    } else if (arg === "--max-budget") {
      const value = argv[i + 1];
      if (value === undefined) {
        return { ...parsed, error: "argument --max-budget: expected one argument" };
      }
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        return {
          ...parsed,
          error: `argument --max-budget: expected non-negative number, got ${JSON.stringify(value)}`,
        };
      }
      parsed.effortBudgetHost.maxBudget = n;
      i += 1;
    } else if (arg?.startsWith("--max-budget=")) {
      const value = arg.slice("--max-budget=".length);
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        return {
          ...parsed,
          error: `argument --max-budget: expected non-negative number, got ${JSON.stringify(value)}`,
        };
      }
      parsed.effortBudgetHost.maxBudget = n;
    } else if (arg === "--hard-budget") {
      parsed.effortBudgetHost.hardBudget = true;
    } else if (arg === "--compact") {
      // #3286 / #4966: deprecated as whole-stdout volume gate (parsed; no-op for
      // human stdout selection). Prefer --verbose / DEFT_SESSION_VERBOSE.
      parsed.compact = true;
    } else if (arg === "--verbose") {
      // #4966: restore full ceremony dump (quiet success is the default).
      parsed.verbose = true;
    } else if (arg === "--steal") {
      parsed.steal = true;
    } else if (arg === "--primary-claim-exception") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return {
          ...parsed,
          error: `argument --primary-claim-exception: expected one argument (${PRIMARY_CLAIM_EXCEPTION_HELP})`,
        };
      }
      const exception = parsePrimaryClaimException(value);
      if (exception === null) {
        return {
          ...parsed,
          error: `argument --primary-claim-exception: expected ${PRIMARY_CLAIM_EXCEPTION_HELP}, got ${JSON.stringify(value)}`,
        };
      }
      parsed.primaryClaimException = exception;
      i += 1;
    } else if (arg?.startsWith("--primary-claim-exception=")) {
      const value = arg.slice("--primary-claim-exception=".length);
      if (value.length === 0 || value.startsWith("--")) {
        return {
          ...parsed,
          error: `argument --primary-claim-exception: expected one argument (${PRIMARY_CLAIM_EXCEPTION_HELP})`,
        };
      }
      const exception = parsePrimaryClaimException(value);
      if (exception === null) {
        return {
          ...parsed,
          error: `argument --primary-claim-exception: expected ${PRIMARY_CLAIM_EXCEPTION_HELP}, got ${JSON.stringify(value)}`,
        };
      }
      parsed.primaryClaimException = exception;
    } else if (arg === "--confirm") {
      parsed.confirm = true;
    } else if (arg === "--session-id") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ...parsed, error: "argument --session-id: expected one argument" };
      }
      const sessionId = value.trim();
      if (sessionId.length === 0 || sessionId.startsWith("--")) {
        return { ...parsed, error: "argument --session-id: expected a non-empty value" };
      }
      parsed.sessionId = sessionId;
      i += 1;
    } else if (arg?.startsWith("--session-id=")) {
      const sessionId = arg.slice("--session-id=".length).trim();
      if (sessionId.length === 0 || sessionId.startsWith("--")) {
        return { ...parsed, error: "argument --session-id: expected a non-empty value" };
      }
      parsed.sessionId = sessionId;
    } else if (arg === "--occupant") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ...parsed, error: "argument --occupant: expected one argument" };
      }
      parsed.occupant = value;
      i += 1;
    } else if (arg?.startsWith("--occupant=")) {
      const value = arg.slice("--occupant=".length);
      if (value.length === 0 || value.startsWith("--")) {
        return { ...parsed, error: "argument --occupant: expected one argument" };
      }
      parsed.occupant = value;
    } else if (arg === "--posture") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return {
          ...parsed,
          error: "argument --posture: expected one argument (read-only|mutation|requirements)",
        };
      }
      const parsedPosture = parseSessionPostureToken(value);
      if (parsedPosture.error !== null) {
        return { ...parsed, error: parsedPosture.error };
      }
      if (parsedPosture.token === "assist") {
        return {
          ...parsed,
          error:
            "argument --posture=docs|assist is scratch-only; set DEFT_SESSION_POSTURE=assist. Tracked docs use --posture=requirements",
        };
      }
      if (parsedPosture.token === null) {
        return {
          ...parsed,
          error: "argument --posture: expected one argument (read-only|mutation|requirements)",
        };
      }
      parsed.posture = parsedPosture.token;
      i += 1;
    } else if (arg?.startsWith("--posture=")) {
      const value = arg.slice("--posture=".length);
      const parsedPosture = parseSessionPostureToken(value);
      if (parsedPosture.error !== null) {
        return { ...parsed, error: parsedPosture.error };
      }
      if (parsedPosture.token === "assist") {
        return {
          ...parsed,
          error:
            "argument --posture=docs|assist is scratch-only; set DEFT_SESSION_POSTURE=assist. Tracked docs use --posture=requirements",
        };
      }
      if (parsedPosture.token === null) {
        return {
          ...parsed,
          error: "argument --posture: expected one argument (read-only|mutation|requirements)",
        };
      }
      parsed.posture = parsedPosture.token;
    } else {
      return { ...parsed, error: `unrecognized argument: ${arg}` };
    }
  }
  parsed.ceremonyDialInputs = {
    taskSize: dialInputs.taskSize ?? null,
    modelTier: dialInputs.modelTier ?? null,
    projectShape: dialInputs.projectShape ?? null,
  };
  return parsed;
}

/** Native session:start handler (#2032 — replaces framework-commands Python bridge). */
export function run(argv: readonly string[]): number {
  // #7579: sole --help / -h prints usage and exits before any occupancy,
  // applying-host or ritual write.
  const helpArgs = argv.filter((token) => token !== "--");
  if (helpArgs.length === 1 && (helpArgs[0] === "--help" || helpArgs[0] === "-h")) {
    process.stdout.write(SESSION_START_USAGE);
    return 0;
  }
  const args = parseArgs(argv);
  if (args.error !== undefined) {
    process.stderr.write(`session_start: ${args.error}\n`);
    return 2;
  }

  const projectRoot = resolve(args.projectRoot);
  const { deferrals, errors } = parseDeferrals(args.deferValues);
  if (errors.length > 0) {
    for (const error of errors) {
      process.stderr.write(`${error}\n`);
    }
    return 2;
  }

  const capturedStdout: string[] = [];
  const prevWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    capturedStdout.push(String(chunk));
    const cb = typeof encoding === "function" ? encoding : callback;
    if (typeof cb === "function") {
      cb();
    }
    return true;
  }) as typeof process.stdout.write;

  // #3266: production host adapter — native harness env + DEFT_HOST_EFFORT_BUDGET + CLI flags.
  const hostDescriptor: Record<string, unknown> = {
    ...resolveProductionHostEffortDescriptor(process.env),
  };
  if (args.effortBudgetHost.maxTurns !== undefined) {
    hostDescriptor.maxTurns = args.effortBudgetHost.maxTurns;
  }
  if (args.effortBudgetHost.maxBudget !== undefined) {
    hostDescriptor.maxBudget = args.effortBudgetHost.maxBudget;
  }
  if (args.effortBudgetHost.hardBudget === true) {
    hostDescriptor.hardBudget = true;
  }

  let result: ReturnType<typeof runSessionStart>;
  try {
    // #3214: --ceremony-depth forces this session only (not persisted to policy).
    result = runSessionStart(projectRoot, {
      deferrals,
      writeHistory: !args.noHistory,
      posture: args.readOnly ? READ_ONLY_POSTURE : (args.posture ?? undefined),
      allowOptionalNetwork: args.withNetwork ? true : undefined,
      ceremonyTier: args.ceremonyTier,
      ceremonyDialInputs: args.ceremonyDialInputs,
      effortBudgetSeams: { hostDescriptor, environ: process.env },
      // #3286 / #4966: --compact retained for orientation formatting; not volume.
      compact: args.compact ? true : undefined,
      // #4966: --verbose / DEFT_SESSION_VERBOSE restores ceremony dump.
      verbose: args.verbose ? true : undefined,
      steal: args.steal ? true : undefined,
      confirm: args.confirm ? true : undefined,
      occupant: args.occupant ?? undefined,
      primaryClaimException: args.primaryClaimException ?? undefined,
      sessionId: args.sessionId ?? undefined,
      invocation: { verb: "session:start", args: [...argv] },
      deferOwedReason: args.deferOwedReason,
      ...(args.ceremonyDepthOverride !== null
        ? {
            ceremonyDial: selectCeremonyDepth({
              config: { enabled: true, override: args.ceremonyDepthOverride },
              inputs: args.ceremonyDialInputs,
            }),
            ceremonyDialStartTierProvenance: "external-pin" as const,
          }
        : {}),
    });
  } finally {
    process.stdout.write = prevWrite;
  }

  const lines = [...result.lines];
  const stray = capturedStdout.join("").trim();
  if (stray) {
    lines.push(stray);
  }

  // #5676 / #6101: read-only may bootstrap the applying-host record; mutation/rearm
  // republishes as reinforcement after a successful ceremony. Skip opt-out /
  // kill-switch disabled results so .no-deft-directive stays write-free.
  // Helper owns the live-occupant skip; CLI surfaces published / deferred / failed
  // (deferred distinct from non-canonical null) without claiming conflict recovery.
  const disabled =
    typeof result.payload === "object" &&
    result.payload !== null &&
    (result.payload as { disabled?: unknown }).disabled === true;
  type ApplyingHostPublishReport =
    | { readonly status: "published"; readonly applyingHostSessionId: string }
    | {
        readonly status: "deferred";
        readonly reason: "live-foreign-occupant";
        readonly liveSessionId: string;
        readonly attemptedSessionId: string;
      }
    | { readonly status: "failed"; readonly message: string }
    | { readonly status: "non-canonical" }
    | { readonly status: "skipped" };
  let applyingHostPublish: ApplyingHostPublishReport = { status: "skipped" };
  if (result.code === 0 && !disabled) {
    const owner =
      args.sessionId?.trim() ||
      (typeof result.payload.occupancy === "object" &&
      result.payload.occupancy !== null &&
      typeof (result.payload.occupancy as { session_id?: unknown }).session_id === "string"
        ? String((result.payload.occupancy as { session_id: string }).session_id)
        : "") ||
      process.env.DEFT_SESSION_ID?.trim() ||
      "";
    if (owner.length > 0) {
      try {
        const transport = process.env.GROK_HOOK_EVENT?.trim() ? "grok-hook-event" : "native";
        const published = publishApplyingHostFromCanonicalSessionId(projectRoot, owner, {
          transport: owner.startsWith("host:cursor:") ? "native" : transport,
        });
        if (published === null) {
          applyingHostPublish = { status: "non-canonical" };
        } else if (published.status === "published") {
          applyingHostPublish = {
            status: "published",
            applyingHostSessionId: published.record.applyingHostSessionId,
          };
        } else {
          applyingHostPublish = {
            status: "deferred",
            reason: published.reason,
            liveSessionId: published.liveSessionId,
            attemptedSessionId: published.attemptedSessionId,
          };
        }
      } catch (err) {
        applyingHostPublish = {
          status: "failed",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  const payloadWithPublish =
    applyingHostPublish.status === "skipped"
      ? result.payload
      : { ...result.payload, applyingHostPublish };

  if (args.emitJson) {
    const sorted = Object.keys(payloadWithPublish)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = payloadWithPublish[key];
        return acc;
      }, {});
    process.stdout.write(`${JSON.stringify(sorted)}\n`);
    return result.code;
  }

  // #4966: one final human-output selection point (core lines + stray + trailer).
  const trailer: string[] = [];
  if (result.code === 0) {
    const posture = result.payload.posture;
    if (posture === READ_ONLY_POSTURE || posture === REQUIREMENTS_POSTURE) {
      trailer.push(`[deft] ${String(result.payload.message)}`);
    } else {
      trailer.push(
        `[deft] session ritual recorded at ${ritualStatePath(projectRoot)} (diagnostic-only; not posture authority)`,
      );
    }
    if (applyingHostPublish.status === "deferred") {
      trailer.push(
        `[deft] applying-host publish deferred: live occupant ${applyingHostPublish.liveSessionId} ` +
          `still holds this worktree (attempted ${applyingHostPublish.attemptedSessionId}); ` +
          "not a conflict recovery — that owner must release/end or wait for lease TTL.",
      );
    } else if (applyingHostPublish.status === "failed") {
      trailer.push(`[deft] applying-host publish failed: ${applyingHostPublish.message}`);
    }
  }

  const verbose = resolveSessionVerbose({
    verbose: args.verbose ? true : undefined,
    env: process.env,
  });
  const humanLines = selectSessionStartHumanLines({
    code: result.code,
    payload: payloadWithPublish as Record<string, unknown>,
    lines: [...lines, ...trailer],
    verbose,
    env: process.env,
  });

  const sink = result.code === 0 ? process.stdout : process.stderr;
  for (const line of humanLines) {
    sink.write(`${line}\n`);
  }
  return result.code;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(run(process.argv.slice(2)));
}
