import { describe, expect, it } from "vitest";
import {
  type AgyHelperShapeFs,
  agyHelperDirDenial,
  agyToolIsGated,
  readAgyHelperShape,
} from "./agy-helper-shape.js";

/** In-memory fs: `dirs`, `files` (path to text). Keys use the flavor's own spelling. */
function fakeFs(
  dirs: readonly string[],
  files: Readonly<Record<string, string>> = {},
  links: Readonly<Record<string, string>> = {},
): AgyHelperShapeFs {
  const norm = (p: string): string => p.replace(/\\/g, "/").toLowerCase();
  const dirSet = new Set(dirs.map(norm));
  const fileMap = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  const linkMap = new Map(Object.entries(links).map(([k, v]) => [norm(k), v]));
  return {
    realpath: (p) =>
      linkMap.get(norm(p)) ?? (dirSet.has(norm(p)) || fileMap.has(norm(p)) ? p : null),
    kind: (p) => (dirSet.has(norm(p)) ? "dir" : fileMap.has(norm(p)) ? "file" : null),
    readText: (p) => fileMap.get(norm(p)) ?? null,
  };
}

const ID = "6c1f0d3e-1111-4222-8333-444455556666";
const LEAF = "subagent-Coder-self-a1b2c3d4";

interface World {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly folder: string;
  readonly parent: string;
  readonly sep: string;
}

const MAC: World = {
  platform: "darwin",
  home: "/Users/dev",
  folder: "/Users/dev/.gemini/antigravity-cli/worktrees",
  parent: "/private/var/folders/ab/tmp/repo",
  sep: "/",
};
const WIN: World = {
  platform: "win32",
  home: "C:\\Users\\dev",
  folder: "C:\\Users\\dev\\.gemini\\antigravity-cli\\worktrees",
  parent: "C:\\Users\\dev\\src\\repo",
  sep: "\\",
};

function build(w: World, over: { id?: string; leaf?: string } = {}) {
  const id = over.id ?? ID;
  const leaf = over.leaf ?? LEAF;
  const payloadRoot = `${w.folder}${w.sep}${id}${w.sep}${leaf}`;
  const parentGit = `${w.parent}${w.sep}.git`;
  const gitdir = `${parentGit}${w.sep}worktrees${w.sep}${leaf}`;
  const dirs = [w.folder, `${w.folder}${w.sep}${id}`, payloadRoot, w.parent, parentGit, gitdir];
  const files: Record<string, string> = {
    [`${payloadRoot}${w.sep}.git`]: `gitdir: ${gitdir}\n`,
    [`${gitdir}${w.sep}commondir`]: "../..\n",
  };
  const fs = fakeFs(dirs, files);
  const payload = (extra: Record<string, unknown> = {}) => ({
    cwd: payloadRoot,
    workspacePaths: [payloadRoot, w.parent],
    ...extra,
  });
  return { fs, payloadRoot, payload, dirs, files, gitdir };
}

