/**
 * Agent-memory human-origin grant template (#6413).
 *
 * Lives outside `packages/core/src/authz/**` so story product PRs do not trip
 * the class-4 protected glob (#4980). Mints only via `mintHumanOriginGrant`
 * (`operator-cli` origin), under the existing human-presence rules.
 *
 * Read path: the hook reads active grants of this template from the authz store
 * of the payload repository's main worktree, found via physical
 * `git rev-parse --git-common-dir`. A grant in a linked worktree's own store is
 * never read. Failures return null / `{ ok: false }` (fail closed).
 */

import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { mintHumanOriginGrant } from "../authz/actions.js";
import { isHumanOrigin } from "../authz/origin.js";
import { listActiveHumanGrants } from "../authz/store.js";
import { assertNoIndependentSessionAuthMint } from "../authz/templates.js";
import type { HumanOriginGrant } from "../authz/types.js";
import { defaultGitRunner, type GitRunner } from "../session/git.js";

/** Template name for `deft authz:grant --template agent-memory`. */
export const AGENT_MEMORY_TEMPLATE_NAME = "agent-memory" as const;

/** Surface prefix stored on human-origin grants minted by this template. */
export const AGENT_MEMORY_SURFACE_PREFIX = "agent-memory:host:" as const;

/**
 * Surface prefix marking that an `agent-memory` grant was minted from a release
 * that covers the host's side-session notes folder (#7431 item 1). Grants minted
 * without this marker are never read for `notes`.
 */
export const AGENT_MEMORY_NOTES_SURFACE_PREFIX = "agent-memory:notes:" as const;

export type AgentMemoryGrantLocation = "memory" | "notes";

/**
 * Closed table of host families supported by the `agent-memory` grant template
 * (#6413 item 3). Adding a host family is a code change.
 */
export const AGENT_MEMORY_HOST_FAMILIES = ["claude"] as const;

export type AgentMemoryHostFamily = (typeof AGENT_MEMORY_HOST_FAMILIES)[number];

/** True when `--template` names `agent-memory` (case-insensitive). */
export function isAgentMemoryTemplateName(value: string): boolean {
  return value.trim().toLowerCase() === AGENT_MEMORY_TEMPLATE_NAME;
}

/** Parse `--target <host family>` against the closed host table; null if not a row. */
export function parseAgentMemoryHostFamily(raw: string): AgentMemoryHostFamily | null {
  const normalized = raw.trim().toLowerCase();
  return (AGENT_MEMORY_HOST_FAMILIES as readonly string[]).includes(normalized)
    ? (normalized as AgentMemoryHostFamily)
    : null;
}

/** Canonical grant surface token for a supported host family. */
export function agentMemoryHostSurface(host: AgentMemoryHostFamily): string {
  return `${AGENT_MEMORY_SURFACE_PREFIX}${host}`;
}

/** Canonical grant surface token proving the grant covers side-session notes (#7431). */
export function agentMemoryNotesSurface(host: AgentMemoryHostFamily): string {
  return `${AGENT_MEMORY_NOTES_SURFACE_PREFIX}${host}`;
}

/** Human-readable scope summary printed on mint and confirmation (#6413 / #7431). */
export function agentMemoryMintDescription(host: AgentMemoryHostFamily): string {
  switch (host) {
    case "claude":
      return (
        "Admit direct Write/Edit for claude hook calls into two host-owned locations " +
        "(with no symlinks/junctions anywhere on the path): " +
        "(1) memory folder <home>/.claude/projects/<project>/memory (.md files only), and " +
        "(2) Windows side-session notes folder <home>\\AppData\\Roaming\\Claude\\side-session-notes\\<session> " +
        "(every file type; covers the notes folder of every side session of the host). " +
        "Covers the main checkout and every linked worktree when minted in the main checkout; " +
        "no expiry, not consumed on write, revocable via deft authz:revoke."
      );
  }
}

export interface PhysicalMainWorktreeSeams {
  readonly realpath?: (path: string) => string;
  readonly runGit?: GitRunner;
}

/**
 * Resolve the payload repository's main worktree root in physical form via
 * `git rev-parse --git-common-dir` (#6413 item 2, same lookup shape as #6871).
 * Returns null when the payload root is not a non-bare Git repository or any
 * lookup fails. Never reads a linked worktree's own `.deft/authz` store.
 */
