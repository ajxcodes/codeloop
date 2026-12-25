/**
 * codeloop - Ether pre-flight diagnostics tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RunPreFlightCheckUseCase, EtherSandboxService } = require('../../dist/application');
const { PreFlightHaltError } = require('../../dist/domain');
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
    sandbox: {
      ether: {
        enabled: true,
        required: false,
        ...etherOverrides
      }
    }
  };
}

test('ETH-PF-1: pre-flight attaches Ether doctor edition, runtime, socket, health, and warnings', async () => {
  const sandbox = createFakeEtherSandbox({
    doctor: {
      ok: true,
      data: {
        edition: 'oss',
        status: 'ok',
        engine: 'docker',
        version: '27.0.1',
        socket_path: '/var/run/docker.sock',
        rootless: false,
        arch: 'x86_64',
        os: 'linux',
        warnings: ['fake warning']
      }
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const useCase = new RunPreFlightCheckUseCase(undefined, undefined, undefined, service);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-pf-'));
  try {
    const result = await useCase.execute({
      issueNumber: 608,
      workspaceDir: root,
      config: makeConfig()
    });
    assert.strictEqual(result.sandbox?.runtimeEngine, 'docker');
    assert.strictEqual(result.sandbox?.edition, 'oss');
    assert.strictEqual(result.sandbox?.socketPath, '/var/run/docker.sock');
    assert.strictEqual(result.sandbox?.runtimeStatus, 'ok');
    assert.deepStrictEqual(result.sandbox?.warnings, ['fake warning']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ETH-PF-2: pre-flight skips absent Ether non-fatally unless sandbox.ether.required is true', async () => {
  const sandbox = createFakeEtherSandbox({
    resolution: {
      available: false,
      path: '/missing/ether',
      source: 'config',
      version: null,
      supported: false,
      warning: 'Ether CLI is not available'
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const useCase = new RunPreFlightCheckUseCase(undefined, undefined, undefined, service);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-pf-skip-'));
  try {
    const result = await useCase.execute({
      issueNumber: 608,
      workspaceDir: root,
      config: makeConfig({ required: false })
    });
    assert.strictEqual(result.sandbox?.status, 'skipped');
    assert.ok((result.sandbox?.warnings ?? []).length > 0);

    await assert.rejects(
      async () =>
        await useCase.execute({
          issueNumber: 608,
          workspaceDir: root,
          config: makeConfig({ required: true })
        }),
      (err: any) => {
        assert.ok(err instanceof PreFlightHaltError);
        assert.strictEqual(err.haltType, 'ETHER_REQUIRED');
        return true;
      }
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
