import { RunLifecycleParams, RunLifecycleResult } from '../types';
import type { PreFlightCheckResult } from '../../../domain';
import { StateMachine, MODE_YOLO, STAGE_INITIALIZED, STAGE_INGEST, STAGE_DISCOVERY, STAGE_INTERVIEW, STAGE_COMPLETED, STAGE_COMMIT, GATE_COMMIT, withRecordedPauseHint, NOTE_YOLO_PARKED_AT_DISCOVERY, STAGE_PLAN, STAGE_APPROVAL, isPlanContentSubstantive, STAGE_IMPLEMENT, NOTE_YOLO_NO_IMPLEMENTATION_UNMEASURABLE, PLAN_EMPTY_PARK_REPEAT_THRESHOLD, NOTE_YOLO_NO_IMPLEMENTATION_EMPTY_PLAN_REPEAT, NOTE_YOLO_NO_IMPLEMENTATION_EMPTY_PLAN, NOTE_YOLO_NO_IMPLEMENTATION, STAGE_QUALITY_GATE, NOTE_GATES_VACUOUS_YOLO, STAGE_REVIEW, StageName, VERDICT_SKIPPED, STAGE_AWAIT_CI, NOTE_PR_CREATED_WAITING_FOR_CI, NOTE_PR_EXISTS_WAITING_FOR_CI, NOTE_INGEST_PENDING } from '../../../domain';
import { StartPlanningResult } from '../../start-planning';
import { StartImplementationResult } from '../../start-implementation';
import type { LifecycleModeRunner } from '../types';
import { formatDiscoveryParkMessage } from '../park-advisory';
import { teardownWorktree } from '../worktree-policy';
import { persistCheckpoint } from '../checkpoint-writes';
import { ManageInterviewUseCase } from '../../manage-interview';

/**
 * YOLO mode: unattended fast-path.
 * Auto-approves APPROVAL gate, streams into implementation, quality gates, and AI review.
 * If commitAfter is set, completes 100% end-to-end unattended to COMPLETED.
 */
