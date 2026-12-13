'use strict';
/**
 * A Go workspace (go.work) without a module at its root: one project per
 * module with tests (docs has none). Each runs from its own module root,
 * shows what a plain go test there reports, reruns on save without waking
 * the other module.
 */
const path = require('path');
const h = require('../lib/harness');

async function idle(ctx) {
  await h.sleep(1500);
  await h.waitFor(() => !ctx.session.isRunning() && ctx.session._activeRuns === 0, { what: `${ctx.name} to finish`, timeout: 180_000 });
}
const counts = (ctx) => { const s = ctx.store.getSummary(); return { total: s.total, passed: s.passed, failed: s.failed }; };

module.exports = {
  workspace: 'fixture:monorepo-go',
  settings: { 'liveTestRunner.onSaveDebounceMs': 100, 'liveTestRunner.maxRunningProjects': 2 },
  timeoutMs: 6 * 60_000,

  async run({ api, t, vscode, workspace }) {
    const reg = api.projects;
    t.eq('one Go project per go.work module with tests (docs has none)', reg.contexts.map((c) => [c.name, c.framework]).sort(), [['api', 'go'], ['cli', 'go']]);
    const api_ = reg.contexts.find((c) => c.name === 'api');
    const cli = reg.contexts.find((c) => c.name === 'cli');
    t.eq('each module is its own root', [api_.root, cli.root].map((r) => path.relative(workspace, r).split(path.sep).join('/')), ['api', 'cli']);

    await vscode.commands.executeCommand('liveTestRunner.selectProject', api_.id);
    await h.waitForDiscovery(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await idle(api_);
    t.eq('api results', counts(api_), { total: 2, passed: 1, failed: 1 });
    h.checkMatchesPlainGo(api, t, path.join(workspace, 'api'), 'api matches plain go test in its module');

    await vscode.commands.executeCommand('liveTestRunner.selectProject', cli.id);
    await h.waitForDiscovery(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await idle(cli);
    t.eq('cli results', counts(cli), { total: 1, passed: 1, failed: 0 });
    t.check("cli's store has cli's files only", cli.store.getAllFiles().every((f) => h.isInside(f.filePath, path.join(workspace, 'cli'))));

    const mark = h.rawMark(api);
    const apiBefore = counts(api_);
    await h.editAndSave(vscode, path.join(workspace, 'cli', 'greet.go'), (s) => s.replace('"Hello, "', '"Hi, "'));
    await idle(cli);
    await h.sleep(1000);
    t.eq('a save in cli reruns cli: its test now fails', counts(cli), { total: 1, passed: 0, failed: 1 });
    t.eq('…and leaves api as it was', counts(api_), apiBefore);
    t.check('…with go test run in cli only', h.goProcesses(api, mark).length > 0, h.rawSince(api, mark).join('\n').slice(-500));
    await vscode.commands.executeCommand('liveTestRunner.stopAllProjects');
    t.eq('Stop All: nothing running', [api_.session.isActive(), cli.session.isActive()], [false, false]);
  },
};
