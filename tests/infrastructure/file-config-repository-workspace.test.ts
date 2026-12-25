/**
 * codeloop - Workspace config schema validation and scoped config repository tests
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  FileConfigRepository,
  WorkspaceScopedConfigRepository
} = require('../../dist/infrastructure');
const { ValidationError } = require('../../dist/domain');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function sandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-config-workspace-'));
  SANDBOXES.push(dir);
  fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
  return dir;
}

function writeConfig(dir: string, config: unknown): void {
  fs.writeFileSync(
    path.join(dir, '.codeloop', 'config.json'),
    JSON.stringify(config, null, 2) + '\n',
    'utf8'
  );
}

describe('FileConfigRepository workspace section', () => {
  test('FCW-1 rejects workspace configs without defaultPackage or with duplicate or traversal entries', () => {
    const missingDefault = sandbox();
    writeConfig(missingDefault, {
      workspace: { packages: [{ name: 'web', path: 'apps/web' }] }
    });
    assert.throws(() => new FileConfigRepository().loadConfig({ cwd: missingDefault }), ValidationError);

    const duplicate = sandbox();
    writeConfig(duplicate, {
      workspace: {
        defaultPackage: 'web',
        packages: [
          { name: 'web', path: 'apps/web' },
          { name: 'web', path: 'apps/other' }
        ]
      }
    });
    assert.throws(() => new FileConfigRepository().loadConfig({ cwd: duplicate }), ValidationError);

    const traversal = sandbox();
    writeConfig(traversal, {
      workspace: {
        defaultPackage: 'web',
        packages: [{ name: 'web', path: '../outside' }]
      }
    });
    assert.throws(() => new FileConfigRepository().loadConfig({ cwd: traversal }), ValidationError);
  });

  test('FCW-2 WorkspaceScopedConfigRepository overlays package verification gates and exposes the active package', () => {
    const dir = sandbox();
    writeConfig(dir, {
      options: {
        commitAfter: false,
        gateTimeoutSeconds: 300,
        autoApproveInYolo: true,
        enableMcpInPlanner: true,
        gateCommands: ['echo root-legacy-gate']
      },
      verification: {
        gates: [{ id: 'root-gate', label: 'Root gate', command: 'echo root-gate' }]
      },
      workspace: {
        defaultPackage: 'web',
        packages: [
          {
            name: 'web',
            path: 'apps/web',
            verification: {
              gates: [
                { id: 'web-test', label: 'Web test', command: 'pnpm --filter web test' }
              ]
            }
          }
        ]
      }
    });

    const inner = new FileConfigRepository();
    const raw = inner.loadConfig({ cwd: dir });
    const pkg = raw.workspace.packages.find((candidate: { name: string }) => candidate.name === 'web');
    const scoped = new WorkspaceScopedConfigRepository({ inner, workspacePackage: pkg });
    const effective = scoped.loadConfig({ cwd: dir });

    assert.strictEqual(effective.verification.gates[0].command, 'pnpm --filter web test');
    assert.strictEqual(scoped.getActiveWorkspacePackage().name, 'web');
    assert.strictEqual(effective.options.gateCommands, undefined);
  });
});
