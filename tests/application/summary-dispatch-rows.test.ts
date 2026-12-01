/**
 * codeloop - summary dispatch rows (issue #525, #490)
 *
 * TR-4: a `transition PLAN` revision writes no `Plan Review (round 2)` row
 * naming a planner, and still renders `## Plan Revisions`.
 * TR-5: an IMPLEMENT entry with a measured diff and no corrective payload
 * writes no `Implementation (round 2)` row.
 * TR-6: a genuinely dispatched plan round records planner/model on the row.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  StartImplementationUseCase,
  TransitionStageUseCase
} = require('../../dist/application');
const { FilePlanGenerator } = require('../../dist/infrastructure');
const {
  StateMachine,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  MODE_STANDARD
} = require('../../dist/domain');

class StateRepositoryDouble {
  public snapshot: any;
  public saveCallCount = 0;

  constructor(initialSnapshot: any) {
    this.snapshot = initialSnapshot;
  }

  public load(): any {
    return this.snapshot;
  }

  public save(snapshot: any): void {
    this.snapshot = snapshot;
    this.saveCallCount++;
  }

  public reset(): void {
    this.snapshot = null;
  }

  public getStateFilePath(): string {
    return '/mock/state.json';
  }
}

class ConfigRepositoryDouble {
  public config = {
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
      autoApproveInYolo: true,
      enableMcpInPlanner: true
    }
  };

  public loadConfig(): any {
    return this.config;
  }

  public resolveModel(role: string): any {
    const configured = (this.config.models as any)[role] || 'inherit';
    return { configured, tier: configured, apiModel: configured };
  }
}

/** A FilePlanGenerator wrapper that makes the rendered summary assertable. */
class SummaryGenerator {
  private readonly generator = new FilePlanGenerator();
  private readonly summaryPath: string;

  constructor(summaryPath: string) {
    this.summaryPath = summaryPath;
  }

  public scaffoldPlanDirectory(): never {
    throw new Error('not used');
  }

  public generatePlan(): never {
    throw new Error('not used');
  }

  public generateSummaryLog(): never {
    throw new Error('not used');
  }

  public updateSummaryLog(file: string, data: any): boolean {
    return this.generator.updateSummaryLog(file, data);
  }

  public findPlanDirectory(): null {
    return null;
  }

  public resolvePlanFile(options: any): any {
    return this.generator.resolvePlanFile(options);
  }

  public readPlanDocument(planPath: string): string {
    return this.generator.readPlanDocument(planPath);
  }

  public hashPlanDocument(planPath: string): string | null {
    return this.generator.hashPlanDocument(planPath);
  }

  public hashPlanContent(content: string): string | null {
    return this.generator.hashPlanContent(content);
  }

  public markPlanApproved(planPath: string): boolean {
    return this.generator.markPlanApproved(planPath);
  }

  public summary(): string {
    return fs.readFileSync(this.summaryPath, 'utf8');
  }

  public summaryContains(text: string): boolean {
    return this.summary().includes(text);
  }
}

describe('summary dispatch rows (issue #525)', () => {
  let tempDir: string;
  let planDir: string;
  let planPath: string;
  let summaryPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-dispatch-rows-'));
    planDir = path.join(tempDir, 'artifacts', 'plans', '525-task-plan');
    fs.mkdirSync(planDir, { recursive: true });
    planPath = path.join(planDir, 'implementation_plan.md');
    fs.writeFileSync(
      planPath,
      '# [Implementation] - dispatch rows\n\n## Implementation Steps\n- [ ] **Step 1:** no-op\n',
      'utf8'
    );
    const made = new FilePlanGenerator().generateSummaryLog({
      targetDir: planDir,
      projectName: 'smoke',
      issueNumber: 525
    });
    summaryPath = made.summaryPath;
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function machineTo(stages: readonly string[]): any {
    const sm = StateMachine.createInitial({ mode: MODE_STANDARD, issue: 525 });
    sm.setPlanDir(planDir);
    for (const stage of stages) sm.transition(stage);
    return sm;
  }

  test('a transition PLAN revision writes no Plan Review round row naming a planner (#525)', async () => {
    const sm = machineTo([STAGE_PLAN, STAGE_APPROVAL, STAGE_IMPLEMENT]);
    const stateRepo = new StateRepositoryDouble(sm.toSnapshot());
    const planGenerator = new SummaryGenerator(summaryPath);

    const useCase = new TransitionStageUseCase(stateRepo, undefined, undefined, planGenerator);
    await useCase.execute({ targetStage: STAGE_PLAN, issue: 525, workspaceDir: tempDir });

    assert.ok(!planGenerator.summaryContains('Plan Review (round 2)'), planGenerator.summary());
    assert.ok(planGenerator.summaryContains('## Plan Revisions'), planGenerator.summary());
  });

  test('an IMPLEMENT entry with a measured diff and no corrective payload writes no Implementation round row (#525)', async () => {
    const sm = machineTo([
      STAGE_PLAN,
      STAGE_APPROVAL,
      STAGE_IMPLEMENT,
      STAGE_PLAN,
      STAGE_APPROVAL,
      STAGE_IMPLEMENT
    ]);
    const stateRepo = new StateRepositoryDouble(sm.toSnapshot());
    const planGenerator = new SummaryGenerator(summaryPath);
    const probe = {
      execute: async () => ({
        hasChanges: true,
        baseRef: 'main',
        trackedChangedFiles: ['src/example.ts'],
        untrackedFiles: [],
        probeError: null,
        rawStatus: ''
      })
    };

    const useCase = new StartImplementationUseCase(
      stateRepo,
      new ConfigRepositoryDouble(),
      planGenerator,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      probe
    );
    const result = await useCase.execute({ issue: 525, workspaceDir: tempDir });

    assert.strictEqual(result.dispatchClaimed, false);
    assert.ok(
      !planGenerator.summaryContains('Implementation (round 2)'),
      planGenerator.summary()
    );
  });

  test('a dispatched plan round records the planner and model on the summary row (#525)', async () => {
    const sm = machineTo([STAGE_PLAN, STAGE_APPROVAL]);
    sm.recordStageDispatch(STAGE_PLAN, { role: 'planner', model: 'pro' });
    const stateRepo = new StateRepositoryDouble(sm.toSnapshot());
    const planGenerator = new SummaryGenerator(summaryPath);

    const useCase = new StartImplementationUseCase(
      stateRepo,
      new ConfigRepositoryDouble(),
      planGenerator
    );
    await useCase.execute({ issue: 525, workspaceDir: tempDir });

    const row = planGenerator
      .summary()
      .split('\n')
      .find((line: string) => line.startsWith('| 2. Plan Review |'));
    assert.ok(row, planGenerator.summary());
    assert.match(row as string, /^\| 2\. Plan Review \| `planner` \| `pro` \| APPROVED \| .+ \|$/);
  });
});
