#!/usr/bin/env node
/**
 * `deft spawn-seat:mint` (#7411): the Grok Build parent runs this before a native
 * `spawn_subagent` critic or review-monitor spawn. It freezes the top-level
 * envelope, prints the exact prompt to pass and writes a short-lived seat record
 * the PreToolUse hook matches on `cwd`, exact prompt, call id and session identity.
 * No ritual gate: the seat only admits a process-only (no-write) child.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mintSpawnSeat, SPAWN_SEAT_KINDS } from "@deftai/directive-core/session";

export const SPAWN_SEAT_MINT_HELP = `spawn-seat:mint — mint a native spawn seat for Grok Build (#7411)

Usage:
  deft spawn-seat:mint -- --kind critic|review-monitor --dest <path> --envelope <path> [--project-root <path>] [--json]

Freezes the envelope under .deft/spawn-seats/<id>/, prints the exact prompt, and
records a short-lived seat. Pass the printed prompt UNCHANGED as spawn_subagent
\`prompt\`, with \`cwd\` set to the dest; do not set process_only.

Exit codes:
  0  Seat minted
  1  Refused (dest, occupancy, envelope or identity)
  2  Config / usage error
`;

export interface SpawnSeatMintArgs {
  kind: string | null;
  dest: string | null;
  envelope: string | null;
  projectRoot: string | null;
  emitJson: boolean;
  help: boolean;
  error?: string;
}

export function parseSpawnSeatMintArgs(argv: readonly string[]): SpawnSeatMintArgs {
  const acc: SpawnSeatMintArgs = {
    kind: null,
    dest: null,
    envelope: null,
    projectRoot: null,
    emitJson: false,
    help: false,
  };
  const valued: Record<string, "kind" | "dest" | "envelope" | "projectRoot"> = {
    "--kind": "kind",
    "--dest": "dest",
    "--envelope": "envelope",
    "--project-root": "projectRoot",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined || arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      acc.help = true;
      continue;
    }
    if (arg === "--json") {
      acc.emitJson = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = valued[flag];
    if (key === undefined) return { ...acc, error: `unrecognized argument: ${arg}` };
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value.length === 0) {
      return { ...acc, error: `${flag} needs a value` };
    }
    acc[key] = value;
  }
  return acc;
}

export function run(argv: readonly string[], cwd: string = process.cwd()): number {
  const args = parseSpawnSeatMintArgs(argv);
  if (args.help) {
    process.stdout.write(SPAWN_SEAT_MINT_HELP);
    return 0;
  }
  if (args.error !== undefined) {
    process.stderr.write(`spawn-seat:mint: ${args.error}\n`);
    return 2;
  }
  if (args.kind === null || args.dest === null || args.envelope === null) {
    process.stderr.write(
      `spawn-seat:mint: --kind (${SPAWN_SEAT_KINDS.join("|")}), --dest and --envelope are required\n`,
    );
    return 2;
  }
  const projectRoot = resolve(cwd, args.projectRoot ?? ".");
  const result = mintSpawnSeat({
    projectRoot,
    kind: args.kind,
    dest: resolve(projectRoot, args.dest),
    envelopePath: resolve(projectRoot, args.envelope),
  });
  if (!result.ok) {
    if (args.emitJson) {
      process.stderr.write(
        `${JSON.stringify({ ok: false, code: result.code, message: result.message })}\n`,
      );
    } else {
      process.stderr.write(`spawn-seat:mint: refused (${result.code}): ${result.message}\n`);
    }
    return result.code === "invalid-kind" ? 2 : 1;
  }
  if (args.emitJson) {
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        seat_id: result.seatId,
        prompt: result.prompt,
        envelope_path: result.envelopePath,
        expires_at: result.expiresAt,
      })}\n`,
    );
  } else {
    process.stdout.write(
      `seat ${result.seatId} minted; expires ${result.expiresAt}.\n` +
        `Pass this prompt UNCHANGED to spawn_subagent with cwd=<dest> (no process_only):\n${result.prompt}\n`,
    );
  }
  return 0;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(run(process.argv.slice(2)));
}
