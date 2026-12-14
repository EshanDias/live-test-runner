import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scanGoTestFile, goSubtestName, hasTestPrefix, unquote } from '../src/framework/go/goTestFiles';
import { goLevels, goRunPattern, goSkipPattern, goTestName, quoteMeta } from '../src/framework/go/goNames';
import { GoEvent, GoPackageResult, GoTestStream, goTreeOf, toFileResults } from '../src/framework/go/goTestJson';
import { asSetMode, goFunctions, goProfileToIstanbul, parseCoverInstrumented, parseGoProfile } from '../src/framework/go/goCoverProfile';
import { coverageCommands, goCoverageSetup, parseCoverageFlags } from '../src/framework/go/goCoverageSetup';
import { goWorkUses, hasGoTestFiles, isGoTestFile, nestedGoModules } from '../src/framework/go/goModules';
import { buildTagsOf, GoModulePackages, parseGoList } from '../src/framework/go/goPackages';
import { goTraceHookSource, goTraceHookStub, instrumentGoTestFile, readGoTrace, writeGoOverlay, GO_HOOK_FILE } from '../src/framework/go/goTraceHook';
import { goCandidates, goSupportsTrace, unsupportedGoReason, GoInfo } from '../src/framework/go/goToolchain';
import { findTestProjects, goProjectsInFolder } from '../src/framework/projectDiscovery';
import { projectFrameworks } from '../src/framework/frameworkRouting';
import { FrameworkRegistry } from '../src/framework/FrameworkRegistry';

function tree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltr go '));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

const goInfo = (over: Partial<GoInfo> = {}): GoInfo => ({ go: '/usr/local/go/bin/go', version: '1.27.5', goroot: '/usr/local/go', gotooldir: '', goflags: '', gowork: '', ...over });

describe('Go test files (static scan)', () => {
  const src = `package calc

import (
	"testing"
	"github.com/stretchr/testify/suite"
)

// TestNotHere is in a comment: func TestFake(t *testing.T) {}
var s = "func TestInString(t *testing.T) {"

func TestAdd(t *testing.T) {
	if Add(1, 2) != 3 {
		t.Fatal("bad")
	}
}

func TestTable(t *testing.T) {
	t.Run("one plus one", func(t *testing.T) {
		t.Run("deep", func(t *testing.T) {})
	})
	t.Run("one plus one", func(t *testing.T) {})
	t.Run(\`raw name\`, func(t *testing.T) {})
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {})
	}
}

func Testlower(t *testing.T) {}
func helper(t *testing.T) {}

func BenchmarkAdd(b *testing.B) {}

func FuzzAdd(f *testing.F) { f.Fuzz(func(t *testing.T, a int) {}) }

func ExampleAdd() {
	// Output: 3
}

func ExampleNoOutput() {}

func TestMain(m *testing.M) { m.Run() }

type CalcSuite struct{ suite.Suite }

func TestCalcSuite(t *testing.T) { suite.Run(t, new(CalcSuite)) }

func (s *CalcSuite) TestSum() {
	s.Run("small", func() {})
}

func (s *CalcSuite) helper() {}
`;
  const info = scanGoTestFile(src);

  it('finds tests, fuzz targets, benchmarks and examples with output — not comments, strings, helpers or lower-case names', () => {
    expect(info.packageName).toBe('calc');
    expect(info.tests.map((t) => [t.name, t.kind])).toEqual([
      ['TestAdd', 'test'], ['TestTable', 'test'], ['BenchmarkAdd', 'benchmark'], ['FuzzAdd', 'fuzz'], ['ExampleAdd', 'example'], ['TestCalcSuite', 'test'],
    ]);
    expect(info.tests.find((t) => t.name === 'TestAdd')?.line).toBe(11);
  });

  it('reads literal t.Run subtests as Go names them (spaces → _, repeats #01), nested, and marks dynamic ones', () => {
    const t = info.tests.find((x) => x.name === 'TestTable')!;
    expect(t.subtests.map((s) => s.name)).toEqual(['one_plus_one', 'one_plus_one#01', 'raw_name']);
    expect(t.subtests[0].children.map((s) => s.name)).toEqual(['deep']);
    expect(t.subtests[0].line).toBe(18);
    expect(t.dynamic).toBe(true);
  });

  it('knows TestMain, testify suites and their Test methods', () => {
    expect(info.testMain?.line).toBe(41);
    expect(info.tests.find((t) => t.name === 'TestCalcSuite')?.suiteType).toBe('CalcSuite');
    expect(info.methods.get('CalcSuite')?.map((m) => m.name)).toEqual(['TestSum']);
    expect(info.methods.get('CalcSuite')?.[0].subtests.map((s) => s.name)).toEqual(['small']);
  });

  it('follows Go naming rules', () => {
    expect(hasTestPrefix('Test', 'Test')).toBe(true);
    expect(hasTestPrefix('TestX', 'Test')).toBe(true);
    expect(hasTestPrefix('Test_x', 'Test')).toBe(true);
    expect(hasTestPrefix('Testx', 'Test')).toBe(false);
    expect(goSubtestName('a b\tc')).toBe('a_b_c');
    expect(goSubtestName('bell\x07')).toBe('bell\\x07');
    expect(unquote('"a\\tb\\"c"')).toBe('a\tb"c');
  });

  it('never throws on code it does not understand', () => {
    expect(() => scanGoTestFile('package x\nfunc TestA(t *testing.T) {\n t.Run(')).not.toThrow();
    expect(scanGoTestFile('').tests).toEqual([]);
  });
});

