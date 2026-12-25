import { DirectiveResult, SubagentInvocationPayload } from './types';
import { STAGE_INITIALIZED, STAGE_DISCOVERY, formatDiscoveryAdvanceCommand, NOTE_DISCOVERY_ADVANCE_CONDITION, STAGE_PLAN, ROLE_TITLE_DISCOVERY, STAGE_FINDING_RULE_TRACKED_WRITE_OUTSIDE_SCOPE, TITLE_DISCOVERY_BOUNDARY_VIOLATION, formatDiscoveryBoundaryGate, formatDiscoveryBoundaryFindings, NOTE_DISCOVERY_COMPLETE, ROLE_DISCOVERY, NOTE_DISCOVERY_DISPATCH_ORDINAL, formatPlanAdvanceCommand, NOTE_PLAN_ADVANCE_CONDITION, isPlanContentSubstantive, STAGE_APPROVAL, NOTE_PLAN_COMPLETE, ROLE_PLANNER, ROLE_TITLE_PLANNER, NOTE_PLAN_DISPATCH_ORDINAL, MODE_YOLO, STAGE_IMPLEMENT, MAX_IMPLEMENT_GATE_LOOPS, STAGE_QUALITY_GATE } from '../../domain';
import type { GetNextActionRunner } from './types';
import type { StageDirectiveContext } from './types';
import { resolveDiscoveryReportState } from './discovery-context';
import { compareDiscoveryBoundary } from './discovery-context';
import { captureDiscoveryBaseline } from './discovery-context';
import { persistDispatchCounter } from './discovery-context';
import { formatDispatchOrdinal } from './review-context';
import { buildImplementAction } from './implement-directive';
import { buildBlankPlanDiagnosis } from './failure-directives';
import { routePayloadFields } from './invocation-route';
import { resolveIngestDigests } from './ingest-context';

export function buildInitializedDirective(ctx: StageDirectiveContext): DirectiveResult {
  const { baseBranch, taskBranch, worktreePath, activeIssue } = ctx;

  return {
    currentStage: STAGE_INITIALIZED,
    nextStage: STAGE_DISCOVERY,
    actionType: 'preflight',
    title: 'Execute Smart Pre-Flight Discovery',
    description: 'Run pre-flight checks to discover issue metadata, check merged/closed status, and resolve base collector branch.',
    baseBranch,
    taskBranch,
    worktreePath,
    humanSummary: `Run pre-flight checks: codeloop transition DISCOVERY${activeIssue ? ` --issue ${activeIssue}` : ''}`
  };
}

