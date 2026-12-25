import { RunLifecycleParams, RunLifecycleResult } from '../types';
import type { PreFlightCheckResult } from '../../../domain';
import { StateMachine, STAGE_INITIALIZED, STAGE_INGEST, STAGE_DISCOVERY, STAGE_INTERVIEW, STAGE_APPROVAL, MODE_STANDARD, GATE_APPROVAL, NOTE_PAUSED_APPROVAL_GATE, STAGE_COMPLETED, NOTE_ALREADY_COMPLETED, STAGE_IMPLEMENT, NOTE_GATES_VACUOUS_STANDARD, STAGE_QUALITY_GATE, STAGE_REVIEW, STAGE_COMMIT, STAGE_AWAIT_CI, StageName, NOTE_LIFECYCLE_COMPLETED, NOTE_PAUSED_COMMIT_GATE, GATE_COMMIT, NOTE_PR_CREATED_WAITING_FOR_CI, NOTE_PR_EXISTS_WAITING_FOR_CI, NOTE_INGEST_PENDING, NOTE_INTERVIEW_PENDING } from '../../../domain';
import { StartImplementationResult } from '../../start-implementation';
import { QualityGateRunResult } from '../../run-quality-gate';
import { RunReviewResult } from '../../run-review';
import type { LifecycleModeRunner } from '../types';
import { formatDiscoveryParkMessage } from '../park-advisory';
import { teardownWorktree } from '../worktree-policy';

/**
 * Standard mode: continuous development loop with human approval gates at APPROVAL and COMMIT.
 */
