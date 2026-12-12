'use strict';
/** Ignore tests until Stop on an Angular workspace: the builder's --filter (see lib/ignoreTests.js). */
const { ignoreTestsScenario } = require('../lib/ignoreTests');

module.exports = {
  workspace: 'fixture:angular',
  timeoutMs: 10 * 60_000,
  run: (ctx) => ignoreTestsScenario(ctx, {
    file: 'src/app/cart.spec.ts',
    test: 'Cart discount halves with HALF',
    sibling: 'Cart starts empty',
    suite: 'Cart discount',
    otherFile: 'src/app/app.spec.ts',
    source: 'src/app/cart.ts',
  }),
};
