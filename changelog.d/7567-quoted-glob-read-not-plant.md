section: Fixed

- A read-only `git diff | grep -E '...|... .* ...' | head || true` scan is no longer refused as a kill-switch plant (#7567); write forms stay refused.
