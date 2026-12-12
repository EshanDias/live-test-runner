/**
 * GoBatchRunner — runs a batch of Go test files in one `go test` process
 * (GoRunner.runLive) and streams results per file.
 *
 * Go runs packages, so a batch is a set of packages (files that are only
 * part of a package run with `-run` for their top-level tests). A file shows
 * running when its package's test binary starts (after the build), and gets
 * its results when the package finishes. `-p` is the machine's budget: Go
 * builds and runs that many packages at once inside the one process.
 *
 * Hangs: the limit applies to one test (a `run` without its end), as for the
 * other frameworks. The hanging file is failed; the batch's other unfinished
 * files come back as missing and SessionManager retries them.
 *
 * Coverage: measured as the project's own coverage command measures it
 * (its `-coverpkg` / `-covermode` / tags — goCoverageSetup). With Go ≥ 1.23
 * each test's own coverage is recorded (the trace hook, goTraceHook.ts): each
 * test file's contribution replaces its last one in the CoverageStore, and
 * trace records give covering tests and precise reruns on save. Older Go: one
 * merged report per batch, and saves rerun by the package import graph.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CommandRunner, FileRunResult, GoRunner, totalWorkers } from '@live-test-runner/runner';
import { BatchRunOptions, IBatchRunner, RelatedRunOptions } from './IBatchRunner';
import { CoverageStore, MeasuredFile } from '../coverage/CoverageStore';
import { applyIstanbulCoverage, IstanbulFileCoverage, measuredFiles } from '../coverage/istanbulCoverage';
import { calculate } from '../coverage/CoverageReport';
import { coverageScopeOf } from '../coverage/coverageScope';
import { IProjectConfig } from './IProjectConfig';
import { applyTraceRecords } from './traceRecords';
import { goToolchains } from '../go/GoToolchains';
import { logger } from '../utils/logger';

const log = logger.scope('Go');

/** No file finished for this long → say what the batch is doing. */
const SLOW_BATCH_WARN_MS = 60_000;

export class GoBatchRunner implements IBatchRunner {
  private static _batchSeq = 0;
  private readonly _running = new Set<GoRunner>();
  private _killed = false;
  private _generation = 0;
  /** Roots whose untested packages were counted for coverage this session. */
  private readonly _counted = new Set<string>();
  private readonly _told = new Set<string>();
  /** Last runner per root: its package list answers testFilesImporting synchronously. */
  private readonly _importers = new Map<string, Map<string, string[]>>();

  constructor(
    private readonly _createRunner: (rawLog: (msg: string) => void) => CommandRunner,
    private readonly _coverage?: { store: CoverageStore; sessionDir: string; projectConfig?: IProjectConfig },
  ) {}

  kill(): void {
    this._killed = true;
    this._generation++;
    for (const r of this._running) { r.killProcesses(); }
    this._running.clear();
  }

  reset(): void {
    this._killed = false;
    this._counted.clear();
    this._told.clear();
    this._importers.clear();
  }

  async runFiles(options: BatchRunOptions): Promise<{ missing: string[] }> {
    if (options.filePaths.length === 0 || this._killed) { return { missing: [] }; }
    if (!(await this._ready(options.projectRoot))) { return { missing: [] }; }
    const r = await this._run(options);
    return { missing: r.missing };
  }

  /**
   * The tests of a saved source file when covering tests do not know it yet:
   * every package whose tests reach the file's package (go list imports) runs
   * whole, with coverage, so covering tests are known from then on.
   */
  async runRelated(options: RelatedRunOptions): Promise<{ ran: string[]; missing: string[] }> {
    if (options.sourceFiles.length === 0 || this._killed) { return { ran: [], missing: [] }; }
    if (!(await this._ready(options.projectRoot))) { return { ran: [], missing: [] }; }
    const runner = this._runner(options.projectRoot, () => {});
    const known = new Set(options.store.getAllFiles().filter((f) => !f.excluded).map((f) => f.filePath));
    const files = new Set<string>();
    for (const src of options.sourceFiles) {
      for (const t of await runner.testFilesDependingOn(src)) {
        const key = options.store.findFileKey(t) ?? t;
        if (known.has(key)) { files.add(key); }
      }
    }
    if (files.size === 0) {
      log.debug(`No Go test reaches ${options.sourceFiles.map((f) => path.basename(f)).join(', ')}`);
      return { ran: [], missing: [] };
    }
    log.debug(`Package graph: ${files.size} test file(s) reach ${options.sourceFiles.map((f) => path.basename(f)).join(', ')}`);
    return this._run({ ...options, filePaths: [...files] });
  }

