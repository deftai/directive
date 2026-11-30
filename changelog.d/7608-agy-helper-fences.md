section: Changed
- Antigravity (agy) helper calls are fenced: a helper writes only inside its own worktree and its claimed story's `file_scope`, never into hook files, `.deft/` or `.git`, and moves only its own branch. With no claim record every helper write is denied, and a helper never spawns (#7608, slice of #7580).
