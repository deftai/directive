/**
 * Outer-side judgement of Antigravity (`agy`) helper calls (#7607, slice s2-outer of #7580).
 *
 * agy runs the workspace `.agents/hooks.json` twice for a helper call: first from the
 * helper worktree (a copy of the parent's untracked files), then from the parent repo.
 * The deposited outer carries the plain-JavaScript block below (the same pattern as
 * agy-hook-order.ts), so the bytes do not depend on the build tool. On an agy call it:
 *
 * - treats a call as a helper candidate when the outer's own folder, the payload `cwd`
 *   or a `workspacePaths` entry lies under `<home>/.gemini/antigravity-cli/worktrees/`
 *   (links and junctions resolved; no text-substring guess);
 * - takes the parent root from `workspacePaths` (exactly `[helper root, parent root]`) or
 *   denies; the kill record, the pin runtime and the child's working folder all come from
 *   the parent root, so a runtime or `node_modules/` copied into the helper is never run;
 * - denies when the parent's `.agents/hooks.json` is missing, unparseable, has no
 *   `zzzz-directive` entry, holds an entry that is not a whole Directive agy outer
 *   command, or names an outer file that is missing or whose LF-normalized SHA-256
 *   does not match the owned-path hash recorded in the parent's `.deft/GENERATION.json`
 *   (missing, unreadable or mismatched record denies);
 * - denies when the helper's `zzzz-directive` entry, or any outer file it names, is not
 *   identical to the parent's;
 * - never admits the missing-pin install exception for a helper call;
 * - strips `overwrite` from a decision produced by a run that started in the helper root.
 *
 * The full shape judgement (helper vs unknown shape, claim, fences) stays in the
 * runtime (agy-helper-shape.ts and later slices). Ordinary sessions take the old path.
 */

/**
 * Source of the helper block. Needs `lstatSync`, `readFileSync`, `realpathSync`,
 * `homedir`, `join`, `resolve`, `relative`, `isAbsolute` and `createHash` in scope, and
 * `AGY_DIRECTIVE_HOOK_NAME` from the hook-order block.
 */
