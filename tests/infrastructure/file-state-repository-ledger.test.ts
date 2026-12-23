const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStateRepository } = require('../helpers/state-repo.ts');
const { FileStateRepository } = require('../../dist/infrastructure/file-state-repository');
const { FileEventLedger } = require('../../dist/infrastructure/file-event-ledger');
const { StateStorageError, MSG_STATE_MUTATION_FORBIDDEN_ROOT_STATE } = require('../../dist/domain');

const REPO_ROOT = path.resolve(__dirname, '../..');
const NOW = '2026-12-23T00:00:00.000Z';

function snapshot(overrides: Record<string, unknown> = {}): any {
  const stage = (overrides.currentStage as string) ?? 'IMPLEMENT';
  return {
    version: '1.0.0',
    currentStage: stage,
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
    history: [{ stage, timestamp: NOW }],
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

function taskLedger(dir: string, issue: number): any {
  return new FileEventLedger({
    stateFilePath: path.join(dir, '.agyloop', 'tasks', `${issue}.json`)
  });
}

function rootLedger(dir: string): any {
  return new FileEventLedger({
    stateFilePath: path.join(dir, '.agyloop', 'state.json')
  });
}

function assertOrderedSubsequence(types: string[], expected: string[]): void {
  let cursor = -1;
  for (const type of expected) {
    const index = types.indexOf(type, cursor + 1);
    assert.ok(index > cursor, `expected ${type} after index ${cursor} in [${types.join(', ')}]`);
    cursor = index;
  }
}

describe('FileStateRepository event ledger integration (issue #595)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-repo-ledger-'));
    FileStateRepository.clearWorkspaceRootCache();
  });

  afterEach(() => {
    FileStateRepository.clearWorkspaceRootCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('TR-6: load derives state from the ledger after cache deletion and cache-only tamper', () => {
    const repo = createStateRepository({ workspaceDir: tempDir, issue: 595 });
    const first = snapshot({ currentStage: 'IMPLEMENT' });
    const second = snapshot({
      currentStage: 'QUALITY_GATE',
      history: [
        { stage: 'IMPLEMENT', timestamp: NOW },
        { stage: 'QUALITY_GATE', timestamp: NOW }
      ]
    });
    repo.save(first);
    repo.save(second);

    const cachePath = repo.getStateFilePath();
    assert.ok(fs.existsSync(cachePath));
    fs.rmSync(cachePath);

    const derived = repo.load();
    assert.deepStrictEqual(derived, second);
    assert.strictEqual(repo.verifyLedger().ok, true);

    // A hand-edited cache cannot override the ledger.
    fs.writeFileSync(
      cachePath,
      JSON.stringify(snapshot({ currentStage: 'COMPLETED', issue: 595 }))
    );
    assert.deepStrictEqual(repo.load(), second);
  });

  test('load throws StateStorageError naming the bad seq when the ledger is tampered', () => {
    const repo = createStateRepository({ workspaceDir: tempDir, issue: 595 });
    repo.save(snapshot({ currentStage: 'IMPLEMENT' }));
    repo.save(snapshot({
      currentStage: 'QUALITY_GATE',
      history: [
        { stage: 'IMPLEMENT', timestamp: NOW },
        { stage: 'QUALITY_GATE', timestamp: NOW }
      ]
    }));
    const ledgerPath = repo.getLedgerFilePath();
    const lines = fs.readFileSync(ledgerPath, 'utf8').trimEnd().split('\n');
    const edited = JSON.parse(lines[1]);
    edited.stage = 'COMPLETED';
    lines[1] = JSON.stringify(edited);
    fs.writeFileSync(ledgerPath, lines.join('\n') + '\n');

    assert.throws(
      () => repo.load(),
      (err: any) => err instanceof StateStorageError && String(err.message).includes('seq 2')
    );
  });

  test('TR-11: save emits transition, pause, deviation, triage disposition, review verdict and resume events', () => {
    const repo = createStateRepository({ workspaceDir: tempDir, issue: 595 });
    repo.save(snapshot({ currentStage: 'IMPLEMENT' }));

    repo.save(
      snapshot({
        currentStage: 'QUALITY_GATE',
        history: [
          { stage: 'IMPLEMENT', timestamp: NOW },
          { stage: 'QUALITY_GATE', timestamp: NOW }
        ]
      })
    );
    repo.save(
      snapshot({
        currentStage: 'QUALITY_GATE',
        pausedAtGate: 'APPROVAL',
        pausedAtTimestamp: NOW,
        history: [
          { stage: 'IMPLEMENT', timestamp: NOW },
          { stage: 'QUALITY_GATE', timestamp: NOW }
        ]
      })
    );
    repo.save(
      snapshot({
        currentStage: 'QUALITY_GATE',
        pausedAtGate: 'APPROVAL',
        pausedAtTimestamp: NOW,
        planDeviations: [
          {
            id: 'PD-1',
            planSection: 'Test Register',
            planLiteral: 'literal',
            implementedAssertion: 'assertion',
            reason: 'reason',
            files: [],
            recordedAt: NOW,
            acknowledged: false,
            acknowledgedAt: null,
            acknowledgementReason: null
          }
        ],
        history: [
          { stage: 'IMPLEMENT', timestamp: NOW },
          { stage: 'QUALITY_GATE', timestamp: NOW }
        ]
      })
    );
    repo.save(
      snapshot({
        currentStage: 'QUALITY_GATE',
        pausedAtGate: 'APPROVAL',
        pausedAtTimestamp: NOW,
        triageDisposition: {
          prNumber: 7,
          action: 'completed',
          recordedAt: NOW,
          feedbackKeys: ['id:1']
        },
        history: [
          { stage: 'IMPLEMENT', timestamp: NOW },
          { stage: 'QUALITY_GATE', timestamp: NOW }
        ]
      })
    );
    repo.save(
      snapshot({
        currentStage: 'QUALITY_GATE',
        pausedAtGate: 'APPROVAL',
        pausedAtTimestamp: NOW,
        triageDisposition: {
          prNumber: 7,
          action: 'completed',
          recordedAt: NOW,
          feedbackKeys: ['id:1']
        },
        history: [
          { stage: 'IMPLEMENT', timestamp: NOW },
          {
            stage: 'QUALITY_GATE',
            timestamp: NOW,
            metadata: { reviewVerdict: 'APPROVED', reviewSource: 'reviewer-output' }
          }
        ]
      })
    );
    repo.save(
      snapshot({
        currentStage: 'QUALITY_GATE',
        pausedAtGate: null,
        pausedAtTimestamp: null,
        triageDisposition: {
          prNumber: 7,
          action: 'completed',
          recordedAt: NOW,
          feedbackKeys: ['id:1']
        },
        history: [
          { stage: 'IMPLEMENT', timestamp: NOW },
          {
            stage: 'QUALITY_GATE',
            timestamp: NOW,
            metadata: { reviewVerdict: 'APPROVED', reviewSource: 'reviewer-output' }
          }
        ]
      })
    );

    const events = taskLedger(tempDir, 595).readAll();
    const types = events.map((event: any) => event.type);
    assert.strictEqual(events[0].type, 'INIT');
    assertOrderedSubsequence(types, [
      'TRANSITION',
      'PAUSE',
      'DEVIATION',
      'TRIAGE_DISPOSITION',
      'REVIEW_VERDICT',
      'RESUME'
    ]);
    assert.strictEqual(taskLedger(tempDir, 595).verify().ok, true);
  });

  test('reset appends RESET without truncating history and removes the cache file', () => {
    const repo = createStateRepository({ workspaceDir: tempDir, issue: 595 });
    repo.save(snapshot({ currentStage: 'TRIAGE' }));
    const ledger = rootLedger(tempDir);
    assert.strictEqual(ledger.exists(), false);

    const rootRepo = createStateRepository({
      workspaceDir: tempDir,
      stateFilePath: path.join(tempDir, '.agyloop', 'state.json')
    });
    rootRepo.save(snapshot({ currentStage: 'TRIAGE', issue: null }));
    const before = fs.readFileSync(ledger.getLedgerPath(), 'utf8').trimEnd().split('\n');
    rootRepo.reset();
    const after = fs.readFileSync(ledger.getLedgerPath(), 'utf8').trimEnd().split('\n');
    assert.strictEqual(after.length, before.length + 1);
    assert.deepStrictEqual(after.slice(0, before.length), before);
    const last = JSON.parse(after[after.length - 1]);
    assert.strictEqual(last.type, 'RESET');
    assert.strictEqual(last.payload.scope, 'root');
    assert.strictEqual(last.payload.snapshot, null);
    assert.strictEqual(fs.existsSync(rootRepo.getStateFilePath()), false);
    assert.strictEqual(ledger.verify().ok, true);
    assert.strictEqual(rootRepo.load(), null);
  });

  test('resetTask appends RESET, preserves ledger history and keeps boolean semantics', () => {
    const repo = createStateRepository({ workspaceDir: tempDir, issue: 10 });
    repo.save(snapshot({ issue: 10, currentStage: 'TRIAGE' }));
    const ledger = taskLedger(tempDir, 10);
    const before = fs.readFileSync(ledger.getLedgerPath(), 'utf8').trimEnd().split('\n');

    assert.strictEqual(repo.resetTask(10), true);
    const after = fs.readFileSync(ledger.getLedgerPath(), 'utf8').trimEnd().split('\n');
    assert.strictEqual(after.length, before.length + 1);
    assert.deepStrictEqual(after.slice(0, before.length), before);
    const last = JSON.parse(after[after.length - 1]);
    assert.strictEqual(last.type, 'RESET');
    assert.strictEqual(last.payload.scope, 'task');
    assert.strictEqual(last.payload.issue, 10);
    assert.strictEqual(fs.existsSync(repo.getStateFilePath()), false);
    assert.strictEqual(ledger.verify().ok, true);
    assert.strictEqual(repo.resetTask(11), false, 'nothing exists for issue 11');
  });

  test('resetAll appends RESET to every addressed ledger and removes all caches', () => {
    const rootRepo = createStateRepository({
      workspaceDir: tempDir,
      stateFilePath: path.join(tempDir, '.agyloop', 'state.json')
    });
    const repo10 = createStateRepository({ workspaceDir: tempDir, issue: 10 });
    const repo20 = createStateRepository({ workspaceDir: tempDir, issue: 20 });
    rootRepo.save(snapshot({ issue: null, currentStage: 'PLAN' }));
    repo10.save(snapshot({ issue: 10, currentStage: 'IMPLEMENT' }));
    repo20.save(snapshot({ issue: 20, currentStage: 'REVIEW' }));

    rootRepo.resetAll();
    assert.strictEqual(fs.existsSync(rootRepo.getStateFilePath()), false);
    assert.strictEqual(fs.existsSync(repo10.getStateFilePath()), false);
    assert.strictEqual(fs.existsSync(repo20.getStateFilePath()), false);
    for (const [ledger, issue] of [
      [rootLedger(tempDir), null],
      [taskLedger(tempDir, 10), 10],
      [taskLedger(tempDir, 20), 20]
    ] as Array<[any, number | null]>) {
      const events = ledger.readAll();
      const last = events[events.length - 1];
      assert.strictEqual(last.type, 'RESET');
      assert.strictEqual(last.payload.scope, 'all');
      assert.strictEqual(last.payload.issue, issue);
      assert.strictEqual(ledger.verify().ok, true);
    }
  });

  test('a legacy checkpoint without a ledger migrates with INIT then the diff event', () => {
    const legacy = snapshot({ issue: 595, currentStage: 'IMPLEMENT' });
    const taskPath = path.join(tempDir, '.agyloop', 'tasks', '595.json');
    fs.mkdirSync(path.dirname(taskPath), { recursive: true });
    fs.writeFileSync(taskPath, JSON.stringify(legacy));

    const repo = createStateRepository({ workspaceDir: tempDir, issue: 595 });
    assert.deepStrictEqual(repo.load(), legacy);
    const next = snapshot({
      issue: 595,
      currentStage: 'QUALITY_GATE',
      history: [
        { stage: 'IMPLEMENT', timestamp: NOW },
        { stage: 'QUALITY_GATE', timestamp: NOW }
      ]
    });
    repo.save(next);

    const events = taskLedger(tempDir, 595).readAll();
    assert.strictEqual(events[0].type, 'INIT');
    assert.deepStrictEqual(events[0].payload.snapshot, legacy);
    assert.ok(events.length >= 2);
    assert.ok(events.slice(1).some((event: any) => event.type === 'TRANSITION'));
    assert.strictEqual(taskLedger(tempDir, 595).verify().ok, true);
  });

  test('resetTask seeds a legacy checkpoint as INIT then RESET so history is not lost', () => {
    const taskPath = path.join(tempDir, '.agyloop', 'tasks', '10.json');
    fs.mkdirSync(path.dirname(taskPath), { recursive: true });
    fs.writeFileSync(taskPath, JSON.stringify(snapshot({ issue: 10, currentStage: 'TRIAGE' })));

    const repo = createStateRepository({ workspaceDir: tempDir });
    assert.strictEqual(repo.resetTask(10), true);
    const events = taskLedger(tempDir, 10).readAll();
    assert.deepStrictEqual(events.map((event: any) => event.type), ['INIT', 'RESET']);
    assert.strictEqual(taskLedger(tempDir, 10).verify().ok, true);
  });

  test('listAllStates derives ledger-only states and dedupes by state path', () => {
    const repo = createStateRepository({ workspaceDir: tempDir });
    const taskRepo = createStateRepository({ workspaceDir: tempDir, issue: 10 });
    const saved = snapshot({ issue: 10, currentStage: 'IMPLEMENT' });
    taskRepo.save(saved);
    fs.rmSync(taskRepo.getStateFilePath());

    const states = repo.listAllStates();
    assert.strictEqual(states.length, 1);
    assert.deepStrictEqual(states[0], saved);

    taskRepo.resetTask(10);
    assert.strictEqual(repo.listAllStates().length, 0);
  });

  test('forIssue creates nothing and exposes a lazy ledger path', () => {
    const virgin = path.join(tempDir, 'virgin');
    const repo = createStateRepository({ workspaceDir: virgin });
    const scoped = repo.forIssue(226);
    assert.strictEqual(
      scoped.getLedgerFilePath(),
      path.join(virgin, '.agyloop', 'ledger', 'tasks', '226.jsonl')
    );
    assert.strictEqual(fs.existsSync(virgin), false);
  });

  test('sandbox guard covers ledger writes (real root state is refused)', () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const repo = createStateRepository({
        workspaceDir: REPO_ROOT,
        stateFilePath: path.join(REPO_ROOT, '.agyloop', 'state.json')
      });
      assert.throws(
        () =>
          repo.appendEvent({
            type: 'CONTEXT',
            actor: 'test',
            stage: 'TRIAGE',
            payload: {}
          }),
        (err: any) =>
          err instanceof StateStorageError &&
          err.message === MSG_STATE_MUTATION_FORBIDDEN_ROOT_STATE
      );
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  test('rebuildStateFromLedger reproduces the snapshot after cache deletion', () => {
    const repo = createStateRepository({ workspaceDir: tempDir, issue: 595 });
    const saved = snapshot({
      currentStage: 'TRIAGE',
      pausedAtGate: 'CIRCUIT_BREAKER',
      pausedAtTimestamp: NOW
    });
    repo.save(saved);
    fs.rmSync(repo.getStateFilePath());

    const rebuilt = repo.rebuildStateFromLedger();
    assert.deepStrictEqual(rebuilt, saved);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(repo.getStateFilePath(), 'utf8')), saved);
  });
});
