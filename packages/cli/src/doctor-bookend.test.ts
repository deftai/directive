/**
 * Wave 2e launcher doctor bookend tests (AC12.4 / AC14.27 / AC12.5).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runDoctor } from "./bookends.js";
import { EXIT_CODES } from "./constants.js";
import type { ProjectInstallState } from "./pin.js";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      writeOut: (t: string) => {
        out.push(t);
      },
      writeErr: (t: string) => {
        err.push(t);
      },
    },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

function baseState(over: Partial<ProjectInstallState> = {}): ProjectInstallState {
  return {
    pin: { kind: "exact", version: "1.2.3", raw: "1.2.3" },
    installed: null,
    pinMatchesInstalled: false,
    contractSupported: true,
    oldStyle: false,
    ...over,
  };
}

describe("runDoctor launcher basic diagnosis (AC12.4)", () => {
  it("no project → non-zero and names directive install (AC14.27)", () => {
    const c = capture();
    const code = runDoctor(null, null, [], "9.9.9", c.io);
    expect(code).toBe(EXIT_CODES.FAILURE);
    expect(c.err() + c.out()).toMatch(/No Directive project here/);
    expect(c.err() + c.out()).toMatch(/directive install/);
  });

  it("pin kind none under --root is still no project (AC14.27)", () => {
    const c = capture();
    const code = runDoctor(
      "/tmp",
      baseState({ pin: { kind: "none", version: null, raw: null }, pinMatchesInstalled: false }),
      [],
      "9.9.9",
      c.io,
    );
    expect(code).toBe(EXIT_CODES.FAILURE);
    expect(c.err() + c.out()).toMatch(/No Directive project here/);
  });

  it("missing installed runtime → one Next line naming the project install (AC9.7)", () => {
    const c = capture();
    const code = runDoctor("/tmp/proj", baseState(), [], "9.9.9", c.io);
    expect(code).toBe(EXIT_CODES.FAILURE);
    expect(c.out()).toContain(
      "Next: Directive can't run: @deftai/directive-runtime is not installed in this project. Run `npm install` (or `pnpm install --frozen-lockfile`) in a terminal in this project.",
    );
    expect(c.out().match(/^(Next|Recovery):/gm)).toHaveLength(1);
    expect(c.out()).not.toContain("npm i -g @deftai/directive, then");
    expect(c.out()).not.toMatch(/directive-runtime@/);
    expect(c.out()).not.toMatch(/\bnpx\b/);
    expect(c.out()).not.toMatch(/align-pin|accept-engine|DEFT_ACCEPT_ENGINE_SKEW/i);
  });

  it("pin≠installed → reports both versions and AC9.7", () => {
    const c = capture();
    const state = baseState({
      installed: {
        version: "1.0.0",
        contract: 1,
        entryPath: "/tmp/proj/node_modules/@deftai/directive-runtime/dist/bin.js",
        packageJsonPath: "/tmp/proj/node_modules/@deftai/directive-runtime/package.json",
      },
      pinMatchesInstalled: false,
      contractSupported: true,
    });
    const code = runDoctor("/tmp/proj", state, [], "9.9.9", c.io);
    expect(code).toBe(EXIT_CODES.FAILURE);
    expect(c.out()).toMatch(/1\.2\.3/);
    expect(c.out()).toMatch(/1\.0\.0/);
    expect(c.out()).toContain(
      "Next: Directive can't run: the installed @deftai/directive-runtime 1.0.0 is not the pinned 1.2.3.",
    );
    expect(c.out()).not.toContain("npm i -g @deftai/directive, then");
    expect(c.out()).not.toMatch(/directive upgrade/);
  });

  it("pin≠installed with a pnpm lockfile names `pnpm install --frozen-lockfile`", () => {
    const root = mkdtempSync(join(tmpdir(), "doctor-6620-"));
    try {
      writeFileSync(join(root, "pnpm-lock.yaml"), "");
      const c = capture();
      const state = baseState({
        installed: {
          version: "1.0.0",
          contract: 1,
          entryPath: join(root, "node_modules/@deftai/directive-runtime/dist/bin.js"),
          packageJsonPath: join(root, "node_modules/@deftai/directive-runtime/package.json"),
        },
      });
      expect(runDoctor(root, state, [], "9.9.9", c.io)).toBe(EXIT_CODES.FAILURE);
      expect(c.out()).toContain(
        "An agent may run exactly `pnpm install --frozen-lockfile` at the project root.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("runDoctor --json (#6004)", () => {
  const states: Array<[string, string | null, ProjectInstallState | null]> = [
    ["no project", null, null],
    ["old layout", "/tmp/proj", baseState({ oldStyle: true })],
    ["runtime missing", "/tmp/proj", baseState()],
    [
      "pin ≠ installed",
      "/tmp/proj",
      baseState({
        installed: {
          version: "1.0.0",
          contract: 1,
          entryPath: "/tmp/proj/node_modules/@deftai/directive-runtime/dist/bin.js",
          packageJsonPath: "/tmp/proj/node_modules/@deftai/directive-runtime/package.json",
        },
      }),
    ],
  ];
  for (const [label, root, state] of states) {
    it(`${label}: stdout is exactly one JSON document, exit unchanged`, () => {
      const human = capture();
      const humanCode = runDoctor(root, state, [], "9.9.9", human.io);
      const c = capture();
      const code = runDoctor(root, state, ["--json"], "9.9.9", c.io);
      expect(code).toBe(humanCode);
      const parsed = JSON.parse(c.out()) as Record<string, unknown>;
      expect(parsed.entry).toBe("doctor");
      expect(typeof parsed.status).toBe("string");
      expect(c.out().trim().split("\n")).toHaveLength(1);
    });
  }

  it("runtime missing: the JSON names the same next step as the human report", () => {
    const human = capture();
    runDoctor("/tmp/proj", baseState(), [], "9.9.9", human.io);
    const c = capture();
    runDoctor("/tmp/proj", baseState(), ["--json"], "9.9.9", c.io);
    const parsed = JSON.parse(c.out()) as { status: string; recovery: string; pin: string };
    expect(parsed.status).toBe("runtime-missing");
    expect(human.out()).toContain(`Next: ${parsed.recovery}\n`);
    expect(parsed.recovery).not.toContain("npm i -g @deftai/directive, then");
    expect(parsed.pin).toBe("1.2.3");
  });
});
