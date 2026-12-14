/**
 * GoToolchains — which `go` runs a Go project's tests, and with which of the
 * user's Go settings.
 *
 * The toolchain, first found wins: the one picked with "Select Go Toolchain"
 * (for this window's session only — nothing is stored; `liveTestRunner.goPath`
 * keeps a choice), `liveTestRunner.goPath`, the Go extension's `go.alternateTools.go`
 * / `go.goroot`, PATH, then the usual install folders. It is probed once
 * (`go env`, nothing built) and registered with the runner.
 *
 * The user's flags and environment are read from the Go extension's
 * settings, so tests run as its own test commands run them (zero config):
 * `go.testFlags`, `go.buildTags`, `go.testEnvVars`, `go.testEnvFile`,
 * `go.toolsEnvVars`, plus `liveTestRunner.goTestArgs`. Read only; nothing
 * is installed or changed (CLAUDE.md rule 9).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  GoInfo,
  GoSettings,
  describeGo,
  findGo,
  goCandidates,
  probeGo,
  setGoInfo,
  setGoSettings,
  unsupportedGoReason,
} from '@live-test-runner/runner';
import { logger } from '../utils/logger';

const log = logger.scope('Go');

export type GoStatus =
  | { state: 'ready'; info: GoInfo; source: string }
  | { state: 'unusable'; info?: GoInfo; reason: string };

/** `${workspaceFolder}`, `${env:X}` and `~` in a Go setting value. */
function expand(value: string, root: string): string {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root))?.uri.fsPath ?? root;
  return value
    .replace(/\$\{workspaceFolder\}|\$\{workspaceRoot\}/g, folder)
    .replace(/\$\{env:([^}]+)\}/g, (_, n: string) => process.env[n] ?? '')
    .replace(/^~(?=$|[\\/])/, process.env.HOME ?? process.env.USERPROFILE ?? '~');
}

/** `KEY=VALUE` lines of an env file (comments and `export ` allowed). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) { continue; }
    const eq = line.indexOf('=');
    if (eq <= 0) { continue; }
    let v = line.slice(eq + 1).trim();
    if (/^(['"]).*\1$/.test(v)) { v = v.slice(1, -1); }
    out[line.slice(0, eq).trim()] = v;
  }
  return out;
}

/** The user's Go settings for a project root (the Go extension's, then ours). */
export function readGoSettings(root: string): GoSettings & { goPathSource?: string } {
  const scope = vscode.Uri.file(root);
  const ltr = vscode.workspace.getConfiguration('liveTestRunner', scope);
  const go = vscode.workspace.getConfiguration('go', scope);
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []);
  const env: Record<string, string> = {};
  const addEnv = (obj: unknown) => {
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) { if (typeof v === 'string') { env[k] = expand(v, root); } }
    }
  };
  addEnv(go.get('toolsEnvVars'));
  const envFile = go.get<string>('testEnvFile');
  if (envFile) {
    try { Object.assign(env, parseEnvFile(fs.readFileSync(expand(envFile, root), 'utf8'))); } catch (err) { log.debug(`go.testEnvFile ${envFile} could not be read: ${(err as Error).message}`); }
  }
  addEnv(go.get('testEnvVars'));
  let goPath = (ltr.get<string>('goPath') ?? '').trim();
  let goPathSource = goPath ? 'liveTestRunner.goPath' : undefined;
  if (!goPath) {
    const alt = go.get<Record<string, string>>('alternateTools')?.go;
    if (alt && alt.trim()) { goPath = alt.trim(); goPathSource = 'go.alternateTools'; }
  }
  if (!goPath) {
    const goroot = go.get<string>('goroot');
    if (goroot && goroot.trim()) { goPath = goroot.trim(); goPathSource = 'go.goroot'; }
  }
  return {
    goPath: goPath ? expand(goPath, root) : '',
    goPathSource,
    testFlags: [...strings(go.get('testFlags')), ...strings(ltr.get('goTestArgs'))].map((f) => expand(f, root)),
    buildTags: go.get<string>('buildTags') ?? '',
    env,
  };
}

export class GoToolchains {
  private readonly _status = new Map<string, GoStatus>();
  private readonly _pending = new Map<string, Promise<{ info: GoInfo; source: string }>>();
  private readonly _told = new Set<string>();
  /** Toolchains picked with "Select Go Toolchain", by project root (this session only). */
  private readonly _picked = new Map<string, string>();
  readonly onDidChange = new vscode.EventEmitter<string>();

  /**
   * The project's toolchain, probed once; registers it and the user's Go
   * settings with the runner. Rejects (and tells the user once, unless
   * `quiet`) when there is none that can run the tests.
   */
  ensure(root: string, opts: { quiet?: boolean } = {}): Promise<{ info: GoInfo; source: string }> {
    const settings = readGoSettings(root);
    setGoSettings(root, settings);
    const known = this._status.get(root);
    if (known?.state === 'ready') { return Promise.resolve({ info: known.info, source: known.source }); }
    let p = this._pending.get(root);
    if (!p) {
      p = this._resolve(root, settings);
      this._pending.set(root, p);
      p.then(
        (r) => { this._pending.delete(root); this._set(root, { state: 'ready', ...r }); log.info(`Go for ${path.basename(root)}: ${describeGo(r.info)} — found via ${r.source}`); },
        (err: Error & { info?: GoInfo }) => { this._pending.delete(root); this._set(root, { state: 'unusable', info: err.info, reason: err.message }); },
      );
    }
    return p.catch((err: Error) => {
      if (!opts.quiet) { this._tellOnce(root, err.message); }
      throw err;
    });
  }

