const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const { StateMachine } = require('../../dist/domain');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(PROJECT_ROOT, 'bin', 'codeloop.js');

function seedStatusTask(
  dir: string,
  issue: number,
  options: { stage: string; ingestSources?: any[] }
): string {
  const sm = StateMachine.createInitial({ mode: 'plan', issue });
  sm.setPlanDir(`artifacts/plans/${issue}-status`);
  sm.transition(options.stage);
  if (options.ingestSources) sm.setIngestSources(options.ingestSources);
  const taskFile = path.join(dir, '.agyloop', 'tasks', `${issue}.json`);
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, JSON.stringify(sm.toSnapshot()));
  return taskFile;
}

function runCli(dir: string, args: string[]) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, AGY_SUBAGENT: '', HOME: path.join(dir, '.home') }
  });
  return { code: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('status ingest surfaces (issue #609)', () => {
  test('status and status --json surface per-source ingest status without rewriting legacy checkpoints', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-status-ingest-'));
    try {
      const records = [
        {
          name: 'slack',
          type: 'mcp',
          status: 'COMPLETED',
          digestPath: '/tmp/slack.md',
          error: null,
          updatedAt: '2026-12-25T00:00:00.000Z'
        },
        {
          name: 'sentry-logs',
          type: 'cli',
          status: 'FAILED',
          digestPath: null,
          error: 'upstream 503',
          updatedAt: '2026-12-25T00:00:00.000Z'
        }
      ];
      const taskFile = seedStatusTask(dir, 609, { stage: 'INGEST', ingestSources: records });
      const before = fs.readFileSync(taskFile, 'utf8');

      const json = runCli(dir, ['status', '--issue', '609', '--json']);
      assert.strictEqual(json.code, 0, json.stderr);
      const payload = JSON.parse(json.stdout);
      assert.ok(Object.prototype.hasOwnProperty.call(payload, 'ingestSources'));
      assert.strictEqual(payload.ingestSources.length, 2);
      assert.strictEqual(payload.ingestSources[0].name, 'slack');
      assert.strictEqual(payload.ingestSources[1].status, 'FAILED');
      assert.strictEqual(payload.ingestSources[1].error, 'upstream 503');
      const activeRow = payload.activeTasks.find((task: any) => task.issue === 609);
      assert.ok(activeRow, 'task 609 must be in activeTasks');
      assert.deepStrictEqual(activeRow.ingestSources, payload.ingestSources);

      const human = runCli(dir, ['status', '--issue', '609']);
      assert.strictEqual(human.code, 0, human.stderr);
      assert.ok(human.stdout.includes('Ingest Sources:'));
      assert.ok(human.stdout.includes('- slack (mcp) COMPLETED — /tmp/slack.md'));
      assert.ok(human.stdout.includes('- sentry-logs (cli) FAILED — upstream 503'));
      assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), before, 'status must not rewrite the checkpoint');

      // Legacy checkpoint: ingestSources always present as [], human prints nothing new.
      const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-status-legacy-'));
      try {
        const legacyTask = seedStatusTask(legacyDir, 610, { stage: 'DISCOVERY' });
        const legacyBefore = fs.readFileSync(legacyTask, 'utf8');
        const legacyJson = runCli(legacyDir, ['status', '--issue', '610', '--json']);
        assert.strictEqual(legacyJson.code, 0, legacyJson.stderr);
        const legacyPayload = JSON.parse(legacyJson.stdout);
        assert.deepStrictEqual(legacyPayload.ingestSources, []);
        assert.ok(Object.prototype.hasOwnProperty.call(legacyPayload, 'ingestSources'));
        const legacyRow = legacyPayload.activeTasks.find((task: any) => task.issue === 610);
        assert.deepStrictEqual(legacyRow.ingestSources, []);
        const legacyHuman = runCli(legacyDir, ['status', '--issue', '610']);
        assert.strictEqual(legacyHuman.code, 0, legacyHuman.stderr);
        assert.ok(!legacyHuman.stdout.includes('Ingest Sources'));
        assert.strictEqual(fs.readFileSync(legacyTask, 'utf8'), legacyBefore);
      } finally {
        fs.rmSync(legacyDir, { recursive: true, force: true });
      }

      // status --dry-run remains refused.
      const dryRun = runCli(dir, ['status', '--issue', '609', '--dry-run']);
      assert.strictEqual(dryRun.code, 1);
      assert.ok(dryRun.stderr.includes('--dry-run'));
      assert.ok(!dryRun.stdout.trimStart().startsWith('{'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
