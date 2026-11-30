import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvedDestIsPayloadRootProtected } from "../authz/protected-dest-realpath.js";
import { pathIsSpawnSeatStoreDir } from "../authz/protected-store-dirs.js";
import { applyWorktreeOccupancy } from "../session/occupancy.js";
import { persistSpawnReservation } from "../session/spawn-occupancy.js";
import {
  canonicalSeatDest,
  matchSpawnSeat,
  mintSpawnSeat,
  SPAWN_SEAT_TTL_MS,
  spawnSeatStoreRoot,
} from "../session/spawn-seat.js";
import { decideHook, type HookPolicySeams } from "./index.js";
import { isProcessOnlyCriticSpawn, processOnlyCriticRequiresDest } from "./readonly.js";

const SESSION = "grok-session-7411";
const READY_RITUAL = {
  code: 0,
  message: "OK session ritual gated tier is fresh.",
  tier: "gated",
  statePath: "/project/.deft/ritual-state.json",
  bypassed: false,
  wouldFailCode: null,
  posture: "mutation" as const,
  ritualStateRequired: true,
};
const STALE_RITUAL = { ...READY_RITUAL, code: 1, message: "ritual stale" };

let root = "";
let dest = "";
let dest2 = "";
let envelopeDir = "";
let counter = 0;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, encoding: "utf8" });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "seat7411-"));
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@t.local");
  git(root, "config", "user.name", "T");
  git(root, "commit", "--allow-empty", "-q", "-m", "init");
  dest = join(root, "wt-a");
  dest2 = join(root, "wt-b");
  git(root, "worktree", "add", "--detach", dest, "HEAD");
  git(root, "worktree", "add", "--detach", dest2, "HEAD");
  envelopeDir = join(root, ".deft-scratch");
  mkdirSync(envelopeDir, { recursive: true });
}, 120_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const tree of [root, dest, dest2]) {
    rmSync(join(tree, ".deft", "spawn-seats"), { recursive: true, force: true });
    rmSync(join(tree, ".deft", "occupancy.json"), { force: true });
    rmSync(join(tree, ".deft", "child-occupancy"), { recursive: true, force: true });
    rmSync(join(tree, ".deft", "spawn-reservations"), { recursive: true, force: true });
  }
});

function envelope(text = "Critique the design. Post one comment. Do not edit files.\n"): string {
  counter += 1;
  const path = join(envelopeDir, `env-${counter}.md`);
  writeFileSync(path, text);
  return path;
}

const GROK_ENV = { GROK_SESSION_ID: SESSION, GROK_HOOK_EVENT: "PreToolUse" } as NodeJS.ProcessEnv;

function mint(over: Partial<Parameters<typeof mintSpawnSeat>[0]> = {}) {
  const result = mintSpawnSeat({
    projectRoot: root,
    kind: "critic",
    dest,
    envelopePath: envelope(),
    environ: GROK_ENV,
    ...over,
  });
  if (!result.ok) throw new Error(`mint refused: ${result.message}`);
  return result;
}

function seams(over: Partial<HookPolicySeams> = {}): HookPolicySeams {
  return {
    verifyRitual: () => READY_RITUAL,
    inspectScope: () => ({ ready: false, path: null, message: "none" }),
    sessionStart: () => ({ code: 0, stdout: "", stderr: "" }),
    runningInsideDeftRepo: () => true,
    realpathLifecycleExecutionRoot: (p) => p,
    loadStoryWriteFence: () => ({ fileScope: ["**"], denyPaths: [] }),
    prepareArcDest: vi.fn(() => ({
      dest: {
        destPath: dest,
        dispatchSha: "a".repeat(40),
        originRef: "origin/main",
        pinKind: "origin-default" as const,
        reused: true,
      },
      record: "arc-mode: no-ingest",
    })),
    ...over,
  };
}

