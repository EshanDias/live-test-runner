# Ignoring tests: design

How the feature is built. What it does for users is in [Ignoring tests](../../features/ignoring-tests.md); what it must do is in [the requirements](../../requirements/ignoring-tests.md), and the IDs below (I3, I4…) point there.

## Overview

```mermaid
flowchart LR
  ui["Explorer ⊘ / selection bar<br/>(testListLayout.js, testListView.js)"] --> cmd["liveTestRunner.ignoreTests<br/>runOnly · unignoreAll"]
  cmd --> sm["SessionManager.setIgnored<br/>runOnly · clearIgnored"]
  sm --> store["ResultStore._ignored<br/>(ids, in memory)"]
  sm --> runs["_runFiles: ignored files dropped,<br/>files with ignored names alone"]
  runs --> br["batch runner: IgnoredName[] →<br/>framework filter"]
```

## Key files

| File | Role |
|---|---|
| `src/store/ResultStore.ts` → `setIgnored`, `ignoreAllExcept`, `clearIgnored`, `isIgnored`, `ignoredNodesIn`, `applyIgnored` | The ignored ids (files and nodes), shown as `skipped` + `ignored` in the tree; `markFileRunning` / `markNodeRunning` skip ignored nodes |
| `src/session/SessionManager.ts` → `setIgnored`, `runOnly`, `clearIgnored`, `_runFiles`, `_runTestCases`, `_runRelatedBatch` | Which runs leave what out; Stop clears the ignores |
| `packages/runner/src/ignoredTests.ts` | `jestIgnorePattern`, `vitestIgnorePattern` (negative look-ahead over full names), `pytestIgnoreEnv` |
| `packages/runner/src/GoRunner.ts` → `invocations`, `framework/go/goNames.ts` → `goSkipPattern` | Go: ignored top-level tests leave the `-run` list (exact); ignored subtests go in `-skip` (one alternation per level) |
| `packages/runner/src/framework/pytest/ltr_pytest.py` → `pytest_collection_modifyitems` | Deselects `$LTR_PYTEST_DESELECT` tests by exact node id |
| `src/session/{Jest,Vitest,Pytest}BatchRunner.ts` | Put `BatchRunOptions.ignored` on the command line (Angular goes through the Vitest batch runner; `AngularRunner.nameFilterArgs` uses `--filter`) |
| `src/webview/testListLayout.js`, `src/webview/views/testListView.js` | ⊘ row button, struck-through rows, multi-select, the selection bar, **Un-ignore all** in the list toolbar (shown only while anything is ignored) |
| `src/ai/tools.ts` | `ignored` in `LTR_get_status` and `LTR_list_tests`; "run everything" skips ignored files |

## How it works

1. **State.** `ResultStore._ignored` holds file and node ids. A node is ignored when it, a suite around it, or its file is in the set. Ignored tests that are not running show `skipped`; `_skippedByIgnore` remembers which, so un-ignoring puts only those back to `pending` (a real `it.skip` stays skipped). Serialised files and nodes carry `ignored: true`.
2. **Whole files (I2).** `_runFiles` drops ignored files unless the run is explicit (`rerunScope`, an assistant's run of named files). Trace-based test-case reruns drop ignored cases.
3. **Suites and tests (I3, I4).** `_ignoredNamesIn(file)` lists the top-most ignored suites and tests of a file as `IgnoredName` (full name, escaped pattern, suite or test). A file with any gets a batch of its own, and the batch runner turns the list into the framework's filter:
   - Jest: `--testNamePattern '^(?!(?:Suite)(?: |$)|(?:Suite test)$)'`
   - Vitest: `-t` with the same shape, each space matching ` > ` or ` ` (Vitest 5 and older name styles)
   - Angular: the same pattern through `--filter`
   - pytest: `$LTR_PYTEST_DESELECT` = `[[file, "Class::test[param]"], …]`; the plugin deselects exact names and everything under them
   - Go: the file's package runs with `-run` listing its top-level tests minus the ignored ones, and `-skip` for ignored subtests
4. **Marking running.** `markFileRunning` skips ignored nodes, so a run that leaves them out never marks them running, and `cleanupStaleNodes` never removes them (pytest reports nothing for a deselected test).
5. **Related runs (I10).** Jest's `--findRelatedTests` and `vitest related` pick their own files, so there is no safe name filter. Results for ignored files are dropped (`owns`), and `applyIgnored` puts ignored tests back after each result.
6. **Un-ignore and Stop (I6, I7).** Un-ignoring reruns the files involved when a session is on. `stop()` calls `clearIgnored()`. `resetToPending()` (Start) re-applies the ignores.

## Design decisions

| Decision | Reason | Alternatives considered |
|---|---|---|
| Until Stop, in memory only | Nothing new is stored, so there is no privacy change; skipping in code already covers "always" | Remembered per workspace (would need storage and a `PRIVACY.md` entry) |
| **Un-ignore all** is a toolbar button, shown only while anything is ignored | Ignored rows stay in the list, struck through, so the toolbar needs only the way back; the **Ignored** filter shows just them | A banner above the list with the count, **Show** and **Un-ignore all** (it took space and repeated what the rows show) |
| Un-ignoring inside an ignored file / suite splits that ignore | The file or suite is un-ignored and its other children are ignored one by one (`ResultStore._unignore`), so the chosen test runs and the file runs with a name filter for the rest | Refusing it (the row offered Un-ignore but nothing changed) |
| Ignored tests show `skipped` + `ignored` | The counts and the status bar stop treating an ignored failure as a failure; the flag tells it apart from `it.skip` | A new `ignored` status (every consumer of `TestStatus` would need a case) |
| Negative name patterns, one file per batch | One process per file only when needed; a pattern spans every file of its batch, so sharing a batch could leave out a same-named test elsewhere | One pattern per batch (wrong tests skipped); editing the test files (never touch the project) |
| pytest by our plugin, not `--deselect` | `--deselect` matches node-id prefixes (`test_a` would also drop `test_ab`) | `-k` (matches substrings and markers) |
| Explicit ▶ Run runs an ignored test | An explicit click always works, as outside a session | Ask to un-ignore first |
| Related runs: drop results, no filter | A project-wide name pattern could leave out a same-named test in another file | Vitest `--exclude` (version-dependent, and it is a glob) |

## Testing

- Unit: `test/ignoredTests.test.ts` (store, Explorer filter), `packages/runner/test/ignoredTests.test.ts` (patterns), `test_ignored_tests_are_deselected_by_exact_name` (plugin).
- e2e: `ignore-tests` (Jest), `ignore-tests-vitest`, `ignore-tests-pytest`, `ignore-tests-angular`, `ignore-tests-go` (one shared scenario, `e2e/lib/ignoreTests.js`); `diag-screenshots-ignore` drives multi-select and "Run only these" in the real webview.
- Unit: `test/aiTools.test.ts` (AI tool fields, "run everything").
- Gap: related runs with an ignored file (I10, e2e).
