const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  StateMachine,
  STAGE_INITIALIZED,
  STAGE_INGEST,
  STAGE_DISCOVERY,
  STAGE_PLAN
} = require('../../dist/domain');

function record(name: string, status = 'COMPLETED') {
  return {
    name,
    type: 'mcp',
    status,
    digestPath: status === 'COMPLETED' ? `/tmp/${name}.md` : null,
    error: status === 'FAILED' ? 'boom' : null,
    updatedAt: '2026-12-25T00:00:00.000Z'
  };
}

function legacySnapshot(overrides: Record<string, unknown> = {}) {
  return {
    version: '1.0.0',
    currentStage: 'DISCOVERY',
    mode: 'standard',
    issue: 609,
    milestoneTitle: null,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    planPath: null,
    triagePayload: null,
    triageDisposition: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    history: [{ stage: 'DISCOVERY', timestamp: '2026-12-25T00:00:00.000Z' }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    planRevisionCount: 0,
    implementToGateLoops: 0,
    reviewDispatchCount: 0,
    discoveryDispatchCount: 0,
    planDispatchCount: 0,
    implementationDispatchCount: 0,
    planEmptyParkCount: 0,
    ...overrides
  };
}

describe('StateMachine ingest persistence (issue #609)', () => {
  test('StateMachine persists ingestSources conditionally and allows only INITIALIZED -> INGEST -> DISCOVERY/PLAN', () => {
    const fresh = new StateMachine();
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(fresh.toSnapshot(), 'ingestSources'),
      false,
      'fresh snapshot must not gain an ingestSources key'
    );
    assert.deepStrictEqual(fresh.getStatus().ingestSources, []);

    fresh.setIngestSources([record('slack'), record('sentry', 'PENDING')]);
    fresh.recordIngestSource(record('sentry', 'FAILED'));
    assert.strictEqual(fresh.ingestSources.length, 2);
    assert.strictEqual(fresh.ingestSources[1].status, 'FAILED');
    const snapshot = fresh.toSnapshot();
    assert.strictEqual(snapshot.ingestSources?.length, 2);
    const restored = StateMachine.fromSnapshot(snapshot);
    assert.deepStrictEqual(restored.ingestSources, fresh.ingestSources);

    // Transitioning INTO INGEST starts a fresh round and clears records.
    fresh.transition(STAGE_INGEST, { ingestNextStage: 'DISCOVERY' });
    assert.deepStrictEqual(fresh.ingestSources, []);
    fresh.setIngestSources([record('slack')]);
    fresh.transition(STAGE_DISCOVERY);
    assert.strictEqual(fresh.ingestSources.length, 1, 'leaving INGEST preserves records');

    // Legal transitions.
    const machine = new StateMachine();
    machine.transition(STAGE_INGEST, { ingestNextStage: 'PLAN' });
    assert.strictEqual(machine.currentStage, STAGE_INGEST);
    machine.transition(STAGE_PLAN);
    assert.strictEqual(machine.currentStage, STAGE_PLAN);

    const illegal = new StateMachine();
    illegal.transition(STAGE_DISCOVERY);
    assert.strictEqual(
      illegal.canTransition(STAGE_INGEST),
      false,
      'another stage must not transition into INGEST'
    );

    const legacy = StateMachine.fromSnapshot(legacySnapshot());
    assert.deepStrictEqual(legacy.getStatus().ingestSources, []);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(legacy.toSnapshot(), 'ingestSources'),
      false
    );

    const malformed = StateMachine.fromSnapshot(
      legacySnapshot({
        ingestSources: [null, 42, { name: 'ok', type: 'mcp', status: 'COMPLETED' }, { name: 'bad name' }]
      })
    );
    assert.strictEqual(malformed.ingestSources.length, 1);
    assert.strictEqual(malformed.ingestSources[0].name, 'ok');

    const reset = StateMachine.fromSnapshot(snapshot);
    reset.reset();
    assert.deepStrictEqual(reset.ingestSources, []);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(reset.toSnapshot(), 'ingestSources'),
      false
    );
  });
});
