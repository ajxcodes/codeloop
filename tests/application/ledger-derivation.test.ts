const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { createStateRepository } = require('../helpers/state-repo.ts');

const NOW = '2026-12-23T00:00:00.000Z';

function snapshot(overrides: Record<string, unknown> = {}): any {
  return {
    version: '1.0.0',
    currentStage: 'TRIAGE',
    mode: 'standard',
    issue: 595,
    milestoneTitle: null,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    planPath: null,
    triagePayload: null,
    triageDisposition: null,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: 'TRIAGE', timestamp: NOW }],
    pausedAtGate: 'CIRCUIT_BREAKER',
    pausedAtTimestamp: NOW,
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

function writeSeededCheckpoint(dir: string, value: any): void {
  const file = path.join(dir, '.agyloop', 'tasks', '595.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function seedLedgerState(dir: string, value: any, deleteCache: boolean): void {
  const repo = createStateRepository({ workspaceDir: dir, issue: 595 });
  repo.save(value);
  if (deleteCache) {
    fs.rmSync(repo.getStateFilePath(), { force: true });
  } else {
    // Hand-edit the cache to prove the ledger wins.
    fs.writeFileSync(
      repo.getStateFilePath(),
      JSON.stringify(snapshot({ currentStage: 'COMPLETED', pausedAtGate: null, pausedAtTimestamp: null }))
    );
  }
}

describe('ledger-derived status and next (issue #595)', () => {
  test('TR-10: status --json key set and values are unchanged when state is derived from the ledger', async () => {
    const seededValue = snapshot();
    const seeded = await runCliInSandbox(['status', '--json', '--issue', '595'], {
      seed: (dir: string) => writeSeededCheckpoint(dir, seededValue),
      stripAnsi: true
    });
    assert.strictEqual(seeded.code, 0, seeded.stderr);
    const seededJson = JSON.parse(seeded.stdout);

    const derived = await runCliInSandbox(['status', '--json', '--issue', '595'], {
      seed: (dir: string) => seedLedgerState(dir, seededValue, false),
      stripAnsi: true
    });
    assert.strictEqual(derived.code, 0, derived.stderr);
    const derivedJson = JSON.parse(derived.stdout);

    const frozenKeys = [
      'activeTasks',
      'ciWatch',
      'currentStage',
      'discoveryDispatchCount',
      'dryRun',
      'history',
      'implementationDispatchCount',
      'ingestSources',
      'issue',
      'lastTriageApproval',
      'mode',
      'pause',
      'pausedAtGate',
      'pendingProposal',
      'planDispatchCount',
      'planEmptyParkCount',
      'planIntegrity',
      'pullRequest',
      'resolvedIssue',
      'reviewDispatchCount',
      'skippedCorrupt',
      'stateFileExists',
      'stateFilePath',
      'tokenLedger',
      'tokenSavings',
      'triageDisposition',
      'triageEntry',
      'triageEvidence',
      'updatedAt'
    ];
    assert.deepStrictEqual(Object.keys(derivedJson).sort(), frozenKeys);
    assert.deepStrictEqual(Object.keys(seededJson).sort(), frozenKeys);

    for (const key of [
      'dryRun',
      'currentStage',
      'mode',
      'issue',
      'updatedAt',
      'stateFileExists',
      'resolvedIssue',
      'pausedAtGate',
      'pause',
      'pullRequest',
      'triageDisposition',
      'triageEvidence',
      'ciWatch',
      'triageEntry',
      'pendingProposal',
      'lastTriageApproval',
      'reviewDispatchCount',
      'discoveryDispatchCount',
      'planDispatchCount',
      'implementationDispatchCount',
      'ingestSources',
      'planEmptyParkCount',
      'planIntegrity',
      'skippedCorrupt',
      'tokenLedger',
      'tokenSavings',
      'history'
    ]) {
      assert.deepStrictEqual(derivedJson[key], seededJson[key], `status --json field '${key}' drifted`);
    }
    // `stateFilePath` differs only by the sandbox directory; every row's
    // semantic fields must match the seeded checkpoint run.
    assert.strictEqual(derivedJson.activeTasks.length, seededJson.activeTasks.length);
    for (let i = 0; i < derivedJson.activeTasks.length; i += 1) {
      const derivedRow = { ...derivedJson.activeTasks[i] };
      const seededRow = { ...seededJson.activeTasks[i] };
      delete derivedRow.stateFilePath;
      delete seededRow.stateFilePath;
      assert.deepStrictEqual(derivedRow, seededRow);
    }
    assert.strictEqual(derivedJson.currentStage, 'TRIAGE');
    assert.strictEqual(derivedJson.pausedAtGate, 'CIRCUIT_BREAKER');
  });

  test('status and next derive stage and pauses from the ledger after cache deletion', async () => {
    const paused = snapshot({
      currentStage: 'IMPLEMENT',
      pausedAtGate: 'CIRCUIT_BREAKER',
      pausedAtTimestamp: NOW,
      history: [{ stage: 'IMPLEMENT', timestamp: NOW }]
    });
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'codeloop-ledger-derived-'));
    try {
      seedLedgerState(dir, paused, true);
      // Cache is absent; status --json must still resolve the ledger state.
      const status = await runCliInSandbox(['status', '--json', '--issue', '595'], {
        dir,
        mode: 'subprocess',
        stripAnsi: true,
        home: path.join(dir, '.home')
      });
      assert.strictEqual(status.code, 0, status.stderr);
      const statusJson = JSON.parse(status.stdout);
      assert.strictEqual(statusJson.currentStage, 'IMPLEMENT');
      assert.strictEqual(statusJson.pausedAtGate, 'CIRCUIT_BREAKER');
      assert.strictEqual(statusJson.stateFileExists, false);

      const next = await runCliInSandbox(
        ['next', '--json', '--dry-run', '--issue', '595'],
        {
          dir,
          mode: 'subprocess',
          stripAnsi: true,
          home: path.join(dir, '.home')
        }
      );
      assert.strictEqual(next.code, 0, next.stderr);
      const nextJson = JSON.parse(next.stdout);
      assert.strictEqual(nextJson.currentStage, 'IMPLEMENT');
      assert.strictEqual(nextJson.pause?.gate, 'CIRCUIT_BREAKER');
      assert.strictEqual(nextJson.actionable, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
