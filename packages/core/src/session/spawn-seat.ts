/**
 * Parent-minted native spawn seats for Grok Build (#7411).
 *
 * Grok's native `spawn_subagent` schema cannot carry `process_only`, so a
 * critic or review-monitor seat started natively was always refused. The parent
 * instead runs `deft spawn-seat:mint`, which freezes the top-level envelope,
 * prints the exact prompt to pass and writes a short-lived seat record. The
 * dispatcher admits a native spawn as process-only only when it matches that
 * record on fields Grok really sends: destination `cwd`, the exact prompt, the
 * per-call id and the canonical Grok session identity.
 *
 * Assumptions: hook JSON and the store are locally forgeable by a cooperating
 * local process; the store sits under `.deft/` (not assist-scratch) and agent
 * writes into it are denied by the shared protected-store predicate. This is
 * accidental-misclassification parity with the flag and launcher-family paths,
 * not authentication.
 * Guarantees: one `claim.json` per seat created exclusively, so one call wins
 * one seat; many unclaimed seats per dest are allowed (no destination-wide
 * exclusivity is claimed); an allow is never cached, every non-expiry check
 * reruns on each handler; the marker travels on the dispatch input, never on
 * the host payload, so it cannot reach `updatedInput`.
 * Non-goals: Claude Code / Cursor / Codex seats, freezing files the envelope
 * refers to, a new spawn class or deny code.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { SPAWN_SEAT_STORE_DIR } from "../authz/protected-store-dirs.js";
import {
  ContainedWriteError,
  ContainedWriteErrorCode,
  containedWrite,
} from "../fs/contained-write.js";
import { resolveHookHostIdentity } from "../hooks/classify/host-session-identity.js";
import { record, toolInputRecord } from "../hooks/classify/payload.js";
import { listChildOccupancyLeases } from "./child-occupancy.js";
import {
  canonicalPathIdentity,
  defaultGitRunner,
  type GitRunner,
  sameWorktreePath,
} from "./git.js";
import { isLinkedWorktreePath, mainWorktreeRoot } from "./main-worktree.js";
import { liveOccupant } from "./occupancy.js";
import {
  readSpawnReservationIncarnation,
  resolveSpawnReservationStoreRoot,
} from "./spawn-occupancy.js";

/**
 * Internal marker name for a seat-admitted native spawn. Carried on
 * `ProcessOnlyCriticSpawnContext.spawnSeatId` and `HookDispatchInput.spawnSeatId`,
 * never on the host payload. Independent of the Grok advertised-schema constant.
 */
export const SPAWN_SEAT_MARKER = "spawn-seat" as const;

/**
 * Lifetime of an unclaimed seat. Owned by the seat verb: it bounds how long a
 * minted prompt may sit between the parent's mint and its spawn call. A claim
 * created inside this window admits that same call after the window (replay),
 * subject to every other check. Not borrowed from any other action's TTL.
 */
export const SPAWN_SEAT_TTL_MS = 10 * 60 * 1000;

/** Largest top-level envelope a seat freezes. */
export const SPAWN_SEAT_ENVELOPE_MAX_BYTES = 256 * 1024;

export const SPAWN_SEAT_KINDS = ["critic", "review-monitor"] as const;
export type SpawnSeatKind = (typeof SPAWN_SEAT_KINDS)[number];

export interface SpawnSeatRecord {
  readonly version: 1;
  readonly seat_id: string;
  readonly kind: SpawnSeatKind;
  /** Canonical dest key (see {@link canonicalSeatDest}). */
  readonly dest: string;
  readonly prompt: string;
  readonly prompt_sha256: string;
  readonly envelope_path: string;
  readonly envelope_sha256: string;
  /** Canonical Grok session identity (`host:grok:v1:...`). */
  readonly host_session_id: string;
  readonly minted_at: string;
  readonly expires_at: string;
}

interface SpawnSeatClaim {
  readonly tool_use_id: string;
  readonly host_session_id: string;
  readonly claimed_at: string;
}

const SEAT_FILE = "seat.json";
const CLAIM_FILE = "claim.json";
const ENVELOPE_FILE = "envelope.md";

/**
 * Declared work fields that make an envelope implement or merge-ready work. Each
 * is anchored to the start of a line (after list or quote marks), so a command
 * name or quoted instruction such as "report when `pr:merge-ready` is CLEAN" is
 * not a declaration.
 */
