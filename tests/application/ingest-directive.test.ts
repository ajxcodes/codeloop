const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { GetNextActionUseCase, ResolveSubagentUseCase } = require('../../dist/application');
const {
  FileConfigRepository,
  FilePlanGenerator
} = require('../../dist/infrastructure');
const { StateMachine } = require('../../dist/domain');

class StateRepoDouble {
  public snapshot: any;
  public saveCount = 0;

  constructor(snapshot: any) {
    this.snapshot = snapshot;
  }

  async load() {
    return this.snapshot;
  }

  async save(snapshot: any) {
    this.saveCount += 1;
    this.snapshot = snapshot;
  }

  async reset() {
    this.snapshot = null;
  }

  getStateFilePath() {
    return '/fake/tasks/609.json';
  }
}

class FakeExecutor {
  public calls: Array<{ command: string; options: any }> = [];
  public handler: (command: string, options: any) => any;

  constructor(handler?: (command: string, options: any) => any) {
    this.handler =
      handler ??
      ((command: string) => ({
        command,
        exitCode: 0,
        stdout: 'raw output',
        stderr: '',
        combinedOutput: 'raw output',
        durationMs: 1,
        timedOut: false
      }));
  }

  async execute(command: string, options?: any) {
    this.calls.push({ command, options });
    return this.handler(command, options);
  }
}

function ingestSnapshot(records?: any[]): any {
  const sm = StateMachine.createInitial({ mode: 'plan', issue: 609 });
  sm.setPlanDir('artifacts/plans/609-ingest');
  sm.transition('INGEST', { ingestNextStage: 'DISCOVERY' });
  if (records) sm.setIngestSources(records);
  return sm.toSnapshot();
}

function makeWorkspace(config: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ingest-directive-'));
  fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.codeloop', 'config.json'), JSON.stringify(config));
  const planDir = path.join(dir, 'artifacts', 'plans', '609-ingest');
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(path.join(planDir, 'CodeLoop Summary.md'), '# CodeLoop Execution Summary\n');
  return dir;
}

