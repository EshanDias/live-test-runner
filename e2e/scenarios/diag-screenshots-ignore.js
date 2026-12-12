'use strict';
/**
 * Not a test: captures the Explorer with ignored tests and the selection
 * bar (README / guide), and drives the bar's "Run only these" in the real
 * webview.
 *
 *   LTR_E2E_CDP_PORT=9333 LTR_E2E_SHOTS_DIR=/tmp/shots node e2e/run.js diag-screenshots-ignore
 */
const path = require('path');
const h = require('../lib/harness');
const { devtools, shooter } = require('../lib/devtools');

/** Runs `body(doc)` (a function's source) in the Explorer's webview: the inner frame holding the test list. */
async function inExplorer(port, body) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  for (const f of targets.filter((x) => x.type === 'iframe')) {
    const ws = new WebSocket(f.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const r = await new Promise((resolve) => {
      ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id === 1) { resolve(msg.result); } };
      const expression = `(() => {
        const doc = [...document.querySelectorAll('iframe')].map((f) => { try { return f.contentDocument; } catch { return null; } })
          .find((d) => d && d.querySelector('#multiBar'));
        return doc ? (${body})(doc) : undefined;
      })()`;
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
    ws.close();
    if (r && r.result && r.result.value !== undefined) { return r.result.value; }
  }
  return undefined;
}

module.exports = {
  workspace: 'fixture:basic',
  timeoutMs: 6 * 60_000,
  settings: {
    'workbench.colorTheme': 'Default Dark Modern',
    'window.zoomLevel': 0,
    'editor.minimap.enabled': false,
    'workbench.tips.enabled': false,
    'chat.commandCenter.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
  },

  async run({ api, t, vscode, workspace }) {
    const port = process.env.LTR_E2E_CDP_PORT;
    const out = process.env.LTR_E2E_SHOTS_DIR;
    if (!port || !out) { t.check('LTR_E2E_CDP_PORT and LTR_E2E_SHOTS_DIR are set', false); return; }
    const cdp = await devtools(port);
    const shot = await shooter(cdp, out, t);
    const clip = { x: 0, y: 36, width: 760, height: 864 };
    try {
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar').then(undefined, () => {});
      await vscode.commands.executeCommand('workbench.view.extension.liveTestRunnerContainer');
      await h.waitForDiscovery(api);
      await vscode.commands.executeCommand('liveTestRunner.startTesting');
      await h.settle(api);

      // 1. A test and a whole file ignored: struck-through rows, ⊘ icons, Un-ignore all in the toolbar.
      const test = h.nodeByName(api, 'src/math.test.js', 'Math utils divides numbers');
      const file = h.fileBySuffix(api, 'src/strings.test.js');
      await vscode.commands.executeCommand('liveTestRunner.ignoreTests', { ids: [test.id, file.fileId], on: true });
      const doc = await vscode.workspace.openTextDocument(path.join(workspace, 'src', 'math.test.js'));
      await vscode.window.showTextDocument(doc, { preview: false });
      await vscode.commands.executeCommand('liveTestRunner.revealTestInPanel', { testFileId: test.fileId, fullName: test.fullName });
      await vscode.commands.executeCommand('workbench.view.extension.liveTestRunnerContainer');
      await h.sleep(1000);
      const tb = await inExplorer(port, `(doc) => {
        const b = doc.querySelector('#btnUnignoreAll');
        return { shown: !!b && getComputedStyle(b).display !== 'none', title: b && b.title, banner: !!doc.querySelector('#ignoreBar') };
      }`);
      t.check('Un-ignore all shows in the list toolbar while tests are ignored', tb && tb.shown, JSON.stringify(tb));
      t.check('no ignored banner above the list', tb && !tb.banner);
      await shot('ignored-tests', clip);

      // 2. Two rows picked with Cmd/Ctrl-click: the selection bar.
      const key = process.platform === 'darwin' ? 'metaKey' : 'ctrlKey';
      const picked = await inExplorer(port, `(doc) => {
        const rows = [...doc.querySelectorAll('.test-row[data-scope="test"]')]
          .filter((r) => /^(adds numbers|multiplies numbers)$/.test(r.querySelector('.row-name').textContent.trim())).slice(0, 2);
        for (const r of rows) { r.querySelector('.row-name').dispatchEvent(new doc.defaultView.MouseEvent('click', { bubbles: true, ${key}: true })); }
        return doc.querySelector('#multiText').textContent;
      }`);
      t.eq('Cmd/Ctrl-click picked two rows', picked, '2 selected');
      await h.sleep(500);
      await shot('multi-select', clip);

      // 3. "Run only these": everything else ignored until Stop, the two run.
      await inExplorer(port, `(doc) => { doc.querySelector('#btnMultiRunOnly').click(); return true; }`);
      await h.waitFor(() => api.store.isFileIgnored(h.fileBySuffix(api, 'src/config.test.js').fileId), { what: 'Run only these' });
      await h.settle(api);
      const named = (n) => h.nodeByName(api, 'src/math.test.js', n);
      t.check('Run only these: the rest is ignored', api.store.isIgnored(named('Math utils a^b | c & d').id) && api.store.isFileIgnored(file.fileId));
      t.check('Run only these: the two picked are not', !api.store.isIgnored(named('Math utils adds numbers').id) && !api.store.isIgnored(named('Math utils multiplies numbers').id));
      t.eq('Run only these: both ran', [named('Math utils adds numbers').status, named('Math utils multiplies numbers').status], ['passed', 'passed']);
      await shot('run-only', clip);

      // 4. Un-ignore all from the toolbar: nothing ignored, the button hides.
      await inExplorer(port, `(doc) => { doc.querySelector('#btnUnignoreAll').click(); return true; }`);
      await h.waitFor(() => !api.store.hasIgnored(), { what: 'Un-ignore all' });
      await h.sleep(500);
      const hidden = await inExplorer(port, `(doc) => getComputedStyle(doc.querySelector('#btnUnignoreAll')).display === 'none'`);
      t.check('Un-ignore all: the toolbar button hides again', hidden === true);
    } finally {
      cdp.close();
      await vscode.commands.executeCommand('liveTestRunner.stopTesting');
    }
  },
};
