section: Fixed

- Committed host-hook outers now check the installed `@deftai/directive-runtime` version against the root `package.json` pin before spawning `hook-bin.js` (admitting the three exact project installs on `pin-mismatch` without running the stale runtime), and check the runtime's hook protocol level against `MIN_RUNTIME_HOOK_PROTOCOL` (`1`), blocking with the `hook-protocol-skew` message when older (#7560 / #7699).