export async function runStandardMode(runner: LifecycleModeRunner,
  sm: StateMachine,
  params: RunLifecycleParams,
  commitAfter: boolean,
  workspace: string,
  preflightResult?: PreFlightCheckResult
): Promise<RunLifecycleResult> {
  // 1. If at INITIALIZED, DISCOVERY or INTERVIEW: run planning and halt at APPROVAL gate
  if (sm.currentStage === STAGE_INITIALIZED || sm.currentStage === STAGE_DISCOVERY || sm.currentStage === STAGE_INTERVIEW) {
    const planResult = await runner.startPlanningUseCase.execute({
      mode: sm.mode,
      issue: sm.issue,
      title: params.title,
      type: params.type,
      dryRun: params.dryRun,
      configPath: params.configPath,
      skipDiscovery: params.skipDiscovery,
      skipInterview: params.skipInterview,
      planPath: params.planPath,
      planDir: params.planDir,
      noSync: params.noSync,
      noIngest: params.noIngest,
      onProgress: params.onProgress,
      workspaceDir: workspace
    });

    const isApproval = planResult.stateMachine.currentStage === STAGE_APPROVAL;
    return {
      success: true,
      mode: MODE_STANDARD,
      currentStage: planResult.stateMachine.currentStage,
      stateMachine: planResult.stateMachine,
      pausedAtGate: isApproval ? GATE_APPROVAL : undefined,
      planResult,
      message:
        planResult.discoveryParked === true
          ? formatDiscoveryParkMessage(runner, planResult)
          : isApproval
            ? NOTE_PAUSED_APPROVAL_GATE
            : planResult.stateMachine.currentStage === STAGE_INGEST
              ? NOTE_INGEST_PENDING
              : planResult.stateMachine.currentStage === STAGE_INTERVIEW
                ? NOTE_INTERVIEW_PENDING
                : `Pipeline advanced to ${planResult.stateMachine.currentStage}.`
    };
  }

  // Issue #278: a finished standard run returns BEFORE `resolveWorktree`, so
  // no path through standard mode can provision a worktree for a COMPLETED
  // checkpoint (the live defect: a bare `codeloop` re-created a task worktree
  // from a stale, already-merged branch).
  if (sm.currentStage === STAGE_COMPLETED) {
    return {
      success: true,
      mode: MODE_STANDARD,
      currentStage: STAGE_COMPLETED,
      stateMachine: sm,
      worktree: null,
      message: NOTE_ALREADY_COMPLETED
    };
  }

  // Issue #301 (extends #278 to the rest of the pipeline): provisioning a
  // worktree is a consequence of STARTING IMPLEMENTATION, not of running the
  // CLI. A bare `codeloop` at PLAN/IMPLEMENT/QUALITY_GATE/REVIEW is a read:
  // it honours the descriptor already on the checkpoint (or runs from the
  // workspace root) and writes NOTHING — the checkpoint stays byte-identical.
  const { worktree, activeWorkspace, hadDescriptor } =
    await runner.resolveWorktreeAndActiveWorkspace(sm, params, workspace, MODE_STANDARD);

  // 2. If at APPROVAL: human review has occurred, start implementation
  let implResult: StartImplementationResult | undefined;
  if (sm.currentStage === STAGE_APPROVAL) {
    // Issue #301: a worktree provisioned by THIS leg is torn down when the
    // leg fails (a missing/invalid approved plan), so the failed run leaves
    // no orphan DIRECTORY behind. The branch it created is NOT deleted
    // (issue #420: only the implement-mode leg has provenance-aware branch
    // cleanup). The plan error is what the operator sees.
    implResult = await runner.startImplementationWithTeardownGuard(
      sm,
      params,
      activeWorkspace,
      workspace,
      hadDescriptor,
      worktree,
      preflightResult,
      // Standard mode forwards the operator's instructions (AC4).
      true
    );

    sm = implResult.stateMachine;
  }

  // 3. If at IMPLEMENT: run quality gates
  let qgResult: QualityGateRunResult | undefined;
  if (sm.currentStage === STAGE_IMPLEMENT) {
    // Issue #259: the standard loop does NOT park — the operator may
    // legitimately run the gates on a tree they have not committed — but the
    // gate still receives the implementation-evidence verdict, so a gate
    // over an unchanged tree is reported as VACUOUS instead of certifying
    // the untouched baseline. The shared helper carries the `probeError`
    // guard: a verdict whose tree could not be read is NOT a verdict, so
    // the gate keeps its pre-existing behaviour.
    const { implementationDiff, implementationVerdict } =
      await runner.probeImplementationDiffForStage(sm, params, activeWorkspace, false);

    qgResult = await runner.runStageQualityGate(sm, params, activeWorkspace, implementationVerdict);

    sm = qgResult.stateMachine;

    if (!qgResult.passed) {
      // Issue #259: a VACUOUS verdict is NOT a failure. The standard loop
      // must not start failing on an unchanged tree, and it must never
      // claim "Quality gates failed" / "reverted to IMPLEMENT" — nothing
      // ran and nothing was reverted.
      if (qgResult.vacuous === true) {
        return {
          success: true,
          mode: MODE_STANDARD,
          currentStage: sm.currentStage,
          stateMachine: sm,
          implementationResult: implResult,
          qualityGateResult: qgResult,
          worktree,
          implementationDiff: qgResult.implementationDiff ?? implementationDiff,
          message: NOTE_GATES_VACUOUS_STANDARD.replace(
            '{baseRef}',
            (qgResult.implementationDiff ?? implementationDiff).baseRef
          )
        };
      }

      const trip = await runner.maybeTripGateBreaker(sm, params, activeWorkspace);
      if (trip !== null) {
        return trip;
      }

      return {
        success: false,
        mode: MODE_STANDARD,
        currentStage: sm.currentStage,
        stateMachine: sm,
        implementationResult: implResult,
        qualityGateResult: qgResult,
        worktree,
        message: 'Quality gates failed. Pipeline reverted to IMPLEMENT.'
      };
    }
  }

  // 4. If at REVIEW (or just advanced from gates): run AI PR review — one
  // shared invocation block (issue #441); the stage gate stays per-mode.
  let reviewResult: RunReviewResult | undefined;
  if (sm.currentStage === STAGE_QUALITY_GATE || sm.currentStage === STAGE_REVIEW) {
    reviewResult = await runner.runStageReview(sm, params, activeWorkspace);

    sm = reviewResult.stateMachine;

    if (!reviewResult.passed) {
      return {
        success: false,
        mode: MODE_STANDARD,
        currentStage: sm.currentStage,
        stateMachine: sm,
        implementationResult: implResult,
        qualityGateResult: qgResult,
        reviewResult,
        worktree,
        message: 'AI review requested changes. Pipeline reverted to IMPLEMENT.'
      };
    }
  }

  // 5. If at COMMIT
  if (sm.currentStage === STAGE_COMMIT) {
    const draftResult = await runner.draftCommitUseCase.execute({
      issue: sm.issue,
      staged: params.staged,
      userMessage: params.message,
      workingDiff: params.workingDiff,
      baseRef: params.baseRef,
      workspaceDir: activeWorkspace
    });

    if (commitAfter || params.yes) {
      const execResult = await runner.executeCommitUseCase.execute({
        commitMessage: draftResult.commitMessage,
        confirmed: true,
        bypassConfirmation: true,
        staged: params.staged,
        dryRun: params.dryRun,
        issue: sm.issue,
        workspaceDir: activeWorkspace,
        rootWorkspaceDir: workspace,
        createPr: params.createPr
      });

      if (execResult.success) {
        await teardownWorktree(runner, worktree, workspace);
      }

      return {
        success: execResult.success,
        mode: MODE_STANDARD,
        currentStage: execResult.currentStage as StageName,
        stateMachine: execResult.stateMachine,
        implementationResult: implResult,
        qualityGateResult: qgResult,
        reviewResult,
        draftCommitResult: draftResult,
        executeCommitResult: execResult,
        worktree: execResult.success ? null : worktree,
        message: execResult.success
          ? execResult.currentStage === STAGE_AWAIT_CI
            ? execResult.prCreated
              ? NOTE_PR_CREATED_WAITING_FOR_CI
              : NOTE_PR_EXISTS_WAITING_FOR_CI
            : NOTE_LIFECYCLE_COMPLETED
          : 'Commit not executed.'
      };
    }

    if (params.interactiveCommit && params.interactive !== false && runner.confirmationPrompt) {
      const execResult = await runner.executeCommitUseCase.execute({
        commitMessage: draftResult.commitMessage,
        bypassConfirmation: false,
        interactive: params.interactive,
        staged: params.staged,
        dryRun: params.dryRun,
        issue: sm.issue,
        workspaceDir: activeWorkspace,
        rootWorkspaceDir: workspace,
        createPr: params.createPr
      });

      if (execResult.success) {
        await teardownWorktree(runner, worktree, workspace);
      }

      return {
        success: execResult.success,
        mode: MODE_STANDARD,
        currentStage: execResult.currentStage as StageName,
        stateMachine: execResult.stateMachine,
        implementationResult: implResult,
        qualityGateResult: qgResult,
        reviewResult,
        draftCommitResult: draftResult,
        executeCommitResult: execResult,
        worktree: execResult.success ? null : worktree,
        message: execResult.success
          ? execResult.currentStage === STAGE_AWAIT_CI
            ? execResult.prCreated
              ? NOTE_PR_CREATED_WAITING_FOR_CI
              : NOTE_PR_EXISTS_WAITING_FOR_CI
            : NOTE_LIFECYCLE_COMPLETED
          : NOTE_PAUSED_COMMIT_GATE
      };
    }

    return {
      success: true,
      mode: MODE_STANDARD,
      currentStage: STAGE_COMMIT,
      stateMachine: sm,
      pausedAtGate: GATE_COMMIT,
      implementationResult: implResult,
      qualityGateResult: qgResult,
      reviewResult,
      draftCommitResult: draftResult,
      worktree,
      message: NOTE_PAUSED_COMMIT_GATE
    };
  }

  return {
    success: true,
    mode: MODE_STANDARD,
    currentStage: sm.currentStage,
    stateMachine: sm,
    implementationResult: implResult,
    qualityGateResult: qgResult,
    reviewResult
  };
}
