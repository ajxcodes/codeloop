const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  StartPlanningUseCase,
  TransitionStageUseCase,
  GetPipelineStatusUseCase,
  ResetPipelineUseCase,
  ResolveSubagentUseCase,
  ListModelsUseCase
} = require('../../dist/application');
const {
  STAGE_INITIALIZED,
  STAGE_APPROVAL, STAGE_PLAN,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT,
  STAGE_COMPLETED,
  StateMachine,
  MODE_STANDARD,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  HALT_TYPE_MISSING_PLAN_DIR
} = require('../../dist/domain');

type StateRepository = import('../../src').StateRepository;
type StateMachineSnapshot = import('../../src').StateMachineSnapshot;
type GitHubGateway = import('../../src').GitHubGateway;
type GitHubIssueData = import('../../src').GitHubIssueData;
type ConfigRepository = import('../../src').ConfigRepository;
type CodeLoopConfig = import('../../src').CodeLoopConfig;
type PlanGeneratorPort = import('../../src').PlanGeneratorPort;
type ScaffoldParams = import('../../src').ScaffoldParams;
type ScaffoldResult = import('../../src').ScaffoldResult;
type SummaryUpdateData = import('../../src').SummaryUpdateData;
type ModelCatalogPort = import('../../src').ModelCatalogPort;
type DiscoveredModel = import('../../src').DiscoveredModel;
class StateRepositoryDouble implements StateRepository {
  public snapshot: StateMachineSnapshot | null = null;
  public saveCallCount = 0;
  public resetCallCount = 0;

  public load(): StateMachineSnapshot | null {
    return this.snapshot;
  }

  public save(snapshot: StateMachineSnapshot): void {
    this.snapshot = snapshot;
    this.saveCallCount++;
  }

  public reset(): void {
    this.snapshot = null;
    this.resetCallCount++;
  }

  public getStateFilePath(): string {
    return '/mock/path/state.json';
  }
}

class GitHubGatewayDouble implements GitHubGateway {
  public issueToReturn: GitHubIssueData | null = null;

  public getCurrentRepo(): string | null {
    return 'ajxcodes/agyloop';
  }

  public fetchIssue(issueNumber: number): GitHubIssueData | null {
    if (this.issueToReturn) return this.issueToReturn;
    return {
      repo: 'ajxcodes/agyloop',
      number: issueNumber,
      title: `Issue #${issueNumber}`,
      body: 'Mock issue description',
      labels: ['feature'],
      comments: []
    };
  }
}

class ConfigRepositoryDouble implements ConfigRepository {
  public config: CodeLoopConfig = {
    models: {
      planner: 'pro',
      implementer: 'inherit',
      gate: 'flash_lite',
      reviewer: 'flash'
    },
    options: {
      commitAfter: false,
      gateTimeoutSeconds: DEFAULT_GATE_TIMEOUT_SECONDS,
      autoApproveInYolo: true,
      enableMcpInPlanner: true
    }
  };

  public loadConfig(): CodeLoopConfig {
    return this.config;
  }

  public resolveModel(role: string) {
    return {
      role,
      configured: this.config.models[role] || 'inherit',
      tier: 'pro' as const,
      apiModel: 'gemini-2.5-pro'
    };
  }

  public mapModelToTier(inputModel: string): import('../../src').ModelTierName {
    if (inputModel.includes('pro')) return 'pro' as const;
    if (inputModel.includes('flash_lite')) return 'flash_lite' as const;
    if (inputModel.includes('flash')) return 'flash' as const;
    return 'inherit' as const;
  }
}

class PlanGeneratorDouble implements PlanGeneratorPort {
  public lastScaffoldParams: ScaffoldParams | null = null;
  public summaryUpdates: SummaryUpdateData[] = [];

  public scaffoldPlanDirectory(params: ScaffoldParams): ScaffoldResult {
    this.lastScaffoldParams = params;
    return {
      planDir: '/mock/plans/1-test',
      folderName: '1-test',
      type: 'implementation',
      planPath: '/mock/plans/1-test/[Implementation] - Test.md',
      mirrorPath: '/mock/plans/1-test/implementation_plan.md',
      summaryPath: '/mock/plans/1-test/CodeLoop Summary.md',
      directoryCreated: false,
      filesCreated: false,
      adoptedExisting: true
    };
  }

