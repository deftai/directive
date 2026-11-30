section: Fixed

- `deft cache fetch-all` and the cache drift probe no longer stop at 1,000 open issues, so `verify:cache-fresh` can pass on a repository with more open issues than that; an explicit `--limit` still bounds the listing (#7555).
