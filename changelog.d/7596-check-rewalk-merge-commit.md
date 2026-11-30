section: Fixed

- `deft check` now re-walks a just-completed story at the merge commit `scope:complete` proved, so a later refactor no longer fails a shipped story; a delivered brief whose proof no longer matches is refused, never read from the working tree (#7596).
