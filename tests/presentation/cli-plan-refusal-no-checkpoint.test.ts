/**
 * codeloop - a refused `plan --issue` leaves no phantom checkpoint (issue #554,
 * AC4)
 *
 * `plan` saved a checkpoint before validation, so a refused Plan (unreadable
 * labels, no `--type`) left `.agyloop/tasks/554.json` at INITIALIZED.
 *
 * RPC1 - the CLI exits non-zero and writes no task checkpoint
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main', '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

describe('plan refusal persists no checkpoint (issue #554)', () => {
  test('RPC1: a refused plan --issue 554 leaves no phantom task checkpoint', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-plan-refusal-'));
    try {
      initRepo(dir);
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

      const result = await runCliInSandbox(['plan', '--issue', '554', '--workspace', dir], {
        dir,
        mode: 'subprocess',
        env: {
          AGY_SUBAGENT: undefined,
          PATH: `${binDir}${path.delimiter}${process.env.PATH}`
        }
      });

      assert.notStrictEqual(result.code, 0, result.stdout + result.stderr);
      assert.strictEqual(fs.existsSync(path.join(dir, '.agyloop', 'tasks', '554.json')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
