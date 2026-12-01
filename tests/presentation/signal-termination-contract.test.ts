/**
 * codeloop - POSIX signal termination contract (issue #542)
 *
 * `spawnSync` cannot signal a child mid-run, so this suite uses `spawn`: a stub
 * `gh` writes a marker then sleeps, which parks the real `codeloop sync` process
 * at the long merged-PR scan. The test then delivers a real signal and asserts
 * what happened to the checkpoint and the dirty worktree.
 *
 * Default policy: SIGINT/SIGTERM preserve (exit 130/143). SIGUSR1 aborts (exit
 * 138). `--no-signal-abort` / CODELOOP_SIGNAL_ABORT=off make every signal
 * passive.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { makeSandbox } = require('../helpers/sandbox.ts');

const REPO_ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(REPO_ROOT, 'bin', 'codeloop.js');
const ISSUE = 542;
const MARKER_TIMEOUT_MS = 20000;
const EXIT_TIMEOUT_MS = 20000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function gitOutput(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args as string[], { cwd, encoding: 'utf8' });
}

interface SignalFixture {
  readonly sandbox: any;
  readonly worktreePath: string;
  readonly checkpointPath: string;
  readonly marker: string;
  readonly child: any;
  stdout(): string;
  stderr(): string;
}

/**
 * A sandbox repo on `main` with a real `.worktrees/542` worktree (dirty:
 * modified README, untracked feature.ts), an IMPLEMENT checkpoint, and a stub
 * `gh` that parks `sync` at the merged-PR scan.
 */
function createSignalFixture(
  args: readonly string[],
  extraEnv: Record<string, string> = {}
): SignalFixture {
  const sandbox = makeSandbox({
    prefix: 'codeloop-signal-contract-',
    initialBranch: 'main',
    initialCommit: 'chore: seed',
    seed: (dir: string) => {
      fs.writeFileSync(path.join(dir, 'README.md'), 'base\n', 'utf8');
    }
  });

  const worktreeRelative = path.join('.worktrees', '542');
  sandbox.git(['worktree', 'add', '-q', '-b', 'task/542', worktreeRelative]);
  const worktreePath = sandbox.path(worktreeRelative);
  fs.writeFileSync(path.join(worktreePath, 'feature.ts'), 'export const wip = 1;\n', 'utf8');
  fs.writeFileSync(path.join(worktreePath, 'README.md'), 'base\nwip-uncommitted\n', 'utf8');

  const checkpointPath = sandbox.path(path.join('.agyloop', 'tasks', '542.json'));
  fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
  fs.writeFileSync(
    checkpointPath,
    JSON.stringify({
      version: '1.0.0',
      currentStage: 'IMPLEMENT',
      mode: 'standard',
      issue: ISSUE,
      baseBranch: 'collector',
      worktree: {
        taskId: '542',
        worktreePath,
        branch: 'task/542',
        baseBranch: 'main',
        isIsolated: true
      },
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
      history: [{ stage: 'IMPLEMENT', timestamp: '2026-11-30T00:00:00.000Z' }]
    }),
    'utf8'
  );

  const binDir = path.join(sandbox.root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const marker = path.join(sandbox.root, 'scan.started');
  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(
    ghPath,
    '#!/bin/sh\nprintf "ready\\n" > "$SIGNAL_MARKER"\nsleep 60\necho []\n',
    { mode: 0o755 }
  );
  const home = path.join(sandbox.root, 'home');
  fs.mkdirSync(home, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    SIGNAL_MARKER: marker,
    AGY_SUBAGENT: '',
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
  };
  delete env.CODELOOP_SIGNAL_ABORT;
  Object.assign(env, extraEnv);

  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: sandbox.dir,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  return {
    sandbox,
    worktreePath,
    checkpointPath,
    marker,
    child,
    stdout: () => stdout,
    stderr: () => stderr
  };
}

async function waitForMarker(fixture: SignalFixture): Promise<void> {
  const deadline = Date.now() + MARKER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (fs.existsSync(fixture.marker)) return;
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) {
      throw new Error(
        `codeloop exited before reaching the scan:\n${fixture.stdout()}\n${fixture.stderr()}`
      );
    }
    await delay(25);
  }
  throw new Error(`timed out waiting for the stub gh marker:\n${fixture.stderr()}`);
}

