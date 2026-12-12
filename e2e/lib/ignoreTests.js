'use strict';
/**
 * Ignore tests until Stop, end to end on a real framework: an ignored test,
 * suite and file stay out of Start and on-save reruns (a same-named test
 * elsewhere still runs), an explicit ▶ Run still runs one, "Run only these"
 * ignores everything else, un-ignoring one test inside an ignored file runs
 * just it, Un-ignore all runs them again, Stop forgets it all.
 */
const fs = require('fs');
const path = require('path');
const h = require('./harness');

const ignore = (vscode, ids, on = true) => vscode.commands.executeCommand('liveTestRunner.ignoreTests', { ids, on });
const tests = (api, fileId) => api.store.getFileNodes(fileId).filter((n) => n.type === 'test');
/** Command lines the framework was started with since `mark` (`[jest#3] > …`). */
const commands = (api, mark) => h.rawSince(api, mark).filter((l) => /^\[[\w-]+#\d+\] > /.test(l));

/**
 * @param spec {{ file, test, sibling, sameName?, suite, otherFile, source }}
 *   file: the test file · test: a test in it to ignore · sibling: another test in it that passes
 *   sameName: a passing test elsewhere whose leaf name equals `test`'s (Jest) · suite: a suite to ignore
 *   otherFile: a test file to ignore whole · source: a source file `test` uses (saved to rerun it)
 */
async function ignoreTestsScenario({ api, t, vscode, workspace }, spec) {
  await h.waitForDiscovery(api);
  await vscode.commands.executeCommand('liveTestRunner.startTesting');
  await h.settle(api);

  const T = h.nodeByName(api, spec.file, spec.test);
  const F = h.fileBySuffix(api, spec.otherFile);
  const status = (file, name) => h.nodeByName(api, file, name).status;

  // ── Ignore a test and a whole file ─────────────────────────────────────
  await ignore(vscode, [T.id, F.fileId]);
  t.eq('ignored test shows skipped', api.store.getNode(T.id).status, 'skipped');
  t.check('ignored file: every test skipped', tests(api, F.fileId).every((n) => n.status === 'skipped'), JSON.stringify(tests(api, F.fileId).map((n) => n.status)));
  t.eq('counts', api.store.ignoredCounts().files, 1);

  // ── Start again: they stay out ─────────────────────────────────────────
  let mark = h.rawMark(api);
  await vscode.commands.executeCommand('liveTestRunner.startTesting');
  await h.settle(api);
  t.eq('after Start: ignored test still skipped', status(spec.file, spec.test), 'skipped');
  t.eq('after Start: its sibling ran', status(spec.file, spec.sibling), 'passed');
  if (spec.sameName) { t.eq('after Start: a same-named test elsewhere still ran', status(spec.sameNameFile ?? spec.file, spec.sameName), 'passed'); }
  t.check('after Start: ignored file never started', !commands(api, mark).some((l) => l.includes(path.basename(spec.otherFile))), commands(api, mark).join('\n'));
  t.check('after Start: ignored file still all skipped', tests(api, F.fileId).every((n) => n.status === 'skipped'));

  // ── Save the source it uses: the rerun leaves it out ──────────────────
  mark = h.rawMark(api);
  const src = path.join(workspace, spec.source);
  await h.editAndSave(vscode, src, (text) => text + '\n');
  await h.sleep(1500);
  await h.settle(api);
  t.check('on save: something reran', commands(api, mark).length > 0, 'no run after the save');
  t.eq('on save: ignored test still skipped', status(spec.file, spec.test), 'skipped');
  t.eq('on save: its sibling still passed', status(spec.file, spec.sibling), 'passed');
  fs.writeFileSync(src, fs.readFileSync(src, 'utf8').replace(/\n$/, ''));
  await h.sleep(1500);
  await h.settle(api);

  // ── ▶ Run on the ignored test runs it anyway ──────────────────────────
  await vscode.commands.executeCommand('liveTestRunner.rerunScope', { scope: 'test', fileId: T.fileId, nodeId: T.id, fullName: T.fullName });
  t.eq('explicit ▶ Run: ignored test ran', status(spec.file, spec.test), 'passed');
  t.check('explicit ▶ Run: still ignored', api.store.isIgnored(T.id));

  // ── Ignore a suite ─────────────────────────────────────────────────────
  const S = h.nodeByName(api, spec.file, spec.suite);
  await ignore(vscode, [S.id]);
  await vscode.commands.executeCommand('liveTestRunner.startTesting');
  await h.settle(api);
  const inSuite = api.store.getDescendantTests(S.id);
  t.check('ignored suite: its tests skipped after Start', inSuite.length > 0 && inSuite.every((n) => n.status === 'skipped'), JSON.stringify(inSuite.map((n) => `${n.fullName}:${n.status}`)));
  t.eq('ignored suite: the sibling outside it still passed', status(spec.file, spec.sibling), 'passed');

  // ── Un-ignore all: they run again (the session is on) ─────────────────
  await vscode.commands.executeCommand('liveTestRunner.unignoreAll');
  await h.settle(api);
  t.eq('un-ignore all: nothing ignored', api.store.hasIgnored(), false);
  t.eq('un-ignore all: the test ran', status(spec.file, spec.test), 'passed');
  t.check('un-ignore all: the file ran', tests(api, F.fileId).some((n) => n.status === 'passed' || n.status === 'failed'), JSON.stringify(tests(api, F.fileId).map((n) => n.status)));

  // ── Un-ignore one test inside an ignored file: it runs, the rest stays ignored ──
  const A = h.fileBySuffix(api, spec.file);
  await ignore(vscode, [A.fileId]);
  mark = h.rawMark(api);
  await ignore(vscode, [T.id], false);
  await h.settle(api);
  t.eq('un-ignore inside an ignored file: the test is not ignored', api.store.isIgnored(T.id), false);
  t.eq('un-ignore inside an ignored file: the test ran', status(spec.file, spec.test), 'passed');
  t.check('un-ignore inside an ignored file: the sibling stays ignored', api.store.isIgnored(h.nodeByName(api, spec.file, spec.sibling).id));
  t.eq('un-ignore inside an ignored file: the sibling shows skipped', status(spec.file, spec.sibling), 'skipped');
  await vscode.commands.executeCommand('liveTestRunner.unignoreAll');
  await h.settle(api);

  // ── Run only these ────────────────────────────────────────────────────
  mark = h.rawMark(api);
  await vscode.commands.executeCommand('liveTestRunner.runOnly', { ids: [T.id] });
  await h.settle(api);
  t.check('run only: the rest is ignored', api.store.isIgnored(h.nodeByName(api, spec.file, spec.sibling).id) && api.store.isFileIgnored(F.fileId));
  t.eq('run only: the chosen test is not', api.store.isIgnored(T.id), false);
  t.check('run only: just its file ran', commands(api, mark).length >= 1 && commands(api, mark).every((l) => !l.includes(path.basename(spec.otherFile))), commands(api, mark).join('\n'));
  t.eq('run only: the chosen test passed', status(spec.file, spec.test), 'passed');
  t.eq('run only: the sibling shows ignored (skipped)', status(spec.file, spec.sibling), 'skipped');

  // ── Stop forgets every ignore ─────────────────────────────────────────
  await vscode.commands.executeCommand('liveTestRunner.stopTesting');
  t.eq('Stop: nothing ignored', api.store.hasIgnored(), false);
  t.eq('nothing left running', h.nodesWithStatus(api, 'running').map((n) => n.id), []);
}

module.exports = { ignoreTestsScenario };
