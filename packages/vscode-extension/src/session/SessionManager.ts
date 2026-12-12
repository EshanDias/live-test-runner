import * as fs from 'fs';
import * as path from 'path';
import { totalmem } from 'os';
import * as vscode from 'vscode';
import { TestSession } from '@live-test-runner/core';
import { IgnoredName, FrameworkDetector, LTR_BASE_TMP_DIR, registerProjectRoot, fromRunnerPath, memoryLow, availableMemory, maxBatchSlots, workersNow, workersPerBatch, machineBusyCores, machineLoad, largestTestProcessMemory } from '@live-test-runner/runner';
import { ResultStore } from '../store/ResultStore';
import { ExecutionTraceStore } from '../store/ExecutionTraceStore';
import { SelectionState } from '../store/SelectionState';
import { IResultObserver } from '../IResultObserver';
import { IFrameworkAdapter } from '../framework/IFrameworkAdapter';
import { FrameworkServices, FrameworkTerms, IFrameworkServicesProvider } from '../framework/FrameworkServices';
import { PLAIN_RUN_HANG_FACTOR } from '../constants';
import { DecorationManager } from '../editor/DecorationManager';
import { ResultsView } from '../views/ResultsView';
import { TestDiscoveryService } from './TestDiscoveryService';
import type { IBatchRunner } from './IBatchRunner';
import { RunnableFilesCache, runnableCacheKey, runnableKey } from './RunnableFiles';
import { BatchSlots, batchSize, buildBatchQueue, promoteInQueue } from './batchQueue';
import { testFilesImporting } from './jsImporters';
import { CoverageStore } from '../coverage/CoverageStore';
import { SourceCounter } from '../coverage/SourceCounter';
import { coverageScopeOf } from '../coverage/coverageScope';
import { logger } from '../utils/logger';
import { nameToPattern } from '../utils/testNames';

const log = logger.scope('Session');

/** Comparable keys of Jest's runnable-file list; undefined = unknown (run everything). */
function toRunnableSet(files: string[] | undefined): Set<string> | undefined {
  return files ? new Set(files.map(runnableKey)) : undefined;
}

/** "a.test.ts, b.test.ts, +3 more" — keeps summary lines to one readable line. */
function shortList(paths: string[], max = 5): string {
  const names = paths.map((p) => path.basename(p));
  return names.length <= max
    ? names.join(', ')
    : `${names.slice(0, max).join(', ')}, +${names.length - max} more`;
}

function secondsSince(t: number): string {
  return `${((Date.now() - t) / 1000).toFixed(1)}s`;
}

/** Failure shown on the tests of a file that was stopped for running too long. */
function hangMessage(seconds: number): string {
  return `Stopped after ${seconds}s without finishing — a test in this file probably hangs ` +
    '(an infinite loop or a promise that never resolves). ' +
    'Raise liveTestRunner.hangTimeoutSeconds if the file is just slow.';
}

interface RunHandle {
  id: number;
  label: string;
  startedAt: number;
  /** The coverage refresh: not one of "our runs" for files changed on disk. */
  background?: boolean;
  /** The session token at start — a run from before Stop never closes the current state. */
  token: number;
}

import { extensionOf, isSourceFile, NON_SOURCE_EXTENSIONS } from './sourceFiles';

/**
 * SessionManager — owns the test session lifecycle and all run execution.
 *
 * Responsibilities:
 *  - Start / stop a TestSession
 *  - Discover test files on startup
 *  - Run files (concurrency pool)
 *  - Handle on-save reruns
 *  - Handle scoped reruns (file / suite / test)
 *  - Maintain and update the status bar
 *
 * Everything framework-specific is delegated to the IFrameworkAdapter.
 * Everything UI-specific is delegated to the observer list.
 */
/** More files than this changed on disk at once restart the session instead of one rerun per file. */
const MAX_DISK_CHANGES_PER_FILE = 20;
/** When the import graph cannot tell, up to this many failed test files without a trace rerun on a source save. */
const MAX_UNTRACED_FAILURE_RERUNS = 10;
/** Wait after the last run ends before the coverage refresh starts (a burst of saves settles first). */
const COVERAGE_REFRESH_DELAY_MS = 750;

/** `a.ts`, `a.ts and b.ts`, `a.ts and 3 more` — for log lines. */
function describeFiles(files: string[]): string {
  const names = files.map((f) => path.basename(f));
  if (names.length <= 2) { return names.join(' and '); }
  return `${names[0]} and ${names.length - 1} more`;
}

/** How long the open files' batches run alone at the start of a full run before the rest start. */
const OPEN_FILES_HEAD_START_MS = 1500;

export class SessionManager {
  private _session: TestSession | undefined;
  private readonly _saveTimers = new Map<string, NodeJS.Timeout>();
  /** Monotonic run counter — every log line about a run carries "Run #N". */
  private _runSeq = 0;

  /**
   * Changes on every Start and Stop. Work started under an older token stops
   * before its next step (next batch, retry, fallback) — Stop is final.
   */
  private _token = 0;
  /**
   * Runs in progress (full suite, saves, ▶ Run …). They can overlap, so
   * "finished" is only announced when the last one ends.
   */
  private _activeRuns = 0;
  /** The queues of the runs in flight: each moves a waiting test file to its front. */
  private readonly _promoters = new Set<(filePath: string) => boolean>();
  /** Test processes this window runs now, every run together (the memory check counts them). */
  private _batchesRunning = 0;
  /** Workers the running batches keep busy (BatchPolicy.workersPerProcess each): what the adaptive budget counts as ours. */
  private _workersRunning = 0;
  /** When the machine was first too busy for another batch (0: not waiting). */
  private _busyWaitSince = 0;
  /** When memory last held a batch back (logged once per stretch of waiting). */
  private _memoryWaitSince = 0;

  /** Files changed on disk during a run: rerun when the runs finish. */
  private readonly _diskQueue = new Set<string>();
  /** Stop (or a restart) stopped the batch runners; the next explicit run without a session starts them again. */
  private _runnersStopped = false;
  /** The files the last queued disk rerun ran for (loop guard). */
  private _lastDiskRerun = new Set<string>();
  /**
   * Which version (modified time) of a changed file has had its rerun, and by
   * whom: the session's own rerun on save / disk change, or an assistant's
   * {@link runChangedFiles}. One write is rerun once — each side skips a
   * version the other already reran (or is rerunning) and reuses its results.
   */
  private readonly _rerunVersions = new Map<string, { mtimeMs: number; by: 'session' | 'assistant'; ran: string[] }>();
  /**
   * Coverage refresh: when each test file was last rerun whole because its
   * coverage was measured before a change (at most once per change, so a
   * refresh that measures nothing new does not loop).
   */
  private _coverageRefreshedAt = new Map<string, number>();
  /** When a source file last changed (save or disk), for the refresh guard. */
  private _lastSourceChangeAt = 0;
  private _coverageRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  /** The coverage refresh in flight: a background run that steps aside for changes on disk. */
  private _coverageRefresh: { cancelled: boolean } | undefined;
  /** Runs other than the coverage refresh in flight (the ones whose writes are the tests' own, see _writtenDuringLastRuns). */
  private _foregroundRuns = 0;
  /** When our last runs started and ended (see _writtenDuringLastRuns). */
  private _runsStartedAt = 0;
  private _runsEndedAt = 0;
  /** The files of the last restart for disk changes — the same set again does not restart again. */
  private _lastDiskRestart = '';
  /** The running background source scan, if any (cancelled by Stop / restart). */
  private _sourceCounter: SourceCounter | undefined;
  /** Files scheduled / finished across all active runs — drives the progress UI. */
  private _progress = { completed: 0, total: 0, failed: 0 };
  /** Set while a full-suite run is part of the active runs. */
  private _fullSuiteStartedAt: number | undefined;
  /**
   * Files the project's Jest config would run (`jest --listTests`), lower-cased
   * on Windows. undefined = unknown (listing failed): run everything.
   */
  private _runnable: Set<string> | undefined;
  /** `jest --listTests` answers kept between sessions (see RunnableFiles). */
  private readonly _runnableCache = new RunnableFilesCache(LTR_BASE_TMP_DIR);

  /** The framework's file groups (Vitest project names) from the last runnable-files answer. */
  private _groups: Record<string, string> | undefined;
  /** Mixed projects: each listed file's framework (remembered with the list). */
  private _frameworks: Record<string, string> | undefined;

  /** Module extensions the project's framework(s) load beyond the list (Jest's moduleFileExtensions), per session. */
  private _sourceExtensions = new Set<string>();
  /** Each framework's own module extensions (see {@link _loadsSource}). */
  private readonly _sourceExtensionsBy = new Map<FrameworkServices, Set<string>>();

  constructor(
    /** The project this manager runs (one SessionManager per project). */
    private readonly _projectRoot: string,
    /** The framework bundle (adapter, batch runner, config, …) for each file / project root. */
    private readonly _services: IFrameworkServicesProvider,
    private readonly _store: ResultStore,
    private readonly _traceStore: ExecutionTraceStore,
    private readonly _coverageStore: CoverageStore,
    private readonly _selection: SelectionState,
    /** Refreshes the Results view's scoped logs (a no-op while the project is in the background). */
    private readonly _resultsView: Pick<ResultsView, 'sendScopedData'>,
    private readonly _observers: IResultObserver[],
    private readonly _outputChannel: vscode.OutputChannel,
    /** Where the status text goes — the project's slot in the status bar (ProjectRegistry renders it). */
    private readonly _statusBar: { text: string },
    private readonly _discovery: TestDiscoveryService,
  ) {}

  /** The framework adapter that handles a file or project root. */
  private _adapterFor(fileOrRoot: string): IFrameworkAdapter {
    return this._services.servicesFor(fileOrRoot).adapter;
  }

  /** The framework's wording for log and status messages. */
  private _terms(fileOrRoot: string): FrameworkTerms {
    return this._services.servicesFor(fileOrRoot).terms;
  }

  /** Stop every framework's running batches (final until a new session). */
  private _killBatches(): void {
    for (const services of this._services.all()) { services.batchRunner.kill(); }
    this._runnersStopped = true;
    // The background source scan (coverage totals) parses every source file — Stop ends it too.
    this._sourceCounter?.cancel();
    this._sourceCounter = undefined;
  }

  // ── Session lifecycle ──────────────────────────────────────────────────────

