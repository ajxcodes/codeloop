const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  FileEventLedger,
  computeLedgerEventHash
} = require('../../dist/infrastructure/file-event-ledger');
const { LEDGER_SCHEMA_VERSION, LEDGER_GENESIS_HASH } = require('../../dist/domain');

function makeLedger(dir: string, issue?: number): any {
  const stateFilePath = issue === undefined
    ? path.join(dir, '.agyloop', 'state.json')
    : path.join(dir, '.agyloop', 'tasks', `${issue}.json`);
  return new FileEventLedger({ stateFilePath });
}

function appendState(ledger: any, stage = 'TRIAGE'): any {
  return ledger.append({
    type: 'STATE',
    actor: 'test',
    stage,
    payload: { snapshot: { currentStage: stage, mode: 'standard', history: [] } }
  });
}

describe('FileEventLedger (issue #595)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ledger-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('appends contiguous seq values and a valid prev_hash/hash chain', () => {
    const ledger = makeLedger(tempDir);
    const first = appendState(ledger);
    const second = appendState(ledger);
    const third = appendState(ledger);

    assert.strictEqual(first.schema_version, LEDGER_SCHEMA_VERSION);
    assert.strictEqual(first.seq, 1);
    assert.strictEqual(first.prev_hash, LEDGER_GENESIS_HASH);
    assert.strictEqual(second.seq, 2);
    assert.strictEqual(second.prev_hash, first.hash);
    assert.strictEqual(third.seq, 3);
    assert.strictEqual(third.prev_hash, second.hash);
    assert.strictEqual(computeLedgerEventHash(first), first.hash);
    assert.strictEqual(ledger.verify().ok, true);
    assert.strictEqual(ledger.verify().eventCount, 3);
    assert.strictEqual(fs.existsSync(ledger.getLockPath()), false, 'lock must be released');
    const head = ledger.readHeadAnchor();
    assert.strictEqual(head.seq, 3);
    assert.strictEqual(head.hash, third.hash);
    assert.deepStrictEqual(ledger.deriveSnapshot(), {
      currentStage: 'TRIAGE',
      mode: 'standard',
      history: []
    });
  });

  test('append fsyncs the ledger and head anchor and keeps one line per event', () => {
    const ledger = makeLedger(tempDir);
    const originalFsync = fs.fsyncSync;
    let fsyncCalls = 0;
    fs.fsyncSync = (...args: any[]) => {
      fsyncCalls += 1;
      return (originalFsync as any).apply(fs, args);
    };
    try {
      appendState(ledger);
    } finally {
      fs.fsyncSync = originalFsync;
    }
    assert.ok(fsyncCalls >= 1, 'append must fsync');
    const lines = fs.readFileSync(ledger.getLedgerPath(), 'utf8').trimEnd().split('\n');
    assert.strictEqual(lines.length, 1);
    assert.strictEqual(JSON.parse(lines[0]).seq, 1);
  });

  test('TR-2: editing a past line fails verification naming the first bad seq', () => {
    const ledger = makeLedger(tempDir);
    appendState(ledger);
    appendState(ledger);
    appendState(ledger);
    const p = ledger.getLedgerPath();
    const lines = fs.readFileSync(p, 'utf8').trimEnd().split('\n');
    const edited = JSON.parse(lines[1]);
    edited.stage = 'COMPLETED';
    lines[1] = JSON.stringify(edited);
    fs.writeFileSync(p, lines.join('\n') + '\n');

    const result = ledger.verify();
    assert.strictEqual(result.ok, false);
    assert.ok(result.error.message.includes('seq 2'), result.error.message);
    assert.strictEqual(result.seq, 2);
  });

  test('TR-3: deleting a middle line fails verification naming the first missing seq', () => {
    const ledger = makeLedger(tempDir);
    appendState(ledger);
    appendState(ledger);
    appendState(ledger);
    const p = ledger.getLedgerPath();
    const lines = fs.readFileSync(p, 'utf8').trimEnd().split('\n');
    fs.writeFileSync(p, [lines[0], lines[2]].join('\n') + '\n');

    const result = ledger.verify();
    assert.strictEqual(result.ok, false);
    assert.ok(result.error.message.includes('seq 2'), result.error.message);
    assert.strictEqual(result.seq, 2);
  });

  test('TR-4: deleting the last line is detected by the head anchor naming the last seq', () => {
    const ledger = makeLedger(tempDir);
    appendState(ledger);
    appendState(ledger);
    appendState(ledger);
    const p = ledger.getLedgerPath();
    const lines = fs.readFileSync(p, 'utf8').trimEnd().split('\n');
    fs.writeFileSync(p, lines.slice(0, 2).join('\n') + '\n');

    const result = ledger.verify();
    assert.strictEqual(result.ok, false);
    assert.ok(result.error.message.includes('seq 3'), result.error.message);
    assert.strictEqual(result.seq, 3);
  });

  test('missing or corrupt head anchor fails closed naming the expected seq', () => {
    const ledger = makeLedger(tempDir);
    appendState(ledger);
    appendState(ledger);
    fs.unlinkSync(ledger.getHeadPath());
    const missing = ledger.verify();
    assert.strictEqual(missing.ok, false);
    assert.ok(missing.error.message.includes('seq 2'), missing.error.message);

    fs.writeFileSync(ledger.getHeadPath(), '{not-json');
    const corrupt = ledger.verify();
    assert.strictEqual(corrupt.ok, false);
    assert.ok(corrupt.error.message.includes('seq 2'), corrupt.error.message);
  });

  test('TR-5: concurrent writers append contiguous non-interleaved events with no loss', async () => {
    const ledger = makeLedger(tempDir);
    appendState(ledger);
    const ledgerPath = ledger.getLedgerPath();
    const modulePath = require.resolve('../../dist/infrastructure/file-event-ledger');
    const childCode = `
      const { FileEventLedger } = require(${JSON.stringify(modulePath)});
      const ledger = new FileEventLedger({ ledgerPath: process.argv[1] });
      const child = Number(process.argv[2]);
      for (let i = 0; i < 4; i += 1) {
        ledger.append({
          type: 'CONTEXT',
          actor: 'swarm-child',
          stage: 'TRIAGE',
          payload: { child, i }
        });
      }
    `;
    const children = 6;
    const errors: string[] = [];
    await Promise.all(
      Array.from({ length: children }, (_value, index) =>
        new Promise<void>((resolve, reject) => {
          const proc = spawn(process.execPath, ['-e', childCode, ledgerPath, String(index)], {
            stdio: ['ignore', 'ignore', 'pipe']
          });
          let stderr = '';
          proc.stderr.on('data', (chunk: any) => {
            stderr += String(chunk);
          });
          proc.on('exit', (code: any) => {
            if (code === 0) {
              resolve();
            } else {
              errors.push(stderr || `child exit ${code}`);
              reject(new Error(stderr || `child exit ${code}`));
            }
          });
        })
      )
    ).catch((err) => {
      throw new Error(`child writer failed: ${err.message}\n${errors.join('\n')}`);
    });

    const verification = ledger.verify();
    assert.strictEqual(verification.ok, true, JSON.stringify(verification));
    const events = ledger.readAll();
    const expectedCount = 1 + children * 4;
    assert.strictEqual(events.length, expectedCount);
    assert.deepStrictEqual(
      events.map((event: any) => event.seq),
      Array.from({ length: expectedCount }, (_v, i) => i + 1)
    );
  });

  test('seeds from a legacy snapshot without duplicating on subsequent ensureSeeded', () => {
    const ledger = makeLedger(tempDir, 595);
    const snapshot = {
      version: '1.0.0',
      currentStage: 'TRIAGE',
      mode: 'standard',
      issue: 595,
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
      history: [{ stage: 'TRIAGE', timestamp: '2026-12-23T00:00:00.000Z' }]
    };
    assert.strictEqual(fs.existsSync(ledger.getLedgerPath()), false);
    ledger.ensureSeeded(snapshot);
    ledger.ensureSeeded(snapshot);
    const events = ledger.readAll();
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, 'INIT');
    assert.deepStrictEqual(events[0].payload.snapshot, snapshot);
    assert.deepStrictEqual(ledger.deriveSnapshot(), snapshot);

    ledger.seedFromSnapshot(snapshot);
    assert.strictEqual(ledger.readAll().length, 2);
  });

  test('maps root, task and custom checkpoint paths to ledger/head/lock siblings', () => {
    const root = FileEventLedger.resolveLedgerPaths(path.join('/ws', '.agyloop', 'state.json'));
    assert.strictEqual(root.ledgerPath, path.join('/ws', '.agyloop', 'ledger', 'state.jsonl'));
    assert.strictEqual(root.headPath, path.join('/ws', '.agyloop', 'ledger', 'state.head.json'));
    assert.strictEqual(root.lockPath, `${root.ledgerPath}.lock`);

    const task = FileEventLedger.resolveLedgerPaths(path.join('/ws', '.agyloop', 'tasks', '595.json'));
    assert.strictEqual(task.ledgerPath, path.join('/ws', '.agyloop', 'ledger', 'tasks', '595.jsonl'));
    assert.strictEqual(task.headPath, path.join('/ws', '.agyloop', 'ledger', 'tasks', '595.head.json'));

    const custom = FileEventLedger.resolveLedgerPaths('/tmp/custom/checkpoint.json');
    assert.strictEqual(custom.ledgerPath, path.join('/tmp/custom', 'ledger', 'checkpoint.jsonl'));
    assert.strictEqual(
      FileEventLedger.resolveStatePathFromLedger(task.ledgerPath),
      path.join('/ws', '.agyloop', 'tasks', '595.json')
    );
    assert.strictEqual(
      FileEventLedger.resolveStatePathFromLedger(root.ledgerPath),
      path.join('/ws', '.agyloop', 'state.json')
    );
  });

  test('TR-12: bin/ledger-append.js and dist FileEventLedger produce the same hash', () => {
    const binWriter = require('../../bin/ledger-append.js');
    assert.strictEqual(binWriter.LEDGER_SCHEMA_VERSION, 1);
    const event = {
      schema_version: 1,
      seq: 1,
      ts: '2026-12-23T00:00:00.000Z',
      actor: 'cli:transition',
      stage: 'TRIAGE',
      type: 'INIT',
      payload: { snapshot: { currentStage: 'TRIAGE', mode: 'standard', issue: 595, history: [] } },
      prev_hash: LEDGER_GENESIS_HASH
    };
    assert.strictEqual(
      binWriter.computeLedgerEventHash(event),
      computeLedgerEventHash(event)
    );

    const ts = '2026-12-23T00:00:00.000Z';
    const binPath = path.join(tempDir, 'bin-ledger.jsonl');
    const tsPath = path.join(tempDir, 'ts-ledger.jsonl');
    const binEvent = binWriter.appendEvent({
      ledgerPath: binPath,
      type: 'INIT',
      actor: 'cli:transition',
      stage: 'TRIAGE',
      payload: event.payload,
      ts
    });
    const tsLedger = new FileEventLedger({ ledgerPath: tsPath });
    const tsEvent = tsLedger.append({
      type: 'INIT',
      actor: 'cli:transition',
      stage: 'TRIAGE',
      payload: event.payload,
      ts
    });
    assert.strictEqual(binEvent.schema_version, 1);
    assert.strictEqual(binEvent.hash, tsEvent.hash);
    assert.strictEqual(binWriter.verifyLedger(binPath).ok, true);
    assert.strictEqual(tsLedger.verify().ok, true);
  });
});
