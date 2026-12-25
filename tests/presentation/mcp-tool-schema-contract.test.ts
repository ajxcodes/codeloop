const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { MCP_TOOL_DEFINITIONS } = require('../../dist/domain');
const {
  KNOWN_CLI_FLAGS,
  KNOWN_LONG_FLAGS,
  KNOWN_SHORT_FLAGS
} = require('../../dist/presentation/cli-flags');
const {
  MCP_UNEXPOSED_CLI_FLAGS,
  MCP_UNEXPOSED_SHORT_FLAGS,
  buildMcpSchemaSnapshot,
  buildToolInvocation,
  listMcpTools,
  validateToolArguments
} = require('../../dist/presentation/mcp');
const { parseArguments } = require('../../dist/presentation/cli');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_PATH = path.join(PROJECT_ROOT, 'tests', 'fixtures', 'mcp-tool-schemas.json');

function schemaFlagsFromTools(tools: any[]): string[] {
  const flags: string[] = [];
  for (const tool of tools) {
    const properties = tool.inputSchema.properties as Record<string, any>;
    for (const propertyName of Object.keys(properties)) {
      const property = properties[propertyName];
      const flag = property['x-cli-flag'];
      assert.strictEqual(typeof flag, 'string', `${tool.name}.${propertyName} must carry x-cli-flag`);
      assert.ok(
        KNOWN_LONG_FLAGS.includes(flag),
        `${tool.name}.${propertyName} maps to unknown CLI flag '${flag}'`
      );
      flags.push(flag);
    }
  }
  return flags;
}

function sampleValueFor(tool: any, option: any): any {
  switch (option.kind) {
    case 'boolean':
      return true;
    case 'integer':
      return 607;
    case 'string[]':
      return ['src/a.ts:1#high=not real', 'src/b.ts:2=not real'];
    case 'string':
      switch (option.property) {
        case 'workspace':
          return '/tmp/mcp-workspace';
        case 'config':
          return '/tmp/mcp-config.json';
        case 'baseBranch':
          return 'main';
        case 'reportFile':
          return 'gate-report.txt';
        case 'verdictFile':
          return 'verdict.md';
        case 'critiqueReport':
          return 'critique.json';
        case 'reviewOutput':
          return 'REVIEW_STATUS: APPROVED\nREVIEW_SUMMARY: ok';
        case 'deviationFile':
          return 'deviation.txt';
        case 'ack':
          return 'deviation-1';
        case 'reason':
          return 'operator reason';
        case 'report':
          return 'GATE_REPORT_JSON:\n{ "verdict": "PASSED" }';
        case 'deviation':
          return 'PLAN_DEVIATION:\n{ "planSection": "x" }';
        default:
          return `${tool.name}-${option.property}`;
      }
    default:
      throw new Error(`Unhandled option kind: ${option.kind}`);
  }
}

