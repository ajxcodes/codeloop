/**
 * Application unit tests for propose / approve routing (issue #574, TR-19 to TR-27).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { ManageTriageUseCase } = require('../../dist/application');
const { TriageProposal, STAGE_TRIAGE, STAGE_IMPLEMENT, STAGE_PLAN, STAGE_DISCOVERY, STAGE_COMPLETED } = require('../../dist/domain');
const { FakeStateRepository } = require('../helpers/fakes/state-repository.ts');
const { FakeWorktreeManager } = require('../helpers/fakes/worktree-manager.ts');

const ISSUE = 574;
const NOW = '2026-12-01T00:00:00.000Z';

function comment601(): any {
  return {
    id: 601,
    surface: 'conversation',
    author: 'reviewer',
    body: '[error] Null dereference in retry loop',
    category: 'error'
  };
}

function comment602(): any {
  return {
    id: 602,
    surface: 'conversation',
    author: 'reviewer',
    body: '[error] Unbounded retry storm',
    category: 'error'
  };
}

function snapshotAtTriage(overrides: Record<string, unknown> = {}): any {
  return {
    version: '1.0.0',
    currentStage: STAGE_TRIAGE,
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
    history: [{ stage: STAGE_TRIAGE, timestamp: NOW }],
    ...overrides
  };
}

function makeGateway(prComments: any[], githubWrites: any[] = [], overrides: Record<string, unknown> = {}): any {
  return {
    findPullRequest: () => ({
      number: 7,
      title: 'Task #574',
      body: 'Closes #574',
      state: 'OPEN',
      baseRefName: 'main',
      headRefName: 'task/574',
      headRefOid: 'abc123',
      url: 'https://example.invalid/pr/7',
      labels: []
    }),
    fetchPullRequestComments: () => prComments,
    replyToConversationComment: (...args: any[]) => {
      githubWrites.push(args);
      return { id: 999999 };
    },
    ...overrides
  };
}

describe('ManageTriageUseCase propose and approve (issue #574)', () => {
  test('propose writes a pending proposal at TRIAGE without transitioning or recording a disposition', async () => {
    const initial = snapshotAtTriage({ triagePayload: 'existing payload', pausedAtGate: STAGE_TRIAGE });
    const repo = new FakeStateRepository({ initialSnapshot: initial });
    const uc = new ManageTriageUseCase(repo, makeGateway([comment601()]), undefined, new FakeWorktreeManager());
    const result: any = await uc.propose({
      issue: ISSUE,
      action: 'plan',
      notes: 'Re-plan to cover the retry budget',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(repo.savedSnapshot.currentStage, 'TRIAGE');
    assert.deepStrictEqual(repo.savedSnapshot.triageProposal, result.proposal);
    assert.strictEqual(repo.savedSnapshot.triageDisposition, null);
    assert.strictEqual(repo.saveCount, 1);
    assert.deepStrictEqual(Object.keys(result.proposal).sort(), ['action', 'evidenceKeys', 'notes', 'proposedAt', 'schemaVersion']);
    assert.deepStrictEqual(result.proposal.evidenceKeys, ['id:601']);
    assert.strictEqual(result.proposal.notes, 'Re-plan to cover the retry budget');
    assert.strictEqual(repo.savedSnapshot.triagePayload, 'existing payload');
    assert.strictEqual(repo.savedSnapshot.pausedAtGate, STAGE_TRIAGE);
  });

  test('propose refuses wrong stages invalid actions and dismiss without notes without writing', async () => {
    const wrongStageRepo = new FakeStateRepository({
      initialSnapshot: snapshotAtTriage({ currentStage: STAGE_IMPLEMENT })
    });
    const wrongStageUc = new ManageTriageUseCase(wrongStageRepo, makeGateway([comment601()]));
    let result: any = await wrongStageUc.propose({
      issue: ISSUE,
      action: 'plan',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.refused.cause, 'wrong-stage');
    assert.strictEqual(wrongStageRepo.saveCount, 0);

    const repo = new FakeStateRepository({ initialSnapshot: snapshotAtTriage() });
    const uc = new ManageTriageUseCase(repo, makeGateway([comment601()]));
    result = await uc.propose({
      issue: ISSUE,
      action: 'list',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.refused.cause, 'invalid-input');

    result = await uc.propose({
      issue: ISSUE,
      action: 'dismiss',
      notes: '  ',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.refused.cause, 'missing-notes');
    assert.ok(result.message.includes('-m "<notes>"'));
    assert.strictEqual(repo.saveCount, 0);
    assert.strictEqual('triageProposal' in repo.savedSnapshot, false);

    // Even in yolo mode, explicit `propose` always stays pending and never transitions.
    const yoloRepo = new FakeStateRepository({
      initialSnapshot: snapshotAtTriage({ mode: 'yolo' })
    });
    const yoloUc = new ManageTriageUseCase(yoloRepo, makeGateway([comment601()]));
    const yoloPropose: any = await yoloUc.propose({
      issue: ISSUE,
      action: 'completed',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(yoloPropose.success, true);
    assert.strictEqual(yoloRepo.savedSnapshot.currentStage, STAGE_TRIAGE);
    assert.ok(yoloRepo.savedSnapshot.triageProposal);
  });

  test('approve applies each action deterministically once and records human provenance and full evidence coverage', async () => {
    const rows: Array<[string, string]> = [
      ['implement', STAGE_IMPLEMENT],
      ['plan', STAGE_PLAN],
      ['discovery', STAGE_DISCOVERY],
      ['completed', STAGE_COMPLETED],
      ['dismiss', STAGE_COMPLETED]
    ];
    for (const [action, expectedTarget] of rows) {
      const proposal: { readonly evidenceKeys: readonly string[] } = new TriageProposal({
        action,
        notes: `Approved reason for ${action}`,
        evidenceKeys: ['id:601'],
        proposedAt: NOW
      }).toJSON();
      const initial = snapshotAtTriage({
        triageProposal: proposal,
        pausedAtGate: STAGE_TRIAGE
      });
      const repo = new FakeStateRepository({ initialSnapshot: initial });
      const uc = new ManageTriageUseCase(
        repo,
        makeGateway([comment601()]),
        undefined,
        new FakeWorktreeManager()
      );
      const result: any = await uc.approve({
        issue: ISSUE,
        workspaceDir: '/mock/workspace'
      });
      assert.strictEqual(result.success, true, `${action}: ${result.message}`);
      assert.strictEqual(repo.savedSnapshot.currentStage, expectedTarget);
      assert.strictEqual('triageProposal' in repo.savedSnapshot, false);
      assert.strictEqual(repo.savedSnapshot.lastTriageApproval.approvedBy, 'human');
      assert.strictEqual(proposal.evidenceKeys.every((key) => repo.savedSnapshot.triageDisposition.feedbackKeys.includes(key)), true);
      assert.strictEqual(repo.savedSnapshot.pausedAtGate, null);
      assert.strictEqual(repo.saveCount, 1);
      assert.deepStrictEqual(
        Object.keys(repo.savedSnapshot.lastTriageApproval).sort(),
        ['action', 'approvedAt', 'approvedBy', 'evidenceKeys', 'notes', 'proposedAt', 'schemaVersion']
      );
      assert.deepStrictEqual(repo.savedSnapshot.lastTriageApproval, result.approvedProposal);
      const lastHistory = repo.savedSnapshot.history[repo.savedSnapshot.history.length - 1];
      assert.strictEqual(lastHistory.metadata.approvedBy, 'human');
      assert.deepStrictEqual(lastHistory.metadata.triageApproval, repo.savedSnapshot.lastTriageApproval);
      assert.strictEqual(repo.savedSnapshot.triageDisposition.action, action);
    }
  });

  test('a second approve is refused without saving again or repeating side effects', async () => {
    const githubWrites: any[] = [];
    const proposal = new TriageProposal({
      action: 'dismiss',
      notes: 'Non-actionable review summary dismissal',
      evidenceKeys: ['id:601'],
      proposedAt: NOW
    }).toJSON();
    const repo = new FakeStateRepository({
      initialSnapshot: snapshotAtTriage({ triageProposal: proposal })
    });
    const uc = new ManageTriageUseCase(repo, makeGateway([comment601()], githubWrites));
    const first: any = await uc.approve({ issue: ISSUE, workspaceDir: '/mock/workspace' });
    assert.strictEqual(first.success, true);
    assert.strictEqual(githubWrites.length, 1);

    const savesAfterFirst = repo.saveCount;
    const snapshotAfterFirst = JSON.parse(JSON.stringify(repo.savedSnapshot));

    const second: any = await uc.approve({ issue: ISSUE, workspaceDir: '/mock/workspace' });
    assert.strictEqual(second.success, false);
    assert.strictEqual(repo.saveCount, savesAfterFirst);
    assert.deepStrictEqual(repo.savedSnapshot, snapshotAfterFirst);
    assert.strictEqual(githubWrites.length, 1);
  });

  test('approve refuses wrong stage missing and malformed proposals without saving', async () => {
    const validProposal = new TriageProposal({
      action: 'plan',
      notes: 'valid',
      evidenceKeys: ['id:601'],
      proposedAt: NOW
    }).toJSON();

    const snapshots: any[] = [
      snapshotAtTriage({ currentStage: STAGE_PLAN, triageProposal: validProposal }),
      snapshotAtTriage(),
      snapshotAtTriage({ triageProposal: { action: 'list', schemaVersion: 1 } }),
      snapshotAtTriage({
        triageProposal: { ...validProposal, approvedBy: 'human' }
      }),
      snapshotAtTriage({ triageProposal: 'not-an-object' })
    ];

    for (const initial of snapshots) {
      const repo = new FakeStateRepository({ initialSnapshot: initial });
      const uc = new ManageTriageUseCase(repo, makeGateway([comment601()]));
      const result: any = await uc.approve({ issue: ISSUE, workspaceDir: '/mock/workspace' });
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.stateUpdated, false);
      assert.strictEqual(repo.saveCount, 0);
      assert.deepStrictEqual(repo.savedSnapshot, initial);
    }
  });

  test('new PR review comments after propose make approve refuse as stale until re-proposed', async () => {
    const prComments = [comment601()];
    const repo = new FakeStateRepository({ initialSnapshot: snapshotAtTriage() });
    const uc = new ManageTriageUseCase(repo, makeGateway(prComments));
    const p1: any = await uc.propose({
      issue: ISSUE,
      action: 'plan',
      notes: 'Initial proposal',
      workspaceDir: '/mock/workspace'
    });
    assert.deepStrictEqual(p1.proposal.evidenceKeys, ['id:601']);

    prComments.push(comment602());
    const savesBeforeApprove = repo.saveCount;
    const proposalOnDiskBefore = JSON.stringify(repo.savedSnapshot.triageProposal);

    const staleResult: any = await uc.approve({
      issue: ISSUE,
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(staleResult.success, false);
    assert.strictEqual(staleResult.refused.cause, 'proposal-stale');
    assert.match(staleResult.message, /stale/i);
    assert.ok(staleResult.message.includes('id:602'));
    assert.strictEqual(repo.saveCount, savesBeforeApprove);
    assert.strictEqual(JSON.stringify(repo.savedSnapshot.triageProposal), proposalOnDiskBefore);

    const rePropose: any = await uc.propose({
      issue: ISSUE,
      action: 'plan',
      notes: 'Re-proposed after second comment',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(rePropose.success, true);
    const reProposeThenApprove: any = await uc.approve({
      issue: ISSUE,
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(reProposeThenApprove.success, true);
    assert.strictEqual(repo.savedSnapshot.currentStage, STAGE_PLAN);
  });

  test('new operator feedback after propose makes approve refuse as stale until re-proposed', async () => {
    const prComments = [comment601()];
    const repo = new FakeStateRepository({ initialSnapshot: snapshotAtTriage() });
    const uc = new ManageTriageUseCase(repo, makeGateway(prComments));
    await uc.propose({
      issue: ISSUE,
      action: 'plan',
      notes: 'Initial proposal',
      workspaceDir: '/mock/workspace'
    });
    const fb: any = await uc.submitFeedback({
      issue: ISSUE,
      text: 'Please also check memory pressure',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(fb.success, true);

    const savesBeforeApprove = repo.saveCount;
    const staleResult: any = await uc.approve({
      issue: ISSUE,
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(staleResult.success, false);
    assert.strictEqual(staleResult.refused.cause, 'proposal-stale');
    assert.strictEqual(repo.saveCount, savesBeforeApprove);

    const rePropose: any = await uc.propose({
      issue: ISSUE,
      action: 'plan',
      notes: 'Re-proposed covering note',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(rePropose.success, true);
    const reProposeThenApprove: any = await uc.approve({
      issue: ISSUE,
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(reProposeThenApprove.success, true);
    assert.ok(
      reProposeThenApprove.approvedProposal.evidenceKeys.every((key: string) =>
        repo.savedSnapshot.triageDisposition.feedbackKeys.includes(key)
      )
    );
  });

  test('approve dry run predicts routing without saving posting or serializing timestamps', async () => {
    const githubWrites: any[] = [];
    const proposal = new TriageProposal({
      action: 'plan',
      notes: 'Dry-run plan preview',
      evidenceKeys: ['id:601'],
      proposedAt: NOW
    }).toJSON();
    const initial = snapshotAtTriage({ triageProposal: proposal });
    const repo = new FakeStateRepository({ initialSnapshot: initial });
    const uc = new ManageTriageUseCase(repo, makeGateway([comment601()], githubWrites));
    const result: any = await uc.approve({
      issue: ISSUE,
      workspaceDir: '/mock/workspace',
      dryRun: true
    });
    assert.strictEqual(result.dryRun, true);
    assert.strictEqual(result.success, true);
    assert.strictEqual(repo.saveCount, 0);
    assert.strictEqual(result.disposition, null);
    assert.strictEqual(result.approvedProposal, null);
    assert.strictEqual(result.proposal, null);
    assert.strictEqual(result.pendingProposal, null);
    assert.strictEqual(JSON.stringify(result).includes('recordedAt'), false);
    assert.strictEqual(JSON.stringify(result).includes('proposedAt'), false);
    assert.strictEqual(JSON.stringify(result).includes('approvedAt'), false);
    assert.strictEqual(githubWrites.length, 0);
    assert.deepStrictEqual(repo.savedSnapshot, initial);

    // A stale proposal is refused on dry run too.
    const staleUc = new ManageTriageUseCase(repo, makeGateway([comment601(), comment602()], githubWrites));
    const staleDry: any = await staleUc.approve({
      issue: ISSUE,
      workspaceDir: '/mock/workspace',
      dryRun: true
    });
    assert.strictEqual(staleDry.success, false);
    assert.strictEqual(staleDry.refused.cause, 'proposal-stale');
    assert.strictEqual(staleDry.pendingProposal, null);
    assert.strictEqual(repo.saveCount, 0);
  });

  test('a failed worktree or dismissal apply during approve leaves the proposal intact and unsaved', async () => {
    const proposalBefore = new TriageProposal({
      action: 'implement',
      notes: 'Implement retry fix',
      evidenceKeys: ['id:601'],
      proposedAt: NOW
    }).toJSON();
    const repo = new FakeStateRepository({
      initialSnapshot: snapshotAtTriage({ triageProposal: proposalBefore })
    });
    const worktreeManager = new FakeWorktreeManager({
      provokeWorktreeFailure: new Error('worktree creation refused')
    });
    const uc = new ManageTriageUseCase(
      repo,
      makeGateway([comment601()]),
      undefined,
      worktreeManager
    );
    const result: any = await uc.approve({ issue: ISSUE, workspaceDir: '/mock/workspace' });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.stateUpdated, false);
    assert.strictEqual(repo.saveCount, 0);
    assert.deepStrictEqual(repo.savedSnapshot.triageProposal, proposalBefore);
    assert.strictEqual(worktreeManager.provokeWorktreeFailure !== undefined, true);

    // Dismissal whose GitHub replies all fail also refuses without saving.
    const dismissProposal = new TriageProposal({
      action: 'dismiss',
      notes: 'Attempt dismissal of defect',
      evidenceKeys: ['id:601'],
      proposedAt: NOW
    }).toJSON();
    const dismissRepo = new FakeStateRepository({
      initialSnapshot: snapshotAtTriage({ triageProposal: dismissProposal })
    });
    const failingGateway = makeGateway([comment601()], [], {
      replyToConversationComment: () => {
        throw new Error('HTTP 403 forbidden');
      }
    });
    const dismissUc = new ManageTriageUseCase(dismissRepo, failingGateway);
    const dismissResult: any = await dismissUc.approve({
      issue: ISSUE,
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(dismissResult.success, false);
    assert.strictEqual(dismissResult.stateUpdated, false);
    assert.strictEqual(dismissRepo.saveCount, 0);
    assert.deepStrictEqual(dismissRepo.savedSnapshot.triageProposal, dismissProposal);
  });
});
