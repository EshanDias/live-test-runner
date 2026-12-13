'use strict';
/**
 * Ignore tests until Stop on a Go module: an ignored top-level test leaves
 * the -run list, an ignored suite (a test with subtests) too, an ignored
 * file's package is not run (see lib/ignoreTests.js).
 */
const { ignoreTestsScenario } = require('../lib/ignoreTests');

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 8 * 60_000,
  run: (ctx) => ignoreTestsScenario(ctx, {
    file: 'calc/calc_test.go',
    test: 'TestAdd',
    sibling: 'TestParallel n1',
    suite: 'TestTable',
    otherFile: 'greet/greet_test.go',
    source: 'calc/calc.go',
  }),
};
