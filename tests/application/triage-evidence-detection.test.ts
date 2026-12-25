/**
 * codeloop - TRIAGE multi-source evidence detection (issue #573)
 *
 * TED1 - a disposition suppresses only covered keys and a new key routes again
 * TED2 - stale evidence for an old head SHA is not actionable
 * TED3 - a legacy checkpoint without triageEvidence routes comment feedback exactly as before
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  GetNextActionUseCase,
  operatorNoteEvidenceKey
} = require('../../dist/application');
const {
  STAGE_COMPLETED,
  STAGE_TRIAGE
} = require('../../dist/domain');

import type { StateRepository, ConfigRepository, CodeLoopConfig } from '../../src/ports';
import type { StateMachineSnapshot } from '../../src/domain';

class StateRepositoryDouble implements StateRepository {
  public savedSnapshot: StateMachineSnapshot | null = null;

  constructor(initial: StateMachineSnapshot | null = null) {
    this.savedSnapshot = initial;
  }

  public async load(): Promise<StateMachineSnapshot | null> {
    return this.savedSnapshot;
  }

  public async save(snapshot: StateMachineSnapshot): Promise<void> {
    this.savedSnapshot = snapshot;
  }

  public async reset(): Promise<void> {
    this.savedSnapshot = null;
  }

  public getStateFilePath(): string {
    return '/repo/.agyloop/state.json';
  }
}

function makeMockConfigLocal(): ConfigRepository {
  const config: CodeLoopConfig = {
    models: {
      planner: 'pro',
      implementer: 'inherit',
      gate: 'flash_lite',
      reviewer: 'flash'
    },
    options: {
      commitAfter: false,
      gateTimeoutSeconds: 300,
      autoApproveInYolo: true,
      enableMcpInPlanner: true
    }
  };

  return {
    loadConfig: () => config,
    resolveModel: (role: string) => ({
      role,
      configured: config.models[role] || 'inherit',
      tier: 'flash' as any,
      apiModel: 'gemini-3.5-flash'
    }),
    mapModelToTier: () => 'flash' as any
  };
}

function seedCompleted(overrides: Record<string, unknown> = {}): StateMachineSnapshot {
  const now = new Date().toISOString();
  return {
    version: '1.0.0',
    currentStage: STAGE_COMPLETED,
    mode: 'standard',
    issue: 900,
    baseBranch: 'main',
    createdAt: now,
    updatedAt: now,
    history: [{ stage: STAGE_COMPLETED, timestamp: now }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    ...overrides
  } as unknown as StateMachineSnapshot;
}

function noteEvidence(key: string, summary: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    source: 'operator-note',
    key,
    anchor: { issue: 900 },
    summary,
    meta: {},
    recordedAt: '2026-12-01T00:00:00.000Z'
  };
}

function gatewayWithComments(comments: readonly any[], headRefOid?: string): any {
  return {
    getCurrentRepo: () => 'owner/repo',
    fetchIssue: async () => null,
    findPullRequest: async () => ({
      number: 7,
      title: 'Task #900',
      state: 'OPEN',
      baseRefName: 'main',
      headRefName: 'task/900',
      ...(headRefOid ? { headRefOid } : {}),
      url: 'https://example.invalid/pr/7',
      merged: false,
      labels: []
    }),
    fetchPullRequestComments: async () => comments
  };
}

const ACTIONABLE_COMMENT = {
  id: 101,
  author: 'reviewer',
  body: 'Please fix the nil dereference in resolve-subagent.ts',
  created_at: '2026-10-21T11:00:00Z'
};

describe('TRIAGE evidence detection (issue #573)', () => {
  test('TED1: a disposition suppresses only covered keys and a new key routes again', async () => {
    const oldKey = operatorNoteEvidenceKey('old finding');
    const newKey = operatorNoteEvidenceKey('brand new finding');
    const stateRepo = new StateRepositoryDouble(
      seedCompleted({
        triageDisposition: {
          issue: 900,
          action: 'completed',
          recordedAt: '2026-12-01T00:00:00.000Z',
          feedbackKeys: [oldKey]
        },
        triageEvidence: [
          noteEvidence(oldKey, 'operator note: old finding'),
          noteEvidence(newKey, 'operator note: brand new finding')
        ]
      })
    );
    const useCase = new GetNextActionUseCase(stateRepo, makeMockConfigLocal());

    const routed = await useCase.execute({ workspaceDir: '/repo' });

    assert.strictEqual(routed.currentStage, STAGE_TRIAGE);
    const saved = stateRepo.savedSnapshot as any;
    assert.ok(!saved.triagePayload.includes('old finding'));
    assert.ok(saved.triagePayload.includes('brand new finding'));
  });

  test('TED2: stale evidence for an old head SHA is not actionable', async () => {
    const stateRepo = new StateRepositoryDouble(
      seedCompleted({
        triageEvidence: [
          {
            schemaVersion: 1,
            source: 'ci-check',
            key: 'ci:42:oldsha',
            anchor: { issue: 900, prNumber: 7, headSha: 'oldsha' },
            summary: 'stale CI failure',
            meta: { checkRunId: 42 },
            recordedAt: '2026-12-01T00:00:00.000Z'
          }
        ]
      })
    );
    const useCase = new GetNextActionUseCase(
      stateRepo,
      makeMockConfigLocal(),
      undefined,
      gatewayWithComments([], 'currentsha')
    );

    const result = await useCase.execute({ workspaceDir: '/repo' });

    assert.strictEqual(result.currentStage, STAGE_COMPLETED);
    assert.strictEqual(result.actionType, 'completed');
  });

  test('TED3: a legacy checkpoint without triageEvidence routes comment feedback exactly as before', async () => {
    const stateRepo = new StateRepositoryDouble(seedCompleted());
    const useCase = new GetNextActionUseCase(
      stateRepo,
      makeMockConfigLocal(),
      undefined,
      gatewayWithComments([ACTIONABLE_COMMENT])
    );

    const result = await useCase.execute({ workspaceDir: '/repo' });

    assert.strictEqual(result.currentStage, STAGE_TRIAGE);
    const saved = stateRepo.savedSnapshot as any;
    assert.strictEqual(
      saved.triagePayload,
      '- [reviewer]: Please fix the nil dereference in resolve-subagent.ts'
    );
    assert.strictEqual(saved.triageEvidence.length, 1);
  });
});
