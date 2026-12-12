/**
 * Static discovery for Go: the runner's `_test.go` scanner (no Go needed),
 * so the Explorer and the gutter show a module's tests before anything runs.
 * `go list` replaces the file list at Start and the results reconcile the tree.
 *
 *  - a top-level test with subtests is a suite: its literal `t.Run("…")`
 *    calls nested as written; dynamic ones (table-driven) appear when it
 *    runs (until then the suite may be empty). Its own result (Go's parent
 *    status) is applied to the suite (TestCaseRunResult.isSuite);
 *  - a testify suite (`suite.Run(t, new(S))`) is a suite of `S`'s `Test*`
 *    methods, wherever in the package they are declared;
 *  - fuzz targets and examples with output are tests; benchmarks are left out
 *    (`go test` runs them only with `-bench`);
 *  - files of nested modules (their own projects) and of folders `go test`
 *    skips (`vendor/`, `testdata/`, `.x`, `_x`) are left out.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GoSubtest, goSkipsDir, isGoTestFile, nestedGoModules, scanGoTestFile, GoTestFileInfo } from '@live-test-runner/runner';
import { DiscoveredStructure, DiscoveredSuite, DiscoveredTest, TestFileDiscoverer } from './TestFileDiscoverer';

/** One file's tests as the Explorer's structure. `siblings`: the package's other test files (testify methods). */
export function goStructure(info: GoTestFileInfo, siblings: GoTestFileInfo[] = []): DiscoveredStructure {
  const rootTests: DiscoveredTest[] = [];
  const suites: DiscoveredSuite[] = [];
  for (const t of info.tests) {
    if (t.kind === 'benchmark') { continue; }
    let children: GoSubtest[] = t.subtests;
    if (t.suiteType) {
      const methods = [info, ...siblings].flatMap((f) => f.methods.get(t.suiteType!) ?? []);
      // Methods of another file have no line in this one.
      const own = new Set((info.methods.get(t.suiteType) ?? []).map((m) => m.name));
      children = [...children, ...methods.map((m) => ({ name: m.name, line: own.has(m.name) ? m.line : t.line, children: m.subtests, dynamic: m.dynamic }))];
    }
    // Subtests (literal, or only known when it runs): a suite — the run fills in the dynamic ones.
    if (children.length > 0 || t.dynamic) {
      suites.push(toSuite(t.name, t.line, children, ''));
    } else {
      rootTests.push({ name: t.name, line: t.line, fullName: t.name });
    }
  }
  return { suites, rootTests };
}

function toSuite(name: string, line: number, children: GoSubtest[], prefix: string): DiscoveredSuite {
  const fullName = prefix ? `${prefix} ${name}` : name;
  const suite: DiscoveredSuite = { name, line, tests: [], children: [], isSharedVars: false, sharedVarNames: [] };
  for (const c of children) {
    if (c.children.length > 0 || c.dynamic) {
      suite.children.push(toSuite(c.name, c.line, c.children, fullName));
    } else {
      suite.tests.push({ name: c.name, line: c.line, fullName: `${fullName} ${c.name}` });
    }
  }
  return suite;
}

/** Go's discoverer: every `_test.go` file of the module (nested modules left out). */
export function goDiscoverer(): TestFileDiscoverer {
  /** Nested module folders of the project last asked for (their tests belong to them). */
  let nested: string[] = [];
  let projectRoot: string | undefined;
  let excludeGlob = BASE_EXCLUDE;
  const insideNested = (fp: string) => nested.some((d) => fp === d || fp.startsWith(d + path.sep));
  return {
    patterns: (root) => {
      projectRoot = root;
      nested = nestedGoModules(root, 8);
      const rel = nested.map((d) => path.relative(root, d).split(path.sep).join('/')).filter((r) => r && !r.startsWith('..'));
      excludeGlob = rel.length > 0 ? `{${[...BASE_PARTS, ...rel.map((r) => `${r}/**`)].join(',')}}` : BASE_EXCLUDE;
      return ['**/*_test.go'];
    },
    exclude: BASE_EXCLUDE,
    excludeFor: () => excludeGlob,
    accepts: (fp) => isGoTestFile(fp) && !insideNested(fp) && !skippedFolder(fp, projectRoot),
    discover: (source, fp) => {
      const info = scanGoTestFile(source);
      const needsSiblings = info.tests.some((t) => t.suiteType);
      return goStructure(info, needsSiblings ? siblingInfos(fp) : []);
    },
    testsLabel: 'Go tests',
  };
}

const BASE_PARTS = ['**/vendor/**', '**/testdata/**', '**/node_modules/**', '**/.*/**', '**/_*/**'];
const BASE_EXCLUDE = `{${BASE_PARTS.join(',')}}`;

/** A folder between the project root and the file that `go test ./...` skips (`.x`, `_x`, vendor, testdata). */
function skippedFolder(fp: string, root: string | undefined): boolean {
  if (!root) { return false; }
  const rel = path.relative(root, path.dirname(fp));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { return false; }
  return rel.split(/[\\/]/).some((part) => part.length > 0 && goSkipsDir(part));
}

/** The package's other test files, scanned (testify methods may live there). */
function siblingInfos(file: string): GoTestFileInfo[] {
  const dir = path.dirname(file);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: GoTestFileInfo[] = [];
  for (const n of names) {
    const p = path.join(dir, n);
    if (p === file || !isGoTestFile(p)) { continue; }
    try { out.push(scanGoTestFile(fs.readFileSync(p, 'utf8'))); } catch { /* unreadable */ }
  }
  return out;
}
