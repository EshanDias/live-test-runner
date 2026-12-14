'use strict';
/**
 * Coverage stays truthful while the session runs — Go, per test file from
 * per-test coverage (the trace hook), measured as the project's own Makefile
 * measures it (-coverpkg=./...: b.go counts as covered by a's tests).
 * Checks: e2e/lib/coverageLive.js; every step equals a plain `go test` with
 * the Makefile's flags.
 */
const live = require('../lib/coverageLive');

module.exports = {
  workspace: 'fixture:coverage-live-go',
  timeoutMs: 8 * 60_000,
  run: (ctx) => live.run(ctx, module.exports.spec),
  spec: {
    aTest: 'pkg/a/a_test.go', aSrc: 'pkg/a/a.go', bSrc: 'pkg/b/b.go', cSrc: 'pkg/c/c.go', eSrc: 'pkg/e/e.go', otherTest: 'tests/other/other_test.go',
    oneTest: 'TestOne',
    removeTwo: (s) => s.replace(/func TestTwo\(t \*testing\.T\) \{\n(?:.*\n)*?\}\n\n/, ''),
    shared: { src: 'pkg/s/s.go', test: 'tests/s1/s1_test.go', removeSecond: (s) => s.replace(/\nfunc TestSecond\(t \*testing\.T\) \{\n(?:.*\n)*?\}\n/, '') },
    stopCallingHelper: (s) => s.replace('return b.Helper(x)', 'return x + 1'),
    newFile: {
      path: 'pkg/c/d.go',
      content: 'package c\n\n// BrandNew is new.\nfunc BrandNew() string {\n\treturn "d"\n}\n',
      more: '\n// Another is newer.\nfunc Another() string {\n\treturn "dd"\n}\n',
    },
    framework: 'go',
    process: /^\[go#\d+\] > /,
    byName: / -run /,
  },
};
