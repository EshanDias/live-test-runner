'use strict';
/**
 * Go: files changed the way coding assistants change them rerun their tests
 * during a session —
 *  - written straight to disk while closed (an agent in a terminal),
 *  - written to disk while open, unmodified, in the editor,
 *  - edited in the editor and saved,
 *  - written to disk while a run is going (rerun once it ends).
 */
const fs = require('fs');
const path = require('path');
const h = require('../lib/harness');

const SRC = 'greet/greet.go';
const TEST = 'greet/greet_test.go';

async function idle(api) {
  await h.sleep(2500);
  await h.waitFor(() => api.session._activeRuns === 0, { what: 'runs to finish', timeout: 180_000 });
}
const greetRuns = (api, mark) => h.goProcesses(api, mark).filter((l) => /\.\/greet( |$)/.test(l));

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 6 * 60_000,
  settings: { 'liveTestRunner.onSaveDebounceMs': 100 },

  async run({ api, t, vscode, workspace }) {
    const src = path.join(workspace, SRC);
    await h.waitForDiscovery(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await idle(api);

    let since = h.isoNow();
    let mark = h.rawMark(api);
    fs.writeFileSync(src, `${fs.readFileSync(src, 'utf8')}\n// changed on disk (closed)\n`);
    await idle(api);
    t.check('a closed source file written on disk reruns the tests that run it', greetRuns(api, mark).length > 0, `${h.goProcesses(api, mark).join('\n')}\n${h.logsSince(api, since).join('\n')}`);

    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(src)));
    await h.sleep(500);
    since = h.isoNow();
    mark = h.rawMark(api);
    fs.writeFileSync(src, `${fs.readFileSync(src, 'utf8')}// changed on disk (open)\n`);
    await idle(api);
    t.check('an open source file written on disk reruns too', greetRuns(api, mark).length > 0, `${h.goProcesses(api, mark).join('\n')}\n${h.logsSince(api, since).join('\n')}`);

    since = h.isoNow();
    mark = h.rawMark(api);
    await h.editAndSave(vscode, src, (s) => `${s}// edited in the editor\n`);
    await idle(api);
    t.check('an edit saved in the editor reruns', greetRuns(api, mark).length > 0, `${h.goProcesses(api, mark).join('\n')}\n${h.logsSince(api, since).join('\n')}`);

    since = h.isoNow();
    mark = h.rawMark(api);
    const file = h.fileBySuffix(api, 'calc/calc_test.go');
    const running = vscode.commands.executeCommand('liveTestRunner.rerunScope', { scope: 'file', fileId: file.fileId });
    await h.waitFor(() => api.session._activeRuns > 0, { what: 'the run to start', timeout: 30_000 });
    fs.writeFileSync(src, `${fs.readFileSync(src, 'utf8')}// changed during a run\n`);
    await running;
    await idle(api);
    t.check('a file written during a run reruns its tests after it', greetRuns(api, mark).length > 0, `${h.goProcesses(api, mark).join('\n')}\n${h.logsSince(api, since).join('\n')}`);
    t.eq(`${TEST} still passes`, h.statusCounts(api, TEST).failed, undefined);
  },
};
