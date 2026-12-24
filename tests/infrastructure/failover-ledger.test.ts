const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStateRepository } = require('../helpers/state-repo.ts');
const { FileStateRepository } = require('../../dist/infrastructure/file-state-repository');
const { FileEventLedger } = require('../../dist/infrastructure/file-event-ledger');
const {
  LEDGER_EVENT_TYPES,
  LEDGER_AUDIT_ONLY_TYPES,
  deriveSnapshotFromLedger,
  StateMachine,
  GATE_CIRCUIT_BREAKER
} = require('../../dist/domain');

describe('FAILOVER event ledger semantics (issue #605)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-failover-ledger-'));
    FileStateRepository.clearWorkspaceRootCache();
  });

  afterEach(() => {
    FileStateRepository.clearWorkspaceRootCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('FAILOVER events are audit-only in the ledger and preserve a pending gate across replay', () => {
    assert.strictEqual(LEDGER_EVENT_TYPES.includes('FAILOVER'), true);
    assert.strictEqual(LEDGER_AUDIT_ONLY_TYPES.includes('FAILOVER'), true);

    const repo = createStateRepository({ workspaceDir: tempDir, issue: 605 });
    const sm = StateMachine.createInitial({ issue: 605 });
    sm.transition('DISCOVERY');
    sm.transition('PLAN');
    sm.pauseAtGate(GATE_CIRCUIT_BREAKER);
    const paused = sm.toSnapshot();
    repo.save(paused);

    repo.appendEvent({
      type: 'FAILOVER',
      actor: 'runner:failover',
      stage: 'IMPLEMENT',
      payload: {
        from: 'opencode:p1',
        to: 'opencode:p2',
        attempt: 1,
        trigger: 'quota',
        breaker: 'providerQuota',
        action: 'failover',
        retryAfterSeconds: 30,
        provider: null
      }
    });

    assert.strictEqual(repo.verifyLedger().ok, true);
    const ledger = new FileEventLedger({ stateFilePath: repo.getStateFilePath() });
    const derived = deriveSnapshotFromLedger(ledger.readAll());
    assert.strictEqual(derived.pausedAtGate, GATE_CIRCUIT_BREAKER);
    assert.deepStrictEqual(derived, paused);

    const rebuilt = repo.rebuildStateFromLedger();
    assert.deepStrictEqual(rebuilt, paused);
  });
});
