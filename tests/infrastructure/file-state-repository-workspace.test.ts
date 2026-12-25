/**
 * codeloop - Package-scoped state repository isolation tests
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStateRepository } = require('../helpers/state-repo.ts');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function writePackageCheckpoint(packageDir: string, stage: string): void {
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
}

describe('FileStateRepository package state roots', () => {
  test('FSR-WS1 two package state roots keep same-issue checkpoints distinct and never cross-read', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-state-workspace-'));
    SANDBOXES.push(root);
    const repo = path.join(root, 'repo');
    const webDir = path.join(repo, 'apps', 'web');
    const apiDir = path.join(repo, 'apps', 'api');
    writePackageCheckpoint(webDir, 'PLAN');
    writePackageCheckpoint(apiDir, 'IMPLEMENT');

    const web = createStateRepository({ workspaceDir: webDir, issue: 611 });
    const api = createStateRepository({ workspaceDir: apiDir, issue: 611 });

    assert.strictEqual(web.getStateFilePath(), path.join(repo, 'apps', 'web', '.agyloop', 'tasks', '611.json'));
    assert.strictEqual(api.getStateFilePath(), path.join(repo, 'apps', 'api', '.agyloop', 'tasks', '611.json'));
    assert.strictEqual((await web.load()).currentStage, 'PLAN');
    assert.strictEqual((await api.load()).currentStage, 'IMPLEMENT');
  });
});
