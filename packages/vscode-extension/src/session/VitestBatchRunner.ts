/**
 * VitestBatchRunner — runs a batch of test files in one Vitest process and
 * streams results per file.
 *
 * The runner's Vitest reporter writes live events (see the runner's
 * framework/vitestReporter.ts): `file-start` (the file shows running only
 * now — Vitest runs a batch's files in parallel workers, not all at once),
 * `test-start` / `test-end` heartbeats, console output and failures, and
 * `file-end` with the file's result, which is applied right away.
 *
 * Hangs: the limit applies to one test (a heartbeat without its end), as in
 * Jest's batch runner — a file that is merely slow to load is never stopped.
 * The hanging file is failed; the batch's other unfinished files come back
 * as missing and SessionManager retries them. A worker stuck in a
 * synchronous loop may never send its "test started" update (Vitest batches
 * them), so a batch with no event at all for hangTimeoutMs ×
 * PLAIN_RUN_HANG_FACTOR is stopped too and its unfinished files retried one
 * by one — the single-file limit then pins down the hanging one.
 *
 * Coverage: Vitest's own (v8 / istanbul provider), as istanbul JSON in a
 * per-batch folder of the session dir, mapped into the CoverageStore when
 * the batch ends. Off when the provider package is not installed (the
 * runner says so once).
 *
 * Execution trace: with a {@link VitestTrace}, batches run
 * with its wrapper config; every worker writes its own trace file
 * (`<base>.<pid>-<thread>`), read into the ExecutionTraceStore when the batch
 * ends — the same records and indexes as Jest. A batch that produces nothing
 * with the wrapper is rerun as configured and the trace is turned off for the
 * root; so is a batch where a test file ran without the trace setup (the
 * trace would be incomplete, and precise reruns would miss its tests).
 *
 * runRelated: `vitest related <src> --run` through the same live path — the
 * test files are only known when Vitest starts them, so each is claimed on
 * its `file-start`.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  CommandRunner,
  Executor,
  FileRunResult,
  VitestEvent,
  VitestRunner,
  applyVitestEvents,
  fromRunnerPath,
  liveFileResult,
  tail,
  vitestIgnorePattern,
} from '@live-test-runner/runner';
import { BatchRunOptions, IBatchRunner, RelatedRunOptions } from './IBatchRunner';
import { runnableKey } from './RunnableFiles';
import { CoverageStore } from '../coverage/CoverageStore';
import { applyIstanbulCoverage, combineMeasured, IstanbulFileCoverage, measuredFiles } from '../coverage/istanbulCoverage';
import { MeasuredFile } from '../coverage/CoverageStore';
import { calculate } from '../coverage/CoverageReport';
import { zeroCounters } from '../coverage/coverageRules';
import { CoverageScope, coverageScopeOf, defaultCoverageScope } from '../coverage/coverageScope';
import { IProjectConfig } from './IProjectConfig';
import { PLAIN_RUN_HANG_FACTOR } from '../constants';
import { VitestTrace } from './VitestTrace';
import { applyDependencyFiles, applyTraceRecords, readTraceLines, workerTraceFiles } from './traceRecords';
import { logger } from '../utils/logger';

const log = logger.scope('Vitest');

/** No file finished for this long → say what the batch is doing. */
const SLOW_BATCH_WARN_MS = 60_000;

export class VitestBatchRunner implements IBatchRunner {
  private static _batchSeq = 0;
  /** Processes of batches still running — for kill(). */
  private readonly _running = new Set<Executor>();
  /** file → the batch whose result counts for it (the newest run of the file). */
  private readonly _owner = new Map<string, string>();
  private _killed = false;
  /** Roots that ran type-check files this session (typecheck.enabled): saves also type-check related files. */
  private readonly _typecheckRoots = new Set<string>();
  /** Roots where Vitest ran nothing with the per-test-file provider outside the trace wrapper: merged coverage there (this session). */
  private readonly _mergedCoverageRoots = new Set<string>();
  /** Roots whose files no test loads were counted by Vitest's own provider this session (or are being counted). */
  private readonly _untestedCounted = new Set<string>();
  /** Per root: the count-only run in flight, and the files waiting for the next one. */
  /** Untested-count files read by _applyCoverage (the batch then has its answer). */
  private readonly _untestedApplied = new Set<string>();
  private readonly _counting = new Map<string, { running: Promise<void>; next: Set<string> | undefined }>();
  /** Bumped by kill(): events of batches started before it are dropped. */
  private _generation = 0;

