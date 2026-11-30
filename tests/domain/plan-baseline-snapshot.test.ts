/**
 * codeloop - PlanBaselineSnapshot guard (issue #541)
 *
 * PBS1 - the snapshot guard accepts a measured claim and rejects a malformed
 *        one, so a checkpoint can never carry "evidence" it cannot compare.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { isPlanBaselineSnapshot } = require('../../dist/domain');

describe('PlanBaselineSnapshot (issue #541)', () => {
  test('PBS1 the snapshot guard accepts a measured claim and rejects a malformed one (#541)', () => {
    const capturedAt = '2026-11-30T00:00:00.000Z';
    const snapshot = {
      planPath: '/repo/artifacts/plans/541/implementation_plan.md',
      capturedAt,
      stage: 'APPROVAL',
      claims: [
        {
          id: 'DA-METRICS-1',
          line: 9,
          command: "node -e 'console.log(4)'",
          declared: '{ additions: 4, deletions: 0 }',
          output: '{ additions: 4, deletions: 0 }',
          measured: '{ additions: 4, deletions: 0 }',
          workspaceDir: '/repo',
          capturedAt
        }
      ]
    };

    assert.strictEqual(isPlanBaselineSnapshot(snapshot), true);

    // A claim with no id and no evidence is not usable pre-state.
    assert.strictEqual(isPlanBaselineSnapshot({ claims: [{}] }), false);
    // A snapshot missing its own identity is not usable either.
    assert.strictEqual(isPlanBaselineSnapshot({ claims: [] }), false);
    assert.strictEqual(isPlanBaselineSnapshot(null), false);
  });
});