  async start(): Promise<void> {
    const projectRoot = this._getProjectRoot();

    if (this._session) {
      log.debug('Restarting: stopping the existing session first');
      this._killBatches();
      this._session.stop();
      this._session = undefined;
    }
    const token = ++this._token;
    this._activeRuns = 0;
    this._foregroundRuns = 0;
    this._rerunVersions.clear();
    this._fullSuiteStartedAt = undefined;
    this._clearSaveTimers();

    // Reset all results to pending before starting a fresh run so the UI
    // immediately shows pending icons rather than stale pass/fail state.
    this._store.resetToPending();

    vscode.commands.executeCommand('liveTestRunner.results.focus');

    // Which framework(s) the project runs, re-read every Start (a mixed project has several).
    this._services.prepare(projectRoot);
    this._sourceExtensions = new Set();
    this._sourceExtensionsBy.clear();
    // The session's on/off state, with the main framework's runner (Stop kills its processes)
    const services = this._services.servicesFor(projectRoot);
    this._session = new TestSession(services.createSessionRunner());

    try {
      // ── Ensure discovery has run ───────────────────────────────────────────
      // If the store is empty (e.g. after a cache clear) and discovery is not
      // in progress, restart it so the user gets a fresh file list.
      if (!this._discovery.isDiscovering && this._store.getAllFiles().length === 0 && this._discovery.hasCompleted) {
        this._discovery.restart();
      }

      if (this._discovery.isDiscovering) {
        this._updateStatusBar('Waiting for discovery…');
        log.debug('Start Testing: waiting for discovery to finish');
        await this._discovery.awaitDiscovery();
      }

      // A framework that cannot run the project now (pytest: no usable Python) — nothing runs;
      // in a mixed project only the main framework's absence stops the session, another one is left out.
      for (const s of this._services.all()) {
        const why = await s.whyNotReady?.(projectRoot);
        if (token !== this._token) { return; }
        if (why && s !== services && this._services.disable) {
          this._services.disable(s.framework, why);
          continue;
        }
        if (why) {
          log.warn(`Not started — ${why}`);
          this._session.stop();
          this._session = undefined;
          this._updateStatusBar(`⚠ ${s.displayName} cannot run`);
          return;
        }
      }

      // ── Derive the file list from the already-populated store ──────────────
      const discovered = this._store.getAllFiles().map((f) => f.filePath);
      let framework = 'unknown';
      try { framework = new FrameworkDetector().detectFramework(projectRoot); } catch { /* logged by detector */ }

      // Ask Jest which of the discovered files the project's config runs, and
      // (in parallel) how it resolves that config — re-read every session.
      services.projectConfig.reset();
      void services.projectConfig.get(projectRoot);

      // The framework's own list of the files it runs (jest --listTests, pytest
      // --collect-only, …) can take half a minute on a large project. When it is
      // not remembered from the last session, the test files on screen start
      // now; a file the list then leaves out loses its results again. Not in a
      // mixed project (the lists also say which framework runs a file), and only
      // when the budget allows two processes at once (the list is one of them).
      const early = !this._services.isMixed() && maxBatchSlots() > 1 && !this._runnableIsRemembered(projectRoot, discovered)
        ? this._onScreenTestFiles(discovered) : [];
      let run: ReturnType<SessionManager['_beginRun']> | undefined;
      let earlyRun: Promise<void> | undefined;
      // The early run and the rest share one budget: the rest starts no more processes than the slots left.
      const slots = new BatchSlots(maxBatchSlots());
      if (early.length > 0) {
        this._startSessionState(projectRoot, services, discovered);
        run = this._beginRun('full suite', { fullSuite: true });
        log.debug(`Running the ${early.length} test file(s) open in the editor while ${this._terms(projectRoot).name} lists the files it runs`);
        earlyRun = this._runFiles(early, projectRoot, token, { openFirst: true, slots });
      }
      const runnableList = await this._runnableFiles(projectRoot, discovered);
      if (token !== this._token) {
        // Stopped while the list was made: the early run ends as a stopped full run does.
        if (run) { await earlyRun; this._endRun(run, early); }
        return;
      }
      // A mixed project's second framework: its config is re-read too.
      for (const s of this._services.all()) {
        if (s !== services) { s.projectConfig.reset(); void s.projectConfig.get(projectRoot); }
      }
      void this._loadSourceExtensions(projectRoot, token);
      if (this._services.isMixed()) { framework = [framework, ...this._services.frameworks().filter((f) => f !== services.framework)].join(' + '); }
      this._runnable = toRunnableSet(runnableList);
      if (runnableList) {
        // Files Jest runs that the glob patterns missed (custom testMatch / testRegex).
        const known = new Set(discovered.map(runnableKey));
        const added = this._discovery.addFiles(runnableList.filter((fp) => !known.has(runnableKey(fp))));
        if (added > 0) {
          log.info(`Added ${added} test file(s) that the project's ${this._terms(projectRoot).config} runs but discovery did not list (the testFilePatterns setting does not match them, or their tests are generated at runtime)`);
          discovered.splice(0, discovered.length, ...this._store.getAllFiles().map((f) => f.filePath));
        }
      }
      const testFiles = discovered.filter((fp) => this._isRunnable(fp));
      const startedEarly = new Set(early.map(runnableKey));
      // Files started early are marked once their run is over (below).
      this._markExcluded(discovered.filter((fp) => !this._isRunnable(fp) && !startedEarly.has(runnableKey(fp))));
      // A config with several Vitest projects groups the Explorer by project name.
      this._store.setFileGroups(runnableList ? this._groups : undefined);
      log.info(`Session started — ${testFiles.length} test file(s) · framework: ${framework} · root: ${projectRoot}`);

      if (earlyRun) {
        // The files started early that the list leaves out: their results, coverage and trace go.
        const dropped = early.filter((fp) => !this._isRunnable(fp));
        if (dropped.length > 0) {
          await earlyRun;
          if (token !== this._token) { this._endRun(run!, early); return; }
          for (const fp of dropped) {
            this._coverageStore.removePath(fp);
            this._traceStore.forgetTestFiles([fp]);
          }
          this._markExcluded(dropped);
          for (const fp of dropped) { this._notify('onFileResult', fp); }
        }
      }

      if (testFiles.length === 0) {
        log.warn(`No test files found — nothing to run. ${this._terms(projectRoot).name} listed no test files, and none match the liveTestRunner.testFilePatterns setting`);
        this._updateStatusBar('✅ Ready');
        this._session.activate();
        if (run) { await earlyRun; this._endRun(run, []); }
        return;
      }

      if (!run) { this._startSessionState(projectRoot, services, testFiles); }

      // ── Run the tests ──────────────────────────────────────────────────────
      const rest = testFiles.filter((fp) => !startedEarly.has(runnableKey(fp)));
      run ??= this._beginRun('full suite', { fullSuite: true });
      try {
        await Promise.all([earlyRun, this._runFiles(rest, projectRoot, token, { openFirst: true, slots })]);
      } finally {
        this._endRun(run, testFiles);
      }
    } catch (error) {
      log.error('Start Testing failed', error);
      this._updateStatusBar('❌ Error');
      vscode.window.showErrorMessage(`Failed to start testing: ${error}`);
    }
  }

  stop(decorationManager: DecorationManager): void {
    if (this._session) { log.info('Session stopped'); }
    this._token++;
    this._diskQueue.clear();
    this._lastDiskRerun.clear();
    this._rerunVersions.clear();
    this._clearSaveTimers();
    this._clearCoverageRefresh();
    this._killBatches();
    if (this._session) {
      this._session.stop();
      this._session = undefined;
    }
    // Nothing may keep spinning after Stop.
    const touched = [...new Set([...this._store.resetRunning(), ...this._store.clearIgnored()])];
    this._activeRuns = 0;
    this._foregroundRuns = 0;
    this._fullSuiteStartedAt = undefined;
    this._store.clearAllLineMaps();
    this._coverageStore.clear();
    for (const fp of touched) { this._notify('onFileResult', fp); }
    this._notify('onSessionStopped');
    void decorationManager; // already in observers, notified above
    this._updateStatusBar('Off');
  }

  isActive(): boolean {
    return !!this._session?.isTestingActive();
  }

  /** A run is in flight (full suite, save, ▶ Run …). */
  isRunning(): boolean {
    return this._activeRuns > 0;
  }

  /** Files finished / scheduled across the runs in flight. */
  progress(): { completed: number; total: number; failed: number } {
    return { ...this._progress };
  }

  /** The project this manager runs. */
  get projectRoot(): string {
    return this._projectRoot;
  }

  // ── Commands ───────────────────────────────────────────────────────────────

  async rerunScope(args: {
    scope: string;
    fileId: string;
    nodeId?: string;
    fullName?: string;
    /** Rewrite the failing snapshots of this test (Jest / Vitest; the user confirmed it). */
    updateSnapshots?: boolean;
  }): Promise<void> {
    const projectRoot = this._getProjectRoot();
    if (!projectRoot) {
      return;
    }

    // If running a dynamic test variation, we must pivot to the parent template anchor
    // because individual variations cannot be isolated by Jest name-filtering patterns.
    if (args.nodeId) {
      const node = this._store.getNode(args.nodeId);
      if (node) {
        let p: typeof node | undefined = node;
        while (p) {
          if (p.isDynamicTemplate) {
            args.nodeId = p.id;
            args.fullName = p.fullName;
            args.scope = 'suite';
            break;
          }
          p = p.parentId ? this._store.getNode(p.parentId) : undefined;
        }
      }
    }

    if (this._mayBeNewTestFile(args.fileId)) { await this._askAboutNewTestFile(args.fileId, projectRoot, 'Run:'); }
    if (!this._isRunnable(args.fileId)) {
      const terms = this._terms(args.fileId);
      log.info(`${path.basename(args.fileId)} is not run by this project's ${terms.config} (${terms.configRulesShort}) — nothing to run`);
      return;
    }

    if ((args.scope === 'test' || args.scope === 'suite') && args.fullName) {
      if (args.nodeId) {
        this._store.markNodeRunning(args.nodeId);
      }
      this._notify(
        'onFilesRerunning',
        [args.fileId],
        args.nodeId,
      );
      const run = this._beginRun(`${args.updateSnapshots ? 'update snapshot of ' : ''}${args.scope} "${args.fullName}"`);
      this._addPlanned(1);
      let ok = false;
      try {
        ok = await this._adapterFor(args.fileId).runTestCase(
          this._store,
          args.fileId,
          [args.fullName],
          projectRoot,
          (msg) => this._outputChannel.appendLine(msg),
          { nodeId: args.nodeId, ...(args.updateSnapshots ? { updateSnapshots: true } : {}) },
        );
      } catch (error) {
        log.error(`Run #${run.id} failed to run ${args.scope} "${args.fullName}" in ${path.basename(args.fileId)}`, error);
      } finally {
        if (!ok) { this._store.cleanupStaleNodes(args.fileId, false, args.nodeId); }
        this._fileFinished(this._store.getFile(args.fileId)?.status === 'failed' ? 'failed' : 'passed');
        this._notify('onFileResult', args.fileId);
        this._refreshScopedLogs(args.fileId);
        this._endRun(run, [args.fileId], args.nodeId);
      }
      return;
    }

    const run = this._beginRun(`file ${path.basename(args.fileId)}`);
    try {
      // An explicit ▶ Run: an ignored file runs too (the tests ignored in it stay left out).
      await this._runFiles([args.fileId], projectRoot, this._token, { explicit: true });
    } finally {
      this._endRun(run, [args.fileId]);
    }
  }

  // ── Ignored tests (until Stop) ─────────────────────────────────────────────

  /**
   * Ignores (or un-ignores) files, suites and tests until Stop: Start and
   * on-save reruns leave them out; an explicit ▶ Run still runs them.
   * Un-ignored ones run again at once while the session is on.
   */
  async setIgnored(ids: string[], on: boolean): Promise<void> {
    const touched = this._store.setIgnored(ids, on);
    if (touched.length === 0) { return; }
    this._ignoresChanged(touched);
    const { files, tests } = this._store.ignoredCounts();
    log.info(`${on ? 'Ignored' : 'Un-ignored'} ${ids.length} item(s) until Stop — now ignored: ${files} file(s), ${tests} test(s)`);
    if (!on) { await this._runUnignored(touched); }
  }

  /** Un-ignores everything (the panel's "Un-ignore all"); the un-ignored tests run again while the session is on. */
  async clearIgnored(): Promise<void> {
    const touched = this._store.clearIgnored();
    if (touched.length === 0) { return; }
    this._ignoresChanged(touched);
    log.info('Un-ignored every test');
    await this._runUnignored(touched);
  }

  /**
   * "Run only these": ignores everything but `ids` (files, suites, tests)
   * until Stop, then runs them — with or without a session (an explicit click).
   */
  async runOnly(ids: string[]): Promise<void> {
    const projectRoot = this._getProjectRoot();
    if (!projectRoot) { return; }
    const touched = this._store.ignoreAllExcept(ids);
    if (touched.length === 0) { return; }
    this._ignoresChanged(touched);
    const files = touched.filter((fp) => !this._store.isFileIgnored(fp) && this._isRunnable(fp));
    const { tests } = this._store.ignoredCounts();
    log.info(`Run only ${ids.length} selected item(s): ${tests} other test(s) ignored until Stop`);
    if (files.length === 0) { return; }
    const run = this._beginRun(`only the ${ids.length} selected item(s)`);
    try {
      await this._runFiles(files, projectRoot, this._token);
    } finally {
      this._endRun(run, files);
    }
  }

  /** Tests just un-ignored have no result: in a session they run now (the files that hold them, ignores applied). */
  private async _runUnignored(files: string[]): Promise<void> {
    const projectRoot = this._getProjectRoot();
    if (!projectRoot || !this.isActive()) { return; }
    const run = files.filter((fp) => !this._store.isFileIgnored(fp) && this._isRunnable(fp));
    if (run.length === 0) { return; }
    const handle = this._beginRun(`${run.length} un-ignored file(s)`);
    try {
      await this._runFiles(run, projectRoot, this._token);
    } finally {
      this._endRun(handle, run);
    }
  }

  /**
   * ▶ Run on several whole test files (an AI assistant's run of a project's
   * files, or of everything): one run, sharing the budget like any other.
   * Works with or without a session. `cancelled` stops it before the next batch.
   * @returns the files that were run (runnable ones only).
   */
  async runFiles(filePaths: string[], label: string, cancelled?: () => boolean): Promise<string[]> {
    const projectRoot = this._getProjectRoot();
    if (!projectRoot) { return []; }
    const unlisted = filePaths.find((fp) => this._mayBeNewTestFile(fp));
    if (unlisted) { await this._askAboutNewTestFile(unlisted, projectRoot, 'Run:'); }
    const files = filePaths.filter((fp) => this._isRunnable(fp));
    if (files.length === 0) { return []; }
    const run = this._beginRun(label);
    try {
      await this._runFiles(files, projectRoot, this._token, { cancelled, explicit: true });
    } finally {
      this._endRun(run, files);
    }
    return files;
  }

