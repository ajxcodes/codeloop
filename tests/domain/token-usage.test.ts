const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  StageTokenUsage,
  TaskTokenLedger,
  calculateTokenSavings,
  cumulativeTokens,
  estimateTokenCostUsd,
  isTokenBudgetExceeded,
  ValidationError
} = require('../../dist/domain');

describe('token usage value objects (issue #604)', () => {
  test('StageTokenUsage validates fields and computes estimated cost from tier pricing', () => {
    const base = {
      stage: 'DISCOVERY',
      provider: 'opencode',
      model: 'gemini-2.5-pro',
      tier: 'pro',
      inputTokens: 1000,
      outputTokens: 500
    };

    assert.throws(
      () => new StageTokenUsage({ ...base, inputTokens: -1 }),
      (err: any) => err instanceof ValidationError
    );
    assert.throws(
      () => new StageTokenUsage({ ...base, inputTokens: 1.5 }),
      (err: any) => err instanceof ValidationError
    );
    assert.throws(
      () => new StageTokenUsage({ ...base, outputTokens: -1 }),
      (err: any) => err instanceof ValidationError
    );
    assert.throws(
      () => new StageTokenUsage({ ...base, tier: 'bogus' }),
      (err: any) => err instanceof ValidationError
    );

    assert.strictEqual(
      StageTokenUsage.fromJSON({
        stage: 'DISCOVERY',
        provider: '',
        model: 'm',
        tier: 'pro',
        inputTokens: -1,
        outputTokens: 0,
        cachedTokens: 0,
        estimatedCostUsd: 0
      }),
      null
    );
    assert.strictEqual(estimateTokenCostUsd('pro', 1_000_000, 1_000_000, 0), 6.25);

    const usage = new StageTokenUsage(base);
    const json = usage.toJSON();
    assert.deepStrictEqual(Object.keys(json), [
      'stage',
      'provider',
      'model',
      'tier',
      'inputTokens',
      'outputTokens',
      'cachedTokens',
      'estimatedCostUsd'
    ]);
    assert.strictEqual(json.cachedTokens, 0);
    assert.strictEqual(json.estimatedCostUsd, 0.00375);
    assert.strictEqual(usage.totalTokens, 1500);

    const cached = new StageTokenUsage({ ...base, cachedTokens: 400 });
    assert.strictEqual(cached.totalTokens, 1500, 'cached tokens are informational only');
  });

  test('calculateTokenSavings compares fresh-context handoffs and flash_lite routing against monolithic growth', () => {
    const entries = [
      new StageTokenUsage({
        stage: 'DISCOVERY',
        provider: 'opencode',
        model: 'gemini-2.5-pro',
        tier: 'pro',
        inputTokens: 1000,
        outputTokens: 500,
        cachedTokens: 0,
        estimatedCostUsd: 0.01
      }),
      new StageTokenUsage({
        stage: 'QUALITY_GATE',
        provider: 'opencode',
        model: 'gemini-3.5-flash-lite',
        tier: 'flash_lite',
        inputTokens: 2000,
        outputTokens: 1000,
        cachedTokens: 0,
        estimatedCostUsd: 0.001
      })
    ];

    const savings = calculateTokenSavings(entries);
    assert.strictEqual(savings.observedTokens, 4500);
    assert.strictEqual(savings.contextIsolationSavedTokens, 1500);
    assert.strictEqual(savings.monolithicEstimatedTokens, 6000);
    assert.ok(savings.routingSavedUsd > 0, `routing savings must be positive: ${savings.routingSavedUsd}`);
    assert.strictEqual(savings.estimatedCostUsd, 0.011);
    assert.strictEqual(cumulativeTokens(entries), 4500);

    const single = calculateTokenSavings([entries[0]]);
    assert.strictEqual(single.contextIsolationSavedTokens, 0);

    assert.strictEqual(isTokenBudgetExceeded(150000, 150000), false);
    assert.strictEqual(isTokenBudgetExceeded(150001, 150000), true);

    const ledger = new TaskTokenLedger([
      {
        stage: 'DISCOVERY',
        provider: 'opencode',
        model: 'gemini-2.5-pro',
        tier: 'pro',
        inputTokens: 100,
        outputTokens: 50,
        cachedTokens: 40,
        estimatedCostUsd: 0.001
      }
    ]);
    assert.strictEqual(ledger.cumulativeTokens, 150, 'cached tokens never enter cumulative totals');
  });
});
