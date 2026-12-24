/**
 * codeloop - Phase application types (issue #593)
 */

import type {
  PhaseDefinition,
  PhaseCheckpoint,
  PhaseIssueEntry,
  PhaseIssueSummary,
  PhaseStep,
  PhaseStopRecord,
  StateMachineSnapshot
} from '../../domain';
import type {
  GitHubIssueData,
  GitHubMilestoneSummary,
  PhaseCheckpointRepository,
  PhaseDefinitionRepository,
  PhaseGitGateway,
  CommandExecutorPort,
  ConfigRepository,
  GitHubGateway,
  WorktreeManagerPort
} from '../../ports';
import type { NextActionResult } from '../get-next-action';

export interface PhaseIssueDirectiveReader {
  readSnapshot(issue: number): Promise<StateMachineSnapshot | null>;
  getDirective(
    issue: number,
    options: { readonly dryRun: boolean; readonly workspaceDir: string; readonly phaseId?: string }
  ): Promise<NextActionResult>;
}

export interface PhaseBaseDependencies {
  readonly definitionRepository: PhaseDefinitionRepository;
  readonly checkpointRepository: PhaseCheckpointRepository;
  readonly now?: () => Date;
}

export interface PhaseGitDependencies {
  readonly gitGateway: PhaseGitGateway;
}

export interface PhaseGitHubDependencies {
  readonly githubGateway?: GitHubGateway;
}

export interface PhaseValidationDependencies {
  readonly definitionRepository: PhaseDefinitionRepository;
  readonly gitGateway: PhaseGitGateway;
  readonly githubGateway?: GitHubGateway;
}

export interface ResolvedPhaseIssue {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly labels: readonly string[];
  readonly rationale: string;
  readonly mode: PhaseIssueEntry['mode'];
  readonly risks: readonly string[];
  readonly inferredBaseBranch: string;
  readonly suggestedTaskBranch: string;
}

export interface ResolvedPhaseContext {
  readonly workspaceRoot: string;
  readonly currentBranch: string | null;
  readonly branches: readonly string[];
  readonly mergedBranches: readonly string[];
  readonly milestone: GitHubMilestoneSummary;
  readonly umbrellaIssue: GitHubIssueData;
  readonly issues: readonly ResolvedPhaseIssue[];
}

export interface PhaseInitResult {
  readonly dryRun: boolean;
  readonly definition: PhaseDefinition;
  readonly definitionPath: string;
  readonly context: ResolvedPhaseContext;
  readonly checkpoint: PhaseCheckpoint;
  readonly checkpointPath: string;
  readonly created: boolean;
  readonly gitAction?: string;
  readonly wouldWrite: readonly string[];
}

export interface PhasePromptResult {
  readonly dryRun: boolean;
  readonly definition: PhaseDefinition;
  readonly definitionPath: string;
  readonly prompt: string;
  readonly wouldWrite: readonly string[];
  readonly outPath?: string | null;
}

export interface PhaseStatusNextSummary {
  readonly step: PhaseStep;
  readonly actionType: PhaseActionType;
  readonly actionable: boolean;
  readonly title: string;
  readonly currentIssue: number | null;
  readonly nextCommand: string | null;
}

export interface PhaseStatusResult {
  readonly dryRun: false;
  readonly phaseId: string;
  readonly title: string;
  readonly definitionPath: string;
  readonly collectorBranch: string;
  readonly baseBranch: string;
  readonly label: string;
  readonly milestone: PhaseDefinition['milestone'];
  readonly umbrellaIssue: number;
  readonly step: PhaseStep;
  readonly currentIssueIndex: number;
  readonly currentIssue: PhaseIssueSummary | null;
  readonly issues: readonly PhaseIssueSummary[];
  readonly release: PhaseCheckpoint['release'];
  readonly postRelease: PhaseCheckpoint['postRelease'];
  readonly stop: PhaseStopRecord | null;
  readonly reporting: PhaseCheckpoint['reporting'];
  readonly nextAction: PhaseStatusNextSummary;
}

export interface PhasePrView {
  readonly number: number;
  readonly url: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly state: string;
  readonly mergeCommitSha: string | null;
  readonly labels: readonly string[];
}

export type PhaseActionType =
  | 'start_issue'
  | 'resume_issue'
  | 'await_checks'
  | 'merge_pr'
  | 'sync_issue'
  | 'release'
  | 'merge_release'
  | 'verify_release'
  | 'await_tag'
  | 'post_release'
  | 'complete'
  | 'blocked'
  | 'human_gate';

