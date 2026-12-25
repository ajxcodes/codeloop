/**
 * codeloop - Event Ledger Domain Value Objects (issue #595)
 *
 * The shared, versioned event envelope for the append-only hash-chained
 * ledger. Pure domain: no I/O and no `node:crypto` — hex hashing lives in the
 * infrastructure adapter so the hexagonal boundary stays green.
 */

import type { StateMachineSnapshot } from '../entities/state-machine';
import { LEDGER_EVENT_FAILOVER } from '../vocabulary';

export const LEDGER_SCHEMA_VERSION = 1 as const;

/** SHA-256 of the empty predecessor: 64 hex zeros. */
export const LEDGER_GENESIS_HASH = '0'.repeat(64);

export const LEDGER_EVENT_TYPES = Object.freeze([
  'INIT',
  'STATE',
  'TRANSITION',
  'CONTEXT',
  'PAUSE',
  'RESUME',
  'GATE_REPORT',
  'REVIEW_VERDICT',
  'REFUTATION',
  'DEVIATION',
  'TRIAGE_DISPOSITION',
  LEDGER_EVENT_FAILOVER,
  'RESET',
  'REFUSED',
  'LEASE_ACQUIRED',
  'LEASE_HEARTBEAT',
  'LEASE_RECLAIMED',
  'LEASE_RELEASED',
  'SWARM_RUN_STARTED',
  'SWARM_ISSUE_DISPATCHED',
  'SWARM_ISSUE_COMPLETED',
  'SWARM_ISSUE_FAILED',
  'SWARM_LEASE_ACQUIRED',
  'SWARM_LEASE_HEARTBEAT',
  'SWARM_LEASE_RECLAIMED',
  'SWARM_LEASE_RELEASED',
  'SWARM_RUN_STOPPED',
  'FLEET_BUDGET_EXCEEDED',
  'CLEAN_ROOM_VIOLATION'
] as const);

export type LedgerEventType = typeof LEDGER_EVENT_TYPES[number];

/** Audit-only events never change the replayed derived state. */
export const LEDGER_AUDIT_ONLY_TYPES: readonly LedgerEventType[] = Object.freeze([
  'GATE_REPORT',
  'REFUTATION',
  LEDGER_EVENT_FAILOVER,
  'REFUSED',
  'SWARM_RUN_STARTED',
  'SWARM_ISSUE_DISPATCHED',
  'SWARM_ISSUE_COMPLETED',
  'SWARM_ISSUE_FAILED',
  'SWARM_LEASE_ACQUIRED',
  'SWARM_LEASE_HEARTBEAT',
  'SWARM_LEASE_RECLAIMED',
  'SWARM_LEASE_RELEASED',
  'SWARM_RUN_STOPPED',
  'FLEET_BUDGET_EXCEEDED',
  'CLEAN_ROOM_VIOLATION'
]);

export interface LedgerEvent {
  readonly schema_version: number;
  readonly seq: number;
  readonly ts: string;
  readonly actor: string;
  readonly stage: string;
  readonly type: LedgerEventType;
  readonly payload: Record<string, unknown>;
  readonly prev_hash: string;
  readonly hash: string;
}

export interface AppendLedgerEventInput {
  readonly type: LedgerEventType;
  readonly actor: string;
  readonly stage?: string;
  readonly payload?: Record<string, unknown>;
  readonly ts?: string;
}

export interface LedgerHeadAnchor {
  readonly schema_version: number;
  readonly seq: number;
  readonly hash: string;
  readonly updated_at?: string;
}

export interface LedgerChainError {
  readonly seq: number;
  readonly reason: string;
  readonly path: string;
  readonly message: string;
}

export interface LedgerVerificationResult {
  readonly ok: boolean;
  readonly eventCount: number;
  readonly path: string;
  readonly error?: LedgerChainError;
  readonly seq?: number;
  readonly reason?: string;
}

/** Deterministic chain-error text that always names the first bad `seq`. */
export function formatLedgerChainError(seq: number, reason: string, path = ''): string {
  const suffix = path ? ` (${path})` : '';
  return `Ledger chain invalid at seq ${seq}${suffix}: ${reason}`;
}

export function makeLedgerChainError(
  seq: number,
  reason: string,
  path = ''
): LedgerChainError {
  return Object.freeze({
    seq,
    reason,
    path,
    message: formatLedgerChainError(seq, reason, path)
  });
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] === undefined) {
        continue;
      }
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Canonical JSON: object keys recursively sorted, array order preserved, no
 * whitespace. Two structurally equal envelopes produce the same bytes.
 */
export function canonicalLedgerJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/**
 * The exact bytes hashed for an event: the event without its `hash` field,
 * canonicalized. `hash` is excluded so a recorded hash never hashes itself.
 */
export function ledgerEventHashInput(event: Record<string, unknown>): string {
  const withoutHash: Record<string, unknown> = {};
  for (const key of Object.keys(event)) {
    if (key === 'hash') {
      continue;
    }
    withoutHash[key] = event[key];
  }
  return canonicalLedgerJson(withoutHash);
}

/** Lenient structural check for a persisted StateMachineSnapshot. */
export function isStateMachineSnapshot(value: unknown): value is StateMachineSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.currentStage === 'string' &&
    record.currentStage.length > 0 &&
    Array.isArray(record.history)
  );
}

function isAuditOnly(type: unknown): boolean {
  return typeof type === 'string' && LEDGER_AUDIT_ONLY_TYPES.includes(type as LedgerEventType);
}

/**
 * Pure replay: fold events in order.
 *
 * - `RESET` sets derived state to `null`.
 * - Audit-only events (`GATE_REPORT`, `REFUTATION`, `REFUSED`) never change it.
 * - Any state-bearing event whose `payload.snapshot` is a valid snapshot
 *   replaces the derived state with that full snapshot.
 */
export function deriveSnapshotFromLedger(
  events: readonly LedgerEvent[]
): StateMachineSnapshot | null {
  let derived: StateMachineSnapshot | null = null;
  for (const event of events) {
    if (!event || typeof event !== 'object') {
      continue;
    }
    if (event.type === 'RESET') {
      derived = null;
      continue;
    }
    if (isAuditOnly(event.type)) {
      continue;
    }
    const payload = event.payload;
    if (payload && typeof payload === 'object') {
      const snapshot = (payload as Record<string, unknown>).snapshot;
      if (isStateMachineSnapshot(snapshot)) {
        derived = snapshot;
      }
    }
  }
  return derived;
}
