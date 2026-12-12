/**
 * GoRunner against a real `go` (skipped when Go is not installed: the
 * unit-test job has none; the e2e jobs run the full Go scenarios).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GoRunner } from '../src/GoRunner';
import { findGo, probeGo, setGoInfo, setGoSettings } from '../src/framework/go/goToolchain';
import { FileRunResult } from '../src/types';

const go = findGo();
const maybe = go ? describe : describe.skip;

function module(files: Record<string, string>): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ltr gorunner ')));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const FILES = {
  'go.mod': 'module example.com/r\n\ngo 1.21\n',
  'a/a.go': 'package a\n\nimport "example.com/r/b"\n\nfunc One(x int) int {\n\treturn b.Helper(x)\n}\n\nfunc Two(x int) int {\n\treturn x * 2\n}\n',
  'a/a_test.go': 'package a\n\nimport "testing"\n\nfunc TestOne(t *testing.T) {\n\tif One(1) != 2 {\n\t\tt.Fatal("one")\n\t}\n}\n\nfunc TestTwo(t *testing.T) {\n\tt.Run("small", func(t *testing.T) {\n\t\tif Two(2) != 4 {\n\t\t\tt.Fatal("two")\n\t\t}\n\t})\n}\n',
  'b/b.go': 'package b\n\nfunc Helper(x int) int {\n\treturn x + 1\n}\n',
  // A test that checks its own stack (zap's caller-skip tests do): the coverage hook must add no frame.
  'b/stack_test.go': 'package b\n\nimport (\n\t"runtime"\n\t"strings"\n\t"testing"\n)\n\nfunc TestCallerIsTRunner(t *testing.T) {\n\tpc, _, _, _ := runtime.Caller(1)\n\tif name := runtime.FuncForPC(pc).Name(); !strings.HasSuffix(name, "testing.tRunner") {\n\t\tt.Fatalf("called by %s", name)\n\t}\n}\n',
  // An external test package: its hook calls link to the package's hook.
  'b/b_x_test.go': 'package b_test\n\nimport (\n\t"testing"\n\n\t"example.com/r/b"\n)\n\nfunc TestFromOutside(t *testing.T) {\n\tif b.Helper(1) != 2 {\n\t\tt.Fatal("helper")\n\t}\n}\n',
};

maybe('GoRunner with a real go', () => {
  jest.setTimeout(180_000);
  let root: string;
  let session: string;

  beforeAll(async () => {
    root = module(FILES);
    session = fs.mkdtempSync(path.join(os.tmpdir(), 'ltr gorunner session '));
    setGoInfo(root, await probeGo(go!, root));
  });

  const runner = () => { const r = new GoRunner('', () => {}, session); r.setProjectRoot(root); return r; };

  it('lists test files with go list and runs them live, a test with subtests as a suite', async () => {
    setGoSettings(root, {});
    const r = runner();
    const { files } = await r.listTestFiles(root);
    expect(files.sort()).toEqual([path.join(root, 'a', 'a_test.go'), path.join(root, 'b', 'b_x_test.go'), path.join(root, 'b', 'stack_test.go')].sort());
    const seen: FileRunResult[] = [];
    const res = await r.runLive([path.join(root, 'a', 'a_test.go')], { onFileResult: (fr) => seen.push(fr) });
    expect(res.missing).toEqual([]);
    expect(seen[0].testCases.map((c) => [c.fullName, c.status, !!c.isSuite])).toEqual([
      ['TestOne', 'passed', false], ['TestTwo small', 'passed', false], ['TestTwo', 'passed', true],
    ]);
  });

  it('measures per test (Go ≥ 1.23) with the user\'s -coverpkg winning over the project, and merges the user\'s -ldflags with the hook\'s', async () => {
    setGoSettings(root, { testFlags: ['-coverpkg=./...', '-ldflags=-s'] });
    const res = await runner().runLive([path.join(root, 'a', 'a_test.go')], { coverageDir: path.join(session, 'cov-1') });
    const cov = res.coverage!;
    expect(cov.setup.coverpkg).toBe('./...');
    const testFile = path.join(root, 'a', 'a_test.go');
    const perFile = cov.perTestFile.get(testFile)!;
    // b.go counts: measured by a's tests through -coverpkg=./...
    expect(Object.values(perFile[path.join(root, 'b', 'b.go')].s)).toEqual([1]);
    const one = cov.traceLines.map((l) => JSON.parse(l)).find((x) => x.tn === 'TestOne');
    expect(Object.keys(one.fh).sort()).toEqual([path.join(root, 'a', 'a.go'), path.join(root, 'b', 'b.go')].sort());
    const two = cov.traceLines.map((l) => JSON.parse(l)).find((x) => x.tn === 'TestTwo');
    expect(Object.keys(two.fh)).toEqual([path.join(root, 'a', 'a.go')]);
    // With the hook in the build: a test checking its caller still passes, an external test package links.
    const b = await runner().runLive([path.join(root, 'b', 'stack_test.go'), path.join(root, 'b', 'b_x_test.go')], { coverageDir: path.join(session, 'cov-2') });
    expect(b.missing).toEqual([]);
    const statuses: Record<string, string> = {};
    const r2 = runner();
    await r2.runLive([path.join(root, 'b', 'stack_test.go'), path.join(root, 'b', 'b_x_test.go')], { coverageDir: path.join(session, 'cov-3'), onFileResult: (fr) => { for (const c of fr.testCases) { statuses[c.fullName] = c.status; } } });
    expect(statuses).toEqual({ TestCallerIsTRunner: 'passed', TestFromOutside: 'passed' });
    // Nothing written into the module.
    expect(fs.readdirSync(path.join(root, 'a')).sort()).toEqual(['a.go', 'a_test.go']);
  });

  it('runs one subtest by name, exact per level', async () => {
    setGoSettings(root, {});
    const res = await runner().runTestsByName(path.join(root, 'a', 'a_test.go'), ['TestTwo small']);
    expect(res.fileResults[0].testCases.map((c) => c.fullName)).toEqual(['TestTwo small', 'TestTwo']);
  });

  it('counts a source file no test runs from go tool cover, nothing run', async () => {
    fs.writeFileSync(path.join(root, 'b', 'c.go'), 'package b\n\nfunc New() int {\n\treturn 3\n}\n');
    const zeros = await runner().staticZeroCoverage([path.join(root, 'b', 'c.go')]);
    expect(Object.values(zeros[path.join(root, 'b', 'c.go')].s)).toEqual([0]);
  });
});
