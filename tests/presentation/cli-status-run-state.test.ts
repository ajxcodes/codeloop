/**
 * codeloop - `status` reports the run state it measured (issue #554, AC1/AC2)
 *
 * The Active Tasks matrix listed COMPLETED checkpoints as active, and Delivery
 * could only ever say created/existing/missing, so a merged PR read as merely
 * created.
 *
 * SRR1 - the matrix omits completed rows; the header keeps the resolved stage
 * SRR2 - a recorded merged delivery renders merged in text and JSON
 * SRR3 - a live merged PR upgrades a created record without rewriting the checkpoint
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask, seedRootState, readTaskCheckpoint } = require('../helpers/state-seed.ts');

const NOW = '2026-11-01T00:00:00.000Z';
const COMPLETED_ROOT = {
  version: '1.0.0',
  currentStage: 'COMPLETED',
  mode: 'standard',
  issue: null,
  baseBranch: 'main',
  createdAt: NOW,
  updatedAt: NOW,
  history: [{ stage: 'COMPLETED', timestamp: NOW }]
};

function sandbox(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-status-run-state-'));
}

/** A PATH-local `gh` double. Only the commands this suite needs are modelled. */
function stubGh(dir: string, script: string): string {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const gh = path.join(binDir, 'gh');
  fs.writeFileSync(gh, script, { mode: 0o755 });
  return binDir;
}

async function runStatus(dir: string, args: string[]) {
  return runCliInSandbox(['status', '--issue', '554', '--workspace', dir, ...args], {
    dir,
    stripAnsi: true,
    env: { AGY_SUBAGENT: undefined }
  });
}

describe('status run state (issue #554)', () => {
  test('SRR1: the Active Tasks matrix omits completed rows while the header keeps the resolved stage', async () => {
    const dir = sandbox();
    try {
      seedRootState(dir, COMPLETED_ROOT);
      seedTask(dir, { issue: 554, currentStage: 'IMPLEMENT', mode: 'implement', createdAt: NOW, updatedAt: NOW });

      const run = await runStatus(dir, []);
      const json = await runStatus(dir, ['--json']);

      assert.ok(run.stdout.includes('Active Tasks Matrix (1)'), run.stdout);
      assert.ok(!run.stdout.includes('[COMPLETED]'), run.stdout);
      assert.strictEqual(JSON.parse(json.stdout).activeTasks.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SRR2: a recorded merged delivery renders merged in text and JSON', async () => {
    const dir = sandbox();
    try {
      seedTask(dir, {
        issue: 554,
        currentStage: 'COMPLETED',
        mode: 'implement',
        pullRequest: { number: 42, url: null, status: 'merged' },
        createdAt: NOW,
        updatedAt: NOW
      });

      const run = await runStatus(dir, []);
      const json = await runStatus(dir, ['--json']);

      assert.ok(run.stdout.includes('Delivery      : PR #42 (merged)'), run.stdout);
      assert.strictEqual(JSON.parse(json.stdout).pullRequest.status, 'merged');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SRR3: a live merged PR upgrades a created record without rewriting the checkpoint', async () => {
    const dir = sandbox();
    try {
      const taskFile = seedTask(dir, {
        issue: 554,
        currentStage: 'COMPLETED',
        mode: 'implement',
        pullRequest: { number: 549, url: 'https://example.test/pull/549', status: 'created' },
        createdAt: NOW,
        updatedAt: NOW
      });
      const binDir = stubGh(
        dir,
        [
          '#!/bin/sh',
          'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then',
          `  echo '[{"number":549,"title":"delivery","body":"Closes #554","state":"MERGED","baseRefName":"main","headRefName":"task/554","url":"https://example.test/pull/549","mergedAt":"2026-11-01T00:00:00Z","labels":[]}]'`,
          '  exit 0',
          'fi',
          'exit 1'
        ].join('\n')
      );

      const env = {
        AGY_SUBAGENT: undefined,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`
      };
      const run = await runCliInSandbox(['status', '--issue', '554', '--workspace', dir], {
        dir,
        stripAnsi: true,
        env
      });
      const json = await runCliInSandbox(
        ['status', '--issue', '554', '--workspace', dir, '--json'],
        { dir, stripAnsi: true, env }
      );

      assert.ok(run.stdout.includes('PR #549 (merged'), run.stdout);
      assert.strictEqual(JSON.parse(json.stdout).pullRequest.status, 'merged');
      assert.strictEqual(readTaskCheckpoint(dir, 554).pullRequest.status, 'created');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
