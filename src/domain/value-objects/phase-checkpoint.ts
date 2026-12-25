/**
 * codeloop - PhaseCheckpoint Value Object (issue #593)
 *
 * Durable phase-level progress kept separately from per-issue checkpoints.
 * Persisted records are strict: an unknown version or malformed shape fails
 * closed with `corrupt_state`.
 */

import { PhaseOrchestrationError } from '../errors';
import type { PhaseDefinition } from './phase-definition';
import { PHASE_STOP_CODES } from './phase-constants';

export type PhaseStep =
  | 'ISSUE'
  | 'AWAIT_CHECKS'
  | 'MERGE'
  | 'SYNC'
  | 'RELEASE'
  | 'RELEASE_CHECKS'
  | 'RELEASE_MERGE'
  | 'VERIFY_RELEASE'
  | 'POST_RELEASE'
  | 'COMPLETE'
  | 'BLOCKED';

export type PhaseIssueStatus =
  | 'PENDING'
  | 'ACTIVE'
  | 'CHECKS_PENDING'
  | 'CHECKS_PASSED'
  | 'CHECKS_FAILED'
  | 'PR_OPEN'
  | 'MERGED'
  | 'SYNCED'
  | 'BLOCKED';

export type PhaseChecksResult =
  | null
  | 'pending'
  | 'passed'
  | 'failed'
  | 'none'
  | 'timed_out'
  | 'infra_error';

export interface PhaseIssueSummary {
  readonly issue: number;
  readonly status: PhaseIssueStatus;
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly headSha: string | null;
  readonly baseBranch: string | null;
  readonly headBranch: string | null;
  readonly mergeCommit: string | null;
  readonly checksResult: PhaseChecksResult;
  readonly checksStartedAt: string | null;
  readonly checksDetail: string | null;
  readonly commentGraceStartedAt?: string | null;
  readonly triageRounds: number;
  readonly reviewRounds: number;
  readonly stopReason: string | null;
}

export type PhaseReleaseStatus =
  | 'PENDING'
  | 'PR_OPEN'
  | 'CHECKS_PENDING'
  | 'CHECKS_PASSED'
  | 'CHECKS_FAILED'
  | 'MERGED'
  | 'VERIFIED'
  | 'BLOCKED';

export interface PhaseReleaseSummary {
  readonly status: PhaseReleaseStatus;
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly headSha: string | null;
  readonly mergeCommit: string | null;
  readonly label: string | null;
  readonly targetVersion: string | null;
  readonly tagName: string | null;
  readonly tagSha: string | null;
  readonly verifiedVersion: string | null;
  readonly verificationEvidence: string | null;
  readonly tagObservedAt: string | null;
  readonly checksStartedAt?: string | null;
  readonly stopReason: string | null;
}

export type PhasePostReleaseStatus = 'PENDING' | 'IN_PROGRESS' | 'PASSED' | 'FAILED' | 'BLOCKED';
export type PhaseCheckRecordStatus = 'pending' | 'passed' | 'failed' | 'skipped' | 'blocked';

export interface PhasePostReleaseCheckRecord {
  readonly id: string;
  readonly status: PhaseCheckRecordStatus;
  readonly reason: string | null;
  readonly evidence: string | null;
  readonly recordedAt: string | null;
}

export interface PhasePostReleaseSummary {
  readonly status: PhasePostReleaseStatus;
  readonly checks: readonly PhasePostReleaseCheckRecord[];
}

export interface PhaseStopRecord {
  readonly code: string;
  readonly reason: string;
  readonly humanGate: boolean;
  readonly recordedAt: string;
}

export interface PhaseReportingState {
  readonly lastProgressIssue: number | null;
  readonly lastProgressMergeCommit: string | null;
  readonly finalSummaryPosted: boolean;
}

