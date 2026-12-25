/**
 * codeloop - Swarm checkpoint value objects (issue #612)
 *
 * Strict persisted records for one swarm run and one per-issue worker. An
 * unknown schemaVersion or malformed shape fails closed with
 * `SwarmOrchestrationError('corrupt_state', ...)`.
 */

import { SwarmOrchestrationError, ValidationError } from '../errors';
import { isPlainObject } from './markdown';
import { StageLease, type StageLeaseSerialized } from './stage-lease';
import {
  SWARM_EXECUTION_MODES,
  SWARM_SCHEMA_VERSION,
  SWARM_STOP_CODES,
  type SwarmExecutionMode
} from './swarm-constants';

export type SwarmIssueRunStatus =
  | 'PENDING'
  | 'ACTIVE'
  | 'DISPATCHED'
  | 'COMPLETED'
  | 'MERGED'
  | 'SYNCED'
  | 'FAILED'
  | 'BLOCKED';

const ISSUE_RUN_STATUSES: readonly SwarmIssueRunStatus[] = [
  'PENDING',
  'ACTIVE',
  'DISPATCHED',
  'COMPLETED',
  'MERGED',
  'SYNCED',
  'FAILED',
  'BLOCKED'
];

export interface SwarmRunMilestone {
  readonly number: number | null;
  readonly title: string;
}

export interface SwarmRunBudget {
  readonly tokenBudget: number;
  readonly spentTokens: number;
  readonly exhausted: boolean;
  readonly recordedAt: string | null;
}

export interface SwarmRunStop {
  readonly code: string;
  readonly reason: string;
  readonly humanGate: boolean;
  readonly recordedAt: string;
}

export interface SwarmRunCheckpointProps {
  readonly runKey: string;
  readonly milestone: SwarmRunMilestone;
  readonly mode: SwarmExecutionMode;
  readonly collectorBranch: string | null;
  readonly baseBranch: string;
  readonly queueOrder: readonly number[];
  readonly budget: SwarmRunBudget;
  readonly stop: SwarmRunStop | null;
  readonly startedAt: string;
  readonly updatedAt: string;
}

function corrupt(path: string, reason: string): never {
  throw new SwarmOrchestrationError(SWARM_STOP_CODES.CORRUPT_STATE, reason, { path });
}

function obj(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) corrupt(path, `${path} must be an object.`);
  return value;
}

function onlyKeys(record: Record<string, unknown>, keys: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) corrupt(`${path}.${key}`, `Unknown field '${key}' at ${path}.`);
  }
}

function nonEmptyStr(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    corrupt(path, `${path} must be a non-empty string.`);
  }
  return value;
}

function strOrNull(value: unknown, path: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') corrupt(path, `${path} must be a string or null.`);
  return value;
}

function positiveInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    corrupt(path, `${path} must be a positive integer.`);
  }
  return value;
}

function nonNegInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    corrupt(path, `${path} must be a non-negative integer.`);
  }
  return value;
}

function nonNegFinite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    corrupt(path, `${path} must be a non-negative finite number.`);
  }
  return value;
}

function isoNow(now: Date | string): string {
  return typeof now === 'string' ? now : now.toISOString();
}

function parseMilestone(raw: unknown): SwarmRunMilestone {
  const record = obj(raw, 'milestone');
  onlyKeys(record, ['number', 'title'], 'milestone');
  const number =
    record.number === null ? null : nonNegInt(record.number, 'milestone.number');
  const title = record.title;
  if (typeof title !== 'string') corrupt('milestone.title', 'milestone.title must be a string.');
  return Object.freeze({ number, title });
}

function parseBudget(raw: unknown): SwarmRunBudget {
  const record = obj(raw, 'budget');
  onlyKeys(record, ['tokenBudget', 'spentTokens', 'exhausted', 'recordedAt'], 'budget');
  if (typeof record.exhausted !== 'boolean') {
    corrupt('budget.exhausted', 'budget.exhausted must be a boolean.');
  }
  return Object.freeze({
    tokenBudget: nonNegFinite(record.tokenBudget, 'budget.tokenBudget'),
    spentTokens: nonNegFinite(record.spentTokens, 'budget.spentTokens'),
    exhausted: record.exhausted,
    recordedAt: strOrNull(record.recordedAt, 'budget.recordedAt')
  });
}

function parseStop(raw: unknown): SwarmRunStop | null {
  if (raw === null) return null;
  const record = obj(raw, 'stop');
  onlyKeys(record, ['code', 'reason', 'humanGate', 'recordedAt'], 'stop');
  if (typeof record.humanGate !== 'boolean') {
    corrupt('stop.humanGate', 'stop.humanGate must be a boolean.');
  }
  return Object.freeze({
    code: nonEmptyStr(record.code, 'stop.code'),
    reason: nonEmptyStr(record.reason, 'stop.reason'),
    humanGate: record.humanGate,
    recordedAt: nonEmptyStr(record.recordedAt, 'stop.recordedAt')
  });
}

