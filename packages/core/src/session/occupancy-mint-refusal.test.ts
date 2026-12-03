import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  exactLifecycleCommandVerb,
  hintUninspectableLifecycleCommand,
  inspectHintedLifecycleSessionId,
} from "../hooks/classify/host-session-identity.js";
import {
  canonicalHostSessionId,
  detectDeclaredIdentityHosts,
  HOST_ENV_IDENTITY_VARIABLES,
  printCompanionHostOwner,
} from "./host-session-owner.js";
import {
  applyWorktreeOccupancy,
  formatOccupancyRemediation,
  OccupancyMintRefusedError,
  occupancyPath,
  readOccupancy,
  resolveOccupancySessionClaim,
  resolveOccupancySessionId,
} from "./occupancy.js";

const CLAUDE_RAW = "3d367ca0-6f5d-4152-82fe-31b3b8ff8de6";
const CLAUDE_OWNER = canonicalHostSessionId("claude", CLAUDE_RAW);

const sharedTemps: string[] = [];
let sharedRoot: string | null = null;

function resetLeaseFiles(root: string): void {
  rmSync(join(root, ".deft", "occupancy.json"), { force: true });
  rmSync(join(root, ".deft", "occupancy.json.lock"), { force: true });
  rmSync(join(root, ".deft", "child-occupancy"), { recursive: true, force: true });
}

function tempRoot(): string {
  if (sharedRoot === null) {
    sharedRoot = mkdtempSync(join(tmpdir(), "occ-4431-"));
    sharedTemps.push(sharedRoot);
  }
  return sharedRoot;
}

beforeAll(() => {
  tempRoot();
});

afterEach(() => {
  if (sharedRoot !== null) resetLeaseFiles(sharedRoot);
});

afterAll(() => {
  for (const t of sharedTemps.splice(0)) rmSync(t, { recursive: true, force: true });
  sharedRoot = null;
});

