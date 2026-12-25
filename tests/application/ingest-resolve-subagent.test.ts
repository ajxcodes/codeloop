const { test, describe } = require('node:test');
const assert = require('node:assert');
const { ResolveSubagentUseCase } = require('../../dist/application');
const { FileConfigRepository, DEFAULT_CONFIG } = require('../../dist/infrastructure');
const { ToolWhitelist, INGEST_DIGEST_MARKER } = require('../../dist/domain');

function configWith(overrides: Record<string, any> = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    models: { ...DEFAULT_CONFIG.models, ...(overrides.models ?? {}) },
    options: { ...DEFAULT_CONFIG.options, ...(overrides.options ?? {}) }
  };
}

describe('ingest operator descriptors (issue #609)', () => {
  test('ingest operator descriptors enforce read-only profiles and ingester tier; ingest disables planner MCP', () => {
    const useCase = new ResolveSubagentUseCase(new FileConfigRepository());
    const defaultConfig = configWith();

    const mcp = useCase.execute({ role: 'ingest:mcp:slack', customConfig: defaultConfig });
    assert.strictEqual(mcp.name, 'ingest:mcp:slack');
    assert.strictEqual(mcp.model, 'flash');
    assert.deepStrictEqual(
      [...mcp.tools].sort(),
      [...ToolWhitelist.readOnly().toArray()].sort()
    );
    assert.deepStrictEqual(mcp.capabilities, {
      enable_write_tools: false,
      enable_subagent_tools: false,
      enable_mcp_tools: true
    });

    const customConfig = configWith({ models: { ingester: 'flash_lite' } });
    const cli = useCase.execute({ role: 'ingest:cli:sentry-logs', customConfig });
    assert.strictEqual(cli.name, 'ingest:cli:sentry-logs');
    assert.strictEqual(cli.model, 'flash_lite');
    assert.deepStrictEqual(cli.capabilities, {
      enable_write_tools: false,
      enable_subagent_tools: false,
      enable_mcp_tools: false
    });

    const mcpPrompt = useCase.buildIngestTaskPrompt({
      sourceName: 'atlassian',
      sourceType: 'mcp',
      instruction: 'Extract linked acceptance criteria',
      server: 'atlassian',
      resources: ['jira', 'confluence'],
      issueNumber: 609
    });
    assert.ok(mcpPrompt.includes('atlassian'));
    assert.ok(mcpPrompt.includes('jira'));
    assert.ok(mcpPrompt.includes('confluence'));
    assert.ok(mcpPrompt.includes(INGEST_DIGEST_MARKER));

    const cliPrompt = useCase.buildIngestTaskPrompt({
      sourceName: 'sentry-logs',
      sourceType: 'cli',
      instruction: 'Distill stack traces',
      output: 'BOUNDED_STDOUT_EXCERPT'
    });
    assert.ok(cliPrompt.includes('BOUNDED_STDOUT_EXCERPT'));
    assert.match(cliPrompt, /shell/i);
    assert.match(cliPrompt, /VCS/);

    const ingestActiveConfig = configWith({
      options: { enableMcpInPlanner: true },
      ingest: {
        enabled: true,
        sources: [{ name: 'slack', type: 'mcp', server: 'slack', prompt: 'x' }]
      }
    });
    const plannerWith = useCase.execute({ role: 'planner', customConfig: ingestActiveConfig });
    const discoveryWith = useCase.execute({ role: 'discovery', customConfig: ingestActiveConfig });
    assert.strictEqual(plannerWith.capabilities.enable_mcp_tools, false);
    assert.strictEqual(discoveryWith.capabilities.enable_mcp_tools, false);

    const plannerLegacy = useCase.execute({ role: 'planner', customConfig: defaultConfig });
    const discoveryLegacy = useCase.execute({ role: 'discovery', customConfig: defaultConfig });
    assert.strictEqual(plannerLegacy.capabilities.enable_mcp_tools, true);
    assert.strictEqual(discoveryLegacy.capabilities.enable_mcp_tools, true);

    const disabledExplicit = configWith({ options: { enableMcpInPlanner: false } });
    assert.strictEqual(
      useCase.execute({ role: 'planner', customConfig: disabledExplicit }).capabilities.enable_mcp_tools,
      false
    );
    assert.strictEqual(
      useCase.execute({ role: 'discovery', customConfig: disabledExplicit }).capabilities.enable_mcp_tools,
      false
    );
  });
});
