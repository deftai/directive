---
section: Fixed
issue: 7722
---
- `directive doctor` falls back to `frameworkRoot/package.json` `version` (ignoring `0.0.0`) when `VERSION` and legacy `.deft-version` are absent, fixing `Deft CLI vdev - Doctor` on OVPR repositories (#7722).
