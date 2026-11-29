import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentsRefreshPlan, payloadIsOwnGitRoot } from "@deftai/directive-core/platform";
import {
  applyingHostPath,
  applyWorktreeOccupancy,
  readApplyingHost,
} from "@deftai/directive-core/session";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs, run } from "./session-start.js";

const temps: string[] = [];
afterEach(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
  temps.length = 0;
  vi.unstubAllEnvs();
});

describe("session-start parseArgs", () => {
  const emptyDial = {
    ceremonyDialInputs: { taskSize: null, modelTier: null, projectShape: null },
    ceremonyDepthOverride: null,
    effortBudgetHost: {},
    compact: false,
    verbose: false,
    steal: false,
    confirm: false,
    occupant: null,
    posture: null,
    primaryClaimException: null,
    sessionId: null,
    deferOwedReason: null,
  };

  it("defaults project root to cwd", () => {
    expect(parseArgs([])).toEqual({
      projectRoot: ".",
      deferValues: [],
      emitJson: false,
      noHistory: false,
      readOnly: false,
      withNetwork: false,
      ceremonyTier: "cold",
      ...emptyDial,
    });
  });

  it("parses --project-root, --defer, --json, and --no-history", () => {
    expect(
      parseArgs([
        "--project-root",
        "/tmp/proj",
        "--defer",
        "doctor=postponed",
        "--json",
        "--no-history",
      ]),
    ).toEqual({
      projectRoot: "/tmp/proj",
      deferValues: ["doctor=postponed"],
      emitJson: true,
      noHistory: true,
      readOnly: false,
      withNetwork: false,
      ceremonyTier: "cold",
      ...emptyDial,
    });
  });

  it("accepts equals-form flags", () => {
    expect(parseArgs(["--project-root=/x", "--defer=cache_fresh=later"])).toEqual({
      projectRoot: "/x",
      deferValues: ["cache_fresh=later"],
      emitJson: false,
      noHistory: false,
      readOnly: false,
      withNetwork: false,
      ceremonyTier: "cold",
      ...emptyDial,
    });
  });

  it("parses --posture=requirements", () => {
    expect(parseArgs(["--posture=requirements"]).posture).toBe("requirements");
    expect(parseArgs(["--posture", "requirements"]).posture).toBe("requirements");
    expect(parseArgs(["--posture=docs"]).error).toMatch(/scratch-only/);
    expect(parseArgs(["--posture=requirement"]).error).toMatch(/closed set/);
  });

  it("parses --read-only", () => {
    expect(parseArgs(["--read-only", "--project-root", "/x"])).toEqual({
      projectRoot: "/x",
      deferValues: [],
      emitJson: false,
      noHistory: false,
      readOnly: true,
      withNetwork: false,
      ceremonyTier: "cold",
      ...emptyDial,
    });
  });

  it("skips a lone -- separator before flags (#3914)", () => {
    expect(parseArgs(["--", "--read-only"])).toEqual(parseArgs(["--read-only"]));
    expect(parseArgs(["--", "--read-only"]).readOnly).toBe(true);
    expect(parseArgs(["--", "--read-only"]).error).toBeUndefined();
    expect(parseArgs(["--", "--compact"])).toEqual(parseArgs(["--compact"]));
    expect(parseArgs(["--"])).toEqual(parseArgs([]));
    expect(parseArgs(["--", "--nope"]).error).toContain("unrecognized argument");
  });

  it("parses occupancy steal flags (#3433)", () => {
    expect(
      parseArgs(["--steal", "--confirm", "--occupant", "abc", "--project-root", "/x"]),
    ).toEqual({
      projectRoot: "/x",
      deferValues: [],
      emitJson: false,
      noHistory: false,
      readOnly: false,
      withNetwork: false,
      ceremonyTier: "cold",
      ...emptyDial,
      steal: true,
      confirm: true,
      occupant: "abc",
    });
  });

  it("parses an explicit lifecycle session identity (#3611)", () => {
    expect(parseArgs(["--session-id", "host:codex:v1:c2Vzc2lvbg"])).toMatchObject({
      sessionId: "host:codex:v1:c2Vzc2lvbg",
    });
    expect(parseArgs(["--session-id=host:claude:v1:c2Vzc2lvbg"])).toMatchObject({
      sessionId: "host:claude:v1:c2Vzc2lvbg",
    });
  });

  it("rejects a missing or blank lifecycle session identity (#3611)", () => {
    expect(parseArgs(["--session-id"]).error).toContain("expected one argument");
    expect(parseArgs(["--session-id", "--read-only"]).error).toContain("expected one argument");
    expect(parseArgs(["--session-id="]).error).toContain("non-empty");
    expect(parseArgs(["--session-id=--read-only"]).error).toContain("non-empty");
    expect(parseArgs(["--session-id", "   "]).error).toContain("non-empty");
  });

  it("does not let a preceding value flag swallow the explicit session ID", () => {
    const sessionId = "--session-id=host:codex:v1:c2Vzc2lvbi1h";
    expect(parseArgs(["--occupant", sessionId]).error).toContain(
      "--occupant: expected one argument",
    );
    expect(parseArgs(["--project-root", sessionId]).error).toContain(
      "--project-root: expected one argument",
    );
  });

  it("parses --compact (#3286) and --verbose (#4966)", () => {
    expect(parseArgs(["--compact", "--project-root", "/x"])).toEqual({
      projectRoot: "/x",
      deferValues: [],
      emitJson: false,
      noHistory: false,
      readOnly: false,
      withNetwork: false,
      ceremonyTier: "cold",
      ...emptyDial,
      compact: true,
    });
    expect(parseArgs(["--verbose", "--project-root", "/x"])).toEqual({
      projectRoot: "/x",
      deferValues: [],
      emitJson: false,
      noHistory: false,
      readOnly: false,
      withNetwork: false,
      ceremonyTier: "cold",
      ...emptyDial,
      verbose: true,
    });
  });

  it("parses --with-network (#2991)", () => {
    expect(parseArgs(["--with-network", "--json"])).toEqual({
      projectRoot: ".",
      deferValues: [],
      emitJson: true,
      noHistory: false,
      readOnly: false,
      withNetwork: true,
      ceremonyTier: "cold",
      ...emptyDial,
    });
  });

  it("parses --rearm and --tier=rearm (#2992)", () => {
    expect(parseArgs(["--rearm"]).ceremonyTier).toBe("rearm");
    expect(parseArgs(["--tier", "rearm"]).ceremonyTier).toBe("rearm");
    expect(parseArgs(["--tier=rearm"]).ceremonyTier).toBe("rearm");
    expect(parseArgs(["--tier=cold"]).ceremonyTier).toBe("cold");
  });

  it("parses --max-turns / --max-budget / --hard-budget (#3266)", () => {
    expect(parseArgs(["--max-turns", "120"]).effortBudgetHost).toEqual({ maxTurns: 120 });
    expect(
      parseArgs(["--max-turns=40", "--max-budget=5", "--hard-budget"]).effortBudgetHost,
    ).toEqual({
      maxTurns: 40,
      maxBudget: 5,
      hardBudget: true,
    });
    expect(parseArgs(["--max-turns", "nope"]).error).toMatch(/non-negative number/);
  });

  it("parses ceremony dial inputs (#3214)", () => {
    const parsed = parseArgs([
      "--task-size",
      "S",
      "--model-tier=frontier",
      "--project-shape",
      "project",
      "--ceremony-depth=rapid",
    ]);
    expect(parsed.ceremonyDialInputs).toEqual({
      taskSize: "S",
      modelTier: "frontier",
      projectShape: "project",
    });
    expect(parsed.ceremonyDepthOverride).toBe("rapid");
  });

  it("rejects invalid --tier values", () => {
    expect(parseArgs(["--tier", "hot"]).error).toContain("expected cold|rearm");
    expect(parseArgs(["--tier"]).error).toContain("expected one argument");
  });

  it("parses --primary-claim-exception closed enum (#4266)", () => {
    expect(parseArgs(["--primary-claim-exception", "release-cut"]).primaryClaimException).toBe(
      "release-cut",
    );
    expect(parseArgs(["--primary-claim-exception=policy-restore"]).primaryClaimException).toBe(
      "policy-restore",
    );
    expect(
      parseArgs(["--primary-claim-exception=operator-default-branch"]).primaryClaimException,
    ).toBe("operator-default-branch");
  });

  it("fails closed on unknown --primary-claim-exception (#4266)", () => {
    expect(parseArgs(["--primary-claim-exception", "please"]).error).toContain(
      "expected release-cut|policy-restore|operator-default-branch",
    );
    expect(parseArgs(["--primary-claim-exception"]).error).toContain("expected one argument");
    expect(parseArgs(["--primary-claim-exception="]).error).toContain("expected one argument");
  });

  it("rejects unknown flags", () => {
    expect(parseArgs(["--nope"]).error).toContain("unrecognized argument");
  });

  it("requires a value after --project-root", () => {
    expect(parseArgs(["--project-root"]).error).toContain("expected one argument");
  });

  it("requires a value after --defer", () => {
    expect(parseArgs(["--defer"]).error).toContain("expected one argument");
  });
});

