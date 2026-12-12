/**
 * `go test -json` (test2json) → the runner's result shapes.
 *
 * Events (one JSON object per stdout line): `start` (a package's test
 * binary starts), `run` / `pause` / `cont` (a test), `output`, and `pass` /
 * `fail` / `skip` for a test (with `Test`) or a whole package (without).
 * Go ≥ 1.24 marks output lines with `OutputType` (`frame` for `=== RUN` /
 * `--- PASS` lines, `error` / `error-continue` for `t.Error` text) and
 * reports build failures as `build-output` / `build-fail` keyed by
 * `ImportPath` (`pkg [pkg.test]`), the package's `fail` then naming it in
 * `FailedBuild`.
 *
 * What Go does not say and is derived here:
 *  - the tree: a test's parent is the longest `/`-prefix of its name that
 *    also ran (a `t.Run("a/b")` level holds a slash);
 *  - tests that never finished: a panic or a `-timeout` ends the package's
 *    binary — the test that was running gets no event (it is failed with the
 *    package's last output), later tests get none at all;
 *  - files: Go reports packages; {@link toFileResults} places each test in
 *    the `_test.go` file that declares its top-level function.
 */
import { ConsoleEntry, FileRunResult, TestCaseRunResult } from '../../types';
import { createLogger, LogLevel } from '../../utils/logger';

const hookLog = createLogger('Go');
/** Our trace hook's own log lines (`[LTR:debug] …`): Go merges the test binary's stderr into the stream. */
const LTR_LINE_RE = /^\[LTR:(trace|debug|info|warn|error)\] ?(.*)$/;

export interface GoEvent {
  Time?: string;
  Action: string;
  Package?: string;
  ImportPath?: string;
  Test?: string;
  Output?: string;
  OutputType?: string;
  Elapsed?: number;
  FailedBuild?: string;
}

export type GoTestStatus = 'passed' | 'failed' | 'skipped';

export interface GoTestOutcome {
  /** Go's full name (`TestA/sub`). */
  name: string;
  status: GoTestStatus | 'running';
  /** Seconds (Go's `Elapsed`). */
  elapsed?: number;
  /** Output lines (frames left out), without their trailing newline. */
  output: string[];
  /** `t.Error` / `t.Fatal` text and panics (Go ≥ 1.24 marks them; older: everything of a failed test). */
  errors: string[];
  /** Order of the `run` event. */
  seq: number;
  /** Order of the result event (Go finishes a parent after its subtests); undefined while running. */
  endSeq?: number;
}

export interface GoPackageResult {
  importPath: string;
  status: GoTestStatus | 'running';
  elapsed?: number;
  tests: Map<string, GoTestOutcome>;
  /** Package-level output (TestMain, init, `ok`/`FAIL` lines left out). */
  output: string[];
  /** Compiler errors when the test binary did not build. */
  buildErrors: string[];
  /** Why tests that never reported are failed (a panic, a timeout), if the binary died. */
  crash?: string;
}

/** Stack lines of our trace hook (go test -overlay): not the user's code, left out of what they read. */
const HOOK_FRAME_RE = /\.ltr(Wrap|Start|End|Emit)(\.func\d+)?\(|zz_ltr_trace_hook_test\.go:\d+/;
const FRAME_RE = /^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (PASS|FAIL|SKIP|BENCH):)\s/;
const SUMMARY_RE = /^(ok|FAIL|PASS|\?)(\s|$)/;
const COVERAGE_LINE_RE = /^\s*coverage: [\d.]+% of statements/;

/** Reads `go test -json` lines as they arrive; finished packages are reported through `onPackage`. */
export class GoTestStream {
  private readonly _packages = new Map<string, GoPackageResult>();
  /** Build output by import path (`pkg [pkg.test]` → `pkg`). */
  private readonly _build = new Map<string, string[]>();
  private _seq = 0;
  /** Non-JSON stdout lines (Go's own errors before any package ran). */
  readonly stray: string[] = [];

  constructor(
    private readonly _on: {
      onPackage?: (pkg: GoPackageResult) => void;
      onPackageStart?: (importPath: string) => void;
      onTestStart?: (importPath: string, name: string) => void;
      onTestEnd?: (importPath: string, outcome: GoTestOutcome) => void;
    } = {},
  ) {}

