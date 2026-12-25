/**
 * Application unit tests for triage approval policies, config and no-livelock
 * note dispositions (issue #574, TR-28 to TR-35).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { ManageTriageUseCase, GetNextActionUseCase, operatorNoteEvidenceKey } = require('../../dist/application');
const { FileConfigRepository, DEFAULT_CONFIG } = require('../../dist/infrastructure');
const {
  TriageEvidence,
  TRIAGE_DISPOSITION_ACTIONS,
  STAGE_TRIAGE,
  STAGE_COMPLETED
} = require('../../dist/domain');
const { FakeStateRepository } = require('../helpers/fakes/state-repository.ts');
const { FakeWorktreeManager } = require('../helpers/fakes/worktree-manager.ts');
const { makeMockConfig } = require('../helpers/config.ts');
const { makeSandbox } = require('../helpers/sandbox.ts');

const ISSUE = 574;
const NOW = '2026-12-01T00:00:00.000Z';

const configWith = (requireApproval: string): any => ({
  models: {},
  options: {},
  triage: { requireApproval }
});

function snapshotAt(stage: string, overrides: Record<string, unknown> = {}): any {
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

function comment601(): any {
  return {
    id: 601,
    surface: 'conversation',
    author: 'reviewer',
    body: '[error] Please fix this defect',
    category: 'error'
  };
}

function makeGateway(options: { comments?: any[] } = {}): any {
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
    fetchPullRequestComments: () => options.comments ?? [],
    replyToConversationComment: () => {
      throw new Error('unexpected GitHub write in policy test');
    }
  };
}

function operatorNoteRecord(text: string): any {
  return new TriageEvidence({
    source: 'operator-note',
    key: operatorNoteEvidenceKey(text),
    summary: 'operator note: ' + text,
    issue: ISSUE,
    prNumber: 7,
    headSha: null,
    meta: { note: text },
    recordedAt: NOW
  }).toJSON();
}

describe('Triage approval policies, config and livelock safety (issue #574)', () => {
  test('resolveEffectiveTriageApproval resolves always never operator-notes-only and yolo precedence', () => {
    const { resolveEffectiveTriageApproval } = require('../../dist/application');
    assert.deepStrictEqual(resolveEffectiveTriageApproval({ mode: 'yolo', config: configWith('always'), hasOperatorNotes: true }), { requiresHumanApproval: false, autoApprovedBy: 'yolo' });
    assert.deepStrictEqual(resolveEffectiveTriageApproval({ mode: 'standard', config: configWith('never'), hasOperatorNotes: true }), { requiresHumanApproval: false, autoApprovedBy: 'config' });
    assert.deepStrictEqual(resolveEffectiveTriageApproval({ mode: 'standard', config: configWith('operator-notes-only'), hasOperatorNotes: true }), { requiresHumanApproval: true, autoApprovedBy: null });
    assert.deepStrictEqual(resolveEffectiveTriageApproval({ mode: 'standard', config: configWith('operator-notes-only'), hasOperatorNotes: false }), { requiresHumanApproval: false, autoApprovedBy: 'config' });
    assert.deepStrictEqual(resolveEffectiveTriageApproval({ mode: 'standard', hasOperatorNotes: true }), { requiresHumanApproval: true, autoApprovedBy: null });
    assert.deepStrictEqual(resolveEffectiveTriageApproval({ mode: 'yolo', config: configWith('operator-notes-only'), hasOperatorNotes: true }), { requiresHumanApproval: false, autoApprovedBy: 'yolo' });
    assert.deepStrictEqual(resolveEffectiveTriageApproval({ mode: 'standard', config: configWith('unexpected'), hasOperatorNotes: false }), { requiresHumanApproval: true, autoApprovedBy: null });
  });

  test('loadConfig defaults triage requireApproval to always merges policy and rejects invalid values', () => {
    assert.strictEqual(DEFAULT_CONFIG.triage.requireApproval, 'always');

    const sandbox = makeSandbox({ prefix: 'codeloop-triage-config-', dirName: '' });
    const dir = sandbox.dir;
    const prevHome = process.env.HOME;
    try {
      const isolatedHome = path.join(dir, 'isolated-home');
      fs.mkdirSync(isolatedHome, { recursive: true });
      process.env.HOME = isolatedHome;

      const repo = new FileConfigRepository({
        defaultPluginConfigPath: path.resolve(__dirname, '..', '..', 'config.default.json')
      });

      const defaultPath = path.join(dir, 'default.json');
      fs.writeFileSync(defaultPath, JSON.stringify({}), 'utf8');
      const alwaysLoaded = repo.loadConfig({ customPath: defaultPath, cwd: dir });
      assert.strictEqual(alwaysLoaded.triage.requireApproval, 'always');

      const neverPath = path.join(dir, 'never.json');
      fs.writeFileSync(neverPath, JSON.stringify({ triage: { requireApproval: 'never' } }), 'utf8');
      const neverLoaded = repo.loadConfig({ customPath: neverPath, cwd: dir });
      assert.strictEqual(neverLoaded.triage.requireApproval, 'never');

      const notesOnlyPath = path.join(dir, 'notes-only.json');
      fs.writeFileSync(notesOnlyPath, JSON.stringify({ triage: { requireApproval: 'operator-notes-only' } }), 'utf8');
      const notesOnlyLoaded = repo.loadConfig({ customPath: notesOnlyPath, cwd: dir });
      assert.strictEqual(notesOnlyLoaded.triage.requireApproval, 'operator-notes-only');
      assert.ok(notesOnlyLoaded.models && notesOnlyLoaded.circuitBreakers);

      const invalidPath = path.join(dir, 'invalid.json');
      fs.writeFileSync(invalidPath, JSON.stringify({ triage: { requireApproval: 'sometimes' } }), 'utf8');
      assert.throws(
        () => repo.loadConfig({ customPath: invalidPath, cwd: dir }),
        (err: any) => err && err.name === 'ValidationError' && err.field === 'triage.requireApproval'
      );
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      sandbox.cleanup();
    }
  });

  test('direct route under standard always refuses with propose and approve guidance and writes nothing even on dry run', async () => {
    for (const dryRun of [false, true]) {
      const repo = new FakeStateRepository({ initialSnapshot: snapshotAt(STAGE_TRIAGE) });
      const uc = new ManageTriageUseCase(repo, makeGateway({ comments: [comment601()] }));
      const result: any = await uc.directRoute({
        issue: ISSUE,
        action: 'completed',
        workspaceDir: '/mock/workspace',
        config: configWith('always'),
        dryRun
      });
      assert.strictEqual(result.success, false);
      assert.strictEqual(repo.saveCount, 0);
      assert.ok(result.message.includes('propose') && result.message.includes('approve'));
      assert.strictEqual(result.refused.cause, 'approval-required');
      assert.strictEqual(result.approvedProposal, null);
      assert.strictEqual(result.disposition, null);
      assert.strictEqual(result.stateUpdated, false);
      assert.strictEqual(repo.savedSnapshot.currentStage, STAGE_TRIAGE);
      assert.strictEqual('triageProposal' in repo.savedSnapshot, false);
      if (dryRun) {
        assert.strictEqual(result.dryRun, true);
        assert.strictEqual(JSON.stringify(result).includes('recordedAt'), false);
      }
    }

    // Also default policy when no config triage section is supplied.
    const defaultRepo = new FakeStateRepository({ initialSnapshot: snapshotAt(STAGE_TRIAGE) });
    const defaultUc = new ManageTriageUseCase(defaultRepo, makeGateway({ comments: [comment601()] }));
    const defaultResult: any = await defaultUc.directRoute({
      issue: ISSUE,
      action: 'implement',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(defaultResult.success, false);
    assert.strictEqual(defaultRepo.saveCount, 0);
  });

  test('yolo direct route routes unattended and records approvedBy yolo plus an ASSUMED note', async () => {
    const repo = new FakeStateRepository({
      initialSnapshot: snapshotAt(STAGE_TRIAGE, { mode: 'yolo' })
    });
    const uc = new ManageTriageUseCase(repo, makeGateway({ comments: [comment601()] }), undefined, new FakeWorktreeManager());
    const result: any = await uc.directRoute({
      issue: ISSUE,
      action: 'completed',
      workspaceDir: '/mock/workspace',
      config: configWith('always')
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(repo.savedSnapshot.currentStage, 'COMPLETED');
    assert.strictEqual(repo.savedSnapshot.lastTriageApproval.approvedBy, 'yolo');
    assert.ok(JSON.stringify(repo.savedSnapshot).includes('ASSUMED'));
    assert.strictEqual('triageProposal' in repo.savedSnapshot, false);
    assert.strictEqual(repo.saveCount, 1);
    assert.ok(repo.savedSnapshot.triageDisposition.feedbackKeys.includes('id:601'));
    const last = repo.savedSnapshot.history[repo.savedSnapshot.history.length - 1];
    assert.strictEqual(last.metadata.approvedBy, 'yolo');
    assert.ok(String(last.metadata.note).includes('ASSUMED'));
  });

  test('config never direct route routes unattended in standard mode and records approvedBy config plus ASSUMED', async () => {
    const repo = new FakeStateRepository({ initialSnapshot: snapshotAt(STAGE_TRIAGE) });
    const uc = new ManageTriageUseCase(repo, makeGateway({ comments: [comment601()] }), undefined, new FakeWorktreeManager());
    const result: any = await uc.directRoute({
      issue: ISSUE,
      action: 'completed',
      workspaceDir: '/mock/workspace',
      config: configWith('never')
    });
    assert.strictEqual(result.success, true);
    assert.strictEqual(repo.savedSnapshot.lastTriageApproval.approvedBy, 'config');
    assert.ok(JSON.stringify(repo.savedSnapshot).includes('ASSUMED'));
    assert.strictEqual(repo.savedSnapshot.currentStage, STAGE_COMPLETED);
    assert.strictEqual('triageProposal' in repo.savedSnapshot, false);
    const last = repo.savedSnapshot.history[repo.savedSnapshot.history.length - 1];
    assert.strictEqual(last.metadata.approvedBy, 'config');
    assert.ok(String(last.metadata.note).includes('ASSUMED'));
  });

  test('operator-notes-only refuses direct routing for operator notes but routes comment-only evidence as config', async () => {
    const noteText = 'Please handle operator edge case';
    const noteRepo = new FakeStateRepository({
      initialSnapshot: snapshotAt(STAGE_TRIAGE, {
        triageEvidence: [operatorNoteRecord(noteText)]
      })
    });
    const noteUc = new ManageTriageUseCase(noteRepo, makeGateway({ comments: [] }));
    const noteResult: any = await noteUc.directRoute({
      issue: ISSUE,
      action: 'completed',
      workspaceDir: '/mock/workspace',
      config: configWith('operator-notes-only')
    });
    assert.strictEqual(noteResult.success, false);
    assert.strictEqual(noteRepo.saveCount, 0);
    assert.strictEqual(noteResult.refused.cause, 'approval-required');

    const commentRepo = new FakeStateRepository({ initialSnapshot: snapshotAt(STAGE_TRIAGE) });
    const commentUc = new ManageTriageUseCase(commentRepo, makeGateway({ comments: [comment601()] }));
    const commentResult: any = await commentUc.directRoute({
      issue: ISSUE,
      action: 'completed',
      workspaceDir: '/mock/workspace',
      config: configWith('operator-notes-only')
    });
    assert.strictEqual(commentResult.success, true);
    assert.strictEqual(commentRepo.savedSnapshot.lastTriageApproval.approvedBy, 'config');

    // Stale or unknown policy values fail closed even though config loader rejects them.
    const unknownRepo = new FakeStateRepository({ initialSnapshot: snapshotAt(STAGE_TRIAGE) });
    const unknownUc = new ManageTriageUseCase(unknownRepo, makeGateway({ comments: [] }));
    const unknownResult: any = await unknownUc.directRoute({
      issue: ISSUE,
      action: 'completed',
      workspaceDir: '/mock/workspace',
      config: configWith('surprise')
    });
    assert.strictEqual(unknownResult.success, false);
    assert.strictEqual(unknownRepo.saveCount, 0);
    assert.ok(TRIAGE_DISPOSITION_ACTIONS.length === 5);
  });

  test('non-actionable note dismiss records the reason covers the note key posts nothing and never livelocks next', async () => {
    const text = 'LGTM, this patch looks great';
    const noteKey = operatorNoteEvidenceKey(text);
    const githubWrites: any[] = [];
    const gw = {
      ...makeGateway({ comments: [] }),
      replyToConversationComment: (...args: any[]) => {
        githubWrites.push(args);
        return { id: 999 };
      }
    };
    const initial = snapshotAt(STAGE_COMPLETED);
    const repo = new FakeStateRepository({ initialSnapshot: initial });
    const uc = new ManageTriageUseCase(repo, gw);

    await uc.submitFeedback({ issue: ISSUE, text, workspaceDir: '/mock/workspace' });
    const reason = 'Operator praise is non-actionable; no code changes requested';
    const proposed: any = await uc.propose({
      issue: ISSUE,
      action: 'dismiss',
      notes: reason,
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(proposed.success, true);
    assert.ok(proposed.proposal.evidenceKeys.includes(noteKey));

    const approved: any = await uc.approve({ issue: ISSUE, workspaceDir: '/mock/workspace' });
    assert.strictEqual(approved.success, true);
    assert.strictEqual(repo.savedSnapshot.currentStage, 'COMPLETED');
    assert.ok(repo.savedSnapshot.triageDisposition.feedbackKeys.includes(noteKey));
    assert.strictEqual(githubWrites.length, 0);
    assert.strictEqual(repo.savedSnapshot.lastTriageApproval.notes, reason);
    assert.strictEqual('triageProposal' in repo.savedSnapshot, false);

    const nextUc = new GetNextActionUseCase(
      repo,
      makeMockConfig(),
      undefined,
      gw
    );
    const next: any = await nextUc.execute({ issue: ISSUE, workspaceDir: '/mock/workspace' });
    assert.strictEqual(next.currentStage, 'COMPLETED');
    assert.strictEqual(next.actionType, 'completed');
  });

  test('completed disposition of note evidence also suppresses the note and prevents COMPLETED to TRIAGE livelock', async () => {
    const text = 'Just a note for the record';
    const noteKey = operatorNoteEvidenceKey(text);
    const gw = makeGateway({ comments: [] });
    const repo = new FakeStateRepository({ initialSnapshot: snapshotAt(STAGE_COMPLETED) });
    const uc = new ManageTriageUseCase(repo, gw);

    await uc.submitFeedback({ issue: ISSUE, text, workspaceDir: '/mock/workspace' });
    const proposed: any = await uc.propose({
      issue: ISSUE,
      action: 'completed',
      notes: 'Operator note acknowledged without code changes',
      workspaceDir: '/mock/workspace'
    });
    assert.strictEqual(proposed.success, true);

    const approved: any = await uc.approve({ issue: ISSUE, workspaceDir: '/mock/workspace' });
    assert.strictEqual(approved.success, true);
    assert.strictEqual(repo.savedSnapshot.triageDisposition.feedbackKeys.includes(noteKey), true);

    const nextUc = new GetNextActionUseCase(repo, makeMockConfig(), undefined, gw);
    const next: any = await nextUc.execute({ issue: ISSUE, workspaceDir: '/mock/workspace' });
    assert.strictEqual(next.currentStage, 'COMPLETED');
    assert.strictEqual(next.actionType, 'completed');
    assert.strictEqual(repo.savedSnapshot.currentStage, 'COMPLETED');
  });
});
