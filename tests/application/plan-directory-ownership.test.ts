/**
 * codeloop - plan-directory ownership guard (issue #525, #457 AC1)
 *
 * TR-8: a completed foreign plan directory is refused and the documented
 * acknowledgement escape is recorded.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const {
  assessPlanDirectoryOwnership,
  assertOwnershipAcknowledged
} = require('../../dist/application');

function state(issue: number, planDir: string, currentStage: string): any {
  return {
    version: '1.0.0',
    currentStage,
    mode: 'standard',
    issue,
    planDir,
    planPath: null,
    triagePayload: null,
    triageDisposition: null,
    approvedPlanDigest: null,
    approvedPlanPath: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    history: [{ stage: currentStage, timestamp: '2026-11-01T00:00:00.000Z' }]
  };
}

function repoWith(states: readonly unknown[]): any {
  return {
    load: () => null,
    save: () => {},
    reset: () => {},
    getStateFilePath: () => '/mock/state.json',
    listAllStates: () => states
  };
}

describe('plan-directory ownership (issue #525)', () => {
  test('a completed foreign plan directory is refused and the acknowledgement is recorded (#525)', async () => {
    const stateRepo = repoWith([
      state(425, '/repo/artifacts/plans/425-task-plan', 'COMPLETED'),
      state(519, '/repo/artifacts/plans/519-open', 'IMPLEMENT')
    ]);

    const result = await assessPlanDirectoryOwnership({
      planDir: '/repo/artifacts/plans/425-task-plan',
      issue: 525,
      stateRepo
    });

    assert.strictEqual(result.blocked, true);
    assert.strictEqual(result.ownerIssue, 425);

    let refusal: Error | null = null;
    try {
      assertOwnershipAcknowledged(result, '/repo/artifacts/plans/425-task-plan');
    } catch (error: unknown) {
      refusal = error as Error;
    }
    assert.ok(refusal, 'a completed foreign directory must be refused');
    assert.match((refusal as Error).message, /owned by issue #425/);

    const acknowledged = await assessPlanDirectoryOwnership({
      planDir: '/repo/artifacts/plans/425-task-plan',
      issue: 525,
      stateRepo,
      allowForeign: true
    });
    assert.strictEqual(acknowledged.blocked, false);
    assert.strictEqual(acknowledged.ownerIssue, 425);

    const running = await assessPlanDirectoryOwnership({
      planDir: '/repo/artifacts/plans/519-open',
      issue: 525,
      stateRepo
    });
    assert.strictEqual(running.blocked, false, 'only a COMPLETED owner is refused');

    const own = await assessPlanDirectoryOwnership({
      planDir: '/repo/artifacts/plans/525-task-plan',
      issue: 525,
      stateRepo
    });
    assert.strictEqual(own.blocked, false);
  });
});