interface SpawnOpts {
  host?: "grok" | "claude";
  environ?: NodeJS.ProcessEnv;
  callId?: string | null;
  toolInput?: Record<string, unknown>;
  top?: Record<string, unknown>;
}

function spawnPayload(prompt: string, cwd: string, o: SpawnOpts): Record<string, unknown> {
  const base: Record<string, unknown> = {
    ...(o.host === "claude" ? { tool_name: "spawn_subagent", session_id: SESSION } : {}),
    ...(o.host === "claude" ? {} : { toolName: "spawn_subagent" }),
    tool_input: { subagent_type: "general-purpose", cwd, prompt, ...(o.toolInput ?? {}) },
    ...(o.top ?? {}),
  };
  if (o.callId !== null) base.tool_use_id = o.callId ?? "call-1";
  return base;
}

function spawn(prompt: string, cwd: string, o: SpawnOpts = {}) {
  const payload = spawnPayload(prompt, cwd, o);
  const decision = decideHook(
    {
      host: o.host ?? "grok",
      event: "tool.before",
      projectRoot: root,
      payload,
      environ: o.environ ?? GROK_ENV,
    },
    seams(),
  );
  return { decision, payload };
}

const admitted = (d: { code: string }) => d.code === "spawn-process-only-ready";

describe("mint (#7411 AC1)", () => {
  it("freezes the envelope, prints the fixed prompt, writes an immutable seat in the shared store", () => {
    const seat = mint();
    const store = spawnSeatStoreRoot(root, dest);
    expect(seat.seatDir.replace(/\\/g, "/").toLowerCase()).toContain(
      `${root.replace(/\\/g, "/").toLowerCase()}/.deft/spawn-seats/`,
    );
    expect(seat.prompt).toBe(`Read and follow ${seat.envelopePath}`);
    expect(seat.prompt).not.toContain("\\");
    expect(readdirSync(store)).toContain(seat.seatId);
    const record = JSON.parse(readFileSync(join(seat.seatDir, "seat.json"), "utf8"));
    expect(record.host_session_id).toBe(
      `host:grok:v1:${Buffer.from(SESSION).toString("base64url")}`,
    );
    expect(Date.parse(record.expires_at) - Date.parse(record.minted_at)).toBe(SPAWN_SEAT_TTL_MS);
    expect(readFileSync(join(seat.seatDir, "envelope.md"), "utf8")).toContain("Critique");
  });

  it("allows a second unclaimed seat for the same dest", () => {
    expect(mint().seatId).not.toBe(mint().seatId);
  });

  it("refuses a non-linked dest, a busy dest, an implement envelope and a missing identity", () => {
    const base = { projectRoot: root, kind: "critic", envelopePath: envelope(), environ: GROK_ENV };
    expect(mintSpawnSeat({ ...base, dest: root })).toMatchObject({
      ok: false,
      code: "dest-not-linked-worktree",
    });
    expect(mintSpawnSeat({ ...base, dest: join(root, "nope") })).toMatchObject({ ok: false });
    expect(
      mintSpawnSeat({ ...base, dest, envelopePath: envelope("drive-to: merge-ready\n") }),
    ).toMatchObject({ ok: false, code: "envelope-implement" });
    expect(mintSpawnSeat({ ...base, dest, environ: {} })).toMatchObject({
      ok: false,
      code: "identity",
    });
    expect(mintSpawnSeat({ ...base, dest, kind: "implement" })).toMatchObject({
      ok: false,
      code: "invalid-kind",
    });
    applyWorktreeOccupancy(dest, { sessionId: "foreign", env: {} });
    expect(mintSpawnSeat({ ...base, dest })).toMatchObject({ ok: false, code: "dest-busy" });
  });

  it("refuses a dest with a spawn reservation of any owner", () => {
    // The dest-lock is keyed by a dest digest; use the real writer so the key
    // derivation stays in one place.
    const res = persistSpawnReservation(root, {
      agentId: "agent-1",
      worktreePath: dest,
      incarnation: "inc-1",
      parentId: "p",
      occupancyOwner: "p",
      identitySourceKind: "host-env",
    });
    expect(res.ok).toBe(true);
    expect(
      mintSpawnSeat({
        projectRoot: root,
        kind: "critic",
        dest,
        envelopePath: envelope(),
        environ: GROK_ENV,
      }),
    ).toMatchObject({ ok: false, code: "dest-busy" });
  });
});

