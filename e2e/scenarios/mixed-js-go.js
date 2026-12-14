'use strict';
/**
 * JS and Go in one folder: a Jest root that is a Go module with tests too is
 * one project that runs both. Discovery shows both kinds of test files; Start
 * lists with Jest and go list, groups the files by framework, and shows what
 * plain Jest and plain go test report. A .go save reruns Go only, a .js save
 * Jest only.
 */
const path = require('path');
const h = require('../lib/harness');

const cmdsSince = (api, mark, tag) => h.rawSince(api, mark).filter((l) => new RegExp(`^\\[${tag}#\\d+\\] > `).test(l));

async function idle(api) {
  await h.sleep(1500);
  await h.waitFor(() => !api.session.isRunning() && api.session._activeRuns === 0, { what: 'runs to finish', timeout: 180_000 });
}

module.exports = {
  workspace: 'fixture:mixed-js-go',
  settings: { 'liveTestRunner.onSaveDebounceMs': 100 },
  timeoutMs: 6 * 60_000,

  async run({ api, t, vscode, workspace }) {
    const reg = api.projects;
    t.eq('one project at the root', reg.contexts.map((c) => [path.relative(workspace, c.root) || '.', c.framework]), [['.', 'jest']]);
    const ctx = reg.contexts[0];
    t.eq('the switcher label names both frameworks before Start', ctx.frameworkLabel, 'jest + go');

    await h.waitForDiscovery(api);
    const files = () => api.store.getAllFiles().map((f) => path.relative(workspace, f.filePath).split(path.sep).join('/')).sort();
    t.eq('discovery finds the JS and the Go test files', files(), ['price/price_test.go', 'src/sum.test.js']);

    const since = h.isoNow();
    let mark = h.rawMark(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await idle(api);
    const logs = h.logsSince(api, since);
    t.check('INFO names the mixed project and its split', logs.some((l) => /mixed Jest \+ Go project \(.*a Go module \(go\.mod\) with tests\) — Jest runs 1 test file\(s\), Go 1/.test(l)), logs.join('\n'));
    t.check('both ran', cmdsSince(api, mark, 'jest').length > 0 && cmdsSince(api, mark, 'go').length > 0, h.rawSince(api, mark).filter((l) => / > /.test(l)).join('\n'));
    const groups = Object.fromEntries(api.store.getAllFiles().map((f) => [path.basename(f.filePath), f.group]).sort(([a], [b]) => a.localeCompare(b)));
    t.eq('the Explorer groups files by framework', groups, { 'price_test.go': 'Go', 'sum.test.js': 'Jest' });
    h.checkMatchesPlainJest(api, t, workspace, 'Jest files match plain Jest');
    h.checkMatchesPlainGo(api, t, workspace, 'Go files match plain go test');

    mark = h.rawMark(api);
    await h.editAndSave(vscode, path.join(workspace, 'price', 'price.go'), (s) => s.replace('cents/10', 'cents/5'));
    await idle(api);
    t.check('a .go save runs Go only', cmdsSince(api, mark, 'go').length > 0 && cmdsSince(api, mark, 'jest').length === 0, h.rawSince(api, mark).filter((l) => / > /.test(l)).join('\n'));
    t.eq('…and its test now fails', h.nodeByName(api, 'price/price_test.go', 'TestWithTax').status, 'failed');

    mark = h.rawMark(api);
    await h.editAndSave(vscode, path.join(workspace, 'src', 'sum.js'), (s) => `${s}\n`);
    await idle(api);
    t.check('a .js save runs Jest only', cmdsSince(api, mark, 'jest').length > 0 && cmdsSince(api, mark, 'go').length === 0, h.rawSince(api, mark).filter((l) => / > /.test(l)).join('\n'));
    await vscode.commands.executeCommand('liveTestRunner.stopTesting');
  },
};
