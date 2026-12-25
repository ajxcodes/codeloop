/**
 * codeloop - CiWatch Value Object (issue #575)
 *
 * The recorded state of the post-PR CI watch: the head SHA it was measured
 * against, the latest normalized checks, when the watch started and completed,
 * and whether it timed out. Additive and optional in the checkpoint snapshot:
 * malformed records load as `null` and never throw.
 *
 * Pure domain value object: no filesystem, child processes, or network I/O.
 */

import { ValidationError } from '../errors';
import { isPlainObject } from './markdown';

export type CiWatchStatus =
  | 'pending'
  | 'passed'
  | 'failed'
  | 'none'
  | 'timed_out'
  | 'pr_missing'
  | 'pr_merged'
  | 'pr_closed';

export const CI_WATCH_STATUSES: readonly CiWatchStatus[] = Object.freeze([
  'pending',
  'passed',
  'failed',
  'none',
  'timed_out',
  'pr_missing',
  'pr_merged',
  'pr_closed'
]);

export interface CiCheckStatus {
  readonly name: string;
  readonly state: string;
  readonly bucket: string;
  readonly link: string | null;
  readonly completedAt: string | null;
}

export interface CiWatchSerialized {
  readonly headSha: string | null;
  readonly status: CiWatchStatus;
  readonly checks: readonly CiCheckStatus[];
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly timedOut: boolean;
  readonly fetchedAt?: string | null;
  readonly lastError?: string | null;
  readonly critique?: CiCritiqueState | null;
  readonly poll?: CiPollState | null;
}

export interface CiWatchProps {
  readonly headSha?: string | null;
  readonly status: CiWatchStatus;
  readonly checks?: readonly CiCheckStatus[];
  readonly startedAt: string;
  readonly completedAt?: string | null;
  readonly timedOut?: boolean;
  readonly fetchedAt?: string | null;
  readonly lastError?: string | null;
  readonly critique?: CiCritiqueState | null;
  readonly poll?: CiPollState | null;
}

/** Lifecycle status of the durable AWAIT_CI background polling job (issue #601). */
export type CiPollJobStatus = 'idle' | 'running' | 'completed' | 'timed_out' | 'stopped';

export const CI_POLL_JOB_STATUSES: readonly CiPollJobStatus[] = Object.freeze([
  'idle',
  'running',
  'completed',
  'timed_out',
  'stopped'
]);

/** Named Critique observation outcomes (issue #601). */
export type CiCritiqueStatus =
  | 'pending'
  | 'completed'
  | 'unavailable'
  | 'failed'
  | 'skipped'
  | 'cancelled'
  | 'timed_out';

export const CI_CRITIQUE_STATUSES: readonly CiCritiqueStatus[] = Object.freeze([
  'pending',
  'completed',
  'unavailable',
  'failed',
  'skipped',
  'cancelled',
  'timed_out'
]);

export type CiCritiqueOutcome =
  | 'critique_pending'
  | 'critique_clean'
  | 'critique_warnings'
  | 'critique_unavailable'
  | 'critique_failed'
  | 'critique_skipped'
  | 'critique_cancelled'
  | 'critique_timed_out';

export interface CiCritiqueState {
  readonly status: CiCritiqueStatus;
  readonly outcome: CiCritiqueOutcome | null;
  readonly checkName: string | null;
  readonly runUrl: string | null;
  readonly actionableCount: number;
  readonly skippedCount: number;
  readonly detail: string | null;
  readonly evaluatedAt: string | null;
}

export interface CiPollState {
  readonly jobId: string;
  readonly status: CiPollJobStatus;
  readonly outcome: string | null;
  readonly startedAt: string;
  readonly heartbeatAt: string;
  readonly leaseExpiresAt: string;
  readonly lastPollAt: string | null;
  readonly finishedAt: string | null;
  readonly stopReason: string | null;
  readonly attempts: number;
  readonly detail: string | null;
  readonly failedChecks: readonly string[];
}

/** Critique finding severities that require TRIAGE (issue #601). */
export const CI_ACTIONABLE_CRITIQUE_SEVERITIES: readonly string[] = Object.freeze([
  'critical',
  'error',
  'warning'
]);

