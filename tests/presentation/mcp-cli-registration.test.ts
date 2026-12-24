const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  CLI_COMMANDS,
  CLI_DOCUMENTED_COMMANDS,
  COMMAND_MCP
} = require('../../dist/domain');
const { COMMAND_CAPABILITIES } = require('../../dist/presentation/cli-flags');
const { printHelp } = require('../../dist/presentation/cli');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(PROJECT_ROOT, 'bin', 'codeloop.js');

function captureHelp(): string {
  const originalLog = console.log;
  let out = '';
  try {
    console.log = (...args: unknown[]) => {
      out += `${args.map(String).join(' ')}\n`;
    };
    printHelp();
  } finally {
    console.log = originalLog;
  }
  return out;
}

function runCli(args: readonly string[], input = '') {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.AGY_SUBAGENT;
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    env,
    input,
    timeout: 20000
  });
}

describe('MCP CLI registration (issue #607)', () => {
  test('mcp is registered as a documented command with refused json and dry-run capability', () => {
    const help = captureHelp();

    assert.strictEqual(CLI_COMMANDS.MCP, 'mcp');
    assert.strictEqual(COMMAND_MCP, 'mcp');
    assert.ok(CLI_DOCUMENTED_COMMANDS.includes('mcp'));
    assert.deepStrictEqual(COMMAND_CAPABILITIES.mcp, { dryRun: 'refused', json: 'refused' });
    assert.ok(help.includes('codeloop mcp'));

    const dispatchSource = fs.readFileSync(
      path.join(PROJECT_ROOT, 'src', 'presentation', 'cli', 'dispatch.ts'),
      'utf8'
    );
    assert.match(dispatchSource, /case\s+COMMAND_MCP\s*:/);

    const refusedJson = runCli(['mcp', '--json']);
    assert.strictEqual(refusedJson.status, 1, refusedJson.stderr);
    assert.match(refusedJson.stderr, /'--json' is not supported by 'mcp'/);
    assert.strictEqual(refusedJson.stdout, '');

    const refusedDryRun = runCli(['mcp', '--dry-run']);
    assert.strictEqual(refusedDryRun.status, 1, refusedDryRun.stderr);
    assert.match(refusedDryRun.stderr, /'--dry-run' has no effect on 'mcp'/);
    assert.strictEqual(refusedDryRun.stdout, '');

    const eof = runCli(['mcp'], '');
    assert.strictEqual(eof.status, 0, eof.stderr);
    assert.strictEqual(eof.stdout, '');
  });
});
