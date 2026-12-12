# `@live-test-runner/runner`

Framework-agnostic Jest execution engine. Finds the right binary, resolves the config, spawns Jest, and returns parsed results. Has no dependency on VS Code.

---

## What it does

Given a project root and a list of test files to run, this package handles everything needed to invoke Jest and return structured results:

1. Detect which framework the project uses (Jest, CRA, etc.)
2. Resolve the Jest binary from the project's own `node_modules`
3. Resolve or extract the Jest config
4. Spawn Jest with deterministic flags
5. Parse the JSON output into typed result objects

---

## Public API

```typescript
import { JestRunner, type JestJsonResult } from '@live-test-runner/runner';

const runner = new JestRunner();
const result: JestJsonResult = await runner.runFile(projectRoot, testFilePath);
```

The extension depends only on the `TestRunner` interface — never on `JestRunner` directly.

---

## Architecture

```
CommandRunner (generic orchestrator)    detection hook, binary/config, chunking, kill, coverage
  └── JestRunner                        Jest flags only (buildArgs per run kind, --listTests parsing)
        ├── FrameworkDetector           reads package.json → picks adapter (CRA before Jest)
        ├── FrameworkAdapter            binary + config + result-file flag + JSON parser + createRunner
        ├── BinaryResolver              resolves Jest's JS entry point (jest/bin/jest.js) from the project
        ├── Executor                    runs it with node (no shell), reads the result file on exit
        └── ResultParser                Jest JSON → RunResult (behind adapter.parseResult)
                                        Vitest: parsing/VitestResultParser.ts (parseVitestResult)
```

Each command is `[user-command words] [--config …] [adapter extra args] [framework args] [adapter.outputFileArg(tmp)]`; only the framework args come from the runner subclass (`buildArgs({ kind: 'list' | 'full' | 'files' | 'testCase' | 'related' })`). A `testCase` request may set `updateSnapshots` (`runTestCaseJson(file, pattern, isSuite, true)`): the framework rewrites the failing snapshots of the named tests (Jest `--ci=false --updateSnapshot`, Vitest `--update`); the extension sends it only after the user confirmed **Update snapshot**. Snapshot tests (`test/jestRunnerArgs.test.ts`) pin the Jest command lines.

### Framework Adapters

Each adapter implements `FrameworkAdapter`. Its `framework` is a `FrameworkId` — an open string id (the shipped ones are in `FRAMEWORK_IDS`), so a new adapter needs no edit to a shared union.

| Method | Purpose |
|--------|---------|
| `detect(projectRoot)` | Return true if this adapter handles the project |
| `resolveBinary(projectRoot)` | Return absolute path to the test runner's entry point / executable |
| `resolveConfig(projectRoot)` | Return path to a resolved config file, or undefined |
| `getExtraArgs(projectRoot)` | Any extra CLI flags needed |
| `outputFileArg(file)` | Flag(s) that make the runner write its JSON result to `file` (Jest: `--outputFile=<file>`) |
| `parseResult(passed, raw, stderr)` | The runner's JSON result → `RunResult` |
| `capabilities(projectRoot)` | What the framework can do at the installed version (`results`, `nameFilter`, `listTests`, `related`, `liveStream`, `coverage`) — never throws |
| `createRunner(options)` | The `TestRunner` for this framework (Jest, CRA → `JestRunner`) |

Current adapters:

