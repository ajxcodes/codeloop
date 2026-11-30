/**
 * codeloop - `merged` is a legal recorded delivery status (issue #554, AC2)
 *
 * `RecordedPullRequestStatus` was `created | existing | missing`, and hydration
 * coerced everything else to `missing`. A merged PR therefore read as merely
 * created (or not delivered at all) even though the checkpoint was honest.
 *
 * SMR1 - `merged` survives hydration
 * SMR2 - `merged` round-trips through `toSnapshot`
 * SMR3 - an unknown status still coerces to `missing`
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');

const { StateMachine } = require('../../dist/domain');

function snapshot(pullRequest: Record<string, unknown> | null): any {
  const now = '2026-11-01T00:00:00.000Z';
  return {
    version: '1.0.0',
    currentStage: 'COMPLETED',
    mode: 'implement',
    issue: 554,
    baseBranch: 'main',
    pullRequest,
    createdAt: now,
    updatedAt: now,
    history: [{ stage: 'COMPLETED', timestamp: now }]
  };
}

describe('StateMachine recorded pull request status (issue #554)', () => {
  test('SMR1: merged survives hydration', () => {
    const sm = StateMachine.fromSnapshot(snapshot({ number: 42, url: null, status: 'merged' }));

    assert.strictEqual(sm.pullRequest.status, 'merged');
    assert.strictEqual(sm.pullRequest.number, 42);
  });

  test('SMR2: merged round-trips through toSnapshot', () => {
    const sm = StateMachine.fromSnapshot(snapshot({ number: 42, url: null, status: 'merged' }));

    const roundTripped = StateMachine.fromSnapshot(sm.toSnapshot());

    assert.strictEqual(roundTripped.pullRequest.status, 'merged');
  });

  test('SMR3: an unknown status still coerces to missing', () => {
    const sm = StateMachine.fromSnapshot(snapshot({ number: 42, url: null, status: 'delivered' }));

    assert.strictEqual(sm.pullRequest.status, 'missing');
  });
});
