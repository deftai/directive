import { describe, expect, it } from "vitest";
import { type BumpChangeEntry, matchReleaseBumpSet, type RecordedBumpPath } from "./match.js";

const BASE = "a".repeat(40);
const recorded: RecordedBumpPath[] = [
  { path: "package.json", blob: "b1".padEnd(40, "0"), mode: "100644" },
  { path: "pnpm-lock.yaml", blob: "b2".padEnd(40, "0"), mode: "100644" },
];

function entries(extra: BumpChangeEntry[] = []): BumpChangeEntry[] {
  return [
    ...recorded.map((r) => ({ path: r.path, kind: "M", mode: r.mode, blob: r.blob })),
    ...extra,
  ];
}

const run = (e: BumpChangeEntry[], parentSha = BASE) =>
  matchReleaseBumpSet({ baseSha: BASE, parentSha, recorded, entries: e });

describe("matchReleaseBumpSet (#6235 B4 one rule)", () => {
  it("matches the exact recorded set without a changelog entry", () => {
    expect(run(entries())).toEqual({ ok: true, changelogPath: null });
  });

  it("matches the recorded set with one free changelog entry", () => {
    const fragment = {
      path: "changelog.d/6235-bump.md",
      kind: "A",
      mode: "100644",
      blob: "c".repeat(40),
    };
    expect(run(entries([fragment]))).toEqual({ ok: true, changelogPath: fragment.path });
    const edit = { path: "CHANGELOG.md", kind: "M", mode: "100644", blob: "d".repeat(40) };
    expect(run(entries([edit]))).toEqual({ ok: true, changelogPath: "CHANGELOG.md" });
  });

  it("refuses when the parent is not the recorded base", () => {
    const out = run(entries(), "f".repeat(40));
    expect(out.ok).toBe(false);
  });

  it("refuses any other added path", () => {
    const out = run(
      entries([{ path: "src/x.ts", kind: "A", mode: "100644", blob: "e".repeat(40) }]),
    );
    expect(out).toMatchObject({ ok: false });
    expect((out as { reason: string }).reason).toMatch(/neither a recorded path nor a changelog/);
  });

  it("refuses two changelog entries", () => {
    const a = { path: "changelog.d/a.md", kind: "A", mode: "100644", blob: "c".repeat(40) };
    const b = { path: "changelog.d/b.md", kind: "A", mode: "100644", blob: "d".repeat(40) };
    expect(run(entries([a, b])).ok).toBe(false);
  });

  it("refuses a recorded path whose blob or mode differs (a changed scripts entry)", () => {
    const changedBlob = entries().map((e) =>
      e.path === "package.json" ? { ...e, blob: "9".repeat(40) } : e,
    );
    expect(run(changedBlob).ok).toBe(false);
    const changedMode = entries().map((e) =>
      e.path === "package.json" ? { ...e, mode: "100755" } : e,
    );
    expect(run(changedMode).ok).toBe(false);
  });

  it("refuses a recorded path that is missing, deleted or duplicated", () => {
    expect(run(entries().slice(1)).ok).toBe(false);
    expect(run(entries().map((e) => ({ ...e, kind: "D" }))).ok).toBe(false);
    expect(run([...entries(), entries()[0] as BumpChangeEntry]).ok).toBe(false);
  });

  it("refuses an irregular changelog entry (mode or kind)", () => {
    const exec = { path: "changelog.d/x.md", kind: "A", mode: "100755", blob: "c".repeat(40) };
    expect(run(entries([exec])).ok).toBe(false);
    const del = { path: "changelog.d/x.md", kind: "D", mode: "000000", blob: "0".repeat(40) };
    expect(run(entries([del])).ok).toBe(false);
  });

  it("refuses a use record that names one path twice", () => {
    const twice = [...recorded, recorded[0] as RecordedBumpPath];
    expect(
      matchReleaseBumpSet({ baseSha: BASE, parentSha: BASE, recorded: twice, entries: entries() })
        .ok,
    ).toBe(false);
  });

  it("refuses an empty record", () => {
    expect(
      matchReleaseBumpSet({ baseSha: BASE, parentSha: BASE, recorded: [], entries: [] }).ok,
    ).toBe(false);
  });
});
