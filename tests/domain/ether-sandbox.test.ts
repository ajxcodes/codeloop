/**
 * codeloop - Ether sandbox value object tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');

const {
  parseEtherVersionOutput,
  compareEtherVersions,
  isEtherVersionSupported,
  isEtherProjectEligible,
  redactEtherEvidence,
  formatEtherGateGuidance
} = require('../../dist/domain');

test('ETH-EVIDENCE-1: sandbox evidence redacts secret values and never serialises full Ether JSON', () => {
  const rawEvidence = {
    provider: 'ether',
    runtime: 'docker',
    edition: 'oss',
    sandboxId: 'sandbox-abc',
    endpoint: 'http://user:super-secret@127.0.0.1:45999',
    port: 45999,
    warnings: [
      'password=super-secret',
      'url=http://admin:super-secret@127.0.0.1:45999/health'
    ],
    envBindingCount: 2,
    teardown: {
      downOk: true,
      downStatus: 'STOPPED',
      pruneOk: true,
      removedSandboxes: ['sandbox-abc'],
      removedNetworks: [],
      removedResourceCounts: {},
      errors: []
    }
  };
  const evidence = redactEtherEvidence(rawEvidence as never);
  assert.strictEqual(JSON.stringify(evidence).includes('super-secret'), false);
  assert.strictEqual(JSON.stringify(evidence).includes('"data"'), false);
  assert.strictEqual(evidence.provider, 'ether');
  assert.strictEqual(evidence.port, 45999);
});

test('ether semver helpers compare against 0.1.5 and gate guidance is dynamic', () => {
  assert.strictEqual(parseEtherVersionOutput('ether 0.1.5'), '0.1.5');
  assert.strictEqual(compareEtherVersions('0.1.5', '0.1.4'), 1);
  assert.strictEqual(compareEtherVersions('0.1.4', '0.1.5'), -1);
  assert.strictEqual(isEtherVersionSupported('0.1.5'), true);
  assert.strictEqual(isEtherVersionSupported('0.1.4'), false);
  assert.strictEqual(
    isEtherProjectEligible({ manifestFound: false, signals: ['docker-compose.yml'] }),
    true
  );
  assert.strictEqual(
    isEtherProjectEligible(
      { manifestFound: false, signals: ['docker-compose.yml'] },
      { cloudSignals: false }
    ),
    false
  );

  const guidance = formatEtherGateGuidance({ worktreeId: '608' });
  assert.ok(guidance.includes('ether --json --worktree 608 up'));
  assert.ok(guidance.includes('data.env'));
  assert.ok(guidance.includes('prune --sandbox'));
  assert.ok(!guidance.includes('4566'));
  assert.ok(!guidance.includes('localhost:'));
});
