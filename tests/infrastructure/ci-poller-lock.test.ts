/**
 * codeloop - AWAIT_CI poller lock and duplicate-worker rules (issue #601, TR-4..TR-5)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileCiPoller } = require('../../dist/infrastructure');

const ISSUE = 601;
const NOW = '2026-12-01T00:00:00.000Z';

function makeWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ci-poller-lock-'));
}

function makeFakeSpawn(pid: number): { calls: any[]; spawnImpl: any } {
  const calls: any[] = [];
  const spawnImpl = (...args: any[]) => {
    calls.push(args);
    return {
      pid,
      unref() {}
    };
  };
  return { calls, spawnImpl };
}

describe('AWAIT_CI file poller lock (issue #601)', () => {
  test('ensurePoller spawns once and reports alreadyRunning for a live lock', () => {
    const dir = makeWorkspace();
    try {
      const { calls, spawnImpl } = makeFakeSpawn(process.pid);
      const poller = new FileCiPoller({
        spawnImpl,
        isTestEnvironment: () => false,
        workerScript: '/fake/bin/codeloop.js'
      });
      const input = {
        workspaceDir: dir,
        issue: ISSUE,
        jobId: 'ci-poll:601:sha-1',
        configPath: null,
        nowIso: NOW,
        leaseTtlMs: 90_000
      };
      const first = poller.ensurePoller(input);
      const second = poller.ensurePoller({ ...input, nowIso: '2026-12-01T00:00:05.000Z' });

      assert.strictEqual(first.started, true);
      assert.strictEqual(second.alreadyRunning, true);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(first.ownerJobId, 'ci-poll:601:sha-1');
      assert.ok(
        fs.existsSync(path.join(dir, '.agyloop', 'ci-poll', `${ISSUE}.lock`)),
        'the lock file must exist after ensure'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('stale lock is reclaimed while a second live worker claim is refused', () => {
    const dir = makeWorkspace();
    try {
      const lockDir = path.join(dir, '.agyloop', 'ci-poll');
      fs.mkdirSync(lockDir, { recursive: true });
      const stale = '2026-01-01T00:00:00.000Z';
      fs.writeFileSync(
        path.join(lockDir, `${ISSUE}.lock`),
        JSON.stringify({
          jobId: 'stale-old-job',
          pid: 999999,
          startedAt: stale,
          heartbeatAt: stale,
          leaseExpiresAt: stale,
          configPath: null
        })
      );
      const { spawnImpl } = makeFakeSpawn(process.pid);
      const poller = new FileCiPoller({
        spawnImpl,
        isTestEnvironment: () => false,
        pid: process.pid
      });
      const reclaimed = poller.ensurePoller({
        workspaceDir: dir,
        issue: ISSUE,
        jobId: 'ci-poll:601:sha-2',
        configPath: null,
        nowIso: NOW,
        leaseTtlMs: 90_000
      });
      assert.strictEqual(reclaimed.started, true);

      const firstWorkerClaim = poller.claimWorker({
        workspaceDir: dir,
        issue: ISSUE,
        jobId: 'ci-poll:601:sha-2',
        nowIso: NOW,
        leaseTtlMs: 90_000
      });
      assert.strictEqual(firstWorkerClaim.claimed, true);

      const otherPid = process.ppid !== process.pid ? process.ppid : process.pid + 1;
      const competitor = new FileCiPoller({
        spawnImpl,
        isTestEnvironment: () => true,
        pid: otherPid
      });
      const secondWorkerClaim = competitor.claimWorker({
        workspaceDir: dir,
        issue: ISSUE,
        jobId: 'ci-poll:601:sha-2',
        nowIso: NOW,
        leaseTtlMs: 90_000
      });
      assert.strictEqual(secondWorkerClaim.claimed, false);

      poller.releaseWorker({
        workspaceDir: dir,
        issue: ISSUE,
        jobId: 'ci-poll:601:sha-2'
      });
      const inspectAfterRelease = poller.inspectPoller({
        workspaceDir: dir,
        issue: ISSUE,
        nowIso: NOW,
        leaseTtlMs: 90_000
      });
      assert.strictEqual(inspectAfterRelease.active, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