export async function buildDiscoveryDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): Promise<DirectiveResult> {
  const { activeIssue, sm, cwd, baseBranch, taskBranch, worktreePath, config, writesEnabled, wouldWrite } = ctx;

  const advanceCommand = formatDiscoveryAdvanceCommand(activeIssue);
  const condition = NOTE_DISCOVERY_ADVANCE_CONDITION;

  // Issue #283: the dispatch needs a CONCRETE target. Without a plan
  // directory the subagent invents its own slug — the defect this issue
  // exists to remove — so `next` names the command that creates the one
  // canonical directory instead of dispatching an unspecified write.
  //
  // Issue #320: DISCOVERY also reports the STATE of the RCA report it
  // resolves. The directive used to be composed from the static condition
  // alone, so a blank and a populated report produced byte-identical
  // output and the operator could not tell the two apart.
  const resolvedPlanDir =
    sm.planDir ??
    (activeIssue &&
    runner.planGenerator &&
    typeof runner.planGenerator.findPlanDirectory === 'function'
      ? runner.planGenerator.findPlanDirectory(cwd, activeIssue)
      : null);

  // Without an injected generator there is nothing to verify, so the
  // pre-existing dispatch behaviour is preserved; with one, an
  // unspecified target is a human gate (never an invented slug).
  if (runner.planGenerator && !resolvedPlanDir) {
    return {
      currentStage: STAGE_DISCOVERY,
      nextStage: STAGE_PLAN,
      actionType: 'human_gate',
      title: 'Plan Directory Required',
      description: `The discovery report needs a canonical plan directory, and this checkpoint tracks none. Run \`${advanceCommand}\` to scaffold it (the discovery subagent then receives the exact path). ${condition}`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `Run \`${advanceCommand}\` to create the canonical plan directory, then run \`codeloop next\` to dispatch the ${ROLE_TITLE_DISCOVERY}. ${condition}`,
      // Issue #320: a consistent DISCOVERY contract — no report can have
      // been resolved when no directory exists.
      discoveryReportPopulated: false,
      discoveryReportPath: null,
      discoveryReportMissingEvidence: null
    };
  }

  let resolvedDiscoveryPath: string | null = null;
  if (runner.planGenerator) {
    const resolved = runner.planGenerator.resolvePlanFile({
      projectRoot: cwd,
      issue: activeIssue,
      planDir: resolvedPlanDir,
      stage: STAGE_DISCOVERY
    });
    if (resolved) {
      resolvedDiscoveryPath = resolved.planPath;
    }
  }

  // Project the SAME scored report the gate uses (issue #320). `null`
  // means unverified — no generator was injected.
  const reportState = resolveDiscoveryReportState(runner, resolvedDiscoveryPath);

  // Issue #389: measure the SCOPED-WRITE boundary before deciding what
  // this read asks for. The baseline is the dispatch-time reference, so a
  // pre-existing dirty root is never a violation. A tracked write outside
  // the plan directory is BLOCKING: it can corrupt every downstream gate.
  const stageFindings = await compareDiscoveryBoundary(runner, sm, cwd, resolvedPlanDir);
  const trackedViolation = stageFindings.find(
    (finding) => finding.rule === STAGE_FINDING_RULE_TRACKED_WRITE_OUTSIDE_SCOPE
  );
  if (trackedViolation) {
    return {
      currentStage: STAGE_DISCOVERY,
      nextStage: STAGE_PLAN,
      actionType: 'human_gate',
      title: TITLE_DISCOVERY_BOUNDARY_VIOLATION,
      description: `${formatDiscoveryBoundaryGate(stageFindings)} ${condition}`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `${formatDiscoveryBoundaryGate(stageFindings)} ${condition}`,
      discoveryDispatchCount: sm.discoveryDispatchCount,
      discoveryReportPopulated: reportState?.populated ?? false,
      discoveryReportPath: reportState?.path ?? null,
      discoveryReportMissingEvidence: reportState?.missingEvidence ?? null,
      stageFindings
    };
  }

  // Issue #337: a POPULATED report is a met completion condition, so the
  // stage is not dispatchable. Return BEFORE the subagent resolution, the
  // payload and the dispatch counter: a met read writes nothing, and the
  // machine fields finally agree with the prose.
  if (reportState?.populated === true) {
    // Issue #389: a recorded (non-blocking) finding still travels with
    // the advance directive so the orchestrator is told before planning.
    const boundaryNote = formatDiscoveryBoundaryFindings(stageFindings);
    const boundarySuffix = boundaryNote ? ` ${boundaryNote}` : '';
    return {
      currentStage: STAGE_DISCOVERY,
      nextStage: STAGE_PLAN,
      actionType: 'advance',
      title: 'Discovery Complete — Advance to PLAN',
      description: `Report: \`${reportState.path}\`. ${NOTE_DISCOVERY_COMPLETE} ${condition} Advance with \`${advanceCommand}\`.${boundarySuffix}`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `${NOTE_DISCOVERY_COMPLETE} Advance with \`${advanceCommand}\`.${boundarySuffix}`,
      discoveryDispatchCount: sm.discoveryDispatchCount,
      discoveryReportPopulated: true,
      discoveryReportPath: reportState.path,
      discoveryReportMissingEvidence: null,
      ...(stageFindings.length > 0 ? { stageFindings } : {})
    };
  }

  const subagent = runner.resolveSubagentUseCase.execute({
    role: ROLE_DISCOVERY,
    customConfig: config,
    workspaceDir: cwd
  });

  const prompt = runner.resolveSubagentUseCase.buildDiscoveryTaskPrompt({
    issueNumber: activeIssue,
    workspaceDir: cwd,
    config,
    planDir: resolvedPlanDir,
    // Only a discovery-shaped document may become the `Write ONLY` target
    // (issue #320); with none resolved the prompt names the directory.
    planPath: reportState?.path ?? undefined,
    ingestDigests: resolveIngestDigests(runner, sm)
  });

  const invocationPayload: SubagentInvocationPayload = {
    Subagents: [
      {
        TypeName: 'self',
        Role: ROLE_TITLE_DISCOVERY,
        Model: subagent.model,
        Workspace: 'inherit',
        Prompt: prompt,
        ...routePayloadFields(subagent)
      }
    ]
  };

  // Issue #389: the baseline is captured ONCE per DISCOVERY round, at the
  // dispatch that establishes it — never while paused at a gate, and never
  // overwritten by a later dispatch (eligible only when absent).
  const baselineCaptured = await captureDiscoveryBaseline(runner, sm, cwd, resolvedPlanDir);

  if (sm.pausedAtGate === null) {
    sm.recordDiscoveryDispatch();
    await persistDispatchCounter(runner,
      sm,
      'discovery',
      writesEnabled,
      wouldWrite,
      baselineCaptured ? 'checkpoint: discoveryMutationBaseline + updatedAt' : undefined
    );
  }

  // State → text (issue #320). Every verified state keeps the static
  // condition (#292's operator contract) and names the advance command;
  // the state clause is what differs.
  const target = reportState?.path ? ` Write ONLY \`${reportState.path}\`.` : '';
  const planDirLabel = resolvedPlanDir ?? cwd;
  let description: string;
  let stateSummary: string;
  if (reportState === null) {
    // Unverified (no generator injected): the historical text, unchanged.
    description = `Execute root-cause analysis and manual smoke testing to produce a discovery report.${target} ${condition} Advance with \`${advanceCommand}\`.`;
    stateSummary = `${condition} Advance with \`${advanceCommand}\` once the report is populated.`;
  } else if (reportState.populated) {
    description = `The discovery report at \`${reportState.path}\` is populated — the completion condition is met. Do not re-dispatch discovery. ${condition} Advance with \`${advanceCommand}\`.`;
    stateSummary = `The discovery report is populated — the completion condition is met; advance with \`${advanceCommand}\`.`;
  } else if (reportState.path) {
    const missing = reportState.missingEvidence
      ? ` Missing evidence: ${reportState.missingEvidence}.`
      : '';
    description = `Execute root-cause analysis and manual smoke testing to produce a discovery report.${target} The discovery report is still blank.${missing} ${condition} Advance with \`${advanceCommand}\` once it is populated.`;
    stateSummary = `The discovery report is still blank.${missing} ${condition} Advance with \`${advanceCommand}\` once it is populated.`;
  } else {
    description = `Execute root-cause analysis and manual smoke testing to produce a discovery report. No discovery-shaped report was resolved in \`${planDirLabel}\`. ${condition} Advance with \`${advanceCommand}\` once one exists.`;
    stateSummary = `No discovery-shaped report was resolved. ${condition} Advance with \`${advanceCommand}\` once one exists.`;
  }

  // Issue #389: a recorded (non-blocking) finding travels with the
  // dispatch so the orchestrator learns the root build changed before it
  // acts on the next directive. Absent when nothing was measured.
  const boundaryNote = formatDiscoveryBoundaryFindings(stageFindings);
  if (boundaryNote) {
    description = `${description} ${boundaryNote}`;
    stateSummary = `${stateSummary} ${boundaryNote}`;
  }

  return {
    currentStage: STAGE_DISCOVERY,
    nextStage: STAGE_PLAN,
    actionType: 'subagent',
    role: ROLE_DISCOVERY,
    title: 'Invoke Defect Discovery Subagent',
    description,
    baseBranch,
    taskBranch,
    worktreePath,
    invocationPayload,
    humanSummary: `Invoke ${ROLE_TITLE_DISCOVERY} with Model '${subagent.model}' (scoped write tools). ${formatDispatchOrdinal(runner, NOTE_DISCOVERY_DISPATCH_ORDINAL, sm.discoveryDispatchCount)} ${stateSummary}`,
    discoveryDispatchCount: sm.discoveryDispatchCount,
    ...(reportState === null
      ? {}
      : {
          discoveryReportPopulated: reportState.populated,
          discoveryReportPath: reportState.path,
          discoveryReportMissingEvidence: reportState.missingEvidence
        }),
    ...(stageFindings.length > 0 ? { stageFindings } : {})
  };
}

