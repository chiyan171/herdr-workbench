# Herdr Workbench

Run `node scripts/lint-invariants.mjs && node scripts/check-privacy.mjs && node --test --test-concurrency=4 tests/*.test.mjs && bash install.sh --skip-tests`.
Keep changes minimal; add behavior-level property tests for fixes/optimizations.
Never regress instant-open/stability invariants enforced by `LINT-PERF-1..5`, `DV1..DV11`, `FW18..FW21`, and `WV1..WV12`.
After UI/DocView/HTML/Web/SSH changes, actively reload Herdr and verify live GUI + SSH via `cua-driver` + `herdr-app status` (`errors: []`); never hand untested reachable GUI boundaries to the user.
