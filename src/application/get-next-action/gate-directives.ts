import { DirectiveResult, SubagentInvocationPayload } from './types';
import { triageTargetStageForAction, ROLE_GATE, PLAN_INTEGRITY_MISMATCH, PLAN_INTEGRITY_MISSING, isUnacknowledged, formatPlanDeviationUnacknowledgedMessage, STAGE_QUALITY_GATE, STAGE_REVIEW, formatGateEvidenceFiledNote, STATUS_FAILED, formatGateFailedRetryNote, ROLE_TITLE_GATE, GATE_COMMAND_PRECEDENCE, formatGateReportChannelNote, formatReviewVerdictChannelCommand, MAX_REVIEW_DISPATCH_LOOPS, STAGE_COMMIT, ROLE_REVIEWER, ROLE_TITLE_REVIEWER, formatReviewVerdictChannelNote, NOTE_REVIEW_GATE_EXIT_CONDITION, STAGE_COMPLETED, ROLE_TRIAGE, ROLE_TITLE_TRIAGE, STAGE_TRIAGE, STAGE_IMPLEMENT, NOTE_TRIAGE_GATE_EXIT_CONDITION, formatTriageActionList, formatTriageActionSideEffects, formatTriageDispositionLine, formatTriageGateEndedNote, STAGE_INITIALIZED, NOTE_IDLE_SUMMARY } from '../../domain';
import { resolveGateVerification } from '../resolve-gate-verification';
import { critiqueReportPathFor } from '../critique-report-path';
import type { GetNextActionRunner } from './types';
import type { StageDirectiveContext } from './types';
import { lastTriageExit } from './review-context';
import { lastReviewVerdict } from './review-context';
import { lastReviewSource } from './review-context';
import { lastCritiqueVerified } from './review-context';
import { formatReviewDispatchOrdinal } from './review-context';
import { resolveOutOfScopeDeclarations } from './discovery-context';
import { persistDispatchCounter } from './discovery-context';
import { formatReviewDispatchCap } from './review-context';
import { buildCommitGateDescription } from './review-context';
import { probeImplementation } from './discovery-context';
import { resolveGateEvidence } from './failure-directives';
import { buildPlanIntegrityGateFailure } from './failure-directives';
import { buildGateTargetContractFailure } from './failure-directives';
import { buildSmokeProtocolGateFailure } from './failure-directives';
import { routePayloadFields } from './invocation-route';