describe('Go names ⇄ -run / -skip', () => {
  it('splits stored names into Go levels (a level may hold a slash)', () => {
    expect(goLevels('TestA sub deep')).toEqual(['TestA', 'sub', 'deep']);
    expect(goLevels('TestA a/b')).toEqual(['TestA', 'a', 'b']);
    expect(goTestName('TestA sub')).toBe('TestA/sub');
  });

  it('builds exact patterns for top-level tests and siblings, escaping regexp characters', () => {
    expect(goRunPattern(['TestA', 'TestB'])).toBe('^(TestA|TestB)$');
    expect(goRunPattern(['TestT neg', 'TestT neg#01'])).toBe('^(TestT)$/^(neg|neg#01)$');
    expect(goRunPattern(['TestT a.b(c)'])).toBe('^(TestT)$/^(a\\.b\\(c\\))$');
    expect(quoteMeta('a+b*?')).toBe('a\\+b\\*\\?');
  });

  it('runs whole top-level tests when depths differ (a pattern cannot mix them)', () => {
    expect(goRunPattern(['TestA', 'TestC sub'])).toBe('^(TestA|TestC)$');
    expect(goRunPattern([])).toBeUndefined();
  });

  it('skips the shallowest ignored names', () => {
    expect(goSkipPattern(['TestT neg'])).toBe('^(TestT)$/^(neg)$');
    expect(goSkipPattern(['TestT neg', 'TestT neg deeper'])).toBe('^(TestT)$/^(neg)$');
    expect(goSkipPattern([])).toBeUndefined();
  });
});

function feed(events: GoEvent[]): GoPackageResult[] {
  const done: GoPackageResult[] = [];
  const s = new GoTestStream({ onPackage: (p) => done.push(p) });
  for (const e of events) { s.line(JSON.stringify(e)); }
  done.push(...s.finish());
  return done;
}

const P = 'example.com/m/calc';

