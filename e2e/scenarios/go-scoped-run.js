'use strict';
/**
 * Scoped reruns on a Go module (fixture go-basic): one test, a table test
 * (every case), one table case, a nested subtest and a whole file of a
 * package with another test file — each runs with a -run pattern of Go's own
 * names (exact per level), updates only those tests and leaves everything
 * else as it was.
 */
const h = require('../lib/harness');

const FILE = 'calc/calc_test.go';

async function rerun(api, vscode, node, scope = node.type) {
  const mark = h.rawMark(api);
  await vscode.commands.executeCommand('liveTestRunner.rerunScope', { scope, fileId: node.fileId, nodeId: node.id, fullName: node.fullName });
  return h.goProcesses(api, mark);
}

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 5 * 60_000,

  async run({ api, t, vscode }) {
    await h.waitForDiscovery(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await h.settle(api, { timeout: 240_000 });
    const before = Object.fromEntries(h.allNodes(api).map((n) => [n.id, n.status]));
    const node = (name) => h.nodeByName(api, FILE, name);

    let cmds = await rerun(api, vscode, node('TestAdd'));
    t.check('test: -run ^(TestAdd)$ in its package', cmds.length === 1 && cmds[0].includes('-run "^(TestAdd)$" ') && / \.\/calc$/.test(cmds[0]), cmds.join('\n'));
    t.eq('test: still passed', node('TestAdd').status, 'passed');

    cmds = await rerun(api, vscode, node('TestTable'));
    t.check('table test: the whole test, every case', cmds.length === 1 && cmds[0].includes('-run "^(TestTable)$" '), cmds.join('\n'));
    t.eq('…cases still passed', ['TestTable one_plus_one', 'TestTable negative', 'TestTable negative#01'].map((n) => node(n).status), ['passed', 'passed', 'passed']);

    cmds = await rerun(api, vscode, node('TestTable negative#01'));
    t.check('one case: exact per level (negative#01, not negative)', cmds.length === 1 && cmds[0].includes('-run "^(TestTable)$/^(negative#01)$" '), cmds.join('\n'));
    t.eq('…passed', node('TestTable negative#01').status, 'passed');

    cmds = await rerun(api, vscode, node('TestLiteralSubtests fails_on_purpose'));
    t.check('a literal subtest by name', cmds.length === 1 && cmds[0].includes('-run "^(TestLiteralSubtests)$/^(fails_on_purpose)$" '), cmds.join('\n'));
    t.eq('…still failed, its sibling untouched', [node('TestLiteralSubtests fails_on_purpose').status, node('TestLiteralSubtests small_numbers').status], ['failed', 'passed']);

    const file = h.fileBySuffix(api, FILE);
    cmds = await rerun(api, vscode, { fileId: file.fileId, id: undefined, fullName: undefined, type: 'file' }, 'file');
    t.check('file: its top-level tests only (the package has another test file)', cmds.length === 1 && /-run "\^\(TestAdd\|TestLiteralSubtests\|TestTable\|TestSkipped\|TestParallel\)\$" /.test(cmds[0]) && !/ExampleAdd/.test(cmds[0]), cmds.join('\n'));
    t.eq('…the example of the other file kept its result', h.nodeByName(api, 'calc/example_test.go', 'ExampleAdd').status, 'passed');

    const after = Object.fromEntries(h.allNodes(api).map((n) => [n.id, n.status]));
    const changed = Object.keys(before).filter((id) => before[id] !== after[id]);
    t.eq('scoped reruns left every other result untouched', changed, []);
    t.eq('nothing left running', h.nodesWithStatus(api, 'running').map((n) => n.id), []);
  },
};
