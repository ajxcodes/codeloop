/**
 * codeloop - Swarm repository + event stream ports (issue #612)
 *
 * Inversion-of-control contracts for persisted swarm run/issue checkpoints,
 * the run lock, and the hash-chained fleet event stream.
 */

import type {
  LedgerEvent,
  LedgerEventType,
  LedgerVerificationResult,
  ResolvedSwarmExecutionConfig,
  SwarmIssueWorkerRecord,
  SwarmRunCheckpoint
} from '../domain';

export interface SwarmRunRepositoryPort {
  loadRun(runKey: string): SwarmRunCheckpoint | null;
  saveRun(checkpoint: SwarmRunCheckpoint): void;
  loadIssue(runKey: string, issue: number): SwarmIssueWorkerRecord | null;
  saveIssue(record: SwarmIssueWorkerRecord): void;
  listIssues(runKey: string): SwarmIssueWorkerRecord[];
  withRunLock<T>(runKey: string, fn: () => Promise<T> | T): Promise<T>;
  getRunPath(runKey: string): string;
  getIssuePath(runKey: string, issue: number): string;
  getEventsPath(): string;
  getCheckpointRoot(): string;
}

export interface SwarmEventStreamAppendInput {
  readonly type: LedgerEventType;
  readonly actor: string;
  readonly stage?: string;
  readonly payload?: Record<string, unknown>;
  readonly ts?: string;
}

export interface SwarmEventStreamPort {
  append(input: SwarmEventStreamAppendInput): LedgerEvent;
  verify(): LedgerVerificationResult;
  getLedgerPath(): string;
}

export interface SwarmArtifacts {
  readonly runRepository: SwarmRunRepositoryPort;
  readonly eventStream: SwarmEventStreamPort;
  readonly eventsFilePath: string;
  readonly checkpointRootPath: string;
}

export interface SwarmArtifactsFactoryPort {
  create(
    workspaceDir: string,
    config: ResolvedSwarmExecutionConfig,
    runKey: string
  ): SwarmArtifacts;
}