  /**
   * Reruns what changed files affect, the way a save does in a session (a
   * test file runs itself; a source file its traced tests, else the
   * framework's related run) — but now, without the debounce, and with or
   * without a session: an explicit request (an AI assistant's "verify fix").
   * A file whose current version the session already reran (its save or
   * disk change) is not run again: its results are reused (`reused`).
   * @returns the test files that were run, and those the session had already rerun.
   */
  async runChangedFiles(filePaths: string[], label: string): Promise<{ ran: string[]; reused: string[]; reusedFor: string[] }> {
    const projectRoot = this._getProjectRoot();
    if (!projectRoot) { return { ran: [], reused: [], reusedFor: [] }; }
    const token = this._token;
    const reused = new Set<string>();
    const reusedFor: string[] = [];
    const todo: string[] = [];
    for (const filePath of filePaths) {
      const done = this._rerunOf(filePath, 'session');
      if (done) {
        reusedFor.push(filePath);
        for (const fp of done.ran) { reused.add(fp); }
      } else {
        todo.push(filePath);
      }
    }
    if (reusedFor.length > 0) {
      log.info(`${label}: ${describeFiles(reusedFor)} already rerun by the session after ${reusedFor.length === 1 ? 'its' : 'their'} latest change — using those results`);
    }
    if (todo.length === 0) { return { ran: [], reused: [...reused], reusedFor }; }
    const run = this._beginRun(label);
    const ran = new Set<string>();
    try {
      for (const filePath of todo) {
        if (token !== this._token) { break; }
        const key = this._store.findFileKey(filePath) ?? filePath;
        const isTestFile = !!this._store.getFile(key) || this._adapterFor(filePath).isTestFile(filePath) || !!this._runnable?.has(runnableKey(filePath));
        if (isTestFile) {
          // A test file the assistant just created: the framework's list may not have it yet.
          if (this._mayBeNewTestFile(key)) {
            await this._askAboutNewTestFile(key, projectRoot, 'Changed:');
            if (token !== this._token) { break; }
          }
          if (!this._isRunnable(key)) { continue; }
          if (!this._store.getFile(key)) { this._store.fileDiscovered(key, key, vscode.workspace.asRelativePath(key)); }
          const version = this._noteRerun(filePath, 'assistant');
          await this._runFiles([key], projectRoot, token); ran.add(key); version?.ran.push(key);
          continue;
        }
        if (!this._isProjectSource(filePath)) { continue; }
        const version = this._noteRerun(filePath, 'assistant');
        this._lastSourceChangeAt = Date.now();
        this._coverageStore.markFileStale(filePath);
        try {
          for (const fp of await this._runAffectedBySourceFile(filePath, projectRoot, token)) { ran.add(fp); version?.ran.push(fp); }
        } finally {
          if (token === this._token) { this._coverageStore.clearStale(filePath); }
        }
      }
    } catch (error) {
      log.error(`Rerun of changed files failed (${describeFiles(filePaths)})`, error);
    } finally {
      this._endRun(run, [...ran], undefined, ran.size === 0);
    }
    return { ran: [...ran], reused: [...reused].filter((fp) => !ran.has(fp)), reusedFor };
  }

  /** A test file the framework's file list (asked at Start) does not have, and not known to be excluded: created since. */
  private _mayBeNewTestFile(filePath: string): boolean {
    return !this._isRunnable(filePath) && !this._store.getFile(filePath)?.excluded &&
      (this._adapterFor(filePath).isTestFile(filePath) || !!this._store.getFile(filePath));
  }

  /**
   * A test file created after Start is not in the framework's file list yet —
   * ask again (a file already known to be excluded is not asked about every
   * save); a file the config does not run is marked excluded.
   */
  private async _askAboutNewTestFile(filePath: string, projectRoot: string, verb: string): Promise<void> {
    const token = this._token;
    const name = this._terms(projectRoot).name;
    log.debug(`${verb} ${path.basename(filePath)} — not in ${name}'s file list yet, asking ${name} again`);
    const files = this._store.getAllFiles().map((f) => f.filePath);
    if (!files.some((f) => runnableKey(f) === runnableKey(filePath))) { files.push(filePath); }
    const runnable = toRunnableSet(await this._askForRunnable(projectRoot, runnableCacheKey(projectRoot, files, this._runnerSettings(projectRoot)), files));
    if (token !== this._token) { return; }
    this._runnable = runnable;
    if (!this._isRunnable(filePath)) { this._markExcluded([filePath]); }
  }

  /** The file's modified time (undefined: gone or unreadable). */
  private _mtimeOf(filePath: string): number | undefined {
    try { return fs.statSync(filePath).mtimeMs; } catch { return undefined; }
  }

  /** The rerun `by` already started for the file's current version, if any. */
  private _rerunOf(filePath: string, by: 'session' | 'assistant'): { ran: string[] } | undefined {
    const entry = this._rerunVersions.get(runnableKey(filePath));
    if (!entry || entry.by !== by) { return undefined; }
    const mtimeMs = this._mtimeOf(filePath);
    return mtimeMs !== undefined && mtimeMs === entry.mtimeMs ? entry : undefined;
  }

  /** A rerun of the file's current version begins; `ran` fills in as it goes. */
  private _noteRerun(filePath: string, by: 'session' | 'assistant'): { ran: string[] } | undefined {
    const mtimeMs = this._mtimeOf(filePath);
    if (mtimeMs === undefined) { return undefined; }
    const entry = { mtimeMs, by, ran: [] as string[] };
    this._rerunVersions.set(runnableKey(filePath), entry);
    return entry;
  }

  /** When the latest runs started (0: none yet) — results are older than a change made after it. */
  get runsStartedAt(): number {
    return this._runsStartedAt;
  }

  // ── Editor commands ───────────────────────────────────────────────────────

  /** @returns the launch configuration used, or undefined when nothing was started. */
  async debugFromEditor(
    filePath: string,
    testFullName?: string,
    isSuite = false,
  ): Promise<vscode.DebugConfiguration | undefined> {
    const projectRoot = this._getProjectRoot();
    if (!projectRoot) {
      log.warn('Debug: no project root configured — nothing to debug');
      return undefined;
    }
    log.info(`Debug: ${testFullName ? `${isSuite ? 'suite' : 'test'} "${testFullName}"` : 'whole file'} in ${path.basename(filePath)}`);
    try {
      const folder = vscode.workspace.getWorkspaceFolder(
        vscode.Uri.file(filePath),
      );
      const config = await this._adapterFor(filePath).getDebugConfig(
        projectRoot,
        filePath,
        testFullName,
        isSuite,
      );
      const started = await vscode.debug.startDebugging(folder, config);
      if (!started) {
        log.warn(`Debug: VS Code refused to start the debug session (program: ${config.program})`);
        return undefined;
      }
      return config;
    } catch (err) {
      log.error(`Debug: could not start a debug session for ${filePath}`, err);
      return undefined;
    }
  }

  /**
   * A file was opened in the editor: if it is a test file still waiting in a
   * run's queue, it runs next (its result shows sooner).
   */
  promote(filePath: string): void {
    for (const promote of this._promoters) {
      if (promote(filePath)) {
        log.debug(`${path.basename(filePath)} was opened — running it next`);
        return;
      }
    }
  }

  // ── On-save handler ────────────────────────────────────────────────────────

  onSave(document: vscode.TextDocument): void {
    if (document.uri.scheme !== 'file') { return; }
    this.onFileChanged(document.uri.fsPath, 'Saved');
  }

  /**
   * Files changed on disk outside the editor (git pull, a branch switch, a
   * code generator) while the session is on: rerun what depends on them, as a
   * save would. Changes during one of our own runs wait for it to finish, and
   * then rerun only files a test ran or loaded, once — tests that write files
   * would otherwise rerun themselves forever. Many files at once
   * (a branch switch) restart the session instead of one rerun per file.
   */
  /**
   * Files or folders were deleted: their coverage leaves the totals (source
   * files) or stops counting (test files). Discovery removes deleted test
   * files from the tree itself.
   */
  onFilesDeleted(filePaths: string[]): void {
    if (!this._session?.isTestingActive()) { return; }
    for (const fp of filePaths) {
      this._coverageStore.removePath(fp);
      this._traceStore.forgetTestFiles(this._traceStore.testFilesUnder(fp, path.sep));
    }
  }

  onFilesChangedOnDisk(filePaths: string[]): void {
    if (!this._session?.isTestingActive()) { return; }
    const root = this._getProjectRoot();
    if (!root) { return; }
    let relevant = filePaths.filter((f) => this._isWatchedFile(f, root));
    if (relevant.length === 0) { return; }
    // Only the coverage refresh runs: what it measures is outdated by this change — it steps aside.
    if (this._coverageRefresh && this._foregroundRuns === 0) { this._cancelCoverageRefresh('files changed on disk'); }
    if (this._foregroundRuns > 0) {
      // Rerun once the runs in flight finish (see _runQueuedDiskChanges).
      for (const f of relevant) { this._diskQueue.add(f); }
      log.info(`${describeFiles(relevant)} changed on disk during a run — queued, reruns when the run finishes`);
      return;
    }
    // The watcher reports a run's last writes after it ended: a file last
    // written while our runs were going is theirs — handled as changed during
    // them (the tests' output must not restart the session, or it is written
    // again and restarts forever). A pull after the run is newer than that.
    const byRun = relevant.filter((f) => this._writtenDuringLastRuns(f));
    if (byRun.length > 0) {
      for (const f of byRun) { this._diskQueue.add(f); }
      log.debug(`${describeFiles(byRun)} changed on disk during the last run (reported late) — handled as changed during it`);
      this._runQueuedDiskChanges();
      relevant = relevant.filter((f) => !byRun.includes(f));
      if (relevant.length === 0) { return; }
    }
    this._lastDiskRerun.clear();
    if (relevant.length > MAX_DISK_CHANGES_PER_FILE) {
      // A run's last writes reach us after it ended (the watcher batches
      // them): many files right then, some of which also changed during the
      // run, are the tests' output — and a restart for the same files as the
      // last one would only write them again. Either way: restarting would
      // write them again and restart forever.
      const key = [...relevant].sort().join('\n');
      if (key === this._lastDiskRestart) {
        log.info(`${relevant.length} files changed on disk as a run ended (${describeFiles(relevant)}) — probably written by the tests, not rerunning them (save a file or Start to rerun)`);
        return;
      }
      this._lastDiskRestart = key;
      log.info(`${relevant.length} files changed on disk (branch switch or pull?) — restarting the session (every test reruns)`);
      void this.start();
      return;
    }
    log.info(`${describeFiles(relevant)} changed on disk — rerunning what depends on ${relevant.length === 1 ? 'it' : 'them'}`);
    for (const f of relevant) { this.onFileChanged(f, 'Changed on disk:'); }
  }

  /**
   * The runs are over: rerun the files that changed on disk meanwhile. A file
   * that changed again during its own queued rerun is most likely written by
   * a test — it is not queued again, or it would rerun forever.
   */
  private _runQueuedDiskChanges(): void {
    if (this._diskQueue.size === 0 || !this._session?.isTestingActive()) { return; }
    const queued = [...this._diskQueue];
    this._diskQueue.clear();
    const root = this._getProjectRoot();
    if (!root) { return; }
    const looping = queued.filter((f) => this._lastDiskRerun.has(f));
    let files = queued.filter((f) => !this._lastDiskRerun.has(f));
    if (looping.length > 0) {
      log.warn(`${describeFiles(looping)} changed again while ${looping.length === 1 ? 'its' : 'their'} tests reran — probably written by a test, not rerunning again (save to rerun)`);
    }
    this._lastDiskRerun = new Set(files);
    // Written during our run and no test ran or loaded it then: most likely
    // the tests' own output (unplugin writes `output.js` into its fixtures).
    // Starting a related run per file would only find nothing.
    const unused = files.filter((f) => this._unusedByLastRun(f, root));
    if (unused.length > 0) {
      log.debug(`${describeFiles(unused)} changed on disk during the run, but no test ran or loaded ${unused.length === 1 ? 'it' : 'them'} — not rerunning (probably written by a test; save to rerun)`);
      files = files.filter((f) => !unused.includes(f));
    }
    // Test files the project's config does not run (fixtures a test writes —
    // Jest's own e2e tests write `__tests__/snapshot.test.js` into fixtures).
    const notRun = files.filter((f) => this._runnable && this._adapterFor(f).isTestFile(f) && !this._isRunnable(f));
    if (notRun.length > 0) {
      log.debug(`${describeFiles(notRun)} changed on disk during the run — test files this project's config does not run, ignoring`);
      files = files.filter((f) => !notRun.includes(f));
    }
    if (files.length === 0) { return; }
    // Many files written during our own run are the tests' doing, not a branch
    // switch: restarting would wipe the results and write them all again, forever.
    if (files.length > MAX_DISK_CHANGES_PER_FILE) {
      log.info(`${files.length} files changed on disk during the run (${describeFiles(files)}) — probably written by the tests, not rerunning them (save a file or Start to rerun)`);
      return;
    }
    log.info(`Rerunning what depends on ${describeFiles(files)} (changed on disk during the run)`);
    for (const f of files) { this.onFileChanged(f, 'Changed on disk:'); }
  }

