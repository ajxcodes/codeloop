/**
 * codeloop - a pre-flight halt exits non-zero (issue #554, AC5)
 *
 * Every command printed `🛑 CodeLoop Pre-Flight Check: …` and then exited 0, so
 * a script could not tell a refusal from a completed run.
 *
 * PFE1 - plan, implement, yolo and the default loop report the halt as failure
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { EXIT_CODE_FAILURE } = require('../../dist/domain');

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main', '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function stubClosedIssueGh(dir: string): string {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, 'gh'),
    [
      '#!/bin/sh',
      'if [ "$1" = "issue" ] && [ "$2" = "view" ]; then',
      `  echo '{"number":554,"title":"Closed fixture","body":"","state":"CLOSED","labels":[],"milestone":null,"comments":[]}'`,
      '  exit 0',
      'fi',
      'if [ "$1" = "pr" ] && [ "$2" = "list" ]; then',
      "  echo '[]'",
      '  exit 0',
      'fi',
      'exit 1'
    ].join('\n'),
    { mode: 0o755 }
  );
  return binDir;
}

describe('pre-flight halt exit code (issue #554)', () => {
  test('PFE1: plan, implement, yolo and the default loop report a pre-flight halt as failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-preflight-exit-'));
    try {
      initRepo(dir);
      const binDir = stubClosedIssueGh(dir);
      const env = {
        AGY_SUBAGENT: undefined,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`
      };

      for (const args of [
        ['plan', '--issue', '554'],
        ['implement', '--issue', '554'],
        ['yolo', '--issue', '554'],
        ['--issue', '554']
      ]) {
        const result = await runCliInSandbox([...args, '--workspace', dir], {
          dir,
          mode: 'subprocess',
          env
        });

        assert.strictEqual(
          result.code,
          EXIT_CODE_FAILURE,
          `${args.join(' ')} exited ${result.code}: ${result.stdout}${result.stderr}`
        );
        assert.ok(
          result.stdout.includes('CodeLoop Pre-Flight Check'),
          `${args.join(' ')} must print the refusal: ${result.stdout}${result.stderr}`
        );
      }

      assert.strictEqual(fs.existsSync(path.join(dir, '.agyloop', 'tasks', '554.json')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
