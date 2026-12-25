/**
 * codeloop - InferBaseBranchUseCase package collector branch tests
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { InferBaseBranchUseCase } = require('../../dist/application');

function worktreeManagerDouble(): any {
  return {
    resolveBaseBranch: async () => 'main',
    listBranches: async () => ['main'],
    isAncestor: async () => false,
    createBranch: async () => undefined,
    pushBranch: async () => undefined
  };
}

function configRepoDouble(): any {
  return {
    loadConfig: () => ({
      models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash' },
      options: {
        commitAfter: false,
        gateTimeoutSeconds: 300,
        autoApproveInYolo: true,
        enableMcpInPlanner: true
      }
    }),
    resolveModel: () => ({ configured: 'pro', tier: 'pro', apiModel: 'gemini-2.5-pro' }),
    mapModelToTier: (input: string) => input,
    getActiveWorkspacePackage: () => ({
      name: 'web',
      path: 'apps/web',
      collectorBranch: 'phase/7-web'
    })
  };
}

describe('InferBaseBranchUseCase package collector branch', () => {
  test('IBB-WS1 InferBaseBranchUseCase reads collectorBranch from the active workspace package', async () => {
    const useCase = new InferBaseBranchUseCase(
      worktreeManagerDouble(),
      undefined,
      undefined,
      configRepoDouble()
    );

    const result = await useCase.execute({ issueNumber: 611, workspaceDir: '/repo', persist: false });

    assert.strictEqual(result.baseBranch, 'phase/7-web');
    assert.strictEqual(result.isPhaseCollector, true);
  });
});