  /** The file was last written while our last runs were going (by their tests), by its modified time. */
  private _writtenDuringLastRuns(filePath: string): boolean {
    if (this._runsEndedAt < this._runsStartedAt) { return false; }
    try {
      const t = fs.statSync(filePath).mtimeMs;
      return t >= this._runsStartedAt - 50 && t <= this._runsEndedAt + 50;
    } catch { return false; }
  }

  /**
   * A source file the last run's execution trace knows no test of: none ran
   * a line of it or loaded it. False for test files, possible config files,
   * and whenever a framework's trace is off (then only its related run knows).
   */
  private _unusedByLastRun(filePath: string, root: string): boolean {
    if (this._adapterFor(filePath).isTestFile(filePath) || this._runnable?.has(runnableKey(filePath))) { return false; }
    if (this._mayBeConfigFile(filePath, root)) { return false; }
    if (this._services.all().some((s) => s.traceOffReason?.(root))) { return false; }
    if (this._traceStore.getAllCoveredFiles().length === 0) { return false; }
    if (this._traceStore.isLoaded(filePath)) { return false; }
    return this._traceStore.getAffectedTestFiles(filePath).length === 0;
  }

  /** A project file the session reruns tests for (source, test or framework config; not node_modules). */
  private _isWatchedFile(filePath: string, root: string): boolean {
    const rel = path.relative(root, filePath);
    return !rel.startsWith('..') && !path.isAbsolute(rel) &&
      !/(^|[\\/])node_modules[\\/]/.test(rel) &&
      (this._isProjectSource(filePath) || this._mayBeConfigFile(filePath, root));
  }

  /** A save, or a change on disk (`verb` starts its log lines: "Saved", "Changed on disk:"). */
  onFileChanged(filePath: string, verb = 'Saved'): void {
    if (!this._session?.isTestingActive()) {
      return;
    }
    const debounceMs =
      vscode.workspace
        .getConfiguration('liveTestRunner')
        .get<number>('onSaveDebounceMs') ?? 300;

    // Only the project's own source files matter (JS / TS and components —
    // .vue, .svelte, …) — VS Code also saves its settings.json, untitled
    // buffers, files in other folders, etc.
    const root = this._getProjectRoot();
    if (!root || !this._isWatchedFile(filePath, root)) {
      return;
    }
    const existing = this._saveTimers.get(filePath);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    const token = this._token;
    const timer = setTimeout(async () => {
      this._saveTimers.delete(filePath);
      if (!this._session || token !== this._token) {
        return;
      }
      const projectRoot = this._getProjectRoot();
      if (!projectRoot) {
        return;
      }

      // A framework's config changed: which files run, and how, may differ — start over.
      const changedConfig = await this._configFileOf(filePath, projectRoot);
      if (changedConfig) {
        if (token !== this._token) { return; }
        log.info(`${verb} ${path.basename(filePath)} — the ${changedConfig.terms.config} changed, restarting the session (every test reruns)`);
        await this.start();
        return;
      }
      // Mixed project: what the file uses (vitest / @jest/globals imports) may have changed.
      this._services.fileChanged(filePath);

      // Jest's own list also knows tests named by a custom testRegex/testMatch.
      const isTestFile = this._adapterFor(filePath).isTestFile(filePath) || !!this._runnable?.has(runnableKey(filePath));
      if (isTestFile && !this._isRunnable(filePath) && !this._store.getFile(filePath)?.excluded) {
        await this._askAboutNewTestFile(filePath, projectRoot, verb);
        if (token !== this._token) { return; }
      }
      if (isTestFile && !this._isRunnable(filePath)) {
        log.debug(`${verb} ${path.basename(filePath)} — not run by this project's ${this._terms(projectRoot).config}, ignoring`);
        return;
      }
      // An AI assistant's verify already reran this very write (it may run before the debounce ends): not twice.
      if (this._rerunOf(filePath, 'assistant')) {
        log.debug(`${verb} ${path.basename(filePath)} — this change was already rerun by an AI assistant's verify, not rerunning it`);
        return;
      }
      const version = this._noteRerun(filePath, 'session');
      const run = this._beginRun(`${verb === 'Saved' ? 'save' : 'disk change'} ${path.basename(filePath)}`);
      let ran: string[] = [];
      try {
        if (isTestFile) {
          ran = [filePath];
          await this._runFiles(ran, projectRoot, token);
        } else {
          this._lastSourceChangeAt = Date.now();
          this._coverageStore.markFileStale(filePath);
          // Counted from its new content: a new file no test loads shows as 0%, an edited one keeps its totals right.
          void this._sourceCounter?.countFile(filePath);
          void this._services.servicesFor(filePath).batchRunner.countSources?.([filePath], projectRoot);
          ran = await this._runAffectedBySourceFile(filePath, projectRoot, token);
        }
      } catch (error) {
        log.error(`On-save rerun failed for ${filePath}`, error);
      } finally {
        // The rerun is over, whichever way it went (trace-based, the
        // --findRelatedTests fallback, nothing depends on the file, or an
        // error): "stale — save to rerun" would otherwise stay until the next
        // Start. A whole-file traced rerun has already replaced the counters.
        if (!isTestFile && token === this._token) { this._coverageStore.clearStale(filePath); }
        if (ran.length === 0) {
          log.info(`Run #${run.id} ${run.label} — no tests depend on this file`);
        }
        if (version) { version.ran = ran; }
        this._endRun(run, ran, undefined, ran.length === 0);
      }
    }, debounceMs);
    this._saveTimers.set(filePath, timer);
  }

  // ── Workspace change handler ───────────────────────────────────────────────

  onWorkspaceFoldersChanged(): void {
    if (this._session) {
      this._token++;
      this._activeRuns = 0;
      this._foregroundRuns = 0;
      this._clearSaveTimers();
      this._killBatches();
      this._session.stop();
      this._session = undefined;
      this._store.clear();
      this._updateStatusBar('Off');
      this._notify('onRunFinished', {
        total: 0,
        passed: 0,
        failed: 0,
        totalDuration: 0,
        sessionActive: false,
      });
    }
  }

  /**
   * The project goes away (workspace folders or projectRoot changed): stops
   * the session and every run in flight — also explicit ▶ Run runs started
   * without a session — and clears the store.
   */
  dispose(): void {
    this._token++;
    this._clearSaveTimers();
    this._killBatches();
    this._session?.stop();
    this._session = undefined;
    this._activeRuns = 0;
    this._foregroundRuns = 0;
    this._fullSuiteStartedAt = undefined;
    this._store.clear();
  }

  // ── Private: source-file affected rerun ───────────────────────────────────

  /**
   * When a source (non-test) file is saved, determine which tests are affected
   * and rerun them as precisely as possible.
   *
   * Strategy (in priority order):
   *  1. Trace store has data → run each affected test file, but only the
   *     individual test cases that actually touched this source file. Suites
   *     with isSharedVars:true are run as a whole-suite pattern instead.
   *  2. No trace data → the framework's related run (`jest
   *     --findRelatedTests`, `vitest related`, pytest: the test files that import it).
   */
  /** @returns the test files that were rerun (empty when nothing depends on the file). */
  private async _runAffectedBySourceFile(
    sourceFilePath: string,
    projectRoot: string,
    token: number,
  ): Promise<string[]> {
    if (!this._services.isMixed()) {
      return this._runAffectedWith(this._services.servicesFor(projectRoot), sourceFilePath, projectRoot, token);
    }
    // Mixed project: each framework reruns its own test files that depend on
    // the source file (by its trace, else its related run — `jest
    // --findRelatedTests`, `vitest related`).
    const bundles = this._services.all().filter((s) => this._loadsSource(s, sourceFilePath));
    const ran = await Promise.all(bundles.map((s) =>
      this._runAffectedWith(s, sourceFilePath, projectRoot, token, (fp) => this._services.servicesFor(fp) === s)));
    return [...new Set(ran.flat())];
  }

  /**
   * {@link _runAffectedBySourceFile} for one framework. `owns` (mixed
   * projects) keeps the run to that framework's test files: results for
   * others — a related run may start them too — are ignored.
   */
  private async _runAffectedWith(
    services: FrameworkServices,
    sourceFilePath: string,
    projectRoot: string,
    token: number,
    owns?: (filePath: string) => boolean,
    /** 1 when running for a file that names the saved one (no further hops). */
    depth = 0,
  ): Promise<string[]> {
    // A framework whose trace is off for this root (Vitest: see VitestTrace)
    // may have partial trace data: trust only its related run.
    const traceOff = services.traceOffReason?.(projectRoot);
    const affectedTestFiles = traceOff ? [] : this._traceStore
      .getAffectedTestFiles(sourceFilePath)
      .filter((fp) => this._isRunnable(fp) && (!owns || owns(fp)));

    if (affectedTestFiles.length === 0 && !traceOff) {
      // No lines of it ran, but tests load it (Vitest's module graph: an HTML
      // template, a `?raw` file, a CSS module…): rerun the test files that reach it.
      const isTest = (fp: string) => this._isRunnable(fp) && (!owns || owns(fp));
      const dependents = this._traceStore.getDependentTestFiles(sourceFilePath, isTest)
        .map((fp) => this._store.findFileKey(fp) ?? fp);
      if (dependents.length > 0) {
        log.debug(`Module-graph rerun for ${path.basename(sourceFilePath)}: ${dependents.length} test file(s) load it`);
        for (const fp of this._untracedFailures(services, sourceFilePath, projectRoot, owns)) { if (!dependents.includes(fp)) { dependents.push(fp); } }
        await this._runFiles(dependents, projectRoot, token);
        await this._typecheckRelated(services, sourceFilePath, projectRoot, token, owns);
        return dependents;
      }
    }

    // A non-JS file nothing ran or loaded as a module (Jest + Angular:
    // `templateUrl: './x.html'` is a string, not an import — Jest's own related
    // search does not see it): the source files next to it that name it run
    // in its place, each by its own trace or related run.
    if (affectedTestFiles.length === 0 && !depth && isCompiledOrAsset(sourceFilePath)) {
      const referrers = referencingSources(sourceFilePath);
      if (referrers.length > 0) {
        log.debug(`${path.basename(sourceFilePath)} is used by ${referrers.map((f) => path.basename(f)).join(', ')} — rerunning their tests`);
        const ran = new Set<string>();
        for (const ref of referrers) {
          if (token !== this._token) { break; }
          for (const fp of await this._runAffectedWith(services, ref, projectRoot, token, owns, 1)) { ran.add(fp); }
        }
        return [...ran];
      }
    }

    if (affectedTestFiles.length === 0) {
      // No trace data — use jest --findRelatedTests as fallback. This runs Jest's
      // own static import-graph analysis: it finds test files that (transitively)
      // import the changed source file and reruns them whole. Less precise than
      // trace (whole file, not individual test cases) but correct as a safety net.
      log.debug(`${traceOff ? `No execution trace (${traceOff})` : 'No trace data'} for ${path.basename(sourceFilePath)} — using ${services.terms.relatedCommand}`);
      const batchRunner = services.batchRunner;
      if (batchRunner.runRelated) {
        return this._runRelatedBatch(batchRunner.runRelated.bind(batchRunner), sourceFilePath, projectRoot, token, owns);
      }
      this._addPlanned(1);
      // An ignored file the related run starts gets no result.
      const ownsHere = this._store.hasIgnored() ? (fp: string) => (!owns || owns(fp)) && !this._store.isFileIgnored(fp) : owns;
      const affectedPaths = await services.adapter.runRelatedTests(
        this._store,
        sourceFilePath,
        projectRoot,
        (msg) => this._outputChannel.appendLine(msg),
        ownsHere,
      );
      this._fileFinished('passed');
      if (token !== this._token) { return affectedPaths; }
      for (const fp of affectedPaths) {
        this._store.applyIgnored(fp);
        this._notify('onFileResult', fp);
        this._refreshScopedLogs(fp);
      }
      return affectedPaths;
    }

    // We have trace data: collect per-test-file run tasks
    const filesToRunFull: string[] = []; // run the whole file
    const testCasesToRun: { filePath: string; fullName: string }[] = [];

    for (const testFilePath of affectedTestFiles) {
      const suiteInfo = this._traceStore.getSuiteInfo(
        sourceFilePath,
        testFilePath,
      );

      if (Object.keys(suiteInfo).length === 0) {
        filesToRunFull.push(testFilePath);
        continue;
      }

      // A test inside a suite whose tests share a variable (discovery): the whole file.
      const shared = this._discovery.sharedSuiteIds(testFilePath);
      const inSharedSuite = (fullName: string) => {
        for (let n = this._store.findNodeByFullName(testFilePath, fullName); n; n = n.parentId ? this._store.getNode(n.parentId) : undefined) {
          if (shared.has(n.id)) { return true; }
        }
        return false;
      };
      for (const [suiteName, suite] of Object.entries(suiteInfo)) {
        if (suite.isSharedVars || (shared.size > 0 && suite.testCases.some(inSharedSuite))) {
          // Shared state — must run the whole file to get correct results
          if (!filesToRunFull.includes(testFilePath)) {
            filesToRunFull.push(testFilePath);
          }
        } else if (suite.testCases.length === 0) {
          // If the suite was explicitly traced but had 0 individual tests execute
          // (e.g. an empty test.each([]) or for loop array), we MUST still run the suite 
          // recursively by its name since modifying the dependency might have populated it.
          testCasesToRun.push({ filePath: testFilePath, fullName: suiteName });
        } else {
          for (const testCase of suite.testCases) {
            testCasesToRun.push({ filePath: testFilePath, fullName: testCase });
          }
        }
      }
    }

    // Failed before any test ran (no trace): the trace cannot say this save fixes them.
    for (const fp of this._untracedFailures(services, sourceFilePath, projectRoot, owns)) {
      if (!filesToRunFull.includes(fp)) { filesToRunFull.push(fp); }
    }

    const individualCases = testCasesToRun.filter(
      (t) => !filesToRunFull.includes(t.filePath),
    );
    log.debug(
      `Trace-based rerun for ${path.basename(sourceFilePath)}: ` +
      `${filesToRunFull.length} whole file(s), ${individualCases.length} individual test(s)`,
    );

    // Run whole files first (if any)
    if (filesToRunFull.length > 0) {
      await this._runFiles(filesToRunFull, projectRoot, token);
    }

    // Run individual test cases in parallel — one Jest invocation per file with
    // a combined --testNamePattern, up to CONCURRENCY files at a time.
    if (individualCases.length > 0 && token === this._token) {
      await this._runTestCases(individualCases, projectRoot, token);
    }

    // Type-check files (typecheck.enabled) have no trace: type-check the related ones too.
    await this._typecheckRelated(services, sourceFilePath, projectRoot, token, owns);

    // Scoped reruns don't produce coverage data; onSave clears the stale flag
    // once this returns — the existing counters are still valid.
    return [...new Set([...filesToRunFull, ...individualCases.map((c) => c.filePath)])];
  }

