/**
 * codeloop - Monorepo reference shape integration tests (portfolio / carpark)
 *
 * REF-WS1 portfolio shape drives package-scoped plan, implement and gate resolution without path overrides
 * REF-WS2 carpark shape drives package-scoped plan, implement and gate resolution without path overrides
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const {
  FileConfigRepository,
  FileBuildDetector,
  WorkspaceScopedConfigRepository,
  resolveWorkspaceScope
} = require('../../dist/infrastructure');
const { resolveGateVerification } = require('../../dist/application');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

const PLAN_CONTENT = [
  '# [Implementation] - monorepo package probe',
  '',
  '## 3. Implementation Steps',
  '',
  '- [ ] **Step 1:** no-op',
  '',
  '### Quality Gate Targets',
  '',
  '```bash',
  'node -e "process.exit(0)"',
  '```',
  '',
  '### Manual Smoke Test Protocol',
  '',
  '```bash',
  "node -e 'process.exit(0)'",
  '```',
  '',
  '### Baseline Evidence',
  '',
  '#### BL-1',
  '',
  '- **Declared:** 0',
  "- **Command:** `node -e 'console.log(0)'`",
  '- **Output:** 0',
  ''
].join('\n');

function makeRoot(prefix: string): { repo: string; binDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  SANDBOXES.push(root);
  const repo = path.join(root, 'repo');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(repo, { recursive: true });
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

function writeAt(root: string, rel: string, content: string): void {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function initGit(repo: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'smoke@example.test'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'smoke'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'chore: seed'], { cwd: repo });
}

function envWithBin(binDir: string): Record<string, string | undefined> {
  return {
    AGY_SUBAGENT: undefined,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
  };
}

function seedApprovedCheckpoint(packageDir: string, planDir: string): string {
  const stateFile = path.join(packageDir, '.agyloop', 'tasks', '611.json');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const now = '2026-12-01T00:00:00.000Z';
  fs.writeFileSync(
    stateFile,
    JSON.stringify(
      {
        version: '1.0.0',
        currentStage: 'APPROVAL',
        mode: 'implement',
        issue: 611,
        milestoneTitle: null,
        baseBranch: 'main',
        worktree: null,
        planDir,
        planPath: null,
        approvedPlanDigest: null,
        approvedPlanPath: null,
        triagePayload: null,
        triageDisposition: null,
        createdAt: now,
        updatedAt: now,
        history: [{ stage: 'APPROVAL', timestamp: now }],
        pausedAtGate: 'APPROVAL',
        pausedAtTimestamp: null,
        totalHumanWaitMs: 0
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  return stateFile;
}

function findPlanDir(repo: string, packageName: string): string {
  const base = path.join(repo, 'artifacts', 'plans', packageName);
  const entry = fs
    .readdirSync(base)
    .find((name: string) => name.startsWith('611-'));
  assert.ok(entry, `plan folder missing under ${base}`);
  return path.join(base, entry as string);
}

async function drivePackageLifecycle(options: {
  repo: string;
  binDir: string;
  packageRel: string;
  packageName: string;
  title: string;
}): Promise<void> {
  const { repo, binDir, packageRel, packageName, title } = options;
  const packageDir = path.join(repo, ...packageRel.split('/'));

  const planRun = await runCliInSandbox(
    [
      'plan',
      '--issue',
      '611',
      '--title',
      title,
      '--type',
      'implementation',
      '--skip-discovery',
      '--no-sync'
    ],
    {
      dir: repo,
      cwdSubdir: packageRel,
      env: envWithBin(binDir)
    }
  );
  assert.strictEqual(planRun.code, 0, `${planRun.stdout}\n${planRun.stderr}`);

  const planDir = findPlanDir(repo, packageName);
  fs.writeFileSync(path.join(planDir, 'implementation_plan.md'), PLAN_CONTENT, 'utf8');
  // Plan wrote an event ledger alongside the checkpoint; drop that state so the
  // freshly seeded APPROVAL checkpoint (not the plan-stage ledger snapshot) is
  // what the implement run loads.
  fs.rmSync(path.join(packageDir, '.agyloop'), { recursive: true, force: true });
  seedApprovedCheckpoint(packageDir, planDir);
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'chore: seed package approval'], { cwd: repo });

  const implementRun = await runCliInSandbox(['implement', '--issue', '611'], {
    dir: repo,
    cwdSubdir: packageRel,
    env: envWithBin(binDir)
  });
  assert.strictEqual(implementRun.code, 0, `${implementRun.stdout}\n${implementRun.stderr}`);
}

describe('Monorepo reference shapes', () => {
  test('REF-WS1 portfolio shape drives package-scoped plan, implement and gate resolution without path overrides', async () => {
    const { repo, binDir } = makeRoot('codeloop-ref-portfolio-');
    writeAt(
      repo,
      'package.json',
      JSON.stringify({
        name: 'root',
        private: true,
        workspaces: ['apps/*'],
        scripts: { build: 'pnpm --filter web build' }
      })
    );
    writeAt(repo, 'pnpm-workspace.yaml', 'packages:\n  - "apps/*"\n');
    writeAt(repo, 'pnpm-lock.yaml', '');
    writeAt(
      repo,
      'apps/web/package.json',
      JSON.stringify({ name: 'web', scripts: { typecheck: 'tsc --noEmit', test: 'jest' } })
    );
    writeAt(repo, 'apps/api/Portfolio.sln', '<Solution></Solution>');
    writeAt(repo, 'apps/api/Portfolio.csproj', '<Project></Project>');
    initGit(repo);

    const initRun = await runCliInSandbox(['init', '--yes'], {
      dir: repo,
      env: envWithBin(binDir)
    });
    assert.strictEqual(initRun.code, 0, `${initRun.stdout}\n${initRun.stderr}`);

    await drivePackageLifecycle({
      repo,
      binDir,
      packageRel: 'apps/web',
      packageName: 'web',
      title: 'Web lifecycle'
    });

    const webDir = path.join(repo, 'apps', 'web');
    assert.ok(fs.existsSync(path.join(webDir, '.agyloop', 'tasks', '611.json')));
    assert.ok(fs.existsSync(path.join(repo, '.worktrees', 'web', '611')));
    assert.ok(!fs.existsSync(path.join(repo, '.worktrees', '611')));
  });

  test('REF-WS2 carpark shape drives package-scoped plan, implement and gate resolution without path overrides', async () => {
    const { repo, binDir } = makeRoot('codeloop-ref-carpark-');
    writeAt(repo, 'docker-compose.yml', 'services: {}');
    writeAt(
      repo,
      'projects/angular/package.json',
      JSON.stringify({ name: 'angular', scripts: { build: 'ng build', test: 'ng test' } })
    );
    writeAt(repo, 'projects/dotnet/App.csproj', '<Project></Project>');
    writeAt(
      repo,
      'projects/react/package.json',
      JSON.stringify({ name: 'react', scripts: { typecheck: 'tsc', test: 'vitest run' } })
    );
    initGit(repo);

    const initRun = await runCliInSandbox(['init', '--yes'], {
      dir: repo,
      env: envWithBin(binDir)
    });
    assert.strictEqual(initRun.code, 0, `${initRun.stdout}\n${initRun.stderr}`);

    await drivePackageLifecycle({
      repo,
      binDir,
      packageRel: 'projects/dotnet',
      packageName: 'dotnet',
      title: 'Dotnet lifecycle'
    });

    assert.ok(fs.existsSync(path.join(repo, 'projects', 'dotnet', '.agyloop', 'tasks', '611.json')));
    assert.ok(fs.existsSync(path.join(repo, '.worktrees', 'dotnet', '611')));

    const dotnetDir = path.join(repo, 'projects', 'dotnet');
    const rawConfigRepo = new FileConfigRepository();
    const rawConfig = rawConfigRepo.loadConfig({ cwd: dotnetDir });
    const scope = resolveWorkspaceScope({ cwd: dotnetDir, workspaceDir: null, config: rawConfig });
    const configRepo = new WorkspaceScopedConfigRepository({
      inner: rawConfigRepo,
      workspacePackage: scope.package
    });
    const config = configRepo.loadConfig({ cwd: dotnetDir });
    const verification = await resolveGateVerification({
      projectRoot: repo,
      workspaceDir: repo,
      config,
      buildDetector: new FileBuildDetector({ packagePath: scope.packagePath })
    });
    const dotnetGateCommands = verification.commandPlan.commands.map((c: { command: string }) => c.command);
    assert.deepStrictEqual(dotnetGateCommands, ['dotnet test projects/dotnet/App.csproj']);
  });
});
