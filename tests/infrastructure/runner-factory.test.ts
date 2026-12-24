const { describe, test } = require('node:test');
const assert = require('node:assert');
const { RunnerFactory } = require('../../dist/infrastructure/runner-factory');
const { AntigravityAgentRunner } = require('../../dist/infrastructure/antigravity-agent-runner');
const { OpenCodeAgentRunner } = require('../../dist/infrastructure/opencode-agent-runner');
const { FailoverAgentRunner } = require('../../dist/infrastructure/failover-agent-runner');

const BASE_MOCK_CONFIG = {
  models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash' },
  options: { commitAfter: false, gateTimeoutSeconds: 300, autoApproveInYolo: true, enableMcpInPlanner: true }
};

describe('RunnerFactory', () => {
  test('returns AntigravityAgentRunner when runner is explicitly antigravity', () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'antigravity'
    };

    const runner = RunnerFactory.createRunner({ config, env: {} });
    assert.ok(runner instanceof AntigravityAgentRunner);
  });

  test('returns OpenCodeAgentRunner when runner is explicitly opencode', () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'opencode',
      opencode: { model: 'custom:7b' }
    };

    const runner = RunnerFactory.createRunner({ config, env: {} });
    assert.ok(runner instanceof OpenCodeAgentRunner);
    assert.strictEqual(runner.defaultModel, 'custom:7b');
  });

  test('environment variable CODELOOP_RUNNER overrides config', () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'antigravity'
    };

    const runner = RunnerFactory.createRunner({
      config,
      env: { CODELOOP_RUNNER: 'opencode', OPENCODE_MODEL: 'env-model:14b' }
    });

    assert.ok(runner instanceof OpenCodeAgentRunner);
    assert.strictEqual(runner.defaultModel, 'env-model:14b');
  });

  test('auto detection defaults safely to Antigravity if environment is ambiguous', () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'auto'
    };

    // Environment without opencode variables or binary
    const runner = RunnerFactory.createRunner({
      config,
      env: { PATH: '' }
    });

    assert.ok(runner instanceof AntigravityAgentRunner);
  });

  test('auto detection selects OpenCode when OPENCODE env var is present', () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'auto'
    };

    const runner = RunnerFactory.createRunner({
      config,
      env: { OPENCODE: '1' }
    });

    assert.ok(runner instanceof OpenCodeAgentRunner);
    assert.strictEqual(runner.defaultModel, 'ollama/ornith:9b-128k');
  });

  test('wraps the OpenCode runner in FailoverAgentRunner when a fallback is supplied', () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'opencode',
      opencode: { model: 'custom:7b' }
    };

    const fallbackCalls = [];
    const runner = RunnerFactory.createRunner({
      config,
      env: {},
      failoverRunner: {
        invokeSubagent: async () => {
          fallbackCalls.push(1);
        }
      }
    });

    assert.ok(runner instanceof FailoverAgentRunner);
    assert.ok(!(runner instanceof OpenCodeAgentRunner), 'the decorator replaces the bare runner');
  });

  test('fails the wrapped runner over to the configured fallback exactly once on quota exhaustion', async () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'opencode'
    };

    const { classifyQuotaExhaustion } = require('../../dist/domain');
    let fallbackCalls = 0;

    const runner = RunnerFactory.createRunner({
      config,
      env: {},
      commandExecutor: {
        execute: async () => ({
          command: 'opencode',
          exitCode: 1,
          stdout: '',
          stderr: 'RESOURCE_EXHAUSTED: quota exceeded',
          combinedOutput: 'RESOURCE_EXHAUSTED: quota exceeded',
          durationMs: 5,
          timedOut: false
        })
      },
      failoverRunner: {
        invokeSubagent: async () => {
          fallbackCalls++;
        }
      }
    });

    await runner.invokeSubagent({ subagentName: 'implementer', prompt: 'go' });

    assert.strictEqual(fallbackCalls, 1);
    assert.strictEqual(classifyQuotaExhaustion('RESOURCE_EXHAUSTED').status, 429);
  });

  test('leaves the runner unwrapped when no fallback is supplied', () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'opencode'
    };

    const runner = RunnerFactory.createRunner({ config, env: {} });

    assert.ok(runner instanceof OpenCodeAgentRunner);
    assert.ok(!(runner instanceof FailoverAgentRunner));
  });

  test('builds a config-driven multi-hop chain for a role and emits FAILOVER events', async () => {
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'opencode',
      routing: {
        roles: {
          implementer: {
            runner: 'opencode',
            model: 'p1',
            fallback: [{ runner: 'opencode', model: 'p2' }]
          }
        }
      }
    };

    let calls = 0;
    const seenPrompts: unknown[] = [];
    const commandExecutor = {
      execute: async (_command: string, opts: any) => {
        calls += 1;
        const args = opts.args || [];
        seenPrompts.push(args[args.length - 1]);
        if (calls === 1) {
          return {
            command: 'opencode',
            exitCode: 1,
            stdout: '',
            stderr: 'HTTP 429 Too Many Requests retry-after: 30',
            combinedOutput: 'HTTP 429 Too Many Requests retry-after: 30',
            durationMs: 1,
            timedOut: false
          };
        }
        return {
          command: 'opencode',
          exitCode: 0,
          stdout: '',
          stderr: '',
          combinedOutput: '',
          durationMs: 1,
          timedOut: false
        };
      }
    };
    const events: any[] = [];
    const eventSink = {
      appendEvent: (input: any) => {
        events.push(input);
      }
    };

    const runner = RunnerFactory.createRunner({
      config,
      env: {},
      commandExecutor,
      role: 'implementer',
      eventSink,
      stage: 'IMPLEMENT'
    });
    assert.ok(runner instanceof FailoverAgentRunner);

    await runner.invokeSubagent({ subagentName: 'implementer', prompt: 'same-task-context' });

    assert.strictEqual(calls, 2);
    assert.deepStrictEqual(seenPrompts, ['same-task-context', 'same-task-context']);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, 'FAILOVER');
    assert.strictEqual(events[0].actor, 'runner:failover');
    assert.strictEqual(events[0].stage, 'IMPLEMENT');
    assert.strictEqual(events[0].payload.from, 'opencode:p1');
    assert.strictEqual(events[0].payload.to, 'opencode:p2');
    assert.strictEqual(events[0].payload.trigger, 'quota');
  });

  test('localFirst FAILOVER hop identity matches FileConfigRepository.resolveRunnerRoute', async () => {
    const { FileConfigRepository } = require('../../dist/infrastructure/file-config-repository');
    const config = {
      ...BASE_MOCK_CONFIG,
      runner: 'antigravity',
      routing: { localFirst: true }
    };

    const expectedRoute = new FileConfigRepository().resolveRunnerRoute('planner', config);
    assert.deepStrictEqual(expectedRoute.hops, [
      { runner: 'opencode', model: 'ollama/ornith:9b-128k' },
      { runner: 'antigravity', model: 'gemini-2.5-pro' }
    ]);

    const events: any[] = [];
    const commandExecutor = {
      execute: async () => ({
        command: 'opencode',
        exitCode: 1,
        stdout: '',
        stderr: 'HTTP 429 Too Many Requests retry-after: 30',
        combinedOutput: 'HTTP 429 Too Many Requests retry-after: 30',
        durationMs: 1,
        timedOut: false
      })
    };

    const runner = RunnerFactory.createRunner({
      config,
      env: {},
      commandExecutor,
      role: 'planner',
      eventSink: { appendEvent: (input: any) => events.push(input) },
      stage: 'PLAN'
    });
    assert.ok(runner instanceof FailoverAgentRunner);

    await runner.invokeSubagent({ subagentName: 'planner', prompt: 'same-task-context' });

    const paidHop = expectedRoute.hops[1];
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].payload.from, 'opencode:ollama/ornith:9b-128k');
    assert.strictEqual(events[0].payload.to, `${paidHop.runner}:${paidHop.model}`);
    assert.strictEqual(events[0].payload.to, 'antigravity:gemini-2.5-pro');
  });
});
