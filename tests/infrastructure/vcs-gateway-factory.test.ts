/**
 * codeloop - VcsGatewayFactory Tests
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { VcsGatewayFactory, CliGitHubGateway, CliTeaGateway } = require('../../dist/infrastructure');
const { loadConfig } = require('../../dist');

let tempDir: string | null = null;

afterEach(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  tempDir = null;
});

describe('VcsGatewayFactory', () => {
  test('VcsGatewayFactory defaults to CliGitHubGateway and selects CliTeaGateway from config or env', () => {
    assert.ok(VcsGatewayFactory.create({ env: {} }) instanceof CliGitHubGateway);
    assert.ok(
      VcsGatewayFactory.create({ config: { git: { forge: 'gitea' } }, env: {} }) instanceof CliTeaGateway
    );
    assert.ok(
      VcsGatewayFactory.create({
        config: { git: { forge: 'github' } },
        env: { CODELOOP_VCS_PLATFORM: 'tea' }
      }) instanceof CliTeaGateway
    );
    assert.strictEqual(VcsGatewayFactory.create({ env: {} }).platform, 'github');
    assert.strictEqual(
      VcsGatewayFactory.create({ config: { git: { forge: 'gitea' } }, env: {} }).platform,
      'gitea'
    );
  });

  test('VcsGatewayFactory keeps both adapters on the generic port contract', () => {
    assert.strictEqual(typeof new CliTeaGateway().fetchIssue, 'function');
    assert.strictEqual(typeof new CliTeaGateway().applyLabels, 'function');
    assert.strictEqual(typeof new CliTeaGateway().commentOnIssue, 'function');
    assert.strictEqual(typeof new CliGitHubGateway().fetchIssue, 'function');
    assert.strictEqual(typeof new CliGitHubGateway().applyLabels, 'function');
    assert.strictEqual(typeof new CliGitHubGateway().commentOnIssue, 'function');
  });

  test('loadConfig supports git.forge gitea for CliTeaGateway selection', () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-vcs-factory-'));
    fs.mkdirSync(path.join(tempDir, '.codeloop'), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, '.codeloop', 'config.json'),
      JSON.stringify({ git: { forge: 'gitea' } }),
      'utf8'
    );

    const loaded = loadConfig({ workspaceDir: tempDir });
    assert.strictEqual(loaded.git.forge, 'gitea');
    const gateway = VcsGatewayFactory.create({ config: loaded, env: {} });
    assert.ok(gateway instanceof CliTeaGateway);
  });
});