export class SwarmRunCheckpoint {
  public readonly schemaVersion = SWARM_SCHEMA_VERSION;
  public readonly runKey: string;
  public readonly milestone: SwarmRunMilestone;
  public readonly mode: SwarmExecutionMode;
  public readonly collectorBranch: string | null;
  public readonly baseBranch: string;
  public readonly queueOrder: readonly number[];
  public readonly budget: SwarmRunBudget;
  public readonly stop: SwarmRunStop | null;
  public readonly startedAt: string;
  public readonly updatedAt: string;

  private constructor(props: SwarmRunCheckpointProps) {
    this.runKey = props.runKey;
    this.milestone = props.milestone;
    this.mode = props.mode;
    this.collectorBranch = props.collectorBranch;
    this.baseBranch = props.baseBranch;
    this.queueOrder = props.queueOrder;
    this.budget = props.budget;
    this.stop = props.stop;
    this.startedAt = props.startedAt;
    this.updatedAt = props.updatedAt;
    Object.freeze(this);
  }

  public static parse(raw: unknown): SwarmRunCheckpoint {
    const record = obj(raw, 'run');
    onlyKeys(
      record,
      [
        'schemaVersion',
        'runKey',
        'milestone',
        'mode',
        'collectorBranch',
        'baseBranch',
        'queueOrder',
        'budget',
        'stop',
        'startedAt',
        'updatedAt'
      ],
      'run'
    );
    if (record.schemaVersion !== SWARM_SCHEMA_VERSION) {
      corrupt(
        'schemaVersion',
        `Unsupported swarm run schemaVersion '${String(record.schemaVersion)}'.`
      );
    }
    if (
      typeof record.mode !== 'string' ||
      !(SWARM_EXECUTION_MODES as readonly string[]).includes(record.mode)
    ) {
      corrupt('mode', `Invalid swarm mode '${String(record.mode)}'.`);
    }
    if (!Array.isArray(record.queueOrder)) {
      corrupt('queueOrder', 'queueOrder must be an array of positive integers.');
    }
    const queueOrder = Object.freeze(
      record.queueOrder.map((entry, index) => positiveInt(entry, `queueOrder[${index}]`))
    );
    return new SwarmRunCheckpoint({
      runKey: nonEmptyStr(record.runKey, 'runKey'),
      milestone: parseMilestone(record.milestone),
      mode: record.mode as SwarmExecutionMode,
      collectorBranch: strOrNull(record.collectorBranch, 'collectorBranch'),
      baseBranch: nonEmptyStr(record.baseBranch, 'baseBranch'),
      queueOrder,
      budget: parseBudget(record.budget),
      stop: parseStop(record.stop),
      startedAt: nonEmptyStr(record.startedAt, 'startedAt'),
      updatedAt: nonEmptyStr(record.updatedAt, 'updatedAt')
    });
  }

  public static initial(input: {
    readonly runKey: string;
    readonly milestone: SwarmRunMilestone;
    readonly mode: SwarmExecutionMode;
    readonly collectorBranch: string | null;
    readonly baseBranch: string;
    readonly queueOrder: readonly number[];
    readonly tokenBudget: number;
    readonly now?: Date | string;
  }): SwarmRunCheckpoint {
    const timestamp = isoNow(input.now ?? new Date());
    return new SwarmRunCheckpoint({
      runKey: input.runKey,
      milestone: Object.freeze({ number: input.milestone.number, title: input.milestone.title }),
      mode: input.mode,
      collectorBranch: input.collectorBranch,
      baseBranch: input.baseBranch,
      queueOrder: Object.freeze([...input.queueOrder]),
      budget: Object.freeze({
        tokenBudget: input.tokenBudget,
        spentTokens: 0,
        exhausted: false,
        recordedAt: null
      }),
      stop: null,
      startedAt: timestamp,
      updatedAt: timestamp
    });
  }

  public toJSON(): Record<string, unknown> {
    return {
      schemaVersion: this.schemaVersion,
      runKey: this.runKey,
      milestone: { number: this.milestone.number, title: this.milestone.title },
      mode: this.mode,
      collectorBranch: this.collectorBranch,
      baseBranch: this.baseBranch,
      queueOrder: [...this.queueOrder],
      budget: { ...this.budget },
      stop: this.stop ? { ...this.stop } : null,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt
    };
  }

