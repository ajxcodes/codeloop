const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  aggregateFleetBudget,
  cumulativeTokensFromTaskSnapshot
} = require('../../dist/application');

describe('fleet token budget aggregation (issue #612)', () => {
  test('aggregates per-issue ledgers and uses strict greater-than for exhaustion', () => {
    const usage = [
      { issue: 612, tokens: 60 },
      { issue: 613, tokens: 40 },
      { issue: 614, tokens: 0 }
    ];
    const exact = aggregateFleetBudget(usage, 100);
    assert.strictEqual(exact.total, 100);
    assert.strictEqual(exact.exceeded, false);
    assert.deepStrictEqual(exact.perIssue, { '612': 60, '613': 40, '614': 0 });
    assert.strictEqual(exact.threshold, 100);

    const over = aggregateFleetBudget(usage, 99);
    assert.strictEqual(over.total, 100);
    assert.strictEqual(over.exceeded, true);
    assert.match(over.message, /exceeded/i);
  });

  test('reads cumulative tokens from a task snapshot tokenLedger', () => {
    const snapshot = {
      tokenLedger: [
        {
          stage: 'PLAN',
          provider: 'opencode',
          model: 'gemini-2.5-pro',
          tier: 'pro',
          inputTokens: 80,
          outputTokens: 40,
          cachedTokens: 0,
          estimatedCostUsd: 0.001
        }
      ]
    };
    assert.strictEqual(cumulativeTokensFromTaskSnapshot(snapshot), 120);
    assert.strictEqual(cumulativeTokensFromTaskSnapshot(null), 0);
    assert.strictEqual(cumulativeTokensFromTaskSnapshot({ tokenLedger: 'bad' }), 0);
  });
});
