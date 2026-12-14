'use strict';
/**
 * Full run of a Go module (fixture go-basic): the tests show statically
 * before Start (literal subtests as suites, table-driven tests as tests,
 * examples with output, no benchmarks, nothing of the nested module), go
 * list names the files, go test -json runs them, and the tree shows exactly
 * what a plain `go test` reports — table subtests under their test, a panic
 * that stops the package's later tests, a package that does not build, a
 * TestMain package — and leaves the project as it was.
 */
const fs = require('fs');
const path = require('path');
const h = require('../lib/harness');

const CALC = 'calc/calc_test.go';
const texts = (o) => (o?.lines || []).map((l) => l.text);

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 6 * 60_000,

  async run({ api, t, vscode, workspace }) {
    const before = listFiles(workspace);
    await h.waitForDiscovery(api);
    const node = (file, name) => h.nodeByName(api, file, name);
    t.eq('discovery: a test, at its func line', [node(CALC, 'TestAdd')?.type, node(CALC, 'TestAdd')?.line], ['test', 8]);
    t.eq('discovery: literal t.Run subtests make a suite', [node(CALC, 'TestLiteralSubtests')?.type, node(CALC, 'TestLiteralSubtests small_numbers')?.line], ['suite', 17]);
    t.eq('discovery: a table-driven test is a suite, its subtests come with the run', [node(CALC, 'TestTable')?.type, h.allNodes(api).filter((n) => n.parentId === node(CALC, 'TestTable')?.id).length], ['suite', 0]);
    t.check('discovery: an example with output is a test', !!node('calc/example_test.go', 'ExampleAdd'));
    t.check('discovery: the nested module is not part of this project', !h.allNodes(api).some((n) => /[\\/]tools[\\/]/.test(n.fileId)));

    const rec = h.recordEvents(api);
    const since = h.isoNow();
    const mark = h.rawMark(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await h.settle(api, { timeout: 240_000 });
    const logs = h.logsSince(api, since);
    const cmds = h.goProcesses(api, mark);

    t.check('session uses Go', logs.some((l) => /framework: go\b/.test(l)), logs.filter((l) => /Session started/.test(l)).join('\n'));
    const allLogs = h.logsSince(api, '0');
    t.check('the Go toolchain is found and named', allLogs.some((l) => /Go for go-basic project: Go \d+\.\d+/.test(l)), allLogs.filter((l) => /\bGo\b/.test(l)).slice(0, 5).join('\n'));
    t.check('go test runs as [go#N] with -json -count=1', cmds.length > 0 && cmds.some((l) => / test -json -count=1 /.test(l)), cmds.join('\n'));
    t.check('no Jest, Vitest or pytest process', !h.rawSince(api, mark).some((l) => /^\[(jest|vitest|pytest)#\d+\] > /.test(l)));
    t.eq('nothing left "running"', h.nodesWithStatus(api, 'running').map((n) => n.id), []);
    t.check('a run finished', rec.of('run-finished').length >= 1);

    h.checkMatchesPlainGo(api, t, workspace);

    // Table-driven subtests appear under their test, which became a suite with Go's own status.
    const table = node(CALC, 'TestTable');
    t.eq('the table test is a suite of its subtests, with Go\'s status', [table?.type, table?.status], ['suite', 'passed']);
    t.check('…with Go\'s names (spaces → _, repeats #01)', ['TestTable one_plus_one', 'TestTable negative', 'TestTable negative#01'].every((n) => node(CALC, n)?.status === 'passed'));
    const failing = node(CALC, 'TestLiteralSubtests fails_on_purpose');
    t.eq('a failing subtest says why', [failing?.status, (failing?.failureMessages || []).join('\n')], ['failed', 'calc_test.go:23: Add(2, 2) = 4, want 5']);
    {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(failing.fileId));
      const markLine = api.failureDecorations.marks(doc).find((m) => m.nodeId === failing.id);
      t.eq('…on the line of its t.Errorf', [markLine?.line, markLine?.failure.summary], [23, 'Add(2, 2) = 4, want 5']);
    }
    t.eq('the parent of a failing subtest fails', node(CALC, 'TestLiteralSubtests')?.status, 'failed');
    t.eq('t.Skip → skipped', node(CALC, 'TestSkipped')?.status, 'skipped');
    t.eq('parallel subtests', ['n1', 'n2', 'n3'].map((n) => node(CALC, `TestParallel ${n}`)?.status), ['passed', 'passed', 'passed']);
    t.eq('the example ran', node('calc/example_test.go', 'ExampleAdd')?.status, 'passed');
    t.eq('summary.total = the test nodes', api.store.getSummary().total, h.allNodes(api).filter((n) => n.type === 'test').length);

    // Output per test, never back-filled.
    const addOut = texts(api.store.getNodeOutput(node(CALC, 'TestAdd').id));
    t.check('a test shows its fmt.Println and t.Log', addOut.includes('adding 1 and 2') && addOut.includes('calc_test.go:10: a log line'), JSON.stringify(addOut));
    const withMain = h.fileBySuffix(api, 'withmain/main_test.go');
    t.check("TestMain's output is the file's", texts(api.store.getFileOutput?.(withMain.fileId) ?? withMain.output).some((l) => /setting up withmain/.test(l)), JSON.stringify(withMain.output));
    t.eq('the TestMain package runs', node('withmain/main_test.go', 'TestReady')?.status, 'passed');

    // A panic ends the package's test binary.
    const nil = node('crash/crash_test.go', 'TestNilMap');
    const nilMsg = (nil?.failureMessages || []).join('\n');
    t.check('a panicking test fails with the panic and its stack (our hook\'s frames left out)', nil?.status === 'failed' && /panic: assignment to entry in nil map/.test(nilMsg) && /crash_test\.go:9/.test(nilMsg) && !/ltrWrap|zz_ltr/.test(nilMsg), nilMsg);
    const after = node('crash/crash_test.go', 'TestAfterTheCrash');
    t.check('tests after the crash are failed: they did not run', after?.status === 'failed' && /Did not run: the test binary crashed in TestNilMap/.test((after.failureMessages || []).join('\n')), JSON.stringify(after?.failureMessages));
    t.eq('…the one before passed', node('crash/crash_test.go', 'TestBeforeTheCrash')?.status, 'passed');

    // A package whose tests do not compile.
    const broken = node('broken/broken_test.go', 'TestDoesNotBuild');
    t.check('a test file that does not build fails its tests with the compiler error', broken?.status === 'failed' && /broken_test\.go:6:\d+: cannot use "not a number"/.test((broken.failureMessages || []).join('\n')), JSON.stringify(broken?.failureMessages));

    // The project is left as it was (CLAUDE.md rule 9): no overlay file, no profile, nothing new.
    const after2 = listFiles(workspace);
    t.eq('no file added to or removed from the project', [...after2].filter((f) => !before.has(f)).concat([...before].filter((f) => !after2.has(f))), []);
    rec.stop();
  },
};

function listFiles(dir, rel = '', out = new Set()) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) { listFiles(dir, r, out); } else { out.add(r); }
  }
  return out;
}