describe("hook match (#7411 AC2, AC3)", () => {
  it("admits a native spawn with the printed prompt as process-only", () => {
    const seat = mint();
    const { decision } = spawn(seat.prompt, dest);
    expect(decision).toMatchObject({ verdict: "allow", code: "spawn-process-only-ready" });
    expect(decision.message).toContain(seat.seatId);
  });

  it("admits at zero and at many leftover briefs (no brief is consulted)", () => {
    const seat = mint();
    const briefs = join(root, "xbrief", "active");
    mkdirSync(briefs, { recursive: true });
    for (const n of [1, 2, 3]) writeFileSync(join(briefs, `b${n}.xbrief.json`), "{}");
    try {
      expect(admitted(spawn(seat.prompt, dest).decision)).toBe(true);
    } finally {
      rmSync(join(root, "xbrief"), { recursive: true, force: true });
    }
  });

  it("keeps today's verdict for every mismatch", () => {
    const seat = mint();
    const exact = seat.prompt;
    // no seat for this dest
    expect(admitted(spawn(exact, dest2).decision)).toBe(false);
    // missing call id
    expect(admitted(spawn(exact, dest, { callId: null }).decision)).toBe(false);
    // dest is not a linked worktree
    expect(admitted(spawn(exact, root).decision)).toBe(false);
    // truncated input
    expect(admitted(spawn(exact, dest, { top: { toolInputTruncated: true } }).decision)).toBe(
      false,
    );
    // isolation worktree / resume_from
    expect(admitted(spawn(exact, dest, { toolInput: { isolation: "worktree" } }).decision)).toBe(
      false,
    );
    expect(admitted(spawn(exact, dest, { toolInput: { resume_from: "agent-1" } }).decision)).toBe(
      false,
    );
    // identity mismatch (other Grok session)
    expect(
      admitted(
        spawn(exact, dest, { environ: { GROK_SESSION_ID: "someone-else", GROK_HOOK_EVENT: "x" } })
          .decision,
      ),
    ).toBe(false);
    // none of the above consumed the seat: the exact call still wins
    expect(admitted(spawn(exact, dest).decision)).toBe(true);
  });

  it("does not deny another session's spawn, or a flag-path spawn, because of an unused seat", () => {
    const seat = mint();
    const other = spawn("some other prompt", dest, {
      environ: { GROK_SESSION_ID: "another-session", GROK_HOOK_EVENT: "x" },
    }).decision;
    expect(other.message).not.toContain(seat.seatId);
    expect(other.message).not.toContain("prompt hash mismatch");
    const flagged = spawn("a different prompt", dest, {
      toolInput: { process_only: true },
    }).decision;
    expect(flagged.code).toBe("spawn-process-only-ready");
    // The seat is still unclaimed: its own exact call still wins.
    expect(admitted(spawn(seat.prompt, dest).decision)).toBe(true);
  });

  it("denies a prompt mismatch naming the seat id", () => {
    const seat = mint();
    const { decision } = spawn(`${seat.prompt} and also do more`, dest);
    expect(decision.verdict).toBe("deny");
    expect(decision.message).toContain(seat.seatId);
    expect(decision.message).toContain("prompt hash mismatch");
  });

  it("trims trailing whitespace only", () => {
    const seat = mint();
    expect(admitted(spawn(`${seat.prompt}\n  `, dest).decision)).toBe(true);
    const other = mint();
    expect(admitted(spawn(` ${other.prompt}`, dest, { callId: "call-2" }).decision)).toBe(false);
  });

  it("refuses an expired unclaimed seat", () => {
    const seat = mint({ now: new Date(Date.now() - 2 * SPAWN_SEAT_TTL_MS) });
    expect(admitted(spawn(seat.prompt, dest).decision)).toBe(false);
  });

  it("refuses when the frozen envelope changed", () => {
    const seat = mint();
    writeFileSync(join(seat.seatDir, "envelope.md"), "edited after mint\n");
    expect(admitted(spawn(seat.prompt, dest).decision)).toBe(false);
  });

  it("refuses when the dest gained occupancy after mint", () => {
    const seat = mint();
    applyWorktreeOccupancy(dest, { sessionId: "foreign", env: {} });
    expect(admitted(spawn(seat.prompt, dest).decision)).toBe(false);
  });

  it("refuses a malformed claim", () => {
    const seat = mint();
    writeFileSync(join(seat.seatDir, "claim.json"), "{}");
    expect(admitted(spawn(seat.prompt, dest).decision)).toBe(false);
  });

  it("refuses when the dest stops being a linked worktree", () => {
    const seat = mint();
    const gone = join(root, "wt-gone");
    git(root, "worktree", "add", "--detach", gone, "HEAD");
    const other = mint({ dest: gone });
    rmSync(join(gone, ".git"), { force: true });
    expect(admitted(spawn(other.prompt, gone).decision)).toBe(false);
    expect(admitted(spawn(seat.prompt, dest).decision)).toBe(true);
    rmSync(gone, { recursive: true, force: true });
    git(root, "worktree", "prune");
  });
});

