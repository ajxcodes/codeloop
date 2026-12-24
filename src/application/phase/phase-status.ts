/**
 * codeloop - PhaseStatusUseCase (issue #593)
 *
 * Read-only: definition + persisted checkpoint only; no network or git calls.
 */

import { PhaseOrchestrationError, SecretRedactor, PHASE_STOP_CODES } from '../../domain';
import type {
  PhaseBaseDependencies,
  PhaseStatusNextSummary,
  PhaseStatusResult
} from './types';
import { activeIssueSummary, loadDefinitionOrThrow } from './phase-shared';

export type PhaseStatusDependencies = PhaseBaseDependencies;

function plannedNextAction(checkpoint: {
  readonly currentStep: string;
  readonly currentIssueIndex: number;
  readonly issues: readonly { readonly issue: number }[];
  readonly stop: { readonly humanGate: boolean } | null;
  readonly phaseId: string;
}): PhaseStatusNextSummary {
  const issue =
    checkpoint.currentIssueIndex < checkpoint.issues.length
      ? checkpoint.issues[checkpoint.currentIssueIndex].issue
      : null;
  if (checkpoint.stop) {
    return {
      step: 'BLOCKED',
      actionType: checkpoint.stop.humanGate ? 'human_gate' : 'blocked',
      actionable: false,
      title: checkpoint.stop.humanGate ? 'Awaiting human decision' : 'Phase blocked',
      currentIssue: issue,
      nextCommand: `codeloop phase resume ${checkpoint.phaseId}`
    };
  }
  switch (checkpoint.currentStep) {
    case 'COMPLETE':
      return {
        step: 'COMPLETE',
        actionType: 'complete',
        actionable: false,
        title: 'Phase complete',
        currentIssue: null,
        nextCommand: null
      };
    case 'AWAIT_CHECKS':
      return {
        step: 'AWAIT_CHECKS',
        actionType: 'await_checks',
        actionable: false,
        title: 'Awaiting PR checks',
        currentIssue: issue,
        nextCommand: `codeloop phase next ${checkpoint.phaseId} --json`
      };
    case 'MERGE':
      return {
        step: 'MERGE',
        actionType: 'merge_pr',
        actionable: true,
        title: 'Merge issue PR',
        currentIssue: issue,
        nextCommand: `codeloop phase merge ${checkpoint.phaseId}`
      };
    case 'SYNC':
      return {
        step: 'SYNC',
        actionType: 'sync_issue',
        actionable: true,
        title: 'Sync collector branch',
        currentIssue: issue,
        nextCommand: `codeloop phase sync ${checkpoint.phaseId}`
      };
    case 'RELEASE':
      return {
        step: 'RELEASE',
        actionType: 'release',
        actionable: true,
        title: 'Prepare milestone release',
        currentIssue: null,
        nextCommand: `codeloop phase release ${checkpoint.phaseId}`
      };
    case 'RELEASE_CHECKS':
      return {
        step: 'RELEASE_CHECKS',
        actionType: 'await_checks',
        actionable: false,
        title: 'Awaiting release PR checks',
        currentIssue: null,
        nextCommand: `codeloop phase next ${checkpoint.phaseId} --json`
      };
    case 'RELEASE_MERGE':
      return {
        step: 'RELEASE_MERGE',
        actionType: 'merge_release',
        actionable: true,
        title: 'Merge release PR',
        currentIssue: null,
        nextCommand: `codeloop phase merge-release ${checkpoint.phaseId}`
      };
    case 'VERIFY_RELEASE':
      return {
        step: 'VERIFY_RELEASE',
        actionType: 'verify_release',
        actionable: true,
        title: 'Verify release version and tag',
        currentIssue: null,
        nextCommand: `codeloop phase verify-release ${checkpoint.phaseId}`
      };
    case 'POST_RELEASE':
      return {
        step: 'POST_RELEASE',
        actionType: 'post_release',
        actionable: true,
        title: 'Run post-release checks',
        currentIssue: null,
        nextCommand: `codeloop phase post-release ${checkpoint.phaseId}`
      };
    case 'BLOCKED':
      return {
        step: 'BLOCKED',
        actionType: 'blocked',
        actionable: false,
        title: 'Phase blocked',
        currentIssue: issue,
        nextCommand: `codeloop phase resume ${checkpoint.phaseId}`
      };
    default:
      return {
        step: 'ISSUE',
        actionType: issue === null ? 'complete' : 'start_issue',
        actionable: issue !== null,
        title: issue === null ? 'Phase complete' : `Start issue #${issue}`,
        currentIssue: issue,
        nextCommand: issue === null ? null : `codeloop phase next ${checkpoint.phaseId} --json`
      };
  }
}

export class PhaseStatusUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;

  constructor(deps: PhaseStatusDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
  }

  public async execute(params: {
    readonly phaseId: string;
    readonly workspaceDir?: string;
  }): Promise<PhaseStatusResult> {
    const workspaceDir = params.workspaceDir || process.cwd();
    const { definition } = await loadDefinitionOrThrow(
      this.definitionRepository,
      params.phaseId,
      workspaceDir
    );
    const checkpoint = await Promise.resolve(this.checkpointRepository.load(definition.id));
    if (!checkpoint) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.INVALID_STATE,
        `No phase checkpoint exists for '${definition.id}'. Run 'codeloop phase init ${definition.id}' first.`,
        { phaseId: definition.id }
      );
    }
    const result: PhaseStatusResult = {
      dryRun: false,
      phaseId: definition.id,
      title: definition.title,
      definitionPath: checkpoint.definitionPath,
      collectorBranch: definition.collectorBranch,
      baseBranch: definition.baseBranch,
      label: definition.label,
      milestone: definition.milestone,
      umbrellaIssue: definition.umbrellaIssue,
      step: checkpoint.currentStep,
      currentIssueIndex: checkpoint.currentIssueIndex,
      currentIssue: activeIssueSummary(checkpoint),
      issues: checkpoint.issues,
      release: checkpoint.release,
      postRelease: checkpoint.postRelease,
      stop: checkpoint.stop,
      reporting: checkpoint.reporting,
      nextAction: plannedNextAction({
        currentStep: checkpoint.currentStep,
        currentIssueIndex: checkpoint.currentIssueIndex,
        issues: checkpoint.issues,
        stop: checkpoint.stop,
        phaseId: checkpoint.phaseId
      })
    };
    return SecretRedactor.redactValue(result, {
      extraPatterns: definition.reporting.redactPatterns
    }) as PhaseStatusResult;
  }
}
