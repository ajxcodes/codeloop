import { DirectiveResult, SubagentInvocationPayload } from './types';
import { StateMachine, isRootWorkspace, assertNotRootWorkspace, isPlanContentSubstantive, formatImplementAdvanceCommand, NOTE_IMPLEMENT_ADVANCE_CONDITION, STAGE_IMPLEMENT, STAGE_QUALITY_GATE, NOTE_IMPLEMENT_PRESENT, ROLE_IMPLEMENTER, SmokeProtocol, ROLE_TITLE_IMPLEMENTER, formatPlanDeviationChannelNote, NOTE_IMPLEMENT_PRESENT_REMEDIATION_PENDING, NOTE_IMPLEMENT_GATE_FAILED, NOTE_IMPLEMENT_ABSENT, NOTE_IMPLEMENT_UNVERIFIED, NOTE_IMPLEMENT_DISPATCH_ORDINAL } from '../../domain';
import type { GetNextActionRunner } from './types';
import { persistDispatchCounter } from './discovery-context';
import { formatDispatchOrdinal } from './review-context';
import { buildReviewRemediation } from './failure-directives';
import { probeImplementation } from './discovery-context';
import { buildGateFailureRemediation } from './failure-directives';
import { buildBlankPlanPlannerDirective } from './failure-directives';
import { buildMissingWorktreeDirective } from './failure-directives';
import { routePayloadFields } from './invocation-route';

