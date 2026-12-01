/**
 * codeloop - POSIX signal policy unit matrix (issue #542)
 *
 * The pre-#542 handler ran the full emergency abort with `force: true` for any
 * external SIGINT/SIGTERM/SIGUSR1, so a caller's timeout could quarantine a
 * live worktree. The policy is now a pure decision function; this suite pins
 * every branch the CLI's signal handler relies on.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  SIGNAL_ABORT_ENV,
  signalExitCode,
  resolveSignalAbortMode,
  canOwnImplementationWork,
  recordedWorktreePath,
  decideSignalDisposition
} = require('../../dist/application');

describe('signal policy (#542)', () => {
  test('default SIGTERM and SIGINT preserve with 143 and 130 while default SIGUSR1 aborts with 138', () => {
    assert.strictEqual(SIGNAL_ABORT_ENV, 'CODELOOP_SIGNAL_ABORT');
    assert.strictEqual(signalExitCode('SIGINT'), 130);
    assert.strictEqual(signalExitCode('SIGTERM'), 143);
    assert.strictEqual(signalExitCode('SIGUSR1'), 138);
    assert.strictEqual(signalExitCode('SIGHUP'), 143, 'unknown signals degrade to the caller-timeout code');

    for (const [signal, exitCode] of [['SIGTERM', 143], ['SIGINT', 130]] as const) {
      const result = decideSignalDisposition({ signal });
      assert.strictEqual(result.kind, 'preserve', signal);
      assert.strictEqual(result.exitCode, exitCode, signal);
      assert.strictEqual(result.force, false, signal);
      assert.strictEqual(result.quarantine, false, signal);
      assert.match(result.reason, /checkpoint preserved, no abort protocol/, signal);
    }

    const usr1 = decideSignalDisposition({ signal: 'SIGUSR1' });
    assert.strictEqual(usr1.kind, 'abort');
    assert.strictEqual(usr1.exitCode, 138);
  });

  test('flag and env opt-outs force passive termination and the flag wins over env', () => {
    assert.strictEqual(resolveSignalAbortMode({ flag: null, env: 'off' }), 'off');
    assert.strictEqual(resolveSignalAbortMode({ flag: 'abort', env: 'off' }), 'abort');
    assert.strictEqual(resolveSignalAbortMode({ flag: 'off', env: 'abort' }), 'off');
    assert.strictEqual(resolveSignalAbortMode({ flag: null, env: 'nonsense' }), 'default');
    assert.strictEqual(resolveSignalAbortMode({ flag: null, env: '' }), 'default');
    assert.strictEqual(resolveSignalAbortMode({}), 'default');

    for (const env of ['abort', 'on', 'force', '1', 'true']) {
      assert.strictEqual(resolveSignalAbortMode({ env }), 'abort', env);
    }
    for (const env of ['off', 'none', 'passive', '0', 'false']) {
      assert.strictEqual(resolveSignalAbortMode({ env }), 'off', env);
    }

    // `off` is passive for SIGUSR1 too — the wrapper owns its timeouts.
    const off = decideSignalDisposition({ signal: 'SIGUSR1', mode: 'off' });
    assert.strictEqual(off.kind, 'preserve');
    assert.strictEqual(off.exitCode, 138);

    // `abort` opts SIGTERM in.
    const optedIn = decideSignalDisposition({ signal: 'SIGTERM', mode: 'abort' });
    assert.strictEqual(optedIn.kind, 'abort');
    assert.strictEqual(optedIn.exitCode, 143);
  });

  test('signal abort downgrades force unless the operator passed force at an abort-capable stage', () => {
    for (const stage of ['IMPLEMENT', 'QUALITY_GATE', 'REVIEW', 'COMMIT']) {
      assert.strictEqual(canOwnImplementationWork(stage), true, stage);
    }
    for (const stage of ['DISCOVERY', 'PLAN', 'APPROVAL', 'TRIAGE', 'COMPLETED', null, undefined]) {
      assert.strictEqual(canOwnImplementationWork(stage), false, String(stage));
    }

    const implementForce = decideSignalDisposition({
      signal: 'SIGUSR1',
      stage: 'IMPLEMENT',
      hasWorktree: true,
      forceRequested: true
    });
    assert.strictEqual(implementForce.force, true);
    assert.strictEqual(implementForce.quarantine, true);

    const discoveryForce = decideSignalDisposition({
      signal: 'SIGUSR1',
      stage: 'DISCOVERY',
      forceRequested: true
    });
    assert.strictEqual(discoveryForce.force, false);
    assert.match(discoveryForce.reason, /force downgraded/);

    const discoveryWorktree = decideSignalDisposition({
      signal: 'SIGUSR1',
      stage: 'DISCOVERY',
      hasWorktree: true
    });
    assert.strictEqual(discoveryWorktree.quarantine, false);
    assert.match(discoveryWorktree.reason, /quarantine skipped/);

    const noQuarantine = decideSignalDisposition({
      signal: 'SIGUSR1',
      stage: 'IMPLEMENT',
      hasWorktree: true,
      noQuarantineRequested: true
    });
    assert.strictEqual(noQuarantine.quarantine, false);
    assert.match(noQuarantine.reason, /quarantine disabled by --no-quarantine/);

    // A signal with no recorded worktree never requests quarantine, and a
    // bare SIGUSR1 (no --force) never forces.
    const noWorktree = decideSignalDisposition({ signal: 'SIGUSR1', stage: 'IMPLEMENT' });
    assert.strictEqual(noWorktree.quarantine, false);
    assert.strictEqual(noWorktree.force, false);
  });

  test('recordedWorktreePath returns the descriptor path or null', () => {
    assert.strictEqual(recordedWorktreePath(null), null);
    assert.strictEqual(recordedWorktreePath({} as any), null);
    assert.strictEqual(
      recordedWorktreePath({ worktree: { worktreePath: '/tmp/x/.worktrees/542' } } as any),
      '/tmp/x/.worktrees/542'
    );
    assert.strictEqual(recordedWorktreePath({ worktree: { worktreePath: '' } } as any), null);
    assert.strictEqual(recordedWorktreePath({ worktree: { worktreePath: 42 } } as any), null);
  });
});
