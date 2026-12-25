const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStateRepository } = require('../helpers/state-repo.ts');
const { FileStateRepository } = require('../../dist/infrastructure/file-state-repository');
const { LeaseHeartbeatUseCase } = require('../../dist/application');
const { StageLease, STAGE_IMPLEMENT, ROLE_IMPLEMENTER } = require('../../dist/domain');

const NOW = '2026-12-24T00:00:00.000Z';

function baseSnapshot(overrides: Record<string, unknown> = {}): any {
  return {
    version: '1.0.0',
    currentStage: STAGE_IMPLEMENT,
    mode: 'standard',
    issue: 606,
    baseBranch: 'main',
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: STAGE_IMPLEMENT, timestamp: NOW }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    planRevisionCount: 0,
    implementToGateLoops: 0,
    ...overrides
  };
}

class TrackingRepository {
  public readonly inner: any;
  public saveCount = 0;

  constructor(options: any) {
    this.inner = createStateRepository(options);
  }

  async load(): Promise<any> {
    return await Promise.resolve(this.inner.load());
  }

  async save(snapshot: any): Promise<void> {
    this.saveCount += 1;
    await Promise.resolve(this.inner.save(snapshot));
  }

  async reset(): Promise<void> {
    await Promise.resolve(this.inner.reset());
  }

  getStateFilePath(): string {
    return this.inner.getStateFilePath();
  }
}

describe('LeaseHeartbeatUseCase (issue #606)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-heartbeat-'));
    FileStateRepository.clearWorkspaceRootCache();
  });

  afterEach(() => {
    FileStateRepository.clearWorkspaceRootCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('heartbeat extends an unexpired lease and refuses an expired one without writing', async () => {
    const lease = StageLease.acquire({
      issue: 606,
      stage: STAGE_IMPLEMENT,
      role: ROLE_IMPLEMENTER,
      attempt: 1,
      now: NOW,
      ttlSeconds: 120
    });
    const tracking = new TrackingRepository({ workspaceDir: tempDir, issue: 606 });
    await tracking.inner.save(baseSnapshot({ activeLease: lease.toJSON() }));
    tracking.saveCount = 0;

    const useCase = new LeaseHeartbeatUseCase(tracking as any);
    const result = await useCase.execute({
      issue: 606,
      now: '2026-12-24T00:01:00.000Z',
      ttlSeconds: 120
    });
    assert.strictEqual(result.renewed, true);
    const renewed = result;
    assert.strictEqual(renewed.lease.leaseId, lease.leaseId);
    assert.ok(Date.parse(renewed.lease.expiresAt) > Date.parse(lease.expiresAt));
    assert.strictEqual(tracking.saveCount, 1);

    const saveCountBefore = tracking.saveCount;
    const expiredResult = await useCase.execute({
      issue: 606,
      now: '2026-12-24T01:00:00.000Z',
      ttlSeconds: 120
    });
    assert.strictEqual(expiredResult.success, false);
    assert.strictEqual(expiredResult.expired, true);
    assert.strictEqual(tracking.saveCount, saveCountBefore);
    const saveCountAfterExpired = tracking.saveCount;
    assert.strictEqual(saveCountAfterExpired, saveCountBefore);

    const dryRun = await useCase.execute({
      issue: 606,
      now: '2026-12-24T00:02:00.000Z',
      ttlSeconds: 120,
      dryRun: true
    });
    assert.strictEqual(dryRun.dryRun, true);
    assert.strictEqual(dryRun.persisted, false);
    assert.strictEqual(tracking.saveCount, saveCountBefore);
  });
});
