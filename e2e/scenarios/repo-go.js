'use strict';
/**
 * A real Go module (LTR_E2E_GO_REPO — chi, cobra, testify, gin, zap, viper,
 * via e2e/real-repos.js, on a clone): the full run matches a plain
 * `go test -json ./...` (LTR_E2E_GO_BASELINE) test for test, subtests
 * included; discovery finds tests before Start; nothing is written into the
 * project (no overlay file, no coverage profile); ▶ Run on one test works; a
 * saved source file reruns the tests that ran it; covering tests are known.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const h = require('../lib/harness');

async function waitIdle(api) {
  await h.sleep(1200);
  await h.waitFor(() => api.session._activeRuns === 0, { what: 'runs to finish', timeout: 20 * 60_000 });
  await h.sleep(300);
}

/** The plain run the harness recorded (file → { name → status }). */
function baseline() {
  const file = process.env.LTR_E2E_GO_BASELINE;
  if (!file || !fs.existsSync(file)) { return undefined; }
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  return new Map(Object.entries(json).map(([f, tests]) => [f, new Map(Object.entries(tests))]));
}

/** `git status --porcelain` of the clone (what a run left behind). */
function gitStatus(dir) {
  return (spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' }).stdout || '').split('\n').filter(Boolean);
}

module.exports = {
  workspace: 'env:LTR_E2E_GO_REPO',
  timeoutMs: 40 * 60_000,

  async run({ api, t, vscode, workspace }) {
    await h.waitForDiscovery(api);
    const discovered = h.allNodes(api).filter((n) => n.type === 'test' || n.type === 'suite').length;
    t.check(`static discovery found tests before Start (${discovered})`, discovered > 0);
    const statusBefore = new Set(gitStatus(workspace));

    const since = h.isoNow();
    const started = Date.now();
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await waitIdle(api);
    t.info(`full run: ${((Date.now() - started) / 1000).toFixed(0)}s, summary ${JSON.stringify(api.store.getSummary())}`);
    const logs = h.logsSince(api, since);
    t.check('session uses Go', logs.some((l) => /framework: go\b/.test(l)), logs.filter((l) => /Session started/.test(l)).join('\n'));
    t.eq('no test left running', h.nodesWithStatus(api, 'running').length, 0);
    const empty = logs.filter((l) => /returned no results/.test(l));
    t.check('every batch returned results', empty.length === 0, empty.join('\n'));

    const plain = baseline();
    if (plain) { h.checkMatchesPlainGo(api, t, workspace, 'results match plain go test', plain); }
    else { t.check('a plain go test baseline was recorded', false, 'LTR_E2E_GO_BASELINE not set'); }

    const left = gitStatus(workspace).filter((l) => !statusBefore.has(l));
    t.check('nothing written into the project', left.length === 0, left.join('\n'));

    // Covering tests: some source line knows the tests that ran it.
    const covered = api.traceStore.getAllCoveredFiles().filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'));
    t.check(`covering tests are known (${covered.length} source files)`, covered.length > 0);

    // ▶ Run one top-level test that passed: still passes.
    const passing = h.allNodes(api).find((n) => n.type === 'test' && n.status === 'passed' && !n.fullName.includes(' '));
    if (passing) {
      const mark = h.rawMark(api);
      await vscode.commands.executeCommand('liveTestRunner.rerunScope', { scope: 'test', fileId: passing.fileId, nodeId: passing.id, fullName: passing.fullName });
      await waitIdle(api);
      t.eq(`▶ Run ${passing.fullName}: passes again`, api.store.getNode(passing.id)?.status, 'passed');
      t.check('…selected with -run', h.goProcesses(api, mark).some((l) => l.includes(`^(${passing.name.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&')})$`)), h.goProcesses(api, mark).join('\n'));
    }

    // Save a covered source file (a comment): the tests that ran it rerun, by name.
    const src = covered.find((f) => fs.existsSync(f));
    if (src) {
      const original = fs.readFileSync(src, 'utf8');
      const mark = h.rawMark(api);
      try {
        await h.editAndSave(vscode, src, (s) => `${s}\n// touched by the e2e run\n`);
        await waitIdle(api);
        t.check(`saving ${path.basename(src)} reruns the tests that ran it`, h.goProcesses(api, mark).length > 0, h.rawSince(api, mark).slice(-5).join('\n'));
      } finally {
        fs.writeFileSync(src, original);
        await waitIdle(api);
      }
    }
    await vscode.commands.executeCommand('liveTestRunner.stopTesting');
    t.eq('Stop leaves nothing spinning', h.nodesWithStatus(api, 'running').map((n) => n.id), []);
  },
};