describe("claim (#7411 AC4)", () => {
  it("lets exactly one of two call ids win one seat", () => {
    const seat = mint();
    const a = spawn(seat.prompt, dest, { callId: "call-A" }).decision;
    const b = spawn(seat.prompt, dest, { callId: "call-B" }).decision;
    expect([admitted(a), admitted(b)]).toEqual([true, false]);
    const claim = JSON.parse(readFileSync(join(seat.seatDir, "claim.json"), "utf8"));
    expect(claim.tool_use_id).toBe("call-A");
  });

  it("admits a replay of the winning id after expiry while every other check passes", () => {
    const seat = mint();
    expect(admitted(spawn(seat.prompt, dest, { callId: "call-A" }).decision)).toBe(true);
    const later = new Date(Date.now() + 2 * SPAWN_SEAT_TTL_MS);
    const replay = matchSpawnSeat({
      projectRoot: root,
      host: "grok",
      payload: spawnPayload(seat.prompt, dest, { callId: "call-A" }),
      environ: GROK_ENV,
      now: later,
    });
    expect(replay).toMatchObject({ kind: "match", replay: true });
    const other = matchSpawnSeat({
      projectRoot: root,
      host: "grok",
      payload: spawnPayload(seat.prompt, dest, { callId: "call-B" }),
      environ: GROK_ENV,
      now: later,
    });
    expect(other.kind).not.toBe("match");
  });

  it("refuses a same-call replay when the dest gained occupancy or the envelope changed", () => {
    const seat = mint();
    expect(admitted(spawn(seat.prompt, dest, { callId: "call-A" }).decision)).toBe(true);
    writeFileSync(join(seat.seatDir, "envelope.md"), "changed\n");
    expect(admitted(spawn(seat.prompt, dest, { callId: "call-A" }).decision)).toBe(false);
    writeFileSync(
      join(seat.seatDir, "envelope.md"),
      "Critique the design. Post one comment. Do not edit files.\n",
    );
    expect(admitted(spawn(seat.prompt, dest, { callId: "call-A" }).decision)).toBe(true);
    applyWorktreeOccupancy(dest, { sessionId: "foreign", env: {} });
    expect(admitted(spawn(seat.prompt, dest, { callId: "call-A" }).decision)).toBe(false);
  });

  it("records one outcome file per handler", () => {
    const seat = mint();
    spawn(seat.prompt, dest, { callId: "call-A" });
    spawn(seat.prompt, dest, { callId: "call-A", host: "claude" });
    const names = readdirSync(seat.seatDir);
    expect(names).toContain("outcome.grok.json");
    expect(names).toContain("outcome.claude.json");
  });
});

