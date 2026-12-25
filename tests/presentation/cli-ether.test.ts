/**
 * codeloop - `codeloop ether` CLI surface tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeSandbox } = require('../helpers/sandbox.ts');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(REPO_ROOT, 'bin', 'codeloop.js');

function writeFakeEther(root: string): string {
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const etherPath = path.join(binDir, 'ether');
  fs.writeFileSync(
    etherPath,
    [
      '#!/usr/bin/env bash',
      'case "$*" in',
      '  *--version*) echo "ether 0.1.5" ;;',
      '  *doctor*) printf \'%s\\n\' \'{"ok":true,"command":"doctor","sandbox_id":null,"timestamp":null,"data":{"edition":"oss","status":"ok","engine":"docker","version":"27.0.1","socket_path":"/var/run/docker.sock","rootless":false,"arch":"x86_64","os":"linux","warnings":["fake warning"]},"error":null}\' ;;',
      '  *) printf \'%s\\n\' \'{"ok":true,"command":"status","sandbox_id":null,"timestamp":null,"data":{},"error":null}\' ;;',
      'esac'
    ].join('\n') + '\n',
    'utf8'
  );
  fs.chmodSync(etherPath, 0o755);
  return etherPath;
}

function runCli(dir: string, args: readonly string[], env: Record<string, string> = {}) {
  const res = require('node:child_process').spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, AGY_SUBAGENT: '', HOME: dir, ...env }
  });
  return { code: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

test('ETH-CLI-1: codeloop ether status json reports resolution, pinned minimum, doctor output, and dryRun false', () => {
  const sandbox = makeSandbox({ prefix: 'codeloop-ether-cli-status-', initGit: false });
  try {
    const etherPath = writeFakeEther(sandbox.dir);
    const run = runCli(sandbox.dir, ['ether', 'status', '--json'], {
      ETHER_BIN: etherPath
    });
    assert.strictEqual(run.code, 0, run.stderr);
    assert.ok(!run.stdout.includes('\x1b'), 'JSON status must not emit ANSI');
    const payload = JSON.parse(run.stdout);
    assert.strictEqual(payload.dryRun, false);
    assert.strictEqual(payload.resolution.version, '0.1.5');
    assert.strictEqual(payload.resolution.minVersion, '0.1.5');
    assert.strictEqual(payload.resolution.supported, true);
    assert.strictEqual(payload.doctor.runtimeEngine, 'docker');
    assert.strictEqual(payload.doctor.warnings[0], 'fake warning');
    assert.ok(Array.isArray(payload.warnings));
  } finally {
    sandbox.cleanup();
  }
});

test('ETH-CLI-2: codeloop ether install dry run writes nothing and names the managed target path', () => {
  const sandbox = makeSandbox({ prefix: 'codeloop-ether-cli-install-', initGit: false });
  try {
    const run = runCli(sandbox.dir, ['ether', 'install', '--dry-run']);
    assert.strictEqual(run.code, 0, run.stderr);
    const managedTarget = path.join(
      sandbox.dir,
      '.local',
      'share',
      'codeloop',
      'ether',
      'bin',
      'ether'
    );
    assert.match(run.stdout, /\[dry-run\]/);
    assert.strictEqual(fs.existsSync(managedTarget), false);
    assert.ok(
      run.stdout.includes(managedTarget),
      `dry-run output must name the managed target path:\n${run.stdout}`
    );
    assert.strictEqual(
      fs.existsSync(path.join(sandbox.dir, '.local', 'share', 'codeloop')),
      false,
      'dry run must not create the managed parent directories'
    );
  } finally {
    sandbox.cleanup();
  }
});

test('absent Ether status is non-fatal and reports config source with warnings', () => {
  const sandbox = makeSandbox({ prefix: 'codeloop-ether-cli-absent-', initGit: false });
  try {
    fs.writeFileSync(
      path.join(sandbox.dir, '.codeloop.json'),
      JSON.stringify({
        sandbox: { ether: { enabled: true, required: false, etherBinary: '/nonexistent/ether' } }
      })
    );
    const run = runCli(sandbox.dir, ['ether', 'status', '--json']);
    assert.strictEqual(run.code, 0, run.stderr);
    const payload = JSON.parse(run.stdout);
    assert.strictEqual(payload.dryRun, false);
    assert.strictEqual(payload.resolution.available, false);
    assert.strictEqual(payload.resolution.source, 'config');
    assert.ok(payload.warnings.length > 0);
  } finally {
    sandbox.cleanup();
  }
});
