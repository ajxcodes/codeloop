/**
 * codeloop - TriageEvidence Value Object Tests (issue #573)
 *
 * TE1 - source-qualified keys cannot collide across sources and validate their prefix
 * TE2 - evidence serializes in the frozen ledger shape and round-trips without loss
 * TE3 - triageEvidence round-trips through the state repository and a legacy checkpoint loads empty
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  TriageEvidence,
  StateMachine,
  hydrateTriageEvidence
} = require('../../dist/domain');
const { createStateRepository } = require('../helpers/state-repo.ts');

const NOW = '2026-12-01T00:00:00.000Z';

describe('TriageEvidence value object (issue #573)', () => {
  test('TE1: source-qualified keys cannot collide across sources and validate their prefix', () => {
    assert.throws(() =>
      new TriageEvidence({
        source: 'ci-check',
        key: 'id:101',
        summary: 'x',
        issue: 900,
        headSha: 'abc123'
      })
    );
    assert.throws(() =>
      new TriageEvidence({
        source: 'pr-comment',
        key: 'ci:42:abc123',
        summary: 'x',
        issue: 900,
        prNumber: 7
      })
    );
    assert.strictEqual(
      new TriageEvidence({
        source: 'operator-note',
        key: 'note:' + 'a'.repeat(64),
        summary: 'x',
        issue: 900
      }).toJSON().source,
      'operator-note'
    );
  });

  test('TE2: evidence serializes in the frozen ledger shape and round-trips without loss', () => {
    const e = new TriageEvidence({
      source: 'ci-check',
      key: 'ci:42:abc123',
      summary: 'check failed',
      issue: 900,
      prNumber: 7,
      headSha: 'abc123',
      meta: { checkRunId: 42 },
      recordedAt: NOW
    });

    assert.deepStrictEqual(e.toJSON(), {
      schemaVersion: 1,
      source: 'ci-check',
      key: 'ci:42:abc123',
      anchor: { issue: 900, prNumber: 7, headSha: 'abc123' },
      summary: 'check failed',
      meta: { checkRunId: 42 },
      recordedAt: NOW
    });

    const rehydrated = TriageEvidence.fromJSON(e.toJSON());
    assert.ok(rehydrated, 'the frozen record must hydrate');
    assert.deepStrictEqual(rehydrated.toJSON(), e.toJSON());
    assert.strictEqual(TriageEvidence.fromJSON({ schemaVersion: 2 }), null);
    assert.strictEqual(hydrateTriageEvidence([{ schemaVersion: 1 }, e.toJSON()]).length, 1);
  });

  test('TE3: triageEvidence round-trips through the state repository and a legacy checkpoint loads empty', () => {
    const legacy: any = {
      version: '1.0.0',
      currentStage: 'COMPLETED',
      mode: 'standard',
      issue: 900,
      createdAt: NOW,
      updatedAt: NOW,
      history: []
    };
    assert.strictEqual(StateMachine.fromSnapshot(legacy).triageEvidence.length, 0);
    assert.strictEqual(
      'triageEvidence' in StateMachine.createInitial({ issue: 900 }).toSnapshot(),
      false
    );

    const evidence = new TriageEvidence({
      source: 'operator-note',
      key: 'note:' + 'b'.repeat(64),
      summary: 'operator note: investigate flaky check',
      issue: 900,
      recordedAt: NOW
    });

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-triage-evidence-'));
    const originalCwd = process.cwd;
    try {
      const stateFile = path.join(tempDir, '.agyloop', 'state.json');
      const repo = createStateRepository({ stateFilePath: stateFile });
      process.cwd = () => tempDir;

      const sm = StateMachine.createInitial({ issue: 900 });
      sm.setTriageEvidence([evidence]);
      repo.save(sm.toSnapshot());

      const raw = repo.load();
      assert.ok(raw, 'the checkpoint must be readable');
      const loaded = StateMachine.fromSnapshot(raw!);
      assert.deepStrictEqual(
        loaded.triageEvidence.map((entry: any) => entry.toJSON()),
        [evidence.toJSON()]
      );
    } finally {
      process.cwd = originalCwd;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
