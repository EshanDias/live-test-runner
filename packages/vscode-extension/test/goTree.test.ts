import { ResultStore, makeNodeId } from '../src/store/ResultStore';
import { RunnerBackedAdapter } from '../src/framework/RunnerBackedAdapter';
import { FileRunResult } from '@live-test-runner/runner';

const FILE = '/m/calc/calc_test.go';

class Adapter extends RunnerBackedAdapter {
  protected readonly displayName = 'Go';
  async detect() { return true; }
  async getDebugConfig() { return { type: 'go', request: 'launch', name: 'x' }; }
  protected createRunner(): never { throw new Error('unused'); }
}

describe('Go subtests in the store', () => {
  it('a table-driven test (an empty suite until it runs) gets its subtests and keeps Go\'s own status', () => {
    const store = new ResultStore();
    store.fileDiscovered(FILE, FILE, 'calc_test.go');
    store.nodeDiscovered(FILE, makeNodeId(FILE, [], 'TestTable'), null, 'suite', 'TestTable', 'TestTable', 30);
    expect(store.getSummary().total).toBe(0);
    store.markFileRunning(FILE);
    const fr: FileRunResult = {
      testFilePath: FILE,
      status: 'failed',
      consoleOutput: [],
      testCases: [
        { ancestorTitles: ['TestTable'], title: 'one', fullName: 'TestTable one', status: 'passed', failureMessages: [] },
        { ancestorTitles: ['TestTable'], title: 'two', fullName: 'TestTable two', status: 'failed', failureMessages: ['x_test.go:9: bad'] },
        { ancestorTitles: [], title: 'TestTable', fullName: 'TestTable', status: 'failed', failureMessages: [], location: { line: 30, column: 1 }, isSuite: true },
      ],
    };
    new Adapter('/tmp').applyFileResult(store, FILE, fr);
    const table = store.getNode(makeNodeId(FILE, [], 'TestTable'))!;
    expect([table.type, table.status, table.children.length]).toEqual(['suite', 'failed', 2]);
    expect(store.getSummary()).toMatchObject({ total: 2, passed: 1, failed: 1 });
  });

  it('a parent that fails by itself (all subtests passed) shows failed with its own message', () => {
    const store = new ResultStore();
    store.fileDiscovered(FILE, FILE, 'calc_test.go');
    store.markFileRunning(FILE);
    new Adapter('/tmp').applyFileResult(store, FILE, {
      testFilePath: FILE, status: 'failed', consoleOutput: [],
      testCases: [
        { ancestorTitles: ['TestP'], title: 'sub', fullName: 'TestP sub', status: 'passed', failureMessages: [] },
        { ancestorTitles: [], title: 'TestP', fullName: 'TestP', status: 'failed', failureMessages: ['p_test.go:12: after the subtests'], isSuite: true },
      ],
    });
    const p = store.getNode(makeNodeId(FILE, [], 'TestP'))!;
    expect([p.type, p.status, p.failureMessages]).toEqual(['suite', 'failed', ['p_test.go:12: after the subtests']]);
    expect(store.getSummary()).toMatchObject({ total: 1, passed: 1, failed: 0 });
  });

  it('a parent passes after child suites that failed (testing.RunTests inside a test): deepest suite results first', () => {
    const store = new ResultStore();
    store.fileDiscovered(FILE, FILE, 'calc_test.go');
    store.markFileRunning(FILE);
    new Adapter('/tmp').applyFileResult(store, FILE, {
      testFilePath: FILE, status: 'passed', consoleOutput: [],
      testCases: [
        { ancestorTitles: ['TestR', 'InTest'], title: 'Test', fullName: 'TestR InTest Test', status: 'failed', failureMessages: [] },
        { ancestorTitles: [], title: 'TestR', fullName: 'TestR', status: 'passed', failureMessages: [], isSuite: true },
        { ancestorTitles: ['TestR'], title: 'InTest', fullName: 'TestR InTest', status: 'failed', failureMessages: [], isSuite: true },
      ],
    });
    expect(store.getNode(makeNodeId(FILE, [], 'TestR'))?.status).toBe('passed');
  });
});
