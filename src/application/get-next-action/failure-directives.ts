import { DirectiveResult, SubagentInvocationPayload } from './types';
import { StateMachine, VERDICT_CHANGES_REQUESTED, STAGE_IMPLEMENT, STATUS_FAILED, formatGateFailureRemediationPayload, GateResultReport, resolveGateRound, ROLE_PLANNER, STAGE_PLAN, formatPlanAdvanceCommand, NOTE_BLANK_PLAN_DISPATCH_PLANNER, ROLE_TITLE_PLANNER, STAGE_APPROVAL, isPlanContentSubstantive, PLAN_INTEGRITY_MISSING, MSG_PLAN_APPROVED_MISSING, MSG_PLAN_MODIFIED_AFTER_APPROVAL, formatPlanReapprovalRecovery, STAGE_QUALITY_GATE, formatGateTargetContractViolations, MSG_SMOKE_PROTOCOL_NOT_EXECUTABLE, NOTE_WORKTREE_MISSING_REPROVISION } from '../../domain';
import { GateVerification } from '../resolve-gate-verification';
import type { GetNextActionRunner } from './types';
import { lastReviewMetadata } from './review-context';
import { routePayloadFields } from './invocation-route';

/**
 * Builds the review-remediation section for a re-dispatched IMPLEMENT
 * directive (issue #313).
 *
 * `RunReviewUseCase` already persists the reviewer's verdict, the structured
 * `REVIEW_STATUS`/`REVIEW_SUMMARY`/`UNFULFILLED_AC`/`REMEDIATION_GUIDANCE`
 * block (`reviewTokens`) and the round number, but nothing ever read that
 * record when re-dispatching the implementer: the prompt was rebuilt from
 * the plan and the TRIAGE payload only, so the reviewer's remediation was
 * recorded and dropped.
 *
 * The LATEST review entry governs: a later `APPROVED`/`SKIPPED` round yields
 * null, so no earlier round's guidance can leak into a re-dispatch. The
 * `reviewTokens` block is canonical; `selfCorrectionPayload` is the legacy
 * fallback for records written before it existed. The block travels
 * VERBATIM — re-parsing it could drop an item the reviewer considered
 * blocking — under a round-named heading that supplies the context the
 * legacy Markdown lacks.
 */
export function buildReviewRemediation(runner: GetNextActionRunner,
  sm: StateMachine
): { readonly round: number | null; readonly payload: string } | null {
  const metadata = lastReviewMetadata(runner, sm);
  if (!metadata || metadata.reviewVerdict !== VERDICT_CHANGES_REQUESTED) {
    return null;
  }

  const tokens = typeof metadata.reviewTokens === 'string' ? metadata.reviewTokens.trim() : '';
  const selfCorrection =
    typeof metadata.selfCorrectionPayload === 'string'
      ? metadata.selfCorrectionPayload.trim()
      : '';
  const block = tokens || selfCorrection;
  if (!block) {
    return null;
  }

  const round = typeof metadata.reviewRound === 'number' ? metadata.reviewRound : null;
  const heading =
    round === null
      ? `### Review Remediation (${VERDICT_CHANGES_REQUESTED})`
      : `### Review Remediation - Round ${round} (${VERDICT_CHANGES_REQUESTED})`;

  return {
    round,
    payload: `${heading}\nThe AI Review requested changes and returned the pipeline to IMPLEMENT. The rejected implementation is still in the worktree: address every item below before re-running the quality gate.\n\n${block}`
  };
}

/**
 * The gate failure recorded for the CURRENT IMPLEMENT round (issue #337).
 *
 * `run-quality-gate` and `transition IMPLEMENT` stamp the gate verdict on the
 * history entry that OPENS the round they enter, so the newest entry whose
 * stage is `IMPLEMENT` is the record of the gate run this round is repairing:
 * `gateVerdict === STATUS_FAILED` means the diff in the worktree is the one
 * that failed, and the stage's completion condition is therefore NOT met.
 *
 * The scan stops at that entry: a `PASSED` verdict, a review remediation or a
 * fresh approval opens the round with no failed-gate record and yields `null`,
 * so the ordinary met-condition guard applies.
 */
export function lastGateFailure(runner: GetNextActionRunner, sm: StateMachine): Record<string, unknown> | null {
  const history = sm.history;

  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry.stage !== STAGE_IMPLEMENT) {
      continue;
    }
    const verdict = entry.metadata?.gateVerdict;
    return verdict === STATUS_FAILED ? (entry.metadata ?? null) : null;
  }

  return null;
}