describe("two handlers, one decision (#7411 AC6)", () => {
  it("is process-only from the grok handler and the claude handler", () => {
    const seat = mint();
    expect(admitted(spawn(seat.prompt, dest, { callId: "call-A", host: "grok" }).decision)).toBe(
      true,
    );
    expect(admitted(spawn(seat.prompt, dest, { callId: "call-A", host: "claude" }).decision)).toBe(
      true,
    );
  });

  it("is process-only from the claude handler alone, with Claude hooks disabled in Grok", () => {
    const seat = mint();
    const environ = { ...GROK_ENV, GROK_CLAUDE_HOOKS_ENABLED: "false" } as NodeJS.ProcessEnv;
    expect(
      admitted(spawn(seat.prompt, dest, { callId: "call-C", host: "claude", environ }).decision),
    ).toBe(true);
  });

  it("matches a seat minted from the raw GROK_SESSION_ID on both transports", () => {
    const seat = mint();
    const record = JSON.parse(readFileSync(join(seat.seatDir, "seat.json"), "utf8"));
    expect(record.host_session_id).toMatch(/^host:grok:v1:/);
    for (const host of ["grok", "claude"] as const) {
      const r = matchSpawnSeat({
        projectRoot: root,
        host,
        payload: spawnPayload(seat.prompt, dest, { callId: "call-D", host }),
        environ: GROK_ENV,
      });
      expect(r.kind).toBe("match");
    }
  });

  it("does not match a Claude Code session that is not a Grok hook process", () => {
    const seat = mint();
    const r = matchSpawnSeat({
      projectRoot: root,
      host: "claude",
      payload: spawnPayload(seat.prompt, dest, { callId: "call-E", host: "claude" }),
      environ: {},
    });
    expect(r.kind).toBe("none");
  });

  it("never lets the marker reach the payload or updatedInput", () => {
    const seat = mint();
    const before = JSON.stringify(spawnPayload(seat.prompt, dest, { callId: "call-F" }));
    const { decision, payload } = spawn(seat.prompt, dest, { callId: "call-F" });
    expect(admitted(decision)).toBe(true);
    // The prompt itself names the seat dir; the marker is the only new thing.
    expect(JSON.stringify(payload)).toBe(before);
    expect(JSON.stringify(payload)).not.toContain("spawnSeat");
    const out = JSON.stringify(decision.updatedInput ?? {});
    expect(out).not.toContain("spawnSeat");
    expect(Object.keys(decision)).not.toContain("spawnSeatId");
  });

  it("ignores a caller-supplied marker on the dispatch input", () => {
    const decision = decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot: root,
        payload: spawnPayload("Read and follow nothing", dest, {}),
        environ: GROK_ENV,
        spawnSeatId: "seat-forged",
      },
      seams(),
    );
    expect(admitted(decision)).toBe(false);
  });
});

describe("seat marker readers (#7411)", () => {
  const payload = { toolName: "spawn_subagent", tool_input: { cwd: "/d", prompt: "p" } };
  it("makes a seated spawn process-only and dest-required without process_only or plan", () => {
    const ctx = { host: "grok", environ: GROK_ENV };
    expect(isProcessOnlyCriticSpawn(payload, ctx)).toBe(false);
    expect(isProcessOnlyCriticSpawn(payload, { ...ctx, spawnSeatId: "seat-1" })).toBe(true);
    expect(processOnlyCriticRequiresDest(payload, { ...ctx, spawnSeatId: "seat-1" })).toBe(true);
    expect(processOnlyCriticRequiresDest(payload, ctx)).toBe(false);
  });

  it("lets implement envelope signals win over the marker", () => {
    const impl = {
      toolName: "spawn_subagent",
      tool_input: { cwd: "/d", prompt: "p", worker_role: "leaf-implementation" },
    };
    expect(
      isProcessOnlyCriticSpawn(impl, { host: "grok", environ: GROK_ENV, spawnSeatId: "seat-1" }),
    ).toBe(false);
  });
});