export async function runYoloMode(runner: LifecycleModeRunner,
  sm: StateMachine,
  params: RunLifecycleParams,
  commitAfter: boolean,
  workspace: string,
  preflightResult?: PreFlightCheckResult
): Promise<RunLifecycleResult> {
  sm.setMode(MODE_YOLO);
  if (!params.dryRun) {
    await runner.stateRepo.save(sm.toSnapshot());
  }

  let planResult: StartPlanningResult | undefined;
  let implResult: StartImplementationResult | undefined;

  const ingestPark = (): RunLifecycleResult => ({
    success: true,
    mode: MODE_YOLO,
    currentStage: STAGE_INGEST,
    stateMachine: sm,
    planResult,
    message: NOTE_INGEST_PENDING
  });

  // A re-entry at INGEST parks immediately: it must never call StartPlanning
  // again and must not provision a worktree before ingest completes (#609).
  if (sm.currentStage === STAGE_INGEST) {
    return ingestPark();
  }

  // In dry-run mode, simulate planning and pipeline progression without modifying disk
  if (params.dryRun) {
    if (sm.currentStage === STAGE_INITIALIZED || sm.currentStage === STAGE_DISCOVERY || sm.currentStage === STAGE_INTERVIEW) {
      planResult = await runner.startPlanningUseCase.execute({
        mode: sm.mode,
        issue: sm.issue,
        title: params.title,
        type: params.type,
        dryRun: true,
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
      if (planResult.stateMachine.currentStage === STAGE_INGEST) {
        sm = planResult.stateMachine;
        return ingestPark();
      }
    }
    return {
      success: true,
      mode: MODE_YOLO,
      currentStage: commitAfter ? STAGE_COMPLETED : STAGE_COMMIT,
      stateMachine: sm,
      pausedAtGate: commitAfter ? null : GATE_COMMIT,
      planResult,
      message: `Simulated unattended YOLO execution through ${commitAfter ? STAGE_COMPLETED : STAGE_COMMIT}.`
    };
  }

  // A. Planning & Auto-Approval
  if (sm.currentStage === STAGE_INITIALIZED || sm.currentStage === STAGE_DISCOVERY || sm.currentStage === STAGE_INTERVIEW) {
    planResult = await runner.startPlanningUseCase.execute({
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

    sm = planResult.stateMachine;
    sm.setMode(MODE_YOLO);
    if (!params.dryRun) {
      await runner.stateRepo.save(sm.toSnapshot());
    }
  }

  // Issue #610: yolo must never block at INTERVIEW or provision a worktree
  // before the ASSUMPTIONS spec advances to PLAN. StartPlanning handles both
  // fresh and re-entry INTERVIEW; this guard is the fail-safe.
  if (sm.currentStage === STAGE_INTERVIEW && !params.dryRun) {
    const supportsSpec =
      typeof runner.planGenerator.resolveSpecPath === 'function' &&
      typeof runner.planGenerator.writeSpecDocument === 'function';
    if (supportsSpec) {
      const interview = new ManageInterviewUseCase(runner.stateRepo, runner.planGenerator);
      const recorded = await interview.recordAssumptions({
        issue: sm.issue,
        workspaceDir: workspace,
        title: params.title
      });
      if (recorded.success) {
        const reloaded = await runner.stateRepo.load();
        if (reloaded) {
          sm = StateMachine.fromSnapshot(reloaded);
          sm.setMode(MODE_YOLO);
        }
      } else {
        sm.transition(STAGE_PLAN, { interview: 'assumptions-fallback' });
        await runner.stateRepo.save(sm.toSnapshot());
      }
    } else {
      sm.transition(STAGE_PLAN, { interview: 'assumptions' });
      await runner.stateRepo.save(sm.toSnapshot());
    }
  }

  // Ingest pending: park before worktree provisioning; `codeloop next`
  // dispatches per-source ingest operators (#609).
  if (sm.currentStage === STAGE_INGEST) {
    return ingestPark();
  }

  // #234: bug issues are intentionally parked at DISCOVERY for RCA, and YOLO never
  // dispatches subagents inline (`codeloop next` does). Return a checkpointed,
  // actionable park instead of falling through to the quality gates from the wrong
  // stage. Mirrors executeStandardMode's post-planning return (lines 963-986).
  //
  // #237: the park now also holds on RE-ENTRY, when the operator re-ran `yolo`
  // after a first-run park but the discovery report is still an unpopulated
  // scaffold. Issue #379: a first-run bug entry and a re-entry park are both
  // "parked" (both leave outstanding RCA work), so both get the evidence
  // message naming what is missing and which paths were read.
  if (sm.currentStage === STAGE_DISCOVERY) {
    return {
      success: true, // deliberate halt, not a failure
      mode: MODE_YOLO,
      currentStage: STAGE_DISCOVERY,
      stateMachine: sm,
      planResult,
      message:
        planResult?.discoveryParked === true
          ? formatDiscoveryParkMessage(runner, planResult, sm.pausedAtGate)
          : withRecordedPauseHint(NOTE_YOLO_PARKED_AT_DISCOVERY, sm.pausedAtGate)
    };
  }

  // Resolve isolated worktree for implementation and verification.
  //
  // Issue #301: only a leg that actually STARTS implementation provisions.
  // YOLO A4 keeps its PLAN/APPROVAL provisioning; a YOLO re-entry at
  // REVIEW/COMMIT honours the descriptor already on the checkpoint instead of
  // creating a second worktree.
  const { worktree, activeWorkspace, hadDescriptor } =
    await runner.resolveWorktreeAndActiveWorkspace(sm, params, workspace, MODE_YOLO);

  if (sm.currentStage === STAGE_PLAN || sm.currentStage === STAGE_APPROVAL) {
    // Issue #301: a worktree provisioned by THIS leg is torn down when the
    // leg fails, so a bad plan cannot leave an orphan worktree DIRECTORY
    // behind. The branch it created is NOT deleted (issue #420: only the
    // implement-mode leg has provenance-aware branch cleanup). The operator's
    // failure stays the plan error — never the cleanup.
    implResult = await runner.startImplementationWithTeardownGuard(
      sm,
      params,
      activeWorkspace,
      workspace,
      hadDescriptor,
      worktree,
      preflightResult,
      // YOLO keeps omitting `userInstructions` (AC4).
      false
    );

    sm = implResult.stateMachine;
  }

  // Issue #259: the YOLO fast-path PREPARES an implementation but never
  // dispatches the implementer subagent, so the gates used to certify the
  // untouched baseline and the pipeline advanced to COMMIT with an empty
  // diff. Measure the working tree BEFORE the gates run: when it contains no
  // implementation, park at IMPLEMENT instead of certifying nothing.
  //
  // The probe runs exactly where its answer can change the outcome, and
  // nowhere else: only while the checkpoint is at IMPLEMENT (a re-run of the
  // gates from QUALITY_GATE/COMMIT/COMPLETED answers the question
  // implicitly — the pipeline only got there over a tree that carried an
  // implementation). The shared helper carries the `probeError` guard.
  const { implementationDiff, implementationVerdict } =
    await runner.probeImplementationDiffForStage(sm, params, activeWorkspace, true);

  if (implementationVerdict && !implementationVerdict.hasChanges) {
    // A park performs NO `StateMachine.transition()`: `IMPLEMENT -> IMPLEMENT`
    // is not a legal transition, and the stage was never advanced, so nothing
    // was reverted. The park reason lives in the result message and in the
    // returned verdict; the persisted stage + `updatedAt` record the halt.

    // Issue #259 (S10): the plan the fast-path actually implements. The
    // planner is never dispatched either, so the plan IS the tool's own
    // blank scaffold — and an implementer directive that points at an empty
    // plan is a false instruction. An ABSENT implementation result is not a
    // verdict (the same rule as `probeError`): never refuse on absent
    // information.
    //
    // Issue #263: when the branch's own changes could not be MEASURED, the
    // park must say that — never "the working tree is unchanged relative to
    // <base>", which would be a claim the probe cannot support. The
    // plan-empty advisory belongs to the measured case only; the operator's
    // first problem is that the tree cannot be certified.
    const unmeasurable = (implementationVerdict.measurementError ?? null) !== null;

    // Issue #267: a RE-RUN at IMPLEMENT never calls StartImplementation, so
    // `implResult` is absent. Resolve and read the plan anyway — otherwise
    // the second park could not tell the operator the plan is STILL blank.
    let planContentAtPark = implResult?.planContent ?? '';
    let resolvedPlanPath = implResult?.planPath ?? '';
    if (!implResult && runner.planGenerator) {
      try {
        const resolved = runner.planGenerator.resolvePlanFile({
          issue: sm.issue,
          planPath: sm.planPath ?? undefined,
          planDir: sm.planDir
        });
        if (resolved) {
          resolvedPlanPath = resolved.planPath;
          planContentAtPark = runner.planGenerator.readPlanDocument(resolved.planPath);
        }
      } catch {
        // Unreadable is not evidence of a blank plan; fall through.
      }
    }
    const planIsEmpty = planContentAtPark.length > 0 && !isPlanContentSubstantive(planContentAtPark);
    const planPath = resolvedPlanPath || '(the scaffolded plan)';

    // A measured, blank-plan park is recorded so a repeat is distinguishable
    // from the first occurrence (AC-A5). An unmeasurable park is a DIFFERENT
    // problem and must not consume this counter.
    if (planIsEmpty && !unmeasurable) {
      sm.recordPlanEmptyPark();
    }
    const planParkCount = sm.planEmptyParkCount;

    await persistCheckpoint(runner, sm, params.dryRun);

    return {
      success: true, // a deliberate, checkpointed park — exactly like the DISCOVERY park
      mode: MODE_YOLO,
      currentStage: STAGE_IMPLEMENT,
      stateMachine: sm,
      planResult,
      implementationResult: implResult,
      worktree,
      implementationHalted: true,
      implementationDiff,
      implementationPlanEmpty: unmeasurable ? false : planIsEmpty,
      implementationPlanParkCount: planIsEmpty && !unmeasurable ? planParkCount : undefined,
      message: unmeasurable
        ? NOTE_YOLO_NO_IMPLEMENTATION_UNMEASURABLE.replace(
            '{baseRef}',
            implementationVerdict.baseRef
          ).replace('{error}', implementationVerdict.measurementError!)
        : planIsEmpty
          ? (planParkCount >= PLAN_EMPTY_PARK_REPEAT_THRESHOLD
              ? NOTE_YOLO_NO_IMPLEMENTATION_EMPTY_PLAN_REPEAT.replace(
                  '{baseRef}',
                  implementationVerdict.baseRef
                )
                  .replace('{planPath}', planPath)
                  .replace('{count}', String(planParkCount))
              : NOTE_YOLO_NO_IMPLEMENTATION_EMPTY_PLAN.replace(
                  '{baseRef}',
                  implementationVerdict.baseRef
                ).replace('{planPath}', planPath))
          : NOTE_YOLO_NO_IMPLEMENTATION.replace('{baseRef}', implementationVerdict.baseRef)
    };
  }

  // #234: an unattended run must never depend on RunQualityGateUseCase's
  // InvalidTransitionError for control flow. Whitelist = exactly the source
  // stages that use case accepts (run-quality-gate.ts:170-185).
  const gatesAllowed =
    sm.currentStage === STAGE_IMPLEMENT ||
    sm.currentStage === STAGE_QUALITY_GATE ||
    sm.currentStage === STAGE_COMMIT ||
    sm.currentStage === STAGE_COMPLETED;

  if (!gatesAllowed) {
    await persistCheckpoint(runner, sm, params.dryRun);
    return {
      success: false,
      mode: MODE_YOLO,
      currentStage: sm.currentStage,
      stateMachine: sm,
      planResult,
      implementationResult: implResult,
      worktree,
      message: `YOLO fast-path halted before quality gates: stage '${sm.currentStage}' cannot run gates (requires IMPLEMENT/QUALITY_GATE/COMMIT/COMPLETED). State is checkpointed — run \`codeloop next\` for the next directive or \`codeloop resume\` to clear a pause.`
    };
  }

  // B. Quality Gates
  const qgResult = await runner.runStageQualityGate(sm, params, activeWorkspace, implementationVerdict);

  sm = qgResult.stateMachine;

  if (!qgResult.passed) {
    // Issue #259 (defence in depth): a VACUOUS verdict is a REFUSAL, not a
    // failure. Nothing was executed, nothing was reverted (the stage was
    // never advanced), and the verdict must NEVER consume a gate retry —
    // least of all trip the circuit breaker. This branch therefore precedes
    // the breaker check below.
    if (qgResult.vacuous === true) {
      return {
        success: true,
        mode: MODE_YOLO,
        currentStage: sm.currentStage,
        stateMachine: sm,
        planResult,
        implementationResult: implResult,
        qualityGateResult: qgResult,
        worktree,
        implementationDiff: qgResult.implementationDiff ?? implementationDiff,
        message: NOTE_GATES_VACUOUS_YOLO
      };
    }

    const trip = await runner.maybeTripGateBreaker(sm, params, activeWorkspace);
    if (trip !== null) {
      return trip;
    }

    return {
      success: false,
      mode: MODE_YOLO,
      currentStage: sm.currentStage,
      stateMachine: sm,
      planResult,
      implementationResult: implResult,
      qualityGateResult: qgResult,
      worktree,
      message: 'Quality gates failed in YOLO mode. Reverted to IMPLEMENT.'
    };
  }

  // #234: same wrong-stage defense as the gate guard above. Whitelist = exactly
  // the source stages RunReviewUseCase accepts (run-review.ts:216-225). After a
  // passing gate run this is structurally unreachable; it exists so an anomalous
  // stage checkpoints with guidance instead of throwing.
  const reviewAllowed =
    sm.currentStage === STAGE_QUALITY_GATE ||
    sm.currentStage === STAGE_REVIEW ||
    sm.currentStage === STAGE_COMPLETED;

  if (!reviewAllowed) {
    await persistCheckpoint(runner, sm, params.dryRun);
    return {
      success: false,
      mode: MODE_YOLO,
      currentStage: sm.currentStage,
      stateMachine: sm,
      planResult,
      implementationResult: implResult,
      worktree,
      message: `YOLO fast-path halted before AI review: stage '${sm.currentStage}' cannot run review (requires QUALITY_GATE/REVIEW/COMPLETED). State is checkpointed — run \`codeloop next\` for the next directive or \`codeloop resume\` to clear a pause.`
    };
  }

  // C. AI PR Review — one shared params block (issue #441); the
  // stage-gating guard above stays in the YOLO mode.
  const reviewResult = await runner.runStageReview(sm, params, activeWorkspace);

  sm = reviewResult.stateMachine;

  if (!reviewResult.passed) {
    return {
      success: false,
      mode: MODE_YOLO,
      currentStage: sm.currentStage,
      stateMachine: sm,
      planResult,
      implementationResult: implResult,
      qualityGateResult: qgResult,
      reviewResult,
      worktree,
      message: 'AI review requested changes in YOLO mode. Reverted to IMPLEMENT.'
    };
  }

  // D. Commit Gate
  if (commitAfter) {
    const draftResult = await runner.draftCommitUseCase.execute({
      issue: sm.issue,
      staged: params.staged,
      userMessage: params.message,
      workingDiff: params.workingDiff,
      baseRef: params.baseRef,
      workspaceDir: activeWorkspace
    });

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
      mode: MODE_YOLO,
      currentStage: execResult.currentStage as StageName,
      stateMachine: execResult.stateMachine,
      planResult,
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
          : 'YOLO pipeline completed 100% end-to-end with automated commit.'
        : 'YOLO commit was not executed.'
    };
  }

  const yoloMessage =
    reviewResult.verdict.status === VERDICT_SKIPPED
      ? 'YOLO pipeline passed gates; AI review skipped (advisory). Paused at COMMIT gate.'
      : 'YOLO pipeline passed gates and review. Paused at COMMIT gate.';

  return {
    success: true,
    mode: MODE_YOLO,
    currentStage: sm.currentStage,
    stateMachine: sm,
    pausedAtGate: GATE_COMMIT,
    planResult,
    implementationResult: implResult,
    qualityGateResult: qgResult,
    reviewResult,
    worktree,
    message: yoloMessage
  };
}