  /** One stdout line. */
  line(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) { return; }
    if (!trimmed.startsWith('{')) { this.stray.push(text); return; }
    let ev: GoEvent;
    try { ev = JSON.parse(trimmed) as GoEvent; } catch { this.stray.push(text); return; }
    this.event(ev);
  }

  event(ev: GoEvent): void {
    if (ev.Action === 'build-output' || ev.Action === 'build-fail') {
      const key = buildKey(ev.ImportPath ?? '');
      if (ev.Action === 'build-output' && ev.Output) {
        const list = this._build.get(key) ?? [];
        const line = ev.Output.replace(/\n$/, '');
        if (!/^# /.test(line)) { list.push(line); }
        this._build.set(key, list);
      }
      return;
    }
    if (ev.Action === 'output' && ev.Output) {
      const m = LTR_LINE_RE.exec(ev.Output.replace(/\n$/, ''));
      if (m) { hookLog[m[1] as LogLevel](`${ev.Package ?? ''}: ${m[2]}`); return; }
    }
    const importPath = ev.Package;
    if (!importPath) { return; }
    const pkg = this._pkg(importPath);
    if (ev.Action === 'start') { this._on.onPackageStart?.(importPath); return; }
    if (!ev.Test) {
      this._packageEvent(pkg, ev);
      return;
    }
    let t = pkg.tests.get(ev.Test);
    if (!t) {
      t = { name: ev.Test, status: 'running', output: [], errors: [], seq: this._seq++ };
      pkg.tests.set(ev.Test, t);
    }
    switch (ev.Action) {
      case 'run':
        this._on.onTestStart?.(importPath, ev.Test);
        return;
      case 'cont':
        this._on.onTestStart?.(importPath, ev.Test);
        return;
      case 'pause':
        // Waiting for its turn (t.Parallel): not running for the hang limit.
        this._on.onTestEnd?.(importPath, t);
        return;
      case 'output': {
        const raw = (ev.Output ?? '').replace(/\n$/, '');
        if (ev.OutputType === 'frame' || (ev.OutputType === undefined && FRAME_RE.test(raw))) { return; }
        if (HOOK_FRAME_RE.test(raw)) { return; }
        t.output.push(raw);
        if (ev.OutputType === 'error' || ev.OutputType === 'error-continue') { t.errors.push(raw); }
        return;
      }
      case 'pass':
      case 'fail':
      case 'skip':
        t.status = ev.Action === 'pass' ? 'passed' : ev.Action === 'fail' ? 'failed' : 'skipped';
        t.elapsed = ev.Elapsed;
        t.endSeq = this._seq++;
        this._on.onTestEnd?.(importPath, t);
        return;
    }
  }

  private _packageEvent(pkg: GoPackageResult, ev: GoEvent): void {
    if (ev.Action === 'output') {
      const raw = (ev.Output ?? '').replace(/\n$/, '');
      if (ev.OutputType === 'frame' || SUMMARY_RE.test(raw) || COVERAGE_LINE_RE.test(raw) || /^\s+\S+\s+coverage: /.test(raw)) { return; }
      // A panic or timeout printed after the running test's own frame belongs to that test.
      const running = [...pkg.tests.values()].filter((t) => t.status === 'running');
      if (running.length === 1 && (/^panic: /.test(raw) || running[0].output.some((l) => /^panic: /.test(l)))) {
        running[0].output.push(raw);
        running[0].errors.push(raw);
        return;
      }
      pkg.output.push(raw);
      return;
    }
    if (ev.Action === 'pass' || ev.Action === 'fail' || ev.Action === 'skip') {
      pkg.status = ev.Action === 'pass' ? 'passed' : ev.Action === 'fail' ? 'failed' : 'skipped';
      pkg.elapsed = ev.Elapsed;
      if (ev.FailedBuild || this._build.has(pkg.importPath)) {
        pkg.buildErrors = this._build.get(buildKey(ev.FailedBuild ?? pkg.importPath)) ?? this._build.get(pkg.importPath) ?? [];
      }
      if (ev.Action === 'fail') { this._finishCrashed(pkg); }
      this._on.onPackage?.(pkg);
      this._packages.delete(pkg.importPath);
    }
  }

  /** Tests still running when the package failed: the binary died (panic, timeout). */
  private _finishCrashed(pkg: GoPackageResult): void {
    const running = [...pkg.tests.values()].filter((t) => t.status === 'running');
    if (running.length === 0) {
      // A test that panicked reported its failure, then the binary exited: later tests never ran.
      const panicked = [...pkg.tests.values()].find((t) => t.status === 'failed' && t.output.some((l) => /^panic: /.test(l)));
      if (panicked) {
        const line = panicked.output.find((l) => /^panic: /.test(l))!;
        pkg.crash = `the test binary crashed in ${panicked.name} (${line.replace(/ \[recovered.*\]$/, '')})`;
      }
      return;
    }
    const text = [...running.flatMap((t) => t.output), ...pkg.output];
    const timeout = text.find((l) => /^panic: test timed out after /.test(l));
    const panic = text.find((l) => /^panic: /.test(l));
    pkg.crash = timeout
      ? `${timeout.replace(/^panic: /, '')} — the test binary was stopped (go test -timeout)`
      : panic
        ? `the test binary crashed: ${panic}`
        : 'the test binary exited before this test finished';
    for (const t of running) {
      t.status = 'failed';
      if (t.errors.length === 0) { t.errors.push(...(t.output.length > 0 ? t.output : [pkg.crash])); }
    }
  }

  /** The process ended: packages that never reported (it was stopped or crashed). */
  finish(): GoPackageResult[] {
    const left = [...this._packages.values()];
    this._packages.clear();
    return left;
  }

  /** Build errors of a package that never started (not in `_packages`). */
  buildErrorsOf(importPath: string): string[] | undefined {
    return this._build.get(importPath);
  }

  private _pkg(importPath: string): GoPackageResult {
    let pkg = this._packages.get(importPath);
    if (!pkg) {
      pkg = { importPath, status: 'running', tests: new Map(), output: [], buildErrors: [] };
      this._packages.set(importPath, pkg);
    }
    return pkg;
  }
}

