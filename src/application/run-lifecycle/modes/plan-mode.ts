import { RunLifecycleParams, RunLifecycleResult } from '../types';
import { StateMachine, STAGE_APPROVAL, STAGE_INGEST, STAGE_INTERVIEW, MODE_PLAN, GATE_APPROVAL, NOTE_PAUSED_APPROVAL_GATE, NOTE_INGEST_PENDING, NOTE_INTERVIEW_PENDING } from '../../../domain';
import type { LifecycleModeRunner } from '../types';
import { formatDiscoveryParkMessage } from '../park-advisory';

/**
 * Plan-only mode: scaffolds the persistent plan and leaves the checkpoint at PLAN;
 * `codeloop next` dispatches the planner.
 */
export async function runPlanMode(runner: LifecycleModeRunner,
  sm: StateMachine,
  params: RunLifecycleParams,
  workspace: string
): Promise<RunLifecycleResult> {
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
    // Issue #533 AC2/AC3: the plan leg reports and can skip the collector
    // sync exactly like `implement`.
    noSync: params.noSync,
    noIngest: params.noIngest,
    onProgress: params.onProgress,
    workspaceDir: workspace
  });

  const isApproval = planResult.stateMachine.currentStage === STAGE_APPROVAL;
  return {
    success: true,
    mode: MODE_PLAN,
    currentStage: planResult.stateMachine.currentStage,
    stateMachine: planResult.stateMachine,
    pausedAtGate: isApproval ? GATE_APPROVAL : undefined,
    planResult,
    message:
      planResult.discoveryParked === true
        ? // Discovery park (issues #237, #379): the RCA never ran, so
          // "advanced to DISCOVERY" would read like progress. Name the
          // outstanding work AND the paths that were actually checked
          // (issue #283, AC3). This now covers the first-run bug entry too.
          formatDiscoveryParkMessage(runner, planResult, sm.pausedAtGate)
        : isApproval
          ? NOTE_PAUSED_APPROVAL_GATE
          : planResult.stateMachine.currentStage === STAGE_INGEST
            ? NOTE_INGEST_PENDING
            : planResult.stateMachine.currentStage === STAGE_INTERVIEW
              ? NOTE_INTERVIEW_PENDING
              : `Pipeline advanced to ${planResult.stateMachine.currentStage}.`
  };
}