  /**
   * @param _createRunner a fresh VitestRunner for the project (reads the settings)
   * @param _coverage where measured coverage goes, the session dir for its files, and the
   *   project config whose coverage settings decide which files count (none: no coverage)
   */
  constructor(
    private readonly _createRunner: (rawLog: (msg: string) => void) => CommandRunner,
    private readonly _coverage?: {
      store: CoverageStore; sessionDir: string; projectConfig?: IProjectConfig;
      /**
       * When coverage is measured per test file: 'with-trace' (default; the
       * trace wrapper lets Vite load the provider module), 'always' (the
       * runner's own config allows it — Angular's runner config).
       */
      perTestFile?: 'with-trace' | 'always';
    },
    /** The execution trace (none: batches run as configured). */
    private readonly _trace?: { trace: VitestTrace; sessionDir: string },
  ) {}

  /** Why there is no execution trace for this root (undefined: there is, or there will be). */
  traceOffReason(projectRoot: string): string | undefined {
    return this._trace ? this._trace.trace.offReason(projectRoot) : 'Vitest runs without the execution trace';
  }

  kill(): void {
    this._killed = true;
    this._generation++;
    for (const executor of this._running) { executor.kill(); }
    this._running.clear();
    this._owner.clear();
  }

  reset(): void {
    this._killed = false;
    this._trace?.trace.reset();
    this._typecheckRoots.clear();
    this._mergedCoverageRoots.clear();
    this._untestedCounted.clear();
    this._counting.clear();
  }

  /** The root has type-check files (`*.test-d.ts`, typecheck.enabled) — they never get a trace. */
  hasTypecheckFiles(projectRoot: string): boolean {
    return this._typecheckRoots.has(projectRoot);
  }

  async runFiles(options: BatchRunOptions): Promise<{ missing: string[] }> {
    if (options.filePaths.length === 0 || this._killed) { return { missing: [] }; }
    return this._run(options);
  }

  async runRelated(options: RelatedRunOptions): Promise<{ ran: string[]; missing: string[] }> {
    if (options.sourceFiles.length === 0 || this._killed) { return { ran: [], missing: [] }; }
    const ran: string[] = [];
    let missing: string[] = [];
    // One process per source file: `vitest related` takes several, but a single file keeps the log readable and is the common case.
    for (const src of options.sourceFiles) {
      if (this._killed) { break; }
      const r = await this._run({ ...options, filePaths: [] }, src);
      ran.push(...r.ran);
      missing = [...missing, ...r.missing];
    }
    return { ran: [...new Set(ran)], missing: [...new Set(missing)] };
  }

