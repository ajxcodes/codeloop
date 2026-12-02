import { RunLifecycleParams, RunLifecycleResult } from '../types';
import { StateMachine, MODE_COMMIT, StageName, NOTE_LIFECYCLE_COMPLETED } from '../../../domain';
import type { LifecycleModeRunner } from '../types';
import { teardownWorktree } from '../worktree-policy';

/**
 * Commit mode: drafts Conventional Commit and executes confirmation gate.
 */
export async function runCommitMode(runner: LifecycleModeRunner,
  sm: StateMachine,
  params: RunLifecycleParams,
  workspace: string
): Promise<RunLifecycleResult> {
  // Issue #301: `codeloop commit` must commit the tree it was pointed at. It
  // never provisions — a commit is not the start of an implementation.
  const worktree = sm.worktree ?? null;
  const activeWorkspace = worktree ? worktree.worktreePath : workspace;

  const draftResult = await runner.draftCommitUseCase.execute({
    issue: sm.issue,
    staged: params.staged,
    userMessage: params.message,
    workingDiff: params.workingDiff,
    baseRef: params.baseRef,
    workspaceDir: activeWorkspace
  });

  const bypass = params.yes ?? false;
  const execResult = await runner.executeCommitUseCase.execute({
    commitMessage: draftResult.commitMessage,
    // Only assert explicit confirmation when the caller asked for it; passing a
    // literal `false` short-circuits the gate and silently cancels the commit.
    confirmed: bypass ? true : undefined,
    bypassConfirmation: bypass,
    staged: params.staged,
    dryRun: params.dryRun,
    issue: sm.issue,
    interactive: params.interactive,
    workspaceDir: activeWorkspace,
    rootWorkspaceDir: workspace,
    createPr: params.createPr
  });

  if (execResult.success) {
    await teardownWorktree(runner, worktree, workspace);
  }

  return {
    success: execResult.success,
    mode: MODE_COMMIT,
    currentStage: execResult.currentStage as StageName,
    stateMachine: execResult.stateMachine,
    draftCommitResult: draftResult,
    executeCommitResult: execResult,
    worktree: execResult.success ? null : worktree,
    message: execResult.success ? NOTE_LIFECYCLE_COMPLETED : 'Commit not executed.'
  };
}
