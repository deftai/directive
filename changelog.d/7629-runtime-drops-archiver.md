section: Fixed
- The published runtime no longer installs the release-only `archiver` package (and with it a vulnerable `minimatch`, GHSA-g3hv-75wg-m249); it is now a dev dependency loaded lazily by the release build (#7629).
