/**
 * codeloop - the implement banner names ONE worktree-resolved vocabulary
 * (issue #554, AC6)
 *
 * `Write Tools` came from the composition-root config while `Whitelisted` came
 * from the active worktree config, so one banner could describe two hosts.
 *
 * IBC1 - both lines use the worktree config's vocabulary
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask } = require('../helpers/state-seed.ts');

const NOW = '2026-11-01T00:00:00.000Z';

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main', '.'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function stubOpenIssueGh(dir: string): string {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, 'gh'),
    [
      '#!/bin/sh',
      'if [ "$1" = "issue" ] && [ "$2" = "view" ]; then',
      `  echo '{"number":554,"title":"Banner fixture","body":"","state":"OPEN","labels":[],"milestone":null,"comments":[]}'`,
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

describe('implement banner config scope (issue #554)', () => {
  test('IBC1: the implement banner names one tool vocabulary resolved from the active worktree config', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-banner-config-'));
    try {
      initRepo(dir);
      const worktreePath = path.join(dir, '.worktrees', '554');
      execFileSync('git', ['worktree', 'add', '-q', worktreePath, '-b', 'task/554'], { cwd: dir });

      fs.mkdirSync(path.join(worktreePath, '.codeloop'), { recursive: true });
      fs.writeFileSync(
        path.join(worktreePath, '.codeloop', 'config.json'),
        '{"runner":"opencode"}\n'
      );

      const planDir = path.join(dir, 'artifacts', 'plans', '554-banner');
      fs.mkdirSync(planDir, { recursive: true });
      fs.writeFileSync(
        path.join(planDir, 'implementation_plan.md'),
        '# [Implementation] - banner fixture\n\n## 3. Implementation Steps\n\n- [ ] **Step 1:** no-op\n'
      );

      seedTask(dir, {
        issue: 554,
        currentStage: 'IMPLEMENT',
        mode: 'implement',
        baseBranch: 'main',
        worktree: {
          taskId: 554,
          worktreePath,
          branch: 'task/554',
          baseBranch: 'main',
          slug: '554',
          isIsolated: true,
          createdAt: NOW
        },
        planDir,
        createdAt: NOW,
        updatedAt: NOW
      });

      const binDir = stubOpenIssueGh(dir);
      const result = await runCliInSandbox(
        ['implement', '--issue', '554', '--workspace', dir, '--no-sync'],
        {
          dir,
          mode: 'subprocess',
          env: {
            AGY_SUBAGENT: undefined,
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`
          }
        }
      );

      assert.ok(
        result.stdout.includes('Write Tools  : ENABLED (write, edit, shell)'),
        result.stdout + result.stderr
      );
      assert.ok(
        result.stdout.includes('Whitelisted  : read, grep, glob, write, edit, shell'),
        result.stdout + result.stderr
      );
      assert.ok(!result.stdout.includes('write_to_file'), result.stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