describe("seat store is protected (#7411 AC5)", () => {
  const storeFile = () => join(root, ".deft", "spawn-seats", "seat-x", "seat.json");
  const decide = (payload: unknown, projectRoot: string) =>
    decideHook(
      {
        host: "grok",
        event: "tool.before",
        projectRoot,
        payload,
        environ: GROK_ENV,
      },
      seams({ verifyRitual: () => READY_RITUAL }),
    );

  it("has one predicate for relative, absolute, Windows and quote-split forms", () => {
    for (const p of [
      ".deft/spawn-seats",
      ".deft/spawn-seats/x/seat.json",
      "C:\\repo\\.deft\\spawn-seats\\x\\claim.json",
      "/r/wt/../.deft/spawn-seats/x",
      "'.deft/'spawn-seats'/x'",
    ]) {
      expect(pathIsSpawnSeatStoreDir(p)).toBe(true);
    }
    for (const p of [
      ".deft/spawn-seats-not",
      "x.deft/spawn-seats/y",
      ".deft-scratch/spawn-seats",
    ]) {
      expect(pathIsSpawnSeatStoreDir(p)).toBe(false);
    }
    expect(resolvedDestIsPayloadRootProtected(root, ".deft/spawn-seats/x/seat.json")).toBe(true);
  });

  it("denies Write and Edit into the store by absolute path from a linked worktree", () => {
    for (const toolName of ["Write", "Edit"]) {
      const d = decide({ toolName, tool_input: { file_path: storeFile(), content: "x" } }, dest);
      expect(d.verdict, toolName).toBe("deny");
    }
  });

  it("denies Write into the store by project-relative path", () => {
    const d = decide(
      {
        toolName: "Write",
        tool_input: { file_path: ".deft/spawn-seats/seat-x/claim.json", content: "x" },
      },
      root,
    );
    expect(d.verdict).toBe("deny");
  });

  it("denies a recognised shell write into the store", () => {
    const d = decide(
      {
        toolName: "Shell",
        tool_input: { command: "echo forged > .deft/spawn-seats/seat-x/claim.json" },
      },
      root,
    );
    expect(d.verdict).toBe("deny");
  });

  it("is checked ahead of the assist-scratch allow", () => {
    mkdirSync(join(root, ".deft-scratch"), { recursive: true });
    const d = decide(
      {
        toolName: "Write",
        tool_input: { file_path: storeFile(), content: "x" },
      },
      dest,
    );
    expect(d.code).not.toBe("write-assist-scratch-ready");
    expect(d.verdict).toBe("deny");
  });
});

describe("seat-admitted child keeps the normal mutation gate (#7411 AC7)", () => {
  it("denies a product write in the dest and by absolute path into a parent tree", () => {
    const seat = mint();
    expect(admitted(spawn(seat.prompt, dest, { callId: "call-G" }).decision)).toBe(true);
    for (const file_path of [join(dest, "src", "product.ts"), join(root, "src", "product.ts")]) {
      const d = decideHook(
        {
          host: "grok",
          event: "tool.before",
          projectRoot: dest,
          payload: { toolName: "Write", tool_input: { file_path, content: "x" } },
          environ: GROK_ENV,
        },
        seams({ verifyRitual: () => STALE_RITUAL }),
      );
      expect(d.verdict, file_path).toBe("deny");
    }
  });

  it("canonicalises dest identically for mint and match", () => {
    expect(canonicalSeatDest(dest)).toBe(canonicalSeatDest(`${dest}/./`));
    expect(existsSync(dest)).toBe(true);
  });
});