  /**
   * Failed test files with no execution trace: they failed before any test
   * ran (an import, syntax or setup error), so the trace links them to no
   * source file and a trace-based rerun never picked them up — the fix was
   * saved, the old failure stayed. They rerun when they import the saved
   * file (the framework's import graph, Vitest's module graph, else relative
   * JS imports). When nothing tells (the file is reached only through an
   * alias, say), a few rerun anyway; a test file broken for another reason
   * (a missing package) then reruns on such saves too.
   */
  private _untracedFailures(services: FrameworkServices, sourceFilePath: string, projectRoot: string, owns?: (filePath: string) => boolean): string[] {
    const failed = this._store.getAllFiles()
      .filter((f) => f.status === 'failed' && !f.excluded && this._isRunnable(f.filePath) && (!owns || owns(f.filePath)) &&
        !this._traceStore.hasTraceFor(f.fileId) && !this._traceStore.hasTraceFor(f.filePath))
      .map((f) => f.fileId);
    if (failed.length === 0) { return []; }
    const isTest = (fp: string) => this._isRunnable(fp);
    let importers: string[] | undefined = services.batchRunner.testFilesImporting
      ? services.batchRunner.testFilesImporting(sourceFilePath, failed, projectRoot)
      : /\.[cm]?[jt]sx?$/i.test(sourceFilePath) ? testFilesImporting(sourceFilePath, [projectRoot], isTest) : undefined;
    const loaded = this._traceStore.getDependentTestFiles(sourceFilePath, isTest);
    if (loaded.length > 0) { importers = [...(importers ?? []), ...loaded]; }
    if (importers === undefined) {
      if (failed.length > MAX_UNTRACED_FAILURE_RERUNS) { return []; }
      log.debug(`Also rerunning ${describeFiles(failed)}: failed before any test ran (no trace), and no import graph says whether ${failed.length === 1 ? 'it uses' : 'they use'} ${path.basename(sourceFilePath)}`);
      return failed;
    }
    const linked = new Set(importers.map(runnableKey));
    const found = failed.filter((fp) => linked.has(runnableKey(fp)));
    if (found.length > 0) { log.debug(`Also rerunning ${describeFiles(found)}: failed before any test ran (no trace), and ${found.length === 1 ? 'imports' : 'import'} ${path.basename(sourceFilePath)}`); }
    return found;
  }

  /**
   * After a trace / module-graph rerun: a Vitest root with type-check files
   * (`*.test-d.ts`, which never get a trace) also type-checks the ones
   * related to the saved file (`vitest related <src> --typecheck.only`).
   */
  private async _typecheckRelated(
    services: FrameworkServices,
    sourceFilePath: string,
    projectRoot: string,
    token: number,
    owns?: (filePath: string) => boolean,
  ): Promise<void> {
    const batchRunner = services.batchRunner;
    if (token !== this._token || !batchRunner.runRelated || !batchRunner.hasTypecheckFiles?.(projectRoot)) { return; }
    log.debug(`Type-checking the test files related to ${path.basename(sourceFilePath)} (vitest related --typecheck.only)`);
    const runRelated = (o: Parameters<NonNullable<IBatchRunner['runRelated']>>[0]) => batchRunner.runRelated!({ ...o, typecheckOnly: true });
    await this._runRelatedBatch(runRelated, sourceFilePath, projectRoot, token, owns);
  }

  /**
   * The framework's own related run through its batch runner (Vitest:
   * `vitest related`): files show running as the framework starts them,
   * results stream, coverage is measured. Files that started without a
   * result go through the normal batch path (retry / split / plain run).
   */
  private async _runRelatedBatch(
    runRelated: NonNullable<IBatchRunner['runRelated']>,
    sourceFilePath: string,
    projectRoot: string,
    token: number,
    owns?: (filePath: string) => boolean,
  ): Promise<string[]> {
    const live = () => token === this._token;
    // The framework picks the related files itself: an ignored file it starts gets no result here.
    const mine = (fp: string) => (!owns || owns(fp)) && !this._store.isFileIgnored(fp);
    const rawLog = (msg: string) => this._outputChannel.appendLine(msg);
    const hangTimeoutMs = 1000 * (vscode.workspace.getConfiguration('liveTestRunner').get<number>('hangTimeoutSeconds') ?? 300);
    const planned = new Set<string>();
    const plan = (fp: string) => {
      if (planned.has(fp)) { return; }
      planned.add(fp);
      if (!this._store.getFile(fp)) { this._store.fileDiscovered(fp, fp, vscode.workspace.asRelativePath(fp)); }
      this._addPlanned(1);
    };
    const markRunning = (fp: string) => {
      if (!mine(fp)) { return; }
      plan(fp);
      if (this._store.getFile(fp)?.status === 'running') { return; }
      this._store.markFileRunning(fp);
      this._notify('onFilesRerunning', [fp]);
    };
    const onFileDone = (fp: string, status: 'passed' | 'failed') => {
      if (!mine(fp)) { return; }
      plan(fp);
      this._fileFinished(status);
      this._notify('onFileResult', fp);
      this._refreshScopedLogs(fp);
    };
    let r: { ran: string[]; missing: string[] };
    try {
      r = await runRelated({
        sourceFiles: [sourceFilePath],
        projectRoot,
        traceStore: this._traceStore,
        store: this._store,
        applyFileResult: (fp, fr) => {
          if (!mine(fp)) { return; }
          if (this._store.getFile(fp)?.status !== 'running') { this._store.markFileRunning(fp); }
          this._adapterFor(fp).applyFileResult(this._store, fp, fr);
          // A related run has no name filter (it could leave out a same-named test elsewhere): ignored tests show as ignored again.
          this._store.applyIgnored(fp);
        },
        onFileDone,
        onFileStart: markRunning,
        onFileTimedOut: (fp, seconds) => {
          if (!mine(fp)) { return; }
          this._store.failFile(fp, hangMessage(seconds));
          onFileDone(fp, 'failed');
        },
        hangTimeoutMs,
        log: rawLog,
      });
    } catch (err) {
      log.error(`Running the tests related to ${path.basename(sourceFilePath)} failed`, err);
      return [];
    }
    const ran = r.ran.filter(mine);
    if (!live()) { return ran; }
    // Started but no result (crash, stalled batch): the normal batch path retries them. Their planned count moves there.
    const missing = r.missing.filter((fp) => mine(fp) && (this._isRunnable(fp) || this._store.getFile(fp)));
    if (missing.length > 0) {
      this._progress.total -= missing.length;
      await this._runFiles(missing, projectRoot, token);
    }
    return [...new Set([...ran, ...missing])];
  }

  // ── Private: run test cases (parallel, one Jest invocation per file) ────────

  /**
   * Runs a set of individual test cases as efficiently as possible:
   *  - Groups cases by test file so each file gets one Jest invocation with a
   *    combined --testNamePattern (avoids spawning N processes for N tests).
   *  - Runs up to CONCURRENCY files in parallel, mirroring _runFiles.
   *  - Fires onFileResult as each file completes so the UI updates progressively.
   *
   * Called by _runAffectedBySourceFile for the individual-test path.
   */
  private async _runTestCases(
    cases: { filePath: string; fullName: string }[],
    projectRoot: string,
    token: number,
  ): Promise<void> {
    // The budget, and no more than any involved framework runs at once (pytest: one process).
    const CONCURRENCY = Math.max(1, Math.min(
      maxBatchSlots(),
      ...cases.map((c) => maxParallelOf(this._services.servicesFor(c.filePath), projectRoot) ?? Number.MAX_SAFE_INTEGER),
    ));

    // Ignored tests (and the tests of ignored files) are left out of a save's rerun.
    if (this._store.hasIgnored()) {
      cases = cases.filter((c) => {
        if (this._store.isFileIgnored(c.filePath)) { return false; }
        const node = this._store.findNodeByFullName(c.filePath, c.fullName);
        return !node || !this._store.isIgnored(node.id);
      });
      if (cases.length === 0) { return; }
    }

    // Group by file — one Jest invocation per file with combined pattern
    const byFile = new Map<string, string[]>();
    for (const { filePath, fullName } of cases) {
      const arr = byFile.get(filePath) ?? [];
      arr.push(fullName);
      byFile.set(filePath, arr);
    }

    // Determine the run scope for each file by comparing the requested names
    // against what the store knows about the file's node tree.
    //
    // Promotion rules (applied per file):
    //  - All tests in the file covered → promote to full file run
    //  - Single test → run with nodeId opt
    //  - Everything else → run with pattern only (no opts)
    type ScopedRun =
      | { kind: 'node'; filePath: string; names: string[]; nodeId: string }
      | { kind: 'pattern'; filePath: string; names: string[] };

    const filesToRunFull: string[] = [];
    const scopedRuns: ScopedRun[] = [];

    for (const [filePath, names] of byFile) {
      const file = this._store.getFile(filePath);

      if (!file) {
        scopedRuns.push({ kind: 'pattern', filePath, names });
        continue;
      }

      const nameSet = new Set(names);

      // Check if every test in the file is covered → full file run (a batch:
      // coverage is measured again). Skipped / todo tests never run, so they
      // never show up in a trace — they do not count against it.
      const allFileTests = this._store.getFileNodes(filePath).filter(n => n.type === 'test');
      const allTestFullNames = allFileTests.filter((n) => n.status !== 'skipped').map(n => n.fullName);
      if (allTestFullNames.length > 0 && allTestFullNames.every((n) => nameSet.has(n))) {
        filesToRunFull.push(filePath);
        continue;
      }

      // Try to find a single matching test node for targeted run
      if (names.length === 1) {
        const testNode = allFileTests.find(n => n.fullName === names[0]);
        if (testNode) {
          scopedRuns.push({ kind: 'node', filePath, names, nodeId: testNode.id });
          continue;
        }
      }

      // Fallback: pattern-only run
      scopedRuns.push({ kind: 'pattern', filePath, names });
    }

    // Promote full-file runs to _runFiles
    if (filesToRunFull.length > 0) {
      await this._runFiles(filesToRunFull, projectRoot, token);
    }

    if (scopedRuns.length === 0 || token !== this._token) {
      return;
    }

    // Mark affected nodes (and their descendants) as running. These files
    // start right away (one Jest each), so ⟳ is accurate here.
    for (const run of scopedRuns) {
      const allNodes = this._store.getFileNodes(run.filePath);
      const namesToMark = new Set(run.names);
      for (const node of allNodes) {
        if (namesToMark.has(node.fullName)) {
          this._store.markTestsRunning(run.filePath, node.id);
        }
      }
      this._notify('onFileResult', run.filePath);
    }

    const queue = [...scopedRuns];
    this._addPlanned(queue.length);
    const rawLog = (msg: string) => this._outputChannel.appendLine(msg);

    await Promise.all(
      Array.from(
        { length: Math.min(CONCURRENCY, queue.length) },
        async () => {
          while (token === this._token) {
            const run = queue.shift();
            if (!run) {
              break;
            }
            const workers = this._workersOf(this._services.servicesFor(run.filePath));
            if (!(await this._memoryForAnotherBatch(() => queue.unshift(run), undefined, workers))) { continue; }

            const names = run.names;

            const opts =
              run.kind === 'node' ? { nodeId: run.nodeId } :
              /* pattern */ { fullNames: new Set(run.names) };

            let ok = false;
            try {
              ok = await this._adapterFor(run.filePath).runTestCase(
                this._store,
                run.filePath,
                names,
                projectRoot,
                rawLog,
                opts,
              );
            } catch (err) {
              log.error(`Could not run ${names.length} test(s) in ${path.basename(run.filePath)} `, err);
            } finally {
              this._batchesRunning--;
              this._workersRunning -= workers;
            }
            if (token !== this._token) { break; }
            // No result: put the spinning tests back to pending.
            if (!ok) { this._store.cleanupStaleNodes(run.filePath, false, run.kind === 'node' ? run.nodeId : undefined); }

            this._fileFinished(this._store.getFile(run.filePath)?.status === 'failed' ? 'failed' : 'passed');
            this._notify('onFileResult', run.filePath);
            this._refreshScopedLogs(run.filePath);
          }
        },
      ),
    );
  }