| Adapter | Handles | Notes |
|---------|---------|-------|
| `JestAdapter` | Jest, Next.js + Jest | Jest finds its own config; config-relevant flags of the `test` script (`--config`, `--env`, `--resetMocks`, …) are passed on |
| `CRAAdapter` | Create React App | Runs `--showConfig` once per session to extract the hidden config (transformer options kept); caches in memory; uses react-scripts' own Jest |
| `VitestAdapter` | Vitest ≥ 3 (older best-effort) | A `vitest` dependency or Vitest config/workspace file, and no Jest dependency/config. Runs `vitest/package.json#bin` (`vitest.mjs`) with node — no `.bin` shim, no npx. Config: `vitest.config.*` > `vite.config.*`. Capabilities per installed major; refuses the editor's built-in Node when it fails Vitest's `engines.node`. Runner: `VitestRunner`. The `test` script's config-relevant flags are passed on, following `nr` / `npm run` / `pnpm` into other scripts (`testScriptVitestArgs`); its `--config` wins over the config files |
| `AngularAdapter` | Angular 21+ (Vitest through `@angular/build:unit-test`) | An `angular.json` project whose `test` target uses the unit-test builder with the Vitest runner (Karma: a clear warning). Runs the project's `@angular/cli/bin/ng.js test <project>` (one Angular project per command) with `--include` / `--filter` / `--list-tests`, our reporters and a runner config in the session folder; `CI=true` keeps `.angular/cache` out. Priority 250, before Vitest. Runner `AngularRunner` (extends `VitestRunner`) |
| `PytestAdapter` | pytest ≥ 7 on Python ≥ 3.12 (family `python`) | A pytest config (`pytest.toml` / `pytest.ini` / `pyproject.toml` `[tool.pytest…]` / `tox.ini` / `setup.cfg`), a root `conftest.py`, or pytest in the dependency files next to test files; priority 50, below every JS adapter. Binary: the project's interpreter, registered by the extension (`setPythonFor` / `pythonFor`, probed by `probePython`). Runner: `PytestRunner` (`python -m pytest -p ltr_pytest …`, node ids via `pytestNodeIds.ts`). Results, live events, per-test output, coverage and per-test contexts come from the shipped plugin `framework/pytest/ltr_pytest.py` (embedded as `ltrPytestSource.ts`) |
| `GoAdapter` | Go ≥ 1.21 (family `go`) | A `go.mod` and a `_test.go` file `go test ./...` reaches. `GoRunner` runs `go test -json -count=1` from the module root with the `go` registered per root (`setGoSettings` / `setGoInfo`, chosen by the extension) and reads the events from stdout (`ExecutorCommand.onStdoutLine`); no plugin |

pytest (`framework/pytest/`): `pytestConfig.ts` (`findPytestConfig`, `pytestSettings` — `python_files`, `python_classes`, `python_functions`, `testpaths`, `pythonpath`, `addopts`; `isPytestProject`; small INI / TOML readers), `pytestNodeIds.ts` (`nodeIdFor` / `nodeIdsFor`, `isTemplateName`, `pytestPluginDir`), `python.ts` (`probePython` — isolated mode, versions of Python / pytest / coverage / xdist / pytest-cov / debugpy; `unsupportedReason` with the minimum versions; `setPythonFor` / `pythonFor` registry; `describePython`), `ltr_pytest.py` (the plugin — tested by `python-tests/test_ltr_pytest.py` with pytester: `python -m pytest packages/runner/python-tests`) and `ltrPytestSource.ts` (generated by `scripts/embed-pytest-plugin.js`; `pnpm lint` fails when it is stale). `PytestRunner` passes test files relative to the root (`toPytestPathArg`) and explains exit statuses (`pytestExitReason`).

