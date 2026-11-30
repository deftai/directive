section: Changed
- On an Antigravity (agy) helper call the deposited hook outer now takes the runtime from the parent repo, denies when the helper's copied hook entry or outer file differs from the parent's by any byte, and denies when the parent's hook, outer file or runtime is missing or broken (#7607, slice of #7580). The outer file name changes; `directive install --repair` refreshes it.