describe('go test -json events', () => {
  it('collects tests, subtests, output and failures (frames left out); children before parents', () => {
    const [pkg] = feed([
      { Action: 'start', Package: P },
      { Action: 'run', Package: P, Test: 'TestA' },
      { Action: 'output', Package: P, Test: 'TestA', Output: '=== RUN   TestA\n', OutputType: 'frame' },
      { Action: 'output', Package: P, Test: 'TestA', Output: 'hello\n' },
      { Action: 'pass', Package: P, Test: 'TestA', Elapsed: 0.01 },
      { Action: 'run', Package: P, Test: 'TestT' },
      { Action: 'run', Package: P, Test: 'TestT/neg' },
      { Action: 'output', Package: P, Test: 'TestT/neg', Output: '    calc_test.go:25: want 5\n', OutputType: 'error' },
      { Action: 'fail', Package: P, Test: 'TestT/neg', Elapsed: 0 },
      { Action: 'fail', Package: P, Test: 'TestT', Elapsed: 0 },
      { Action: 'run', Package: P, Test: 'TestS' },
      { Action: 'skip', Package: P, Test: 'TestS', Elapsed: 0 },
      { Action: 'output', Package: P, Output: 'FAIL\texample.com/m/calc\t0.3s\n', OutputType: 'frame' },
      { Action: 'fail', Package: P, Elapsed: 0.3 },
    ]);
    expect(pkg.status).toBe('failed');
    const results = toFileResults(pkg, ['/m/calc/calc_test.go'], (n) => ({ file: '/m/calc/calc_test.go', line: n === 'TestA' ? 3 : 9 }));
    expect(results).toHaveLength(1);
    const cases = results[0].testCases;
    expect(cases.map((c) => [c.fullName, c.status])).toEqual([
      ['TestA', 'passed'], ['TestT neg', 'failed'], ['TestT', 'failed'], ['TestS', 'skipped'],
    ]);
    expect(cases[1]).toMatchObject({ ancestorTitles: ['TestT'], title: 'neg', failureMessages: ['calc_test.go:25: want 5'] });
    expect(cases[0]).toMatchObject({ duration: 10, location: { line: 3, column: 1 } });
    expect(results[0].consoleOutput).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: 'hello', scope: 'test', scopeName: 'TestA' }),
      expect.objectContaining({ message: 'calc_test.go:25: want 5', type: 'error', scopeName: 'TestT neg' }),
    ]));
  });

  it('a panic ends the binary: tests that never reported are failed with the reason', () => {
    const [pkg] = feed([
      { Action: 'start', Package: P },
      { Action: 'run', Package: P, Test: 'TestA' },
      { Action: 'output', Package: P, Test: 'TestA', Output: 'panic: boom\n' },
      { Action: 'fail', Package: P, Test: 'TestA', Elapsed: 0 },
      { Action: 'fail', Package: P, Elapsed: 0.1 },
    ]);
    const [fr] = toFileResults(pkg, ['/a_test.go'], () => ({ file: '/a_test.go', line: 1 }), undefined, () => [{ name: 'TestA', line: 1 }, { name: 'TestB', line: 9 }]);
    expect(fr.testCases.map((c) => [c.fullName, c.status])).toEqual([['TestA', 'failed'], ['TestB', 'failed']]);
    expect(fr.testCases[1].failureMessages[0]).toMatch(/Did not run: the test binary crashed in TestA \(panic: boom\)/);
  });

  it('a -timeout stops the running test without its own event: it is failed with the timeout', () => {
    const [pkg] = feed([
      { Action: 'start', Package: P },
      { Action: 'run', Package: P, Test: 'TestHang' },
      { Action: 'output', Package: P, Test: 'TestHang', Output: 'panic: test timed out after 3s\n' },
      { Action: 'fail', Package: P, Elapsed: 3 },
    ]);
    expect(pkg.crash).toMatch(/test timed out after 3s/);
    expect(pkg.tests.get('TestHang')?.status).toBe('failed');
  });

  it('build failures fail every asked file with the compiler errors', () => {
    const [pkg] = feed([
      { ImportPath: `${P} [${P}.test]`, Action: 'build-output', Output: `# ${P} [${P}.test]\n` },
      { ImportPath: `${P} [${P}.test]`, Action: 'build-output', Output: 'calc/calc_test.go:3:40: cannot use "s" as int\n' },
      { ImportPath: `${P} [${P}.test]`, Action: 'build-fail' },
      { Action: 'start', Package: P },
      { Action: 'output', Package: P, Output: `FAIL\t${P} [build failed]\n`, OutputType: 'frame' },
      { Action: 'fail', Package: P, Elapsed: 0, FailedBuild: `${P} [${P}.test]` },
    ]);
    const [fr] = toFileResults(pkg, ['/a_test.go'], () => undefined);
    expect(fr.status).toBe('failed');
    expect(fr.failureMessage).toBe('The package did not build:\ncalc/calc_test.go:3:40: cannot use "s" as int');
  });

  it('places tests by the file declaring their top-level function and drops tests of files not asked for', () => {
    const [pkg] = feed([
      { Action: 'run', Package: P, Test: 'TestA' }, { Action: 'pass', Package: P, Test: 'TestA' },
      { Action: 'run', Package: P, Test: 'TestB' }, { Action: 'pass', Package: P, Test: 'TestB' },
      { Action: 'pass', Package: P },
    ]);
    const locate = (n: string) => ({ file: n === 'TestA' ? '/a_test.go' : '/b_test.go' });
    const results = toFileResults(pkg, ['/a_test.go'], locate);
    expect(results.map((r) => [r.testFilePath, r.testCases.map((c) => c.title)])).toEqual([['/a_test.go', ['TestA']]]);
  });

  it('builds the tree from the names that ran (a level may hold a slash)', () => {
    const t = goTreeOf(['TestE', 'TestE/nested/slash_name', 'TestE/nested/slash_name/deep']);
    expect(t.get('TestE/nested/slash_name')).toEqual({ ancestors: ['TestE'], title: 'nested/slash_name' });
    expect(t.get('TestE/nested/slash_name/deep')).toEqual({ ancestors: ['TestE', 'nested/slash_name'], title: 'deep' });
  });

  it('keeps non-JSON lines (go errors before any package ran)', () => {
    const s = new GoTestStream();
    s.line('go: updates to go.mod needed');
    expect(s.stray).toEqual(['go: updates to go.mod needed']);
  });
});