describe("session-start run", () => {
  it("returns 2 for parse errors", () => {
    const prevStderr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(run(["--defer"])).toBe(2);
      expect(run(["--primary-claim-exception", "please"])).toBe(2);
    } finally {
      process.stderr.write = prevStderr;
    }
  });

  it("prints usage and exits 0 for a sole --help / -h before any write (#7579)", () => {
    const prevStdout = process.stdout.write.bind(process.stdout);
    let out = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      for (const argv of [["--help"], ["-h"], ["--", "--help"]]) {
        out = "";
        expect(run(argv)).toBe(0);
        expect(out).toContain("Usage: deft session:start");
        expect(out).toContain("without writing occupancy, applying-host or ritual state");
      }
    } finally {
      process.stdout.write = prevStdout;
    }
  });

  it("keeps help combined with another argument an unrecognized-argument error (#7579)", () => {
    const prevStderr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(run(["--help", "--read-only"])).toBe(2);
    } finally {
      process.stderr.write = prevStderr;
    }
  });

  it("returns 2 for invalid defer tokens", () => {
    const prevStderr = process.stderr.write.bind(process.stderr);
    let err = "";
    process.stderr.write = ((chunk: string | Uint8Array) => {
      err += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(run(["--defer", "not-a-valid-step"])).toBe(2);
      expect(err.length).toBeGreaterThan(0);
    } finally {
      process.stderr.write = prevStderr;
    }
  });

  it("writes quiet read-only go-signal by default; ceremony behind --verbose (#4966)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-session-start-ro-"));
    temps.push(root);
    mkdirSync(join(root, "xbrief"), { recursive: true });
    writeFileSync(
      join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      `${JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "T", status: "running", items: [] } })}\n`,
      "utf8",
    );
    const prevStdout = process.stdout.write.bind(process.stdout);
    const prevStderr = process.stderr.write.bind(process.stderr);
    let out = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const code = run(["--project-root", root, "--read-only", "--no-history"]);
      expect(code).toBe(0);
      expect(out).toContain("[deft session] ready=true posture=read-only");
      expect(out).not.toContain("[deft environment] os=");
      expect(out).not.toContain("session ritual recorded");

      out = "";
      const verboseCode = run(["--project-root", root, "--read-only", "--no-history", "--verbose"]);
      expect(verboseCode).toBe(0);
      expect(out).toContain("[deft environment] os=");
      expect(out).toContain("read-only session posture");
    } finally {
      process.stdout.write = prevStdout;
      process.stderr.write = prevStderr;
    }
  });

  it("read-only with canonical --session-id publishes applying-host (#5676)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-session-start-ah-"));
    temps.push(root);
    mkdirSync(join(root, "xbrief"), { recursive: true });
    writeFileSync(
      join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      `${JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "T", status: "running", items: [] } })}\n`,
      "utf8",
    );
    const owner = "host:cursor:v1:ZGNkNmQzNGMtNWUwNy00ZTNjLTg5ZGQtODM0NzFlZTgwZmRm";
    const prevStdout = process.stdout.write.bind(process.stdout);
    const prevStderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(
        run(["--project-root", root, "--read-only", "--no-history", `--session-id=${owner}`]),
      ).toBe(0);
      expect(existsSync(applyingHostPath(root))).toBe(true);
      expect(readApplyingHost(root)).toMatchObject({
        status: "ok",
        record: { applyingHostSessionId: owner, provider: "cursor", transport: "native" },
      });
    } finally {
      process.stdout.write = prevStdout;
      process.stderr.write = prevStderr;
    }
  });

  it("read-only defers applying-host publish in text when live foreign occupant exists (#6101)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-session-start-ah-defer-text-"));
    temps.push(root);
    mkdirSync(join(root, "xbrief"), { recursive: true });
    writeFileSync(
      join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      `${JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "T", status: "running", items: [] } })}\n`,
      "utf8",
    );
    const liveOwner = "host:cursor:v1:ZGNkNmQzNGMtNWUwNy00ZTNjLTg5ZGQtODM0NzFlZTgwZmRm";
    const attempted = "host:claude:v1:c2Vjb25kLWhvc3Q";
    applyWorktreeOccupancy(root, {
      sessionId: liveOwner,
      now: new Date(),
      intent: "mutation",
    });
    const prevStdout = process.stdout.write.bind(process.stdout);
    const prevStderr = process.stderr.write.bind(process.stderr);
    let out = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(
        run(["--project-root", root, "--read-only", "--no-history", `--session-id=${attempted}`]),
      ).toBe(0);
      expect(existsSync(applyingHostPath(root))).toBe(false);
      expect(out).toContain("applying-host publish deferred");
      expect(out).toContain(liveOwner);
      expect(out).toContain("not a conflict recovery");
    } finally {
      process.stdout.write = prevStdout;
      process.stderr.write = prevStderr;
    }
  });

  it("read-only defers applying-host publish in --json when live foreign occupant exists (#6101)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-session-start-ah-defer-json-"));
    temps.push(root);
    mkdirSync(join(root, "xbrief"), { recursive: true });
    writeFileSync(
      join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      `${JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "T", status: "running", items: [] } })}\n`,
      "utf8",
    );
    const liveOwner = "host:cursor:v1:ZGNkNmQzNGMtNWUwNy00ZTNjLTg5ZGQtODM0NzFlZTgwZmRm";
    const attempted = "host:claude:v1:c2Vjb25kLWhvc3Q";
    applyWorktreeOccupancy(root, {
      sessionId: liveOwner,
      now: new Date(),
      intent: "mutation",
    });
    const prevStdout = process.stdout.write.bind(process.stdout);
    const prevStderr = process.stderr.write.bind(process.stderr);
    let out = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(
        run([
          "--project-root",
          root,
          "--read-only",
          "--no-history",
          "--json",
          `--session-id=${attempted}`,
        ]),
      ).toBe(0);
      const payload = JSON.parse(out) as {
        applyingHostPublish?: {
          status: string;
          reason?: string;
          liveSessionId?: string;
          attemptedSessionId?: string;
        };
      };
      expect(payload.applyingHostPublish).toMatchObject({
        status: "deferred",
        reason: "live-foreign-occupant",
        liveSessionId: liveOwner,
        attemptedSessionId: attempted,
      });
      expect(existsSync(applyingHostPath(root))).toBe(false);
    } finally {
      process.stdout.write = prevStdout;
      process.stderr.write = prevStderr;
    }
  });

  it("does not publish applying-host when .no-deft-directive disables session:start", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-session-start-ah-disabled-"));
    temps.push(root);
    writeFileSync(join(root, ".no-deft-directive"), "", "utf8");
    const owner = "host:cursor:v1:ZGNkNmQzNGMtNWUwNy00ZTNjLTg5ZGQtODM0NzFlZTgwZmRm";
    const prevStdout = process.stdout.write.bind(process.stdout);
    const prevStderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(
        run(["--project-root", root, "--read-only", "--no-history", `--session-id=${owner}`]),
      ).toBe(0);
      expect(existsSync(applyingHostPath(root))).toBe(false);
    } finally {
      process.stdout.write = prevStdout;
      process.stderr.write = prevStderr;
    }
  });

  it("writes structured shell orientation in read-only JSON", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-session-start-json-"));
    temps.push(root);
    mkdirSync(join(root, "xbrief"), { recursive: true });
    writeFileSync(
      join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      `${JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "T", status: "running", items: [] } })}\n`,
      "utf8",
    );
    vi.stubEnv("DEFT_EXECUTION_SHELL", "/opt/homebrew/bin/bash");
    vi.stubEnv("SHELL", "/bin/zsh");
    const prevStdout = process.stdout.write.bind(process.stdout);
    let out = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(run(["--project-root", root, "--read-only", "--no-history", "--json"])).toBe(0);
    } finally {
      process.stdout.write = prevStdout;
    }
    const payload = JSON.parse(out) as {
      environment: {
        host_platform: string;
        shell: { name: string; path: string | null; kind: string; source: string };
      };
    };
    expect(payload.environment.shell).toEqual({
      name: "bash",
      path: "/opt/homebrew/bin/bash",
      kind: "execution",
      source: "DEFT_EXECUTION_SHELL",
    });
    expect(payload.environment.host_platform.length).toBeGreaterThan(0);
  });

  it("writes text lines to stdout on success", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-session-start-"));
    temps.push(root);
    mkdirSync(join(root, "xbrief"), { recursive: true });
    writeFileSync(
      join(root, "xbrief", "PROJECT-DEFINITION.xbrief.json"),
      `${JSON.stringify({ xBRIEFInfo: { version: "0.8" }, plan: { title: "T", status: "running", items: [] } })}\n`,
      "utf8",
    );
    const prevStdout = process.stdout.write.bind(process.stdout);
    const prevStderr = process.stderr.write.bind(process.stderr);
    let out = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const code = run(["--project-root", root, "--no-history"]);
      expect([0, 1, 2]).toContain(code);
      if (code === 0) {
        expect(out).toContain("session ritual recorded");
      }
    } finally {
      process.stdout.write = prevStdout;
      process.stderr.write = prevStderr;
    }
  });
});