/** `pkg [pkg.test]` → `pkg`. */
function buildKey(importPath: string): string {
  const i = importPath.indexOf(' [');
  return i < 0 ? importPath : importPath.slice(0, i);
}

/** How Go's names relate: each test's ancestors and own title. */
export function goTreeOf(names: Iterable<string>): Map<string, { ancestors: string[]; title: string }> {
  const set = new Set(names);
  const out = new Map<string, { ancestors: string[]; title: string }>();
  const resolve = (name: string): { ancestors: string[]; title: string } => {
    const known = out.get(name);
    if (known) { return known; }
    let parent: string | undefined;
    for (let i = name.lastIndexOf('/'); i > 0; i = name.lastIndexOf('/', i - 1)) {
      const prefix = name.slice(0, i);
      if (set.has(prefix)) { parent = prefix; break; }
    }
    let r: { ancestors: string[]; title: string };
    if (!parent) {
      // No parent ran (a pattern-selected subtest whose parent is reported anyway — or Go's own odd case): top level by the first slash.
      const slash = name.indexOf('/');
      r = slash > 0 && !set.has(name.slice(0, slash))
        ? { ancestors: [name.slice(0, slash)], title: name.slice(slash + 1) }
        : { ancestors: [], title: name };
    } else {
      const p = resolve(parent);
      r = { ancestors: [...p.ancestors, p.title], title: name.slice(parent.length + 1) };
    }
    out.set(name, r);
    return r;
  };
  for (const n of set) { resolve(n); }
  return out;
}

/** Where a top-level test is declared; undefined when not known (the package's first file gets it). */
export type GoTestLocator = (topLevelName: string) => { file: string; line?: number } | undefined;

/**
 * One package's result as per-file results. `files` are the package's test
 * files that were asked for (others' tests are dropped: a pattern can select
 * a test of the same name elsewhere). Tests the locator cannot place go to
 * the first asked file. Package output and build errors go to every file.
 */
