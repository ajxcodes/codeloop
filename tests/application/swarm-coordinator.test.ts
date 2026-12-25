const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { SwarmCoordinatorUseCase } = require('../../dist/application');
const { FileSwarmArtifactsFactory } = require('../../dist/infrastructure');

const T0 = '2026-12-25T00:00:00.000Z';

function makeConfigRepo(execution: Record<string, unknown> = {}, cb: Record<string, unknown> = {}) {
  const config = {
    git: { baseBranch: 'main', remote: 'origin' },
    phase: {
      execution: {
        mode: 'swarm',
        maxConcurrentIssues: 2,
        maxConcurrentSubagents: 2,
        tokenBudget: 100000,
        onBudgetExhausted: 'stop_new_dispatches',
        leaseTtlSeconds: 60,
        heartbeatSeconds: 30,
        eventsFile: '.codeloop/swarm.events.jsonl',
        checkpointRoot: '.codeloop/swarm',
        waves: [],
        serialGroups: [],
        ...execution
      }
    },
    circuitBreakers: {
      maxConcurrentSubagents: 4,
      tokenBudgetThreshold: 150000,
      leaseTtlSeconds: 60,
      maxLeaseAbandons: 3,
      ...cb
    }
  };
  return {
    loadConfig: () => config,
    resolveModel: () => ({ configured: 'inherit', tier: 'inherit', apiModel: 'inherit' }),
    mapModelToTier: () => 'inherit'
  };
}

function makeGithub(issues: any[]) {
  return {
    getCurrentRepo: () => 'example/swarm',
    listMilestoneSummaries: () => [{ number: 7, title: 'Swarm' }],
    listMilestones: () => ['Swarm'],
    listMilestoneIssues: () => issues,
    fetchIssueStrict: (issueNumber: number) => {
      const found = issues.find((issue) => issue.number === issueNumber);
      if (!found) throw new Error(`missing #${issueNumber}`);
      return found;
    }
  };
}

function makeIssue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    repo: 'example/swarm',
    number,
    title: `Issue ${number}`,
    body: '',
    state: 'OPEN',
    labels: [],
    comments: [],
    milestone: { title: 'Swarm' },
    ...overrides
  };
}

function makeSnapshot(issue: number, stage = 'PLAN', tokenLedger?: any[]) {
  return {
    version: '1.0.0',
    currentStage: stage,
    mode: 'standard',
    issue,
    baseBranch: 'main',
    worktree: null,
    planDir: null,
    createdAt: T0,
    updatedAt: T0,
    history: [{ stage, timestamp: T0 }],
    ...(tokenLedger ? { tokenLedger } : {})
  };
}

function makeStateRepo(workspaceDir: string, initial: Record<string, any> = {}) {
  const snapshots = new Map<string, any>(Object.entries(initial));
  const scoped = (issue: number) => ({
    load: () => snapshots.get(String(issue)) ?? null,
    save: (snapshot: any) => {
      snapshots.set(String(issue), snapshot);
    },
    reset: () => {
      snapshots.delete(String(issue));
    },
    getStateFilePath: () => path.join(workspaceDir, '.agyloop', 'tasks', `${issue}.json`)
  });
  return {
    load: () => snapshots.get('root') ?? null,
    save: (snapshot: any) => snapshots.set('root', snapshot),
    reset: () => snapshots.delete('root'),
    getStateFilePath: () => path.join(workspaceDir, '.agyloop', 'state.json'),
    forIssue: (issue: number | string) => scoped(Number(issue)),
    snapshots
  };
}

function makeLauncher(workspaceDir: string, options: { delayMs?: number; failIssues?: number[] } = {}) {
  const calls: any[] = [];
  let active = 0;
  let maxActive = 0;
  return {
    calls,
    get maxActive() {
      return maxActive;
    },
    launch: async (request: any) => {
      calls.push(request);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (options.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        if (options.failIssues && options.failIssues.includes(request.issue)) {
          throw new Error(`launch failed for #${request.issue}`);
        }
        return {
          issue: request.issue,
          workerId: `worker-${request.issue}-${request.attempt}`,
          worktreePath: path.join(workspaceDir, '.worktrees', String(request.issue)),
          taskCheckpointPath: request.taskCheckpointPath,
          workerCheckpointPath: request.workerCheckpointPath,
          directive: null
        };
      } finally {
        active -= 1;
      }
    }
  };
}

