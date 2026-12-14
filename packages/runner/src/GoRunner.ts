import * as fs from 'fs';
import * as path from 'path';
import { CommandRunner, RunRequest, TestFileList } from './CommandRunner';
import { ExecutionResult, ExecutorCommand, tail } from './execution/Executor';
import { FrameworkAdapter } from './framework/adapters/FrameworkAdapter';
import { FrameworkRegistry } from './framework/FrameworkRegistry';
import { goFor, goSettingsFor, goSupportsTrace, GoInfo } from './framework/go/goToolchain';
import { buildTagsOf, GoModulePackages, GoPackage, listGoPackages, testFilesOf } from './framework/go/goPackages';
import { GoPackageResult, GoTestStream, toFileResults } from './framework/go/goTestJson';
import { scanGoTestFile, GoSubtest, GoTestFileInfo } from './framework/go/goTestFiles';
import { goRunPattern, goSkipPattern, goLevels } from './framework/go/goNames';
import { goCoverageSetup, GoCoverageSetup } from './framework/go/goCoverageSetup';
import { GO_TRACE_ENV, GoHookPackage, readGoTrace, writeGoOverlay } from './framework/go/goTraceHook';
import { asSetMode, goProfileToIstanbul, GoIstanbulFile, parseCoverInstrumented, parseGoProfile } from './framework/go/goCoverProfile';
import { execGo } from './framework/go/goPackages';
import { FileRunResult, RunResult } from './types';
import { emptyRunResult } from './parsing/runResults';
import { createLogger } from './utils/logger';

const log = createLogger('GoRunner');

// ── Per-root caches (shared by every GoRunner of a project) ──────────────────

const _packages = new Map<string, Promise<GoModulePackages>>();
const _scans = new Map<string, { mtimeMs: number; info: GoTestFileInfo }>();

/** Forget a module's package list (a new session, go.mod saved, a test file added or removed). */
export function invalidateGoPackages(root?: string): void {
  if (root) { _packages.delete(path.resolve(root)); } else { _packages.clear(); }
}

