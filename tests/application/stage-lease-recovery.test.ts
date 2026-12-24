const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStateRepository } = require('../helpers/state-repo.ts');
const { FileStateRepository } = require('../../dist/infrastructure/file-state-repository');
const { FileEventLedger } = require('../../dist/infrastructure/file-event-ledger');
const { GetNextActionUseCase } = require('../../dist/application');
const {
  StateMachine,
  WorktreeDescriptor,
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  MODE_STANDARD,
  GATE_CIRCUIT_BREAKER
} = require('../../dist/domain');

const ISSUE = 606;
const WORKTREE = '/repo/.worktrees/606';
const NOW = '2026-12-24T00:00:00.000Z';

const PLAN_CONTENT = [
  '# [Implementation] - lease recovery',
  '',
  '## 3. Implementation Steps',
  '- [ ] **Step 1:** recover the expired lease'
].join('\n');

const CLEAN_DIFF: any = {
  hasChanges: false,
  baseRef: 'main',
  trackedChangedFiles: [],
  untrackedFiles: [],
  probeError: null,
  measurementError: null,
  rawStatus: ''
};

class TrackingRepository {
  public readonly inner: any;
  public savedSnapshot: any = null;
  public saveCallCount = 0;

  constructor(options: any) {
    this.inner = createStateRepository(options);
  }

  async load(): Promise<any> {
    return await Promise.resolve(this.inner.load());
  }

  async save(snapshot: any): Promise<void> {
    this.saveCallCount += 1;
    this.savedSnapshot = snapshot;
    await Promise.resolve(this.inner.save(snapshot));
  }

  async reset(): Promise<void> {
    await Promise.resolve(this.inner.reset());
  }

  getStateFilePath(): string {
    return this.inner.getStateFilePath();
  }
}

class ConfigRepositoryDouble {
  public config: any;

  constructor(circuitBreakers: Record<string, unknown> = {}) {
    this.config = {
      models: {
        planner: 'pro',
        implementer: 'inherit',
        gate: 'flash_lite',
        reviewer: 'flash'
      },
      options: {
        commitAfter: false,
        gateTimeoutSeconds: 300,
        autoApproveInYolo: true,
        enableMcpInPlanner: true
      },
      circuitBreakers: {
        leaseTtlSeconds: 120,
        maxLeaseAbandons: 3,
        ...circuitBreakers
      }
    };
  }

  loadConfig(): any {
    return this.config;
  }

  resolveModel(role: string): any {
    const configured = this.config.models[role] || 'inherit';
    return { role, configured, tier: 'inherit', apiModel: 'inherit' };
  }

  mapModelToTier(inputModel: string): any {
    if (inputModel.includes('pro')) return 'pro';
    if (inputModel.includes('flash_lite')) return 'flash_lite';
    if (inputModel.includes('flash')) return 'flash';
    return 'inherit';
  }
}

class PlanGeneratorDouble {
  resolvePlanFile(): any {
    return {
      planDir: '/repo/artifacts/plans/606-task',
      planPath: '/repo/artifacts/plans/606-task/implementation_plan.md',
      planFileName: 'implementation_plan.md'
    };
  }

  readPlanDocument(): string {
    return PLAN_CONTENT;
  }

  hashPlanDocument(): string {
    return 'digest-1';
  }

  findPlanDirectory(): string {
    return '/repo/artifacts/plans/606-task';
  }

  updateSummaryLog(): boolean {
    return true;
  }
}

class ProbeDouble {
  async execute(params: any = {}): Promise<any> {
    void params;
    return CLEAN_DIFF;
  }
}

function machineAtImplement() {
  const sm = StateMachine.createInitial({
    issue: ISSUE,
    mode: MODE_STANDARD,
    baseBranch: 'main'
  });
  sm.setPlanDir('/repo/artifacts/plans/606-task');
  sm.transition(STAGE_DISCOVERY);
  sm.transition(STAGE_PLAN);
  sm.transition(STAGE_APPROVAL);
  sm.transition(STAGE_IMPLEMENT);
  sm.setWorktree(
    WorktreeDescriptor.create({
      taskId: ISSUE,
      worktreePath: WORKTREE,
      branch: 'task/606-lease',
      baseBranch: 'main',
      createdAt: NOW
    })
  );
  return sm;
}

