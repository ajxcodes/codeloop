const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_PATH = path.join(PROJECT_ROOT, 'tests', 'fixtures', 'event-envelope', 'conformance.json');
const DOCS_PATH = path.join(PROJECT_ROOT, 'docs', 'event-ledger.md');

const { FileEventLedger } = require('../../dist/infrastructure/file-event-ledger');
const {
  LEDGER_SCHEMA_VERSION,
  LEDGER_GENESIS_HASH,
  LEDGER_EVENT_TYPES,
  LEDGER_AUDIT_ONLY_TYPES,
  canonicalLedgerJson,
  ledgerEventHashInput
} = require('../../dist/domain');
const binWriter = require('../../bin/ledger-append.js');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function readFixture(): any {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
}

function makeEnvelopeSandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-envelope-'));
  SANDBOXES.push(dir);
  return dir;
}

function appendChainToBoth(sandbox: string, fixture: any): {
  tsLedger: any;
  binLedgerPath: string;
} {
  const tsLedger = new FileEventLedger({
    stateFilePath: path.join(sandbox, 'ts', '.agyloop', 'tasks', '615.json')
  });
  const binLedgerPath = path.join(sandbox, 'bin', '.agyloop', 'ledger', 'tasks', '615.jsonl');
  for (const sample of fixture.chain) {
    tsLedger.append({
      type: sample.type,
      actor: sample.actor,
      ...(sample.stage !== undefined ? { stage: sample.stage } : {}),
      ...(sample.payload !== undefined ? { payload: sample.payload } : {}),
      ts: sample.ts
    });
    binWriter.appendEvent({
      ledgerPath: binLedgerPath,
      type: sample.type,
      actor: sample.actor,
      ...(sample.stage !== undefined ? { stage: sample.stage } : {}),
      ...(sample.payload !== undefined ? { payload: sample.payload } : {}),
      ts: sample.ts
    });
  }
  return { tsLedger, binLedgerPath };
}

function readLines(filePath: string): string[] {
  return fs.readFileSync(filePath, 'utf8').trimEnd().split('\n');
}