describe('Go coverage profiles', () => {
  const text = `mode: set
example.com/m/calc/calc.go:5.24,6.11 1 1
example.com/m/calc/calc.go:6.11,8.3 2 0
example.com/m/calc/calc.go:9.2,9.14 1 1
`;
  it('merges repeated blocks as Go does (max in set mode, sum otherwise)', () => {
    const set = parseGoProfile(text, text.replace('9.14 1 1', '9.14 1 0').replace('8.3 2 0', '8.3 2 1'));
    expect(set.files.get('example.com/m/calc/calc.go')!.map((b) => b.count)).toEqual([1, 1, 1]);
    const count = parseGoProfile(text.replace('mode: set', 'mode: count'), text.replace('mode: set', 'mode: count'));
    expect(count.files.get('example.com/m/calc/calc.go')!.map((b) => b.count)).toEqual([2, 0, 2]);
    expect(asSetMode(count).files.get('example.com/m/calc/calc.go')!.map((b) => b.count)).toEqual([1, 0, 1]);
  });

  it('becomes istanbul statements weighted like go tool cover, with functions from the source', () => {
    const source = 'package calc\n\nimport "fmt"\n\nfunc Add(a, b int) int {\n\tif a < 0 {\n\t\treturn 0\n\t}\n\treturn a + b\n}\n';
    const out = goProfileToIstanbul(parseGoProfile(text), (ip) => (ip === 'example.com/m/calc' ? '/m/calc' : undefined), () => source);
    const fc = out[path.join('/m/calc', 'calc.go')];
    expect(Object.keys(fc.statementMap)).toHaveLength(4); // 1 + 2 + 1 statements
    expect(Object.values(fc.s)).toEqual([1, 0, 0, 1]);
    expect(fc.statementMap['0']).toEqual({ start: { line: 5, column: 23 }, end: { line: 6, column: 10 } });
    expect(Object.values(fc.fnMap).map((f) => f.name)).toEqual(['Add']);
    expect(fc.f['0']).toBe(1);
  });

  it('reads a file\'s blocks from go tool cover -mode=set output (nothing run)', () => {
    const out = 'var GoCover = struct {\n} {\n\tPos: [3 * 3]uint32{\n\t\t6, 6, 0xb0002, // [0]\n\t\t9, 9, 0xe0002, // [1]\n\t\t7, 8, 0x10003, // [2]\n\t},\n\tNumStmt: [3]uint16{\n\t\t1, // 0\n\t\t1, // 1\n\t\t2, // 2\n\t},\n}\n';
    const p = parseCoverInstrumented(out, 'x/calc.go');
    expect(p.files.get('x/calc.go')).toEqual([
      { startLine: 6, endLine: 6, startCol: 2, endCol: 11, stmts: 1, count: 0 },
      { startLine: 7, endLine: 8, startCol: 3, endCol: 1, stmts: 2, count: 0 },
      { startLine: 9, endLine: 9, startCol: 2, endCol: 14, stmts: 1, count: 0 },
    ]);
  });

  it('finds functions and methods with their line ranges', () => {
    expect(goFunctions('package x\nfunc A() interface{} {\n\treturn nil\n}\nfunc (s *S) B() {}\n')).toEqual([
      { name: 'A', start: 2, end: 4 }, { name: 'S.B', start: 5, end: 5 },
    ]);
  });
});