  // ── Private: run execution ─────────────────────────────────────────────────

  /**
   * Whether another test process may start now. The first always may; another
   * waits while memory is low (`memoryLow`), so a large project never pushes
   * the machine into swap, or while its `workers` do not fit what the budget
   * allows now (`workersNow`: by default what the machine's other programs
   * leave free, between Light's and Full's budget; strict: the speed level),
   * until a running one ends or 2 s pass.
   * @param putBack returns the batch to its queue (and its slot) when it has to wait
   * @param waiters the run's wake-ups, called when one of its batches ends
   * @returns true: the process and its workers are counted as running (the
   *   caller takes them off when it ends); false after waiting: the caller
   *   takes the next batch again
   */
  private async _memoryForAnotherBatch(putBack: () => void, waiters?: (() => void)[], workers = 1): Promise<boolean> {
    // What another process will take: the largest running one with its workers (measured with the load).
    machineLoad();
    const another = this._batchesRunning > 0 ? largestTestProcessMemory() ?? 0 : 0;
    const lowMemory = this._batchesRunning > 0 && memoryLow(availableMemory(), totalmem(), another);
    // The adaptive budget (liveTestRunner.speed + speedStrict): what other programs leave free now.
    const allowed = workersNow(this._workersRunning);
    const busy = this._batchesRunning > 0 && !lowMemory && this._workersRunning + workers > allowed;
    if (!lowMemory && !busy) {
      if (this._memoryWaitSince > 0) {
        log.debug(`Memory freed up after ${secondsSince(this._memoryWaitSince)}: starting the next batch`);
        this._memoryWaitSince = 0;
      }
      if (this._busyWaitSince > 0) {
        log.debug(`Cores freed up after ${secondsSince(this._busyWaitSince)}: starting the next batch (${allowed} worker(s) now)`);
        this._busyWaitSince = 0;
      }
      // Reserved here, in the same step as the check: the run's other slots ask before this caller resumes.
      this._batchesRunning++;
      this._workersRunning += workers;
      return true;
    }
    if (lowMemory && this._memoryWaitSince === 0) {
      this._memoryWaitSince = Date.now();
      const free = availableMemory();
      log.info(`Memory is low (${free !== undefined ? `${(free / 1024 ** 3).toFixed(1)} GB` : '?'} free` +
        `${another > 0 ? `, another test process takes about ${(another / 1024 ** 3).toFixed(1)} GB` : ''}): ` +
        `${this._batchesRunning} test process(es) running, the next waits for memory`);
    }
    if (busy && this._busyWaitSince === 0) {
      this._busyWaitSince = Date.now();
      const others = Math.max(0, (machineBusyCores() ?? 0) - this._workersRunning);
      log.debug(`The machine is busy (other programs use about ${others.toFixed(1)} core(s)): ` +
        `${this._workersRunning} test worker(s) running of ${allowed} allowed now, the next batch waits`);
    } else if (busy) {
      log.trace(`Still waiting for cores: ${this._workersRunning} + ${workers} worker(s) of ${allowed} allowed now`);
    }
    putBack();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      waiters?.push(() => { clearTimeout(timer); resolve(); });
    });
    return false;
  }

  /** Workers one batch of this framework keeps busy (BatchPolicy.workersPerProcess; default the budget's per batch). */
  private _workersOf(s: FrameworkServices): number {
    return s.batchPolicy?.workersPerProcess ?? workersPerBatch();
  }

  /** How many of this framework's batches the budget allows side by side now (for batch sizes). */
  private _processesThatFit(s: FrameworkServices): number {
    return Math.max(1, Math.floor(workersNow(this._workersRunning) / this._workersOf(s)));
  }

  private async _runFiles(
    filePaths: string[],
    projectRoot: string,
    token: number,
    /**
     * openFirst (the full run): the test files on screen run first, in batches of their own.
     * explicit (▶ Run, an assistant's run of named files): ignored files run too.
     */
    opts: { openFirst?: boolean; cancelled?: () => boolean; slots?: BatchSlots; explicit?: boolean } = {},
  ): Promise<void> {
    const CONCURRENCY = maxBatchSlots();
    if (!opts.explicit && this._store.hasIgnored()) {
      const left = filePaths.filter((fp) => this._store.isFileIgnored(fp));
      if (left.length > 0) {
        log.debug(`Not running ${describeFiles(left)}: ignored until Stop`);
        filePaths = filePaths.filter((fp) => !this._store.isFileIgnored(fp));
      }
    }
    const totalFiles  = filePaths.length;
    if (totalFiles === 0 || token !== this._token) { return; }


    // Files are NOT marked running here: in a batch Jest runs its files one
    // after another, so a queued file only shows ⟳ once Jest starts it.
    for (const fp of filePaths) {
      if (!this._store.getFile(fp)) {
        this._store.fileDiscovered(fp, fp, vscode.workspace.asRelativePath(fp));
      }
    }
    this._addPlanned(totalFiles);

    const totalStart = Date.now();
    const rawLog = (msg: string) => this._outputChannel.appendLine(msg);
    const live = () => token === this._token && !opts.cancelled?.();
    const hangTimeoutMs = 1000 * (vscode.workspace
      .getConfiguration('liveTestRunner')
      .get<number>('hangTimeoutSeconds') ?? 300);

    const onFileDone = (filePath: string, status: 'passed' | 'failed') => {
      this._fileFinished(status);
      this._notify('onFileResult', filePath);
      this._refreshScopedLogs(filePath);
    };

    const markRunning = (filePath: string) => {
      if (this._store.getFile(filePath)?.status === 'running') { return; }
      this._store.markFileRunning(filePath);
      this._notify('onFilesRerunning', [filePath]);
    };

    /** Plain-Jest run of one file, with the spinner cleared on every outcome. */
    const runPlain = async (fp: string): Promise<void> => {
      if (!live()) { return; }
      markRunning(fp);
      const startedAt = Date.now();
      let status: 'passed' | 'failed' = 'failed';
      try {
        status = await this._adapterFor(fp).runFile(this._store, fp, projectRoot, rawLog);
      } catch (err) {
        log.error(`${capitalise(this._terms(fp).plainRun)} fallback also failed for ${fp}`, err);
      }
      if (!live()) { return; }
      if (this._store.getFile(fp)?.status === 'running') {
        // No result at all. Either the file hung and was stopped, or Jest
        // could not run it — never leave it spinning.
        if (hangTimeoutMs > 0 && Date.now() - startedAt >= hangTimeoutMs * PLAIN_RUN_HANG_FACTOR) {
          this._store.failFile(fp, hangMessage(Math.round((Date.now() - startedAt) / 1000)));
        } else {
          this._store.cleanupStaleNodes(fp, false);
          this._store.fileResult(fp, 'failed');
        }
      }
      // A plain run cannot leave ignored tests out: they show as ignored again.
      this._store.applyIgnored(fp);
      // A plain run measures no coverage: the Coverage tab says so.
      this._coverageStore.markUnmeasured(fp);
      onFileDone(fp, status);
    };

    /** Split-on-crash: retry files that produced no result by halving the batch. */
    const runBatch = async (batch: string[], retried = false): Promise<void> => {
      if (batch.length === 0 || !live()) { return; }
      // A single-file batch starts right away — show it running now.
      if (batch.length === 1) { markRunning(batch[0]); }
      let missing: string[];
      let retry: string | undefined;
      try {
        // Batches never mix frameworks (see the queue below): the first file's is the batch's.
        const r = await this._services.servicesFor(batch[0]).batchRunner.runFiles({
          filePaths: batch,
          projectRoot,
          traceStore: this._traceStore,
          store: this._store,
          applyFileResult: (fp, fr) => {
            // Results replace the file's tests; mark them running first so
            // stale discovery placeholders are cleaned up.
            if (this._store.getFile(fp)?.status !== 'running') { this._store.markFileRunning(fp); }
            this._adapterFor(fp).applyFileResult(this._store, fp, fr);
          },
          onFileDone,
          onFileUpdated: (fp, status, wasStatus) => {
            if (status === 'failed' && wasStatus !== 'failed') { this._progress.failed++; this._postProgress(); }
            this._notify('onFileResult', fp);
            this._refreshScopedLogs(fp);
          },
          onFileStart: markRunning,
          onFileTimedOut: (fp, seconds) => {
            this._store.failFile(fp, hangMessage(seconds));
            onFileDone(fp, 'failed');
          },
          hangTimeoutMs,
          log: rawLog,
          ignored: batch.flatMap((fp) => this._ignoredNamesIn(fp)),
        });
        missing = r.missing;
        retry = r.retry;
      } catch (err) {
        log.error(`Batch of ${batch.length} file(s) crashed — retrying without instrumentation`, err);
        missing = batch.slice();
      }

      // Stopped (or restarted) meanwhile: no retries, no fallback.
      if (missing.length === 0 || !live()) { return; }

      // A failure a second try may not meet: once, before falling back.
      if (retry && !retried && missing.length === batch.length) {
        log.info(`Batch of ${batch.length} file(s) failed (${retry}) — running it once more`);
        await runBatch(batch, true);
        return;
      }

      // When the whole batch produced no results the most likely cause is a
      // jest config incompatibility rather than individual test crashes.
      // Fall back to the adapter's per-file runner (the v1.3.0 path) with
      // the same CONCURRENCY limit used by the main queue — do NOT run all
      // files in parallel, which would flood the machine with jest processes.
      if (missing.length === batch.length) {
        const terms = this._terms(batch[0]);
        log.warn(
          `No results from the ${terms.batchRun} for ${batch.length} file(s) — falling back to ${terms.plainRun}, one file at a time ` +
          `(${terms.fallbackLoss}). Files: ${shortList(batch)}`,
        );
        const fallbackQueue = [...missing];
        const fallbackParallel = Math.min(CONCURRENCY, maxParallelOf(this._services.servicesFor(batch[0]), projectRoot) ?? CONCURRENCY);
        await Promise.all(
          Array.from({ length: Math.min(fallbackParallel, fallbackQueue.length) }, async () => {
            while (live()) {
              const fp = fallbackQueue.shift();
              if (!fp) { break; }
              await runPlain(fp);
            }
          }),
        );
        return;
      }

      // Partial miss: some files produced results so remaining ones likely
      // crashed mid-batch. Split and retry with smaller batches.
      if (missing.length === 1) {
        log.warn(`No result for ${path.basename(missing[0])} — retrying it with ${this._terms(missing[0]).plainRun}`);
        await runPlain(missing[0]);
        return;
      }
      log.debug(`${missing.length} file(s) in a batch produced no result — splitting the batch and retrying`);
      const half = Math.ceil(missing.length / 2);
      await runBatch(missing.slice(0, half));
      await runBatch(missing.slice(half));
    };

    // Build batch queue up-front and drain it with CONCURRENCY workers. In a
    // mixed project each batch holds one framework's files.
    const byFramework = new Map<FrameworkServices, string[]>();
    // A file with ignored suites / tests runs in a batch of its own: a name pattern
    // covers every file of its batch, and must not leave out a same-named test elsewhere.
    const isolated = filePaths.filter((fp) => this._ignoredNamesIn(fp).length > 0);
    const alone = new Set(isolated);
    for (const fp of filePaths) {
      if (alone.has(fp)) { continue; }
      const s = this._services.servicesFor(fp);
      const list = byFramework.get(s);
      if (list) { list.push(fp); } else { byFramework.set(s, [fp]); }
    }
    // A framework's BatchPolicy caps its batch size and how many of its
    // processes run at once (pytest: one, with every file) within the budget.
    // The test files on screen run first (full run), and a test file opened
    // while it waits moves to the front (promote()).
    const onScreen = new Set(opts.openFirst ? vscode.window.visibleTextEditors.map((e) => runnableKey(e.document.uri.fsPath)) : []);
    // Share a process's startup across files, keep batches small enough that a
    // crash or hang retries little, and fill whole rounds of each framework's parallel batches.
    const sizeOf = new Map([...byFramework].map(([s, files]) => [s,
      batchSize(files.length, Math.min(CONCURRENCY, maxParallelOf(s, projectRoot) ?? CONCURRENCY, this._processesThatFit(s)), s.batchPolicy?.maxFilesPerBatch)]));
    const batchQueue = buildBatchQueue(byFramework, (s) => sizeOf.get(s)!, onScreen);
    for (const fp of isolated) {
      const q = { batch: [fp], services: this._services.servicesFor(fp) };
      if (onScreen.has(runnableKey(fp))) { batchQueue.unshift(q); } else { batchQueue.push(q); }
    }
    const first = batchQueue.filter((q) => q.batch.every((f) => onScreen.has(runnableKey(f))));
    if (first.length > 0) {
      log.debug(`Running the ${first.reduce((n, q) => n + q.batch.length, 0)} test file(s) open in the editor first`);
    }
    // The open files' batches get a head start: started together with every other
    // process (the adaptive budget allows more on an idle machine), the open file's
    // first result came later (Jest: 2.5 s → 4.5 s).
    const headStart = first.length > 0 && batchQueue.length > first.length
      ? new Promise<void>((resolve) => setTimeout(resolve, OPEN_FILES_HEAD_START_MS))
      : undefined;
    const promote = (filePath: string) => promoteInQueue(batchQueue, filePath);
    this._promoters.add(promote);
    const batchCount = batchQueue.length;
    const runningOf = new Map<FrameworkServices, number>();
    const waiters: (() => void)[] = [];
    const wakeAll = () => { for (const w of waiters.splice(0)) { w(); } };
    /** The next batch whose framework is below its own limit (undefined: none can start now). */
    const nextBatch = () => {
      const i = batchQueue.findIndex((q) => (runningOf.get(q.services) ?? 0) < (maxParallelOf(q.services, projectRoot) ?? CONCURRENCY));
      return i < 0 ? undefined : batchQueue.splice(i, 1)[0];
    };

    await Promise.all(
      Array.from(
        { length: Math.min(CONCURRENCY, batchQueue.length) },
        async (_, slot) => {
          // Slots beyond the open files' batches start after their head start.
          if (headStart && slot >= first.length) { await headStart; }
          while (live() && batchQueue.length > 0) {
            // A slot shared with a run going on at the same time (the budget is for both).
            if (opts.slots) { await opts.slots.acquire(); }
            const next = live() ? nextBatch() : undefined;
            if (!next) {
              opts.slots?.release();
              if (!live() || batchQueue.length === 0) { break; }
              // Every queued batch's framework is at its limit: wait for one of its batches to end.
              await new Promise<void>((resolve) => waiters.push(resolve));
              continue;
            }
            // Counted before any await: the other slots' nextBatch() must see it (a framework's
            // maxParallel was exceeded: pytest, one process at a time, ran three side by side).
            runningOf.set(next.services, (runningOf.get(next.services) ?? 0) + 1);
            const putBack = () => {
              runningOf.set(next.services, (runningOf.get(next.services) ?? 1) - 1);
              batchQueue.unshift(next);
              opts.slots?.release();
            };
            const workers = this._workersOf(next.services);
            if (!(await this._memoryForAnotherBatch(putBack, waiters, workers))) { continue; }
            try {
              await runBatch(next.batch);
            } finally {
              this._batchesRunning--;
              this._workersRunning -= workers;
              runningOf.set(next.services, (runningOf.get(next.services) ?? 1) - 1);
              opts.slots?.release();
              wakeAll();
            }
          }
          wakeAll();
        },
      ),
    ).finally(() => this._promoters.delete(promote));

    if (live()) {
      log.debug(`${totalFiles} file(s) finished in ${secondsSince(totalStart)} (${batchCount} batch(es), concurrency ${CONCURRENCY})`);
    }
  }

  // ── Private: run tracking ──────────────────────────────────────────────────

  /** Adds files to the progress of the runs in flight. */
  private _addPlanned(files: number): void {
    this._progress.total += files;
    this._postProgress();
  }

  private _fileFinished(status: 'passed' | 'failed'): void {
    this._progress.completed++;
    if (status === 'failed') { this._progress.failed++; }
    this._postProgress();
  }

  private _postProgress(): void {
    // After Stop no run is in flight: a late result of a killed batch must not bring "Running…" back.
    if (this._activeRuns === 0) { return; }
    const { completed, total, failed } = this._progress;
    this._updateStatusBar(`Running… ${completed}/${total}`);
    for (const o of this._observers) { o.onRunProgress?.(completed, total, failed); }
  }

  /** Called when the last run in flight ends: one "finished" for everything. */
  private _finishRuns(): void {
    const summary = this._store.getSummary();
    const totalDuration = this._fullSuiteStartedAt !== undefined ? Date.now() - this._fullSuiteStartedAt : undefined;
    this._fullSuiteStartedAt = undefined;
    this._notify('onRunFinished', {
      total: summary.total,
      passed: summary.passed,
      failed: summary.failed,
      totalDuration,
      sessionActive: this.isActive(),
    });
    this._showSummary();
    this._discovery.pruneGhostFiles();
  }

  /** The status bar's pass / fail counts (and what is ignored until Stop). */
  private _showSummary(): void {
    const summary = this._store.getSummary();
    const split = this._services.isMixed() ? this._frameworkSplit() : '';
    const { tests: ignored } = this._store.ignoredCounts();
    this._updateStatusBar(
      (summary.failed > 0
        ? `❌ ${summary.failed} failed, ${summary.passed} passed`
        : `✅ ${summary.passed} passed`) + (ignored > 0 ? ` · ${ignored} ignored` : '') + split,
    );
  }

  /** After an ignore changed the counts: the status bar follows when no run is in flight (a run updates it as it ends). */
  private _ignoresChanged(touched: string[]): void {
    for (const fp of touched) { this._notify('onFileResult', fp); }
    if (this._activeRuns === 0 && (this.isActive() || this._store.getSummary().passed + this._store.getSummary().failed > 0)) { this._showSummary(); }
  }

  /** Mixed projects: " · Jest 12 · Vitest 8" — tests per framework (files not run excluded). */
  private _frameworkSplit(): string {
    const counts = new Map<string, number>();
    for (const f of this._store.getAllFiles()) {
      if (f.excluded) { continue; }
      const name = this._services.servicesFor(f.filePath).displayName;
      counts.set(name, (counts.get(name) ?? 0) + this._store.getTestNodesForFiles([f.fileId]).length);
    }
    return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([n, c]) => ` · ${n} ${c}`).join('');
  }

  private _clearSaveTimers(): void {
    for (const t of this._saveTimers.values()) { clearTimeout(t); }
    this._saveTimers.clear();
  }

  // ── Private: which files Jest runs ─────────────────────────────────────────

  /**
   * `jest --listTests` with the project's own config: the files Jest would
   * run. Discovery globs every *.test.* / *.spec.* file, including ones the
   * config excludes (e2e specs, ignored folders, .mjs) — running those only
   * produced "No tests found" and spinners.
   */
  private async _listRunnableFiles(projectRoot: string, discovered: string[]): Promise<string[] | undefined> {
    const startedAt = Date.now();
    try {
      const rawLog = (msg: string) => this._outputChannel.appendLine(msg);
      const listed = await this._services.listTestFiles(projectRoot, discovered, rawLog);
      const files = listed.files;
      this._groups = listed.groups;
      this._frameworks = listed.frameworks;
      if (files.length === 0) { return undefined; }
      log.debug(`${this._terms(projectRoot).listCommand}: ${files.length} file(s) in ${secondsSince(startedAt)}`);
      return files;
    } catch (err) {
      const terms = this._terms(projectRoot);
      log.warn(`Could not ask ${terms.name} which files it runs (${terms.listCommand}) — running every discovered test file`, err);
      return undefined;
    }
  }

  /** The session is on: batch runners reset, coverage cleared and source files counted, the pending tree shown. */
  private _startSessionState(projectRoot: string, services: FrameworkServices, files: string[]): void {
    this._session?.activate();
    for (const s of this._services.all()) { s.batchRunner.reset(); }
    this._runnersStopped = false;
    this._notify('onSessionStarted');

    // Background source scan — runs in parallel with test execution.
    this._clearCoverageRefresh();
    this._coverageStore.clear();
    // A framework that cannot measure here says so in the Coverage tab (the tests still run).
    const off = this._services.all().map((s) => s.coverageOffReason?.(projectRoot)).filter((r): r is string => !!r);
    if (off.length > 0) { this._coverageStore.setOffReasons(off); }
    this._sourceCounter?.cancel();
    const sourceCounter = new SourceCounter(projectRoot, this._coverageStore, coverageScopeOf(services.projectConfig, projectRoot));
    this._sourceCounter = sourceCounter;
    sourceCounter.on('progress', (scanned: number, total: number) => {
      this._observers.forEach((o) => o.onSourceScanProgress?.(scanned, total));
    });
    sourceCounter.on('done', () => {
      this._observers.forEach((o) => o.onSourceScanDone?.());
    });
    void sourceCounter.run();

    // Push the discovered (pending) tree to the UI so the run-started state
    // shows all tests before the first result arrives.
    this._notify('onRunStarted', {
      fileCount: files.length,
      files: (this._store.toJSON() as { files: unknown[] }).files,
    });
  }

  /** Start can use the last session's list of runnable files (no test or config file changed since). */
  private _runnableIsRemembered(projectRoot: string, discovered: string[]): boolean {
    return !!this._runnableCache.readEntry(projectRoot, runnableCacheKey(projectRoot, discovered, this._runnerSettings(projectRoot)));
  }

  /** The discovered test files open in an editor on screen. */
  private _onScreenTestFiles(discovered: string[]): string[] {
    const onScreen = new Set(vscode.window.visibleTextEditors.map((e) => runnableKey(e.document.uri.fsPath)));
    return discovered.filter((fp) => onScreen.has(runnableKey(fp)));
  }

  /**
   * The runnable files for Start: the last session's list when no test file
   * and no Jest config changed since, otherwise Jest's answer (a full Jest
   * startup — 20 s on a 200-file project, and nothing runs until it is in).
   */
  private async _runnableFiles(projectRoot: string, discovered: string[]): Promise<string[] | undefined> {
    const key = runnableCacheKey(projectRoot, discovered, this._runnerSettings(projectRoot));
    const entry = this._runnableCache.readEntry(projectRoot, key);
    if (entry) {
      const cached = entry.files;
      this._groups = entry.groups;
      this._frameworks = entry.frameworks;
      this._services.restore(entry);
      log.debug(`Runnable test files: ${cached.length} remembered from the last session (no test or config file changed)`);
      // Lists saved by older versions may hold Jest's realpath'd spelling.
      return cached.map(fromRunnerPath);
    }
    this._updateStatusBar(`Asking ${this._services.servicesFor(projectRoot).displayName} which files it runs…`);
    return this._askForRunnable(projectRoot, key, discovered);
  }

  /** Asks the framework(s) for the runnable files and remembers the answer under `key`. */
  private async _askForRunnable(projectRoot: string, key: string, discovered: string[]): Promise<string[] | undefined> {
    const files = await this._listRunnableFiles(projectRoot, discovered);
    if (!files) { return undefined; }
    try {
      this._runnableCache.write(projectRoot, key, files, this._groups, this._frameworks);
    } catch (err) {
      log.debug(`Could not remember the runnable test files — the next Start asks ${this._terms(projectRoot).name} again (${(err as Error).message})`);
    }
    return files;
  }

  /** Settings that change how the framework is called, and so which files it lists. */
  /**
   * A saved file that can change test results: a source file by the list
   * (sourceFiles.ts), by the framework's own module extensions (Jest's
   * moduleFileExtensions), or one the execution trace saw a test run or
   * load (Vitest's module graph) — whatever its extension. Anything else (docs, images, lock files) starts nothing.
   */
  private _isProjectSource(filePath: string): boolean {
    if (isSourceFile(filePath, this._sourceExtensions)) { return true; }
    // A file a test loaded (module graph: HTML templates, `?raw` files, CSS modules…) — whatever its type.
    if (this._traceStore.isLoaded(filePath)) { return true; }
    if (NON_SOURCE_EXTENSIONS.has(extensionOf(filePath))) { return false; }
    return this._traceStore.getAffectedTestFiles(filePath).length > 0;
  }

  /**
   * Whether a framework can load a saved source file (mixed projects): a
   * Python framework its own extensions (`.py`, `.pyi`); a JS framework
   * anything another language's framework does not claim — as before
   * JS + Python projects.
   */
  private _loadsSource(services: FrameworkServices, filePath: string): boolean {
    const ext = extensionOf(filePath);
    if ((services.language ?? 'js') !== 'js') { return this._sourceExtensionsBy.get(services)?.has(ext) ?? false; }
    for (const [other, exts] of this._sourceExtensionsBy) {
      if ((other.language ?? 'js') !== 'js' && exts.has(ext)) { return false; }
    }
    return true;
  }

  /** A root-level file a framework names as a possible config (pytest's pyproject.toml, …) — checked by isConfigFile after the debounce. */
  private _mayBeConfigFile(filePath: string, root: string): boolean {
    if (path.dirname(filePath) !== root) { return false; }
    const name = path.basename(filePath);
    return this._services.all().some((s) => s.configFileNames?.includes(name));
  }

  /** The frameworks' module extensions beyond the list (see {@link _isProjectSource}). */
  private async _loadSourceExtensions(projectRoot: string, token: number): Promise<void> {
    for (const s of this._services.all()) {
      const exts = await s.projectConfig.sourceExtensions?.(projectRoot).catch(() => undefined);
      if (token !== this._token || !exts) { continue; }
      this._sourceExtensionsBy.set(s, new Set(exts));
      // Jest's JSON / native addons are data, not code a test reruns for.
      for (const e of exts) { if (e !== 'json' && e !== 'node') { this._sourceExtensions.add(e); } }
    }
    const extra = [...this._sourceExtensions].filter((e) => !isSourceFile(`x.${e}`));
    if (extra.length > 0 && token === this._token) {
      log.debug(`Saving these files also reruns tests (the project's ${this._terms(projectRoot).config} loads them): ${extra.map((e) => `.${e}`).join(', ')}`);
    }
  }

  private _runnerSettings(projectRoot: string): string {
    return this._services.fingerprint(projectRoot);
  }

  /** The framework whose config file `filePath` is, if any (every framework of the project). */
  private async _configFileOf(filePath: string, projectRoot: string): Promise<FrameworkServices | undefined> {
    for (const s of this._services.all()) {
      if (await s.isConfigFile(filePath, projectRoot)) { return s; }
    }
    return undefined;
  }

  /** The suites and tests ignored by name in a file, for the batch runner's name filter. */
  private _ignoredNamesIn(filePath: string): IgnoredName[] {
    return this._store.ignoredNodesIn(filePath).map((n) => ({
      file: filePath,
      fullName: n.fullName,
      pattern: nameToPattern(n.fullName),
      isSuite: n.type === 'suite',
    }));
  }

  private _isRunnable(filePath: string): boolean {
    return !this._runnable || this._runnable.has(runnableKey(filePath));
  }

  private _markExcluded(files: string[]): void {
    if (files.length === 0) { return; }
    const terms = this._terms(files[0]);
    for (const fp of files) {
      this._store.markFileExcluded(fp, `Not run: this project's ${terms.config} excludes this file (${terms.configRules}).`);
    }
    log.info(`${files.length} test file(s) are not run by this project's ${terms.config} and are shown as skipped: ${shortList(files)}`);
  }

  // ── Private: helpers ───────────────────────────────────────────────────────

  private _notify<K extends keyof IResultObserver>(
    method: K,
    ...args: Parameters<
      IResultObserver[K] extends (...a: never[]) => unknown
        ? IResultObserver[K]
        : never
    >
  ): void {
    for (const obs of this._observers) {
      (obs[method] as (...a: unknown[]) => void)(...(args as unknown[]));
    }
  }

  /**
   * Opens a run: allocates "Run #N", writes a separator into the raw Jest
   * output and registers it as in flight. Every _beginRun needs an _endRun.
   */
  private _beginRun(label: string, opts: { fullSuite?: boolean; background?: boolean } = {}): RunHandle {
    const id = ++this._runSeq;
    this._outputChannel.appendLine('');
    this._outputChannel.appendLine(`──── Run #${id} · ${label} · ${new Date().toLocaleTimeString()} ────`);
    log.debug(`Run #${id} started: ${label}`);
    // An explicit run after Stop (▶ Run, rerun, an assistant's run): Stop ended what was in
    // flight; this new run needs the batch runners working again.
    if (this._runnersStopped && !this._session?.isTestingActive()) {
      for (const s of this._services.all()) { s.batchRunner.reset(); }
      this._runnersStopped = false;
    }
    if (this._activeRuns++ === 0) {
      this._progress = { completed: 0, total: 0, failed: 0 };
    }
    if (!opts.background && this._foregroundRuns++ === 0) { this._runsStartedAt = Date.now(); }
    if (opts.fullSuite) { this._fullSuiteStartedAt = Date.now(); }
    return { id, label, startedAt: Date.now(), token: this._token, background: !!opts.background };
  }

  /**
   * Closes a run with ONE summary line (unless `quiet`) and, when it was the
   * last run in flight, announces that everything finished. Counts only the
   * tests that belong to the run (the given files, or the subtree of `nodeId`).
   */
  private _endRun(
    run: RunHandle,
    fileIds: string[],
    nodeId?: string,
    quiet = false,
  ): void {
    if (run.token !== this._token) {
      // Stopped or restarted meanwhile — stop()/start() already reset the run state.
      log.debug(`Run #${run.id} ${run.label} — stopped after ${secondsSince(run.startedAt)}`);
      return;
    }
    if (!quiet) { this._logRunSummary(run, fileIds, nodeId); }
    this._activeRuns = Math.max(0, this._activeRuns - 1);
    if (!run.background) {
      this._foregroundRuns = Math.max(0, this._foregroundRuns - 1);
      if (this._foregroundRuns === 0) { this._runsEndedAt = Date.now(); }
    }
    if (this._activeRuns === 0) {
      this._finishRuns();
      this._runQueuedDiskChanges();
      this._scheduleCoverageRefresh();
    }
  }

  /**
   * Once nothing else runs: test files whose coverage was measured before a
   * file they cover changed (single tests reran by name, a related run
   * without coverage, a test file that only loads the changed file) run
   * again whole, so coverage — and their results — are current. Only in a
   * session; Stop cancels it (a new token).
   */
  /** Stops the coverage refresh in flight (its batches are killed; runs are allowed again at once). */
  private _cancelCoverageRefresh(why: string): void {
    const refresh = this._coverageRefresh;
    if (!refresh || refresh.cancelled) { return; }
    refresh.cancelled = true;
    log.debug(`Coverage refresh stopped: ${why}`);
    for (const services of this._services.all()) { services.batchRunner.kill(); services.batchRunner.reset(); }
  }

  private _clearCoverageRefresh(): void {
    if (this._coverageRefreshTimer) { clearTimeout(this._coverageRefreshTimer); this._coverageRefreshTimer = undefined; }
    this._coverageRefreshedAt.clear();
    this._lastSourceChangeAt = 0;
    if (this._coverageRefresh) { this._coverageRefresh.cancelled = true; this._coverageRefresh = undefined; }
  }

  private _scheduleCoverageRefresh(): void {
    if (this._coverageRefreshTimer || !this._session?.isTestingActive()) { return; }
    const token = this._token;
    this._coverageRefreshTimer = setTimeout(() => {
      this._coverageRefreshTimer = undefined;
      if (token !== this._token || this._activeRuns > 0 || !this._session?.isTestingActive()) { return; }
      const projectRoot = this._getProjectRoot();
      if (!projectRoot) { return; }
      // A contributor is a test file (or, Vitest with isolate: false, several joined by newlines).
      const files = [...new Set(this._coverageStore.outdatedContributors().flatMap((c) => c.split('\n')))].filter((fp) =>
        (this._coverageRefreshedAt.get(fp) ?? 0) < this._lastSourceChangeAt && this._isRunnable(fp) && fs.existsSync(fp));
      if (files.length === 0) { return; }
      const at = Date.now();
      for (const fp of files) { this._coverageRefreshedAt.set(fp, at); }
      log.info(`Coverage refresh: ${files.length} test file(s) measured before a change run again whole`);
      const run = this._beginRun(`coverage refresh (${files.length} file(s))`, { background: true });
      const refresh = { cancelled: false };
      this._coverageRefresh = refresh;
      void this._runFiles(files, projectRoot, token, { cancelled: () => refresh.cancelled })
        .catch((err) => log.error('Coverage refresh failed', err))
        .finally(() => {
          if (this._coverageRefresh === refresh) { this._coverageRefresh = undefined; }
          if (refresh.cancelled) {
            // Its files may still show running; the next change refreshes them again.
            for (const fp of files) { if (this._store.getFile(fp)?.status === 'running') { this._store.cleanupStaleNodes(fp, false); this._notify('onFileResult', fp); } }
            for (const fp of files) { this._coverageRefreshedAt.delete(fp); }
          }
          this._endRun(run, files);
        });
    }, COVERAGE_REFRESH_DELAY_MS);
  }

  private _logRunSummary(run: RunHandle, fileIds: string[], nodeId?: string): void {
    const tests = nodeId
      ? (() => {
          const n = this._store.getNode(nodeId);
          return n?.type === 'test' ? [n] : this._store.getDescendantTests(nodeId);
        })()
      : this._store.getTestNodesForFiles(fileIds);

    let passed = 0, failed = 0, skipped = 0, notRun = 0;
    for (const t of tests) {
      if (t.status === 'passed') { passed++; }
      else if (t.status === 'failed') { failed++; }
      else if (t.status === 'skipped') { skipped++; }
      else { notRun++; }
    }

    const parts = [
      `${fileIds.length} file(s)`,
      `${passed} passed`,
      `${failed} failed`,
      ...(skipped ? [`${skipped} skipped`] : []),
      ...(notRun ? [`${notRun} not run`] : []),
      secondsSince(run.startedAt),
    ];
    const failingFiles = fileIds.filter((f) => this._store.getFile(f)?.status === 'failed');
    const failing = failingFiles.length ? ` — failing: ${shortList(failingFiles)}` : '';
    log.info(`Run #${run.id} ${run.label} — ${parts.join(' · ')}${failing}`);
  }

  private _refreshScopedLogs(fileId: string): void {
    const sel = this._selection.get();
    if (sel?.fileId === fileId) {
      this._resultsView.sendScopedData(sel.fileId, sel.nodeId);
    }
  }

  private _getProjectRoot(): string {
    registerProjectRoot(this._projectRoot);
    return this._projectRoot;
  }

  private _updateStatusBar(text: string): void {
    this._statusBar.text = `Live Tests: ${text}`;
  }
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Not JS / TS (a component, a template, a stylesheet…). */
function isCompiledOrAsset(filePath: string): boolean {
  return !/\.[cm]?[jt]sx?$/i.test(filePath);
}

