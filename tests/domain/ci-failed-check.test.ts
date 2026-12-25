/**
 * codeloop - CI failing-check domain rules (issue #578, TR-5)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  isFailingCiConclusion,
  isFailureCiBucket,
  CI_FAILING_CONCLUSIONS,
  CI_IGNORED_CONCLUSIONS
} = require('../../dist/domain');

describe('CI failing check domain rule (issue #578)', () => {
  test('CI failing check rule counts only completed failure timed_out and action_required', () => {
    assert.strictEqual(isFailingCiConclusion('completed', 'failure'), true);
    assert.strictEqual(isFailingCiConclusion('completed', 'timed_out'), true);
    assert.strictEqual(isFailingCiConclusion('completed', 'action_required'), true);
    assert.strictEqual(isFailingCiConclusion('COMPLETED', 'FAILURE'), true);

    assert.strictEqual(isFailingCiConclusion('completed', 'cancelled'), false);
    assert.strictEqual(isFailingCiConclusion('completed', 'skipped'), false);
    assert.strictEqual(isFailingCiConclusion('completed', 'neutral'), false);
    assert.strictEqual(isFailingCiConclusion('in_progress', 'failure'), false);
    assert.strictEqual(isFailingCiConclusion('queued', 'failure'), false);
    assert.strictEqual(isFailingCiConclusion('in_progress', 'cancelled'), false);

    assert.deepStrictEqual([...CI_FAILING_CONCLUSIONS], [
      'failure',
      'timed_out',
      'action_required'
    ]);
    assert.deepStrictEqual([...CI_IGNORED_CONCLUSIONS], ['cancelled', 'skipped', 'neutral']);

    // #575 compatibility: cancelled is terminal-but-ignored, not a failure.
    assert.strictEqual(isFailureCiBucket('fail'), true);
    assert.strictEqual(isFailureCiBucket('cancel'), false);
    assert.strictEqual(isFailureCiBucket('skipping'), false);
  });
});