const FIELD_LEAD = "^[ \\t>*-]*[`*]*";
const ENVELOPE_IMPLEMENT_SIGNALS: readonly RegExp[] = [
  new RegExp(`${FIELD_LEAD}drive[-_]to[\`*]*\\s*[:=]\\s*["'\`]?(merge|implement)`, "im"),
  new RegExp(`${FIELD_LEAD}worker[_-]?role[\`*]*\\s*[:=]\\s*["'\`]?[a-z-]*implement`, "im"),
  new RegExp(
    `${FIELD_LEAD}dispatch[_-]?kind[\`*]*\\s*[:=]\\s*["'\`]?(swarm-cohort|swarm-leaf|solo)\\b`,
    "im",
  ),
];

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Hash of a prompt as the seat compares it: trailing whitespace trimmed. */
export function spawnSeatPromptHash(prompt: string): string {
  return sha256(prompt.trimEnd());
}

/**
 * One canonicaliser for seat dests: physical identity (`realpathSync.native`)
 * then a path key. win32 folds case and separators.
 */
export function canonicalSeatDest(path: string): string {
  const real = canonicalPathIdentity(path) ?? resolve(path);
  const posix = real.replace(/\\/g, "/");
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

/**
 * Seat store root for a dest: the spawn-reservation store, then the main
 * worktree, so mint and hook share one store from any worktree.
 */
export function spawnSeatStoreRoot(
  projectRoot: string,
  destPath: string | null,
  runGit: GitRunner = defaultGitRunner,
): string {
  const store = resolveSpawnReservationStoreRoot(projectRoot, destPath, runGit);
  const main = mainWorktreeRoot(store, runGit) ?? resolve(store);
  return join(main, ...SPAWN_SEAT_STORE_DIR.split("/"));
}

/**
 * Main worktree root read from the `.git` entry, with no git process. The write
 * gate calls this on every direct write, and its git-call budget is a locked
 * invariant (#3736), so it must not spawn git. A linked worktree's `.git` file
 * names `<main>/.git/worktrees/<name>`.
 */
function mainRootWithoutGit(projectRoot: string): string {
  const root = resolve(projectRoot);
  try {
    const gitPath = join(root, ".git");
    if (statSync(gitPath).isDirectory()) return root;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitPath, "utf8"));
    if (match?.[1] !== undefined) {
      return dirname(resolve(root, match[1].trim(), "..", ".."));
    }
  } catch {
    // No readable .git entry: the payload root is the only store candidate.
  }
  return root;
}

/** True when `target` resolves inside the seat store of `projectRoot`'s repo. */
export function pathIsInsideSpawnSeatStore(projectRoot: string, target: string): boolean {
  const abs = isAbsolute(target) ? resolve(target) : resolve(projectRoot, target);
  const store = join(mainRootWithoutGit(projectRoot), ...SPAWN_SEAT_STORE_DIR.split("/"));
  const a = canonicalSeatDest(abs);
  const s = canonicalSeatDest(store);
  return a === s || a.startsWith(`${s}/`);
}

function dirIsLive(dest: string): boolean {
  try {
    return statSync(dest).isDirectory();
  } catch {
    return false;
  }
}

/** True when the dest has a live occupant, a dest-lock reservation or a dispatch lease. */
export function spawnSeatDestIsBusy(
  projectRoot: string,
  dest: string,
  now: Date,
  runGit: GitRunner = defaultGitRunner,
): boolean {
  if (liveOccupant(dest, now) !== null) return true;
  if (readSpawnReservationIncarnation(projectRoot, dest) !== null) return true;
  const store = resolveSpawnReservationStoreRoot(projectRoot, dest, runGit);
  const roots = new Set<string>([resolve(store)]);
  const main = mainWorktreeRoot(store, runGit);
  if (main !== null) roots.add(resolve(main));
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const lease of listChildOccupancyLeases(root)) {
      if (sameWorktreePath(resolve(lease.worktreePath), resolve(dest))) return true;
    }
  }
  return false;
}

export function envelopeDeclaresImplementWork(text: string): string | null {
  for (const signal of ENVELOPE_IMPLEMENT_SIGNALS) {
    const hit = signal.exec(text);
    if (hit !== null) return hit[0];
  }
  return null;
}