/** Critique finding severities that are advisory and skipped (issue #601). */
export const CI_IGNORED_CRITIQUE_SEVERITIES: readonly string[] = Object.freeze([
  'suggestion',
  'info',
  'nit',
  'question',
  'general'
]);

export const CI_CRITIQUE_CHECK_NAME_PATTERN = /critique/i;

/** Named poll outcomes (issue #601). */
export const CI_POLL_OUTCOME_PENDING = 'pending' as const;
export const CI_POLL_OUTCOME_PASSED = 'passed' as const;
export const CI_POLL_OUTCOME_CI_FAILED = 'ci_failed' as const;
export const CI_POLL_OUTCOME_ACTIONABLE_FEEDBACK = 'actionable_feedback' as const;
export const CI_POLL_OUTCOME_CRITIQUE_UNAVAILABLE = 'critique_unavailable' as const;
export const CI_POLL_OUTCOME_CRITIQUE_FAILED = 'critique_failed' as const;
export const CI_POLL_OUTCOME_CRITIQUE_SKIPPED = 'critique_skipped' as const;
export const CI_POLL_OUTCOME_CRITIQUE_CANCELLED = 'critique_cancelled' as const;
export const CI_POLL_OUTCOME_CRITIQUE_TIMED_OUT = 'critique_timed_out' as const;
export const CI_POLL_OUTCOME_TIMED_OUT = 'timed_out' as const;
export const CI_POLL_OUTCOME_PR_MISSING = 'pr_missing' as const;
export const CI_POLL_OUTCOME_PR_MERGED = 'pr_merged' as const;
export const CI_POLL_OUTCOME_PR_CLOSED = 'pr_closed' as const;
export const CI_POLL_OUTCOME_NONE = 'none' as const;

export const CI_POLL_TERMINAL_OUTCOMES: readonly string[] = Object.freeze([
  CI_POLL_OUTCOME_PASSED,
  CI_POLL_OUTCOME_CI_FAILED,
  CI_POLL_OUTCOME_ACTIONABLE_FEEDBACK,
  CI_POLL_OUTCOME_CRITIQUE_UNAVAILABLE,
  CI_POLL_OUTCOME_CRITIQUE_FAILED,
  CI_POLL_OUTCOME_CRITIQUE_SKIPPED,
  CI_POLL_OUTCOME_CRITIQUE_CANCELLED,
  CI_POLL_OUTCOME_CRITIQUE_TIMED_OUT,
  CI_POLL_OUTCOME_TIMED_OUT,
  CI_POLL_OUTCOME_PR_MISSING,
  CI_POLL_OUTCOME_PR_MERGED,
  CI_POLL_OUTCOME_PR_CLOSED,
  CI_POLL_OUTCOME_NONE
]);

function isCiWatchStatus(value: unknown): value is CiWatchStatus {
  return (
    typeof value === 'string' &&
    (CI_WATCH_STATUSES as readonly string[]).includes(value)
  );
}

/** Normalizes a GitHub check record (or persisted record) to `CiCheckStatus[]`. */
export function normaliseCiChecks(raw: unknown): CiCheckStatus[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const checks: CiCheckStatus[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      continue;
    }
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const state = typeof entry.state === 'string' ? entry.state.trim() : '';
    const bucketRaw =
      typeof entry.bucket === 'string' && entry.bucket.trim().length > 0
        ? entry.bucket.trim().toLowerCase()
        : inferBucketFromState(state);
    if (!name && !state && !bucketRaw) {
      continue;
    }
    checks.push(
      Object.freeze({
        name: name || '(unnamed)',
        state: state || 'UNKNOWN',
        bucket: bucketRaw || 'pending',
        link:
          typeof entry.link === 'string' && entry.link.trim().length > 0
            ? entry.link.trim()
            : null,
        completedAt:
          typeof entry.completedAt === 'string' && entry.completedAt.trim().length > 0
            ? entry.completedAt.trim()
            : null
      })
    );
  }
  return checks;
}

/** Check conclusions that count as a failing CI check (issue #578). */
export const CI_FAILING_CONCLUSIONS = Object.freeze([
  'failure',
  'timed_out',
  'action_required'
] as const);

/** Check conclusions that are terminal but NEVER a failure (issue #578). */
export const CI_IGNORED_CONCLUSIONS = Object.freeze([
  'cancelled',
  'skipped',
  'neutral'
] as const);

