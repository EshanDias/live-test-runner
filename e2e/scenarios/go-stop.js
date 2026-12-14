'use strict';
/**
 * Stop during a Go run: go test and the package's test binary die, no
 * results or retries arrive afterwards, and nothing keeps spinning.
 */
const fs = require('fs');
const path = require('path');
const h = require('../lib/harness');

/** Running processes whose executable ends with `marker` (`slowpkg.test`; `.exe` on Windows). */
function processes(marker) {
  const { spawnSync } = require('child_process');
  if (process.platform === 'win32') {
    const out = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8' }).stdout || '';
    return out.split(/\r?\n/).filter((l) => l.toLowerCase().startsWith(`"${marker}.exe"`));
  }
  return (spawnSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).stdout || '').split('\n').filter((l) => (l.trim().split(/\s+/)[0] || '').endsWith(marker));
}

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 4 * 60_000,

  async run({ api, t, vscode, workspace }) {
    fs.mkdirSync(path.join(workspace, 'slowpkg'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'slowpkg', 'slow_test.go'), 'package slowpkg\n\nimport (\n\t"testing"\n\t"time"\n)\n\nfunc TestTakesAMinute(t *testing.T) {\n\ttime.Sleep(60 * time.Second)\n}\n');
    await h.waitForDiscovery(api);
    await h.waitFor(() => api.store.getAllFiles().some((f) => f.filePath.endsWith('slow_test.go')), { what: 'slow_test.go to be discovered', timeout: 30_000 });

    const startPromise = vscode.commands.executeCommand('liveTestRunner.startTesting');
    await h.waitFor(() => processes('slowpkg.test').length > 0, { what: 'the slowpkg test binary to start', timeout: 120_000 });
    t.check('the test binary runs before Stop', processes('slowpkg.test').length > 0);

    await vscode.commands.executeCommand('liveTestRunner.stopTesting');
    const rawAtStop = h.rawMark(api);
    await h.waitFor(() => processes('slowpkg.test').length === 0, { what: 'the test binary to end', timeout: 10_000 }).catch(() => {});
    t.check('no test binary left 10s after Stop (the whole process group ends)', processes('slowpkg.test').length === 0, processes('slowpkg.test').join('\n'));

    await startPromise;
    await h.sleep(3000);
    t.eq('no new go process after Stop (no retry, no fallback)', h.goProcesses(api, rawAtStop), []);
    t.eq('Stop leaves nothing spinning', h.nodesWithStatus(api, 'running').map((n) => n.id), []);
  },
};