  public generatePlan() {
    return {
      planPath: '',
      mirrorPath: null,
      content: '',
      mirrorContent: null,
      created: true,
      mirrorCreated: false
    };
  }

  public generateSummaryLog() {
    return { summaryPath: '', content: '', created: true };
  }

  public updateSummaryLog(_file: string, data: SummaryUpdateData): boolean {
    this.summaryUpdates.push(data);
    return true;
  }

  public findPlanDirectory(): string | null {
    return '/mock/plans/1-test';
  }

  public resolvePlanFile(_options: import('../../src').ResolvePlanOptions): import('../../src').ResolvedPlanLocation | null {
    return {
      planDir: '/mock/plans/1-test',
      planPath: '/mock/plans/1-test/[Implementation] - Test.md',
      planFileName: '[Implementation] - Test.md',
      summaryPath: '/mock/plans/1-test/CodeLoop Summary.md'
    };
  }

  public readPlanDocument(_planPath: string): string {
    return '# Mock Plan Content';
  }
}

class MockModelCatalog implements ModelCatalogPort {
  public async fetchModels(): Promise<readonly DiscoveredModel[]> {
    return [
      {
        id: 'gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        description: 'Pro model',
        tier: 'pro'
      }
    ];
  }
}

describe('Application Layer Use Cases (with Mock Adapters)', () => {
  test('StartPlanningUseCase coordinates discovery, scaffolding, transitions to APPROVAL and saves state', async () => {
    const stateRepo = new StateRepositoryDouble();
    const github = new GitHubGatewayDouble();
    const config = new ConfigRepositoryDouble();
    const planGen = new PlanGeneratorDouble();

    const useCase = new StartPlanningUseCase(stateRepo, github, config, planGen);
    const result = await useCase.execute({
      issue: 42,
      title: 'Build Payment Gateway'
    });

    assert.strictEqual(result.stateMachine.currentStage, 'INTERVIEW');
    assert.strictEqual(result.stateMachine.issue, 42);
    assert.strictEqual(stateRepo.saveCallCount, 1);
    assert.strictEqual(stateRepo.snapshot?.currentStage, 'INTERVIEW');
    assert.strictEqual(planGen.lastScaffoldParams?.issue, 42);
    assert.strictEqual(planGen.summaryUpdates.length, 2);
  });

  test('StartPlanningUseCase resets state and transitions to APPROVAL when previous stage was COMPLETED', async () => {
    const stateRepo = new StateRepositoryDouble();
    const github = new GitHubGatewayDouble();
    const config = new ConfigRepositoryDouble();
    const planGen = new PlanGeneratorDouble();

    // Previous run was completed
    stateRepo.snapshot = {
      version: '1.0.0',
      currentStage: STAGE_COMPLETED,
      mode: 'plan',
      issue: 42,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      history: [{ stage: STAGE_COMPLETED, timestamp: new Date().toISOString() }]
    };

    const useCase = new StartPlanningUseCase(stateRepo, github, config, planGen);
    const result = await useCase.execute({
      issue: 43,
      title: 'New Task After Completed'
    });

    assert.strictEqual(result.stateMachine.currentStage, 'INTERVIEW');
    assert.strictEqual(result.stateMachine.issue, 43);
    assert.strictEqual(stateRepo.snapshot?.currentStage, 'INTERVIEW');
    assert.strictEqual(stateRepo.snapshot?.issue, 43);
  });

  test('StartPlanningUseCase resets state when initiated with a new issue ID even if previous was in another stage', async () => {
    const stateRepo = new StateRepositoryDouble();
    const github = new GitHubGatewayDouble();
    const config = new ConfigRepositoryDouble();
    const planGen = new PlanGeneratorDouble();

    // Previous run was left in IMPLEMENT for issue 10
    stateRepo.snapshot = {
      version: '1.0.0',
      currentStage: STAGE_IMPLEMENT,
      mode: 'plan',
      issue: 10,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      history: [{ stage: STAGE_IMPLEMENT, timestamp: new Date().toISOString() }]
    };

    const useCase = new StartPlanningUseCase(stateRepo, github, config, planGen);
    const result = await useCase.execute({
      issue: 20,
      title: 'Different Task'
    });

    assert.strictEqual(result.stateMachine.currentStage, 'INTERVIEW');
    assert.strictEqual(result.stateMachine.issue, 20);
    assert.strictEqual(stateRepo.snapshot?.currentStage, 'INTERVIEW');
    assert.strictEqual(stateRepo.snapshot?.issue, 20);
  });

  test('TransitionStageUseCase advances stage and persists snapshot', async () => {
    const stateRepo = new StateRepositoryDouble();
    const transitionUseCase = new TransitionStageUseCase(stateRepo);

    const sm1 = await transitionUseCase.execute({
      targetStage: 'DISCOVERY',
      mode: MODE_STANDARD
    });
    assert.strictEqual(sm1.currentStage, 'DISCOVERY');
    assert.strictEqual(stateRepo.saveCallCount, 1);

    const sm2 = await transitionUseCase.execute({
      targetStage: 'TRIAGE'
    });
    assert.strictEqual(sm2.currentStage, 'TRIAGE');
    assert.strictEqual(stateRepo.saveCallCount, 2);
  });

  test('TransitionStageUseCase blocks transition to PLAN if planDir is null', async () => {
    const stateRepo = new StateRepositoryDouble();
    const transitionUseCase = new TransitionStageUseCase(stateRepo);

    await assert.rejects(
      () => transitionUseCase.execute({ targetStage: 'PLAN' }),
      {
        name: 'PreFlightHaltError',
        message: 'Cannot transition to PLAN stage without an active plan directory. Use `codeloop plan` or `codeloop <issue>` to initialize the planning phase.',
        haltType: HALT_TYPE_MISSING_PLAN_DIR
      }
    );
  });

  test('TransitionStageUseCase marks preceding stage as COMPLETED with computed duration in CodeLoop Summary.md', async () => {
    const stateRepo = new StateRepositoryDouble();
    const planGen = new PlanGeneratorDouble();
    const transitionUseCase = new TransitionStageUseCase(
      stateRepo,
      undefined,
      undefined,
      planGen
    );

    // Initial state: DISCOVERY started 2 minutes ago
    const twoMinutesAgo = new Date(Date.now() - 134000).toISOString();
    stateRepo.snapshot = {
      version: '1.0.0',
      currentStage: 'DISCOVERY',
      mode: MODE_STANDARD,
      issue: 50,
      planDir: 'artifacts/plans/dummy-plan',
      createdAt: twoMinutesAgo,
      updatedAt: twoMinutesAgo,
      history: [
        { stage: 'INITIALIZED', timestamp: twoMinutesAgo },
        { stage: 'DISCOVERY', timestamp: twoMinutesAgo }
      ],
      totalHumanWaitMs: 0
    };

    await transitionUseCase.execute({
      targetStage: 'PLAN',
      issue: 50
    });

    // Should have updated summary log:
    // 1. Preceding stage DISCOVERY marked COMPLETED with duration formatted (e.g. 2m 14s)
    // 2. Current target stage Plan Review updated to IN PROGRESS
    const discoveryUpdate = planGen.summaryUpdates.find(u => u.stage === 'Discovery');
    assert.ok(discoveryUpdate, 'Expected Discovery update in summary');
    assert.strictEqual(discoveryUpdate!.status, 'COMPLETED');
    assert.strictEqual(discoveryUpdate!.duration, '2m 14s');

    const planReviewUpdate = planGen.summaryUpdates.find(u => u.stage === 'Plan Review');
    // Issue #525 (#490): entering PLAN is not a planner dispatch, so no
    // `Plan Review` row is written at entry. `next` writes it (with the
    // planner/model it actually dispatched) when a dispatch happens.
    assert.strictEqual(
      planReviewUpdate,
      undefined,
      'a PLAN entry must not claim a Plan Review row naming a planner'
    );
  });

  test('TransitionStageUseCase subtracts ONLY the wait this transition consumed, never the cumulative total', async () => {
    const stateRepo = new StateRepositoryDouble();
    const planGen = new PlanGeneratorDouble();
    const transitionUseCase = new TransitionStageUseCase(
      stateRepo,
      undefined,
      undefined,
      planGen
    );

    // Issue #284 (AC5): this test used to PIN THE DEFECT — it seeded a 40 s
    // CUMULATIVE bank and expected it subtracted from a 100 s window. Banked
    // wait from an earlier gate is not this stage's idle time.
    const hundredSecondsAgo = new Date(Date.now() - 100000).toISOString();
    stateRepo.snapshot = {
      version: '1.0.0',
      currentStage: 'IMPLEMENT',
      mode: MODE_STANDARD,
      issue: 50,
      createdAt: hundredSecondsAgo,
      updatedAt: hundredSecondsAgo,
      history: [
        { stage: 'APPROVAL', timestamp: hundredSecondsAgo },
        {
          stage: 'IMPLEMENT',
          timestamp: hundredSecondsAgo,
          // Issue #525 (#490): a dispatched round owns the summary row.
          metadata: {
            dispatchedRole: 'implementer',
            dispatchedModel: 'inherit',
            dispatchedAt: hundredSecondsAgo
          }
        }
      ],
      totalHumanWaitMs: 40000
    };

    await transitionUseCase.execute({
      targetStage: 'QUALITY_GATE',
      issue: 50,
      noWorktree: true
    });

    const implementUpdate = planGen.summaryUpdates.find(u => u.stage === 'Implementation');
    assert.ok(implementUpdate, 'Expected Implementation update in summary');
    assert.strictEqual(implementUpdate!.status, 'COMPLETED');
    assert.strictEqual(
      implementUpdate!.duration,
      '1m 40s',
      'the cumulative bank must NOT be subtracted from a stage window'
    );

    // ...and a wait consumed by THIS transition IS subtracted.
    const stateRepo2 = new StateRepositoryDouble();
    const planGen2 = new PlanGeneratorDouble();
    const transitionUseCase2 = new TransitionStageUseCase(stateRepo2, undefined, undefined, planGen2);
    stateRepo2.snapshot = {
      version: '1.0.0',
      currentStage: 'IMPLEMENT',
      mode: MODE_STANDARD,
      issue: 51,
      createdAt: hundredSecondsAgo,
      updatedAt: new Date().toISOString(),
      history: [
        { stage: 'APPROVAL', timestamp: hundredSecondsAgo },
        {
          stage: 'IMPLEMENT',
          timestamp: hundredSecondsAgo,
          // Issue #525 (#490): a dispatched round owns the summary row.
          metadata: {
            dispatchedRole: 'implementer',
            dispatchedModel: 'inherit',
            dispatchedAt: hundredSecondsAgo
          }
        }
      ],
      pausedAtGate: null,
      pausedAtTimestamp: new Date(Date.now() - 40000).toISOString(),
      totalHumanWaitMs: 0
    };

    await transitionUseCase2.execute({
      targetStage: 'QUALITY_GATE',
      issue: 51,
      noWorktree: true
    });

    const implementUpdate2 = planGen2.summaryUpdates.find(u => u.stage === 'Implementation');
    assert.ok(implementUpdate2, 'Expected Implementation update in summary');
    assert.strictEqual(implementUpdate2!.duration, '1m 0s');
  });

  // ---- issue #237: entering COMPLETED is bookkeeping, never a teardown -------
  describe('TransitionStageUseCase -> COMPLETED no-teardown policy', () => {
    const NOW = new Date().toISOString();
    const WORKTREE = {
      taskId: '50',
      worktreePath: '/repo/.worktrees/50',
      branch: 'task/50',
      baseBranch: 'main',
      createdAt: NOW
    };

    /**
     * `COMMIT` and `TRIAGE` are the only legal inbound edges to COMPLETED, so
     * both must leave the worktree descriptor exactly as it was on disk.
     */
    for (const sourceStage of [STAGE_COMMIT, 'TRIAGE']) {
      test(`entering COMPLETED from ${sourceStage} issues zero removeWorktree calls`, async () => {
        const stateRepo = new StateRepositoryDouble();
        let removeWorktreeCalls = 0;
        const worktreeManager: any = {
          createWorktree: async () => WORKTREE,
          removeWorktree: async () => {
            removeWorktreeCalls++;
          }
        };
        stateRepo.snapshot = {
          version: '1.0.0',
          currentStage: sourceStage,
          mode: MODE_STANDARD,
          issue: 50,
          planDir: 'artifacts/plans/50-done',
          worktree: WORKTREE,
          createdAt: NOW,
          updatedAt: NOW,
          history: [
            { stage: 'INITIALIZED', timestamp: NOW },
            { stage: sourceStage, timestamp: NOW }
          ],
          totalHumanWaitMs: 0
        } as unknown as StateMachineSnapshot;

        const transitionUseCase = new TransitionStageUseCase(
          stateRepo,
          worktreeManager,
          undefined,
          undefined
        );
        const sm = await transitionUseCase.execute({
          targetStage: STAGE_COMPLETED,
          issue: 50,
          workspaceDir: '/repo'
        });

        assert.strictEqual(sm.currentStage, STAGE_COMPLETED);
        assert.strictEqual(removeWorktreeCalls, 0, 'entering COMPLETED must never detach a worktree');
        assert.ok(sm.worktree, 'the worktree descriptor must survive the transition');
        assert.strictEqual(sm.worktree!.worktreePath, WORKTREE.worktreePath);
      });
    }

    test('COMPLETED is not reachable from IMPLEMENT, so unverified work cannot be marked complete', () => {
      const sm = StateMachine.fromSnapshot({
        version: '1.0.0',
        currentStage: STAGE_IMPLEMENT,
        mode: MODE_STANDARD,
        issue: 50,
        createdAt: NOW,
        updatedAt: NOW,
        history: [{ stage: STAGE_IMPLEMENT, timestamp: NOW }]
      } as unknown as StateMachineSnapshot);

      assert.strictEqual(sm.canTransition(STAGE_COMPLETED), false);
    });
  });

  test('GetPipelineStatusUseCase retrieves state and history from repository', async () => {
    const stateRepo = new StateRepositoryDouble();
    const getStatusUseCase = new GetPipelineStatusUseCase(stateRepo);

    const result = await getStatusUseCase.execute();
    assert.strictEqual(result.status.currentStage, STAGE_INITIALIZED);
    assert.strictEqual(result.history.length, 1);
    assert.strictEqual(result.stateFilePath, '/mock/path/state.json');
  });

  test('ResetPipelineUseCase clears state repository and returns fresh initial state', async () => {
    const stateRepo = new StateRepositoryDouble();
    stateRepo.snapshot = {
      version: '1.0.0',
      currentStage: STAGE_QUALITY_GATE,
      mode: MODE_STANDARD,
      issue: 10,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      history: []
    };

    const resetUseCase = new ResetPipelineUseCase(stateRepo);
    // Issue #250: the use case now REPORTS what it did — the state machine is
    // one field of the result, alongside the scope it addressed.
    const result = await resetUseCase.execute();

    assert.strictEqual(result.stateMachine.currentStage, STAGE_INITIALIZED);
    assert.strictEqual(result.scope, 'root');
    assert.strictEqual(result.issue, null);
    assert.strictEqual(result.removed, true);
    assert.strictEqual(stateRepo.snapshot, null);
    assert.strictEqual(stateRepo.resetCallCount, 1);
  });

  test('ResolveSubagentUseCase resolves subagent definition with safety invariants', () => {
    const configRepo = new ConfigRepositoryDouble();
    const resolveUseCase = new ResolveSubagentUseCase(configRepo);

    const def = resolveUseCase.execute({ role: 'planner' });
    assert.strictEqual(def.name, 'planner');
    assert.strictEqual(def.capabilities.enable_write_tools, true);
    assert.strictEqual(def.capabilities.enable_subagent_tools, false);
    assert.strictEqual(def.tools.includes('view_file'), true);
    assert.strictEqual(def.tools.includes('run_command'), false);
  });

  test('ListModelsUseCase fetches candidate models via ModelCatalogPort', async () => {
    const modelCatalog = new MockModelCatalog();
    const listUseCase = new ListModelsUseCase(modelCatalog);

    const models = await listUseCase.execute();
    assert.strictEqual(models.length, 1);
    assert.strictEqual(models[0].id, 'gemini-2.5-pro');
    assert.strictEqual(models[0].tier, 'pro');
  });
});
