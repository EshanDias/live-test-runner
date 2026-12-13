/**
 * The Go {@link FrameworkServices} bundle. The only place outside the Go
 * classes themselves that builds them.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import { FRAMEWORK_IDS, GoAdapter as GoRunnerAdapter, CommandRunner, goFor, goSupportsTrace, totalWorkers, invalidateGoPackages } from '@live-test-runner/runner';
import { FrameworkServices } from './FrameworkServices';
import { GoAdapter } from './GoAdapter';
import { GoProjectConfig } from '../session/GoProjectConfig';
import { GoBatchRunner } from '../session/GoBatchRunner';
import { CoverageStore } from '../coverage/CoverageStore';
import { goToolchains } from '../go/GoToolchains';

export function createGoServices(options: {
  /** The project's session folder (results, coverage, overlay files). */
  sessionDir: string;
  coverageStore: CoverageStore;
  /** Sink for raw go test output (the "Test Output" channel). */
  rawLog: (msg: string) => void;
}): FrameworkServices {
  const { sessionDir, rawLog, coverageStore } = options;
  const runnerAdapter = new GoRunnerAdapter();
  const projectConfig = new GoProjectConfig();
  const newRunner = (logger: (msg: string) => void) =>
    runnerAdapter.createRunner({ logger, tmpDir: sessionDir }) as CommandRunner;
  return {
    framework: FRAMEWORK_IDS.go,
    language: 'go',
    displayName: 'Go',
    // One go test process per project: Go builds and runs packages in parallel
    // itself (-p = the machine's budget), sharing one build. Package arguments
    // (not files) go on the command line, so a batch can hold a whole module.
    batchPolicy: { maxParallel: 1, maxFilesPerBatch: 5000, workersPerProcess: totalWorkers() },
    terms: {
      name: 'Go',
      config: 'go.mod',
      configRulesShort: 'packages / build tags',
      configRules: 'packages / build tags / GOOS',
      listCommand: 'go list',
      relatedCommand: 'the packages that import it',
      batchRun: 'go test batch',
      plainRun: 'plain go test',
      fallbackLoss: 'slower; no coverage for these files',
    },
    // Covering tests from per-test coverage (Go ≥ 1.23); the Timeline is not built for Go.
    features: { trace: true, timeline: false },
    traceOffReason: (projectRoot) => {
      const info = goFor(projectRoot);
      return info && !goSupportsTrace(info) ? `Go ${info.version} has no per-test coverage hook (needs Go 1.23)` : undefined;
    },
    adapter: new GoAdapter(sessionDir),
    projectConfig,
    batchRunner: new GoBatchRunner(newRunner, { store: coverageStore, sessionDir, projectConfig }),
    instrumentedRunner: undefined,
    createSessionRunner: () => newRunner(rawLog),
    whyNotReady: async (projectRoot) => {
      invalidateGoPackages(projectRoot);
      try {
        await goToolchains().ensure(projectRoot);
        return undefined;
      } catch (err) {
        return (err as Error).message;
      }
    },
    settingsFingerprint: () => {
      // Tags and flags change which files go list returns.
      const ltr = vscode.workspace.getConfiguration('liveTestRunner');
      const go = vscode.workspace.getConfiguration('go');
      return `go|${JSON.stringify([ltr.get('goPath') ?? '', ltr.get('goTestArgs') ?? [], go.get('testFlags') ?? [], go.get('buildTags') ?? ''])}`;
    },
    configFileNames: ['go.mod', 'go.work', 'go.sum'],
    // go.mod / go.work change which packages and dependencies exist; go.sum which versions.
    isConfigFile: async (filePath, projectRoot) => {
      const name = path.basename(filePath);
      if (name === 'go.work') { return true; }
      return path.dirname(filePath) === projectRoot && (name === 'go.mod' || name === 'go.sum');
    },
  };
}