describe("payload-host mint refusal (#4431)", () => {
  it("does not add CLAUDE_CODE_SESSION_ID as a host-env identity source", () => {
    expect(HOST_ENV_IDENTITY_VARIABLES).toEqual(["GROK_SESSION_ID"]);
    expect(() =>
      resolveOccupancySessionId({
        env: { CLAUDE_CODE_SESSION_ID: CLAUDE_RAW },
        newSessionId: () => "must-not-claim-from-companion",
      }),
    ).toThrow(OccupancyMintRefusedError);
  });

  it("print-only companion names the hook owner without claiming from it", () => {
    const env = { CLAUDE_CODE_SESSION_ID: CLAUDE_RAW };
    expect(printCompanionHostOwner("claude", env)).toBe(CLAUDE_OWNER);
    const claim = resolveOccupancySessionClaim({
      env,
      newSessionId: () => "minted-uuid",
    });
    expect(claim.status).toBe("refuse-mint");
    if (claim.status !== "refuse-mint") return;
    expect(claim.suggestedSessionId).toBe(CLAUDE_OWNER);
    expect(claim.message).toContain(`--session-id=${CLAUDE_OWNER}`);
    expect(claim.message).toContain("refuses to mint");
  });

  it("CLAUDECODE without a printable companion still refuses the mint", () => {
    const claim = resolveOccupancySessionClaim({
      env: { CLAUDECODE: "1" },
      newSessionId: () => "minted-uuid",
    });
    expect(claim.status).toBe("refuse-mint");
    if (claim.status !== "refuse-mint") return;
    expect(claim.suggestedSessionId).toBeNull();
    expect(claim.message).toContain("Directive hook registered");
    expect(() =>
      resolveOccupancySessionId({ env: { CLAUDECODE: "1" }, newSessionId: () => "minted-uuid" }),
    ).toThrow(OccupancyMintRefusedError);
  });

  it("CODEX_CI without a presented session id still refuses the mint (#4636)", () => {
    const claim = resolveOccupancySessionClaim({
      env: { CODEX_CI: "1" },
      newSessionId: () => "minted-uuid",
    });
    expect(claim.status).toBe("refuse-mint");
    if (claim.status !== "refuse-mint") return;
    expect(claim.hosts).toEqual(["codex"]);
    expect(claim.suggestedSessionId).toBeNull();
    expect(claim.message).toContain("occupancy refuses to mint an owner on host codex");
    expect(claim.message).toContain("Directive hook registered");
    expect(() =>
      resolveOccupancySessionId({ env: { CODEX_CI: "1" }, newSessionId: () => "minted-uuid" }),
    ).toThrow(OccupancyMintRefusedError);
  });

  it("still mints when no declared identity host is visible", () => {
    expect(resolveOccupancySessionId({ env: {}, newSessionId: () => "minted-uuid" })).toBe(
      "minted-uuid",
    );
    const claim = resolveOccupancySessionClaim({
      env: {},
      newSessionId: () => "minted-uuid",
    });
    expect(claim).toEqual({
      status: "ok",
      sessionId: "minted-uuid",
      provenance: "minted",
      source: "mint",
    });
  });

  it("agy shell refuses the mint and prints the host:agy session id (#7505)", () => {
    const agyRaw = "5f0b7a3c-1d2e-4a6b-9c8d-0e1f2a3b4c5d";
    const agyOwner = canonicalHostSessionId("agy", agyRaw);
    const env = { ANTIGRAVITY_CONVERSATION_ID: agyRaw };
    expect(detectDeclaredIdentityHosts(env)).toEqual(["agy"]);
    expect(printCompanionHostOwner("agy", env)).toBe(agyOwner);
    const claim = resolveOccupancySessionClaim({ env, newSessionId: () => "minted-uuid" });
    expect(claim.status).toBe("refuse-mint");
    if (claim.status !== "refuse-mint") return;
    expect(claim.hosts).toEqual(["agy"]);
    expect(claim.suggestedSessionId).toBe(agyOwner);
    expect(claim.message).toContain(`--session-id=${agyOwner}`);
    expect(() => resolveOccupancySessionId({ env, newSessionId: () => "minted-uuid" })).toThrow(
      OccupancyMintRefusedError,
    );
  });

  it("agy print companion is never an occupancy claim source (#7505)", () => {
    expect(HOST_ENV_IDENTITY_VARIABLES).not.toContain("ANTIGRAVITY_CONVERSATION_ID");
    const claim = resolveOccupancySessionClaim({
      env: { ANTIGRAVITY_CONVERSATION_ID: "5f0b7a3c-1d2e-4a6b-9c8d-0e1f2a3b4c5d" },
      newSessionId: () => "minted-uuid",
    });
    expect(claim.status).toBe("refuse-mint");
  });

  it("detects declared hosts from presence markers", () => {
    expect(detectDeclaredIdentityHosts({ CLAUDECODE: "1" })).toEqual(["claude"]);
    expect(detectDeclaredIdentityHosts({ GROK_AGENT: "1" })).toEqual(["grok"]);
    expect(detectDeclaredIdentityHosts({ CODEX_CI: "1" })).toEqual(["codex"]);
    expect(detectDeclaredIdentityHosts({ ANTIGRAVITY_CONVERSATION_ID: "x" })).toEqual(["agy"]);
    expect(detectDeclaredIdentityHosts({})).toEqual([]);
  });

  it("does not suggest the Claude print companion when grok is co-declared (#4565)", () => {
    const claudeRaw = "01a0a66a-9b86-7423-82f9-98d97cf5b099";
    const claudeOwner = canonicalHostSessionId("claude", claudeRaw);
    const env = {
      GROK_AGENT: "1",
      GROK_HOOK_EVENT: "PreToolUse",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: claudeRaw,
    };
    expect(detectDeclaredIdentityHosts(env)).toEqual(["claude", "grok"]);
    expect(printCompanionHostOwner("claude", env)).toBe(claudeOwner);
    expect(printCompanionHostOwner("grok", env)).toBeNull();
    const claim = resolveOccupancySessionClaim({
      env,
      newSessionId: () => "must-not-mint",
    });
    expect(claim.status).toBe("refuse-mint");
    if (claim.status !== "refuse-mint") return;
    expect(claim.hosts).toEqual(["claude", "grok"]);
    expect(claim.suggestedSessionId).toBeNull();
    expect(claim.message).not.toContain(`--session-id=${claudeOwner}`);
    expect(claim.message).toContain("refuses to mint");
    expect(claim.message).toContain("Directive hook registered");
  });

  it("still binds grok when GROK_SESSION_ID is present on a dual-host tree (#4565)", () => {
    const grokRaw = "grok-session-4565";
    const grokOwner = canonicalHostSessionId("grok", grokRaw);
    const env = {
      GROK_AGENT: "1",
      GROK_HOOK_EVENT: "PreToolUse",
      GROK_SESSION_ID: grokRaw,
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "01a0a66a-9b86-7423-82f9-98d97cf5b099",
    };
    const claim = resolveOccupancySessionClaim({
      env,
      newSessionId: () => "must-not-mint",
    });
    expect(claim).toEqual({
      status: "ok",
      sessionId: grokOwner,
      provenance: "host",
      source: "host",
    });
  });

  it("minted-lease remediation does not name Claude when grok is co-declared (#4565)", () => {
    const root = tempRoot();
    applyWorktreeOccupancy(root, {
      env: {},
      newSessionId: () => "minted-uuid",
      now: new Date("2026-08-17T12:00:00Z"),
    });
    const record = readOccupancy(root);
    expect(record?.identityProvenance).toBe("minted");
    const claudeRaw = "01a0a66a-9b86-7423-82f9-98d97cf5b099";
    const claudeOwner = canonicalHostSessionId("claude", claudeRaw);
    const message = formatOccupancyRemediation(
      record as NonNullable<typeof record>,
      new Date("2026-08-17T12:00:09Z"),
      "stranger",
      {
        GROK_AGENT: "1",
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: claudeRaw,
      },
    );
    expect(message).toContain("minted owner");
    expect(message).not.toContain(`--session-id=${claudeOwner}`);
    expect(message).toContain("--session-id=<host-published-id>");
  });

  it("applyWorktreeOccupancy denies instead of minting on a payload host", () => {
    const root = tempRoot();
    const denied = applyWorktreeOccupancy(root, {
      env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: CLAUDE_RAW },
      newSessionId: () => "minted-uuid",
    });
    expect(denied.action).toBe("denied");
    expect(denied.code).toBe(1);
    expect(denied.message).toContain(`--session-id=${CLAUDE_OWNER}`);
    expect(readOccupancy(root)).toBeNull();
  });

  it("records claim-time identity provenance on the lease", () => {
    const root = tempRoot();
    const claimed = applyWorktreeOccupancy(root, {
      sessionId: "explicit-owner",
      env: {},
      intent: "mutation",
    });
    expect(claimed.action).toBe("claimed");
    expect(readOccupancy(root)?.identityProvenance).toBe("explicit");
    const payload = JSON.parse(readFileSync(occupancyPath(root), "utf8")) as {
      identity_provenance: string;
    };
    expect(payload.identity_provenance).toBe("explicit");
  });

  it("keys stranger denial on minted provenance rather than write history", () => {
    const root = tempRoot();
    applyWorktreeOccupancy(root, {
      env: {},
      newSessionId: () => "minted-uuid",
      now: new Date("2026-08-17T12:00:00Z"),
    });
    const record = readOccupancy(root);
    expect(record?.identityProvenance).toBe("minted");
    const message = formatOccupancyRemediation(
      record as NonNullable<typeof record>,
      new Date("2026-08-17T12:00:09Z"),
      "stranger",
      {},
    );
    expect(message).toContain("minted owner");
    expect(message).toContain("Do not steal this lease");
    expect(message).not.toContain("--steal");
  });

  it("does not treat a silent live peer as a minted phantom", () => {
    const root = tempRoot();
    applyWorktreeOccupancy(root, {
      sessionId: "live-peer",
      env: {},
      now: new Date("2026-08-17T12:00:00Z"),
    });
    const record = readOccupancy(root);
    expect(record?.identityProvenance).toBe("explicit");
    expect(record?.lastWriteAt).toBeNull();
    const message = formatOccupancyRemediation(
      record as NonNullable<typeof record>,
      new Date("2026-08-17T12:00:09Z"),
      "stranger",
    );
    expect(message).not.toContain("minted owner");
    expect(message).toContain("no recorded write");
  });
});

