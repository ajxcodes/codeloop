/**
 * codeloop - a refused first `plan` leaves no phantom checkpoint (issue #554,
 * AC4)
 *
 * The lifecycle saved a checkpoint BEFORE the first lifecycle leg ran, so a
 * refused plan left `.agyloop/tasks/<n>.json` at INITIALIZED forever. A
 * checkpoint that existed before the invocation must survive.
 *
 * RPR1 - a refused first plan deletes the checkpoint it created
 * RPR2 - a pre-existing INITIALIZED checkpoint is preserved
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RunLifecycleUseCase } = require('../../dist/application');
const { DEFAULT_CONFIG } = require('../../dist/infrastructure');
const { MODE_PLAN, ValidationError } = require('../../dist/domain');
const { createStateRepository } = require('../helpers/state-repo.ts');
const { seedTask, checkpointPath } = require('../helpers/state-seed.ts');

class ConfigRepositoryDouble {
  public loadConfig(): any {
    return DEFAULT_CONFIG;
  }

  public resolveModel(role: string): any {
    return { role, configured: 'flash', tier: 'flash', apiModel: 'gemini-2.5-flash' };
  }

  public mapModelToTier(): any {
    return 'flash';
  }
}

class GitHubGatewayDouble {
  public getCurrentRepo(): string | null {
    return 'owner/repo';
  }

  public async fetchIssue(num: number): Promise<any> {
    return {
      repo: 'owner/repo',
      number: num,
      title: 'issue',
      body: '',
      labels: [],
      comments: [],
      state: 'OPEN'
    };
  }
}

class PlanGeneratorDouble {
  public async scaffold(): Promise<any> {
    return {};
  }
}

class CommandExecutorDouble {
  public async execute(command: string): Promise<any> {
    return { command, exitCode: 0, stdout: '' };
  }
}

function buildLifecycle(dir: string, issue: number) {
  const stateRepo = createStateRepository({ workspaceDir: dir, issue });
  const refusal = new ValidationError('type', 'unknown', 'cannot read issue labels; pass --type');
  return new RunLifecycleUseCase({
    stateRepo,
    configRepo: new ConfigRepositoryDouble() as any,
    planGenerator: new PlanGeneratorDouble() as any,
    githubGateway: new GitHubGatewayDouble() as any,
    commandExecutor: new CommandExecutorDouble() as any,
    runPreFlightCheckUseCase: {
      execute: async () => ({ isHalt: false, action: 'PROCEED', isResume: false, prReviewComments: [] })
    } as any,
    startPlanningUseCase: {
      execute: async () => {
        throw refusal;
      }
    } as any
  });
}

describe('run-cycle refused first plan rollback (issue #554)', () => {
  test('RPR1: a refused first plan leaves no checkpoint file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-refused-plan-'));
    try {
      const taskFile = checkpointPath(dir, 901);
      const lifecycle = buildLifecycle(dir, 901);

      await assert.rejects(
        () => lifecycle.execute({ mode: MODE_PLAN, issue: 901, workspaceDir: dir }),
        (error: any) => {
          assert.ok(error instanceof ValidationError);
          return true;
        }
      );

      assert.strictEqual(fs.existsSync(taskFile), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('RPR2: a refused plan on a pre-existing checkpoint preserves it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-refused-plan-existing-'));
    try {
      const now = '2026-11-01T00:00:00.000Z';
      const taskFile = seedTask(dir, {
        issue: 902,
        currentStage: 'INITIALIZED',
        mode: 'plan',
        baseBranch: 'main',
        createdAt: now,
        updatedAt: now
      });
      const lifecycle = buildLifecycle(dir, 902);

      await assert.rejects(() =>
        lifecycle.execute({ mode: MODE_PLAN, issue: 902, workspaceDir: dir })
      );

      assert.strictEqual(fs.existsSync(taskFile), true);
      assert.strictEqual(
        JSON.parse(fs.readFileSync(taskFile, 'utf8')).currentStage,
        'INITIALIZED'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
