section: Fixed
- `cache fetch-all` now skips only entries fetched within the `verify:cache-fresh` max-age (24h by default), so a plain run refreshes the stale ones without `--force`, and the cache-fresh recovery hint no longer asks for `--force` (#7556).
