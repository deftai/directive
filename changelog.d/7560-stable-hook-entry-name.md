section: Changed
- Host hook outers now use one stable filename per host (`<host dir>/deft-hook.mjs`) written atomically, with its LF-normalized SHA-256 recorded in `.deft/GENERATION.json` (AC9.1 amendment, #7560 / #7697).
- Switching upgrades and repairs rewrite legacy `deft-hook-<sha8>.mjs` files as Node-built-in-only forwarders that block with the `missing-hook` row when `deft-hook.mjs` is missing, and remove unreferenced forwarders on a later run.
- Updated `.prettierignore` (`**/deft-hook*.mjs`, AC13.3 amendment) and `.gitattributes` (`deft-hook*.mjs text=auto eol=lf`, including `.agents/deft-hook*.mjs`), and switched the agy helper outer integrity check to verify against `.deft/GENERATION.json`.
