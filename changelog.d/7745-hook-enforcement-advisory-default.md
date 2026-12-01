section: Added

- Add `plan.policy.hookEnforcement` (`"advisory" | "strict"`), defaulting consumer repositories to `"advisory"` (irreversible safety rails stay fail-closed while process/ceremony PreToolUse gates downgrade to `allow` with a `Warning:` advisory) and pinning `"strict"` explicitly in `deftai/directive` (#7745).