export interface PhaseCheckpointProps {
  readonly schemaVersion: 1;
  readonly phaseId: string;
  readonly definitionPath: string;
  readonly collectorBranch: string;
  readonly baseBranch: string;
  readonly currentStep: PhaseStep;
  readonly currentIssueIndex: number;
  readonly issues: readonly PhaseIssueSummary[];
  readonly release: PhaseReleaseSummary;
  readonly postRelease: PhasePostReleaseSummary;
  readonly stop: PhaseStopRecord | null;
  readonly reporting: PhaseReportingState;
  readonly startedAt: string;
  readonly updatedAt: string;
}

const STEPS: readonly PhaseStep[] = [
  'ISSUE',
  'AWAIT_CHECKS',
  'MERGE',
  'SYNC',
  'RELEASE',
  'RELEASE_CHECKS',
  'RELEASE_MERGE',
  'VERIFY_RELEASE',
  'POST_RELEASE',
  'COMPLETE',
  'BLOCKED'
];
const ISSUE_STATUSES: readonly PhaseIssueStatus[] = [
  'PENDING',
  'ACTIVE',
  'CHECKS_PENDING',
  'CHECKS_PASSED',
  'CHECKS_FAILED',
  'PR_OPEN',
  'MERGED',
  'SYNCED',
  'BLOCKED'
];
const CHECKS_RESULTS: readonly PhaseChecksResult[] = [
  null,
  'pending',
  'passed',
  'failed',
  'none',
  'timed_out',
  'infra_error'
];
const RELEASE_STATUSES: readonly PhaseReleaseStatus[] = [
  'PENDING',
  'PR_OPEN',
  'CHECKS_PENDING',
  'CHECKS_PASSED',
  'CHECKS_FAILED',
  'MERGED',
  'VERIFIED',
  'BLOCKED'
];
const POST_RELEASE_STATUSES: readonly PhasePostReleaseStatus[] = [
  'PENDING',
  'IN_PROGRESS',
  'PASSED',
  'FAILED',
  'BLOCKED'
];
const CHECK_RECORD_STATUSES: readonly PhaseCheckRecordStatus[] = [
  'pending',
  'passed',
  'failed',
  'skipped',
  'blocked'
];

function corrupt(path: string, reason: string): never {
  throw new PhaseOrchestrationError(PHASE_STOP_CODES.CORRUPT_STATE, reason, { path });
}

function isObj(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function obj(value: unknown, path: string): Record<string, unknown> {
  if (!isObj(value)) corrupt(path, `${path} must be an object.`);
  return value;
}

function onlyKeys(record: Record<string, unknown>, keys: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) corrupt(`${path}.${key}`, `Unknown field '${key}' at ${path}.`);
  }
}

function str(value: unknown, path: string, nullable: boolean): string | null {
  if (value === null) {
    if (nullable) return null;
    corrupt(path, `${path} must be a string.`);
  }
  if (typeof value !== 'string') corrupt(path, `${path} must be a string${nullable ? ' or null' : ''}.`);
  return value;
}

function num(value: unknown, path: string, nullable: boolean): number | null {
  if (value === null) {
    if (nullable) return null;
    corrupt(path, `${path} must be a number.`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    corrupt(path, `${path} must be a non-negative number${nullable ? ' or null' : ''}.`);
  }
  return value;
}

function nonNegInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    corrupt(path, `${path} must be a non-negative integer.`);
  }
  return value;
}

function oneOf<T>(value: unknown, allowed: readonly T[], path: string): T {
  if (!allowed.includes(value as T)) {
    corrupt(path, `${path} has invalid value '${String(value)}'.`);
  }
  return value as T;
}