export async function buildQualityGateDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): Promise<DirectiveResult> {
  const { config, cwd, worktreePath, activeIssue, sm, baseBranch, taskBranch } = ctx;

  const subagent = runner.resolveSubagentUseCase.execute({
    role: ROLE_GATE,
    customConfig: config,
    workspaceDir: cwd
  });

  const workspace = worktreePath || cwd;

  // Issue #298: ONE shared contract for the plan, the commands, the
  // smoke protocol and the digest. The gate is never dispatched with a
  // list that ignores the approved plan, and never dispatched against a
  // plan that changed after approval.
  const verification = await resolveGateVerification({
    projectRoot: cwd,
    workspaceDir: workspace,
    config,
    issue: activeIssue,
    planPath: sm.planPath ?? null,
    planDir: sm.planDir,
    planGenerator: runner.planGenerator,
    buildDetector: runner.buildDetector,
    approvedPlanDigest: sm.approvedPlanDigest
  });

  if (
    verification.integrity.status === PLAN_INTEGRITY_MISMATCH ||
    verification.integrity.status === PLAN_INTEGRITY_MISSING
  ) {
    return buildPlanIntegrityGateFailure(runner,
      verification,
      baseBranch,
      taskBranch,
      worktreePath,
      activeIssue,
      sm.planDir
    );
  }

  if (verification.targetFindings.length > 0) {
    return buildGateTargetContractFailure(runner,
      verification,
      baseBranch,
      taskBranch,
      worktreePath,
      activeIssue,
      sm.planDir
    );
  }

  if (verification.smoke.findings.length > 0) {
    return buildSmokeProtocolGateFailure(runner,
      verification,
      baseBranch,
      taskBranch,
      worktreePath,
      activeIssue,
      sm.planDir
    );
  }

  // Issue #432 (AC2): an unacknowledged plan deviation is evaluated BEFORE
  // the evidence-filed advance, so the advice never tells the operator to
  // run a command that will refuse.
  const unacknowledgedDeviations = sm.planDeviations.filter(isUnacknowledged);
  if (unacknowledgedDeviations.length > 0) {
    const deviationReason = formatPlanDeviationUnacknowledgedMessage(
      unacknowledgedDeviations,
      activeIssue
    );
    return {
      currentStage: STAGE_QUALITY_GATE,
      nextStage: STAGE_REVIEW,
      actionType: 'human_gate',
      title: 'Plan Deviation Unacknowledged',
      description: deviationReason,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: deviationReason
    };
  }

  // Issue #337: READ the evidence before writing a prompt that tells the
  // operator to file it. `gate-report` stamps the block with
  // `resolveGateRound(history)` and `transition REVIEW` accepts it only
  // when the rounds match, so "filed for this round" here means exactly
  // what the exit means. This is placed AFTER the integrity/smoke
  // blockers: those are real blockers and stay human gates.
  const evidence = resolveGateEvidence(runner, activeIssue, sm);
  if (evidence.status === 'filed') {
    const evidenceNote = formatGateEvidenceFiledNote(activeIssue);
    const verdictClause =
      evidence.report.verdict === STATUS_FAILED
        ? ` ${formatGateFailedRetryNote(activeIssue)}`
        : '';
    return {
      currentStage: STAGE_QUALITY_GATE,
      nextStage: STAGE_REVIEW,
      actionType: 'advance',
      title: 'Gate Evidence Filed — Advance to REVIEW',
      description: `Gate evidence filed for round ${evidence.report.gateRound} (verdict ${evidence.report.verdict}). ${evidenceNote}${verdictClause}`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `The gate's GATE_REPORT_JSON block for round ${evidence.report.gateRound} is on record (verdict ${evidence.report.verdict}). ${evidenceNote}${verdictClause}`,
      gateEvidenceFiled: true
    };
  }

  const commandPlan = verification.commandPlan;
  const commands = commandPlan.commands.map((command) => command.command);

  const sandboxHookGuidance = runner.etherSandboxService
    ? await runner.etherSandboxService.buildGateHookGuidance({
        workspaceDir: verification.cwd,
        worktreeId: String(activeIssue ?? sm.worktree?.taskId ?? ''),
        config
      })
    : null;

  const prompt = runner.resolveSubagentUseCase.buildGateTaskPrompt({
    issueNumber: activeIssue,
    workspaceDir: workspace,
    config,
    commands,
    planContent: verification.planContent || undefined,
    planPath: verification.planPath ?? undefined,
    cwd: verification.cwd,
    commandSource: commandPlan.source,
    commandSourceDetail: commandPlan.sourceDetail,
    appendedCommands: commandPlan.appended,
    requiredLint: commandPlan.lintRequired,
    composition: commandPlan.composition,
    smokeProtocol: verification.smoke,
    planIntegrity: verification.integrity,
    sandboxHookGuidance,
    cleanRoom: sm.cleanRoom
  });

  const invocationPayload: SubagentInvocationPayload = {
    Subagents: [
      {
        TypeName: 'self',
        Role: ROLE_TITLE_GATE,
        Model: subagent.model,
        Workspace: 'inherit',
        Prompt: `Execute verification quality gates from the execution cwd stated below.\nCwd: ${verification.cwd}\n\n${prompt}`,
        ...routePayloadFields(subagent)
      }
    ]
  };

  return {
    currentStage: STAGE_QUALITY_GATE,
    nextStage: STAGE_REVIEW,
    actionType: 'subagent',
    role: ROLE_GATE,
    title: 'Invoke Quality Gate Verifier Subagent',
    description: `Run ${commands.length} verification command(s) from source '${commandPlan.source}' (${GATE_COMMAND_PRECEDENCE}) in ${verification.cwd}. ${formatGateReportChannelNote(activeIssue)}`,
    baseBranch,
    taskBranch,
    worktreePath,
    invocationPayload,
    humanSummary: `Invoke ${ROLE_TITLE_GATE} with Model '${subagent.model}' inside ${verification.cwd}; ${commands.length} command(s) from source '${commandPlan.source}'${commandPlan.lintRequired ? ', lint mandatory' : ''}. ${formatGateReportChannelNote(activeIssue)}`,
    // Issue #337: carry the measurement, not a guess. `false` only when
    // the repository could be read and no this-round block was found;
    // omitted when no repository was injected (nothing measured).
    ...(evidence.status === 'missing' ? { gateEvidenceFiled: false } : {})
  };
}

