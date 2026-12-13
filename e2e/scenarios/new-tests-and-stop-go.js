'use strict';
/** Go: new test files (in new packages) / cases while the session is on, and ▶ Run after Stop (see lib/newTestsAndStop.js). */
const { newTestsAndStopScenario } = require('../lib/newTestsAndStop');

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 6 * 60_000,
  run: (ctx) => newTestsAndStopScenario(ctx, {
    dir: 'newtests',
    file: (n) => `${n}/${n}_test.go`,
    body: ['package newtest\n\nimport "testing"\n\nfunc TestOne(t *testing.T) {}\n', '\nfunc Test_two(t *testing.T) {}\n'],
  }),
};
