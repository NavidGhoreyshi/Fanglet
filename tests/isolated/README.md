# Isolated synthetic framework suite

This suite uses small synthetic Blood fixtures to exercise the popup and site
builders and the source CLI. All generated extensions and test project inputs
live in disposable directories.

## Run the tests

Install the build prerequisites in the [root README](../../README.md#requirements).
For tests, add Node.js 24, npm, Make and the
[Linux system dependencies for Playwright](https://playwright.dev/docs/browsers#install-system-dependencies).
From the source root, these commands install the locked test dependency, download its
full Chrome for Testing build and run both suites headlessly.

```sh
npm ci --no-audit --no-fund
node node_modules/playwright-core/cli.js install --no-shell chromium
export CHROMIUM="$(node -p "require('playwright-core').chromium.executablePath()")"
"$CHROMIUM" --version
npm test
```

With the npm package cached, use `npm ci --offline`. If you already have a
compatible full Chromium build, skip the browser download and set `CHROMIUM`
to its executable path. The tests use `Extensions.loadUnpacked` through
DevTools in a temporary profile. Ordinary branded browsers and the standalone
headless shell may lack this support.

On Ubuntu 26.04 x86-64 with Clang and LLD 21.1.8 and Blood 0.0.24, both suites
ran with Python 3.14.4 and Chrome for Testing 151.0.7922.34, 159.0.8154.112
and 161.0.8219.4. Both also ran with Python 3.9.25 and Chrome for Testing
161.0.8219.4. Python 3.9 is end-of-life.
Use a maintained Python for development. These are individual test runs on
one machine. The suites exercise extension pages and matched tabs directly,
without automating the browser toolbar or a store installation.

`npm test` invokes `make test`. Use `make test-isolated` for the direct
builders or `make test-developer` for the source CLI.

Each target stages an explicit list of source files and the installed
`playwright-core` dependency in a temporary directory outside the repository.
The stage checks the installed version against the lockfile. It builds with
Blood's offline setting enabled and with automatic toolchain installation
disabled. Playwright runs a disposable Chromium profile, sets each test browser
context offline and fulfills test page requests locally.

## Coverage

- Integer model without storage and with full storage persistence.
- Structured snapshot model with bundled JSON data, session-only state, full storage and field
  storage (only the selected field persists), custom stylesheet variant and
  storage failure rollback/recovery.
- Resident model without a worker, including one data/Wasm request, no host
  request, DOM reuse, focus retention, direct isolated models, duplicate host
  import safety, session-only reload and rejected-view recovery.
- Resident worker with page access allowed on the exact HTTPS origin, denied on
  other origins/schemes, cross-window and active-tab bounds, bounded tab lookup,
  sender validation, lazy Wasm initialization, failed-load retry and restart.
- Structured snapshot worker without content scripts, typed page denial,
  malformed request/reply negatives, worker wake and storage failure recovery.
- Accessibility checks cover semantics, Chromium accessibility tree,
  Tab order, visible focus rings, Space/Enter activation, caret retention and
  empty-state visibility.
- Integrity and permission checks cover deterministic unpacked/ZIP
  parity, license/notice bytes, MV3 manifest allowlists, invalid option
  negatives, symlink/tamper/mismatch/duplicate rejection, and atomic publication
  rollback preserving the previous pair.
- The generic site adapter has its own Blood resolver and content adapter. Checks include matched exact
  host only, safe text links, large decimal IDs, MutationObserver updates,
  click isolation, new-tab links, optional status page/unreachable state and a
  site package without an action page.

## Limitations

The tests cover synthetic behavior and contracts. They make no timing claims.
For process-level network isolation, run the suite with OS network isolation.
The tests themselves configure offline mode in Chromium and Blood.

## Developer workflow

`make test-developer` runs all four shell examples from the
[developer guide](../../DEVELOPING.md) in a disposable workspace. It checks
the documented outputs, fills out the remaining mode matrix and tests the
integrity of existing builds without the compiler. It also opens the generated
note popup and verifies preview, clear and reload behavior.
