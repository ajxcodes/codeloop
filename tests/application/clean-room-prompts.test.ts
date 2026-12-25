/**
 * codeloop - Clean-room prompt payload tests (issue #614)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  ResolveSubagentUseCase,
  GetNextActionUseCase
} = require('../../dist/application');
const { DEFAULT_CONFIG } = require('../../dist/infrastructure');
const {
  CleanRoomPolicy,
  StateMachine,
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  MODE_STANDARD,
  WorktreeDescriptor
} = require('../../dist/domain');

const ALLOWED_INPUTS = ['specs/spec.md', 'screenshots/*.png'];
const FORBIDDEN_PATHS = ['reference-src/**'];

function makePolicy() {
  return CleanRoomPolicy.fromLists({
    allowedInputs: ALLOWED_INPUTS,
    forbiddenPaths: FORBIDDEN_PATHS
  });
}

class ConfigRepositoryDouble {
  loadConfig(): any {
    return DEFAULT_CONFIG;
  }

  resolveModel(role: string): any {
    return { role, configured: 'flash', tier: 'flash', apiModel: 'gemini-3.5-flash' };
  }

  mapModelToTier(): any {
    return 'flash';
  }
}

class StateRepositoryDouble {
  public savedSnapshot: any;

  constructor(initial: any) {
    this.savedSnapshot = initial;
  }

  async load(): Promise<any> {
    return this.savedSnapshot;
  }

  async save(snapshot: any): Promise<void> {
    this.savedSnapshot = snapshot;
  }

  async reset(): Promise<void> {
    this.savedSnapshot = null;
  }

  getStateFilePath(): string {
    return '/repo/.agyloop/state.json';
  }
}

describe('Clean-room role prompts (issue #614)', () => {
  test('all four role payloads carry the allowed inputs and forbidden paths when clean room is enabled', () => {
    const useCase = new ResolveSubagentUseCase(new ConfigRepositoryDouble());
    const policy = makePolicy();
    const prompts = [
      useCase.buildPlanningTaskPrompt({
        cleanRoom: policy,
        issueNumber: 614,
        workspaceDir: '/repo'
      }),
      useCase.buildImplementationTaskPrompt({
        cleanRoom: policy,
        issueNumber: 614,
        workspaceDir: '/repo'
      }),
      useCase.buildGateTaskPrompt({
        cleanRoom: policy,
        issueNumber: 614,
        workspaceDir: '/repo'
      }),
      useCase.buildReviewerTaskPrompt({
        cleanRoom: policy,
        issueNumber: 614,
        workspaceDir: '/repo'
      })
    ];

    for (const prompt of prompts) {
      assert.ok(prompt.includes('### Clean Room Input Policy (CLEAN_ROOM)'));
      for (const item of [...ALLOWED_INPUTS, ...FORBIDDEN_PATHS, 'not an OS sandbox']) {
        assert.ok(prompt.includes(item), `prompt must mention ${item}`);
      }
    }

    const reviewerPrompt = prompts[3];
    assert.ok(reviewerPrompt.includes('CLEAN_ROOM_VIOLATION: <forbidden-path> | <evidence>'));
    assert.ok(reviewerPrompt.includes('CHANGES_REQUESTED'));

    const promptsWithoutPolicy = [
      useCase.buildPlanningTaskPrompt({ issueNumber: 614, workspaceDir: '/repo' }),
      useCase.buildImplementationTaskPrompt({ issueNumber: 614, workspaceDir: '/repo' }),
      useCase.buildGateTaskPrompt({ issueNumber: 614, workspaceDir: '/repo' }),
      useCase.buildReviewerTaskPrompt({ issueNumber: 614, workspaceDir: '/repo' })
    ];
    for (const prompt of promptsWithoutPolicy) {
      assert.strictEqual(prompt.includes('### Clean Room Input Policy'), false);
    }
  });

  test('next directive prompts carry clean-room lists for planner, implementer, gate and reviewer', async () => {
    const policy = makePolicy();
    const configRepo = new ConfigRepositoryDouble();
    const worktree = WorktreeDescriptor.create({
      taskId: 614,
      worktreePath: '/repo/.worktrees/614',
      branch: 'task/614-clean-room',
      baseBranch: 'main',
      createdAt: new Date().toISOString()
    });

    const cases = [];

    // PLAN (blank plan because no plan generator is injected).
    {
      const sm = StateMachine.createInitial({ issue: 614, mode: MODE_STANDARD });
      sm.transition(STAGE_DISCOVERY);
      sm.transition(STAGE_PLAN);
      sm.setCleanRoomPolicy(policy);
      cases.push({ stage: STAGE_PLAN, snapshot: sm.toSnapshot(), reviewer: false });
    }
    // IMPLEMENT.
    {
      const sm = StateMachine.createInitial({ issue: 614, mode: MODE_STANDARD });
      sm.transition(STAGE_DISCOVERY);
      sm.transition(STAGE_PLAN);
      sm.transition(STAGE_APPROVAL);
      sm.transition(STAGE_IMPLEMENT);
      sm.setWorktree(worktree);
      sm.setCleanRoomPolicy(policy);
      cases.push({ stage: STAGE_IMPLEMENT, snapshot: sm.toSnapshot(), reviewer: false });
    }
    // QUALITY_GATE.
    {
      const sm = StateMachine.createInitial({ issue: 614, mode: MODE_STANDARD });
      sm.transition(STAGE_DISCOVERY);
      sm.transition(STAGE_PLAN);
      sm.transition(STAGE_APPROVAL);
      sm.transition(STAGE_IMPLEMENT);
      sm.transition(STAGE_QUALITY_GATE);
      sm.setWorktree(worktree);
      sm.setCleanRoomPolicy(policy);
      cases.push({ stage: STAGE_QUALITY_GATE, snapshot: sm.toSnapshot(), reviewer: false });
    }
    // REVIEW.
    {
      const sm = StateMachine.createInitial({ issue: 614, mode: MODE_STANDARD });
      sm.transition(STAGE_DISCOVERY);
      sm.transition(STAGE_PLAN);
      sm.transition(STAGE_APPROVAL);
      sm.transition(STAGE_IMPLEMENT);
      sm.transition(STAGE_QUALITY_GATE);
      sm.transition(STAGE_REVIEW);
      sm.setWorktree(worktree);
      sm.setCleanRoomPolicy(policy);
      cases.push({ stage: STAGE_REVIEW, snapshot: sm.toSnapshot(), reviewer: true });
    }

    for (const entry of cases) {
      const useCase = new GetNextActionUseCase(
        new StateRepositoryDouble(entry.snapshot),
        configRepo
      );
      const result = await useCase.execute({ workspaceDir: '/repo' });
      assert.strictEqual(result.actionType, 'subagent', `${entry.stage} must dispatch a subagent`);
      const prompt = result.invocationPayload.Subagents[0].Prompt;
      for (const item of [...ALLOWED_INPUTS, ...FORBIDDEN_PATHS]) {
        assert.ok(prompt.includes(item), `${entry.stage} prompt must mention ${item}`);
      }
      if (entry.reviewer) {
        assert.ok(prompt.includes('CLEAN_ROOM_VIOLATION: <forbidden-path> | <evidence>'));
      }
    }
  });
});
