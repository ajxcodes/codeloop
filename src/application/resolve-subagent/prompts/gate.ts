import { GateTaskPromptParams } from '../types';
import { formatToolProse, TOOL_CAPABILITY_SHELL, TOOL_CAPABILITY_READ, IssueNumber, NOTE_WORKTREE_GUARD_ESCAPE_HATCH, GATE_COMMAND_WORKTREE_CONTRACT, GATE_COMMAND_PRECEDENCE, STATUS_FAILED, isLintCommand, MSG_GATE_LINT_MISSING, hasLintCommand, HEADING_MANUAL_SMOKE_TEST_PROTOCOL, formatSmokeCheckId, SMOKE_PROTOCOL_NOT_DECLARED, GATE_COMMAND_SOURCE_PLAN, SMOKE_PROTOCOL_VOCABULARY, STATUS_PASSED, GATE_REPORT_JSON_MARKER, formatGateReportExample, NOTE_GATE_REPORT_EXAMPLE_PLACEHOLDERS, NOTE_GATE_REPORT_EVIDENCE_SHAPES, NOTE_GATE_REPORT_TEST_COUNT_TOKEN, NOTE_GATE_REPORT_RETURN, ANTI_INCEPTION_GUARDRAIL, formatCleanRoomPolicySection } from '../../../domain';
import type { PromptBuilderDeps } from '../deps';
import { vocabularyFor } from '../deps';

