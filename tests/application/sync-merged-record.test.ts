/**
 * codeloop - `sync` records a proven merged delivery on the checkpoint (issue
 * #554, AC3)
 *
 * A merged PR that carries a `Closes #N` body AND a non-test source change
 * proves it delivered the issue, so the issue's existing checkpoint records
 * `merged`. The write is independent of the issue's own state, skipped on a dry
 * run, skipped when no checkpoint exists, never downgrades a merged record, and
 * never fails the close path.
 *
 * SMR-1  - records merged on a CLOSED issue
 * SMR-2  - records merged and still closes an OPEN issue
 * SMR-3  - a dry run, a test-only diff and an absent checkpoint record nothing
 * SMR-4  - an existing merged record is never downgraded
 * SMR-5  - a checkpoint write failure warns but still closes the issue
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');

const { SyncUseCase } = require('../../dist/application');

const NOW = '2026-11-01T00:00:00.000Z';
const PR_URL = 'https://example.test/pull/42';

class ExecutorDouble {
  public readonly files: string;

  constructor(files: string) {
    this.files = files;
  }

  public async execute(command: string, _options?: unknown) {
    if (command.startsWith('gh pr list')) {
      return {
        command,
        exitCode: 0,
        stdout: JSON.stringify([
          { number: 42, title: 'delivery', body: 'Closes #554', url: PR_URL }
        ])
      };
    }
    if (command.startsWith('gh pr view')) {
      return { command, exitCode: 0, stdout: `${this.files}\n` };
    }
    if (command.startsWith('git rev-parse --abbrev-ref HEAD')) {
      return { command, exitCode: 0, stdout: 'main\n' };
    }
    return { command, exitCode: 0, stdout: '' };
  }
}

class GatewayDouble {
  public readonly closed: number[] = [];
  public readonly comments: Array<{ issueId: number; body: string }> = [];
  public readonly state: string;

  constructor(state: string) {
    this.state = state;
  }

  public async fetchIssueStrict(issueId: number) {
    return {
      repo: 'owner/repo',
      number: issueId,
      title: 'issue',
      body: '',
      labels: [],
      comments: [],
      state: this.state
    };
  }

  public async closeIssue(issueId: number) {
    this.closed.push(issueId);
  }

  public async commentOnIssue(issueId: number, body: string) {
    this.comments.push({ issueId, body });
  }
}

function completedSnapshot(pullRequest: Record<string, unknown>) {
  return {
    version: '1.0.0',
    currentStage: 'COMPLETED',
    mode: 'implement',
    issue: 554,
    baseBranch: 'main',
    pullRequest,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: 'COMPLETED', timestamp: NOW }]
  };
}

function stateRepoDouble(options: {
  existing?: any;
  saveThrows?: boolean;
}) {
  let current: any = options.existing;
  const store = {
    saveCount: 0,
    get current() {
      return current;
    },
    getStateFilePath: () => '/mock/.agyloop/state.json',
    load: async () => null,
    forIssue: (_issue: number) => ({
      load: async () => options.existing ?? null,
      save: async (snapshot: any) => {
        store.saveCount += 1;
        if (options.saveThrows) {
          throw new Error('workspace is read-only');
        }
        current = snapshot;
      },
      getStateFilePath: () => '/mock/.agyloop/tasks/554.json'
    })
  };
  return store;
}

function makeUseCase(options: {
  state: string;
  files?: string;
  existing?: any;
  saveThrows?: boolean;
}) {
  const executor = new ExecutorDouble(options.files ?? 'src/feature.ts');
  const github = new GatewayDouble(options.state);
  const stateRepo = stateRepoDouble({ existing: options.existing, saveThrows: options.saveThrows });
  const useCase = new SyncUseCase(
    executor as any,
    github as any,
    stateRepo as any,
    { resolveBaseBranch: async () => 'phase/collector' } as any,
    () => ({ stale: false, srcHash: 'hash', newestSrcMtime: 0 })
  );
  return { github, stateRepo, useCase };
}

describe('SyncUseCase records a proven merged delivery (issue #554)', () => {
  test('SMR-1: a proven merged PR records merged even when the issue is already closed', async () => {
    const { github, stateRepo, useCase } = makeUseCase({
      state: 'CLOSED',
      existing: completedSnapshot({ number: 42, url: PR_URL, status: 'created' })
    });

    await useCase.execute({ workspaceDir: '/mock' });

    assert.strictEqual(stateRepo.current.pullRequest.status, 'merged');
    assert.strictEqual(stateRepo.current.pullRequest.number, 42);
    assert.deepStrictEqual(github.closed, []);
  });

  test('SMR-2: an OPEN issue records merged and is still closed', async () => {
    const { github, stateRepo, useCase } = makeUseCase({
      state: 'OPEN',
      existing: completedSnapshot({ number: 42, url: PR_URL, status: 'created' })
    });

    const result = await useCase.execute({ workspaceDir: '/mock' });

    assert.strictEqual(result.success, true);
    assert.strictEqual(stateRepo.current.pullRequest.status, 'merged');
    assert.deepStrictEqual(github.closed, [554]);
  });

  test('SMR-3: a dry run, a test-only diff and an absent checkpoint record nothing', async () => {
    const dryRun = makeUseCase({
      state: 'OPEN',
      existing: completedSnapshot({ number: 42, url: PR_URL, status: 'created' })
    });
    await dryRun.useCase.execute({ workspaceDir: '/mock', dryRun: true });
    assert.strictEqual(dryRun.stateRepo.saveCount, 0);

    const noCheckpoint = makeUseCase({ state: 'OPEN' });
    await noCheckpoint.useCase.execute({ workspaceDir: '/mock' });
    assert.strictEqual(noCheckpoint.stateRepo.current, undefined);

    const testOnly = makeUseCase({
      state: 'OPEN',
      files: 'tests/feature.test.ts',
      existing: completedSnapshot({ number: 42, url: PR_URL, status: 'created' })
    });
    await testOnly.useCase.execute({ workspaceDir: '/mock' });
    assert.strictEqual(testOnly.stateRepo.saveCount, 0);
  });

  test('SMR-4: an existing merged record is never downgraded', async () => {
    const { stateRepo, useCase } = makeUseCase({
      state: 'OPEN',
      existing: completedSnapshot({ number: 99, url: null, status: 'merged' })
    });

    await useCase.execute({ workspaceDir: '/mock' });

    assert.strictEqual(stateRepo.current.pullRequest.number, 99);
    assert.strictEqual(stateRepo.current.pullRequest.status, 'merged');
  });

  test('SMR-5: a checkpoint write failure warns but still closes the issue', async () => {
    const { github, useCase } = makeUseCase({
      state: 'OPEN',
      existing: completedSnapshot({ number: 42, url: PR_URL, status: 'created' }),
      saveThrows: true
    });

    const result = await useCase.execute({ workspaceDir: '/mock' });

    assert.deepStrictEqual(github.closed, [554]);
    assert.ok(
      (result.warnings ?? []).some((line: string) =>
        line.includes('could not update the checkpoint')
      ),
      `the write failure must warn: ${JSON.stringify(result.warnings)}`
    );
  });
});