describe.each([
  ["macOS", MAC],
  ["win32", WIN],
])("readAgyHelperShape (%s)", (_name, w) => {
  const read = (payload: unknown, fs: AgyHelperShapeFs) =>
    readAgyHelperShape(payload, { home: w.home, platform: w.platform, fs });

  it("accepts the observed helper shape", () => {
    const b = build(w);
    const shape = read(b.payload(), b.fs);
    expect(shape).toMatchObject({ kind: "helper", conversationId: ID, leaf: LEAF });
  });

  it("is not a helper for an ordinary session outside the folder", () => {
    const b = build(w);
    const shape = read({ cwd: w.parent, workspacePaths: [w.parent] }, b.fs);
    expect(shape.kind).toBe("not-helper");
  });

  it("rejects a non-object payload as not-helper", () => {
    expect(read(null, build(w).fs).kind).toBe("not-helper");
  });

  it("rejects a leaf that does not match subagent-<Role>-self-<hex>", () => {
    for (const leaf of [
      "subagent-Coder-branch-a1b2",
      "subagent-Coder-self-xyz",
      "subagent--self-a1",
      "agent-Coder-self-a1",
      "subagent-Coder-self-a1/..",
    ]) {
      const b = build(w, { leaf });
      expect(read(b.payload(), b.fs).kind).toBe("unknown-helper-dir");
    }
  });

  it("rejects a conversation id that is not plain", () => {
    for (const id of ["bad id", "..", ".hidden", "a.b"]) {
      const b = build(w, { id });
      expect(read(b.payload(), b.fs).kind).toBe("unknown-helper-dir");
    }
  });

  it("rejects a payload root nested deeper or shallower than <id>/<leaf>", () => {
    const b = build(w);
    const deeper = `${b.payloadRoot}${w.sep}extra`;
    expect(read({ cwd: deeper, workspacePaths: [deeper, w.parent] }, b.fs).kind).toBe(
      "unknown-helper-dir",
    );
    const shallow = `${w.folder}${w.sep}${ID}`;
    expect(read({ cwd: shallow, workspacePaths: [shallow, w.parent] }, b.fs).kind).toBe(
      "unknown-helper-dir",
    );
  });

  it("rejects a cwd outside the helper root before trusting the shape (#7608)", () => {
    const b = build(w);
    expect(read(b.payload({ cwd: w.parent }), b.fs).kind).toBe("unknown-helper-dir");
    expect(read(b.payload({ cwd: "relative/dir" }), b.fs).kind).toBe("unknown-helper-dir");
    expect(read(b.payload({ cwd: `${b.payloadRoot}${w.sep}sub` }), b.fs).kind).toBe("helper");
  });

  it("matches the worktrees folder by path segments, not text (#7608)", () => {
    const b = build(w);
    // A look-alike name containing the text as a substring is an ordinary session.
    const fake = `${w.parent}${w.sep}x.gemini${w.sep}antigravity-cli${w.sep}worktrees-old`;
    expect(read({ cwd: fake, workspacePaths: [fake] }, b.fs).kind).toBe("not-helper");
    // A relative entry with the real segments is judged as a helper-looking path.
    const rel = `.gemini${w.sep}antigravity-cli${w.sep}worktrees${w.sep}x`;
    expect(read({ cwd: rel, workspacePaths: [rel, w.parent] }, b.fs).kind).toBe(
      "unknown-helper-dir",
    );
  });

  it("rejects workspacePaths of the wrong length or order", () => {
    const b = build(w);
    for (const workspacePaths of [
      [b.payloadRoot],
      [b.payloadRoot, w.parent, w.parent],
      [w.parent, b.payloadRoot],
      [],
      [b.payloadRoot, 7],
    ]) {
      expect(read(b.payload({ workspacePaths }), b.fs).kind).toBe("unknown-helper-dir");
    }
    expect(read(b.payload({ workspacePaths: "nope" }), b.fs).kind).toBe("unknown-helper-dir");
  });

  it("rejects a missing or deleted parent root (win32 observation: .git points at it)", () => {
    const b = build(w);
    const fs = fakeFs(
      b.dirs.filter((d) => !d.startsWith(w.parent)),
      b.files,
    );
    expect(read(b.payload(), fs).kind).toBe("unknown-helper-dir");
  });

  it("rejects a parent root that is not a checkout", () => {
    const b = build(w);
    const fs = fakeFs(
      b.dirs.filter((d) => d !== `${w.parent}${w.sep}.git`),
      b.files,
    );
    expect(read(b.payload(), fs).kind).toBe("unknown-helper-dir");
  });

  it("rejects a different git common dir", () => {
    const b = build(w);
    const other = `${w.parent}2`;
    const fs = fakeFs([...b.dirs, other, `${other}${w.sep}.git`], b.files);
    expect(read(b.payload({ workspacePaths: [b.payloadRoot, other] }), fs).kind).toBe(
      "unknown-helper-dir",
    );
  });

  it("rejects a parent root that is the payload root or lies under the folder", () => {
    const b = build(w);
    expect(read(b.payload({ workspacePaths: [b.payloadRoot, b.payloadRoot] }), b.fs).kind).toBe(
      "unknown-helper-dir",
    );
    const nested = `${w.folder}${w.sep}${ID}${w.sep}subagent-X-self-ab`;
    const fs = fakeFs([...b.dirs, nested, `${nested}${w.sep}.git`], b.files);
    expect(read(b.payload({ workspacePaths: [b.payloadRoot, nested] }), fs).kind).toBe(
      "unknown-helper-dir",
    );
  });

  it("rejects a relative workspace path", () => {
    const b = build(w);
    expect(read(b.payload({ workspacePaths: [b.payloadRoot, "repo"] }), b.fs).kind).toBe(
      "unknown-helper-dir",
    );
  });

  it("treats a cwd under the folder as a helper dir even when workspacePaths is elsewhere", () => {
    const b = build(w);
    const shape = read({ cwd: b.payloadRoot, workspacePaths: [w.parent] }, b.fs);
    expect(shape.kind).toBe("unknown-helper-dir");
  });

  it("matches the folder through a different case and mixed separators", () => {
    const b = build(w);
    const mixed = b.payloadRoot.toUpperCase();
    const shape = read({ cwd: mixed, workspacePaths: [mixed, w.parent] }, b.fs);
    // Case folds on win32 and darwin; the leaf pattern is case-insensitive for hex only,
    // so an upper-cased leaf (SUBAGENT-...) is an unknown shape, never an ordinary one.
    expect(shape.kind).not.toBe("not-helper");
  });
});

