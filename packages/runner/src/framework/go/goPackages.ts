/**
 * A module's packages, from `go list` (build tags and GOOS applied, as
 * `go test` sees them): which test files each package compiles, the
 * package's import path ⇄ folder, and the import graph for on-save reruns.
 *
 * `go list -e -json=… ./...` prints one JSON object per package; nothing is
 * built. Cached per module root until {@link GoPackages.invalidate}.
 */
import { spawn } from 'child_process';
import * as path from 'path';
import { fromRunnerPath } from '../../resolution/RunnerPaths';

export interface GoPackage {
  ImportPath: string;
  Name: string;
  Dir: string;
  /** The folder exactly as go reported it (Go's own spelling: Windows 8.3 names, macOS /private/var) — overlay paths must match it. */
  GoDir?: string;
  GoFiles?: string[];
  CgoFiles?: string[];
  TestGoFiles?: string[];
  XTestGoFiles?: string[];
  Imports?: string[];
  TestImports?: string[];
  XTestImports?: string[];
  Error?: { Err: string };
}

const LIST_FIELDS = 'ImportPath,Name,Dir,GoFiles,CgoFiles,TestGoFiles,XTestGoFiles,Imports,TestImports,XTestImports,Error';

export interface GoCommandResult { code: number; stdout: string; stderr: string }

/** Runs a `go` subcommand (no shell) and collects its output. */
export function execGo(go: string, args: string[], cwd: string, env: Record<string, string> = {}, timeoutMs = 120_000): Promise<GoCommandResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawn(go, args, { cwd, windowsHide: true, env: { ...process.env, ...env } });
    const timer = setTimeout(() => {
      if (done) { return; }
      try { child.kill(); } catch { /* gone */ }
      stderr += `\n${path.basename(go)} ${args[0]} did not finish within ${Math.round(timeoutMs / 1000)}s`;
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { stdout += d; });
    child.stderr?.on('data', (d: string) => { stderr += d; });
    child.on('error', (e) => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${e.message}` });
    });
    child.on('close', (code) => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** `go list -json` output (concatenated objects) → packages. */
export function parseGoList(stdout: string): GoPackage[] {
  const out: GoPackage[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < stdout.length; i++) {
    const c = stdout[i];
    if (inString) {
      if (c === '\\') { i++; } else if (c === '"') { inString = false; }
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === '{') { if (depth++ === 0) { start = i; } continue; }
    if (c === '}' && --depth === 0 && start >= 0) {
      try { out.push(JSON.parse(stdout.slice(start, i + 1)) as GoPackage); } catch { /* skip */ }
      start = -1;
    }
  }
  return out;
}

/** `-tags=a,b` / `-tags a,b` in user flags, joined with go.buildTags. */
export function buildTagsOf(flags: string[], buildTags = ''): string {
  const tags = new Set(buildTags.split(/[,\s]+/).filter(Boolean));
  for (let i = 0; i < flags.length; i++) {
    const m = /^--?tags(?:=(.*))?$/.exec(flags[i]);
    if (!m) { continue; }
    const v = m[1] ?? flags[i + 1] ?? '';
    for (const t of v.split(/[,\s]+/).filter(Boolean)) { tags.add(t); }
  }
  return [...tags].join(',');
}

/** One module's packages and what follows from them. */
export class GoModulePackages {
  readonly byImportPath = new Map<string, GoPackage>();
  readonly byDir = new Map<string, GoPackage>();
  private readonly _closure = new Map<string, Set<string>>();

  constructor(readonly root: string, readonly packages: GoPackage[]) {
    for (const p of packages) {
      // go reports real paths (macOS /private/var, resolved symlinks): back to the editor's spelling.
      p.GoDir ??= p.Dir;
      // A lower-case drive letter, as VS Code spells paths (store keys, the editor's documents).
      p.Dir = fromRunnerPath(p.Dir).replace(/^[A-Z]:/, (m) => m.toLowerCase());
      this.byImportPath.set(p.ImportPath, p);
      this.byDir.set(norm(p.Dir), p);
    }
  }

  /** Every test file `go test ./...` compiles (absolute). */
  testFiles(): string[] {
    return this.packages.flatMap((p) => testFilesOf(p));
  }

  /** The package of a file (by its folder). */
  packageOf(file: string): GoPackage | undefined {
    return this.byDir.get(norm(path.dirname(file)));
  }

  /**
   * Packages whose tests depend on the package in `dir` (its own tests, and
   * every test whose imports reach it within the module).
   */
  testPackagesDependingOn(dir: string): GoPackage[] {
    const target = this.byDir.get(norm(dir));
    if (!target) { return []; }
    return this.packages.filter((p) => testFilesOf(p).length > 0 && (p === target || this._testClosure(p).has(target.ImportPath)));
  }

  /** Module packages a package's tests reach (imports of its test files, transitively). */
  private _testClosure(p: GoPackage): Set<string> {
    const known = this._closure.get(p.ImportPath);
    if (known) { return known; }
    const seen = new Set<string>([p.ImportPath]);
    const stack = [...(p.Imports ?? []), ...(p.TestImports ?? []), ...(p.XTestImports ?? [])];
    while (stack.length > 0) {
      const ip = stack.pop()!;
      if (seen.has(ip)) { continue; }
      const dep = this.byImportPath.get(ip);
      if (!dep) { continue; } // outside the module
      seen.add(ip);
      stack.push(...(dep.Imports ?? []));
    }
    this._closure.set(p.ImportPath, seen);
    return seen;
  }
}

const _testFiles = new WeakMap<GoPackage, string[]>();

/** A package's test files (absolute), worked out once per package object. */
export function testFilesOf(p: GoPackage): string[] {
  let files = _testFiles.get(p);
  if (!files) {
    files = [...(p.TestGoFiles ?? []), ...(p.XTestGoFiles ?? [])].map((f) => path.join(p.Dir, f));
    _testFiles.set(p, files);
  }
  return files;
}

/** Lists a module's packages with `go list` (build tags from the user's flags / settings). */
export async function listGoPackages(go: string, root: string, options: { tags?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<{ packages: GoModulePackages; errors: string[]; stderr: string }> {
  const args = ['list', '-e', `-json=${LIST_FIELDS}`, ...(options.tags ? [`-tags=${options.tags}`] : []), './...'];
  const r = await execGo(go, args, root, options.env, options.timeoutMs);
  const packages = parseGoList(r.stdout);
  if (packages.length === 0 && r.code !== 0) {
    throw new Error(`go list failed: ${r.stderr.trim().split('\n').slice(-5).join('\n')}`);
  }
  const errors = packages.filter((p) => p.Error?.Err).map((p) => `${p.ImportPath}: ${p.Error!.Err}`);
  return { packages: new GoModulePackages(root, packages), errors, stderr: r.stderr };
}

function norm(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}
