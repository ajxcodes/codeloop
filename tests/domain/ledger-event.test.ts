const { test, describe } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const {
  LEDGER_SCHEMA_VERSION,
  LEDGER_GENESIS_HASH,
  LEDGER_EVENT_TYPES,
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
});
