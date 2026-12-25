/**
 * codeloop - AWAIT_CI poll/Critique domain rules (issue #601, TR-1..TR-3)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  CiWatch,
  isTerminalCiBucket,
  isFailureCiBucket,
  hasPendingCiBucket,
  isActionableCritiqueSeverity,
  isCritiqueCheckName,
  ciPollJobId,
  isTerminalCiPollOutcome
} = require('../../dist/domain');

const NOW = '2026-12-01T00:00:00.000Z';

describe('AWAIT_CI poll/Critique domain rules (issue #601)', () => {
  test('skipped checks are terminal and ignored while pending checks keep the watch open', () => {
    const skippedCheck = {
      name: 'Auto-Tag & Release',
      state: 'SKIPPED',
      bucket: 'skipping',
      link: 'https://github.com/example/repo/runs/1',
      completedAt: NOW
    };
    const pendingCheck = {
      name: 'unit-tests',
      state: 'IN_PROGRESS',
      bucket: 'pending',
      link: 'https://github.com/example/repo/runs/2',
      completedAt: null
    };
    const passCheck = {
      name: 'unit-tests',
      state: 'SUCCESS',
      bucket: 'pass',
      link: 'https://github.com/example/repo/runs/3',
      completedAt: NOW
    };

    assert.strictEqual(isTerminalCiBucket('skipping'), true);
    assert.strictEqual(isFailureCiBucket('skipping'), false);
    assert.strictEqual(hasPendingCiBucket([skippedCheck]), false);
    assert.strictEqual(hasPendingCiBucket([skippedCheck, pendingCheck]), true);
    assert.strictEqual(hasPendingCiBucket([skippedCheck, passCheck]), false);
  });

  test('critique severity filter keeps warning or higher and skips suggestion and info', () => {
    assert.strictEqual(isActionableCritiqueSeverity('critical'), true);
    assert.strictEqual(isActionableCritiqueSeverity('error'), true);
    assert.strictEqual(isActionableCritiqueSeverity('warning'), true);
    assert.strictEqual(isActionableCritiqueSeverity('suggestion'), false);
    assert.strictEqual(isActionableCritiqueSeverity('info'), false);
    assert.strictEqual(isCritiqueCheckName('Critique AI Code Review / Critique Reviewer'), true);
    assert.strictEqual(isCritiqueCheckName('unit-tests'), false);
  });

  test('ci poll state and critique state round trip while legacy watches omit them', () => {
    const legacy = new CiWatch({
      headSha: 'sha-1',
      status: 'pending',
      checks: [],
      startedAt: NOW,
      completedAt: null,
      timedOut: false
    });
    const legacyJson = legacy.toJSON();
    assert.strictEqual('poll' in legacyJson, false);
    assert.strictEqual('critique' in legacyJson, false);

    const withState = new CiWatch({
      headSha: 'sha-1',
      status: 'pending',
      checks: [],
      startedAt: NOW,
      completedAt: null,
      timedOut: false,
      critique: {
        status: 'completed',
        outcome: 'critique_warnings',
        checkName: 'Critique Reviewer',
        runUrl: 'https://github.com/example/repo/runs/11',
        actionableCount: 1,
        skippedCount: 2,
        detail: 'Critique check Critique Reviewer completed',
        evaluatedAt: NOW
      },
      poll: {
        jobId: 'ci-poll:601:sha-1',
        status: 'running',
        outcome: 'pending',
        startedAt: NOW,
        heartbeatAt: NOW,
        leaseExpiresAt: '2026-12-01T00:01:30.000Z',
        lastPollAt: NOW,
        finishedAt: null,
        stopReason: null,
        attempts: 2,
        detail: 'outcome=pending',
        failedChecks: []
      }
    });
    assert.deepStrictEqual(CiWatch.fromJSON(withState.toJSON()).toJSON(), withState.toJSON());
    assert.strictEqual(ciPollJobId(601, 'sha-1'), 'ci-poll:601:sha-1');
    assert.strictEqual(isTerminalCiPollOutcome('passed'), true);
    assert.strictEqual(isTerminalCiPollOutcome('pending'), false);
  });
});
