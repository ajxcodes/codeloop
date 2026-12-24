const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileStateRepository } = require('../../dist/infrastructure/file-state-repository');
const { StateMachine } = require('../../dist/domain');
const { createStateRepository } = require('../helpers/state-repo.ts');

const NOW = '2026-12-24T00:00:00.000Z';

describe('FileStateRepository token ledger (issue #604)', () => {
  test('tokenLedger survives FileStateRepository save load and event-ledger replay', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-token-ledger-'));
    try {
      FileStateRepository.clearWorkspaceRootCache();
      const repo = createStateRepository({
        workspaceDir: tempDir,
        issue: 604,
        allowWorktreeIssueMismatch: true
      });

      const sm = StateMachine.createInitial({ issue: 604 });
      sm.recordTokenUsage({
        stage: 'DISCOVERY',
        provider: 'opencode',
        model: 'gemini-2.5-pro',
        tier: 'pro',
        inputTokens: 100,
        outputTokens: 50,
        cachedTokens: 0,
        estimatedCostUsd: 0.001
      });
      const saved = sm.toSnapshot();
      assert.ok(Array.isArray(saved.tokenLedger));

      repo.save(saved);
      const loaded = repo.load();
      assert.ok(loaded);
      assert.deepStrictEqual(loaded!.tokenLedger, saved.tokenLedger);

      // Delete the checkpoint cache: the event ledger must replay the same ledger.
      fs.rmSync(repo.getStateFilePath(), { force: true });
      const replayed = repo.load();
      assert.ok(replayed);
      assert.deepStrictEqual(replayed!.tokenLedger, saved.tokenLedger);

      // A legacy saved snapshot without tokenLedger stays without the key.
      const legacyRepo = createStateRepository({
        workspaceDir: tempDir,
        issue: 605,
        allowWorktreeIssueMismatch: true
      });
      const legacySnapshot = {
        version: '1.0.0',
        currentStage: 'DISCOVERY',
        mode: 'standard',
        issue: 605,
        milestoneTitle: null,
        baseBranch: 'main',
        worktree: null,
        planDir: null,
        planPath: null,
        triagePayload: null,
        triageDisposition: null,
        createdAt: NOW,
        updatedAt: NOW,
        history: [{ stage: 'DISCOVERY', timestamp: NOW }],
        pausedAtGate: null,
        pausedAtTimestamp: null,
        totalHumanWaitMs: 0,
        planRevisionCount: 0,
        implementToGateLoops: 0,
        reviewDispatchCount: 0
      };
      legacyRepo.save(legacySnapshot);
      const rawFile = fs.readFileSync(legacyRepo.getStateFilePath(), 'utf8');
      assert.ok(!rawFile.includes('tokenLedger'), rawFile);
      const loadedLegacy = legacyRepo.load();
      assert.ok(loadedLegacy);
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(loadedLegacy, 'tokenLedger'),
        false
      );
      const legacyMachine = StateMachine.fromSnapshot(loadedLegacy!);
      assert.strictEqual(legacyMachine.tokenLedger.length, 0);
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(legacyMachine.toSnapshot(), 'tokenLedger'),
        false
      );
    } finally {
      FileStateRepository.clearWorkspaceRootCache();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
