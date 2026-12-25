/**
 * codeloop - plain-language four-step view domain tests (issue #576,
 * TR-1 through TR-5).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  STAGES,
  STAGE_APPROVAL,
  STAGE_AWAIT_CI,
  STAGE_COMMIT,
  STAGE_DISCOVERY,
  STAGE_INTERVIEW,
  STAGE_TRIAGE,
  MODE_STANDARD,
  MODE_YOLO,
  SIMPLE_STEPS,
  STAGE_TO_SIMPLE_STEP,
  simpleStepForStage,
  buildSimpleSteps,
  isSnapshotHumanGate,
  buildSimpleView
} = require('../../dist/domain');

const ALL_STAGES = Object.values(STAGES) as string[];

function exerciseInputs(): any[] {
  const inputs: any[] = [];
  for (const stage of ALL_STAGES) {
    inputs.push({ stage });
    inputs.push({ stage, actionType: 'human_gate' });
  }
  inputs.push({ stage: STAGE_AWAIT_CI, ciWatchStatus: 'pending' });
  inputs.push({ stage: STAGE_AWAIT_CI, ciWatchStatus: 'failed' });
  inputs.push({ stage: STAGE_AWAIT_CI, pausedAtGate: 'AWAIT_CI', ciWatchStatus: 'pending' });
  inputs.push({ stage: STAGE_APPROVAL, mode: MODE_STANDARD });
  inputs.push({ stage: STAGE_APPROVAL, mode: MODE_YOLO });
  inputs.push({ stage: STAGE_INTERVIEW, interviewAnswered: false });
  inputs.push({ stage: STAGE_INTERVIEW, interviewAnswered: true });
  return inputs;
}

describe('plain-language 4-step view (issue #576)', () => {
  test('every internal stage maps to exactly one plain-language step', () => {
    assert.deepStrictEqual(Object.keys(STAGE_TO_SIMPLE_STEP).sort(), Object.values(STAGES).sort());
    assert.strictEqual(STAGE_TO_SIMPLE_STEP[STAGE_AWAIT_CI], 'Check');
    for (const stage of ALL_STAGES) {
      assert.ok(SIMPLE_STEPS.includes(STAGE_TO_SIMPLE_STEP[stage]));
    }
    assert.deepStrictEqual([...SIMPLE_STEPS], ['Study', 'Build', 'Check', 'Ready']);

    // Unknown strings fail safe to Study.
    assert.strictEqual(simpleStepForStage('NOT_A_STAGE'), 'Study');
  });

  test('every stage produces a single plain-language status sentence', () => {
    for (const input of exerciseInputs()) {
      const view = buildSimpleView(input);
      assert.match(view.status, /^[^.?!\n]+[.!?]$/);
      assert.ok(view.status.length > 10);
    }
  });

  test('the simple view exposes four ordered steps with exactly one current step', () => {
    for (const input of exerciseInputs()) {
      const view = buildSimpleView(input);
      assert.deepStrictEqual(
        view.steps.map((s: any) => s.name),
        ['Study', 'Build', 'Check', 'Ready']
      );
      assert.strictEqual(view.steps.filter((s: any) => s.state === 'current').length, 1);
      assert.strictEqual(view.steps.find((s: any) => s.name === view.step).state, 'current');
    }
    const awayFromStart = buildSimpleSteps('Ready');
    assert.deepStrictEqual(
      awayFromStart.map((s: any) => s.state),
      ['done', 'done', 'done', 'current']
    );
  });

  test('human-gate stages are flagged waiting on you', () => {
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_APPROVAL, mode: MODE_STANDARD }).waitingOnYou,
      true
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_APPROVAL, mode: MODE_YOLO }).waitingOnYou,
      false
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_COMMIT }).flags.includes('waiting on you'),
      true
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_TRIAGE }).flags.includes('waiting on you'),
      true
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_AWAIT_CI, ciWatchStatus: 'failed' }).waitingOnYou,
      true
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_AWAIT_CI, ciWatchStatus: 'pending' }).waitingOnYou,
      false
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_INTERVIEW, interviewAnswered: false }).waitingOnYou,
      true
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_INTERVIEW, interviewAnswered: true }).waitingOnYou,
      false
    );

    // A persisted pause is always a human gate.
    assert.strictEqual(
      isSnapshotHumanGate({ stage: STAGE_DISCOVERY, pausedAtGate: 'CIRCUIT_BREAKER' }),
      true
    );
    // Authoritative actionType on `next`: a human_gate flag wins, a non-gate
    // action clears it on non-TRIAGE stages.
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_AWAIT_CI, actionType: 'human_gate' }).waitingOnYou,
      true
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_APPROVAL, mode: MODE_STANDARD, actionType: 'subagent' })
        .waitingOnYou,
      false
    );
  });

  test('AWAIT_CI flags waiting on CI or CI failed and combines with waiting on you', () => {
    assert.deepStrictEqual(
      buildSimpleView({ stage: STAGE_AWAIT_CI, ciWatchStatus: 'pending' }).flags,
      ['waiting on CI']
    );
    assert.deepStrictEqual(
      buildSimpleView({ stage: STAGE_AWAIT_CI, ciWatchStatus: 'failed' }).flags,
      ['waiting on you', 'CI failed']
    );
    assert.strictEqual(
      buildSimpleView({ stage: STAGE_AWAIT_CI, ciWatchStatus: 'failed' }).flag,
      'waiting on you'
    );

    // A pending AWAIT_CI that is also a human gate (e.g. persisted pause or
    // the authoritative directive) carries both flags in order.
    assert.deepStrictEqual(
      buildSimpleView({ stage: STAGE_AWAIT_CI, actionType: 'human_gate' }).flags,
      ['waiting on you', 'waiting on CI']
    );
    assert.strictEqual(buildSimpleView({ stage: STAGE_AWAIT_CI }).flag, 'waiting on CI');
    assert.strictEqual(buildSimpleView({ stage: STAGE_DISCOVERY }).flag, null);
  });
});