export async function buildReviewDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): Promise<DirectiveResult> {
  const { activeIssue, sm, baseBranch, taskBranch, worktreePath, writesEnabled, wouldWrite, config, cwd } = ctx;

  const channelCommand = formatReviewVerdictChannelCommand(activeIssue);

  // The breaker is checked BEFORE incrementing: three dispatches without a
  // filed verdict mean the operator is not acting on the directive, and a
  // fourth identical one would hide that. The way out is the existing
  // channel, named in the description — never a second deadlock.
  if (sm.reviewDispatchCount >= MAX_REVIEW_DISPATCH_LOOPS) {
    return {
      currentStage: STAGE_REVIEW,
      nextStage: STAGE_COMMIT,
      actionType: 'human_gate',
      title: 'Review Verdict Breaker',
      description: formatReviewDispatchCap(runner, channelCommand),
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `The reviewer was dispatched ${sm.reviewDispatchCount} times without a filed verdict for issue ${activeIssue ?? '(unknown)'}. ${formatReviewDispatchCap(runner, channelCommand)}`,
      reviewDispatchCount: sm.reviewDispatchCount
    };
  }

  // A paused read is NOT a dispatch: `actionable:false` already tells the
  // harness, and recording it would inflate the count while the operator
  // is blocked on a gate.
  if (sm.pausedAtGate === null) {
    sm.recordReviewDispatch();
    await persistDispatchCounter(runner, sm, 'review', writesEnabled, wouldWrite);
  }

  const subagent = runner.resolveSubagentUseCase.execute({
    role: ROLE_REVIEWER,
    customConfig: config,
    workspaceDir: cwd
  });

  // Issue #356: `git diff <base>` cannot see a NEW file, so the reviewer's
  // own inspection command omitted the load-bearing part of the change set.
  // The SAME probe the IMPLEMENT boundary uses already computes it; an
  // unreadable tree (`probeError`) or an absent probe degrades to today's
  // prompt rather than failing the dispatch.
  const probe = await probeImplementation(runner, worktreePath, baseBranch);
  const untrackedFiles =
    probe && probe.probeError === null ? probe.untrackedFiles ?? [] : [];

  // Issue #397: the SAME path goes to the reviewer (where to write) and to
  // the orchestrator (where to read). Two voices, one artifact.
  const critiqueReportPath = critiqueReportPathFor(
    runner.stateRepo.getStateFilePath(),
    activeIssue
  );

  const prompt = runner.resolveSubagentUseCase.buildReviewerTaskPrompt({
    issueNumber: activeIssue,
    baseBranch,
    workspaceDir: worktreePath || cwd,
    // Issue #445: the Tier 1 command must run in the REVIEWED worktree;
    // the root workspace reviews whatever branch happens to be checked out.
    reviewCwd: worktreePath || cwd,
    config,
    untrackedFiles,
    critiqueReportPath,
    // Issue #432: the verdict is made with the recorded deviations and the
    // plan's out-of-scope declarations in view.
    planDeviations: sm.planDeviations,
    outOfScope: resolveOutOfScopeDeclarations(runner, sm, cwd, activeIssue),
    cleanRoom: sm.cleanRoom
  });

  const invocationPayload: SubagentInvocationPayload = {
    Subagents: [
      {
        TypeName: 'self',
        Role: ROLE_TITLE_REVIEWER,
        Model: subagent.model,
        Workspace: 'inherit',
        Prompt: `Inspect isolated worktree diff against base '${baseBranch}':\nCwd: ${worktreePath || cwd}\n\n${prompt}`,
        ...routePayloadFields(subagent)
      }
    ]
  };

  return {
    currentStage: STAGE_REVIEW,
    nextStage: STAGE_COMMIT,
    actionType: 'subagent',
    role: ROLE_REVIEWER,
    title: 'Invoke AI Reviewer Subagent',
    // Issue #272: the operator-facing fields name the ONLY channel that
    // records a verdict. The instruction used to live only inside the
    // dispatched prompt, so an operator following `next` re-dispatched the
    // reviewer forever.
    description: `Run critique analysis and verify Acceptance Criteria fulfillment against the isolated diff. ${formatReviewVerdictChannelNote(activeIssue, critiqueReportPath)}`,
    baseBranch,
    taskBranch,
    worktreePath,
    invocationPayload,
    humanSummary: `Invoke ${ROLE_TITLE_REVIEWER} with Model '${subagent.model}' against base '${baseBranch}'. ${formatReviewDispatchOrdinal(runner, sm.reviewDispatchCount)} ${formatReviewVerdictChannelNote(activeIssue, critiqueReportPath)} ${NOTE_REVIEW_GATE_EXIT_CONDITION}`,
    reviewDispatchCount: sm.reviewDispatchCount
  };
}

