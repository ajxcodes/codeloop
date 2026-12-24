const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RecordTokenUsageUseCase } = require('../../dist/application');
const { FilePlanGenerator } = require('../../dist/infrastructure');
const {
  CB_ACTION_ABORT,
  CB_ACTION_PAUSE_FOR_HUMAN,
  CB_ACTION_WARN,
  CircuitBreakerTrippedError,
  GATE_CIRCUIT_BREAKER
} = require('../../dist/domain');

const NOW = '2026-12-24T00:00:00.000Z';

function snapshot(overrides: any = {}): any {
  const stage = overrides.currentStage ?? 'DISCOVERY';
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
    persisted: initial === null ? null : JSON.parse(JSON.stringify(initial)),
    saveCount: 0,
    snapshots: [] as any[],
    load: async () => repo.persisted,
    save: async (value: any) => {
      repo.saveCount++;
      repo.persisted = value;
      repo.snapshots.push(value);
    },
    reset: async () => {},
    getStateFilePath: () => path.join(os.tmpdir(), 'record-token-usage-state.json')
  };
  return repo;
}

function makeConfigRepo(circuitBreakers?: any, tierMapper?: (model: string) => string) {
  const mapCalls: string[] = [];
  return {
    mapCalls,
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
    mapModelToTier: (model: string) => {
      mapCalls.push(model);
      return tierMapper ? tierMapper(model) : 'flash_lite';
    }
  };
}

function twoEntryPayload(): any[] {
  return [
    {
      stage: 'DISCOVERY',
      provider: 'opencode',
      model: 'gemini-2.5-pro',
      tier: 'pro',
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 0,
      estimatedCostUsd: 0.01
    },
    {
      stage: 'QUALITY_GATE',
      provider: 'opencode',
      model: 'gemini-3.5-flash-lite',
      tier: 'flash_lite',
      inputTokens: 2000,
      outputTokens: 1000,
      cachedTokens: 0,
      estimatedCostUsd: 0.001
    }
  ];
}