export interface PhaseNextResult {
  readonly dryRun: boolean;
  readonly phaseId: string;
  readonly step: PhaseStep;
  readonly actionType: PhaseActionType;
  readonly actionable: boolean;
  readonly title: string;
  readonly description: string;
  readonly humanSummary: string;
  readonly currentIssueIndex: number;
  readonly currentIssue: number | null;
  readonly issue: PhaseIssueSummary | null;
  readonly issueDirective: NextActionResult | null;
  readonly pr: PhasePrView | null;
  readonly release: PhaseCheckpoint['release'];
  readonly postRelease: PhaseCheckpoint['postRelease'];
  readonly stop: PhaseStopRecord | null;
  readonly nextCommand: string | null;
  readonly retryAfterSeconds?: number;
  readonly humanGate?: { readonly checklist: readonly string[]; readonly command: string };
  readonly branchInfoCommand?: string;
  readonly expectedCollectorBase?: string;
  readonly warning?: string;
  readonly wouldWrite: readonly string[];
}

export interface PhaseMechanicalResult {
  readonly dryRun: boolean;
  readonly phaseId: string;
  readonly checkpoint: PhaseCheckpoint;
  readonly wouldWrite: readonly string[];
  readonly message: string;
  readonly awaitingTag?: boolean;
  readonly retryAfterSeconds?: number;
  readonly progressPosted?: boolean;
  readonly pendingChecklist?: readonly string[];
  readonly failedChecks?: readonly string[];
}

export interface PhaseNextDependencies extends PhaseBaseDependencies {
  readonly gitGateway: PhaseGitGateway;
  readonly githubGateway?: GitHubGateway;
  readonly issueReader: PhaseIssueDirectiveReader;
}

export interface PhaseMergeDependencies extends PhaseBaseDependencies {
  readonly githubGateway?: GitHubGateway;
  readonly issueReader: PhaseIssueDirectiveReader;
}

export interface PhaseSyncRunner {
  execute(params: {
    readonly workspaceDir: string;
    readonly dryRun?: boolean;
    readonly onProgress?: (message: string) => void;
  }): Promise<{ readonly success: boolean; readonly message: string }>;
}

export interface PhaseSyncDependencies extends PhaseBaseDependencies {
  readonly gitGateway: PhaseGitGateway;
  readonly githubGateway?: GitHubGateway;
  readonly syncRunner: PhaseSyncRunner;
}

export interface PhaseReleaseRunner {
  execute(params: {
    readonly phaseBranch?: string | null;
    readonly baseBranch?: string | null;
    readonly workspaceDir?: string;
    readonly dryRun?: boolean;
    readonly refresh?: boolean;
    readonly configPath?: string | null;
    readonly expectedReleaseLabel?: string | null;
  }): Promise<{
    readonly success: boolean;
    readonly phaseBranch: string;
    readonly baseBranch: string;
    readonly dryRun: boolean;
    readonly message: string;
    readonly evaluation: { readonly releaseLabel: string };
    readonly pullRequest?: {
      readonly number: number;
      readonly title: string;
      readonly state: string;
      readonly baseRefName: string;
      readonly headRefName: string;
      readonly headRefOid?: string;
      readonly url: string;
      readonly merged: boolean;
      readonly labels: readonly string[];
      readonly mergeCommitSha?: string;
    };
  }>;
}

export interface PhaseReleaseDependencies extends PhaseBaseDependencies {
  readonly gitGateway: PhaseGitGateway;
  readonly githubGateway?: GitHubGateway;
  readonly commandExecutor?: CommandExecutorPort;
  readonly worktreeManager?: WorktreeManagerPort;
  readonly configRepo?: ConfigRepository;
  readonly milestoneRelease?: PhaseReleaseRunner;
}

export interface PhaseVerifyReleaseDependencies extends PhaseBaseDependencies {
  readonly gitGateway: PhaseGitGateway;
  readonly commandExecutor?: CommandExecutorPort;
  readonly githubGateway?: GitHubGateway;
}

export interface PhasePostReleaseDependencies extends PhaseBaseDependencies {
  readonly gitGateway: PhaseGitGateway;
  readonly commandExecutor?: CommandExecutorPort;
  readonly githubGateway?: GitHubGateway;
}

export type PhaseRecordCheckDependencies = PhaseBaseDependencies;

export interface PhaseMechanicalParams {
  readonly phaseId: string;
  readonly workspaceDir?: string;
  readonly dryRun?: boolean;
}
