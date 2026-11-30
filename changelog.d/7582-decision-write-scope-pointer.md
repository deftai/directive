section: Fixed
- `deft decision:write` no longer fails with "Unexpected token #" when the scope ref is an issue ref or a non-JSON file; a failed scope-pointer attach now names the file and parse error and says the decision file was written and how to retry (#7582).