/**
 * Pure failing-check rule (issue #578): ONLY a completed check whose
 * conclusion is `failure`, `timed_out` or `action_required` is failing.
 * In-progress checks and cancelled/skipped/neutral checks are ignored.
 */
export function isFailingCiConclusion(status: string, conclusion: string): boolean {
  const normalizedStatus = typeof status === 'string' ? status.trim().toLowerCase() : '';
  const normalizedConclusion =
    typeof conclusion === 'string' ? conclusion.trim().toLowerCase() : '';
  return (
    normalizedStatus === 'completed' &&
    (CI_FAILING_CONCLUSIONS as readonly string[]).includes(normalizedConclusion)
  );
}

function inferBucketFromState(state: string): string {
  const normalized = state.trim().toUpperCase();
  if (normalized === 'SUCCESS' || normalized === 'PASS' || normalized === 'PASSED') {
    return 'pass';
  }
  if (
    normalized === 'FAILURE' ||
    normalized === 'FAIL' ||
    normalized === 'FAILED' ||
    normalized === 'ERROR' ||
    normalized === 'TIMED_OUT' ||
    normalized === 'TIMEDOUT' ||
    normalized === 'ACTION_REQUIRED' ||
    normalized === 'ACTIONREQUIRED'
  ) {
    return 'fail';
  }
  if (normalized === 'SKIPPED' || normalized === 'SKIPPING' || normalized === 'NEUTRAL') {
    return 'skipping';
  }
  if (normalized === 'CANCELLED' || normalized === 'CANCELED' || normalized === 'CANCEL') {
    return 'cancel';
  }
  return 'pending';
}

export const CI_TERMINAL_BUCKETS: readonly string[] = Object.freeze([
  'pass',
  'fail',
  'skipping',
  'cancel'
]);

export const CI_FAILURE_BUCKETS: readonly string[] = Object.freeze(['fail']);

export function isTerminalCiBucket(bucket: string): boolean {
  return CI_TERMINAL_BUCKETS.includes(String(bucket || '').toLowerCase());
}

export function isFailureCiBucket(bucket: string): boolean {
  return CI_FAILURE_BUCKETS.includes(String(bucket || '').toLowerCase());
}

export function hasPendingCiBucket(checks: readonly CiCheckStatus[]): boolean {
  return (Array.isArray(checks) ? checks : []).some(
    (check) => !isTerminalCiBucket(check.bucket)
  );
}

/**
 * The normalized GitHub check-status record returned by the gateway port.
 * Structurally identical to `CiCheckStatus`.
 */
export type GitHubCheckStatusRecord = CiCheckStatus;