function parseIssueSummary(raw: unknown, index: number): PhaseIssueSummary {
  const path = `issues[${index}]`;
  const o = obj(raw, path);
  onlyKeys(
    o,
    [
      'issue',
      'status',
      'prNumber',
      'prUrl',
      'headSha',
      'baseBranch',
      'headBranch',
      'mergeCommit',
      'checksResult',
      'checksStartedAt',
      'checksDetail',
      'commentGraceStartedAt',
      'triageRounds',
      'reviewRounds',
      'stopReason'
    ],
    path
  );
  const issue = o.issue;
  if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0) {
    corrupt(`${path}.issue`, `${path}.issue must be a positive integer.`);
  }
  return Object.freeze({
    issue: issue as number,
    status: oneOf(o.status, ISSUE_STATUSES, `${path}.status`),
    prNumber: num(o.prNumber, `${path}.prNumber`, true) as number | null,
    prUrl: str(o.prUrl, `${path}.prUrl`, true),
    headSha: str(o.headSha, `${path}.headSha`, true),
    baseBranch: str(o.baseBranch, `${path}.baseBranch`, true),
    headBranch: str(o.headBranch, `${path}.headBranch`, true),
    mergeCommit: str(o.mergeCommit, `${path}.mergeCommit`, true),
    checksResult: oneOf(o.checksResult, CHECKS_RESULTS, `${path}.checksResult`),
    checksStartedAt: str(o.checksStartedAt, `${path}.checksStartedAt`, true),
    checksDetail: str(o.checksDetail, `${path}.checksDetail`, true),
    ...(o.commentGraceStartedAt !== undefined
      ? { commentGraceStartedAt: str(o.commentGraceStartedAt, `${path}.commentGraceStartedAt`, true) }
      : {}),
    triageRounds: nonNegInt(o.triageRounds, `${path}.triageRounds`),
    reviewRounds: nonNegInt(o.reviewRounds, `${path}.reviewRounds`),
    stopReason: str(o.stopReason, `${path}.stopReason`, true)
  });
}

function parseReleaseSummary(raw: unknown): PhaseReleaseSummary {
  const path = 'release';
  const o = obj(raw, path);
  onlyKeys(
    o,
    [
      'status',
      'prNumber',
      'prUrl',
      'headSha',
      'mergeCommit',
      'label',
      'targetVersion',
      'tagName',
      'tagSha',
      'verifiedVersion',
      'verificationEvidence',
      'tagObservedAt',
      'checksStartedAt',
      'stopReason'
    ],
    path
  );
  return Object.freeze({
    status: oneOf(o.status, RELEASE_STATUSES, `${path}.status`),
    prNumber: num(o.prNumber, `${path}.prNumber`, true) as number | null,
    prUrl: str(o.prUrl, `${path}.prUrl`, true),
    headSha: str(o.headSha, `${path}.headSha`, true),
    mergeCommit: str(o.mergeCommit, `${path}.mergeCommit`, true),
    label: str(o.label, `${path}.label`, true),
    targetVersion: str(o.targetVersion, `${path}.targetVersion`, true),
    tagName: str(o.tagName, `${path}.tagName`, true),
    tagSha: str(o.tagSha, `${path}.tagSha`, true),
    verifiedVersion: str(o.verifiedVersion, `${path}.verifiedVersion`, true),
    verificationEvidence: str(o.verificationEvidence, `${path}.verificationEvidence`, true),
    tagObservedAt: str(o.tagObservedAt, `${path}.tagObservedAt`, true),
    ...(o.checksStartedAt !== undefined
      ? { checksStartedAt: str(o.checksStartedAt, `${path}.checksStartedAt`, true) }
      : {}),
    stopReason: str(o.stopReason, `${path}.stopReason`, true)
  });
}

