/**
 * codeloop - Workspace scope resolution infrastructure tests
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { FileConfigRepository, resolveWorkspaceScope } = require('../../dist/infrastructure');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ws-scope-'));
  SANDBOXES.push(dir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.test'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'smoke'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n', 'utf8');
  return dir;
}

function commitAll(dir: string): void {
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'chore: seed'], { cwd: dir });
}

function writeConfig(repo: string, config: unknown): void {
  fs.mkdirSync(path.join(repo, '.codeloop'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.codeloop', 'config.json'),
    JSON.stringify(config, null, 2) + '\n',
    'utf8'
  );
}

const WORKSPACE_CONFIG = {
  workspace: {
    defaultPackage: 'web',
    packages: [
      { name: 'web', path: 'apps/web' },
      { name: 'api', path: 'apps/api' }
    ]
  }
};

describe('resolveWorkspaceScope', () => {
  test('WS-SCOPE-L1 no workspace section resolves legacy state root, plans package and worktree dir unchanged', () => {
    const repo = makeRepo();
    writeConfig(repo, { git: { baseBranch: 'main' } });
    commitAll(repo);

    const config = new FileConfigRepository().loadConfig({ cwd: repo });
    const scope = resolveWorkspaceScope({ cwd: repo, workspaceDir: null, config });

    assert.strictEqual(scope.mode, 'single');
    assert.strictEqual(scope.stateRoot, repo);
    assert.strictEqual(scope.plansPackage, null);
    assert.strictEqual(scope.worktreesDir, '.worktrees');
  });

  test('WS-SCOPE-P1 resolves package state root, plans package and worktrees dir from the package directory', () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'apps', 'api'), { recursive: true });
    writeConfig(repo, WORKSPACE_CONFIG);
    commitAll(repo);

    const webDir = path.join(repo, 'apps', 'web');
    const config = new FileConfigRepository().loadConfig({ cwd: webDir });
    const scope = resolveWorkspaceScope({ cwd: webDir, workspaceDir: null, config });

    assert.strictEqual(scope.mode, 'package');
    assert.strictEqual(scope.stateRoot, path.join(repo, 'apps', 'web'));
    assert.strictEqual(scope.plansPackage, 'web');
    assert.strictEqual(scope.worktreesDir, '.worktrees/web');
  });

  test('WS-SCOPE-P2 package selection prefers invocation path, then linked worktree package, then defaultPackage', () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'apps', 'api'), { recursive: true });
    writeConfig(repo, WORKSPACE_CONFIG);
    commitAll(repo);

    const apiDir = path.join(repo, 'apps', 'api');
    const apiConfig = new FileConfigRepository().loadConfig({ cwd: apiDir });
    const apiScope = resolveWorkspaceScope({ cwd: apiDir, workspaceDir: null, config: apiConfig });
    assert.strictEqual(apiScope.packageName, 'api');

    const rootConfig = new FileConfigRepository().loadConfig({ cwd: repo });
    const rootScope = resolveWorkspaceScope({ cwd: repo, workspaceDir: null, config: rootConfig });
    assert.strictEqual(rootScope.packageName, 'web');

    const linked = path.join(repo, '.worktrees', 'api', '611');
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'task/611-api', linked, 'main'], {
      cwd: repo
    });
    const linkedConfig = new FileConfigRepository().loadConfig({ cwd: linked });
    const linkedScope = resolveWorkspaceScope({ cwd: linked, workspaceDir: null, config: linkedConfig });
    assert.strictEqual(linkedScope.packageName, 'api');
  });
});