export function buildGateTaskPrompt(deps: PromptBuilderDeps, params: GateTaskPromptParams = {}): string {
  const vocabulary = vocabularyFor(params.config);
  let prompt = `# Task: Quality Gate Verification\n\n`;
  prompt += `You are executing the **QUALITY_GATE** phase of the CodeLoop pair-programming lifecycle.\n`;
  prompt += `Your goal is to execute automated build, typecheck, and test suites, isolate diagnostics, and report an objective quality verdict.\n\n`;

  prompt += `### Operating Constraints:\n`;
  prompt += `1. **Verification Only**: You have access strictly to ${formatToolProse([TOOL_CAPABILITY_SHELL, TOOL_CAPABILITY_READ], { plural: true, vocabulary })}. Never attempt to edit source files.\n`;
  prompt += `2. **Log Shielding Mandate**: Do not flood the parent conversation with raw terminal output. Filter noise and extract concise failure summaries.\n`;
  prompt += `3. **Strict Timeout & Exit Code Respect**: Any non-zero exit code or timeout is an immediate gate failure.\n\n`;

  const effectiveIssue =
    params.issueNumber ??
    IssueNumber.inferFromPath(params.workspaceDir) ??
    IssueNumber.inferFromPath(process.cwd());

  if (effectiveIssue) {
    prompt += `### Active Issue: #${effectiveIssue}\n\n`;
  }

  if (params.cwd) {
    prompt += `### Execution Cwd\n`;
    prompt += `\`${params.cwd}\`\n\n`;
    prompt += `Run every command from this directory. Do not cd to the repository root — that tests the root checkout, not this diff. ${NOTE_WORKTREE_GUARD_ESCAPE_HATCH}\n\n`;
    prompt += `${GATE_COMMAND_WORKTREE_CONTRACT}\n\n`;
  }

  if (params.commandSource) {
    prompt += `### Command Source\n`;
    prompt += `- Source: ${params.commandSource}\n`;
    if (params.commandSourceDetail) {
      prompt += `- Detail: ${params.commandSourceDetail}\n`;
    }
    prompt += `- Precedence: ${GATE_COMMAND_PRECEDENCE}. Config and auto-detection remain the visible fallback when the approved plan declares no Quality Gate Targets.\n`;
    if (params.appendedCommands && params.appendedCommands.length > 0) {
      prompt += `- Mandatory commands appended: ${params.appendedCommands.map((cmd) => `\`${cmd}\``).join(', ')}\n`;
    }
    prompt += `\n`;
  }

  const composition = params.composition;
  if (composition && composition.required) {
    prompt += `### Workflow Lint Composition\n`;
    if (composition.command !== null) {
      prompt += `- Workflow lint composed: the change touches ${composition.files.map((file) => `\`${file}\``).join(', ')}; appended \`${composition.command}\`.\n`;
      prompt += `This step is MANDATORY: the approved plan declares gate targets, which replace the act container gate, so the workflow diff is only exercised by this linter.\n\n`;
    } else {
      prompt += `- Workflow lint REQUIRED but unavailable: ${composition.unavailableReason ?? 'no workflow linter could be resolved'}.\n`;
      prompt += `The verdict MUST be \`${STATUS_FAILED}\`: the change touches ${composition.files.map((file) => `\`${file}\``).join(', ')} and no resolved command lints it.\n\n`;
    }
  }

  if (params.sandboxHookGuidance && params.sandboxHookGuidance.trim().length > 0) {
    prompt += `### Ether Sandbox Hook\n`;
    prompt += `${params.sandboxHookGuidance.trim()}\n\n`;
  }

  if (params.commands && params.commands.length > 0) {
    prompt += `### Target Verification Commands:\n`;
    params.commands.forEach((cmd, idx) => {
      prompt += `${idx + 1}. \`${cmd}\`\n`;
    });
    prompt += `\n`;
  }

  if (params.userInstructions) {
    prompt += `### Developer Directives:\n${params.userInstructions.trim()}\n\n`;
  }

  const commands = params.commands ?? [];
  const commandDefinitions = commands.map((command, idx) => ({
    id: `command-${idx}`,
    label: '',
    command
  }));

  if (params.requiredLint === true) {
    const lintCommand = commandDefinitions.find(isLintCommand)?.command;
    prompt += `### Lint Gate\n`;
    prompt += lintCommand
      ? `REQUIRED — \`${lintCommand}\`. A passing verdict is impossible without this command succeeding.\n\n`
      : `### Lint Invariant Violation\n${MSG_GATE_LINT_MISSING} The verdict MUST be FAILED.\n\n`;
  } else if (hasLintCommand(commandDefinitions)) {
    prompt += `### Lint Gate\n`;
    prompt += `A lint command is part of the target list. Its failure is a build-class gate failure.\n\n`;
  } else {
    prompt += `### Lint Gate\n`;
    prompt += `Lint is not declared by this project's detector, so it is not mandatory for this run.\n\n`;
  }

  const smoke = params.smokeProtocol;
  if (smoke && smoke.found) {
    prompt += `### ${HEADING_MANUAL_SMOKE_TEST_PROTOCOL} (frozen at dispatch)\n`;
    if (smoke.checks.length === 0) {
      prompt += `No executable check was extracted. A zero-check protocol is a \`FAILED\` verdict.\n\n`;
    } else {
      smoke.checks.forEach((check) => {
        const checkTitle = check.label.toLowerCase().startsWith(`check ${check.index}`)
          ? check.label
          : `Check ${check.index} — ${check.label}`;
        prompt += `#### ${checkTitle} (id: ${formatSmokeCheckId(check.index)}, plan line ${check.planLine})\n`;
        prompt += `\`\`\`bash\n${check.body}\n\`\`\`\n\n`;
      });
    }
    prompt += `Execute each check exactly as written, in order. Do NOT edit the plan. A failing check, a skipped check, a zero-check protocol, or any edit to the plan is a \`FAILED\` verdict naming the check and plan line. Report each check in \`smokeChecks\` with the canonical id shown above (\`check-<n>\`); a missing, renamed, duplicated or skipped check is a \`FAILED\` verdict.\n`;
    if (smoke.findings.length > 0) {
      prompt += `The verdict MUST be \`FAILED\`: this protocol is not executable as written.\n`;
      smoke.findings.forEach((finding) => {
        prompt += `- Rule \`${finding.rule}\`, check "${finding.label}" at plan line ${finding.line}: ${finding.excerpt}\n`;
      });
    }
    prompt += `\n`;
  } else {
    prompt += `### ${HEADING_MANUAL_SMOKE_TEST_PROTOCOL}\n`;
    prompt += `This plan declares no ${HEADING_MANUAL_SMOKE_TEST_PROTOCOL} section. Report \`${SMOKE_PROTOCOL_NOT_DECLARED}\` for it; do not invent checks.\n\n`;
  }

  prompt += `### Plan Immutability\n`;
  prompt += `The approved plan${params.planPath ? ` at \`${params.planPath}\`` : ''} is frozen. You may read it with ${formatToolProse([TOOL_CAPABILITY_READ], { vocabulary })}, but editing it is itself a gate failure: report \`FAILED\` and name the path. Annotations belong in the CodeLoop Summary, not in the plan.\n\n`;

  prompt += `### Required Verdict Output:\n`;
  prompt += `- Overall Status: PASSED or FAILED\n`;
  if (params.cwd) {
    prompt += `- Execution Cwd: ${params.cwd}\n`;
  }
  if (params.commandSource) {
    prompt += `- Command Source: ${params.commandSource}${params.planPath && params.commandSource === GATE_COMMAND_SOURCE_PLAN ? ` (${params.planPath})` : ''}\n`;
  }
  if (params.planIntegrity) {
    prompt += `- Plan Integrity: ${params.planIntegrity.status.toUpperCase()}\n`;
  }
  prompt += `- Smoke Protocol: ${SMOKE_PROTOCOL_VOCABULARY}\n`;
  prompt += `- Test Execution Matrix (Command, Exit Code, Duration)\n`;
  prompt += `- Concise Failure Diagnostics (if failed)\n\n`;

  // Issue #284: the ONE result channel. Without it the gate's verdict had no
  // way into the summary, so `Build Status: PENDING` survived every run.
  prompt += `### Required Evidence Output\n`;
  // Issue #311: the example is produced by ONE domain formatter, so what the
  // prompt shows is literally what `GateResultReport.parseBlock` accepts. A
  // plan with no smoke protocol is never shown a false `PASSED`.
  const exampleSmokeToken =
    smoke !== undefined && smoke.found ? STATUS_PASSED : SMOKE_PROTOCOL_NOT_DECLARED;
  prompt += `As the LAST thing in your response, emit a ${GATE_REPORT_JSON_MARKER} block:\n\n`;
  prompt += `${formatGateReportExample(exampleSmokeToken)}\n\n`;
  prompt += `${NOTE_GATE_REPORT_EXAMPLE_PLACEHOLDERS}\n\n`;
  prompt += `${NOTE_GATE_REPORT_EVIDENCE_SHAPES}\n\n`;
  prompt += `${NOTE_GATE_REPORT_TEST_COUNT_TOKEN}\n\n`;
  prompt += `${NOTE_GATE_REPORT_RETURN}\n\n`;

  if (params.cleanRoom) {
    prompt += `${formatCleanRoomPolicySection(params.cleanRoom)}\n\n`;
  }

  prompt += `${ANTI_INCEPTION_GUARDRAIL}\n`;

  return prompt.trim();
}
