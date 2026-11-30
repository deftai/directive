section: Fixed
- `deft scope:complete` retries a failed rate-limit probe up to 3 times before refusing the merged-PR scan, and the refusal now names gh's exit code, stderr and the retry command (#7581).
