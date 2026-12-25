# Herdr Workbench

Run `node scripts/lint-invariants.mjs && node scripts/check-privacy.mjs && node --test --test-concurrency=4 tests/*.test.mjs && bash install.sh --skip-tests`.
After UI/DocView/HTML/Web/SSH changes, actively reload Herdr and verify live GUI + SSH via `cua-driver` + `herdr-app status` (`errors: []`); never hand untested reachable GUI boundaries to the user.
Before you branch, merge, clean up, push or ask the user: read `CLAUDE.md` (which machine does what; finish with `node scripts/finish-work.mjs`).
