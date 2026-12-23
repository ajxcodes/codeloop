/**
 * Application unit tests for operator free-text feedback (issue #574, TR-11 to TR-18).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { ManageTriageUseCase, operatorNoteEvidenceKey } = require('../../dist/application');
const { TriageProposal, TRIAGE_FEEDBACK_STAGES, STAGE_TRIAGE, STAGE_COMPLETED } = require('../../dist/domain');
const { FakeStateRepository } = require('../helpers/fakes/state-repository.ts');

const ISSUE = 574;
const NOW = '2026-12-01T00:00:00.000Z';

function snapshotAtStage(stage: string, overrides: Record<string, unknown> = {}): any {
  return {
    version: '1.0.0',
    currentStage: stage,
    mode: 'standard',
    issue: ISSUE,
    baseBranch: 'main',
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage, timestamp: NOW }],
    ...overrides
  };
}

function openPr(overrides: Record<string, unknown> = {}): any {
  return {
    number: 7,
    title: 'Task #574',
    body: 'Closes #574',
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: 'task/574',
    headRefOid: 'abc123',
    url: 'https://example.invalid/pr/7',
    labels: [],
    ...overrides
  };
}

function makeGateway(options: { pr?: unknown; comments?: unknown[]; throwOnFind?: boolean } = {}): any {
  return {
    findPullRequest: () => {
      if (options.throwOnFind) {
        throw new Error('gh unavailable');
      }
      return options.pr === undefined ? openPr() : options.pr;
    },
    fetchPullRequestComments: () => options.comments ?? []
  };
}

describe('ManageTriageUseCase.submitFeedback (issue #574)', () => {
  test('submitFeedback opens TRIAGE from COMPLETED and keeps TRIAGE with note evidence on an OPEN PR', async () => {
    const repo = new FakeStateRepository({ initialSnapshot: snapshotAtStage(STAGE_COMPLETED) });
    const uc = new ManageTriageUseCase(repo, makeGateway());
    const result: any = await uc.submitFeedback({
      issue: ISSUE,
      text: 'Please handle retry storm',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(repo.savedSnapshot.currentStage, 'TRIAGE');
    const note = repo.savedSnapshot.triageEvidence[0];
    assert.strictEqual(note.source, 'operator-note');
    assert.strictEqual('headSha' in note.anchor, false);
    assert.strictEqual(note.anchor.prNumber, 7);
    assert.strictEqual(note.key, operatorNoteEvidenceKey('Please handle retry storm'));
    assert.strictEqual(repo.saveCount, 1);
    assert.strictEqual(repo.savedSnapshot.pausedAtGate, null);
    assert.strictEqual(result.stateUpdated, true);
    assert.strictEqual(result.deduplicated, false);

    const second: any = await uc.submitFeedback({
      issue: ISSUE,
      text: 'Also check backoff under load',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(second.success, true);
    assert.strictEqual(second.currentStage, STAGE_TRIAGE);
    assert.strictEqual(repo.savedSnapshot.triageEvidence.length, 2);
    assert.strictEqual(
      repo.savedSnapshot.history.filter((h: any) => h.stage === STAGE_TRIAGE).length,
      1
    );
  });

  test('submitFeedback deduplicates normalized text as a zero save no-op and records changed text as new evidence', async () => {
    const repo = new FakeStateRepository({ initialSnapshot: snapshotAtStage(STAGE_COMPLETED) });
    const uc = new ManageTriageUseCase(repo, makeGateway());
    const first: any = await uc.submitFeedback({
      issue: ISSUE,
      text: 'Please handle retry storm',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(first.success, true);
    const savesAfterFirst = repo.saveCount;
    const bytesBeforeReplay = JSON.stringify(repo.savedSnapshot);

    const second: any = await uc.submitFeedback({
      issue: ISSUE,
      text: '  please HANDLE   retry storm  ',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(repo.saveCount, savesAfterFirst);
    assert.strictEqual(second.stateUpdated, false);
    assert.strictEqual(second.deduplicated, true);
    assert.strictEqual(JSON.stringify(repo.savedSnapshot), bytesBeforeReplay);
    assert.strictEqual(repo.savedSnapshot.triageEvidence.length, 1);

    const third: any = await uc.submitFeedback({
      issue: ISSUE,
      text: 'Please also check backoff',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(third.success, true);
    assert.strictEqual(third.deduplicated, false);
    assert.strictEqual(repo.savedSnapshot.triageEvidence.length, 2);
    assert.notStrictEqual(
      repo.savedSnapshot.triageEvidence[0].key,
      repo.savedSnapshot.triageEvidence[1].key
    );
  });

  test('submitFeedback refuses every non allow-listed stage with a plan deviation pointer and zero saves', async () => {
    const stages = [
      'INITIALIZED',
      'DISCOVERY',
      'PLAN',
      'APPROVAL',
      'IMPLEMENT',
      'QUALITY_GATE',
      'REVIEW',
      'COMMIT',
      'AWAIT_CI'
    ];
    for (const stage of stages) {
      const initial = snapshotAtStage(stage);
      const repo = new FakeStateRepository({ initialSnapshot: initial });
      const uc = new ManageTriageUseCase(repo, makeGateway());
      const result: any = await uc.submitFeedback({
        issue: ISSUE,
        text: 'Out of band scope change',
        workspaceDir: '/mock/workspace'
      });
      assert.strictEqual(result.success, false);
      assert.strictEqual(repo.saveCount, 0, stage);
      assert.match(result.message, /plan deviation/i);
      assert.ok(result.message.includes('PLAN_DEVIATION'));
      assert.strictEqual(result.refused.cause, 'wrong-stage');
      assert.strictEqual(JSON.stringify(repo.savedSnapshot), JSON.stringify(initial));
    }
  });

  test('submitFeedback allow list admits COMPLETED AWAIT_CI and TRIAGE exactly', async () => {
    assert.deepStrictEqual([...TRIAGE_FEEDBACK_STAGES], ['COMPLETED', 'AWAIT_CI', 'TRIAGE']);
    assert.ok(Object.isFrozen(TRIAGE_FEEDBACK_STAGES));
  });

  test('submitFeedback refuses non OPEN pull requests and gateway failures without writing', async () => {
    const variants: Array<{ name: string; gwOptions: Record<string, unknown> }> = [
      { name: 'CLOSED', gwOptions: { pr: openPr({ state: 'CLOSED' }) } },
      { name: 'MERGED', gwOptions: { pr: openPr({ state: 'MERGED' }) } },
      { name: 'none', gwOptions: { pr: null } },
      { name: 'gateway failure', gwOptions: { throwOnFind: true } }
    ];
    for (const variant of variants) {
      const repo = new FakeStateRepository({ initialSnapshot: snapshotAtStage(STAGE_COMPLETED) });
      const uc = new ManageTriageUseCase(repo, makeGateway(variant.gwOptions));
      const result: any = await uc.submitFeedback({
        issue: ISSUE,
        text: 'PR state probe',
        workspaceDir: '/mock/workspace'
      });
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.refused.cause, 'no-open-pr');
      assert.strictEqual(repo.saveCount, 0, variant.name);
      assert.strictEqual(repo.savedSnapshot.currentStage, STAGE_COMPLETED);
    }

    const noGatewayRepo = new FakeStateRepository({
      initialSnapshot: snapshotAtStage(STAGE_COMPLETED)
    });
    const noGatewayUc = new ManageTriageUseCase(noGatewayRepo);
    const noGatewayResult: any = await noGatewayUc.submitFeedback({
      issue: ISSUE,
      text: 'No gateway configured',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(noGatewayResult.success, false);
    assert.strictEqual(noGatewayRepo.saveCount, 0);
  });

  test('submitFeedback refuses missing checkpoints and blank text without creating tasks or files', async () => {
    const repo = new FakeStateRepository({ initialSnapshot: null });
    const uc = new ManageTriageUseCase(repo, makeGateway());
    const missing: any = await uc.submitFeedback({
      issue: ISSUE,
      text: 'Valid note without checkpoint',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(missing.success, false);
    assert.strictEqual(missing.refused.cause, 'no-checkpoint');
    assert.strictEqual(repo.savedSnapshot, null);
    assert.strictEqual(repo.saveCount, 0);
    assert.strictEqual(repo.resetTaskCount, 0);

    const blankRepo = new FakeStateRepository({ initialSnapshot: snapshotAtStage(STAGE_COMPLETED) });
    const uc2 = new ManageTriageUseCase(blankRepo, makeGateway());
    const blankResult: any = await uc2.submitFeedback({
      issue: ISSUE,
      text: '   \n\t ',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(blankResult.success, false);
    assert.strictEqual(blankResult.refused.cause, 'invalid-input');
    assert.strictEqual(blankRepo.saveCount, 0);
    assert.strictEqual(blankRepo.resetTaskCount, 0);
  });

  test('submitFeedback leaves an existing pending proposal in place so the new note makes it stale', async () => {
    const proposalBefore = new TriageProposal({
      action: 'plan',
      notes: 'Initial plan proposal',
      evidenceKeys: [],
      proposedAt: NOW
    }).toJSON();
    const repo = new FakeStateRepository({
      initialSnapshot: snapshotAtStage(STAGE_TRIAGE, { triageProposal: proposalBefore })
    });
    const uc = new ManageTriageUseCase(repo, makeGateway());
    const fb: any = await uc.submitFeedback({
      issue: ISSUE,
      text: 'A brand new operator note after proposal',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(fb.success, true);
    assert.deepStrictEqual(repo.savedSnapshot.triageProposal, proposalBefore);
    const savesAfterFeedback = repo.saveCount;

    const approved: any = await uc.approve({
      issue: ISSUE,
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(approved.success, false);
    assert.strictEqual(approved.refused.cause, 'proposal-stale');
    assert.strictEqual(repo.saveCount, savesAfterFeedback);
    assert.deepStrictEqual(repo.savedSnapshot.triageProposal, proposalBefore);
  });

  test('submitFeedback dry run writes nothing and records no timestamped evidence', async () => {
    const initial = snapshotAtStage(STAGE_COMPLETED);
    const repo = new FakeStateRepository({ initialSnapshot: initial });
    const uc = new ManageTriageUseCase(repo, makeGateway());
    const result: any = await uc.submitFeedback({
      issue: ISSUE,
      text: 'Dry run operator note',
      workspaceDir: '/mock/workspace',
      dryRun: true
    });
    assert.strictEqual(result.dryRun, true);
    assert.strictEqual(repo.saveCount, 0);
    assert.strictEqual(result.stateUpdated, false);
    assert.strictEqual(result.wouldTransitionTo, STAGE_TRIAGE);
    assert.strictEqual(result.proposal, null);
    assert.strictEqual(result.pendingProposal, null);
    assert.strictEqual(result.approvedProposal, null);
    assert.strictEqual(result.disposition, null);
    assert.strictEqual(JSON.stringify(result).includes('recordedAt'), false);
    assert.deepStrictEqual(repo.savedSnapshot, initial);
  });
});
