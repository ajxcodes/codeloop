/**
 * codeloop - status --simple AWAIT_CI mapping tests (issue #575, TR-31/TR-32)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask } = require('../helpers/state-seed.ts');

const ISSUE = 575;
const NOW = '2026-12-01T00:00:00.000Z';

function makeSimpleDir(ciWatchStatus: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-status-simple-'));
  seedTask(dir, {
    issue: ISSUE,
    currentStage: 'AWAIT_CI',
    mode: 'standard',
    baseBranch: 'main',
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: 'AWAIT_CI', timestamp: NOW }],
    ciWatch: {
      headSha: 'sha-1',
      status: ciWatchStatus,
      checks: [],
      startedAt: NOW,
      completedAt: NOW,
      timedOut: false
    }
  });
  return dir;
}

describe('status --simple AWAIT_CI mapping (issue #575)', () => {
  test('status --simple maps AWAIT_CI to Check with waiting on CI flag', async () => {
    const dir = makeSimpleDir('pending');
    try {
      const run = await runCliInSandbox(
        ['status', '--issue', String(ISSUE), '--simple'],
        { dir, home: dir }
      );
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      assert.ok(run.stdout.includes('Step : Check'), run.stdout);
      assert.ok(run.stdout.includes('waiting on CI'), run.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('status --simple flags CI failed for a failed ciWatch', async () => {
    const dir = makeSimpleDir('failed');
    try {
      const run = await runCliInSandbox(
        ['status', '--issue', String(ISSUE), '--simple'],
        { dir, home: dir }
      );
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      assert.ok(run.stdout.includes('Step : Check'), run.stdout);
      assert.ok(run.stdout.includes('CI failed'), run.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
