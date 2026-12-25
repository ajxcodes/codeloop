/**
 * codeloop - Emergency abort Ether delegation tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');

const { AbortPipelineUseCase, EtherSandboxService } = require('../../dist/application');
const { createFakeEtherSandbox, createFakeEtherInstaller } = require('../helpers/fakes/index.ts');

function makeConfig(etherOverrides: Record<string, unknown> = {}): any {
  return {
    models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash' },
    options: {
      commitAfter: false,
      gateTimeoutSeconds: 300,
      autoApproveInYolo: true,
      enableMcpInPlanner: true
    },
    sandbox: { ether: { enabled: true, required: false, ...etherOverrides } }
  };
}

function makeAbortDeps() {
  let snapshot: any = {
    issue: 608,
    currentStage: 'IMPLEMENT',
    mode: 'standard',
    worktree: null,
    history: []
  };
  const summaryUpdates: any[] = [];
  const executedCommands: string[] = [];
  return {
    summaryUpdates,
    executedCommands,
    stateRepo: {
      load: async () => snapshot,
      save: async (next: any) => {
        snapshot = next;
      },
      reset: async () => {
        snapshot = null;
      },
      getStateFilePath: () => '/mock/.agyloop/tasks/608.json'
    },
    commandExecutor: {
      execute: async (command: string) => {
        executedCommands.push(command);
        return {
          command,
          exitCode: 0,
          stdout: '',
          stderr: '',
          combinedOutput: '',
          durationMs: 1,
          timedOut: false
        };
      },
      killAll: () => 0
    },
    worktreeManager: {
      clearIndexLock: async () => true,
      listWorktrees: async () => [],
      quarantineWorktree: async () => ({ quarantined: false, outcome: 'clean' })
    },
    planGenerator: {
      resolvePlanFile: () => ({
        summaryPath: '/mock/artifacts/plans/608/CodeLoop Summary.md'
      }),
      updateSummaryLog: (_path: string, data: any) => {
        summaryUpdates.push(data);
        return true;
      }
    }
  };
}

test('ETH-ABORT-1: abort delegates orphan cleanup to Ether and reports removed sandboxes, networks, and resource counters', async () => {
  const sandbox = createFakeEtherSandbox({
    status: {
      ok: true,
      sandboxId: 'sandbox-abc',
      data: { sandbox_id: 'sandbox-abc' }
    },
    prune: {
      ok: true,
      data: {
        removed_sandboxes: ['sandbox-abc'],
        removed_networks: ['ether-net-abc'],
        removed_containers: ['container-1', 'container-2'],
        removed_volumes: ['volume-1']
      }
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const deps = makeAbortDeps();
  const useCase = new AbortPipelineUseCase(deps as any);
  const result = await useCase.execute({
    workspaceDir: '/mock/workspace',
    issue: 608,
    etherSandboxService: service,
    config: makeConfig()
  });

  assert.deepStrictEqual(result.removedSandboxes, ['sandbox-abc']);
  assert.deepStrictEqual(result.removedNetworks, ['ether-net-abc']);
  assert.deepStrictEqual(result.removedResources, {
    removed_containers: 2,
    removed_volumes: 1
  });
  assert.strictEqual(result.etherCleanup?.status, 'completed');
  assert.ok(sandbox.pruneOptions.some((options: any) => options.sandbox === 'sandbox-abc'));
  assert.ok(
    deps.executedCommands.every((command) => !command.includes('codeloop-sandbox-*')),
    'Ether-owned cleanup skips the legacy Docker/Podman sweep'
  );
  assert.strictEqual(deps.summaryUpdates.length, 1);
  const metrics = deps.summaryUpdates[0].abortEvent.teardownMetrics;
  assert.strictEqual(metrics.removedSandboxes, 1);
  assert.strictEqual(metrics.removedNetworks, 1);
  assert.strictEqual(metrics.removedResources.removed_containers, 2);
});

test('ETH-ABORT-2: abort dry run performs no Ether prune or down mutation', async () => {
  const sandbox = createFakeEtherSandbox({
    status: { ok: true, sandboxId: 'sandbox-abc' },
    prune: {
      ok: true,
      data: { removed_sandboxes: ['sandbox-abc'], removed_networks: [] }
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const deps = makeAbortDeps();
  const useCase = new AbortPipelineUseCase(deps as any);
  const result = await useCase.execute({
    workspaceDir: '/mock/workspace',
    issue: 608,
    dryRun: true,
    etherSandboxService: service,
    config: makeConfig()
  });

  const pruneCalls = sandbox.pruneOptions;
  assert.strictEqual(pruneCalls.length, 0);
  assert.strictEqual(sandbox.downOptions.length, 0);
  assert.ok(!sandbox.commands.includes('down'));
  assert.ok(!sandbox.commands.includes('status'));
  assert.strictEqual(result.etherCleanup?.status, 'dry-run');
  assert.strictEqual(result.etherCleanup?.wouldMutate, false);
  assert.strictEqual(result.etherCleanup?.command, 'ether --json prune --all');
  assert.strictEqual(deps.summaryUpdates.length, 0, 'dry-run writes no audit entry');
});