export function agyHelperOuterSource(agyLocatorSha256: string): string {
  return (
    `const AGY_WORKTREES_SEGMENTS_LIST = [[".gemini", "antigravity-cli", "worktrees"], [".gemini", "antigravity", "worktrees"]];
const AGY_DESKTOP_WORKTREES_SEGMENTS = [".gemini", "antigravity", "worktrees"];
const AGY_LOCATOR_SHA256 = ${JSON.stringify(agyLocatorSha256)};
const AGY_OUTER_COMMAND_RE = /^node (?:\\.\\/)?(?:\\.agents\\/)?(deft-hook(?:-[a-f0-9]{8})?\\.mjs)(?: --[A-Za-z0-9_.:=-]+(?: [A-Za-z0-9_.:=][A-Za-z0-9_.:=-]*)?)*$/;
const AGY_LOCATOR_REST_RE = /^(?:\\.\\/)?(?:\\.agents\\/)?(deft-hook(?:-[a-f0-9]{8})?\\.mjs)(?: --[A-Za-z0-9_.:=-]+(?: [A-Za-z0-9_.:=][A-Za-z0-9_.:=-]*)?)*$/;

function agyMatchOuterCommand(command) {
  const trimmed = command.trim();
  if (trimmed.startsWith('node -e "')) {
    const endQuote = trimmed.indexOf('" -- ', 9);
    if (endQuote > 9) {
      const locatorSrc = trimmed.slice(9, endQuote);
      const sha = createHash("sha256").update(locatorSrc, "utf8").digest("hex");
      if (sha === AGY_LOCATOR_SHA256) {
        return AGY_LOCATOR_REST_RE.exec(trimmed.slice(endQuote + 5));
      }
    }
    return null;
  }
  return AGY_OUTER_COMMAND_RE.exec(trimmed);
}
` +
    String.raw`
function agyKey(p) {
  return process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;
}

function agyCanon(p) {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}

/** True when p is an agy worktrees folder (CLI or desktop) or lies below it (links resolved). */
function agyUnderWorktreesSegments(p, segments) {
  if (typeof p !== "string" || p.length === 0 || p.includes("\0") || !isAbsolute(p)) return false;
  let folder;
  try {
    folder = agyCanon(join(homedir(), ...segments));
  } catch {
    return false;
  }
  const rel = relative(agyKey(folder), agyKey(agyCanon(p)));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function agyUnderWorktrees(p) {
  return AGY_WORKTREES_SEGMENTS_LIST.some((segments) => agyUnderWorktreesSegments(p, segments));
}

function agyDeriveParentRootFromGit(helperRoot) {
  try {
    const dotGit = join(helperRoot, ".git");
    if (!lstatSync(dotGit).isFile()) return null;
    const text = readFileSync(dotGit, "utf8");
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
    if (!m || !m[1]) return null;
    const gitdir = isAbsolute(m[1]) ? m[1] : resolve(helperRoot, m[1]);
    if (!agyIsDir(gitdir)) return null;
    const cd = readFileSync(join(gitdir, "commondir"), "utf8").trim();
    if (!cd) return null;
    const common = agyCanon(isAbsolute(cd) ? cd : resolve(gitdir, cd));
    if (!agyIsDir(common)) return null;
    const parent = agyCanon(dirname(common));
    return agyIsDir(parent) && agyKey(parent) !== agyKey(common) ? parent : null;
  } catch {
    return null;
  }
}

function agyIsDir(p) {
  try {
    return lstatSync(p).isDirectory() || lstatSync(realpathSync(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * null: not a helper candidate. Otherwise { deny } or { parentRoot, helperRoot }.
 * ownRoot is the folder the running outer was deposited in.
 */
function agyHelperContext(payload, ownRoot) {
  const rec = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const wp = Array.isArray(rec.workspacePaths) ? rec.workspacePaths : null;
  const candidates = [rec.cwd, ...(wp === null ? [] : wp), ownRoot];
  if (!candidates.some((c) => agyUnderWorktrees(c))) return null;
  const unknown = (why) => ({
    deny:
      "Directive denied this agy call: it runs under the Antigravity worktrees folder but does not match the helper shape (" +
      why +
      "). It is not judged as an ordinary session, and no runtime or state copied into the helper is used. Do the work in the parent session.",
  });
  if (
    wp === null ||
    (wp.length !== 2 && wp.length !== 1) ||
    !wp.every((s) => typeof s === "string" && isAbsolute(s))
  ) {
    return unknown("workspacePaths is not exactly [helper root, parent root]");
  }
  const helperRoot = wp[0];
  if (!agyUnderWorktrees(helperRoot)) return unknown("the first workspace is not under the worktrees folder");
  let parentRoot;
  if (wp.length === 2) {
    parentRoot = wp[1];
  } else if (agyUnderWorktreesSegments(helperRoot, AGY_DESKTOP_WORKTREES_SEGMENTS)) {
    parentRoot = agyDeriveParentRootFromGit(helperRoot);
    if (parentRoot === null) {
      return unknown("desktop helper parent root could not be derived from .git common dir");
    }
  } else {
    return unknown("workspacePaths is not exactly [helper root, parent root]");
  }
  if (agyUnderWorktrees(parentRoot)) return unknown("the parent root lies under the worktrees folder");
  if (agyKey(agyCanon(helperRoot)) === agyKey(agyCanon(parentRoot))) return unknown("parent root equals helper root");
  if (!agyIsDir(parentRoot)) return unknown("the parent root is missing");
  if (agyUnderWorktrees(ownRoot) && agyKey(agyCanon(ownRoot)) !== agyKey(agyCanon(helperRoot))) {
    return unknown("this hook file does not belong to the helper root");
  }
  return { parentRoot, helperRoot };
}

function agyStable(value) {
  if (Array.isArray(value)) return "[" + value.map(agyStable).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + agyStable(value[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

/** Every command text of one named agy entry (flat or grouped handlers). */
function agyEntryCommandTexts(entry) {
  const out = [];
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return out;
  for (const groups of Object.values(entry)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const handlers = group !== null && typeof group === "object" && Array.isArray(group.hooks) ? group.hooks : [group];
      for (const h of handlers) {
        if (h !== null && typeof h === "object" && typeof h.command === "string") out.push(h.command);
      }
    }
  }
  return out;
}

function agyReadHookEntry(root) {
  let text;
  try {
    text = readFileSync(join(root, ".agents", "hooks.json"), "utf8");
  } catch {
    return { err: "the hook file .agents/hooks.json is missing or unreadable" };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { err: "the hook file .agents/hooks.json is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { err: "the hook file .agents/hooks.json is not a JSON object" };
  }
  const entry = parsed[AGY_DIRECTIVE_HOOK_NAME];
  if (entry === undefined) return { err: "the hook file has no " + AGY_DIRECTIVE_HOOK_NAME + " entry" };
  const commands = agyEntryCommandTexts(entry);
  const names = new Set();
  for (const command of commands) {
    const m = agyMatchOuterCommand(command);
    if (m === null || !/ --host agy(?: |$)/.test(command)) {
      return { err: "the " + AGY_DIRECTIVE_HOOK_NAME + " entry holds a command that is not a whole Directive agy outer command" };
    }
    names.add(m[1]);
  }
  if (names.size === 0) return { err: "the " + AGY_DIRECTIVE_HOOK_NAME + " entry holds no command" };
  return { entry, names: [...names].sort() };
}

function agyReadOuterFile(root, name) {
  const path = join(root, ".agents", name);
  try {
    const lst = lstatSync(path);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    return readFileSync(path);
  } catch {
    return null;
  }
}

function agyReadParentOuterHashes(parentRoot) {
  const genPath = join(parentRoot, ".deft", "GENERATION.json");
  let lst;
  try {
    lst = lstatSync(genPath);
  } catch {
    return { err: "the parent repo's .deft/GENERATION.json is missing or unreadable" };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { err: "the parent repo's .deft/GENERATION.json is missing or not a regular file" };
  }
  let text;
  try {
    text = readFileSync(genPath, "utf8");
  } catch {
    return { err: "the parent repo's .deft/GENERATION.json is unreadable" };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { err: "the parent repo's .deft/GENERATION.json is not valid JSON" };
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.ownership)
  ) {
    return { err: "the parent repo's .deft/GENERATION.json is missing a valid ownership record" };
  }
  const hashes = new Map();
  for (const item of parsed.ownership) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    if (item.kind !== "whole-file") continue;
    if (typeof item.path !== "string" || typeof item.fingerprint !== "string") continue;
    const fp = item.fingerprint.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(fp)) continue;
    const rel = item.path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    hashes.set(rel, fp);
  }
  return { hashes };
}

/** "" when the parent registration and outer files are sound and the helper copy matches. */
function agyHelperIntegrityProblem(parentRoot, helperRoot) {
  const parent = agyReadHookEntry(parentRoot);
  if (parent.err !== undefined) return "the parent repo's Directive hook is broken: " + parent.err;
  const gen = agyReadParentOuterHashes(parentRoot);
  if (gen.err !== undefined) return "the parent repo's Directive hook is broken: " + gen.err;
  const parentFiles = new Map();
  const queue = [...parent.names];
  const seen = new Set(queue);
  for (let i = 0; i < queue.length; i++) {
    const name = queue[i];
    const bytes = agyReadOuterFile(parentRoot, name);
    if (bytes === null) return "the parent repo's outer hook file " + name + " is missing or not a regular file";
    const text = bytes.toString("utf8");
    const actualHash = createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
    const expectedHash = gen.hashes.get(".agents/" + name);
    if (expectedHash === undefined) {
      return "the parent repo's .deft/GENERATION.json has no hash record for .agents/" + name;
    }
    if (actualHash !== expectedHash) {
      return "the parent repo's outer hook file " + name + " does not match the hash in .deft/GENERATION.json";
    }
    parentFiles.set(name, bytes);
    if (name !== "deft-hook.mjs" && text.includes("deft-hook-legacy-forwarder:v1") && !seen.has("deft-hook.mjs")) {
      seen.add("deft-hook.mjs");
      queue.push("deft-hook.mjs");
    }
  }
  const helper = agyReadHookEntry(helperRoot);
  if (helper.err !== undefined) return "the helper's copy differs from the parent's deposit: " + helper.err;
  if (agyStable(helper.entry) !== agyStable(parent.entry)) {
    return "the helper's " + AGY_DIRECTIVE_HOOK_NAME + " entry differs from the parent's deposit";
  }
  for (const [name, bytes] of parentFiles) {
    const copy = agyReadOuterFile(helperRoot, name);
    if (copy === null || !copy.equals(bytes)) return "the helper's outer hook file " + name + " differs from the parent's deposit";
  }
  return "";
}`
  );
}
