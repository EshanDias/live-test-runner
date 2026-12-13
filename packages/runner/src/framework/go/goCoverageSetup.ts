/**
 * How the project measures its own Go coverage, so ours matches it.
 *
 * Go has no coverage config file: projects put the flags on the command
 * line of a Makefile target, a Taskfile, a justfile, a script or a CI
 * workflow (`go test -coverprofile=c.out -coverpkg=./... ./...`). The first
 * such `go test` (or `gotestsum -- …`) line that measures coverage decides:
 *
 *  - `-coverpkg` — which packages count (`./...`: every package, measured by
 *    every test; default: each package by its own tests, as `go test -cover`);
 *  - `-covermode` — `set` (default), `count`, `atomic` (`-race` implies atomic);
 *  - `-tags` — build tags of that command (a coverage-only tag set).
 *
 * Values that need the file's own variables (`$(PKGS)`) cannot be read
 * statically: such a flag is left at Go's default and the reason is logged.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface GoCoverageSetup {
  coverpkg?: string;
  covermode?: 'set' | 'count' | 'atomic';
  tags?: string;
  /** Where it was found (`Makefile:60`), for the log. Undefined: Go's defaults. */
  source?: string;
  /** Flags that were there but could not be read (a variable). */
  unresolved?: string[];
}

/** Files that may hold the coverage command, in the order they are read (relative to the module root). */
const CANDIDATES = [
  'Makefile', 'GNUmakefile', 'makefile', 'Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml', 'taskfile.yaml',
  'justfile', 'Justfile', '.justfile', 'Magefile.go', 'magefile.go',
];
const DIR_CANDIDATES: [string, RegExp][] = [
  ['.', /\.mk$/],
  ['scripts', /\.(sh|bash|mk)$/],
  ['script', /\.(sh|bash)$/],
  ['hack', /\.(sh|bash)$/],
  ['.github/workflows', /\.ya?ml$/],
];
const CI_FILES = ['.gitlab-ci.yml', '.circleci/config.yml', 'azure-pipelines.yml', '.travis.yml', 'bitbucket-pipelines.yml'];

/** Lines (backslash continuations joined) that run `go test` with a coverage flag. */
export function coverageCommands(text: string): { line: number; command: string }[] {
  const out: { line: number; command: string }[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let cmd = lines[i];
    while (/\\\s*$/.test(cmd) && i + 1 < lines.length) { cmd = cmd.replace(/\\\s*$/, ' ') + lines[++i]; }
    if (/^\s*#/.test(cmd)) { continue; }
    // A word-by-word look (no backtracking regex over the whole line): `go … test`, `$(GO) test`, richgo, gotestsum.
    const words = cmd.split('#')[0].split(/\s+/);
    const goAt = words.findIndex((w) => /^(go|\$\(GO\)|\$\{GO\}|\$GO|richgo|gotest)$/.test(w.replace(/^[@-]+/, '')));
    const runsTests = (goAt >= 0 && words.slice(goAt + 1).includes('test')) || words.some((w) => /^gotestsum$/.test(w));
    if (runsTests && /\s-(cover(profile|pkg|mode)?)(\s|=|$)/.test(cmd)) { out.push({ line: start + 1, command: cmd.trim() }); }
  }
  return out;
}

/** The coverage flags of one command line. */
export function parseCoverageFlags(command: string): Omit<GoCoverageSetup, 'source'> {
  const setup: Omit<GoCoverageSetup, 'source'> = {};
  const unresolved: string[] = [];
  const flag = (name: string): string | undefined => {
    const m = new RegExp(`\\s--?${name}(?:=|\\s+)("([^"]*)"|'([^']*)'|([^\\s;|&]+))`).exec(` ${command}`);
    return m ? (m[2] ?? m[3] ?? m[4]) : undefined;
  };
  const dynamic = (v: string) => /[$`]|\{\{/.test(v);
  const pkg = flag('coverpkg');
  if (pkg !== undefined) { if (dynamic(pkg)) { unresolved.push(`-coverpkg=${pkg}`); } else { setup.coverpkg = pkg; } }
  const mode = flag('covermode');
  if (mode !== undefined) {
    if (mode === 'set' || mode === 'count' || mode === 'atomic') { setup.covermode = mode; } else { unresolved.push(`-covermode=${mode}`); }
  } else if (/\s-race(\s|$)/.test(` ${command} `)) {
    setup.covermode = 'atomic';
  }
  const tags = flag('tags');
  if (tags !== undefined) { if (dynamic(tags)) { unresolved.push(`-tags=${tags}`); } else { setup.tags = tags; } }
  if (unresolved.length > 0) { setup.unresolved = unresolved; }
  return setup;
}

/** The project's coverage setup (see the module comment); Go's defaults when none is found. */
export function goCoverageSetup(moduleRoot: string): GoCoverageSetup {
  const files: string[] = [];
  for (const f of CANDIDATES) { files.push(path.join(moduleRoot, f)); }
  for (const [dir, re] of DIR_CANDIDATES) {
    try {
      for (const f of fs.readdirSync(path.join(moduleRoot, dir)).sort()) { if (re.test(f)) { files.push(path.join(moduleRoot, dir, f)); } }
    } catch { /* none */ }
  }
  for (const f of CI_FILES) { files.push(path.join(moduleRoot, f)); }
  for (const file of files) {
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const [first] = coverageCommands(text);
    if (!first) { continue; }
    return { ...parseCoverageFlags(first.command), source: `${path.relative(moduleRoot, file).split(path.sep).join('/')}:${first.line}` };
  }
  return {};
}
