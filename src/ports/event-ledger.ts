/**
 * codeloop - EventLedgerPort (issue #595)
 *
 * Inversion-of-control interface for the append-only, hash-chained event
 * ledger. Infrastructure owns hashing, locking and disk framing.
 */

import type {
  AppendLedgerEventInput,
  LedgerEvent,
  LedgerHeadAnchor,
  LedgerVerificationResult,
  StateMachineSnapshot
} from '../domain';

export interface EventLedgerPort {
  /** Absolute path of this scope's JSONL ledger. */
  getLedgerPath(): string;

  /** Read every event in order ([] when the ledger does not exist yet). */
  readAll(): LedgerEvent[];

  /** Atomically append one event, computing seq/prev_hash/hash/ts. */
  append(input: AppendLedgerEventInput): LedgerEvent;

  /** Verify the full hash chain and head anchor. */
  verify(): LedgerVerificationResult;

  /** Replay the ledger into the latest derived snapshot (null after RESET). */
  deriveSnapshot(): StateMachineSnapshot | null;

  /** Append an INIT snapshot event unconditionally. */
  seedFromSnapshot(snapshot: StateMachineSnapshot): LedgerEvent;

  /** Append INIT(snapshot) when the ledger is absent or empty. */
  ensureSeeded(snapshot: StateMachineSnapshot): void;

  /** Read the head anchor file, or null when absent/corrupt. */
  readHeadAnchor(): LedgerHeadAnchor | null;
}