const SHA_OPEN = "<!-- deft:managed-section v3 -->";
const SHA_CLOSE = "<!-- /deft:managed-section -->";
const SHA_TEMPLATE = `top\n${SHA_OPEN}\n## Section\nrule\n${SHA_CLOSE}\nbottom`;

function gitIn(dir: string, args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=Test", ...args], {
    cwd: dir,
    stdio: "ignore",
    timeout: 10_000,
  });
}

describe("framework SHA own-git-root (#3914)", () => {
  it("nested non-checkout does not stamp an enclosing repository SHA", () => {
    const parent = mkdtempSync(join(tmpdir(), "deft-sha-parent-"));
    temps.push(parent);
    gitIn(parent, ["init", "-q"]);
    gitIn(parent, ["commit", "--allow-empty", "--no-gpg-sign", "-m", "init"]);
    const parentSha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: parent,
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    const nested = join(parent, "vendor", "framework");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "package.json"), JSON.stringify({ version: "0.104.0" }));
    expect(payloadIsOwnGitRoot(nested)).toBe(false);
    expect(payloadIsOwnGitRoot(parent)).toBe(true);
    const plan = agentsRefreshPlan(nested, {
      readTemplate: () => SHA_TEMPLATE,
      readAgents: () => null,
      nowIso: () => "2026-01-01T00:00:00Z",
      newSession: () => "sess0001",
      frameworkRoot: nested,
    });
    expect(plan.sha).toBe("0.104.0");
    expect(plan.sha).not.toBe(parentSha);
    expect(plan.sha).not.toBe("unknown");
  });

  it("own-git-root framework SHA is the short HEAD", () => {
    const dir = mkdtempSync(join(tmpdir(), "deft-sha-own-"));
    temps.push(dir);
    gitIn(dir, ["init", "-q"]);
    gitIn(dir, ["commit", "--allow-empty", "--no-gpg-sign", "-m", "init"]);
    const head = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    const plan = agentsRefreshPlan(dir, {
      readTemplate: () => SHA_TEMPLATE,
      readAgents: () => null,
      nowIso: () => "2026-01-01T00:00:00Z",
      newSession: () => "sess0001",
      frameworkRoot: dir,
    });
    expect(plan.sha).toBe(head);
  });

  it("current managed section reports inventory identity without rewriting (#4246)", () => {
    const dir = mkdtempSync(join(tmpdir(), "deft-sha-current-"));
    temps.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.104.0" }));
    const plan = agentsRefreshPlan(dir, {
      readTemplate: () => SHA_TEMPLATE,
      readAgents: () => SHA_TEMPLATE,
      nowIso: () => "2026-01-01T00:00:00Z",
      newSession: () => "sess0001",
      frameworkRoot: dir,
    });
    expect(plan.state).toBe("current");
    expect(plan.sha).toBe("0.104.0");
    expect(plan.new_content).toBe(SHA_TEMPLATE);
  });
});
