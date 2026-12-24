const { test, describe } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');

const { FailoverAgentRunner } = require('../../dist/infrastructure/failover-agent-runner');
const { RunnerFactory } = require('../../dist/infrastructure/runner-factory');
const { RunLifecycleUseCase, assessTokenBudget } = require('../../dist/application');
const {
  StateMachine,
  QuotaExhaustedError,
  classifyQuotaExhaustion,
  DEFAULT_CONFIG,
  GATE_CIRCUIT_BREAKER,
  STAGE_PLAN,
  MODE_PLAN,
  CB_ACTION_PAUSE_FOR_HUMAN
} = require('../../dist/domain');
const { lifecycleHaltExitCode, persistedHaltExitCode } = require('../../dist/presentation/cli');

function quotaError() {
  return new QuotaExhaustedError({
    signal: classifyQuotaExhaustion('HTTP 429 retry-after: 30'),
    runner: 'opencode',
    now: new Date('2026-12-24T00:00:00.000Z')
  });
}

describe('failover lifecycle and budget interaction (issue #605)', () => {
  test('exhausted failover chain checkpoints CIRCUIT_BREAKER and maps to exit code 2', async () => {
    const hops: string[] = [];
    const chain = new FailoverAgentRunner({
      primary: {
        invokeSubagent: async () => {
          hops.push('A');
          throw quotaError();
        }
      },
      fallbacks: [
        {
          name: 'B',
          runner: {
            invokeSubagent: async () => {
              hops.push('B');
              throw quotaError();
            }
          }
        }
      ],
      primaryName: 'A'
    });
    let terminalError: any = null;
    try {
      await chain.invokeSubagent({ subagentName: 'planner', prompt: 'same-task-context' });
    } catch (err) {
      terminalError = err;
    }
    assert.ok(terminalError instanceof QuotaExhaustedError);
    assert.deepStrictEqual(hops, ['A', 'B']);
    assert.strictEqual(terminalError.attempt, 2);

    const sandbox = path.join(os.tmpdir(), `codeloop-failover-lifecycle-${process.pid}-${Date.now()}`);
    const persisted: any[] = [];
    const stateRepo = {
      load: async () =>
        persisted[persisted.length - 1] || {
          issue: 605,
          currentStage: STAGE_PLAN,
          mode: MODE_PLAN,
          history: []
        },
      save: async (snapshot: any) => {
        persisted.push(snapshot);
      },
      reset: async () => {},
      getStateFilePath: () => path.join(sandbox, 'state.json')
    };
    const configRepo = {
      loadConfig: () => ({ ...DEFAULT_CONFIG }),
      resolveModel: () => ({ role: 'gate', tier: 'flash_lite', apiModel: 'gemini-3.5-flash-lite' }),
      mapModelToTier: () => 'flash_lite'
    };
    const planGenerator = {
      scaffoldPlanDirectory: () => ({}),
      generatePlan: () => ({}),
      generateSummaryLog: () => ({}),
      updateSummaryLog: () => true,
      findPlanDirectory: () => null,
      resolvePlanFile: () => null,
      readPlanDocument: () => ''
    };
    const buildDetector = {
      detect: () => ({ ecosystem: 'node', commands: [{ id: 'test', label: 'Test', command: 'exit 1' }] }),
      resolveCommands: () => [{ id: 'test', label: 'Test', command: 'exit 1' }]
    };
    const commandExecutor = {
      execute: async () => ({
        command: 'exit 1',
        exitCode: 1,
        stdout: '',
        stderr: 'Test failed',
        combinedOutput: 'Test failed',
        durationMs: 10,
        timedOut: false
      })
    };

    const lifecycle = new RunLifecycleUseCase({
      stateRepo,
      configRepo,
      planGenerator,
      commandExecutor,
      buildDetector,
      startPlanningUseCase: {
        execute: async () => {
          throw terminalError;
        }
      }
    });
    const result = await lifecycle.execute({
      mode: MODE_PLAN,
      issue: 605,
      workspaceDir: path.join(sandbox, 'ws')
    });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.pausedAtGate, GATE_CIRCUIT_BREAKER);
    assert.strictEqual(result.quotaExhausted, true);
    const saved = persisted[persisted.length - 1];
    assert.strictEqual(saved.pausedAtGate, GATE_CIRCUIT_BREAKER);

    const originalError = console.error;
    console.error = () => {};
    try {
      assert.strictEqual(lifecycleHaltExitCode(terminalError), 2);
      assert.strictEqual(persistedHaltExitCode(result), 2);
    } finally {
      console.error = originalError;
    }
  });

  test('token ledger budget drives failover to the next hop and leaves breaker behavior intact when no hop remains', async () => {
    const sm = StateMachine.createInitial({ issue: 605 });
    sm.recordTokenUsage({
      stage: 'PLAN',
      provider: 'opencode',
      model: 'gemini-2.5-pro',
      tier: 'pro',
      inputTokens: 150,
      outputTokens: 50,
      cachedTokens: 0,
      estimatedCostUsd: 0.01
    });
    assert.strictEqual(sm.cumulativeTokens, 200);

    const seenModels: string[] = [];
    const commandExecutor = {
      execute: async (_command: string, opts: any) => {
        const args = (opts && opts.args) || [];
        const modelIndex = args.indexOf('--model');
        seenModels.push(args[modelIndex + 1]);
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
    const baseConfig = {
      runner: 'opencode',
      opencode: { model: 'ollama/ornith:9b-128k' },
      models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash', ingester: 'flash' },
      options: { commitAfter: false, gateTimeoutSeconds: 300, autoApproveInYolo: true, enableMcpInPlanner: true },
      circuitBreakers: {
        tokenBudgetThreshold: 100,
        actionOnTrip: CB_ACTION_PAUSE_FOR_HUMAN
      }
    };
    const events: any[] = [];
    const multiHopConfig = {
      ...baseConfig,
      routing: {
        roles: {
          implementer: {
            runner: 'opencode',
            model: 'primary/model',
            fallback: [{ runner: 'opencode', model: 'backup/model' }]
          }
        }
      }
    };
    const multiHop = RunnerFactory.createRunner({
      config: multiHopConfig,
      env: {},
      commandExecutor,
      role: 'implementer',
      eventSink: { appendEvent: (input: any) => events.push(input) },
      stage: 'IMPLEMENT',
      cumulativeTokens: () => sm.cumulativeTokens
    });
    await multiHop.invokeSubagent({ subagentName: 'implementer', prompt: 'same-task-context' });
    assert.deepStrictEqual(seenModels, ['backup/model']);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, 'FAILOVER');
    assert.strictEqual(events[0].payload.trigger, 'token-budget');

    const singleHopConfig = {
      ...baseConfig,
      routing: {
        roles: {
          implementer: { runner: 'opencode', model: 'only/model' }
        }
      }
    };
    const single = RunnerFactory.createRunner({
      config: singleHopConfig,
      env: {},
      commandExecutor,
      role: 'implementer',
      eventSink: { appendEvent: (input: any) => events.push(input) },
      stage: 'IMPLEMENT',
      cumulativeTokens: () => sm.cumulativeTokens
    });
    await single.invokeSubagent({ subagentName: 'implementer', prompt: 'same-task-context' });
    assert.deepStrictEqual(seenModels, ['backup/model', 'only/model']);
    assert.strictEqual(events.length, 1);

    const assessment = assessTokenBudget(sm.cumulativeTokens, singleHopConfig.circuitBreakers);
    assert.strictEqual(assessment.exceeded, true);
    assert.strictEqual(assessment.actionOnTrip, CB_ACTION_PAUSE_FOR_HUMAN);
  });
});
