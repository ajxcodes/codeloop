const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileConfigRepository } = require('../../dist/infrastructure/file-config-repository');
const { ValidationError } = require('../../dist/domain');

function writeWorkspaceConfig(dir: string, config: unknown): void {
  const configDir = path.join(dir, '.codeloop');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config), 'utf8');
}

describe('FileConfigRepository routing (issue #605)', () => {
  let tempDir: string;
  let repo: any;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-routing-config-'));
    repo = new FileConfigRepository();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('loadConfig rejects unknown roles and cyclic chains and preserves routing when valid', () => {
    writeWorkspaceConfig(tempDir, {
      routing: { roles: { bogus: { runner: 'opencode', model: 'some/model' } } }
    });
    assert.throws(
      () => repo.loadConfig({ workspaceDir: tempDir }),
      (err: any) => err instanceof ValidationError && /routing\.roles\.bogus/.test(err.message)
    );

    writeWorkspaceConfig(tempDir, {
      routing: {
        roles: {
          planner: {
            runner: 'antigravity',
            model: 'pro',
            fallback: ['opencode:cloud', 'antigravity:pro']
          }
        }
      }
    });
    assert.throws(
      () => repo.loadConfig({ workspaceDir: tempDir }),
      /Cyclic or repeated runner chain/
    );

    writeWorkspaceConfig(tempDir, {
      routing: {
        roles: {
          planner: {
            runner: 'antigravity',
            model: 'pro',
            fallback: ['opencode:cloud', 'opencode:ollama/ornith:9b-128k']
          }
        }
      }
    });
    const loaded = repo.loadConfig({ workspaceDir: tempDir });
    assert.deepStrictEqual(loaded.routing.roles.planner.fallback, [
      'opencode:cloud',
      'opencode:ollama/ornith:9b-128k'
    ]);
    const route = repo.resolveRunnerRoute('planner', loaded);
    assert.deepStrictEqual(route, {
      role: 'planner',
      source: 'explicit',
      hops: [
        { runner: 'antigravity', model: 'pro' },
        { runner: 'opencode', model: 'cloud' },
        { runner: 'opencode', model: 'ollama/ornith:9b-128k' }
      ]
    });

    fs.rmSync(path.join(tempDir, '.codeloop'), { recursive: true, force: true });
    const plain = repo.loadConfig({ workspaceDir: tempDir });
    assert.strictEqual(plain.routing, undefined);
  });
});
