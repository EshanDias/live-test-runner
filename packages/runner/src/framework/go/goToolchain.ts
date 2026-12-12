/**
 * The Go toolchain a project runs with, and the user's Go settings.
 *
 * The extension decides the `go` binary (liveTestRunner.goPath, the Go
 * extension's `go.alternateTools` / `go.goroot`, PATH, the usual install
 * folders) and the flags / environment the user gave the Go extension, and
 * registers them here per project root; the runner only reads them. Nothing
 * is installed or changed (CLAUDE.md rule 9). `go` itself may fetch modules
 * or a toolchain the project asks for — that is Go's own behaviour on the
 * user's command line, exactly as in their terminal.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { compareVersions as cmpTuples, parseVersion } from '../../utils/semver';

function compareVersions(a: string, b: string): number {
  return cmpTuples(parseVersion(a) ?? [0, 0, 0], parseVersion(b) ?? [0, 0, 0]);
}

/** What the probe found (`go env`). */
export interface GoInfo {
  /** Absolute path of the `go` binary. */
  go: string;
  /** `1.27.5` (GOVERSION without the `go` prefix; `devel …` kept as is). */
  version: string;
  goroot: string;
  /** Where `covdata` and friends live. */
  gotooldir: string;
  /** `GOFLAGS` (the user's defaults for every go command). */
  goflags: string;
  /** The go.work in effect for the project root ('' or 'off' when none). */
  gowork: string;
  /** The module's path (`github.com/x/y`) at the project root. */
  module?: string;
}

/** What the user set for Go (the Go extension's settings, read by the extension). */
export interface GoSettings {
  /** `go` to use (liveTestRunner.goPath / go.alternateTools.go / go.goroot); '' = find it. */
  goPath?: string;
  /** Extra `go test` flags (liveTestRunner.goTestArgs, then the Go extension's go.testFlags). */
  testFlags?: string[];
  /** Build tags (go.buildTags), comma-separated. */
  buildTags?: string;
  /** Environment for test runs (go.testEnvVars, go.testEnvFile, go.toolsEnvVars). */
  env?: Record<string, string>;
}

/** Oldest supported Go. */
export const MIN_GO = '1.21.0';
/** `-skip` (ignored subtests) needs Go 1.20 — every supported Go has it. Per-test coverage (the trace) needs 1.23. */
export const MIN_GO_TRACE = '1.23.0';

const _settings = new Map<string, GoSettings>();
const _info = new Map<string, GoInfo>();

