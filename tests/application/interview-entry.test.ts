/**
 * codeloop - StartPlanning INTERVIEW entry and yolo ASSUMPTIONS (issue #610, TR-3 / TR-4)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  StateMachine,
  MODE_PLAN,
  MODE_YOLO,
  STAGE_INGEST,
  STAGE_DISCOVERY,
  STAGE_INTERVIEW,
  STAGE_PLAN
} = require('../../dist/domain');
const { StartPlanningUseCase, GetNextActionUseCase, TransitionStageUseCase } = require('../../dist/application');
const { FileConfigRepository, FilePlanGenerator } = require('../../dist/infrastructure');

class StateRepoDouble {
  savedSnapshot: any;
  constructor(initial: any) {
    this.savedSnapshot = initial;
  }
  async load() {
    return this.savedSnapshot;
  }
  async save(snapshot: any) {
    this.savedSnapshot = snapshot;
  }
  async reset() {
    this.savedSnapshot = null;
  }
  getStateFilePath() {
    return '/fake/tasks/610.json';
  }
}

class ConfigRepoDouble {
  config: any;
  constructor(config: any = {}) {
    this.config = config;
  }
  loadConfig() {
    return this.config;
  }
  resolveModel(role: string) {
    return { role, configured: 'flash_lite', tier: 'flash_lite', apiModel: 'gemini-flash-lite' };
  }
}

const featureGateway = {
  async fetchIssue() {
    return {
      repo: 'owner/repo',
      number: 610,
      title: 'Add interview stage',
      body: 'Add the INTERVIEW spec stage.',
      labels: ['enhancement'],
      comments: [],
      state: 'OPEN'
    };
  }
};

const bugGateway = {
  async fetchIssue() {
    return {
      repo: 'owner/repo',
      number: 610,
      title: 'Crash on login',
      body: 'Root cause needed.',
      labels: ['bug'],
      comments: [],
      state: 'OPEN'
    };
  }
};

const ingestConfig = {
  ingest: {
    enabled: true,
    sources: [
      { name: 'slack', type: 'mcp', server: 'slack', prompt: 'Find threads for {{issue}}' }
    ]
  }
};

function workspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-interview-entry-'));
}

function planDirOf(dir: string): string {
  const plansRoot = path.join(dir, 'artifacts', 'plans');
  const entries = fs.readdirSync(plansRoot);
  return path.join(plansRoot, entries[0]);
}

function planFileOf(dir: string): string {
  const specParent = planDirOf(dir);
  return path.join(
    specParent,
    fs
      .readdirSync(specParent)
      .find((name: string) => name.endsWith('.md') && name.includes('[Implementation]')) ||
      'implementation_plan.md'
  );
}

describe('INTERVIEW entry routing (issue #610)', () => {
  test('feature and chore tasks enter INTERVIEW after ingest while bugs keep discovery and skip bypasses it', async () => {
    // Feature + active ingest -> INGEST with ingestNextStage INTERVIEW.
    {
      const dir = workspace();
      try {
        const repo = new StateRepoDouble(StateMachine.createInitial({ mode: MODE_PLAN, issue: 610 }).toSnapshot());
        const result = await new StartPlanningUseCase(
          repo,
          featureGateway,
          new ConfigRepoDouble(ingestConfig),
          new FilePlanGenerator()
        ).execute({
          mode: MODE_PLAN,
          issue: 610,
          title: 'Ingest feature',
          type: 'implementation',
          skipDiscovery: true,
          noSync: true,
          workspaceDir: dir
        });
        assert.strictEqual(result.stateMachine.currentStage, STAGE_INGEST);
        const entry = repo.savedSnapshot.history.find((h: any) => h.stage === STAGE_INGEST);
        assert.strictEqual(entry.metadata.ingestNextStage, STAGE_INTERVIEW);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Feature without ingest -> INTERVIEW.
    {
      const dir = workspace();
      try {
        const repo = new StateRepoDouble(StateMachine.createInitial({ mode: MODE_PLAN, issue: 610 }).toSnapshot());
        const result = await new StartPlanningUseCase(
          repo,
          featureGateway,
          new ConfigRepoDouble(),
          new FilePlanGenerator()
        ).execute({
          mode: MODE_PLAN,
          issue: 610,
          title: 'Feature interview',
          type: 'implementation',
          skipDiscovery: true,
          noSync: true,
          noIngest: true,
          workspaceDir: dir
        });
        assert.strictEqual(result.stateMachine.currentStage, STAGE_INTERVIEW);
        assert.ok(repo.savedSnapshot.history.some((h: any) => h.stage === STAGE_INTERVIEW));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Bug without ingest -> DISCOVERY; with ingest -> INGEST nextStage DISCOVERY.
    {
      const dir = workspace();
      try {
        const repo = new StateRepoDouble(StateMachine.createInitial({ mode: MODE_PLAN, issue: 610 }).toSnapshot());
        const result = await new StartPlanningUseCase(
          repo,
          bugGateway,
          new ConfigRepoDouble(),
          new FilePlanGenerator()
        ).execute({
          mode: MODE_PLAN,
          issue: 610,
          title: 'Crash on login',
          noSync: true,
          noIngest: true,
          workspaceDir: dir
        });
        assert.strictEqual(result.stateMachine.currentStage, STAGE_DISCOVERY);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    {
      const dir = workspace();
      try {
        const repo = new StateRepoDouble(StateMachine.createInitial({ mode: MODE_PLAN, issue: 610 }).toSnapshot());
        const result = await new StartPlanningUseCase(
          repo,
          bugGateway,
          new ConfigRepoDouble(ingestConfig),
          new FilePlanGenerator()
        ).execute({
          mode: MODE_PLAN,
          issue: 610,
          title: 'Crash on login',
          noSync: true,
          workspaceDir: dir
        });
        assert.strictEqual(result.stateMachine.currentStage, STAGE_INGEST);
        const entry = repo.savedSnapshot.history.find((h: any) => h.stage === STAGE_INGEST);
        assert.strictEqual(entry.metadata.ingestNextStage, STAGE_DISCOVERY);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // skipInterview: true lands at PLAN directly.
    {
      const dir = workspace();
      try {
        const repo = new StateRepoDouble(StateMachine.createInitial({ mode: MODE_PLAN, issue: 610 }).toSnapshot());
        const result = await new StartPlanningUseCase(
          repo,
          featureGateway,
          new ConfigRepoDouble(),
          new FilePlanGenerator()
        ).execute({
          mode: MODE_PLAN,
          issue: 610,
          title: 'Skip interview',
          type: 'implementation',
          skipDiscovery: true,
          skipInterview: true,
          noSync: true,
          noIngest: true,
          workspaceDir: dir
        });
        assert.strictEqual(result.stateMachine.currentStage, STAGE_PLAN);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // StateMachine allows INTERVIEW; TransitionStageUseCase refuses PLAN until
    // a valid spec exists or --skip-interview is supplied.
    {
      const dir = workspace();
      try {
        const planDir = path.join(dir, 'artifacts', 'plans', '610-interview');
        fs.mkdirSync(planDir, { recursive: true });
        fs.writeFileSync(path.join(planDir, 'implementation_plan.md'), '# [Implementation] - Plan\n\n## 1. Context & Objectives\n- **Acceptance Criteria:**\n');
        const sm = StateMachine.createInitial({ mode: 'standard', issue: 610 });
        sm.setPlanDir(planDir);
        sm.transition(STAGE_INTERVIEW);
        assert.strictEqual(sm.canTransition(STAGE_PLAN), true);

        const repo = new StateRepoDouble(sm.toSnapshot());
        const useCase = new TransitionStageUseCase(
          repo,
          undefined,
          undefined,
          new FilePlanGenerator()
        );
        await assert.rejects(
          () => useCase.execute({ targetStage: STAGE_PLAN, issue: 610, workspaceDir: dir }),
          /codeloop interview/
        );
        assert.strictEqual(repo.savedSnapshot.currentStage, STAGE_INTERVIEW);

        const skipped = await useCase.execute({
          targetStage: STAGE_PLAN,
          issue: 610,
          workspaceDir: dir,
          skipInterview: true
        });
        assert.strictEqual(skipped.currentStage, STAGE_PLAN);
        const planEntry = skipped.history[skipped.history.length - 1];
        assert.strictEqual(planEntry.metadata.interview, 'skipped');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('yolo writes an ASSUMPTIONS spec and advances to PLAN without blocking', async () => {
    const dir = workspace();
    try {
      const repo = new StateRepoDouble(StateMachine.createInitial({ mode: MODE_YOLO, issue: 610 }).toSnapshot());
      const result = await new StartPlanningUseCase(
        repo,
        featureGateway,
        new ConfigRepoDouble(),
        new FilePlanGenerator()
      ).execute({
        mode: MODE_YOLO,
        issue: 610,
        title: 'Yolo feature',
        type: 'implementation',
        skipDiscovery: true,
        noSync: true,
        noIngest: true,
        workspaceDir: dir
      });
      assert.strictEqual(result.stateMachine.currentStage, STAGE_PLAN);
      const specPath = path.join(planDirOf(dir), 'spec.md');
      assert.ok(fs.existsSync(specPath), 'yolo must write spec.md');
      const spec = fs.readFileSync(specPath, 'utf8');
      assert.match(spec, /## ASSUMPTIONS/);
      assert.match(spec, /## Criteria/);
      const hash = crypto.createHash('sha256').update(spec, 'utf8').digest('hex');
      assert.strictEqual(repo.savedSnapshot.specHash, hash);
      assert.strictEqual(repo.savedSnapshot.specAssumptions, true);
      assert.strictEqual(repo.savedSnapshot.specPath, specPath);
      const planFile = planFileOf(dir);
      assert.ok(
        fs.readFileSync(planFile, 'utf8').includes(`- **Spec Hash:** ${hash}`),
        'the plan must record the spec hash'
      );

      const next = await new GetNextActionUseCase(
        repo,
        new FileConfigRepository(),
        new FilePlanGenerator()
      ).execute({ issue: 610, workspaceDir: dir });
      assert.notStrictEqual(next.actionType, 'human_gate');
      assert.notStrictEqual(next.currentStage, STAGE_INTERVIEW);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
