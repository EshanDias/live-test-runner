'use strict';
/** AI-assistant bridge on a Go module (see ai-bridge.js and lib/aiBridge.js). The bug panics inside the source file. */
const { aiBridgeScenario } = require('../lib/aiBridge');

module.exports = {
  workspace: 'fixture:go-basic',
  timeoutMs: 6 * 60_000,
  run: (ctx) => aiBridgeScenario(ctx, {
    source: [
      'aicart/aicart.go',
      'package aicart\n\n// Total adds the prices.\nfunc Total(prices []int) int {\n\tt := 0\n\tfor i := range prices {\n\t\tt += prices[i+1]\n\t}\n\treturn t\n}\n',
      'package aicart\n\n// Total adds the prices.\nfunc Total(prices []int) int {\n\tt := 0\n\tfor i := range prices {\n\t\tt += prices[i]\n\t}\n\treturn t\n}\n',
    ],
    test: [
      'aicart/aicart_test.go',
      'package aicart\n\nimport "testing"\n\nfunc TestEmptyCart(t *testing.T) {\n\tif Total(nil) != 0 {\n\t\tt.Fatal("empty")\n\t}\n}\n\nfunc TestTotalsPrices(t *testing.T) {\n\tif got := Total([]int{2, 3}); got != 5 {\n\t\tt.Fatalf("Total = %d, want 5", got)\n\t}\n}\n',
    ],
    failing: 'TestTotalsPrices',
    comment: '//',
    addCase: ['\nfunc TestOneMore(t *testing.T) {\n\tif Total([]int{1}) != 1 {\n\t\tt.Fatal("one")\n\t}\n}\n', 'TestOneMore'],
    trace: true,
  }),
};
