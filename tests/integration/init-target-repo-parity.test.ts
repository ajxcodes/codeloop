const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(PROJECT_ROOT, 'bin', 'codeloop.js');

const {
  FileConfigRepository,
  DEFAULT_CONFIG
} = require('../../dist/infrastructure/file-config-repository');
const { INIT_GITIGNORE_RULES } = require('../../dist/domain');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function seedExternalRepo(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-init-parity-'));
  SANDBOXES.push(base);
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace });
  execFileSync('git', ['config', 'user.email', 'smoke@example.test'], { cwd: workspace });
  execFileSync('git', ['config', 'user.name', 'smoke'], { cwd: workspace });
  fs.writeFileSync(
    path.join(workspace, 'package.json'),
    JSON.stringify({ name: 'smoke-615', version: '1.0.0', scripts: { test: 'node --test' } }),
    'utf8'
  );
  execFileSync('git', ['add', '-A'], { cwd: workspace });
  execFileSync('git', ['commit', '-qm', 'chore: seed'], { cwd: workspace });
  return workspace;
}

describe('init target-repo parity (#615)', () => {
  test('TR-615.9: an initialized target repo resolves the same effective defaults as codeloop', () => {
    const workspace = seedExternalRepo();

    execFileSync(process.execPath, [CLI_PATH, 'init', '--yes', '--workspace', workspace], {
      cwd: workspace,
      encoding: 'utf8'
    });

    const configPath = path.join(workspace, '.codeloop', 'config.json');
    assert.ok(fs.existsSync(configPath), 'init must write .codeloop/config.json');
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(configPath, 'utf8')));

    const gitignore = fs.readFileSync(path.join(workspace, '.gitignore'), 'utf8');
    const gitignoreLines = gitignore.split(/\r?\n/).map((line: string) => line.trim());
    for (const rule of INIT_GITIGNORE_RULES) {
      assert.ok(gitignoreLines.includes(rule), `.gitignore must include state rule '${rule}'`);
    }

    const loaded = new FileConfigRepository().loadConfig({ workspaceDir: workspace });
    for (const key of ['runner', 'opencode', 'models', 'options', 'circuitBreakers', 'triage', 'ci']) {
      assert.deepStrictEqual(loaded[key], DEFAULT_CONFIG[key], key);
    }

    const configRun = spawnSync(process.execPath, [CLI_PATH, 'config', '--workspace', workspace], {
      cwd: workspace,
      encoding: 'utf8'
    });
    assert.strictEqual(configRun.status, 0, configRun.stderr);
    assert.ok(configRun.stdout.includes('Subagent Model Routing Table'), configRun.stdout);

    assert.ok(!fs.existsSync(path.join(workspace, '.agyloop')), 'init must not create .agyloop state');
    assert.ok(!fs.existsSync(path.join(workspace, 'artifacts')), 'init must not create artifacts/');
  });
});
