const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  RunQualityGateUseCase,
  VisualParityService,
  EtherSandboxService
} = require('../../dist/application');
const {
  STAGE_IMPLEMENT,
  MODE_STANDARD,
  STATUS_PASSED,
  STATUS_FAILED
} = require('../../dist/domain');
const {
  createFakeEtherSandbox,
  createFakeEtherInstaller
} = require('../helpers/fakes/index.ts');

const SEEDED_AT = '2026-12-25T00:00:00.000Z';
const WORKSPACE = '/worktrees/613';

class GateStateRepository {
  public current: any;
  constructor(snapshot: any) {
    this.current = snapshot;
  }
  public async load(): Promise<any> {
    return this.current;
  }
  public async save(snapshot: any): Promise<void> {
    this.current = snapshot;
  }
  public async reset(): Promise<void> {
    this.current = null;
  }
  public getStateFilePath(): string {
    return '.agyloop/state.json';
  }
}

class GateConfigRepository {
  public loadConfig(): any {
    return {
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
      sandbox: { ether: { enabled: true, required: false } }
    };
  }
  public resolveModel(): any {
    return { configured: 'flash_lite', tier: 'flash_lite', apiModel: 'gemini-3.5-flash-lite' };
  }
  public mapModelToTier(): any {
    return 'flash_lite';
  }
}

class GatePlanGenerator {
  public content: string;
  public updates: any[] = [];
  constructor(content: string) {
    this.content = content;
  }
  public scaffoldPlanDirectory(): any {
    return {};
  }
  public generatePlan(): any {
    return {};
  }
  public generateSummaryLog(): any {
    return {};
  }
  public updateSummaryLog(summaryPath: string, updateData: any): boolean {
    this.updates.push({ summaryPath, updateData });
    return true;
  }
  public findPlanDirectory(): string | null {
    return null;
  }
  public resolvePlanFile(): any {
    return {
      planDir: '/plan',
      planPath: '/plan/implementation.md',
      planFileName: 'implementation.md',
      summaryPath: '/plan/CodeLoop Summary.md'
    };
  }
  public readPlanDocument(): string {
    return this.content;
  }
  public hashPlanDocument(): string | null {
    return 'stable-digest';
  }
}

class GateCommandExecutor {
  public executed: Array<{ command: string; options: any }> = [];
  public async execute(command: string, options?: any): Promise<any> {
    this.executed.push({ command, options });
    return {
      command,
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      combinedOutput: 'ok',
      durationMs: 5,
      timedOut: false
    };
  }
}

class GateReportRepository {
  public saved: Array<{ issue: any; report: any }> = [];
  public load(): any {
    return null;
  }
  public save(issue: any, report: any): string {
    this.saved.push({ issue, report });
    return '/tmp/gate-report.json';
  }
  public clear(): void {}
}

function makeImage(
  width: number,
  height: number,
  mutate?: (data: Uint8Array) => void
): any {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 0;
    data[i + 1] = 0;
    data[i + 2] = 0;
    data[i + 3] = 255;
  }
  if (mutate) mutate(data);
  return { width, height, data };
}

class FakeVisualParityPort {
  public captureRequests: any[] = [];
  public mismatching = false;
  public async captureAtWidth(request: any) {
    this.captureRequests.push(request);
    const image = this.mismatching
      ? makeImage(20, 20, (data) => {
          for (let y = 2; y < 12; y++) {
            for (let x = 2; x < 12; x++) {
              const i = (y * 20 + x) * 4;
              data[i] = 255;
              data[i + 1] = 255;
              data[i + 2] = 255;
            }
          }
        })
      : makeImage(20, 20);
    return { ok: true, image, error: null, durationMs: 7 };
  }
  public readImage() {
    return makeImage(20, 20);
  }
}

function snapshot(): any {
  return {
    version: '1.0.0',
    currentStage: STAGE_IMPLEMENT,
    mode: MODE_STANDARD,
    issue: 613,
    createdAt: SEEDED_AT,
    updatedAt: SEEDED_AT,
    history: [{ stage: STAGE_IMPLEMENT, timestamp: SEEDED_AT }]
  };
}

const PLAN = [
  '# Plan',
  '',
  '### Quality Gate Targets',
  '',
  '- visual-parity: {"url":"http://127.0.0.1:3000/","baselineDir":"tests/visual/baseline","widths":[375,768,1280]}',
  '- `npm run build`',
  ''
].join('\n');

function implementationDiff(changedFile: string): any {
  return {
    hasChanges: true,
    baseRef: 'main',
    trackedChangedFiles: [changedFile],
    untrackedFiles: [],
    probeError: null,
    measurementError: null,
    rawStatus: ''
  };
}

