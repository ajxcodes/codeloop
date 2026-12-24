const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const {
  assessTokenBudget,
  CB_BREAKER_TOKEN_BUDGET,
  RunLifecycleUseCase
} = require('../../dist/application');
const {
  CB_ACTION_ABORT,
  CB_ACTION_PAUSE_FOR_HUMAN,
  CB_ACTION_WARN,
  CircuitBreakerTrippedError,
  DEFAULT_CB_TOKEN_BUDGET_THRESHOLD,
  GATE_CIRCUIT_BREAKER,
  STAGE_TRIAGE,
  TaskTokenLedger
} = require('../../dist/domain');

const NOW = '2026-12-24T00:00:00.000Z';

function snapshot(overrides: any = {}): any {
  const stage = overrides.currentStage ?? 'IMPLEMENT';
  return {
    version: '1.0.0',
    currentStage: stage,
    mode: 'standard',
    issue: 604,
    milestoneTitle: null,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    planPath: null,
    triagePayload: null,
    triageDisposition: null,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage, timestamp: NOW }],
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    planRevisionCount: 0,
    implementToGateLoops: 0,
    reviewDispatchCount: 0,
    ...overrides
  };
}

function makeStateRepo(initial: any) {
  const repo = {
    persisted: JSON.parse(JSON.stringify(initial)),
    saveCount: 0,
    load: async () => repo.persisted,
    save: async (value: any) => {
      repo.saveCount++;
      repo.persisted = value;
    },
    reset: async () => {},
    getStateFilePath: () => path.join(os.tmpdir(), 'token-budget-state.json')
  };
  return repo;
}

function makeConfigRepo(circuitBreakers?: any) {
  return {
    loadConfig: () => ({
      models: {
        planner: 'pro',
        implementer: 'inherit',
        gate: 'flash_lite',
        reviewer: 'flash',
        triage: 'flash'
      },
      options: {
        commitAfter: false,
        gateTimeoutSeconds: 600,
        autoApproveInYolo: false,
        enableMcpInPlanner: false
      },
      ...(circuitBreakers ? { circuitBreakers } : {})
    }),
    resolveModel: () => ({ configured: 'inherit', tier: 'inherit', apiModel: 'inherit' }),
    mapModelToTier: () => 'inherit'
  };
}

const mockPlanGenerator = {
  scaffoldPlanDirectory: () => ({}),
  generatePlan: () => ({}),
  generateSummaryLog: () => ({}),
  updateSummaryLog: () => true,
  findPlanDirectory: () => null,
  resolvePlanFile: () => null,
  readPlanDocument: () => ''
};

const mockCommandExecutor = {
  execute: async () => ({
    command: 'true',
    exitCode: 0,
    stdout: '',
    stderr: '',
    combinedOutput: '',
    durationMs: 1,
    timedOut: false
  })
};

function makeLifecycle(initial: any, circuitBreakers?: any) {
  const stateRepo = makeStateRepo(initial);
  const lifecycle = new RunLifecycleUseCase({
    stateRepo: stateRepo as any,
    configRepo: makeConfigRepo(circuitBreakers) as any,
    planGenerator: mockPlanGenerator as any,
    githubGateway: {} as any,
    commandExecutor: mockCommandExecutor as any
  });
  return { lifecycle, stateRepo };
}

function usageEntry(overrides: any = {}): any {
  return {
    stage: 'IMPLEMENT',
    provider: 'opencode',
    model: 'gemini-2.5-pro',
    tier: 'pro',
    inputTokens: 100,
    outputTokens: 50,
    cachedTokens: 0,
    estimatedCostUsd: 0.002,
    ...overrides
  };
}

