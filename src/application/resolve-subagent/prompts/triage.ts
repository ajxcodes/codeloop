import { TriageTaskPromptParams } from '../types';
import { IssueNumber, formatTriageRoutingCommand, formatToolProse, TOOL_CAPABILITY_SHELL, formatTriageActionList, formatTriageActionSideEffects, ANTI_INCEPTION_GUARDRAIL } from '../../../domain';
import type { PromptBuilderDeps } from '../deps';
import { vocabularyFor } from '../deps';

export function buildTriageTaskPrompt(deps: PromptBuilderDeps, params: TriageTaskPromptParams = {}): string {
  const vocabulary = vocabularyFor(params.config);
  let prompt = `# Task: Triage PR Review Comments\n\n`;
  prompt += `You are executing the **TRIAGE** phase of the CodeLoop pair-programming lifecycle.\n`;
  prompt += `Your goal is to categorize review comments and route the pipeline to the appropriate next stage.\n\n`;

  const effectiveIssue =
    params.issueNumber ??
    IssueNumber.inferFromPath(params.workspaceDir) ??
    IssueNumber.inferFromPath(process.cwd());

  if (effectiveIssue) {
    prompt += `### Active Issue: #${effectiveIssue}\n\n`;
  }

  if (params.triagePayload && params.triagePayload.trim()) {
    prompt += `### Review Comments to Triage:\n${params.triagePayload.trim()}\n\n`;
  }

  prompt += `You are the Triage Subagent. Directly inspect the comments and route the pipeline by executing:\n`;
  prompt += `    ${formatTriageRoutingCommand({ issue: effectiveIssue })}\n`;
  prompt += `Run that command with ${formatToolProse([TOOL_CAPABILITY_SHELL], { vocabulary })}.\n`;
  prompt += `Where \`<action>\` is one of: ${formatTriageActionList()}.\n`;
  prompt += `Side effects: ${formatTriageActionSideEffects()}.\n`;
  prompt += `A routing action requires the checkpoint to be at the TRIAGE gate; \`codeloop next\` is the entry path. Do NOT spawn another subagent to do this.\n\n`;
  prompt += `${ANTI_INCEPTION_GUARDRAIL}\n`;

  return prompt.trim();
}
