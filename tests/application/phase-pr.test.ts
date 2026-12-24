const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  PhaseNextUseCase,
  PhaseMergeUseCase,
  PhaseSyncUseCase
} = require('../../dist/application');
const { PhaseOrchestrationError } = require('../../dist/domain');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');
const {
  createPhaseEnvironment,
  makeStateSnapshot,
  makePhaseDirective
} = require('../helpers/phase-app.ts');

function prFixture(overrides: Record<string, any> = {}) {
  return {
    number: 701,
    title: 'PR for 593',
    body: 'Closes #593',
    state: 'OPEN',
    baseRefName: 'phase/593-smoke',
    headRefName: 'task/593-smoke',
    headRefOid: 'sha-593',
    url: 'https://github.com/example/repo/pull/701',
    merged: false,
    labels: [],
    ...overrides
  };
}

function setupPrEnv(options: Record<string, any> = {}) {
  const raw = options.definition ?? makePhaseDefinition();
  const env = createPhaseEnvironment({
    definition: raw,
    seedCheckpoint: true,
    checkpointOverrides: options.checkpointOverrides ?? {}
  });
  env.git.branches = ['main', 'phase/593-smoke'];
  env.git.current = 'phase/593-smoke';
  env.issueReader.snapshots[593] = options.snapshot ?? makeStateSnapshot(593, 'COMPLETED');
  env.issueReader.directives[593] = options.directive ?? makePhaseDirective({
    currentStage: 'COMPLETED',
    nextStage: 'COMPLETED',
    actionType: 'completed'
  });
  env.github.pullRequestList = options.pullRequestList ?? [prFixture()];
  env.github.checkStatuses = options.checkStatuses ?? {
    701: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }]
  };
  return env;
}

function nextAt(env: any, iso = '2026-12-23T01:00:00.000Z', dryRun = false) {
  return new PhaseNextUseCase({
    definitionRepository: env.defRepo,
    checkpointRepository: env.checkpointRepo,
    gitGateway: env.git,
    githubGateway: env.github,
    issueReader: env.issueReader,
    now: () => new Date(iso)
  }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun });
}

function mergeAt(env: any, iso = '2026-12-23T01:00:00.000Z', dryRun = false) {
  return new PhaseMergeUseCase({
    definitionRepository: env.defRepo,
    checkpointRepository: env.checkpointRepo,
    githubGateway: env.github,
    issueReader: env.issueReader,
    now: () => new Date(iso)
  }).execute({ phaseId: 'phase-593', workspaceDir: env.dir, dryRun });
}