function buildUseCase(stateRepo: StateRepoDouble, executor?: FakeExecutor): any {
  return new GetNextActionUseCase(
    stateRepo as any,
    new FileConfigRepository(),
    new FilePlanGenerator(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    executor as any
  );
}

const baseConfig = (overrides: Record<string, any> = {}) => ({
  circuitBreakers: { maxConcurrentSubagents: 1 },
  models: { ingester: 'flash_lite' },
  ingest: {
    enabled: true,
    sources: [
      { name: 'slack', type: 'mcp', server: 'slack', prompt: 'Find threads for {{issue}}' },
      { name: 'sentry-logs', type: 'cli', command: 'cat data.json', prompt: 'Distill logs for {{issue}}' }
    ]
  },
  ...overrides
});

describe('ingest directive (issue #609)', () => {
  test('next at INGEST fans out bounded isolated operators, executes read-only CLI via CommandExecutor, and isolates failures', async () => {
    // A. Bound 1: only the first retryable source is dispatched.
    {
      const dir = makeWorkspace(baseConfig({ circuitBreakers: { maxConcurrentSubagents: 1 } }));
      try {
        const repo = new StateRepoDouble(ingestSnapshot());
        const executor = new FakeExecutor();
        const result = await buildUseCase(repo, executor).execute({
          workspaceDir: dir,
          issue: 609
        });
        const subagents = result.invocationPayload?.Subagents ?? [];
        assert.strictEqual(subagents.length, 1);
        assert.strictEqual(subagents[0].Role, 'ingest:mcp:slack');
        assert.strictEqual(subagents[0].Model, 'flash_lite');
        assert.ok(subagents[0].Prompt.includes('INGEST_DIGEST:'));
        assert.strictEqual(executor.calls.length, 0);
        assert.deepStrictEqual(
          repo.snapshot.ingestSources.map((r: any) => [r.name, r.status]),
          [
            ['slack', 'PENDING'],
            ['sentry-logs', 'PENDING']
          ]
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // B. Bound 2: both sources dispatch in one payload; CLI argv-only + bounded redaction.
    {
      const dir = makeWorkspace(
        baseConfig({
          circuitBreakers: { maxConcurrentSubagents: 2 },
          ingest: {
            enabled: true,
            sources: [
              { name: 'slack', type: 'mcp', server: 'slack', prompt: 'Find threads for {{issue}}' },
              {
                name: 'sentry-logs',
                type: 'cli',
                command: 'cat data.json',
                prompt: 'Distill logs for {{issue}}',
                maxOutputBytes: 64
              }
            ]
          }
        })
      );
      try {
        const repo = new StateRepoDouble(ingestSnapshot());
        const longStdout =
          'BOUNDED-SENTINEL ghp_1234567890abcdef ' + 'X'.repeat(300) + 'TAIL_AFTER_LIMIT';
        const executor = new FakeExecutor((command) => ({
          command,
          exitCode: 0,
          stdout: longStdout,
          stderr: '',
          combinedOutput: longStdout,
          durationMs: 5,
          timedOut: false
        }));
        const result = await buildUseCase(repo, executor).execute({
          workspaceDir: dir,
          issue: 609
        });
        const subagents = result.invocationPayload?.Subagents ?? [];
        assert.strictEqual(subagents.length, 2);
        assert.deepStrictEqual(
          subagents.map((s: any) => s.Role),
          ['ingest:mcp:slack', 'ingest:cli:sentry-logs']
        );
        assert.strictEqual(executor.calls.length, 1);
        assert.strictEqual(executor.calls[0].command, 'cat');
        assert.deepStrictEqual(executor.calls[0].options.args, ['data.json']);
        assert.strictEqual(executor.calls[0].options.cwd, dir);
        assert.ok(!('shell' in executor.calls[0].options));
        const cliPrompt = subagents[1].Prompt;
        assert.ok(cliPrompt.includes('BOUNDED-SENTINEL'));
        assert.ok(!cliPrompt.includes('ghp_1234567890abcdef'), 'secret must be redacted');
        assert.ok(!cliPrompt.includes('TAIL_AFTER_LIMIT'), 'output must be bounded');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // C. Failure isolation: failed CLI records FAILED, emits no subagent, healthy MCP still emits.
    {
      const dir = makeWorkspace(baseConfig({ circuitBreakers: { maxConcurrentSubagents: 2 } }));
      try {
        const repo = new StateRepoDouble(ingestSnapshot());
        const executor = new FakeExecutor((command) => ({
          command,
          exitCode: 1,
          stdout: '',
          stderr: 'upstream 503',
          combinedOutput: 'upstream 503',
          durationMs: 2,
          timedOut: false
        }));
        const result = await buildUseCase(repo, executor).execute({
          workspaceDir: dir,
          issue: 609
        });
        const subagents = result.invocationPayload?.Subagents ?? [];
        assert.strictEqual(subagents.length, 1);
        assert.strictEqual(subagents[0].Role, 'ingest:mcp:slack');
        const sentry = repo.snapshot.ingestSources.find((r: any) => r.name === 'sentry-logs');
        assert.strictEqual(sentry.status, 'FAILED');
        assert.match(sentry.error, /command exited with code 1/);

        // A later next retries FAILED; then seat one completed/skipped => advance.
        repo.snapshot.ingestSources = repo.snapshot.ingestSources.map((r: any) =>
          r.name === 'slack'
            ? { ...r, status: 'COMPLETED', digestPath: '/tmp/slack.md' }
            : r
        );
        const retryExecutor = new FakeExecutor();
        const retryRepo = new StateRepoDouble(repo.snapshot);
        const retry = await buildUseCase(retryRepo, retryExecutor).execute({
          workspaceDir: dir,
          issue: 609
        });
        const retrySubagents = retry.invocationPayload?.Subagents ?? [];
        assert.strictEqual(retrySubagents.length, 1);
        assert.strictEqual(retrySubagents[0].Role, 'ingest:cli:sentry-logs');

        const terminalRepo = new StateRepoDouble(
          ingestSnapshot([
            {
              name: 'slack',
              type: 'mcp',
              status: 'COMPLETED',
              digestPath: '/tmp/slack.md',
              error: null,
              updatedAt: '2026-12-25T00:00:00.000Z'
            },
            {
              name: 'sentry-logs',
              type: 'cli',
              status: 'SKIPPED',
              digestPath: null,
              error: 'upstream unavailable',
              updatedAt: '2026-12-25T00:00:00.000Z'
            }
          ])
        );
        const advance = await buildUseCase(terminalRepo, new FakeExecutor()).execute({
          workspaceDir: dir,
          issue: 609
        });
        assert.strictEqual(advance.actionType, 'advance');
        assert.strictEqual(advance.nextStage, 'DISCOVERY');
        assert.ok(advance.description.includes('codeloop transition DISCOVERY'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // D. All failed CLI batch => human gate naming retry and skip.
    {
      const dir = makeWorkspace({
        ingest: {
          enabled: true,
          sources: [
            { name: 'sentry-logs', type: 'cli', command: 'cat data.json', prompt: 'Distill' }
          ]
        }
      });
      try {
        const repo = new StateRepoDouble(ingestSnapshot());
        const executor = new FakeExecutor(() => ({
          command: 'cat',
          exitCode: 0,
          stdout: '',
          stderr: '',
          combinedOutput: '',
          durationMs: 1,
          timedOut: false
        }));
        const result = await buildUseCase(repo, executor).execute({ workspaceDir: dir, issue: 609 });
        assert.strictEqual(result.actionType, 'human_gate');
        assert.strictEqual(result.title, 'Ingest Sources Failed');
        assert.ok(result.description.includes('codeloop next'));
        assert.ok(result.description.includes('--ingest-status SKIPPED'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // E. Dry-run performs no save and declares wouldWrite.
    {
      const dir = makeWorkspace(baseConfig());
      try {
        const repo = new StateRepoDouble(ingestSnapshot());
        const result = await buildUseCase(repo, new FakeExecutor()).execute({
          workspaceDir: dir,
          issue: 609,
          dryRun: true
        });
        assert.strictEqual(repo.saveCount, 0);
        assert.ok(result.wouldWrite.includes('checkpoint: ingestSources (reconciled)'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // F. Read-only capabilities on every ingest descriptor.
    {
      const useCase = new ResolveSubagentUseCase(new FileConfigRepository());
      const config = {
        models: { planner: 'pro', implementer: 'inherit', gate: 'flash_lite', reviewer: 'flash', ingester: 'flash_lite' },
        options: { commitAfter: false, gateTimeoutSeconds: 300, autoApproveInYolo: true, enableMcpInPlanner: true }
      };
      const mcp = useCase.execute({ role: 'ingest:mcp:slack', customConfig: config as any });
      const cli = useCase.execute({ role: 'ingest:cli:sentry-logs', customConfig: config as any });
      assert.strictEqual(mcp.capabilities.enable_write_tools, false);
      assert.strictEqual(mcp.capabilities.enable_mcp_tools, true);
      assert.strictEqual(cli.capabilities.enable_write_tools, false);
      assert.strictEqual(cli.capabilities.enable_mcp_tools, false);
    }
  });
});
