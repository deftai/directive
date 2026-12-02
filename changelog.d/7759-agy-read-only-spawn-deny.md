section: Fixed

- Enforced `read-only-deny` (`DEFT_HOOK_READ_ONLY=1` / read-only payload) before `#7609` helper and `#7734` native Antigravity (`agy`) spawn admission in `packages/core/src/hooks/dispatcher.ts`, restoring fail-closed read-only safety and fixing `agent-hooks-live-probe` (`agy/deny`), `directive doctor --full`, and `deft verify:session-ritual -- --tier=gated` in both `"strict"` and consumer `"advisory"` modes (#7759).