describe('Phase PR handling', () => {
  test('PH-PR-1 refuses ambiguous, missing, mismatched-base and mismatched-head PRs', async () => {
    const cases: Array<{ label: string; prs: any[]; code: string }> = [
      { label: 'missing', prs: [], code: 'pr_missing' },
      { label: 'ambiguous', prs: [prFixture(), prFixture({ number: 702 })], code: 'pr_ambiguous' },
      { label: 'base mismatch', prs: [prFixture({ baseRefName: 'main' })], code: 'pr_base_mismatch' },
      { label: 'head mismatch', prs: [prFixture({ headRefName: 'task/other' })], code: 'pr_head_mismatch' },
      { label: 'title-only candidate', prs: [prFixture({ headRefName: 'task/other', title: 'PR for #593 smoke' })], code: 'pr_head_mismatch' }
    ];
    for (const item of cases) {
      const env = setupPrEnv({ pullRequestList: item.prs });
      try {
        const result = await nextAt(env);
        assert.strictEqual(result.actionType, 'blocked', item.label);
        assert.strictEqual(result.step, 'BLOCKED', item.label);
        assert.strictEqual(result.stop!.code, item.code, item.label);
        assert.strictEqual(env.github.mergedCalls.length, 0, `${item.label}: no merge`);
        assert.strictEqual(env.github.postedComments.length, 0, `${item.label}: no comment`);
        const cp = env.checkpointRepo.load('phase-593')!;
        assert.strictEqual(cp.stop!.code, item.code);
        assert.strictEqual(cp.currentStep, 'BLOCKED');
      } finally {
        env.cleanup();
      }
    }
  });

  test('PH-PR-2 waits for pending checks, handles no-check grace and infra errors with bounded timeouts', async () => {
    // pending -> await -> timeout
    const pendingEnv = setupPrEnv({
      checkStatuses: { 701: [{ name: 'ci', state: 'PENDING', bucket: 'pending' }] }
    });
    try {
      const t0 = '2026-12-23T01:00:00.000Z';
      const first = await nextAt(pendingEnv, t0);
      assert.strictEqual(first.step, 'AWAIT_CHECKS');
      assert.strictEqual(first.actionType, 'await_checks');
      assert.strictEqual(first.actionable, false);
      assert.ok(first.retryAfterSeconds! > 0 && first.retryAfterSeconds! <= 30);
      const cp1 = pendingEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp1.issues[0].checksResult, 'pending');
      assert.strictEqual(cp1.issues[0].checksStartedAt, t0);
      const still = await nextAt(pendingEnv, '2026-12-23T01:00:30.000Z');
      assert.strictEqual(still.step, 'AWAIT_CHECKS');
      const timedOut = await nextAt(pendingEnv, '2026-12-23T01:16:00.000Z');
      assert.strictEqual(timedOut.actionType, 'blocked');
      assert.strictEqual(timedOut.stop!.code, 'checks_timeout');
      assert.strictEqual(pendingEnv.github.mergedCalls.length, 0);
    } finally {
      pendingEnv.cleanup();
    }

    // no checks: before grace waits, after grace allowNoChecks:false blocks
    const noChecksBlocked = setupPrEnv({ checkStatuses: {} });
    try {
      const first = await nextAt(noChecksBlocked, '2026-12-23T01:00:00.000Z');
      assert.strictEqual(first.actionType, 'await_checks');
      assert.strictEqual(first.step, 'AWAIT_CHECKS');
      const afterGrace = await nextAt(noChecksBlocked, '2026-12-23T01:00:31.000Z');
      assert.strictEqual(afterGrace.actionType, 'blocked');
      assert.strictEqual(afterGrace.stop!.code, 'no_checks_blocked');
      assert.strictEqual(noChecksBlocked.github.mergedCalls.length, 0);
    } finally {
      noChecksBlocked.cleanup();
    }

    // no checks with allowNoChecks:true -> records none and yields merge
    const allowRaw = makePhaseDefinition();
    allowRaw.mergePolicy = { method: 'merge', allowNoChecks: true };
    const allowEnv = setupPrEnv({ definition: allowRaw, checkStatuses: {} });
    try {
      const first = await nextAt(allowEnv, '2026-12-23T01:00:00.000Z');
      assert.strictEqual(first.actionType, 'await_checks');
      const afterNoChecksGrace = await nextAt(allowEnv, '2026-12-23T01:00:31.000Z');
      assert.strictEqual(afterNoChecksGrace.actionType, 'await_checks');
      const afterCommentGrace = await nextAt(allowEnv, '2026-12-23T01:01:02.000Z');
      assert.strictEqual(afterCommentGrace.actionType, 'merge_pr');
      assert.strictEqual(afterCommentGrace.step, 'MERGE');
      const cp = allowEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.issues[0].checksResult, 'none');
    } finally {
      allowEnv.cleanup();
    }

    // infra error retries then stops after timeout
    const infraEnv = setupPrEnv();
    infraEnv.github.checkStatusError = new Error('gh timed out');
    try {
      const first = await nextAt(infraEnv, '2026-12-23T01:00:00.000Z');
      assert.strictEqual(first.actionType, 'await_checks');
      assert.strictEqual(first.step, 'AWAIT_CHECKS');
      assert.ok(first.warning && first.warning.includes('Check status read failed'));
      const cp = infraEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.issues[0].checksResult, 'infra_error');
      const stopped = await nextAt(infraEnv, '2026-12-23T01:16:00.000Z');
      assert.strictEqual(stopped.actionType, 'blocked');
      assert.strictEqual(stopped.stop!.code, 'checks_infra_error');
    } finally {
      infraEnv.cleanup();
    }
  });

  test('PH-PR-3 routes failed checks or new comments through issue lifecycle triage and enforces round caps', async () => {
    // failed checks route via reader's TRIAGE directive
    const failedEnv = setupPrEnv({
      checkStatuses: { 701: [{ name: 'unit', state: 'FAILURE', bucket: 'fail' }] },
      directive: makePhaseDirective({
        currentStage: 'COMPLETED',
        nextStage: 'TRIAGE',
        actionType: 'subagent',
        role: 'triage',
        humanSummary: 'Route failed checks through triage'
      })
    });
    try {
      const result = await nextAt(failedEnv);
      assert.strictEqual(result.step, 'ISSUE');
      assert.strictEqual(result.actionType, 'resume_issue');
      assert.strictEqual(result.issueDirective!.actionType, 'subagent');
      assert.strictEqual(result.issueDirective!.role, 'triage');
      assert.notStrictEqual(result.actionType, 'merge_pr');
      assert.strictEqual(failedEnv.github.mergedCalls.length, 0);
    } finally {
      failedEnv.cleanup();
    }

    // failed checks with freshly surfaced TRIAGE directive after check evaluation
    const freshRouteEnv = setupPrEnv({
      checkStatuses: { 701: [{ name: 'unit', state: 'FAILURE', bucket: 'fail' }] }
    });
    let calls = 0;
    freshRouteEnv.issueReader.directiveFn = () => {
      calls += 1;
      if (calls === 1) {
        return makePhaseDirective({ currentStage: 'COMPLETED', nextStage: 'COMPLETED', actionType: 'completed' });
      }
      return makePhaseDirective({
        currentStage: 'COMPLETED',
        nextStage: 'TRIAGE',
        actionType: 'subagent',
        role: 'triage',
        humanSummary: 'Triage CI failure'
      });
    };
    try {
      const result = await nextAt(freshRouteEnv);
      assert.strictEqual(result.step, 'ISSUE');
      assert.strictEqual(result.actionType, 'resume_issue');
      assert.strictEqual(result.issueDirective!.role, 'triage');
      assert.strictEqual(freshRouteEnv.github.mergedCalls.length, 0);
    } finally {
      freshRouteEnv.cleanup();
    }

    // new comments: reader returns TRIAGE human_gate even with green checks
    const commentEnv = setupPrEnv({
      directive: makePhaseDirective({
        currentStage: 'COMPLETED',
        nextStage: 'TRIAGE',
        actionType: 'human_gate',
        humanSummary: 'Actionable PR comment'
      })
    });
    try {
      const result = await nextAt(commentEnv);
      assert.strictEqual(result.step, 'ISSUE');
      assert.strictEqual(result.actionType, 'resume_issue');
      assert.strictEqual(result.issueDirective!.actionType, 'human_gate');
      assert.strictEqual(result.actionable, false);
      assert.strictEqual(commentEnv.github.mergedCalls.length, 0);
    } finally {
      commentEnv.cleanup();
    }

    // round caps
    const triageEnv = setupPrEnv();
    triageEnv.issueReader.snapshots[593] = makeStateSnapshot(593, 'COMPLETED', {
      history: Array.from({ length: 4 }, () => ({ stage: 'TRIAGE', timestamp: '2026-12-23T00:00:00.000Z' }))
    });
    triageEnv.github.checkStatuses = { 701: [] };
    try {
      const result = await nextAt(triageEnv);
      assert.strictEqual(result.actionType, 'blocked');
      assert.strictEqual(result.stop!.code, 'triage_round_cap');
      assert.strictEqual(triageEnv.github.mergedCalls.length, 0);
    } finally {
      triageEnv.cleanup();
    }

    const reviewEnv = setupPrEnv();
    reviewEnv.issueReader.snapshots[593] = makeStateSnapshot(593, 'COMPLETED', {
      history: Array.from({ length: 4 }, () => ({ stage: 'REVIEW', timestamp: '2026-12-23T00:00:00.000Z' }))
    });
    try {
      const result = await nextAt(reviewEnv);
      assert.strictEqual(result.actionType, 'blocked');
      assert.strictEqual(result.stop!.code, 'review_round_cap');
      assert.strictEqual(reviewEnv.github.mergedCalls.length, 0);
    } finally {
      reviewEnv.cleanup();
    }
  });

  test('PH-PR-4 merges only green head-matched PRs with configured method and safe sync/closure', async () => {
    // default merge method merge with exact expected head OID
    const env = setupPrEnv({
      checkpointOverrides: {
        issues: [{ commentGraceStartedAt: '2026-12-23T00:00:00.000Z' }]
      }
    });
    try {
      const merged = await mergeAt(env);
      assert.strictEqual(merged.checkpoint.issues[0].status, 'MERGED');
      assert.strictEqual(env.github.mergedCalls.length, 1);
      assert.strictEqual(env.github.mergedCalls[0].method, 'merge');
      assert.strictEqual(env.github.mergedCalls[0].expectedHeadOid, 'sha-593');
      assert.strictEqual(env.github.mergedCalls[0].prNumber, 701);
    } finally {
      env.cleanup();
    }

    // custom squash only when explicit
    const squashRaw = makePhaseDefinition();
    squashRaw.mergePolicy = { method: 'squash', allowNoChecks: false };
    const squashEnv = setupPrEnv({
      definition: squashRaw,
      checkpointOverrides: {
        issues: [{ commentGraceStartedAt: '2026-12-23T00:00:00.000Z' }]
      }
    });
    try {
      await mergeAt(squashEnv);
      assert.strictEqual(squashEnv.github.mergedCalls[0].method, 'squash');
    } finally {
      squashEnv.cleanup();
    }

    // non-fast-forward collector stops with named code and no issue close
    const ffEnv = createPhaseEnvironment({
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'SYNC',
        issues: [{ status: 'MERGED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }]
      }
    });
    try {
      ffEnv.git.ffResult = { ok: false, reason: 'non-fast-forward update' };
      await assert.rejects(
        new PhaseSyncUseCase({
          definitionRepository: ffEnv.defRepo,
          checkpointRepository: ffEnv.checkpointRepo,
          gitGateway: ffEnv.git,
          githubGateway: ffEnv.github,
          syncRunner: { execute: async () => ({ success: true, message: 'ok' }) }
        }).execute({ phaseId: 'phase-593', workspaceDir: ffEnv.dir }),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'collector_non_fast_forward');
          return true;
        }
      );
      assert.strictEqual(ffEnv.github.closedIssues.length, 0);
    } finally {
      ffEnv.cleanup();
    }

    // verified merge closes open issue with merge-commit comment; rerun idempotent
    const raw = makePhaseDefinition();
    raw.title = 'Phase ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const syncEnv = createPhaseEnvironment({
      definition: raw,
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'SYNC',
        issues: [{ status: 'MERGED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }]
      }
    });
    try {
      syncEnv.git.ancestors.add('mc-593->phase/593-smoke');
      syncEnv.github.pullRequestList = [prFixture({ state: 'MERGED', merged: true, mergeCommitSha: 'mc-593' })];
      const syncUseCase = new PhaseSyncUseCase({
        definitionRepository: syncEnv.defRepo,
        checkpointRepository: syncEnv.checkpointRepo,
        gitGateway: syncEnv.git,
        githubGateway: syncEnv.github,
        syncRunner: { execute: async () => ({ success: true, message: 'synced' }) },
        now: () => new Date('2026-12-23T01:00:00.000Z')
      });
      const first = await syncUseCase.execute({ phaseId: 'phase-593', workspaceDir: syncEnv.dir });
      assert.strictEqual(first.checkpoint.issues[0].status, 'SYNCED');
      assert.ok(syncEnv.github.closedIssues.includes(593));
      const closeComment = syncEnv.github.postedComments.find((c: any) => c.number === 593);
      assert.ok(closeComment.comment.includes('Closed by codeloop phase sync'));
      assert.ok(closeComment.comment.includes('mc-593'));
      const progress = syncEnv.github.postedComments.filter((c: any) =>
        c.comment.includes('codeloop-phase-progress:phase-593:593:mc-593')
      );
      assert.strictEqual(progress.length, 1);
      assert.ok(progress[0].comment.includes('[REDACTED]'));
      assert.ok(!progress[0].comment.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'));

      const second = await syncUseCase.execute({ phaseId: 'phase-593', workspaceDir: syncEnv.dir });
      assert.strictEqual(second.checkpoint.issues[0].status, 'SYNCED');
      assert.strictEqual(
        syncEnv.github.postedComments.filter((c: any) => c.number === 593 && c.comment.includes('Closed by codeloop phase sync')).length,
        1,
        'no duplicate closure comment'
      );
      assert.strictEqual(
        syncEnv.github.postedComments.filter((c: any) => c.comment.includes('codeloop-phase-progress:phase-593:593:mc-593')).length,
        1,
        'no duplicate progress comment'
      );
    } finally {
      syncEnv.cleanup();
    }
  });

  test('PH-PR-5 refuses merge on head SHA mismatch and stop conditions', async () => {
    // head SHA mismatch recorded vs live
    const mismatchEnv = setupPrEnv({
      checkpointOverrides: {
        currentStep: 'MERGE',
        issues: [{ status: 'CHECKS_PASSED', prNumber: 701, headSha: 'recorded-old-sha', checksResult: 'passed' }]
      }
    });
    try {
      await assert.rejects(
        mergeAt(mismatchEnv),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'pr_head_sha_changed');
          return true;
        }
      );
      assert.strictEqual(mismatchEnv.github.mergedCalls.length, 0);
      const cp = mismatchEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.stop!.code, 'pr_head_sha_changed');
      assert.strictEqual(cp.issues[0].mergeCommit, null);
    } finally {
      mismatchEnv.cleanup();
    }

    // closed-unmerged PR
    const closedEnv = setupPrEnv({
      pullRequestList: [prFixture({ state: 'CLOSED' })]
    });
    try {
      const result = await nextAt(closedEnv);
      assert.strictEqual(result.actionType, 'blocked');
      assert.strictEqual(result.stop!.code, 'pr_closed_unmerged');
      assert.strictEqual(closedEnv.github.mergedCalls.length, 0);
    } finally {
      closedEnv.cleanup();
    }

    // merge gateway conflict
    const conflictEnv = setupPrEnv({
      checkpointOverrides: {
        issues: [{ commentGraceStartedAt: '2026-12-23T00:00:00.000Z' }]
      }
    });
    conflictEnv.github.mergeError = new Error('Merge conflict');
    try {
      await assert.rejects(
        mergeAt(conflictEnv),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'merge_conflict');
          return true;
        }
      );
      assert.strictEqual(conflictEnv.github.mergedCalls.length, 0);
      const cp = conflictEnv.checkpointRepo.load('phase-593')!;
      assert.notStrictEqual(cp.issues[0].status, 'MERGED');
      assert.strictEqual(cp.issues[0].mergeCommit, null);
    } finally {
      conflictEnv.cleanup();
    }

    // issue remains open/unverifiable after verified merge
    const unverifiedEnv = createPhaseEnvironment({
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'SYNC',
        issues: [{ status: 'MERGED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }]
      }
    });
    try {
      unverifiedEnv.github.pullRequestList = [prFixture({ state: 'MERGED', merged: true, mergeCommitSha: 'mc-593' })];
      unverifiedEnv.github.pullRequestList[0].state = 'MERGED';
      unverifiedEnv.github.throwsOnWrite = new Error('gh close failed');
      await assert.rejects(
        new PhaseSyncUseCase({
          definitionRepository: unverifiedEnv.defRepo,
          checkpointRepository: unverifiedEnv.checkpointRepo,
          gitGateway: unverifiedEnv.git,
          githubGateway: unverifiedEnv.github,
          syncRunner: { execute: async () => ({ success: true, message: 'ok' }) }
        }).execute({ phaseId: 'phase-593', workspaceDir: unverifiedEnv.dir }),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'issue_closure_unverified');
          return true;
        }
      );
      const cp = unverifiedEnv.checkpointRepo.load('phase-593')!;
      assert.notStrictEqual(cp.issues[0].status, 'SYNCED');
    } finally {
      unverifiedEnv.cleanup();
    }
  });

  test('PH-PR-2b comment grace withholds merge, persists grace start, routes feedback, and resumes after expiry', async () => {
    const env = setupPrEnv();
    try {
      const wait = await nextAt(env, '2026-12-23T01:00:00.000Z');
      assert.strictEqual(wait.actionType, 'await_checks');
      assert.strictEqual(wait.step, 'AWAIT_CHECKS');
      assert.ok(wait.retryAfterSeconds! > 0 && wait.retryAfterSeconds! <= 30);
      const cpAfterWait = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cpAfterWait.issues[0].commentGraceStartedAt, '2026-12-23T01:00:00.000Z');
      assert.strictEqual(env.github.mergedCalls.length, 0);

      await assert.rejects(
        mergeAt(env, '2026-12-23T01:00:05.000Z'),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'comment_grace_pending');
          return true;
        }
      );
      assert.strictEqual(env.github.mergedCalls.length, 0, 'merge must be refused during comment grace');

      env.issueReader.directiveFn = () =>
        makePhaseDirective({
          currentStage: 'COMPLETED',
          nextStage: 'TRIAGE',
          actionType: 'subagent',
          role: 'triage',
          humanSummary: 'Actionable feedback arrived during comment grace'
        });
      const routed = await nextAt(env, '2026-12-23T01:00:10.000Z');
      assert.strictEqual(routed.step, 'ISSUE');
      assert.strictEqual(routed.actionType, 'resume_issue');
      assert.strictEqual(routed.issueDirective!.role, 'triage');
      assert.strictEqual(env.github.mergedCalls.length, 0, 'actionable feedback must route to TRIAGE');

      env.issueReader.directiveFn = null;
      env.issueReader.directives[593] = makePhaseDirective({
        currentStage: 'COMPLETED',
        nextStage: 'COMPLETED',
        actionType: 'completed'
      });
      const resumed = await nextAt(env, '2026-12-23T01:00:31.000Z');
      assert.strictEqual(resumed.actionType, 'merge_pr');
      assert.strictEqual(resumed.step, 'MERGE');
      const merged = await mergeAt(env, '2026-12-23T01:00:31.000Z');
      assert.strictEqual(merged.checkpoint.issues[0].status, 'MERGED');
      assert.strictEqual(env.github.mergedCalls.length, 1);
    } finally {
      env.cleanup();
    }
  });

  test('PH-PR-2c sync missing gateway capabilities fail named capability_missing', async () => {
    const env = createPhaseEnvironment({
      seedCheckpoint: true,
      checkpointOverrides: {
        currentStep: 'SYNC',
        issues: [{ status: 'MERGED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }]
      }
    });
    try {
      (env.github as any).fetchIssueStrict = undefined;
      await assert.rejects(
        new PhaseSyncUseCase({
          definitionRepository: env.defRepo,
          checkpointRepository: env.checkpointRepo,
          gitGateway: env.git,
          githubGateway: env.github,
          syncRunner: { execute: async () => ({ success: true, message: 'ok' }) }
        }).execute({ phaseId: 'phase-593', workspaceDir: env.dir }),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'capability_missing');
          return true;
        }
      );

      const closeEnv = createPhaseEnvironment({
        seedCheckpoint: true,
        checkpointOverrides: {
          currentStep: 'SYNC',
          issues: [{ status: 'MERGED', prNumber: 701, mergeCommit: 'mc-593', headSha: 'sha-593' }]
        }
      });
      try {
        (closeEnv.github as any).closeIssue = undefined;
        await assert.rejects(
          new PhaseSyncUseCase({
            definitionRepository: closeEnv.defRepo,
            checkpointRepository: closeEnv.checkpointRepo,
            gitGateway: closeEnv.git,
            githubGateway: closeEnv.github,
            syncRunner: { execute: async () => ({ success: true, message: 'ok' }) }
          }).execute({ phaseId: 'phase-593', workspaceDir: closeEnv.dir }),
          (err: any) => {
            assert.ok(err instanceof PhaseOrchestrationError);
            assert.strictEqual(err.code, 'capability_missing');
            return true;
          }
        );
      } finally {
        closeEnv.cleanup();
      }
    } finally {
      env.cleanup();
    }
  });

  test('PH-PR-2d merge guard awaits pending checks without persisting a terminal stop', async () => {
    const env = setupPrEnv({
      checkStatuses: { 701: [{ name: 'ci', state: 'PENDING', bucket: 'pending' }] }
    });
    try {
      await assert.rejects(
        mergeAt(env, '2026-12-23T01:00:00.000Z'),
        (err: any) => {
          assert.ok(err instanceof PhaseOrchestrationError);
          assert.strictEqual(err.code, 'checks_pending');
          return true;
        }
      );
      let cp = env.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.stop, null, 'pending checks must not persist a terminal stop');
      assert.strictEqual(cp.currentStep, 'AWAIT_CHECKS');
      assert.strictEqual(cp.issues[0].status, 'CHECKS_PENDING');
      assert.strictEqual(cp.issues[0].checksResult, 'pending');
      assert.strictEqual(cp.issues[0].checksStartedAt, '2026-12-23T01:00:00.000Z');
      assert.strictEqual(env.github.mergedCalls.length, 0);

      env.github.checkStatuses = { 701: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }] };
      await assert.rejects(
        mergeAt(env, '2026-12-23T01:00:30.000Z'),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'comment_grace_pending'
      );
      const merged = await mergeAt(env, '2026-12-23T01:01:01.000Z');
      assert.strictEqual(merged.checkpoint.issues[0].status, 'MERGED');
      assert.strictEqual(merged.checkpoint.stop, null);
      assert.strictEqual(env.github.mergedCalls.length, 1);
    } finally {
      env.cleanup();
    }

    const timeoutEnv = setupPrEnv({
      checkStatuses: { 701: [{ name: 'ci', state: 'PENDING', bucket: 'pending' }] }
    });
    try {
      await assert.rejects(
        mergeAt(timeoutEnv, '2026-12-23T01:00:00.000Z'),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'checks_pending'
      );
      await assert.rejects(
        mergeAt(timeoutEnv, '2026-12-23T01:16:00.000Z'),
        (err: any) => err instanceof PhaseOrchestrationError && err.code === 'checks_timeout'
      );
      const cp = timeoutEnv.checkpointRepo.load('phase-593')!;
      assert.strictEqual(cp.stop!.code, 'checks_timeout');
      assert.strictEqual(timeoutEnv.github.mergedCalls.length, 0);
    } finally {
      timeoutEnv.cleanup();
    }
  });
});