/**
 * Source files in the same folder that name `filePath` by a relative path
 * (`'./x.component.html'` — Angular templateUrl / styleUrl, Vue
 * `<template src>`…). Test files and large files are skipped.
 */
function referencingSources(filePath: string): string[] {
  const dir = path.dirname(filePath);
  const name = path.basename(filePath);
  const needles = [`'./${name}'`, `"./${name}"`, `\`./${name}\``];
  let entries: string[];
  try { entries = fs.readdirSync(dir); } catch { return []; }
  const out: string[] = [];
  for (const e of entries) {
    const f = path.join(dir, e);
    if (f === filePath || !isSourceFile(f) || /\.(test|spec)\.[^.]+$/i.test(e)) { continue; }
    try {
      if (fs.statSync(f).size > 1_000_000) { continue; }
      const text = fs.readFileSync(f, 'utf8');
      if (needles.some((n) => text.includes(n))) { out.push(f); }
    } catch { /* unreadable */ }
  }
  return out;
}

/** How many of a framework's processes may run at once in this project (BatchPolicy.maxParallel); undefined: the budget's. */
function maxParallelOf(s: FrameworkServices, projectRoot: string): number | undefined {
  const max = s.batchPolicy?.maxParallel;
  return typeof max === 'function' ? max(projectRoot) : max;
}
