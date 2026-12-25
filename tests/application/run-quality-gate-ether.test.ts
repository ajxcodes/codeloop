/**
 * codeloop - Quality gate Ether hook tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');

const {
  RunQualityGateUseCase,
  EtherSandboxService
} = require('../../dist/application');
const {
  STAGE_IMPLEMENT,
  MODE_STANDARD,
  STATUS_PASSED
} = require('../../dist/domain');
const { createFakeEtherSandbox, createFakeEtherInstaller } = require('../helpers/fakes/index.ts');

const SEEDED_AT = '2026-12-25T00:00:00.000Z';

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
      models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash' },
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
  public failFirst = false;
  public async execute(command: string, options?: any): Promise<any> {
    this.executed.push({ command, options });
    const isSmoke = command.includes('__AGYLOOP_SMOKE_CHECK_');
    const combined = isSmoke
      ? '__AGYLOOP_SMOKE_CHECK_1__\nS1 PASS\n'
      : 'OK\nℹ tests 1\nℹ pass 1\nℹ fail 0';
    if (!isSmoke && this.failFirst) {
      return {
        command,
        exitCode: 1,
        stdout: 'FAIL',
        stderr: 'simulated gate failure',
        combinedOutput: 'simulated gate failure',
        durationMs: 5,
        timedOut: false
      };
    }
    return {
      command,
      exitCode: 0,
      stdout: combined,
      stderr: '',
      combinedOutput: combined,
      durationMs: 5,
      timedOut: false
    };
  }
}

function snapshot(): any {
  return {
    version: '1.0.0',
    currentStage: STAGE_IMPLEMENT,
    mode: MODE_STANDARD,
    issue: 608,
    createdAt: SEEDED_AT,
    updatedAt: SEEDED_AT,
    history: [{ stage: STAGE_IMPLEMENT, timestamp: SEEDED_AT }]
  };
}

function planWithSmoke(): string {
  return [
    '# Plan',
    '',
    '## 6. Manual Smoke Test Protocol',
    '',
    '#### Check 1 — ether env binding',
    '',
    '```bash',
    'echo "S1 PASS"',
    '```',
    ''
  ].join('\n');
}

test('ETH-QG-1: quality gate runs ether up before commands and merges all data.env bindings into every command and smoke protocol', async () => {
  const binding = 'postgres://ether:ether-local@127.0.0.1:45999/ether';
  const sandbox = createFakeEtherSandbox({
    up: {
      ok: true,
      sandboxId: 'sandbox-abc',
      data: {
        env: {
          DATABASE_URL: binding,
          AWS_ENDPOINT_URL: 'http://127.0.0.1:45999',
          CUSTOM_SERVICE_URL: 'http://127.0.0.1:46001/odd'
        }
      }
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const executor = new GateCommandExecutor();
  const useCase = new RunQualityGateUseCase(
    new GateStateRepository(snapshot()),
    new GateConfigRepository(),
    new GatePlanGenerator(planWithSmoke()),
    executor,
    undefined,
    undefined,
    undefined,
    service
  );

  const result = await useCase.execute({
    issue: 608,
    commands: [{ id: 'test', label: 'Unit Tests', command: 'npm test' }]
  });

  assert.strictEqual(result.passed, true);
  assert.strictEqual(sandbox.commands[0], 'up');
  const executedEnvs = executor.executed.map((call) => call.options?.env);
  assert.deepStrictEqual(executedEnvs[0]?.DATABASE_URL, 'postgres://ether:ether-local@127.0.0.1:45999/ether');
  assert.strictEqual(executedEnvs[0]?.AWS_ENDPOINT_URL, 'http://127.0.0.1:45999');
  assert.strictEqual(executedEnvs[0]?.CUSTOM_SERVICE_URL, 'http://127.0.0.1:46001/odd');

  const smokeCall = executor.executed.find((call) =>
    call.command.includes('__AGYLOOP_SMOKE_CHECK_')
  );
  assert.ok(smokeCall, 'the frozen smoke protocol must execute');
  assert.strictEqual(smokeCall?.options?.env?.DATABASE_URL, binding);
  assert.strictEqual(smokeCall?.options?.env?.AWS_ENDPOINT_URL, 'http://127.0.0.1:45999');
  assert.strictEqual(smokeCall?.options?.env?.AGYLOOP_SMOKE, '1');

  assert.ok(result.sandboxEvidence);
  assert.strictEqual(result.sandboxEvidence?.port, 45999);
  assert.ok(result.summaryReport.includes('Ether Sandbox'));
  assert.deepStrictEqual(sandbox.teardownCalls, ['down', 'prune --sandbox sandbox-abc']);
  assert.strictEqual(result.buildStatus, STATUS_PASSED);
});

test('ETH-QG-2: quality gate tears down the sandbox when a gate command fails', async () => {
  const sandbox = createFakeEtherSandbox({
    up: {
      ok: true,
      sandboxId: 'sandbox-abc',
      data: { env: { DATABASE_URL: 'postgres://127.0.0.1:45999/ether' } }
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const executor = new GateCommandExecutor();
  executor.failFirst = true;
  const useCase = new RunQualityGateUseCase(
    new GateStateRepository(snapshot()),
    new GateConfigRepository(),
    new GatePlanGenerator(planWithSmoke()),
    executor,
    undefined,
    undefined,
    undefined,
    service
  );

  const result = await useCase.execute({
    issue: 608,
    commands: [{ id: 'test', label: 'Unit Tests', command: 'npm test' }]
  });

  assert.strictEqual(result.passed, false);
  const startedHandle = sandbox;
  assert.deepStrictEqual(startedHandle.teardownCalls, ['down', 'prune --sandbox sandbox-abc']);
  assert.strictEqual(result.sandboxEvidence?.teardown?.downOk, true);
});

test('quality gate fails cleanly when ether up returns ok:false', async () => {
  const sandbox = createFakeEtherSandbox({
    up: {
      ok: false,
      errorCode: 'runtime',
      errorMessage: 'no container runtime',
      exitCode: 1
    }
  });
  const service = new EtherSandboxService(sandbox, createFakeEtherInstaller());
  const executor = new GateCommandExecutor();
  const useCase = new RunQualityGateUseCase(
    new GateStateRepository(snapshot()),
    new GateConfigRepository(),
    new GatePlanGenerator(planWithSmoke()),
    executor,
    undefined,
    undefined,
    undefined,
    service
  );

  const result = await useCase.execute({
    issue: 608,
    commands: [{ id: 'test', label: 'Unit Tests', command: 'npm test' }]
  });

  assert.strictEqual(result.passed, false);
  assert.strictEqual(executor.executed.length, 0, 'no gate command runs after up fails');
  const report = result.reports.find((entry: any) => entry.id === 'ether-sandbox');
  assert.ok(report);
  assert.match(report?.failureSnippet ?? '', /Ether sandbox start failed \(runtime\): no container runtime/);
});
