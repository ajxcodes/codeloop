/**
 * codeloop - INTERVIEW next directive (issue #610)
 *
 * Returns a human_gate until spec.md is answered (all five categories plus at
 * least one criterion), then an advance directive to PLAN.
 */

import {
  STAGE_INTERVIEW,
  STAGE_PLAN,
  INTERVIEW_CATEGORIES,
  INTERVIEW_CATEGORY_LABELS,
  isInterviewSpecAnswered,
  type InterviewCategory
} from '../../domain';
import type {
  DirectiveResult,
  GetNextActionRunner,
  StageDirectiveContext
} from './types';

function resolveSpecContent(
  runner: GetNextActionRunner,
  ctx: StageDirectiveContext
): string | null {
  const generator = runner.planGenerator;
  if (!generator || typeof generator.resolveSpecPath !== 'function') return null;
  try {
    const resolved = generator.resolveSpecPath({
      projectRoot: ctx.cwd,
      issue: ctx.sm.issue ?? ctx.activeIssue,
      planPath: ctx.sm.planPath,
      planDir: ctx.sm.planDir
    });
    if (!resolved) return null;
    return generator.readPlanDocument(resolved.path);
  } catch {
    return null;
  }
}

function issueArg(issue: number | null | undefined): string {
  return issue !== null && issue !== undefined ? ` --issue ${issue}` : '';
}

export function buildInterviewDirective(
  runner: GetNextActionRunner,
  ctx: StageDirectiveContext
): DirectiveResult {
  const { sm, activeIssue, baseBranch, taskBranch, worktreePath } = ctx;
  const issue = sm.issue ?? activeIssue;
  const specContent = resolveSpecContent(runner, ctx);
  const answered = specContent !== null && isInterviewSpecAnswered(specContent);

  if (answered) {
    const advanceCommand = `codeloop transition ${STAGE_PLAN}${issueArg(issue)}`;
    return {
      currentStage: STAGE_INTERVIEW,
      nextStage: STAGE_PLAN,
      actionType: 'advance',
      title: 'Interview Complete — Advance to PLAN',
      description: `The INTERVIEW spec is answered. Advance with \`${advanceCommand}\`.`,
      humanSummary: `The INTERVIEW spec is answered. Advance with \`${advanceCommand}\`.`,
      baseBranch,
      taskBranch,
      worktreePath
    };
  }

  const questions = (INTERVIEW_CATEGORIES as readonly InterviewCategory[])
    .map((category, index) => `${index + 1}. ${INTERVIEW_CATEGORY_LABELS[category]} (${category})`)
    .join('\n');
  const answerCommand = `codeloop interview${issueArg(issue)} --answers-file <path>`;
  const description =
    `Answer the INTERVIEW spec questions before PLAN:\n${questions}\n` +
    `Record answers with \`${answerCommand}\` (or pipe JSON with \`--answers-stdin\`). ` +
    `To bypass the interview explicitly run \`codeloop plan --skip-interview\`.`;
  const humanSummary =
    `INTERVIEW is waiting for the five spec questions to be answered with \`${answerCommand}\`. ` +
    `Bypass with \`--skip-interview\`.`;
  return {
    currentStage: STAGE_INTERVIEW,
    nextStage: STAGE_PLAN,
    actionType: 'human_gate',
    title: 'Interview Required — Sharpen the Spec',
    description,
    humanSummary,
    baseBranch,
    taskBranch,
    worktreePath
  };
}