describe('the project\'s coverage setup', () => {
  it('reads the go test line of a Makefile (continuations, $(GO), -race → atomic)', () => {
    const mk = 'test:\n\t$(GO) test -race \\\n\t\t-coverprofile=cover.out -coverpkg=./... ./...\n';
    expect(coverageCommands(mk)).toHaveLength(1);
    expect(parseCoverageFlags(coverageCommands(mk)[0].command)).toEqual({ coverpkg: './...', covermode: 'atomic' });
  });

  it('reads gotestsum -- flags and tags; variables are reported as unresolved', () => {
    expect(parseCoverageFlags('gotestsum -- -covermode=count -coverprofile=c.out -tags integration ./...')).toEqual({ covermode: 'count', tags: 'integration' });
    expect(parseCoverageFlags('go test -coverpkg=$(PKGS) -cover ./...')).toEqual({ unresolved: ['-coverpkg=$(PKGS)'] });
  });

  it('looks in Makefiles, scripts and CI workflows, in that order; none = Go defaults', () => {
    const dir = tree({
      'go.mod': 'module m\n',
      '.github/workflows/ci.yml': 'steps:\n  - run: go test -covermode=atomic -coverprofile=c.out ./...\n',
    });
    expect(goCoverageSetup(dir)).toEqual({ covermode: 'atomic', source: '.github/workflows/ci.yml:2' });
    fs.writeFileSync(path.join(dir, 'Makefile'), 'cover:\n\tgo test -coverprofile=c.out -coverpkg=./pkg/... ./...\n');
    expect(goCoverageSetup(dir)).toEqual({ coverpkg: './pkg/...', source: 'Makefile:2' });
    expect(goCoverageSetup(tree({ 'go.mod': 'module m\n', Makefile: 'test:\n\tgo test ./...\n' }))).toEqual({});
  });
});

describe('Go modules and projects', () => {
  it('finds test files the way go test ./... walks (not vendor, testdata, _ or . folders, not nested modules)', () => {
    expect(hasGoTestFiles(tree({ 'go.mod': 'module m\n', 'a/a_test.go': 'package a' }))).toBe(true);
    expect(hasGoTestFiles(tree({ 'go.mod': 'module m\n', 'vendor/x/x_test.go': '', 'testdata/y_test.go': '', '_old/z_test.go': '', 'sub/go.mod': 'module s\n', 'sub/s_test.go': '' }))).toBe(false);
    expect(isGoTestFile('/a/b_test.go')).toBe(true);
    expect(isGoTestFile('/a/_b_test.go')).toBe(false);
  });

  it('reads go.work use directives', () => {
    const dir = tree({ 'go.work': 'go 1.22\n\nuse (\n\t./api // the API\n\t"./cli"\n)\nuse ./tools\n', 'api/go.mod': 'module api\n', 'cli/go.mod': 'module cli\n', 'tools/go.mod': 'module tools\n' });
    expect(goWorkUses(dir).map((d) => path.basename(d)).sort()).toEqual(['api', 'cli', 'tools']);
  });

  it('every module with tests is a project: the folder, nested modules, go.work members; a module at a JS root is mixed into it', () => {
    const dir = tree({
      'go.mod': 'module github.com/x/root/v2\n', 'a_test.go': 'package root',
      'tools/go.mod': 'module github.com/x/tools\n', 'tools/t_test.go': 'package tools',
      'empty/go.mod': 'module e\n', 'empty/e.go': 'package e',
    });
    const projects = goProjectsInFolder(dir);
    expect(projects.map((p) => [p.name, p.framework])).toEqual([['root', 'go'], ['tools', 'go']]);
    expect(findTestProjects([dir]).map((p) => p.name).sort()).toEqual(['root', 'tools']);
    const mixed = tree({ 'package.json': JSON.stringify({ devDependencies: { jest: '29' } }), 'go.mod': 'module m\n', 'x_test.go': 'package m' });
    expect(projectFrameworks(mixed, 'jest')).toMatchObject({ frameworks: ['jest', 'go'], mixed: true });
    expect(findTestProjects([mixed]).map((p) => p.framework)).toEqual(['jest']);
    expect(nestedGoModules(dir).map((d) => path.basename(d)).sort()).toEqual(['empty', 'tools']);
  });

  it('the registry knows Go, below every other family', () => {
    expect(FrameworkRegistry.default().get('go')?.family).toBe('go');
  });
});

