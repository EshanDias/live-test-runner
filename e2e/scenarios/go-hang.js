'use strict';
/**
 * A hanging Go test (an endless loop): the go test process is stopped once
 * that test has run for hangTimeoutSeconds (its `run` event without an end),
 * only its file is failed, and the files whose packages had not finished are
 * retried and get their results. No go or test process is left behind.
 */
const fs = require('fs');
const path = require('path');
const h = require('../lib/harness');

function testBinaries(name) {
  const { spawnSync } = require('child_process');
  if (process.platform === 'win32') {
    const out = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8' }).stdout || '';
    return out.split(/\r?\n/).filter((l) => l.toLowerCase().startsWith(`"${name}.test.exe"`));
  }
  return (spawnSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).stdout || '').split('\n').filter((l) => (l.trim().split(/\s+/)[0] || '').endsWith(`${name}.test`));
}

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 6 * 60_000,
  settings: { 'liveTestRunner.hangTimeoutSeconds': 10 },

  async run({ api, t, vscode, workspace }) {
    fs.mkdirSync(path.join(workspace, 'hangpkg'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'hangpkg', 'hang_test.go'),
      'package hangpkg\n\nimport (\n\t"testing"\n\t"time"\n)\n\nfunc TestSpinsForever(t *testing.T) {\n\tfor {\n\t\ttime.Sleep(time.Second)\n\t}\n}\n');
    // A parent with many subtests runs longer than the limit in total but keeps progressing: never stopped.
    fs.mkdirSync(path.join(workspace, 'longtable'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'longtable', 'long_test.go'),
      'package longtable\n\nimport (\n\t"fmt"\n\t"testing"\n\t"time"\n)\n\nfunc TestManySlowCases(t *testing.T) {\n\tfor i := 0; i < 15; i++ {\n\t\tt.Run(fmt.Sprint("case", i), func(t *testing.T) {\n\t\t\ttime.Sleep(time.Second)\n\t\t})\n\t}\n}\n');
    await h.waitForDiscovery(api);
    await h.waitFor(() => api.store.getAllFiles().some((f) => f.filePath.endsWith('hang_test.go')), { what: 'hang_test.go to be discovered', timeout: 30_000 });

    const since = h.isoNow();
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await h.settle(api, { timeout: 240_000 });
    const logs = h.logsSince(api, since);

    const hung = h.nodeByName(api, 'hangpkg/hang_test.go', 'TestSpinsForever');
    t.eq('the hanging test is failed', hung?.status, 'failed');
    t.check('…and says it hung', /hang/i.test((hung?.failureMessages || []).join('\n')), JSON.stringify(hung?.failureMessages));
    t.check('the log names the test that hung', logs.some((l) => /hang_test\.go has run for \d+s without finishing \(test "TestSpinsForever"\)/.test(l)), logs.filter((l) => /warn/.test(l)).join('\n'));
    t.check('the wording names Go, not Jest', !logs.some((l) => /plain Jest|instrumented run/.test(l)));
    t.eq('the other packages still got their results', [h.nodeByName(api, 'greet/greet_test.go', 'TestHello')?.status, h.nodeByName(api, 'calc/calc_test.go', 'TestAdd')?.status], ['passed', 'passed']);
    t.eq('a table running longer than the limit in total, case by case, is not stopped', h.nodeByName(api, 'longtable/long_test.go', 'TestManySlowCases')?.status, 'passed');
    t.check('…only the hanging test was named as hung', !logs.some((l) => /long_test\.go has run for/.test(l)), logs.filter((l) => /has run for/.test(l)).join('\n'));
    t.eq('nothing left running', h.nodesWithStatus(api, 'running').map((n) => n.id), []);
    await h.waitFor(() => testBinaries('hangpkg').length === 0, { what: 'the test binary to end', timeout: 10_000 }).catch(() => {});
    t.check('no hangpkg.test process left behind', testBinaries('hangpkg').length === 0, testBinaries('hangpkg').join('\n'));
  },
};