describe('MCP tool schema contract (issue #607)', () => {
  test('schemas are generated from CLI flag definitions and every known CLI flag is classified', () => {
    const tools = listMcpTools();
    const definitionsByName: Map<string, any> = new Map(
      MCP_TOOL_DEFINITIONS.map((tool: any): [string, any] => [tool.name, tool])
    );

    assert.strictEqual(tools.length, MCP_TOOL_DEFINITIONS.length);
    for (const tool of tools) {
      assert.strictEqual(tool.inputSchema.type, 'object');
      assert.strictEqual(tool.inputSchema.additionalProperties, false);
      assert.strictEqual(tool.inputSchema.required, undefined);
      const definition = definitionsByName.get(tool.name);
      assert.ok(definition, `missing domain definition for ${tool.name}`);
      const properties = tool.inputSchema.properties as Record<string, any>;
      assert.deepStrictEqual(
        Object.keys(properties).sort(),
        definition.options.map((option: any) => option.property).sort()
      );
      for (const option of definition.options) {
        const property = properties[option.property];
        assert.strictEqual(property['x-cli-flag'], option.flag);
        assert.strictEqual(property.description, option.description);
      }
    }

    const schemaFlags = [...new Set(schemaFlagsFromTools(tools))];
    const classified = [
      ...schemaFlags,
      ...MCP_UNEXPOSED_CLI_FLAGS,
      ...MCP_UNEXPOSED_SHORT_FLAGS
    ];
    assert.strictEqual(new Set(classified).size, classified.length, 'classification must be disjoint');
    assert.deepStrictEqual([...classified].sort(), [...KNOWN_CLI_FLAGS].sort());
    assert.deepStrictEqual([...MCP_UNEXPOSED_SHORT_FLAGS].sort(), [...KNOWN_SHORT_FLAGS].sort());
    assert.ok(
      schemaFlags.every((flag) => !MCP_UNEXPOSED_CLI_FLAGS.includes(flag)),
      'exposed and unexposed long flags must be disjoint'
    );

    for (const tool of tools) {
      assert.ok(!['transition', 'gates', 'gate'].includes(tool.name), `forbidden tool ${tool.name}`);
    }

    // Fail-closed argument validation mirrors additionalProperties: false.
    const statusTool = definitionsByName.get('status');
    assert.strictEqual(validateToolArguments(statusTool, null).ok, false);
    assert.strictEqual(validateToolArguments(statusTool, []).ok, false);
    assert.strictEqual(validateToolArguments(statusTool, { bogus: true }).ok, false);
    assert.strictEqual(validateToolArguments(statusTool, { issue: '607' }).ok, false);
    assert.strictEqual(validateToolArguments(statusTool, { issue: 1.5 }).ok, false);
    assert.strictEqual(validateToolArguments(statusTool, { simple: 'yes' }).ok, false);
    const reviewTool = definitionsByName.get('review');
    assert.strictEqual(validateToolArguments(reviewTool, { refute: 'not an array' }).ok, false);
    assert.strictEqual(validateToolArguments(reviewTool, { refute: ['ok', 1] }).ok, false);
    assert.strictEqual(validateToolArguments(statusTool, { issue: 607, simple: true }).ok, true);
  });

  test('the committed MCP schema fixture matches the generated catalog', () => {
    const snapshot = buildMcpSchemaSnapshot();
    assert.deepStrictEqual(snapshot, JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')));
  });

  test('next MCP tool exposes the simple option alongside status', () => {
    const nextTool = MCP_TOOL_DEFINITIONS.find((tool: any) => tool.name === 'next');
    assert.strictEqual(validateToolArguments(nextTool, { simple: true }).ok, true);
    assert.strictEqual(validateToolArguments(nextTool, { simple: 'yes' }).ok, false);
    assert.ok(
      listMcpTools().find((t: any) => t.name === 'next').inputSchema.properties.simple
    );
  });

  test('every generated sample argv parses without unknown flags', () => {
    for (const tool of MCP_TOOL_DEFINITIONS) {
      const rawArgs: Record<string, any> = {};
      for (const option of tool.options) {
        rawArgs[option.property] = sampleValueFor(tool, option);
      }
      const validation = validateToolArguments(tool, rawArgs);
      assert.strictEqual(validation.ok, true, `${tool.name}: ${JSON.stringify(validation)}`);
      const invocation = buildToolInvocation(tool, validation.args, {
        workspace: '/default/workspace',
        config: '/default/config.json'
      });
      assert.strictEqual(invocation.argv[1], '--json');
      for (const option of tool.options) {
        if (option.placement === 'stdin') {
          assert.ok(invocation.argv.includes(option.flag), `${tool.name} must pass ${option.flag}`);
          assert.strictEqual(invocation.stdinText, rawArgs[option.property]);
        }
      }
      if (tool.name === 'triage-list') {
        assert.deepStrictEqual([...tool.cliArgs], ['triage']);
        assert.strictEqual(invocation.argv[0], 'triage');
        assert.ok(!invocation.argv.includes('list'), 'triage-list must never pass list');
      }

      const parsed = parseArguments(invocation.argv);
      assert.deepStrictEqual([...parsed.unknownFlags], []);
      if (tool.name === 'triage-list') {
        assert.strictEqual(parsed.command, 'triage');
      } else {
        assert.strictEqual(parsed.command, tool.name);
      }
    }

    // Boolean false omits the flag, and default workspace/config append last.
    for (const tool of MCP_TOOL_DEFINITIONS) {
      const boolOptions = tool.options.filter((option: any) => option.kind === 'boolean');
      if (boolOptions.length > 0) {
        const falseArgs = Object.fromEntries(boolOptions.map((option: any) => [option.property, false]));
        const falseValidation = validateToolArguments(tool, falseArgs);
        assert.strictEqual(falseValidation.ok, true);
        const invoked = buildToolInvocation(tool, falseValidation.args);
        for (const option of boolOptions) {
          assert.ok(
            !invoked.argv.includes(option.flag),
            `${tool.name} must omit ${option.flag} when false`
          );
        }
      }
      const defaultsInvocation = buildToolInvocation(tool, {}, {
        workspace: '/default/workspace',
        config: '/default/config.json'
      });
      assert.ok(defaultsInvocation.argv.includes('--workspace'));
      assert.ok(defaultsInvocation.argv.includes('/default/workspace'));
      assert.ok(defaultsInvocation.argv.includes('--config'));
      assert.ok(defaultsInvocation.argv.includes('/default/config.json'));
      assert.deepStrictEqual([...parseArguments(defaultsInvocation.argv).unknownFlags], []);
    }
  });
});
