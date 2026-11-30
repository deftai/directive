section: Fixed
- `pr:watch` and `pr:merge-ready` now report `ci_never_scheduled`, naming the workflow path and the missing `merge_group` trigger, when a queued PR's required `workflows` rule has no run on the merge-group head. `pr:watch` text and `--json` output now show the remediation text for `ci_absent_required` and `ci_never_scheduled` (#7615).