  status(root: string): GoStatus | undefined {
    return this._status.get(root);
  }

  /** Forget probes (a setting changed): the next run finds the toolchain again. */
  invalidate(root?: string): void {
    const roots = root ? [root] : [...this._status.keys()];
    for (const r of roots) {
      this._status.delete(r);
      setGoInfo(r, undefined);
      this.onDidChange.fire(r);
    }
    if (!root) { this._told.clear(); }
  }

  /** "Select Go Toolchain": the toolchains found, or a `go` binary / GOROOT folder picked by hand. */
  async select(root: string): Promise<boolean> {
    const settings = readGoSettings(root);
    const found: { label: string; description: string; go: string }[] = [];
    const seen = new Set<string>();
    for (const c of goCandidates(settings)) {
      if (!isFile(c)) { continue; }
      let real = c;
      try { real = fs.realpathSync(c); } catch { /* keep */ }
      if (seen.has(real)) { continue; }
      seen.add(real);
      try {
        const info = await probeGo(c, root, settings.env, 10_000);
        found.push({ label: `Go ${info.version}`, description: c, go: c });
      } catch { /* not runnable */ }
    }
    const browse = { label: '$(folder) Browse…', description: 'a go binary or a GOROOT folder', go: '' };
    const pick = await vscode.window.showQuickPick([...found, browse], { title: `Go toolchain for ${path.basename(root)}`, placeHolder: found.length ? 'Choose the go that runs the tests' : 'No Go found — browse for it' });
    if (!pick) { return false; }
    let go = pick.go;
    if (!go) {
      const uri = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: false, title: 'The go binary or a GOROOT folder' });
      if (!uri?.[0]) { return false; }
      const p = uri[0].fsPath;
      go = isFile(p) ? p : path.join(p, 'bin', process.platform === 'win32' ? 'go.exe' : 'go');
    }
    this._picked.set(root, go);
    this.invalidate(root);
    this._told.delete(root);
    try { await this.ensure(root); return true; } catch { return false; }
  }

  private async _resolve(root: string, settings: GoSettings & { goPathSource?: string }): Promise<{ info: GoInfo; source: string }> {
    const picked = this._picked.get(root);
    const attempts: { go: string; source: string }[] = [];
    if (picked) { attempts.push({ go: picked, source: 'Select Go Toolchain' }); }
    if (settings.goPath) {
      const p = isDir(settings.goPath) ? path.join(settings.goPath, 'bin', process.platform === 'win32' ? 'go.exe' : 'go') : settings.goPath;
      attempts.push({ go: p, source: settings.goPathSource ?? 'settings' });
    }
    // An explicit setting is the user's choice: never silently replaced by another Go.
    const auto = settings.goPath ? undefined : findGo({});
    if (auto) { attempts.push({ go: auto, source: process.env.PATH?.split(path.delimiter).some((d) => path.dirname(auto) === d) ? 'PATH' : 'its install folder' }); }
    let lastErr: (Error & { info?: GoInfo }) | undefined;
    for (const a of attempts) {
      try {
        const info = await probeGo(a.go, root, settings.env);
        const why = unsupportedGoReason(info);
        if (why) { const e = new Error(why) as Error & { info?: GoInfo }; e.info = info; lastErr = e; continue; }
        setGoInfo(root, info);
        return { info, source: a.source };
      } catch (err) {
        lastErr = Object.assign(new Error(`${a.go} (${a.source}) could not run: ${(err as Error).message}`), { info: undefined });
      }
    }
    throw lastErr ?? new Error('Go was not found. Install Go (https://go.dev/dl/), or set liveTestRunner.goPath to the go binary.');
  }

  private _set(root: string, status: GoStatus): void {
    this._status.set(root, status);
    this.onDidChange.fire(root);
  }

  private _tellOnce(root: string, message: string): void {
    if (this._told.has(root)) { return; }
    this._told.add(root);
    log.warn(`Go tests in ${path.basename(root)} cannot run: ${message}`);
    void vscode.window.showWarningMessage(`Live Test Runner: ${message}`, 'Select Go Toolchain', 'Download Go').then((choice) => {
      if (choice === 'Select Go Toolchain') { void vscode.commands.executeCommand('liveTestRunner.selectGoToolchain', root); }
      if (choice === 'Download Go') { void vscode.env.openExternal(vscode.Uri.parse('https://go.dev/dl/')); }
    });
  }
}

let _instance: GoToolchains | undefined;

export function goToolchains(): GoToolchains {
  if (!_instance) { throw new Error('GoToolchains not initialised'); }
  return _instance;
}

export function initGoToolchains(): GoToolchains {
  _instance = new GoToolchains();
  return _instance;
}

/** The Explorer chip for a Go project: "Go 1.27.5", or why it cannot run. */
export function goToolchainChip(status: GoStatus | undefined): { text: string; tooltip: string; warn: boolean; icon: string } {
  if (!status) { return { text: 'Go: detecting…', tooltip: 'Looking for the Go toolchain', warn: false, icon: 'go' }; }
  if (status.state === 'ready') {
    return { text: `Go ${status.info.version}`, tooltip: [status.info.go, `Found via: ${status.source}`, 'Click to choose another Go toolchain'].join('\n'), warn: false, icon: 'go' };
  }
  return { text: status.info ? `Go ${status.info.version} · too old` : 'No Go found', tooltip: [status.reason, 'Click to choose a Go toolchain'].join('\n'), warn: true, icon: 'go' };
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
