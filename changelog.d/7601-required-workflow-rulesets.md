section: Fixed
- `pr:watch` and `pr:merge-ready` now read required `workflows` rulesets and report `ci_absent_required` (naming the workflow path) instead of CLEAN or ready when the required workflow has not run on the head commit (#7601).
