import { PlanningTaskPromptParams } from '../types';
import { IssueNumber, formatToolProse, TOOL_CAPABILITY_READ, TOOL_CAPABILITY_SEARCH, TOOL_CAPABILITY_LIST, TOOL_CAPABILITY_WRITE, TOOL_CAPABILITY_EDIT, formatDiscoveryExecutionContract, formatDiscoveryFallbackContract, DISCOVERY_REPRODUCTION_HEADING, DISCOVERY_REPRODUCTION_KEY, formatDiscoveryReportContract, ANTI_INCEPTION_GUARDRAIL } from '../../../domain';
import { formatIssueForPrompt } from '../../../ports';
import type { PromptBuilderDeps } from '../deps';
import { vocabularyFor } from '../deps';
import { formatIngestDigestsSection } from './ingest';

export function buildDiscoveryTaskPrompt(deps: PromptBuilderDeps, params: PlanningTaskPromptParams = {}): string {
  const workspaceDir = params.workspaceDir || process.cwd();
  const vocabulary = vocabularyFor(params.config);
  const currentRepo = deps.githubGateway ? deps.githubGateway.getCurrentRepo(workspaceDir) : null;
  const resolvedRepo = typeof currentRepo === 'string' ? currentRepo : undefined;
  const repo = params.repo || resolvedRepo;
  let issueContextBlock = '';

  const effectiveIssue =
    params.issueNumber ??
    IssueNumber.inferFromPath(workspaceDir) ??
    IssueNumber.inferFromPath(process.cwd());

  if (params.issueData) {
    issueContextBlock = formatIssueForPrompt(params.issueData);
  } else if (effectiveIssue) {
    if (deps.githubGateway) {
      const issueVo = parseInt(String(effectiveIssue), 10);
      if (!isNaN(issueVo)) {
        const fetched = deps.githubGateway.fetchIssue(issueVo, {
          repo,
          cwd: workspaceDir
        });
        if (fetched && !(fetched instanceof Promise)) {
          issueContextBlock = formatIssueForPrompt(fetched);
        }
      }
    }
    if (!issueContextBlock) {
      issueContextBlock = `### Active Issue: #${effectiveIssue}`;
    }
  }

  let prompt = `# Task: Defect Discovery & Root Cause Analysis\n\n`;
  prompt += `You are executing the **DISCOVERY** phase of the CodeLoop pair-programming lifecycle.\n`;
  prompt += `Your goal is to inspect the codebase, perform root-cause analysis (RCA), manually smoke test the bug, and produce an actionable discovery report.\n\n`;

  // Resolve container runtime and daemon availability
  //
  // Issue #295: prefer the runtime's OWN health probe. Availability by socket
  // file alone reported a working rootless podman absent, so the container
  // guardrail was dropped from the discovery prompt on every run. The
  // runtime+socket pair stays as the fallback for a stub detector that has no
  // probe.
  const detector = params.buildDetector || deps.buildDetector;
  const probe = params.containerRuntime === undefined && detector && typeof detector.probeContainerRuntime === 'function'
    ? detector.probeContainerRuntime()
    : null;
  let runtime: 'podman' | 'docker' | null;
  let isContainerAvailable: boolean;
  if (probe) {
    runtime = probe.runtime;
    isContainerAvailable = true;
  } else {
    runtime = params.containerRuntime !== undefined
      ? params.containerRuntime
      : (detector && typeof detector.resolveContainerRuntime === 'function' ? detector.resolveContainerRuntime() : null);
    const socket = detector && typeof detector.resolveContainerSocket === 'function' ? detector.resolveContainerSocket() : null;
    isContainerAvailable = Boolean(runtime && socket);
  }

  const targetDir = params.planDir || 'artifacts/plans/';
  prompt += `### Operating Constraints:\n`;
  prompt += `1. **Scoped Write Access**: You have access to inspection and limited write tools (${formatToolProse([TOOL_CAPABILITY_READ, TOOL_CAPABILITY_SEARCH, TOOL_CAPABILITY_LIST, TOOL_CAPABILITY_WRITE, TOOL_CAPABILITY_EDIT], { plural: true, vocabulary })}). You MUST ONLY modify or write files within the \`${targetDir}\` directory.\n`;

  if (isContainerAvailable) {
    // Issue #389: the boundary is MUTATION, not containment. The old
    // container-only mandate contradicted the evidence contract (empirical
    // reproduction needs a build) and was unenforced anyway, so containment
    // is now an offer with a runnable recipe.
    prompt += `${formatDiscoveryExecutionContract({ runtime: runtime ?? 'docker', planDir: targetDir })}\n`;
  } else {
    // Issue #402, Defect 3: #295's fallback sentence stays verbatim, and the
    // mutation boundary follows it so a host without a container runtime is
    // still told that every write stays in the plan directory and that the
    // root build is never rebuilt.
    prompt += `${formatDiscoveryFallbackContract({ planDir: targetDir })}\n`;
  }

  const reproductionDeliverable =
    `You MUST fill out the \`${DISCOVERY_REPRODUCTION_HEADING}\` section — including its \`${DISCOVERY_REPRODUCTION_KEY}\` key — with the exact steps and observed results.`;

  const deliverableNum = 4;
  if (params.planPath) {
    prompt += `${deliverableNum}. **Deliverable**: Update and complete the scaffolded discovery specification template located precisely at: \`${params.planPath}\`.\n`;
    prompt += `   - Write ONLY this file. Do NOT create another directory under \`artifacts/plans/\` and do NOT create a second discovery artifact.\n`;
    prompt += `   - ${reproductionDeliverable}\n\n`;
  } else if (params.planDir) {
    prompt += `${deliverableNum}. **Deliverable**: Create the discovery specification INSIDE this existing directory: \`${params.planDir}\`, matching \`templates/discovery-plan.md\`.\n`;
    prompt += `   - Do NOT create another directory under \`artifacts/plans/\`.\n`;
    prompt += `   - ${reproductionDeliverable}\n\n`;
  } else {
    prompt += `${deliverableNum}. **Deliverable**: Run \`codeloop plan --issue <n>\` first to scaffold the canonical plan directory, then create the discovery specification there matching \`templates/discovery-plan.md\`.\n`;
    prompt += `   - ${reproductionDeliverable}\n\n`;
  }

  if (issueContextBlock) {
    prompt += `----------------------------------------------------------------------\n`;
    prompt += `${issueContextBlock}\n`;
    prompt += `----------------------------------------------------------------------\n\n`;
  }

  if (params.iterationCount && params.iterationCount > 0) {
    prompt += `### Plan Revision / Redirection Cycle: Iteration #${params.iterationCount}\n\n`;
  }

  if (params.userFeedback && params.userFeedback.trim()) {
    prompt += `### User Redirection Feedback:\n${params.userFeedback.trim()}\n\n`;
  }

  if (params.previousPlanContent && params.previousPlanContent.trim()) {
    prompt += `### Previous Plan Draft:\n\`\`\`markdown\n${params.previousPlanContent.trim()}\n\`\`\`\n\n`;
  }

  if (params.userInstructions) {
    prompt += `### User / Developer Directives:\n${params.userInstructions}\n\n`;
  }

  if (params.ingestDigests && params.ingestDigests.length > 0) {
    const digestSection = formatIngestDigestsSection(params.ingestDigests);
    if (digestSection.length > 0) {
      prompt += `${digestSection}\n\n`;
    }
  }

  prompt += `### Expected Output Structure:\n`;
  prompt += `- **Summary & Symptoms**: Reiterate scope and clear completion criteria.\n`;
  prompt += `- **Root Cause Analysis**: Detailed breakdown of failure mechanisms.\n`;
  prompt += `- **Reproduction Steps & Verification Protocol**: Exact reproduction steps and results.\n`;
  prompt += `- **Remediation Strategy**: Cleanest fix approach.\n\n`;

  prompt += `### Evidence Contract:\n`;
  prompt += `${formatDiscoveryReportContract()}\n\n`;

  prompt += `${ANTI_INCEPTION_GUARDRAIL}\n`;

  return prompt.trim();
}
