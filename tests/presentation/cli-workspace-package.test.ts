/**
 * codeloop - CLI workspace package scoping tests
 *
 * Drives the real CLI in background-created sandbox repositories:
 *   CLI-WS1 status in apps/web reads the web checkpoint and leaves the api checkpoint byte-identical
 *   CLI-WS2 plan from apps/web writes under the web plan package and leaves apps/api untouched
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function createCliFixture(): { repo: string; binDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-ws-package-'));
  SANDBOXES.push(root);
  const repo = path.join(root, 'repo');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const gh = path.join(binDir, 'gh');
  fs.writeFileSync(
    gh,
    ['#!/bin/sh', 'case "$*" in', '  *"pr list"*) echo \'[]\' ;;', '  *) exit 1 ;;', 'esac', ''].join('\n'),
    'utf8'
  );
  fs.chmodSync(gh, 0o755);
  return { repo, binDir };
}

function seedWorkspaceRepo(repo: string): void {
  fs.mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'apps', 'api'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.codeloop'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.codeloop', 'config.json'),
    JSON.stringify(
      {
        workspace: {
          defaultPackage: 'web',
          packages: [
            { name: 'web', path: 'apps/web' },
            { name: 'api', path: 'apps/api' }
          ]
        }
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repo, 'apps', 'web', 'package.json'),
    JSON.stringify({ name: 'web', private: true, scripts: { test: 'node -e "process.exit(0)"' } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(repo, 'apps', 'api', 'package.json'),
    JSON.stringify({ name: 'api', private: true, scripts: { test: 'node -e "process.exit(0)"' } }),
    'utf8'
  );
  fs.writeFileSync(path.join(repo, 'README.md'), 'root\n', 'utf8');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'smoke@example.test'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'smoke'], { cwd: repo });
}

function seedPackageCheckpoint(packageDir: string, stage: string): string {
  const now = '2026-12-01T00:00:00.000Z';
  const file = path.join(packageDir, '.agyloop', 'tasks', '611.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: '1.0.0',
      currentStage: stage,
      mode: 'standard',
      issue: 611,
      baseBranch: 'main',
      worktree: null,
      planDir: null,
      createdAt: now,
      updatedAt: now,
      history: [{ stage, timestamp: now }]
    }),
    'utf8'
  );
  return file;
}

function commitAll(repo: string): void {
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'chore: seed'], { cwd: repo });
}

function envWithBin(binDir: string): Record<string, string | undefined> {
  return {
    AGY_SUBAGENT: undefined,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
  };
}

describe('CLI workspace package scoping', () => {
  test('CLI-WS1 status in apps/web reads the web checkpoint and leaves the api checkpoint byte-identical', async () => {
    const { repo, binDir } = createCliFixture();
    seedWorkspaceRepo(repo);
    const webDir = path.join(repo, 'apps', 'web');
    const apiDir = path.join(repo, 'apps', 'api');
    seedPackageCheckpoint(webDir, 'PLAN');
    const apiCheckpoint = seedPackageCheckpoint(apiDir, 'IMPLEMENT');
    commitAll(repo);

    const apiBytesBefore = fs.readFileSync(apiCheckpoint, 'utf8');
    const run = await runCliInSandbox(['status', '--issue', '611', '--json'], {
      dir: repo,
      cwdSubdir: 'apps/web',
      env: envWithBin(binDir)
    });
    assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);

    const status = JSON.parse(run.stdout);
    assert.strictEqual(status.stateFilePath, path.join(webDir, '.agyloop', 'tasks', '611.json'));
    assert.strictEqual(fs.readFileSync(apiCheckpoint, 'utf8'), apiBytesBefore);
    assert.strictEqual(status.currentStage, 'PLAN');
    assert.strictEqual(status.workspacePackage, 'web');
  });

  test('CLI-WS2 plan from apps/web writes under the web plan package and leaves apps/api untouched', async () => {
    const { repo, binDir } = createCliFixture();
    seedWorkspaceRepo(repo);
    commitAll(repo);

    const run = await runCliInSandbox(
      [
        'plan',
        '--issue',
        '611',
        '--title',
        'Web smoke plan',
        '--type',
        'implementation',
        '--skip-discovery',
        '--no-sync'
      ],
      {
        dir: repo,
        cwdSubdir: 'apps/web',
        env: envWithBin(binDir)
      }
    );
    assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);

    assert.ok(fs.existsSync(path.join(repo, 'artifacts', 'plans', 'web')));
    assert.ok(fs.existsSync(path.join(repo, 'apps', 'web', '.agyloop', 'tasks', '611.json')));
    assert.strictEqual(
      fs.existsSync(path.join(repo, 'apps', 'api', '.agyloop', 'tasks', '611.json')),
      false
    );
    assert.strictEqual(fs.existsSync(path.join(repo, '.agyloop')), false);
  });
});