function parsePostRelease(raw: unknown): PhasePostReleaseSummary {
  const o = obj(raw, 'postRelease');
  onlyKeys(o, ['status', 'checks'], 'postRelease');
  if (!Array.isArray(o.checks)) corrupt('postRelease.checks', 'postRelease.checks must be an array.');
  const checks = o.checks.map((entry, index) => {
    const path = `postRelease.checks[${index}]`;
    const c = obj(entry, path);
    onlyKeys(c, ['id', 'status', 'reason', 'evidence', 'recordedAt'], path);
    if (typeof c.id !== 'string' || c.id.length === 0) corrupt(`${path}.id`, `${path}.id must be a non-empty string.`);
    return Object.freeze({
      id: c.id as string,
      status: oneOf(c.status, CHECK_RECORD_STATUSES, `${path}.status`),
      reason: str(c.reason, `${path}.reason`, true),
      evidence: str(c.evidence, `${path}.evidence`, true),
      recordedAt: str(c.recordedAt, `${path}.recordedAt`, true)
    });
  });
  return Object.freeze({
    status: oneOf(o.status, POST_RELEASE_STATUSES, 'postRelease.status'),
    checks: Object.freeze(checks)
  });
}

function parseStop(raw: unknown): PhaseStopRecord | null {
  if (raw === null) return null;
  const o = obj(raw, 'stop');
  onlyKeys(o, ['code', 'reason', 'humanGate', 'recordedAt'], 'stop');
  if (typeof o.code !== 'string' || o.code.length === 0) corrupt('stop.code', 'stop.code must be a non-empty string.');
  if (typeof o.reason !== 'string') corrupt('stop.reason', 'stop.reason must be a string.');
  if (typeof o.humanGate !== 'boolean') corrupt('stop.humanGate', 'stop.humanGate must be a boolean.');
  if (typeof o.recordedAt !== 'string') corrupt('stop.recordedAt', 'stop.recordedAt must be a string.');
  return Object.freeze({
    code: o.code as string,
    reason: o.reason as string,
    humanGate: o.humanGate as boolean,
    recordedAt: o.recordedAt as string
  });
}

function parseReporting(raw: unknown): PhaseReportingState {
  const o = obj(raw, 'reporting');
  onlyKeys(o, ['lastProgressIssue', 'lastProgressMergeCommit', 'finalSummaryPosted'], 'reporting');
  const issue =
    o.lastProgressIssue === null ? null : nonNegInt(o.lastProgressIssue, 'reporting.lastProgressIssue');
  if (typeof o.finalSummaryPosted !== 'boolean') {
    corrupt('reporting.finalSummaryPosted', 'reporting.finalSummaryPosted must be a boolean.');
  }
  return Object.freeze({
    lastProgressIssue: (issue === null || issue === 0 ? null : issue) as number | null,
    lastProgressMergeCommit: str(o.lastProgressMergeCommit, 'reporting.lastProgressMergeCommit', true),
    finalSummaryPosted: o.finalSummaryPosted as boolean
  });
}

function isoNow(now: Date | string): string {
  if (typeof now === 'string') return now;
  return now.toISOString();
}

export class PhaseCheckpoint {
  public readonly schemaVersion = 1 as const;
  public readonly phaseId: string;
  public readonly definitionPath: string;
  public readonly collectorBranch: string;
  public readonly baseBranch: string;
  public readonly currentStep: PhaseStep;
  public readonly currentIssueIndex: number;
  public readonly issues: readonly PhaseIssueSummary[];
  public readonly release: PhaseReleaseSummary;
  public readonly postRelease: PhasePostReleaseSummary;
  public readonly stop: PhaseStopRecord | null;
  public readonly reporting: PhaseReportingState;
  public readonly startedAt: string;
  public readonly updatedAt: string;

  private constructor(props: PhaseCheckpointProps) {
    this.phaseId = props.phaseId;
    this.definitionPath = props.definitionPath;
    this.collectorBranch = props.collectorBranch;
    this.baseBranch = props.baseBranch;
    this.currentStep = props.currentStep;
    this.currentIssueIndex = props.currentIssueIndex;
    this.issues = props.issues;
    this.release = props.release;
    this.postRelease = props.postRelease;
    this.stop = props.stop;
    this.reporting = props.reporting;
    this.startedAt = props.startedAt;
    this.updatedAt = props.updatedAt;
    Object.freeze(this);
  }