/**
 * Builds the gate-failure section for a re-dispatched IMPLEMENT directive
 * (issue #337).
 *
 * A FAILED gate returns the pipeline to IMPLEMENT with its diagnostics
 * recorded (`gateTokens`, `failureSnippet`, `selfCorrectionPayload`). Those
 * fields were never read when re-dispatching the implementer, so the operator
 * got a fresh implementer with no idea what failed. This mirrors
 * `buildReviewRemediation`: the recorded block travels VERBATIM, and a gate
 * filed with the verdict alone still yields a block with no diagnostics.
 */
export function buildGateFailureRemediation(runner: GetNextActionRunner, sm: StateMachine): { readonly payload: string } | null {
  // Only IMPLEMENT is repaired by this channel; the APPROVAL/YOLO directive is
  // unchanged (issue #327).
  if (sm.currentStage !== STAGE_IMPLEMENT) {
    return null;
  }

  const metadata = lastGateFailure(runner, sm);
  // Two recorded signals say "the gate that judged this diff FAILED": the
  // verdict stamped on the entry that opened the round (the dispatched path
  // and `run-quality-gate` both record it), and the consecutive-failure
  // counter the in-process loop maintains. Either one blocks the completion
  // condition — a legacy record without the verdict must not read as done.
  if (!metadata && sm.implementToGateLoops === 0) {
    return null;
  }

  const tokens =
    typeof metadata?.gateTokens === 'string' ? metadata.gateTokens.trim() : '';
  const selfCorrection =
    typeof metadata?.selfCorrectionPayload === 'string'
      ? metadata.selfCorrectionPayload.trim()
      : '';
  const snippet =
    typeof metadata?.failureSnippet === 'string' ? metadata.failureSnippet.trim() : '';
  // The structured block is canonical; the raw failing snippet is appended
  // only when the block does not already contain it, so no failure context
  // the checkpoint recorded is dropped or duplicated.
  const primary = tokens || selfCorrection;
  const parts = [primary];
  if (snippet.length > 0 && !primary.includes(snippet)) {
    parts.push(snippet);
  }
  const diagnostics = parts.filter((part) => part.length > 0).join('\n\n');

  return { payload: formatGateFailureRemediationPayload(diagnostics) };
}

/**
 * The gate evidence filed for THIS round (issue #337).
 *
 * Returns `unverified` when no repository is injected — nothing to read, so
 * the directive keeps its historical dispatch + filing note. A stale block
 * (a previous round's evidence) is `missing`: it cannot certify this round,
 * exactly as `transition REVIEW` rejects it.
 */
export function resolveGateEvidence(runner: GetNextActionRunner,
  issue: number | string | null,
  sm: StateMachine
):
  | { status: 'filed'; report: GateResultReport }
  | { status: 'missing' }
  | { status: 'unverified' } {
  if (!runner.gateReportRepo) {
    return { status: 'unverified' };
  }
  const round = resolveGateRound(sm.history);
  const filed = runner.gateReportRepo.load(issue);
  return filed !== null && filed.gateRound === round
    ? { status: 'filed', report: filed }
    : { status: 'missing' };
}

/**
 * The blank-plan recovery directive (issue #267, AC-A2).
 *
 * The checkpoint stays at its current stage (`nextStage: PLAN` names the
 * intent, but no transition is issued by `next`). The payload is the
 * planner's — the ONE dispatchable route to a real plan.
 */
