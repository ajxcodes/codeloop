const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  FileSwarmArtifactsFactory,
  FileSwarmRunRepository
} = require('../../dist/infrastructure');
const {
  SwarmRunCheckpoint,
  SwarmIssueWorkerRecord,
  SwarmOrchestrationError,
  ValidationError,
  StateStorageError,
  resolveSwarmExecutionConfig
} = require('../../dist/domain');

const T0 = '2026-12-25T00:00:00.000Z';

function makeWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-swarm-repo-'));
}

function makeRun(runKey: string): any {
  return SwarmRunCheckpoint.initial({
    runKey,
    milestone: { number: 7, title: 'Swarm' },
    mode: 'swarm',
    collectorBranch: null,
    baseBranch: 'main',
    queueOrder: [612, 613],
    tokenBudget: 100000,
    now: T0
  });
}

function makeRecord(runKey: string, issue: number, workerPath: string): any {
  return SwarmIssueWorkerRecord.initial({
    runKey,
    issue,
    dependsOn: [],
    workerCheckpointPath: workerPath,
    now: T0
  }).withStatus('ACTIVE', T0);
}

describe('FileSwarmRepository (issue #612)', () => {
  test('withRunLock serializes concurrent critical sections', async () => {
    const workspace = makeWorkspace();
    try {
      const runKey = 'm7-swarm';
      const config = resolveSwarmExecutionConfig({});
      const artifacts = new FileSwarmArtifactsFactory().create(workspace, config, runKey);
      const repo = artifacts.runRepository;
      const order: string[] = [];
      let active = 0;
      let maxActive = 0;
      const critical = (label: string) =>
        repo.withRunLock(runKey, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          order.push(`start-${label}`);
          await new Promise((resolve) => setTimeout(resolve, 25));
          order.push(`end-${label}`);
          active -= 1;
          return label;
        });
      const results = await Promise.all([critical('a'), critical('b'), critical('c')]);
      assert.deepStrictEqual(results, ['a', 'b', 'c']);
      assert.strictEqual(maxActive, 1);
      assert.deepStrictEqual(
        order,
        ['start-a', 'end-a', 'start-b', 'end-b', 'start-c', 'end-c']
      );
      assert.strictEqual(fs.existsSync(path.join(path.dirname(artifacts.checkpointRootPath), 'swarm', runKey, 'run.lock')), false);
    } finally {
      fs.rmSync(workspace, { recursive: true });
    }
  });

  test('saves and loads distinct per-issue records and lists them sorted', async () => {
    const workspace = makeWorkspace();
    try {
      const runKey = 'm7-swarm';
      const config = resolveSwarmExecutionConfig({});
      const artifacts = new FileSwarmArtifactsFactory().create(workspace, config, runKey);
      const repo = artifacts.runRepository;
      repo.saveRun(makeRun(runKey));
      const record612 = makeRecord(runKey, 612, repo.getIssuePath(runKey, 612));
      const record613 = makeRecord(runKey, 613, repo.getIssuePath(runKey, 613));
      await Promise.all([
        Promise.resolve().then(() => repo.saveIssue(record613)),
        Promise.resolve().then(() => repo.saveIssue(record612))
      ]);
      assert.ok(fs.existsSync(repo.getIssuePath(runKey, 612)));
      assert.ok(fs.existsSync(repo.getIssuePath(runKey, 613)));
      assert.strictEqual(new Set([record612.workerCheckpointPath, record613.workerCheckpointPath]).size, 2);
      assert.strictEqual(repo.loadRun(runKey).milestone.number, 7);
      assert.strictEqual(repo.loadIssue(runKey, 612).issue, 612);
      const listed = repo.listIssues(runKey);
      assert.deepStrictEqual(listed.map((record: any) => record.issue), [612, 613]);
    } finally {
      fs.rmSync(workspace, { recursive: true });
    }
  });

  test('refuses corrupt run/issue files and invalid issue filenames', () => {
    const workspace = makeWorkspace();
    try {
      const runKey = 'm7-swarm';
      const repo = new FileSwarmRunRepository({
        workspaceDir: workspace,
        checkpointRoot: '.codeloop/swarm',
        eventsFile: '.codeloop/swarm.events.jsonl',
        runKey
      });
      fs.mkdirSync(path.dirname(repo.getRunPath(runKey)), { recursive: true });
      fs.writeFileSync(repo.getRunPath(runKey), '{"schemaVersion": 99}');
      assert.throws(
        () => repo.loadRun(runKey),
        (err: any) =>
          err instanceof SwarmOrchestrationError &&
          err.reason === 'corrupt_state' &&
          err.message.includes(repo.getRunPath(runKey))
      );
      fs.writeFileSync(repo.getRunPath(runKey), '{"schemaVersion":');
      assert.throws(
        () => repo.loadRun(runKey),
        (err: any) =>
          err instanceof SwarmOrchestrationError &&
          err.reason === 'corrupt_state' &&
          err.message.includes(repo.getRunPath(runKey))
      );

      const issuePath = repo.getIssuePath(runKey, 612);
      fs.mkdirSync(path.dirname(issuePath), { recursive: true });
      fs.writeFileSync(issuePath, '{"schemaVersion": 1, "issue": 612}');
      assert.throws(
        () => repo.loadIssue(runKey, 612),
        (err: any) =>
          err instanceof SwarmOrchestrationError &&
          err.reason === 'corrupt_state' &&
          err.message.includes(issuePath)
      );
      assert.throws(
        () => repo.loadIssue(runKey, 0),
        (err: any) => err instanceof ValidationError
      );
      assert.throws(
        () => repo.getIssuePath(runKey, -3),
        (err: any) => err instanceof ValidationError
      );
    } finally {
      fs.rmSync(workspace, { recursive: true });
    }
  });

  test('writes are guarded against real orchestrator state', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const repo = new FileSwarmRunRepository({
      workspaceDir: repoRoot,
      checkpointRoot: '.codeloop/swarm-guard-test',
      eventsFile: '.codeloop/swarm-guard-test.events.jsonl',
      runKey: 'm7-guard'
    });
    assert.throws(
      () => repo.saveRun(makeRun('m7-guard')),
      (err: any) => err instanceof StateStorageError
    );
    assert.strictEqual(fs.existsSync(repo.getRunPath('m7-guard')), false);
  });
});
