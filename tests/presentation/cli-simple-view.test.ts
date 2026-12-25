/**
 * codeloop - CLI `status --simple` / `next --simple` plain-language 4-step
 * view tests (issue #576, TR-6 through TR-12).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeSandbox } = require('../helpers/sandbox.ts');
const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask } = require('../helpers/state-seed.ts');
const { validateSimpleFlagScope } = require('../../dist/presentation/cli-flags');
const { parseArguments } = require('../../dist/presentation/cli');

const ISSUE = 576;
const NOW = '2026-12-01T00:00:00.000Z';

function makeGithubSandbox(): {
  sandbox: ReturnType<typeof makeSandbox>;
  binDir: string;
  fixturesDir: string;
} {
  const sandbox = makeSandbox({
    prefix: 'codeloop-cli-simple-view-',
    dirName: 'repo',
    initGit: false
  });
  const binDir = path.join(sandbox.root, 'bin');
  const fixturesDir = path.join(sandbox.root, 'fixtures');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(fixturesDir, { recursive: true });
  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(
    ghPath,
    [
      '#!/bin/sh',
      'set -eu',
      'DIR="${FAKE_GH_DIR:?}"',
      'case "${1:-} ${2:-}" in',
      '  "pr list") cat "$DIR/prs.json" ;;',
      '  "pr view") printf \'%s\\n\' "https://github.com/example/repo/pull/576" ;;',
      '  "pr checks") cat "$DIR/checks.json" ;;',
      '  "api "*) printf \'%s\\n\' \'[]\' ;;',
      '  *) printf \'%s\\n\' \'[]\' ;;',
      'esac',
      ''
    ].join('\n'),
    'utf8'
  );
  fs.chmodSync(ghPath, 0o755);
  setGitHubFixtures(fixturesDir, { prs: [], checks: [] });
  return { sandbox, binDir, fixturesDir };
}

function setGitHubFixtures(
  fixturesDir: string,
  fixtures: { prs: unknown[]; checks: unknown[] }
): void {
  fs.writeFileSync(path.join(fixturesDir, 'prs.json'), JSON.stringify(fixtures.prs));
  fs.writeFileSync(path.join(fixturesDir, 'checks.json'), JSON.stringify(fixtures.checks));
}

function seedStage(dir: string, overrides: Record<string, unknown> = {}): void {
  const stage = (overrides.currentStage as string | undefined) || 'DISCOVERY';
  seedTask(dir, {
    issue: ISSUE,
    currentStage: stage,
    mode: 'standard',
    baseBranch: 'main',
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage, timestamp: NOW }],
    ...overrides
  });
}

function runCli(
  ctx: ReturnType<typeof makeGithubSandbox>,
  args: readonly string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliInSandbox(args, {
    dir: ctx.sandbox.dir,
    home: ctx.sandbox.root,
    env: {
      PATH: `${ctx.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      FAKE_GH_DIR: ctx.fixturesDir,
      AGY_SUBAGENT: undefined
    }
  });
}

function openPullRequest(): Record<string, unknown> {
  return {
    number: ISSUE,
    title: `Task #${ISSUE}`,
    body: `Closes #${ISSUE}`,
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: `task/${ISSUE}`,
    headRefOid: 'sha-1',
    url: `https://github.com/example/repo/pull/${ISSUE}`,
    labels: []
  };
}

function failedCheck(): Record<string, unknown> {
  return {
    bucket: 'fail',
    name: 'unit-tests',
    state: 'FAILURE',
    link: 'https://github.com/example/repo/runs/10',
    completedAt: NOW
  };
}

describe('CLI simple 4-step view (issue #576)', () => {
  test('status --simple renders the four-step view for Study Build Check and Ready', async () => {
    const ctx = makeGithubSandbox();
    try {
      const cases = [
        { currentStage: 'DISCOVERY', expected: 'Step : Study' },
        { currentStage: 'IMPLEMENT', expected: 'Step : Build' },
        { currentStage: 'AWAIT_CI', expected: 'Step : Check' },
        { currentStage: 'COMPLETED', expected: 'Step : Ready' }
      ];
      for (const { currentStage, expected } of cases) {
        seedStage(ctx.sandbox.dir, { currentStage });
        const run = await runCli(ctx, ['status', '--issue', String(ISSUE), '--simple']);
        assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
        assert.ok(run.stdout.includes('Steps :'), run.stdout);
        assert.ok(run.stdout.includes(expected), run.stdout);
        assert.match(run.stdout, /Status: .+\./);
      }
    } finally {
      ctx.sandbox.cleanup();
    }
  });

  test('status --simple flags waiting on you at every human-gate stage', async () => {
    const ctx = makeGithubSandbox();
    try {
      const humanCases: Record<string, unknown>[] = [
        { currentStage: 'APPROVAL', mode: 'standard' },
        { currentStage: 'COMMIT' },
        { currentStage: 'TRIAGE' },
        {
          currentStage: 'AWAIT_CI',
          pausedAtGate: 'AWAIT_CI',
          ciWatch: {
            headSha: 'sha-1',
            status: 'failed',
            checks: [],
            startedAt: NOW,
            completedAt: NOW,
            timedOut: false
          },
          triageEvidence: [
            {
              source: 'ci-check',
              key: 'ci:10:sha-1',
              summary: 'ci check FAIL: unit-tests',
              issue: ISSUE,
              recordedAt: NOW
            }
          ]
        }
      ];
      for (const seed of humanCases) {
        seedStage(ctx.sandbox.dir, seed);
        const run = await runCli(ctx, ['status', '--issue', String(ISSUE), '--simple']);
        assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
        assert.ok(run.stdout.includes('Flag : waiting on you'), run.stdout);
        if (seed.currentStage === 'AWAIT_CI') {
          assert.ok(run.stdout.includes('Flag : CI failed'), run.stdout);
        }
      }

      seedStage(ctx.sandbox.dir, { currentStage: 'INTERVIEW' });
      const interviewRun = await runCli(ctx, ['status', '--issue', String(ISSUE), '--simple']);
      assert.ok(interviewRun.stdout.includes('Step : Study'), interviewRun.stdout);
      assert.ok(interviewRun.stdout.includes('Flag : waiting on you'), interviewRun.stdout);

      seedStage(ctx.sandbox.dir, {
        currentStage: 'AWAIT_CI',
        ciWatch: {
          headSha: 'sha-1',
          status: 'pending',
          checks: [],
          startedAt: NOW,
          completedAt: null,
          timedOut: false
        }
      });
      const pendingRun = await runCli(ctx, ['status', '--issue', String(ISSUE), '--simple']);
      assert.ok(!pendingRun.stdout.includes('waiting on you'), pendingRun.stdout);
      assert.ok(pendingRun.stdout.includes('Flag : waiting on CI'), pendingRun.stdout);
    } finally {
      ctx.sandbox.cleanup();
    }
  });

  test('status --json --simple exposes the simple view object on the existing status document', async () => {
    const ctx = makeGithubSandbox();
    try {
      seedStage(ctx.sandbox.dir, {
        currentStage: 'AWAIT_CI',
        ciWatch: {
          headSha: 'sha-1',
          status: 'failed',
          checks: [],
          startedAt: NOW,
          completedAt: NOW,
          timedOut: false
        }
      });
      const run = await runCli(ctx, [
        'status',
        '--issue',
        String(ISSUE),
        '--json',
        '--simple'
      ]);
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      const payload = JSON.parse(run.stdout);
      assert.strictEqual(payload.simple.step, 'Check');
      assert.strictEqual(payload.simple.steps.length, 4);
      assert.strictEqual(payload.simple.waitingOnYou, true);
      assert.ok(Array.isArray(payload.simple.flags));
      assert.ok(payload.simple.flags.includes('CI failed'));
      assert.strictEqual(payload.currentStage, 'AWAIT_CI');

      const nonSimpleRun = await runCli(ctx, [
        'status',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(nonSimpleRun.code, 0, `${nonSimpleRun.stdout}\n${nonSimpleRun.stderr}`);
      const nonSimplePayload = JSON.parse(nonSimpleRun.stdout);
      assert.ok(
        !('simple' in nonSimplePayload),
        'status --json without --simple must not add simple'
      );
    } finally {
      ctx.sandbox.cleanup();
    }
  });

  test('next --simple renders the plain-language step and flags human gates', async () => {
    const ctx = makeGithubSandbox();
    try {
      seedStage(ctx.sandbox.dir, { currentStage: 'APPROVAL', mode: 'standard' });
      let run = await runCli(ctx, ['next', '--issue', String(ISSUE), '--simple']);
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      assert.ok(run.stdout.includes('Step : Study'), run.stdout);
      assert.ok(run.stdout.includes('Flag : waiting on you'), run.stdout);
      assert.ok(
        !run.stdout.includes('invoke_subagent JSON Payload'),
        'simple mode must stay concise'
      );

      seedStage(ctx.sandbox.dir, { currentStage: 'COMPLETED' });
      run = await runCli(ctx, ['next', '--issue', String(ISSUE), '--simple']);
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      assert.ok(run.stdout.includes('Step : Ready'), run.stdout);
      assert.ok(!run.stdout.includes('waiting on you'), run.stdout);
      assert.ok(
        !run.stdout.includes('invoke_subagent JSON Payload'),
        'simple mode must stay concise'
      );
    } finally {
      ctx.sandbox.cleanup();
    }
  });

  test('next --json --simple flags the AWAIT_CI TRIAGE entry prompt waiting on you', async () => {
    const ctx = makeGithubSandbox();
    try {
      setGitHubFixtures(ctx.fixturesDir, {
        prs: [openPullRequest()],
        checks: [failedCheck()]
      });
      seedStage(ctx.sandbox.dir, {
        currentStage: 'AWAIT_CI',
        pullRequest: {
          number: ISSUE,
          url: `https://github.com/example/repo/pull/${ISSUE}`,
          status: 'created'
        },
        ciWatch: {
          headSha: 'sha-1',
          status: 'pending',
          checks: [],
          startedAt: NOW,
          completedAt: null,
          timedOut: false
        }
      });
      const run = await runCli(ctx, [
        'next',
        '--issue',
        String(ISSUE),
        '--json',
        '--simple'
      ]);
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      const payload = JSON.parse(run.stdout);
      assert.strictEqual(payload.actionType, 'human_gate');
      assert.strictEqual(payload.simple.step, 'Check');
      assert.strictEqual(payload.simple.waitingOnYou, true);
      assert.ok(payload.simple.flags.includes('waiting on you'));
      assert.ok(payload.simple.flags.includes('CI failed'));
      assert.ok(payload.simple.status.length > 0);
      assert.strictEqual(payload.simple.steps.length, 4);
    } finally {
      ctx.sandbox.cleanup();
    }
  });

  test('next --json --simple keeps the full directive and omits simple without the flag', async () => {
    const ctx = makeGithubSandbox();
    try {
      seedStage(ctx.sandbox.dir, { currentStage: 'APPROVAL', mode: 'standard' });
      let run = await runCli(ctx, [
        'next',
        '--issue',
        String(ISSUE),
        '--json',
        '--simple'
      ]);
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      let payload = JSON.parse(run.stdout);
      assert.ok('actionType' in payload && 'humanSummary' in payload);
      assert.ok(payload.simple.status.length > 0);
      assert.strictEqual(payload.simple.step, 'Study');
      assert.strictEqual(payload.simple.waitingOnYou, true);

      run = await runCli(ctx, ['next', '--issue', String(ISSUE), '--json']);
      assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
      payload = JSON.parse(run.stdout);
      assert.ok(!('simple' in payload));
    } finally {
      ctx.sandbox.cleanup();
    }
  });

  test('--simple is accepted by status and next and refused elsewhere', () => {
    assert.strictEqual(validateSimpleFlagScope({ command: 'status', simple: true }).length, 0);
    assert.strictEqual(validateSimpleFlagScope({ command: 'next', simple: true }).length, 0);
    assert.strictEqual(validateSimpleFlagScope({ command: 'commit', simple: true }).length, 1);
    assert.deepStrictEqual([...parseArguments(['next', '--simple']).unknownFlags], []);
    assert.strictEqual(parseArguments(['next', '--simple']).options.simple, true);
    const refusal = validateSimpleFlagScope({ command: 'commit', simple: true });
    assert.ok(refusal[0].includes('status or next'), refusal[0]);
  });
});
