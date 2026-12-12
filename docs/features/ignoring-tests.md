# Ignoring tests

**In one line:** ignore a test, a suite or a whole test file until you press Stop: Start and on-save reruns leave it out, and ▶ Run still runs it when you ask.

| | |
|---|---|
| **Who it is for** | Anyone with a slow, flaky or broken test in the way of the rest |
| **Frameworks** | Jest (including Create React App), Vitest, Angular, pytest, Go |
| **Requirements** | [Ignoring tests: requirements](../requirements/ignoring-tests.md) |
| **How it is built** | [Ignoring tests: design](../development/design/ignoring-tests.md) |

---

## The problem

You are fixing one part of the code, and a test elsewhere keeps getting in the way: it takes a minute, it fails for a reason you will deal with later, or it needs a service that is down. Skipping it means editing the test (`it.skip`, `@pytest.mark.skip`, `t.Skip()`) and remembering to undo it before you commit.

## What Live Test Runner does

Hover a file, suite or test in the Test Explorer and click **⊘**. It is ignored until you press Stop. Nothing in your project changes.

| | While it is ignored |
|---|---|
| **Start** and **on-save reruns** | Leave it out. An ignored file never starts; an ignored suite or test is left out of its file's run |
| **▶ Run** / **▷ Debug** on it | Runs it anyway, and shows the result |
| The Explorer | Shows it struck through with ⊘. While anything is ignored, the list toolbar has **Un-ignore all** (⊘, next to *Show failures only*) and the status filter has **Ignored** |
| The counts | It counts in the total, not as passed or failed. The status bar adds "· 5 ignored" |
| AI assistants | `LTR_get_status` and `LTR_list_tests` report it as ignored |

**Several at once:** Cmd-click (Ctrl-click on Windows and Linux) or Shift-click rows to pick them. A bar offers **⊘ Ignore**, **Un-ignore** and **▶ Run only these**.

**Run only these** ignores everything except what you picked, then runs it. Use it to work on a few tests without the rest of the suite running on every save.

**Un-ignore** (⊘ again on the row, **Un-ignore all** in the list toolbar, or *Live Test Runner: Un-ignore All Tests*) runs those tests again straight away while testing is on. Inside an ignored file or suite you can un-ignore just one test or suite: it runs, the rest stays ignored. **Stop** un-ignores everything.

### Example

`checkout.test.ts` takes 40 seconds and fails because a sandbox API is down. You click ⊘ on it. Every save now reruns your other tests in a few seconds, and the Explorer shows `checkout.test.ts` struck through. When the API is back, you click ⊘ again and it runs.

## Good to know

- **Until Stop only.** Ignores are kept in memory, never on disk. A new session runs everything.
- **Coverage** shows what the tests that ran covered. After an ignored test's file runs again, that test's lines no longer count.
- An ignored file can still start when the framework itself picks the tests a save affects (Jest's `--findRelatedTests`, `vitest related`) before Live Test Runner has a trace. Its result is not shown, and its ignored tests stay shown as ignored.
- A test that is skipped in code (`it.skip`, `@pytest.mark.skip`, `t.Skip()`) stays skipped when you un-ignore it.
- Go leaves an ignored subtest out by its name pattern (`-skip`); two ignored subtests with the same name under different parents can also leave out a same-named cousin.

## Related

- [User guide: Ignoring tests](https://eshandias.github.io/live-test-runner/guide/#ignoring-tests)
- [On-save reruns](on-save-reruns.md) · [Test Explorer and editor](test-explorer.md)
