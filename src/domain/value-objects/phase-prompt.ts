/**
 * codeloop - Deterministic phase orchestrator prompt renderer (issue #593)
 */

import type { PhaseDefinition } from './phase-definition';
import { PHASE_INVARIANT_SECTIONS } from './phase-prompt-template';
import { SecretRedactor } from './secret-redactor';
import { PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS } from './phase-constants';

function renderMilestone(definition: PhaseDefinition): string {
  const parts: string[] = [];
  if (definition.milestone.title !== undefined) parts.push(`title=${definition.milestone.title}`);
  if (definition.milestone.number !== undefined) parts.push(`number=${definition.milestone.number}`);
  return parts.join(', ');
}

function renderPhaseMetadata(definition: PhaseDefinition): string {
  return [
    `- Phase ID: ${definition.id}`,
    `- Title: ${definition.title}`,
    `- Collector branch: ${definition.collectorBranch}`,
    `- Base branch: ${definition.baseBranch}`,
    `- Milestone: ${renderMilestone(definition)}`,
    `- Label: ${definition.label}`,
    `- Tracking umbrella issue: #${definition.umbrellaIssue}`,
    `- Excluded issues: ${definition.excludedIssues.length > 0 ? definition.excludedIssues.map((n) => `#${n}`).join(', ') : 'none'}`
  ].join('\n');
}

function renderOrderedIssues(definition: PhaseDefinition): string {
  return definition.issues
    .map((issue, index) => {
      const risks = issue.risks.length > 0 ? ` risks: ${issue.risks.join('; ')}` : ' risks: none';
      const rationale = issue.rationale.length > 0 ? ` rationale: ${issue.rationale}` : '';
      return `${index + 1}. #${issue.number} mode=${issue.mode}.${rationale}${risks}`;
    })
    .join('\n');
}

function renderMergeWaitPolicy(definition: PhaseDefinition): string {
  return [
    `- Merge method: ${definition.mergePolicy.method}`,
    `- Allow merge with no checks: ${definition.mergePolicy.allowNoChecks}`,
    `- Check timeout seconds: ${definition.waitPolicy.checkTimeoutSeconds}`,
    `- Check interval seconds: ${definition.waitPolicy.checkIntervalSeconds}`,
    `- No-checks grace seconds: ${definition.waitPolicy.noChecksGraceSeconds}`,
    `- Comment grace seconds: ${definition.waitPolicy.commentGraceSeconds}`,
    `- Max triage rounds: ${definition.waitPolicy.maxTriageRounds}`,
    `- Max review rounds: ${definition.waitPolicy.maxReviewRounds}`
  ].join('\n');
}

function renderReleasePolicy(definition: PhaseDefinition): string {
  const release = definition.release;
  const source =
    release.versionSource.kind === 'json'
      ? `json ${release.versionSource.file} field ${release.versionSource.field}`
      : `regex ${release.versionSource.file} pattern ${release.versionSource.pattern}`;
  return [
    `- Target version: ${release.targetVersion}`,
    `- Release base branch: ${release.baseBranch}`,
    `- Expected SemVer label: ${release.expectedSemVerLabel}`,
    `- Tag policy: ${release.tagPolicy}`,
    `- Tag prefix: ${release.tagPrefix}`,
    `- Tag wait timeout seconds: ${release.tagWaitTimeoutSeconds}`,
    `- Version source: ${source}`,
    `- Pre-bump command: ${release.preBumpCommand ?? 'none'}`,
    `- Verify command: ${release.verifyCommand ?? 'none'}`,
    `- Verify timeout seconds: ${release.verifyTimeoutSeconds}`
  ].join('\n');
}

function renderPostReleaseChecks(definition: PhaseDefinition): string {
  if (definition.postRelease.checks.length === 0) return '- No post-release checks configured.';
  return definition.postRelease.checks
    .map((check) => {
      if (check.type === 'command') {
        const restore = check.restoreCommand ? ` restoreCommand: ${check.restoreCommand}` : '';
        return `- [command] ${check.id} (${check.title}): ${check.command} timeoutSeconds=${check.timeoutSeconds ?? PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS} readOnly=${check.readOnly}${restore}`;
      }
      return `- [checklist] ${check.id} (${check.title}): items: ${(check.items ?? []).join('; ')} readOnly=${check.readOnly}`;
    })
    .join('\n');
}

function renderList(items: readonly string[], empty: string): string {
  if (items.length === 0) return empty;
  return items.map((item) => `- ${item}`).join('\n');
}

export function renderPhasePrompt(definition: PhaseDefinition): string {
  const sections: string[] = [];
  sections.push('# Phase Orchestrator Prompt');
  sections.push(`## Phase Metadata\n${renderPhaseMetadata(definition)}`);
  sections.push(`## Ordered Issues\n${renderOrderedIssues(definition)}`);
  sections.push(`## Merge & Wait Policy\n${renderMergeWaitPolicy(definition)}`);
  sections.push(`## Release Policy\n${renderReleasePolicy(definition)}`);
  sections.push(`## Post-Release Checks\n${renderPostReleaseChecks(definition)}`);
  sections.push(`## Standing Rules\n${renderList(definition.standingRules, '- No phase-specific standing rules.')}`);
  sections.push(`## Stop Conditions\n${renderList(definition.stopConditions, '- No phase-specific stop conditions.')}`);
  sections.push(
    `## Reporting\n- Update umbrella issue: ${definition.reporting.updateUmbrella}\n- Redact patterns: ${definition.reporting.redactPatterns.length > 0 ? definition.reporting.redactPatterns.join(', ') : 'none'}`
  );
  for (const section of PHASE_INVARIANT_SECTIONS) {
    sections.push(`${section.heading}\n${section.body}`);
  }
  const rendered = sections.join('\n\n') + '\n';
  return SecretRedactor.redact(rendered, {
    extraPatterns: definition.reporting.redactPatterns
  });
}
