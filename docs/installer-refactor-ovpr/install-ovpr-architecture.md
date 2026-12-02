# Install OVPR — Architecture (active)

**Document revision:** **v261119** (2026-11-19) — hook entries find the outer from any subfolder or worktree; payload project root is the Git checkout top. **v261118** (2026-11-18) — old projects run their own installed copy until upgraded; one recovery table; project install for a missing or mismatched runtime; launcher entry order for pre-OVPR layouts. **v261027** (2026-10-27) — host-hook outer + entry-guard map. Tagged lines replace prior text; each carries the tag of the revision that last changed it.

Compact map of the One Version Per Repo installer. Normative detail lives in [install-ovpr-requirements.md](./install-ovpr-requirements.md).

## Packages

| Package | Role |
| --- | --- |
| `@deftai/directive` | Thin **global launcher** (empty runtime deps). Bins: `directive`, `deft`, hook entry. |
| `@deftai/directive-runtime` | **Exact project pin**. Commands, hooks, content, engine. Staged/bundled so consumers do not fetch private triad packages. |

Retired as consumer installs: `@deftai/directive-core`, `-content`, `-types`, and the Go `cmd/deft-install` tree (AC10.10).

## Contract

- Runtime `package.json` carries `directive.contract` (integer).
- Launcher supports contracts `1 … max`.
- If installed or target runtime contract exceeds launcher max → stop and tell the operator to update the global launcher **before** mutating the project (upgrade preflight).

## Verbs

| Verb | Mutates pin? | Mutates wiring? | Migrates xbrief/vbrief? |
| --- | --- | --- | --- |
| `directive install` | First-time yes | Setup yes | No (seeds only when missing on first install) |
| `directive install --repair` | Restore pin via PM if needed | Setup refresh | **Never** |
| `directive upgrade` | Yes (V→W) | Setup when stale | **Yes** (only install-management path that migrates) |
| `directive uninstall` | Removes runtime pin | Removes owned wiring | No (preserves `xbrief/`) |
| `directive doctor` | No | No | No (read-only; names the project install, `install --repair` or `upgrade`, v261118) |

Configured project + bare `install` without `--repair` → exit 2 naming repair (does not silently repair/upgrade).

## Layout on disk (consumer)

- Exact pin: `devDependencies["@deftai/directive-runtime"] = "<version>"` (no range).
- **(v261027 / v261130)** Product wiring paths are package-relative under `node_modules/@deftai/directive-runtime/…` (AGENTS managed section, skill pointers, git hooks / Taskfile resolution, pin `hook-bin.js`). **Registered host agent-hook commands** are committed per-host Node `.mjs` outers at one stable path under each host deposit (`<host-deposit>/deft-hook.mjs`, for example `.grok/hooks/deft-hook.mjs`, with its LF-normalized SHA-256 recorded in `.deft/GENERATION.json`); see requirements AC9.1 / AC9.12.
- Readiness: `.deft/directive/wiring-ready.<runtime-version>.json` (withheld when git/hooksPath cannot activate).
- Ownership / generation: `GENERATION.json`.
- **No** `.deft/core` content copy on the OVPR path.


## Host agent hooks (v261118 / v261130 / v261202)

```text
Host (Grok / Claude / Cursor / Codex / agy / Pi via thin .pi/extensions/deft-directive.js spawner)
  → node <host-deposit>/deft-hook.mjs --host … --event …
       → entry guards: disable flag → missing pin (project install message; a person runs it, nothing is let through) → else
       → load node_modules/@deftai/directive-runtime/dist/hook-bin.js
            → pin identity: installed ≠ pin → block with the project install message (that exact install is let through)
            → policy / allow-deny (dispatcher)
```

- The `.mjs` outer is deposited and committed; it must run with Node only (no shell `.sh`).
- **(v261202, #7753 / #7771)** For Pi (`@earendil-works/pi-coding-agent` >= 1.7.0), Directive commits `.pi/extensions/deft-directive.js` alongside `.pi/deft-hook.mjs` (both recorded in `.deft/GENERATION.json`). The extension resolves the nearest Git checkout top (`v261119` locator rule), spawns `node <checkout-top>/.pi/deft-hook.mjs --host pi --event <E>` without a shell (`shell: false`), fails closed on spawn error/timeout/non-zero/unparseable stdout, deep-freezes `event.input` on allow, holds zero policy, and duplicates zero AC9.12 guards. `directive doctor` remains strictly read-only (AC8.8 / AC9.10; no `doctor --fix` writes; `directive install --repair` for wiring; project PM install for missing pin).
- Pin product logic stays in `node_modules` (one version). Do not copy full `hook-bin` into `.deft/` or `.agents/`.
- Git hooks use the deposited `.githooks` helper (Git provides `sh` on Windows); that is a different runner from Grok's no-shell host exec.
- AC8.6 automatic setup when the pin is present but readiness is stale is unchanged.

## Preapproval

Install / upgrade / uninstall use one bounded launcher plan and a single approval (`--yes` or interactive `[y/N]`). `--dry-run` = plan only. Default human plans are plain-language effect bullets; exact PM argv at `-v` / `--verbose`.

## Legacy conversion

- **Latest legacy (L0):** exact pre-split `@deftai/directive` pin + copied `.deft/core` → `directive upgrade` converts in place (strip triad + lockfile purge, pin runtime, setup, migrate).
- **Older shapes (Wave 3):** detect → removal-step strategies or honest unsupported; see requirements AC10 / AC14 and history file.
- **(v261118) Launcher entry order:** disable flag → no runtime pin and an old-style project → run the project's own installed pre-split copy, or the old-layout message when none is installed (§A6.7); a runtime pin → the AC9.12 order (a bare `deft-hook` call there is out-of-date wiring: AC10.11). The host `.mjs` outer exists only in OVPR repos and never checks for an old layout.

## Self-hosting (`deftai/directive` itself)

After cutover (#5514):

1. Exact `@deftai/directive-runtime` pin in the monorepo root (ordinary consumer).
2. Global launcher only as launcher; HEAD is **not** the install engine for this checkout.
3. `task` / hooks use the pinned runtime; build/release scripts may import HEAD as a library.
4. Managed `AGENTS.md` lags the release like any consumer; maintainer header above the marker is the HEAD overlay.

During the integration train, this repo used a sterile field (no governing install) and outside-tree fixtures. That process is historical; see [install-ovpr-implementation-strategy.md](./install-ovpr-implementation-strategy.md).

## Release pairing

Publish **launcher and runtime together at the same version** (AC13.4). Dist-tags:

- `@latest` — production pair after GA
- `beta` — paired prerelease (allowed from integration tip before master merge)
- Local Verdaccio `yolo-cp-*` — YOLO inner loop only

## Doctor compose

`directive doctor` = install-sync diagnosis, then `--- product doctor ---`, then full product suite. `--data-status` stays machine-only.
