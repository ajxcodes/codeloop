/**
 * codeloop - CliEtherSandboxGateway resolution & version tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CliEtherSandboxGateway } = require('../../dist/infrastructure');
const { createFakeCommandExecutor } = require('../helpers/fakes/index.ts');

function makeConfig(overrides: Record<string, unknown> = {}): any {
  return {
    models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash' },
    options: {
      commitAfter: false,
      gateTimeoutSeconds: 300,
      autoApproveInYolo: true,
      enableMcpInPlanner: true
    },
    ...overrides
  };
}

function makeVersionExecutor(version = '0.1.5', envOverride?: Record<string, string>) {
  return createFakeCommandExecutor({
    handler: (command: string, options: any) => {
      if (Array.isArray(options?.args) && options.args.includes('--version')) {
        return { exitCode: 0, stdout: `ether ${version}\n`, combinedOutput: `ether ${version}\n` };
      }
      if (envOverride) {
        return envOverride;
      }
      return { exitCode: 0, stdout: '{}', combinedOutput: '{}' };
    }
  });
}

test('ETH-RES-1: resolves ether binary with config override, ETHER_BIN, managed path, then PATH precedence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-res-'));
  try {
    const configBinary = path.join(root, 'config-ether');
    const envBinary = path.join(root, 'env-ether');
    const managedBinary = path.join(root, 'xdg', 'codeloop', 'ether', 'bin', 'ether');
    const pathDir = path.join(root, 'pathbin');
    const pathBinary = path.join(pathDir, 'ether');
    fs.mkdirSync(path.dirname(managedBinary), { recursive: true });
    fs.mkdirSync(pathDir, { recursive: true });
    for (const file of [configBinary, envBinary, managedBinary, pathBinary]) {
      fs.writeFileSync(file, '#!/bin/sh\necho ether 0.1.5\n', 'utf8');
      fs.chmodSync(file, 0o755);
    }

    const executor = makeVersionExecutor('0.1.5');
    const env = { PATH: pathDir };
    const gateway = new CliEtherSandboxGateway({
      commandExecutor: executor,
      env,
      platform: 'linux',
      homeDir: root,
      managedBinaryPath: managedBinary
    });

    const s1 = await gateway.resolveBinary({
      config: makeConfig({ sandbox: { ether: { etherBinary: configBinary } } })
    });
    const s2 = await gateway.resolveBinary({
      config: makeConfig(),
      minVersion: '0.1.5'
    });
    // ETHER_BIN is injected through the gateway's env.
    const envGateway = new CliEtherSandboxGateway({
      commandExecutor: executor,
      env: { ...env, ETHER_BIN: envBinary },
      platform: 'linux',
      homeDir: root,
      managedBinaryPath: managedBinary
    });
    const sEnv = await envGateway.resolveBinary({ config: makeConfig() });
    const s3 = await gateway.resolveBinary({ config: makeConfig() });
    fs.rmSync(managedBinary, { force: true });
    const s4 = await gateway.resolveBinary({ config: makeConfig() });
    void s2;

    const sources = [s1.source, sEnv.source, s3.source, s4.source];
    assert.deepStrictEqual(sources, ['config', 'env', 'managed', 'path']);
    assert.strictEqual(s1.path, configBinary);
    assert.strictEqual(sEnv.path, envBinary);
    assert.strictEqual(s3.path, managedBinary);
    assert.strictEqual(s4.path, pathBinary);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ETH-RES-2: rejects ether older than 0.1.5 and reports an actionable version warning', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-old-'));
  try {
    const binary = path.join(root, 'ether');
    fs.writeFileSync(binary, '#!/bin/sh\necho ether 0.1.4\n', 'utf8');
    fs.chmodSync(binary, 0o755);
    const gateway = new CliEtherSandboxGateway({
      commandExecutor: makeVersionExecutor('0.1.4'),
      env: { ETHER_BIN: binary, PATH: '' },
      platform: 'linux',
      homeDir: root
    });
    const resolution = await gateway.resolveBinary({ config: makeConfig() });
    assert.strictEqual(resolution.supported, false);
    assert.strictEqual(resolution.available, true);
    assert.strictEqual(resolution.version, '0.1.4');
    assert.match(resolution.warning ?? '', /0\.1\.5/);
    assert.match(resolution.warning ?? '', /ether update/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('absent configured binary is terminal and reports the config source', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-absent-'));
  try {
    const missing = path.join(root, 'missing-ether');
    const gateway = new CliEtherSandboxGateway({
      commandExecutor: makeVersionExecutor('0.1.5'),
      env: { PATH: '' },
      platform: 'linux',
      homeDir: root
    });
    const resolution = await gateway.resolveBinary({
      config: makeConfig({ sandbox: { ether: { etherBinary: missing } } })
    });
    assert.strictEqual(resolution.available, false);
    assert.strictEqual(resolution.source, 'config');
    assert.match(resolution.warning ?? '', /ETHER_BIN|sandbox\.ether\.etherBinary/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
