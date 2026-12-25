/**
 * codeloop - EtherSandboxService application tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');

const { EtherSandboxService } = require('../../dist/application');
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

test('ETH-GATE-1: gate sandbox starts with --worktree and returns every data.env binding', async () => {
  const expectedEnv = {
    AWS_ENDPOINT_URL: 'http://127.0.0.1:45999',
    AWS_REGION: 'ether-local-1',
    DATABASE_URL: 'postgres://ether:ether-local@127.0.0.1:45999/ether',
    REDIS_URL: 'redis://127.0.0.1:46379/0',
    MEMCACHED_SERVERS: '127.0.0.1:41211',
    ETHER_SANDBOX_ID: 'sandbox-abc',
    CUSTOM_SERVICE_URL: 'http://127.0.0.1:46001/odd'
  };
  const sandbox = createFakeEtherSandbox({
    up: {
      ok: true,
      sandboxId: 'sandbox-abc',
      data: { env: expectedEnv, warnings: ['odd warning'] }
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const started = await service.startGateSandbox({
    workspaceDir: '/workspace',
    worktreeId: '608',
    config: makeConfig()
  });
  assert.strictEqual(started.status, 'started');
  if (started.status !== 'started') return;
  assert.deepStrictEqual(started.env, expectedEnv);
  assert.strictEqual(sandbox.upOptions[0].worktreeId, '608');
  assert.strictEqual(sandbox.upOptions[0].workspaceDir, '/workspace');
  assert.ok(sandbox.commands.includes('up'));
  await started.teardown();
});

test('ETH-GATE-2: gate sandbox fails cleanly on ok.false naming error.code and error.message', async () => {
  const sandbox = createFakeEtherSandbox({
    up: {
      ok: false,
      errorCode: 'runtime',
      errorMessage: 'docker socket is unavailable',
      exitCode: 1
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const failure = await service.startGateSandbox({
    workspaceDir: '/workspace',
    worktreeId: '608',
    config: makeConfig()
  });
  assert.strictEqual(failure.status, 'failed');
  if (failure.status !== 'failed') return;
  assert.strictEqual(failure.error?.code, 'runtime');
  assert.match(failure.error?.message ?? '', /docker socket is unavailable/);
  assert.ok(!sandbox.commands.includes('down'), 'a failed up has no sandbox to tear down');
});

test('ETH-GATE-3: teardown always runs down then sandbox-scoped prune and never prune all', async () => {
  const sandbox = createFakeEtherSandbox({
    up: {
      ok: true,
      sandboxId: 'sandbox-abc',
      data: { env: { ETHER_SANDBOX_ID: 'sandbox-abc' } }
    },
    prune: {
      ok: true,
      data: {
        removed_sandboxes: ['sandbox-abc'],
        removed_networks: ['ether-net-abc'],
        removed_volumes: ['vol-1']
      }
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const started = await service.startGateSandbox({
    workspaceDir: '/workspace',
    worktreeId: '608',
    config: makeConfig()
  });
  assert.strictEqual(started.status, 'started');
  if (started.status !== 'started') return;
  sandbox.teardownCalls.length = 0;
  const updated = await started.teardown();
  const teardownCommands = sandbox.teardownCalls;
  assert.deepStrictEqual(teardownCommands, ['down', 'prune --sandbox sandbox-abc']);
  assert.ok(!teardownCommands.some((command: string) => command.includes('--all')));
  assert.strictEqual(updated.teardown?.downOk, true);
  assert.strictEqual(updated.teardown?.pruneOk, true);
  assert.deepStrictEqual(updated.teardown?.removedSandboxes, ['sandbox-abc']);
  assert.strictEqual(updated.teardown?.removedResourceCounts.removed_volumes, 1);

  // Idempotent: a second call does not repeat the mutating commands.
  await started.teardown();
  assert.deepStrictEqual(sandbox.teardownCalls, ['down', 'prune --sandbox sandbox-abc']);
});

test('ETH-AC3: service consumes endpoints, ports, sandbox ids, and service bindings only from the Ether envelope', async () => {
  const expectedDbUrl = 'postgres://ether:ether-local@127.0.0.1:45999/ether';
  const sandbox = createFakeEtherSandbox({
    up: {
      ok: true,
      sandboxId: null,
      data: {
        env: {
          ETHER_SANDBOX_ID: 'sandbox-from-envelope',
          DATABASE_URL: expectedDbUrl,
          REDIS_URL: 'redis://127.0.0.1:46379/1'
        }
      }
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const started = await service.startGateSandbox({
    workspaceDir: '/workspace',
    worktreeId: '608',
    config: makeConfig()
  });
  assert.strictEqual(started.status, 'started');
  if (started.status !== 'started') return;
  const evidence = started.evidence;
  assert.strictEqual(evidence.port, 45999);
  assert.strictEqual(evidence.sandboxId, 'sandbox-from-envelope');
  assert.strictEqual(evidence.endpoint, 'postgres://127.0.0.1:45999');
  assert.strictEqual(evidence.envBindingCount, 3);
  assert.strictEqual(started.env.DATABASE_URL, expectedDbUrl);
  assert.deepStrictEqual(Object.keys(started.env).sort(), [
    'DATABASE_URL',
    'ETHER_SANDBOX_ID',
    'REDIS_URL'
  ]);
  await started.teardown();
});
