/**
 * PytestBatchRunner — runs a batch of test files in one pytest process and
 * streams results per file.
 *
 * Our plugin (runner `framework/pytest/ltr_pytest.py`) writes live events:
 * `file-start` (the file shows running only now — pytest runs a batch's
 * files one after another), `test-start` / `test-end` heartbeats, and
 * `file-end` with the file's finished result (per-test output included),
 * applied right away.
 *
 * Hangs: the limit applies to one test (a heartbeat without its end), as for
 * Jest and Vitest — a slow import is never stopped. The hanging file is
 * failed; the batch's other unfinished files come back as missing and
 * SessionManager retries them.
 *
 * Coverage: the plugin measures with the project's coverage.py and settings
 * into a per-batch folder of the session dir, written istanbul-shaped, and
 * mapped into the CoverageStore when the batch ends. Each test runs in its
 * own coverage context; those become trace records (the same as Jest's and
 * Vitest's) in the ExecutionTraceStore: covering tests in the hover, and a
 * saved source file reruns exactly the tests that ran it (by node id). Without the `coverage`
 * package the tests still run; one INFO line per project says why there is
 * no coverage.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  CommandRunner,
  Executor,
  FileRunResult,
  PytestRunner,
  fromRunnerPath,
  pytestExitReason,
  pytestSettings,
  tail,
  pytestIgnoreEnv,
} from '@live-test-runner/runner';
import { BatchRunOptions, IBatchRunner, RelatedRunOptions } from './IBatchRunner';
import { PythonImportGraph, pythonImportRoots } from './pythonImports';
import { runnableKey } from './RunnableFiles';
import { CoverageStore } from '../coverage/CoverageStore';
import { applyIstanbulCoverage, combineMeasured, IstanbulFileCoverage, measuredFiles } from '../coverage/istanbulCoverage';
import { MeasuredFile } from '../coverage/CoverageStore';
import { calculate } from '../coverage/CoverageReport';
import { zeroCounters } from '../coverage/coverageRules';
import { coverageScopeOf } from '../coverage/coverageScope';
import { IProjectConfig } from './IProjectConfig';
import { pythonInterpreters } from '../python/PythonInterpreters';
import { applyTraceRecords, readTraceLines } from './traceRecords';
import { logger } from '../utils/logger';

const log = logger.scope('pytest');

/** No file finished for this long → say what the batch is doing. */
const SLOW_BATCH_WARN_MS = 60_000;

interface PytestEvent {
  ev: string;
  file?: string;
  nodeid?: string;
  name?: string;
  result?: FileRunResult;
  capture?: string;
  reason?: string;
  exit?: number;
  coverage?: boolean;
  coverageError?: string;
}

export class PytestBatchRunner implements IBatchRunner {
  private static _batchSeq = 0;
  private readonly _running = new Set<Executor>();
  /** file → the batch whose result counts for it (the newest run of the file). */
  private readonly _owner = new Map<string, string>();
  private _killed = false;
  private _generation = 0;
  /** Roots already told about (capture off, no coverage) — once each per session. */
  private readonly _told = new Set<string>();

  constructor(
    private readonly _createRunner: (rawLog: (msg: string) => void) => CommandRunner,
    private readonly _coverage?: { store: CoverageStore; sessionDir: string; projectConfig?: IProjectConfig },
  ) {}

  kill(): void {
    this._killed = true;
    this._generation++;
    for (const executor of this._running) { executor.kill(); }
    this._running.clear();
    this._owner.clear();
  }

  reset(): void {
    this._killed = false;
    this._told.clear();
  }

  async runFiles(options: BatchRunOptions): Promise<{ missing: string[] }> {
    if (options.filePaths.length === 0 || this._killed) { return { missing: [] }; }
    // No usable Python: said once (notification + WARN); the files get no result.
    if (!(await this._ready(options.projectRoot))) { return { missing: [] }; }
    const r = await this._run(options);
    return { missing: r.missing };
  }

  /** Import graphs per project root (files re-read when they change). */
  private readonly _graphs = new Map<string, PythonImportGraph>();

