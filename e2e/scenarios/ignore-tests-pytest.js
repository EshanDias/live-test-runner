'use strict';
/** Ignore tests until Stop on a pytest project: deselected by exact node id (see lib/ignoreTests.js). */
const { ignoreTestsScenario } = require('../lib/ignoreTests');

module.exports = {
  workspace: 'fixture:pytest-basic',
  timeoutMs: 6 * 60_000,
  run: (ctx) => ignoreTestsScenario(ctx, {
    file: 'tests/test_cart.py',
    test: 'TestCart test_add',
    sibling: 'TestCart test_empty',
    suite: 'TestCart TestNested',
    otherFile: 'tests/test_pricing.py',
    source: 'src/shop/cart.py',
  }),
};