describe('token budget breaker (issue #604)', () => {
  test('assessTokenBudget trips only when cumulative tokens strictly exceed the configured threshold', () => {
    const exact = assessTokenBudget(150000, { tokenBudgetThreshold: 150000 });
    assert.strictEqual(exact.exceeded, false);
    const over = assessTokenBudget(150001, { tokenBudgetThreshold: 150000 });
    assert.strictEqual(over.exceeded, true);

    const defaults = assessTokenBudget(150000);
    assert.strictEqual(defaults.threshold, DEFAULT_CB_TOKEN_BUDGET_THRESHOLD);
    assert.strictEqual(defaults.actionOnTrip, CB_ACTION_PAUSE_FOR_HUMAN);
    assert.strictEqual(defaults.exceeded, false);
    assert.strictEqual(assessTokenBudget(150001).exceeded, true);

    const ledger = new TaskTokenLedger([
      usageEntry({ inputTokens: 100, outputTokens: 50, cachedTokens: 40 })
    ]);
    assert.strictEqual(ledger.cumulativeTokens, 150, 'cachedTokens are never added to cumulative');

    const assessment = assessTokenBudget(150001, { tokenBudgetThreshold: 150000 });
    assert.ok(assessment.message.includes(CB_BREAKER_TOKEN_BUDGET), assessment.message);
    assert.ok(assessment.message.includes('150000'), assessment.message);
    assert.ok(assessment.message.includes('150001'), assessment.message);
  });

  test('RunLifecycleUseCase enforces tokenBudget actionOnTrip pause abort and warn', async () => {
    const overBudget = snapshot({ tokenLedger: [usageEntry()] });

    // abort rejects with CircuitBreakerTrippedError.
    const abort = makeLifecycle(overBudget, {
      tokenBudgetThreshold: 100,
      actionOnTrip: CB_ACTION_ABORT
    });
    await assert.rejects(
      () => abort.lifecycle.execute({ workspaceDir: os.tmpdir() }),
      (err: any) => {
        assert.ok(err instanceof CircuitBreakerTrippedError);
        assert.strictEqual(err.breaker, 'tokenBudgetThreshold');
        assert.strictEqual(err.action, CB_ACTION_ABORT);
        assert.strictEqual(err.limit, 100);
        assert.strictEqual(err.actual, 150);
        return true;
      }
    );

    // pause_for_human returns a pause and persists it.
    const pause = makeLifecycle(overBudget, {
      tokenBudgetThreshold: 100,
      actionOnTrip: CB_ACTION_PAUSE_FOR_HUMAN
    });
    const pauseResult = await pause.lifecycle.execute({ workspaceDir: os.tmpdir() });
    assert.strictEqual(pauseResult.success, false);
    assert.strictEqual(pauseResult.pausedAtGate, GATE_CIRCUIT_BREAKER);
    assert.strictEqual(pause.stateRepo.persisted.pausedAtGate, GATE_CIRCUIT_BREAKER);

    // warn returns a [WARNING] result and leaves pausedAtGate unchanged.
    const warn = makeLifecycle(overBudget, {
      tokenBudgetThreshold: 100,
      actionOnTrip: CB_ACTION_WARN
    });
    const warnResult = await warn.lifecycle.execute({ workspaceDir: os.tmpdir() });
    assert.strictEqual(warnResult.success, false);
    assert.ok(warnResult.message?.includes('[WARNING]'), warnResult.message);
    assert.strictEqual(warn.stateRepo.persisted.pausedAtGate, null);

    // Under-budget and ledger-free snapshots do not trip (stop at TRIAGE).
    for (const initial of [
      snapshot({ currentStage: STAGE_TRIAGE }),
      snapshot({
        currentStage: STAGE_TRIAGE,
        tokenLedger: [usageEntry({ inputTokens: 20, outputTokens: 10 })]
      })
    ]) {
      const under = makeLifecycle(initial, {
        tokenBudgetThreshold: 100,
        actionOnTrip: CB_ACTION_ABORT
      });
      const result = await under.lifecycle.execute({ workspaceDir: os.tmpdir() });
      assert.strictEqual(result.success, true);
      assert.notStrictEqual(result.pausedAtGate, GATE_CIRCUIT_BREAKER);
    }
  });
});