function makeUseCase(options: {
  port: FakeVisualParityPort;
  reportRepo?: GateReportRepository;
  etherSandboxService?: any;
  stateRepo?: GateStateRepository;
  executor?: GateCommandExecutor;
}): {
  useCase: any;
  stateRepo: GateStateRepository;
  executor: GateCommandExecutor;
  reportRepo: GateReportRepository;
  planGenerator: GatePlanGenerator;
} {
  const stateRepo = options.stateRepo ?? new GateStateRepository(snapshot());
  const reportRepo = options.reportRepo ?? new GateReportRepository();
  const executor = options.executor ?? new GateCommandExecutor();
  const planGenerator = new GatePlanGenerator(PLAN);
  const visualParityService = new VisualParityService(options.port);
  const useCase = new RunQualityGateUseCase(
    stateRepo,
    new GateConfigRepository(),
    planGenerator,
    executor,
    undefined,
    undefined,
    reportRepo,
    options.etherSandboxService,
    visualParityService
  );
  return { useCase, stateRepo, executor, reportRepo, planGenerator };
}

describe('RunQualityGateUseCase visual parity integration (issue #613)', () => {
  test('VP-QG-1: quality gate fails below threshold, lists mismatching regions, and re-enters IMPLEMENT', async () => {
    const port = new FakeVisualParityPort();
    port.mismatching = true;
    const { useCase, stateRepo } = makeUseCase({ port });
    const initialHistoryLength = snapshot().history.length;

    const result = await useCase.execute({
      issue: 613,
      workspaceDir: WORKSPACE,
      implementationDiff: implementationDiff('src/web/components/Button.tsx')
    });

    assert.strictEqual(result.passed, false);
    assert.strictEqual(result.currentStage, STAGE_IMPLEMENT);
    assert.strictEqual(result.stateMachine.implementToGateLoops, 1);
    assert.strictEqual(
      result.stateMachine.history.length,
      initialHistoryLength + 2,
      'QUALITY_GATE and failed re-entry into IMPLEMENT must be recorded'
    );
    const lastEntry = result.stateMachine.history[result.stateMachine.history.length - 1];
    assert.strictEqual(lastEntry.stage, STAGE_IMPLEMENT);
    assert.strictEqual(lastEntry.metadata.gateVerdict, STATUS_FAILED);
    assert.ok(stateRepo.current);

    const failedReport = result.reports.find((report: any) => report.id === 'visual-parity');
    assert.ok(failedReport);
    assert.strictEqual(failedReport.passed, false);
    const snippet = failedReport.failureSnippet ?? '';
    assert.ok(snippet.includes('x='));
    assert.ok(snippet.includes('y='));
    assert.ok(snippet.includes('regionWidth='));
    assert.ok(snippet.includes('regionHeight='));
    assert.ok(snippet.includes('difference='));
    assert.ok(snippet.includes('kind=pixel-diff'));
    assert.ok(result.summaryReport.includes('Visual Parity'));
    assert.ok(result.summaryReport.includes('regionWidth='));
  });

  test('VP-QG-2: quality gate skips visual parity when the change is not UI', async () => {
    const port = new FakeVisualParityPort();
    const { useCase } = makeUseCase({ port });

    const result = await useCase.execute({
      issue: 613,
      workspaceDir: WORKSPACE,
      implementationDiff: implementationDiff('src/application/run-quality-gate.ts')
    });

    assert.strictEqual(result.passed, true);
    assert.strictEqual(result.visualParityEvidence, undefined);
    assert.strictEqual(port.captureRequests.length, 0);
    assert.ok(!result.summaryReport.includes('Visual Parity'));
  });

  test('VP-QG-3: visual parity runs in the task worktree with Ether sandbox env and files visualParity in GATE_REPORT_JSON', async () => {
    const binding = 'postgres://ether:ether-local@127.0.0.1:45999/ether';
    const sandbox = createFakeEtherSandbox({
      up: {
        ok: true,
        sandboxId: 'sandbox-vp',
        data: {
          env: {
            DATABASE_URL: binding,
            AWS_ENDPOINT_URL: 'http://127.0.0.1:45999'
          }
        }
      }
    });
    const etherSandboxService = new EtherSandboxService(
      sandbox,
      createFakeEtherInstaller()
    );
    const port = new FakeVisualParityPort();
    const reportRepo = new GateReportRepository();
    const { useCase } = makeUseCase({ port, reportRepo, etherSandboxService });

    const result = await useCase.execute({
      issue: 613,
      workspaceDir: WORKSPACE,
      implementationDiff: implementationDiff('src/web/components/Button.tsx')
    });

    assert.strictEqual(port.captureRequests.length, 3);
    for (const request of port.captureRequests) {
      assert.strictEqual(request.cwd, WORKSPACE);
      assert.strictEqual(request.env.DATABASE_URL, binding);
      assert.strictEqual(request.env.AWS_ENDPOINT_URL, 'http://127.0.0.1:45999');
    }
    assert.strictEqual(result.passed, true);
    assert.strictEqual(result.visualParityEvidence.widths.join(','), '375,768,1280');
    assert.strictEqual(reportRepo.saved.length, 1);
    const savedReport = reportRepo.saved[0].report;
    assert.deepStrictEqual(savedReport.visualParity.widths, [375, 768, 1280]);
    assert.deepStrictEqual(savedReport.toJSON().visualParity.widths, [375, 768, 1280]);
    assert.strictEqual(result.buildStatus, STATUS_PASSED);
  });
});
