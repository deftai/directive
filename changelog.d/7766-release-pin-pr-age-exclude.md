section: Fixed
- Fixed `task release:pin-pr` so it retains the outgoing `@deftai/directive-runtime` version in `minimumReleaseAgeExclude` while updating `pnpm-lock.yaml` and removes it before `pnpm install --frozen-lockfile`, preventing `<24h` `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` failures when two releases are cut within 24 hours (#7766).