  /**
   * The tests of a saved source file when covering tests do not know it yet
   * (before its first coverage run, or no coverage package): every test file
   * that imports it, directly or through project modules, runs whole — in one
   * batch, with coverage, so the covering tests are known from then on.
   */
  async runRelated(options: RelatedRunOptions): Promise<{ ran: string[]; missing: string[] }> {
    if (options.sourceFiles.length === 0 || this._killed) { return { ran: [], missing: [] }; }
    const { projectRoot } = options;
    const graph = this._graph(projectRoot);
    const tests = options.store.getAllFiles().filter((f) => !f.excluded).map((f) => f.filePath);
    const dependents = new Set<string>();
    for (const list of graph.dependentsOf(options.sourceFiles, tests).values()) {
      for (const t of list) { dependents.add(t); }
    }
    if (dependents.size === 0) {
      log.debug(`No test file imports ${options.sourceFiles.map((f) => path.basename(f)).join(', ')}`);
      return { ran: [], missing: [] };
    }
    log.debug(`Import graph: ${dependents.size} test file(s) import ${options.sourceFiles.map((f) => path.basename(f)).join(', ')}`);
    if (!(await this._ready(projectRoot))) { return { ran: [], missing: [] }; }
    return this._run({ ...options, filePaths: [...dependents] });
  }

  testFilesImporting(sourceFile: string, testFiles: string[], projectRoot: string): string[] {
    return this._graph(projectRoot).dependents(sourceFile, testFiles);
  }