export function buildCommitDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): DirectiveResult {
  const { sm, activeIssue, baseBranch, taskBranch, worktreePath } = ctx;

  const recordedSource = lastReviewSource(runner, sm);
  const unacknowledgedDeviations = sm.planDeviations.filter(isUnacknowledged);
  if (unacknowledgedDeviations.length > 0) {
    const message = formatPlanDeviationUnacknowledgedMessage(
      unacknowledgedDeviations,
      activeIssue
    );
    return {
      currentStage: STAGE_COMMIT,
      nextStage: STAGE_COMPLETED,
      actionType: 'human_gate',
      title: 'Plan Deviation Unacknowledged',
      description: `Delivery is blocked. ${message}`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `Delivery is blocked until the recorded plan deviation is acknowledged or the plan is routed back. ${message}`
    };
  }
  return {
    currentStage: STAGE_COMMIT,
    nextStage: STAGE_COMPLETED,
    actionType: 'human_gate',
    title: 'Conventional Commit & Teardown Gate',
    // Issue #259 (AC4): the verdict is read from the recorded history
    // metadata — a SKIPPED review must never be described as a pass.
    // Issue #297: the record's PROVENANCE travels with it, so the gate
    // says whether Tier 1 actually cross-checked the verdict.
    description: buildCommitGateDescription(runner, {
      verdict: lastReviewVerdict(runner, sm),
      source: recordedSource,
      critiqueVerified: lastCritiqueVerified(runner, sm)
    }),
    baseBranch,
    taskBranch,
    worktreePath,
    // Issue #315 (AC-21 / #332): the gate's definition of done is
    // DELIVERY, not "commit, push, teardown". Naming the PR step here is
    // the only place an operator following `next` is told it exists.
    humanSummary: `Deliver this run: run "codeloop commit --create-pr" (targets base branch '${baseBranch}'). The branch is pushed but the run is NOT delivered until the PR is merged.`,
    lastReviewSource: recordedSource,
    lastReviewCritiqueVerified: lastCritiqueVerified(runner, sm)
  };
}