export async function buildPlanDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): Promise<DirectiveResult> {
  const { activeIssue, sm, cwd, baseBranch, taskBranch, worktreePath, config, writesEnabled, wouldWrite } = ctx;

  const advanceCommand = formatPlanAdvanceCommand(activeIssue);
  const condition = NOTE_PLAN_ADVANCE_CONDITION;

  const planDir = sm.planDir;
  let planPath: string | undefined;
  let planContent = '';
  if (runner.planGenerator) {
    const resolved = runner.planGenerator.resolvePlanFile({
      projectRoot: cwd,
      issue: activeIssue,
      planPath: sm.planPath ?? undefined,
      planDir: sm.planDir,
      stage: sm.currentStage
    });
    if (resolved) {
      planPath = resolved.planPath;
      try {
        planContent = runner.planGenerator.readPlanDocument(resolved.planPath);
      } catch {
        // Non-fatal: an unreadable plan is treated as blank.
      }
    }
  }

  const planIsBlank = !isPlanContentSubstantive(planContent);

  // Issue #337: a non-blank plan is a met completion condition. The
  // `planGenerator` guard is required: an absent generator means the plan
  // is UNVERIFIED, not "complete" (and not "blank"). Return before the
  // subagent, the payload and the counter.
  if (runner.planGenerator && !planIsBlank) {
    return {
      currentStage: STAGE_PLAN,
      nextStage: STAGE_APPROVAL,
      actionType: 'advance',
      title: 'Plan Complete — Advance to APPROVAL',
      description: `${planPath ? `Plan: \`${planPath}\`. ` : ''}${NOTE_PLAN_COMPLETE} ${condition} Advance with \`${advanceCommand}\`.`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `${NOTE_PLAN_COMPLETE} Advance with \`${advanceCommand}\`.`,
      planDispatchCount: sm.planDispatchCount
    };
  }

  const subagent = runner.resolveSubagentUseCase.execute({
    role: ROLE_PLANNER,
    customConfig: config,
    workspaceDir: cwd
  });

  const prompt = runner.resolveSubagentUseCase.buildPlanningTaskPrompt({
    issueNumber: activeIssue,
    workspaceDir: cwd,
    config,
    planDir,
    planPath,
    ingestDigests: resolveIngestDigests(runner, sm),
    cleanRoom: sm.cleanRoom
  });

  const invocationPayload: SubagentInvocationPayload = {
    Subagents: [
      {
        TypeName: 'self',
        Role: ROLE_TITLE_PLANNER,
        Model: subagent.model,
        Workspace: 'inherit',
        Prompt: prompt,
        ...routePayloadFields(subagent)
      }
    ]
  };

  if (sm.pausedAtGate === null) {
    sm.recordPlanDispatch();
    // Issue #525 (#490): record WHICH subagent this round dispatched, so
    // the summary can name it and a revision entry cannot inherit it.
    sm.recordStageDispatch(STAGE_PLAN, {
      role: subagent.name,
      model: subagent.model
    });
    await persistDispatchCounter(runner, sm, 'plan', writesEnabled, wouldWrite);
  }

  const stateWord = planIsBlank ? 'still blank' : 'non-blank';
  return {
    currentStage: STAGE_PLAN,
    nextStage: STAGE_APPROVAL,
    actionType: 'subagent',
    role: ROLE_PLANNER,
    title: 'Invoke Planning Architect Subagent',
    description: `Generate architectural plan and specifications in artifacts/plans/ with scoped write tools. The plan is ${stateWord}${planPath ? ` at \`${planPath}\`` : ''}. ${condition} Advance with \`${advanceCommand}\`.`,
    baseBranch,
    taskBranch,
    worktreePath,
    invocationPayload,
    humanSummary: `Invoke ${ROLE_TITLE_PLANNER} with Model '${subagent.model}' (scoped write tools). ${formatDispatchOrdinal(runner, NOTE_PLAN_DISPATCH_ORDINAL, sm.planDispatchCount)} The plan is ${stateWord}. ${condition} Advance with \`${advanceCommand}\`.`,
    planDispatchCount: sm.planDispatchCount
  };
}

