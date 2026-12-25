const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

describe('MCP server documentation contract (issue #607)', () => {
  test('the MCP server document is the CodeDeck AgentAdapter contract', () => {
    const doc = fs.readFileSync(path.join(PROJECT_ROOT, 'docs', 'mcp-server.md'), 'utf8');

    assert.ok(doc.includes('AgentAdapter'));
    assert.ok(doc.includes('ajxcodes/projects#19'));
    assert.ok(doc.includes('AGY_SUBAGENT'));
    for (const name of ['next', 'status', 'branch-info', 'triage-list', 'gate-report', 'review', 'deviation']) assert.ok(doc.includes(name));

    for (const token of [
      'codeloop mcp',
      'stdio',
      'initialize',
      'notifications/initialized',
      'ping',
      'tools/list',
      'tools/call',
      'content[0].text',
      'isError',
      '-32700',
      '-32601',
      '-32602',
      'triage list',
      '#534',
      'transition',
      'JSON-RPC 2.0',
      'jsonrpc'
    ]) {
      assert.ok(doc.includes(token), `docs/mcp-server.md must name '${token}'`);
    }

    const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
    assert.ok(readme.includes('docs/mcp-server.md'), 'README must link docs/mcp-server.md');
    assert.ok(readme.includes('codeloop mcp'), 'README must name `codeloop mcp`');
  });
});
