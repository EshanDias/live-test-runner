'use strict';
/**
 * ▷ Debug on a Go module. Without the Go extension (golang.go — not
 * installed in the e2e VS Code) the CodeLens says what to install and starts
 * nothing. The launch config it builds is the Go extension's own Delve test
 * launch (`type: go`, `mode: test`, the package folder) and, run as Delve
 * runs it (`go test <pkg>` with the same `-test.*` args), selects exactly the
 * chosen test, subtest or file.
 */
const { spawnSync } = require('child_process');
const h = require('../lib/harness');

const FILE = 'calc/calc_test.go';

/** Runs a Go launch config the way Delve's test mode does: builds the package's test binary, passes `args` to it. */
function runConfig(config) {
  const env = { ...process.env, ...config.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const flags = config.buildFlags ? config.buildFlags.split(/\s+/) : [];
  const r = spawnSync('go', ['test', ...flags, '-json', '.', '-args', ...config.args], { cwd: config.program, encoding: 'utf8', env, timeout: 120_000 });
  const tests = { passed: 0, failed: 0 };
  for (const line of (r.stdout || '').split('\n')) {
    if (!line.startsWith('{')) { continue; }
    const ev = JSON.parse(line);
    if (ev.Test && ev.Action === 'pass') { tests.passed++; }
    if (ev.Test && ev.Action === 'fail') { tests.failed++; }
  }
  return tests;
}

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 4 * 60_000,

  async run({ api, t, vscode, workspace }) {
    await h.waitForDiscovery(api);
    const test = h.nodeByName(api, FILE, 'TestAdd');
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(test.fileId));
    await vscode.window.showTextDocument(doc);

    const since = h.isoNow();
    const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri);
    const lens = lenses.find((l) => l.range.start.line === test.line - 1 && l.command && l.command.title === '▷ Debug');
    t.check('the test has a ▷ Debug lens', !!lens);
    const started = lens ? await vscode.commands.executeCommand(lens.command.command, ...lens.command.arguments) : undefined;
    t.check('without the Go extension nothing starts', !started);
    const logs = h.logsSince(api, since);
    t.check('…and the log names the extension to install', logs.some((l) => /golang\.go/.test(l)), logs.join('\n'));

    const adapter = api.projects.selected.services.servicesFor(test.fileId).adapter;
    const config = await adapter.buildDebugConfig(workspace, test.fileId, test.fullName, false);
    t.eq("the Go extension's Delve test launch", [config.type, config.request, config.mode], ['go', 'launch', 'test']);
    t.check('…of the test\'s package folder', config.program.replace(/\\/g, '/').endsWith('/calc'), config.program);
    t.eq('the config runs only TestAdd', runConfig(config), { passed: 1, failed: 0 });

    const sub = h.nodeByName(api, FILE, 'TestLiteralSubtests small_numbers');
    t.eq("a subtest's config runs it (and its parent)", runConfig(await adapter.buildDebugConfig(workspace, sub.fileId, sub.fullName, false)), { passed: 2, failed: 0 });
    const fileConfig = await adapter.buildDebugConfig(workspace, test.fileId, undefined, false);
    t.check("a file's config selects its top-level tests (not the other file's example)", fileConfig.args.includes('-test.run') && !fileConfig.args.join(' ').includes('ExampleAdd'), JSON.stringify(fileConfig.args));
  },
};