  /**
   * Go source files created or edited that no test has run: their statements
   * at 0 from Go's own instrumentation (`go tool cover`, nothing built or
   * run), so a new file shows as 0% at once and an edited one keeps its totals right.
   */
  async countSources(files: string[], projectRoot: string): Promise<void> {
    const go = files.filter((f) => f.endsWith('.go') && !f.endsWith('_test.go') && fs.existsSync(f));
    if (!this._coverage || go.length === 0 || !(await this._ready(projectRoot))) { return; }
    const store = this._coverage.store;
    const untested = go.filter((f) => store.contributorsOf(f).length === 0);
    if (untested.length === 0) { return; }
    const generation = this._generation;
    try {
      const zeros = await this._runner(projectRoot, () => {}).staticZeroCoverage(untested);
      if (generation !== this._generation) { return; }
      const scope = await coverageScopeOf(this._coverage.projectConfig ?? { coverageScope: async () => undefined }, projectRoot);
      const manifestDir = path.join(this._coverage.sessionDir, 'go-manifests');
      const { files: counted } = measuredFiles(zeros as unknown as Record<string, IstanbulFileCoverage>, manifestDir, projectRoot, (fp) => scope.counts(fp));
      for (const [fp, mf] of counted) {
        if (store.contributorsOf(fp).length > 0) { continue; }
        store.setMeasuredEntry(fp, { manifestPath: mf.manifestPath, counters: mf.counters, pct: calculate(mf.manifest, mf.counters) });
      }
      log.debug(`Counted ${counted.size} Go source file(s) for coverage (no test runs them yet)`);
    } catch (err) {
      log.debug(`Could not count ${untested.map((f) => path.basename(f)).join(', ')} for coverage: ${(err as Error).message}`);
    }
  }

  /** Test files whose package reaches the source file's package — from the last package list (nothing is run). */
  testFilesImporting(sourceFile: string, testFiles: string[], projectRoot: string): string[] {
    const graph = this._importers.get(projectRoot);
    const dependents = graph?.get(path.dirname(sourceFile));
    if (!dependents) {
      // Not known yet: warm it for the next save.
      void this._warmImporters(projectRoot, sourceFile);
      return [];
    }
    const set = new Set(dependents);
    return testFiles.filter((t) => set.has(t));
  }

  private async _warmImporters(projectRoot: string, sourceFile: string): Promise<void> {
    try {
      const runner = this._runner(projectRoot, () => {});
      const files = await runner.testFilesDependingOn(sourceFile);
      const graph = this._importers.get(projectRoot) ?? new Map<string, string[]>();
      graph.set(path.dirname(sourceFile), files);
      this._importers.set(projectRoot, graph);
    } catch { /* go list failed: logged by the runner */ }
  }

  private _runner(projectRoot: string, rawLog: (msg: string) => void): GoRunner {
    const runner = this._createRunner(rawLog) as GoRunner;
    runner.setProjectRoot(projectRoot);
    return runner;
  }

  private async _ready(projectRoot: string): Promise<boolean> {
    try {
      await goToolchains().ensure(projectRoot);
      return !this._killed;
    } catch (err) {
      log.debug(`No usable Go for ${projectRoot}: ${(err as Error).message}`);
      return false;
    }
  }