export function buildBlankPlanPlannerDirective(runner: GetNextActionRunner,
  sm: StateMachine,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  config: any,
  cwd: string,
  planPath: string,
  baseBranch: string
): DirectiveResult {
  const subagent = runner.resolveSubagentUseCase.execute({
    role: ROLE_PLANNER,
    customConfig: config,
    workspaceDir: cwd
  });

  // The trailing command must be reachable FROM THE CURRENT STAGE (issue
  // #267, AC-A1/A4). At IMPLEMENT the way on is `codeloop next` (the
  // implementer directive once the plan is non-blank) — `transition APPROVAL`
  // is rejected from IMPLEMENT. APPROVAL is only the PLAN-stage advance.
  const advanceCommand =
    sm.currentStage === STAGE_PLAN ? formatPlanAdvanceCommand(sm.issue) : 'codeloop next';
  const planLabel = planPath || '(the scaffolded plan)';
  const diagnosis = NOTE_BLANK_PLAN_DISPATCH_PLANNER.replace('{planPath}', planLabel)
    .replace('{issue}', String(sm.issue ?? ''))
    .replace('{command}', `Advance with \`${advanceCommand}\``);

  const prompt = runner.resolveSubagentUseCase.buildPlanningTaskPrompt({
    issueNumber: sm.issue,
    workspaceDir: cwd,
    config,
    planDir: sm.planDir,
    planPath: planPath || undefined,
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

  return {
    currentStage: sm.currentStage,
    nextStage: STAGE_PLAN,
    actionType: 'subagent',
    role: ROLE_PLANNER,
    title: 'Invoke Planning Architect Subagent',
    description: diagnosis,
    baseBranch,
    taskBranch: sm.worktree?.branch || null,
    worktreePath: sm.worktree?.worktreePath || null,
    invocationPayload,
    humanSummary: `The plan at '${planLabel}' is blank. Invoke ${ROLE_TITLE_PLANNER} with Model '${subagent.model}' to write it (or supply a plan with \`codeloop implement --plan-path <file>\`), then run \`codeloop next\` again.`,
    planBlank: true
  };
}

/**
 * Appends the blank-plan diagnosis + recovery to the APPROVAL gate
 * (issue #267). Returns an empty string when the plan is real.
 */
export function buildBlankPlanDiagnosis(runner: GetNextActionRunner,
  sm: StateMachine,
  cwd: string,
  activeIssue: number | string | null
): string {
  if (!runner.planGenerator) {
    return '';
  }
  try {
    const resolved = runner.planGenerator.resolvePlanFile({
      projectRoot: cwd,
      issue: activeIssue,
      planPath: sm.planPath ?? undefined,
      planDir: sm.planDir,
      stage: STAGE_APPROVAL
    });
    if (!resolved) {
      return '';
    }
    const content = runner.planGenerator.readPlanDocument(resolved.planPath);
    if (isPlanContentSubstantive(content)) {
      return '';
    }
    return `⚠ The plan at '${resolved.planPath}' is still the blank scaffold. Write the plan (or run \`codeloop plan --issue ${activeIssue ?? '<n>'}\`) before approving.`;
  } catch {
    return '';
  }
}

/**
 * A plan whose digest no longer matches the approved digest (or whose
 * approved file is gone) blocks dispatch: the gate cannot certify an
 * artifact it was not handed (issue #298).
 *
 * Issue #327 (Defect 2): the blocker prescribes RE-PLANNING, so it names the
 * legal sequence — including the fresh-approval hop that re-records the plan
 * digest — and `nextStage` names that recovery (PLAN), not an advance the run
 * cannot make.
 */
export function buildPlanIntegrityGateFailure(runner: GetNextActionRunner,
  verification: GateVerification,
  baseBranch: string,
  taskBranch: string | null,
  worktreePath: string | null,
  issue: number | string | null,
  planDir: string | null
): DirectiveResult {
  const integrity = verification.integrity;
  const template =
    integrity.status === PLAN_INTEGRITY_MISSING
      ? MSG_PLAN_APPROVED_MISSING
      : MSG_PLAN_MODIFIED_AFTER_APPROVAL;
  const detail = template
    .replace('{path}', integrity.planPath ?? '(unknown plan path)')
    .replace('{expected}', integrity.expectedDigest ?? '(none)')
    .replace('{actual}', integrity.actualDigest ?? '(unreadable)');
  const inspected = integrity.planPath ?? '(unknown plan path)';
  const recovery = formatPlanReapprovalRecovery(issue, planDir);

  return {
    currentStage: STAGE_QUALITY_GATE,
    nextStage: STAGE_PLAN,
    actionType: 'human_gate',
    title: 'Plan Integrity Gate',
    description: `Quality Gate: FAILED — ${detail} The gate was not dispatched and the plan was not edited.`,
    baseBranch,
    taskBranch,
    worktreePath,
    humanSummary: `The approved plan is no longer the plan on disk (${integrity.status}); inspected \`${inspected}\`. To fix it, ${recovery}. The gate was not dispatched.`
  };
}

/**
 * A gate target the gate cannot execute as approved: a committed-tree
 * assertion (#348), an entry the parser refused (#369, was #372), or a
 * workflow change the composed list cannot lint (#369, was #368).
 *
 * A legacy checkpoint approved by an older build is refused here instead of
 * being dispatched to a gate that must fail. The pinned title is unchanged.
 */
export function buildGateTargetContractFailure(runner: GetNextActionRunner,
  verification: GateVerification,
  baseBranch: string,
  taskBranch: string | null,
  worktreePath: string | null,
  issue: number | string | null,
  planDir: string | null
): DirectiveResult {
  const detail = formatGateTargetContractViolations(verification.targetFindings);

  return {
    currentStage: STAGE_QUALITY_GATE,
    nextStage: STAGE_PLAN,
    actionType: 'human_gate',
    title: 'Quality Gate Targets Cannot Pass',
    description: `Quality Gate: FAILED — ${detail}`,
    baseBranch,
    taskBranch,
    worktreePath,
    humanSummary: `The approved plan's Quality Gate Targets cannot be executed as approved: ${detail} Inspected \`${verification.planPath ?? '(unknown plan path)'}\`. Gate commands run in the task worktree against the UNCOMMITTED change, before the commit gate, with no synthetic commit. To fix it, ${formatPlanReapprovalRecovery(issue, planDir)}. The gate was not dispatched and no command ran.`
  };
}

/**
 * A smoke protocol the gate cannot execute as written blocks dispatch
 * (issue #298). The certifier never amends the artifact it certifies.
 *
 * Issue #327 (Defect 2): the blocker prescribes fixing the plan and
 * re-approving it, so it must name a sequence the state machine allows
 * (`QUALITY_GATE -> PLAN` was widened for exactly this) and point
 * `nextStage` at that recovery.
 */
export function buildSmokeProtocolGateFailure(runner: GetNextActionRunner,
  verification: GateVerification,
  baseBranch: string,
  taskBranch: string | null,
  worktreePath: string | null,
  issue: number | string | null,
  planDir: string | null
): DirectiveResult {
  const detail = verification.smoke.findings
    .map((finding) =>
      MSG_SMOKE_PROTOCOL_NOT_EXECUTABLE
        .replace('{check}', finding.label || `Check ${finding.checkIndex}`)
        .replace('{line}', String(finding.line))
        .replace('{rule}', finding.rule)
        .replace('{excerpt}', finding.excerpt)
    )
    .join(' ');

  return {
    currentStage: STAGE_QUALITY_GATE,
    nextStage: STAGE_PLAN,
    actionType: 'human_gate',
    title: 'Manual Smoke Test Protocol Not Executable',
    description: `Quality Gate: FAILED — ${detail}`,
    baseBranch,
    taskBranch,
    worktreePath,
    humanSummary: `The approved plan's Manual Smoke Test Protocol cannot be executed as written (${verification.smoke.findings.length} finding(s)); inspected \`${verification.planPath ?? '(unknown plan path)'}\`. To fix it, ${formatPlanReapprovalRecovery(issue, planDir)}. The gate was not dispatched and the plan was not edited.`
  };
}

/**
 * "The worktree is gone — re-provision it" (issue #287 B / #266 D5).
 *
 * `codeloop implement` is the ONE command that re-provisions: at IMPLEMENT it
 * resumes and creates the worktree when `sm.worktree` is null
 * (`start-implementation.ts`); at APPROVAL (YOLO) it transitions and
 * provisions on the way. `next` never mutates the checkpoint to do runner.
 *
 * `nextStage` never advances: dispatching IMPLEMENT without a worktree would
 * violate the Zero Direct Root Mutation invariant the assertion used to raise.
 */
export function buildMissingWorktreeDirective(runner: GetNextActionRunner,
  sm: StateMachine,
  baseBranch: string
): DirectiveResult {
  const command = sm.issue ? `codeloop implement --issue ${sm.issue}` : 'codeloop implement';
  return {
    currentStage: sm.currentStage,
    nextStage: sm.currentStage,
    actionType: 'human_gate',
    title: 'Worktree Required',
    description: NOTE_WORKTREE_MISSING_REPROVISION.replace('{command}', command),
    baseBranch,
    taskBranch: null,
    worktreePath: null,
    humanSummary: `No isolated worktree is recorded for this checkpoint. Run \`${command}\`, then run \`codeloop next\` again.`
  };
}
