const { test, describe } = require('node:test');
const assert = require('node:assert');

const { GitPhaseGateway } = require('../../dist/infrastructure');
const { PhaseOrchestrationError } = require('../../dist/domain');
const { FakeCommandExecutor } = require('../helpers/fakes/command-executor.ts');

function gitHandler(state: {
  current?: string;
  branches?: string[];
  ancestors?: Set<string>;
  failMerge?: boolean;
  mergeCalls?: string[];
  commands?: string[];
}) {
  return (command: string) => {
    if (state.commands) state.commands.push(command);
    if (command.includes("'status'") && command.includes("'--porcelain'")) {
      return { exitCode: 0, stdout: '' };
    }
    if (command.includes("'rev-parse'") && command.includes("'--abbrev-ref'")) {
      return { exitCode: 0, stdout: `${state.current ?? 'phase/593-smoke'}\n` };
    }
    if (command.includes("'for-each-ref'")) {
      return { exitCode: 0, stdout: `${(state.branches ?? ['main', 'phase/593-smoke']).join('\n')}\n` };
    }
    if (command.includes("'merge-base'") && command.includes("'--is-ancestor'")) {
      const parts = command.split(/\s+/);
      const ancestor = parts[parts.length - 2].replace(/'/g, '');
      const descendant = parts[parts.length - 1].replace(/'/g, '');
      const key = `${ancestor}->${descendant}`;
      return { exitCode: state.ancestors && state.ancestors.has(key) ? 0 : 1, stdout: '' };
    }
    if (command.includes("'checkout'")) {
      return { exitCode: 0, stdout: '' };
    }
    if (command.includes("'merge'") && command.includes("'--ff-only'")) {
      if (state.mergeCalls) state.mergeCalls.push(command);
      return state.failMerge
        ? { exitCode: 1, stderr: 'fatal: Not possible to fast-forward' }
        : { exitCode: 0, stdout: '' };
    }
    return { exitCode: 0, stdout: '' };
  };
}

describe('GitPhaseGateway ensureCollectorBranch ahead/behind handling', () => {
  test('GPG-1 dry-run reports would-fast-forward behind base without checkout or merge', async () => {
    const commands: string[] = [];
    const executor = new FakeCommandExecutor({
      handler: gitHandler({
        current: 'phase/593-smoke',
        branches: ['main', 'phase/593-smoke'],
        // base is NOT ancestor of collector; collector IS ancestor of base (behind).
        ancestors: new Set(['phase/593-smoke->main']),
        commands
      })
    });
    const gateway = new GitPhaseGateway(executor);
    const result = await gateway.ensureCollectorBranch({
      collectorBranch: 'phase/593-smoke',
      baseBranch: 'main',
      workspaceDir: '/tmp/workspace',
      dryRun: true
    });
    assert.strictEqual(result.action, 'would-fast-forward');
    assert.strictEqual(result.branch, 'phase/593-smoke');
    assert.ok(!commands.some((cmd) => cmd.includes("'merge'")), 'dry-run must not merge');
    assert.ok(!commands.some((cmd) => cmd.includes("'checkout'")), 'dry-run must not checkout');
  });

  test('GPG-2 existing collector behind base checks out and fast-forwards with merge --ff-only', async () => {
    const mergeCalls: string[] = [];
    const executor = new FakeCommandExecutor({
      handler: gitHandler({
        current: 'main',
        branches: ['main', 'phase/593-smoke'],
        ancestors: new Set(['phase/593-smoke->main']),
        mergeCalls
      })
    });
    const gateway = new GitPhaseGateway(executor);
    const result = await gateway.ensureCollectorBranch({
      collectorBranch: 'phase/593-smoke',
      baseBranch: 'main',
      workspaceDir: '/tmp/workspace',
      dryRun: false
    });
    assert.strictEqual(result.action, 'fast-forwarded');
    assert.ok(executor.executedCommands.some((cmd: string) => cmd.includes("'checkout'") && cmd.includes("'phase/593-smoke'")));
    assert.strictEqual(mergeCalls.length, 1);
    assert.ok(mergeCalls[0].includes("'merge'"));
    assert.ok(mergeCalls[0].includes("'--ff-only'"));
    assert.ok(mergeCalls[0].includes("'main'"));
  });

  test('GPG-3 failed fast-forward raises named collector_non_fast_forward error', async () => {
    const executor = new FakeCommandExecutor({
      handler: gitHandler({
        current: 'phase/593-smoke',
        branches: ['main', 'phase/593-smoke'],
        ancestors: new Set(['phase/593-smoke->main']),
        failMerge: true
      })
    });
    const gateway = new GitPhaseGateway(executor);
    await assert.rejects(
      gateway.ensureCollectorBranch({
        collectorBranch: 'phase/593-smoke',
        baseBranch: 'main',
        workspaceDir: '/tmp/workspace',
        dryRun: false
      }),
      (err: any) => {
        assert.ok(err instanceof PhaseOrchestrationError);
        assert.strictEqual(err.code, 'collector_non_fast_forward');
        assert.match(err.message, /fast-forward/);
        return true;
      }
    );
  });
});