export async function buildApprovalDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): Promise<DirectiveResult> {
  const { sm, config, cwd, writesEnabled, wouldWrite, activeIssue, baseBranch, taskBranch, worktreePath, leaseRecoveryPayload } = ctx;

  if (sm.mode === MODE_YOLO) {
    // The YOLO advancing command is `codeloop implement`, not
    // `transition QUALITY_GATE`, so the probe and the counter are NOT
    // touched here (issue #327): this directive is unchanged.
    return await buildImplementAction(runner, sm, config, cwd, writesEnabled, wouldWrite, leaseRecoveryPayload);
  }

  const planRecovery = buildBlankPlanDiagnosis(runner, sm, cwd, activeIssue);
  return {
    currentStage: STAGE_APPROVAL,
    nextStage: STAGE_IMPLEMENT,
    actionType: 'human_gate',
    title: 'Human Approval Gate',
    description: `Review the technical plan in artifacts/plans/. Seek user confirmation before modifying source code.${planRecovery ? ` ${planRecovery}` : ''}`,
    baseBranch,
    taskBranch,
    worktreePath,
    humanSummary: `Present the plan to the user and wait for approval. Once approved, run "codeloop implement" or "codeloop transition IMPLEMENT".${planRecovery ? ` ${planRecovery}` : ''}`
  };
}

export async function buildImplementDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): Promise<DirectiveResult> {
  const { sm, baseBranch, taskBranch, worktreePath, config, cwd, writesEnabled, wouldWrite, leaseRecoveryPayload } = ctx;

  if (sm.implementToGateLoops >= MAX_IMPLEMENT_GATE_LOOPS) {
    return {
      currentStage: sm.currentStage,
      nextStage: STAGE_QUALITY_GATE,
      actionType: 'human_gate',
      title: 'Quality Gate Retry Breaker',
      description: `Quality gate has failed ${sm.implementToGateLoops} times consecutively. Manual intervention required to prevent infinite loop.`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `Too many consecutive failures (${sm.implementToGateLoops}). Please inspect the workspace manually and fix the issue before running "codeloop transition QUALITY_GATE" or "codeloop implement".`
    };
  }
  return await buildImplementAction(runner, sm, config, cwd, writesEnabled, wouldWrite, leaseRecoveryPayload);
}
