// ── Public API ────────────────────────────────────────────────────────────────

export { LTR_BASE_TMP_DIR, LTR_BASE_CACHE_DIR } from './constants';

// Core interface — the extension layer depends only on this
export { TestRunner, RunnerOptions } from './TestRunner';

// Shared result types (canonical names)
export {
  Framework,
  FrameworkId,
  FrameworkCapabilities,
  FRAMEWORK_IDS,
  PackageManager,
  TestResult,
  RunResult,
  FileRunResult,
  TestCaseRunResult,
  ConsoleEntry,
} from './types';

// Backward-compatible type aliases — kept so existing imports don't break
export {
  JestJsonResult,
  JestFileResult,
  JestTestCaseResult,
  JestConsoleEntry,
} from './types';

// Runners: the generic command-line runner and the Jest one built on it
export { CommandRunner, RunRequest, TestFileList } from './CommandRunner';
export { JestRunner, toJestPathArg } from './JestRunner';
export { VitestRunner, toVitestNamePattern, toVitestPathArg } from './VitestRunner';
export { AngularRunner, ANGULAR_COVERAGE_DIR_ENV } from './AngularRunner';
export { AngularAdapter } from './framework/adapters/AngularAdapter';
export { readAngularWorkspace, angularProjectOf, AngularWorkspace, AngularProject } from './framework/angularWorkspace';
export { PytestRunner, toPytestPathArg, PytestListing, PYTEST_EVENTS_ENV, PYTEST_LIST_ENV, PYTEST_COVERAGE_ENV, PYTEST_DESELECT_ENV, pytestExitReason } from './PytestRunner';
export { PytestAdapter } from './framework/adapters/PytestAdapter';
export {
  PythonInfo,
  MIN_PYTHON,
  MIN_PYTEST,
  probePython,
  unsupportedReason,
  describePython,
  setPythonFor,
  pythonFor,
} from './framework/pytest/python';
export {
  PytestConfigFile,
  PytestSettings,
  PYTEST_CONFIG_FILES,
  DEFAULT_PYTHON_FILES,
  findPytestConfig,
  pytestSettings,
  isPytestProject,
  configuresPytest,
  mentionsPytest,
  hasPytestTestFiles,
  uvWorkspaceGlobs,
  parseIni,
  parseTomlTables,
  splitArgs,
  addoptsRunInParallel,
} from './framework/pytest/pytestConfig';
export { GoRunner, GoInvocation, GoLiveOptions, GoLiveCoverage, GoLiveResult, invalidateGoPackages, scanGoFile } from './GoRunner';
export { GoAdapter } from './framework/adapters/GoAdapter';
export { GoInfo, GoSettings, MIN_GO, MIN_GO_TRACE, setGoSettings, goSettingsFor, goFor, setGoInfo, unsupportedGoReason, goSupportsTrace, goCandidates, findGo, probeGo, describeGo, moduleOf } from './framework/go/goToolchain';
export { isGoModule, hasGoTestFiles, goWorkUses, nestedGoModules, isGoTestFile, goSkipsDir } from './framework/go/goModules';
export { GoPackage, GoModulePackages, listGoPackages, parseGoList, buildTagsOf, testFilesOf, execGo } from './framework/go/goPackages';
export { GoTestFileInfo, GoTestFunc, GoSubtest, GoMethod, GoTestKind, scanGoTestFile, goSubtestName, hasTestPrefix, tokenizeGo } from './framework/go/goTestFiles';
export { GoEvent, GoTestStream, GoPackageResult, GoTestOutcome, goTreeOf, toFileResults } from './framework/go/goTestJson';
export { goLevels, goTestName, goRunPattern, goSkipPattern, quoteMeta } from './framework/go/goNames';
export { GoProfile, GoProfileBlock, GoIstanbulFile, parseGoProfile, asSetMode, goProfileToIstanbul, goFunctions, parseCoverInstrumented } from './framework/go/goCoverProfile';
export { GoCoverageSetup, goCoverageSetup, coverageCommands, parseCoverageFlags } from './framework/go/goCoverageSetup';
export { GO_HOOK_FILE, GO_HOOK_STUB_FILE, GO_TRACE_ENV, goTraceHookSource, goTraceHookStub, instrumentGoTestFile, writeGoOverlay, readGoTrace, GoTraceRecord, GoHookPackage } from './framework/go/goTraceHook';
export { IgnoredName, jestIgnorePattern, vitestIgnorePattern, pytestIgnoreEnv } from './ignoredTests';
export { nodeIdFor, nodeIdsFor, isTemplateName } from './framework/pytest/pytestNodeIds';
export { LTR_PYTEST_SOURCE } from './framework/pytest/ltrPytestSource';

