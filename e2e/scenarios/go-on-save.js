'use strict';
/**
 * Saving files in a Go module during a session (fixture go-basic):
 *  - a saved source file reruns exactly the tests that ran it (per-test
 *    coverage: covering tests), by name — never another package's tests;
 *  - a change that breaks the code fails those tests; undone, they pass;
 *  - a saved test file reruns that file, its new test shows with its result;
 *  - saving a Markdown file starts nothing;
 *  - saving go.mod restarts the session.
 */
const fs = require('fs');
const path = require('path');
const h = require('../lib/harness');

async function idle(api) {
  await h.sleep(1500);
  await h.waitFor(() => api.session._activeRuns === 0, { what: 'runs to finish', timeout: 180_000 });
}

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 6 * 60_000,
  settings: { 'liveTestRunner.onSaveDebounceMs': 100 },

  async run({ api, t, vscode, workspace }) {
    await h.waitForDiscovery(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await h.settle(api, { timeout: 240_000 });
    const node = (file, name) => h.nodeByName(api, file, name);

    // Covering tests are known after the first run.
    // The store's spelling (VS Code's: a lower-case drive letter on Windows).
    const calcSrc = path.join(workspace, 'calc', 'calc.go').replace(/^[A-Z]:/, (m) => m.toLowerCase());
    const covering = api.traceStore.getTestsForLine(calcSrc, 9).map((x) => x.fullName);
    t.check('covering tests of `return a + b` are known (per test)', ['TestAdd', 'TestTable', 'ExampleAdd'].every((n) => covering.includes(n)) && !covering.includes('TestHello'), JSON.stringify(covering));
    const negative = api.traceStore.getTestsForLine(calcSrc, 7).map((x) => x.fullName);
    t.eq('…only TestTable runs the negative branch', negative, ['TestTable']);

    let mark = h.rawMark(api);
    await h.editAndSave(vscode, calcSrc, (text) => text.replace('return a + b', 'return a - b'));
    await idle(api);
    let cmds = h.goProcesses(api, mark).filter((l) => !/ -coverprofile=\S*untested/.test(l));
    t.check('saving calc.go reruns calc tests by name, not greet', cmds.length > 0 && cmds.every((l) => / -run /.test(l) && / \.\/calc( |$)/.test(l) && !/\.\/greet/.test(l)), cmds.join('\n'));
    t.eq('breaking Add fails its tests', [node('calc/calc_test.go', 'TestAdd')?.status, node('calc/calc_test.go', 'TestTable one_plus_one')?.status], ['failed', 'failed']);
    t.eq('…a test that never runs Add is not rerun (still passed)', node('greet/greet_test.go', 'TestHello')?.status, 'passed');
    t.eq('the example fails too (its output changed)', node('calc/example_test.go', 'ExampleAdd')?.status, 'failed');

    await h.editAndSave(vscode, calcSrc, (text) => text.replace('return a - b', 'return a + b'));
    await idle(api);
    t.eq('undone, they pass again', [node('calc/calc_test.go', 'TestAdd')?.status, node('calc/calc_test.go', 'TestTable one_plus_one')?.status, node('calc/example_test.go', 'ExampleAdd')?.status], ['passed', 'passed', 'passed']);

    mark = h.rawMark(api);
    await h.editAndSave(vscode, path.join(workspace, 'greet', 'greet.go'), (text) => text.replace('"Hello, "', '"Hello, "  '));
    await idle(api);
    cmds = h.goProcesses(api, mark);
    t.check('saving greet.go reruns only greet', cmds.length > 0 && cmds.every((l) => /\.\/greet/.test(l) && !/\.\/calc/.test(l)), cmds.join('\n'));

    mark = h.rawMark(api);
    const testFile = path.join(workspace, 'greet', 'greet_test.go');
    await h.editAndSave(vscode, testFile, (text) => `${text}\nfunc TestAdded(t *testing.T) {\n\tif greet.Hello("x") == "" {\n\t\tt.Fatal("empty")\n\t}\n}\n`);
    await idle(api);
    cmds = h.goProcesses(api, mark);
    t.check('saving a test file reruns that file\'s package', cmds.length > 0 && cmds.every((l) => /\.\/greet/.test(l)), cmds.join('\n'));
    t.eq('the new test shows with its result', node('greet/greet_test.go', 'TestAdded')?.status, 'passed');

    mark = h.rawMark(api);
    fs.writeFileSync(path.join(workspace, 'notes.md'), '# notes\n');
    await h.editAndSave(vscode, path.join(workspace, 'notes.md'), (text) => `${text}more\n`);
    await h.sleep(1500);
    t.eq('saving a Markdown file starts nothing', h.goProcesses(api, mark), []);

    const since = h.isoNow();
    await h.editAndSave(vscode, path.join(workspace, 'go.mod'), (text) => `${text}\n`);
    await idle(api);
    await h.settle(api, { timeout: 240_000 });
    const logs = h.logsSince(api, since);
    t.check('saving go.mod restarts the session', logs.some((l) => /go\.mod changed, restarting the session|config changed, restarting/.test(l)), logs.join('\n'));
    t.eq('…and every test reruns', node('greet/greet_test.go', 'TestAdded')?.status, 'passed');
    t.eq('nothing left running', h.nodesWithStatus(api, 'running').map((n) => n.id), []);
  },
};
