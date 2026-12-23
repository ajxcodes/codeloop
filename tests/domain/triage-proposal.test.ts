/**
 * Domain unit tests for TriageProposal VO and StateMachine proposal persistence
 * (issue #574, TR-6 through TR-10).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  TriageProposal,
  triageTargetStageForAction,
  StateMachine,
  STAGE_IMPLEMENT,
  STAGE_PLAN,
  STAGE_DISCOVERY,
  STAGE_COMPLETED,
  STAGE_TRIAGE
} = require('../../dist/domain');

const PROPOSED_AT = '2026-12-01T00:00:00.000Z';

function pendingFixture(overrides: Record<string, unknown> = {}): any {
  return new TriageProposal({
    action: 'plan',
    notes: 'Re-plan to cover retry budget',
    evidenceKeys: ['id:601', 'note:abc'],
    proposedAt: PROPOSED_AT,
    ...overrides
  });
}

function triageSnapshot(overrides: Record<string, unknown> = {}): any {
  return {
    version: '1.0.0',
    currentStage: STAGE_TRIAGE,
    mode: 'standard',
    issue: 574,
    baseBranch: 'main',
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    createdAt: PROPOSED_AT,
    updatedAt: PROPOSED_AT,
    history: [{ stage: STAGE_TRIAGE, timestamp: PROPOSED_AT }],
    ...overrides
  };
}

describe('TriageProposal value object and state machine persistence', () => {
  test('triage proposal serializes pending records with only the five frozen keys', () => {
    const pending = pendingFixture({
      evidenceKeys: ['id:601', 'id:601', 'note:abc']
    });
    assert.deepStrictEqual(Object.keys(pending.toJSON()).sort(), ['action', 'evidenceKeys', 'notes', 'proposedAt', 'schemaVersion']);
    assert.strictEqual(pending.approvedBy, null);
    assert.strictEqual('approvedBy' in pending.toJSON(), false);
    assert.strictEqual('approvedAt' in pending.toJSON(), false);
    assert.strictEqual(pending.isPending, true);
    assert.strictEqual(pending.schemaVersion, 1);
    assert.deepStrictEqual([...pending.evidenceKeys], ['id:601', 'note:abc']);
    assert.ok(Object.isFrozen(pending));
    assert.ok(Object.isFrozen(pending.evidenceKeys));
  });

  test('triage proposal approval stamps source and time immutably and round-trips as a ledger event', () => {
    const pending = pendingFixture();
    const approved = pending.approve('human', '2026-12-01T00:05:00.000Z');
    assert.deepStrictEqual(Object.keys(approved.toJSON()).sort(), ['action', 'approvedAt', 'approvedBy', 'evidenceKeys', 'notes', 'proposedAt', 'schemaVersion']);
    assert.strictEqual(pending.approvedBy, null);
    assert.strictEqual('approvedBy' in pending.toJSON(), false);
    assert.strictEqual(approved.approvedBy, 'human');
    assert.strictEqual(approved.approvedAt, '2026-12-01T00:05:00.000Z');
    assert.strictEqual(approved.isPending, false);
    assert.strictEqual(approved.proposedAt, pending.proposedAt);
    assert.deepStrictEqual(approved.evidenceKeys, pending.evidenceKeys);
    assert.deepStrictEqual(TriageProposal.fromJSON(JSON.parse(JSON.stringify(approved.toJSON()))).toJSON(), approved.toJSON());

    const pendingRoundTrip = TriageProposal.fromJSON(JSON.parse(JSON.stringify(pending.toJSON())));
    assert.ok(pendingRoundTrip !== null);
    assert.deepStrictEqual(pendingRoundTrip.toJSON(), pending.toJSON());
    assert.strictEqual(TriageProposal.fromJSON({ ...approved.toJSON() })!.isPending, false);
  });

  test('triage proposal validation rejects invalid actions half approvals bad sources and timestamps', () => {
    const validPending = pendingFixture().toJSON();
    assert.strictEqual(TriageProposal.fromJSON({ ...validPending, approvedBy: 'human' }), null);
    assert.strictEqual(TriageProposal.fromJSON({ ...validPending, approvedBy: 'operator', approvedAt: '2026-12-01T00:05:00.000Z' }), null);
    assert.strictEqual(TriageProposal.fromJSON({ ...validPending, action: 'list' }), null);
    assert.strictEqual(TriageProposal.fromJSON({ ...validPending, proposedAt: 'not-a-date' }), null);
    assert.strictEqual(TriageProposal.fromJSON({ ...validPending, approvedAt: '2026-12-01T00:05:00.000Z' }), null);
    assert.strictEqual(TriageProposal.fromJSON({ ...validPending, approvedBy: null, approvedAt: null }), null);
    assert.strictEqual(TriageProposal.fromJSON({ ...validPending, schemaVersion: 2 }), null);
    assert.strictEqual(TriageProposal.fromJSON(null), null);
    assert.strictEqual(TriageProposal.fromJSON([]), null);
    assert.throws(() => pendingFixture({ schemaVersion: 2 }));
    assert.throws(() => pendingFixture({ evidenceKeys: [''] }));
  });

  test('triage proposal staleness and target stage mapping are pure functions', () => {
    let proposal = pendingFixture({ action: 'implement', evidenceKeys: ['id:601'] });
    assert.strictEqual(proposal.isStale(['id:601', 'id:602']), true);
    proposal = pendingFixture({ action: 'implement', evidenceKeys: ['id:601', 'id:602'] });
    assert.strictEqual(proposal.isStale(['id:602', 'id:601']), false);
    assert.strictEqual(proposal.isStale(['id:601']), true);
    assert.strictEqual(triageTargetStageForAction('implement'), STAGE_IMPLEMENT);
    assert.strictEqual(triageTargetStageForAction('dismiss'), STAGE_COMPLETED);
    assert.strictEqual(triageTargetStageForAction('plan'), STAGE_PLAN);
    assert.strictEqual(triageTargetStageForAction('discovery'), STAGE_DISCOVERY);
    assert.strictEqual(triageTargetStageForAction('completed'), STAGE_COMPLETED);
  });

  test('state machine proposal fields stay absent on legacy snapshots and clear on exit and reset', () => {
    const legacy = StateMachine.fromSnapshot(triageSnapshot());
    assert.strictEqual('triageProposal' in legacy.toSnapshot(), false);
    assert.strictEqual('lastTriageApproval' in legacy.toSnapshot(), false);

    const pending = pendingFixture();
    const updatedBefore = legacy.updatedAt;
    legacy.setTriageProposal(null);
    assert.strictEqual(legacy.updatedAt, updatedBefore);

    const sm = StateMachine.fromSnapshot(triageSnapshot());
    sm.setTriageProposal(pending);
    assert.deepStrictEqual(sm.toSnapshot().triageProposal, pending.toJSON());
    const hydrated = StateMachine.fromSnapshot(sm.toSnapshot());
    assert.ok(hydrated.triageProposal !== null);
    assert.deepStrictEqual(hydrated.triageProposal.toJSON(), pending.toJSON());

    const approved = pending.approve('human', '2026-12-01T00:05:00.000Z');
    sm.setLastTriageApproval(approved);
    sm.transition(STAGE_PLAN, { note: 'routed by approval' });
    assert.strictEqual(sm.triageProposal, null);
    assert.ok(sm.lastTriageApproval !== null);
    assert.strictEqual('triageProposal' in sm.toSnapshot(), false);
    assert.deepStrictEqual(sm.toSnapshot().lastTriageApproval, approved.toJSON());
    assert.strictEqual(StateMachine.fromSnapshot(sm.toSnapshot()).triageProposal, null);
    assert.deepStrictEqual(StateMachine.fromSnapshot(sm.toSnapshot()).lastTriageApproval!.toJSON(), approved.toJSON());

    // Entering TRIAGE from another stage also clears any stale pending proposal.
    const reopened = StateMachine.fromSnapshot(
      triageSnapshot({
        currentStage: STAGE_COMPLETED,
        triageProposal: pending.toJSON(),
        lastTriageApproval: approved.toJSON()
      })
    );
    reopened.transition(STAGE_TRIAGE);
    assert.strictEqual(reopened.triageProposal, null);

    reopened.setTriageProposal(pending);
    reopened.reset();
    assert.strictEqual(reopened.triageProposal, null);
    assert.strictEqual(reopened.lastTriageApproval, null);
    assert.strictEqual('triageProposal' in reopened.toSnapshot(), false);
    assert.strictEqual('lastTriageApproval' in reopened.toSnapshot(), false);

    // Malformed / wrong-approval-slot records never hydrate into the wrong slot.
    const malformed = StateMachine.fromSnapshot(
      triageSnapshot({
        triageProposal: approved.toJSON(),
        lastTriageApproval: pending.toJSON()
      })
    );
    assert.strictEqual(malformed.triageProposal, null);
    assert.strictEqual(malformed.lastTriageApproval, null);
  });
});
