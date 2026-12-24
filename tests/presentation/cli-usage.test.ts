const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask, readTaskCheckpoint } = require('../helpers/state-seed.ts');
const { parseArguments } = require('../../dist/presentation/cli');
const {
  COMMAND_CAPABILITIES,
  KNOWN_LONG_FLAGS,
  validateUsageFileScope
} = require('../../dist/presentation/cli-flags');
const {
  CLI_DOCUMENTED_COMMANDS,
  STATE_MUTATING_COMMANDS
} = require('../../dist/domain');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(REPO_ROOT, 'bin', 'codeloop.js');
const NOW = '2026-12-24T00:00:00.000Z';

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, '.home'), { recursive: true });
  return dir;
}

function treeHash(root: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a: any, b: any) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(root, full);
        const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        lines.push(`${rel} ${digest}`);
      }
    }
  };
  walk(root);
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

function sampleUsage(): any {
  return {
    stage: 'DISCOVERY',
    provider: 'opencode',
    model: 'gemini-2.5-pro',
    tier: 'pro',
    inputTokens: 1000,
    outputTokens: 500,
    cachedTokens: 0,
    estimatedCostUsd: 0.01
  };
}

function writeUsage(dir: string, value: unknown, name = 'usage.json'): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

describe('usage command (issue #604)', () => {
  test('usage command ingests usage file updates checkpoint and returns JSON', async () => {
    const dir = makeDir('codeloop-usage-');
    try {
      seedTask(dir, { issue: 604, currentStage: 'DISCOVERY', createdAt: NOW, updatedAt: NOW });
      const usageFile = writeUsage(dir, sampleUsage());

      const result = await runCliInSandbox(
        ['usage', '--issue', '604', '--workspace', dir, '--usage-file', usageFile, '--json'],
        { dir, home: path.join(dir, '.home'), stripAnsi: true }
      );
      assert.strictEqual(result.code, 0, `${result.stdout}\n${result.stderr}`);
      const payload = JSON.parse(result.stdout);
      assert.strictEqual(payload.dryRun, false);
      assert.strictEqual(payload.recorded, true);
      assert.strictEqual(payload.tokenLedger.length, 1);
      assert.ok(payload.tokenSavings);
      const checkpoint = readTaskCheckpoint(dir, 604);
      assert.strictEqual(checkpoint.tokenLedger.length, 1);

      // stdin `--usage-file -` works.
      const stdinDir = makeDir('codeloop-usage-stdin-');
      try {
        seedTask(stdinDir, { issue: 604, currentStage: 'DISCOVERY', createdAt: NOW, updatedAt: NOW });
        const stdinRun = spawnSync(
          process.execPath,
          [BIN, 'usage', '--issue', '604', '--workspace', stdinDir, '--usage-file', '-', '--json'],
          {
            cwd: stdinDir,
            input: JSON.stringify(sampleUsage()),
            encoding: 'utf8',
            env: {
              ...process.env,
              HOME: path.join(stdinDir, '.home'),
              AGY_SUBAGENT: ''
            }
          }
        );
        assert.strictEqual(stdinRun.status, 0, `${stdinRun.stdout}\n${stdinRun.stderr}`);
        const stdinPayload = JSON.parse(stdinRun.stdout);
        assert.strictEqual(stdinPayload.recorded, true);
        assert.strictEqual(readTaskCheckpoint(stdinDir, 604).tokenLedger.length, 1);
      } finally {
        fs.rmSync(stdinDir, { recursive: true, force: true });
      }

      // malformed JSON exits 1 and writes nothing.
      const malformedDir = makeDir('codeloop-usage-badjson-');
      try {
        seedTask(malformedDir, { issue: 604, currentStage: 'DISCOVERY', createdAt: NOW, updatedAt: NOW });
        const badFile = writeUsage(malformedDir, '{not json');
        const before = treeHash(malformedDir);
        const bad = await runCliInSandbox(
          ['usage', '--issue', '604', '--workspace', malformedDir, '--usage-file', badFile, '--json'],
          { dir: malformedDir, home: path.join(malformedDir, '.home'), stripAnsi: true }
        );
        assert.strictEqual(bad.code, 1);
        assert.ok(bad.stderr.includes('Could not parse token usage payload'), bad.stderr);
        assert.strictEqual(treeHash(malformedDir), before);

        // invalid entry exits 1 and writes nothing.
        const invalidFile = writeUsage(malformedDir, { ...sampleUsage(), inputTokens: -1 }, 'invalid.json');
        const beforeInvalid = treeHash(malformedDir);
        const invalid = await runCliInSandbox(
          ['usage', '--issue', '604', '--workspace', malformedDir, '--usage-file', invalidFile, '--json'],
          { dir: malformedDir, home: path.join(malformedDir, '.home'), stripAnsi: true }
        );
        assert.strictEqual(invalid.code, 1);
        assert.ok(invalid.stderr.includes('Usage failed'), invalid.stderr);
        assert.strictEqual(treeHash(malformedDir), beforeInvalid);
      } finally {
        fs.rmSync(malformedDir, { recursive: true, force: true });
      }

      // missing checkpoint exits 1 and writes nothing.
      const missingDir = makeDir('codeloop-usage-missing-');
      try {
        const missingFile = writeUsage(missingDir, sampleUsage());
        const missing = await runCliInSandbox(
          ['usage', '--issue', '609', '--workspace', missingDir, '--usage-file', missingFile, '--json'],
          { dir: missingDir, home: path.join(missingDir, '.home'), stripAnsi: true }
        );
        assert.strictEqual(missing.code, 1);
        assert.ok(missing.stderr.includes('Usage failed'), missing.stderr);
        assert.strictEqual(
          fs.existsSync(path.join(missingDir, '.agyloop', 'tasks', '609.json')),
          false
        );
      } finally {
        fs.rmSync(missingDir, { recursive: true, force: true });
      }

      // --dry-run exits 0 and leaves the checkpoint tree byte-identical.
      const dryDir = makeDir('codeloop-usage-dry-');
      try {
        seedTask(dryDir, { issue: 604, currentStage: 'DISCOVERY', createdAt: NOW, updatedAt: NOW });
        const dryFile = writeUsage(dryDir, sampleUsage());
        const before = treeHash(dryDir);
        const dry = await runCliInSandbox(
          ['usage', '--issue', '604', '--workspace', dryDir, '--usage-file', dryFile, '--dry-run', '--json'],
          { dir: dryDir, home: path.join(dryDir, '.home'), stripAnsi: true }
        );
        assert.strictEqual(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
        const dryPayload = JSON.parse(dry.stdout);
        assert.strictEqual(dryPayload.dryRun, true);
        assert.strictEqual(dryPayload.recorded, false);
        assert.strictEqual(dryPayload.persisted, false);
        assert.strictEqual(treeHash(dryDir), before);
      } finally {
        fs.rmSync(dryDir, { recursive: true, force: true });
      }

      // `--usage-file` on status is refused with the scope diagnostic.
      const refused = await runCliInSandbox(
        ['status', '--issue', '604', '--workspace', dir, '--usage-file', usageFile],
        { dir, home: path.join(dir, '.home'), stripAnsi: true }
      );
      assert.strictEqual(refused.code, 1);
      assert.ok(refused.stderr.includes('--usage-file'), refused.stderr);
      assert.ok(refused.stderr.includes('only supported by usage'), refused.stderr);

      // `--usage-file` without a value is refused.
      const valueless = await runCliInSandbox(
        ['usage', '--issue', '604', '--workspace', dir, '--usage-file'],
        { dir, home: path.join(dir, '.home'), stripAnsi: true }
      );
      assert.strictEqual(valueless.code, 1);
      assert.ok(valueless.stderr.includes('without a value'), valueless.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('usage command exits with breaker semantics for pause abort and warn', async () => {
    const actions: Array<{ action: string; expectedCode: number; paused: boolean }> = [
      { action: 'pause_for_human', expectedCode: 2, paused: true },
      { action: 'abort', expectedCode: 1, paused: false },
      { action: 'warn', expectedCode: 0, paused: false }
    ];

    for (const { action, expectedCode, paused } of actions) {
      const dir = makeDir(`codeloop-usage-${action}-`);
      try {
        fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, '.codeloop', 'config.json'),
          JSON.stringify({
            circuitBreakers: { tokenBudgetThreshold: 100, actionOnTrip: action }
          })
        );
        seedTask(dir, {
          issue: 604,
          currentStage: 'IMPLEMENT',
          createdAt: NOW,
          updatedAt: NOW
        });
        const usageFile = writeUsage(dir, {
          stage: 'IMPLEMENT',
          provider: 'opencode',
          model: 'gemini-2.5-pro',
          tier: 'pro',
          inputTokens: 150,
          outputTokens: 50,
          cachedTokens: 0,
          estimatedCostUsd: 0.002
        });
        const result = await runCliInSandbox(
          ['usage', '--issue', '604', '--workspace', dir, '--usage-file', usageFile],
          { dir, home: path.join(dir, '.home'), stripAnsi: true }
        );
        assert.strictEqual(
          result.code,
          expectedCode,
          `${action}: ${result.stdout}\n${result.stderr}`
        );
        const checkpoint = readTaskCheckpoint(dir, 604);
        assert.strictEqual(checkpoint.tokenLedger.length, 1, action);
        assert.strictEqual(
          checkpoint.pausedAtGate,
          paused ? 'CIRCUIT_BREAKER' : null,
          action
        );
        if (action !== 'pause_for_human') {
          assert.ok(result.stderr.includes('tokenBudgetThreshold'), `${action}: ${result.stderr}`);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('usage capability is registered and scoped', () => {
    assert.ok(KNOWN_LONG_FLAGS.includes('--usage-file'));
    assert.deepStrictEqual(
      [...parseArguments(['usage', '--usage-file', 'x.json']).unknownFlags],
      []
    );
    assert.deepStrictEqual(COMMAND_CAPABILITIES.usage, {
      dryRun: 'supported',
      json: 'supported'
    });
    const refused = validateUsageFileScope({ command: 'status', usageFileRequested: true });
    assert.strictEqual(refused.length, 1);
    assert.ok(refused[0].includes('usage'));
    assert.deepStrictEqual(
      [...validateUsageFileScope({ command: 'usage', usageFileRequested: true })],
      []
    );
    assert.ok(STATE_MUTATING_COMMANDS.includes('usage'));
    assert.ok(CLI_DOCUMENTED_COMMANDS.includes('usage'));
  });
});