function treeHash(root: string): string {
  if (!fs.existsSync(root)) return 'absent';
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a: any, b: any) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.git') walk(full);
      } else {
        const rel = path.relative(root, full);
        lines.push(`${rel} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(root);
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

function readEvents(workspaceDir: string): any[] {
  const file = path.join(workspaceDir, '.codeloop', 'swarm.events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line: string) => JSON.parse(line));
}

function setup(options: {
  execution?: Record<string, unknown>;
  cb?: Record<string, unknown>;
  issues?: any[];
  snapshots?: Record<string, any>;
  delayMs?: number;
  failIssues?: number[];
  now?: string;
} = {}) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-swarm-coord-'));
  const issues = options.issues ?? [makeIssue(612), makeIssue(613)];
  const launcher = makeLauncher(workspaceDir, {
    delayMs: options.delayMs ?? 15,
    failIssues: options.failIssues
  });
  const stateRepo = makeStateRepo(workspaceDir, options.snapshots ?? {});
  let clock = new Date(options.now ?? T0);
  const deps: any = {
    configRepo: makeConfigRepo(options.execution, options.cb),
    githubGateway: makeGithub(issues),
    stateRepo,
    workerLauncher: launcher,
    artifactsFactory: new FileSwarmArtifactsFactory(),
    now: () => clock
  };
  return {
    workspaceDir,
    issues,
    launcher,
    stateRepo,
    deps,
    setNow: (value: string) => {
      clock = new Date(value);
    },
    cleanup: () => fs.rmSync(workspaceDir, { recursive: true, force: true })
  };
}

describe('swarm coordinator (issue #612)', () => {
  test('SW3: swarm coordinator dispatches N issues concurrently with distinct worktrees and checkpoints', async () => {
    const ctx = setup();
    try {
      const result = await new SwarmCoordinatorUseCase(ctx.deps).execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(result.dispatched.length, 2);
      assert.notStrictEqual(result.dispatched[0].worktreePath, result.dispatched[1].worktreePath);
      assert.notStrictEqual(
        result.dispatched[0].workerCheckpointPath,
        result.dispatched[1].workerCheckpointPath
      );
      assert.notStrictEqual(
        result.dispatched[0].taskCheckpointPath,
        result.dispatched[1].taskCheckpointPath
      );
      assert.notStrictEqual(result.dispatched[0].leaseId, result.dispatched[1].leaseId);
      assert.strictEqual(ctx.launcher.maxActive, 2, 'launches must run concurrently');
      for (const entry of result.dispatched) {
        assert.ok(fs.existsSync(entry.workerCheckpointPath), entry.workerCheckpointPath);
        assert.strictEqual(entry.attempt, 1);
      }
      assert.ok(fs.existsSync(result.checkpointPath), result.checkpointPath);
      const events = readEvents(ctx.workspaceDir);
      assert.strictEqual(events.filter((event) => event.type === 'SWARM_ISSUE_DISPATCHED').length, 2);
      assert.ok(events.some((event) => event.type === 'SWARM_RUN_STARTED'));
      assert.ok(events.some((event) => event.type === 'SWARM_LEASE_ACQUIRED'));
    } finally {
      ctx.cleanup();
    }
  });

  test('serialGroups mutual exclusion limits concurrent dispatch', async () => {
    const ctx = setup({ execution: { serialGroups: [[612, 613]] } });
    try {
      const result = await new SwarmCoordinatorUseCase(ctx.deps).execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(result.dispatched.length, 1);
      assert.strictEqual(result.dispatched[0].issue, 612);
    } finally {
      ctx.cleanup();
    }
  });

  test('SW4: fleet budget exhaustion halts new dispatches and records exactly one FLEET_BUDGET_EXCEEDED event', async () => {
    const ctx = setup({
      execution: { tokenBudget: 100 },
      snapshots: {
        '612': makeSnapshot(612, 'PLAN', [
          {
            stage: 'PLAN',
            provider: 'opencode',
            model: 'gemini-2.5-pro',
            tier: 'pro',
            inputTokens: 80,
            outputTokens: 40,
            cachedTokens: 0,
            estimatedCostUsd: 0.001
          }
        ])
      }
    });
    try {
      const useCase = new SwarmCoordinatorUseCase(ctx.deps);
      const result = await useCase.execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(result.dispatched.length, 0);
      assert.strictEqual(result.budget.exceeded, true);
      assert.strictEqual(result.budget.spentTokens, 120);
      assert.strictEqual(ctx.launcher.calls.length, 0);

      let events = readEvents(ctx.workspaceDir);
      assert.strictEqual(events.filter((event) => event.type === 'FLEET_BUDGET_EXCEEDED').length, 1);

      const second = await useCase.execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(second.dispatched.length, 0);
      events = readEvents(ctx.workspaceDir);
      assert.strictEqual(events.filter((event) => event.type === 'FLEET_BUDGET_EXCEEDED').length, 1);
    } finally {
      ctx.cleanup();
    }
  });

  test('pause_for_human and abort budget actions record a stop and SWARM_RUN_STOPPED', async () => {
    for (const action of ['pause_for_human', 'abort'] as const) {
      const ctx = setup({
        execution: { tokenBudget: 100, onBudgetExhausted: action },
        snapshots: {
          '612': makeSnapshot(612, 'PLAN', [
            {
              stage: 'PLAN',
              provider: 'opencode',
              model: 'gemini-2.5-pro',
              tier: 'pro',
              inputTokens: 80,
              outputTokens: 40,
              cachedTokens: 0,
              estimatedCostUsd: 0.001
            }
          ])
        }
      });
      try {
        const result = await new SwarmCoordinatorUseCase(ctx.deps).execute({
          milestone: 'Swarm',
          mode: 'swarm',
          workspaceDir: ctx.workspaceDir
        });
        assert.strictEqual(result.budget.exceeded, true);
        assert.strictEqual(result.stop?.code, 'FLEET_BUDGET_EXCEEDED');
        assert.strictEqual(result.stop?.humanGate, action === 'pause_for_human');
        const events = readEvents(ctx.workspaceDir);
        assert.ok(events.some((event) => event.type === 'SWARM_RUN_STOPPED'));
      } finally {
        ctx.cleanup();
      }
    }
  });

  test('SW5: expired worker leases are reclaimed on the next tick and re-dispatched with a new attempt', async () => {
    const ctx = setup({ issues: [makeIssue(612)], snapshots: { '612': makeSnapshot(612, 'PLAN') } });
    try {
      const useCase = new SwarmCoordinatorUseCase(ctx.deps);
      const first = await useCase.execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(first.dispatched.length, 1);
      assert.strictEqual(first.dispatched[0].attempt, 1);

      ctx.setNow('2026-12-25T00:01:01.000Z');
      const second = await useCase.execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(second.dispatched.length, 1);
      assert.strictEqual(second.dispatched[0].attempt, 2);
      const events = readEvents(ctx.workspaceDir);
      assert.ok(events.some((event) => event.type === 'SWARM_LEASE_RECLAIMED'));
    } finally {
      ctx.cleanup();
    }
  });

  test('serialized merge candidate exposes the earliest completed queue issue only', async () => {
    const ctx = setup({
      issues: [makeIssue(612), makeIssue(613)]
    });
    try {
      const useCase = new SwarmCoordinatorUseCase(ctx.deps);
      const first = await useCase.execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(first.dispatched.length, 2);
      ctx.stateRepo.snapshots.set('612', makeSnapshot(612, 'COMPLETED'));
      ctx.stateRepo.snapshots.set('613', makeSnapshot(613, 'COMPLETED'));
      const result = await useCase.execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(result.dispatched.length, 0);
      assert.strictEqual(result.mergeCandidate, 612);
      assert.strictEqual(result.mergeReady, true);
      const events = readEvents(ctx.workspaceDir);
      assert.strictEqual(events.filter((event) => event.type === 'SWARM_ISSUE_COMPLETED').length, 2);
    } finally {
      ctx.cleanup();
    }
  });

  test('dry-run returns wouldDispatch and writes nothing', async () => {
    const ctx = setup();
    try {
      const before = treeHash(ctx.workspaceDir);
      const result = await new SwarmCoordinatorUseCase(ctx.deps).execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir,
        dryRun: true
      });
      assert.strictEqual(result.dryRun, true);
      assert.deepStrictEqual([...result.wouldDispatch], [612, 613]);
      assert.strictEqual(result.dispatched.length, 0);
      assert.ok(result.wouldWrite.length > 0);
      assert.strictEqual(ctx.launcher.calls.length, 0);
      assert.strictEqual(treeHash(ctx.workspaceDir), before);
      assert.strictEqual(fs.existsSync(path.join(ctx.workspaceDir, '.codeloop')), false);
    } finally {
      ctx.cleanup();
    }
  });

  test('failed launch releases the lease, marks FAILED, and appends SWARM_ISSUE_FAILED', async () => {
    const ctx = setup({ issues: [makeIssue(612)], failIssues: [612] });
    try {
      const result = await new SwarmCoordinatorUseCase(ctx.deps).execute({
        milestone: 'Swarm',
        mode: 'swarm',
        workspaceDir: ctx.workspaceDir
      });
      assert.strictEqual(result.dispatched.length, 0);
      const events = readEvents(ctx.workspaceDir);
      assert.ok(events.some((event) => event.type === 'SWARM_ISSUE_FAILED'));
      assert.ok(events.some((event) => event.type === 'SWARM_LEASE_RELEASED'));
    } finally {
      ctx.cleanup();
    }
  });
});