function normaliseSeverity(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** True when a Critique severity is advisory and never routes to TRIAGE. */
export function isIgnoredCritiqueSeverity(value: unknown): boolean {
  const severity = normaliseSeverity(value);
  return (
    severity.length > 0 && CI_IGNORED_CRITIQUE_SEVERITIES.includes(severity)
  );
}

/**
 * True when a Critique severity needs action (warning or higher). Unknown
 * severities are fail-closed actionable and never silently ignored.
 */
export function isActionableCritiqueSeverity(value: unknown): boolean {
  const severity = normaliseSeverity(value);
  if (severity.length === 0) {
    return false;
  }
  return !isIgnoredCritiqueSeverity(severity);
}

/** Whether a check name is the Critique review workflow (case-insensitive). */
export function isCritiqueCheckName(name: string): boolean {
  return typeof name === 'string' && CI_CRITIQUE_CHECK_NAME_PATTERN.test(name);
}

export interface CiCritiqueCheckStatus {
  readonly status: CiCritiqueStatus;
  readonly checkName: string | null;
  readonly runUrl: string | null;
  readonly detail: string | null;
}

/** Classifies the Critique check(s) in a normalized check list (issue #601). */
export function critiqueCheckStatusFor(
  checks: readonly CiCheckStatus[]
): CiCritiqueCheckStatus {
  const critiqueChecks = (Array.isArray(checks) ? checks : []).filter((check) =>
    isCritiqueCheckName(check.name)
  );
  if (critiqueChecks.length === 0) {
    return {
      status: 'unavailable',
      checkName: null,
      runUrl: null,
      detail: 'No Critique review check is present on the pull request'
    };
  }
  const pending = critiqueChecks.find((check) => !isTerminalCiBucket(check.bucket));
  if (pending) {
    return {
      status: 'pending',
      checkName: pending.name,
      runUrl: pending.link,
      detail: `Critique check ${pending.name} is not complete (state=${pending.state})`
    };
  }
  const pick = (
    status: CiCritiqueStatus,
    predicate: (check: CiCheckStatus) => boolean
  ): CiCritiqueCheckStatus => {
    const matched = critiqueChecks.find(predicate);
    if (!matched) {
      return {
        status: 'unavailable',
        checkName: null,
        runUrl: null,
        detail: 'No Critique review check matched'
      };
    }
    return {
      status,
      checkName: matched.name,
      runUrl: matched.link,
      detail: `Critique check ${matched.name} ${status} (state=${matched.state}${matched.link ? `, ${matched.link}` : ''})`
    };
  };
  const failed = critiqueChecks.find((check) => isFailureCiBucket(check.bucket));
  if (failed) {
    return pick('failed', (check) => check === failed);
  }
  const skipped = critiqueChecks.find((check) => check.bucket === 'skipping');
  if (skipped) {
    return pick('skipped', (check) => check === skipped);
  }
  const cancelled = critiqueChecks.find((check) => check.bucket === 'cancel');
  if (cancelled) {
    return pick('cancelled', (check) => check === cancelled);
  }
  return pick('completed', (check) => check.bucket === 'pass');
}

/** Deterministic id of the durable AWAIT_CI polling job (issue #601). */
export function ciPollJobId(issue: number, headSha: string | null): string {
  const sha =
    typeof headSha === 'string'
      ? headSha
          .trim()
          .replace(/[^A-Za-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '')
      : '';
  return `ci-poll:${issue}:${sha.length > 0 ? sha : 'unborn'}`;
}

/** True when a named poll outcome is terminal (no further polling needed). */
export function isTerminalCiPollOutcome(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (CI_POLL_TERMINAL_OUTCOMES as readonly string[]).includes(value)
  );
}

function isCiPollJobStatus(value: unknown): value is CiPollJobStatus {
  return (
    typeof value === 'string' &&
    (CI_POLL_JOB_STATUSES as readonly string[]).includes(value)
  );
}

function isCiCritiqueStatus(value: unknown): value is CiCritiqueStatus {
  return (
    typeof value === 'string' &&
    (CI_CRITIQUE_STATUSES as readonly string[]).includes(value)
  );
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function normaliseCritiqueState(raw: unknown): CiCritiqueState | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  if (!isCiCritiqueStatus(raw.status)) {
    return null;
  }
  return Object.freeze({
    status: raw.status,
    outcome: optionalString(raw.outcome) as CiCritiqueOutcome | null,
    checkName: optionalString(raw.checkName),
    runUrl: optionalString(raw.runUrl),
    actionableCount:
      typeof raw.actionableCount === 'number' && Number.isFinite(raw.actionableCount)
        ? Math.max(0, raw.actionableCount)
        : 0,
    skippedCount:
      typeof raw.skippedCount === 'number' && Number.isFinite(raw.skippedCount)
        ? Math.max(0, raw.skippedCount)
        : 0,
    detail: optionalString(raw.detail),
    evaluatedAt: optionalString(raw.evaluatedAt)
  });
}

function normalisePollState(raw: unknown): CiPollState | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const jobId = optionalString(raw.jobId);
  if (!jobId || !isCiPollJobStatus(raw.status)) {
    return null;
  }
  const startedAt = optionalString(raw.startedAt);
  const heartbeatAt = optionalString(raw.heartbeatAt);
  const leaseExpiresAt = optionalString(raw.leaseExpiresAt);
  if (!startedAt || !heartbeatAt || !leaseExpiresAt) {
    return null;
  }
  const failedChecks = Array.isArray(raw.failedChecks)
    ? raw.failedChecks.filter((item): item is string => typeof item === 'string')
    : [];
  return Object.freeze({
    jobId,
    status: raw.status,
    outcome: optionalString(raw.outcome),
    startedAt,
    heartbeatAt,
    leaseExpiresAt,
    lastPollAt: optionalString(raw.lastPollAt),
    finishedAt: optionalString(raw.finishedAt),
    stopReason: optionalString(raw.stopReason),
    attempts:
      typeof raw.attempts === 'number' && Number.isFinite(raw.attempts)
        ? Math.max(0, Math.floor(raw.attempts))
        : 0,
    detail: optionalString(raw.detail),
    failedChecks: Object.freeze(failedChecks)
  });
}

