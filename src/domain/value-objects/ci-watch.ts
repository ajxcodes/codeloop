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
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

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

export class CiWatch {
  public readonly headSha: string | null;
  public readonly status: CiWatchStatus;
  public readonly checks: readonly CiCheckStatus[];
  public readonly startedAt: string;
  public readonly completedAt: string | null;
  public readonly timedOut: boolean;
  public readonly fetchedAt: string | null;
  public readonly lastError: string | null;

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
      ...(this.lastError !== null ? { lastError: this.lastError } : {})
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
              : null
      });
    } catch {
      return null;
    }
  }
}
