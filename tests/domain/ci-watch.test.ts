/**
 * codeloop - AWAIT_CI domain value objects and state machine tests
 * (issue #575, TR-21 to TR-24)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  StateMachine,
  STAGES,
  STAGE_INITIALIZED,
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT,
  STAGE_AWAIT_CI,
  STAGE_COMPLETED,
  STAGE_TRIAGE,
  ALLOWED_TRANSITIONS,
  HUMAN_WAIT_GATES,
  GATE_AWAIT_CI,
  CiWatch,
  TriageEntry,
  normaliseCiChecks,
  isTerminalCiBucket,
  isFailureCiBucket,
  hasPendingCiBucket
} = require('../../dist/domain');

const ISSUE = 575;
const NOW = '2026-12-01T00:00:00.000Z';

function legacySnapshot(): any {
  return {
    version: '1.0.0',
    currentStage: STAGE_COMMIT,
    mode: 'standard',
    issue: ISSUE,
    baseBranch: 'main',
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: STAGE_COMMIT, timestamp: NOW }]
  };
}

describe('AWAIT_CI domain (issue #575)', () => {
  test('AWAIT_CI state machine registers the stage transitions and gate pause', () => {
    assert.strictEqual(STAGES.AWAIT_CI, STAGE_AWAIT_CI);
    assert.ok(ALLOWED_TRANSITIONS[STAGE_COMMIT].includes(STAGE_AWAIT_CI));
    assert.ok(ALLOWED_TRANSITIONS[STAGE_AWAIT_CI].includes(STAGE_COMPLETED));
    assert.ok(ALLOWED_TRANSITIONS[STAGE_AWAIT_CI].includes(STAGE_TRIAGE));
    assert.ok(HUMAN_WAIT_GATES.includes(GATE_AWAIT_CI));

    const sm = StateMachine.createInitial({ mode: 'standard', issue: ISSUE });
    sm.transition(STAGE_DISCOVERY);
    sm.transition(STAGE_PLAN);
    sm.transition(STAGE_APPROVAL);
    sm.transition(STAGE_IMPLEMENT);
    sm.transition(STAGE_QUALITY_GATE);
    sm.transition(STAGE_REVIEW);
    sm.transition(STAGE_COMMIT);
    sm.transition(STAGE_AWAIT_CI);
    assert.strictEqual(sm.currentStage, STAGE_AWAIT_CI);
    sm.pauseAtGate(GATE_AWAIT_CI);
    assert.strictEqual(sm.pausedAtGate, GATE_AWAIT_CI);
    sm.setCiWatch(new CiWatch({ status: 'pending', startedAt: NOW }));

    const resetSm = StateMachine.fromSnapshot(sm.toSnapshot());
    resetSm.reset();
    assert.strictEqual(resetSm.currentStage, STAGE_INITIALIZED);
    assert.strictEqual(resetSm.ciWatch, null);
    assert.strictEqual(resetSm.triageEntry, null);
  });

  test('ciWatch and triageEntry serialization keeps legacy snapshots byte-identical', () => {
    const legacy = legacySnapshot();
    assert.strictEqual('ciWatch' in legacy, false);
    assert.strictEqual('triageEntry' in legacy, false);

    const fromLegacy = StateMachine.fromSnapshot(legacy);
    const legacyRoundTrip = fromLegacy.toSnapshot();
    assert.strictEqual('ciWatch' in legacyRoundTrip, false);
    assert.strictEqual('triageEntry' in legacyRoundTrip, false);
    assert.strictEqual(StateMachine.fromSnapshot(legacy).triageEntry, null);

    const sm = StateMachine.fromSnapshot(legacy);
    sm.setCiWatch(
      new CiWatch({
        headSha: 'sha-1',
        status: 'pending',
        checks: normaliseCiChecks([
          { name: 'unit-tests', state: 'IN_PROGRESS', bucket: 'pending' }
        ]),
        startedAt: NOW
      })
    );
    sm.setTriageEntry(
      new TriageEntry({
        decision: 'declined',
        evidenceKeys: ['id:1'],
        recordedAt: NOW
      })
    );
    assert.deepStrictEqual(
      StateMachine.fromSnapshot(sm.toSnapshot()).ciWatch.toJSON(),
      sm.ciWatch.toJSON()
    );
    assert.deepStrictEqual(
      StateMachine.fromSnapshot(sm.toSnapshot()).triageEntry.toJSON(),
      sm.triageEntry.toJSON()
    );
  });

  test('triageEntry covers only recorded evidence keys and rejects malformed snapshots', () => {
    const entry = new TriageEntry({
      decision: 'declined',
      evidenceKeys: ['id:1', 'body:x', 'id:1'],
      recordedAt: NOW
    });

    assert.strictEqual(entry.covers('id:1'), true);
    assert.strictEqual(entry.covers('id:2'), false);
    assert.strictEqual(entry.coversAll(['id:1', 'body:x']), true);
    assert.strictEqual(entry.coversAll(['id:1', 'id:3']), false);
    assert.deepStrictEqual([...entry.evidenceKeys], ['id:1', 'body:x']);
    assert.strictEqual(TriageEntry.fromJSON({ decision: 'declined' }), null);
    assert.strictEqual(TriageEntry.fromJSON({ decision: 'bogus', evidenceKeys: [] , recordedAt: NOW }), null);
  });

  test('ciWatch normalizes checks and rejects malformed snapshots', () => {
    const checks = normaliseCiChecks([
      { bucket: 'pending', name: 'unit-tests', state: 'IN_PROGRESS' },
      { bucket: 'fail', name: 'lint', state: 'FAILURE' }
    ]);
    const watch = new CiWatch({
      headSha: 'sha-1',
      status: 'pending',
      checks,
      startedAt: NOW
    });

    assert.strictEqual(watch.status, 'pending');
    assert.strictEqual(watch.checks[0].bucket, 'pending');
    assert.strictEqual(isTerminalCiBucket('pending'), false);
    assert.strictEqual(isTerminalCiBucket('pass'), true);
    assert.strictEqual(isFailureCiBucket('fail'), true);
    assert.strictEqual(isFailureCiBucket('skipping'), false);
    assert.strictEqual(hasPendingCiBucket(watch.checks), true);
    assert.strictEqual(CiWatch.fromJSON({ status: 'bogus' }), null);
    assert.strictEqual(CiWatch.fromJSON({ status: 'pending' }), null);
    assert.deepStrictEqual(CiWatch.fromJSON(watch.toJSON()).toJSON(), watch.toJSON());
  });
});
