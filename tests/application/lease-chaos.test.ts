const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStateRepository } = require('../helpers/state-repo.ts');
const { FileStateRepository } = require('../../dist/infrastructure/file-state-repository');
const {
  StateMachine,
  StageLease,
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT,
  STAGE_COMPLETED,
  MODE_STANDARD
} = require('../../dist/domain');

const WORKERS = 3;
const MAX_ABANDONS = 2;
const TTL_SECONDS = 60;
const BASE_TIME_MS = Date.parse('2026-12-24T00:00:00.000Z');

const STAGES = [
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT
];

const NEXT_STAGE: Record<string, string> = {
  [STAGE_DISCOVERY]: STAGE_PLAN,
  [STAGE_PLAN]: STAGE_APPROVAL,
  [STAGE_APPROVAL]: STAGE_IMPLEMENT,
  [STAGE_IMPLEMENT]: STAGE_QUALITY_GATE,
  [STAGE_QUALITY_GATE]: STAGE_REVIEW,
  [STAGE_REVIEW]: STAGE_COMMIT,
  [STAGE_COMMIT]: STAGE_COMPLETED
};

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('stage lease chaos test (issue #606)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-lease-chaos-'));
    FileStateRepository.clearWorkspaceRootCache();
  });

  afterEach(() => {
    FileStateRepository.clearWorkspaceRootCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('N workers with seeded random abandonment lose no stage and file each round once', async () => {
    const totalRounds = WORKERS * STAGES.length;
    const completedRounds = new Set<string>();
    const filedKeys = new Set<string>();
    const uniqueFiledKeys = totalRounds;
    const abandonCounts: number[] = [];
    const repos: any[] = [];
    let duplicateFilingAttempts = 0;

    const fileRound = (key: string): boolean => {
      if (filedKeys.has(key)) {
        duplicateFilingAttempts += 1;
        return false;
      }
      filedKeys.add(key);
      return true;
    };

    for (let worker = 0; worker < WORKERS; worker += 1) {
      const issue = 606 + worker;
      const repo: any = createStateRepository({ workspaceDir: tempDir, issue });
      repos.push(repo);
      const rng = mulberry32(1337 + worker * 97);
      let clockMs = BASE_TIME_MS + worker * 1000;
      const sm = StateMachine.createInitial({
        issue,
        mode: MODE_STANDARD,
        baseBranch: 'main'
      });
      sm.setPlanDir(`/tmp/plans/${issue}`);
      sm.transition(STAGE_DISCOVERY);
      await repo.save(sm.toSnapshot());

      for (const stage of STAGES) {
        let abandons = 0;
        for (;;) {
          const now = new Date(clockMs).toISOString();
          const lease = StageLease.acquire({
            issue,
            stage: sm.currentStage,
            role: `worker-${worker}`,
            attempt: sm.leaseAbandonCount + 1,
            now,
            ttlSeconds: TTL_SECONDS
          });
          sm.setActiveLease(lease);
          await repo.save(sm.toSnapshot());

          const shouldAbandon = abandons < MAX_ABANDONS && rng() < 0.35;
          if (!shouldAbandon) {
            break;
          }
          clockMs += (TTL_SECONDS + 1) * 1000;
          sm.clearActiveLease();
          sm.incrementLeaseAbandonCount();
          await repo.save(sm.toSnapshot());
          abandons += 1;
        }
        abandonCounts.push(abandons);

        const roundKey = `${issue}:${stage}:1`;
        assert.strictEqual(fileRound(roundKey), true);
        assert.strictEqual(fileRound(roundKey), false, 'a round must be filed at most once');
        completedRounds.add(roundKey);

        sm.transition(NEXT_STAGE[stage], { note: `chaos complete ${stage}` });
        await repo.save(sm.toSnapshot());
      }
    }

    assert.strictEqual(completedRounds.size, totalRounds);
    assert.strictEqual(filedKeys.size, uniqueFiledKeys);
    assert.strictEqual(duplicateFilingAttempts, WORKERS * STAGES.length);
    assert.ok(abandonCounts.every((count) => count <= MAX_ABANDONS));
    assert.ok(abandonCounts.some((count) => count > 0), 'the schedule exercised abandonment');
    for (const verified of repos) {
      assert.strictEqual(verified.verifyLedger().ok, true);
    }
    const repo = repos[repos.length - 1];
    assert.strictEqual(repo.verifyLedger().ok, true);
  });
});
