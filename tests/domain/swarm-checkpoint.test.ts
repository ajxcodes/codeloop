const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  SwarmRunCheckpoint,
  SwarmIssueWorkerRecord,
  SwarmOrchestrationError,
  StageLease
} = require('../../dist/domain');

const NOW = '2026-12-25T00:00:00.000Z';

describe('swarm checkpoint value objects (issue #612)', () => {
  test('SwarmRunCheckpoint round-trips and clones budget/stop immutably', () => {
    const checkpoint = SwarmRunCheckpoint.initial({
      runKey: 'm612-demo',
      milestone: { number: 612, title: 'Demo' },
      mode: 'swarm',
      collectorBranch: 'phase/612-demo',
      baseBranch: 'main',
      queueOrder: [612, 613],
      tokenBudget: 1000,
      now: NOW
    });
    assert.strictEqual(checkpoint.schemaVersion, 1);
    assert.strictEqual(checkpoint.budget.exhausted, false);
    assert.strictEqual(checkpoint.stop, null);

    const withBudget = checkpoint.withBudget(
      { spentTokens: 120, exhausted: true, recordedAt: NOW },
      '2026-12-25T00:01:00.000Z'
    );
    assert.strictEqual(withBudget.budget.spentTokens, 120);
    assert.strictEqual(withBudget.budget.exhausted, true);
    assert.strictEqual(checkpoint.budget.spentTokens, 0);
    assert.strictEqual(withBudget.updatedAt, '2026-12-25T00:01:00.000Z');

    const withStop = withBudget.withStop(
      {
        code: 'FLEET_BUDGET_EXCEEDED',
        reason: 'over budget',
        humanGate: true,
        recordedAt: NOW
      },
      '2026-12-25T00:02:00.000Z'
    );
    assert.strictEqual(withStop.stop.code, 'FLEET_BUDGET_EXCEEDED');

    const reparsed = SwarmRunCheckpoint.parse(JSON.parse(JSON.stringify(withStop.toJSON())));
    assert.deepStrictEqual(reparsed.toJSON(), withStop.toJSON());
  });

  test('SwarmRunCheckpoint fails closed on corrupt state', () => {
    const valid = SwarmRunCheckpoint.initial({
      runKey: 'm612-demo',
      milestone: { number: 612, title: 'Demo' },
      mode: 'swarm',
      collectorBranch: null,
      baseBranch: 'main',
      queueOrder: [612],
      tokenBudget: 100,
      now: NOW
    }).toJSON();
    assert.throws(
      () => SwarmRunCheckpoint.parse({ ...valid, schemaVersion: 2 }),
      (err: any) =>
        err instanceof SwarmOrchestrationError && err.reason === 'corrupt_state'
    );
    assert.throws(
      () => SwarmRunCheckpoint.parse({ ...valid, unknownField: true }),
      (err: any) =>
        err instanceof SwarmOrchestrationError && err.reason === 'corrupt_state'
    );
    assert.throws(
      () => SwarmRunCheckpoint.parse('not-an-object'),
      (err: any) =>
        err instanceof SwarmOrchestrationError && err.reason === 'corrupt_state'
    );
  });

  test('SwarmIssueWorkerRecord round-trips leases and fails closed on corrupt state', () => {
    const lease = StageLease.acquire({
      issue: 612,
      stage: 'PLAN',
      role: 'swarm-worker',
      attempt: 1,
      now: NOW,
      ttlSeconds: 60
    });
    const record = SwarmIssueWorkerRecord.initial({
      runKey: 'm612-demo',
      issue: 612,
      dependsOn: [610],
      workerCheckpointPath: '/tmp/swarm/m612-demo/issues/612.json',
      now: NOW
    })
      .withStatus('ACTIVE', NOW)
      .withLease(lease, NOW)
      .withPatch({ attempt: 1, workerId: 'worker-1', lastError: null }, NOW);

    const json = record.toJSON();
    assert.strictEqual(json.lease.leaseId, lease.leaseId);
    const reparsed = SwarmIssueWorkerRecord.parse(JSON.parse(JSON.stringify(json)));
    assert.deepStrictEqual(reparsed.toJSON(), json);
    assert.strictEqual(reparsed.lease.leaseId, lease.leaseId);

    assert.throws(
      () => SwarmIssueWorkerRecord.parse({ ...json, schemaVersion: 99 }),
      (err: any) =>
        err instanceof SwarmOrchestrationError && err.reason === 'corrupt_state'
    );
    assert.throws(
      () => SwarmIssueWorkerRecord.parse({ ...json, status: 'RUNNING' }),
      (err: any) =>
        err instanceof SwarmOrchestrationError && err.reason === 'corrupt_state'
    );
    assert.throws(
      () => SwarmIssueWorkerRecord.parse({ ...json, lease: { bogus: true } }),
      (err: any) =>
        err instanceof SwarmOrchestrationError && err.reason === 'corrupt_state'
    );
  });
});