  /**
   * Python source files created or edited that no test has run: counted by
   * the project's coverage.py (its settings; nothing is run), so a new file
   * shows as 0% at once and an edited one keeps its totals right.
   */
  async countSources(files: string[], projectRoot: string): Promise<void> {
    const py = files.filter((f) => f.endsWith('.py') && fs.existsSync(f));
    if (!this._coverage || py.length === 0 || !(await this._ready(projectRoot))) { return; }
    const generation = this._generation;
    const runner = this._createRunner(() => {}) as PytestRunner;
    runner.setProjectRoot(projectRoot);
    const out = path.join(this._coverage.sessionDir, `ltr-pytest-count-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    try {
      const r = await new Executor(() => {}).run({ ...runner.countFilesCommand(py, out), timeoutMs: 30_000 });
      if (generation !== this._generation || !fs.existsSync(out)) {
        if (!fs.existsSync(out)) { log.debug(`Could not count ${py.map((f) => path.basename(f)).join(', ')} for coverage: ${tail(r.stderr || r.stdout, 3)}`); }
        return;
      }
      const scope = await coverageScopeOf(this._coverage.projectConfig ?? { coverageScope: async () => undefined }, projectRoot);
      const { files: counted } = measuredFiles(respelled(projectRoot, JSON.parse(fs.readFileSync(out, 'utf8'))), path.join(this._coverage.sessionDir, 'pytest-manifests'), projectRoot, (fp) => scope.counts(fp));
      for (const [fp, mf] of counted) {
        this._coverage.store.setMeasuredEntry(fp, { manifestPath: mf.manifestPath, counters: mf.counters, pct: calculate(mf.manifest, mf.counters) });
      }
      log.debug(`Counted ${counted.size} Python source file(s) for coverage (no test runs them yet)`);
    } catch (err) {
      log.debug(`Could not count ${py.map((f) => path.basename(f)).join(', ')} for coverage: ${(err as Error).message}`);
    } finally {
      try { fs.rmSync(out, { force: true }); } catch { /* gone */ }
    }
  }

  private async _ready(projectRoot: string): Promise<boolean> {
    try {
      await pythonInterpreters().ensure(projectRoot);
      return !this._killed;
    } catch (err) {
      log.debug(`No usable Python for ${projectRoot}: ${(err as Error).message}`);
      return false;
    }
  }

  private async _run(options: BatchRunOptions): Promise<{ ran: string[]; missing: string[] }> {
    const { projectRoot, applyFileResult, onFileDone } = options;
    const filePaths = [...options.filePaths];
    const batch = `p${++PytestBatchRunner._batchSeq}`;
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
    const release = () => { for (const fp of filePaths) { if (owns(fp)) { this._owner.delete(fp); } } };

    // Python reports real paths (macOS /private/var, resolved symlinks) — map them back to the caller's keys.
    const keyByNorm = new Map(filePaths.map((fp) => [runnableKey(fp), fp]));
    const toKey = (p: string) => keyByNorm.get(runnableKey(p))
      ?? options.store.findFileKey(fromRunnerPath(p))
      ?? path.normalize(fromRunnerPath(p));

    const runner = this._createRunner(rawLog) as PytestRunner;
    let live: Awaited<ReturnType<PytestRunner['liveCommand']>>;
    const coverageDir = this._coverage ? path.join(this._coverage.sessionDir, 'pytest-coverage', batch) : undefined;
    try {
      runner.setProjectRoot(projectRoot);
      live = await runner.liveCommand(filePaths, { coverageDir, ignoreEnv: pytestIgnoreEnv(projectRoot, options.ignored ?? []) });
    } catch (err) {
      log.error(`${batch}: could not build the pytest command for ${projectRoot}`, err);
      release();
      return { ran: [], missing: [] };
    }

    const received = new Set<string>();
    const runningTests = new Map<string, { name?: string; at: number }>();
    let timedOut: { file: string; seconds: number; test?: string } | undefined;
    let exitStatus: number | undefined;
    const executor = new Executor(rawLog);

    const onRecord = (raw: unknown) => {
      if (generation !== this._generation) { return; } // stopped: a dying pytest's events are dropped
      const ev = raw as PytestEvent;
      if (!ev || typeof ev.ev !== 'string') { return; }
      try {
        switch (ev.ev) {
          case 'config':
            this._onConfig(projectRoot, ev);
            return;
          case 'coverage-off':
            this._tellOnce(projectRoot, 'coverage', `No coverage for ${path.basename(projectRoot)}: ${ev.reason ?? 'coverage.py is not available'} (tests still run).`);
            return;
          case 'session-end':
            exitStatus = ev.exit;
            return;
        }
        if (!ev.file) { return; }
        const fp = toKey(ev.file);
        switch (ev.ev) {
          case 'file-start':
            if (owns(fp)) { options.onFileStart?.(fp); }
            break;
          case 'test-start':
            runningTests.set(fp, { name: ev.name, at: Date.now() });
            break;
          case 'test-end':
            runningTests.delete(fp);
            break;
          case 'file-end': {
            runningTests.delete(fp);
            if (!ev.result) { break; }
            received.add(fp);
            if (!owns(fp)) {
              // pytest reports files of a test it was not asked for only in odd setups (a test file imported by another).
              if (!keyByNorm.has(runnableKey(ev.file))) { log.debug(`${batch}: ignoring a result for ${path.basename(fp)} — not part of this batch`); }
              break;
            }
            const fileResult: FileRunResult = { ...ev.result, testFilePath: fp };
            applyFileResult(fp, fileResult);
            onFileDone(fp, fileResult.status);
            break;
          }
        }
      } catch (err) {
        log.error(`${batch}: could not apply the ${ev.ev} event`, err);
      }
    };

    let lastReceived = 0;
    let lastProgressAt = Date.now();
    let nextWarnAt = Date.now() + SLOW_BATCH_WARN_MS;
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (hangTimeoutMs > 0 && !timedOut) {
        for (const [file, t] of runningTests) {
          if (now - t.at <= hangTimeoutMs) { continue; }
          timedOut = { file, seconds: Math.round((now - t.at) / 1000), test: t.name };
          log.warn(
            `${batch}: ${path.basename(file)} has run for ${timedOut.seconds}s without finishing` +
            `${t.name ? ` (test "${t.name}")` : ''} — stopping it ` +
            '(probably a hanging test: an infinite loop, a blocking call or a deadlock). ' +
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
      const busy = [...runningTests.entries()].map(([f, t]) => `${path.basename(f)}${t.name ? ` (${t.name})` : ''}`);
      log.warn(
        `${batch}: no file has finished in ${Math.round((now - lastProgressAt) / 1000)}s — ${received.size}/${filePaths.length} done` +
        `${busy.length ? `, running ${busy.join(', ')}` : ''}. Slow tests keep making progress; if this repeats for the same test, it probably hangs.`,
      );
    }, 2_000);

    log.debug(`${batch}: running ${filePaths.length} file(s) — ${filePaths.map((p) => path.basename(p)).join(', ')}`);
    this._running.add(executor);
    let output = '';
    try {
      const result = await executor.runWithReporterPolling(live.command, live.eventsFile, onRecord);
      output = `${result.stderr}\n${result.stdout}`;
    } catch (err) {
      log.error(`${batch}: pytest run failed`, err);
    } finally {
      clearInterval(watchdog);
      this._running.delete(executor);
      for (const f of [live.eventsFile, live.resultFile]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
    }

    if (live.coverageFile && this._coverage && generation === this._generation) {
      // Only what finished here: not the file the hang limit stopped, not one a newer batch took over.
      const measured = new Set([...received].filter((fp) => owns(fp) && fp !== timedOut?.file));
      // Covering tests first (the coverage folder is removed with the coverage).
      const traceFile = path.join(path.dirname(live.coverageFile), 'trace.jsonl');
      if (fs.existsSync(traceFile)) {
        try {
          const traceStartedAt = Date.now();
          const lines = readTraceLines([traceFile]).map((l) => respellTrace(l, projectRoot));
          const summary = applyTraceRecords(lines, options.traceStore, toKey, measured);
          log.debug(`${batch}: covering tests — ${summary.tests} test(s) across ${summary.files} file(s) (${Date.now() - traceStartedAt} ms)`);
        } catch (err) {
          log.warn(`${batch}: could not read the covering tests`, err);
        }
      }
      await this._applyCoverage(live.coverageFile, projectRoot, batch, { startedAt, ran: measured, toKey });
    } else if (coverageDir) {
      try { fs.rmSync(coverageDir, { recursive: true, force: true }); } catch { /* gone */ }
    }

    const stopped = generation !== this._generation;
    if (stopped) {
      log.debug(`${batch}: stopped by the user after ${seconds(startedAt)}`);
    } else if (timedOut) {
      log.debug(`${batch}: stopped after ${seconds(startedAt)} — ${path.basename(timedOut.file)} hung`);
      if (owns(timedOut.file)) {
        received.add(timedOut.file);
        options.onFileTimedOut?.(timedOut.file, timedOut.seconds);
      }
    } else if (received.size === 0) {
      const reason = pytestExitReason(exitStatus);
      log.warn(`${batch}: pytest returned no results for ${filePaths.length} file(s)${reason ? ` — ${reason}` : ''}. pytest said:\n${tail(output)}`);
    } else {
      const reason = pytestExitReason(exitStatus);
      if (reason) { log.warn(`${batch}: ${reason}. pytest said:\n${tail(output, 15)}`); }
      log.debug(`${batch}: done in ${seconds(startedAt)} — ${received.size}/${filePaths.length} file(s) reported`);
    }
    const missing = stopped ? [] : filePaths.filter((fp) => owns(fp) && !received.has(fp));
    const ran = filePaths.filter((fp) => received.has(fp));
    release();
    return { ran, missing };
  }

  private _onConfig(projectRoot: string, ev: PytestEvent): void {
    if (ev.capture === 'no') {
      this._tellOnce(projectRoot, 'capture', `pytest output capturing is off for ${path.basename(projectRoot)} (-s / --capture=no in addopts or liveTestRunner.pytestArgs) — test output appears in the Test Output channel only, not per test.`, 'warn');
    }
  }

  private _tellOnce(projectRoot: string, what: string, message: string, level: 'info' | 'warn' = 'info'): void {
    const key = `${what}\0${projectRoot}`;
    if (this._told.has(key)) { return; }
    this._told.add(key);
    log[level](message);
  }

  private _graph(projectRoot: string): PythonImportGraph {
    let graph = this._graphs.get(projectRoot);
    if (!graph) {
      graph = new PythonImportGraph(pythonImportRoots(projectRoot, pytestSettings(projectRoot).pythonpath));
      this._graphs.set(projectRoot, graph);
    }
    return graph;
  }

  /**
   * The batch's coverage into the store. With per-test-file coverage (the
   * plugin's per-test contexts), each test file that finished replaces its
   * contribution: its tests' lines, plus the import-time lines of every
   * module it imports (module-level code runs once per process, so it is
   * credited to each test file that imports the module — by the import
   * graph; a module the graph cannot place counts for every file of the
   * batch). Without it (no per-test contexts), the merged report as before.
   */
  private async _applyCoverage(
    coverageFile: string,
    projectRoot: string,
    batch: string,
    run: { startedAt: number; ran: Set<string>; toKey: (p: string) => string },
  ): Promise<void> {
    const dir = path.dirname(coverageFile);
    const store = this._coverage!.store;
    const manifestDir = path.join(this._coverage!.sessionDir, 'pytest-manifests');
    const respell = (raw: Record<string, { path?: string }>) => respelled(projectRoot, raw);
    const coverageStartedAt = Date.now();
    try {
      if (!fs.existsSync(coverageFile)) {
        log.debug(`${batch}: no coverage written (nothing measured, or the run was stopped)`);
        return;
      }
      const scope = await coverageScopeOf(this._coverage!.projectConfig ?? { coverageScope: async () => undefined }, projectRoot);
      const counts = (fp: string) => scope.counts(fp);
      const perFileJson = path.join(dir, 'coverage-per-test-file.json');
      if (fs.existsSync(perFileJson)) {
        const doc = JSON.parse(fs.readFileSync(perFileJson, 'utf8')) as {
          maps?: Record<string, object>;
          tests: Record<string, Record<string, { path?: string }>>;
          imports: Record<string, { path?: string }>;
        };
        // Each file's maps come once (`maps`), counters per test file: put them back together (one maps object per file).
        const full = (cov: Record<string, { path?: string }>): Record<string, { path?: string }> => doc.maps
          ? Object.fromEntries(Object.entries(cov).map(([p, c]) => [p, { path: p, ...doc.maps![p], ...c }]))
          : cov;
        const contributions = new Map<string, Map<string, MeasuredFile>>();
        for (const fp of run.ran) { contributions.set(fp, new Map()); }
        const add = (testFile: string, files: Map<string, MeasuredFile>) => {
          const into = contributions.get(testFile);
          if (!into) { return; }
          for (const [fp, mf] of files) {
            into.set(fp, combineMeasured(into.get(fp), mf));
          }
        };
        for (const [testFile, cov] of Object.entries(doc.tests ?? {})) {
          add(run.toKey(toProjectSpelling(projectRoot, testFile)), measuredFiles(respell(full(cov)), manifestDir, projectRoot, counts).files);
        }
        const ran = [...run.ran];
        const imported = measuredFiles(respell(full(doc.imports ?? {})), manifestDir, projectRoot, counts).files;
        const importersOf = this._graph(projectRoot).dependentsOf([...imported.keys()], ran);
        for (const [fp, mf] of imported) {
          const importers = importersOf.get(path.normalize(fp)) ?? [];
          for (const t of importers.length > 0 ? importers : ran) { add(t, new Map([[fp, mf]])); }
        }
        let sources = 0;
        for (const [id, files] of contributions) { store.replaceContribution(id, files, run.startedAt); sources += files.size; }
        // Files no test loaded (coverage.py's `source`): the merged report's zero entries.
        let untested = 0;
        for (const [fp, mf] of measuredFiles(respell(JSON.parse(fs.readFileSync(coverageFile, 'utf8'))), manifestDir, projectRoot, counts).files) {
          // Every file the report lists, zeroed: what it shows once no test reaches it (shown under its tests' coverage until then).
          const zero = zeroCounters(mf.counters);
          store.setMeasuredEntry(fp, { manifestPath: mf.manifestPath, counters: zero, pct: calculate(mf.manifest, zero) });
          if (store.contributorsOf(fp).length === 0) { untested++; }
        }
        log.debug(`${batch}: coverage — ${contributions.size} test file(s) → ${sources} file measurement(s)${untested ? `, ${untested} untested file(s)` : ''} (${Date.now() - coverageStartedAt} ms)`);
        return;
      }
      const { measured, excluded } = applyIstanbulCoverage(
        respell(JSON.parse(fs.readFileSync(coverageFile, 'utf8'))), store, manifestDir, projectRoot, counts,
      );
      log.debug(`${batch}: coverage — ${measured} file(s) measured, ${excluded} excluded (${Date.now() - coverageStartedAt} ms)`);
    } catch (err) {
      log.warn(`${batch}: could not read the coverage (${coverageFile})`, err);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
    }
  }
}

/** An istanbul map from Python with its paths in the project root's own spelling (see toProjectSpelling). */
function respelled(projectRoot: string, raw: Record<string, { path?: string }>): Record<string, IstanbulFileCoverage> {
  const out: Record<string, IstanbulFileCoverage> = {};
  for (const [key, fc] of Object.entries(raw)) {
    const file = toProjectSpelling(projectRoot, fc.path || key);
    out[file] = { ...(fc as IstanbulFileCoverage), path: file };
  }
  return out;
}

/**
 * A path Python reported, in the project root's own spelling. coverage.py
 * canonicalises file names — on Windows lower-cased (`c:\\users\\runner~1\\…`)
 * and sometimes with long names where the editor has 8.3 ones — so a path
 * under the root (compared case-insensitively on Windows, also through the
 * real path) is rebuilt as root + its own relative part. Others pass through
 * fromRunnerPath unchanged.
 */
export function toProjectSpelling(projectRoot: string, p: string, win = process.platform === 'win32'): string {
  // The same paths come back for every test file of a batch (Windows: a folder walk each).
  const key = `${win ? 1 : 0}\0${projectRoot}\0${p}`;
  const known = _spellings.get(key);
  if (known !== undefined) { return known; }
  if (_spellings.size > 50_000) { _spellings.clear(); }
  const spelled = spell(projectRoot, p, win);
  _spellings.set(key, spelled);
  return spelled;
}

const _spellings = new Map<string, string>();

/** `s` without trailing `ch` characters (a loop, not a regex: paths come from the test process). */
function trimEnd(s: string, ch: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ch) { end--; }
  return s.slice(0, end);
}

function spell(projectRoot: string, p: string, win: boolean): string {
  const cmp = (x: string) => (win ? trimEnd(x.replace(/\//g, '\\'), '\\').toLowerCase() : trimEnd(x, '/'));
  const sep = win ? '\\' : '/';
  const under = (file: string, root: string) => {
    const f = cmp(file);
    const r = cmp(root);
    return f.startsWith(r + sep) ? file.slice(root.replace(/[\\/]+$/, '').length + 1) : undefined;
  };
  const real = (x: string) => { try { return fs.realpathSync.native(x); } catch { return x; } };
  const mapped = fromRunnerPath(p);
  const rel = under(mapped, projectRoot) ?? under(p, projectRoot) ?? under(real(p), real(projectRoot));
  if (rel === undefined) { return mapped; }
  // The relative part in the editor's case: walk it from the root (Windows paths are case-insensitive).
  return path.join(projectRoot, win ? caseOnDisk(projectRoot, rel) : rel);
}

/** `rel` (any case) under `root` with each segment spelled as it is on disk; unknown segments kept. */
function caseOnDisk(root: string, rel: string): string {
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let dir = root;
  const out: string[] = [];
  for (const part of parts) {
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { /* not a folder */ }
    const hit = names.find((n) => n.toLowerCase() === part.toLowerCase()) ?? part;
    out.push(hit);
    dir = path.join(dir, hit);
  }
  return out.join(path.sep);
}

/** One trace record line with its paths in the project's spelling (see toProjectSpelling). */
function respellTrace(line: string, projectRoot: string): string {
  try {
    const rec = JSON.parse(line) as { tf?: string; fh?: Record<string, number[]> };
    if (rec.tf) { rec.tf = toProjectSpelling(projectRoot, rec.tf); }
    if (rec.fh) { rec.fh = Object.fromEntries(Object.entries(rec.fh).map(([f, ls]) => [toProjectSpelling(projectRoot, f), ls])); }
    return JSON.stringify(rec);
  } catch {
    return line;
  }
}

function seconds(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)}s`;
}
