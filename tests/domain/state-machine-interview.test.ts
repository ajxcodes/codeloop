/**
 * codeloop - StateMachine INTERVIEW stage and spec reference persistence (issue #610, TR-2)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  StateMachine,
  STAGES,
  LIFECYCLE_STAGE_ORDER,
  STAGE_INITIALIZED,
  STAGE_INGEST,
  STAGE_DISCOVERY,
  STAGE_INTERVIEW,
  STAGE_PLAN,
  STAGE_TRIAGE
} = require('../../dist/domain');

const HASH = 'a'.repeat(64);

function smAt(stage: string) {
  const sm = StateMachine.createInitial({ issue: 610 });
  if (stage === STAGE_INGEST) sm.transition(STAGE_INGEST);
  if (stage === STAGE_DISCOVERY) sm.transition(STAGE_DISCOVERY);
  return sm;
}

describe('StateMachine INTERVIEW placement and spec persistence (issue #610)', () => {
  test('StateMachine places INTERVIEW between DISCOVERY and PLAN and persists spec references only when recorded', () => {
    assert.strictEqual(STAGES.INTERVIEW, 'INTERVIEW');
    assert.strictEqual(smAt(STAGE_INITIALIZED).canTransition(STAGE_INTERVIEW), true);
    assert.strictEqual(smAt(STAGE_INGEST).canTransition(STAGE_INTERVIEW), true);
    assert.strictEqual(smAt(STAGE_DISCOVERY).canTransition(STAGE_INTERVIEW), true);

    const interview = smAt(STAGE_INTERVIEW);
    interview.transition(STAGE_INTERVIEW);
    assert.strictEqual(interview.canTransition(STAGE_PLAN), true);
    assert.strictEqual(interview.canTransition(STAGE_TRIAGE), true);

    assert.ok(
      LIFECYCLE_STAGE_ORDER.indexOf(STAGE_INTERVIEW) > LIFECYCLE_STAGE_ORDER.indexOf(STAGE_DISCOVERY)
    );
    assert.ok(
      LIFECYCLE_STAGE_ORDER.indexOf(STAGE_INTERVIEW) < LIFECYCLE_STAGE_ORDER.indexOf(STAGE_PLAN)
    );

    const bare = StateMachine.createInitial({ issue: 610 }).toSnapshot();
    assert.strictEqual(Object.prototype.hasOwnProperty.call(bare, 'specPath'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(bare, 'specHash'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(bare, 'specAssumptions'), false);

    const sm = smAt(STAGE_INTERVIEW);
    sm.transition(STAGE_INTERVIEW);
    sm.recordSpecReference({
      path: 'artifacts/plans/610-x/spec.md',
      hash: HASH,
      assumptions: false
    });
    const snapshot = sm.toSnapshot();
    assert.strictEqual(snapshot.specPath, 'artifacts/plans/610-x/spec.md');
    assert.strictEqual(snapshot.specHash, HASH);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(snapshot, 'specAssumptions'), false);

    const hydrated = StateMachine.fromSnapshot(JSON.parse(JSON.stringify(snapshot)));
    assert.strictEqual(hydrated.specPath, 'artifacts/plans/610-x/spec.md');
    assert.strictEqual(hydrated.specHash, HASH);
    assert.strictEqual(hydrated.specAssumptions, false);

    hydrated.recordSpecReference({
      path: 'artifacts/plans/610-x/spec.md',
      hash: HASH,
      assumptions: true
    });
    const yoloSnapshot = hydrated.toSnapshot();
    assert.strictEqual(yoloSnapshot.specAssumptions, true);
    assert.strictEqual(StateMachine.fromSnapshot(yoloSnapshot).specAssumptions, true);

    hydrated.reset();
    assert.strictEqual(hydrated.specPath, null);
    assert.strictEqual(hydrated.specHash, null);
    assert.strictEqual(hydrated.specAssumptions, false);
    const resetSnapshot = hydrated.toSnapshot();
    assert.strictEqual(Object.prototype.hasOwnProperty.call(resetSnapshot, 'specPath'), false);
  });
});