export function toFileResults(
  pkg: GoPackageResult,
  files: string[],
  locate: GoTestLocator,
  lineOf?: (file: string, name: string) => number | undefined,
  /** Top-level tests each file declares: after a crash, the ones without a result are failed with the reason. */
  declared?: (file: string) => { name: string; line: number }[],
): FileRunResult[] {
  if (files.length === 0) { return []; }
  const tree = goTreeOf(pkg.tests.keys());
  const byFile = new Map<string, { cases: TestCaseRunResult[]; console: ConsoleEntry[] }>();
  for (const f of files) { byFile.set(f, { cases: [], console: [] }); }
  const asked = new Set(files);
  const outcomes = [...pkg.tests.values()].sort((a, b) => order(a, b));
  /** Names that have subtests (every proper `/`-prefix of a name that ran). */
  const parents = new Set<string>();
  for (const o of outcomes) {
    for (let i = o.name.indexOf('/'); i > 0; i = o.name.indexOf('/', i + 1)) { parents.add(o.name.slice(0, i)); }
  }
  for (const t of outcomes) {
    const top = t.name.split('/')[0];
    const where = locate(top);
    const file = where && asked.has(where.file) ? where.file : where ? undefined : files[0];
    if (!file) { continue; }
    const { ancestors, title } = tree.get(t.name) ?? { ancestors: [], title: t.name };
    const fullName = [...ancestors, title].join(' ');
    const line = ancestors.length === 0 ? where?.line : lineOf?.(file, fullName);
    const status: TestCaseRunResult['status'] = t.status === 'running' ? 'failed' : t.status;
    const failure = status === 'failed'
      ? (t.errors.length > 0 ? t.errors : t.output).map(dedent).join('\n').trim()
      : '';
    const entry = byFile.get(file)!;
    const isSuite = parents.has(t.name);
    entry.cases.push({
      ancestorTitles: ancestors,
      title,
      fullName,
      status,
      ...(isSuite ? { isSuite: true } : {}),
      duration: t.elapsed !== undefined ? Math.round(t.elapsed * 1000) : undefined,
      failureMessages: failure ? [failure] : [],
      ...(line ? { location: { line, column: 1 } } : {}),
    });
    for (const o of t.output) {
      entry.console.push({ message: dedent(o), type: t.errors.includes(o) ? 'error' : 'log', origin: '', scope: 'test', scopeName: fullName });
    }
  }
  if (pkg.crash && declared) {
    const reported = new Set([...pkg.tests.keys()].map((n) => n.split('/')[0]));
    for (const [file, entry] of byFile) {
      for (const d of declared(file)) {
        if (reported.has(d.name)) { continue; }
        entry.cases.push({ ancestorTitles: [], title: d.name, fullName: d.name, status: 'failed', failureMessages: [`Did not run: ${pkg.crash} before it.`], location: { line: d.line, column: 1 } });
      }
    }
  }
  const buildFailure = pkg.buildErrors.length > 0 ? `The package did not build:\n${pkg.buildErrors.join('\n')}` : undefined;
  const crash = pkg.crash;
  const out: FileRunResult[] = [];
  for (const [file, { cases, console }] of byFile) {
    const pkgOutput: ConsoleEntry[] = pkg.output.map((o) => ({ message: o, type: 'log', origin: '', scope: 'file' }));
    const failed = pkg.status === 'failed' || cases.some((c) => c.status === 'failed');
    const failureMessage = buildFailure
      ?? (failed && !cases.some((c) => c.status === 'failed')
        ? (crash ? `No test of this file ran: ${crash}.` : (pkg.output.length > 0 ? `The package failed outside its tests:\n${pkg.output.join('\n')}` : 'The package failed outside its tests (TestMain or init).'))
        : undefined);
    out.push({
      testFilePath: file,
      status: failed ? 'failed' : 'passed',
      testCases: cases,
      consoleOutput: [...pkgOutput, ...console],
      ...(failureMessage ? { failureMessage } : {}),
      duration: cases.reduce((s, c) => s + (c.ancestorTitles.length === 0 ? (c.duration ?? 0) : 0), 0) || undefined,
    });
  }
  return out;
}

/** Go's own finishing order (a parent after its subtests); tests that never finished last, deepest first. */
function order(a: GoTestOutcome, b: GoTestOutcome): number {
  const ea = a.endSeq ?? Number.MAX_SAFE_INTEGER - a.name.split('/').length;
  const eb = b.endSeq ?? Number.MAX_SAFE_INTEGER - b.name.split('/').length;
  return ea - eb || a.seq - b.seq;
}

/** `    calc_test.go:10: msg` → `calc_test.go:10: msg` (Go indents t.Log lines by 4 per level; continuation lines keep theirs). */
function dedent(line: string): string {
  return line.replace(/^\s+(?=[^\s:]+\.go:\d+: )/, '');
}