function useCaseFor(
  stateRepo: TrackingRepository,
  circuitBreakers: Record<string, unknown> = {}
): any {
  const configRepo = new ConfigRepositoryDouble(circuitBreakers);
  return new GetNextActionUseCase(
    stateRepo as any,
    configRepo as any,
    new PlanGeneratorDouble() as any,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    new ProbeDouble() as any
  );
}

function readEvents(repo: TrackingRepository): any[] {
  const ledger = new FileEventLedger({ stateFilePath: repo.getStateFilePath() });
  return ledger.readAll();
}

describe('stage lease recovery through next (issue #606)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-lease-recovery-'));
    FileStateRepository.clearWorkspaceRootCache();
  });

  afterEach(() => {
    FileStateRepository.clearWorkspaceRootCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function seededRepo(): Promise<TrackingRepository> {
    const repo = new TrackingRepository({ workspaceDir: tempDir, issue: ISSUE });
    await repo.inner.save(machineAtImplement().toSnapshot());
    repo.saveCallCount = 0;
    return repo;
  }

  test('next acquires a lease for a dispatch and reuses it until expiry', async () => {
    const repo = await seededRepo();
    const useCase = useCaseFor(repo);

    const first = await useCase.execute({ workspaceDir: '/repo', now: NOW });
    const second = await useCase.execute({
      workspaceDir: '/repo',
      now: '2026-12-24T00:00:30.000Z'
    });

    assert.strictEqual(first.lease.attempt, 1);
    assert.strictEqual(second.lease.leaseId, first.lease.leaseId);
    const events = readEvents(repo);
    assert.strictEqual(events.filter((e) => e.type === 'LEASE_ACQUIRED').length, 1);
  });

  test('expired IMPLEMENT lease is reclaimed with a fresh payload and selfCorrectionPayload', async () => {
    const repo = await seededRepo();
    const useCase = useCaseFor(repo);

    const first = await useCase.execute({ workspaceDir: '/repo', now: NOW });
    const previousLease = first.lease;
    const second = await useCase.execute({
      workspaceDir: '/repo',
      now: '2026-12-24T00:05:00.000Z'
    });

    assert.strictEqual(second.lease.attempt, 2);
    assert.notStrictEqual(second.lease.leaseId, first.lease.leaseId);
    assert.ok(second.selfCorrectionPayload.includes(previousLease.leaseId));
    assert.ok(
      second.invocationPayload.Subagents[0].Prompt.includes(second.selfCorrectionPayload)
    );
    const events = readEvents(repo);
    assert.ok(events.some((e) => e.type === 'LEASE_RECLAIMED'));
    assert.strictEqual(events.filter((e) => e.type === 'LEASE_ACQUIRED').length, 2);
  });

  test('reaching maxLeaseAbandons persists CIRCUIT_BREAKER and acquires no lease', async () => {
    const repo = await seededRepo();
    const useCase = useCaseFor(repo, { maxLeaseAbandons: 1 });

    const first = await useCase.execute({ workspaceDir: '/repo', now: NOW });
    assert.strictEqual(first.lease.attempt, 1);
    const breaker = await useCase.execute({
      workspaceDir: '/repo',
      now: '2026-12-24T00:05:00.000Z'
    });

    const stateRepo = repo;
    assert.strictEqual(breaker.actionType, 'human_gate');
    assert.strictEqual(stateRepo.savedSnapshot.pausedAtGate, GATE_CIRCUIT_BREAKER);
    assert.strictEqual(stateRepo.savedSnapshot.activeLease ?? null, null);
    assert.strictEqual(breaker.invocationPayload, undefined);
    assert.strictEqual(breaker.lease ?? null, null);
  });
});