/** A test file's static scan, cached by modification time. */
export function scanGoFile(file: string): GoTestFileInfo | undefined {
  // One open file: its time and its content belong together.
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return undefined; }
  try {
    const st = fs.fstatSync(fd);
    const known = _scans.get(file);
    if (known && known.mtimeMs === st.mtimeMs) { return known.info; }
    const info = scanGoTestFile(fs.readFileSync(fd, 'utf8'));
    if (_scans.size > 20_000) { _scans.clear(); }
    _scans.set(file, { mtimeMs: st.mtimeMs, info });
    return info;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** Roots where the per-test coverage hook did not compile: measured without it for the rest of the window. */
const _noHook = new Set<string>();

/** Flags of ours that the user's flags must not repeat (we set or replace them). */
const MANAGED_FLAGS = /^--?(json|v|run|skip|list|cover|coverprofile|coverpkg|covermode|o|c|exec|overlay|bench|fuzz|count)(=|$)/;

/** One `go test` invocation of a run. */
export interface GoInvocation {
  /** Package arguments (`./calc`, `.`). */
  pkgs: string[];
  run?: string;
  skip?: string;
  /** Asked test files by package import path (results for other files are dropped). */
  filesByPkg: Map<string, string[]>;
}

export interface GoLiveOptions {
  /** Suites / tests the user ignored, by file + stored full name. */
  ignored?: { file: string; fullName: string }[];
  /** Measure coverage into this folder (and per-test coverage when the toolchain allows). */
  coverageDir?: string;
  /** Workers (`-p`): packages built / tested at once. */
  parallel?: number;
  /**
   * Also measure the packages without test files (coverage only), so their
   * statements count at 0% as in the project's own `go test -cover ./...`.
   * Once per session is enough.
   */
  countUntested?: boolean;
  onFileStart?: (file: string) => void;
  onFileResult?: (result: FileRunResult) => void;
  onTestStart?: (file: string, name: string) => void;
  onTestEnd?: (file: string, name: string) => void;
}

/** Coverage of a live run, ready for the extension's stores. */
export interface GoLiveCoverage {
  /** Per test file: istanbul coverage of what its tests ran (+ its package's init). */
  perTestFile: Map<string, Record<string, GoIstanbulFile>>;
  /** Every measured file at zero hits (what an untested file shows). */
  zeros: Record<string, GoIstanbulFile>;
  /** Without per-test coverage: the run's merged coverage instead of perTestFile. */
  merged?: Record<string, GoIstanbulFile>;
  /** Trace records (the extension's T / H lines) when per-test coverage was measured. */
  traceLines: string[];
  /** The project's coverage setup used, for the log. */
  setup: GoCoverageSetup;
}

export interface GoLiveResult {
  ran: string[];
  missing: string[];
  coverage?: GoLiveCoverage;
  /** Go's own words when nothing came back (setup failure, go not found). */
  output: string;
}

/**
 * GoRunner — the TestRunner for Go modules.
 *
 *   go test -json -count=1 [-run …] [-skip …] [user flags] ./pkg …
 *
 * Run from the module root with the toolchain the extension found (see
 * goToolchain.ts). Results are read from the `-json` event stream as it
 * arrives (no plugin: Go reports structured events itself) and placed in
 * files by the static scan of each package's test files. `-count=1`: every
 * run really runs (Go's test cache would replay old results).
 */
export class GoRunner extends CommandRunner {
  protected readonly runnerName = 'GoRunner';

  constructor(command = '', logger: (msg: string) => void = () => {}, tmpDir?: string) {
    super(command, logger, tmpDir);
  }

  protected override get processLabel(): string { return 'go'; }

  /** The run was stopped by us (Stop, the hang limit): unfinished packages are missing, not failed. */
  private _stopped = false;

  override killProcesses(): void {
    this._stopped = true;
    super.killProcesses();
  }

  /** No NODE_ENV / CI: a run must behave like the user's own `go test`. */
  protected override get jsEnv(): boolean { return false; }

  protected detectAdapter(_projectRoot: string): FrameworkAdapter {
    const adapter = FrameworkRegistry.default().get('go');
    if (!adapter) { throw new Error('GoRunner: the Go adapter is not registered'); }
    return adapter;
  }

  protected buildArgs(_request: RunRequest): string[] {
    return []; // every run builds its own command (runJson / runLive)
  }

  protected parseTestList(_result: ExecutionResult, _projectRoot: string): string[] {
    return [];
  }

  protected coverageFile(_projectRoot: string): string {
    return path.join(this.workDir, 'go-coverage', 'coverage-final.json');
  }

  override isTestFile(filePath: string): boolean {
    return /_test\.go$/.test(filePath);
  }

  private info(): GoInfo {
    const root = this.requireProjectRoot();
    const info = goFor(root);
    if (!info) {
      const msg = `[Live Test Runner] No Go toolchain is known for ${root}. Install Go (https://go.dev/dl/) or set liveTestRunner.goPath.`;
      log.error(msg);
      throw new Error(msg);
    }
    return info;
  }

  private env(): Record<string, string> {
    return { ...(goSettingsFor(this.requireProjectRoot()).env ?? {}) };
  }

  /** The user's flags (Go extension's go.testFlags, liveTestRunner.goTestArgs) minus the ones we manage. */
  private userFlags(): string[] {
    const s = goSettingsFor(this.requireProjectRoot());
    const flags = s.testFlags ?? [];
    const out: string[] = [];
    for (let i = 0; i < flags.length; i++) {
      const f = flags[i];
      if (MANAGED_FLAGS.test(f)) {
        // `-run X` (value in the next argument)
        if (!f.includes('=') && /^--?(run|skip|coverprofile|coverpkg|covermode|o|exec|overlay|bench|fuzz|count)$/.test(f)) { i++; }
        continue;
      }
      if (/^--?tags(=|$)/.test(f)) { if (!f.includes('=')) { i++; } continue; } // joined into -tags below
      if (/^--?ldflags(=|$)/.test(f)) { if (!f.includes('=')) { i++; } continue; } // joined with ours below (ldflagsArg)
      out.push(f);
    }
    return out;
  }

  /** The user's `-ldflags` value (the last one wins, as in Go). */
  private userLdflags(): string | undefined {
    const flags = goSettingsFor(this.requireProjectRoot()).testFlags ?? [];
    let v: string | undefined;
    for (let i = 0; i < flags.length; i++) {
      const m = /^--?ldflags(?:=(.*))?$/.exec(flags[i]);
      if (m) { v = m[1] ?? flags[i + 1]; }
    }
    return v;
  }

  /** `-ldflags=…`: the user's, plus `extra` (Go keeps only the last -ldflags, so both go in one). */
  private ldflagsArg(extra?: string): string[] {
    const user = this.userLdflags();
    const value = [user, extra].filter(Boolean).join(' ');
    return value ? [`-ldflags=${value}`] : [];
  }

  /** A coverage flag the user set in goTestArgs / go.testFlags (it overrides the project's coverage command). */
  private userCoverFlag(name: 'coverpkg' | 'covermode'): string | undefined {
    const flags = goSettingsFor(this.requireProjectRoot()).testFlags ?? [];
    let v: string | undefined;
    for (let i = 0; i < flags.length; i++) {
      const m = new RegExp(`^--?${name}(?:=(.*))?$`).exec(flags[i]);
      if (m) { v = m[1] ?? flags[i + 1]; }
    }
    return v;
  }

  /** `-tags=…` from the user's flags and go.buildTags (and the coverage command's own tags). */
  private tags(extra?: string): string {
    const s = goSettingsFor(this.requireProjectRoot());
    return buildTagsOf([...(s.testFlags ?? []), ...(extra ? [`-tags=${extra}`] : [])], s.buildTags);
  }

  /** The module's packages (`go list`), cached per root. */
  async packages(): Promise<GoModulePackages> {
    const root = path.resolve(this.requireProjectRoot());
    let p = _packages.get(root);
    if (!p) {
      const info = this.info();
      p = listGoPackages(info.go, root, { tags: this.tags(), env: this.env() }).then((r) => {
        if (r.errors.length > 0) { log.debug(`go list: ${r.errors.length} package(s) with errors — ${r.errors.slice(0, 3).join('; ')}`); }
        return r.packages;
      });
      _packages.set(root, p);
      p.catch(() => { if (_packages.get(root) === p) { _packages.delete(root); } });
    }
    return p;
  }

  /** Test files from `go list` (build tags and GOOS applied). */
  override async listTestFiles(projectRoot: string): Promise<TestFileList> {
    this.setProjectRoot(projectRoot);
    invalidateGoPackages(projectRoot);
    const pkgs = await this.packages();
    const files = pkgs.testFiles();
    log.debug(`go list: ${files.length} test file(s) in ${pkgs.packages.filter((p) => testFilesOf(p).length > 0).length} package(s)`);
    return { files };
  }

  // ── Selection ──────────────────────────────────────────────────────────────

  /** `./calc` (or `.`) for a package folder, relative to the module root. */
  private pkgArg(dir: string): string {
    const rel = path.relative(this.requireProjectRoot(), dir).split(path.sep).join('/');
    return rel ? `./${rel}` : '.';
  }

  /** Top-level tests a file declares (what `go test` runs of it). */
  private topLevelNames(file: string): string[] {
    return (scanGoFile(file)?.tests ?? []).filter((t) => t.kind !== 'benchmark').map((t) => t.name);
  }

  /**
   * Invocations running `files` (whole packages need no pattern; files that
   * are part of a package get `-run` with their top-level tests). `names`:
   * only these stored full names (one file). Ignored names: top-level ones
   * leave the `-run` list, deeper ones become `-skip`.
   */
  async invocations(files: string[], names?: string[], ignored: { file: string; fullName: string }[] = []): Promise<GoInvocation[]> {
    let pkgs = await this.packages();
    // A test file go list did not know (created since, or in a new folder): list again once.
    const known = new Set(pkgs.testFiles().map(norm));
    if (files.some((f) => !known.has(norm(f)))) {
      invalidateGoPackages(this.requireProjectRoot());
      pkgs = await this.packages();
    }
    const whole: GoInvocation = { pkgs: [], filesByPkg: new Map() };
    const partial: { pkg: GoPackage; files: string[]; names: string[] }[] = [];
    const byPkg = new Map<string, { pkg: GoPackage; files: string[] }>();
    for (const f of files) {
      const pkg = pkgs.packageOf(f);
      if (!pkg) { log.debug(`${path.basename(f)} is in no package go list knows (build tags? a new folder?) — skipped`); continue; }
      const entry = byPkg.get(pkg.ImportPath) ?? { pkg, files: [] };
      entry.files.push(f);
      byPkg.set(pkg.ImportPath, entry);
    }
    const ignoredTop = new Set(ignored.filter((i) => goLevels(i.fullName).length === 1).map((i) => `${i.file}\0${goLevels(i.fullName)[0]}`));
    const ignoredDeep = ignored.filter((i) => goLevels(i.fullName).length > 1).map((i) => i.fullName);
    for (const { pkg, files: asked } of byPkg.values()) {
      const all = testFilesOf(pkg);
      const askedSet = new Set(asked.map(norm));
      const allAsked = all.every((f) => askedSet.has(norm(f)));
      const hasIgnoredTop = asked.some((f) => this.topLevelNames(f).some((n) => ignoredTop.has(`${f}\0${n}`)));
      if (!names && allAsked && !hasIgnoredTop) {
        whole.pkgs.push(this.pkgArg(pkg.Dir));
        whole.filesByPkg.set(pkg.ImportPath, asked);
        continue;
      }
      const selected = names ?? asked.flatMap((f) => this.topLevelNames(f).filter((n) => !ignoredTop.has(`${f}\0${n}`)));
      if (selected.length === 0) { continue; }
      partial.push({ pkg, files: asked, names: selected });
    }
    const out: GoInvocation[] = [];
    const skip = goSkipPattern(ignoredDeep);
    if (whole.pkgs.length > 0) { out.push({ ...whole, ...(skip ? { skip } : {}) }); }
    if (partial.length > 0) {
      // One pattern for every partial package: a same-named test elsewhere in them runs too; its results are dropped.
      const run = goRunPattern(partial.flatMap((p) => p.names));
      out.push({
        pkgs: partial.map((p) => this.pkgArg(p.pkg.Dir)),
        filesByPkg: new Map(partial.map((p) => [p.pkg.ImportPath, p.files])),
        ...(run ? { run } : {}),
        ...(skip ? { skip } : {}),
      });
    }
    return out;
  }

  private baseArgs(inv: GoInvocation, extra: string[] = [], tagsExtra?: string): string[] {
    const tags = this.tags(tagsExtra);
    return [
      'test', '-json', '-count=1',
      ...(tags ? [`-tags=${tags}`] : []),
      ...(inv.run ? ['-run', inv.run] : []),
      ...(inv.skip ? ['-skip', inv.skip] : []),
      ...extra,
      ...this.userFlags(),
      ...inv.pkgs,
    ];
  }

  // ── Plain runs (▶ Run, scoped reruns, related) ─────────────────────────────

  protected override async runJson(request: RunRequest, timeoutMs?: number): Promise<RunResult> {
    let invs: GoInvocation[];
    switch (request.kind) {
      case 'files':
        invs = await this.invocations(request.files);
        break;
      case 'testCase':
        invs = await this.invocations([request.file], request.names ?? [request.testFullName]);
        break;
      case 'related':
        invs = await this.relatedInvocations([request.file]);
        break;
      case 'full': {
        const pkgs = await this.packages();
        invs = await this.invocations(pkgs.testFiles());
        break;
      }
      case 'list':
        return emptyRunResult(true, []);
    }
    const results: FileRunResult[] = [];
    this._stopped = false;
    for (const inv of invs) {
      if (this._stopped) { break; }
      const r = await this.execute(inv, this.baseArgs(inv), {}, timeoutMs);
      results.push(...r.results);
    }
    return toRunResult(results);
  }

  /** Runs the named tests (stored full names) of one file. */
  runTestsByName(filePath: string, names: string[]): Promise<RunResult> {
    return this.runJson({ kind: 'testCase', file: filePath, testFullName: names.join(' | '), names, isTestSuite: false }, this.fileTimeout);
  }

  /** Whole packages whose tests depend on the source files' packages. */
  async relatedInvocations(sourceFiles: string[]): Promise<GoInvocation[]> {
    const pkgs = await this.packages();
    const files = new Set<string>();
    for (const src of sourceFiles) {
      for (const p of pkgs.testPackagesDependingOn(path.dirname(src))) { for (const f of testFilesOf(p)) { files.add(f); } }
    }
    return files.size > 0 ? this.invocations([...files]) : [];
  }

  /** The test files a source file's package reaches (its own and every importer's), by `go list` imports. */
  async testFilesDependingOn(sourceFile: string): Promise<string[]> {
    const pkgs = await this.packages();
    return pkgs.testPackagesDependingOn(path.dirname(sourceFile)).flatMap((p) => testFilesOf(p));
  }

  /** Runs one invocation; results per asked file. */
  private async execute(
    inv: GoInvocation,
    args: string[],
    hooks: Partial<GoLiveOptions> & { extraEnv?: Record<string, string> },
    timeoutMs?: number,
  ): Promise<{ results: FileRunResult[]; received: Set<string>; output: string }> {
    const root = this.requireProjectRoot();
    const pkgs = await this.packages();
    const results: FileRunResult[] = [];
    const received = new Set<string>();
    // Top-level test → asked file, per package: built once (events arrive by the hundred thousand).
    const byPkg = new Map<string, Map<string, string>>();
    const fileOfTest = (importPath: string, name: string): string | undefined => {
      let map = byPkg.get(importPath);
      if (!map) {
        map = new Map();
        for (const f of inv.filesByPkg.get(importPath) ?? []) { for (const n of this.topLevelNames(f)) { if (!map.has(n)) { map.set(n, f); } } }
        byPkg.set(importPath, map);
      }
      const slash = name.indexOf('/');
      return map.get(slash < 0 ? name : name.slice(0, slash));
    };
    const onPackage = (pkg: GoPackageResult) => {
      const asked = inv.filesByPkg.get(pkg.importPath);
      if (!asked || asked.length === 0) { return; }
      const all = pkgs.byImportPath.get(pkg.importPath);
      const locate = this.locator(all ? testFilesOf(all) : asked);
      const declared = (file: string) => (scanGoFile(file)?.tests ?? []).filter((t) => t.kind !== 'benchmark' && (!inv.run || new RegExp(inv.run.split('/')[0]).test(t.name)));
      for (const fr of toFileResults(pkg, asked, locate, (file, fullName) => this.subtestLine(file, fullName), declared)) {
        received.add(fr.testFilePath);
        results.push(fr);
        hooks.onFileResult?.(fr);
      }
    };
    const stream = new GoTestStream({
      onPackage,
      onPackageStart: (importPath) => { for (const f of inv.filesByPkg.get(importPath) ?? []) { hooks.onFileStart?.(f); } },
      onTestStart: (importPath, name) => { const f = fileOfTest(importPath, name); if (f) { hooks.onTestStart?.(f, name); } },
      onTestEnd: (importPath, t) => { const f = fileOfTest(importPath, t.name); if (f) { hooks.onTestEnd?.(f, t.name); } },
    });
    const command: ExecutorCommand = {
      binary: this.info().go,
      args,
      cwd: root,
      extraEnv: { ...this.env(), ...(hooks.extraEnv ?? {}) },
      label: this.processLabel,
      jsEnv: false,
      timeoutMs,
      onStdoutLine: (line) => {
        stream.line(line);
        return readableLine(line);
      },
    };
    const r = await this.executor.run(command);
    // Packages that never reported: when we stopped the run (Stop, the hang limit) they are
    // missing (the caller retries them or says why); when go test died by itself, what arrived counts.
    for (const pkg of stream.finish()) {
      if (this._stopped || pkg.tests.size === 0) { continue; }
      pkg.status = 'failed';
      onPackage({ ...pkg, crash: pkg.crash ?? 'go test ended before this package finished' });
    }
    const output = [...stream.stray, r.stderr].join('\n').trim();
    if (received.size === 0 && output) { log.debug(`go test gave no results: ${tail(output, 10)}`); }
    return { results, received, output };
  }

  private locator(files: string[]): (name: string) => { file: string; line?: number } | undefined {
    const map = new Map<string, { file: string; line?: number }>();
    for (const f of files) {
      const info = scanGoFile(f);
      for (const t of info?.tests ?? []) { if (!map.has(t.name)) { map.set(t.name, { file: f, line: t.line }); } }
    }
    return (name) => map.get(name);
  }

  /** The line of a subtest from the static scan (`TestA sub deeper`), if it is a literal `t.Run`. */
  private subtestLine(file: string, fullName: string): number | undefined {
    const info = scanGoFile(file);
    const [top, ...rest] = fullName.split(' ');
    const t = info?.tests.find((x) => x.name === top);
    if (!t) { return undefined; }
    let level: GoSubtest[] = t.subtests;
    if (t.suiteType) { level = [...level, ...(info?.methods.get(t.suiteType) ?? []).map((m) => ({ name: m.name, line: m.line, children: m.subtests, dynamic: m.dynamic }))]; }
    let line: number | undefined;
    for (const part of rest) {
      const hit = level.find((s) => s.name === part);
      if (!hit) { return undefined; }
      line = hit.line;
      level = hit.children;
    }
    return line;
  }

  // ── Live session runs (the extension's batch runner) ───────────────────────

  /**
   * A session batch: results per file as each package finishes, coverage
   * (the project's own setup), and per-test coverage when the toolchain allows.
   */
  async runLive(files: string[], options: GoLiveOptions = {}): Promise<GoLiveResult> {
    const invs = await this.invocations(files, undefined, options.ignored ?? []);
    const asked = new Set(invs.flatMap((i) => [...i.filesByPkg.values()].flat()));
    const received = new Set<string>();
    const outputs: string[] = [];
    let coverage: GoLiveCoverage | undefined;
    const root = this.requireProjectRoot();
    const setup: GoCoverageSetup = options.coverageDir ? { ...goCoverageSetup(root) } : {};
    // The user's own -coverpkg / -covermode (goTestArgs, go.testFlags) win over the project's command.
    const userPkg = this.userCoverFlag('coverpkg');
    const userMode = this.userCoverFlag('covermode');
    if (userPkg) { setup.coverpkg = userPkg; setup.source = 'liveTestRunner.goTestArgs / go.testFlags'; }
    if (userMode === 'set' || userMode === 'count' || userMode === 'atomic') { setup.covermode = userMode; setup.source = 'liveTestRunner.goTestArgs / go.testFlags'; }
    let traceOk = !!options.coverageDir && goSupportsTrace(goFor(root)) && !_noHook.has(path.resolve(root));
    const profiles: string[] = [];
    const traces: { dir: string; keys: Map<string, string> }[] = [];

    this._stopped = false;
    for (const [n, inv] of invs.entries()) {
      if (this._stopped) { break; }
      for (let attempt = 0; attempt < 2; attempt++) {
        const extra: string[] = [];
        const extraEnv: Record<string, string> = {};
        const hooked = traceOk;
        if (options.parallel && options.parallel > 0) { extra.push(`-p=${options.parallel}`); }
        if (options.coverageDir) {
          fs.mkdirSync(options.coverageDir, { recursive: true });
          if (setup.coverpkg) { extra.push(`-coverpkg=${setup.coverpkg}`); }
          if (hooked) {
            const traceDir = path.join(options.coverageDir, `trace-${n}`);
            const hookPkgs = await this.hookPackages(inv);
            const { overlay, keys } = writeGoOverlay(path.join(options.coverageDir, `overlay-${n}`), hookPkgs);
            extra.push('-cover', '-covermode=atomic', `-overlay=${overlay}`, ...this.ldflagsArg('-checklinkname=0'));
            extraEnv[GO_TRACE_ENV] = traceDir;
            traces.push({ dir: traceDir, keys });
          } else {
            const profile = path.join(options.coverageDir, `cover-${n}-${attempt}.out`);
            extra.push(`-covermode=${setup.covermode ?? 'set'}`, `-coverprofile=${profile}`, ...this.ldflagsArg());
            profiles.push(profile);
          }
        } else {
          extra.push(...this.ldflagsArg());
        }
        // A package whose build fails in our hook is not the user's error: its result is held back and the run repeated without the hook.
        const isHookFailure = (fr: FileRunResult) => hooked && /zz_ltr_trace_hook(_x)?_test\.go|ltrStart|ltrProcessCoverTestDir/.test(fr.failureMessage ?? '');
        const r = await this.execute(inv, this.baseArgs(inv, extra, setup.tags), {
          ...options,
          extraEnv,
          onFileResult: (fr) => { if (!isHookFailure(fr)) { options.onFileResult?.(fr); } },
        });
        const hookFailed = r.results.some(isHookFailure);
        if (hookFailed && !this._stopped) {
          _noHook.add(path.resolve(root));
          traceOk = false;
          traces.pop();
          log.warn(`Per-test coverage could not be added to this project's test build, so covering tests are off for it this session (the tests run without it). Go said:\n${tail(r.results.map((fr) => fr.failureMessage ?? '').join('\n'), 8)}`);
          continue;
        }
        for (const f of r.received) { received.add(f); }
        if (r.output) { outputs.push(r.output); }
        break;
      }
    }

    let untestedProfile: string | undefined;
    if (options.coverageDir && options.countUntested && !this._stopped) {
      untestedProfile = await this.measureUntested(options.coverageDir, setup);
    }
    if (options.coverageDir) {
      try {
        coverage = await this.collectCoverage({ traces, profiles, setup, files: [...asked], untestedProfile });
      } catch (err) {
        log.warn(`Could not read the Go coverage: ${(err as Error).message}`);
      }
    }
    return {
      ran: [...received],
      missing: [...asked].filter((f) => !received.has(f)),
      coverage,
      output: outputs.join('\n'),
    };
  }

  /**
   * Packages without test files that count toward coverage (all of the
   * module, or those the project's `-coverpkg` names), measured with
   * `go test -cover` (nothing runs: their statements come back at 0).
   */
  private async measureUntested(dir: string, setup: GoCoverageSetup): Promise<string | undefined> {
    const pkgs = await this.packages();
    const root = this.requireProjectRoot();
    const matches = coverpkgMatcher(setup.coverpkg, root, pkgs);
    const untested = pkgs.packages.filter((p) => testFilesOf(p).length === 0 && !p.Error && ((p.GoFiles?.length ?? 0) + (p.CgoFiles?.length ?? 0)) > 0 && matches(p));
    if (untested.length === 0) { return undefined; }
    const profile = path.join(dir, 'untested.out');
    const tags = this.tags(setup.tags);
    const args = ['test', '-count=1', ...(tags ? [`-tags=${tags}`] : []), `-covermode=${setup.covermode ?? 'set'}`, `-coverprofile=${profile}`, ...untested.map((p) => this.pkgArg(p.Dir))];
    const r = await this.executor.run({ binary: this.info().go, args, cwd: root, extraEnv: this.env(), label: this.processLabel, jsEnv: false });
    if (!fs.existsSync(profile)) { log.debug(`Could not count the ${untested.length} untested package(s) for coverage: ${tail(r.stderr || r.stdout, 5)}`); return undefined; }
    log.debug(`Counted ${untested.length} package(s) without tests for coverage`);
    return profile;
  }

  /**
   * Source files no test has run, at zero (a new or edited file shows its
   * statements at once): their blocks from `go tool cover -mode=set` —
   * Go's own instrumentation, nothing built or run. Files outside what the
   * project's coverage counts (`-coverpkg`) are left out.
   */
  async staticZeroCoverage(files: string[]): Promise<Record<string, GoIstanbulFile>> {
    const root = this.requireProjectRoot();
    const setup = goCoverageSetup(root);
    let pkgs: GoModulePackages | undefined;
    try { pkgs = await this.packages(); } catch { /* new folder: matched by its folder below */ }
    const matches = pkgs ? coverpkgMatcher(setup.coverpkg, root, pkgs) : () => true;
    const out: Record<string, GoIstanbulFile> = {};
    for (const file of files) {
      if (!file.endsWith('.go') || file.endsWith('_test.go')) { continue; }
      const dir = path.dirname(file);
      const pkg = pkgs?.packageOf(file) ?? ({ ImportPath: '', Name: '', Dir: dir } as GoPackage);
      if (!matches(pkg)) { continue; }
      const r = await execGo(this.info().go, ['tool', 'cover', '-mode=set', '-var=GoCover', path.basename(file)], dir, this.env(), 30_000);
      if (r.code !== 0) { log.debug(`go tool cover could not read ${path.basename(file)}: ${tail(r.stderr, 3)}`); continue; }
      Object.assign(out, goProfileToIstanbul(parseCoverInstrumented(r.stdout, `x/${path.basename(file)}`), () => dir));
    }
    return out;
  }

  /** The packages of an invocation as hook targets (package clauses, test files). */
  private async hookPackages(inv: GoInvocation): Promise<GoHookPackage[]> {
    const pkgs = await this.packages();
    const out: GoHookPackage[] = [];
    for (const importPath of inv.filesByPkg.keys()) {
      const pkg = pkgs.byImportPath.get(importPath);
      if (!pkg) { continue; }
      const hasInternal = !!(pkg.TestGoFiles?.length || pkg.GoFiles?.length || pkg.CgoFiles?.length);
      const xtest = (pkg.XTestGoFiles ?? []).map((f) => path.join(pkg.Dir, f));
      out.push({
        dir: pkg.Dir,
        ...(pkg.GoDir ? { goDir: pkg.GoDir } : {}),
        importPath: pkg.ImportPath,
        ...(hasInternal ? { internalName: pkg.Name } : {}),
        ...(xtest.length > 0 ? { xtestName: scanGoFile(xtest[0])?.packageName || `${pkg.Name}_test` } : {}),
        testFiles: testFilesOf(pkg),
      });
    }
    return out;
  }

  private async collectCoverage(run: { traces: { dir: string; keys: Map<string, string> }[]; profiles: string[]; setup: GoCoverageSetup; files: string[]; untestedProfile?: string }): Promise<GoLiveCoverage> {
    const pkgs = await this.packages();
    const dirOf = (importPath: string) => pkgs.byImportPath.get(importPath)?.Dir;
    const show = (text: string) => (run.setup.covermode === 'set' || !run.setup.covermode) ? asSetMode(parseGoProfile(text)) : parseGoProfile(text);
    const perTestFile = new Map<string, Record<string, GoIstanbulFile>>();
    const traceLines: string[] = [];
    let zeros: Record<string, GoIstanbulFile> = {};
    let merged: Record<string, GoIstanbulFile> | undefined;

    if (run.traces.length > 0) {
      const zeroTexts: string[] = [];
      for (const t of run.traces) {
        for (const { pkgDir, folder, records } of readGoTrace(t.dir, t.keys)) {
          const pkg = pkgs.packageOf(path.join(pkgDir, 'x.go'));
          if (!pkg) { continue; }
          const testFiles = testFilesOf(pkg).filter((f) => run.files.some((a) => samePath(a, f)));
          const locate = this.locator(testFilesOf(pkg));
          const byFile = new Map<string, string[]>();
          for (const rec of records) {
            let text: string;
            try { text = fs.readFileSync(path.join(folder, rec.p), 'utf8'); } catch { continue; }
            if (rec.t === '_init') {
              zeroTexts.push(text.replace(/ \d+$/gm, ' 0'));
              // Package init / TestMain set-up: every test file of the package loaded it.
              for (const f of testFiles) { (byFile.get(f) ?? byFile.set(f, []).get(f)!).push(text); }
              const hits = linesHit(show(text), dirOf);
              if (Object.keys(hits).length > 0) for (const f of testFiles) { traceLines.push(JSON.stringify({ type: 'H', tf: f, hk: 'file', fh: hits })); }
              continue;
            }
            const where = locate(rec.t);
            if (!where || !testFiles.some((f) => samePath(f, where.file))) { continue; }
            (byFile.get(where.file) ?? byFile.set(where.file, []).get(where.file)!).push(text);
            traceLines.push(JSON.stringify({ type: 'T', tf: where.file, tn: rec.t, fh: linesHit(show(text), dirOf) }));
          }
          for (const [file, texts] of byFile) {
            perTestFile.set(file, goProfileToIstanbul(show(texts.join('\n')), dirOf));
          }
        }
      }
      zeros = goProfileToIstanbul(zeroed(parseGoProfile(...zeroTexts, readOr(run.untestedProfile))), dirOf);
    } else {
      const texts = run.profiles.map((p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }).filter(Boolean);
      if (texts.length > 0) {
        const profile = parseGoProfile(...texts);
        merged = goProfileToIstanbul(profile, dirOf);
        zeros = goProfileToIstanbul(zeroed(parseGoProfile(...texts, readOr(run.untestedProfile))), dirOf);
      } else if (run.untestedProfile) {
        zeros = goProfileToIstanbul(zeroed(parseGoProfile(readOr(run.untestedProfile))), dirOf);
      }
    }
    return { perTestFile, zeros, merged, traceLines, setup: run.setup };
  }

  /** `-run` args for a debug launch (Delve passes them to the test binary as `-test.run`). */
  debugRunPattern(names: string[] | undefined): string | undefined {
    return names && names.length > 0 ? goRunPattern(names) : undefined;
  }

  /** Top-level tests of a file as a `-run` pattern (debugging one file of a package). */
  fileRunPattern(file: string): string | undefined {
    const names = this.topLevelNames(file);
    return names.length > 0 ? goRunPattern(names) : undefined;
  }
}

/** Every block at 0 (what a file shows before a test reaches it). */
function zeroed(profile: ReturnType<typeof parseGoProfile>): ReturnType<typeof parseGoProfile> {
  return { mode: 'set', files: new Map([...profile.files].map(([f, b]) => [f, b.map((x) => ({ ...x, count: 0 }))])) };
}

function readOr(file: string | undefined): string {
  if (!file) { return ''; }
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

/**
 * Whether a package counts for `-coverpkg` (comma-separated patterns:
 * `./...`, `./x/...`, import paths, `all`). No `-coverpkg`: every package
 * of the module (Go ≥ 1.22 reports untested packages at 0% with `-cover`).
 */
function coverpkgMatcher(coverpkg: string | undefined, root: string, pkgs: GoModulePackages): (p: GoPackage) => boolean {
  if (!coverpkg) { return () => true; }
  const tests = coverpkg.split(',').map((s) => s.trim()).filter(Boolean).map((pat) => {
    if (pat === 'all' || pat === '...') { return () => true; }
    const rec = pat.endsWith('/...');
    const base = rec ? pat.slice(0, -4) : pat;
    if (base === '.' || base.startsWith('./') || base.startsWith('../')) {
      const dir = path.resolve(root, base);
      return (p: GoPackage) => rec ? (p.Dir === dir || p.Dir.startsWith(dir + path.sep)) : p.Dir === dir;
    }
    return (p: GoPackage) => rec ? (p.ImportPath === base || p.ImportPath.startsWith(base + '/')) : p.ImportPath === base;
  });
  void pkgs;
  return (p) => tests.some((t) => t(p));
}

/** Source lines (1-based) each block with hits covers, per absolute file. */
function linesHit(profile: ReturnType<typeof parseGoProfile>, dirOf: (importPath: string) => string | undefined): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const [name, blocks] of profile.files) {
    const slash = name.lastIndexOf('/');
    const dir = slash > 0 ? dirOf(name.slice(0, slash)) : undefined;
    if (!dir) { continue; }
    const lines = new Set<number>();
    for (const b of blocks) {
      if (b.count <= 0) { continue; }
      for (let l = b.startLine; l <= b.endLine; l++) { lines.add(l); }
    }
    if (lines.size > 0) { out[path.join(dir, name.slice(slash + 1))] = [...lines].sort((a, b) => a - b); }
  }
  return out;
}

