/**
 * codeloop - Stage Lease Application Service (issue #606)
 *
 * Coordinates lease configuration, heartbeat renewal, expiry evaluation and
 * the self-correction recovery payload returned when a lease is reclaimed.
 * Strictly application-layer: depends only on domain + ports.
 */

import {
  StateMachine,
  StageLease,
  StageLeaseSerialized,
  DEFAULT_CB_LEASE_TTL_SECONDS,
  DEFAULT_CB_MAX_LEASE_ABANDONS,
  ValidationError
} from '../domain';
import type { StateRepository } from '../ports';
import type { CodeLoopConfig } from '../ports';

export interface LeaseConfig {
  readonly leaseTtlSeconds: number;
  readonly maxLeaseAbandons: number;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Resolve lease settings from config, falling back to the domain defaults. */
export function resolveLeaseConfig(config?: Partial<CodeLoopConfig> | null): LeaseConfig {
  const circuitBreakers = config?.circuitBreakers;
  const leaseTtlSeconds = isPositiveFinite(circuitBreakers?.leaseTtlSeconds)
    ? circuitBreakers.leaseTtlSeconds
    : DEFAULT_CB_LEASE_TTL_SECONDS;
  const maxLeaseAbandons = isPositiveFinite(circuitBreakers?.maxLeaseAbandons)
    ? circuitBreakers.maxLeaseAbandons
    : DEFAULT_CB_MAX_LEASE_ABANDONS;
  return { leaseTtlSeconds, maxLeaseAbandons };
}

export interface LeaseEvaluation {
  readonly activeLease: StageLease | null;
  readonly expired: boolean;
  readonly now: string;
}

/** Evaluate the active lease against `now` (pure). */
export function evaluateActiveLease(
  sm: Pick<StateMachine, 'activeLease'>,
  now: string
): LeaseEvaluation {
  const activeLease = sm.activeLease ?? null;
  return {
    activeLease,
    expired: activeLease !== null && activeLease.isExpired(now),
    now
  };
}

export interface LeaseHeartbeatParams {
  readonly issue?: number | string | null;
  readonly workspaceDir?: string;
  readonly now?: string;
  readonly ttlSeconds?: number;
  readonly dryRun?: boolean;
}

export interface LeaseHeartbeatResult {
  readonly success: boolean;
  readonly renewed: boolean;
  readonly expired: boolean;
  readonly persisted: boolean;
  readonly dryRun: boolean;
  readonly lease: StageLeaseSerialized | null;
  readonly message: string;
}

export class LeaseHeartbeatUseCase {
  private readonly stateRepo: StateRepository;

  constructor(stateRepo: StateRepository) {
    this.stateRepo = stateRepo;
  }

  private scopedRepository(issue?: number | string | null): StateRepository {
    if (
      issue !== undefined &&
      issue !== null &&
      typeof this.stateRepo.forIssue === 'function'
    ) {
      try {
        return this.stateRepo.forIssue(issue);
      } catch {
        // Fall back to the repository already in hand.
      }
    }
    return this.stateRepo;
  }

  public async execute(params: LeaseHeartbeatParams = {}): Promise<LeaseHeartbeatResult> {
    const now = typeof params.now === 'string' && params.now.trim().length > 0
      ? params.now
      : new Date().toISOString();
    const dryRun = params.dryRun === true;
    const repo = this.scopedRepository(params.issue);
    const snapshot = await Promise.resolve(repo.load());
    if (!snapshot) {
      return {
        success: false,
        renewed: false,
        expired: false,
        persisted: false,
        dryRun,
        lease: null,
        message: 'No checkpoint found; nothing to renew.'
      };
    }

    const sm = StateMachine.fromSnapshot(snapshot);
    const lease = sm.activeLease;
    if (!lease) {
      return {
        success: false,
        renewed: false,
        expired: false,
        persisted: false,
        dryRun,
        lease: null,
        message: 'No active stage lease to renew.'
      };
    }

    if (lease.isExpired(now)) {
      return {
        success: false,
        renewed: false,
        expired: true,
        persisted: false,
        dryRun,
        lease: lease.toJSON(),
        message: `Stage lease ${lease.leaseId} has expired; a heartbeat cannot resurrect it. Run \`codeloop next\` to reclaim it.`
      };
    }

    const ttlSeconds =
      params.ttlSeconds !== undefined ? params.ttlSeconds : lease.ttlSeconds;
    if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw new ValidationError(
        'ttlSeconds',
        ttlSeconds,
        'Lease heartbeat ttlSeconds must be a positive finite number.'
      );
    }

    const renewedLease = lease.renew(now, ttlSeconds);
    if (dryRun) {
      return {
        success: true,
        renewed: true,
        expired: false,
        persisted: false,
        dryRun: true,
        lease: renewedLease.toJSON(),
        message: `Would renew stage lease ${renewedLease.leaseId} until ${renewedLease.expiresAt}.`
      };
    }

    sm.setActiveLease(renewedLease);
    await Promise.resolve(repo.save(sm.toSnapshot()));
    return {
      success: true,
      renewed: true,
      expired: false,
      persisted: true,
      dryRun: false,
      lease: renewedLease.toJSON(),
      message: `Renewed stage lease ${renewedLease.leaseId} until ${renewedLease.expiresAt}.`
    };
  }
}

const RECOVERY_DIAGNOSTIC_KEYS = [
  'selfCorrectionPayload',
  'gateTokens',
  'reviewTokens',
  'failureSnippet'
] as const;

function newestDiagnostic(sm: StateMachine, key: string): string | null {
  const history = sm.history;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const metadata = history[index].metadata;
    const value = metadata?.[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

/**
 * Builds the lease-recovery section for a re-dispatched directive (pure; never
 * mutates the checkpoint). The newest recorded last-good-state diagnostics are
 * carried verbatim so the fresh subagent knows what was abandoned and what
 * failed last time.
 */
export function buildLeaseRecoveryPayload(
  sm: StateMachine,
  reclaimedLease: StageLease | StageLeaseSerialized | null,
  now: string,
  nextAttempt: number,
  maxAbandons: number
): string {
  const lease =
    reclaimedLease instanceof StageLease
      ? reclaimedLease
      : StageLease.fromJSON(reclaimedLease);
  const stage = sm.currentStage;
  const planPointer = sm.planPath ?? sm.planDir ?? '(unrecorded)';
  const worktreePointer = sm.worktree?.worktreePath ?? '(none)';
  const lines: string[] = [
    `### Stage Lease Recovered (${stage})`,
    '',
    'The previous stage lease expired and was reclaimed automatically; no manual `codeloop resume` was required.',
    `- Previous lease: ${lease ? lease.leaseId : '(unknown)'} (attempt ${lease ? lease.attempt : '?'}, expired ${lease ? lease.expiresAt : '?'})`,
    `- Reclaimed at: ${now}`,
    `- Abandonment count: ${sm.leaseAbandonCount}/${maxAbandons} (next attempt ${nextAttempt})`,
    `- Current stage: ${stage}`,
    `- Plan: ${planPointer}`,
    `- Worktree: ${worktreePointer}`
  ];

  for (const key of RECOVERY_DIAGNOSTIC_KEYS) {
    const value = newestDiagnostic(sm, key);
    if (value !== null) {
      lines.push('', `#### ${key}`, value);
    }
  }

  return lines.join('\n');
}
