/**
 * codeloop - `branch-info --workspace` reports the TARGET repository's branch
 * (issue #554, AC7)
 *
 * The branch (and issue inference) came from `process.cwd()` even when a
 * different `--workspace` was named, so the diagnostic described the caller.
 *
 * BIW1 - the target branch and PR target are reported
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');

function initRepo(dir: string, branch: string): void {
  execFileSync('git', ['init', '-q', '-b', branch, '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

describe('branch-info workspace scope (issue #554)', () => {
  test("BIW1: branch-info --workspace resolves the target repository's branch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-branch-info-workspace-'));
    const caller = path.join(root, 'caller');
    const target = path.join(root, 'target');
    try {
      fs.mkdirSync(caller);
      fs.mkdirSync(target);
      initRepo(target, 'phase/target-collector');
      initRepo(caller, 'phase/caller-collector');

      const result = await runCliInSandbox(
        ['branch-info', '--workspace', target, '--json'],
        { dir: caller, mode: 'subprocess', env: { AGY_SUBAGENT: undefined } }
      );

      const payload = JSON.parse(result.stdout);

      assert.strictEqual(payload.baseBranch, 'phase/target-collector');
      assert.strictEqual(payload.prBaseTarget, 'phase/target-collector');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