export function resolvePhysicalMainWorktreeRoot(
  payloadRoot: string,
  seams: PhysicalMainWorktreeSeams = {},
): string | null {
  const runGit = seams.runGit ?? defaultGitRunner;
  const realpath = seams.realpath ?? ((p: string) => realpathSync.native(p));
  try {
    const root = resolve(payloadRoot);
    const common = runGit(root, ["rev-parse", "--git-common-dir"]);
    const reported = common.code === 0 ? common.stdout.trim() : "";
    if (reported.length === 0) return null;
    const physicalCommon = realpath(resolve(root, reported));
    if (basename(physicalCommon) !== ".git") return null;
    const bare = runGit(root, [`--git-dir=${physicalCommon}`, "rev-parse", "--is-bare-repository"]);
    if (bare.code !== 0 || bare.stdout.trim() !== "false") return null;
    const mainRoot = dirname(physicalCommon);
    return mainRoot.length > 0 ? mainRoot : null;
  } catch {
    return null;
  }
}

export interface MintAgentMemoryGrantInput {
  readonly projectRoot: string;
  readonly target: string;
  readonly actor?: string | null;
  readonly note?: string | null;
}

export type MintAgentMemoryGrantResult =
  | {
      readonly ok: true;
      readonly grant: HumanOriginGrant;
      readonly host: AgentMemoryHostFamily;
      readonly storeRoot: string;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Mint an `agent-memory` human-origin grant (#6413 item 1).
 * No expiry, not single-use, human-origin only, target must name a row of the
 * closed host table.
 */
export function mintAgentMemoryGrant(input: MintAgentMemoryGrantInput): MintAgentMemoryGrantResult {
  const dualMint = assertNoIndependentSessionAuthMint();
  if (dualMint.sessionAuthIsAuthority || dualMint.mintPath !== "mintHumanOriginGrant") {
    return {
      ok: false,
      reason: "agent-memory template mint refused: dual authorization SoT is forbidden (#5350)",
    };
  }
  const host = parseAgentMemoryHostFamily(input.target);
  if (host === null) {
    return {
      ok: false,
      reason:
        `template ${AGENT_MEMORY_TEMPLATE_NAME} requires --target naming a supported host family ` +
        `(${AGENT_MEMORY_HOST_FAMILIES.join(", ")}); got ${JSON.stringify(input.target)}`,
    };
  }
  const storeRoot = resolve(input.projectRoot);
  const eventRef =
    input.note && input.note.trim().length > 0
      ? `template:${AGENT_MEMORY_TEMPLATE_NAME}:${host}:${input.note.trim()}`
      : `template:${AGENT_MEMORY_TEMPLATE_NAME}:${host}`;

  const minted = mintHumanOriginGrant({
    projectRoot: storeRoot,
    actor: input.actor && input.actor.trim().length > 0 ? input.actor.trim() : "operator",
    operations: ["edit"],
    surfaces: [agentMemoryHostSurface(host), agentMemoryNotesSurface(host)],
    singleUse: false,
    expiresAt: null,
    issueIds: [],
    storyIds: [],
    eventRef,
  });
  if (!minted.ok) {
    return { ok: false, reason: minted.reason };
  }
  return { ok: true, grant: minted.grant, host, storeRoot };
}

export interface FindActiveAgentMemoryGrantSeams extends PhysicalMainWorktreeSeams {
  readonly now?: Date;
  /** Location being admitted (`memory` or `notes`); `notes` requires the notes surface marker (#7431). */
  readonly location?: AgentMemoryGrantLocation;
}

/**
 * Look up an active human-origin `agent-memory` grant for `hostFamily` in the
 * payload repository's main worktree authz store (#6413 item 2 / #7431 item 1).
 * Honours existing active-grant rules (human origin, not revoked, UAT pin
 * honoured, not expired). For `notes`, requires the notes surface marker so a
 * grant minted from a release without notes support is never read for `notes`.
 * Any failure or doubt returns null.
 */
export function findActiveAgentMemoryGrant(
  payloadRoot: string,
  hostFamily: string,
  seams: FindActiveAgentMemoryGrantSeams = {},
): HumanOriginGrant | null {
  const host = parseAgentMemoryHostFamily(hostFamily);
  if (host === null) return null;
  const mainRoot = resolvePhysicalMainWorktreeRoot(payloadRoot, seams);
  if (mainRoot === null) return null;
  const expectedSurface = agentMemoryHostSurface(host);
  const needsNotesSurface = seams.location === "notes";
  const expectedNotesSurface = agentMemoryNotesSurface(host);
  try {
    const active = listActiveHumanGrants(mainRoot, undefined, seams.now ?? new Date());
    for (const grant of active) {
      if (!isHumanOrigin(grant.origin)) continue;
      if (!grant.scope.surfaces.includes(expectedSurface)) continue;
      if (needsNotesSurface && !grant.scope.surfaces.includes(expectedNotesSurface)) continue;
      return grant;
    }
    return null;
  } catch {
    return null;
  }
}
