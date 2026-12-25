/**
 * codeloop - CLI commit/status AWAIT_CI surfaces (issue #575, TR-29/TR-30)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask, readTaskCheckpoint } = require('../helpers/state-seed.ts');
const { makeSandbox } = require('../helpers/sandbox.ts');

const ISSUE = 575;
const NOW = '2026-12-01T00:00:00.000Z';

function makeCommitSandbox(): { dir: string; root: string; binDir: string; fixturesDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-await-ci-'));
  const dir = path.join(root, 'repo');
  const binDir = path.join(root, 'bin');
  const fixturesDir = path.join(root, 'fixtures');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(fixturesDir, { recursive: true });

  const git = (args: string[], cwd = dir): void => {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
  };
  git(['init', '-q', '--bare', path.join(root, 'origin.git')]);
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'smoke@test']);
  git(['config', 'user.name', 'smoke']);
  git(['remote', 'add', 'origin', path.join(root, 'origin.git')]);
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n', 'utf8');
  git(['add', 'README.md']);
  git(['commit', '-qm', 'chore: seed']);
  git(['checkout', '-qb', `task/${ISSUE}`]);
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\nchange\n', 'utf8');

  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(
    ghPath,
    [
      '#!/bin/sh',
      'set -eu',
      'DIR="${FAKE_GH_DIR:?}"',
      'case "${1:-} ${2:-}" in',
      '  "pr list") cat "$DIR/prs.json" ;;',
      '  "pr create") printf \'%s\\n\' "https://github.com/example/repo/pull/575" ;;',
      '  "pr view") printf \'%s\\n\' "https://github.com/example/repo/pull/575" ;;',
      '  "pr checks") cat "$DIR/checks.json" ;;',
      '  "api "*) printf \'%s\\n\' \'[]\' ;;',
      '  "issue "*) printf \'%s\\n\' \'{"number":575,"title":"Task 575","body":"","state":"OPEN","labels":[],"comments":[]}\' ;;',
      '  *) printf \'%s\\n\' \'[]\' ;;',
      'esac',
      ''
    ].join('\n'),
    'utf8'
  );
  fs.chmodSync(ghPath, 0o755);
  fs.writeFileSync(path.join(fixturesDir, 'prs.json'), '[]', 'utf8');
  fs.writeFileSync(path.join(fixturesDir, 'checks.json'), '[]', 'utf8');

  seedTask(dir, {
    issue: ISSUE,
    currentStage: 'COMMIT',
    mode: 'standard',
    baseBranch: 'main',
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: 'COMMIT', timestamp: NOW }]
  });

  return { dir, root, binDir, fixturesDir };
}

function makeStatusDir(): string {
  const { dir } = makeSandbox({
    prefix: 'codeloop-cli-status-await-',
    dirName: '',
    initGit: false
  });
  return dir;
}

describe('CLI AWAIT_CI surfaces (issue #575)', () => {
  test('commit with create-pr prints waiting for CI and not completed', async () => {
    const sandbox = makeCommitSandbox();
    try {
      const run = await runCliInSandbox(
        [
          'commit',
          '--issue',
          String(ISSUE),
          '--workspace',
          sandbox.dir,
          '-y',
          '--create-pr',
          '-m',
          `fix: smoke await ci (#${ISSUE})`
        ],
        {
          dir: sandbox.dir,
          home: sandbox.root,
          env: {
            PATH: `${sandbox.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
            FAKE_GH_DIR: sandbox.fixturesDir,
            AGY_SUBAGENT: undefined
          }
        }
      );
      const output = `${run.stdout}\n${run.stderr}`;
      assert.strictEqual(run.code, 0, output);
      assert.match(output, /waiting for CI/i);
      assert.ok(!output.includes('Pipeline advanced to [COMPLETED]'));
      assert.strictEqual(readTaskCheckpoint(sandbox.dir, ISSUE).currentStage, 'AWAIT_CI');
    } finally {
      fs.rmSync(sandbox.root, { recursive: true, force: true });
    }
  });

  test('status --json exposes ciWatch and triageEntry with null legacy defaults', async () => {
    const dir = makeStatusDir();
    try {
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
          status: 'failed',
          checks: [
            {
              name: 'unit-tests',
              state: 'FAILURE',
              bucket: 'fail',
              link: 'https://github.com/example/repo/runs/1',
              completedAt: NOW
            }
          ],
          startedAt: NOW,
          completedAt: NOW,
          timedOut: false
        },
        triageEntry: {
          decision: 'declined',
          evidenceKeys: ['id:1'],
          recordedAt: NOW
        }
      });
      seedTask(dir, {
        issue: 576,
        currentStage: 'AWAIT_CI',
        mode: 'standard',
        baseBranch: 'main',
        createdAt: NOW,
        updatedAt: NOW,
        history: [{ stage: 'AWAIT_CI', timestamp: NOW }]
      });

      const run = await runCliInSandbox(
        ['status', '--issue', String(ISSUE), '--json'],
        { dir, home: dir }
      );
      const payload = JSON.parse(run.stdout);
      assert.ok('ciWatch' in payload);
      assert.strictEqual(payload.ciWatch.status, 'failed');
      assert.strictEqual(payload.triageEntry.decision, 'declined');

      const legacyRun = await runCliInSandbox(
        ['status', '--issue', '576', '--json'],
        { dir, home: dir }
      );
      const legacyPayload = JSON.parse(legacyRun.stdout);
      assert.strictEqual(legacyPayload.ciWatch, null);
      assert.strictEqual(legacyPayload.triageEntry, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
