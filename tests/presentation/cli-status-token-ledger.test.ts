const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask, readTaskCheckpoint } = require('../helpers/state-seed.ts');

const NOW = '2026-12-24T00:00:00.000Z';

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, '.home'), { recursive: true });
  return dir;
}

function seededLedger(): any[] {
  return [
    {
      stage: 'DISCOVERY',
      provider: 'opencode',
      model: 'gemini-2.5-pro',
      tier: 'pro',
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 0,
      estimatedCostUsd: 0.01
    },
    {
      stage: 'QUALITY_GATE',
      provider: 'opencode',
      model: 'gemini-3.5-flash-lite',
      tier: 'flash_lite',
      inputTokens: 2000,
      outputTokens: 1000,
      cachedTokens: 0,
      estimatedCostUsd: 0.001
    }
  ];
}

describe('status token ledger (issue #604)', () => {
  test('status and status --json expose per-stage token ledger and savings for CodeDeck', async () => {
    const dir = makeDir('codeloop-status-token-');
    try {
      seedTask(dir, {
        issue: 604,
        currentStage: 'DISCOVERY',
        createdAt: NOW,
        updatedAt: NOW,
        tokenLedger: seededLedger()
      });

      const jsonRun = await runCliInSandbox(
        ['status', '--issue', '604', '--workspace', dir, '--json'],
        { dir, home: path.join(dir, '.home'), stripAnsi: true }
      );
      assert.strictEqual(jsonRun.code, 0, `${jsonRun.stdout}\n${jsonRun.stderr}`);
      const payload = JSON.parse(jsonRun.stdout);
      assert.ok(Array.isArray(payload.tokenLedger));
      assert.strictEqual(payload.tokenLedger.length, 2);
      assert.deepStrictEqual(payload.tokenLedger[0], seededLedger()[0]);
      assert.strictEqual(payload.tokenSavings.observedTokens, 4500);
      assert.strictEqual(payload.tokenSavings.contextIsolationSavedTokens, 1500);

      const row = payload.activeTasks.find((task: any) => task.issue === 604);
      assert.ok(row, JSON.stringify(payload.activeTasks));
      assert.deepStrictEqual(row.tokenLedger, payload.tokenLedger);
      assert.deepStrictEqual(row.tokenSavings, payload.tokenSavings);

      const textRun = await runCliInSandbox(
        ['status', '--issue', '604', '--workspace', dir],
        { dir, home: path.join(dir, '.home'), stripAnsi: true }
      );
      assert.strictEqual(textRun.code, 0, `${textRun.stdout}\n${textRun.stderr}`);
      assert.ok(textRun.stdout.includes('DISCOVERY'), textRun.stdout);
      assert.ok(textRun.stdout.includes('pro'), textRun.stdout);
      assert.ok(textRun.stdout.includes('in=1000 out=500'), textRun.stdout);
      assert.ok(textRun.stdout.includes('Context-Isolation Savings'), textRun.stdout);
      assert.ok(textRun.stdout.includes('1500 tokens'), textRun.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('legacy checkpoint reports empty ledger without rewriting the checkpoint file', async () => {
    const dir = makeDir('codeloop-status-legacy-token-');
    try {
      const taskPath = seedTask(dir, {
        issue: 604,
        currentStage: 'DISCOVERY',
        createdAt: NOW,
        updatedAt: NOW
      });
      const rawBefore = fs.readFileSync(taskPath, 'utf8');
      const run = await runCliInSandbox(
        ['status', '--issue', '604', '--workspace', dir, '--json'],
        { dir, home: path.join(dir, '.home'), stripAnsi: true }
      );
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      const payload = JSON.parse(run.stdout);
      assert.deepStrictEqual(payload.tokenLedger, []);
      assert.strictEqual(payload.tokenSavings.stageCount, 0);
      assert.strictEqual(payload.tokenSavings.observedTokens, 0);
      assert.strictEqual(payload.tokenSavings.contextIsolationSavedTokens, 0);
      const row = payload.activeTasks.find((task: any) => task.issue === 604);
      assert.ok(row);
      assert.deepStrictEqual(row.tokenLedger, []);
      assert.strictEqual(row.tokenSavings.observedTokens, 0);

      assert.strictEqual(fs.readFileSync(taskPath, 'utf8'), rawBefore);
      const raw = readTaskCheckpoint(dir, 604);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(raw, 'tokenLedger'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
