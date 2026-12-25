/**
 * codeloop - Ether envelope contract tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');

const {
  parseEtherEnvelope,
  readDoctorData,
  readUpData,
  readPruneData,
  readRemovedResourceCounts
} = require('../../dist/domain');

test('ETH-ENV-1: parses a single-line Ether envelope and rejects malformed or multi-line output', () => {
  const validLine = JSON.stringify({
    ok: true,
    command: 'doctor',
    sandbox_id: null,
    timestamp: null,
    data: {
      edition: 'oss',
      status: 'ok',
      engine: 'docker',
      version: '27.0.1',
      socket_path: '/var/run/docker.sock',
      rootless: false,
      arch: 'x86_64',
      os: 'linux',
      warnings: []
    },
    error: null
  });

  assert.strictEqual(parseEtherEnvelope(validLine).ok, true);
  assert.strictEqual(parseEtherEnvelope(`${validLine}\n`).command, 'doctor');

  assert.throws(() => parseEtherEnvelope(''), /empty output/i);
  assert.throws(() => parseEtherEnvelope('not-json'), /not valid JSON/i);
  assert.throws(
    () => parseEtherEnvelope(`${validLine}\n${validLine}`),
    /one JSON line/i
  );

  const failure = parseEtherEnvelope(
    JSON.stringify({
      ok: false,
      command: 'up',
      sandbox_id: null,
      timestamp: null,
      data: {},
      error: { code: 'runtime', message: 'no runtime' }
    })
  );
  assert.strictEqual(failure.ok, false);
  assert.strictEqual(failure.error?.code, 'runtime');

  const doctor = readDoctorData(parseEtherEnvelope(validLine).data);
  assert.strictEqual(doctor.engine, 'docker');
  const up = readUpData({ env: { A: '1', B: '2' }, warnings: ['w'] });
  assert.deepStrictEqual(up.env, { A: '1', B: '2' });
  const prune = readPruneData({
    removed_sandboxes: ['s1'],
    removed_networks: ['n1'],
    removed_volumes: ['v1', 'v2']
  });
  assert.deepStrictEqual(prune.removed_sandboxes, ['s1']);
  assert.deepStrictEqual(readRemovedResourceCounts(prune), { removed_volumes: 2 });
});
