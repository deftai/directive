import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseSpawnSeatMintArgs, run, SPAWN_SEAT_MINT_HELP } from "./spawn-seat-mint.js";

let root = "";
let dest = "";
let envelope = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "seatcli7411-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "t@t.local");
  git("config", "user.name", "T");
  git("commit", "--allow-empty", "-q", "-m", "init");
  dest = join(root, "wt");
  git("worktree", "add", "--detach", dest, "HEAD");
  envelope = join(root, "env.md");
  writeFileSync(envelope, "Critique only.\n");
}, 120_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("spawn-seat:mint CLI (#7411)", () => {
  it("parses flags, equals form and --json", () => {
    expect(
      parseSpawnSeatMintArgs(["--kind", "critic", "--dest=d", "--envelope", "e.md", "--json"]),
    ).toMatchObject({ kind: "critic", dest: "d", envelope: "e.md", emitJson: true });
    expect(parseSpawnSeatMintArgs(["--bogus"]).error).toContain("unrecognized");
    expect(parseSpawnSeatMintArgs(["--kind"]).error).toContain("needs a value");
  });

  it("prints help and exits 2 on missing required flags", () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(run(["--help"], root)).toBe(0);
    expect(out).toHaveBeenCalledWith(SPAWN_SEAT_MINT_HELP);
    expect(run(["--kind", "critic"], root)).toBe(2);
    expect(err).toHaveBeenCalled();
  });

  it("exits 1 when the Grok session identity is missing", () => {
    vi.stubEnv("GROK_SESSION_ID", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(run(["--kind", "critic", "--dest", dest, "--envelope", envelope], root)).toBe(1);
  });

  it("mints a seat and prints the exact prompt as JSON", () => {
    vi.stubEnv("GROK_SESSION_ID", "grok-cli-session");
    let captured = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      captured += String(chunk);
      return true;
    });
    expect(
      run(["--kind", "review-monitor", "--dest", dest, "--envelope", envelope, "--json"], root),
    ).toBe(0);
    const out = JSON.parse(captured) as { ok: boolean; seat_id: string; prompt: string };
    expect(out.ok).toBe(true);
    expect(out.prompt).toBe(`Read and follow ${out.prompt.slice("Read and follow ".length)}`);
    expect(out.prompt).toContain(`/.deft/spawn-seats/${out.seat_id}/envelope.md`);
    expect(readdirSync(join(root, ".deft", "spawn-seats"))).toContain(out.seat_id);
  });

  it("refuses a non-linked dest with exit 1", () => {
    vi.stubEnv("GROK_SESSION_ID", "grok-cli-session");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(run(["--kind", "critic", "--dest", root, "--envelope", envelope], root)).toBe(1);
  });
});