export async function buildImplementAction(runner: GetNextActionRunner,
  sm: StateMachine,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  config: any,
  cwd: string,
  writesEnabled: boolean,
  wouldWrite: string[],
  leaseRecoveryPayload?: string | null
): Promise<DirectiveResult> {
  const activeIssue = sm.issue;
  const worktreePath = sm.worktree?.worktreePath || null;
  const baseBranch = sm.baseBranch || 'main';

  // A NON-NULL descriptor that resolves to the root is a genuine violation
  // (#247) regardless of the plan's content: the ONE domain predicate decides
  // it BEFORE any directive is built. A MISSING descriptor is different —
  // that check stays after the blank-plan branch, so an operator whose
  // worktree was removed can still fix the plan (issue #267).
  if (worktreePath && isRootWorkspace(worktreePath, cwd)) {
    assertNotRootWorkspace(worktreePath, cwd, 'worktreePath');
  }

  // Issue #267: resolve the plan BEFORE the missing-worktree guard. A blank
  // plan can be fixed by the planner even when the worktree was removed, and
  // the directive must name the reachable recovery instead of the implementer.
  let planContent = '';
  let planPath = '';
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
        // Non-fatal
      }
    }
  }

  if (runner.planGenerator && !isPlanContentSubstantive(planContent)) {
    return buildBlankPlanPlannerDirective(runner, sm, config, cwd, planPath, baseBranch);
  }

  // Issue #266 (absorbs #287 B): a NULL descriptor is not a root-mutation
  // attempt — the worktree was removed (`codeloop worktree remove` during
  // IMPLEMENT, for example). Return an actionable directive instead of
  // asserting.
  if (!worktreePath) {
    return buildMissingWorktreeDirective(runner, sm, baseBranch);
  }

  const taskBranch = sm.worktree?.branch || null;

  const remediation = buildReviewRemediation(runner, sm);
  const gateFailure = buildGateFailureRemediation(runner, sm);

  // Issue #337: hoisted above the probe so the met return and the dispatch
  // path name the SAME advancing command and condition.
  const advanceCommand = formatImplementAdvanceCommand(activeIssue);
  const condition = NOTE_IMPLEMENT_ADVANCE_CONDITION;

  // Issue #327 (Defect 4): at IMPLEMENT the completion condition is a FACT,
  // not a static sentence. The existing #259 probe decides it — the SAME one
  // the gate and the YOLO path use — and it now runs BEFORE the payload so a
  // met condition can return without building one (issue #337).
  let implementationPresent: boolean | null = null;
  let probeReadable = false;
  if (sm.currentStage === STAGE_IMPLEMENT) {
    const probe = await probeImplementation(runner,
      worktreePath,
      sm.worktree?.baseBranch || sm.baseBranch || baseBranch
    );
    const readable = probe !== null && probe.probeError === null;
    probeReadable = readable;
    implementationPresent = !readable
      ? null
      : probe.hasChanges
        ? true
        : probe.measurementError === null
          ? false
          : null;
  }

  // Issue #337: a present diff with NO outstanding review remediation and NO
  // recorded gate failure is the IMPLEMENT completion condition — the stage
  // is done, so there is nothing to dispatch. This return sits ABOVE the
  // payload and the counter: a met read writes nothing at all.
  //
  // The `remediation === null` conjunct is load-bearing: after
  // `CHANGES_REQUESTED` the rejected diff is ALREADY in the worktree, so a
  // bare `implementationPresent === true` would make #313's remediation flow
  // unreachable through `next`.
  //
  // The `gateFailure === null` conjunct is load-bearing for the same reason:
  // a FAILED gate returns to IMPLEMENT with the failing diff still in the
  // tree, so treating that diff as complete would re-advance into the same
  // failing gate and never dispatch the fresh implementer the gate-failure
  // loop promises.
  if (
    sm.currentStage === STAGE_IMPLEMENT &&
    implementationPresent === true &&
    remediation === null &&
    gateFailure === null
  ) {
    return {
      currentStage: STAGE_IMPLEMENT,
      nextStage: STAGE_QUALITY_GATE,
      actionType: 'advance',
      title: 'Implementation Present — Advance to QUALITY_GATE',
      description: `${NOTE_IMPLEMENT_PRESENT} ${condition} Advance with \`${advanceCommand}\`.`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `Implementation present in ${worktreePath}; do not re-dispatch the implementer. ${condition} Advance with \`${advanceCommand}\`.`,
      implementationPresent: true,
      implementationDispatchCount: sm.implementationDispatchCount,
      planBlank: false
    };
  }

  const subagent = runner.resolveSubagentUseCase.execute({
    role: ROLE_IMPLEMENTER,
    customConfig: config,
    workspaceDir: cwd
  });

  // Issue #313 / #337: the reviewer's remediation AND the gate's recorded
  // failures must reach the implementer. Both ride the EXISTING self-correction
  // channel — the same one `codeloop implement` already hydrates from the last
  // history entry.
  const selfCorrectionBlocks = [
    leaseRecoveryPayload,
    remediation?.payload,
    gateFailure?.payload
  ].filter(
    (block): block is string => typeof block === 'string' && block.length > 0
  );

  const prompt = runner.resolveSubagentUseCase.buildImplementationTaskPrompt({
    planContent,
    planPath: planPath || undefined,
    smokeProtocol: planContent ? SmokeProtocol.fromPlan(planContent) : undefined,
    issueNumber: activeIssue,
    workspaceDir: worktreePath || cwd,
    config,
    prReviewComments: sm.triagePayload,
    selfCorrectionPayload:
      selfCorrectionBlocks.length > 0 ? selfCorrectionBlocks.join('\n\n') : null,
    cleanRoom: sm.cleanRoom
  });

  const invocationPayload: SubagentInvocationPayload = {
    Subagents: [
      {
        TypeName: 'self',
        Role: ROLE_TITLE_IMPLEMENTER,
        Model: subagent.model,
        Workspace: 'inherit',
        Prompt: `Execute code modifications strictly inside isolated worktree directory:\nCwd: ${worktreePath || cwd}\nBranch: ${taskBranch || '(auto)'}\n\n${prompt}`,
        ...routePayloadFields(subagent)
      }
    ]
  };

  const nextStage = sm.currentStage === STAGE_IMPLEMENT ? STAGE_QUALITY_GATE : STAGE_IMPLEMENT;

  // The counter is recorded only when the tree was READABLE and the read is
  // not a paused one: a stale descriptor or a non-git directory is a
  // diagnostic, never a dispatch (#282).
  if (sm.currentStage === STAGE_IMPLEMENT && probeReadable && sm.pausedAtGate === null) {
    sm.recordImplementationDispatch();
    // Issue #525 (#490): stamp the round with the subagent that actually ran.
    sm.recordStageDispatch(STAGE_IMPLEMENT, {
      role: subagent.name,
      model: subagent.model
    });
    await persistDispatchCounter(runner, sm, 'implementation', writesEnabled, wouldWrite);
  }

  const remediationClause = remediation
    ? ` Includes AI review remediation${remediation.round === null ? '' : ` from round ${remediation.round}`}.`
    : '';
  const gateFailureClause = gateFailure
    ? ' Includes the quality gate failure diagnostics recorded for this round.'
    : '';

  if (sm.currentStage !== STAGE_IMPLEMENT) {
    // YOLO / APPROVAL: the advancing command is `codeloop implement`, not
    // `transition QUALITY_GATE`, so this directive's operator text is
    // UNCHANGED (issue #327).
    return {
      currentStage: sm.currentStage,
      nextStage,
      actionType: 'subagent',
      role: ROLE_IMPLEMENTER,
      title: 'Invoke Code Implementer Subagent',
      description: remediation
        ? `Execute surgical code modifications adhering strictly to approved plan in dedicated worktree. Includes AI review remediation${remediation.round === null ? '' : ` from round ${remediation.round}`}.`
        : 'Execute surgical code modifications adhering strictly to approved plan in dedicated worktree.',
      baseBranch,
      taskBranch,
      worktreePath,
      invocationPayload,
      humanSummary: `Invoke ${ROLE_TITLE_IMPLEMENTER} with Model '${subagent.model}' targeting worktree ${worktreePath || '.worktrees/' + activeIssue}. ${formatPlanDeviationChannelNote(activeIssue)}`,
      ...(remediation ? { reviewRemediationRound: remediation.round } : {}),
      planBlank: false
    };
  }

  // Issue #337: the recorded states, because "present with pending
  // remediation" and "present after a FAILED gate" are dispatches and must
  // never print "do not re-dispatch". A pending review remediation governs
  // the sentence when both channels are recorded: it is the NEWEST round.
  const stateSentence =
    implementationPresent === true
      ? remediation
        ? NOTE_IMPLEMENT_PRESENT_REMEDIATION_PENDING
        : gateFailure
          ? NOTE_IMPLEMENT_GATE_FAILED
          : NOTE_IMPLEMENT_PRESENT
      : gateFailure
        ? NOTE_IMPLEMENT_GATE_FAILED
        : implementationPresent === false
          ? NOTE_IMPLEMENT_ABSENT
          : NOTE_IMPLEMENT_UNVERIFIED;
  // Only a MEASURED non-empty tree with no pending remediation and no failed
  // gate ends the stage; every other state keeps a qualifier that is honest
  // about it.
  const advanceSentence = gateFailure && !remediation
    ? `Advance with \`${advanceCommand}\` once the gate's failures are fixed.`
    : implementationPresent === true
      ? remediation
        ? `Advance with \`${advanceCommand}\` once the remediation is applied.`
        : `Advance with \`${advanceCommand}\`.`
      : `Advance with \`${advanceCommand}\` once the diff exists.`;

  return {
    currentStage: sm.currentStage,
    nextStage,
    actionType: 'subagent',
    role: ROLE_IMPLEMENTER,
    title: 'Invoke Code Implementer Subagent',
    description: `${stateSentence} ${condition} ${advanceSentence}${remediationClause}${gateFailureClause}`,
    baseBranch,
    taskBranch,
    worktreePath,
    invocationPayload,
    humanSummary: `Invoke ${ROLE_TITLE_IMPLEMENTER} with Model '${subagent.model}' targeting worktree ${worktreePath || '.worktrees/' + activeIssue}. ${formatDispatchOrdinal(runner, NOTE_IMPLEMENT_DISPATCH_ORDINAL, sm.implementationDispatchCount)} ${stateSentence} ${condition} ${advanceSentence}`,
    implementationPresent,
    implementationDispatchCount: sm.implementationDispatchCount,
    ...(remediation ? { reviewRemediationRound: remediation.round } : {}),
    planBlank: false
  };
}