function waitForExit(
  fixture: SignalFixture
): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        fixture.child.kill('SIGKILL');
      } catch {
        // already gone
      }
      reject(new Error(`codeloop did not exit in time:\n${fixture.stderr()}`));
    }, EXIT_TIMEOUT_MS);
    fixture.child.once('close', (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function runScenario(
  signal: NodeJS.Signals,
  args: readonly string[],
  extraEnv: Record<string, string> = {}
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  fixture: SignalFixture;
}> {
  const fixture = createSignalFixture(args, extraEnv);
  try {
    await waitForMarker(fixture);
    const exit = waitForExit(fixture);
    fixture.child.kill(signal);
    const { code } = await exit;
    return {
      code,
      stdout: fixture.stdout(),
      stderr: fixture.stderr(),
      fixture
    };
  } finally {
    if (fixture.child.exitCode === null && fixture.child.signalCode === null) {
      try {
        fixture.child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
  }
}

function stashList(worktreePath: string): string {
  return gitOutput(worktreePath, ['stash', 'list']);
}

function status(worktreePath: string): string {
  return gitOutput(worktreePath, ['status', '--porcelain']);
}

describe('signal termination contract (#542)', () => {
  test('SIGTERM during sync preserves the dirty worktree and exits 143', async () => {
    const run = await runScenario('SIGTERM', ['sync', '--issue', String(ISSUE)]);
    try {
      assert.strictEqual(run.code, 143, `${run.stdout}\n${run.stderr}`);
      const porcelain = status(run.fixture.worktreePath);
      assert.match(porcelain, / M README\.md/, porcelain);
      assert.match(porcelain, /\?\? feature\.ts/, porcelain);
      assert.strictEqual(stashList(run.fixture.worktreePath), '', 'no stash may be created');
      assert.match(run.stderr, /External termination/);
      assert.match(run.stderr, /IMPLEMENT/);
      assert.ok(run.stderr.includes(run.fixture.worktreePath), run.stderr);
      assert.ok(!run.stderr.includes('Invoking abort protocol'), run.stderr);
      assert.strictEqual(
        fs.readFileSync(run.fixture.checkpointPath, 'utf8').includes('IMPLEMENT'),
        true,
        'the checkpoint must be unchanged'
      );
    } finally {
      run.fixture.sandbox.cleanup();
    }
  });

  test('SIGINT during sync preserves the dirty worktree and exits 130', async () => {
    const run = await runScenario('SIGINT', ['sync', '--issue', String(ISSUE)]);
    try {
      assert.strictEqual(run.code, 130, `${run.stdout}\n${run.stderr}`);
      const porcelain = status(run.fixture.worktreePath);
      assert.match(porcelain, / M README\.md/, porcelain);
      assert.match(porcelain, /\?\? feature\.ts/, porcelain);
      assert.strictEqual(stashList(run.fixture.worktreePath), '', 'no stash may be created');
      assert.match(run.stderr, /External termination/);
    } finally {
      run.fixture.sandbox.cleanup();
    }
  });

  test('SIGUSR1 runs the abort and prints the quarantine recovery reference', async () => {
    const run = await runScenario('SIGUSR1', ['sync', '--issue', String(ISSUE)]);
    try {
      assert.strictEqual(run.code, 138, `${run.stdout}\n${run.stderr}`);
      const stashes = stashList(run.fixture.worktreePath);
      assert.ok(stashes.trim().length > 0, 'SIGUSR1 must quarantine the dirty worktree');
      const combined = `${run.stdout}\n${run.stderr}`;
      assert.match(combined, /recover:/);
      assert.match(combined, /stash pop/);
      assert.ok(combined.includes(run.fixture.worktreePath), combined);
    } finally {
      run.fixture.sandbox.cleanup();
    }
  });

  test('--no-signal-abort and CODELOOP_SIGNAL_ABORT=off make SIGUSR1 passive', async () => {
    const cases: ReadonlyArray<{ args: string[]; env: Record<string, string>; label: string }> = [
      {
        label: '--no-signal-abort',
        args: ['sync', '--issue', String(ISSUE), '--no-signal-abort'],
        env: {}
      },
      {
        label: 'CODELOOP_SIGNAL_ABORT=off',
        args: ['sync', '--issue', String(ISSUE)],
        env: { CODELOOP_SIGNAL_ABORT: 'off' }
      }
    ];

    for (const testCase of cases) {
      const run = await runScenario('SIGUSR1', testCase.args, testCase.env);
      try {
        assert.strictEqual(run.code, 138, `${testCase.label}: ${run.stdout}\n${run.stderr}`);
        assert.strictEqual(
          stashList(run.fixture.worktreePath),
          '',
          `${testCase.label}: no stash may be created`
        );
        assert.match(run.stderr, /abort protocol NOT run/, testCase.label);
      } finally {
        run.fixture.sandbox.cleanup();
      }
    }
  });

  test('a signal during --dry-run does not mutate the checkpoint or worktree', async () => {
    const fixture = createSignalFixture([
      'sync',
      '--issue',
      String(ISSUE),
      '--dry-run',
      '--signal-abort'
    ]);
    try {
      await waitForMarker(fixture);
      const checkpointAtMarker = fs.readFileSync(fixture.checkpointPath, 'utf8');
      const exit = waitForExit(fixture);
      fixture.child.kill('SIGTERM');
      const { code } = await exit;

      assert.strictEqual(code, 143, `${fixture.stdout()}\n${fixture.stderr()}`);
      assert.strictEqual(
        fs.readFileSync(fixture.checkpointPath, 'utf8'),
        checkpointAtMarker,
        'the checkpoint bytes must be identical'
      );
      assert.strictEqual(stashList(fixture.worktreePath), '', 'no stash may be created');
      assert.match(fixture.stdout(), /Emergency abort simulated/);
      assert.match(status(fixture.worktreePath), /\?\? feature\.ts/);
    } finally {
      fixture.sandbox.cleanup();
    }
  });

  test('a second signal during abort is ignored and the first exit code wins', async () => {
    const fixture = createSignalFixture(['sync', '--issue', String(ISSUE)]);
    try {
      await waitForMarker(fixture);
      const exit = waitForExit(fixture);
      fixture.child.kill('SIGUSR1');
      // Wait until the first disposition has claimed the termination (its
      // banner is printed before the first await), so the second delivery
      // deterministically reaches the "already in progress" gate.
      const deadline = Date.now() + 5000;
      while (
        Date.now() < deadline &&
        !fixture.stderr().includes('Operator abort requested') &&
        fixture.child.exitCode === null
      ) {
        await delay(10);
      }
      fixture.child.kill('SIGINT');
      const { code } = await exit;

      assert.strictEqual(code, 138, `${fixture.stdout()}\n${fixture.stderr()}`);
      const combined = `${fixture.stdout()}\n${fixture.stderr()}`;
      assert.match(combined, /Termination already in progress/);
      const stashes = stashList(fixture.worktreePath).trim();
      assert.strictEqual(
        stashes.split('\n').filter((line) => line.includes('quarantine-abort')).length,
        1,
        stashes
      );
    } finally {
      fixture.sandbox.cleanup();
    }
  });
});
