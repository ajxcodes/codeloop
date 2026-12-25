const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  parseReadOnlyIngestCommand,
  isIngestActive,
  resolveEffectiveMcpInPlanner,
  ingestDigestFileName,
  parseIngestRole,
  ingestSourceRoleName,
  substituteIngestPrompt,
  reconcileIngestSourceRecords,
  hydrateIngestSourceRecords,
  summariseIngestSources
} = require('../../dist/domain');

const activeConfig = {
  ingest: {
    enabled: true,
    sources: [{ name: 'slack', type: 'mcp', server: 'slack', prompt: 'Find {{issue}}' }]
  }
};

describe('ingest domain helpers (issue #609)', () => {
  test('read-only CLI parser rejects shell metacharacters and mutation commands while accepting configured read-only queries', () => {
    const parsed = parseReadOnlyIngestCommand(
      "sentry-cli issues list --query 'issue:609' --json"
    );
    assert.strictEqual(parsed.ok, true);
    if (!parsed.ok) return;
    assert.strictEqual(parsed.argv[0], 'sentry-cli');
    assert.ok(parsed.argv.includes('issue:609'), 'quoted query must stay one argv entry');
    assert.strictEqual(parsed.argv[parsed.argv.length - 1], '--json');

    for (const command of [
      'sentry-cli issues list; rm -rf x',
      'cat a && cat b',
      'cat a | grep b',
      'cat a > b',
      'echo $(whoami)',
      'echo `id`',
      'rm -rf x',
      'git push',
      'gh pr create',
      'gh issue close 1',
      'kubectl delete pod x'
    ]) {
      const refused = parseReadOnlyIngestCommand(command);
      assert.strictEqual(refused.ok, false, `${command} must be rejected`);
    }

    assert.strictEqual(isIngestActive(undefined), false);
    assert.strictEqual(isIngestActive({ ingest: { enabled: false, sources: [] } }), false);
    assert.strictEqual(isIngestActive({ ingest: { enabled: true, sources: [] } }), false);
    assert.strictEqual(isIngestActive(activeConfig), true);
    assert.strictEqual(isIngestActive(activeConfig, { noIngest: true }), false);

    assert.strictEqual(
      ingestDigestFileName('sentry-logs', 'My: Title/609'),
      '[Ingest - sentry-logs] - My- Title-609.md'
    );
    assert.ok(!ingestDigestFileName('slack', 'a/b\\c').slice(9).includes('/'));
    assert.ok(!ingestDigestFileName('slack', 'a/b\\c').includes('\\'));

    const mcp = parseIngestRole('ingest:mcp:slack');
    assert.deepStrictEqual(mcp, { type: 'mcp', name: 'slack' });
    const cli = parseIngestRole('ingest:cli:sentry-logs');
    assert.deepStrictEqual(cli, { type: 'cli', name: 'sentry-logs' });
    assert.strictEqual(ingestSourceRoleName({ name: 'slack', type: 'mcp' }), 'ingest:mcp:slack');
    for (const bad of ['ingest:mcp:', 'ingest:http:x', 'planner', 'ingest:mcp:bad name', '']) {
      assert.strictEqual(parseIngestRole(bad), null, `${bad} must not parse as an ingest role`);
    }
  });

  test('prompt substitution, reconciliation and hydration helpers are deterministic and lenient', () => {
    assert.strictEqual(
      substituteIngestPrompt('Find {{issue}} in {{repo}} for {{title}}', {
        issue: 609,
        repo: 'ajxcodes/codeloop',
        title: 'Ingest'
      }),
      'Find 609 in ajxcodes/codeloop for Ingest'
    );
    assert.strictEqual(substituteIngestPrompt('Find {{issue}}', {}), 'Find unknown');

    const configured = [
      { name: 'slack', type: 'mcp', server: 'slack', prompt: 'x' },
      { name: 'sentry', type: 'cli', command: 'cat a.json', prompt: 'y' }
    ];
    const existing = [
      {
        name: 'slack',
        type: 'mcp',
        status: 'COMPLETED',
        digestPath: '/tmp/slack.md',
        error: null,
        updatedAt: '2026-12-25T00:00:00.000Z'
      }
    ];
    const reconciled = reconcileIngestSourceRecords(configured, existing, '2026-12-25T01:00:00.000Z');
    assert.strictEqual(reconciled.length, 2);
    assert.strictEqual(reconciled[0].status, 'COMPLETED');
    assert.strictEqual(reconciled[1].name, 'sentry');
    assert.strictEqual(reconciled[1].status, 'PENDING');
    assert.strictEqual(
      summariseIngestSources(reconciled),
      'slack=COMPLETED, sentry=PENDING'
    );

    const hydrated = hydrateIngestSourceRecords([
      existing[0],
      null,
      { name: 'bad name', type: 'cli', status: 'PENDING' },
      { name: 'other', type: 'http', status: 'PENDING' }
    ]);
    assert.strictEqual(hydrated.length, 1);

    assert.strictEqual(
      resolveEffectiveMcpInPlanner({ options: { enableMcpInPlanner: true }, ingest: activeConfig.ingest }),
      false
    );
    assert.strictEqual(resolveEffectiveMcpInPlanner({ options: { enableMcpInPlanner: true } }), true);
    assert.strictEqual(
      resolveEffectiveMcpInPlanner({ options: { enableMcpInPlanner: false } }),
      false
    );
  });
});
