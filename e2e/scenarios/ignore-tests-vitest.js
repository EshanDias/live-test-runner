'use strict';
/** Ignore tests until Stop on a Vitest project (see lib/ignoreTests.js). */
const { ignoreTestsScenario } = require('../lib/ignoreTests');

module.exports = {
  workspace: 'fixture:vitest-basic',
  timeoutMs: 6 * 60_000,
  run: (ctx) => ignoreTestsScenario(ctx, {
    file: 'src/math.test.js',
    test: 'Math utils divide divides',
    sibling: 'Math utils adds numbers',
    suite: 'Math utils divide',
    otherFile: 'src/strings.test.ts',
    source: 'src/math.js',
  }),
};