describe('RecordTokenUsageUseCase (issue #604)', () => {
  test('RecordTokenUsageUseCase records usage persists checkpoint updates summary and reports savings', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-record-usage-'));
    try {
      const planDir = path.join(tempDir, 'artifacts', 'plans', '604-task-plan');
      fs.mkdirSync(planDir, { recursive: true });
      const realGenerator = new FilePlanGenerator();
      const summaryPath = realGenerator.generateSummaryLog({
        targetDir: planDir,
        projectName: 'test',
        issueNumber: 604
      }).summaryPath;
      const summaryCalls: any[] = [];
      const planGenerator = {
        resolveSummaryPath: (options: any) => realGenerator.resolveSummaryPath(options),
        resolvePlanFile: (options: any) => realGenerator.resolvePlanFile(options),
        updateSummaryLog: (file: string, data: any) => {
          summaryCalls.push({ file, data });
          return realGenerator.updateSummaryLog(file, data);
        }
      };

      const stateRepo = makeStateRepo(snapshot({ planDir }));
      const configRepo = makeConfigRepo();
      const useCase = new RecordTokenUsageUseCase(stateRepo as any, configRepo as any, planGenerator as any);

      const result = await useCase.execute({
        usage: twoEntryPayload(),
        issue: 604,
        workspaceDir: tempDir
      });
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.recorded, true);
      assert.strictEqual(result.persisted, true);
      assert.strictEqual(result.recordedEntries.length, 2);
      assert.strictEqual(stateRepo.persisted.tokenLedger.length, 2);
      assert.strictEqual(result.cumulativeTokens, 4500);
      assert.strictEqual(result.tokenSavings.contextIsolationSavedTokens, 1500);

      const lastCall = summaryCalls[summaryCalls.length - 1];
      assert.strictEqual(lastCall.data.tokenLedger.length, 2);
      assert.ok(lastCall.data.tokenSavings);
      const summary = fs.readFileSync(summaryPath, 'utf8');
      assert.ok(summary.includes('## Token Usage Ledger'), summary);
      assert.ok(summary.includes('DISCOVERY'), summary);
      assert.ok(summary.includes('flash_lite'), summary);
      assert.ok(summary.includes('1000'), summary);
      assert.ok(summary.includes('Context-Isolation Savings'), summary);

      // dry-run writes nothing.
      const dryRepo = makeStateRepo(snapshot({ planDir }));
      const dryCallsBefore = summaryCalls.length;
      const dryUseCase = new RecordTokenUsageUseCase(dryRepo as any, configRepo as any, planGenerator as any);
      const dryResult = await dryUseCase.execute({
        usage: twoEntryPayload(),
        issue: 604,
        dryRun: true,
        workspaceDir: tempDir
      });
      assert.strictEqual(dryResult.success, true);
      assert.strictEqual(dryResult.dryRun, true);
      assert.strictEqual(dryResult.recorded, false);
      assert.strictEqual(dryResult.persisted, false);
      assert.strictEqual(dryRepo.saveCount, 0);
      assert.strictEqual(summaryCalls.length, dryCallsBefore);

      // missing checkpoint fails without writing.
      const missingRepo = makeStateRepo(null);
      const missingUseCase = new RecordTokenUsageUseCase(missingRepo as any, configRepo as any);
      const missingResult = await missingUseCase.execute({
        usage: twoEntryPayload(),
        issue: 604,
        workspaceDir: tempDir
      });
      assert.strictEqual(missingResult.success, false);
      assert.strictEqual(missingResult.recorded, false);
      assert.strictEqual(missingRepo.saveCount, 0);
      assert.ok(missingResult.message.includes('No pipeline checkpoint'), missingResult.message);

      // omitted stage defaults to current checkpoint stage; omitted tier maps.
      const defaultRepo = makeStateRepo(snapshot({ currentStage: 'IMPLEMENT' }));
      const defaultConfig = makeConfigRepo(undefined, () => 'flash_lite');
      const defaultUseCase = new RecordTokenUsageUseCase(defaultRepo as any, defaultConfig as any);
      const defaultResult = await defaultUseCase.execute({
        usage: {
          provider: 'opencode',
          model: 'gemini-3.5-flash-lite',
          inputTokens: 10,
          outputTokens: 5
        },
        workspaceDir: tempDir
      });
      assert.strictEqual(defaultResult.recordedEntries[0].stage, 'IMPLEMENT');
      assert.strictEqual(defaultResult.recordedEntries[0].tier, 'flash_lite');
      assert.ok(defaultConfig.mapCalls.includes('gemini-3.5-flash-lite'));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('RecordTokenUsageUseCase applies configured actionOnTrip when usage crosses budget', async () => {
    const overPayload = {
      stage: 'IMPLEMENT',
      provider: 'opencode',
      model: 'gemini-2.5-pro',
      tier: 'pro',
      inputTokens: 150,
      outputTokens: 50,
      cachedTokens: 0,
      estimatedCostUsd: 0.002
    };

    // pause_for_human
    {
      const repo = makeStateRepo(snapshot({ currentStage: 'IMPLEMENT' }));
      const config = makeConfigRepo({ tokenBudgetThreshold: 100, actionOnTrip: CB_ACTION_PAUSE_FOR_HUMAN });
      const useCase = new RecordTokenUsageUseCase(repo as any, config as any);
      const result = await useCase.execute({ usage: overPayload, workspaceDir: os.tmpdir() });
      assert.strictEqual(result.tripped, true);
      assert.strictEqual(result.pausedAtGate, GATE_CIRCUIT_BREAKER);
      assert.strictEqual(repo.persisted.tokenLedger.length, 1);
      assert.strictEqual(repo.persisted.pausedAtGate, GATE_CIRCUIT_BREAKER);
    }

    // abort: persists the ledger before throwing.
    {
      const repo = makeStateRepo(snapshot({ currentStage: 'IMPLEMENT' }));
      const config = makeConfigRepo({ tokenBudgetThreshold: 100, actionOnTrip: CB_ACTION_ABORT });
      const useCase = new RecordTokenUsageUseCase(repo as any, config as any);
      await assert.rejects(
        () => useCase.execute({ usage: overPayload, workspaceDir: os.tmpdir() }),
        (err: any) => {
          assert.ok(err instanceof CircuitBreakerTrippedError);
          assert.strictEqual(err.breaker, 'tokenBudgetThreshold');
          assert.strictEqual(err.action, CB_ACTION_ABORT);
          return true;
        }
      );
      assert.strictEqual(repo.persisted.tokenLedger.length, 1);
      assert.strictEqual(repo.persisted.pausedAtGate, null);
    }

    // warn
    {
      const repo = makeStateRepo(snapshot({ currentStage: 'IMPLEMENT' }));
      const config = makeConfigRepo({ tokenBudgetThreshold: 100, actionOnTrip: CB_ACTION_WARN });
      const useCase = new RecordTokenUsageUseCase(repo as any, config as any);
      const result = await useCase.execute({ usage: overPayload, workspaceDir: os.tmpdir() });
      assert.strictEqual(result.tripped, true);
      assert.ok(typeof result.warning === 'string' && result.warning.length > 0);
      assert.strictEqual(result.pausedAtGate, null);
      assert.strictEqual(repo.persisted.tokenLedger.length, 1);
      assert.strictEqual(repo.persisted.pausedAtGate, null);
    }

    // exact-boundary cumulative does not trip any action.
    for (const actionOnTrip of [CB_ACTION_PAUSE_FOR_HUMAN, CB_ACTION_ABORT, CB_ACTION_WARN]) {
      const repo = makeStateRepo(snapshot({ currentStage: 'IMPLEMENT' }));
      const config = makeConfigRepo({ tokenBudgetThreshold: 100, actionOnTrip });
      const useCase = new RecordTokenUsageUseCase(repo as any, config as any);
      const result = await useCase.execute({
        usage: { ...overPayload, inputTokens: 60, outputTokens: 40 },
        workspaceDir: os.tmpdir()
      });
      assert.strictEqual(result.tripped, false);
      assert.strictEqual(result.pausedAtGate, null);
      assert.strictEqual(result.warning, null);
      assert.strictEqual(repo.persisted.tokenLedger.length, 1);
    }
  });
});
