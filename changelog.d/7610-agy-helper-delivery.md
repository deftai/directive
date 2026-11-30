section: Changed
- Antigravity (agy) helpers deliver their own work: a helper renames its generated branch to the story branch with a plain `git branch -m` (a forcing `-M` is now denied), pushes, opens the PR with `deft-story: N` and drives it to merge-ready. The agy deny text, the swarm agy row and the agy host docs describe the helper path (#7610, slice of #7580).
