import { describe, expect, it } from "vitest";
import { loadStoryWriteFenceFromMergeBase } from "../policy/write-fence.js";
import { memoizeGitRunner } from "../session/git.js";
import {
  isAbsoluteFencePath,
  parseWin32AbsolutePath,
  resolveWin32FenceMembership,
  verifyWin32NoLinkIdentity,
  type Win32FenceIdentitySeams,
  type Win32LstatLike,
} from "./win32-fence-identity.js";

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

const NOT_LINK: Win32LstatLike = { isSymbolicLink: () => false };
const IS_LINK: Win32LstatLike = { isSymbolicLink: () => true };

interface MockFsSpec {
  readonly dirs: Readonly<Record<string, readonly string[]>>;
  readonly links?: ReadonlySet<string>;
  readonly errors?: Readonly<Record<string, string>>;
  readonly shortMap?: Readonly<Record<string, string>>;
  readonly caseSensitiveDirs?: ReadonlySet<string>;
}

/**
 * Deterministic off-Windows virtual filesystem implementing Windows volume/UNC
 * lstat/readdir/realpath semantics, including optional per-dir case sensitivity,
 * 8.3 short names, junctions/symlinks, dangling links, and errno injection.
 */
function makeMockWin32Seams(spec: MockFsSpec): Win32FenceIdentitySeams {
  const norm = (p: string): string => p.replace(/\//g, "\\").replace(/\\+$/, "") || "\\";
  const dirKey = (p: string): string => {
    const n = norm(p);
    return n.endsWith(":") ? `${n}\\` : n;
  };
  const links = new Set([...(spec.links ?? [])].map((p) => norm(p).toLowerCase()));
  const errors = new Map(
    Object.entries(spec.errors ?? {}).map(([k, v]) => [norm(k).toLowerCase(), v]),
  );
  const shortMap = new Map(
    Object.entries(spec.shortMap ?? {}).map(([k, v]) => [norm(k).toLowerCase(), v]),
  );
  const csDirs = new Set([...(spec.caseSensitiveDirs ?? [])].map((p) => dirKey(p).toLowerCase()));

  const findDirEntries = (dirPath: string): readonly string[] | undefined => {
    const key = dirKey(dirPath);
    if (key in spec.dirs) return spec.dirs[key];
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(spec.dirs)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };

  return {
    platform: "win32",
    lstat: (raw: string) => {
      const n = norm(raw);
      const lower = n.toLowerCase();
      const errCode = errors.get(lower);
      if (errCode !== undefined) throw makeErrno(errCode);
      if (links.has(lower)) return IS_LINK;
      if (shortMap.has(lower)) return NOT_LINK;
      const lastSlash = n.lastIndexOf("\\");
      if (lastSlash < 0) throw makeErrno("ENOENT");
      const parent = dirKey(n.slice(0, lastSlash));
      const base = n.slice(lastSlash + 1);
      const entries = findDirEntries(parent);
      if (entries === undefined) throw makeErrno("ENOENT");
      if (entries.includes(base)) return NOT_LINK;
      if (!csDirs.has(parent.toLowerCase())) {
        if (entries.some((e) => e.toLowerCase() === base.toLowerCase())) {
          return NOT_LINK;
        }
      }
      throw makeErrno("ENOENT");
    },
    readdir: (raw: string) => {
      const entries = findDirEntries(raw);
      if (entries === undefined) throw makeErrno("ENOENT");
      return entries;
    },
    realpath: (raw: string) => {
      const n = norm(raw);
      const mapped = shortMap.get(n.toLowerCase());
      if (mapped !== undefined) return mapped;
      throw makeErrno("ENOENT");
    },
  };
}

describe("win32-fence-identity (#7755)", () => {
  it("parses drive and UNC absolute paths and rejects extended/device or relative paths", () => {
    expect(isAbsoluteFencePath("C:\\repo\\a.json")).toBe(true);
    expect(isAbsoluteFencePath("\\\\srv\\share\\repo\\a.json")).toBe(true);
    expect(isAbsoluteFencePath("/unix/repo/a.json")).toBe(true);
    expect(isAbsoluteFencePath("xbrief/active/a.json")).toBe(false);

    expect(parseWin32AbsolutePath("c:\\Repo\\a.json")).toEqual({
      volumeKey: "C:\\",
      anchor: "C:\\",
      segments: ["Repo", "a.json"],
    });
    expect(parseWin32AbsolutePath("\\\\Srv\\Share\\Repo\\a.json")).toEqual({
      volumeKey: "\\\\srv\\share\\",
      anchor: "\\\\Srv\\Share\\",
      segments: ["Repo", "a.json"],
    });
    expect(parseWin32AbsolutePath("\\\\?\\C:\\Repo\\a.json")).toBeNull();
    expect(parseWin32AbsolutePath("relative\\a.json")).toBeNull();
  });

  it("(a) admits matching-spelling non-link paths and (b) expands junction-free 8.3 short names", () => {
    const seams = makeMockWin32Seams({
      dirs: {
        "C:\\": ["Users"],
        "C:\\Users": ["runneradmin"],
        "C:\\Users\\runneradmin": ["repo"],
        "C:\\Users\\runneradmin\\repo": ["xbrief"],
        "C:\\Users\\runneradmin\\repo\\xbrief": ["active"],
        "C:\\Users\\runneradmin\\repo\\xbrief\\active": ["story.xbrief.json"],
      },
      shortMap: {
        "C:\\Users\\RUNNER~1": "C:\\Users\\runneradmin",
      },
    });

    // (a) Exact matching spelling
    expect(
      resolveWin32FenceMembership(
        "C:\\Users\\runneradmin\\repo",
        "C:\\Users\\runneradmin\\repo\\xbrief\\active\\story.xbrief.json",
        seams,
      ),
    ).toEqual({ kind: "in-root", rel: "xbrief/active/story.xbrief.json" });

    // (b) 8.3 short root vs long scopePath (and vice versa) on junction-free path
    expect(
      resolveWin32FenceMembership(
        "C:\\Users\\RUNNER~1\\repo",
        "C:\\Users\\runneradmin\\repo\\xbrief\\active\\story.xbrief.json",
        seams,
      ),
    ).toEqual({ kind: "in-root", rel: "xbrief/active/story.xbrief.json" });

    // UNC share path works too
    const uncSeams = makeMockWin32Seams({
      dirs: {
        "\\\\srv\\share\\": ["repo"],
        "\\\\srv\\share\\repo": ["xbrief"],
        "\\\\srv\\share\\repo\\xbrief": ["a.json"],
      },
    });
    expect(
      resolveWin32FenceMembership(
        "\\\\SRV\\SHARE\\repo",
        "\\\\srv\\share\\repo\\xbrief\\a.json",
        uncSeams,
      ),
    ).toEqual({ kind: "in-root", rel: "xbrief/a.json" });
  });

  it("(c) refuses mismatched junction alias and (g) refuses outside junction remapping a subpath", () => {
    const seams = makeMockWin32Seams({
      dirs: {
        "C:\\": ["real", "junc", "sub-junc"],
        "C:\\real": ["repo"],
        "C:\\real\\repo": ["xbrief"],
        "C:\\real\\repo\\xbrief": ["story.xbrief.json"],
      },
      links: new Set(["C:\\junc", "C:\\sub-junc"]),
    });

    const aliasRes = resolveWin32FenceMembership(
      "C:\\real\\repo",
      "C:\\junc\\xbrief\\story.xbrief.json",
      seams,
    );
    expect(aliasRes.kind).toBe("unreadable");

    const remapRes = resolveWin32FenceMembership(
      "C:\\real\\repo",
      "C:\\sub-junc\\story.xbrief.json",
      seams,
    );
    expect(remapRes.kind).toBe("unreadable");

    // Through loadStoryWriteFenceFromMergeBase with injectable seams (runs off-Windows too!)
    const fence = loadStoryWriteFenceFromMergeBase(
      "C:\\real\\repo",
      "C:\\sub-junc\\story.xbrief.json",
      seams,
    );
    expect(fence.fileScope).toEqual([]);
    expect(fence.unreadableDetail).toMatch(/symlink or junction/i);
  });

  it("(d) classifies verified non-link outside paths (including clean ENOENT) as outside, never unreadable", () => {
    const seams = makeMockWin32Seams({
      dirs: {
        "C:\\": ["repo", "other"],
        "C:\\repo": ["xbrief"],
        "C:\\other": [],
      },
    });

    expect(
      resolveWin32FenceMembership("C:\\repo", "C:\\other\\missing.xbrief.json", seams),
    ).toEqual({ kind: "outside" });

    const fence = loadStoryWriteFenceFromMergeBase(
      "C:\\repo",
      "C:\\other\\missing.xbrief.json",
      seams,
    );
    expect(fence.fileScope).toEqual([]);
    expect(fence.unreadableDetail).toBeUndefined();
  });

  it("(e) preserves matching-spelling junction checkouts while (f/C1) refusing lexically nested links below root", () => {
    const seams = makeMockWin32Seams({
      dirs: {
        "C:\\": ["junc-checkout"],
        "C:\\junc-checkout": ["xbrief", "nested-link"],
        "C:\\junc-checkout\\xbrief": ["story.xbrief.json"],
      },
      links: new Set(["C:\\junc-checkout", "C:\\junc-checkout\\nested-link"]),
    });

    // (e) Matching root spelling keeps accepted junction checkout
    expect(
      resolveWin32FenceMembership(
        "C:\\junc-checkout",
        "C:\\junc-checkout\\xbrief\\story.xbrief.json",
        seams,
      ),
    ).toEqual({ kind: "in-root", rel: "xbrief/story.xbrief.json" });

    // (f / C1) Lexically nested link below root fails closed even with matching root spelling
    const nested = resolveWin32FenceMembership(
      "C:\\junc-checkout",
      "C:\\junc-checkout\\nested-link\\story.xbrief.json",
      seams,
    );
    expect(nested.kind).toBe("unreadable");
  });

  it("(h / C1) keeps case-distinct NTFS sibling roots Foo vs foo distinct and refuses ambiguous case", () => {
    const seams = makeMockWin32Seams({
      dirs: {
        "C:\\": ["dir"],
        "C:\\dir": ["Foo", "foo"],
        "C:\\dir\\Foo": ["xbrief"],
        "C:\\dir\\foo": ["xbrief"],
        "C:\\dir\\foo\\xbrief": ["story.xbrief.json"],
      },
      caseSensitiveDirs: new Set(["C:\\dir"]),
    });

    // Exact sibling Foo vs foo never collide
    expect(
      resolveWin32FenceMembership("C:\\dir\\Foo", "C:\\dir\\foo\\xbrief\\story.xbrief.json", seams),
    ).toEqual({ kind: "outside" });

    // Ambiguous spelling on a case-insensitive dir where both Foo and foo exist fails closed
    const ambigSeams = makeMockWin32Seams({
      dirs: {
        "C:\\": ["dir"],
        "C:\\dir": ["Foo", "foo"],
      },
    });
    const ambig = resolveWin32FenceMembership(
      "C:\\dir\\Foo",
      "C:\\dir\\FOO\\xbrief\\story.xbrief.json",
      ambigSeams,
    );
    expect(ambig.kind).toBe("unreadable");
  });

  it("fails closed on dangling links, ENOTDIR, ELOOP, EACCES, EPERM, unknown errors, and 8.3 parent escapes", () => {
    for (const code of ["ENOTDIR", "ELOOP", "EACCES", "EPERM", "EIO"]) {
      const errSeams = makeMockWin32Seams({
        dirs: { "C:\\": ["repo", "other"] },
        errors: { "C:\\other\\bad": code },
      });
      const res = resolveWin32FenceMembership("C:\\repo", "C:\\other\\bad\\a.json", errSeams);
      expect(res.kind, `expected unreadable for ${code}`).toBe("unreadable");

      const fence = loadStoryWriteFenceFromMergeBase(
        "C:\\repo",
        "C:\\other\\bad\\a.json",
        errSeams,
      );
      expect(fence.unreadableDetail, `expected unreadableFence for ${code}`).toContain(code);
    }

    // Dangling link: lstat sees isSymbolicLink() === true even though realpath throws ENOENT
    const danglingSeams = makeMockWin32Seams({
      dirs: { "C:\\": ["repo", "dangling"] },
      links: new Set(["C:\\dangling"]),
    });
    expect(
      resolveWin32FenceMembership("C:\\repo", "C:\\dangling\\a.json", danglingSeams).kind,
    ).toBe("unreadable");

    // 8.3 expansion escaping verified parent is refused
    const escape83Seams = makeMockWin32Seams({
      dirs: {
        "C:\\": ["Users", "Evil"],
        "C:\\Users": ["realuser"],
      },
      shortMap: {
        "C:\\Users\\REALUS~1": "C:\\Evil\\realuser",
      },
    });
    expect(
      resolveWin32FenceMembership(
        "C:\\Users\\REALUS~1",
        "C:\\Users\\realuser\\a.json",
        escape83Seams,
      ).kind,
    ).toBe("unreadable");
  });

  it("preserves byte-identical POSIX behavior under platform='linux' seam", () => {
    const linuxFence = loadStoryWriteFenceFromMergeBase(
      "/nonexistent-repo-root",
      "/elsewhere/outside.xbrief.json",
      {
        platform: "linux",
        lstat: () => {
          throw new Error("lstat must never be called on POSIX");
        },
        readdir: () => {
          throw new Error("readdir must never be called on POSIX");
        },
      },
    );
    expect(linuxFence).toEqual({ fileScope: [], denyPaths: [] });
  });

  it("memoizeGitRunner coalesces junction-free 8.3 <-> long spellings and bypasses memo + coalesced probe on links", () => {
    const seams = makeMockWin32Seams({
      dirs: {
        "C:\\": ["Users", "junc-repo"],
        "C:\\Users": ["runneradmin"],
        "C:\\Users\\runneradmin": ["repo"],
      },
      links: new Set(["C:\\junc-repo"]),
      shortMap: {
        "C:\\Users\\RUNNER~1": "C:\\Users\\runneradmin",
      },
    });

    expect(verifyWin32NoLinkIdentity("C:\\Users\\RUNNER~1\\repo", seams)).toEqual({
      kind: "ok",
      canonical: "C:\\Users\\runneradmin\\repo",
    });
    expect(verifyWin32NoLinkIdentity("C:\\junc-repo", seams).kind).toBe("unreadable");

    const calls: string[][] = [];
    const runner = memoizeGitRunner((root, args) => {
      calls.push([root, ...args]);
      return { code: 0, stdout: "deadbeef", stderr: "" };
    }, seams);

    // Junction-free 8.3 and long share one memo entry
    expect(runner("C:\\Users\\RUNNER~1\\repo", ["rev-parse", "HEAD"]).stdout).toBe("deadbeef");
    expect(runner("C:\\Users\\runneradmin\\repo", ["rev-parse", "HEAD"]).stdout).toBe("deadbeef");
    expect(calls).toHaveLength(1);

    // Link root bypasses cache lookup, insertion, and coalesced probe every time
    expect(runner("C:\\junc-repo", ["rev-parse", "--verify", "HEAD"]).stdout).toBe("deadbeef");
    expect(runner("C:\\junc-repo", ["rev-parse", "--verify", "HEAD"]).stdout).toBe("deadbeef");
    expect(calls).toHaveLength(3);
  });
});
