# Coverage: requirements

What the feature must do, and how we check it does. For the plain-language description see [Coverage](../features/coverage.md); for how it is built see [the design](../development/design/coverage.md). The [project-wide requirements](project-rules.md) apply too.

## Functional requirements

| # | The extension must… | Checked by |
|---|---|---|
| C1 | Measure coverage during normal runs, with no extra run or command | `vitest-coverage`, `pytest-coverage`, `basic-full-run`, `coverage-live-go` |
| C2 | Mark each executable line covered, partial (a branch missed) or uncovered, on every line of a statement that spans several lines | `coverage-editing`; unit: `statementLines` |
| C3 | Count files no test loads as 0%, counted as the framework's own report counts them (Jest's `generateEmptyCoverage`, Vitest's provider, coverage.py), so totals match it | `angular-coverage-include`, `coverage-live`, `coverage-live-jest-v8`, `coverage-live-vitest`, `coverage-live-vitest-istanbul`, `coverage-live-vitest-notrace`, `coverage-live-vitest4`, `vitest4-notrace-coverage`, `coverage-live-pytest`, `coverage-live-pytest-nobranch` (each step compared with a plain run), `vitest-coverage`, `pytest-coverage`, `jest-vue`, `coverage-live-go` |
| C4 | Follow the project's coverage settings (Jest `collectCoverageFrom`, Vitest `coverage.include` / `exclude`, coverage.py's config), plus `coverageExclude` | `pytest-coverage`; unit: `coverageScope` |
| C5 | List the tests that ran a line in the hover, with their status, and the missed branches; a test file's rerun replaces its entries (a deleted test leaves the list) | `vitest-trace`, `pytest-related`, `jest-vue`; unit: `traceRecords` |
| C6 | Move bars with their lines while the file is edited; give an edited or new line no bar until it is measured again; keep bars through formatting | `coverage-editing`; unit: `lineMatch` |
| C7 | Tint a saved file until its rerun ends, then clear the tint whatever the outcome | `coverage-editing` |
| C8 | Hide and show bars and hover with `showCoverageInEditor` / the eye button | `coverage-editing` |
| C9 | Without a coverage package, still run the tests and say in the Coverage tab what to install | `pytest-no-coverage`; unit: `coverageOff` |
| C10 | Merge a file's coverage by line when Jest and Vitest both test it | unit: `coverageMerge` |
| C11 | Map coverage of compiled files (TypeScript, Vue, Svelte, Astro, Marko) back to their source lines | `ts-config`, `jest-vue`, `jest-svelte-esm`, `vitest-components` |
| C12 | Write no coverage files into the project | `vitest-coverage`, `pytest-coverage` |
| C13 | Equal what a fresh full run would report now: a test file's rerun **replaces** its coverage, so a removed test, a test that now fails before it reaches the code, a test file that reaches less, or code that stops calling a file lowers it (and a fixed test raises it again); ▶ Run on a test file or one test keeps it equal | `coverage-live`, `coverage-live-jest-v8`, `coverage-live-vitest`, `coverage-live-vitest-istanbul`, `coverage-live-vitest-notrace`, `coverage-live-vitest4`, `vitest4-notrace-coverage`, `coverage-live-pytest`, `coverage-live-pytest-nobranch`; unit: `coverageContributions`, `coverage-live-go` |
| C14 | Remove a deleted test file's coverage (a file the coverage settings list then shows 0%), and a deleted or renamed source file from the totals | `coverage-live`, `coverage-live-jest-v8`, `coverage-live-vitest`, `coverage-live-vitest-istanbul`, `coverage-live-vitest-notrace`, `coverage-live-vitest4`, `vitest4-notrace-coverage`, `coverage-live-pytest`, `coverage-live-pytest-nobranch`; unit: `coverageContributions`, `traceRecords`, `coverage-live-go` |
| C15 | Count a source file created during the session (0% while no test loads it) and recount an edited one, by the same rules as the scan at Start (Python: coverage.py's own analysis, nothing run) | `coverage-live`, `coverage-live-jest-v8`, `coverage-live-vitest`, `coverage-live-vitest-istanbul`, `coverage-live-vitest-notrace`, `coverage-live-vitest4`, `vitest4-notrace-coverage`, `coverage-live-pytest`, `coverage-live-pytest-nobranch`, `coverage-live-go` |
| C16 | After a save, rerun in full, once nothing else runs, the test files whose coverage predates the change (single tests rerun by name and related runs measure nothing); replace their results too; only in a session, stopped by Stop or a change on disk, once per change | `coverage-live`, `coverage-live-vitest`, `coverage-live-pytest`, `basic-on-save`, `disk-changes` |
| C17 | Say **Updating coverage (N files)…** and grey the totals while any file waits for that rerun; say how many test files ran without coverage (fallback runs) | unit: `coverageContributions` ⚠️ no e2e of the webview text |
| C18 | Measure per test file on every framework: Jest's own coverage per test file (the live reporter); Vitest and Angular through a wrapper of the project's own provider; pytest from its per-test contexts, crediting import-time lines to each importing test file | `coverage-live`, `coverage-live-jest-v8`, `coverage-live-vitest`, `coverage-live-vitest-istanbul`, `coverage-live-vitest-notrace`, `coverage-live-vitest4`, `vitest4-notrace-coverage`, `coverage-live-pytest`, `coverage-live-pytest-nobranch`, `angular-full-run`; plugin: `test_coverage_is_written_per_test_file` |
| C19 | Show for every file the same statements, branches, functions and lines as the framework's own full run with the project's settings and provider — Jest (Babel or `coverageProvider: 'v8'`), Vitest 3 / 4 (v8 or istanbul, trace on or off), Angular `ng test` (files no test loads only with `coverageInclude`: no source scan; every file the builder lists counts), coverage.py (with or without `branch`) — after every change in the session, on code with every kind of branch (`?.`, `??`, `||`, ternaries, default arguments, `switch`, `try`, classes, async) and on files several test files cover | `coverage-live`, `coverage-live-jest-v8`, `coverage-live-vitest`, `coverage-live-vitest-istanbul`, `coverage-live-vitest-notrace`, `coverage-live-vitest4`, `vitest4-notrace-coverage`, `coverage-live-pytest`, `coverage-live-pytest-nobranch` (every step compared with `h.plainCoverage`), `vitest-coverage`, `jest-vue`, `angular-full-run` (after the full run), `angular-coverage-include` (after the full run and a new file); unit: `istanbulMerge` (checked against istanbul-lib-coverage) |
| C20 | Go: measure as the project's own coverage command does — the first `go test` line with a coverage flag in its Makefile, Taskfile, justfile, scripts or CI workflow gives `-coverpkg`, `-covermode` and tags (a variable there is reported, Go's default used); without one, `go test -cover`; packages without tests count at 0 as Go reports them | `coverage-live-go`; unit: `go.test.ts` (goCoverageSetup) |
| C21 | Go: record each test's own coverage (Go ≥ 1.23) by one call inserted after each test's opening brace in build-time copies of the test files (`go test -overlay`; never written into the project; no wrapper frame, so tests that check their stack keep passing, and lines do not move), so covering tests and precise reruns work; parallel tests may share lines (more reruns, never fewer); a new or edited source file no test runs is counted from `go tool cover`'s instrumentation, nothing run | `coverage-live-go`, `go-on-save`, `repo-go`; unit: `go.test.ts` |

## Quality requirements

| # | Requirement |
|---|---|
| Q1 | Coverage maps are read from disk when a file is drawn, not kept in memory for the whole project. |
| Q2 | Redrawing while typing waits 150 ms after the last keystroke. |
| Q3 | Measuring never changes what the code does: instrumented code gives the same results as the original, including strict mode (`"use strict"`), `this` in methods called through `?.`, `return` values in code that carries Jest's coverage, and the line numbers in stack traces (unit: `jestTraceTransform`; e2e `failure-on-line`, `coverage-live` (its branch-heavy tests pass)). |

## Out of scope

- Coverage reports in HTML or other formats. The framework's own command still makes them.
