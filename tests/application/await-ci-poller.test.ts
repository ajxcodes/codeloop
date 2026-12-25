/**
 * codeloop - AWAIT_CI background poller application tests (issue #601, TR-6..TR-13)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  StateMachine,
  STAGE_AWAIT_CI,
  STAGE_TRIAGE
} = require('../../dist/domain');
const {
  GetNextActionUseCase,
  pollCiTick,
  runCiPollLoop
} = require('../../dist/application');
const { FakeStateRepository } = require('../helpers/fakes/state-repository.ts');
const { FakeConfigRepository } = require('../helpers/fakes/config-repository.ts');
const { FakeGitHubGateway } = require('../helpers/fakes/github-gateway.ts');
const { FakeCiPoller } = require('../helpers/fakes/ci-poller.ts');

const ISSUE = 601;
const NOW = '2026-12-01T00:00:00.000Z';
const WORKSPACE = '/mock/workspace';

function openPr(overrides: Record<string, unknown> = {}): any {
  return {
    number: ISSUE,
    title: `Task #${ISSUE}`,
    body: `Closes #${ISSUE}`,
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: `task/${ISSUE}`,
    headRefOid: 'sha-1',
    url: `https://github.com/example/repo/pull/${ISSUE}`,
    merged: false,
    labels: [],
    ...overrides
  };
}

function snapshot(overrides: Record<string, unknown> = {}): any {
  return {
    version: '1.0.0',
    currentStage: STAGE_AWAIT_CI,
    mode: 'standard',
    issue: ISSUE,
    baseBranch: 'main',
    planDir: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: STAGE_AWAIT_CI, timestamp: NOW }],
    pullRequest: {
      number: ISSUE,
      url: `https://github.com/example/repo/pull/${ISSUE}`,
      status: 'created'
    },
    ...overrides
  };
}

function ciConfig(overrides: Record<string, unknown> = {}): any {
  return {
    ci: {
      intervalSeconds: 30,
      graceSeconds: 30,
      timeoutSeconds: 900,
      ...overrides
    }
  };
}

function makeRepo(seed: Record<string, unknown>): any {
  return new FakeStateRepository({
    initialSnapshot: seed,
    stateFilePath: `/mock/workspace/.agyloop/tasks/${ISSUE}.json`
  });
}

function skippedCheck(): any {
  return {
    bucket: 'skipping',
    name: 'Auto-Tag & Release',
    state: 'SKIPPED',
    link: 'https://github.com/example/repo/runs/1',
    completedAt: NOW
  };
}

function pendingCheck(name = 'unit-tests'): any {
  return {
    bucket: 'pending',
    name,
    state: 'IN_PROGRESS',
    link: 'https://github.com/example/repo/runs/1',
    completedAt: null
  };
}

function passCheck(name = 'unit-tests'): any {
  return {
    bucket: 'pass',
    name,
    state: 'SUCCESS',
    link: 'https://github.com/example/repo/runs/1',
    completedAt: NOW
  };
}

function failCheck(name = 'unit-tests', runId = 10): any {
  return {
    bucket: 'fail',
    name,
    state: 'FAILURE',
    link: `https://github.com/example/repo/runs/${runId}`,
    completedAt: NOW
  };
}

function critiquePassCheck(): any {
  return {
    bucket: 'pass',
    name: 'Critique Reviewer',
    state: 'SUCCESS',
    link: 'https://github.com/example/repo/runs/11',
    completedAt: NOW
  };
}

function tickNow(stateRepo: any, configRepo: any, gateway: any, nowMs = Date.now()): Promise<any> {
  return pollCiTick(
    { stateRepo, configRepo, githubGateway: gateway },
    {
      workspaceDir: WORKSPACE,
      issue: ISSUE,
      nowMs,
      config: configRepo.loadConfig()
    }
  );
}

function makeNext(stateRepo: any, configRepo: any, gateway: any, poller?: any): any {
  return new GetNextActionUseCase(
    stateRepo,
    configRepo,
    undefined,
    gateway,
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
    poller
  );
}

describe('AWAIT_CI poller application (issue #601)', () => {
  test('next at AWAIT_CI ensures the poller and records a durable job id', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [pendingCheck()] }
    });
    const poller = new FakeCiPoller();
    const useCase = makeNext(stateRepo, configRepo, gateway, poller);
    const result = await useCase.execute({ workspaceDir: WORKSPACE, issue: ISSUE });

    assert.strictEqual(result.actionType, 'wait');
    assert.strictEqual(poller.calls.ensurePoller.length, 1);
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.poll.jobId, 'ci-poll:601:sha-1');
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.poll.status, 'running');
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_AWAIT_CI);
  });

  test('poll tick waits for pending checks ignores skipped checks and reports pass without advancing stage', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: {
        [ISSUE]: [skippedCheck(), pendingCheck(), critiquePassCheck()]
      }
    });
    const now = Date.now();
    const pendingTick = await tickNow(stateRepo, configRepo, gateway, now);
    assert.strictEqual(pendingTick.pollStatus, 'running');
    assert.strictEqual(pendingTick.terminal, false);
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_AWAIT_CI);

    gateway.checkStatuses[ISSUE] = [skippedCheck(), passCheck(), critiquePassCheck()];
    const settledTick = await tickNow(stateRepo, configRepo, gateway, now + 31_000);
    assert.strictEqual(settledTick.outcome, 'passed');
    assert.strictEqual(settledTick.pollStatus, 'completed');
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_AWAIT_CI);
  });

  test('poll tick reports failed check details and never mutates the pull request', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: {
        [ISSUE]: [skippedCheck(), failCheck('unit-tests', 10), critiquePassCheck()]
      }
    });
    const tick = await tickNow(stateRepo, configRepo, gateway);

    assert.strictEqual(tick.outcome, 'ci_failed');
    assert.ok(tick.failedChecks.includes('unit-tests'));
    assert.strictEqual(stateRepo.savedSnapshot.pullRequest.status, 'created');
    assert.strictEqual(gateway.calls.mergePullRequest.length, 0);
    assert.strictEqual(gateway.calls.commentOnIssue.length, 0);
  });

  test('critique warning findings surface while suggestion and info findings are skipped', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: {
        [ISSUE]: [skippedCheck(), passCheck(), critiquePassCheck()]
      },
      reviewComments: [
        {
          id: 901,
          author: 'critique-bot',
          body: '**WARNING**: actionable-warning-fix\n\n*Powered by Critique AI*',
          surface: 'inline',
          severity: 'warning',
          category: 'suggestion'
        },
        {
          id: 902,
          author: 'critique-bot',
          body: '💡 **SUGGESTION**: ignored-suggestion\n\n*Powered by Critique AI*',
          surface: 'inline',
          severity: 'suggestion',
          category: 'suggestion'
        },
        {
          id: 903,
          author: 'critique-bot',
          body: 'ℹ️ **INFO**: ignored-info\n\n*Powered by Critique AI*',
          surface: 'inline',
          severity: 'info',
          category: 'info'
        }
      ]
    });
    const tick = await tickNow(stateRepo, configRepo, gateway);

    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.critique.actionableCount, 1);
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.critique.skippedCount, 2);
    assert.strictEqual(tick.outcome, 'actionable_feedback');

    const useCase = makeNext(stateRepo, configRepo, gateway);
    const gate = await useCase.execute({ workspaceDir: WORKSPACE, issue: ISSUE });
    assert.strictEqual(gate.actionType, 'human_gate');
    assert.match(gate.description, /actionable-warning-fix/);
    assert.ok(!gate.description.includes('ignored-suggestion'));
    assert.ok(!gate.description.includes('ignored-info'));
  });

  test('critique unavailable and non-successful runs produce named outcomes without hanging or approving', async () => {
    const unavailableRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const unavailableGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [passCheck()] }
    });
    const unavailableTick = await tickNow(unavailableRepo, configRepo, unavailableGateway);
    assert.strictEqual(unavailableTick.outcome, 'critique_unavailable');
    assert.strictEqual(unavailableRepo.savedSnapshot.ciWatch.critique.status, 'unavailable');
    const unavailableNext = await makeNext(
      unavailableRepo,
      configRepo,
      unavailableGateway
    ).execute({ workspaceDir: WORKSPACE, issue: ISSUE });
    assert.strictEqual(unavailableNext.actionType, 'completed');
    assert.match(unavailableNext.warning, /critique_unavailable/);

    const failedRepo = makeRepo(snapshot({ mode: 'yolo' }));
    const failedGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: {
        [ISSUE]: [passCheck(), failCheck('Critique Reviewer', 11)]
      }
    });
    const failedTick = await tickNow(failedRepo, configRepo, failedGateway);
    assert.strictEqual(failedTick.outcome, 'critique_failed');
    const failedGate = await makeNext(failedRepo, configRepo, failedGateway).execute({
      workspaceDir: WORKSPACE,
      issue: ISSUE
    });
    assert.strictEqual(failedGate.actionType, 'human_gate');
    assert.match(failedGate.description, /critique_failed/);

    const skippedRepo = makeRepo(snapshot());
    const skippedGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: {
        [ISSUE]: [
          passCheck(),
          {
            bucket: 'skipping',
            name: 'Critique Reviewer',
            state: 'SKIPPED',
            link: 'https://github.com/example/repo/runs/12',
            completedAt: NOW
          }
        ]
      }
    });
    const skippedTick = await tickNow(skippedRepo, configRepo, skippedGateway);
    assert.strictEqual(skippedTick.outcome, 'critique_skipped');
    const skippedGate = await makeNext(skippedRepo, configRepo, skippedGateway).execute({
      workspaceDir: WORKSPACE,
      issue: ISSUE
    });
    assert.strictEqual(skippedGate.actionType, 'human_gate');
  });

  test('poll tick enforces timeout with a stop reason and bounded outcome', async () => {
    const old = '2026-01-01T00:00:00.000Z';
    const stateRepo = makeRepo(
      snapshot({
        ciWatch: {
          headSha: 'sha-1',
          status: 'pending',
          checks: [pendingCheck()],
          startedAt: old,
          completedAt: null,
          timedOut: false,
          fetchedAt: old
        }
      })
    );
    const configRepo = new FakeConfigRepository({
      config: ciConfig({ timeoutSeconds: 1 })
    });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [pendingCheck()] }
    });
    const timedOut = await tickNow(stateRepo, configRepo, gateway);

    assert.strictEqual(timedOut.outcome, 'timed_out');
    assert.strictEqual(timedOut.pollStatus, 'timed_out');
    assert.strictEqual(timedOut.stopReason, 'timeout');
    assert.strictEqual(timedOut.terminal, true);
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.status, 'timed_out');
  });

  test('poll tick resumes persisted attempts without resetting the watch window', async () => {
    const nowMs = Date.parse('2026-12-01T00:10:00.000Z');
    const oldStartedAt = '2026-12-01T00:00:00.000Z';
    const existingPoll = {
      jobId: 'ci-poll:601:sha-1',
      status: 'running',
      outcome: 'pending',
      startedAt: '2026-12-01T00:05:00.000Z',
      heartbeatAt: '2026-12-01T00:09:45.000Z',
      leaseExpiresAt: '2026-12-01T00:11:15.000Z',
      lastPollAt: '2026-12-01T00:09:45.000Z',
      finishedAt: null,
      stopReason: null,
      attempts: 3,
      detail: null,
      failedChecks: []
    };
    const stateRepo = makeRepo(
      snapshot({
        ciWatch: {
          headSha: 'sha-1',
          status: 'pending',
          checks: [pendingCheck()],
          startedAt: oldStartedAt,
          completedAt: null,
          timedOut: false,
          fetchedAt: '2026-12-01T00:10:00.000Z',
          poll: existingPoll
        }
      })
    );
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [pendingCheck()] }
    });
    const resumed = await tickNow(stateRepo, configRepo, gateway, nowMs);

    assert.strictEqual(resumed.pollStatus, 'running');
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.poll.attempts, 4);
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.poll.startedAt, existingPoll.startedAt);
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.startedAt, oldStartedAt);
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.poll.jobId, 'ci-poll:601:sha-1');
  });

  test('duplicate poll worker exits without polling and terminal loop releases the lock', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: {
        [ISSUE]: [passCheck(), critiquePassCheck()]
      }
    });
    const poller = new FakeCiPoller();
    poller.claimResults.push({
      claimed: false,
      ownerJobId: 'other-live-job',
      reclaimed: false
    });
    const duplicateLoop = await runCiPollLoop(
      {
        stateRepo,
        configRepo,
        githubGateway: gateway,
        ciPoller: poller
      },
      {
        workspaceDir: WORKSPACE,
        issue: ISSUE,
        sleep: async () => {}
      }
    );
    assert.strictEqual(duplicateLoop.reason, 'duplicate_worker');
    assert.strictEqual(stateRepo.saveCount, 0);

    poller.claimResults.push({
      claimed: true,
      ownerJobId: 'ci-poll:601:sha-1',
      reclaimed: false
    });
    const terminalLoop = await runCiPollLoop(
      {
        stateRepo,
        configRepo,
        githubGateway: gateway,
        ciPoller: poller
      },
      {
        workspaceDir: WORKSPACE,
        issue: ISSUE,
        sleep: async () => {}
      }
    );
    assert.strictEqual(terminalLoop.reason, 'terminal');
    assert.strictEqual(poller.calls.releaseWorker.length, 1);
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_AWAIT_CI);
  });
});
