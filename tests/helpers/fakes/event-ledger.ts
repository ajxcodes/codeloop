/**
 * codeloop - ONE canonical EventLedgerPort double (issue #615)
 *
 * Covers the whole EventLedgerPort surface in memory. No filesystem access:
 * tests that need real JSONL framing use FileEventLedger instead.
 */

import type { EventLedgerPort } from '../../../src/ports';

type LedgerEvent = ReturnType<EventLedgerPort['append']>;
type LedgerHeadAnchor = NonNullable<ReturnType<EventLedgerPort['readHeadAnchor']>>;
type LedgerVerificationResult = ReturnType<EventLedgerPort['verify']>;
type StateMachineSnapshot = NonNullable<ReturnType<EventLedgerPort['deriveSnapshot']>>;
type AppendLedgerEventInput = Parameters<EventLedgerPort['append']>[0];

interface FakeEventLedgerOptions {
  ledgerPath?: string;
  genesisHash?: string;
}

class FakeEventLedger implements EventLedgerPort {
  public calls: Record<string, unknown[]> = {
    getLedgerPath: [],
    readAll: [],
    append: [],
    verify: [],
    deriveSnapshot: [],
    seedFromSnapshot: [],
    ensureSeeded: [],
    readHeadAnchor: []
  };

  public readonly ledgerPath: string;
  private readonly genesisHash: string;
  private events: LedgerEvent[] = [];
  private headAnchor: LedgerHeadAnchor | null = null;

  constructor(options: FakeEventLedgerOptions = {}) {
    this.ledgerPath = options.ledgerPath ?? '/fake/.agyloop/ledger/state.jsonl';
    this.genesisHash = options.genesisHash ?? '0'.repeat(64);
  }

  public getLedgerPath(): string {
    this.calls.getLedgerPath.push([]);
    return this.ledgerPath;
  }

  public readAll(): LedgerEvent[] {
    this.calls.readAll.push([]);
    return [...this.events];
  }

  public append(input: AppendLedgerEventInput): LedgerEvent {
    this.calls.append.push([input]);
    const last = this.events.length > 0 ? this.events[this.events.length - 1] : null;
    const seq = last ? last.seq + 1 : 1;
    const event = {
      schema_version: 1,
      seq,
      ts: input.ts ?? '1970-01-01T00:00:00.000Z',
      actor: input.actor,
      stage: input.stage || 'UNKNOWN',
      type: input.type,
      payload: input.payload ?? {},
      prev_hash: last ? last.hash : this.genesisHash,
      hash: `${seq}`.padStart(64, '0')
    } as LedgerEvent;
    this.events.push(event);
    this.headAnchor = {
      schema_version: 1,
      seq,
      hash: event.hash,
      updated_at: event.ts
    };
    return event;
  }

  public verify(): LedgerVerificationResult {
    this.calls.verify.push([]);
    return { ok: true, eventCount: this.events.length, path: this.ledgerPath };
  }

  public deriveSnapshot(): StateMachineSnapshot | null {
    this.calls.deriveSnapshot.push([]);
    let derived: StateMachineSnapshot | null = null;
    for (const event of this.events) {
      if (event.type === 'RESET') {
        derived = null;
        continue;
      }
      if (event.type === 'GATE_REPORT' || event.type === 'REFUTATION' || event.type === 'FAILOVER' || event.type === 'REFUSED') {
        continue;
      }
      const snapshot = event.payload?.snapshot as StateMachineSnapshot | undefined;
      if (snapshot) derived = snapshot;
    }
    return derived;
  }

  public seedFromSnapshot(snapshot: StateMachineSnapshot): LedgerEvent {
    this.calls.seedFromSnapshot.push([snapshot]);
    return this.append({
      type: 'INIT',
      actor: 'system:seed',
      stage: snapshot.currentStage || 'UNKNOWN',
      payload: { snapshot }
    });
  }

  public ensureSeeded(snapshot: StateMachineSnapshot): void {
    this.calls.ensureSeeded.push([snapshot]);
    if (this.events.length === 0) {
      this.seedFromSnapshot(snapshot);
    }
  }

  public readHeadAnchor(): LedgerHeadAnchor | null {
    this.calls.readHeadAnchor.push([]);
    return this.headAnchor;
  }
}

module.exports = { FakeEventLedger };
