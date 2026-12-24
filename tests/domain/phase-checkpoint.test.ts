const { test, describe } = require('node:test');
const assert = require('node:assert');

const { PhaseDefinition, PhaseCheckpoint, PhaseOrchestrationError } = require('../../dist/domain');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');

function sampleCheckpoint() {
  const definition = PhaseDefinition.parse(makePhaseDefinition());
  return PhaseCheckpoint.initial(definition, '.codeloop/phases/phase-593.json', '2026-12-23T00:00:00.000Z');
}

function expectCorrupt(mutator: (raw: any) => void) {
  const raw = sampleCheckpoint().toJSON();
  mutator(raw);
  assert.throws(
    () => PhaseCheckpoint.parse(raw),
    (err: any) => {
      assert.ok(err instanceof PhaseOrchestrationError);
      assert.strictEqual(err.code, 'corrupt_state');
      return true;
    }
  );
}

describe('PhaseCheckpoint', () => {
  test('PH-CP-1 round-trips a phase checkpoint and rejects corrupt shape', () => {
    const cp = sampleCheckpoint()
      .withIssue(0, { status: 'SYNCED', prNumber: 21, headSha: 'abc', mergeCommit: 'def', checksResult: 'passed' })
      .withRelease({ status: 'VERIFIED', tagName: 'v0.1.0', tagSha: 'def', verifiedVersion: '0.1.0' })
      .withPostRelease({ status: 'PASSED' })
      .withStop({ code: 'blocked', reason: 'test stop', humanGate: true, recordedAt: '2026-12-23T00:01:00.000Z' });
    const round = PhaseCheckpoint.parse(cp.toJSON());
    assert.strictEqual(round.phaseId, cp.phaseId);
    assert.strictEqual(round.currentStep, cp.currentStep);
    assert.strictEqual(round.issues[0].status, 'SYNCED');
    assert.strictEqual(round.issues[0].mergeCommit, 'def');
    assert.strictEqual(round.release.tagName, 'v0.1.0');
    assert.strictEqual(round.postRelease.status, 'PASSED');
    assert.strictEqual(round.stop && round.stop.code, 'blocked');
    assert.strictEqual(round.reporting.finalSummaryPosted, false);

    assert.throws(
      () => PhaseCheckpoint.parse('{"schemaVersion":'),
      (err: any) => err instanceof PhaseOrchestrationError && err.code === 'corrupt_state'
    );
    expectCorrupt((raw) => { delete raw.issues; });
    expectCorrupt((raw) => { delete raw.release; });
    expectCorrupt((raw) => { raw.currentStep = 'NOPE'; });
    expectCorrupt((raw) => { raw.schemaVersion = 2; });
  });

  test('PH-CP-2 rejects unknown schema versions and missing issue fields', () => {
    expectCorrupt((raw) => { raw.schemaVersion = 2; });
    expectCorrupt((raw) => { delete raw.issues[0].status; });
    expectCorrupt((raw) => { raw.issues[0].checksResult = 'weird'; });
    expectCorrupt((raw) => { raw.postRelease.checks[0].status = 'maybe'; });
    expectCorrupt((raw) => {
      raw.stop = { code: '', reason: 'x', humanGate: false, recordedAt: 'x' };
    });
    expectCorrupt((raw) => {
      raw.stop = { code: 'x', reason: 'y', humanGate: false };
    });
  });
});
