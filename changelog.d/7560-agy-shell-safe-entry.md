section: Fixed

- Registered `agy` hook entries now use a shell-safe `node -e` locator (running cleanly under both `cmd /c` and `/bin/sh -c` from `.agents/` and subfolders) that invokes `.agents/deft-hook.mjs` or emits `agy` deny JSON with the `missing-hook` row when missing; Claude's locator now uses the same `missing-hook` row (#7560 / #7698).
