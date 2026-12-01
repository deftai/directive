# Antigravity (agy) host: hook ordering mitigation (#7378)

agy runs `PreToolUse` hooks in hook-name order, and the last `overwrite` wins
(observed in #7345). Directive's check therefore sees the arguments that run
only when no other hook runs at or after Directive's entry.

## What Directive does

- Directive's entry in `.agents/hooks.json` uses one name,
  `zzzz-directive` (`AGY_DIRECTIVE_HOOK_NAME`). The name is a convenience. The
  ordering predicate carries the safety claim.
- One predicate reads the hook files agy merges (workspace and workspace plugin
  folders, user scope and user plugin folders; see Stated limits) and reports
  every foreign `PreToolUse` entry that runs at or after Directive's. A hook in
  another file with Directive's own name is a finding. It counts as at-or-after
  any name that equals, starts with, or compares above Directive's name in UTF-8
  byte order, any name outside `[A-Za-z0-9._~-]`, and any entry whose shape it
  cannot read. It never reads `matcher`. An unparseable config is a finding.
- The agy hook outer runs the predicate on every `PreToolUse` call. The
  workspace comes from the payload `workspacePaths`. Any finding, an unreadable
  payload or an unresolvable workspace denies the call with one remediation:
  rename or remove the named foreign hook, or run
  `deft policy:disable-host-hooks --host agy --confirm`.
- `directive doctor` reports the same findings (check `agy-hook-order`). It is
  read-only and does not repair.
- The outer prints one explicit decision for every intentional allow on agy
  (kill record, missing-runtime install admit) and denies when the runtime's
  output is empty, not JSON, more than one object, or has no `decision` of
  `allow`, `deny`, `ask` or `force_ask`. agy treats exit 0 with empty output as
  allow, so this closes that gap.

## Write-capable helpers (#7580)

agy can run a write-capable child with `invoke_subagent` (`TypeName: "self"`,
`Workspace: "share"`). Directive admits exactly that pair, and only on this path:

1. **Admit.** The parent, with a ready gated ritual and a live lease, runs
   `deft agy:admit-story` for each story. The admitted-story record lives in
   the git common dir (`deft-agy-helpers/`). No operator approval is needed
   per spawn. Other native Antigravity spawns (`invoke_subagent` with
   `Workspace: "branch"`/`"inherit"` or other `TypeName` values, `run_workflow`,
   and `swarm`) are admitted with an advisory `Warning:` (#7734) so parallel
   swarms run natively without manual window jump-start; spawns from inside a
   helper worktree stay denied (#7608).
2. **Claim.** The helper runs in its own git worktree under
   `~/.gemini/antigravity-cli/worktrees/<conversation id>/`. Its first
   `session:start` claims exactly one admitted story and writes only its claim
   and its own binding. Until that setup succeeds, every other write is denied.
3. **Fences.** A helper writes only inside its worktree and its story's
   `file_scope`, never into Directive's hook files, and moves only its own
   branch ref.
4. **Delivery.** The helper renames its generated `subagent-...` branch to the
   story's branch name with `git branch -m`, which refuses a name that already
   exists (`-M` is denied), pushes that branch, opens the PR with
   `deft-story: N`, and drives it to merge-ready (#3032 worker-owns-lifecycle).
   `scope:complete` follows the existing rules.
5. **Count.** Each helper adds a git worktree to the repo's count. Keep the
   total well under the cap and archive finished helper worktrees.

## Stated limits

- **Hostile self-edit.** An agent that edits `.agents/hooks.json` can delete or
  rename Directive's own entry or add a hook. No host guards its hook config
  today, and agy is no exception. The per-call check covers foreign hooks that
  are not adversarial.
- **Other hook locations.** On agy 1.5.18 the workspace file, workspace plugin
  folders (`.agents/plugins/<name>/hooks.json`), user scope
  (`~/.gemini/config/hooks.json`) and user plugin folders
  (`~/.gemini/config/plugins/<name>/hooks.json`) all merge into one hook-name
  order, and all are re-read before the next call. The predicate reads all
  four. Enterprise or policy hooks, plugins installed elsewhere and any
  `~/.agents` scope were not observed and are not read.
- **No version check.** Directive does not read the agy version at run time
  (operator decision). The order was observed on agy 1.5.16 and 1.5.18. A
  later agy that changes how hooks are ordered would not be noticed.
- **Platform.** Observed on Windows only.
