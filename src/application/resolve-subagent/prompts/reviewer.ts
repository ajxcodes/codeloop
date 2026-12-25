import { ReviewerTaskPromptParams } from '../types';
import { formatCritiqueTierOneCommand, normalizeUntrackedFiles, formatUntrackedContentCommand } from '../prompt-helpers';
import { ManageCritiqueUseCase } from '../../manage-critique';
import { DIFF_EXCLUDE_ARGS, formatToolProse, TOOL_CAPABILITY_READ, TOOL_CAPABILITY_SEARCH, TOOL_CAPABILITY_LIST, TOOL_CAPABILITY_SHELL, NOTE_CRITIQUE_TIER_ONE_UNRESOLVED, formatCritiqueEvidenceReturnNote, IssueNumber, DiffAnalyzer, MAX_INLINE_DIFF_LINES, PLAN_DEVIATION_MARKER, PLAN_DEVIATION_EXAMPLE, AC_EVIDENCE_MARKER, REVIEWER_AC_EVIDENCE_STATUS_CONTRACT, formatAcEvidenceExample, REVIEWER_AC_EVIDENCE_SENTENCE, NOTE_REVIEW_VERDICT_RETURN, ANTI_INCEPTION_GUARDRAIL, formatCleanRoomPolicySection } from '../../../domain';
import { formatIssueForPrompt } from '../../../ports';
import type { PromptBuilderDeps } from '../deps';
import { vocabularyFor } from '../deps';

