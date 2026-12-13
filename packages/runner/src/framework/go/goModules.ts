/**
 * Go projects on disk: modules (`go.mod`), workspaces (`go.work`) and the
 * folders `go test ./...` walks.
 *
 * A Go project is a module: `go test ./...` run in its root tests every
 * package of the module and stops at nested modules (each is a project of
 * its own), `vendor/`, `testdata/` and folders starting with `.` or `_` —
 * the same folders skipped here. A `go.work` lists modules; each one with
 * tests is a project.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Folders `go test ./...` never enters, plus dependency folders of other languages. */
const GO_SKIP_DIRS = new Set(['vendor', 'testdata', 'node_modules']);
/** How deep a folder is searched for modules (`services/api/go.mod`). */
export const GO_SCAN_DEPTH = 4;
/** Folder visits per search (a huge tree is cut short instead of stalling activation). */
const MAX_VISITS = 20_000;

/** Go skips `.git`, `_tools`, `vendor`, `testdata`. */
export function goSkipsDir(name: string): boolean {
  return name.startsWith('.') || name.startsWith('_') || GO_SKIP_DIRS.has(name);
}

export function isGoModule(dir: string): boolean {
  return isFile(path.join(dir, 'go.mod'));
}

/**
 * Whether the module (or package tree) at `root` has a `_test.go` file in a
 * folder `go test ./...` reaches. Stops at the first one.
 */
export function hasGoTestFiles(root: string): boolean {
  let visits = 0;
  const walk = (dir: string, top: boolean): boolean => {
    if (++visits > MAX_VISITS) { return false; }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    if (!top && entries.some((e) => e.isFile() && e.name === 'go.mod')) { return false; } // a nested module
    if (entries.some((e) => e.isFile() && e.name.endsWith('_test.go') && !e.name.startsWith('.') && !e.name.startsWith('_'))) { return true; }
    for (const e of entries) {
      if (e.isDirectory() && !goSkipsDir(e.name) && walk(path.join(dir, e.name), false)) { return true; }
    }
    return false;
  };
  return walk(root, true);
}

/** The module folders a `go.work` uses (`use ./a`, `use ( ./b ./c )`), absolute. */
export function goWorkUses(dir: string): string[] {
  let text: string;
  try { text = fs.readFileSync(path.join(dir, 'go.work'), 'utf8'); } catch { return []; }
  const uses: string[] = [];
  const clean = text.replace(/\/\/.*$/gm, '');
  const block = /\buse\s*\(([^)]*)\)/g;
  for (let m = block.exec(clean); m; m = block.exec(clean)) {
    for (const tok of m[1].split(/\s+/).filter(Boolean)) { uses.push(unq(tok)); }
  }
  const single = /^\s*use\s+([^\s(][^\s]*)/gm;
  for (let m = single.exec(clean); m; m = single.exec(clean)) { uses.push(unq(m[1])); }
  return [...new Set(uses.map((u) => path.resolve(dir, u)))].filter((d) => isGoModule(d));
}

/**
 * Modules below `folder` (nearest first, at most {@link GO_SCAN_DEPTH} deep),
 * including modules nested in other modules (each is its own project).
 * `folder` itself is not included.
 */
export function nestedGoModules(folder: string, depth = GO_SCAN_DEPTH): string[] {
  const found: string[] = [];
  let level = [folder];
  let visits = 0;
  for (let d = 1; d <= depth && level.length > 0; d++) {
    const next: string[] = [];
    for (const dir of level) {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory() || goSkipsDir(e.name) || e.name === 'node_modules') { continue; }
        if (++visits > MAX_VISITS) { return found; }
        const child = path.join(dir, e.name);
        if (isGoModule(child)) { found.push(child); }
        next.push(child);
      }
    }
    level = next;
  }
  return found;
}

/** Whether a `.go` path is a test file Go would compile (`x_test.go`, not `.x_test.go` / `_x_test.go`). */
export function isGoTestFile(filePath: string): boolean {
  const name = path.basename(filePath);
  return name.endsWith('_test.go') && !name.startsWith('.') && !name.startsWith('_');
}

function unq(s: string): string {
  return s.replace(/^"(.*)"$/, '$1').replace(/^`(.*)`$/, '$1');
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}
