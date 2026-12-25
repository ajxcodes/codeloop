/**
 * codeloop - Swarm coordinator application types (issue #612)
 */

import type {
  ResolvedSwarmExecutionConfig,
  StageLeaseSerialized,
  SwarmBlockedIssue,
  SwarmBudgetAction,
  SwarmExecutionMode,
  SwarmIssueWorkerRecord,
  SwarmRunCheckpoint
} from '../../domain';
import type {
  ConfigRepository,
  GitHubGateway,
  StateRepository,
  SwarmArtifactsFactoryPort,
  SwarmRunRepositoryPort
} from '../../ports';
import type { NextActionResult } from '../get-next-action';

export interface SwarmWorkerRequest {
  readonly issue: number;
  readonly title: string;
  readonly milestoneTitle: string;
  readonly workspaceDir: string;
  readonly baseBranch: string | null;
  readonly collectorBranch: string | null;
  readonly attempt: number;
  readonly leaseId: string;
  readonly workerCheckpointPath: string;
  readonly taskCheckpointPath: string;
}

export interface SwarmWorkerDispatchResult {
  readonly issue: number;
  readonly workerId: string;
  readonly worktreePath: string | null;
  readonly taskCheckpointPath: string;
  readonly workerCheckpointPath: string;
  readonly directive: NextActionResult | null;
}

export interface SwarmWorkerLauncherPort {
  launch(request: SwarmWorkerRequest): Promise<SwarmWorkerDispatchResult>;
}

export interface SwarmCoordinatorDependencies {
  readonly configRepo: ConfigRepository;
  readonly githubGateway: GitHubGateway;
  readonly stateRepo: StateRepository;
  readonly workerLauncher: SwarmWorkerLauncherPort;
  readonly artifactsFactory: SwarmArtifactsFactoryPort;
  readonly now?: () => Date;
  readonly setInterval?: (handler: () => void, ms: number) => unknown;
  readonly clearInterval?: (handle: unknown) => void;
}

export interface SwarmRunParams {
  readonly milestone?: string;
  readonly phaseId?: string;
  readonly queueOrder?: readonly number[];
  readonly collectorBranch?: string | null;
  readonly baseBranch?: string | null;
  readonly mode?: SwarmExecutionMode;
  readonly workspaceDir?: string;
  readonly configPath?: string | null;
  readonly dryRun?: boolean;
}

export interface SwarmDispatchDescriptor {
  readonly issue: number;
  readonly title: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly workerId: string;
  readonly worktreePath: string | null;
  readonly taskCheckpointPath: string;
  readonly workerCheckpointPath: string;
  readonly dependsOn: readonly number[];
  readonly directive: NextActionResult | null;
}

export interface SwarmBudgetSummary {
  readonly tokenBudget: number;
  readonly spentTokens: number;
  readonly threshold: number;
  readonly exceeded: boolean;
  readonly action: SwarmBudgetAction;
  readonly message: string;
}

export interface SwarmRunResult {
  readonly dryRun: boolean;
  readonly runKey: string;
  readonly phaseId: string | null;
  readonly milestone: { readonly number: number | null; readonly title: string };
  readonly mode: SwarmExecutionMode;
  readonly capacity: number;
  readonly queueOrder: readonly number[];
  readonly active: readonly number[];
  readonly completed: readonly number[];
  readonly blocked: readonly SwarmBlockedIssue[];
  readonly dispatched: readonly SwarmDispatchDescriptor[];
  readonly budget: SwarmBudgetSummary;
  readonly mergeCandidate: number | null;
  readonly mergeReady: boolean;
  readonly stop: SwarmRunCheckpoint['stop'];
  readonly eventsFile: string;
  readonly checkpointPath: string;
  readonly wouldDispatch: readonly number[];
  readonly wouldWrite: readonly string[];
}

export interface SwarmConfigSnapshot {
  readonly resolved: ResolvedSwarmExecutionConfig;
  readonly mode: SwarmExecutionMode;
}

export type { SwarmIssueWorkerRecord, SwarmRunRepositoryPort, StageLeaseSerialized };
