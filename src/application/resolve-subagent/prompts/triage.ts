import { TriageTaskPromptParams } from '../types';
import { IssueNumber, formatTriageRoutingCommand, formatTriageProposeCommand, formatToolProse, TOOL_CAPABILITY_SHELL, formatTriageActionList, formatTriageActionSideEffects, ANTI_INCEPTION_GUARDRAIL } from '../../../domain';
import type { CodeLoopConfig } from '../../../ports';
import type { PromptBuilderDeps } from '../deps';
import { vocabularyFor } from '../deps';
import { resolveEffectiveTriageApproval } from '../../triage-policy';

export function buildTriageTaskPrompt(deps: PromptBuilderDeps, params: TriageTaskPromptParams = {}): string {
  const vocabulary = vocabularyFor(params.config);
  const effectiveIssue =
    params.issueNumber ??
    IssueNumber.inferFromPath(params.workspaceDir) ??
    IssueNumber.inferFromPath(process.cwd());

  const requireApproval =
    params.requireApproval ?? params.config?.triage?.requireApproval;
  const requiresHumanApproval =
    params.mode === undefined && requireApproval === undefined
      ? true
      : resolveEffectiveTriageApproval({
          config:
            requireApproval !== undefined
              ? ({
                  ...params.config,
                  triage: { ...params.config?.triage, requireApproval }
                } as CodeLoopConfig)
              : params.config,
          mode: params.mode,
          hasOperatorNotes: params.hasOperatorNoteEvidence === true
        }).requiresHumanApproval;

  let prompt = `# Task: Triage PR Review Comments\n\n`;
  prompt += `You are executing the **TRIAGE** phase of the CodeLoop pair-programming lifecycle.\n`;

  if (effectiveIssue) {
    prompt += `### Active Issue: #${effectiveIssue}\n\n`;
  }

  if (params.triagePayload && params.triagePayload.trim()) {
    prompt += `### Review Comments and Operator Notes to Triage:\n${params.triagePayload.trim()}\n\n`;
  }

  if (requiresHumanApproval) {
    prompt += `Your goal is to inspect PR review comments and operator notes and PROPOSE a triage disposition; a human or root operator approves it.\n\n`;
    prompt += `You are the Triage Subagent. Judge the evidence and record your proposal by executing:\n`;
    prompt += `    ${formatTriageProposeCommand({ issue: effectiveIssue })}\n`;
    prompt += `Run that command with ${formatToolProse([TOOL_CAPABILITY_SHELL], { vocabulary })}.\n`;
    prompt += `Proposing requires the checkpoint to be at TRIAGE and never transitions the checkpoint or records a disposition.\n`;
    prompt += `Where \`<action>\` is one of: ${formatTriageActionList()}.\n`;
    prompt += `Side effects: ${formatTriageActionSideEffects()}.\n`;
    prompt += `A human or root operator approves with \`codeloop triage approve\` — you never run approve yourself, and you must NOT run direct routing actions while approval is required.\n`;
    prompt += `You decide whether each operator note (\`note:\` evidence) is actionable. A non-actionable note disposes as \`dismiss\` with its reason via \`--notes "<reason>"\` (or \`-m\` with notes); note-only dismiss posts nothing to GitHub and covers the note key. \`dismiss\` always requires non-empty notes.\n`;
    prompt += `Do NOT spawn another subagent to do this.\n\n`;
  } else {
    prompt += `Your goal is to categorize review comments and operator notes and route the pipeline (approval is not required for this policy).\n\n`;
    prompt += `You are the Triage Subagent. Directly inspect the evidence and route the pipeline by executing:\n`;
    prompt += `    ${formatTriageRoutingCommand({ issue: effectiveIssue })}\n`;
    prompt += `Run that command with ${formatToolProse([TOOL_CAPABILITY_SHELL], { vocabulary })}.\n`;
    prompt += `Where \`<action>\` is one of: ${formatTriageActionList()}.\n`;
    prompt += `Side effects: ${formatTriageActionSideEffects()}.\n`;
    prompt += `This direct route atomically proposes, approves and applies in one step, recording approvedBy (yolo/config) plus an ASSUMED note.\n`;
    prompt += `A routing action requires the checkpoint to be at the TRIAGE gate. Do NOT spawn another subagent to do this.\n\n`;
  }

  prompt += `${ANTI_INCEPTION_GUARDRAIL}\n`;
  return prompt.trim();
}
