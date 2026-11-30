section: Fixed
- `release-rollback --base-branch` is validated with the branch-name grammar before any git command, and the rollback push separates refs with `--` (follow-up to AppSec subprocess-scm-02, #7659).
