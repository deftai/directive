section: Added
- Added the `agent-memory` human-origin grant template (`deft authz:grant --template agent-memory --target claude --confirm`), read from the main checkout's authz store across all linked worktrees, so direct `.md` writes to Claude memory folders join the outside-every-checkout class while keeping configuration files and safety gates protected (#6413).
