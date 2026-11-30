# Grok Build subscription-only setup

Agent-facing playbook for a new maintainer. Paste this file (or issue [#4035](https://github.com/deftai/directive/issues/4035)) and say: follow this playbook. The human completes browser logins when the agent stops.

This is **host auth**, not Directive `session:start` and not product work in `deftai/directive`.

Legend (RFC2119): `!`=MUST, `~`=SHOULD, `⊗`=MUST NOT.

---

## Goal

Grok Build is the parent on SuperGrok (`grok login` / grok.com). Claude Code and Codex run only through their CLIs on subscriptions. Console API keys may still exist at User scope for other tools. Grok must not use those keys.

## Target shape

Verified 2026-08-31 on win32 (Grok 4.6 parent). Org names differ per maintainer. The auth *methods* must match.

| Surface | Required auth | Must not use |
|---|---|---|
| Grok Build parent | grok.com / `auth.x.ai` OIDC session (`grok login`) | `XAI_API_KEY`, `GROK_CODE_XAI_API_KEY`, Console BYOK `[model.*]` |
| Claude Code CLI | `claude.ai` team subscription (`claude auth login --claudeai`) | `ANTHROPIC_API_KEY` / `apiKeySource=ANTHROPIC_API_KEY` |
| Codex CLI | ChatGPT (`codex login status` → ChatGPT) | `OPENAI_API_KEY` |

Grok catalog (`grok models`) is only `grok-4.6` / `grok-4.5`. Default is `grok-4.6`.

User-scope `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` may remain for non-Grok tools. Leave them set.

## Hard stops

The agent MUST NOT:

- implement product code while running this playbook
- unset User-scope or Machine-scope `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `XAI_API_KEY`
- run `claude logout`, `codex logout`, or `grok logout`
- add or restore BYOK `[model.*]` blocks in `~/.grok/config.toml` (opus / sonnet / fable / gpt-5.6 Console ids)
- print secret values (print only `set=$true` / `set=$false`)
- invent `~/.config/deft` on Windows (#2544)

Config is read at Grok session start. After any `config.toml` edit, start a **new** Grok session. Mid-session children will not pick up `shell_environment_policy`.

Close stdin on CLI spawns: Windows `cmd /c "… <nul"`; Unix `… </dev/null`.

## Playbook

### 1. Grok Build

Install the Grok CLI. Put it on PATH.

Human (browser): `grok login` (grok.com / SpaceXAI OAuth at `auth.x.ai`).

Confirm: `grok models` prints `You are logged in with grok.com.` and lists only `grok-4.6` / `grok-4.5`.

### 2. `~/.grok/config.toml`

Path: `~/.grok/config.toml` (Windows: `%USERPROFILE%\.grok\config.toml`).

Set:

```toml
[models]
default = "grok-4.6"
default_reasoning_effort = "high"
web_search = "grok-4.6"

# Grok Build must not meter Anthropic/OpenAI/xAI Console API.
# Claude/Codex go through their CLIs (subscription).
# User/Machine env keys stay for other tools; Grok shells do not inherit them.
[shell_environment_policy]
exclude = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "XAI_API_KEY",
  "GROK_CODE_XAI_API_KEY",
]
```

Remove every `[model.<id>]` table that points at Anthropic or OpenAI Console (typical leftovers: `opus-5-high-fast`, `sonnet-5`, `fable-5`, `gpt-5.6-*`). Do not add new ones.

Do not copy unrelated `[ui]` personal settings from another maintainer.

Then start a **new** Grok session before the probes.

### 3. Claude Code CLI

Install current Claude Code. On Windows a working layout is `~\.local\bin\claude.exe` plus shims (`~\.local\bin` and `%AppData%\npm` on PATH).

Human (browser): `claude auth login --claudeai`. Use the team org the operator names.

Confirm: `claude auth status` shows `loggedIn=true`, `authMethod=claude.ai`, `subscriptionType=team`, and **no** `apiKeySource=ANTHROPIC_API_KEY`.

### 4. Codex CLI

Install Codex. On Windows the hashed binary may live under `%LOCALAPPDATA%\OpenAI\Codex\bin\`; keep a `codex` shim on PATH.

Human (browser): `codex login` (ChatGPT).

Confirm: `codex login status` prints `Logged in using ChatGPT`.

### 5. PATH

User PATH includes `~/.local/bin` (Windows: `%USERPROFILE%\.local\bin`) so Grok children find `claude` and `codex` without extra env surgery.

## Verification (report pass/fail with evidence)

Run from a **Grok** `run_terminal_command` child after the new session. Close stdin. Never print key values.

1. **Catalog.** `grok models` → only `grok-4.6` / `grok-4.5`. Fail if opus / sonnet / fable / gpt-5.6 appear in *this* catalog (Codex may still say `gpt-5.6-*` as *its* ChatGPT model; that is not Grok BYOK).

2. **Env policy.** This process may still have User keys. Print only `set=$true/$false` for User / Machine / Process scope of `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GROK_CODE_XAI_API_KEY`. The Grok child Process-scope for `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` MUST be `$false`. Fail if the child still has them — policy did not apply (old session, or config not loaded). Do not delete User keys.

3. **Claude from Grok, no extra unset.** `claude auth status` as above. Then:

   `claude -p "Do not use tools. Reply with the single word: pong" --output-format text`

   Fail on an API-key warning or not-logged-in.

4. **Codex from Grok.** `codex login status` → ChatGPT. Then:

   `codex exec --ephemeral --skip-git-repo-check --sandbox read-only "Do not use tools. Reply with the single word: pong"`

   Fail if it demands `OPENAI_API_KEY`.

5. **Grok itself.** The session model is `grok-4.6` (or `grok-4.5`), not a Claude id. `XAI_API_KEY` unset. Auth is grok.com session (`grok models` / `~/.grok/auth.json` `auth_mode=oidc` at `auth.x.ai`). Do not dump tokens from `auth.json`.

**Pass.** All five true. Grok Build is subscription-only: xAI login + Claude team + Codex ChatGPT. Keys may remain in User env for non-Grok tools.

**Fail.** Child shells still inherit `ANTHROPIC_API_KEY` (old session / policy not loaded) or Claude reports `apiKeySource=ANTHROPIC_API_KEY`. Do not delete User keys. Report and stop.

## Design-critique dispatch

When a Grok Build parent runs an N≥3 design-critique panel, this playbook's CLIs are the other-family launchers. Probe `claude` / `codex` on PATH and CLI-spawn those seats. Paste-ready is the fallback when a CLI is absent, not the default recovery. Normative stop: [`contracts/design-critique.md`](../contracts/design-critique.md) Envelope and ceiling (#4067 / #4432).

N≥3 spend is a launchability posture, not a Claude Code host-class gap. A parent in `bypassPermissions` can fill three families. ⊗ Name Claude Code native subagent as the only sanctioned Claude-family seat.

### Launch probe (before panel-deposit)

The Verification pong above stays the auth probe. It does not prove launchability: it omits the critic bypass flags.

Before the panel-deposit, re-run that pong with the critic argv class (bypass flags included). Benign fixed prompt. No envelope path. No thread access. Close stdin. This is not a critic dispatch.

**Claude** (cwd = dest):

```text
claude -p "Do not use tools. Reply with the single word: pong" --permission-mode bypassPermissions --output-format text
```

**Codex** (`-C` dest):

```text
codex exec --ephemeral --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -C <dest> "Do not use tools. Reply with the single word: pong"
```

**Grok last-resort** after writing the same pong text to a dest file (not the envelope):

```text
grok --cwd <dest> --prompt-file <benign-pong-file> --permission-mode bypassPermissions --always-approve --output-format plain
```

Pass: claimed families reply `pong` at rc 0. Fail: record amend-the-spend-down with the reason, or halt as dispatch-fail. ⊗ Add a new halt token.

⊗ Pass the envelope path or `Read and follow <envelope-path>` as the probe. That spawn is a critic, and a denied envelope probe is not "no critic ran".

Critic spawn is a second recipe. Do not launch a critic by copying the issue-body spawn snippet. Recipe source: field instance 5628651806 plus the critic inventory.

### Critic spawn (second recipe)

Write the envelope to a dest file. Never put the prompt on stdin. Claude `-p` and Codex's trailing arg are prompt text, not an automatic file read — pass `Read and follow <envelope-path>`. Grok last-resort uses `--prompt-file`.

Close-stdin is the spawned child's stdio, not this host's `cmd /c "… <nul"` (not enough on the Grok wrapper) and not PowerShell `RedirectStandardInput "NUL"` (resolves to `<cwd>\NUL`). Node `spawn` with `stdio: "ignore"` or an open fd (`fs.openSync`, then pass the integer fd). `stdio: ["ignore", writeStream, writeStream]` throws `ERR_INVALID_ARG_VALUE` on Node 24 because `fd` is null. Parent Node waits until the child exits. `detached` + `unref` plus parent exit closes the fd; the critic dies with a 0-byte log.

Dest is per-arc (`ensureArcDest`) at origin/<default> after fetch. Not primary. Not another panel dest.

**Claude** (cwd = dest). Unset Process-scope `ANTHROPIC_API_KEY` and `CLAUDE_API_KEY`.

On every host, write the critic envelope under the arc dest and pass only a short pointer prompt (`claude -p "Read and follow <envelope-path>"`). Do not put the full envelope on argv or stdin.

Windows command-line limits are **launcher-dependent** whole-command ceilings (not a prompt-only allowance): cmd.exe/batch paths have an 8,191-character limit; CreateProcessW permits 32,767 characters including the terminating null. Do **not** treat a sole "CreateProcess ~8191" string as the OS threshold.

Launch-probe pong-ok proves only that the probe invocation under critic argv succeeded. It proves neither long-prompt transport nor envelope read/completion.

Adjacent class (do not collapse): post-pointer 0-byte hang with CPU after a short pointer is already in use — [#5478](https://github.com/deftai/directive/issues/5478). Empty immediate exit from a full-envelope `-p` is this argv/command-line length class.

```text
claude -p "Read and follow <envelope-path>" --model opus --permission-mode bypassPermissions --output-format text
```

- ⊗ `--bare` (skips OAuth/keychain; with Process-scope `ANTHROPIC_API_KEY` unset the child prints not-logged-in).
- ⊗ `--dangerously-skip-permissions` as a synonym for `--permission-mode bypassPermissions`.
- `--model opus` is the CLI alias. Self-attest the `model:` slug the critic actually posts. Do not treat a comment slug as argv.

**Codex** (`-C` dest):

```text
codex exec --ephemeral --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -C <dest> "Read and follow <envelope-path>"
```

On ChatGPT omit `-m gpt-5.6` (HTTP 400). Self-attest the model the CLI ran.

**Grok.** Seat remains `spawn_subagent`. Native critic is mint-then-spawn (#7411): Grok's native schema cannot send `process_only`, so first run `deft spawn-seat:mint -- --kind critic --dest <dest> --envelope <envelope-path>` (it freezes the envelope and prints the exact prompt), then call `spawn_subagent` with `subagent_type: general-purpose`, `cwd` = the dest and that printed prompt unchanged, with no `process_only` and no `worker_role` (`tool_input` / `toolInput` carry only what Grok sends). Directive PreToolUse matches the call to the minted seat on dest cwd, exact prompt, call id and canonical Grok session identity; a match is `spawn-process-only-ready` (no dest occupancy, no leftover `file_scope`, at zero, one, or many leftover eligible briefs). A retyped or edited prompt is denied with the seat id and "prompt hash mismatch"; mint a new seat. A seat is short-lived and one call wins it. The `process_only` flag path on spawn_subagent JSON still works for hosts that can send it. Host xAI schema omit is a separate upstream xAI schema ask and does not block the seat path. `subagent_type: plan` cannot post (read-only, no Shell) — dispatch-fail, not a hung critic. Do not make plan the critic seat. Implement-class never sets `process_only`.

Unmarked dest-cwd general-purpose is never a critic seat. Count selects that class: 2+ leftover eligible briefs on payloadRoot is Deny 1; 0 is #2885; 1 eligible + dest cwd + parent id is spawn-ready implement-class (dest-lock, leftover `file_scope`). Implement-class pin is `DEFT_ACTIVE_SCOPE`, not a critic recovery.

`isolation=worktree` without `cwd` is dest-missing. `isolation=worktree` plus `cwd` is invalid-extra-destination, not dest-missing.

grok CLI is last-resort after any native outcome that is not skip-class (`spawn-process-only-ready`):

```text
grok --cwd <dest> --prompt-file <path> --permission-mode bypassPermissions --always-approve --output-format plain
```

That CLI is classified launcher-family argv (#4219): dest-present linked dest is process-only skip; dest-absent fails closed (#4066 dest-proven). Native first. Dest still required. Do not skip dest. Do not classify as implement spawn-class.

⊗ Dual-launch native + CLI. ⊗ Retarget the contract Grok seat to CLI.

Keep process-only plus one `gh issue comment --body-file` post. `claude agents` may report print-mode as `kind: interactive`; do not kill it as a TTY leftover.

### Launcher commands from a Bash tool (#6412 / #6410)

The launcher hook needs each launcher command as a single simple command. A redirect on a launcher command (`> file`) is refused, and so is any other segment on the same line (`;`, `&&`, a pipe, a leading `cd`). Capture output without a redirect:

- **Codex**: the output-file flag, `codex exec … -o <file>`.
- **Claude** and **Grok**: the tool's own output capture (for example the Bash tool's background output file). Do not add `>`.

**Claude CLI seat.** The `claude` family takes its dest from the shell working directory. When the parent's shell is not in the dest, launch in three Bash calls:

1. One call that only changes the working directory into the arc dest (`cd <dest>`). The tool keeps that directory for the next call.
2. The bare launcher command in the next call, for example the Launch probe pong or `claude -p "Read and follow <envelope-path>" …`.
3. One call that changes the working directory back to the primary checkout.

While the shell is in the dest, other tools are judged by the dest too (the Write hook reads the same working directory), so step back out before doing anything else. A pong from step 2 proves launchability only, as for every launch probe. A real critic seat still needs its envelope and a read-only permission posture.

### Critic-spawn hygiene + progress (#5478)

Claude Critic-spawn hygiene MUST before claiming the seat live (Prefer-A Bound #5478):

- Hold the log `outFd` open until the child exits.
- Refuse `detached` + `unref` (parent exit closes the fd → 0-byte log).
- Close stdin via Node `ignore` or an integer fd (not host `<nul` alone; not a WriteStream with null `fd`).
- Parent waits on the child (no fire-and-forget).
- Pass integer fds for stdout/stderr tees (not `WriteStream` with null `fd`).

Progress gate on Critic spawn (not on `evaluateN3LaunchProbe` / #4432):

- Fail closed if no first log byte / no log growth within `T_progress`; emit captured stderr on that path.
- Keep a hard `T_timeout` backstop that cannot be renewed indefinitely by log chatter alone.
- Zero stdout alone is not the sole inactivity oracle for text print mode — use a disposable diagnostic envelope for tool-progress validation when needed.
- Executable module: `packages/core/src/design-critique/critic-spawn-progress.ts`.

Termination/completion boundary:

- Named supervisor owns the timer.
- Timeout kills the owned process tree (`taskkill /T /F` on Windows; process-group kill elsewhere).
- Establish termination before replacement/reseat.
- Reconcile whether a critic comment already posted before classifying no-comment `dispatch-fail`.
- Reuse the existing `dispatch-fail` / halt protocol. ⊗ Add a new halt token.

Adjacent, not the same defect: `#5492` names the Windows CreateProcess argv ceiling (full `-p` envelope → immediate empty exit). This `#5478` class is post-pointer hang (0-byte log, CPU alive after a short pointer prompt). Do not collapse them. Launch-probe pong stays launchability only — it does not prove envelope progress.

Containment vs restoration: Prefer-A binds containment of the hang class (hygiene + progress + fail-closed). Restored reliable Claude seating needs a later successful representative pointer-envelope completion after the diagnosed fix; until then P3 residual (drop-Claude amend) may remain operator recovery.

## Out of scope

- [#4027](https://github.com/deftai/directive/issues/4027) — N≥3 design-critique lean-timing. This playbook is host auth. Host-auth playbook does not choose N. Closed #4027 is lean-timing, not a spend selector.
- [#2520](https://github.com/deftai/directive/issues/2520) — multi-engine least-privilege *pattern*. Related theme, different artifact.
- Unsetting User keys that other tools still need.
- Product code in `deftai/directive`.

## Related Grok docs (local, after install)

- `~/.grok/docs/user-guide/02-authentication.md` — grok.com session vs `XAI_API_KEY` fallback
- `~/.grok/docs/user-guide/05-configuration.md` — `config.toml` precedence
- `~/.grok/docs/user-guide/11-custom-models.md` — BYOK `[model.*]` (do not add these)
- `~/.grok/docs/user-guide/18-sandbox.md` — `[shell_environment_policy]`
