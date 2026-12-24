const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');

function writeConfig(dir: string, config: unknown): void {
  const configDir = path.join(dir, '.codeloop');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config), 'utf8');
}

describe('CLI config resolved routing output (issue #605)', () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-config-routing-'));
  });

  afterEach(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  test('config command prints resolved routing hops only when routing is configured', async () => {
    writeConfig(sandbox, {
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

    const explicit = await runCliInSandbox(['config', '--workspace', sandbox], {
      dir: sandbox,
      mode: 'in-process',
      home: sandbox,
      stripAnsi: true
    });
    assert.strictEqual(explicit.code, 0);
    assert.ok(explicit.stdout.includes('Resolved Runner Routing:'), explicit.stdout);
    assert.ok(
      explicit.stdout.includes(
        'antigravity:pro -> opencode:cloud -> opencode:ollama/ornith:9b-128k (explicit)'
      ),
      explicit.stdout
    );

    writeConfig(sandbox, { runner: 'antigravity', routing: { localFirst: true } });
    const localFirst = await runCliInSandbox(['config', '--workspace', sandbox], {
      dir: sandbox,
      mode: 'in-process',
      home: sandbox,
      stripAnsi: true
    });
    assert.strictEqual(localFirst.code, 0);
    assert.ok(localFirst.stdout.includes('Resolved Runner Routing:'), localFirst.stdout);
    assert.ok(localFirst.stdout.includes('localFirst   : true'), localFirst.stdout);
    assert.ok(
      localFirst.stdout.includes(
        'opencode:ollama/ornith:9b-128k -> antigravity:gemini-2.5-pro (localFirst)'
      ),
      localFirst.stdout
    );

    writeConfig(sandbox, {});
    const plain = await runCliInSandbox(['config', '--workspace', sandbox], {
      dir: sandbox,
      mode: 'in-process',
      home: sandbox,
      stripAnsi: true
    });
    assert.strictEqual(plain.code, 0);
    assert.ok(!plain.stdout.includes('Resolved Runner Routing:'));
    assert.ok(plain.stdout.includes('Subagent Model Routing Table:'));
    assert.ok(plain.stdout.includes('Pipeline Options:'));
  });
});