// Framework layer — exposed so callers can detect framework without running
export { FrameworkDetector, DetectionResult } from './framework/FrameworkDetector';
export { FrameworkRegistry, ADAPTER_PRIORITIES } from './framework/FrameworkRegistry';
export { FrameworkAdapter, FrameworkFamily } from './framework/adapters/FrameworkAdapter';
export { JestAdapter, JEST_CAPABILITIES } from './framework/adapters/JestAdapter';
export { CRAAdapter, craConfigPath } from './framework/adapters/CRAAdapter';
export {
  VitestAdapter,
  VitestInstall,
  vitestCapabilities,
  VITEST_BASELINE_MAJOR,
  VITEST_CONFIG_FILES,
  VITE_CONFIG_FILES,
} from './framework/adapters/VitestAdapter';
export { UnsupportedFrameworkError } from './framework/UnsupportedFrameworkError';
export { toInputConfig, pickGlobalConfig, testScriptJestArgs, testScriptNodeOptions, jestNodeEnv, npmrcNodeOptions, jestEsmHint } from './framework/jestConfig';
export { testScriptVitestArgs, VitestScriptArgs } from './framework/vitestConfig';
export { vitestProjects, vitestConfigInfo, vitestCoverageInstalled, rememberVitestConfigIn, vitestConfigCachePath, VitestProjectInfo, VitestConfigInfo } from './framework/vitestProjects';
export {
  VITEST_EVENTS_ENV,
  VitestEvent,
  VitestLiveEvent,
  VitestLogEvent,
  VitestErrorEvent,
  applyVitestEvents,
  liveFileResult,
  fileKey as vitestFileKey,
} from './framework/vitestReporter';
export { refusingAdapter } from './framework/refusingAdapter';
export {
  RoutedFramework,
  ProjectFrameworks,
  projectFrameworks,
  routedFrameworkOf,
  ROUTED_FRAMEWORKS,
  SETTING_FRAMEWORKS,
  frameworkHint,
  FrameworkRule,
  FrameworkRuleSetting,
  globToRegExp,
  parseFrameworkRules,
  matchFrameworkRule,
  AssignmentRule,
  FrameworkAssignment,
  AssignInput,
  AssignOutput,
  assignFrameworks,
  allowFrameworkAt,
  isFrameworkAllowedAt,
} from './framework/frameworkRouting';
export {
  DetectedProject,
  findTestProjects,
  projectsInFolder,
  hasOwnTestConfig,
  testFrameworkOf,
  workspaceGlobs,
  pnpmWorkspacePackages,
  expandWorkspaceGlobs,
  isInside,
  pyprojectName,
  goProjectsInFolder,
} from './framework/projectDiscovery';

// Lower-level layers — exposed for testing and advanced usage
export { BinaryResolver, nodeRuntime, nodeRuntimeVersion, NodeRuntime, resolvePackageDir } from './resolution/BinaryResolver';
export { viteEntryFor, vitestDirFor } from './framework/vitestTrace';
export { parseVersion, compareVersions, satisfies } from './utils/semver';
export { coreCount, parallelBatches, workersPerBatch, workerCount, availableMemory, memoryLow, lowerPriority, setSpeedLevel, speedLevel, totalWorkers, SpeedLevel, SPEED_LEVELS, setSpeedStrict, speedStrict, adaptiveWorkers, adaptiveCeiling, physicalCores, primePhysicalCores, maxBatchSlots, workersNow, machineBusyCores, machineLoad, oursInWindow, psSeconds, largestTestProcessMemory } from './utils/resources';
export { registerProjectRoot, toRunnerPath, fromRunnerPath, toSpawnPath, toJestPath, fromJestPath } from './resolution/RunnerPaths';
export { Executor, tail } from './execution/Executor';

// Logging — the extension installs a sink so runner/core logs reach its log channel
export {
  createLogger,
  setLogSink,
  stripAnsi,
  describeError,
  LogLevel,
  LogSink,
  ScopedLogger,
} from './utils/logger';
export { ResultParser } from './parsing/ResultParser';
export {
  parseVitestResult,
  VITEST_HOOK_FAILURE,
  VITEST_FILE_FAILURE,
  VITEST_UNHANDLED_ERROR,
} from './parsing/VitestResultParser';
export { emptyRunResult, mergeRunResults } from './parsing/runResults';
export { mergeFileResults, mergeByFile } from './parsing/mergeFileResults';
