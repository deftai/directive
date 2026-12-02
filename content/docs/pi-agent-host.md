# Pi Coding Agent Host (`@earendil-works/pi-coding-agent`, #7753)

Guide to running Directive with **Pi** (`@earendil-works/pi-coding-agent` >= 1.7.0) across CLI-only and hook-protected postures.

Legend (RFC2119): `!`=MUST, `~`=SHOULD, `≉`=SHOULD NOT, `⊗`=MUST NOT, `?`=MAY.

## Capability matrix row (non-Tier-1 CLI orchestration)

| Host | Dispatch provider key | Routing-gated (`ROUTING_GATED_DISPATCH_PROVIDERS`) | Subagent spawn tier | Occupancy identity source | Protected hook deposit |
|---|---|---|---|---|---|
| **Pi** (`@earendil-works/pi-coding-agent` >= 1.7.0) | `pi` (via `PI_CODING_AGENT=1` or `DEFT_AGENT_RUNTIME=pi`) | **No** (ungated; non-Tier-1) | **Non-Tier-1 CLI orchestration only** (no Tier-1 native spawn; never use Grok-only `spawn-seat:mint`) | `payload` (stdin session ID supplied by `.pi/extensions/deft-directive.js` when deposited; `PI_SESSION_ID` is print-companion only) | `.pi/extensions/deft-directive.js` → `node .pi/deft-hook.mjs --host pi --event <E>` (after OVPR `v261202` RC + deposit activation) |

## Two honest postures

### 1. CLI-only / hookless posture (no `.pi/` deposit active)
- `deft verify:routing` recognizes `pi` through the routing-only presence marker (`PI_CODING_AGENT=1` or `DEFT_AGENT_RUNTIME=pi`) when no competing declared host is active.
- `pi` stays outside `ROUTING_GATED_DISPATCH_PROVIDERS`, so honor-at-dispatch reports `routing-honor-ungated-provider`.
- Model/provider variables (`PI_PROVIDER`, `PI_MODEL`) and inherited `PI_*` variables NEVER identify `pi` or `grok`. When Pi runs as a nested child inside Claude Code, Cursor, Antigravity, OpenClaw, or Grok, the parent host takes precedence.
- Without the deposited `.pi/` extension, `session:start` minting is unchanged and pre-tool interception is **not active**; Directive relies on Git hooks (`.githooks/pre-commit`, `.githooks/pre-push`) and CLI gates.

### 2. Protected posture (with `.pi/` extension deposit active)
- Directive deposits two owned files tracked in `.deft/GENERATION.json`: `.pi/deft-hook.mjs` (the stable OVPR outer carrying `AC9.12` entry guards) and `.pi/extensions/deft-directive.js` (a thin Node-built-ins-only spawner holding zero policy and zero duplicated `AC9.12` guards).
- The extension resolves the nearest Git checkout top (`v261119` locator rule), spawns `node <checkout-top>/.pi/deft-hook.mjs --host pi --event <E>` with `shell: false`, fails closed on spawn error/timeout/non-zero/missing outer/unparseable stdout, and deep-freezes `event.input` on allow so later-loaded Pi extensions cannot mutate approved arguments.
- `directive doctor` stays strictly read-only (`AC8.8` / `AC9.10`, reporting `trust=manual-review-required`, `interception=not-directly-verified`). Damaged `.pi/` wiring recovers via `directive install --repair`; a missing or mismatched `@deftai/directive-runtime` recovers via the project package manager (`npm install` / `pnpm install --frozen-lockfile`, `AC9.7` / `AC9.12`).

## Rules
- ! Keep Pi non-Tier-1: run CLI orchestration (`deft` / `task`) directly; ⊗ invent a Tier-1 spawn adapter or reuse Grok-only `spawn-seat:mint`.
- ⊗ Infer `pi` or `grok` from `PI_PROVIDER` / `PI_MODEL`, or treat `PI_SESSION_ID` as an occupancy identity source.