describe('Event envelope conformance (#615)', () => {
  test('TR-615.7: both in-repo producers emit the one schema-v1 envelope and match the shared conformance fixture', () => {
    const fixture = readFixture();
    assert.strictEqual(LEDGER_SCHEMA_VERSION, 1);
    assert.strictEqual(fixture.schema_version, 1);
    assert.strictEqual(LEDGER_GENESIS_HASH, fixture.genesis_hash);
    assert.strictEqual(binWriter.LEDGER_GENESIS_HASH, fixture.genesis_hash);
    assert.strictEqual(binWriter.LEDGER_SCHEMA_VERSION, 1);

    assert.deepStrictEqual([...LEDGER_EVENT_TYPES], fixture.event_types);
    assert.deepStrictEqual([...LEDGER_AUDIT_ONLY_TYPES], fixture.audit_only_types);
    assert.deepStrictEqual([...binWriter.LEDGER_EVENT_TYPES], fixture.event_types);
    assert.deepStrictEqual([...binWriter.LEDGER_AUDIT_ONLY_TYPES], fixture.audit_only_types);
    assert.deepStrictEqual([...binWriter.LEDGER_ENVELOPE_FIELDS], fixture.envelope_fields);

    const sandbox = makeEnvelopeSandbox();
    const { tsLedger, binLedgerPath } = appendChainToBoth(sandbox, fixture);
    const tsLines = fs.readFileSync(tsLedger.getLedgerPath(), 'utf8');
    const binLines = fs.readFileSync(binLedgerPath, 'utf8');
    assert.strictEqual(tsLines, binLines, 'both producers must emit byte-identical JSONL');

    const events = tsLines.trimEnd().split('\n').map((line: string) => JSON.parse(line));
    for (const event of events) {
      assert.deepStrictEqual(Object.keys(event), fixture.envelope_fields);
      assert.strictEqual(event.schema_version, 1);
    }

    const failoverIndex = fixture.chain.findIndex((sample: any) => sample.stage === undefined);
    assert.ok(failoverIndex >= 0, 'fixture chain must omit stage on one sample');
    assert.strictEqual(events[failoverIndex].stage, 'UNKNOWN');

    const refusedIndex = fixture.chain.findIndex((sample: any) => sample.payload === undefined);
    assert.ok(refusedIndex >= 0, 'fixture chain must omit payload on one sample');
    assert.deepStrictEqual(events[refusedIndex].payload, {});

    const worked = fixture.worked_example;
    assert.strictEqual(ledgerEventHashInput(worked.event), worked.hash_input);
    assert.strictEqual(binWriter.ledgerEventHashInput(worked.event), worked.hash_input);
    assert.strictEqual(canonicalLedgerJson(JSON.parse(worked.hash_input)), worked.hash_input);
    assert.strictEqual(
      binWriter.computeLedgerEventHash(worked.event),
      'a9f8e8f1692eadea3c4b7971ce0b19fa6b0e93bccfaddd1a949ab595a6a36d57'
    );
    assert.strictEqual(worked.hash, 'a9f8e8f1692eadea3c4b7971ce0b19fa6b0e93bccfaddd1a949ab595a6a36d57');

    const docs = fs.readFileSync(DOCS_PATH, 'utf8');
    const section8 = docs.slice(docs.indexOf('## 8.'));
    assert.ok(section8.includes('tests/fixtures/event-envelope/conformance.json'));
    assert.ok(section8.includes('bin/ledger-append.js'));
    assert.ok(section8.includes('swarm'));
    assert.ok(section8.includes('Ether'));
  });

  test('TR-615.8: the conformance fixture chain verifies on both producers and tampering fails naming the seq', () => {
    const fixture = readFixture();
    const sandbox = makeEnvelopeSandbox();
    const { tsLedger, binLedgerPath } = appendChainToBoth(sandbox, fixture);

    assert.strictEqual(tsLedger.verify().ok, true);
    assert.strictEqual(binWriter.verifyLedger(binLedgerPath).ok, true);

    const tsPath = tsLedger.getLedgerPath();
    const lines = readLines(tsPath);
    const tampered = JSON.parse(lines[1]);
    tampered.stage = 'COMPLETED';
    lines[1] = JSON.stringify(tampered);
    fs.writeFileSync(tsPath, `${lines.join('\n')}\n`, 'utf8');
    fs.writeFileSync(binLedgerPath, `${lines.join('\n')}\n`, 'utf8');

    const tsResult = tsLedger.verify();
    const binResult = binWriter.verifyLedger(binLedgerPath);
    assert.strictEqual(tsResult.ok, false);
    assert.strictEqual(binResult.ok, false);
    assert.strictEqual(tsResult.seq, 2, 'TS verify must name seq 2');
    assert.strictEqual(binResult.seq, 2, 'bin verify must name seq 2');
    assert.match(tsResult.error.message, /seq 2/);
    assert.match(`seq ${binResult.seq}`, /seq 2/);
    assert.ok(binResult.reason, 'bin verify must name the failure reason');

    const fresh = makeEnvelopeSandbox();
    const tsUnknown = new FileEventLedger({
      stateFilePath: path.join(fresh, 'ts', '.agyloop', 'tasks', '615.json')
    });
    const binUnknownPath = path.join(fresh, 'bin', '.agyloop', 'ledger', 'tasks', '615.jsonl');
    tsUnknown.append({ type: 'FUTURE_EVENT' as any, actor: 'test', ts: '2026-12-23T00:00:00.000Z' });
    binWriter.appendEvent({
      ledgerPath: binUnknownPath,
      type: 'FUTURE_EVENT',
      actor: 'test',
      ts: '2026-12-23T00:00:00.000Z'
    });
    assert.strictEqual(tsUnknown.verify().ok, true, 'unknown future type must still verify');
    assert.strictEqual(binWriter.verifyLedger(binUnknownPath).ok, true);
  });
});