/**
 * A `-json` line as the user would read it (its `Output`), for the Test
 * Output channel — or nothing: other events, our hook's lines, and the
 * `=== RUN` / `=== PAUSE` / `=== CONT` / `--- PASS` / `--- SKIP` frames
 * (a big module prints hundreds of thousands; failures, real output, build
 * errors and the package summaries stay).
 */
function readableLine(line: string): string | undefined {
  if (!line.startsWith('{')) { return line; }
  let ev: { Action?: string; Output?: string; OutputType?: string };
  try { ev = JSON.parse(line); } catch { return line; }
  if ((ev.Action !== 'output' && ev.Action !== 'build-output') || !ev.Output) { return undefined; }
  const text = ev.Output.replace(/\n$/, '');
  if (/^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (PASS|SKIP):)\s/.test(text)) { return undefined; }
  if (/^\[LTR:\w+\]/.test(text) || /\.ltr(Wrap|Start|End|Emit)(\.func\d+)?\(|zz_ltr_trace_hook(_x)?_test\.go:\d+/.test(text)) { return undefined; }
  return text;
}

function toRunResult(results: FileRunResult[]): RunResult {
  const cases = results.flatMap((r) => r.testCases);
  return {
    passed: results.every((r) => r.status === 'passed'),
    numPassedTests: cases.filter((c) => c.status === 'passed').length,
    numFailedTests: cases.filter((c) => c.status === 'failed').length,
    numPendingTests: cases.filter((c) => c.status === 'skipped' || c.status === 'pending').length,
    fileResults: results,
    errors: [],
  };
}

function norm(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
}
