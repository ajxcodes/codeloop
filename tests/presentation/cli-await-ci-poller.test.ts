/**
 * codeloop - CLI await-ci and next ciOutcome surfaces (issue #601, TR-14..TR-16)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask, readTaskCheckpoint } = require('../helpers/state-seed.ts');
const { CLI_DOCUMENTED_COMMANDS, STATE_MUTATING_COMMANDS } = require('../../dist/domain');

const ISSUE = 601;
const NOW = '2026-12-01T00:00:00.000Z';

function makeAwaitCiSandbox(checks: any[] = []): {
  root: string;
  repo: string;
  binDir: string;
  fixturesDir: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-await-ci-poller-'));
  const repo = path.join(root, 'repo');
  const binDir = path.join(root, 'bin');
  const fixturesDir = path.join(root, 'fixtures');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(fixturesDir, { recursive: true });

  const git = (args: string[], cwd = repo): void => {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'smoke@test']);
  git(['config', 'user.name', 'smoke']);
  git(['remote', 'add', 'origin', 'https://github.com/example/repo.git']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n');
  git(['add', 'README.md']);
  git(['commit', '-qm', 'chore: seed']);

  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(
    ghPath,
    [
      '#!/bin/sh',
      'set -eu',
      'DIR="${FAKE_GH_DIR:?}"',
      'case "$*" in',
      '  *"issues/601/comments"*) printf \'%s\\n\' \'[]\' ;;',
      '  *"pulls/601/reviews"*) printf \'%s\\n\' \'[]\' ;;',
      '  *"pulls/601/comments"*) printf \'%s\\n\' \'[]\' ;;',
      '  *"pr checks"*) cat "$DIR/checks.json" ;;',
      '  *"pr list"*) cat "$DIR/prs.json" ;;',
      '  *"pr view"*) cat "$DIR/prs.json" ;;',
      '  *"api "*) printf \'%s\\n\' \'[]\' ;;',
      '  *) printf \'%s\\n\' \'[]\' ;;',
      'esac',
      ''
    ].join('\n')
  );
  fs.chmodSync(ghPath, 0o755);
  fs.writeFileSync(
    path.join(fixturesDir, 'prs.json'),
    JSON.stringify([
      {
        number: ISSUE,
        title: `Task #${ISSUE}`,
        body: `Closes #${ISSUE}`,
        state: 'OPEN',
        baseRefName: 'main',
        headRefName: `task/${ISSUE}`,
        headRefOid: 'sha-1',
        url: `https://github.com/example/repo/pull/${ISSUE}`,
        labels: []
      }
    ])
  );
  fs.writeFileSync(path.join(fixturesDir, 'checks.json'), JSON.stringify(checks));
  fs.mkdirSync(path.join(repo, '.codeloop'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.codeloop', 'config.json'),
    JSON.stringify({ ci: { intervalSeconds: 30, graceSeconds: 30, timeoutSeconds: 120 } })
  );
  return { root, repo, binDir, fixturesDir };
}

function seedAwaitCi(repo: string, overrides: Record<string, unknown> = {}): void {
  seedTask(repo, {
    issue: ISSUE,
    currentStage: 'AWAIT_CI',
    mode: 'standard',
    baseBranch: 'main',
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    pullRequest: {
      number: ISSUE,
      url: `https://github.com/example/repo/pull/${ISSUE}`,
      status: 'created'
    },
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: 'AWAIT_CI', timestamp: NOW }],
    ...overrides
  });
}

function envFor(sandbox: {
  root: string;
  binDir: string;
  fixturesDir: string;
}, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    PATH: `${sandbox.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    FAKE_GH_DIR: sandbox.fixturesDir,
    AGY_SUBAGENT: undefined,
    ...extra
  };
}

describe('CLI AWAIT_CI poller surfaces (issue #601)', () => {
  test('await-ci status json exposes poll outcome and help documents the command', async () => {
    const sandbox = makeAwaitCiSandbox();
    try {
      seedAwaitCi(sandbox.repo, {
        ciWatch: {
          headSha: 'sha-1',
          status: 'passed',
          checks: [
            {
              name: 'unit-tests',
              state: 'SUCCESS',
              bucket: 'pass',
              link: 'https://github.com/example/repo/runs/1',
              completedAt: NOW
            }
          ],
          startedAt: NOW,
          completedAt: NOW,
          timedOut: false,
          critique: {
            status: 'completed',
            outcome: 'critique_clean',
            checkName: 'Critique Reviewer',
            runUrl: null,
            actionableCount: 0,
            skippedCount: 0,
            detail: null,
            evaluatedAt: NOW
          },
          poll: {
            jobId: `ci-poll:${ISSUE}:sha-1`,
            status: 'completed',
            outcome: 'passed',
            startedAt: NOW,
            heartbeatAt: NOW,
            leaseExpiresAt: '2026-12-01T00:01:30.000Z',
            lastPollAt: NOW,
            finishedAt: NOW,
            stopReason: 'checks_passed',
            attempts: 2,
            detail: null,
            failedChecks: []
          }
        }
      });
      const status = await runCliInSandbox(
        ['await-ci', 'status', '--issue', String(ISSUE), '--json'],
        { dir: sandbox.repo, home: sandbox.root, env: envFor(sandbox) }
      );
      assert.strictEqual(status.code, 0, status.stderr);
      const payload = JSON.parse(status.stdout);
      assert.strictEqual(payload.dryRun, false);
      assert.strictEqual(payload.pollOutcome, 'passed');
      assert.strictEqual(payload.pollStatus, 'completed');

      const help = await runCliInSandbox(['--help'], {
        dir: sandbox.repo,
        home: sandbox.root
      });
      assert.ok(help.stdout.includes('await-ci'));
      assert.ok(CLI_DOCUMENTED_COMMANDS.includes('await-ci'));
      assert.ok(STATE_MUTATING_COMMANDS.includes('await-ci'));
    } finally {
      fs.rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  test('await-ci tick records one observation and rejects subagent invocation', async () => {
    const sandbox = makeAwaitCiSandbox([
      {
        name: 'unit-tests',
        state: 'SUCCESS',
        bucket: 'pass',
        link: 'https://github.com/example/repo/runs/1',
        completedAt: NOW
      },
      {
        name: 'Critique Reviewer',
        state: 'SUCCESS',
        bucket: 'pass',
        link: 'https://github.com/example/repo/runs/2',
        completedAt: NOW
      }
    ]);
    try {
      seedAwaitCi(sandbox.repo);
      const tick = await runCliInSandbox(
        ['await-ci', 'tick', '--issue', String(ISSUE), '--json'],
        { dir: sandbox.repo, home: sandbox.root, env: envFor(sandbox) }
      );
      assert.strictEqual(tick.code, 0, tick.stderr);
      const tickPayload = JSON.parse(tick.stdout);
      assert.strictEqual(tickPayload.dryRun, false);
      assert.strictEqual(tickPayload.outcome, 'passed');
      const checkpoint = readTaskCheckpoint(sandbox.repo, ISSUE);
      assert.strictEqual(checkpoint.ciWatch.poll.outcome, 'passed');

      const subagentRun = await runCliInSandbox(
        ['await-ci', 'tick', '--issue', String(ISSUE)],
        {
          dir: sandbox.repo,
          home: sandbox.root,
          env: envFor(sandbox, { AGY_SUBAGENT: '1' })
        }
      );
      assert.strictEqual(subagentRun.code, 1);
      assert.match(subagentRun.stderr, /Subagents are not permitted/);
    } finally {
      fs.rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  test('next json exposes additive ciOutcome and preserves legacy fields', async () => {
    const sandbox = makeAwaitCiSandbox([
      {
        name: 'unit-tests',
        state: 'IN_PROGRESS',
        bucket: 'pending',
        link: 'https://github.com/example/repo/runs/1',
        completedAt: null
      }
    ]);
    try {
      seedAwaitCi(sandbox.repo);
      const next = await runCliInSandbox(
        ['next', '--issue', String(ISSUE), '--json'],
        { dir: sandbox.repo, home: sandbox.root, env: envFor(sandbox) }
      );
      assert.strictEqual(next.code, 0, next.stderr);
      const nextPayload = JSON.parse(next.stdout);
      assert.strictEqual(nextPayload.actionType, 'wait');
      assert.strictEqual(nextPayload.ciOutcome.outcome, 'pending');
      assert.strictEqual(nextPayload.ciOutcome.critiqueStatus, 'pending');
      assert.ok('actionable' in nextPayload);
      assert.ok('pause' in nextPayload);
    } finally {
      fs.rmSync(sandbox.root, { recursive: true, force: true });
    }
  });
});
