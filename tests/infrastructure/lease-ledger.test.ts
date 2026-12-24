const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStateRepository } = require('../helpers/state-repo.ts');
const { FileStateRepository } = require('../../dist/infrastructure/file-state-repository');
const { FileEventLedger } = require('../../dist/infrastructure/file-event-ledger');
const { StageLease, STAGE_IMPLEMENT, ROLE_IMPLEMENTER } = require('../../dist/domain');

const NOW = '2026-12-24T00:00:00.000Z';

function snapshot(overrides: Record<string, unknown> = {}): any {
  return {
    version: '1.0.0',
    currentStage: 'IMPLEMENT',
    mode: 'standard',
    issue: 606,
    milestoneTitle: null,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    planPath: null,
    triagePayload: null,
    triageDisposition: null,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: 'IMPLEMENT', timestamp: NOW }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    planRevisionCount: 0,
    implementToGateLoops: 0,
    reviewDispatchCount: 0,
    discoveryDispatchCount: 0,
    planDispatchCount: 0,
    implementationDispatchCount: 0,
    planEmptyParkCount: 0,
    pullRequest: null,
    discoveryMutationBaseline: null,
    ...overrides
  };
}

function assertOrderedSubsequence(types: string[], expected: string[]): void {
  let cursor = -1;
  for (const type of expected) {
    const index = types.indexOf(type, cursor + 1);
    assert.ok(index > cursor, `expected ${type} after index ${cursor} in [${types.join(', ')}]`);
    cursor = index;
  }
}

describe('stage lease ledger events (issue #606)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-lease-ledger-'));
    FileStateRepository.clearWorkspaceRootCache();
  });

  afterEach(() => {
    FileStateRepository.clearWorkspaceRootCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('save emits LEASE_ACQUIRED HEARTBEAT RECLAIMED and RELEASED with replayable snapshots', () => {
    const repo = createStateRepository({ workspaceDir: tempDir, issue: 606 });
    const base = snapshot();
    repo.save(base);

    const lease1 = StageLease.acquire({
      issue: 606,
      stage: STAGE_IMPLEMENT,
      role: ROLE_IMPLEMENTER,
      attempt: 1,
      now: NOW,
      ttlSeconds: 120
    });
    repo.save(snapshot({ activeLease: lease1.toJSON() }));

    const renewed = lease1.renew('2026-12-24T00:01:00.000Z', 120);
    repo.save(snapshot({ activeLease: renewed.toJSON() }));

    const lease2 = StageLease.acquire({
      issue: 606,
      stage: STAGE_IMPLEMENT,
      role: ROLE_IMPLEMENTER,
      attempt: 2,
      now: '2026-12-24T00:05:00.000Z',
      ttlSeconds: 120
    });
    const reclaimedSnapshot = snapshot({
      activeLease: lease2.toJSON(),
      leaseAbandonCount: 1
    });
    repo.save(reclaimedSnapshot);

    const expectedSnapshot = snapshot({ leaseAbandonCount: 1 });
    repo.save(expectedSnapshot);

    const ledger = new FileEventLedger({ stateFilePath: repo.getStateFilePath() });
    const types = ledger.readAll().map((event: any) => event.type);
    assertOrderedSubsequence(types, [
      'LEASE_ACQUIRED',
      'LEASE_HEARTBEAT',
      'LEASE_RECLAIMED',
      'LEASE_ACQUIRED',
      'LEASE_RELEASED'
    ]);
    assert.strictEqual(ledger.verify().ok, true);
    assert.deepStrictEqual(repo.load(), expectedSnapshot);

    const events = ledger.readAll();
    const reclaimed = events.find((event: any) => event.type === 'LEASE_RECLAIMED');
    assert.deepStrictEqual(reclaimed.payload.reclaimedLease, renewed.toJSON());
    assert.strictEqual(reclaimed.payload.leaseAbandonCount, 1);
    const acquired = events.filter((event: any) => event.type === 'LEASE_ACQUIRED');
    assert.strictEqual(acquired.length, 2);
    assert.ok(acquired.every((event: any) => event.payload.lease && event.payload.lease.expiresAt));
  });
});