export type MintSpawnSeatResult =
  | {
      readonly ok: true;
      readonly seatId: string;
      readonly prompt: string;
      readonly envelopePath: string;
      readonly seatDir: string;
      readonly expiresAt: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface MintSpawnSeatInput {
  readonly projectRoot: string;
  readonly kind: string;
  readonly dest: string;
  readonly envelopePath: string;
  readonly environ?: NodeJS.ProcessEnv;
  readonly now?: Date;
  readonly runGit?: GitRunner;
}

function refuse(code: string, message: string): MintSpawnSeatResult {
  return { ok: false, code, message };
}

/** Mint a seat: freeze the envelope, write an immutable seat record, return the prompt. */
export function mintSpawnSeat(input: MintSpawnSeatInput): MintSpawnSeatResult {
  const environ = input.environ ?? process.env;
  const now = input.now ?? new Date();
  const runGit = input.runGit ?? defaultGitRunner;
  if (!(SPAWN_SEAT_KINDS as readonly string[]).includes(input.kind)) {
    return refuse("invalid-kind", `--kind must be one of ${SPAWN_SEAT_KINDS.join(", ")}.`);
  }
  const identity = resolveHookHostIdentity("grok", null, environ);
  if (identity.status !== "ok") {
    return refuse(
      "identity",
      `mint needs the Grok session identity: ${identity.message} Run it from the Grok parent session.`,
    );
  }
  const projectRoot = resolve(input.projectRoot);
  const dest = isAbsolute(input.dest) ? resolve(input.dest) : resolve(projectRoot, input.dest);
  if (!dirIsLive(dest) || !isLinkedWorktreePath(dest)) {
    return refuse("dest-not-linked-worktree", `dest ${dest} is not an existing linked worktree.`);
  }
  if (spawnSeatDestIsBusy(projectRoot, dest, now, runGit)) {
    return refuse(
      "dest-busy",
      `dest ${dest} has live occupancy or a spawn reservation; a seat needs a fresh process-only dest.`,
    );
  }
  const envelopeSource = isAbsolute(input.envelopePath)
    ? resolve(input.envelopePath)
    : resolve(projectRoot, input.envelopePath);
  let envelopeText: string;
  try {
    const st = statSync(envelopeSource);
    if (!st.isFile() || st.size > SPAWN_SEAT_ENVELOPE_MAX_BYTES) {
      return refuse(
        "envelope-unreadable",
        `envelope ${envelopeSource} must be a file of at most ${SPAWN_SEAT_ENVELOPE_MAX_BYTES} bytes.`,
      );
    }
    envelopeText = readFileSync(envelopeSource, "utf8");
  } catch {
    return refuse("envelope-unreadable", `envelope ${envelopeSource} cannot be read.`);
  }
  const signal = envelopeDeclaresImplementWork(envelopeText);
  if (signal !== null) {
    return refuse(
      "envelope-implement",
      `envelope declares implement or merge-ready work (${JSON.stringify(signal)}); a seat is process-only.`,
    );
  }
  const store = spawnSeatStoreRoot(projectRoot, dest, runGit);
  const mainRoot = resolve(dirname(dirname(store)));
  const seatId = `seat-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  const seatDir = join(store, seatId);
  const frozen = join(seatDir, ENVELOPE_FILE);
  const prompt = `Read and follow ${frozen.replace(/\\/g, "/")}`;
  const expiresAt = new Date(now.getTime() + SPAWN_SEAT_TTL_MS).toISOString();
  const seat: SpawnSeatRecord = {
    version: 1,
    seat_id: seatId,
    kind: input.kind as SpawnSeatKind,
    dest: canonicalSeatDest(dest),
    prompt,
    prompt_sha256: spawnSeatPromptHash(prompt),
    envelope_path: frozen.replace(/\\/g, "/"),
    envelope_sha256: sha256(envelopeText),
    host_session_id: identity.sessionId,
    minted_at: now.toISOString(),
    expires_at: expiresAt,
  };
  try {
    containedWrite({
      root: mainRoot,
      target: frozen,
      data: envelopeText,
      mode: "create",
      encoding: "utf8",
    });
    containedWrite({
      root: mainRoot,
      target: join(seatDir, SEAT_FILE),
      data: `${JSON.stringify(seat, null, 2)}\n`,
      mode: "create",
      encoding: "utf8",
    });
  } catch (err) {
    return refuse("write-failed", `seat store write failed: ${String(err)}`);
  }
  return {
    ok: true,
    seatId,
    prompt,
    envelopePath: frozen.replace(/\\/g, "/"),
    seatDir,
    expiresAt,
  };
}

export type MatchSpawnSeatResult =
  | { readonly kind: "none" }
  | { readonly kind: "match"; readonly seatId: string; readonly replay: boolean }
  | { readonly kind: "deny"; readonly seatId: string; readonly message: string };

export interface MatchSpawnSeatInput {
  readonly projectRoot: string;
  readonly host: string;
  readonly payload: unknown;
  readonly environ?: NodeJS.ProcessEnv;
  readonly now?: Date;
  readonly runGit?: GitRunner;
}

function readJson(path: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function parseSeat(value: unknown, dirName: string): SpawnSeatRecord | null {
  const r = record(value);
  if (r === null) return null;
  const str = (key: string): string | null => {
    const v = r[key];
    return typeof v === "string" && v.length > 0 ? v : null;
  };
  const seatId = str("seat_id");
  const kind = str("kind");
  const dest = str("dest");
  const prompt = str("prompt");
  const promptHash = str("prompt_sha256");
  const envelopePath = str("envelope_path");
  const envelopeHash = str("envelope_sha256");
  const session = str("host_session_id");
  const minted = str("minted_at");
  const expires = str("expires_at");
  if (
    r.version !== 1 ||
    seatId === null ||
    seatId !== dirName ||
    kind === null ||
    !(SPAWN_SEAT_KINDS as readonly string[]).includes(kind) ||
    dest === null ||
    prompt === null ||
    promptHash === null ||
    envelopePath === null ||
    envelopeHash === null ||
    session === null ||
    minted === null ||
    expires === null ||
    Number.isNaN(Date.parse(expires))
  ) {
    return null;
  }
  return {
    version: 1,
    seat_id: seatId,
    kind: kind as SpawnSeatKind,
    dest,
    prompt,
    prompt_sha256: promptHash,
    envelope_path: envelopePath,
    envelope_sha256: envelopeHash,
    host_session_id: session,
    minted_at: minted,
    expires_at: expires,
  };
}

type ClaimState =
  | { readonly state: "absent" }
  | { readonly state: "malformed" }
  | { readonly state: "valid"; readonly claim: SpawnSeatClaim };

function readClaim(seatDir: string): ClaimState {
  const path = join(seatDir, CLAIM_FILE);
  if (!existsSync(path)) return { state: "absent" };
  const r = record(readJson(path));
  if (r === null) return { state: "malformed" };
  const id = r.tool_use_id;
  const session = r.host_session_id;
  const at = r.claimed_at;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof session !== "string" ||
    session.length === 0 ||
    typeof at !== "string"
  ) {
    return { state: "malformed" };
  }
  return { state: "valid", claim: { tool_use_id: id, host_session_id: session, claimed_at: at } };
}

function callId(
  payload: Record<string, unknown>,
  toolInput: Record<string, unknown>,
): string | null {
  for (const source of [payload, toolInput]) {
    for (const key of ["tool_use_id", "toolUseId"]) {
      const v = source[key];
      if (typeof v === "string" && v.trim().length > 0) return v.trim();
    }
  }
  return null;
}

function inputIsTruncated(
  payload: Record<string, unknown>,
  toolInput: Record<string, unknown>,
): boolean {
  return [payload, toolInput].some(
    (s) => s.toolInputTruncated === true || s.tool_input_truncated === true,
  );
}

function nullish(v: unknown): boolean {
  return v === undefined || v === null;
}

function writeOutcome(
  mainRoot: string,
  seatDir: string,
  host: string,
  verdict: string,
  id: string | null,
  now: Date,
): void {
  const safe = host.replace(/[^a-z0-9_-]/gi, "_").slice(0, 32) || "host";
  try {
    containedWrite({
      root: mainRoot,
      target: join(seatDir, `outcome.${safe}.json`),
      data: `${JSON.stringify({ host, verdict, tool_use_id: id, at: now.toISOString() })}\n`,
      mode: "replace",
      encoding: "utf8",
    });
  } catch {
    // Outcome files are an audit aid; a write failure never flips the decision.
  }
}

/**
 * Evaluate a native `spawn_subagent` call against minted seats. Returns `match`
 * only when every check passes on this handler; each handler reruns every check
 * and no allow is cached. `deny` is returned only for an exact-dest seat whose
 * prompt hash differs from the call; every other mismatch is `none`, so today's
 * verdict stands.
 */
export function matchSpawnSeat(input: MatchSpawnSeatInput): MatchSpawnSeatResult {
  const payload = record(input.payload);
  if (payload === null) return { kind: "none" };
  const toolInput = toolInputRecord(payload) ?? payload;
  const cwdRaw = toolInput.cwd;
  const prompt = toolInput.prompt;
  if (typeof cwdRaw !== "string" || cwdRaw.trim().length === 0 || typeof prompt !== "string") {
    return { kind: "none" };
  }
  const environ = input.environ ?? process.env;
  const now = input.now ?? new Date();
  const runGit = input.runGit ?? defaultGitRunner;
  const projectRoot = resolve(input.projectRoot);
  const dest = isAbsolute(cwdRaw.trim())
    ? resolve(cwdRaw.trim())
    : resolve(projectRoot, cwdRaw.trim());
  let store: string;
  try {
    store = spawnSeatStoreRoot(projectRoot, dest, runGit);
  } catch {
    return { kind: "none" };
  }
  if (!existsSync(store)) return { kind: "none" };
  const destKey = canonicalSeatDest(dest);
  const seats: SpawnSeatRecord[] = [];
  try {
    for (const name of readdirSync(store)) {
      const seat = parseSeat(readJson(join(store, name, SEAT_FILE)), name);
      if (seat !== null && seat.dest === destKey) seats.push(seat);
    }
  } catch {
    return { kind: "none" };
  }
  if (seats.length === 0) return { kind: "none" };
  seats.sort(
    (a, b) => a.minted_at.localeCompare(b.minted_at) || a.seat_id.localeCompare(b.seat_id),
  );

  const mainRoot = resolve(dirname(dirname(store)));
  const promptHash = spawnSeatPromptHash(prompt);
  const id = callId(payload, toolInput);
  const identity = resolveHookHostIdentity(input.host, input.payload, environ);
  const sessionId =
    identity.status === "ok" && identity.provider === "grok" ? identity.sessionId : null;
  const structuralOk =
    id !== null &&
    sessionId !== null &&
    !inputIsTruncated(payload, toolInput) &&
    (nullish(toolInput.isolation) ||
      (typeof toolInput.isolation === "string" &&
        ["", "none"].includes(toolInput.isolation.trim().toLowerCase()))) &&
    nullish(toolInput.resume_from) &&
    nullish(toolInput.resumeFrom);

  let mismatchSeat: string | null = null;
  for (const seat of seats) {
    const seatDir = join(store, seat.seat_id);
    const claim = readClaim(seatDir);
    if (claim.state === "malformed") continue;
    const expired = now.getTime() >= Date.parse(seat.expires_at);
    if (claim.state === "absent" && expired) continue;
    if (
      claim.state === "valid" &&
      !(claim.claim.tool_use_id === id && claim.claim.host_session_id === sessionId)
    ) {
      continue;
    }
    if (seat.prompt_sha256 !== promptHash) {
      // Deny only a call that belongs to this seat (same Grok session). Another
      // session's spawn, or an unrelated call, keeps today's verdict.
      if (
        claim.state === "absent" &&
        mismatchSeat === null &&
        sessionId !== null &&
        seat.host_session_id === sessionId
      ) {
        mismatchSeat = seat.seat_id;
      }
      continue;
    }
    if (!structuralOk || id === null || sessionId === null) continue;
    if (seat.host_session_id !== sessionId) continue;
    if (!dirIsLive(dest) || !isLinkedWorktreePath(dest)) continue;
    let envelopeHash: string | null = null;
    try {
      envelopeHash = sha256(readFileSync(join(seatDir, ENVELOPE_FILE), "utf8"));
    } catch {
      envelopeHash = null;
    }
    if (envelopeHash === null || envelopeHash !== seat.envelope_sha256) {
      if (claim.state === "valid")
        writeOutcome(mainRoot, seatDir, input.host, "refused-envelope", id, now);
      continue;
    }
    if (spawnSeatDestIsBusy(projectRoot, dest, now, runGit)) {
      if (claim.state === "valid")
        writeOutcome(mainRoot, seatDir, input.host, "refused-busy", id, now);
      continue;
    }
    if (claim.state === "absent") {
      const body = `${JSON.stringify({ tool_use_id: id, host_session_id: sessionId, claimed_at: now.toISOString() })}\n`;
      try {
        containedWrite({
          root: mainRoot,
          target: join(seatDir, CLAIM_FILE),
          data: body,
          mode: "create",
          encoding: "utf8",
        });
      } catch (err) {
        if (!(err instanceof ContainedWriteError && err.code === ContainedWriteErrorCode.EXISTS)) {
          continue;
        }
        const won = readClaim(seatDir);
        if (
          won.state !== "valid" ||
          won.claim.tool_use_id !== id ||
          won.claim.host_session_id !== sessionId
        ) {
          continue;
        }
      }
    }
    writeOutcome(mainRoot, seatDir, input.host, "process-only", id, now);
    return { kind: "match", seatId: seat.seat_id, replay: claim.state === "valid" };
  }
  if (mismatchSeat !== null) {
    return {
      kind: "deny",
      seatId: mismatchSeat,
      message:
        `Directive denied native spawn_subagent: seat ${mismatchSeat} exists for this dest but ` +
        "prompt hash mismatch. Pass the exact prompt that `deft spawn-seat:mint` printed " +
        "(do not retype or edit it), or mint a new seat.",
    };
  }
  return { kind: "none" };
}