describe("uninspectable lifecycle identity rewrite (#4431)", () => {
  it("filed bare session:ready is inspectable; chained/piped forms are not", () => {
    expect(
      exactLifecycleCommandVerb({
        tool_name: "Bash",
        tool_input: { command: "deft session:ready" },
      }),
    ).toBe("session:ready");
    expect(
      exactLifecycleCommandVerb({
        tool_name: "Bash",
        tool_input: { command: "deft session:ready 2>&1" },
      }),
    ).toBeNull();
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "deft session:ready 2>&1" },
      }),
    ).toBe("session:ready");
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "cd wt && deft session:ready 2>&1 | tail -20" },
      }),
    ).toBe("session:ready");
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "deft session:ready" },
      }),
    ).toBeNull();
  });

  it("does not treat quoted or comment lifecycle text as an invocation", () => {
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: 'echo "deft session:start"' },
      }),
    ).toBeNull();
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: 'grep "task occupancy:steal" file' },
      }),
    ).toBeNull();
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "echo hi # deft session:start" },
      }),
    ).toBeNull();
  });

  it("reads an explicit matching --session-id from a chained command", () => {
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command: "deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h && echo ok",
        },
      }),
    ).toEqual({ status: "present", sessionId: "host:claude:v1:c2Vzc2lvbi1h" });
  });

  it("still hints a quoted executable name as a lifecycle invocation", () => {
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: '"deft" session:start && echo ok' },
      }),
    ).toBe("session:start");
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: 'd"ef"t session:start | cat' },
      }),
    ).toBe("session:start");
  });

  it("does not treat a sibling --session-id as binding the lifecycle command", () => {
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command: "deft session:start && other-command --session-id=host:claude:v1:c2Vzc2lvbi1h",
        },
      }),
    ).toEqual({ status: "absent", sessionId: null });
  });

  it("does not reconstruct argument-position quote fragments as a lifecycle executable", () => {
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: 'echo d"ef"t session:start' },
      }),
    ).toBeNull();
  });

  it("does not fail-open an env-assignment prefix before a lifecycle executable", () => {
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "FOO=bar deft session:start && echo ok" },
      }),
    ).toBe("session:start");
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "FOO=bar BAZ=1 deft session:start && echo ok" },
      }),
    ).toBe("session:start");
    expect(
      exactLifecycleCommandVerb({
        tool_name: "Bash",
        tool_input: { command: "FOO=bar deft session:start" },
      }),
    ).toBe("session:start");
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command: "FOO=bar deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h && echo ok",
        },
      }),
    ).toEqual({ status: "present", sessionId: "host:claude:v1:c2Vzc2lvbi1h" });
  });

  it("requires every lifecycle segment to carry the same matching --session-id", () => {
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command:
            "deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h && deft session:end --session-id=foreign",
        },
      }),
    ).toEqual({ status: "invalid", sessionId: null });
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command:
            "deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h && deft session:end --session-id=host:claude:v1:c2Vzc2lvbi1h",
        },
      }),
    ).toEqual({ status: "present", sessionId: "host:claude:v1:c2Vzc2lvbi1h" });
  });

  it("does not fail-open newline, single ampersand, or grouped lifecycle commands", () => {
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "echo ready\ndeft session:start" },
      }),
    ).toBe("session:start");
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "echo ready & deft session:start" },
      }),
    ).toBe("session:start");
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "(deft session:start)" },
      }),
    ).toBe("session:start");
    expect(
      exactLifecycleCommandVerb({
        tool_name: "Bash",
        tool_input: { command: "(deft session:start)" },
      }),
    ).toBeNull();
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command: "(deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h)",
        },
      }),
    ).toEqual({ status: "present", sessionId: "host:claude:v1:c2Vzc2lvbi1h" });
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command: "echo ready & deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h",
        },
      }),
    ).toEqual({ status: "present", sessionId: "host:claude:v1:c2Vzc2lvbi1h" });
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command: "echo ready\ndeft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h",
        },
      }),
    ).toEqual({ status: "present", sessionId: "host:claude:v1:c2Vzc2lvbi1h" });
  });

  it("does not fail-open brace-group or then-branch lifecycle commands", () => {
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "{ deft session:start; }" },
      }),
    ).toBe("session:start");
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "if true; then deft session:start; fi" },
      }),
    ).toBe("session:start");
    expect(
      exactLifecycleCommandVerb({
        tool_name: "Bash",
        tool_input: { command: "{ deft session:start; }" },
      }),
    ).toBeNull();
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command: "{ deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h; }",
        },
      }),
    ).toEqual({ status: "present", sessionId: "host:claude:v1:c2Vzc2lvbi1h" });
    expect(
      inspectHintedLifecycleSessionId({
        tool_name: "Bash",
        tool_input: {
          command: "if true; then deft session:start --session-id=host:claude:v1:c2Vzc2lvbi1h; fi",
        },
      }),
    ).toEqual({ status: "present", sessionId: "host:claude:v1:c2Vzc2lvbi1h" });
  });

  it("does not treat argument-position deft as a lifecycle invocation", () => {
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "echo deft session:start" },
      }),
    ).toBeNull();
    expect(
      hintUninspectableLifecycleCommand({
        tool_name: "Bash",
        tool_input: { command: "grep deft session:start file" },
      }),
    ).toBeNull();
  });
});

