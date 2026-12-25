const { test, describe } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const {
  LEDGER_SCHEMA_VERSION,
  LEDGER_GENESIS_HASH,
  LEDGER_EVENT_TYPES,
  LEDGER_AUDIT_ONLY_TYPES,
  canonicalLedgerJson,
  ledgerEventHashInput,
  deriveSnapshotFromLedger,
  formatLedgerChainError
} = require('../../dist/domain');

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    seq: 1,
    ts: '2026-12-23T00:00:00.000Z',
    actor: 'cli:transition',
    stage: 'TRIAGE',
    type: 'INIT',
    payload: { b: 2, a: { d: 4, c: 3 } },
    prev_hash: LEDGER_GENESIS_HASH,
    ...overrides
  };
}

describe('ledger event domain value objects (issue #595)', () => {
  test('TR-1: canonical envelope hashes deterministically and pins schema_version 1', () => {
    const event = envelope();
    assert.strictEqual(event.schema_version, 1);
    assert.strictEqual(LEDGER_SCHEMA_VERSION, 1);
    assert.ok(LEDGER_EVENT_TYPES.includes('INIT'));
    assert.ok(LEDGER_EVENT_TYPES.includes('RESET'));
    assert.ok(LEDGER_EVENT_TYPES.includes('REFUSED'));

    assert.strictEqual(canonicalLedgerJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
    assert.strictEqual(canonicalLedgerJson([3, 1, 2]), '[3,1,2]');

    const reordered = {
      payload: { a: { c: 3, d: 4 }, b: 2 },
      prev_hash: LEDGER_GENESIS_HASH,
      type: 'INIT',
      stage: 'TRIAGE',
      actor: 'cli:transition',
      ts: '2026-12-23T00:00:00.000Z',
      seq: 1,
      schema_version: 1
    };
    assert.strictEqual(ledgerEventHashInput(event), ledgerEventHashInput(reordered));
    assert.strictEqual(sha256(ledgerEventHashInput(event)), sha256(ledgerEventHashInput(reordered)));
    assert.ok(!ledgerEventHashInput({ ...event, hash: 'ignored' }).includes('"hash"'));
    assert.strictEqual(
      ledgerEventHashInput({ ...event, hash: 'whatever' }),
      ledgerEventHashInput(event)
    );
  });

  test('replay folds snapshots, ignores audit events and resets to null', () => {
    const snapshotA = { currentStage: 'TRIAGE', mode: 'standard', issue: 595, history: [] };
    const snapshotB = {
      currentStage: 'TRIAGE',
      mode: 'standard',
      issue: 595,
      history: [{ stage: 'TRIAGE', timestamp: '2026-12-23T00:00:00.000Z' }],
      pausedAtGate: 'CIRCUIT_BREAKER'
    };
    const events = [
      { type: 'INIT', payload: { snapshot: snapshotA } },
      { type: 'GATE_REPORT', payload: { snapshot: snapshotB } },
      { type: 'REFUTATION', payload: { note: 'audit' } },
      { type: 'REFUSED', payload: { snapshot: snapshotA } },
      { type: 'PAUSE', payload: { snapshot: snapshotB } },
      { type: 'RESET', payload: { scope: 'task', issue: 595, snapshot: null } }
    ];
    assert.strictEqual(deriveSnapshotFromLedger([] as any), null);
    assert.deepStrictEqual(deriveSnapshotFromLedger(events.slice(0, 1) as any), snapshotA);
    assert.deepStrictEqual(deriveSnapshotFromLedger(events.slice(0, 2) as any), snapshotA);
    assert.deepStrictEqual(deriveSnapshotFromLedger(events.slice(0, 3) as any), snapshotA);
    assert.deepStrictEqual(deriveSnapshotFromLedger(events.slice(0, 4) as any), snapshotA);
    assert.deepStrictEqual(deriveSnapshotFromLedger(events.slice(0, 5) as any), snapshotB);
    assert.strictEqual(deriveSnapshotFromLedger(events as any), null);
  });

  test('error formatting names the first bad seq deterministically', () => {
    const text = formatLedgerChainError(2, 'hash mismatch', '/tmp/ledger.jsonl');
    assert.ok(text.includes('seq 2'), text);
    assert.ok(text.includes('hash mismatch'), text);
  });

  test('lease event types are state-bearing and replay restores the latest lease snapshot', () => {
    assert.ok(LEDGER_EVENT_TYPES.includes('LEASE_ACQUIRED'));
    assert.strictEqual(LEDGER_AUDIT_ONLY_TYPES.includes('LEASE_RECLAIMED'), false);

    const lease = {
      leaseId: 'lease-1',
      issue: 606,
      stage: 'IMPLEMENT',
      role: 'implementer',
      attempt: 1,
      acquiredAt: '2026-12-24T00:00:00.000Z',
      heartbeatAt: '2026-12-24T00:00:00.000Z',
      expiresAt: '2026-12-24T00:02:00.000Z',
      ttlSeconds: 120
    };
    const baseSnapshot = {
      currentStage: 'IMPLEMENT',
      mode: 'standard',
      issue: 606,
      history: [{ stage: 'IMPLEMENT', timestamp: '2026-12-24T00:00:00.000Z' }]
    };
    const expectedSnapshot = { ...baseSnapshot, activeLease: lease, leaseAbandonCount: 1 };
    const leaseEvents = [
      { schema_version: 1, seq: 1, ts: '2026-12-24T00:00:00.000Z', actor: 'cli:state', stage: 'IMPLEMENT', type: 'INIT', payload: { snapshot: baseSnapshot }, prev_hash: '', hash: '' },
      { schema_version: 1, seq: 2, ts: '2026-12-24T00:00:01.000Z', actor: 'cli:state', stage: 'IMPLEMENT', type: 'LEASE_ACQUIRED', payload: { snapshot: { ...baseSnapshot, activeLease: lease } }, prev_hash: '', hash: '' },
      { schema_version: 1, seq: 3, ts: '2026-12-24T00:00:02.000Z', actor: 'cli:state', stage: 'IMPLEMENT', type: 'LEASE_HEARTBEAT', payload: { snapshot: expectedSnapshot }, prev_hash: '', hash: '' }
    ];
    assert.deepStrictEqual(deriveSnapshotFromLedger(leaseEvents as any), expectedSnapshot);
  });
});
