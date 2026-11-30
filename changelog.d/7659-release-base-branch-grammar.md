section: Fixed
- Release `--base-branch` is validated with the branch-name grammar before any git fetch or push, release fetches use the tracking-fetch argv, and the release push separates refs with `--` (AppSec subprocess-scm-02, #7659).