  public withBudget(
    patch: Partial<SwarmRunBudget>,
    now?: Date | string
  ): SwarmRunCheckpoint {
    const budget = Object.freeze({
      tokenBudget: patch.tokenBudget ?? this.budget.tokenBudget,
      spentTokens: patch.spentTokens ?? this.budget.spentTokens,
      exhausted: patch.exhausted ?? this.budget.exhausted,
      recordedAt:
        patch.recordedAt !== undefined ? patch.recordedAt : this.budget.recordedAt
    });
    return new SwarmRunCheckpoint({
      runKey: this.runKey,
      milestone: this.milestone,
      mode: this.mode,
      collectorBranch: this.collectorBranch,
      baseBranch: this.baseBranch,
      queueOrder: this.queueOrder,
      budget,
      stop: this.stop,
      startedAt: this.startedAt,
      updatedAt: now !== undefined ? isoNow(now) : this.updatedAt
    });
  }

  public withStop(
    stop: SwarmRunStop | null,
    now?: Date | string
  ): SwarmRunCheckpoint {
    return new SwarmRunCheckpoint({
      runKey: this.runKey,
      milestone: this.milestone,
      mode: this.mode,
      collectorBranch: this.collectorBranch,
      baseBranch: this.baseBranch,
      queueOrder: this.queueOrder,
      budget: this.budget,
      stop: stop ? Object.freeze({ ...stop }) : null,
      startedAt: this.startedAt,
      updatedAt: now !== undefined ? isoNow(now) : this.updatedAt
    });
  }
}

export interface SwarmIssueWorkerRecordProps {
  readonly runKey: string;
  readonly issue: number;
  readonly status: SwarmIssueRunStatus;
  readonly attempt: number;
  readonly dependsOn: readonly number[];
  readonly lease: StageLeaseSerialized | null;
  readonly workerId: string | null;
  readonly worktreePath: string | null;
  readonly taskCheckpointPath: string | null;
  readonly workerCheckpointPath: string;
  readonly dispatchedAt: string | null;
  readonly updatedAt: string;
  readonly lastError: string | null;
}

export interface SwarmIssueWorkerPatch {
  readonly status?: SwarmIssueRunStatus;
  readonly attempt?: number;
  readonly dependsOn?: readonly number[];
  readonly lease?: StageLease | StageLeaseSerialized | null;
  readonly workerId?: string | null;
  readonly worktreePath?: string | null;
  readonly taskCheckpointPath?: string | null;
  readonly workerCheckpointPath?: string;
  readonly dispatchedAt?: string | null;
  readonly lastError?: string | null;
}

function parseWorkerStatus(raw: unknown): SwarmIssueRunStatus {
  if (
    typeof raw !== 'string' ||
    !(ISSUE_RUN_STATUSES as readonly string[]).includes(raw)
  ) {
    corrupt('status', `Invalid swarm issue status '${String(raw)}'.`);
  }
  return raw as SwarmIssueRunStatus;
}

function parseLease(raw: unknown): StageLeaseSerialized | null {
  if (raw === null) return null;
  const lease = StageLease.fromJSON(raw);
  if (!lease) corrupt('lease', 'lease must be null or a valid stage lease.');
  return lease.toJSON();
}

export class SwarmIssueWorkerRecord {
  public readonly schemaVersion = SWARM_SCHEMA_VERSION;
  public readonly runKey: string;
  public readonly issue: number;
  public readonly status: SwarmIssueRunStatus;
  public readonly attempt: number;
  public readonly dependsOn: readonly number[];
  public readonly lease: StageLeaseSerialized | null;
  public readonly workerId: string | null;
  public readonly worktreePath: string | null;
  public readonly taskCheckpointPath: string | null;
  public readonly workerCheckpointPath: string;
  public readonly dispatchedAt: string | null;
  public readonly updatedAt: string;
  public readonly lastError: string | null;

  private constructor(props: SwarmIssueWorkerRecordProps) {
    this.runKey = props.runKey;
    this.issue = props.issue;
    this.status = props.status;
    this.attempt = props.attempt;
    this.dependsOn = props.dependsOn;
    this.lease = props.lease;
    this.workerId = props.workerId;
    this.worktreePath = props.worktreePath;
    this.taskCheckpointPath = props.taskCheckpointPath;
    this.workerCheckpointPath = props.workerCheckpointPath;
    this.dispatchedAt = props.dispatchedAt;
    this.updatedAt = props.updatedAt;
    this.lastError = props.lastError;
    Object.freeze(this);
  }

