const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask } = require('../helpers/state-seed.ts');
const { FileEventLedger } = require('../../dist/infrastructure/file-event-ledger');
const { DEFAULT_CONFIG } = require('../../dist/infrastructure');
const { RunReviewUseCase, ExecuteCommitUseCase } = require('../../dist/application');
const {
  StateMachine,
  Stage,
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT,
  STAGE_COMPLETED,
  MODE_STANDARD,
  CommitMessage,
  GATE_REPORT_JSON_MARKER
} = require('../../dist/domain');

const ISSUE = 606;
const NOW = '2026-12-24T00:00:00.000Z';
const HEAD = 'abc123def4567890abc123def4567890abc123de';

const VALID_BLOCK = `${GATE_REPORT_JSON_MARKER}
{ "verdict": "PASSED", "buildSystem": "node", "buildStatus": "PASSED",
  "testsStatus": "PASSED (12 passed)", "testsPassed": 12, "testsFailed": 0,
  "durationMs": 1000, "executedCommands": ["npm test"],
  "smokeProtocol": "NOT_DECLARED", "notRun": [] }
`;

describe('lease idempotence guards (issue #606)', () => {
  test('filing the same gate round twice keeps one report and one GATE_REPORT event', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-gate-dedupe-'));
    try {
      seedTask(dir, {
        issue: ISSUE,
        currentStage: 'QUALITY_GATE',
        createdAt: NOW,
        updatedAt: NOW,
        history: [{ stage: 'QUALITY_GATE', timestamp: NOW }],
        totalHumanWaitMs: 0
      });
      fs.writeFileSync(path.join(dir, 'gate.json'), VALID_BLOCK, 'utf8');

      const firstRun = await runCliInSandbox(
        ['gate-report', '--issue', String(ISSUE), '--report-file', 'gate.json', '--json'],
        { dir, stripAnsi: true }
      );
      const secondRun = await runCliInSandbox(
        ['gate-report', '--issue', String(ISSUE), '--report-file', 'gate.json', '--json'],
        { dir, stripAnsi: true }
      );
      assert.strictEqual(firstRun.code, 0, firstRun.stderr);
      assert.strictEqual(secondRun.code, 0, secondRun.stderr);
      const first = JSON.parse(firstRun.stdout);
      const second = JSON.parse(secondRun.stdout);
      assert.strictEqual(first.recorded, true);
      assert.strictEqual(second.alreadyRecorded, true);
      assert.strictEqual(second.recorded, false);

      const ledger = new FileEventLedger({
        stateFilePath: path.join(dir, '.agyloop', 'tasks', `${ISSUE}.json`)
      });
      const gateReportEvents = ledger
        .readAll()
        .filter((event: any) => event.type === 'GATE_REPORT').length;
      assert.strictEqual(gateReportEvents, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('repeating a filed review verdict records no second verdict and advances once', async () => {
    class StateRepositoryDouble {
      public savedSnapshot: any;
      public saveCallCount = 0;

      constructor(initial: any) {
        this.savedSnapshot = initial;
      }

      async load(): Promise<any> {
        return this.savedSnapshot;
      }

      async save(snapshot: any): Promise<void> {
        this.saveCallCount += 1;
        this.savedSnapshot = snapshot;
      }

      async reset(): Promise<void> {
        this.savedSnapshot = null;
      }

      getStateFilePath(): string {
        return '/fake/state.json';
      }
    }

    class ConfigRepositoryDouble {
      loadConfig(): any {
        return DEFAULT_CONFIG;
      }

      resolveModel(role: string): any {
        return { role, configured: 'flash', tier: 'flash', apiModel: 'gemini-3.5-flash' };
      }

      mapModelToTier(): any {
        return 'flash';
      }
    }

    class PlanGeneratorDouble {
      resolvePlanFile(): any {
        return {
          planDir: '/fake/plans/606',
          planPath: '/fake/plans/606/implementation_plan.md',
          planFileName: 'implementation_plan.md',
          summaryPath: '/fake/plans/606/CodeLoop Summary.md'
        };
      }

      readPlanDocument(): string {
        return '# [Implementation] - idempotent review\n\n## Steps\n- do the work\n';
      }

      findPlanDirectory(): string {
        return '/fake/plans/606';
      }

      updateSummaryLog(): boolean {
        return true;
      }
    }

    class CommandExecutorDouble {
      async execute(command: string): Promise<any> {
        if (command === 'git rev-parse HEAD') {
          return { command, exitCode: 0, stdout: `${HEAD}\n`, stderr: '', combinedOutput: '', durationMs: 1, timedOut: false };
        }
        return { command, exitCode: 0, stdout: '', stderr: '', combinedOutput: '', durationMs: 1, timedOut: false };
      }
    }

    const sm = StateMachine.createInitial({
      issue: ISSUE,
      mode: MODE_STANDARD,
      baseBranch: 'main'
    });
    sm.setPlanDir('/fake/plans/606');
    sm.transition(STAGE_DISCOVERY);
    sm.transition(STAGE_PLAN);
    sm.transition(STAGE_APPROVAL);
    sm.transition(STAGE_IMPLEMENT);
    sm.transition(STAGE_QUALITY_GATE);
    sm.transition(STAGE_REVIEW);

    const stateRepo = new StateRepositoryDouble(sm.toSnapshot());
    const useCase = new RunReviewUseCase(
      stateRepo as any,
      new ConfigRepositoryDouble() as any,
      new PlanGeneratorDouble() as any,
      undefined,
      undefined,
      new CommandExecutorDouble() as any
    );
    const reviewOutput = [
      'REVIEW_STATUS: APPROVED',
      'REVIEW_SUMMARY: The change set is correct.',
      'UNFULFILLED_AC:',
      '- None',
      'REMEDIATION_GUIDANCE:',
      '- None'
    ].join('\n');

    const first = await useCase.execute({ issue: ISSUE, reviewOutput, workspaceDir: '/fake' });
    assert.strictEqual(first.currentStage, STAGE_COMMIT);
    const reviewEntriesBefore = stateRepo.savedSnapshot.history.filter(
      (entry: any) => entry.metadata && typeof entry.metadata.reviewVerdict === 'string'
    ).length;
    const savesBefore = stateRepo.saveCallCount;

    const second = await useCase.execute({ issue: ISSUE, reviewOutput, workspaceDir: '/fake' });
    const reviewEntriesAfter = stateRepo.savedSnapshot.history.filter(
      (entry: any) => entry.metadata && typeof entry.metadata.reviewVerdict === 'string'
    ).length;
    const snapshot = stateRepo.savedSnapshot;

    assert.strictEqual(second.idempotent, true);
    assert.strictEqual(reviewEntriesAfter, reviewEntriesBefore);
    assert.strictEqual(snapshot.currentStage, STAGE_COMMIT);
    assert.strictEqual(stateRepo.saveCallCount, savesBefore);
  });

  test('retrying commit after a completed git commit advances without a second commit', async () => {
    class StateRepositoryDouble {
      public savedSnapshot: any;

      constructor(initial: any) {
        this.savedSnapshot = initial;
      }

      async load(): Promise<any> {
        return this.savedSnapshot;
      }

      async save(snapshot: any): Promise<void> {
        this.savedSnapshot = snapshot;
      }

      async reset(): Promise<void> {
        this.savedSnapshot = null;
      }

      getStateFilePath(): string {
        return '/fake/state.json';
      }
    }

    class CommandExecutorDouble {
      public commitCommandCalls = 0;
      public readonly existingHead = HEAD;
      private readonly expectedMessage = 'fix: retry idempotent commit (#606)';

      async execute(command: string, options?: any): Promise<any> {
        const args = options?.args ?? [];
        if (command === 'git status --porcelain') {
          return this.result(command, '');
        }
        if (command === 'git' && args[0] === 'commit') {
          this.commitCommandCalls += 1;
          return this.result(command, '');
        }
        if (command === 'git' && args[0] === 'log') {
          return this.result(command, `${this.expectedMessage}\n`);
        }
        if (command === 'git rev-parse HEAD') {
          return this.result(command, `${this.existingHead}\n`);
        }
        if (command === 'git rev-parse --abbrev-ref HEAD') {
          return this.result(command, 'task/606-idempotent\n');
        }
        return this.result(command, '');
      }

      private result(command: string, stdout: string): any {
        return {
          command,
          exitCode: 0,
          stdout,
          stderr: '',
          combinedOutput: stdout,
          durationMs: 1,
          timedOut: false
        };
      }
    }

    const sm = new StateMachine({
      stage: new Stage(STAGE_COMMIT),
      issue: ISSUE,
      mode: MODE_STANDARD
    });
    sm.setBaseBranch('main');
    sm.transition(STAGE_IMPLEMENT);
    sm.transition(STAGE_QUALITY_GATE);
    sm.transition(STAGE_REVIEW);
    sm.transition(STAGE_COMMIT);
    const stateRepo = new StateRepositoryDouble(sm.toSnapshot());
    const executor = new CommandExecutorDouble();
    const useCase = new ExecuteCommitUseCase(stateRepo as any, executor as any);

    const result = await useCase.execute({
      commitMessage: CommitMessage.parse('fix: retry idempotent commit (#606)'),
      bypassConfirmation: true,
      issue: ISSUE,
      workspaceDir: '/fake',
      rootWorkspaceDir: '/fake'
    });

    const existingHead = HEAD;
    const commitCommandCalls = executor.commitCommandCalls;
    assert.strictEqual(result.commitHash, existingHead);
    assert.strictEqual(commitCommandCalls, 0);
    assert.strictEqual(result.currentStage, STAGE_COMPLETED);
    assert.strictEqual(result.commitAlreadyPresent, true);
  });
});
