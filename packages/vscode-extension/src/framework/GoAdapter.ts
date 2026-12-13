import * as path from 'path';
import * as vscode from 'vscode';
import {
  CommandRunner,
  GoAdapter as GoRunnerAdapter,
  GoRunner,
  goSettingsFor,
  isGoTestFile,
  registerProjectRoot,
} from '@live-test-runner/runner';
import { RunnerBackedAdapter } from './RunnerBackedAdapter';
import { RerunOptions } from './IFrameworkAdapter';
import { ResultStore } from '../store/ResultStore';
import { goToolchains } from '../go/GoToolchains';

/**
 * GoAdapter — the Go-specific part of the extension's framework adapter:
 * detection, the GoRunner, `-run` selections and the Delve launch config
 * (through the Go extension). Result mapping and the run operations are
 * RunnerBackedAdapter's: GoRunner reports in the shared shapes.
 *
 * Every run first makes sure the project has a Go toolchain (found and
 * probed once, see GoToolchains); without one nothing runs and the user is
 * told once how to get it.
 */
export class GoAdapter extends RunnerBackedAdapter {
  protected readonly displayName = 'Go';
  private readonly _runnerAdapter = new GoRunnerAdapter();

  async detect(projectRoot: string): Promise<boolean> {
    return this._runnerAdapter.detect(projectRoot);
  }

  override getFileGlob(): string {
    return '**/*_test.go';
  }

  override isTestFile(filePath: string): boolean {
    return isGoTestFile(filePath);
  }

  // ── Runs wait for the toolchain ─────────────────────────────────────────────

  override async discoverTests(projectRoot: string, rawLog: (msg: string) => void): Promise<string[]> {
    await goToolchains().ensure(projectRoot);
    return super.discoverTests(projectRoot, rawLog);
  }

  override async listTestFiles(projectRoot: string, rawLog: (msg: string) => void): Promise<{ files: string[]; groups?: Record<string, string> }> {
    await goToolchains().ensure(projectRoot);
    return super.listTestFiles(projectRoot, rawLog);
  }

  override async runFile(store: ResultStore, filePath: string, projectRoot: string, rawLog: (msg: string) => void): Promise<'passed' | 'failed'> {
    try { await goToolchains().ensure(projectRoot); } catch { return 'failed'; }
    return super.runFile(store, filePath, projectRoot, rawLog);
  }

  override async runTestCase(
    store: ResultStore,
    filePath: string,
    names: string[],
    projectRoot: string,
    rawLog: (msg: string) => void,
    opts?: RerunOptions,
  ): Promise<boolean> {
    try { await goToolchains().ensure(projectRoot); } catch { return false; }
    return super.runTestCase(store, filePath, names, projectRoot, rawLog, opts);
  }

  /** Every package whose tests reach the source file's package (go list imports), run whole. */
  override async runRelatedTests(
    store: ResultStore,
    sourceFilePath: string,
    projectRoot: string,
    rawLog: (msg: string) => void,
    accept?: (testFilePath: string) => boolean,
  ): Promise<string[]> {
    try { await goToolchains().ensure(projectRoot); } catch { return []; }
    return super.runRelatedTests(store, sourceFilePath, projectRoot, rawLog, accept);
  }

  /** Go selects with `-run` patterns built from the stored names (see goNames). */
  protected override runNamed(runner: CommandRunner, filePath: string, names: string[]) {
    return (runner as GoRunner).runTestsByName(filePath, names);
  }

  /**
   * The Go extension's Delve launch (`type: go`, `mode: test`) of the
   * test's package, with `-test.run` selecting the test (a whole file: its
   * top-level tests), the user's build tags and test environment.
   */
  async getDebugConfig(
    projectRoot: string,
    filePath: string,
    testFullName?: string,
    isSuite = false,
  ): Promise<vscode.DebugConfiguration> {
    const config = await this.buildDebugConfig(projectRoot, filePath, testFullName, isSuite);
    if (!vscode.extensions.getExtension('golang.go')) {
      void vscode.window.showWarningMessage(
        'Debugging Go tests needs the Go extension (golang.go), which runs the Delve debugger.',
        'Install',
      ).then((choice) => {
        if (choice) { void vscode.commands.executeCommand('workbench.extensions.search', 'golang.go'); }
      });
      throw new Error('the Go extension (golang.go) is not installed');
    }
    return config;
  }

  /** The launch config itself (no check for the Go extension) — see {@link getDebugConfig}. */
  async buildDebugConfig(
    projectRoot: string,
    filePath: string,
    testFullName?: string,
    _isSuite = false,
  ): Promise<vscode.DebugConfiguration> {
    registerProjectRoot(projectRoot);
    await goToolchains().ensure(projectRoot);
    const runner = this._createRunner(projectRoot, () => {}) as GoRunner;
    const run = testFullName ? runner.debugRunPattern([testFullName]) : runner.fileRunPattern(filePath);
    const settings = goSettingsFor(projectRoot);
    const tags = settings.buildTags;
    return {
      type: 'go',
      request: 'launch',
      name: 'Debug Go test',
      mode: 'test',
      program: path.dirname(filePath),
      args: [...(run ? ['-test.run', run] : []), '-test.v', '-test.count=1'],
      ...(tags ? { buildFlags: `-tags=${tags}` } : {}),
      env: settings.env ?? {},
    };
  }

  protected createRunner(rawLog: (msg: string) => void): GoRunner {
    return this._runnerAdapter.createRunner({ command: '', logger: rawLog, tmpDir: this._tmpDir }) as GoRunner;
  }
}