export class CiWatch {
  public readonly headSha: string | null;
  public readonly status: CiWatchStatus;
  public readonly checks: readonly CiCheckStatus[];
  public readonly startedAt: string;
  public readonly completedAt: string | null;
  public readonly timedOut: boolean;
  public readonly fetchedAt: string | null;
  public readonly lastError: string | null;
  public readonly critique: CiCritiqueState | null;
  public readonly poll: CiPollState | null;

  constructor(props: CiWatchProps) {
    if (!props || typeof props !== 'object') {
      throw new ValidationError('props', props, 'CiWatch props must be an object.');
    }
    if (!isCiWatchStatus(props.status)) {
      throw new ValidationError(
        'status',
        props.status,
        `Invalid CI watch status '${String(props.status)}'.`
      );
    }
    const startedAt = typeof props.startedAt === 'string' ? props.startedAt.trim() : '';
    if (!startedAt || Number.isNaN(Date.parse(startedAt))) {
      throw new ValidationError(
        'startedAt',
        props.startedAt,
        'CI watch startedAt must be a parseable ISO timestamp.'
      );
    }
    const headSha =
      typeof props.headSha === 'string' && props.headSha.trim().length > 0
        ? props.headSha.trim()
        : null;
    const completedAt =
      typeof props.completedAt === 'string' && props.completedAt.trim().length > 0
        ? props.completedAt.trim()
        : null;
    const fetchedAt =
      typeof props.fetchedAt === 'string' && props.fetchedAt.trim().length > 0
        ? props.fetchedAt.trim()
        : null;
    const lastError =
      typeof props.lastError === 'string' && props.lastError.trim().length > 0
        ? props.lastError.trim()
        : null;

    this.headSha = headSha;
    this.status = props.status;
    this.checks = Object.freeze(normaliseCiChecks(props.checks ?? []));
    this.startedAt = startedAt;
    this.completedAt = completedAt;
    this.timedOut = props.timedOut === true;
    this.fetchedAt = fetchedAt;
    this.lastError = lastError;
    this.critique = normaliseCritiqueState(props.critique ?? null);
    this.poll = normalisePollState(props.poll ?? null);

    Object.freeze(this);
  }

  public toJSON(): CiWatchSerialized {
    return {
      headSha: this.headSha,
      status: this.status,
      checks: this.checks,
      startedAt: this.startedAt,
      completedAt: this.completedAt,
      timedOut: this.timedOut,
      ...(this.fetchedAt !== null ? { fetchedAt: this.fetchedAt } : {}),
      ...(this.lastError !== null ? { lastError: this.lastError } : {}),
      ...(this.critique !== null ? { critique: this.critique } : {}),
      ...(this.poll !== null ? { poll: this.poll } : {})
    };
  }

  /**
   * Rebuilds a watch from a snapshot field. NEVER throws: legacy/malformed
   * records load as `null`.
   */
  public static fromJSON(json: unknown): CiWatch | null {
    if (!isPlainObject(json)) {
      return null;
    }
    if (!isCiWatchStatus(json.status)) {
      return null;
    }
    if (typeof json.startedAt !== 'string' || json.startedAt.trim().length === 0) {
      return null;
    }
    try {
      return new CiWatch({
        headSha:
          typeof json.headSha === 'string' ? json.headSha : json.headSha === null ? null : null,
        status: json.status,
        checks: normaliseCiChecks(json.checks),
        startedAt: json.startedAt,
        completedAt:
          typeof json.completedAt === 'string'
            ? json.completedAt
            : json.completedAt === null
              ? null
              : null,
        timedOut: json.timedOut === true,
        fetchedAt:
          typeof json.fetchedAt === 'string'
            ? json.fetchedAt
            : json.fetchedAt === null
              ? null
              : null,
        lastError:
          typeof json.lastError === 'string'
            ? json.lastError
            : json.lastError === null
              ? null
              : null,
        critique: normaliseCritiqueState(json.critique),
        poll: normalisePollState(json.poll)
      });
    } catch {
      return null;
    }
  }
}
