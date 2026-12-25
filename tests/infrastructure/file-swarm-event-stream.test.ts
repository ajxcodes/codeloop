const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileSwarmEventStream } = require('../../dist/infrastructure');

function makeWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-swarm-events-'));
}

describe('FileSwarmEventStream (issue #612)', () => {
  test('SW6: swarm events use the schema-v1 envelope and verify fails naming the first bad seq', () => {
    const workspace = makeWorkspace();
    try {
      const ledgerPath = path.join(workspace, '.codeloop', 'swarm.events.jsonl');
      const stream = new FileSwarmEventStream({ ledgerPath });
      const first = stream.append({
        type: 'SWARM_RUN_STARTED',
        actor: 'cli:swarm',
        stage: 'UNKNOWN',
        payload: { runKey: 'm7-swarm' },
        ts: '2026-12-25T00:00:00.000Z'
      });
      const second = stream.append({
        type: 'SWARM_ISSUE_DISPATCHED',
        actor: 'cli:swarm',
        stage: 'PLAN',
        payload: { runKey: 'm7-swarm', issue: 612 },
        ts: '2026-12-25T00:00:01.000Z'
      });
      assert.strictEqual(first.seq, 1);
      assert.strictEqual(second.seq, 2);
      assert.strictEqual(first.schema_version, 1);
      assert.strictEqual(first.prev_hash, '0'.repeat(64));
      assert.strictEqual(second.prev_hash, first.hash);
      assert.strictEqual(first.hash.length, 64);
      assert.deepStrictEqual(Object.keys(first), [
        'schema_version',
        'seq',
        'ts',
        'actor',
        'stage',
        'type',
        'payload',
        'prev_hash',
        'hash'
      ]);
      assert.strictEqual(stream.getLedgerPath(), path.resolve(ledgerPath));
      assert.strictEqual(stream.verify().ok, true);

      const lines = fs.readFileSync(ledgerPath, 'utf8').trimEnd().split('\n');
      const edited = JSON.parse(lines[1]);
      edited.stage = 'COMPLETED';
      lines[1] = JSON.stringify(edited);
      fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');
      const tampered = stream.verify();
      assert.strictEqual(tampered.ok, false);
      assert.strictEqual(tampered.seq, 2);
      assert.match(tampered.error.message, /seq 2/);
    } finally {
      fs.rmSync(workspace, { recursive: true });
    }
  });
});
