/**
 * codeloop - CI failing-check evidence and distillation tests
 * (issue #578, TR-6 to TR-14)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const {
  GetNextActionUseCase,
  createCiCheckFetchCache,
  normaliseFailedChecks
} = require('../../dist/application');
const { detectTriageEvidence } = require('../../dist/application/get-next-action/review-context');
const { STAGE_COMPLETED, STAGE_TRIAGE } = require('../../dist/domain');
const { FakeStateRepository } = require('../helpers/fakes/state-repository.ts');
const { FakeConfigRepository } = require('../helpers/fakes/config-repository.ts');
const { FakeGitHubGateway } = require('../helpers/fakes/github-gateway.ts');

const ISSUE = 578;
const WORKSPACE = '/mock/workspace';
const NOW = '2026-12-01T00:00:00.000Z';
const CHECK_URL = 'https://github.com/example/repo/actions/runs/777/job/888';

class FakeCiLogDistiller {
  public requests: any[] = [];
  public calls = 0;
  public mode: 'success' | 'fail' | 'throw' = 'success';
  public marker = 'DIGEST_MARKER';

  public async distil(request: any): Promise<any> {
    this.requests.push(request);
    this.calls++;
    if (this.mode === 'throw') throw new Error('distiller exploded');
    if (this.mode === 'fail') return { ok: false, error: 'distiller unavailable' };
    return {
      ok: true,
      digest: `${this.marker}: failure summary=unit-tests failed; suspect file/step=src/app.ts:10; likely cause=assertion; classification=flaky`
    };
  }
}

function openPr(overrides: Record<string, unknown> = {}): any {
  return {
    number: ISSUE,
    title: `Task #${ISSUE}`,
    body: `Closes #${ISSUE}`,
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: `task/${ISSUE}`,
    headRefOid: 'sha-head-1',
    url: `https://github.com/example/repo/pull/${ISSUE}`,
    merged: false,
    labels: [],
    ...overrides
  };
}

function failedCheck(overrides: Record<string, unknown> = {}): any {
  return {
    id: 4242,
    name: 'unit-tests',
    status: 'completed',
    conclusion: 'failure',
    url: CHECK_URL,
    headSha: 'sha-head-1',
    ...overrides
  };
}

function sampleSnapshot(overrides: Record<string, unknown> = {}): any {
  return {
    version: '1.0.0',
    currentStage: STAGE_COMPLETED,
    mode: 'standard',
    issue: ISSUE,
    baseBranch: 'main',
    planDir: null,
    planPath: null,
    triagePayload: null,
    triageDisposition: null,
    pausedAtGate: null,
    pausedAtTimestamp: null,
    totalHumanWaitMs: 0,
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: STAGE_COMPLETED, timestamp: NOW }],
    ...overrides
  };
}

function ciEvidenceRecord(checkRunId: number, headSha: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    source: 'ci-check',
    key: `ci:${checkRunId}:${headSha}`,
    anchor: { issue: ISSUE, prNumber: ISSUE, headSha },
    summary: `ci check FAILURE: unit-tests (${CHECK_URL})`,
    meta: {
      name: 'unit-tests',
      url: CHECK_URL,
      checkRunId,
      conclusion: 'failure',
      headSha
    },
    recordedAt: NOW
  };
}

function makeConfigRepo(): any {
  return new FakeConfigRepository({
    config: {
      models: {
        planner: 'pro',
        implementer: 'inherit',
        gate: 'flash_lite',
        reviewer: 'flash',
        ingester: 'flash'
      },
      options: {
        commitAfter: false,
        gateTimeoutSeconds: 300,
        autoApproveInYolo: true,
        enableMcpInPlanner: true
      },
      ci: { intervalSeconds: 30, graceSeconds: 30, timeoutSeconds: 900 }
    } as any
  });
}

function makeStateRepo(snapshot: Record<string, unknown>): any {
  return new FakeStateRepository({
    initialSnapshot: snapshot as any,
    stateFilePath: `${WORKSPACE}/.agyloop/tasks/${ISSUE}.json`
  });
}

function makeUseCase(stateRepo: any, configRepo: any, gateway: any, distiller: any): any {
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
    distiller
  );
}

async function runNext(
  stateRepo: any,
  configRepo: any,
  gateway: any,
  distiller: any,
  params: Record<string, unknown> = {}
): Promise<any> {
  return makeUseCase(stateRepo, configRepo, gateway, distiller).execute({
    workspaceDir: WORKSPACE,
    issue: ISSUE,
    ...params
  });
}

function savedCiEvidence(stateRepo: any, key: string): any {
  const evidence = stateRepo.savedSnapshot?.triageEvidence ?? [];
  return evidence.find((entry: any) => entry.source === 'ci-check' && entry.key === key);
}

describe('CI evidence distillation (issue #578)', () => {
  test('CI failing check on current head routes COMPLETED to TRIAGE with distilled digest', async () => {
    const stateRepo = makeStateRepo(sampleSnapshot());
    const configRepo = makeConfigRepo();
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      failedChecks: { [ISSUE]: [failedCheck()] },
      checkLogs: { '4242': 'RAW_LOG_ONLY_MARKER\nAssertionError: expected 1 to equal 2' }
    });
    const distiller = new FakeCiLogDistiller();
    distiller.marker = 'DIGEST_MARKER';

    const result = await runNext(stateRepo, configRepo, gateway, distiller);

    assert.strictEqual(result.currentStage, STAGE_TRIAGE);
    assert.strictEqual(result.actionType, 'subagent');
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_TRIAGE);

    const ci = savedCiEvidence(stateRepo, 'ci:4242:sha-head-1');
    assert.ok(ci, 'expected ci-check evidence for the current head SHA');
    assert.strictEqual(String(ci.meta.checkRunId), '4242');
    assert.strictEqual(ci.meta.url, CHECK_URL);
    assert.strictEqual(ci.meta.headSha, 'sha-head-1');
    assert.ok(ci.meta.digest.includes('DIGEST_MARKER'));
    assert.strictEqual(ci.meta.digestSource, 'distilled');
    assert.ok(result.invocationPayload.Subagents[0].Prompt.includes('DIGEST_MARKER'));

    const snapshotJson = JSON.stringify(stateRepo.savedSnapshot);
    assert.ok(!snapshotJson.includes('RAW_LOG_ONLY_MARKER'));
    assert.ok(!snapshotJson.includes('AssertionError'));
    assert.strictEqual(distiller.calls, 1);
  });

  test('CI failing check on stale head SHA never routes TRIAGE', async () => {
    const freshRepo = makeStateRepo(sampleSnapshot());
    const freshGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr({ headRefOid: 'sha-new' }) },
      failedChecks: { [ISSUE]: [failedCheck({ headSha: 'sha-old' })] }
    });
    const freshDistiller = new FakeCiLogDistiller();
    const freshResult = await runNext(freshRepo, makeConfigRepo(), freshGateway, freshDistiller);
    assert.strictEqual(freshResult.currentStage, STAGE_COMPLETED);
    assert.ok(
      !(freshRepo.savedSnapshot.triageEvidence ?? []).some(
        (entry: any) => entry.source === 'ci-check' && entry.anchor?.headSha === 'sha-new'
      )
    );
    assert.strictEqual(freshDistiller.calls, 0);

    const staleRepo = makeStateRepo(
      sampleSnapshot({ triageEvidence: [ciEvidenceRecord(42, 'sha-old')] })
    );
    const staleGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr({ headRefOid: 'sha-new', number: ISSUE }) },
      failedChecks: { [ISSUE]: [] }
    });
    const staleDistiller = new FakeCiLogDistiller();
    const staleResult = await runNext(staleRepo, makeConfigRepo(), staleGateway, staleDistiller);
    assert.strictEqual(staleResult.currentStage, STAGE_COMPLETED);
    assert.strictEqual(staleResult.actionType, 'completed');
    assert.strictEqual(staleRepo.savedSnapshot.currentStage, STAGE_COMPLETED);
    assert.ok(
      !staleRepo.savedSnapshot.triageEvidence.some(
        (entry: any) => entry.source === 'ci-check' && entry.anchor?.headSha === 'sha-new'
      )
    );
    assert.strictEqual(staleDistiller.calls, 0);
  });

  test('CI re-run with new check-run id creates a new evidence key and reopens TRIAGE', async () => {
    const stateRepo = makeStateRepo(
      sampleSnapshot({
        triageDisposition: {
          issue: ISSUE,
          prNumber: ISSUE,
          action: 'completed',
          recordedAt: NOW,
          feedbackKeys: ['ci:4242:sha-head-1']
        },
        triageEvidence: [ciEvidenceRecord(4242, 'sha-head-1')]
      })
    );
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      failedChecks: { [ISSUE]: [failedCheck({ id: 4243 })] },
      checkLogs: { '4243': 'AssertionError: new run failed' }
    });
    const distiller = new FakeCiLogDistiller();

    const result = await runNext(stateRepo, makeConfigRepo(), gateway, distiller);

    assert.strictEqual(result.currentStage, STAGE_TRIAGE);
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_TRIAGE);
    const fresh = savedCiEvidence(stateRepo, 'ci:4243:sha-head-1');
    assert.ok(fresh, 'expected the new check-run id evidence key');
    assert.strictEqual(fresh.meta.digestSource, 'distilled');
    assert.strictEqual(gateway.calls.fetchFailedChecks.length, 1);
  });

  test('CI ignored conclusions and in-progress checks produce no evidence', async () => {
    const ignored = [
      { id: 1, name: 'cancelled-job', status: 'completed', conclusion: 'cancelled', headSha: 'sha-head-1' },
      { id: 2, name: 'skipped-job', status: 'completed', conclusion: 'skipped', headSha: 'sha-head-1' },
      { id: 3, name: 'neutral-job', status: 'completed', conclusion: 'neutral', headSha: 'sha-head-1' },
      { id: 4, name: 'in-progress-job', status: 'in_progress', conclusion: null, headSha: 'sha-head-1' },
      { id: 5, name: 'queued-job', status: 'queued', conclusion: null, headSha: 'sha-head-1' }
    ];
    assert.deepStrictEqual(normaliseFailedChecks(ignored, 'sha-head-1'), []);

    const stateRepo = makeStateRepo(sampleSnapshot());
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      failedChecks: { [ISSUE]: ignored }
    });
    const distiller = new FakeCiLogDistiller();
    const result = await runNext(stateRepo, makeConfigRepo(), gateway, distiller);

    assert.strictEqual(result.currentStage, STAGE_COMPLETED);
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_COMPLETED);
    assert.ok(
      !(stateRepo.savedSnapshot.triageEvidence ?? []).some(
        (entry: any) => entry.source === 'ci-check'
      )
    );
    assert.strictEqual(gateway.calls.fetchCheckLog.length, 0);
    assert.strictEqual(distiller.calls, 0);
  });

  test('CI distillation redacts secrets and never stores raw logs', async () => {
    const secretToken = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const rawLogMarker = 'RAW_LOG_MARKER';
    const rawLog = [
      `Authorization: Bearer ${rawLogMarker}_VALUE`,
      `token ${secretToken}`,
      'AssertionError: expected 1 to equal 2'
    ].join('\n');

    const stateRepo = makeStateRepo(sampleSnapshot());
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      failedChecks: { [ISSUE]: [failedCheck()] },
      checkLogs: { '4242': rawLog }
    });
    const distiller = new FakeCiLogDistiller();
    distiller.marker = 'DIGEST_MARKER';

    await runNext(stateRepo, makeConfigRepo(), gateway, distiller);

    assert.strictEqual(distiller.calls, 1);
    const sentLog = distiller.requests[0].log;
    assert.ok(sentLog.includes('[REDACTED]'));
    assert.ok(!sentLog.includes(secretToken));
    assert.ok(!sentLog.includes(rawLogMarker));

    const snapshotJson = JSON.stringify(stateRepo.savedSnapshot);
    assert.ok(snapshotJson.includes('DIGEST_MARKER'));
    assert.ok(!snapshotJson.includes(rawLogMarker));
    assert.ok(!snapshotJson.includes(secretToken));
    assert.ok(!snapshotJson.includes('AssertionError'));

    const ci = savedCiEvidence(stateRepo, 'ci:4242:sha-head-1');
    assert.ok(ci);
    assert.ok(typeof ci.meta.digest === 'string');
    assert.strictEqual(ci.meta.url, CHECK_URL);
    assert.strictEqual(ci.meta.checkRunId, 4242);
    for (const forbidden of ['log', 'rawLog', 'redactedLog']) {
      assert.strictEqual(forbidden in ci.meta, false);
    }
  });

  test('CI distillation failure degrades to name and URL digest and still routes', async () => {
    const variants: Array<{ gatewayOptions: Record<string, unknown>; distillerMode: 'success' | 'fail' | 'throw' }> = [
      {
        gatewayOptions: { checkLogError: new Error('gh run view exploded') },
        distillerMode: 'success'
      },
      {
        gatewayOptions: { checkLogs: { '4242': 'AssertionError: failed' } },
        distillerMode: 'fail'
      },
      {
        gatewayOptions: { missingPhaseCapability: 'fetchCheckLog' },
        distillerMode: 'success'
      },
      {
        gatewayOptions: { checkLogs: { '4242': 'AssertionError: failed' } },
        distillerMode: 'throw'
      }
    ];

    for (const variant of variants) {
      const stateRepo = makeStateRepo(sampleSnapshot());
      const gateway = new FakeGitHubGateway({
        pullRequests: { [String(ISSUE)]: openPr() },
        failedChecks: { [ISSUE]: [failedCheck()] },
        ...variant.gatewayOptions
      });
      const distiller = new FakeCiLogDistiller();
      distiller.mode = variant.distillerMode;

      const result = await runNext(stateRepo, makeConfigRepo(), gateway, distiller);

      assert.strictEqual(result.currentStage, STAGE_TRIAGE);
      assert.strictEqual(result.actionType, 'subagent');
      assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_TRIAGE);
      const ci = savedCiEvidence(stateRepo, 'ci:4242:sha-head-1');
      assert.ok(ci);
      assert.strictEqual(ci.meta.digestSource, 'fallback');
      assert.ok(ci.meta.digest.includes('unit-tests'));
      assert.ok(ci.meta.digest.includes(CHECK_URL));
      assert.strictEqual(typeof ci.meta.distillationFailure, 'string');
      assert.ok(ci.meta.distillationFailure.length > 0);
    }
  });

  test('CI digest is cached by check-run id across TRIAGE reads', async () => {
    const firstSummary = `ci check FAILURE: unit-tests (${CHECK_URL})`;
    const firstRepo = makeStateRepo(
      sampleSnapshot({
        currentStage: STAGE_TRIAGE,
        triagePayload: firstSummary,
        triageEvidence: [ciEvidenceRecord(4242, 'sha-head-1')]
      })
    );
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      failedChecks: { [ISSUE]: [] },
      checkLogs: { '4242': 'first log', '4243': 'second log' }
    });
    const distiller = new FakeCiLogDistiller();
    const configRepo = makeConfigRepo();

    const first = await runNext(firstRepo, configRepo, gateway, distiller);
    assert.strictEqual(first.currentStage, STAGE_TRIAGE);
    assert.strictEqual(gateway.calls.fetchCheckLog.length, 1);
    assert.strictEqual(distiller.calls, 1);
    assert.ok(savedCiEvidence(firstRepo, 'ci:4242:sha-head-1').meta.digest);

    const second = await runNext(firstRepo, configRepo, gateway, distiller);
    assert.strictEqual(second.currentStage, STAGE_TRIAGE);
    assert.strictEqual(gateway.calls.fetchCheckLog.length, 1);
    assert.strictEqual(distiller.calls, 1);

    const secondSummary = `ci check FAILURE: unit-tests (${CHECK_URL})`;
    const secondRepo = makeStateRepo(
      sampleSnapshot({
        currentStage: STAGE_TRIAGE,
        triagePayload: secondSummary,
        triageEvidence: [ciEvidenceRecord(4243, 'sha-head-1')]
      })
    );
    await runNext(secondRepo, configRepo, gateway, distiller);
    assert.strictEqual(gateway.calls.fetchCheckLog.length, 2);
    assert.strictEqual(distiller.calls, 2);
  });

  test('CI detection caches failed check fetches by head SHA for an OPEN PR', async () => {
    const cache = createCiCheckFetchCache();
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      failedChecks: { [ISSUE]: [failedCheck()] }
    });

    const first = await detectTriageEvidence(
      { githubGateway: gateway },
      ISSUE,
      WORKSPACE,
      null,
      [],
      { ciCache: cache }
    );
    assert.ok(first);
    assert.strictEqual(first.headSha, 'sha-head-1');
    assert.strictEqual(gateway.calls.fetchFailedChecks.length, 1);

    const second = await detectTriageEvidence(
      { githubGateway: gateway },
      ISSUE,
      WORKSPACE,
      null,
      [],
      { ciCache: cache }
    );
    assert.ok(second);
    assert.strictEqual(gateway.calls.fetchFailedChecks.length, 1);

    gateway.pullRequests[String(ISSUE)] = openPr({ headRefOid: 'sha-head-2' });
    gateway.failedChecks[ISSUE] = [failedCheck({ id: 4243, headSha: 'sha-head-2' })];
    const third = await detectTriageEvidence(
      { githubGateway: gateway },
      ISSUE,
      WORKSPACE,
      null,
      [],
      { ciCache: cache }
    );
    assert.ok(third);
    assert.strictEqual(third.headSha, 'sha-head-2');
    assert.strictEqual(gateway.calls.fetchFailedChecks.length, 2);

    const closedGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr({ state: 'CLOSED', headRefOid: 'sha-head-3' }) },
      failedChecks: { [ISSUE]: [failedCheck({ id: 4244, headSha: 'sha-head-3' })] }
    });
    const closed = await detectTriageEvidence(
      { githubGateway: closedGateway },
      ISSUE,
      WORKSPACE,
      null,
      [],
      { ciCache: createCiCheckFetchCache() }
    );
    assert.strictEqual(closed, null);
    assert.strictEqual(closedGateway.calls.fetchFailedChecks.length, 0);

    const missingGateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      missingCiSupport: true
    });
    const missing = await detectTriageEvidence(
      { githubGateway: missingGateway },
      ISSUE,
      WORKSPACE,
      null,
      [],
      { ciCache: createCiCheckFetchCache() }
    );
    assert.strictEqual(missing, null);
    assert.strictEqual(missingGateway.calls.fetchFailedChecks.length, 0);
  });

  test('CI gateway without fetchFailedChecks yields no evidence and no error', async () => {
    const stateRepo = makeStateRepo(sampleSnapshot());
    const gateway = new FakeGitHubGateway({
      pullRequests: { [String(ISSUE)]: openPr() },
      missingCiSupport: true
    });
    const distiller = new FakeCiLogDistiller();

    const result = await runNext(stateRepo, makeConfigRepo(), gateway, distiller);

    assert.strictEqual(result.currentStage, STAGE_COMPLETED);
    assert.strictEqual(result.actionType, 'completed');
    assert.strictEqual(stateRepo.savedSnapshot.currentStage, STAGE_COMPLETED);
    assert.ok(
      !(stateRepo.savedSnapshot.triageEvidence ?? []).some(
        (entry: any) => entry.source === 'ci-check'
      )
    );
    assert.strictEqual(gateway.calls.fetchFailedChecks.length, 0);
    assert.strictEqual(distiller.calls, 0);
  });
});