  public static parse(raw: unknown): PhaseCheckpoint {
    const o = obj(raw, 'checkpoint');
    onlyKeys(
      o,
      [
        'schemaVersion',
        'phaseId',
        'definitionPath',
        'collectorBranch',
        'baseBranch',
        'currentStep',
        'currentIssueIndex',
        'issues',
        'release',
        'postRelease',
        'stop',
        'reporting',
        'startedAt',
        'updatedAt'
      ],
      'checkpoint'
    );
    if (o.schemaVersion !== 1) {
      corrupt('schemaVersion', `Unsupported phase checkpoint schemaVersion '${String(o.schemaVersion)}'.`);
    }
    for (const key of ['phaseId', 'definitionPath', 'collectorBranch', 'baseBranch', 'startedAt', 'updatedAt']) {
      if (typeof o[key] !== 'string' || (o[key] as string).length === 0) {
        corrupt(key, `${key} must be a non-empty string.`);
      }
    }
    if (!Array.isArray(o.issues)) corrupt('issues', 'issues must be an array.');
    const issues = Object.freeze(
      o.issues.map((entry, index) => parseIssueSummary(entry, index))
    );
    const currentIssueIndex = nonNegInt(o.currentIssueIndex, 'currentIssueIndex');
    return new PhaseCheckpoint({
      schemaVersion: 1,
      phaseId: o.phaseId as string,
      definitionPath: o.definitionPath as string,
      collectorBranch: o.collectorBranch as string,
      baseBranch: o.baseBranch as string,
      currentStep: oneOf(o.currentStep, STEPS, 'currentStep'),
      currentIssueIndex,
      issues,
      release: parseReleaseSummary(o.release),
      postRelease: parsePostRelease(o.postRelease),
      stop: parseStop(o.stop),
      reporting: parseReporting(o.reporting),
      startedAt: o.startedAt as string,
      updatedAt: o.updatedAt as string
    });
  }

  public static initial(
    definition: PhaseDefinition,
    definitionPath: string,
    now: Date | string = new Date()
  ): PhaseCheckpoint {
    const timestamp = isoNow(now);
    return new PhaseCheckpoint({
      schemaVersion: 1,
      phaseId: definition.id,
      definitionPath,
      collectorBranch: definition.collectorBranch,
      baseBranch: definition.baseBranch,
      currentStep: 'ISSUE',
      currentIssueIndex: 0,
      issues: Object.freeze(
        definition.issues.map((issue) =>
          Object.freeze({
            issue: issue.number,
            status: 'PENDING' as const,
            prNumber: null,
            prUrl: null,
            headSha: null,
            baseBranch: null,
            headBranch: null,
            mergeCommit: null,
            checksResult: null,
            checksStartedAt: null,
            checksDetail: null,
            commentGraceStartedAt: null,
            triageRounds: 0,
            reviewRounds: 0,
            stopReason: null
          })
        )
      ),
      release: Object.freeze({
        status: 'PENDING',
        prNumber: null,
        prUrl: null,
        headSha: null,
        mergeCommit: null,
        label: definition.release.expectedSemVerLabel,
        targetVersion: definition.release.targetVersion,
        tagName: null,
        tagSha: null,
        verifiedVersion: null,
        verificationEvidence: null,
        tagObservedAt: null,
        checksStartedAt: null,
        stopReason: null
      }),
      postRelease: Object.freeze({
        status: 'PENDING',
        checks: Object.freeze(
          definition.postRelease.checks.map((check) =>
            Object.freeze({
              id: check.id,
              status: 'pending' as const,
              reason: null,
              evidence: null,
              recordedAt: null
            })
          )
        )
      }),
      stop: null,
      reporting: Object.freeze({
        lastProgressIssue: null,
        lastProgressMergeCommit: null,
        finalSummaryPosted: false
      }),
      startedAt: timestamp,
      updatedAt: timestamp
    });
  }

