'use strict';
/**
 * No usable Go (liveTestRunner.goPath names one that does not exist — the
 * user's own choice is never silently replaced by another Go): discovery
 * still shows the tests, the environment chip says what is wrong before
 * Start, Start runs nothing, the log says why, and no test is marked failed.
 */
const h = require('../lib/harness');

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 3 * 60_000,
  settings: { 'liveTestRunner.goPath': '/nonexistent/go/bin/go' },

  async run({ api, t, vscode }) {
    await h.waitForDiscovery(api);
    t.check('discovery still shows the tests (no Go needed)', !!h.nodeByName(api, 'calc/calc_test.go', 'TestAdd'));
    await h.waitFor(() => api.explorerView._pythonEnv && !/detecting/.test(api.explorerView._pythonEnv.text), { what: 'the Go toolchain chip', timeout: 30_000 });
    t.eq('chip (before Start): amber, no Go', [api.explorerView._pythonEnv.text, api.explorerView._pythonEnv.warn, api.explorerView._pythonEnv.icon], ['No Go found', true, 'go']);
    const since = h.isoNow();
    const mark = h.rawMark(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await h.sleep(1500);
    const logs = h.logsSince(api, since);
    t.check('the log names the setting and the missing go', logs.some((l) => /\/nonexistent\/go\/bin\/go \(liveTestRunner\.goPath\) could not run/.test(l)), logs.join('\n'));
    t.eq('no go process was started', h.goProcesses(api, mark), []);
    t.eq('nothing left running', h.nodesWithStatus(api, 'running').map((n) => n.id), []);
    t.check('no test marked failed for it', h.nodesWithStatus(api, 'failed').length === 0);
  },
};
