/**
 * codeloop - Phase progress and final report formatting (issue #593)
 */

import type { PhaseDefinition } from './phase-definition';
import type { PhaseCheckpoint, PhaseIssueSummary } from './phase-checkpoint';
import { SecretRedactor } from './secret-redactor';

function redact(definition: PhaseDefinition, text: string): string {
  return SecretRedactor.redact(text, {
    extraPatterns: definition.reporting.redactPatterns
  });
}

export function phaseProgressMarker(phaseId: string, issue: number, mergeCommit: string): string {
  return `<!-- codeloop-phase-progress:${phaseId}:${issue}:${mergeCommit} -->`;
}

export function phaseSummaryMarker(phaseId: string): string {
  return `<!-- codeloop-phase-summary:${phaseId} -->`;
}

export function formatPhaseProgressUpdate(
  definition: PhaseDefinition,
  checkpoint: PhaseCheckpoint,
  issueSummary: PhaseIssueSummary
): string {
  const marker = phaseProgressMarker(definition.id, issueSummary.issue, issueSummary.mergeCommit ?? 'unknown');
  const lines = [
    marker,
    `Phase ${definition.id} (${definition.title}) progress:`,
    `- Issue #${issueSummary.issue}: ${issueSummary.status}`,
    `- PR #${issueSummary.prNumber ?? 'none'}: ${issueSummary.prUrl ?? 'none'}`,
    `- Merge commit: ${issueSummary.mergeCommit ?? 'none'}`,
    `- Checks: ${issueSummary.checksResult ?? 'none'}`,
    `- Triage rounds: ${issueSummary.triageRounds}, review rounds: ${issueSummary.reviewRounds}`,
    `- Step: ${checkpoint.currentStep} (issue index ${checkpoint.currentIssueIndex})`
  ];
  return redact(definition, lines.join('\n'));
}

export function formatFinalPhaseSummary(
  definition: PhaseDefinition,
  checkpoint: PhaseCheckpoint
): string {
  const marker = phaseSummaryMarker(definition.id);
  const lines = [
    marker,
    `Phase ${definition.id} (${definition.title}) final summary:`,
    `- Issues: ${checkpoint.issues.map((i) => `#${i.issue}=${i.status}`).join(', ') || 'none'}`,
    `- PRs: ${checkpoint.issues.map((i) => (i.prNumber !== null ? `#${i.prNumber}` : 'none')).join(', ') || 'none'}`,
    `- Merge commits: ${checkpoint.issues.map((i) => i.mergeCommit ?? 'none').join(', ') || 'none'}`,
    `- Checks: ${checkpoint.issues.map((i) => i.checksResult ?? 'none').join(', ') || 'none'}`,
    `- Triage rounds: ${checkpoint.issues.reduce((sum, i) => sum + i.triageRounds, 0)}`,
    `- Review rounds: ${checkpoint.issues.reduce((sum, i) => sum + i.reviewRounds, 0)}`,
    `- Release: ${checkpoint.release.status} label=${checkpoint.release.label ?? 'none'} targetVersion=${checkpoint.release.targetVersion ?? 'none'}`,
    `- Release PR: ${checkpoint.release.prNumber !== null ? `#${checkpoint.release.prNumber}` : 'none'} merge=${checkpoint.release.mergeCommit ?? 'none'}`,
    `- Tag: ${checkpoint.release.tagName ?? 'none'} sha=${checkpoint.release.tagSha ?? 'none'} verifiedVersion=${checkpoint.release.verifiedVersion ?? 'none'}`,
    `- Release evidence: ${checkpoint.release.verificationEvidence ?? 'none'}`,
    `- Post-release: ${checkpoint.postRelease.status}; ${checkpoint.postRelease.checks.map((c) => `${c.id}=${c.status}${c.reason ? ` (${c.reason})` : ''}`).join(', ') || 'none'}`,
    `- Stop reason: ${checkpoint.stop ? `${checkpoint.stop.code}: ${checkpoint.stop.reason}${checkpoint.stop.humanGate ? ' (human gate)' : ''}` : 'none'}`
  ];
  return redact(definition, lines.join('\n'));
}
