section: Fixed

- A parent session is no longer locked out of mutation `session:start` when a same-provider research child overwrote the applying-host record and no live lease backs it: the caller is admitted under its own id. The repair text now names the caller's id and `applying-host:release`, and `session:start --help` / `-h` prints usage without any applying-host check or write (#7579).