function key(root: string): string {
  const r = path.resolve(root);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** The extension registers the user's Go settings for a project root. */
export function setGoSettings(root: string, settings: GoSettings): void {
  _settings.set(key(root), settings);
}

export function goSettingsFor(root: string): GoSettings {
  return _settings.get(key(root)) ?? {};
}

/** The probed toolchain of a project root (registered by {@link setGoInfo}), if known. */
export function goFor(root: string): GoInfo | undefined {
  return _info.get(key(root));
}

export function setGoInfo(root: string, info: GoInfo | undefined): void {
  if (info) { _info.set(key(root), info); } else { _info.delete(key(root)); }
}

/** Why this Go cannot run the tests, or undefined when it can. */
export function unsupportedGoReason(info: GoInfo): string | undefined {
  if (/^devel/.test(info.version)) { return undefined; }
  if (compareVersions(info.version, MIN_GO) < 0) {
    return `Go ${info.version} is too old — Live Test Runner needs Go ${MIN_GO.replace(/\.0$/, '')} or newer.`;
  }
  return undefined;
}

/** Per-test coverage (covering tests, precise reruns on save) is possible with this Go. */
export function goSupportsTrace(info: GoInfo | undefined): boolean {
  if (!info) { return false; }
  return /^devel/.test(info.version) || compareVersions(info.version, MIN_GO_TRACE) >= 0;
}

const EXE = process.platform === 'win32' ? 'go.exe' : 'go';

/**
 * Where `go` may be, in order: an explicit setting, PATH, the usual install
 * folders (an editor started from the Dock / Start menu often has a shorter
 * PATH than the user's terminal).
 */
export function goCandidates(settings: GoSettings = {}, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const add = (p: string | undefined) => { if (p && !out.includes(p)) { out.push(p); } };
  if (settings.goPath) {
    const p = settings.goPath;
    // A GOROOT folder or the binary itself.
    add(isDir(p) ? path.join(p, 'bin', EXE) : p);
  }
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) { add(path.join(dir, EXE)); }
  if (env.GOROOT) { add(path.join(env.GOROOT, 'bin', EXE)); }
  const home = os.homedir();
  if (process.platform === 'win32') {
    add(path.join(env.ProgramFiles ?? 'C:\\Program Files', 'Go', 'bin', EXE));
    add(path.join(home, 'go', 'bin', EXE));
    add(path.join(home, 'scoop', 'apps', 'go', 'current', 'bin', EXE));
  } else {
    for (const p of ['/usr/local/go/bin/go', '/opt/homebrew/bin/go', '/usr/local/bin/go', '/usr/bin/go', '/snap/bin/go', '/opt/go/bin/go']) { add(p); }
    add(path.join(home, 'go', 'bin', 'go'));
    add(path.join(home, '.local', 'go', 'bin', 'go'));
    // gvm / goenv / asdf / mise style installs: the newest under ~/sdk (golang.org/dl).
    try {
      const sdk = path.join(home, 'sdk');
      const versions = fs.readdirSync(sdk).filter((d) => /^go\d/.test(d)).sort((a, b) => compareVersions(b.slice(2), a.slice(2)));
      for (const v of versions) { add(path.join(sdk, v, 'bin', 'go')); }
    } catch { /* none */ }
  }
  return out;
}

/** The first candidate that exists as a file (not probed). */
export function findGo(settings: GoSettings = {}, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return goCandidates(settings, env).find((p) => isFile(p));
}

/**
 * Runs `go env -json` once in the project root (no build, no network) and
 * reads the toolchain. Rejects when `go` does not start or answer within
 * `timeoutMs`.
 */
export function probeGo(go: string, cwd: string, env: Record<string, string> = {}, timeoutMs = 20_000): Promise<GoInfo> {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    let done = false;
    const child = spawn(go, ['env', '-json', 'GOVERSION', 'GOROOT', 'GOTOOLDIR', 'GOFLAGS', 'GOWORK', 'GOMOD'], { cwd, windowsHide: true, env: { ...process.env, ...env } });
    const timer = setTimeout(() => {
      if (done) { return; }
      done = true;
      try { child.kill(); } catch { /* gone */ }
      reject(new Error(`${go} did not answer within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { out += d; });
    child.stderr?.on('data', (d: string) => { err += d; });
    child.on('error', (e) => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      try {
        const env2 = JSON.parse(out) as Record<string, string>;
        const version = (env2.GOVERSION ?? '').replace(/^go/, '').split(/[\s+]/)[0] || 'unknown';
        resolve({
          go,
          version,
          goroot: env2.GOROOT ?? '',
          gotooldir: env2.GOTOOLDIR ?? '',
          goflags: env2.GOFLAGS ?? '',
          gowork: env2.GOWORK ?? '',
          module: moduleOf(cwd),
        });
      } catch {
        reject(new Error(`${go} env failed (exit ${code}): ${(err || out).trim().split('\n').slice(-3).join(' ')}`));
      }
    });
  });
}

/** `go 1.27.5 (GOROOT …)` for logs and the chip's tooltip. */
export function describeGo(info: GoInfo): string {
  return `Go ${info.version} (${info.go})`;
}

/** The `module` line of `<dir>/go.mod`. */
export function moduleOf(dir: string): string | undefined {
  try {
    const m = /^\s*module\s+("?)([^\s"]+)\1/m.exec(fs.readFileSync(path.join(dir, 'go.mod'), 'utf8'));
    return m?.[2];
  } catch {
    return undefined;
  }
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
