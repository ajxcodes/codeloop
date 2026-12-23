/**
 * codeloop - AWAIT_CI gate and entry-decision tests (issue #575, TR-3 to TR-20)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  StateMachine,
  STAGE_AWAIT_CI,
  STAGE_COMPLETED,
  STAGE_TRIAGE,
  GATE_AWAIT_CI
} = require('../../dist/domain');
const {
  GetNextActionUseCase,
  TransitionStageUseCase,
  ManageTriageUseCase,
  ResumePipelineUseCase,
  AbortPipelineUseCase,
  ResetPipelineUseCase
} = require('../../dist/application');
const { FakeStateRepository } = require('../helpers/fakes/state-repository.ts');
const { FakeConfigRepository } = require('../helpers/fakes/config-repository.ts');
const { FakeGitHubGateway } = require('../helpers/fakes/github-gateway.ts');
const { FakeCommandExecutor } = require('../helpers/fakes/command-executor.ts');
const { FakeWorktreeManager } = require('../helpers/fakes/worktree-manager.ts');

const ISSUE = 575;
const NOW = '2026-12-01T00:00:00.000Z';
const OLD = '2026-01-01T00:00:00.000Z';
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

async function runNext(
  stateRepo: any,
  configRepo: any,
  gateway: any,
  params: Record<string, unknown> = {}
): Promise<any> {
  const useCase = new GetNextActionUseCase(stateRepo, configRepo, undefined, gateway);
  return useCase.execute({ workspaceDir: WORKSPACE, issue: ISSUE, ...params });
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

function failCheck(name = 'unit-tests', runId = 10): any {
  return {
    bucket: 'fail',
    name,
    state: 'FAILURE',
    link: `https://github.com/example/repo/runs/${runId}`,
    completedAt: NOW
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

describe('AWAIT_CI gate (issue #575)', () => {
  test('next at AWAIT_CI returns wait with retryAfterSeconds while a check is pending', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [pendingCheck()] }
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(result.actionType, 'wait');
    assert.ok(result.retryAfterSeconds > 0);
    assert.strictEqual(result.currentStage, STAGE_AWAIT_CI);
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_AWAIT_CI);
  });

  test('next caches CI check fetches for intervalSeconds', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({
      config: ciConfig({ intervalSeconds: 30 })
    });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [pendingCheck()] }
    });
    await runNext(stateRepo, configRepo, gateway);
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(gateway.calls.fetchCheckStatus.length, 1);
    assert.ok(result.retryAfterSeconds <= 30);
  });

  test('next completes AWAIT_CI without a prompt when checks settle with no evidence', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [passCheck()] }
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(result.actionType, 'completed');
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_COMPLETED);
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.status, 'passed');
    assert.strictEqual(result.invocationPayload, undefined);
  });

  test('next completes with ciWatch none after graceSeconds when no checks appear', async () => {
    const withinGrace = new Date(Date.now() - 60000).toISOString();
    const stateRepo = makeRepo(
      snapshot({
        ciWatch: {
          headSha: 'sha-1',
          status: 'pending',
          checks: [],
          startedAt: withinGrace,
          completedAt: null,
          timedOut: false,
          fetchedAt: withinGrace
        }
      })
    );
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [] }
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(result.actionType, 'completed');
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.status, 'none');
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.timedOut, false);
  });

  test('next times out to COMPLETED with timed_out and a warning without TRIAGE', async () => {
    const stateRepo = makeRepo(
      snapshot({
        ciWatch: {
          headSha: 'sha-1',
          status: 'pending',
          checks: [pendingCheck()],
          startedAt: OLD,
          completedAt: null,
          timedOut: false,
          fetchedAt: OLD
        }
      })
    );
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [pendingCheck()] }
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_COMPLETED);
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.status, 'timed_out');
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.timedOut, true);
    assert.match(result.warning, /timed out/i);
    assert.notStrictEqual(stateRepo.savedSnapshot.currentStage, STAGE_TRIAGE);
  });

  test('next auto-routes yolo to TRIAGE on a failed check', async () => {
    const stateRepo = makeRepo(snapshot({ mode: 'yolo' }));
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [failCheck()] }
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(result.currentStage, STAGE_TRIAGE);
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_TRIAGE);
    assert.strictEqual(stateRepo.savedSnapshot.triageEntry.decision, 'accepted');
    assert.strictEqual(stateRepo.savedSnapshot.triageEvidence[0].source, 'ci-check');
  });

  test('next returns a human gate at AWAIT_CI on a failed check in standard mode', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [failCheck()] }
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(result.actionType, 'human_gate');
    assert.strictEqual(result.currentStage, STAGE_AWAIT_CI);
    assert.strictEqual(result.nextStage, STAGE_TRIAGE);
    assert.match(result.description, /failed/i);
    assert.strictEqual(stateRepo.savedSnapshot.pausedAtGate, GATE_AWAIT_CI);
  });

  test('next routes yolo on an actionable PR comment when checks pass', async () => {
    const stateRepo = makeRepo(snapshot({ mode: 'yolo' }));
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [passCheck()] },
      reviewComments: [
        {
          id: 901,
          author: 'reviewer',
          body: 'Please fix the nil dereference in resolve-subagent.ts',
          surface: 'inline',
          category: 'error'
        }
      ]
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(result.currentStage, STAGE_TRIAGE);
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_TRIAGE);
    assert.ok(
      stateRepo.savedSnapshot.triageEvidence.some(
        (entry: any) => entry.source === 'pr-comment'
      )
    );
  });

  test('declining the AWAIT_CI gate records declined triageEntry and suppresses the same keys', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [failCheck()] }
    });
    const gate = await runNext(stateRepo, configRepo, gateway);
    assert.strictEqual(gate.actionType, 'human_gate');

    const transition = new TransitionStageUseCase(stateRepo);
    await transition.execute({ targetStage: STAGE_COMPLETED, workspaceDir: WORKSPACE });
    assert.strictEqual(stateRepo.savedSnapshot.triageEntry.decision, 'declined');

    const second = await runNext(stateRepo, configRepo, gateway);
    assert.strictEqual(second.actionType, 'completed');
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_COMPLETED);
  });

  test('new failed check reopens the declined gate after COMPLETED re-check', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [failCheck('unit-tests', 10)] }
    });
    await runNext(stateRepo, configRepo, gateway);
    const transition = new TransitionStageUseCase(stateRepo);
    await transition.execute({ targetStage: STAGE_COMPLETED, workspaceDir: WORKSPACE });

    gateway.checkStatuses[ISSUE] = [
      failCheck('unit-tests', 10),
      failCheck('new-check', 11)
    ];
    stateRepo.savedSnapshot = {
      ...stateRepo.savedSnapshot,
      ciWatch: {
        ...stateRepo.savedSnapshot.ciWatch,
        fetchedAt: OLD
      }
    };
    const reopened = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(reopened.actionType, 'human_gate');
    assert.ok(reopened.description.includes('new-check'));
    assert.strictEqual(reopened.nextStage, STAGE_TRIAGE);
  });

  test('feedback at AWAIT_CI records operator note evidence and opens TRIAGE', async () => {
    const stateRepo = makeRepo(snapshot());
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() }
    });
    const useCase = new ManageTriageUseCase(stateRepo, gateway);
    const result = await useCase.submitFeedback({
      issue: ISSUE,
      text: 'Please handle retry storm',
      workspaceDir: WORKSPACE
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_TRIAGE);
    assert.strictEqual(stateRepo.savedSnapshot.triageEvidence[0].source, 'operator-note');
    assert.strictEqual(stateRepo.savedSnapshot.triageEntry.decision, 'accepted');
  });

  test('yolo completes AWAIT_CI without TRIAGE when checks pass and no feedback was supplied', async () => {
    const stateRepo = makeRepo(snapshot({ mode: 'yolo' }));
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [passCheck()] }
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(result.currentStage, STAGE_COMPLETED);
    assert.strictEqual(result.actionType, 'completed');
    assert.strictEqual(StateMachine.fromSnapshot(stateRepo.savedSnapshot).triageEntry, null);
  });

  test('new head SHA resets ciWatch and restarts the grace window', async () => {
    const stateRepo = makeRepo(
      snapshot({
        ciWatch: {
          headSha: 'head-old',
          status: 'pending',
          checks: [
            {
              name: 'old-check',
              state: 'PENDING',
              bucket: 'pending',
              link: null,
              completedAt: null
            }
          ],
          startedAt: OLD,
          completedAt: null,
          timedOut: false,
          fetchedAt: OLD
        }
      })
    );
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr({ headRefOid: 'head-new' }) },
      checkStatuses: { [ISSUE]: [pendingCheck('new-check')] }
    });
    await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.headSha, 'head-new');
    assert.strictEqual(stateRepo.savedSnapshot.ciWatch.checks[0].name, 'new-check');
    assert.notStrictEqual(stateRepo.savedSnapshot.ciWatch.startedAt, OLD);
  });

  test('merged and closed pull requests complete AWAIT_CI with the measured reason', async () => {
    const mergedRepo = makeRepo(snapshot());
    const mergedGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr({ state: 'MERGED', merged: true }) }
    });
    const mergedResult = await runNext(
      mergedRepo,
      new FakeConfigRepository({ config: ciConfig() }),
      mergedGateway
    );
    const mergedSaved = mergedRepo.savedSnapshot;

    const closedRepo = makeRepo(snapshot());
    const closedGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr({ state: 'CLOSED', merged: false }) }
    });
    const closedResult = await runNext(
      closedRepo,
      new FakeConfigRepository({ config: ciConfig() }),
      closedGateway
    );
    const closedSaved = closedRepo.savedSnapshot;

    assert.strictEqual(mergedResult.currentStage, STAGE_COMPLETED);
    assert.strictEqual(mergedSaved.ciWatch.status, 'pr_merged');
    assert.strictEqual(closedSaved.ciWatch.status, 'pr_closed');
    assert.match(closedResult.humanSummary, /CLOSED/);
  });

  test('gh check failures return wait until timeout then complete with a warning', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({ config: ciConfig() });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatusError: new Error('gh offline')
    });
    const first = await runNext(stateRepo, configRepo, gateway);
    assert.strictEqual(first.actionType, 'wait');
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_AWAIT_CI);

    stateRepo.savedSnapshot = {
      ...stateRepo.savedSnapshot,
      ciWatch: {
        ...stateRepo.savedSnapshot.ciWatch,
        startedAt: OLD,
        fetchedAt: OLD
      }
    };
    const finalResult = await runNext(stateRepo, configRepo, gateway);
    const finalSaved = stateRepo.savedSnapshot;
    assert.strictEqual(finalSaved.currentStage, STAGE_COMPLETED);
    assert.strictEqual(finalSaved.ciWatch.status, 'timed_out');
    assert.ok(finalResult.warning);
  });

  test('next at COMPLETED with a timed_out watch re-checks and applies the entry decision', async () => {
    const yoloRepo = makeRepo(
      snapshot({
        currentStage: STAGE_COMPLETED,
        mode: 'yolo',
        ciWatch: {
          headSha: 'sha-1',
          status: 'timed_out',
          checks: [pendingCheck()],
          startedAt: OLD,
          completedAt: OLD,
          timedOut: true,
          fetchedAt: OLD
        }
      })
    );
    const yoloGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [failCheck()] }
    });
    await runNext(
      yoloRepo,
      new FakeConfigRepository({ config: ciConfig() }),
      yoloGateway
    );
    const yoloSaved = yoloRepo.savedSnapshot;

    const standardRepo = makeRepo(
      snapshot({
        currentStage: STAGE_COMPLETED,
        ciWatch: {
          headSha: 'sha-1',
          status: 'timed_out',
          checks: [pendingCheck()],
          startedAt: OLD,
          completedAt: OLD,
          timedOut: true,
          fetchedAt: OLD
        }
      })
    );
    const standardGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [failCheck()] }
    });
    const standardResult = await runNext(
      standardRepo,
      new FakeConfigRepository({ config: ciConfig() }),
      standardGateway
    );

    assert.strictEqual(yoloSaved.currentStage, STAGE_TRIAGE);
    assert.strictEqual(standardResult.actionType, 'human_gate');
    assert.strictEqual(standardResult.nextStage, STAGE_TRIAGE);
  });

  test('ci requiredOnly forwards requiredOnly to fetchCheckStatus', async () => {
    const stateRepo = makeRepo(snapshot());
    const configRepo = new FakeConfigRepository({
      config: ciConfig({ requiredOnly: true })
    });
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      checkStatuses: { [ISSUE]: [pendingCheck()] }
    });
    const result = await runNext(stateRepo, configRepo, gateway);

    assert.strictEqual(gateway.calls.fetchCheckStatus[0][1].requiredOnly, true);
    assert.strictEqual(result.actionType, 'wait');
  });

  test('resume abort and reset at AWAIT_CI act like existing gates', async () => {
    const pausedAt = new Date(Date.now() - 5000).toISOString();
    const resumeRepo = makeRepo(
      snapshot({
        pausedAtGate: GATE_AWAIT_CI,
        pausedAtTimestamp: pausedAt,
        ciWatch: {
          headSha: 'sha-1',
          status: 'pending',
          checks: [],
          startedAt: pausedAt,
          completedAt: null,
          timedOut: false
        }
      })
    );
    const resumeResult = await new ResumePipelineUseCase(resumeRepo).execute({
      issue: ISSUE
    });
    const resumedSnapshot = resumeRepo.savedSnapshot;
    assert.strictEqual(resumeResult.resumed, true);
    assert.strictEqual(resumeResult.currentStage, STAGE_AWAIT_CI);
    assert.strictEqual(resumedSnapshot.pausedAtGate, null);

    const abortRepo = makeRepo(
      snapshot({
        pausedAtGate: GATE_AWAIT_CI,
        pausedAtTimestamp: pausedAt
      })
    );
    const abortUseCase = new AbortPipelineUseCase({
      stateRepo: abortRepo,
      commandExecutor: new FakeCommandExecutor(),
      worktreeManager: new FakeWorktreeManager()
    });
    const abortResult = await abortUseCase.execute({
      workspaceDir: WORKSPACE,
      issue: ISSUE
    });
    assert.strictEqual(abortResult.success, true);
    assert.strictEqual(abortRepo.savedSnapshot.currentStage, STAGE_AWAIT_CI);

    const resetRepo = makeRepo(
      snapshot({
        ciWatch: {
          headSha: 'sha-1',
          status: 'pending',
          checks: [],
          startedAt: NOW,
          completedAt: null,
          timedOut: false
        }
      })
    );
    const resetResult = await new ResetPipelineUseCase(resetRepo).execute({
      issue: ISSUE
    });
    assert.strictEqual(resetResult.scope, 'task');
    assert.strictEqual(resetResult.removed, true);
  });
});