  public static parse(raw: unknown): SwarmIssueWorkerRecord {
    const record = obj(raw, 'issue');
    onlyKeys(
      record,
      [
        'schemaVersion',
        'runKey',
        'issue',
        'status',
        'attempt',
        'dependsOn',
        'lease',
        'workerId',
        'worktreePath',
        'taskCheckpointPath',
        'workerCheckpointPath',
        'dispatchedAt',
        'updatedAt',
        'lastError'
      ],
      'issue'
    );
    if (record.schemaVersion !== SWARM_SCHEMA_VERSION) {
      corrupt(
        'schemaVersion',
        `Unsupported swarm issue schemaVersion '${String(record.schemaVersion)}'.`
      );
    }
    if (!Array.isArray(record.dependsOn)) {
      corrupt('dependsOn', 'dependsOn must be an array of positive integers.');
    }
    const dependsOn = Object.freeze(
      record.dependsOn.map((entry, index) => positiveInt(entry, `dependsOn[${index}]`))
    );
    return new SwarmIssueWorkerRecord({
      runKey: nonEmptyStr(record.runKey, 'runKey'),
      issue: positiveInt(record.issue, 'issue'),
      status: parseWorkerStatus(record.status),
      attempt: nonNegInt(record.attempt, 'attempt'),
      dependsOn,
      lease: parseLease(record.lease),
      workerId: strOrNull(record.workerId, 'workerId'),
      worktreePath: strOrNull(record.worktreePath, 'worktreePath'),
      taskCheckpointPath: strOrNull(record.taskCheckpointPath, 'taskCheckpointPath'),
      workerCheckpointPath: nonEmptyStr(record.workerCheckpointPath, 'workerCheckpointPath'),
      dispatchedAt: strOrNull(record.dispatchedAt, 'dispatchedAt'),
      updatedAt: nonEmptyStr(record.updatedAt, 'updatedAt'),
      lastError: strOrNull(record.lastError, 'lastError')
    });
  }

  public static initial(input: {
    readonly runKey: string;
    readonly issue: number;
    readonly dependsOn?: readonly number[];
    readonly workerCheckpointPath: string;
    readonly now?: Date | string;
  }): SwarmIssueWorkerRecord {
    const timestamp = isoNow(input.now ?? new Date());
    return new SwarmIssueWorkerRecord({
      runKey: input.runKey,
      issue: input.issue,
      status: 'PENDING',
      attempt: 0,
      dependsOn: Object.freeze([...(input.dependsOn ?? [])]),
      lease: null,
      workerId: null,
      worktreePath: null,
      taskCheckpointPath: null,
      workerCheckpointPath: input.workerCheckpointPath,
      dispatchedAt: null,
      updatedAt: timestamp,
      lastError: null
    });
  }

  public toJSON(): Record<string, unknown> {
    return {
      schemaVersion: this.schemaVersion,
      runKey: this.runKey,
      issue: this.issue,
      status: this.status,
      attempt: this.attempt,
      dependsOn: [...this.dependsOn],
      lease: this.lease ? { ...this.lease } : null,
      workerId: this.workerId,
      worktreePath: this.worktreePath,
      taskCheckpointPath: this.taskCheckpointPath,
      workerCheckpointPath: this.workerCheckpointPath,
      dispatchedAt: this.dispatchedAt,
      updatedAt: this.updatedAt,
      lastError: this.lastError
    };
  }

  public withPatch(
    patch: SwarmIssueWorkerPatch,
    now?: Date | string
  ): SwarmIssueWorkerRecord {
    let nextLease: StageLeaseSerialized | null;
    if (patch.lease === undefined) {
      nextLease = this.lease;
    } else if (patch.lease === null) {
      nextLease = null;
    } else {
      const parsed = StageLease.fromJSON(patch.lease);
      if (!parsed) {
        throw new ValidationError('lease', patch.lease, 'lease must be a valid stage lease.');
      }
      nextLease = parsed.toJSON();
    }
    return new SwarmIssueWorkerRecord({
      runKey: this.runKey,
      issue: this.issue,
      status: patch.status ?? this.status,
      attempt: patch.attempt ?? this.attempt,
      dependsOn: patch.dependsOn ? Object.freeze([...patch.dependsOn]) : this.dependsOn,
      lease: nextLease,
      workerId: patch.workerId !== undefined ? patch.workerId : this.workerId,
      worktreePath: patch.worktreePath !== undefined ? patch.worktreePath : this.worktreePath,
      taskCheckpointPath:
        patch.taskCheckpointPath !== undefined
          ? patch.taskCheckpointPath
          : this.taskCheckpointPath,
      workerCheckpointPath: patch.workerCheckpointPath ?? this.workerCheckpointPath,
      dispatchedAt:
        patch.dispatchedAt !== undefined ? patch.dispatchedAt : this.dispatchedAt,
      updatedAt: now !== undefined ? isoNow(now) : this.updatedAt,
      lastError: patch.lastError !== undefined ? patch.lastError : this.lastError
    });
  }

  public withStatus(status: SwarmIssueRunStatus, now?: Date | string): SwarmIssueWorkerRecord {
    return this.withPatch({ status }, now);
  }

  public withLease(
    lease: StageLease | StageLeaseSerialized | null,
    now?: Date | string
  ): SwarmIssueWorkerRecord {
    return this.withPatch({ lease }, now);
  }
}
