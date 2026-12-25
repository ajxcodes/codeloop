import { ImplementationTaskPromptParams } from '../types';
import { formatImplementerSmokeSection } from '../prompt-helpers';
import { formatToolProse, TOOL_CAPABILITY_EDIT, TOOL_CAPABILITY_WRITE, TOOL_CAPABILITY_SHELL, NOTE_WORKTREE_GUARD_ESCAPE_HATCH, IssueNumber, TOOL_CAPABILITY_READ, PLAN_DEFAULT_SPECIFICATION_TITLE, SmokeProtocol, DiagnosticSnippet, SECTION_SELF_CORRECTION_TITLE, PLAN_DEVIATION_MARKER, PLAN_DEVIATION_EXAMPLE, formatPlanDeviationChannelNote, ANTI_INCEPTION_GUARDRAIL, formatCleanRoomPolicySection } from '../../../domain';
import { formatIssueForPrompt } from '../../../ports';
import type { PromptBuilderDeps } from '../deps';
import { vocabularyFor } from '../deps';

export function buildImplementationTaskPrompt(deps: PromptBuilderDeps, params: ImplementationTaskPromptParams): string {
  const vocabulary = vocabularyFor(params.config);
  let prompt = `# Task: Implementation Execution\n\n`;
  prompt += `You are executing the **IMPLEMENT** phase of the CodeLoop pair-programming lifecycle.\n`;
  prompt += `Your goal is to surgically implement the changes specified in the approved plan, run verification tests, and ensure all quality criteria are met.\n\n`;

  prompt += `### Operating Constraints:\n`;
  prompt += `1. **Plan Fidelity**: Adhere strictly to the approved specification. Do not perform unauthorized refactorings, style drifts, or introduce unrequested dependencies.\n`;
  prompt += `2. **Surgical Modifications**: Use ${formatToolProse([TOOL_CAPABILITY_EDIT], { vocabulary })} for targeted edits on existing files. Use ${formatToolProse([TOOL_CAPABILITY_WRITE], { vocabulary })} only for new files.\n`;
  prompt += `3. **Empirical Verification**: Run the automated test suite and verification commands via ${formatToolProse([TOOL_CAPABILITY_SHELL], { vocabulary })} to validate all code edits before completing.\n`;
  prompt += `4. **No Commits**: Do NOT commit your changes. Leave them staged or unstaged in the worktree. The orchestrator's commit gate handles committing.\n\n`;

  if (params.workspaceDir) {
    prompt += `### Execution Workspace / Worktree:\n**Working Directory**: \`${params.workspaceDir}\`\n\n`;
    prompt += `Run every command from this directory. ${NOTE_WORKTREE_GUARD_ESCAPE_HATCH}\n\n`;
  }

  const effectiveIssue =
    params.issueNumber ??
    IssueNumber.inferFromPath(params.workspaceDir) ??
    IssueNumber.inferFromPath(process.cwd());

  if (effectiveIssue) {
    if (params.issueTitle || params.issueBody) {
      prompt += `### Issue Context (#${effectiveIssue}):\n`;
      if (params.issueTitle) {
        prompt += `**Title**: ${params.issueTitle}\n`;
      }
      if (params.issueBody) {
        prompt += `**Description**:\n${params.issueBody.trim()}\n\n`;
      } else {
        prompt += `\n`;
      }
    } else {
      let fetchedFormatted = '';
      if (deps.githubGateway) {
        const issueVo = parseInt(String(effectiveIssue), 10);
        if (!isNaN(issueVo)) {
          const workspaceDir = params.workspaceDir || process.cwd();
          const currentRepo = deps.githubGateway.getCurrentRepo(workspaceDir);
          const resolvedRepo = typeof currentRepo === 'string' ? currentRepo : undefined;
          const repo = params.repo || resolvedRepo;
          const fetched = deps.githubGateway.fetchIssue(issueVo, {
            repo,
            cwd: workspaceDir
          });
          if (fetched && !(fetched instanceof Promise)) {
            fetchedFormatted = formatIssueForPrompt(fetched);
          }
        }
      }
      if (fetchedFormatted) {
        prompt += `${fetchedFormatted}\n\n`;
      } else {
        prompt += `### Issue Context (#${effectiveIssue}):\n\n`;
      }
    }
  }

  if (params.userInstructions) {
    prompt += `### Developer Directives:\n${params.userInstructions.trim()}\n\n`;
  }

  if (params.planPath) {
    const planFileName = params.planPath.replace(/^.*[\\/]/, '');
    prompt += `### Approved Technical Plan (${planFileName}):\n`;
    prompt += `The approved technical plan is located at \`${params.planPath}\`.\n`;
    prompt += `You MUST read this file using ${formatToolProse([TOOL_CAPABILITY_READ], { vocabulary })} to understand the acceptance criteria and implementation checklist before proceeding.\n`;
    prompt += `Do not edit the approved plan; its digest is verified by the gate. Record progress in the CodeLoop Summary, never in the plan.\n\n`;
  } else if (params.planContent && params.planContent.trim()) {
    prompt += `### Approved Technical Plan (${PLAN_DEFAULT_SPECIFICATION_TITLE}):\n\n`;
    prompt += `${params.planContent.trim()}\n\n`;
  }

  // Issue #388 (was #386): the protocol the gate will execute must reach the
  // implementer, or the implementer must be told the gate owns it.
  const smokeProtocol =
    params.smokeProtocol ?? SmokeProtocol.fromPlan(params.planContent ?? '');
  prompt += formatImplementerSmokeSection(smokeProtocol);

  if (params.selfCorrectionPayload && params.selfCorrectionPayload.trim()) {
    prompt += `${params.selfCorrectionPayload.trim()}\n\n`;
  } else if (params.failureDiagnostics) {
    const diagStr =
      params.failureDiagnostics instanceof DiagnosticSnippet
        ? params.failureDiagnostics.formatForPrompt()
        : typeof params.failureDiagnostics === 'string'
        ? params.failureDiagnostics.trim()
        : '';
    if (diagStr) {
      prompt += `${SECTION_SELF_CORRECTION_TITLE}\n`;
      prompt += `The previous Quality Gate verification failed. Address these errors before proceeding:\n\n`;
      prompt += `${diagStr}\n\n`;
    }
  }

  if (params.critiqueFailureSnippet && params.critiqueFailureSnippet.trim()) {
    prompt += `### Automated Critique Diagnostics (Violations to Remediate):\n`;
    prompt += `The previous review detected standards or architectural violations:\n\`\`\`\n${params.critiqueFailureSnippet.trim()}\n\`\`\`\n\n`;
  }

  if (params.prReviewComments) {
    const formattedComments = Array.isArray(params.prReviewComments)
      ? params.prReviewComments.map((c: string) => `- ${c}`).join('\n')
      : String(params.prReviewComments).trim();
    if (formattedComments) {
      prompt += `### Pull Request Review Comments to Address:\n${formattedComments}\n\n`;
    }
  }

  prompt += `### Definition of Done:\n`;
  prompt += `1. All tasks in the plan checklist are implemented.\n`;
  prompt += `2. All tests pass with 100% pass rate.\n`;
  prompt += `3. No linting or TypeScript compilation errors remain.\n`;
  prompt += `4. The plan's literal assertions are satisfied exactly as written — every row of its IK/decision table and every frozen smoke check. A unit test that disagrees with a frozen assertion is a defect in the test, not a licence to change the assertion; do not restate a literal with different punctuation.\n`;
  // Issue #432 (AC1): the ONE finding the implementer used to drop was "the
  // plan is wrong here". It is now a machine-readable block, filed by the
  // orchestrator, so the gate and the reviewer can see it.
  prompt += `5. **Plan deviations go through the channel, never a silent edit.** If an approved literal cannot be satisfied as written, STOP and emit one \`${PLAN_DEVIATION_MARKER}\` block per changed literal in this exact shape:\n`;
  prompt += '```\n' + PLAN_DEVIATION_EXAMPLE + '\n```\n';
  prompt += `   The four required keys are "planSection", "planLiteral", "implementedAssertion" and "reason"; "files" is optional. Never change a literal silently and never edit the plan — a test that disagrees with a frozen assertion is a defect in the test until the deviation is acknowledged.\n`;
  prompt += `   ${formatPlanDeviationChannelNote(effectiveIssue)}\n\n`;

  if (params.cleanRoom) {
    prompt += `${formatCleanRoomPolicySection(params.cleanRoom)}\n\n`;
  }

  prompt += `${ANTI_INCEPTION_GUARDRAIL}\n`;

  return prompt.trim();
}