  /** A batch of `filePaths`, or (with `related`) of whatever test files depend on that source file. */
  private async _run(options: BatchRunOptions & { typecheckOnly?: boolean }, related?: string, untraced = false): Promise<{ ran: string[]; missing: string[] }> {
    const { projectRoot, applyFileResult, onFileDone } = options;
    /** The batch's files: given up front, or claimed as Vitest starts them (related). */
    const filePaths = [...options.filePaths];
    const batch = `v${++VitestBatchRunner._batchSeq}`;
    const generation = this._generation;
    const startedAt = Date.now();
    const hangTimeoutMs = options.hangTimeoutMs ?? 0;
    const rawLog = options.log ?? (() => {});

    for (const fp of filePaths) {
      const prev = this._owner.get(fp);
      if (prev) { log.debug(`${batch}: ${path.basename(fp)} is also still running in ${prev} — only this newer run's result will be used`); }
      this._owner.set(fp, batch);
    }
    const owns = (fp: string) => this._owner.get(fp) === batch;
    const claim = (fp: string) => {
      if (!related || filePaths.includes(fp)) { return; }
      filePaths.push(fp);
      this._owner.set(fp, batch);
    };
    const release = () => { for (const fp of filePaths) { if (owns(fp)) { this._owner.delete(fp); } } };

    // Vitest reports real paths — map them back to the caller's keys.
    const keyByNorm = new Map(filePaths.map((fp) => [runnableKey(fp), fp]));
    const toKey = (p: string) => keyByNorm.get(runnableKey(p))
      ?? options.store.findFileKey(fromRunnerPath(p))
      ?? path.normalize(fromRunnerPath(p));

    const runner = this._createRunner(rawLog) as VitestRunner;
    let live: Awaited<ReturnType<VitestRunner['liveCommand']>>;
    /** This batch's trace: the wrapper config and where the workers write. */
    let trace: { config: string; base: string; marker: string; deps: string } | undefined;
    let untestedFile: string | undefined;
    try {
      runner.setProjectRoot(projectRoot);
      const coverageDir = this._coverage ? path.join(this._coverage.sessionDir, 'vitest-coverage', batch) : undefined;
      if (this._trace && !untraced) {
        const config = this._trace.trace.configFor(projectRoot, await runner.projectConfigPath());
        if (config) {
          const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
          trace = {
            config,
            base: path.join(this._trace.sessionDir, `ltr-vtrace-${batch}-${stamp}.jsonl`),
            marker: path.join(this._trace.sessionDir, `ltr-vtrace-${batch}-${stamp}.marker.json`),
            deps: path.join(this._trace.sessionDir, `ltr-vdeps-${batch}-${stamp}`),
          };
        }
      }
      // Coverage per test file, with or without the trace (a test file's coverage
      // is replaced when it runs again; merged per batch, deleted tests stayed covered).
      // Without the trace wrapper, unless Vitest could not run with it here.
      const perTestFile = trace || this._coverage?.perTestFile === 'always' || !this._mergedCoverageRoots.has(projectRoot);
      // Once per root per session: Vitest's own count of the files no test loads (its provider counts them its way:
      // Vitest 3's v8 counts every line), so they show what `vitest --coverage` shows.
      untestedFile = coverageDir && perTestFile && !this._untestedCounted.has(projectRoot) ? path.join(coverageDir, 'untested.json') : undefined;
      if (untestedFile) { this._untestedCounted.add(projectRoot); }
      live = await runner.liveCommand(filePaths, { coverageDir, related, config: trace?.config, typecheckOnly: options.typecheckOnly, perTestFileProvider: perTestFile ? COVERAGE_PROVIDER_PATH : undefined, untestedFile, ignorePattern: related ? undefined : vitestIgnorePattern(options.ignored ?? []) });
      if (trace) {
        live.command.extraEnv = {
          ...live.command.extraEnv,
          SESSION_TRACE_FILE: trace.base,
          LTR_TRACE_PER_WORKER: '1',
          LTR_VITEST_TRACE_MARKER: trace.marker,
          LTR_VITEST_DEPS: trace.deps,
          LTR_LOG_LEVEL: logger.level,
        };
      }
    } catch (err) {
      log.error(`${batch}: could not build the Vitest command for ${projectRoot}`, err);
      release();
      return { ran: [], missing: [] };
    }

    const received = new Set<string>();
    /** Files only type-checked so far (typecheck.enabled): they never run the trace setup. */
    const typecheckOnly = new Set<string>();
    /** Console output and failures per file, until its result arrives. */
    const pending = new Map<string, VitestEvent[]>();
    /** The test each file is running now — what the hang limit measures. */
    const runningTests = new Map<string, { name?: string; at: number }>();
    let timedOut: { file: string; seconds: number; test?: string } | undefined;
    let stalled = false;
    let lastEventAt = Date.now();
    const executor = new Executor(rawLog);

    const onRecord = (raw: unknown) => {
      if (generation !== this._generation) { return; } // stopped: a dying Vitest's events are dropped
      lastEventAt = Date.now();
      const ev = raw as VitestEvent;
      if (!ev || !ev.file) { return; }
      const fp = toKey(ev.file);
      try {
        switch (ev.ev) {
          case 'file-start':
            claim(fp);
            if (owns(fp)) { options.onFileStart?.(fp); }
            break;
          case 'test-start':
            runningTests.set(fp, { name: ev.name, at: Date.now() });
            break;
          case 'test-end':
            runningTests.delete(fp);
            break;
          case 'log':
          case 'error': {
            const list = pending.get(fp) ?? [];
            list.push(ev);
            pending.set(fp, list);
            break;
          }
          case 'file-end': {
            claim(fp);
            runningTests.delete(fp);
            const fr = liveFileResult(ev);
            if (!fr) { break; }
            const result = applyVitestEvents(
              { passed: fr.status === 'passed', numPassedTests: 0, numFailedTests: 0, numPendingTests: 0, fileResults: [{ ...fr, testFilePath: fp }], errors: [] },
              (pending.get(fp) ?? []).map((e) => ({ ...e, file: fp })),
              projectRoot,
            );
            pending.delete(fp);
            const fileResult: FileRunResult = result.fileResults[0];
            if (ev.typecheck && !received.has(fp)) { typecheckOnly.add(fp); }
            else if (!ev.typecheck) { typecheckOnly.delete(fp); }
            received.add(fp);
            if (!owns(fp)) {
              log.debug(`${batch}: ignoring the result for ${path.basename(fp)} — a newer run of it has started`);
              break;
            }
            applyFileResult(fp, fileResult);
            onFileDone(fp, fileResult.status);
            break;
          }
        }
      } catch (err) {
        log.error(`${batch}: could not apply the ${ev.ev} event for ${fp}`, err);
      }
    };

    // Watchdog: one test running too long is a hang; no file finishing for a
    // long time is worth a line saying what the batch is on.
    let lastReceived = 0;
    let lastProgressAt = Date.now();
    let nextWarnAt = Date.now() + SLOW_BATCH_WARN_MS;
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (hangTimeoutMs > 0 && !timedOut && !stalled && now - lastEventAt > hangTimeoutMs * PLAIN_RUN_HANG_FACTOR) {
        stalled = true;
        log.warn(
          `${batch}: no progress from Vitest for ${Math.round((now - lastEventAt) / 1000)}s with ${filePaths.length - received.size} file(s) unfinished — ` +
          'stopping the batch (probably a hanging test that blocks its worker). Its unfinished files are retried one by one. ' +
          'Change the limit with liveTestRunner.hangTimeoutSeconds.',
        );
        executor.kill();
        return;
      }
      if (hangTimeoutMs > 0 && !timedOut && !stalled) {
        for (const [file, t] of runningTests) {
          if (received.has(file) || now - t.at <= hangTimeoutMs) { continue; }
          timedOut = { file, seconds: Math.round((now - t.at) / 1000), test: t.name };
          log.warn(
            `${batch}: ${path.basename(file)} has run for ${timedOut.seconds}s without finishing` +
            `${t.name ? ` (test "${t.name}")` : ''} — stopping it ` +
            '(probably a hanging test: an infinite loop or a promise that never resolves). ' +
            'The rest of the batch is retried. Change the limit with liveTestRunner.hangTimeoutSeconds.',
          );
          executor.kill();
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
      const busy = [...runningTests.keys()].map((f) => path.basename(f));
      log.warn(
        `${batch}: no file has finished in ${Math.round((now - lastProgressAt) / 1000)}s — ${received.size}/${filePaths.length} done` +
        `${busy.length ? `, running ${busy.join(', ')}` : ''}. Slow tests keep making progress; if this repeats for the same file, a test there is probably hanging.`,
      );
    }, 2_000);

    log.debug(related
      ? `${batch}: running the tests related to ${path.basename(related)}`
      : `${batch}: running ${filePaths.length} file(s) — ${filePaths.map((p) => path.basename(p)).join(', ')}`);
    this._running.add(executor);
    let stderr = '';
    try {
      const result = await executor.runWithReporterPolling(live.command, live.eventsFile, onRecord);
      stderr = result.stderr + '\n' + result.stdout;
    } catch (err) {
      log.error(`${batch}: Vitest run failed`, err);
    } finally {
      clearInterval(watchdog);
      this._running.delete(executor);
      for (const f of [live.eventsFile, live.resultFile]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
    }

    // Coverage of whatever ran (not after Stop — those results are dropped too).
    if (live.coverageFile && this._coverage && generation === this._generation) {
      const scope = this._coverage.projectConfig
        ? await coverageScopeOf(this._coverage.projectConfig, projectRoot)
        : defaultCoverageScope(projectRoot);
      // Only what finished here: not the file the hang limit stopped, not one a newer batch took over, not type-check-only files.
      const measured = new Set([...received].filter((fp) => owns(fp) && fp !== timedOut?.file && !typecheckOnly.has(fp)));
      if (generation === this._generation) { this._applyCoverage(live.coverageFile, live.perTestFileDir, projectRoot, batch, scope, { startedAt, ran: measured, toKey, batchFiles: filePaths, untestedFile }); }
    }
    // Asked but not answered (stopped, crashed, the provider refused): the next batch asks again.
    if (untestedFile && !this._untestedApplied.delete(untestedFile)) { this._untestedCounted.delete(projectRoot); }

    const stopped = generation !== this._generation;
    if (stopped) {
      log.debug(`${batch}: stopped by the user after ${seconds(startedAt)}`);
    } else if (timedOut) {
      log.debug(`${batch}: stopped after ${seconds(startedAt)} — ${path.basename(timedOut.file)} hung`);
      if (owns(timedOut.file)) {
        received.add(timedOut.file); // failed as hung below — never retried
        options.onFileTimedOut?.(timedOut.file, timedOut.seconds);
      }
    } else if (stalled) {
      log.debug(`${batch}: stopped after ${seconds(startedAt)} — no progress`);
    } else if (received.size === 0 && related) {
      log.debug(`${batch}: no test depends on ${path.basename(related)} (${seconds(startedAt)})`);
    } else if (received.size === 0) {
      log.warn(`${batch}: Vitest returned no results for ${filePaths.length} file(s). Vitest said:\n${tail(stderr)}`);
    } else {
      log.debug(`${batch}: done in ${seconds(startedAt)} — ${received.size}/${filePaths.length} file(s) reported`);
    }
    if (trace) {
      const outcome = this._readTrace(trace, { projectRoot, batch, options, toKey, received, typecheckOnly, stopped, cutShort: !!timedOut || stalled });
      if (outcome === 'rerun' && !this._killed && generation === this._generation) {
        // The wrapper itself broke the run: the same batch as configured.
        release();
        return this._run(options, related, true);
      }
    }
    if (!trace && live.perTestFileDir && this._coverage?.perTestFile !== 'always' && received.size === 0 && !related &&
        !stopped && !timedOut && !stalled && !this._killed) {
      // Nothing ran with our coverage provider (no trace wrapper to let Vite load it): the same batch with the project's own provider.
      if (!this._mergedCoverageRoots.has(projectRoot)) {
        this._mergedCoverageRoots.add(projectRoot);
        // Parallel batches of the first round may all get here: one warning.
        log.warn(`${batch}: Vitest ran nothing with the per-test-file coverage provider (the project's Vite settings refuse it without the execution trace) — ` +
          `coverage is merged per batch for ${projectRoot} this session (a deleted test can stay covered until the next Start)`);
      }
      release();
      return this._run(options, related, untraced);
    }
    const missing = stopped ? [] : filePaths.filter((fp) => owns(fp) && !received.has(fp));
    const ran = filePaths.filter((fp) => received.has(fp));
    release();
    return { ran, missing };
  }

  /**
   * After a traced batch: applies the workers' trace files to the store, or
   * turns the trace off for the root (see the class comment).
   * @returns 'rerun' when the batch must run again without the trace
   */
  private _readTrace(
    trace: { base: string; marker: string; deps: string },
    ctx: {
      projectRoot: string; batch: string; options: BatchRunOptions; toKey: (p: string) => string;
      received: Set<string>;
      /** Received only as type-check results: not expected to be traced. */
      typecheckOnly: Set<string>;
      /** Stopped by the user: nothing is applied. */
      stopped: boolean;
      /** Stopped by the hang limit: what finished is applied, nothing is judged. */
      cutShort: boolean;
    },
  ): 'ok' | 'rerun' {
    const files = workerTraceFiles(trace.base);
    const depFiles = workerTraceFiles(trace.deps);
    if (ctx.typecheckOnly.size > 0) { this._typecheckRoots.add(ctx.projectRoot); }
    let marker: { ok?: boolean; reason?: string } | undefined;
    try { marker = JSON.parse(fs.readFileSync(trace.marker, 'utf8')); } catch { marker = undefined; }
    try {
      if (ctx.stopped) { return 'ok'; }
      const vt = this._trace!.trace;
      if (ctx.received.size === 0 && !ctx.cutShort) {
        // Nothing ran. With the wrapper's own report missing or failed, it may be the cause: retry without it.
        if (!marker?.ok) {
          vt.turnOff(ctx.projectRoot, marker?.reason || 'Vitest produced no results with the trace wrapper config');
          return 'rerun';
        }
        return 'ok';
      }
      if (marker && !marker.ok) {
        vt.turnOff(ctx.projectRoot, marker.reason || 'the wrapper config could not add the trace', 'info');
        return 'ok';
      }
      // Whole-file runs: the test files that finished here replace their old entries (cut short: only those with records).
      const finished = ctx.cutShort ? [] : [...ctx.received].filter((fp) => !ctx.typecheckOnly.has(fp));
      const traceStartedAt = Date.now();
      const summary = applyTraceRecords(readTraceLines(files), ctx.options.traceStore, ctx.toKey, finished);
      const graphFiles = applyDependencyFiles(depFiles, ctx.options.traceStore);
      if (graphFiles > 0) { log.debug(`${ctx.batch}: module graph — ${graphFiles} project file(s) and their importers`); }
      if (ctx.cutShort) { return 'ok'; }
      const untraced = [...ctx.received].filter((fp) => !summary.seen.has(fp) && !ctx.typecheckOnly.has(fp));
      if (untraced.length > 0) {
        vt.turnOff(ctx.projectRoot, `${untraced.length} test file(s) ran without the trace setup (e.g. ${path.basename(untraced[0])}) — ` +
          'a Vitest project the trace could not reach');
        return 'ok';
      }
      log.debug(`${ctx.batch}: traced ${summary.tests} test(s) across ${summary.files} file(s) (${files.length} worker file(s), ${Date.now() - traceStartedAt} ms)`);
      return 'ok';
    } catch (err) {
      log.error(`${ctx.batch}: could not read the execution trace`, err);
      return 'ok';
    } finally {
      for (const f of [...files, ...depFiles, trace.marker]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
    }
  }

  /**
   * Vitest's own coverage of the files no test loaded (the wrapper's
   * untested.json), zeroed: what each shows while no test reaches it — counted
   * as the project's provider counts it, not by a source scan.
   * @returns how many files it lists
   */
  private _applyUntested(file: string, projectRoot: string, counts: (fp: string) => boolean): number {
    const store = this._coverage!.store;
    const manifestDir = path.join(this._coverage!.sessionDir, 'vitest-manifests');
    const { files } = measuredFiles(JSON.parse(fs.readFileSync(file, 'utf8')), manifestDir, projectRoot, counts);
    for (const [fp, mf] of files) {
      const zero = zeroCounters(mf.counters);
      store.setMeasuredEntry(fp, { manifestPath: mf.manifestPath, counters: zero, pct: calculate(mf.manifest, zero) });
    }
    return files.size;
  }

  /**
   * Source files created or edited during the session that no test loads:
   * counted by Vitest's own provider (a run that matches no test file, so
   * nothing runs) — a new file shows as `vitest --coverage` would. Files a test
   * loads are measured by that test's rerun. One count-only run per root at a
   * time; saves meanwhile wait for the next.
   */
  async countSources(files: string[], projectRoot: string): Promise<void> {
    if (!this._coverage || this._killed || this._mergedCoverageRoots.has(projectRoot)) { return; }
    const store = this._coverage.store;
    const wanted = files.filter((fp) => fs.existsSync(fp) && store.contributorsOf(fp).length === 0);
    if (wanted.length === 0) { return; }
    const busy = this._counting.get(projectRoot);
    if (busy) {
      busy.next = new Set([...(busy.next ?? []), ...wanted]);
      return busy.running;
    }
    const entry: { running: Promise<void>; next: Set<string> | undefined } = { running: Promise.resolve(), next: undefined };
    this._counting.set(projectRoot, entry);
    entry.running = (async () => {
      try {
        await this._countOnce(projectRoot);
        while (entry.next && this._counting.get(projectRoot) === entry) {
          entry.next = undefined;
          await this._countOnce(projectRoot);
        }
      } finally {
        if (this._counting.get(projectRoot) === entry) { this._counting.delete(projectRoot); }
      }
    })();
    return entry.running;
  }

  private async _countOnce(projectRoot: string): Promise<void> {
    const generation = this._generation;
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const dir = path.join(this._coverage!.sessionDir, 'vitest-coverage', `count-${stamp}`);
    const untestedFile = path.join(dir, 'untested.json');
    try {
      const runner = this._createRunner(() => {}) as VitestRunner;
      runner.setProjectRoot(projectRoot);
      // A file filter no test file matches: Vitest runs nothing (--passWithNoTests) and still asks its provider for coverage.
      const none = path.join(this._coverage!.sessionDir, `ltr-count-only-${stamp}.test.js`);
      const live = await runner.liveCommand([none], { coverageDir: dir, perTestFileProvider: COVERAGE_PROVIDER_PATH, untestedFile });
      const r = await new Executor(() => {}).run({ ...live.command, timeoutMs: 60_000 });
      for (const f of [live.eventsFile, live.resultFile]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
      if (generation !== this._generation) { return; }
      if (!fs.existsSync(untestedFile)) {
        log.debug(`Could not count new / edited files with Vitest's provider (${projectRoot}): ${tail(r.stderr || r.stdout, 3)}`);
        return;
      }
      const scope = this._coverage!.projectConfig ? await coverageScopeOf(this._coverage!.projectConfig, projectRoot) : defaultCoverageScope(projectRoot);
      const n = this._applyUntested(untestedFile, projectRoot, (fp) => scope.counts(fp));
      log.debug(`Counted ${n} source file(s) no test loads with Vitest's provider (${projectRoot})`);
    } catch (err) {
      log.debug(`Could not count new / edited files with Vitest's provider: ${(err as Error).message}`);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
    }
  }

  /**
   * The batch's coverage into the store. With per-test-file coverage (the
   * wrapper provider), each test file that finished replaces its
   * contribution; the merged report then adds only files no test loaded
   * (`coverage.include`: 0%). Without it, the merged report as before.
   */
  private _applyCoverage(
    coverageFile: string,
    perTestFileDir: string | undefined,
    projectRoot: string,
    batch: string,
    scope: CoverageScope,
    run: { startedAt: number; ran: Set<string>; toKey: (p: string) => string; batchFiles: string[]; untestedFile?: string },
  ): void {
    const dir = path.dirname(coverageFile);
    const store = this._coverage!.store;
    const manifestDir = path.join(this._coverage!.sessionDir, 'vitest-manifests');
    const counts = (fp: string) => scope.counts(fp);
    const coverageStartedAt = Date.now();
    try {
      const perFile = perTestFileDir && fs.existsSync(perTestFileDir) ? fs.readdirSync(perTestFileDir).filter((f) => f.endsWith('.json')) : [];
      if (perTestFileDir && perFile.length === 0 && run.ran.size > 0 && fs.existsSync(coverageFile)) {
        log.debug(`${batch}: no per-test-file coverage written — merging the batch's coverage`);
      }
      // No test file ran (a related run nothing depends on): Vitest 4+ still writes the
      // merged report. Nothing to add — only the files it lists, at zero, as below.
      if (perFile.length > 0 || (perTestFileDir && run.ran.size === 0)) {
        // Vitest keys a coverage entry by its test files joined with ","; match the batch's own files (paths may hold commas).
        const byKey = new Map<string, string[]>();
        const known = run.batchFiles.map((fp) => ({ fp, real: fromRunnerPath(fp) }));
        const resolveKey = (doc: { key: string; files?: string[]; base?: string }): string[] => {
          const base = doc.base ?? projectRoot;
          const one = run.toKey(path.resolve(base, doc.key));
          if (run.ran.has(one)) { return [one]; }
          const parts = (doc.files ?? doc.key.split(',').map((p) => path.resolve(base, p))).map((p) => run.toKey(p));
          if (parts.every((p) => run.ran.has(p))) { return parts; }
          return known.filter((k) => doc.key.includes(k.real) || doc.key.includes(path.relative(base, k.real))).map((k) => k.fp);
        };
        const contributions = new Map<string, Map<string, MeasuredFile>>();
        for (const f of perFile) {
          const doc = JSON.parse(fs.readFileSync(path.join(perTestFileDir!, f), 'utf8')) as { key: string; files?: string[]; base?: string; coverage: Record<string, IstanbulFileCoverage> };
          const testFiles = byKey.get(doc.key) ?? resolveKey(doc);
          byKey.set(doc.key, testFiles);
          if (testFiles.length === 0) { continue; }
          // Several test files in one entry (isolate: false): one contributor for all of them.
          const id = testFiles.join('\n');
          const { files } = measuredFiles(doc.coverage, manifestDir, projectRoot, counts);
          const into = contributions.get(id) ?? new Map<string, MeasuredFile>();
          for (const [fp, mf] of files) {
            into.set(fp, combineMeasured(into.get(fp), mf));
          }
          contributions.set(id, into);
        }
        const covered = new Set([...contributions.keys()].flatMap((id) => id.split('\n')));
        // A test file that finished but loaded no source file covers nothing now.
        for (const fp of run.ran) { if (!covered.has(fp)) { contributions.set(fp, new Map()); } }
        let sources = 0;
        for (const [id, files] of contributions) { store.replaceContribution(id, files, run.startedAt); sources += files.size; }
        // Files no test loaded (include): the merged report's zero entries.
        let untested = 0;
        if (fs.existsSync(coverageFile)) {
          const merged = measuredFiles(JSON.parse(fs.readFileSync(coverageFile, 'utf8')), manifestDir, projectRoot, counts).files;
          for (const [fp, mf] of merged) {
            // Every file the report lists, zeroed: what it shows once no test reaches it (shown under its tests' coverage until then).
            const zero = zeroCounters(mf.counters);
            store.setMeasuredEntry(fp, { manifestPath: mf.manifestPath, counters: zero, pct: calculate(mf.manifest, zero) });
            if (store.contributorsOf(fp).length === 0) { untested++; }
          }
        }
        if (run.untestedFile && fs.existsSync(run.untestedFile)) {
          const n = this._applyUntested(run.untestedFile, projectRoot, counts);
          this._untestedApplied.add(run.untestedFile);
          log.debug(`${batch}: ${n} file(s) counted by Vitest's provider as files no test loads`);
        }
        log.debug(`${batch}: coverage — ${contributions.size} test file(s) → ${sources} file measurement(s)${untested ? `, ${untested} untested file(s)` : ''} (${Date.now() - coverageStartedAt} ms)`);
        return;
      }
      if (!fs.existsSync(coverageFile)) {
        log.debug(`${batch}: Vitest wrote no coverage (no source file was loaded, or the run was stopped)`);
        return;
      }
      const coverage = JSON.parse(fs.readFileSync(coverageFile, 'utf8'));
      const { measured, excluded } = applyIstanbulCoverage(coverage, store, manifestDir, projectRoot, counts);
      log.debug(`${batch}: coverage — ${measured} file(s) measured, ${excluded} excluded (${Date.now() - coverageStartedAt} ms)`);
    } catch (err) {
      log.warn(`${batch}: could not read Vitest's coverage (${coverageFile})`, err);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
    }
  }
}

/** The wrapper coverage provider (see vitestCoverageProvider.mjs), as shipped in out/ (esbuild.js), next to the trace setup. */
const COVERAGE_PROVIDER_PATH = path.join(__dirname, 'instrumentation', 'vitest', 'vitestCoverageProvider.mjs');

function seconds(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)}s`;
}