describe("readAgyHelperShape path prefix and links", () => {
  it("does not accept a payload under a sibling of the worktrees folder", () => {
    const b = build(MAC);
    const wrong = `${MAC.home}/.gemini/antigravity-cli/other/${ID}/${LEAF}`;
    const shape = readAgyHelperShape(
      { cwd: wrong, workspacePaths: [wrong, MAC.parent] },
      { home: MAC.home, platform: "darwin", fs: b.fs },
    );
    expect(shape.kind).not.toBe("helper");
  });

  it("does not accept a payload under another home", () => {
    const b = build(MAC);
    const wrong = `/Users/other/.gemini/antigravity-cli/worktrees/${ID}/${LEAF}`;
    const shape = readAgyHelperShape(
      { cwd: wrong, workspacePaths: [wrong, MAC.parent] },
      { home: MAC.home, platform: "darwin", fs: b.fs },
    );
    expect(shape.kind).not.toBe("helper");
  });

  it("resolves a link that points into the worktrees folder", () => {
    const b = build(MAC);
    const link = "/tmp/link-to-helper";
    const fs = fakeFs(b.dirs, b.files, { [link]: b.payloadRoot });
    const shape = readAgyHelperShape(
      { cwd: link, workspacePaths: [link, MAC.parent] },
      { home: MAC.home, platform: "darwin", fs },
    );
    expect(shape.kind).toBe("helper");
  });

  it("fails closed when the home is unresolvable and the path looks like a helper dir", () => {
    const b = build(MAC);
    const shape = readAgyHelperShape(b.payload(), {
      home: "relative-home",
      platform: "darwin",
      fs: b.fs,
    });
    expect(shape.kind).toBe("unknown-helper-dir");
  });
});

describe("agyHelperDirDenial", () => {
  const helper = {
    kind: "helper",
    payloadRoot: "/x",
    parentRoot: "/y",
    conversationId: "a",
    leaf: "b",
  } as const;
  const unknown = { kind: "unknown-helper-dir", reason: "r" } as const;

  it("denies every gated tool for helper and unknown shapes", () => {
    for (const tool of [
      "run_command",
      "write_file",
      "edit_file",
      "invoke_subagent",
      "swarm",
      "run_workflow",
      "brand_new_tool",
      null,
    ]) {
      expect(agyHelperDirDenial(tool, helper)).toMatch(/denied/);
      expect(agyHelperDirDenial(tool, unknown)).toMatch(/denied/);
    }
  });

  it("allows read-only tools and ordinary sessions", () => {
    for (const tool of ["read_file", "send_message", "ask_question", "define_subagent"]) {
      expect(agyHelperDirDenial(tool, unknown)).toBeNull();
    }
    expect(agyHelperDirDenial("write_file", { kind: "not-helper" })).toBeNull();
    expect(agyToolIsGated("read_file")).toBe(false);
  });
});

describe("desktop agy helper worktrees and hyphenated role leaves (#7793)", () => {
  const DESKTOP_WIN: World = {
    platform: "win32",
    home: "C:\\Users\\dev",
    folder: "C:\\Users\\dev\\.gemini\\antigravity\\worktrees",
    parent: "C:\\Users\\dev\\src\\repo",
    sep: "\\",
  };

  it("recognizes desktop .gemini/antigravity/worktrees with hyphenated multi-word role leaves", () => {
    const leaf = "subagent-Agy-Helper-Hook-Proof-self-c109d7c5";
    const b = build(DESKTOP_WIN, { leaf });
    const shape = readAgyHelperShape(b.payload(), {
      home: DESKTOP_WIN.home,
      platform: DESKTOP_WIN.platform,
      fs: b.fs,
    });
    expect(shape).toMatchObject({
      kind: "helper",
      conversationId: ID,
      leaf,
      payloadRoot: b.payloadRoot,
      parentRoot: DESKTOP_WIN.parent,
    });
  });

  it("derives parentRoot from .git common dir when desktop agy sends single-entry workspacePaths", () => {
    const leaf = "subagent-Agy-Helper-Hook-Proof-self-c109d7c5";
    const b = build(DESKTOP_WIN, { leaf });
    const shape = readAgyHelperShape(
      { cwd: b.payloadRoot, workspacePaths: [b.payloadRoot] },
      { home: DESKTOP_WIN.home, platform: DESKTOP_WIN.platform, fs: b.fs },
    );
    expect(shape).toMatchObject({
      kind: "helper",
      conversationId: ID,
      leaf,
      payloadRoot: b.payloadRoot,
      parentRoot: DESKTOP_WIN.parent,
    });
  });

  it("still rejects malformed hyphenated leaves and missing parent checkout on desktop single-entry", () => {
    for (const badLeaf of [
      "subagent-Role--self-a1",
      "subagent--Role-self-a1",
      "subagent-Role--branch-a1",
    ]) {
      const b = build(DESKTOP_WIN, { leaf: badLeaf });
      expect(
        readAgyHelperShape(b.payload(), {
          home: DESKTOP_WIN.home,
          platform: DESKTOP_WIN.platform,
          fs: b.fs,
        }).kind,
      ).toBe("unknown-helper-dir");
    }
    const b = build(DESKTOP_WIN, { leaf: "subagent-Agy-Helper-self-a1b2" });
    const missingParentFs = fakeFs(
      b.dirs.filter((d) => !d.startsWith(DESKTOP_WIN.parent)),
      b.files,
    );
    expect(
      readAgyHelperShape(
        { cwd: b.payloadRoot, workspacePaths: [b.payloadRoot] },
        { home: DESKTOP_WIN.home, platform: DESKTOP_WIN.platform, fs: missingParentFs },
      ).kind,
    ).toBe("unknown-helper-dir");
  });
});
