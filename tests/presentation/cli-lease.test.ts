const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { makeSandbox } = require('../helpers/sandbox.ts');
const { seedTask } = require('../helpers/state-seed.ts');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { FileStateRepository } = require('../../dist/infrastructure/file-state-repository');
const {
  StageLease,
  STAGE_IMPLEMENT,
  ROLE_IMPLEMENTER
} = require('../../dist/domain');

const ISSUE = 606;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('codeloop lease CLI (issue #606)', () => {
  test('lease heartbeat and status read and update the active lease with JSON and dry-run guards', async () => {
    const sandbox = makeSandbox({
      prefix: 'codeloop-cli-lease-',
      dirName: '',
      initialCommit: 'chore: seed'
    });
    FileStateRepository.clearWorkspaceRootCache();
    try {
      const now = new Date().toISOString();
      const lease = StageLease.acquire({
        issue: ISSUE,
        stage: STAGE_IMPLEMENT,
        role: ROLE_IMPLEMENTER,
        attempt: 1,
        now,
        ttlSeconds: 120
      });
      seedTask(sandbox.dir, {
        issue: ISSUE,
        currentStage: STAGE_IMPLEMENT,
        createdAt: now,
        updatedAt: now,
        history: [{ stage: STAGE_IMPLEMENT, timestamp: now }],
        activeLease: lease.toJSON(),
        totalHumanWaitMs: 0
      });
      const checkpointPath = path.join(sandbox.dir, '.agyloop', 'tasks', `${ISSUE}.json`);

      const heartbeatRun = await runCliInSandbox(
        ['lease', 'heartbeat', '--issue', String(ISSUE), '--json'],
        { dir: sandbox.dir, stripAnsi: true }
      );
      assert.strictEqual(heartbeatRun.code, 0, heartbeatRun.stderr);
      const heartbeatPayload = JSON.parse(heartbeatRun.stdout);
      assert.strictEqual(heartbeatPayload.renewed, true);
      assert.strictEqual(heartbeatPayload.dryRun, false);

      const statusRun = await runCliInSandbox(
        ['lease', 'status', '--issue', String(ISSUE), '--json'],
        { dir: sandbox.dir, stripAnsi: true }
      );
      assert.strictEqual(statusRun.code, 0, statusRun.stderr);
      const statusPayload = JSON.parse(statusRun.stdout);
      assert.strictEqual(statusPayload.activeLease.leaseId, heartbeatPayload.lease.leaseId);
      assert.strictEqual(statusPayload.expired, false);

      const snapshotBefore = fs.readFileSync(checkpointPath, 'utf8');
      const dryRunRun = await runCliInSandbox(
        ['lease', 'heartbeat', '--issue', String(ISSUE), '--dry-run', '--json'],
        { dir: sandbox.dir, stripAnsi: true }
      );
      assert.strictEqual(dryRunRun.code, 0, dryRunRun.stderr);
      const dryRunPayload = JSON.parse(dryRunRun.stdout);
      assert.strictEqual(dryRunPayload.dryRun, true);
      const snapshotAfterDryRun = fs.readFileSync(checkpointPath, 'utf8');
      assert.strictEqual(snapshotBefore, snapshotAfterDryRun);
    } finally {
      FileStateRepository.clearWorkspaceRootCache();
      sandbox.cleanup();
    }
  });

  test('next --json exposes lease metadata and reclaims an expired lease for the seeded issue', async () => {
    const sandbox = makeSandbox({
      prefix: 'codeloop-cli-lease-next-',
      dirName: '',
      initialCommit: 'chore: seed'
    });
    FileStateRepository.clearWorkspaceRootCache();
    try {
      const dir = sandbox.dir;
      const planDir = path.join(dir, 'artifacts', 'plans', '606-smoke');
      fs.mkdirSync(planDir, { recursive: true });
      fs.writeFileSync(
        path.join(planDir, 'implementation_plan.md'),
        [
          '# [Implementation] - smoke lease recovery',
          '',
          '## 3. Implementation Steps',
          '- [ ] **Step 1:** complete the implementation in the isolated worktree'
        ].join('\n'),
        'utf8'
      );
      fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.codeloop', 'config.json'),
        JSON.stringify({ circuitBreakers: { leaseTtlSeconds: 1, maxLeaseAbandons: 3 } }),
        'utf8'
      );
      const worktreePath = path.join(dir, '.worktrees', '606');
      fs.mkdirSync(worktreePath, { recursive: true });
      const now = new Date().toISOString();
      seedTask(dir, {
        issue: ISSUE,
        currentStage: STAGE_IMPLEMENT,
        createdAt: now,
        updatedAt: now,
        baseBranch: 'main',
        planDir,
        worktree: {
          taskId: '606',
          worktreePath,
          branch: 'task/606-smoke',
          baseBranch: 'main',
          isIsolated: true
        },
        history: [{ stage: STAGE_IMPLEMENT, timestamp: now }],
        totalHumanWaitMs: 0
      });

      const firstRun = await runCliInSandbox(
        ['next', '--issue', String(ISSUE), '--json'],
        { dir, stripAnsi: true }
      );
      assert.strictEqual(firstRun.code, 0, firstRun.stderr);
      const first = JSON.parse(firstRun.stdout);
      assert.ok(first.lease && first.lease.expiresAt);
      assert.strictEqual(first.lease.attempt, 1);

      await sleep(1100);
      const secondRun = await runCliInSandbox(
        ['next', '--issue', String(ISSUE), '--json'],
        { dir, stripAnsi: true }
      );
      assert.strictEqual(secondRun.code, 0, secondRun.stderr);
      const second = JSON.parse(secondRun.stdout);
      assert.strictEqual(second.lease.attempt, 2);
      assert.ok(second.selfCorrectionPayload);
    } finally {
      FileStateRepository.clearWorkspaceRootCache();
      sandbox.cleanup();
    }
  });
});
