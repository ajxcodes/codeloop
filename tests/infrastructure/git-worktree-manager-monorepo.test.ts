/**
 * codeloop - GitWorktreeManager monorepo/package-scoped worktree tests
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { GitWorktreeManager, ProcessCommandExecutor } = require('../../dist/infrastructure');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-wt-monorepo-'));
  SANDBOXES.push(dir);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'smoke@example.test'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'smoke'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'root\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'chore: seed'], { cwd: dir });
  return dir;
}

function managerFor(name: string, packagePath: string): any {
  return new GitWorktreeManager(new ProcessCommandExecutor(), {
    packageName: name,
    packagePath,
    worktreesDir: `.worktrees/${name}`
  });
}

describe('GitWorktreeManager package-scoped worktrees', () => {
  test('GWT-WS1 two packages hold distinct worktrees and branches for the same task id concurrently', async () => {
    const repo = makeRepo();
    const web = managerFor('web', 'apps/web');
    const api = managerFor('api', 'apps/api');

    const webDescriptor = await web.createWorktree({
      taskId: 611,
      title: 'Same title',
      baseBranch: 'main',
      workspaceDir: repo
    });
    const apiDescriptor = await api.createWorktree({
      taskId: 611,
      title: 'Same title',
      baseBranch: 'main',
      workspaceDir: repo
    });

    assert.ok(fs.existsSync(path.join(repo, '.worktrees', 'web', '611')));
    assert.ok(fs.existsSync(path.join(repo, '.worktrees', 'api', '611')));
    assert.strictEqual(webDescriptor.branch, 'task/611-web-same-title');
    assert.strictEqual(apiDescriptor.branch, 'task/611-api-same-title');
  });

  test('GWT-WS2 removing one package worktree leaves the sibling worktree and repository root intact', async () => {
    const repo = makeRepo();
    const web = managerFor('web', 'apps/web');
    const api = managerFor('api', 'apps/api');
    const webDescriptor = await web.createWorktree({
      taskId: 611,
      title: 'Same title',
      baseBranch: 'main',
      workspaceDir: repo
    });
    const apiDescriptor = await api.createWorktree({
      taskId: 611,
      title: 'Same title',
      baseBranch: 'main',
      workspaceDir: repo
    });
    const webPath = webDescriptor.worktreePath;
    const apiPath = apiDescriptor.worktreePath;

    await web.removeWorktree({
      worktreePath: webPath,
      workspaceDir: repo,
      force: true,
      prune: true
    });

    assert.strictEqual(fs.existsSync(webPath), false);
    assert.strictEqual(fs.existsSync(apiPath), true);
    assert.strictEqual(fs.existsSync(path.join(repo, 'README.md')), true);
  });

  test('GWT-WS3 package-scoped teardown refuses the root, root ancestors and package container directories', async () => {
    const repo = makeRepo();
    const web = managerFor('web', 'apps/web');
    await web.createWorktree({
      taskId: 611,
      title: 'Same title',
      baseBranch: 'main',
      workspaceDir: repo
    });

    const targets = [
      repo,
      path.dirname(repo),
      path.join(repo, '.worktrees'),
      path.join(repo, '.worktrees', 'web')
    ];
    for (const target of targets) {
      await assert.rejects(
        () =>
          web.removeWorktree({
            worktreePath: target,
            workspaceDir: repo,
            force: true,
            allowExternal: true
          }),
        /Refusing to remove/
      );
    }
    assert.strictEqual(fs.existsSync(path.join(repo, 'README.md')), true);
  });

  test('GWT-WS4 cleanOrphanedWorktrees preserves active package worktrees and deletes only orphan leaves', async () => {
    const repo = makeRepo();
    const web = managerFor('web', 'apps/web');
    const api = managerFor('api', 'apps/api');
    const webDescriptor = await web.createWorktree({
      taskId: 611,
      title: 'Web active',
      baseBranch: 'main',
      workspaceDir: repo
    });
    const apiDescriptor = await api.createWorktree({
      taskId: 612,
      title: 'Api active',
      baseBranch: 'main',
      workspaceDir: repo
    });
    const activeWeb = webDescriptor.worktreePath;
    const activeApi = apiDescriptor.worktreePath;
    const orphanWeb = path.join(repo, '.worktrees', 'web', '999');
    fs.mkdirSync(orphanWeb, { recursive: true });

    const cleaner = new GitWorktreeManager(new ProcessCommandExecutor());
    await cleaner.cleanOrphanedWorktrees({ workspaceDir: repo });

    assert.strictEqual(fs.existsSync(activeWeb), true);
    assert.strictEqual(fs.existsSync(activeApi), true);
    assert.strictEqual(fs.existsSync(orphanWeb), false);
  });
});
