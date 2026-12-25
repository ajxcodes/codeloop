const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  FileConfigRepository,
  DEFAULT_CONFIG
} = require('../../dist/infrastructure');
const { ValidationError, isIngestActive } = require('../../dist/domain');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

function withWorkspace(config: unknown, fn: (workspace: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ingest-config-'));
  try {
    if (config !== undefined) {
      fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.codeloop', 'config.json'), JSON.stringify(config));
    }
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function expectValidationError(config: unknown, fieldPart: string): void {
  withWorkspace(config, (dir) => {
    const repo = new FileConfigRepository();
    assert.throws(
      () => repo.loadConfig({ workspaceDir: dir }),
      (err: unknown) => {
        assert.ok(err instanceof ValidationError, `expected ValidationError, got ${String(err)}`);
        const validationError = err as InstanceType<typeof ValidationError>;
        assert.ok(
          validationError.field.includes(fieldPart),
          `expected field mentioning '${fieldPart}', got '${validationError.field}'`
        );
        return true;
      }
    );
  });
}

describe('ingest config validation (issue #609)', () => {
  test('loadConfig validates ingest sources and defaults ingest disabled', () => {
    assert.deepStrictEqual(DEFAULT_CONFIG.ingest, { enabled: false, sources: [] });
    const shipped = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'config.default.json'), 'utf8'));
    assert.deepStrictEqual(shipped.ingest, { enabled: false, sources: [] });

    withWorkspace(
      {
        models: { ingester: 'flash_lite' },
        ingest: {
          enabled: true,
          sources: [
            { name: 'slack', type: 'mcp', server: 'slack', prompt: 'Find {{issue}}' },
            {
              name: 'sentry-logs',
              type: 'cli',
              command: "sentry-cli issues list --query 'issue:{{issue}}' --json",
              prompt: 'Distill stack traces'
            }
          ]
        }
      },
      (dir) => {
        const loaded = new FileConfigRepository().loadConfig({ workspaceDir: dir });
        assert.strictEqual(loaded.models.ingester, 'flash_lite');
        assert.strictEqual(loaded.ingest?.enabled, true);
        assert.strictEqual(loaded.ingest?.sources?.length, 2);
        assert.strictEqual(loaded.ingest?.sources?.[1].type, 'cli');
        assert.strictEqual(isIngestActive(loaded), true);
      }
    );

    withWorkspace({}, (dir) => {
      const loaded = new FileConfigRepository().loadConfig({ workspaceDir: dir });
      assert.strictEqual(isIngestActive(loaded), false);
    });

    // Duplicate names (case-insensitive).
    expectValidationError(
      {
        ingest: {
          enabled: true,
          sources: [
            { name: 'slack', type: 'mcp', server: 'slack', prompt: 'a' },
            { name: 'SLACK', type: 'mcp', server: 'slack2', prompt: 'b' }
          ]
        }
      },
      'ingest.sources[1].name'
    );
    // Invalid name.
    expectValidationError(
      { ingest: { enabled: true, sources: [{ name: 'bad name', type: 'mcp', server: 's', prompt: 'p' }] } },
      'ingest.sources[0].name'
    );
    // Missing server.
    expectValidationError(
      { ingest: { enabled: true, sources: [{ name: 'slack', type: 'mcp', prompt: 'p' }] } },
      'ingest.sources[0].server'
    );
    // Missing prompt.
    expectValidationError(
      { ingest: { enabled: true, sources: [{ name: 'slack', type: 'mcp', server: 's' }] } },
      'ingest.sources[0].prompt'
    );
    // Missing command.
    expectValidationError(
      { ingest: { enabled: true, sources: [{ name: 'sentry', type: 'cli', prompt: 'p' }] } },
      'ingest.sources[0].command'
    );
    // Mutating CLI command.
    expectValidationError(
      {
        ingest: {
          enabled: true,
          sources: [{ name: 'sentry', type: 'cli', command: 'rm -rf x', prompt: 'p' }]
        }
      },
      'ingest.sources[0].command'
    );
  });
});