  private async _run(options: BatchRunOptions): Promise<{ ran: string[]; missing: string[] }> {
    const { projectRoot, applyFileResult, onFileDone } = options;
    const batch = `g${++GoBatchRunner._batchSeq}`;
    const generation = this._generation;
    const startedAt = Date.now();
    const hangTimeoutMs = options.hangTimeoutMs ?? 0;
    const rawLog = options.log ?? (() => {});
    const runner = this._runner(projectRoot, rawLog);
    const coverageDir = this._coverage ? path.join(this._coverage.sessionDir, 'go-coverage', batch) : undefined;
    const countUntested = !!coverageDir && !this._counted.has(projectRoot);
    if (countUntested) { this._counted.add(projectRoot); }

    const received = new Set<string>();
    /**
     * Per test file: its tests that are running and when one last started,
     * finished, paused or continued. A file is hung when tests run and none of
     * that happened for the limit (a parent with many subtests keeps going).
     */
    const activity = new Map<string, { running: Set<string>; last?: string; at: number }>();
    const touch = (file: string) => {
      let a = activity.get(file);
      if (!a) { a = { running: new Set(), at: Date.now() }; activity.set(file, a); }
      a.at = Date.now();
      return a;
    };
    let timedOut: { file: string; seconds: number; test: string } | undefined;
    const live = () => generation === this._generation;

    let lastReceived = 0;
    let lastProgressAt = Date.now();
    let nextWarnAt = Date.now() + SLOW_BATCH_WARN_MS;
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (hangTimeoutMs > 0 && !timedOut) {
        for (const [file, a] of activity) {
          if (a.running.size === 0 || now - a.at <= hangTimeoutMs) { continue; }
          const test = a.last && a.running.has(a.last) ? a.last : [...a.running].pop()!;
          timedOut = { file, seconds: Math.round((now - a.at) / 1000), test };
          log.warn(
            `${batch}: ${path.basename(file)} has run for ${timedOut.seconds}s without finishing (test "${test}") — stopping it ` +
            '(probably a hanging test: an infinite loop, a blocking call or a deadlock). ' +
            'The rest of the batch is retried. Change the limit with liveTestRunner.hangTimeoutSeconds.',
          );
          runner.killProcesses();
          return;
        }
      }
      if (received.size !== lastReceived) {
        lastReceived = received.size;
        lastProgressAt = now;
        nextWarnAt = Math.max(nextWarnAt, now + SLOW_BATCH_WARN_MS);
        return;
      }
      if (now < nextWarnAt) { return; }
      nextWarnAt = now + SLOW_BATCH_WARN_MS * 2;
      const busy = [...activity.entries()].filter(([, a]) => a.running.size > 0).map(([f, a]) => `${path.basename(f)} (${a.last ?? [...a.running][0]})`);
      log.warn(
        `${batch}: no package has finished in ${Math.round((now - lastProgressAt) / 1000)}s — ${received.size}/${options.filePaths.length} file(s) done` +
        `${busy.length ? `, running ${busy.slice(0, 5).join(', ')}` : ', still building'}. Slow tests keep making progress; if this repeats for the same test, it probably hangs.`,
      );
    }, 2_000);

    log.debug(`${batch}: running ${options.filePaths.length} file(s) — ${options.filePaths.slice(0, 20).map((p) => path.basename(p)).join(', ')}${options.filePaths.length > 20 ? ', …' : ''}`);
    this._running.add(runner);
    let result: Awaited<ReturnType<GoRunner['runLive']>> | undefined;
    try {
      result = await runner.runLive(options.filePaths, {
        ignored: (options.ignored ?? []).map((i) => ({ file: i.file, fullName: i.fullName })),
        coverageDir,
        countUntested,
        parallel: totalWorkers(),
        onFileStart: (f) => { if (live()) { options.onFileStart?.(f); } },
        onTestStart: (f, name) => { const a = touch(f); a.running.add(name); a.last = name; },
        onTestEnd: (f, name) => { touch(f).running.delete(name); },
        onFileResult: (fr: FileRunResult) => {
          if (!live()) { return; }
          const fp = fr.testFilePath;
          received.add(fp);
          activity.delete(fp);
          try {
            applyFileResult(fp, fr);
            onFileDone(fp, fr.status);
          } catch (err) {
            log.error(`${batch}: could not apply the result of ${path.basename(fp)}`, err);
          }
        },
      });
    } catch (err) {
      log.error(`${batch}: go test failed`, err);
    } finally {
      clearInterval(watchdog);
      this._running.delete(runner);
    }

    if (result?.coverage && this._coverage && live()) {
      await this._applyCoverage(result.coverage, options, received, batch, startedAt, timedOut?.file);
    }
    if (coverageDir) { try { fs.rmSync(coverageDir, { recursive: true, force: true }); } catch { /* gone */ } }

    const stopped = !live();
    if (stopped) {
      log.debug(`${batch}: stopped by the user after ${seconds(startedAt)}`);
    } else if (timedOut) {
      log.debug(`${batch}: stopped after ${seconds(startedAt)} — ${path.basename(timedOut.file)} hung`);
      if (!received.has(timedOut.file)) {
        received.add(timedOut.file);
        options.onFileTimedOut?.(timedOut.file, timedOut.seconds);
      }
    } else if (received.size === 0) {
      log.warn(`${batch}: go test returned no results for ${options.filePaths.length} file(s). Go said:\n${(result?.output ?? '').split('\n').slice(-15).join('\n')}`);
    } else {
      log.debug(`${batch}: done in ${seconds(startedAt)} — ${received.size}/${options.filePaths.length} file(s) reported`);
    }
    // Package graph for synchronous lookups on save.
    void this._refreshImporters(projectRoot, runner);
    const missing = stopped ? [] : options.filePaths.filter((fp) => !received.has(fp));
    return { ran: options.filePaths.filter((fp) => received.has(fp)), missing };
  }

  private async _refreshImporters(projectRoot: string, runner: GoRunner): Promise<void> {
    try {
      const pkgs = await runner.packages();
      const graph = new Map<string, string[]>();
      for (const p of pkgs.packages) {
        graph.set(p.Dir, pkgs.testPackagesDependingOn(p.Dir).flatMap((d) => [...(d.TestGoFiles ?? []), ...(d.XTestGoFiles ?? [])].map((f) => path.join(d.Dir, f))));
      }
      this._importers.set(projectRoot, graph);
    } catch { /* keep the old one */ }
  }

  private async _applyCoverage(
    coverage: NonNullable<Awaited<ReturnType<GoRunner['runLive']>>['coverage']>,
    options: BatchRunOptions,
    received: Set<string>,
    batch: string,
    startedAt: number,
    hung?: string,
  ): Promise<void> {
    const { projectRoot } = options;
    const store = this._coverage!.store;
    const manifestDir = path.join(this._coverage!.sessionDir, 'go-manifests');
    const startedApply = Date.now();
    try {
      const scope = await coverageScopeOf(this._coverage!.projectConfig ?? { coverageScope: async () => undefined }, projectRoot);
      const counts = (fp: string) => scope.counts(fp);
      const asIstanbul = (m: Record<string, unknown>) => m as unknown as Record<string, IstanbulFileCoverage>;
      if (!this._told.has(`setup\0${projectRoot}`)) {
        this._told.add(`setup\0${projectRoot}`);
        const s = coverage.setup;
        log.info(s.source
          ? `Go coverage for ${path.basename(projectRoot)} follows ${s.source}: ${[s.coverpkg && `-coverpkg=${s.coverpkg}`, s.covermode && `-covermode=${s.covermode}`, s.tags && `-tags=${s.tags}`].filter(Boolean).join(' ') || 'go test -cover'}${s.unresolved ? ` (not readable: ${s.unresolved.join(', ')} — Go's default used)` : ''}`
          : `Go coverage for ${path.basename(projectRoot)}: go test -cover (no coverage command found in the Makefile, scripts or CI workflows)`);
      }
      const measured = new Set([...received].filter((f) => f !== hung));
      if (coverage.traceLines.length > 0) {
        const summary = applyTraceRecords(coverage.traceLines, options.traceStore, (p) => options.store.findFileKey(p) ?? p, measured);
        log.debug(`${batch}: covering tests — ${summary.tests} test(s) across ${summary.files} file(s)`);
      }
      if (coverage.perTestFile.size > 0) {
        let sources = 0;
        for (const [testFile, cov] of coverage.perTestFile) {
          const key = options.store.findFileKey(testFile) ?? testFile;
          if (!measured.has(key)) { continue; }
          const { files } = measuredFiles(asIstanbul(cov), manifestDir, projectRoot, counts);
          store.replaceContribution(key, files as Map<string, MeasuredFile>, startedAt);
          sources += files.size;
        }
        log.debug(`${batch}: coverage — ${coverage.perTestFile.size} test file(s) → ${sources} file measurement(s) (${Date.now() - startedApply} ms)`);
      } else if (coverage.merged) {
        const { measured: n } = applyIstanbulCoverage(asIstanbul(coverage.merged), store, manifestDir, projectRoot, counts);
        log.debug(`${batch}: coverage — ${n} file(s) measured (one report for the batch)`);
      }
      // Every file Go measured, at zero: what it shows once no test reaches it
      // (under its tests' coverage until then — a deleted test file leaves it at 0%).
      let untested = 0;
      for (const [fp, mf] of measuredFiles(asIstanbul(coverage.zeros), manifestDir, projectRoot, counts).files) {
        store.setMeasuredEntry(fp, { manifestPath: mf.manifestPath, counters: mf.counters, pct: calculate(mf.manifest, mf.counters) });
        if (store.contributorsOf(fp).length === 0) { untested++; }
      }
      if (untested) { log.debug(`${batch}: ${untested} file(s) no test reaches (0%)`); }
    } catch (err) {
      log.warn(`${batch}: could not apply the Go coverage`, err);
    }
  }
}

function seconds(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)}s`;
}
