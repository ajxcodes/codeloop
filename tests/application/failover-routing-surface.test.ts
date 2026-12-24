const { test, describe } = require('node:test');
const assert = require('node:assert');

const { ResolveSubagentUseCase } = require('../../dist/application');
const { GetNextActionUseCase } = require('../../dist/application');
const { FileConfigRepository } = require('../../dist/infrastructure/file-config-repository');
const { DEFAULT_CONFIG } = require('../../dist/infrastructure');
const { StateMachine, STAGE_IMPLEMENT, WorktreeDescriptor } = require('../../dist/domain');

import type { ConfigRepository, CodeLoopConfig, StateRepository } from '../../src/ports';
import type { StateMachineSnapshot } from '../../src/domain';

class StateRepositoryDouble implements StateRepository {
  public savedSnapshot: StateMachineSnapshot | null;

  constructor(initial: StateMachineSnapshot | null) {
    this.savedSnapshot = initial;
  }
  async load(): Promise<StateMachineSnapshot | null> {
    return this.savedSnapshot;
  }
  async save(snapshot: StateMachineSnapshot): Promise<void> {
    this.savedSnapshot = snapshot;
  }
  async reset(): Promise<void> {
    this.savedSnapshot = null;
  }
  getStateFilePath(): string {
    return '/repo/.agyloop/state.json';
  }
}

class RoutingConfigRepository implements ConfigRepository {
  private readonly config: CodeLoopConfig;
  private readonly inner: InstanceType<typeof FileConfigRepository>;

  constructor(config: CodeLoopConfig) {
    this.config = config;
    this.inner = new FileConfigRepository();
  }
  loadConfig(): CodeLoopConfig {
    return this.config;
  }
  resolveModel(role: string, config: CodeLoopConfig): any {
    return this.inner.resolveModel(role, config);
  }
  mapModelToTier(inputModel: string): any {
    return this.inner.mapModelToTier(inputModel);
  }
  resolveRunnerRoute(role: string, config: CodeLoopConfig): any {
    return this.inner.resolveRunnerRoute(role, config);
  }
}

function implementSnapshot() {
  const sm = StateMachine.createInitial({ issue: 605 });
  sm.transition('DISCOVERY');
  sm.transition('PLAN');
  sm.transition('APPROVAL');
  sm.transition('IMPLEMENT');
  sm.setWorktree(
    WorktreeDescriptor.create({
      taskId: 605,
      worktreePath: '/repo/.worktrees/605',
      branch: 'task/605',
      baseBranch: 'main',
      createdAt: new Date().toISOString()
    })
  );
  return sm.toSnapshot();
}

const ROUTED_CONFIG = {
  ...DEFAULT_CONFIG,
  routing: {
    roles: {
      implementer: {
        runner: 'antigravity',
        model: 'pro',
        fallback: ['opencode:cloud']
      }
    }
  }
};

describe('failover routing dispatch surfaces (issue #605)', () => {
  test('subagent descriptor and next invocation payload expose resolved route additively and omit it when unconfigured', async () => {
    const unconfiguredRepo = new RoutingConfigRepository(DEFAULT_CONFIG);
    const unconfiguredDescriptor = new ResolveSubagentUseCase(unconfiguredRepo).execute({
      role: 'implementer',
      customConfig: DEFAULT_CONFIG
    });
    assert.strictEqual('runnerRoute' in unconfiguredDescriptor, false);

    const unconfiguredNext = new GetNextActionUseCase(
      new StateRepositoryDouble(implementSnapshot()),
      unconfiguredRepo
    );
    const unconfiguredResult = await unconfiguredNext.execute({ workspaceDir: '/repo' });
    assert.strictEqual(unconfiguredResult.currentStage, STAGE_IMPLEMENT);
    assert.ok(unconfiguredResult.invocationPayload);
    assert.strictEqual(
      'Route' in unconfiguredResult.invocationPayload.Subagents[0],
      false
    );

    const routedRepo = new RoutingConfigRepository(ROUTED_CONFIG);
    const routedDescriptor = new ResolveSubagentUseCase(routedRepo).execute({
      role: 'implementer',
      customConfig: ROUTED_CONFIG
    });
    assert.deepStrictEqual(routedDescriptor.runnerRoute.hops, [
      { runner: 'antigravity', model: 'pro' },
      { runner: 'opencode', model: 'cloud' }
    ]);

    const routedNext = new GetNextActionUseCase(
      new StateRepositoryDouble(implementSnapshot()),
      routedRepo
    );
    const routedResult = await routedNext.execute({ workspaceDir: '/repo' });
    assert.ok(routedResult.invocationPayload);
    assert.deepStrictEqual(routedResult.invocationPayload.Subagents[0].Route, [
      { Runner: 'antigravity', Model: 'pro' },
      { Runner: 'opencode', Model: 'cloud' }
    ]);
  });
});
