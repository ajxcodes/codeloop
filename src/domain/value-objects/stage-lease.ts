/**
 * codeloop - Stage Lease Value Object (issue #606)
 *
 * Pure, I/O-free, expiring lease attached to the current stage dispatch. A
 * lease is acquired by `codeloop next`, renewed by `codeloop lease heartbeat`,
 * reclaimed when it expires, and released when the stage advances or the
 * current directive stops being dispatchable.
 */

import { STAGES, StageName } from '../lifecycle-stages';
import { ValidationError } from '../errors';

export interface StageLeaseSerialized {
  readonly leaseId: string;
  readonly issue: number | null;
  readonly stage: StageName;
  readonly role: string;
  readonly attempt: number;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
}

export interface StageLeaseAcquireProps {
  readonly issue?: number | null;
  readonly stage: StageName | string;
  readonly role: string;
  readonly attempt: number;
  readonly now: string;
  readonly ttlSeconds: number;
}

const STAGE_VALUES: readonly string[] = Object.values(STAGES);

/** Deterministic, dependency-free 64-bit-ish lease id suffix. */
function deterministicLeaseId(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
    h2 = (h2 ^ (h2 >>> 13)) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function parseTimestamp(value: unknown, field: string): number {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(field, value, `Stage lease field '${field}' must be an ISO timestamp.`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new ValidationError(field, value, `Stage lease field '${field}' must be a parseable timestamp.`);
  }
  return ms;
}

function validateTtl(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ValidationError('ttlSeconds', value, 'Stage lease ttlSeconds must be a positive finite number.');
  }
  return value;
}

function validateRole(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError('role', value, 'Stage lease role must be a non-empty string.');
  }
  return value.trim();
}

function validateStage(value: unknown): StageName {
  if (typeof value !== 'string' || !STAGE_VALUES.includes(value)) {
    throw new ValidationError('stage', value, `Stage lease stage must be one of: ${STAGE_VALUES.join(', ')}.`);
  }
  return value as StageName;
}

function validateAttempt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ValidationError('attempt', value, 'Stage lease attempt must be a positive integer.');
  }
  return value;
}

function validateIssue(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError('issue', value, 'Stage lease issue must be a finite number or null.');
  }
  return value;
}

export class StageLease {
  public readonly leaseId: string;
  public readonly issue: number | null;
  public readonly stage: StageName;
  public readonly role: string;
  public readonly attempt: number;
  public readonly acquiredAt: string;
  public readonly heartbeatAt: string;
  public readonly expiresAt: string;
  public readonly ttlSeconds: number;

  constructor(props: StageLeaseSerialized) {
    const stage = validateStage(props?.stage);
    const role = validateRole(props?.role);
    const attempt = validateAttempt(props?.attempt);
    const ttlSeconds = validateTtl(props?.ttlSeconds);
    const issue = validateIssue(props?.issue);
    const acquiredMs = parseTimestamp(props?.acquiredAt, 'acquiredAt');
    const heartbeatMs = parseTimestamp(props?.heartbeatAt, 'heartbeatAt');
    const expiresMs = parseTimestamp(props?.expiresAt, 'expiresAt');
    if (expiresMs <= acquiredMs) {
      throw new ValidationError('expiresAt', props?.expiresAt, 'Stage lease expiresAt must be after acquiredAt.');
    }
    if (heartbeatMs < acquiredMs) {
      throw new ValidationError('heartbeatAt', props?.heartbeatAt, 'Stage lease heartbeatAt must not precede acquiredAt.');
    }
    const leaseId =
      typeof props?.leaseId === 'string' && props.leaseId.trim().length > 0
        ? props.leaseId.trim()
        : deterministicLeaseId(
            `${issue ?? 'none'}|${stage}|${role}|${attempt}|${new Date(acquiredMs).toISOString()}`
          );

    this.leaseId = leaseId;
    this.issue = issue;
    this.stage = stage;
    this.role = role;
    this.attempt = attempt;
    this.acquiredAt = new Date(acquiredMs).toISOString();
    this.heartbeatAt = new Date(heartbeatMs).toISOString();
    this.expiresAt = new Date(expiresMs).toISOString();
    this.ttlSeconds = ttlSeconds;
    Object.freeze(this);
  }

  public static acquire(props: StageLeaseAcquireProps): StageLease {
    const stage = validateStage(props?.stage);
    const role = validateRole(props?.role);
    const attempt = validateAttempt(props?.attempt);
    const ttlSeconds = validateTtl(props?.ttlSeconds);
    const issue = validateIssue(props?.issue);
    const nowMs = parseTimestamp(props?.now, 'now');
    const acquiredAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
    const leaseId = `lease-${deterministicLeaseId(
      `${issue ?? 'none'}|${stage}|${role}|${attempt}|${acquiredAt}`
    )}`;
    return new StageLease({
      leaseId,
      issue,
      stage,
      role,
      attempt,
      acquiredAt,
      heartbeatAt: acquiredAt,
      expiresAt,
      ttlSeconds
    });
  }

  /** Renews an unexpired lease: identity is frozen, timing moves forward. */
  public renew(now: string, ttlSeconds?: number): StageLease {
    const nowMs = parseTimestamp(now, 'now');
    const previousHeartbeatMs = Date.parse(this.heartbeatAt);
    if (nowMs < previousHeartbeatMs) {
      throw new ValidationError('now', now, 'Stage lease heartbeat cannot move backwards.');
    }
    const ttl = ttlSeconds === undefined ? this.ttlSeconds : validateTtl(ttlSeconds);
    return new StageLease({
      leaseId: this.leaseId,
      issue: this.issue,
      stage: this.stage,
      role: this.role,
      attempt: this.attempt,
      acquiredAt: this.acquiredAt,
      heartbeatAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttl * 1000).toISOString(),
      ttlSeconds: ttl
    });
  }

  public isExpired(now: string): boolean {
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) {
      return false;
    }
    return nowMs >= Date.parse(this.expiresAt);
  }

  public toJSON(): StageLeaseSerialized {
    return {
      leaseId: this.leaseId,
      issue: this.issue,
      stage: this.stage,
      role: this.role,
      attempt: this.attempt,
      acquiredAt: this.acquiredAt,
      heartbeatAt: this.heartbeatAt,
      expiresAt: this.expiresAt,
      ttlSeconds: this.ttlSeconds
    };
  }

  /** Fail-safe hydration: malformed persisted leases return null. */
  public static fromJSON(raw: unknown): StageLease | null {
    if (raw === null || raw === undefined) {
      return null;
    }
    if (raw instanceof StageLease) {
      return raw;
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.leaseId !== 'string' || record.leaseId.trim().length === 0) {
      return null;
    }
    try {
      return new StageLease({
        leaseId: record.leaseId,
        issue: (record.issue ?? null) as number | null,
        stage: record.stage as StageName,
        role: record.role as string,
        attempt: record.attempt as number,
        acquiredAt: record.acquiredAt as string,
        heartbeatAt: record.heartbeatAt as string,
        expiresAt: record.expiresAt as string,
        ttlSeconds: record.ttlSeconds as number
      });
    } catch {
      return null;
    }
  }
}