export function buildTriageDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): DirectiveResult {
  const { config, cwd, activeIssue, worktreePath, sm, baseBranch, taskBranch } = ctx;

  const pending = sm.triageProposal;
  if (pending && pending.approvedBy === null) {
    const issueSuffix =
      activeIssue !== null && activeIssue !== undefined ? ` --issue ${activeIssue}` : '';
    const approveCommand = `codeloop triage approve${issueSuffix}`;
    const keysText =
      pending.evidenceKeys.length > 0 ? pending.evidenceKeys.join(', ') : '(none)';
    const summaries = sm.triageEvidence
      .filter((evidence) => pending.evidenceKeys.includes(evidence.key))
      .map((evidence) => evidence.summary);
    const evidenceText = `Evidence keys covered by this proposal: ${keysText}${
      summaries.length > 0 ? ` — ${summaries.join(' | ')}` : ''
    }.`;
    const notesText = pending.notes ? ` Notes: ${pending.notes}` : '';
    return {
      currentStage: STAGE_TRIAGE,
      nextStage: triageTargetStageForAction(pending.action),
      actionType: 'human_gate',
      title: `Approve Triage Proposal: ${pending.action.toUpperCase()}`,
      description: `Triage proposal for action '${pending.action}' is waiting on human approval.${notesText} ${evidenceText} Review it and approve with ${approveCommand}; if stale because new evidence arrived, re-propose with codeloop triage propose first.`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `Waiting on you to approve triage action ${pending.action}.${notesText ? ` ${pending.notes}` : ''} ${evidenceText} Run ${approveCommand} to apply it once, or re-propose with codeloop triage propose if stale.`
    };
  }

  const subagent = runner.resolveSubagentUseCase.execute({
    role: ROLE_TRIAGE,
    customConfig: config,
    workspaceDir: cwd
  });

  const prompt = runner.resolveSubagentUseCase.buildTriageTaskPrompt({
    issueNumber: activeIssue,
    workspaceDir: worktreePath || cwd,
    config,
    triagePayload: sm.triagePayload,
    mode: sm.mode,
    requireApproval: config.triage?.requireApproval,
    hasOperatorNoteEvidence: sm.triageEvidence.some(
      (evidence) => evidence.source === 'operator-note'
    )
  });

  const invocationPayload: SubagentInvocationPayload = {
    Subagents: [
      {
        TypeName: 'self',
        Role: ROLE_TITLE_TRIAGE,
        Model: subagent.model,
        Workspace: 'inherit',
        Prompt: prompt,
        ...routePayloadFields(subagent)
      }
    ]
  };

  return {
    currentStage: STAGE_TRIAGE,
    nextStage: STAGE_IMPLEMENT,
    actionType: 'subagent',
    role: ROLE_TRIAGE,
    title: 'Invoke Triage Subagent',
    // The exit condition is stated here (issue #269): this gate re-opens
    // on every read while the pull request is open, so the operator must
    // be told what ENDS it.
    description: `Open PR contains review comments requiring triage and pipeline routing. ${NOTE_TRIAGE_GATE_EXIT_CONDITION}`,
    baseBranch,
    taskBranch,
    worktreePath,
    invocationPayload,
    humanSummary: `Invoke Triage Subagent with Model '${subagent.model}' to categorize comments and route to one of: ${formatTriageActionList('|')}. ${formatTriageActionSideEffects()}. ${NOTE_TRIAGE_GATE_EXIT_CONDITION}`
  };
}

export function buildCompletedDirective(runner: GetNextActionRunner, ctx: StageDirectiveContext): DirectiveResult {
  const { sm, baseBranch, taskBranch, worktreePath } = ctx;

  // The recorded disposition is named here (issue #269): the operator
  // must be able to see that the feedback WAS disposed of — otherwise the
  // idle report reads like "nothing happened" and the gate looks like it
  // will re-open forever. The line is rendered by the ONE shared
  // renderer (issue #269, R5).
  const disposition = sm.triageDisposition;
  const dispositionLine = disposition
    ? ` ${formatTriageDispositionLine(disposition, 'idle-report')}`
    : '';
  // Issue #351: when the gate ended because the PR did, the idle report
  // must say so — otherwise the operator cannot tell a merged PR's exit
  // from a disposition (or from "nothing happened").
  const triageExit = lastTriageExit(runner, sm);
  const exitState = typeof triageExit?.prState === 'string' ? triageExit.prState : null;
  const triageExitLine = exitState
    ? ` ${formatTriageGateEndedNote(
        exitState,
        typeof triageExit?.prNumber === 'number' ? triageExit.prNumber : null
      )}`
    : '';
  return {
    currentStage: sm.currentStage,
    nextStage: STAGE_INITIALIZED,
    actionType: 'completed',
    title: 'Pipeline Completed / Idle',
    description: 'No active tasks pending. Ready to initialize next task or milestone.',
    baseBranch,
    taskBranch,
    worktreePath,
    humanSummary: NOTE_IDLE_SUMMARY + dispositionLine + triageExitLine
  };
}
