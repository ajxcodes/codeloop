/**
 * codeloop - ExecuteCommitUseCase AWAIT_CI tests (issue #575, TR-1/TR-2)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  StateMachine,
  STAGE_COMMIT,
  STAGE_AWAIT_CI,
  STAGE_COMPLETED
} = require('../../dist/domain');
const { ExecuteCommitUseCase } = require('../../dist/application');
const { FakeStateRepository } = require('../helpers/fakes/state-repository.ts');
const { FakeCommandExecutor } = require('../helpers/fakes/command-executor.ts');

const ISSUE = 575;
const NOW = '2026-12-01T00:00:00.000Z';
const PR_URL = 'https://github.com/example/repo/pull/575';

function commitSnapshot(overrides: Record<string, unknown> = {}): any {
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
    history: [{ stage: STAGE_COMMIT, timestamp: NOW }],
    worktree: {
      taskId: ISSUE,
      worktreePath: '/mock/worktrees/575',
      branch: `task/${ISSUE}`,
      baseBranch: 'main',
      isIsolated: true
    },
    ...overrides
  };
}

function commitExecutor(prExists: boolean): any {
  return new FakeCommandExecutor({
    handler(command: string, options?: { args?: readonly string[] }) {
      if (command === 'git status --porcelain') return { stdout: ' M README.md\n' };
      if (command === 'git add -A') return { exitCode: 0 };
      if (command === 'git' && options?.args?.[0] === 'rm') return { exitCode: 0 };
      if (command === 'git' && options?.args?.[0] === 'commit') return { exitCode: 0 };
      if (command === 'git rev-parse HEAD') return { stdout: 'abc123def456\n' };
      if (command === 'git rev-parse --abbrev-ref HEAD') {
        return { stdout: `task/${ISSUE}\n` };
      }
      if (command.startsWith('git push')) return { exitCode: 0 };
      if (command.includes('gh pr list')) {
        return { stdout: JSON.stringify(prExists ? [{ number: ISSUE }] : []) };
      }
      if (command.includes('gh pr view')) return { stdout: `${PR_URL}\n` };
      if (command.includes('gh pr create')) return { exitCode: 0 };
      return { exitCode: 0 };
    }
  });
}

describe('ExecuteCommitUseCase AWAIT_CI (issue #575)', () => {
  test('commit with a created PR transitions to AWAIT_CI and initializes ciWatch', async () => {
    const stateRepo = new FakeStateRepository({
      initialSnapshot: commitSnapshot(),
      stateFilePath: `/mock/workspace/.agyloop/tasks/${ISSUE}.json`
    });
    const useCase = new ExecuteCommitUseCase(stateRepo, commitExecutor(false));
    const result: any = await useCase.execute({
      commitMessage: 'feat: await ci gate (#575)',
      confirmed: true,
      bypassConfirmation: true,
      createPr: true,
      issue: ISSUE,
      workspaceDir: '/mock/worktrees/575',
      rootWorkspaceDir: '/mock/workspace',
      keepWorktree: true
    });

    assert.strictEqual(result.currentStage, STAGE_AWAIT_CI);
    assert.strictEqual(result.prCreated, true);
    assert.strictEqual(stateRepo.savedSnapshot!.currentStage, STAGE_AWAIT_CI);
    assert.strictEqual(result.stateMachine.ciWatch.status, 'pending');
    assert.strictEqual(stateRepo.savedSnapshot!.pullRequest.status, 'created');
  });

  test('commit without a PR keeps COMPLETED and records missing delivery', async () => {
    const stateRepo = new FakeStateRepository({
      initialSnapshot: commitSnapshot(),
      stateFilePath: `/mock/workspace/.agyloop/tasks/${ISSUE}.json`
    });
    const useCase = new ExecuteCommitUseCase(stateRepo, commitExecutor(false));
    const result: any = await useCase.execute({
      commitMessage: 'feat: await ci gate (#575)',
      confirmed: true,
      bypassConfirmation: true,
      createPr: false,
      issue: ISSUE,
      workspaceDir: '/mock/worktrees/575',
      rootWorkspaceDir: '/mock/workspace',
      keepWorktree: true
    });

    assert.strictEqual(result.currentStage, STAGE_COMPLETED);
    assert.strictEqual(stateRepo.savedSnapshot!.pullRequest.status, 'missing');
    assert.strictEqual(StateMachine.fromSnapshot(stateRepo.savedSnapshot!).ciWatch, null);
  });
});