describe('go list', () => {
  it('parses concatenated JSON objects and maps folders, test files and test dependencies', () => {
    const out = `{
	"ImportPath": "m/a",
	"Name": "a",
	"Dir": "/m/a",
	"GoFiles": ["a.go"],
	"TestGoFiles": ["a_test.go"],
	"Imports": ["m/b"]
}
{
	"ImportPath": "m/b",
	"Name": "b",
	"Dir": "/m/b",
	"GoFiles": ["b.go"],
	"Imports": ["fmt", "m/c"]
}
{
	"ImportPath": "m/c",
	"Name": "c",
	"Dir": "/m/c",
	"GoFiles": ["c.go"],
	"XTestGoFiles": ["c_x_test.go"],
	"Error": { "Err": "brace } in a string" }
}
`;
    const pkgs = parseGoList(out);
    expect(pkgs.map((p) => p.ImportPath)).toEqual(['m/a', 'm/b', 'm/c']);
    const mod = new GoModulePackages('/m', pkgs);
    expect(mod.testFiles()).toEqual([path.join('/m/a', 'a_test.go'), path.join('/m/c', 'c_x_test.go')]);
    expect(mod.testPackagesDependingOn('/m/c').map((p) => p.ImportPath)).toEqual(['m/a', 'm/c']);
    expect(mod.testPackagesDependingOn('/m/b').map((p) => p.ImportPath)).toEqual(['m/a']);
    expect(mod.packageOf('/m/a/a.go')?.ImportPath).toBe('m/a');
  });

  it('joins build tags from flags and settings', () => {
    expect(buildTagsOf(['-race', '-tags=integration,e2e'], 'slow')).toBe('slow,integration,e2e');
    expect(buildTagsOf(['-tags', 'x'])).toBe('x');
  });
});

