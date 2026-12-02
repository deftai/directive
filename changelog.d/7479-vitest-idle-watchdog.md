section: Fixed
- Added a 15-second timeout to the version child-process tests and an unref'd 3-minute idle watchdog in the test-lane progress reporter that logs in-flight test files and the bounded descendant process tree when a run stalls (#7479).
