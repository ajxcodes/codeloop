const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { StartPlanningUseCase } = require('../../dist/application');
const {
  FileConfigRepository,
  FilePlanGenerator
} = require('../../dist/infrastructure');
const { StateMachine } = require('../../dist/domain');

class StateRepoDouble {
  public savedSnapshot: any;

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
    return '/fake/tasks/609.json';
  }

  listAllStates() {
    return this.savedSnapshot ? [this.savedSnapshot] : [];
  }
}

const githubStub = {
  async fetchIssue() {
    return null;
  }
};

function initialSnapshot(): any {
  return StateMachine.createInitial({ mode: 'plan', issue: 609 }).toSnapshot();
}

async function runPlanning(options: {
  ingestConfig?: unknown;
  noIngest?: boolean;
  type?: string;
  skipDiscovery?: boolean;
  planPath?: string;
}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ingest-entry-'));
  try {
    if (options.ingestConfig !== undefined) {
      fs.mkdirSync(path.join(workspace, '.codeloop'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, '.codeloop', 'config.json'),
        JSON.stringify({ ingest: options.ingestConfig })
      );
    }
    const stateRepo = new StateRepoDouble(initialSnapshot());
    const useCase = new StartPlanningUseCase(
      stateRepo as any,
      githubStub as any,
      new FileConfigRepository(),
      new FilePlanGenerator()
    );
    const result = await useCase.execute({
      mode: 'plan' as any,
      issue: 609,
      title: 'Ingest Entry',
      type: options.type ?? 'discovery',
      skipDiscovery: options.skipDiscovery,
      noSync: true,
      noIngest: options.noIngest,
      planPath: options.planPath,
      workspaceDir: workspace
    });
    return { result, saved: stateRepo.savedSnapshot };
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

const ingestEnabled = {
  enabled: true,
  sources: [
    { name: 'slack', type: 'mcp', server: 'slack', prompt: 'Find threads for {{issue}}' },
    { name: 'sentry-logs', type: 'cli', command: 'cat data.json', prompt: 'Distill logs' }
  ]
};

describe('ingest entry transition (issue #609)', () => {
  test('StartPlanning enters INGEST only when ingest is active and preserves existing entry flows otherwise', async () => {
    // Discovery entry: INITIALIZED -> INGEST with ingestNextStage DISCOVERY.
    const discoveryRun = await runPlanning({ ingestConfig: ingestEnabled, type: 'discovery' });
    assert.strictEqual(discoveryRun.result.stateMachine.currentStage, 'INGEST');
    assert.strictEqual(discoveryRun.saved.currentStage, 'INGEST');
    const discoveryHistory = discoveryRun.saved.history.find((h: any) => h.stage === 'INGEST');
    assert.ok(discoveryHistory, 'history must include INGEST');
    assert.strictEqual(discoveryHistory.metadata.ingestNextStage, 'DISCOVERY');
    assert.deepStrictEqual(
      discoveryRun.saved.ingestSources.map((r: any) => [r.name, r.status]),
      [
        ['slack', 'PENDING'],
        ['sentry-logs', 'PENDING']
      ]
    );

    // Feature/skip-discovery entry: INITIALIZED -> INGEST with ingestNextStage INTERVIEW.
    const planRun = await runPlanning({ ingestConfig: ingestEnabled, skipDiscovery: true });
    assert.strictEqual(planRun.result.stateMachine.currentStage, 'INGEST');
    const planHistory = planRun.saved.history.find((h: any) => h.stage === 'INGEST');
    assert.strictEqual(planHistory.metadata.ingestNextStage, 'INTERVIEW');

    // noIngest preserves bug DISCOVERY entry with no INGEST.
    const noIngestRun = await runPlanning({
      ingestConfig: ingestEnabled,
      type: 'discovery',
      noIngest: true
    });
    assert.strictEqual(noIngestRun.result.stateMachine.currentStage, 'DISCOVERY');
    assert.ok(!noIngestRun.saved.history.some((h: any) => h.stage === 'INGEST'));
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(noIngestRun.saved, 'ingestSources'),
      false
    );

    // Disabled / empty / omitted ingest preserve both entries.
    for (const cfg of [
      { enabled: false, sources: ingestEnabled.sources },
      { enabled: true, sources: [] },
      undefined
    ]) {
      const bug = await runPlanning({ ingestConfig: cfg, type: 'discovery' });
      assert.strictEqual(bug.result.stateMachine.currentStage, 'DISCOVERY');
      assert.ok(!bug.saved.history.some((h: any) => h.stage === 'INGEST'));
      const feature = await runPlanning({ ingestConfig: cfg, skipDiscovery: true });
      assert.strictEqual(feature.result.stateMachine.currentStage, 'INTERVIEW');
      assert.ok(!feature.saved.history.some((h: any) => h.stage === 'INGEST'));
    }

    // A supplied --plan-path bypasses INGEST.
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ingest-supplied-'));
    try {
      const planPath = path.join(workspace, 'supplied-plan.md');
      fs.writeFileSync(
        planPath,
        '# [Implementation] - Supplied\n\n**Status:** APPROVED\n\n## Steps\n\n- Implement the feature carefully.\n'
      );
      fs.mkdirSync(path.join(workspace, '.codeloop'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, '.codeloop', 'config.json'),
        JSON.stringify({ ingest: ingestEnabled })
      );
      const stateRepo = new StateRepoDouble(initialSnapshot());
      const useCase = new StartPlanningUseCase(
        stateRepo as any,
        githubStub as any,
        new FileConfigRepository(),
        new FilePlanGenerator()
      );
      const result = await useCase.execute({
        mode: 'plan' as any,
        issue: 609,
        title: 'Supplied',
        type: 'implementation',
        noSync: true,
        planPath,
        workspaceDir: workspace
      });
      assert.strictEqual(result.stateMachine.currentStage, 'PLAN');
      assert.ok(!stateRepo.savedSnapshot.history.some((h: any) => h.stage === 'INGEST'));
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