  public toJSON(): Record<string, unknown> {
    return {
      schemaVersion: this.schemaVersion,
      phaseId: this.phaseId,
      definitionPath: this.definitionPath,
      collectorBranch: this.collectorBranch,
      baseBranch: this.baseBranch,
      currentStep: this.currentStep,
      currentIssueIndex: this.currentIssueIndex,
      issues: this.issues.map((issue) => ({
        ...issue,
        commentGraceStartedAt: issue.commentGraceStartedAt ?? null
      })),
      release: {
        ...this.release,
        checksStartedAt: this.release.checksStartedAt ?? null
      },
      postRelease: {
        status: this.postRelease.status,
        checks: this.postRelease.checks.map((check) => ({ ...check }))
      },
      stop: this.stop ? { ...this.stop } : null,
      reporting: { ...this.reporting },
      startedAt: this.startedAt,
      updatedAt: this.updatedAt
    };
  }

  private clone(patch: Partial<PhaseCheckpointProps>, now?: Date | string): PhaseCheckpoint {
    return new PhaseCheckpoint({
      schemaVersion: 1,
      phaseId: patch.phaseId ?? this.phaseId,
      definitionPath: patch.definitionPath ?? this.definitionPath,
      collectorBranch: patch.collectorBranch ?? this.collectorBranch,
      baseBranch: patch.baseBranch ?? this.baseBranch,
      currentStep: patch.currentStep ?? this.currentStep,
      currentIssueIndex: patch.currentIssueIndex ?? this.currentIssueIndex,
      issues: patch.issues ?? this.issues,
      release: patch.release ?? this.release,
      postRelease: patch.postRelease ?? this.postRelease,
      stop: patch.stop !== undefined ? patch.stop : this.stop,
      reporting: patch.reporting ?? this.reporting,
      startedAt: this.startedAt,
      updatedAt: now !== undefined ? isoNow(now) : this.updatedAt
    });
  }

  public withStep(step: PhaseStep, issueIndex?: number, now?: Date | string): PhaseCheckpoint {
    const nextIndex = issueIndex !== undefined ? issueIndex : this.currentIssueIndex;
    if (!Number.isInteger(nextIndex) || nextIndex < 0) {
      corrupt('currentIssueIndex', 'currentIssueIndex must be a non-negative integer.');
    }
    return this.clone({ currentStep: step, currentIssueIndex: nextIndex }, now);
  }

  public withIssue(index: number, patch: Partial<PhaseIssueSummary>, now?: Date | string): PhaseCheckpoint {
    if (!Number.isInteger(index) || index < 0 || index >= this.issues.length) {
      corrupt('issues', `Issue index ${index} is out of range.`);
    }
    const next = this.issues.map((issue, i) =>
      i === index ? Object.freeze({ ...issue, ...patch }) : issue
    );
    return this.clone({ issues: Object.freeze(next) }, now);
  }

  public withRelease(patch: Partial<PhaseReleaseSummary>, now?: Date | string): PhaseCheckpoint {
    return this.clone({ release: Object.freeze({ ...this.release, ...patch }) }, now);
  }

  public withPostRelease(
    patch: Partial<PhasePostReleaseSummary>,
    now?: Date | string
  ): PhaseCheckpoint {
    return this.clone(
      { postRelease: Object.freeze({ ...this.postRelease, ...patch }) },
      now
    );
  }

  public withStop(stop: PhaseStopRecord | null, now?: Date | string): PhaseCheckpoint {
    return this.clone({ stop }, now);
  }

  public withReporting(
    patch: Partial<PhaseReportingState>,
    now?: Date | string
  ): PhaseCheckpoint {
    return this.clone(
      { reporting: Object.freeze({ ...this.reporting, ...patch }) },
      now
    );
  }
}