describe('the per-test coverage hook', () => {
  it('inserts one call on each test\'s opening line (no wrapper: the test sees the same stack), names unnamed parameters, brackets examples', () => {
    const src = 'package calc\n\nimport "testing"\n\nfunc TestA(t *testing.T) {\n\tt.Log("a")\n}\n\nfunc TestB(*testing.T) {}\n\nfunc Test_c(_ *testing.T) {\n}\n\nfunc FuzzD(f *testing.F) {}\n\nfunc ExampleE() {\n\t// Output:\n}\n\nfunc TestMain(m *testing.M) { m.Run() }\n\nfunc helper(t *testing.T) {}\n\nfunc BenchmarkF(b *testing.B) {}\n';
    const out = instrumentGoTestFile(src)!;
    expect(out.split('\n').length).toBe(src.split('\n').length);
    expect(out).toContain('func TestA(t *testing.T) { ltrStart(t, "TestA");\n');
    expect(out).toContain('func TestB(ltrT *testing.T) { ltrStart(ltrT, "TestB");}');
    expect(out).toContain('func Test_c(ltrT *testing.T) { ltrStart(ltrT, "Test_c");\n');
    expect(out).toContain('func FuzzD(f *testing.F) { ltrStart(f, "FuzzD");}');
    expect(out).toContain('func ExampleE() { ltrStartEx("ExampleE"); defer ltrEndEx("ExampleE");\n');
    expect(out).toContain('func TestMain(m *testing.M) { m.Run() }');
    expect(out).toContain('func helper(t *testing.T) {}');
    expect(out).toContain('func BenchmarkF(b *testing.B) {}');
    expect(instrumentGoTestFile('package x\n\nfunc helper() {}\n')).toBeUndefined();
  });

  it('generates the hook (linkname to ProcessCoverTestDir, a Cleanup per test) and the external test package\'s stub', () => {
    const hook = goTraceHookSource('calc', 'p0');
    expect(hook).toMatch(/^package calc$/m);
    expect(hook).toMatch(/go:linkname ltrProcessCoverTestDir internal\/coverage\/cfile\.ProcessCoverTestDir/);
    expect(hook).toMatch(/c\.Cleanup\(func\(\) \{ ltrFinish\(name\) \}\)/);
    expect(hook).not.toMatch(/TestMain/);
    expect(goTraceHookStub('calc_test', 'example.com/m/calc')).toMatch(/go:linkname ltrStart example\.com\/m\/calc\.ltrStart/);
  });

  it('writes the overlay (hook, stub, instrumented test files; nothing in the project) and reads the trace index back', () => {
    const proj = tree({ 'calc/a_test.go': 'package calc\n\nimport "testing"\n\nfunc TestA(t *testing.T) {}\n', 'calc/x_test.go': 'package calc_test\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n' });
    const session = fs.mkdtempSync(path.join(os.tmpdir(), 'ltr go session '));
    const { overlay, keys } = writeGoOverlay(path.join(session, 'ov'), [
      { dir: path.join(proj, 'calc'), importPath: 'example.com/m/calc', internalName: 'calc', xtestName: 'calc_test', testFiles: [path.join(proj, 'calc/a_test.go'), path.join(proj, 'calc/x_test.go')] },
    ]);
    const replace = JSON.parse(fs.readFileSync(overlay, 'utf8')).Replace as Record<string, string>;
    const realProj = fs.realpathSync.native(proj);
    expect(Object.keys(replace).map((k) => path.relative(realProj, k)).sort()).toEqual([path.join('calc', GO_HOOK_FILE), path.join('calc', 'a_test.go'), path.join('calc', 'x_test.go'), path.join('calc', 'zz_ltr_trace_hook_x_test.go')].sort());
    expect(fs.readFileSync(replace[path.join(realProj, 'calc/x_test.go')], 'utf8')).toContain('ltrStart(t, "TestX");');
    expect(fs.readdirSync(path.join(proj, 'calc')).sort()).toEqual(['a_test.go', 'x_test.go']); // never in the project
    const traceDir = path.join(session, 'trace');
    fs.mkdirSync(path.join(traceDir, 'p0'), { recursive: true });
    fs.writeFileSync(path.join(traceDir, 'p0', 'index.jsonl'), '{"t":"_init","p":"1.out","c":true}\n{"t":"TestA","p":"2.out","c":true}\n{"t":"cut');
    expect(readGoTrace(traceDir, keys)).toEqual([{ pkgDir: path.join(proj, 'calc'), folder: path.join(traceDir, 'p0'), records: [{ t: '_init', p: '1.out', c: true }, { t: 'TestA', p: '2.out', c: true }] }]);
  });
});

describe('the Go toolchain', () => {
  it('needs Go 1.21; per-test coverage needs 1.23', () => {
    expect(unsupportedGoReason(goInfo({ version: '1.20.14' }))).toMatch(/too old/);
    expect(unsupportedGoReason(goInfo())).toBeUndefined();
    expect(goSupportsTrace(goInfo({ version: '1.22.9' }))).toBe(false);
    expect(goSupportsTrace(goInfo({ version: '1.23.0' }))).toBe(true);
    expect(goSupportsTrace(goInfo({ version: 'devel go1.28-abc' }))).toBe(true);
  });

  it('looks at the setting first, then PATH, then the usual install folders', () => {
    const list = goCandidates({ goPath: '/opt/mygo/bin/go' }, { PATH: ['/a', '/b'].join(path.delimiter) });
    const exe = process.platform === 'win32' ? 'go.exe' : 'go';
    expect(list.slice(0, 3)).toEqual(['/opt/mygo/bin/go', path.join('/a', exe), path.join('/b', exe)]);
  });
});