export function buildReviewerTaskPrompt(deps: PromptBuilderDeps, params: ReviewerTaskPromptParams = {}): string {
  const vocabulary = vocabularyFor(params.config);
  // Issue #314: an explicit path (run-review) is authoritative; otherwise ask
  // the port. Never fall back to a literal home-directory path — the
  // installer writes to the user-data directory, not ~/.local/bin.
  const resolvedCritiquePath =
    params.critiquePath ??
    (deps.manageCritiqueUseCase
      ? deps.manageCritiqueUseCase.resolveCritiquePath(params.workspaceDir)
      : ManageCritiqueUseCase.resolveCritiquePath(deps.critiquePort, params.workspaceDir));

  let prompt = `# Task: Code Review & Standards Verification\n\n`;
  prompt += `You are executing the **REVIEW** phase of the CodeLoop pair-programming lifecycle.\n`;
  prompt += `Your goal is to inspect the code diff, verify architectural alignment, enforce repository standards, and validate all acceptance criteria.\n\n`;

  const critiqueReportPath = params.critiqueReportPath || null;
  // Issue #445: the Tier 1 command runs in the REVIEWED worktree against the
  // reviewed base. Both are resolved ONCE here so the command and the prose
  // below cannot name different values.
  const reviewCwd = params.reviewCwd || params.workspaceDir || process.cwd();
  const baseBranch = params.baseBranch || '<baseBranch>';
  const diffExcludeArgs = DIFF_EXCLUDE_ARGS;
  const readOnlyRule = critiqueReportPath
    ? 'Never attempt to write or edit files in the repository. The ONE write this review permits is the Tier 1 evidence file named in the Two-Tier section below plus its `.provenance.json` sidecar: they live outside the worktree and are written by shell redirection, via the transient `.critique-report.<pid>.tmp` / `.critique-provenance.<pid>.tmp` staging siblings the command creates beside them. Write nothing else.'
    : 'Never attempt to write or edit files.';

  prompt += `### Operating Constraints:\n`;
  prompt += `1. **Read-Only Whitelist**: You have access strictly to inspection tools (${formatToolProse([TOOL_CAPABILITY_READ, TOOL_CAPABILITY_SEARCH, TOOL_CAPABILITY_LIST, TOOL_CAPABILITY_SHELL], { plural: true, vocabulary })}). ${readOnlyRule}\n`;
  prompt += `2. **Objective Standards Compliance**: Adhere strictly to repository guidelines, zero magic strings/numbers, and clean architecture boundaries.\n`;
  prompt += `3. **Acceptance Criteria Verification**: Confirm every criterion is objectively fulfilled by the working changes.\n\n`;

  prompt += `### Two-Tier Review Methodology:\n`;
  prompt += `1. **Tier 1 (Automated Critique CLI)**: Run automated critique inspection using ${formatToolProse([TOOL_CAPABILITY_SHELL], { vocabulary })}:\n`;
  if (resolvedCritiquePath) {
    prompt += `   \`\`\`bash\n`;
    prompt += `   ${formatCritiqueTierOneCommand(resolvedCritiquePath, critiqueReportPath, reviewCwd, baseBranch)}\n`;
    prompt += `   \`\`\`\n`;
    prompt += `   - The command above quotes the path resolved for this workspace. Do not substitute a PATH lookup or a guessed location.\n`;
  } else {
    prompt += `${NOTE_CRITIQUE_TIER_ONE_UNRESOLVED}\n`;
  }
  if (critiqueReportPath) {
    prompt += `   - ${formatCritiqueEvidenceReturnNote(critiqueReportPath)}\n`;
    prompt += `   - The path above is authoritative; do not invent another location and do not delete it.\n`;
  }
  prompt += `   - Run it from the reviewed worktree \`${reviewCwd}\` against the reviewed base \`${baseBranch}\`: the command carries \`--commit ${baseBranch}\` (═ \`git diff ${baseBranch}\`, so the uncommitted change is included). Do not substitute \`--base\`: that runs \`git diff ${baseBranch}...HEAD\`, which is empty at REVIEW time because HEAD IS the base until the commit gate.\n`;
  prompt += `   - Invariant: Any \`critical\` or \`error\` findings mandate \`REVIEW_STATUS: CHANGES_REQUESTED\`.\n`;
  prompt += `2. **Tier 2 (Manual Diff & Standards Inspection)**: Independently inspect working diff against Acceptance Criteria and repository standards (\`.github/critique.md\`, zero magic numbers/strings, clean architecture).\n`;
  prompt += `3. **Consolidated Verdict**: Cross-reference both tiers into the structured verdict block (\`REVIEW_STATUS: APPROVED | CHANGES_REQUESTED\`).\n\n`;

  const effectiveIssue =
    params.issueNumber ??
    IssueNumber.inferFromPath(params.workspaceDir) ??
    IssueNumber.inferFromPath(process.cwd());

  if (effectiveIssue) {
    if (params.issueTitle || params.issueBody) {
      prompt += `### Active Issue: #${effectiveIssue}\n`;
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
        prompt += `### Active Issue: #${effectiveIssue}\n\n`;
      }
    }
  }

  if (params.acceptanceCriteria && params.acceptanceCriteria.length > 0) {
    prompt += `### Target Acceptance Criteria:\n`;
    params.acceptanceCriteria.forEach((ac, idx) => {
      prompt += `${idx + 1}. ${ac}\n`;
    });
    prompt += `\n`;
  }

  if (params.standardsContent && params.standardsContent.trim()) {
    prompt += `### Repository Standards & Guidelines:\n`;
    prompt += `${params.standardsContent.trim()}\n\n`;
  }

  if (params.critiqueReport && params.critiqueReport.trim()) {
    prompt += `### Automated Code Critique Report\n\`\`\`\n${params.critiqueReport.trim()}\n\`\`\`\n\n`;
    prompt += `**Note**: Any \`critical\` or \`error\` findings from critique mandate \`REVIEW_STATUS: CHANGES_REQUESTED\`.\n\n`;
  }

  const diffInspectionCmd = `git diff ${baseBranch} -- . ${diffExcludeArgs}`;

  let filteredDiff: string | null = null;
  if (params.workingDiff && params.workingDiff.trim()) {
    filteredDiff = DiffAnalyzer.filterDiff(params.workingDiff);
  }

  if (filteredDiff && filteredDiff.trim()) {
    const diffLines = filteredDiff.trim().split('\n');
    if (diffLines.length > MAX_INLINE_DIFF_LINES) {
      const statSummary = DiffAnalyzer.generateDiffStat(filteredDiff);
      prompt += `### Working Code Diff:\n`;
      prompt += `> [!NOTE]\n`;
      prompt += `> Working diff exceeds 1,000 lines (${diffLines.length.toLocaleString()} lines). Full diff omitted to protect subagent context and shield against token bloat.\n\n`;
      if (statSummary) {
        prompt += `#### Diff Stat:\n\`\`\`\n${statSummary}\n\`\`\`\n\n`;
      }
      prompt += `### Working Diff Inspection:\n`;
      prompt += `The filtered diff is unusually large (>1,000 lines). Provide \`git diff --stat\` or inspect specific modified files on demand using ${formatToolProse([TOOL_CAPABILITY_SHELL], { vocabulary })}:\n`;
      prompt += `\`\`\`bash\n`;
      prompt += `git diff --stat ${baseBranch} -- . ${diffExcludeArgs}\n`;
      prompt += `git diff ${baseBranch} -- <file_path>\n`;
      prompt += `\`\`\`\n\n`;
    } else {
      prompt += `### Working Code Diff:\n\`\`\`diff\n${filteredDiff.trim()}\n\`\`\`\n\n`;
    }
  } else {
    prompt += `### Working Diff Inspection:\n`;
    prompt += `Inspect the working diff using ${formatToolProse([TOOL_CAPABILITY_SHELL], { vocabulary })} with \`${diffInspectionCmd}\`:\n`;
    prompt += `\`\`\`bash\n`;
    prompt += `${diffInspectionCmd}\n`;
    prompt += `\`\`\`\n\n`;
  }

  const untrackedFiles = normalizeUntrackedFiles(params.untrackedFiles);
  if (untrackedFiles.length > 0) {
    prompt += `### Untracked Implementation Files (invisible to \`git diff\`):\n`;
    prompt += `\`${diffInspectionCmd}\` does NOT show untracked files. These paths are NEW and part of this change set, so inspect them with ${formatToolProse([TOOL_CAPABILITY_SHELL], { vocabulary })} — the commands below print each one's FULL content:\n`;
    prompt += '```bash\n';
    for (const file of untrackedFiles) {
      prompt += `${formatUntrackedContentCommand(file)}\n`;
    }
    prompt += '```\n';
    prompt += '`git diff --no-index` exits non-zero when the files differ: that means the content WAS printed, and is expected. A path ending in `/` is a whole untracked directory, so its command prints every file inside it.\n';
    prompt += 'These paths are READ-ONLY evidence for your review: do not stage, stash, or modify them — staging changes what the commit draft sees.\n\n';
  }

  if (params.userInstructions) {
    prompt += `### Developer Directives:\n${params.userInstructions.trim()}\n\n`;
  }

  const deviations = params.planDeviations ?? [];
  if (deviations.length > 0) {
    prompt += `### Recorded Plan Deviations:\n`;
    prompt += `The implementer changed an approved plan literal. The deviation is recorded, not silently edited: judge whether the new literal is right, and say so in \`UNFULFILLED_AC\` only if it is not. Report any ADDITIONAL deviation you find in the section below; do not edit the plan.\n`;
    for (const deviation of deviations) {
      prompt += `- ${deviation.id}${deviation.acknowledged ? ' (acknowledged)' : ' (unacknowledged)'}: plan section "${deviation.planSection}" pins "${deviation.planLiteral}"; the implementation asserts "${deviation.implementedAssertion}" — ${deviation.reason}\n`;
    }
    prompt += `\n`;
  }

  prompt += `### Discovered Plan Deviations (report, do not edit):\n`;
  prompt += `You are read-only: never edit the plan or the implementation, and never run a mutating command. If an approved plan literal cannot be satisfied as written, report it by emitting one \`${PLAN_DEVIATION_MARKER}\` block per changed literal, after your verdict, in the accepted wire format below. The orchestrator files it (legal at IMPLEMENT, QUALITY_GATE, REVIEW and COMMIT) before delivery; an unacknowledged deviation blocks the commit.\n`;
  prompt += '```\n' + PLAN_DEVIATION_EXAMPLE + '\n```\n\n';

  const outOfScope = params.outOfScope ?? [];
  if (outOfScope.length > 0) {
    prompt += `### Out of Scope Declarations:\n`;
    prompt += `The plan deliberately does not deliver these. An AC satisfied only by such a document is \`out-of-scope\`, never \`met\`.\n`;
    for (const declaration of outOfScope) {
      const singleLine = String(declaration).replace(/\s+/g, ' ').trim();
      if (singleLine.length > 0) prompt += `- ${singleLine}\n`;
    }
    prompt += `\n`;
  }

  const specCriteria = params.specCriteria ?? [];
  if (specCriteria.length > 0) {
    prompt += `### Spec Criteria (spec.md):\n`;
    if (params.specPath) {
      prompt += `Spec path: \`${params.specPath}\`${params.specHash ? ` (sha256 ${params.specHash})` : ''}\n\n`;
    }
    for (const criterion of specCriteria) {
      prompt += `- ${criterion.label}: ${criterion.text}\n`;
    }
    prompt += `\nAny spec.md criterion not met MUST be named in \`UNFULFILLED_AC\` using its SC label; every SC label must appear in \`AC_EVIDENCE\`.\n\n`;
  }

  prompt += `### Delivered Evidence Contract (${AC_EVIDENCE_MARKER}):\n`;
  prompt += `Evidence must be a path in the DELIVERED change set: a tracked/untracked file in this worktree that appears in \`git diff <base>\` or \`git ls-files --others --exclude-standard\`. An absolute path in the root workspace is NOT evidence, and neither is anything under a gitignored tree (\`artifacts/\`, \`.agyloop/\`).\n`;
  prompt += `${REVIEWER_AC_EVIDENCE_STATUS_CONTRACT}\n`;
  prompt += `A \`path:line\` or \`path:start-end\` citation is accepted: the suffix is ignored when the path is matched against the delivered change set. The ${AC_EVIDENCE_MARKER} block is MANDATORY for an \`APPROVED\` verdict — a filed \`APPROVED\` verdict that omits it, or whose block carries no parseable entry, is refused by the review command.\n\n`;

  prompt += `### Required Verdict Output:\n`;
  prompt += `You must output a structured review verdict block adhering to this exact format:\n\n`;
  prompt += `\`\`\`markdown\n`;
  prompt += `REVIEW_STATUS: APPROVED | CHANGES_REQUESTED\n`;
  prompt += `REVIEW_SUMMARY: <Summary of review findings>\n`;
  prompt += `UNFULFILLED_AC:\n`;
  prompt += `- <Unfulfilled criterion 1> (or "None" if all criteria are met)\n`;
  prompt += `REMEDIATION_GUIDANCE:\n`;
  prompt += `- <Actionable remediation item 1> (or "None" if approved)\n`;
  prompt += `${formatAcEvidenceExample()}\n`;
  prompt += `\`\`\`\n\n`;
  prompt += `${REVIEWER_AC_EVIDENCE_SENTENCE}\n\n`;

  // Issue #297: ONE contract, stated once. The reviewer is a pure block
  // producer; the read-only whitelist above and the anti-inception guardrail
  // below are now unopposed. The filing instruction belongs to the
  // operator-facing directive (`next`), whose reader is the orchestrator.
  prompt += `${NOTE_REVIEW_VERDICT_RETURN}\n`;
  prompt += `Emit the block with your own values, in this exact shape, as the LAST thing in your response. Do not wrap the \`REVIEW_STATUS:\` line\n`;
  prompt += `in anything else.\n\n`;

  if (params.cleanRoom) {
    prompt += `${formatCleanRoomPolicySection(params.cleanRoom, { reviewer: true })}\n\n`;
  }

  prompt += `${ANTI_INCEPTION_GUARDRAIL}\n`;

  return prompt.trim();
}
