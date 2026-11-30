'use strict';
/**
 * A test file that fails before any test runs (an error while it loads) has
 * no trace. Saving the source file that fixes it reruns it, even though the
 * save's rerun is picked by the trace (other tests ran lines of that file).
 */
const fs = require('fs');
const path = require('path');
const h = require('../lib/harness');

module.exports = {
  workspace: 'fixture:basic',
  timeoutMs: 5 * 60_000,

  async run({ api, t, vscode, workspace }) {
    // Loads strings.js, then calls an export it does not have yet: fails while loading.
    const testFile = path.join(workspace, 'src', 'untraced.test.js');
    fs.writeFileSync(testFile, [
      "const { wave } = require('./strings');",
      "const greeting = wave('Ada');",
      "test('waves', () => { expect(greeting).toBe('Ada says hi'); });",
      '',
    ].join('\n'));

    await h.waitForDiscovery(api);
    await vscode.commands.executeCommand('liveTestRunner.startTesting');
    await h.settle(api);

    const file = () => h.fileBySuffix(api, 'src/untraced.test.js');
    t.eq('untraced.test.js failed while loading', file()?.status, 'failed');
    const strings = path.join(workspace, 'src', 'strings.js').replace(/^[A-Z]:/, (m) => m.toLowerCase());
    t.check('strings.js has trace data from other tests', api.traceStore.getAffectedTestFiles(strings).length > 0,
      JSON.stringify(api.traceStore.getAffectedTestFiles(strings)));
    t.check('untraced.test.js has no trace', !api.traceStore.hasTraceFor(file().fileId));

    // ── The fix: strings.js gets the export ──
    const since = h.isoNow();
    await h.editAndSave(vscode, path.join(workspace, 'src', 'strings.js'), (s) =>
      s.replace('module.exports = { greet, shout };', "function wave(name) {\n  return `${name} says hi`;\n}\n\nmodule.exports = { greet, shout, wave };"));
    await h.sleep(800); // debounce
    await h.settle(api);

    const logs = h.logsSince(api, since);
    t.check('the save used the trace', logs.some((l) => /Trace-based rerun for strings\.js/.test(l)), logs.join('\n'));
    t.check('untraced.test.js was rerun with it', logs.some((l) => /untraced\.test\.js: failed before any test ran/.test(l)), logs.join('\n'));
    t.eq('untraced.test.js passes after the fix', h.statusCounts(api, 'src/untraced.test.js'), { passed: 1 });
    t.eq('untraced.test.js file status', file()?.status, 'passed');
  },
};
