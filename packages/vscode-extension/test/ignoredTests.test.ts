import * as fs from 'fs';
import * as path from 'path';
import { runInNewContext } from 'vm';
import { ResultStore, makeNodeId } from '../src/store/ResultStore';

const A = '/p/a.test.js';
const B = '/p/b.test.js';
const id = (file: string, ...names: string[]) => makeNodeId(file, names.slice(0, -1), names[names.length - 1]);

/** a.test.js: S → t1, t2; T → t3 · b.test.js: U → t4 */
function store(): ResultStore {
  const s = new ResultStore();
  const add = (file: string, suite: string, tests: string[]) => {
    s.fileDiscovered(file, file, path.basename(file));
    s.nodeDiscovered(file, id(file, suite), null, 'suite', suite, suite);
    for (const t of tests) { s.nodeDiscovered(file, id(file, suite, t), id(file, suite), 'test', t, `${suite} ${t}`); }
  };
  add(A, 'S', ['t1', 't2']);
  add(A, 'T', ['t3']);
  add(B, 'U', ['t4']);
  return s;
}

const status = (s: ResultStore, nodeId: string) => s.getNode(nodeId)?.status;

describe('Ignored tests (ResultStore)', () => {
  it('an ignored test shows skipped, flagged ignored; its suite and file still run', () => {
    const s = store();
    s.nodeResult(id(A, 'S', 't1'), 'failed', 5, ['boom']);
    expect(s.setIgnored([id(A, 'S', 't1')], true)).toEqual([A]);
    expect(status(s, id(A, 'S', 't1'))).toBe('skipped');
    expect(s.isIgnored(id(A, 'S', 't1'))).toBe(true);
    expect(s.isIgnored(id(A, 'S', 't2'))).toBe(false);
    expect(s.isFileIgnored(A)).toBe(false);
    expect(s.ignoredNodesIn(A).map((n) => n.fullName)).toEqual(['S t1']);
    expect(s.getSummary().failed).toBe(0); // an ignored failure no longer counts
  });

  it('a suite takes its tests; a file takes everything in it', () => {
    const s = store();
    s.setIgnored([id(A, 'S'), B], true);
    expect(s.isIgnored(id(A, 'S', 't2'))).toBe(true);
    expect(s.isIgnored(id(B, 'U', 't4'))).toBe(true);
    expect(s.isFileIgnored(B)).toBe(true);
    expect(s.ignoredNodesIn(A).map((n) => n.fullName)).toEqual(['S']);
    expect(s.ignoredNodesIn(B)).toEqual([]); // a whole file is left out by the session, not by name
    expect(s.ignoredCounts()).toEqual({ files: 1, tests: 3 });
    expect(s.getFile(B)?.status).toBe('skipped');
  });

  it('running a file leaves its ignored tests alone (they are not marked running)', () => {
    const s = store();
    s.setIgnored([id(A, 'S', 't1')], true);
    s.markFileRunning(A);
    expect(status(s, id(A, 'S', 't1'))).toBe('skipped');
    expect(status(s, id(A, 'S', 't2'))).toBe('running');
    // No result for the ignored test (pytest deselects it): the cleanup keeps it.
    s.nodeResult(id(A, 'S', 't2'), 'passed');
    s.nodeResult(id(A, 'T', 't3'), 'passed');
    s.cleanupStaleNodes(A, true);
    expect(status(s, id(A, 'S', 't1'))).toBe('skipped');
  });

  it('an explicit run of an ignored test shows its result', () => {
    const s = store();
    s.setIgnored([id(A, 'S', 't1')], true);
    s.markNodeRunning(id(A, 'S', 't1'));
    s.nodeResult(id(A, 'S', 't1'), 'passed');
    expect(status(s, id(A, 'S', 't1'))).toBe('passed');
    expect(s.isIgnored(id(A, 'S', 't1'))).toBe(true);
  });

  it('un-ignored tests show as not run; real skips stay skipped', () => {
    const s = store();
    s.nodeResult(id(A, 'S', 't2'), 'skipped'); // it.skip
    s.setIgnored([id(A, 'S')], true);
    s.setIgnored([id(A, 'S')], false);
    expect(status(s, id(A, 'S', 't1'))).toBe('pending');
    expect(status(s, id(A, 'S', 't2'))).toBe('skipped');
    expect(s.hasIgnored()).toBe(false);
  });

  it('Start keeps them ignored; a framework run that could not leave them out is put back', () => {
    const s = store();
    s.setIgnored([id(A, 'T', 't3')], true);
    s.resetToPending();
    expect(status(s, id(A, 'T', 't3'))).toBe('skipped');
    s.nodeResult(id(A, 'T', 't3'), 'passed'); // a related run ran it anyway
    s.applyIgnored(A);
    expect(status(s, id(A, 'T', 't3'))).toBe('skipped');
  });

  it('a test discovered later inside an ignored suite or file is ignored at once', () => {
    const s = store();
    s.setIgnored([id(A, 'S'), B], true);
    s.nodeDiscovered(A, id(A, 'S', 'new'), id(A, 'S'), 'test', 'new', 'S new');
    s.nodeDiscovered(B, id(B, 'U', 'new'), id(B, 'U'), 'test', 'new', 'U new');
    expect(status(s, id(A, 'S', 'new'))).toBe('skipped');
    expect(status(s, id(B, 'U', 'new'))).toBe('skipped');
  });

  it('"run only these" ignores everything else; earlier ignores are replaced', () => {
    const s = store();
    s.setIgnored([id(A, 'S', 't2')], true);
    s.ignoreAllExcept([id(A, 'S', 't2')]);
    expect(s.isIgnored(id(A, 'S', 't2'))).toBe(false);
    expect(s.isIgnored(id(A, 'S', 't1'))).toBe(true);
    expect(s.isIgnored(id(A, 'T'))).toBe(true);
    expect(s.isFileIgnored(B)).toBe(true);
    expect(s.ignoredNodesIn(A).map((n) => n.fullName).sort()).toEqual(['S t1', 'T']);
    // A kept file keeps everything in it.
    s.ignoreAllExcept([B]);
    expect(s.isFileIgnored(B)).toBe(false);
    expect(s.isFileIgnored(A)).toBe(true);
    expect(s.isIgnored(id(B, 'U', 't4'))).toBe(false);
  });

  it('un-ignoring a test inside an ignored file or suite splits that ignore: the rest stays ignored', () => {
    const s = store();
    s.setIgnored([A], true);
    s.setIgnored([id(A, 'S', 't1')], false);
    expect(s.isIgnored(id(A, 'S', 't1'))).toBe(false);
    expect(s.isIgnored(id(A, 'S', 't2'))).toBe(true);
    expect(s.isIgnored(id(A, 'T', 't3'))).toBe(true);
    expect(s.isFileIgnored(A)).toBe(false); // the file runs again, leaving the rest out by name
    expect(s.ignoredNodesIn(A).map((n) => n.fullName).sort()).toEqual(['S t2', 'T']);
    expect(status(s, id(A, 'S', 't1'))).toBe('pending');
    expect(status(s, id(A, 'S', 't2'))).toBe('skipped');

    const s2 = store();
    s2.setIgnored([id(A, 'S')], true);
    s2.setIgnored([id(A, 'S', 't2')], false);
    expect(s2.ignoredNodesIn(A).map((n) => n.fullName)).toEqual(['S t1']);
  });

  it('un-ignoring a suite or file un-ignores everything in it', () => {
    const s = store();
    s.setIgnored([A], true);
    s.setIgnored([id(A, 'S')], false);
    expect(s.isIgnored(id(A, 'S', 't1')) || s.isIgnored(id(A, 'S', 't2'))).toBe(false);
    expect(s.isIgnored(id(A, 'T', 't3'))).toBe(true);

    const s2 = store();
    s2.setIgnored([id(A, 'S', 't1'), id(A, 'T')], true);
    s2.setIgnored([A], false);
    expect(s2.hasIgnored()).toBe(false);
  });

  it('clearIgnored (Stop) un-ignores everything; the tree carries the flag for the panel', () => {
    const s = store();
    s.setIgnored([id(A, 'S', 't1'), B], true);
    const json = s.toJSON() as { files: { fileId: string; ignored?: boolean; nodes: { id: string; ignored?: boolean }[] }[] };
    const a = json.files.find((f) => f.fileId === A)!;
    expect(a.ignored).toBeUndefined();
    expect(a.nodes.find((n) => n.id === id(A, 'S', 't1'))?.ignored).toBe(true);
    expect(json.files.find((f) => f.fileId === B)?.ignored).toBe(true);
    expect(s.clearIgnored().sort()).toEqual([A, B]);
    expect(s.ignoredCounts()).toEqual({ files: 0, tests: 0 });
    expect(s.getFile(B)?.status).toBe('pending');
  });
});

describe('Ignored tests (Explorer list)', () => {
  const context: { window: { fileMatchesStatus?: (file: unknown, filter: string) => boolean } } = { window: {} };
  runInNewContext(fs.readFileSync(path.resolve(__dirname, '../src/webview/testListLayout.js'), 'utf8'), context);
  it('the "Ignored" filter shows files that are, or hold, something ignored', () => {
    const matches = context.window.fileMatchesStatus!;
    expect(matches({ status: 'skipped', ignored: true }, 'ignored')).toBe(true);
    expect(matches({ status: 'passed', nodes: [{ type: 'test', status: 'skipped', ignored: true }] }, 'ignored')).toBe(true);
    expect(matches({ status: 'passed', nodes: [{ type: 'test', status: 'passed' }] }, 'ignored')).toBe(false);
  });
});