describe("Pi gated DECLARED_IDENTITY_HOST_PRESENCE (#7772 / #7753)", () => {
  it("hookless Pi still mints when .pi/ deposit is absent and never reads PI_SESSION_ID as host-env", () => {
    const root = mkdtempSync(join(tmpdir(), "occ-pi-hookless-"));
    try {
      expect(HOST_ENV_IDENTITY_VARIABLES).toEqual(["GROK_SESSION_ID"]);
      const env = { PI_CODING_AGENT: "1", PI_SESSION_ID: "pi-session-42" };
      expect(detectDeclaredIdentityHosts(env)).toEqual([]);
      expect(detectDeclaredIdentityHosts(env, { projectRoot: root })).toEqual([]);
      const claim = resolveOccupancySessionClaim({
        projectRoot: root,
        env,
        newSessionId: () => "hookless-pi-minted-uuid",
      });
      expect(claim.status).toBe("ok");
      if (claim.status !== "ok") return;
      expect(claim.provenance).toBe("minted");
      expect(claim.sessionId).toBe("hookless-pi-minted-uuid");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("admitted + deposited Pi registers in DECLARED_IDENTITY_HOST_PRESENCE and refuses mint with print companion", () => {
    const root = mkdtempSync(join(tmpdir(), "occ-pi-deposited-"));
    try {
      mkdirSync(join(root, ".pi", "extensions"), { recursive: true });
      writeFileSync(join(root, ".pi", "extensions", "deft-directive.js"), "// spawner\n", "utf8");
      writeFileSync(join(root, ".pi", "deft-hook.mjs"), "// outer\n", "utf8");
      const env = { PI_CODING_AGENT: "1", PI_SESSION_ID: "pi-session-99" };
      expect(detectDeclaredIdentityHosts(env, { projectRoot: root })).toEqual(["pi"]);
      expect(
        detectDeclaredIdentityHosts(env, { projectRoot: root, piDepositAdmitted: false }),
      ).toEqual([]);
      const expectedOwner = canonicalHostSessionId("pi", "pi-session-99");
      expect(printCompanionHostOwner("pi", env)).toBe(expectedOwner);
      const claim = resolveOccupancySessionClaim({
        projectRoot: root,
        env,
        newSessionId: () => "must-not-mint",
      });
      expect(claim.status).toBe("refuse-mint");
      if (claim.status !== "refuse-mint") return;
      expect(claim.hosts).toEqual(["pi"]);
      expect(claim.suggestedSessionId).toBe(expectedOwner);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
