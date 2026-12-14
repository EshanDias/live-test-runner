# Ignoring tests: requirements

What the feature must do, and how we check it does. For the plain-language description see [Ignoring tests](../features/ignoring-tests.md); for how it is built see [the design](../development/design/ignoring-tests.md). The [project-wide requirements](project-rules.md) apply too.

## Functional requirements

| # | The extension must… | Checked by |
|---|---|---|
| I1 | Ignore a file, suite or test from the Explorer until Stop; show it skipped and marked ignored, not counted as passed or failed | `ignoredTests.test.ts`, `ignore-tests` |
| I2 | Leave an ignored file out of Start, on-save reruns and the coverage refresh: it never starts | `ignore-tests`, `ignore-tests-vitest`, `ignore-tests-pytest`, `ignore-tests-angular`, `ignore-tests-go` |
| I3 | Leave an ignored suite or test out of its file's runs by its exact name: Jest `--testNamePattern`, Vitest `-t`, Angular `--filter` (negative patterns), pytest deselected by exact node id, Go: an ignored top-level test leaves the `-run` list and an ignored subtest goes in `-skip` (per level; two ignored subtests of one name under different parents may also leave out a same-named cousin); a same-named test elsewhere still runs | `ignoredTests.test.ts` (runner), `test_ignored_tests_are_deselected_by_exact_name`, `ignore-tests`, `ignore-tests-go` |
| I4 | Run a file with ignored tests in a batch of its own, so a name pattern never reaches another file | `ignore-tests` |
| I5 | Run an ignored file, suite or test on an explicit ▶ Run / ▷ Debug and show its result; it stays ignored | `ignore-tests` |
| I6 | Keep ignores across a restart (Start in a live session); forget them all on Stop | `ignore-tests` |
| I7 | Un-ignoring shows the tests as not run, reruns them at once in a live session, and leaves tests skipped in code skipped | `ignoredTests.test.ts`, `ignore-tests` |
| I8 | "Run only these" ignores everything but the picked rows (replacing earlier ignores) and runs them, with or without a session | `ignoredTests.test.ts`, `ignore-tests`, `diag-screenshots-ignore` |
| I9 | Pick several rows with Cmd/Ctrl-click and Shift-click; the selection bar ignores, un-ignores or runs only them | `diag-screenshots-ignore` |
| I10 | A related run the framework picks (no name filter possible) shows no result for an ignored file and puts its ignored tests back to ignored | `ignoredTests.test.ts` (`applyIgnored`) ⚠️ no e2e |
| I11 | Report ignored tests to AI assistants (`LTR_get_status` counts, `ignored: true` in `LTR_list_tests`); an assistant's "run everything" leaves ignored files out | `aiTools.test.ts` |
| I12 | While anything is ignored: **Un-ignore all** (⊘) in the list toolbar, an **Ignored** status filter and "· N ignored" in the status bar; no banner above the list | `diag-screenshots-ignore` |
| I13 | Un-ignoring a test or suite inside an ignored file or suite runs it and keeps the rest ignored; un-ignoring a file or suite un-ignores everything in it | `ignoredTests.test.ts`, `ignore-tests`, `ignore-tests-vitest`, `ignore-tests-pytest`, `ignore-tests-angular`, `ignore-tests-go` |
⚠️ marks a requirement no automated test checks yet.

## Out of scope

- Keeping ignores between sessions or VS Code restarts: they would need to be stored, and skipping in code (`it.skip`) already does that.
- Ignoring by pattern or tag.
