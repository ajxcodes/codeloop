/**
 * codeloop - CliCiLogDistiller infrastructure tests (issue #578, TR-15/TR-16)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { CliCiLogDistiller } = require('../../dist/infrastructure');
const { FakeCommandExecutor } = require('../helpers/fakes/command-executor.ts');

function distillRequest(overrides: Record<string, unknown> = {}): any {
  return {
    role: 'ingester',
    model: 'gemini-3.5-flash',
    tier: 'flash',
    check: {
      id: '4242',
      checkRunId: 4242,
      runId: 777,
      name: 'unit-tests',
      url: 'https://github.com/example/repo/actions/runs/777/job/888',
      status: 'completed',
      conclusion: 'failure',
      headSha: 'sha-head-1'
    },
    log: 'Authorization: Bearer [REDACTED]\nAssertionError: expected 1 to equal 2',
    maxDigestBytes: 4096,
    cwd: '/mock/workspace',
    ...overrides
  };
}

describe('CliCiLogDistiller (issue #578)', () => {
  test('CI log distiller resolves ingester flash model and bounds digest output', async () => {
    const executor = new FakeCommandExecutor({
      handler: () => ({ exitCode: 0, stdout: 'D'.repeat(5000) })
    });
    const distiller = new CliCiLogDistiller({
      commandExecutor: executor,
      binaryPath: 'opencode',
      timeoutMs: 1234
    });
    const result = await distiller.distil(
      distillRequest({ model: 'gemini-3.5-flash', maxDigestBytes: 4096 })
    );

    assert.strictEqual(result.ok, true);
    assert.strictEqual(typeof result.digest, 'string');
    assert.ok(result.digest.length <= 4096);
    assert.strictEqual(executor.executedCommands[0], 'opencode');
    const options = executor.executedOptions[0];
    assert.ok(options && Array.isArray(options.args));
    const args = options.args as string[];
    assert.ok(args.includes('run'));
    assert.ok(args.includes('--standalone'));
    assert.ok(args.includes('--auto'));
    assert.ok(args.includes('--model'));
    assert.strictEqual(args[args.indexOf('--model') + 1], 'gemini-3.5-flash');
    assert.strictEqual(options.timeoutMs, 1234);
    assert.strictEqual(options.cwd, '/mock/workspace');
    assert.ok(args.some((arg) => arg.includes('unit-tests')));
  });

  test('CI log distiller reports failure on non-zero exit or timeout', async () => {
    const cases: Array<Record<string, unknown>> = [
      { exitCode: 1, stderr: 'distiller unavailable' },
      { exitCode: 0, timedOut: true, stdout: 'partial' },
      { exitCode: 0, stdout: '   ' }
    ];
    for (const response of cases) {
      const executor = new FakeCommandExecutor({ handler: () => response as any });
      const distiller = new CliCiLogDistiller({ commandExecutor: executor });
      const result = await distiller.distil(distillRequest());
      assert.strictEqual(result.ok, false);
      assert.strictEqual(typeof result.error, 'string');
      assert.ok(result.error.length > 0);
    }
  });
});
