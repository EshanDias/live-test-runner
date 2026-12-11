'use strict';
/** Ignore tests until Stop on a Jest project (see lib/ignoreTests.js). */
const { ignoreTestsScenario } = require('../lib/ignoreTests');

module.exports = {
  workspace: 'fixture:basic',
  timeoutMs: 6 * 60_000,
  run: (ctx) => ignoreTestsScenario(ctx, {
    file: 'src/math.test.js',
    test: 'Math utils adds numbers',
    sibling: 'Math utils multiplies numbers',
    sameName: 'Other suite adds numbers',
    suite: 'Other suite',
    otherFile: 'src/strings.test.js',
    source: 'src/math.js',
  }),
};