Go (`framework/go/`): `goTestJson.ts` (`GoTestStream`: test2json events → per-package results; a panic or `-timeout` fails the running test and the later ones "did not run"; build failures from `build-output`; `toFileResults` places tests in the file declaring their top-level function, a test with subtests as `isSuite`), `goTestFiles.ts` (`scanGoTestFile`: a tokenizer-based scanner of tests, fuzz targets, examples with output, literal `t.Run` subtests named as Go names them, testify suites, `TestMain`), `goNames.ts` (`goRunPattern` / `goSkipPattern`: one alternation per `/` level), `goPackages.ts` (`listGoPackages` / `GoModulePackages`: `go list -e -json`, test files, the import graph for related runs), `goModules.ts` (modules, `go.work`, nested modules), `goToolchain.ts` (finding and probing `go`), `goCoverProfile.ts` (profiles → istanbul; `go tool cover -mode=set` output → blocks at zero), `goCoverageSetup.ts` (the project's own coverage flags), `goTraceHook.ts` (`instrumentGoTestFile` and the hook added with `-overlay` for per-test coverage). `GoRunner.runLive` is the session batch (results, coverage, trace records).

Ignored tests (`ignoredTests.ts`): `IgnoredName` plus each framework's exclusion filter — `jestIgnorePattern` (`--testNamePattern '^(?!…)'`), `vitestIgnorePattern` (`-t`, or Angular's `--filter` via `VitestRunner.nameFilterArgs`; `liveCommand({ ignorePattern })`) and `pytestIgnoreEnv` (JSON `[file, name]` pairs in `$LTR_PYTEST_DESELECT`, `PYTEST_DESELECT_ENV`; `liveCommand({ ignoreEnv })`; the plugin deselects exact names and their parametrised cases in `pytest_collection_modifyitems`, unlike pytest's prefix-matching `--deselect`). A pattern applies to every file of a run, so the caller runs a file with ignored names alone.

Helpers: `utils/semver.ts` (`satisfies(version, range)` for `engines.node`; unknown syntax → undefined, never a failure), `utils/resources.ts` (the machine budget, sized by `setSpeedLevel('full' | 'balanced' | 'light')` / `totalWorkers()`: `parallelBatches()` batches at once, `workersPerBatch(cores, projectLimit)` workers each — at most half the cores together — `workerCount("50%")`, `availableMemory()` / `memoryLow()` (another batch waits while memory is low) and `lowerPriority(pid)` (`Executor` runs every test process below normal priority); `VitestRunner` passes `--maxWorkers`, plus `--minWorkers=1` below Vitest 4, with the config's lower limit kept, read by the `vitestProjects` probe as `VitestConfigInfo.maxWorkers`), `nodeRuntimeVersion()` and `resolvePackageBin(pkg, bin, fromDir)` in `resolution/BinaryResolver.ts`.

Workspace projects (`framework/projectDiscovery.ts`): `findTestProjects(folders)` → `DetectedProject[]` (`root`, `name`, `framework`, `reason`). A folder with its own test config is one project (its Jest `projects` / Vitest `test.projects` cover its packages); a monorepo root (`pnpm-workspace.yaml`, `package.json#workspaces`) without one is split into its workspace packages that have tests; nested roots are dropped; one folder with nothing recognised stays the project. Helpers: `workspaceGlobs`, `pnpmWorkspacePackages`, `expandWorkspaceGlobs`, `hasOwnTestConfig`, `testFrameworkOf`, `isInside`. `CommandRunner.listTestFiles(root)` is `discoverTests` plus the framework's file groups (Vitest: `projectName` per file when the config has several `test.projects`). `VitestAdapter.detect` also accepts a package whose `test` script runs `vitest` (Vitest hoisted in the monorepo root).

Mixed Jest + Vitest projects (`framework/frameworkRouting.ts`): `projectFrameworks(root, detected)` → `{ primary, mixed, reason }` (mixed = a Jest marker and a `vitest.config.*` / `vitest.workspace.*` of the root's own); `frameworkHint(source)` (`vitest` / `@jest/globals` imports, then `vi.` / `jest.` calls); `parseFrameworkRules(setting, baseDir)` / `matchFrameworkRule` / `globToRegExp` for `liveTestRunner.frameworks`; pure `assignFrameworks({ files, groups, primary, ruleFor, hint })` places each file in one framework (setting → single framework → ownership → hint → primary, with the defaulted files listed for a WARN). `allowFrameworkAt(root, fw)` / `isFrameworkAllowedAt` (`framework/allowedFrameworks.ts`): `JestRunner` / `VitestRunner` run a root detected as the other framework only when allowed.

Config helpers (`framework/jestConfig.ts`): `toInputConfig()` turns a normalized `--showConfig` project config back into `--config` input form, `pickGlobalConfig()` keeps run-relevant global options, `testScriptJestArgs()` reads the project's `test` script.

### Execution

Every run uses this Jest invocation:

```sh
jest --config <resolved> --watchAll=false --forceExit --no-bail --json \
     --outputFile=<tmpfile> --testLocationInResults
```

`--outputFile` is required. Jest's stdout is never parsed — on Windows, large JSON payloads are silently truncated through pipes.

Vitest runs (`VitestRunner`) look like this — subcommand and file paths first, so Vitest's option parser never reads a path as a flag's value:

```sh
node vitest.mjs run [<abs file>…] [--config <c>] [test-script flags] \
     --reporter=json --includeTaskLocation --passWithNoTests --watch=false \
     [-t <pattern>] --outputFile=<tmpfile>
node vitest.mjs list [--config <c>] [test-script flags] --filesOnly --json   # --json last: it takes an optional path
node vitest.mjs related <abs file> … --run …                                 # Vitest < 3: a full run instead
```

- `--reporter=json` always — it replaces reporters from the config (e.g. `dot`), which would leave no JSON.
- No `--root`: the project root is the cwd, so a config's own `root` stays in charge.
- `-t`: Vitest 5 matches names joined with `" > "` (`Outer > Inner > adds`), older versions with spaces; the json reporter's `fullName` uses spaces. `toVitestNamePattern()` turns each literal space of the escaped name into `(?: > | )`, so one pattern fits both (suites end with `(?: > | |$)`).
- Absolute file paths select exactly that file (Vitest resolves filters against its cwd).
- `--includeTaskLocation` (test line numbers) only for Vitest ≥ 3, where the CLI flag exists.
- Results: `parseVitestResult()` reads the json reporter (Jest's shape) for Vitest 1–5 — drops Vitest 1's empty file-level ancestor, counts from the tests (Vitest 1's counts are wrong), takes a load error from `message`, names a failing beforeAll/afterAll (whose error the report leaves out) and an unhandled error (exit 1, all passed) in plain words, drops Vitest 1's assertion positions posing as `location`, rounds durations. Real reports per major are in `test/fixtures/vitest/`.
- Browser-mode guard: `framework/vitestProjects.ts` reads the config's projects with the project's own Vitest (`createVitest`, a probe script, cached per config / package.json / installed Vitest mtime). With `rememberVitestConfigIn(dir)` (the extension: its temp folder) the answer is kept between sessions in `vitest-config-<hash>.json` and used at once, while a probe checks it in the background; a different answer (`sameConfigInfo`: coverage globs compared as a set) replaces it for the rest of the session. If some use browser mode, the test script picks no `--project`, and `RunnerOptions.includeBrowserProjects` is false, `VitestRunner.prepare()` adds `--project=<name>` for every other project and logs which were left out.
- Console output and failure details: `framework/vitestReporter.ts` is a Vitest reporter (written to the session dir, loaded with `--reporter=<file>` next to `default` and `json`; JSON goes to `--outputFile.json=`). It writes JSON lines to `$LTR_VITEST_EVENTS`: each console call with the test / suite / file that made it, and each failure (tests, suites = hooks, files) with message, diff and stack. `VitestRunner.afterRun()` attaches them: `ConsoleEntry.scope` / `scopeName`, test `failureMessages` = message + diff + `❯ file:line:col`, a suite or file failure → `FileRunResult.failureMessage`.
- Execution trace (the extension's): `VitestRunner.liveCommand(files, { config })` passes a wrapper config with `--config` instead of the project's (`prepare()` still reads the project's own; `CommandRunner.commandArgs(request, configOverride)`), `projectConfigPath()` names the project's config; `framework/vitestTrace.ts` finds the project's own Vite for the wrapper (`viteEntryFor`, `vitestDirFor`, through `resolvePackageDir`, now exported).
- Output lines are tagged `[vitest#N]` (Jest keeps `[jest#N]`): `ExecutorCommand.label`, from `CommandRunner.processLabel`.

How Jest is started:
- `BinaryResolver.resolveJestEntry(dir)` / `resolveCraJestEntry(projectRoot)` find Jest's JS entry point through `jest/package.json` (Jest's `exports` hides `bin/jest.js`). `.bin` shims and `npx` are fallbacks only.
- `Executor` runs `.js` entry points with `nodeRuntime()` — `node` from PATH, else the editor's runtime with `ELECTRON_RUN_AS_NODE=1` — and **no shell**, so paths with spaces, `^…$` patterns and `a|b` arrive verbatim. Commands that need a shell (a user `jestCommand`, npx) get every argument quoted.
- `kill()` ends the whole process tree (`taskkill /T` on Windows, process group elsewhere). `ExecutorCommand.timeoutMs` stops a run that never finishes; `JestRunner.setFileTimeout()` sets it for single-file runs.
- File arguments go through `toJestPathArg()`: forward slashes, upper-case drive letter (Jest compares against its realpath'd `rootDir`).

`Executor` output handling:
- Pipes use `setEncoding('utf8')`, so multi-byte characters split across chunks stay intact.
- The raw sink (constructor arg) receives **complete lines only**, ANSI-stripped and tagged `[jest#N]`.
- Lines of the form `[LTR:<level>] msg` (written by instrumentation inside Jest) go to the logger at that level and are left out of the captured `stderr`.

### Logging

The runner has no VS Code dependency, so it logs through a replaceable sink:

```ts
import { createLogger, setLogSink } from '@live-test-runner/runner';

const log = createLogger('MyArea');      // log.trace/debug/info/warn/error
setLogSink((level, scope, message, err) => { /* forward anywhere */ });
```

The default sink writes info/warn/error to `console`. The extension installs its own sink at activation. `core` reuses this logger. Helpers: `stripAnsi(text)`, `tail(text, n)` (last *n* non-empty lines, for error context).

### Result types

```typescript
interface JestJsonResult {
  testResults: JestFileResult[];
  numPassedTests: number;
  numFailedTests: number;
  // ...
}

interface JestFileResult {
  testFilePath: string;
  status: 'passed' | 'failed';
  testResults: JestSuiteResult[];
}

interface JestSuiteResult {
  ancestorTitles: string[];
  title: string;
  status: Status;
  duration?: number;
  testResults: JestTestCaseResult[];
}

interface JestTestCaseResult {
  fullName: string;
  status: Status;
  duration?: number;
  location?: { line: number; column: number };
  failureMessages: string[];
}
```

`location` is populated by `--testLocationInResults` and used by `DecorationManager` to place gutter icons on the correct line.

---

## CRA-specific behavior

Create React App hides its Jest configuration. You cannot pass `--json`, `--outputFile`, or `--no-bail` to `react-scripts test`.

`CRAAdapter` solves this by:
1. Running `react-scripts test --showConfig --passWithNoTests` once per session
2. Extracting the embedded Jest config JSON from the output
3. Writing it to a temp file
4. All subsequent runs invoke Jest directly with full flag control

The extracted config is cached in memory. It is invalidated if `package.json` changes.

---

## Adding a new framework

1. Create `src/framework/adapters/YourAdapter.ts` implementing `FrameworkAdapter`
2. Create `src/YourRunner.ts` extending `CommandRunner` (`detectAdapter`, `buildArgs`, `parseTestList`, `coverageFile`; optionally `leadingArgs` for a subcommand + positionals and `processLabel` for the output tag) and return it from the adapter's `createRunner`. For another framework's project, `detectAdapter` returns `refusingAdapter(adapter)`
3. Register it in `FrameworkRegistry.default()` (`.register(new YourAdapter(), priority)` — higher priorities are tried first; `ADAPTER_PRIORITIES` has the shipped ones: CRA 300, Vitest 200, Jest 100)
4. Export from `src/index.ts`

No other files need to change.
