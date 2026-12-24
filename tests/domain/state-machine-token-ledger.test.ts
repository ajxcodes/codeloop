const { test, describe } = require('node:test');
const assert = require('node:assert');
const { StateMachine } = require('../../dist/domain');

function legacySnapshot(): any {
  return {
    version: '1.0.0',
    currentStage: 'DISCOVERY',
    mode: 'standard',
    issue: 604,
    milestoneTitle: null,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    planPath: null,
    triagePayload: null,
    triageDisposition: null,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    history: [{ stage: 'DISCOVERY', timestamp: '2026-12-24T00:00:00.000Z' }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    planRevisionCount: 0,
    implementToGateLoops: 0,
    reviewDispatchCount: 0
  };
}

describe('state machine token ledger (issue #604)', () => {
  test('StateMachineSnapshot persists tokenLedger and legacy snapshots load without it', () => {
    const fresh = new StateMachine();
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(fresh.toSnapshot(), 'tokenLedger'),
      false,
      'a fresh machine must not write a tokenLedger key'
    );

    const usage = {
      stage: 'DISCOVERY',
      provider: 'opencode',
      model: 'gemini-2.5-pro',
      tier: 'pro',
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      estimatedCostUsd: 0.001
    };
    fresh.recordTokenUsage(usage);
    const snapshot = fresh.toSnapshot();
    assert.ok(Array.isArray(snapshot.tokenLedger));
    assert.strictEqual(snapshot.tokenLedger?.length, 1);

    const restored = StateMachine.fromSnapshot(snapshot);
    assert.deepStrictEqual(
      restored.tokenLedger.map((entry: any) => entry.toJSON()),
      snapshot.tokenLedger
    );
    assert.strictEqual(restored.cumulativeTokens, 150);

    const legacy = StateMachine.fromSnapshot(legacySnapshot());
    assert.strictEqual(legacy.tokenLedger.length, 0);
    assert.strictEqual(legacy.getStatus().tokenLedger.length, 0);
    assert.strictEqual(legacy.getStatus().tokenSavings.observedTokens, 0);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(legacy.toSnapshot(), 'tokenLedger'),
      false
    );

    fresh.reset();
    assert.strictEqual(fresh.tokenLedger.length, 0);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(fresh.toSnapshot(), 'tokenLedger'),
      false
    );
  });
});
