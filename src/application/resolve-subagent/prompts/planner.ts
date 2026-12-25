import { PlanningTaskPromptParams } from '../types';
import { IssueNumber, formatToolProse, TOOL_CAPABILITY_READ, TOOL_CAPABILITY_SEARCH, TOOL_CAPABILITY_LIST, TOOL_CAPABILITY_WRITE, TOOL_CAPABILITY_EDIT, HEADING_QUALITY_GATE_TARGETS, HEADING_MANUAL_SMOKE_TEST_PROTOCOL, NOTE_SMOKE_BLOCK_SANDBOX_RULE, NOTE_SMOKE_FIXTURE_ISSUE_RULE, HEADING_BASELINE_EVIDENCE, BASELINE_DECLARED_SHAPE_SENTENCE, ROOT_BUILD_PROHIBITION_SENTENCE, BASELINE_COMMAND_CWD_CONTRACT, HEADING_TEST_REGISTER, ANTI_INCEPTION_GUARDRAIL, formatCleanRoomPolicySection } from '../../../domain';
import { formatIssueForPrompt } from '../../../ports';
import type { PromptBuilderDeps } from '../deps';
import { vocabularyFor } from '../deps';
import { formatIngestDigestsSection } from './ingest';

export function buildPlanningTaskPrompt(deps: PromptBuilderDeps, params: PlanningTaskPromptParams = {}): string {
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

  let prompt = `# Task: Architectural Investigation & Plan Generation\n\n`;
  prompt += `You are executing the **PLAN** phase of the CodeLoop pair-programming lifecycle.\n`;
  prompt += `Your goal is to inspect the codebase, perform architectural design, and produce an actionable specification.\n\n`;

  const targetDir = params.planDir || 'artifacts/plans/';
  prompt += `### Operating Constraints:\n`;
  prompt += `1. **Scoped Write Access**: You have access to inspection and limited write tools (${formatToolProse([TOOL_CAPABILITY_READ, TOOL_CAPABILITY_SEARCH, TOOL_CAPABILITY_LIST, TOOL_CAPABILITY_WRITE, TOOL_CAPABILITY_EDIT], { plural: true, vocabulary })}). You MUST ONLY modify or write files within the \`${targetDir}\` directory.\n`;
  prompt += `2. **Empirical Verification**: Verify all file paths, exports, and call-sites before finalizing your design.\n`;
  if (params.planPath) {
    prompt += `3. **Deliverable**: Update and complete the scaffolded technical specification template located precisely at: \`${params.planPath}\`.\n`;
    prompt += `   - Write ONLY this file. Do NOT create another directory under \`artifacts/plans/\` and do NOT write a second plan artifact.\n`;
    prompt += `   - You MUST explicitly define a "Manual Smoke Test Protocol".\n`;
    prompt += `   - You MUST explicitly design and mandate unit tests to meet each Acceptance Criteria defined in the plan.\n\n`;
  } else if (params.planDir) {
    prompt += `3. **Deliverable**: Create the technical specification INSIDE this existing directory: \`${params.planDir}\`, matching \`templates/implementation-plan.md\` (prefer \`implementation_plan.md\`).\n`;
    prompt += `   - Do NOT create another directory under \`artifacts/plans/\`.\n`;
    prompt += `   - You MUST explicitly define a "Manual Smoke Test Protocol".\n`;
    prompt += `   - You MUST explicitly design and mandate unit tests to meet each Acceptance Criteria defined in the plan.\n\n`;
  } else {
    prompt += `3. **Deliverable**: Run \`codeloop plan --issue <n>\` first to scaffold the canonical plan directory, then complete the technical specification there matching \`templates/implementation-plan.md\`.\n`;
    prompt += `   - You MUST explicitly define a "Manual Smoke Test Protocol".\n`;
    prompt += `   - You MUST explicitly design and mandate unit tests to meet each Acceptance Criteria defined in the plan.\n\n`;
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

  if (params.specPath || params.specHash || (params.specCriteria && params.specCriteria.length > 0)) {
    prompt += `### Interview Spec (spec.md):\n`;
    if (params.specPath) prompt += `- **Spec Path:** \`${params.specPath}\`\n`;
    if (params.specHash) prompt += `- **Spec Hash:** ${params.specHash}\n`;
    if (params.specCriteria && params.specCriteria.length > 0) {
      prompt += `- **Spec Criteria:**\n`;
      params.specCriteria.forEach((criterion, index) => {
        prompt += `  - SC${index + 1}: ${criterion}\n`;
      });
    }
    prompt += `You MUST preserve the recorded \`- **Spec Hash:** ${params.specHash ?? '<hash>'}\` line in the plan and satisfy every spec.md criterion.\n\n`;
  }

  prompt += `### Expected Output Structure:\n`;
  prompt += `- **Summary & Acceptance Criteria**: Reiterate scope and clear completion criteria.\n`;
  prompt += `- **Architectural Impact**: Detailed breakdown of components, file paths, and potential regression vectors.\n`;
  prompt += `- **Implementation Checklist**: Numbered steps with file targets for the downstream \`implementer\` subagent.\n`;
  prompt += `- **\`### ${HEADING_QUALITY_GATE_TARGETS}\`**: A section with exactly this heading and ONE verification command per line (a fenced \`bash\` block is ideal). These commands ARE the gate's command list, in this order — include lint and every targeted suite the change needs.\n`;
  prompt += `- **\`### ${HEADING_MANUAL_SMOKE_TEST_PROTOCOL}\`**: A section with exactly this heading whose checks are fenced \`bash\` blocks. Each fenced block must be runnable as written from the worktree root (absolute/relative \`.\` module paths, no JSON-quoted shell comparisons). ${NOTE_SMOKE_BLOCK_SANDBOX_RULE} ${NOTE_SMOKE_FIXTURE_ISSUE_RULE}\n`;
  prompt += `- **\`### ${HEADING_BASELINE_EVIDENCE}\`** (required only when you declare a baseline): one \`#### <claim-id>\` per declared number, each carrying \`- **Declared:**\`, \`- **Command:**\` and \`- **Output:**\`. Never declare an unmeasured baseline value; the approval guard executes every command and refuses a mismatch, naming the measured value. ${BASELINE_DECLARED_SHAPE_SENTENCE} A baseline command must never rebuild the workspace root: build-like commands (\`npm run build\`, \`npm test\`, \`tsc\`, \`make\`, …) are refused before anything runs. ${ROOT_BUILD_PROHIBITION_SENTENCE} ${BASELINE_COMMAND_CWD_CONTRACT} When a baseline genuinely needs compiled output, compile into a scratch out-dir outside the workspace (\`npx tsc --outDir "$HOME/.cache/codeloop/baseline-<issue>/dist"\`) and require() the module from there.\n`;
  prompt += `- **\`### ${HEADING_TEST_REGISTER}\`** (issue #432): one \`- **<row-id>**\` bullet per pinned assertion, with EITHER \`**Pins:** \`path\` :: \`test title\`\` (an existing test) OR \`**New test:** \`path\` :: \`test title\`\` (a genuinely new case), plus at least one \`**Asserts:** \`assertion\`\`. A row that pins an existing test MUST restate its literal exactly: the approval guard refuses a row whose expected value contradicts the pinned subject, naming \`file:line\`. Run the existing suite before you declare a literal — a plan literal that contradicts a pinned test cannot be approved.\n`;
  prompt += `- **Delivered-evidence rule** (issue #432, AC4/AC6): an Acceptance Criterion or checklist step must not target a commit-excluded path (\`artifacts/\`, \`.agyloop/\`, \`node_modules/\`) or a path outside the workspace. The approval gate refuses such a plan and names the path. If a correction is deliberately NOT delivered, say so with a \`- **Out of Scope:** <reason>\` bullet under Context & Objectives instead of instructing an edit to a gitignored file.\n`;
  prompt += `- **Acceptance Criteria bullets** (issue #432): write each criterion as a PLAIN \`- AC<n>: …\` bullet. A bold-labelled bullet (\`- **AC1:** …\`) stops the reviewer's extractor, so the criterion would never reach the verdict.\n\n`;

  if (params.cleanRoom) {
    prompt += `${formatCleanRoomPolicySection(params.cleanRoom)}\n\n`;
  }

  prompt += `${ANTI_INCEPTION_GUARDRAIL}\n`;

  return prompt.trim();
}
